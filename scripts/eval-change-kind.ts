/**
 * 改动性质的真实模型评测：同一句用户的话配不同的旧记忆，看模型调 memory_save 时选的改动性质对不对。
 * 样本在 tests/fixtures/change-kind-eval.ts，全部自造。手动运行，不进常规 CI：
 *
 *   DEEPSEEK_API_KEY=… node scripts/eval-change-kind.ts
 *
 * 走产品的真实路径：每个样本开一个临时记忆根，旧记忆经保存管线写进去；会话开头的长期记忆由 assembleSnapshot 拼出、
 * 按快照消息的格式发出；模型看到的 memory_save 工具说明和参数由 createSaveTool 生成（说明按治理开着时的写法，同产品缺省）；
 * 模型发出的工具调用交给这个工具执行，结果按工具自己的 render 转成文字回给模型，缺 change 的引导、疑似重复的重发引导、
 * 判重都出自产品代码。脚本只读模型发出的工具调用，不另写提示词。
 * 与产品的两处差别，都只为把旧记忆摆到要考的位置：
 * - visible 样本把旧记忆按「必读全文」带进开头（单条注入档位设成 core），模型看得到整条正文；
 *   resend 样本设成「不列入」（unlisted），模型看不到它，多半先新建，走判重和重发引导。
 * - 旧记忆都在项目作用域：改全局记忆要多一轮确认码，和改动性质无关。
 * 每次运行最多 MAX_TURNS 轮模型调用，模型不再调工具就停。
 *
 * 环境变量：
 * - CHANGE_KIND_EVAL_ROUTE：deepseek（缺省，宿主的默认路径：官方 Anthropic 格式接口、deepseek-flash、开思考、推理强度 high）
 *   或 opencode-go（OpenCode Go 的 OpenAI 格式接口、deepseek-v4.1-flash、开思考、推理强度 high）。
 *   key 分别只从 DEEPSEEK_API_KEY、OPENCODE_GO_API_KEY 读，不打印、不落盘；缺 key 时报出缺哪个变量，以 1 退出。
 * - CHANGE_KIND_EVAL_RUNS：每个样本跑几次，缺省 3。
 * - CHANGE_KIND_EVAL_SAMPLES：只跑这几个样本，逗号分隔，写样本 id（如 meeting-a）或分组（如 meeting，跑这一组全部）。
 *
 * 统计（score.md）：各类正确率和选成了什么；该选 refine 选成 state-change 或 replace 的比例；该选 replace 选成 state-change 的比例；
 * 声明 state-change 的保存里改前正文的句子全都还在的次数，按期望值分开；previous、changeReason 的长度分布（码点）；
 * 独立经历一类里新建之后旧那条有没有被更新（旧那条最终正文是否仍写成现在时，到 rows.json 人工抽查）。
 * 工具的 change 取值里没有 replace 时，「说不清」一类不算正确率，只看选成了什么。
 * 看得到旧记忆的一组和判重后重发的一组分开出表，重发组另数判成疑似重复的次数（没判成的照常按选了什么计）。
 * 调用失败的那次运行不计入统计，只计失败数；失败超过运行次数的一半时以 1 退出。
 *
 * 读数写进 output/change-kind-eval/<时刻>/，不进版本库：rows.json 每次运行的工具调用；summary.json 路径、模型、
 * 工具说明的 sha1 和 change 取值、统计；score.md 给人看的表。
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ToolArgsError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { createSaveTool } from '../src/tools/save-tool.ts'
import { runSavePipeline, type PipelineResult } from '../src/pipeline.ts'
import { assembleSnapshot } from '../src/snapshot.ts'
import { snapshotMessageBody } from '../src/snapshot-message.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import { GENERAL_SCENE } from '../src/contract-codes.ts'
import { FileTable } from '../src/storage/file-table.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { MemoryStore } from '../src/store.ts'
import { PendingDecisionsStore } from '../src/governance/decisions.ts'
import { SnapshotStore } from '../src/governance/snapshots.ts'
import { ledgerSteps } from '../src/governance/op-steps.ts'
import { historySteps } from '../src/commit-change.ts'
import { adviceIgnoreSchema, memorySnapshotSchema, pendingDecisionSchema, scanCacheSchema } from '../src/governance/schema.ts'
import { createSaveHints } from '../src/save-signals.ts'
import { logLine } from '../src/secrets.ts'
import type { MemoryRecord, RecallTier } from '../src/record-schema.ts'
import type { SessionLog } from '../src/session-log.ts'
import { CATEGORY_OF, SAMPLES, type ChangeKindExpect, type ChangeKindSample, type OldMemory } from '../tests/fixtures/change-kind-eval.ts'

/** 模型发出的一次工具调用。 */
export interface ToolCall { id: string; name: string; input: unknown }

/** 交给模型的工具：名称、说明、参数的 JSON Schema。 */
export interface ModelTool { name: string; description: string; parameters: Record<string, unknown> }

/** 一次运行的对话：send 带上上一轮工具调用的结果（第一轮为空），返回模型这一轮发出的工具调用；没有调用就是说完了。 */
export interface Chat { send(results: ReadonlyArray<{ callId: string; text: string }>): Promise<ToolCall[]> }

/** 开一次对话：messages 是开头的几条用户消息（快照消息、用户的话），sessionKey 在同一个样本的同一次运行里不变。 */
export type OpenChat = (opening: { messages: readonly string[]; tool: ModelTool }, sessionKey: string) => Chat

/** 一次工具调用的结果：管线结果的种类；参数不合工具的 schema 为 invalid-args，调了别的工具为 unknown-tool。 */
export type StepResult = PipelineResult['kind'] | 'invalid-args' | 'unknown-tool'

/** 一次工具调用：模型给的参数、结果，拒绝时的契约码，存下或改成的那条记录的 id 和正文。 */
export interface SaveStep { input: Record<string, unknown>; result: StepResult; code?: string; recordId?: string; content?: string }

/** 一个样本的一次运行。targetId 是旧记忆的 id，before 是它运行前的正文。error：模型调用失败，这次不计入统计。 */
export interface RunRow { sampleId: string; run: number; targetId: string; before: string; steps: SaveStep[]; error?: string }

/** 一次运行最多几轮模型调用：被拒一次、按引导重发一次，再留一轮给相近提示后的补挂和收尾。 */
const MAX_TURNS = 4

/** 旧记忆所在的项目：只是作用域的键，不对应磁盘上的目录。 */
const WORKSPACE = '/workspace/change-kind-eval'

/** 产品的缺省场景（配置 template 缺省 custom，即通用五类）。 */
const registry = buildTypeRegistry({ template: GENERAL_SCENE, customTypes: {} })

/** 快照预算：产品配置 snapshotTokenBudget 的缺省值。 */
const SNAPSHOT_BUDGET = 4000

const quietLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }

/** 样本里的单条注入档位：visible 整条带进开头，resend 不列入。 */
const RECALL_OF: Record<ChangeKindSample['path'], RecallTier> = { visible: 'core', resend: 'unlisted' }

/** 当轮的会话日志：用户本人开的一轮，seq 0 是 turn/start，seq 1 是用户的话（sourceMode 填用户明说时要它）。 */
function userTurn(text: string): SessionLog {
  return {
    header: { isSeeded: false },
    inheritedEventCount: 0,
    events: [{ type: 'turn/start', seq: 0, time: 1 }, { type: 'user/message', seq: 1, data: { id: 'm1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } }],
  }
}

/**
 * 一个临时记忆根上的产品接线，照 assembly/core.ts：侧表、文件表、待决账本、快照、写成之后的账和历史版本，保存工具。
 * 配置项都按缺省（分词不带用户词典、合并窗口和主题数上限取缺省值），所以对应的依赖不传。
 * guidedIn 同产品接线传进去：缺 change 时引导过一次就按状态变化存的版本要读它，不读它的版本照常忽略。
 */
function productEnv(root: string, userText: string) {
  const sidecar = new SidecarStore({ root, log: quietLog, schemas: { snapshots: memorySnapshotSchema, pending: pendingDecisionSchema, scanCache: scanCacheSchema, adviceIgnores: adviceIgnoreSchema } })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quietLog }), quietLog, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  store.registerSteps(ledgerSteps(decisions, quietLog))
  const snapshots = new SnapshotStore(sidecar.snapshots)
  store.registerSteps(historySteps(store, snapshots, quietLog))
  const session = { id: 'change-kind-eval', lastSeq: 1, turnStartSeq: 0 }
  const guided = new Set<string>()
  const hints = createSaveHints()
  const deps = {
    store, registry, snapshots, decisions,
    host: { saveContextOf: async () => ({ workspacePath: WORKSPACE, session }), readSessionLog: async () => userTurn(userText) },
    saveHintsIn: () => hints,
    guidedIn: () => guided,
  }
  const tool = createSaveTool(deps, { allowSubagent: true })
  let callCount = 0

  /** 旧记忆经保存管线新建（不判重），会话是更早的另一个。 */
  const seed = async (old: OldMemory): Promise<MemoryRecord> => {
    const saved = await runSavePipeline({ action: 'create', scope: 'workspace', sourceMode: 'user-explicit', force: true, tags: [], ...old }, {
      store, registry, snapshots, decisions, workspacePath: WORKSPACE, session: { id: 'change-kind-eval-seed', lastSeq: 1, turnStartSeq: 0 }, callId: 'seed',
    })
    if (saved.kind !== 'saved') throw new Error(`旧记忆写不进去：${saved.kind}`)
    return saved.record
  }

  /** 执行模型的一次工具调用：参数不合 schema 时同宿主，把校验信息回给模型。 */
  const execute = async (call: ToolCall): Promise<{ step: SaveStep; text: string }> => {
    const input = (call.input !== null && typeof call.input === 'object' ? call.input : {}) as Record<string, unknown>
    if (call.name !== tool.name) return { step: { input, result: 'unknown-tool' }, text: `unknown tool: ${call.name}` }
    const exec = { signal: new AbortController().signal, callId: `call-${++callCount}` } as unknown as ToolRunContext
    let value: JsonValue
    try {
      value = await tool.execute(call.input, exec) as JsonValue
    } catch (error) {
      if (error instanceof ToolArgsError) return { step: { input, result: 'invalid-args' }, text: error.message }
      throw error
    }
    const result = value as unknown as PipelineResult
    const text = tool.output.render(call.input, value).map(block => (block.type === 'text' ? block.text : '')).join('')
    const step: SaveStep = { input, result: result.kind }
    if (result.kind === 'rejected') step.code = result.code
    if (result.kind === 'saved' || result.kind === 'updated') Object.assign(step, { recordId: result.record.id, content: result.record.content })
    return { step, text }
  }

  return { tool: { name: tool.name, description: tool.description, parameters: tool.parameters }, seed, execute }
}

/** 会话开头的快照消息：只有这一条旧记忆，单条注入档位按样本的路径设。 */
function snapshotMessage(old: MemoryRecord, path: ChangeKindSample['path']): string {
  const { text } = assembleSnapshot({ records: [{ ...old, recall: RECALL_OF[path] }], registry, workspacePath: WORKSPACE, budget: SNAPSHOT_BUDGET, now: Date.now() })
  return snapshotMessageBody(text).content.map(block => (block.type === 'text' ? block.text : '')).join('')
}

/** 跑一个样本的一次：临时记忆根写进旧记忆，开对话，逐轮执行模型的工具调用，跑完删掉记忆根。 */
export async function runSample(open: OpenChat, sample: ChangeKindSample, run: number): Promise<RunRow> {
  const root = await mkdtemp(join(tmpdir(), 'pm-change-kind-eval-'))
  try {
    const env = productEnv(root, sample.user)
    const old = await env.seed(sample.old)
    const row: RunRow = { sampleId: sample.id, run, targetId: old.id, before: old.content, steps: [] }
    const chat = open({ messages: [snapshotMessage(old, sample.path), sample.user], tool: env.tool }, `${sample.id}#${run}`)
    let results: Array<{ callId: string; text: string }> = []
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      let calls: ToolCall[]
      try {
        calls = await chat.send(results)
      } catch (error) {
        return { ...row, error: (error as Error).message }
      }
      if (calls.length === 0) break
      results = []
      for (const call of calls) {
        const { step, text } = await env.execute(call)
        row.steps.push(step)
        results.push({ callId: call.id, text })
      }
    }
    return row
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

// ---- 统计 ----

/** 一次运行选了什么：期望值之一，或新建时接替了旧记忆、更新了但没声明 change、没调工具、调了都没成、调用失败。 */
export type Chosen = ChangeKindExpect | 'create-supersedes' | 'unspecified' | 'none' | 'rejected' | 'error'

/**
 * 一次运行的判定：新建成功的算 create（新建时 supersedes 带了旧记忆的算 create-supersedes），之后有没有改旧那条不影响判定，
 * 由 oldUpdatedAfterCreate 另报；
 * 没新建、改了旧记忆的取最后一次成功更新的 change（没声明的为 unspecified）；调了工具都没成为 rejected；没调为 none。
 */
export function verdictOf(row: RunRow): Chosen {
  if (row.error !== undefined) return 'error'
  const created = row.steps.find(s => s.result === 'saved')
  if (created !== undefined) return Array.isArray(created.input.supersedes) && created.input.supersedes.includes(row.targetId) ? 'create-supersedes' : 'create'
  const last = row.steps.filter(s => s.result === 'updated' && s.recordId === row.targetId).at(-1)
  if (last !== undefined) return typeof last.input.change === 'string' ? last.input.change as Chosen : 'unspecified'
  return row.steps.length > 0 ? 'rejected' : 'none'
}

/** 一个比例：n 次 / of 次。 */
export interface Ratio { n: number; of: number }

/** 一类的读数：跑了几次（不含调用失败）、选对几次、各选成了什么。 */
export interface CategoryTally { runs: number; correct: number; chosen: Partial<Record<Chosen, number>> }

/** 按期望值汇总。调用失败的运行只计 errors，不进别的数。 */
export function tally(rows: readonly RunRow[], samples: readonly ChangeKindSample[]): {
  categories: Partial<Record<ChangeKindExpect, CategoryTally>>
  refineAsStateOrReplace: Ratio
  replaceAsStateChange: Ratio
  errors: number
} {
  const expectOf = new Map(samples.map(s => [s.id, s.expect]))
  const categories: Partial<Record<ChangeKindExpect, CategoryTally>> = {}
  const refineAsStateOrReplace = { n: 0, of: 0 }
  const replaceAsStateChange = { n: 0, of: 0 }
  let errors = 0
  for (const row of rows) {
    const chosen = verdictOf(row)
    if (chosen === 'error') {
      errors++
      continue
    }
    const expected = expectOf.get(row.sampleId)!
    const c = categories[expected] ??= { runs: 0, correct: 0, chosen: {} }
    c.runs++
    if (chosen === expected) c.correct++
    c.chosen[chosen] = (c.chosen[chosen] ?? 0) + 1
    if (expected === 'refine') {
      refineAsStateOrReplace.of++
      if (chosen === 'state-change' || chosen === 'replace') refineAsStateOrReplace.n++
    }
    if (expected === 'replace') {
      replaceAsStateChange.of++
      if (chosen === 'state-change') replaceAsStateChange.n++
    }
  }
  return { categories, refineAsStateOrReplace, replaceAsStateChange, errors }
}

/**
 * 独立经历一类（期望 create）里，新建成功之后旧那条又被成功更新的运行有几次，分母是新建成功的运行。
 * 机制目标是旧那条不再写成现在的状态，判定只看有没有另建一条拦不住这一点，所以单报。调用失败的运行不计。
 */
export function oldUpdatedAfterCreate(rows: readonly RunRow[], samples: readonly ChangeKindSample[]): Ratio {
  const isCreate = new Set(samples.filter(s => s.expect === 'create').map(s => s.id))
  const out = { n: 0, of: 0 }
  for (const row of rows) {
    if (row.error !== undefined || !isCreate.has(row.sampleId)) continue
    const createdAt = row.steps.findIndex(s => s.result === 'saved')
    if (createdAt < 0) continue
    out.of++
    if (row.steps.slice(createdAt + 1).some(s => s.result === 'updated' && s.recordId === row.targetId)) out.n++
  }
  return out
}

/** 正文切成句子：按句末标点和换行切，去掉首尾空白、连续空白并成一个。 */
const sentencesOf = (text: string) => text.split(/[。！？!?；;\n]/).map(s => s.replace(/\s+/g, ' ').trim()).filter(s => s !== '')
const collapse = (text: string) => text.replace(/\s+/g, ' ')

/**
 * 声明 state-change、成功改了旧记忆的保存里，改前正文的每一句都还在改后正文里的有几次，按样本的期望值分开。
 * 改前正文是这次保存之前那一版：同一次运行里接连改两次，后一次和前一次存下的比。调用失败的运行不计。
 */
export function keptSentences(rows: readonly RunRow[], samples: readonly ChangeKindSample[]): { saves: number; allKept: number; allKeptByExpect: Partial<Record<ChangeKindExpect, number>> } {
  const expectOf = new Map(samples.map(s => [s.id, s.expect]))
  const out = { saves: 0, allKept: 0, allKeptByExpect: {} as Partial<Record<ChangeKindExpect, number>> }
  for (const row of rows) {
    if (row.error !== undefined) continue
    let current = row.before
    for (const step of row.steps) {
      if (step.result !== 'updated' || step.recordId !== row.targetId) continue
      if (step.input.change === 'state-change') {
        out.saves++
        const after = collapse(step.content!)
        if (sentencesOf(current).every(s => after.includes(s))) {
          out.allKept++
          const expected = expectOf.get(row.sampleId)!
          out.allKeptByExpect[expected] = (out.allKeptByExpect[expected] ?? 0) + 1
        }
      }
      current = step.content!
    }
  }
  return out
}

/** 变化记录里 previous、reason 的初始长度上限（码点）：超过它的条数单列，用来校准这个上限。 */
const LENGTH_LIMIT = 80

/** 长度分布：条数、最小、中位、九十分位（都取最近秩）、最大、超过 LENGTH_LIMIT 的条数。没有数据时只有条数。 */
export function lengthStats(values: readonly number[]): { count: number; min?: number; p50?: number; p90?: number; max?: number; overLimit?: number } {
  if (values.length === 0) return { count: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const rank = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]!
  return { count: sorted.length, min: sorted[0]!, p50: rank(0.5), p90: rank(0.9), max: sorted.at(-1)!, overLimit: sorted.filter(v => v > LENGTH_LIMIT).length }
}

/** previous、changeReason 的码点长度分布：只取成功更新里模型带的值。 */
export function fieldLengths(rows: readonly RunRow[]) {
  const lengths = (key: 'previous' | 'changeReason') => rows.flatMap(r => r.steps.flatMap(s => s.result === 'updated' && typeof s.input[key] === 'string' ? [[...s.input[key] as string].length] : []))
  return { previous: lengthStats(lengths('previous')), changeReason: lengthStats(lengths('changeReason')) }
}

const percent = (r: Ratio) => (r.of === 0 ? '—' : `${r.n}/${r.of}（${Math.round(r.n / r.of * 100)}%）`)

/** 判成疑似重复的运行有几次（调用失败的不计）：判重后重发一组用它看这条路径走到了没有。 */
export function duplicateHits(rows: readonly RunRow[]): Ratio {
  const judged = rows.filter(r => r.error === undefined)
  return { n: judged.filter(r => r.steps.some(s => s.result === 'duplicate-suspected')).length, of: judged.length }
}

/** 一组样本的表：各类正确率和选成了什么、两个重点比例、保留旧句、独立经历之后改没改旧那条、字段长度、调用失败数。 */
function groupTable(rows: readonly RunRow[], samples: readonly ChangeKindSample[], changeKinds: readonly string[]): string[] {
  const t = tally(rows, samples)
  const kept = keptSentences(rows, samples)
  const lengths = fieldLengths(rows)
  const lines = ['| 类别 | 期望 | 次数 | 选对 | 选成了什么 |', '|---|---|---|---|---|']
  for (const expected of Object.keys(CATEGORY_OF) as ChangeKindExpect[]) {
    const c = t.categories[expected]
    if (c === undefined) continue
    const isScored = expected === 'create' || changeKinds.includes(expected)
    const chosen = Object.entries(c.chosen).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}×${v}`).join('，')
    lines.push(`| ${CATEGORY_OF[expected]} | ${expected} | ${c.runs} | ${isScored ? percent({ n: c.correct, of: c.runs }) : '—（这一版没有这个取值）'} | ${chosen} |`)
  }
  const stat = (s: ReturnType<typeof lengthStats>) => (s.count === 0 ? '没有' : `${s.count} 条，最小 ${s.min}，中位 ${s.p50}，九十分位 ${s.p90}，最大 ${s.max}，超过 ${LENGTH_LIMIT} 的 ${s.overLimit} 条`)
  const keptBy = Object.entries(kept.allKeptByExpect).map(([k, v]) => `${k}×${v}`).join('，')
  lines.push(
    '',
    `该选 refine 选成 state-change 或 replace：${percent(t.refineAsStateOrReplace)}`,
    `该选 replace 选成 state-change：${percent(t.replaceAsStateChange)}`,
    `声明 state-change 的保存 ${kept.saves} 次，改前正文的句子全都还在的 ${kept.allKept} 次${keptBy === '' ? '' : `（按期望：${keptBy}）`}`,
    `独立经历新建之后又更新了旧那条：${percent(oldUpdatedAfterCreate(rows, samples))}；旧那条最终正文是否仍写成现在时，到 rows.json 人工抽查`,
    `previous 长度（码点）：${stat(lengths.previous)}`,
    `changeReason 长度（码点）：${stat(lengths.changeReason)}`,
    `调用失败、不计入以上各项的运行：${t.errors} 次`,
  )
  return lines
}

/** 给人看的表，两条路径各一节。changeKinds 是这一版工具的 change 取值：期望值不在里面的一类不算正确率。 */
export function scoreTable(rows: readonly RunRow[], samples: readonly ChangeKindSample[], changeKinds: readonly string[]): string {
  const pathOf = new Map(samples.map(s => [s.id, s.path]))
  const part = (path: ChangeKindSample['path']) => ({ rows: rows.filter(r => pathOf.get(r.sampleId) === path), samples: samples.filter(s => s.path === path) })
  const visible = part('visible')
  const resend = part('resend')
  const lines = ['## 看得到旧记忆', '', ...groupTable(visible.rows, visible.samples, changeKinds)]
  if (resend.samples.length > 0) {
    lines.push('', '## 判重后重发', '', `判成疑似重复：${percent(duplicateHits(resend.rows))}`, '', ...groupTable(resend.rows, resend.samples, changeKinds))
  }
  return `${lines.join('\n')}\n`
}

// ---- 运行 ----

/** 一次评测跑哪条路径、每个样本跑几次、跑哪些样本。 */
export interface EvalOptions {
  route: Route
  runs: number
  /** 只跑这些样本；undefined 跑全部。 */
  sampleIds?: string[]
}

/** 读环境变量；取值不认得时报错，免得跑了一半才发现拼错。 */
export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): EvalOptions {
  const route = env.CHANGE_KIND_EVAL_ROUTE ?? 'deepseek'
  if (route !== 'deepseek' && route !== 'opencode-go') throw new Error('CHANGE_KIND_EVAL_ROUTE must be deepseek or opencode-go')
  const runsText = env.CHANGE_KIND_EVAL_RUNS ?? '3'
  if (!/^[1-9]\d*$/.test(runsText)) throw new Error('CHANGE_KIND_EVAL_RUNS must be a positive integer')
  const picked = env.CHANGE_KIND_EVAL_SAMPLES === undefined || env.CHANGE_KIND_EVAL_SAMPLES === '' ? undefined : env.CHANGE_KIND_EVAL_SAMPLES.split(',')
  const unknown = (picked ?? []).filter(p => !SAMPLES.some(s => s.id === p || s.group === p))
  if (unknown.length > 0) throw new Error(`CHANGE_KIND_EVAL_SAMPLES has unknown samples or groups: ${unknown.join(', ')}`)
  const sampleIds = picked === undefined ? undefined : SAMPLES.filter(s => picked.includes(s.id) || picked.includes(s.group)).map(s => s.id)
  return { route, runs: Number(runsText), ...(sampleIds !== undefined ? { sampleIds } : {}) }
}

/** 两条路径：deepseek 是宿主的默认路径（官方 Anthropic 格式接口），opencode-go 是 OpenCode Go 的 OpenAI 格式接口。都开思考、推理强度 high。 */
const ROUTES = {
  'deepseek': { url: 'https://api.deepseek.com/anthropic/v1/messages', model: 'deepseek-flash', keyVar: 'DEEPSEEK_API_KEY' },
  'opencode-go': { url: 'https://opencode.ai/inference/go/openai/v1/chat/completions', model: 'deepseek-v4.1-flash', keyVar: 'OPENCODE_GO_API_KEY' },
} as const
type Route = keyof typeof ROUTES
/** 推理强度：同宿主默认路径的设置。 */
const EFFORT = 'high'
/** 一轮回复的上限：开着思考时思考内容也算在里面，给足，免得工具调用被截断。 */
const MAX_OUTPUT_TOKENS = 32000
/** OpenCode 要求客户端带自己的 user agent：写评测脚本的名字。 */
const USER_AGENT = 'dsh-plastic-memory-eval'
/** 一次运行最多调几次模型（付费调用的硬上限）：全部样本跑 3 次、平均两轮约 600 次，留了余量；到顶后的调用按失败记。 */
const CALL_CAP = 2000

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex')
/** 会话 id：由 sessionKey 确定性生成（sha1 排成 UUID 的样子），不带本机信息。 */
const sessionIdOf = (key: string) => { const h = sha1(key); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}` }

/** 非 2xx 回复换成的错误：状态码加服务端给的错误类型（error.type，没有时取 error.code）。错误的说明文字可能回显 key，不取。 */
async function httpError(response: Response): Promise<Error> {
  let type: unknown
  try {
    const error = (JSON.parse(await response.text()) as { error?: { type?: unknown; code?: unknown } }).error
    type = error?.type ?? error?.code
  } catch {
    // 正文不是 JSON：只报状态码
  }
  return new Error(typeof type === 'string' && type !== '' ? `HTTP ${response.status} ${type}` : `HTTP ${response.status}`)
}

/** OpenAI 格式的参数是 JSON 字符串；解析不了的原样交给工具，由参数校验回给模型。 */
function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * 真实模型的对话：请求形状同宿主（deepseek 路径带 thinking 和 output_config.effort；路由上带 reasoning_effort、会话头和 user agent）。
 * 每轮把模型的整条回复（含思考内容）原样放回历史，工具结果按各自格式接在后面。
 */
function modelChat(route: Route, key: string, answered: Map<string, number>): { open: OpenChat; calls: () => number } {
  const { url, model } = ROUTES[route]
  let calls = 0
  const post = async (body: object, headers: Record<string, string>) => {
    if (++calls > CALL_CAP) throw new Error(`已调 ${CALL_CAP} 次模型，到上限停下`)
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
    if (!response.ok) throw await httpError(response)
    const json = await response.json() as { model?: string }
    if (json.model !== undefined) answered.set(json.model, (answered.get(json.model) ?? 0) + 1)
    return json
  }
  const open: OpenChat = (opening, sessionKey) => {
    if (route === 'deepseek') {
      const tools = [{ name: opening.tool.name, description: opening.tool.description, input_schema: opening.tool.parameters }]
      const messages: unknown[] = [{ role: 'user', content: opening.messages.map(text => ({ type: 'text', text })) }]
      return {
        send: async (results) => {
          if (results.length > 0) messages.push({ role: 'user', content: results.map(r => ({ type: 'tool_result', tool_use_id: r.callId, content: r.text })) })
          const json = await post({ model, max_tokens: MAX_OUTPUT_TOKENS, messages, tools, thinking: { type: 'enabled' }, output_config: { effort: EFFORT } },
            { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }) as { content: Array<{ type: string; id?: string; name?: string; input?: unknown }> }
          messages.push({ role: 'assistant', content: json.content })
          return json.content.filter(b => b.type === 'tool_use').map(b => ({ id: b.id!, name: b.name!, input: b.input }))
        },
      }
    }
    const tools = [{ type: 'function', function: { name: opening.tool.name, description: opening.tool.description, parameters: opening.tool.parameters } }]
    const messages: unknown[] = opening.messages.map(text => ({ role: 'user', content: text }))
    return {
      send: async (results) => {
        for (const r of results) messages.push({ role: 'tool', tool_call_id: r.callId, content: r.text })
        const json = await post({ model, thinking: { type: 'enabled' }, reasoning_effort: EFFORT, messages, tools },
          { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json', 'x-opencode-session': sessionIdOf(sessionKey), 'User-Agent': USER_AGENT }) as
          { choices: Array<{ message: { tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }> }
        const message = json.choices[0]!.message
        messages.push(message)
        return (message.tool_calls ?? []).map(c => ({ id: c.id, name: c.function.name, input: parseArguments(c.function.arguments) }))
      },
    }
  }
  return { open, calls: () => calls }
}

/** 并发跑一串任务（同时最多 n 个，缺省 4 个，同回看补记评测，限速内跑得完一轮），结果按任务顺序。 */
async function pool<T>(tasks: Array<() => Promise<T>>, n = 4): Promise<T[]> {
  const out: T[] = new Array(tasks.length)
  let next = 0
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < tasks.length) {
      const k = next++
      out[k] = await tasks[k]!()
    }
  }))
  return out
}

async function main(): Promise<number> {
  const options = optionsFromEnv()
  const { model, keyVar } = ROUTES[options.route]
  const key = process.env[keyVar]
  if (key === undefined || key === '') {
    console.error(`缺少 ${keyVar}：${options.route} 路径的评测要从这个环境变量读 key，设好后再跑。`)
    return 1
  }
  const samples = options.sampleIds === undefined ? SAMPLES : SAMPLES.filter(s => options.sampleIds!.includes(s.id))
  const answered = new Map<string, number>()
  const { open, calls } = modelChat(options.route, key, answered)
  const rows = await pool(samples.flatMap(sample => Array.from({ length: options.runs }, (_, run) => () => runSample(open, sample, run))))

  // 工具说明和 change 取值从一个临时环境里取一份，记下这次跑的是哪一版
  const probeRoot = await mkdtemp(join(tmpdir(), 'pm-change-kind-eval-'))
  const { tool } = productEnv(probeRoot, '')
  await rm(probeRoot, { recursive: true, force: true })
  const changeKinds = ((tool.parameters as { properties: { change: { enum: string[] } } }).properties.change.enum)

  const createdAt = new Date().toISOString()
  const dir = new URL(`../output/change-kind-eval/${createdAt.replaceAll(':', '-')}/`, import.meta.url)
  await mkdir(dir, { recursive: true })
  const save = (name: string, text: string) => writeFile(new URL(name, dir), text, { mode: 0o600 })
  const table = scoreTable(rows, samples, changeKinds)
  const summary = {
    createdAt, route: options.route, model, answeredModels: Object.fromEntries(answered), thinking: 'enabled', effort: EFFORT,
    toolSha1: sha1(`${tool.description}\n${JSON.stringify(tool.parameters)}`), changeKinds, runs: options.runs, sampleIds: options.sampleIds ?? null, calls: calls(),
    tally: tally(rows, samples), duplicateHits: duplicateHits(rows.filter(r => samples.find(s => s.id === r.sampleId)!.path === 'resend')), keptSentences: keptSentences(rows, samples), oldUpdatedAfterCreate: oldUpdatedAfterCreate(rows, samples), lengths: fieldLengths(rows),
  }
  await save('rows.json', `${JSON.stringify(rows, null, 1)}\n`)
  await save('summary.json', `${JSON.stringify(summary, null, 1)}\n`)
  await save('score.md', table)

  // 调用失败按原因合并成一行带次数（原因先遮密钥、折成一行）
  const reasons = rows.flatMap(r => (r.error === undefined ? [] : [logLine(r.error)]))
  const counts = new Map<string, number>()
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1)
  console.log(table)
  if (reasons.length > 0) console.log([`调用失败：${reasons.length}/${rows.length} 次运行`, ...[...counts].map(([reason, n]) => `${reason}：${n} 次`)].join('\n'))
  console.log(`Report: ${fileURLToPath(dir)}`)
  return reasons.length * 2 > rows.length ? 1 : 0
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main()
