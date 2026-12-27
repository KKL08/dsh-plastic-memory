import { instructionFixture } from '../helpers/instructions.ts'
import { storeEvidence } from '../helpers/copy-evidence.ts'
import { sidecarSchemas, createPluginEnv } from '../helpers/plugin-env.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STATE_DIR, SidecarStore } from '../../src/storage/sidecar.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { pairBasis } from '../../src/governance/dreams-tiers.ts'
import { conflictFingerprint, suggestionBasis } from '../../src/governance/decisions.ts'
import { copyKey, scanContentFingerprint } from '../../src/governance/changeset.ts'
import { globalDefaultFingerprint } from '../../src/governance/rule-exceptions.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { ViewWriter, collectCheckupView, collectGlobalViews } from '../../src/gui/view-writer.ts'
import { runCheckup, type CheckupRunInput } from '../../src/gui/checkup-run.ts'
import { AUTO_SUGGESTION_LIMIT, CheckupSuggestions, SUGGESTION_ATTEMPT_LIMIT } from '../../src/gui/checkup-suggestions.ts'
import { GUI_VIEW_DIR, GUI_VIEW_FILES, SCOPE_KEYS, checkupKey, pendingViewSchema } from '../../src/gui/contract.ts'
import type { Scope } from '../../src/scope.ts'
import { record } from '../helpers/record.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import type { ReadEventFn } from '../../src/tools/source.ts'
import type { InstructionFiles } from '../../src/governance/instructions.ts'
import { instructionsOf } from '../helpers/instructions.ts'
import { clearReadFaults, failRead } from '../helpers/read-faults.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

// 体检之后的后续段（处理建议）：真实临时目录（FileTable + .state 侧表 + 视图文件），一次体检和后续段都用真的；
// 只把进程边界换掉：宿主模型（假 llm，内容检查和建议各一种回法）、读指令文件（按作用域给固定内容，测试里可改）、心跳计时、时钟。

const NOW = 10 * RETENTION_MS
const WS = '/tmp/pm-sg-ws'
const OTHER_WS = '/tmp/pm-sg-other'
const GLOBAL = { kind: 'global' as const }
const PROJECT = { kind: 'workspace' as const, workspacePath: WS }
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const quietLog = { info() {}, warn() {}, error() {} }
const schemas = sidecarSchemas

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-checkup-sg-')) })
afterEach(async () => {
  await clearReadFaults()
  await rm(root, { recursive: true, force: true })
})

/** 生成建议的提示词（system）里有这句（横向、垂直各一句）；内容检查的没有。 */
const isSuggestionCall = (input: { system: string }) => input.system.includes('两条互相矛盾的记忆') || input.system.includes('长期记忆和项目指令文件')

type Reply = string | { code: string } | 'wait'

/**
 * 假模型：内容检查报 conflicts 里、这次输入里双方都在的冲突，用量 100；生成建议按 suggest 回（缺省「保留 A」），用量 30。
 * 'wait' 一直等到 release()（不理会取消信号：模型在取消之后才回来）；{ code } 按宿主错误码抛错。
 */
function fakeModel(conflicts: Array<[string, string] | [string]>, suggest: (user: string, n: number) => Reply = () => JSON.stringify({ action: 'keep-a', reason: '以 A 为准' })) {
  const suggestCalls: string[] = []
  let scanCalls = 0
  let release: (() => void) | undefined
  let started: (() => void) | undefined
  let isStarted = new Promise<void>(resolve => { started = resolve })
  const llm: SemanticLlm = {
    model: 'm-test',
    complete: async (input, signal, onUsage) => {
      if (!isSuggestionCall(input)) {
        scanCalls++
        onUsage?.(100)
        const findings = conflicts.filter(ids => ids.every(id => input.user.includes(id)))
          .map(memoryIds => ({ type: 'conflict', memoryIds, summary: '说法矛盾', suggestedAction: '请裁决', ...(memoryIds.length === 1 ? { rule: 'R1', baselineRef: 'AGENTS.md：包管理' } : {}) }))
        return JSON.stringify({ findings })
      }
      suggestCalls.push(input.user)
      const reply = suggest(input.user, suggestCalls.length)
      expect(signal === undefined || signal instanceof AbortSignal).toBe(true)
      if (reply === 'wait') {
        const gate = new Promise<void>(resolve => { release = resolve })
        started?.()
        await gate
        isStarted = new Promise<void>(resolve => { started = resolve })
        onUsage?.(30)
        return JSON.stringify({ action: 'keep-b', reason: '迟到的' })
      }
      onUsage?.(30)
      if (typeof reply === 'object') throw Object.assign(new Error(`host ${reply.code}`), { code: reply.code })
      return reply
    },
  }
  return { llm, suggestCalls, scanCalls: () => scanCalls, release: () => release?.(), started: () => isStarted }
}

/** 测试里自动体检一次补几条（产品缺省见 AUTO_SUGGESTION_LIMIT）。 */
const LIMIT = 2

function env(opts: { readEvent?: ReadEventFn; autoLimit?: number } = {}) {
  const clock = { now: NOW }
  const sidecar = new SidecarStore({ root, schemas, now: () => clock.now, log: quietLog })
  const { store, decisions, ignores, checkups, autoCheckups } = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, now: () => clock.now }, { log: quietLog })
  const cache = sidecar.scanCache
  let suggestions!: CheckupSuggestions
  // 梦境开关表：用例不打开时没有范围开着梦境
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
  const writer = new ViewWriter({
    memoryRoot: root, log: quietLog,
    collect: () => collectGlobalViews({
      dreams, store, decisions, cache, ignores, checkups, autoCheckups, registry, memoryRoot: root, now: () => clock.now, log: quietLog,
      generatingSuggestions: () => suggestions.generatingIds(),
    }),
    collectCheckups: () => collectCheckupView({ store, checkups, autoCheckups, cache, now: () => clock.now }),
    now: () => clock.now, sleep: async () => {}, lock: sidecar.lock,
  })
  const warnings: unknown[][] = []
  const log = { info() {}, error() {}, warn: (...args: unknown[]) => { warnings.push(args) } }
  /** 各作用域的指令文件（键：global 或项目路径），测试里随时改；没列出的按没有指令文件。 */
  const files: Record<string, string | InstructionFiles> = {}
  const instructions = instructionsOf(files)
  suggestions = new CheckupSuggestions({ dreams, store, decisions, checkups, views: writer, instructions, now: () => clock.now, log, ...(opts.readEvent !== undefined ? { getReadEvent: () => opts.readEvent! } : {}), ...(opts.autoLimit !== undefined ? { autoLimit: opts.autoLimit } : {}) })
  const heartbeat = () => () => {}
  /** 一次体检（手动缺省），做完后接着跑后续段；返回体检结果和后续段（不等它）。 */
  const checkup = async (input: Partial<CheckupRunInput> & Pick<CheckupRunInput, 'llm'>, signal?: AbortSignal) => {
    const target = input.target ?? { kind: 'all' as const }
    const by = input.by ?? 'manual'
    const outcome = await runCheckup({ by, ...input, target }, {
      scan: { store, registry, decisions, cache, ignores, instructions }, checkups, views: writer, interval: heartbeat, now: () => clock.now, log: quietLog,
    })
    const followUp = suggestions.run({ target, by, llm: input.llm, outcome, ...(signal !== undefined ? { signal } : {}) })
    return { outcome, followUp }
  }
  const readPending = async () => pendingViewSchema.parse(JSON.parse(await readFile(join(root, GUI_VIEW_DIR, GUI_VIEW_FILES.pending), 'utf8')))
  const conflictItems = async () => (await readPending()).items.flatMap(i => (i.kind === 'conflict-horizontal' ? [i] : []))
  const verticalItems = async () => (await readPending()).items.flatMap(i => (i.kind === 'conflict-vertical' ? [i] : []))
  const entryOf = async (a: string, b: string) => (await decisions.list()).find(d => d.memoryIds.join() === [a, b].join())
  const lastResult = async (key: string) => (await checkups.list()).find(r => r.id === key)?.lastResult
  return { dreams, clock, sidecar, store, decisions, checkups, suggestions, writer, warnings, files, instructions, checkup, readPending, conflictItems, verticalItems, entryOf, lastResult }
}
type Env = ReturnType<typeof env>

/** 一对冲突的两条记忆（全局，或某个项目），A 先建；content 带 id，内容检查的假模型据它认出这一对。 */
async function seedPair(e: Env, a: string, b: string, opts: { workspacePath?: string; contentA?: string } = {}) {
  const scoped = opts.workspacePath === undefined ? {} : { scope: 'workspace' as const, workspacePath: opts.workspacePath }
  await e.store.create(record({ id: a, name: `${a} 名`, content: opts.contentA ?? `${a}：用 pnpm`, ...scoped }))
  await e.store.create(record({ id: b, name: `${b} 名`, content: `${b}：用 npm`, ...scoped }))
}

describe('「几个项目另有规定」卡', () => {
  it.each(['manual', 'auto'] as const)('%s体检之后补建议：不给这张卡生成，条目一字不改，别的冲突照常补', async (by) => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    const m = fakeModel([['mem_a', 'mem_b']])
    // 先跑一次体检挂上那对冲突、补上它的建议，再放进卡；后续段直接接这次体检的结果跑
    const { outcome, followUp } = await e.checkup({ llm: m.llm })
    await followUp
    const g = record({ id: 'mem_g', name: 'mem_g 名', content: '注释用中文' })
    await e.store.create(g)
    const fp = scanContentFingerprint(g)
    const card: PendingDecision = {
      id: 'pd_gd', kind: 'global-default', memoryIds: [g.id], summary: '另有规定', firstSeenAt: NOW - 1, workspaces: ['global'],
      fingerprint: globalDefaultFingerprint(fp, [WS, OTHER_WS]), memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: g.id })]: fp },
      defaultProjects: [WS, OTHER_WS].map(workspace => ({ workspace, counterparts: [{ kind: 'rule' as const, file: 'AGENTS.md', quote: '注释用英文' }], moreCount: 0 })),
    }
    await e.sidecar.pending.put(card.id, card)
    const before = m.suggestCalls.length
    await e.suggestions.run({ target: { kind: 'all' }, by, llm: m.llm, outcome })
    expect(m.suggestCalls.slice(before).filter(u => u.includes('注释用中文'))).toEqual([])
    expect(await e.decisions.get(card.id)).toEqual(card)
    // 补建议这一段没有因为这张卡出错
    expect(e.warnings).toEqual([])
  })
})

describe('手动体检之后补上建议', () => {
  it('体检结果和冲突卡先出（卡上带「正在生成」），建议随后补上；全部补完后用量记进这次体检的结果，标记清掉', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    const m = fakeModel([['mem_a', 'mem_b']], () => 'wait')
    const { outcome, followUp } = await e.checkup({ llm: m.llm })
    expect(outcome).toMatchObject({ kind: 'done', usageTokens: 100 })
    // 体检的结果已经记下（用量只有内容检查的那次）；冲突卡已出，建议还在生成
    expect((await e.lastResult(SCOPE_KEYS.all))?.usageTokens).toBe(100)
    await m.started()
    expect(await e.conflictItems()).toEqual([expect.objectContaining({ isGeneratingSuggestion: true, noSuggestion: { code: 'not-generated' } })])

    m.release()
    await followUp
    const [item] = await e.conflictItems()
    expect(item).toMatchObject({ suggestion: { action: 'keep-b', reason: '迟到的', isSourced: false } })
    expect(item).not.toHaveProperty('isGeneratingSuggestion')
    const entry = await e.entryOf('mem_a', 'mem_b')
    expect(entry?.suggestion?.action).toBe('keep-b')
    expect(entry?.suggestionAttempts).toEqual({ fingerprint: entry?.fingerprint, count: 1 })
    expect((await e.lastResult(SCOPE_KEYS.all))?.usageTokens).toBe(130)
  })

  it('全部体检记结果时一个项目的体检记录读取失败：「全部」那条照记，生成建议的用量照样补记上', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    await e.store.create(record({ id: 'mem_w', scope: 'workspace', workspacePath: WS }))
    const m = fakeModel([['mem_a', 'mem_b']])
    // 完成记录写好了，记最近一次结果时才读不出
    let fault: ReturnType<typeof failRead> | undefined
    const recordResults = e.checkups.recordResults.bind(e.checkups)
    e.checkups.recordResults = async (results) => {
      fault = failRead(join(root, STATE_DIR, 'checkups', `${createHash('sha1').update(checkupKey(PROJECT)).digest('hex')}.json`))
      return recordResults(results)
    }
    await (await e.checkup({ llm: m.llm })).followUp
    expect(fault?.failed).toBe(1)
    expect(await e.lastResult(checkupKey(PROJECT))).toBeUndefined()
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestion?.action).toBe('keep-a')
    const scanned = 100 * m.scanCalls()
    expect((await e.lastResult(SCOPE_KEYS.all))?.usageTokens).toBe(scanned + 30)
  })

  it('同一对两条内容没变，再体检不再调用模型生成建议', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    const m = fakeModel([['mem_a', 'mem_b']])
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(1)
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(1)
    expect(m.scanCalls()).toBe(2)
  })

  it('手动体检不设条数上限，先旧后新；含高危密钥的不发给模型', async () => {
    // 每补一条都重写一次待处理视图，冲突多了测试就慢：自动体检的名额设成 2，4 对就够看出手动不受它限制
    const e = env({ autoLimit: LIMIT })
    const pairs: Array<[string, string]> = []
    for (let i = 0; i < LIMIT + 2; i++) {
      const pair: [string, string] = [`mem_${i}a`, `mem_${i}b`]
      await seedPair(e, ...pair)
      // 先挂账的算旧：按 i 的顺序挂
      await e.decisions.upsert({ memoryIds: pair, summary: '说法矛盾' }, NOW - 1000 + i)
      pairs.push(pair)
    }
    await seedPair(e, 'mem_sa', 'mem_sb', { contentA: `mem_sa：token ${FAKE_SECRET.github}` })
    const m = fakeModel([...pairs, ['mem_sa', 'mem_sb']])
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(LIMIT + 2)
    expect(m.suggestCalls.map(u => /mem_(\d+)a/.exec(u)?.[1])).toEqual(pairs.map((_, i) => String(i)))
    const items = await e.conflictItems()
    expect(items.filter(i => i.suggestion !== undefined)).toHaveLength(LIMIT + 2)
    expect(items.find(i => i.left?.id === 'mem_sa')?.noSuggestion).toEqual({ code: 'has-secret' })
  })

  it('只给这次体检范围内的冲突生成：项目体检不碰别的项目的冲突', async () => {
    const e = env()
    await seedPair(e, 'mem_pa', 'mem_pb', { workspacePath: WS })
    await seedPair(e, 'mem_oa', 'mem_ob', { workspacePath: OTHER_WS })
    await seedPair(e, 'mem_ga', 'mem_gb')
    const m = fakeModel([['mem_pa', 'mem_pb'], ['mem_oa', 'mem_ob'], ['mem_ga', 'mem_gb']])
    // 先全库体检挂上三对（不跑后续段），再只查本项目
    await runCheckup({ by: 'manual', target: { kind: 'all' }, llm: fakeModel([['mem_pa', 'mem_pb'], ['mem_oa', 'mem_ob'], ['mem_ga', 'mem_gb']], () => '不是 JSON').llm }, {
      scan: { store: e.store, registry, decisions: e.decisions, cache: e.sidecar.scanCache, ignores: new AdviceIgnoreStore(e.sidecar.adviceIgnores), instructions: e.instructions },
      checkups: e.checkups, views: e.writer, interval: () => () => {}, now: () => e.clock.now, log: quietLog,
    })
    await (await e.checkup({ llm: m.llm, target: PROJECT })).followUp
    // 项目体检读全局加本项目：本项目和全局的两对都在范围里
    expect(m.suggestCalls.map(u => /mem_(\w)a/.exec(u)?.[1]).sort()).toEqual(['g', 'p'])
    expect((await e.entryOf('mem_oa', 'mem_ob'))?.suggestion).toBeUndefined()
    // 用量补记在这次体检的范围键上
    expect((await e.lastResult(checkupKey(PROJECT)))?.usageTokens).toBe(100 + 2 * 30)
  })

  it('这次体检里模型用不了、或语义扫描失败：不跑这一段，也不计尝试次数', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '说法矛盾' }, NOW)
    const calls: string[] = []
    const failing = (code: string | undefined): SemanticLlm => ({
      complete: async (input) => {
        calls.push(isSuggestionCall(input) ? 'suggest' : 'scan')
        if (code !== undefined) throw Object.assign(new Error(`host ${code}`), { code })
        return '不是 JSON'
      },
    })
    const unavailable = await e.checkup({ llm: failing('AUTH') })
    expect(unavailable.outcome).toMatchObject({ kind: 'done', notes: expect.arrayContaining([expect.objectContaining({ code: 'model-unavailable' })]) })
    await unavailable.followUp
    const semanticFailed = await e.checkup({ llm: failing(undefined) })
    expect(semanticFailed.outcome).toMatchObject({ kind: 'done', notes: expect.arrayContaining([expect.objectContaining({ code: 'semantic-failed' })]) })
    await semanticFailed.followUp
    expect(calls).not.toContain('suggest')
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestionAttempts).toBeUndefined()
    expect((await e.conflictItems())[0]).toMatchObject({ noSuggestion: { code: 'not-generated' } })
  })

  it('生成中模型用不了（宿主报 AUTH）：停下，这一条不写、不计尝试，后面的不再试', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    await seedPair(e, 'mem_c', 'mem_d')
    const m = fakeModel([['mem_a', 'mem_b'], ['mem_c', 'mem_d']], () => ({ code: 'AUTH' }))
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(1)
    for (const entry of await e.decisions.list()) {
      expect(entry.suggestionFailure).toBeUndefined()
      expect(entry.suggestionAttempts).toBeUndefined()
    }
    expect((await e.conflictItems()).map(i => i.noSuggestion?.code)).toEqual(['not-generated', 'not-generated'])
  })

  it('同一冲突指纹体检最多试 2 次：失败、输出不合格式都算；指纹变了从头算', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    const m = fakeModel([['mem_a', 'mem_b']], () => '不是 JSON')
    for (let i = 0; i < SUGGESTION_ATTEMPT_LIMIT + 1; i++) await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(SUGGESTION_ATTEMPT_LIMIT)
    expect((await e.conflictItems())[0]).toMatchObject({ noSuggestion: { code: 'failed', cause: { kind: 'unparseable' } } })
    // 两条内容变了：新的冲突指纹，从头再试
    await e.store.update({ id: 'mem_b' }, r => ({ ...r, content: 'mem_b：用 npm，CI 里也是' }))
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(SUGGESTION_ATTEMPT_LIMIT + 1)
  })

  it('模型判断不了（undecided）：算一次做完的尝试，同样的依据下次体检不再问', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    const m = fakeModel([['mem_a', 'mem_b']], () => JSON.stringify({ action: 'unsure', reason: '分不出哪条对' }))
    await (await e.checkup({ llm: m.llm })).followUp
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(1)
    const entry = await e.entryOf('mem_a', 'mem_b')
    expect(entry?.suggestionAttempts?.count).toBe(1)
    expect((await e.conflictItems())[0]).toMatchObject({ noSuggestion: { code: 'undecided', reason: '分不出哪条对' } })
  })

  it('写入时条目正被别处认领（正在裁决）：这一份丢弃，不记尝试', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    const m = fakeModel([['mem_a', 'mem_b']], () => 'wait')
    const { followUp } = await e.checkup({ llm: m.llm })
    await m.started()
    const entry = (await e.entryOf('mem_a', 'mem_b'))!
    const release = await e.sidecar.pending.claim(entry.id)
    m.release()
    await followUp
    await release!()
    const after = await e.entryOf('mem_a', 'mem_b')
    expect(after?.suggestion).toBeUndefined()
    expect(after?.suggestionAttempts).toBeUndefined()
    expect((await e.conflictItems())[0]).not.toHaveProperty('isGeneratingSuggestion')
  })

  it('生成期间别处已写下当前依据的建议（「补上建议」先写完）：不覆盖，丢掉自己这份', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    const m = fakeModel([['mem_a', 'mem_b']], () => 'wait')
    const { followUp } = await e.checkup({ llm: m.llm })
    await m.started()
    const entry = (await e.entryOf('mem_a', 'mem_b'))!
    const pair = await Promise.all(entry.memoryIds.map(id => e.store.get(id))) as [MemoryRecord, MemoryRecord]
    const { suggestionBasis } = await import('../../src/governance/decisions.ts')
    expect(await e.decisions.writeSuggestion(entry.id, {
      suggestion: { id: 'sg_user', action: 'keep-a', reason: '用户点的', ops: [{ kind: 'keep', memoryId: 'mem_a' }, { kind: 'forget', memoryId: 'mem_b' }], basis: suggestionBasis(entry, pair), isSourced: false, generatedAt: NOW },
    }, id => e.store.get(id), storeEvidence(e.store))).toBe('written')
    m.release()
    await followUp
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestion?.id).toBe('sg_user')
  })

  it('取消（插件卸载）：不等在途的模型调用，不写建议，标记清掉；没回来的那次不计用量', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    const m = fakeModel([['mem_a', 'mem_b']], () => 'wait')
    const controller = new AbortController()
    const { followUp } = await e.checkup({ llm: m.llm }, controller.signal)
    await m.started()
    controller.abort(new DOMException('plugin unloaded', 'AbortError'))
    // 模型还没回来（gate 没开），这一段已经结束
    await followUp
    const entry = await e.entryOf('mem_a', 'mem_b')
    expect(entry?.suggestion).toBeUndefined()
    expect(entry?.suggestionFailure).toBeUndefined()
    expect((await e.conflictItems())[0]).not.toHaveProperty('isGeneratingSuggestion')
    m.release()
    await e.suggestions.whenIdle()
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestion).toBeUndefined()
    expect((await e.lastResult(SCOPE_KEYS.all))?.usageTokens).toBe(100)
  })

  it('后续段出错：只记日志，体检照常算做完（结果、冲突卡都在），标记清掉', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    const m = fakeModel([['mem_a', 'mem_b']])
    const write = e.decisions.writeSuggestion.bind(e.decisions)
    e.decisions.writeSuggestion = async () => { throw new Error('写账本出错') }
    const { outcome, followUp } = await e.checkup({ llm: m.llm })
    await expect(followUp).resolves.toBeUndefined()
    e.decisions.writeSuggestion = write
    expect(outcome.kind).toBe('done')
    expect(e.warnings.map(w => String(w[0]))).toEqual([expect.stringContaining('生成处理建议出错')])
    expect((await e.conflictItems())[0]).toMatchObject({ noSuggestion: { code: 'not-generated' } })
    expect((await e.conflictItems())[0]).not.toHaveProperty('isGeneratingSuggestion')
    // 模型那次调用已经花掉：照常补记
    expect((await e.lastResult(SCOPE_KEYS.all))?.usageTokens).toBe(130)
  })

  it('取消时前面已经生成完的那几条：用量照常补记', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    await seedPair(e, 'mem_c', 'mem_d')
    const m = fakeModel([['mem_a', 'mem_b'], ['mem_c', 'mem_d']], (_user, n) => (n === 1 ? JSON.stringify({ action: 'keep-a', reason: '先到的' }) : 'wait'))
    const controller = new AbortController()
    const { followUp } = await e.checkup({ llm: m.llm }, controller.signal)
    await m.started()
    controller.abort(new DOMException('plugin unloaded', 'AbortError'))
    await followUp
    expect((await e.lastResult(SCOPE_KEYS.all))?.usageTokens).toBe(130)
    m.release()
    await e.suggestions.whenIdle()
  })

  it('取消时出处读取还没回来：不等它，这一段照样结束、标记清掉', async () => {
    let asked!: () => void
    const isAsked = new Promise<void>(resolve => { asked = resolve })
    const e = env({ readEvent: () => { asked(); return new Promise(() => {}) } })
    for (const id of ['mem_a', 'mem_b']) {
      await e.store.create(record({ id, name: `${id} 名`, content: `${id}：用 pnpm`, source: { sessionId: `sess-${id}`, eventRange: [0, 2], sourceMode: 'user-explicit' } }))
    }
    const m = fakeModel([['mem_a', 'mem_b']])
    const controller = new AbortController()
    const { followUp } = await e.checkup({ llm: m.llm }, controller.signal)
    await isAsked
    controller.abort(new DOMException('plugin unloaded', 'AbortError'))
    await followUp
    expect(m.suggestCalls).toHaveLength(0)
    expect((await e.conflictItems())[0]).not.toHaveProperty('isGeneratingSuggestion')
  })

  it('两段交错：前一段收尾时不清掉后一段给同一条加的标记', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    await seedPair(e, 'mem_c', 'mem_d')
    const pairs: Array<[string, string]> = [['mem_a', 'mem_b'], ['mem_c', 'mem_d']]
    // 第一段：第一条答得读不出（记一次失败，仍可再试），第二条等着
    const first = fakeModel(pairs, (_user, n) => (n === 1 ? '读不出的回复' : 'wait'))
    const one = await e.checkup({ llm: first.llm })
    await first.started()
    // 第二段：第二条正被第一段占着，只选中第一条，等着
    const second = fakeModel(pairs, () => 'wait')
    const two = await e.checkup({ llm: second.llm })
    await second.started()
    first.release()
    await one.followUp
    const ab = await e.entryOf('mem_a', 'mem_b')
    expect((await e.conflictItems()).find(i => i.decisionId === ab!.id)).toMatchObject({ isGeneratingSuggestion: true })
    second.release()
    await two.followUp
    expect((await e.conflictItems()).every(i => !('isGeneratingSuggestion' in i))).toBe(true)
  })
})

describe('体检之后的建议也回查出处', () => {
  it('两条都有出处：提示词带两段出处，建议记 isSourced 为真', async () => {
    const readEvent: ReadEventFn = async ({ sessionId }) => ({
      session: { id: sessionId },
      events: [{ type: 'user/message', seq: 1, data: { id: `u-${sessionId}`, role: 'user', content: [{ type: 'text', text: `${sessionId} 里说过的话` }], source: { kind: 'user' } } }],
    })
    const e = env({ readEvent })
    for (const id of ['mem_a', 'mem_b']) {
      await e.store.create(record({ id, name: `${id} 名`, content: `${id}：用 pnpm`, source: { sessionId: `sess-${id}`, eventRange: [0, 2], sourceMode: 'user-explicit' } }))
    }
    const m = fakeModel([['mem_a', 'mem_b']])
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls[0]).toContain('sess-mem_a 里说过的话')
    expect(m.suggestCalls[0]).toContain('sess-mem_b 里说过的话')
    expect((await e.conflictItems())[0]).toMatchObject({ suggestion: { isSourced: true } })
  })
})

describe('自动体检之后补上建议', () => {
  it('一次有名额上限（缺省 10 条），先旧后新；没轮到的记「名额用完」，不调用模型、不算尝试；下一次自动体检接着补', async () => {
    expect(AUTO_SUGGESTION_LIMIT).toBe(10)
    const e = env({ autoLimit: LIMIT })
    const pairs: Array<[string, string]> = []
    for (let i = 0; i < LIMIT + 2; i++) {
      const pair: [string, string] = [`mem_${String(i).padStart(2, '0')}a`, `mem_${String(i).padStart(2, '0')}b`]
      await seedPair(e, ...pair)
      await e.decisions.upsert({ memoryIds: pair, summary: '说法矛盾' }, NOW - 1000 + i)
      pairs.push(pair)
    }
    const m = fakeModel(pairs)
    await (await e.checkup({ llm: m.llm, target: GLOBAL as Scope, by: 'auto' })).followUp
    expect(m.suggestCalls).toHaveLength(LIMIT)
    const items = await e.conflictItems()
    expect(items.slice(0, LIMIT).every(i => i.suggestion !== undefined)).toBe(true)
    expect(items.slice(LIMIT).map(i => i.noSuggestion)).toEqual([{ code: 'quota-exhausted' }, { code: 'quota-exhausted' }])
    const late = await e.entryOf(...pairs[LIMIT]!)
    expect(late?.suggestionAttempts).toBeUndefined()

    await (await e.checkup({ llm: m.llm, target: GLOBAL as Scope, by: 'auto' })).followUp
    expect(m.suggestCalls).toHaveLength(LIMIT + 2)
    expect((await e.conflictItems()).every(i => i.suggestion !== undefined)).toBe(true)
  })
})

describe('垂直冲突（记忆和指令文件）的建议', () => {
  const INSTRUCTIONS = '# AGENTS.md\n包管理统一用 npm'
  const REWRITE = JSON.stringify({ action: 'rewrite', content: 'web/ 目录下用 pnpm，其余照 AGENTS.md 用 npm', summary: 'web 目录用 pnpm', name: 'web 包管理', reason: '记忆管前端目录' })
  const seedVertical = (e: Env) => e.store.create(record({ id: 'mem_v', name: 'mem_v 名', content: 'mem_v：用 pnpm', scope: 'workspace', workspacePath: WS }))

  it('手动体检：按这条记忆所在项目的指令文件生成建议，依据记下指令文件所属和基线指纹；会话在别的项目里也一样', async () => {
    const e = env()
    await seedVertical(e)
    e.files[WS] = INSTRUCTIONS
    e.files[OTHER_WS] = '# AGENTS.md\n别的项目用 yarn'
    const m = fakeModel([['mem_v']], () => REWRITE)
    await (await e.checkup({ llm: m.llm, target: PROJECT, currentWorkspace: OTHER_WS })).followUp
    expect(m.suggestCalls).toHaveLength(1)
    expect(m.suggestCalls[0]).toContain('包管理统一用 npm')
    expect(m.suggestCalls[0]).not.toContain('用 yarn')
    const [entry] = (await e.decisions.list()).filter(d => d.baselineRef !== undefined)
    expect(entry?.suggestion).toMatchObject({ action: 'rewrite', basis: { baseline: { workspace: WS } } })
    expect(entry?.suggestion?.basis.baseline?.fingerprint).toEqual(expect.any(String))
    expect(entry?.suggestionAttempts).toMatchObject({ count: 1 })
    expect((await e.verticalItems())[0]).toMatchObject({ suggestion: { action: 'rewrite', baselineWorkspace: WS } })

    // 指令文件没变、记忆没变：再体检不再调用模型
    await (await e.checkup({ llm: m.llm, target: PROJECT })).followUp
    expect(m.suggestCalls).toHaveLength(1)
  })

  it('指令文件里矛盾的那条规则改过：按新规则重新生成；只加了别的规则不重新生成', async () => {
    const e = env()
    await seedVertical(e)
    e.files[WS] = INSTRUCTIONS
    const m = fakeModel([['mem_v']], () => REWRITE)
    await (await e.checkup({ llm: m.llm, target: PROJECT })).followUp
    e.files[WS] = `${INSTRUCTIONS}\n# CLAUDE.md\n补充`
    await (await e.checkup({ llm: m.llm, target: PROJECT })).followUp
    expect(m.suggestCalls).toHaveLength(1)
    e.files[WS] = '# AGENTS.md\n包管理统一用 npm，锁文件要提交'
    await (await e.checkup({ llm: m.llm, target: PROJECT })).followUp
    expect(m.suggestCalls).toHaveLength(2)
    expect(m.suggestCalls[1]).toContain('锁文件要提交')
  })

  it.each([
    ['不存在', undefined],
    ['取不到', { kind: 'unavailable', reason: 'EACCES' } as const],
  ])('这条记忆对应的指令文件%s：不调用模型，记「缺基线」、不算尝试；视图原因码是缺基线；有了指令文件再体检照常生成', async (_case, missing) => {
    const e = env()
    await seedVertical(e)
    await e.decisions.upsert({ memoryIds: ['mem_v'], baselineRef: 'AGENTS.md：包管理', summary: '与基线矛盾', workspaces: [WS] }, NOW - 1000)
    if (missing !== undefined) e.files[WS] = missing
    const m = fakeModel([], () => REWRITE)
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(0)
    const [entry] = (await e.decisions.list()).filter(d => d.baselineRef !== undefined)
    expect(entry?.suggestionFailure?.cause).toEqual({ kind: 'no-baseline' })
    expect(entry?.suggestionAttempts).toBeUndefined()
    expect((await e.verticalItems())[0]?.noSuggestion).toEqual({ code: 'no-baseline' })

    e.files[WS] = INSTRUCTIONS
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(1)
    expect((await e.verticalItems())[0]).toMatchObject({ suggestion: { action: 'rewrite' } })
  })

  it('缺基线时不盖住已有的建议（视图只核对记忆那一半，卡上照常显示）', async () => {
    const e = env()
    await seedVertical(e)
    e.files[WS] = INSTRUCTIONS
    const m = fakeModel([['mem_v']], () => REWRITE)
    await (await e.checkup({ llm: m.llm, target: PROJECT })).followUp
    // 指令文件删了：扫不出垂直冲突（假模型这次不报它）
    delete e.files[WS]
    await (await e.checkup({ llm: fakeModel([], () => REWRITE).llm })).followUp
    const [entry] = (await e.decisions.list()).filter(d => d.baselineRef !== undefined)
    expect(entry?.suggestion).toMatchObject({ action: 'rewrite' })
    expect(entry?.suggestionFailure).toBeUndefined()
  })

  it('自动体检也给垂直冲突生成建议，计入每次的名额', async () => {
    const e = env({ autoLimit: LIMIT })
    await seedVertical(e)
    e.files[WS] = INSTRUCTIONS
    await seedPair(e, 'mem_pa', 'mem_pb', { workspacePath: WS })
    await seedPair(e, 'mem_qa', 'mem_qb', { workspacePath: WS })
    const m = fakeModel([['mem_v'], ['mem_pa', 'mem_pb'], ['mem_qa', 'mem_qb']], user => (user.includes('mem_v') ? REWRITE : JSON.stringify({ action: 'keep-a', reason: '以 A 为准' })))
    await (await e.checkup({ llm: m.llm, target: PROJECT, by: 'auto' })).followUp
    expect(m.suggestCalls).toHaveLength(LIMIT)
    const entries = (await e.decisions.list()).filter(d => d.memoryIds.some(id => ['mem_v', 'mem_pa', 'mem_qa'].includes(id)))
    expect(entries.filter(d => d.suggestion !== undefined)).toHaveLength(LIMIT)
    expect(entries.filter(d => d.suggestionFailure?.cause.kind === 'quota-exhausted')).toHaveLength(1)
    expect(m.suggestCalls.some(u => u.includes('包管理统一用 npm'))).toBe(true)
  })

  describe('升级前按某个项目的指令文件扫出的全局记忆条目（还没被覆盖全局的体检清掉）', () => {
    const GLOBAL_TEXT = '# AGENTS.md\n注释用英文'
    const PROJECT_TEXT = `${GLOBAL_TEXT}\n# 项目 AGENTS.md\n用 pnpm`
    async function seedLegacy(e: Env) {
      e.files.global = GLOBAL_TEXT
      e.files[WS] = PROJECT_TEXT
      const g = record({ id: 'mem_g', name: 'mem_g 名', content: 'mem_g：注释用中文' })
      await e.store.create(g)
      const { entry } = await e.decisions.upsert({ memoryIds: ['mem_g'], baselineRef: 'AGENTS.md：注释语言', summary: '与基线矛盾', workspaces: ['global'], fingerprint: conflictFingerprint([(await e.store.get('mem_g'))!], instructionFixture(PROJECT_TEXT).texts) }, NOW - 1000)
      return entry
    }

    it.each([['手动', 'manual'], ['自动', 'auto']] as const)('单项目%s体检的后续段：不拿全局层生成建议，记「缺基线」、不算尝试、不占名额', async (_, by) => {
      const e = env({ autoLimit: 1 })
      await seedLegacy(e)
      await seedPair(e, 'mem_pa', 'mem_pb', { workspacePath: WS })
      const m = fakeModel([['mem_pa', 'mem_pb']])
      await (await e.checkup({ llm: m.llm, target: PROJECT, by })).followUp
      expect(m.suggestCalls.every(u => !u.includes('mem_g'))).toBe(true)
      const legacy = (await e.decisions.list()).find(d => d.memoryIds[0] === 'mem_g')
      expect(legacy?.suggestionFailure?.cause).toEqual({ kind: 'no-baseline' })
      expect(legacy?.suggestionAttempts).toBeUndefined()
      expect((await e.entryOf('mem_pa', 'mem_pb'))?.suggestion).toMatchObject({ action: 'keep-a' })
    })

    it('覆盖全局的体检留着遗留条目、对着全局层的规则另挂一条：新条目照常生成建议，提示词里是全局层', async () => {
      const e = env()
      const legacy = await seedLegacy(e)
      const m = fakeModel([['mem_g']], () => JSON.stringify({ action: 'delete', reason: '以指令文件为准' }))
      await (await e.checkup({ llm: m.llm, target: { kind: 'global' } })).followUp
      expect(await e.decisions.get(legacy.id)).toBeDefined()
      const [entry] = (await e.decisions.list()).filter(d => d.memoryIds[0] === 'mem_g' && d.baselineTarget !== undefined)
      expect(entry?.baselineTarget?.layer).toBe('global')
      expect(entry?.fingerprint).toBe(conflictFingerprint([(await e.store.get('mem_g'))!], [entry!.baselineTarget!.ruleId]))
      expect(m.suggestCalls).toHaveLength(1)
      expect(m.suggestCalls[0]).toContain('注释用英文')
      expect(m.suggestCalls[0]).not.toContain('用 pnpm')
      expect(entry?.suggestion).toMatchObject({ action: 'delete', basis: { baseline: { workspace: 'global' } } })
    })
  })

  it('垂直冲突的记忆含高危密钥：不发给模型', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_v', name: 'mem_v 名', content: `mem_v：用 pnpm ${FAKE_SECRET.github}`, scope: 'workspace', workspacePath: WS }))
    await e.decisions.upsert({ memoryIds: ['mem_v'], baselineRef: 'AGENTS.md：包管理', summary: '与基线矛盾' }, NOW - 1000)
    e.files[WS] = INSTRUCTIONS
    const m = fakeModel([], () => REWRITE)
    await (await e.checkup({ llm: m.llm, target: PROJECT })).followUp
    expect(m.suggestCalls).toHaveLength(0)
  })
})

describe('开了记忆梦境的范围里：手动体检照常补建议，自动体检之后不补', () => {
  /** 全局开了梦境、项目没开：一对全局冲突、一对项目冲突，都还没有建议。 */
  async function seedSplit(e: Env) {
    await seedPair(e, 'mem_a', 'mem_b')
    await seedPair(e, 'mem_p', 'mem_q', { workspacePath: WS })
    const read = (id: string, at?: string) => e.store.get(id, at === undefined ? {} : { workspacePath: at }) as Promise<MemoryRecord>
    const [a, b, p, q] = await Promise.all([read('mem_a'), read('mem_b'), read('mem_p', WS), read('mem_q', WS)])
    await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([a, b]) }, NOW - 2000)
    await e.decisions.upsert({ memoryIds: ['mem_p', 'mem_q'], workspaces: [WS, WS], summary: '矛盾', fingerprint: conflictFingerprint([p, q]) }, NOW - 1000)
    await e.dreams.setEnabled(GLOBAL, true)
  }

  it('同一份数据，项目的手动体检之后给全局那一对补建议', async () => {
    const e = env()
    await seedSplit(e)
    const m = fakeModel([])
    await e.suggestions.run({ target: PROJECT, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
    expect(m.suggestCalls).toHaveLength(2)
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestion).toBeDefined()
    expect((await e.entryOf('mem_p', 'mem_q'))?.suggestion).toBeDefined()
  })

  it('同一份数据，项目的自动体检之后不给全局那一对补建议，也不记失败；项目那一对照常补', async () => {
    const e = env()
    await seedSplit(e)
    const m = fakeModel([])
    await e.suggestions.run({ target: PROJECT, by: 'auto', llm: m.llm, outcome: { kind: 'done', notes: [] } })
    expect(m.suggestCalls).toHaveLength(1)
    expect(m.suggestCalls[0]).toContain('mem_p')
    const skipped = await e.entryOf('mem_a', 'mem_b')
    expect(skipped?.suggestion).toBeUndefined()
    expect(skipped?.suggestionFailure).toBeUndefined()
    expect((await e.entryOf('mem_p', 'mem_q'))?.suggestion).toBeDefined()
  })

  it('手动体检查出的横向冲突照常生成建议', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    await e.dreams.setEnabled(GLOBAL, true)
    const m = fakeModel([['mem_a', 'mem_b']])
    await (await e.checkup({ llm: m.llm })).followUp
    expect(m.suggestCalls).toHaveLength(1)
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestion).toMatchObject({ action: 'keep-a' })
  })

  it('范围内未处理的横向冲突都补上：开梦境前留下的、梦境核实过拿不准的、一条全局一条项目的；重要、等你定的不补', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    await seedPair(e, 'mem_c', 'mem_d')
    await e.store.create(record({ id: 'mem_p', name: 'mem_p 名', content: 'mem_p：用 yarn', scope: 'workspace', workspacePath: WS }))
    const read = (id: string, at?: string) => e.store.get(id, at === undefined ? {} : { workspacePath: at }) as Promise<MemoryRecord>
    const [a, b, c, d, p] = await Promise.all([read('mem_a'), read('mem_b'), read('mem_c'), read('mem_d'), read('mem_p', WS)])
    // 开梦境前就挂着的一对
    await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([a, b]) }, NOW - 3000)
    // 梦境核实过、拿不准的一对
    const { entry: reviewed } = await e.decisions.upsert({ memoryIds: ['mem_c', 'mem_d'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([c, d]) }, NOW - 2000)
    await e.sidecar.pending.put(reviewed.id, { ...reviewed, dreamsReview: { runId: 'run_1', at: NOW, outcome: 'change-unclear', basis: pairBasis([c, d]) } })
    // 一条全局一条项目的一对
    await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_p'], workspaces: ['global', WS], summary: '矛盾', fingerprint: conflictFingerprint([a, p]) }, NOW - 1000)
    // 梦境留给你定的「重要、等你定」不在补建议之列
    await seedPair(e, 'mem_e', 'mem_f')
    const [ee, f] = await Promise.all([read('mem_e'), read('mem_f')])
    const { entry: held } = await e.decisions.upsert({ memoryIds: ['mem_e', 'mem_f'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([ee, f]) }, NOW - 500)
    await e.sidecar.pending.put(held.id, { ...held, kind: 'important-pending', dreamsHold: { runId: 'run_1', at: NOW, cause: 'locked', fromKind: 'conflict', conclusion: 'c' } })
    await e.dreams.setEnabled(GLOBAL, true)
    await e.dreams.setEnabled(PROJECT, true)
    const m = fakeModel([])
    await e.suggestions.run({ target: { kind: 'all' }, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
    expect(m.suggestCalls).toHaveLength(3)
    expect(m.suggestCalls.join('\n')).not.toContain('mem_e')
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestion).toBeDefined()
    expect((await e.entryOf('mem_c', 'mem_d'))?.suggestion).toBeDefined()
    expect((await e.entryOf('mem_a', 'mem_p'))?.suggestion).toBeDefined()
  })

  it('项目归属照常生成且按条目的作用域取同 id 副本', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b', { workspacePath: WS })
    await e.store.create(record({ id: 'mem_a', content: '全局副本不应进入建议' }))
    await e.dreams.setEnabled(GLOBAL, true)
    const a = (await e.store.get('mem_a', { workspacePath: WS }))!
    const b = (await e.store.get('mem_b', { workspacePath: WS }))!
    await e.decisions.upsert({ memoryIds: [a.id, b.id], workspaces: [WS, WS], summary: '矛盾', fingerprint: conflictFingerprint([a, b]) }, NOW)
    const m = fakeModel([])
    await e.suggestions.run({ target: { kind: 'all' }, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
    expect(m.suggestCalls).toHaveLength(1)
    expect(m.suggestCalls[0]).not.toContain('全局副本不应进入建议')
    expect((await e.entryOf(a.id, b.id))?.suggestion).toBeDefined()
  })

  it.each([undefined, ['global'], ['(未知)', 'global'], ['/proj/missing', 'global']])('有梦境范围时身份无法定位的旧条目不调用模型也不记失败：%j', async workspaces => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    await e.dreams.setEnabled(PROJECT, true)
    await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], ...(workspaces === undefined ? {} : { workspaces }), summary: '旧条目' }, NOW)
    const m = fakeModel([])
    await e.suggestions.run({ target: GLOBAL, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
    expect(m.suggestCalls).toEqual([])
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestionFailure).toBeUndefined()
  })
})


describe('没有范围开着梦境时，建议同样按条目记下的副本生成', () => {
  it('同 id 另有一份全局副本：模型只看到条目记下的项目那两份，依据记项目', async () => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b', { workspacePath: WS })
    await e.store.create(record({ id: 'mem_a', content: '全局副本不应进入建议' }))
    const a = (await e.store.get('mem_a', { workspacePath: WS }))!
    const b = (await e.store.get('mem_b', { workspacePath: WS }))!
    await e.decisions.upsert({ memoryIds: [a.id, b.id], workspaces: [WS, WS], summary: '矛盾', fingerprint: conflictFingerprint([a, b]) }, NOW)
    const m = fakeModel([])
    await e.suggestions.run({ target: { kind: 'all' }, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
    expect(m.suggestCalls).toHaveLength(1)
    expect(m.suggestCalls[0]).not.toContain('全局副本不应进入建议')
    expect((await e.entryOf(a.id, b.id))?.suggestion?.basis.memories.map(r => r.scopeKey)).toEqual([WS, WS])
  })

  it.each([undefined, ['global'], ['(未知)', 'global']])('身份无法定位的旧条目不调用模型也不记失败：%j', async workspaces => {
    const e = env()
    await seedPair(e, 'mem_a', 'mem_b')
    await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], ...(workspaces === undefined ? {} : { workspaces }), summary: '旧条目' }, NOW)
    const m = fakeModel([])
    await e.suggestions.run({ target: GLOBAL, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
    expect(m.suggestCalls).toEqual([])
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestionFailure).toBeUndefined()
  })
})

it('建议生成期间成员作用域改变时放弃结果', async () => {
  const e = env()
  await seedPair(e, 'mem_a', 'mem_b')
  await e.dreams.setEnabled(PROJECT, true)
  const a = (await e.store.get('mem_a'))!
  const b = (await e.store.get('mem_b'))!
  await e.decisions.upsert({ memoryIds: [a.id, b.id], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([a, b]) }, NOW)
  const m = fakeModel([], () => 'wait')
  const task = e.suggestions.run({ target: GLOBAL, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
  await m.started()
  const entry = (await e.entryOf(a.id, b.id))!
  await e.sidecar.pending.put(entry.id, { ...entry, workspaces: [WS, WS] })
  m.release()
  await task
  expect((await e.decisions.get(entry.id))?.suggestion).toBeUndefined()
})

it('有范围开着梦境时冲突卡片预读同 id 的正确副本，旧条目标出要重新体检、摘要不变', async () => {
  const e = env()
  await e.dreams.setEnabled(PROJECT, true)
  await seedPair(e, 'mem_a', 'mem_b', { workspacePath: WS })
  await e.store.create(record({ id: 'mem_a', content: '全局另一个副本' }))
  const a = (await e.store.get('mem_a', { workspacePath: WS }))!
  const b = (await e.store.get('mem_b', { workspacePath: WS }))!
  await e.decisions.upsert({ memoryIds: [a.id, b.id], workspaces: [WS, WS], summary: '矛盾', fingerprint: conflictFingerprint([a, b]) }, NOW)
  await e.writer.request(['pending'])
  const [item] = await e.conflictItems()
  expect(item?.left?.workspacePath).toBe(WS)
  expect(item?.isMemberUnlocated).toBeUndefined()
  const entry = (await e.entryOf(a.id, b.id))!
  const { workspaces: _workspaces, ...legacy } = entry
  await e.sidecar.pending.put(entry.id, legacy)
  await e.writer.request(['pending'])
  const [old] = await e.conflictItems()
  expect(old?.noSuggestion).toBeUndefined()
  expect(old?.isMemberUnlocated).toBe(true)
  expect(old?.summary).toBe('矛盾')
})


it('写后成员身份变化撤回自己的建议但保留条目', async () => {
  const e = env()
  await seedPair(e, 'mem_a', 'mem_b')
  const a = (await e.store.get('mem_a'))!
  const b = (await e.store.get('mem_b'))!
  const { entry } = await e.decisions.upsert({ memoryIds: [a.id, b.id], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([a, b]) }, NOW)
  let reads = 0
  const result = await e.decisions.writeSuggestion(entry.id, { failure: { at: NOW, cause: { kind: 'undecided', reason: '待定' }, basis: suggestionBasis(entry, [a, b]) } }, id => e.store.get(id), storeEvidence(e.store), {
    members: ['global', 'global'],
    readMember: async id => {
      reads++
      if (reads === 3) await e.sidecar.pending.update(entry.id, current => ({ ...current!, workspaces: [WS, WS] }))
      return e.store.get(id)
    },
  })
  expect(result).toBe('stale')
  expect((await e.decisions.get(entry.id))?.workspaces).toEqual([WS, WS])
  expect((await e.decisions.get(entry.id))?.suggestionFailure).toBeUndefined()
})

it('写前复读成员期间身份变化不覆盖外部条目', async () => {
  const e = env()
  await seedPair(e, 'mem_a', 'mem_b')
  const a = (await e.store.get('mem_a'))!
  const b = (await e.store.get('mem_b'))!
  const { entry } = await e.decisions.upsert({ memoryIds: [a.id, b.id], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([a, b]) }, NOW)
  let isChanged = false
  const result = await e.decisions.writeSuggestion(entry.id, { failure: { at: NOW, cause: { kind: 'undecided', reason: '待定' }, basis: suggestionBasis(entry, [a, b]) } }, id => e.store.get(id), storeEvidence(e.store), {
    members: ['global', 'global'], readMember: async id => {
      if (!isChanged) { isChanged = true; await e.sidecar.pending.update(entry.id, current => ({ ...current!, workspaces: [WS, WS] })) }
      return e.store.get(id)
    },
  })
  expect(result).toBe('stale')
  expect((await e.decisions.get(entry.id))?.workspaces).toEqual([WS, WS])
  expect((await e.decisions.get(entry.id))?.suggestionFailure).toBeUndefined()
})

it('梦境范围的纵向冲突照常生成且定位账本中的项目副本', async () => {
  const e = env()
  const text = '包管理必须使用 pnpm'
  e.files[WS] = text
  await e.store.create(record({ id: 'mem_v', content: '全局无关副本' }))
  await e.store.create(record({ id: 'mem_v', content: '项目使用 npm', scope: 'workspace', workspacePath: WS }))
  const project = (await e.store.get('mem_v', { workspacePath: WS }))!
  await e.dreams.setEnabled(PROJECT, true)
  await e.decisions.upsert({ memoryIds: ['mem_v'], workspaces: [WS], baselineRef: 'AGENTS.md：包管理', summary: '与指令冲突', fingerprint: conflictFingerprint([project], instructionFixture(text).texts) }, NOW)
  const m = fakeModel([], () => JSON.stringify({ action: 'delete', reason: '以指令为准' }))
  await e.suggestions.run({ target: { kind: 'all' }, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
  expect(m.suggestCalls).toHaveLength(1)
  expect(m.suggestCalls[0]).toContain('项目使用 npm')
  expect(m.suggestCalls[0]).not.toContain('全局无关副本')
  expect((await e.decisions.list())[0]?.suggestion?.basis.baseline?.workspace).toBe(WS)
})


it('同一对两个成员 id 相同仍按各自作用域读写建议依据', async () => {
  const e = env()
  await e.store.create(record({ id: 'mem_copy', content: '全局规定使用 npm' }))
  await e.store.create(record({ id: 'mem_copy', content: '项目规定使用 pnpm', scope: 'workspace', workspacePath: WS }))
  await e.dreams.setEnabled(GLOBAL, true)
  const global = (await e.store.get('mem_copy'))!
  const project = (await e.store.get('mem_copy', { workspacePath: WS }))!
  await e.decisions.upsert({ memoryIds: ['mem_copy', 'mem_copy'], workspaces: ['global', WS], summary: '矛盾', fingerprint: conflictFingerprint([global, project]) }, NOW)
  const m = fakeModel([], () => JSON.stringify({ action: 'unsure', reason: '需要确认' }))
  await e.suggestions.run({ target: { kind: 'all' }, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
  expect(m.suggestCalls).toHaveLength(1)
  expect(m.suggestCalls[0]).toContain('全局规定使用 npm')
  expect(m.suggestCalls[0]).toContain('项目规定使用 pnpm')
  expect((await e.decisions.list())[0]?.suggestionFailure?.basis.memories.map(m => m.scopeKey)).toEqual(['global', WS])
})

it('职责未知时横向建议照常生成', async () => {
  const e = env()
  await seedPair(e, 'mem_a', 'mem_b')
  await e.dreams.setEnabled(GLOBAL, true)
  await writeFile(join(root, '.state', 'dreams', 'broken.json'), '{')
  const m = fakeModel([['mem_a', 'mem_b']])
  await (await e.checkup({ llm: m.llm })).followUp
  expect(m.suggestCalls).toHaveLength(1)
  expect((await e.entryOf('mem_a', 'mem_b'))?.suggestion).toBeDefined()
})

it('排队期间成员 id 改变时放弃这条候选', async () => {
  const e = env()
  await seedPair(e, 'mem_a', 'mem_b')
  await seedPair(e, 'mem_c', 'mem_d')
  await e.store.create(record({ id: 'mem_e', content: '新成员' }))
  await e.dreams.setEnabled(PROJECT, true)
  for (const [i, ids] of [['mem_a', 'mem_b'], ['mem_c', 'mem_d']].entries()) {
    const records = await Promise.all(ids.map(id => e.store.get(id)))
    await e.decisions.upsert({ memoryIds: ids, workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint(records as MemoryRecord[]) }, NOW + i)
  }
  const m = fakeModel([], (_user, n) => n === 1 ? 'wait' : JSON.stringify({ action: 'keep-a', reason: '保留甲' }))
  const task = e.suggestions.run({ target: GLOBAL, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
  await m.started()
  const queued = (await e.entryOf('mem_c', 'mem_d'))!
  await e.sidecar.pending.put(queued.id, { ...queued, memoryIds: ['mem_c', 'mem_e'] })
  m.release()
  await task
  expect(m.suggestCalls).toHaveLength(1)
  expect((await e.decisions.get(queued.id))?.suggestion).toBeUndefined()
})

it('没有范围开着梦境时，按条目记下的副本生成建议，调用次数和先后不变', async () => {
  const e = env()
  // 只单独关掉一个范围：开关表里有行、但没有范围开着，仍按旧口径
  await e.dreams.setEnabled(PROJECT, false)
  await seedPair(e, 'mem_a', 'mem_b')
  await seedPair(e, 'mem_c', 'mem_d', { workspacePath: WS })
  for (const [i, ids] of [['mem_a', 'mem_b'], ['mem_c', 'mem_d']].entries()) {
    const records = await Promise.all(ids.map(id => e.store.get(id, { workspacePath: WS })))
    await e.decisions.upsert({ memoryIds: ids, summary: '说法矛盾', workspaces: (records as MemoryRecord[]).map(r => r.workspacePath ?? 'global'), fingerprint: conflictFingerprint(records as MemoryRecord[]) }, NOW + i)
  }
  const m = fakeModel([])
  await e.suggestions.run({ target: PROJECT, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
  expect(m.suggestCalls.map(u => /mem_[ac]/.exec(u)?.[0])).toEqual(['mem_a', 'mem_c'])
  expect((await e.entryOf('mem_a', 'mem_b'))?.suggestion?.action).toBe('keep-a')
  expect((await e.entryOf('mem_c', 'mem_d'))?.suggestion?.action).toBe('keep-a')
})

describe('对规则条的矛盾的建议', () => {
  const RULES = '# 包管理\n统一用 npm\n\n# 测试\n提交前跑测试'
  const DELETE = () => JSON.stringify({ action: 'delete', reason: '以指令文件为准' })
  const confirmDeps = (e: Env) => ({ store: e.store, decisions: e.decisions, snapshots: new SnapshotStore(e.sidecar.snapshots), instructions: e.instructions, now: () => e.clock.now })

  it('全局记忆对项目指令文件里的规则：按那个项目这一层生成建议，能采纳；采纳前那条规则改了字返回已失效', async () => {
    const e = env()
    e.files[WS] = RULES
    await e.store.create(record({ id: 'mem_w', name: 'mem_w 名', content: '项目里另一条', scope: 'workspace', workspacePath: WS }))
    await e.store.create(record({ id: 'mem_g', name: 'mem_g 名', content: 'mem_g：用 pnpm' }))
    const m = fakeModel([['mem_g']], DELETE)
    await (await e.checkup({ llm: m.llm, target: PROJECT })).followUp
    const [entry] = await e.decisions.list()
    expect(entry).toMatchObject({ kind: 'rule-conflict', workspaces: ['global'], baselineTarget: { layer: WS } })
    expect(m.suggestCalls).toHaveLength(1)
    expect(m.suggestCalls[0]).toContain('统一用 npm')
    expect(m.suggestCalls[0]).toContain('提交前跑测试')
    expect(entry!.suggestion).toMatchObject({ action: 'delete', basis: { baseline: { workspace: WS } } })

    e.files[WS] = RULES.replace('统一用 npm', '统一用 npm 10')
    const adopt = { adopt: { suggestionId: entry!.suggestion!.id } }
    expect(await executeConfirm({ action: 'resolve', decisionId: entry!.id, verdict: 'keep-right' }, { workspacePath: WS }, confirmDeps(e), adopt)).toMatchObject({ kind: 'error', code: 'stale' })
    expect((await e.store.get('mem_g', GLOBAL))!.status).toBe('active')
    e.files[WS] = RULES.replace('提交前跑测试', '提交前跑全部测试')
    expect(await executeConfirm({ action: 'resolve', decisionId: entry!.id, verdict: 'keep-right' }, { workspacePath: WS }, confirmDeps(e), adopt)).toMatchObject({ kind: 'resolved' })
    expect((await e.store.get('mem_g', GLOBAL))!.status).toBe('deleted')
  })

  it('项目甲的体检不给全局记忆对项目乙的条目生成建议；「全部」体检时生成', async () => {
    const e = env()
    e.files[WS] = '统一用 npm'
    e.files[OTHER_WS] = '统一用 yarn'
    await e.store.create(record({ id: 'mem_w', name: 'mem_w 名', content: '甲项目里另一条', scope: 'workspace', workspacePath: WS }))
    await e.store.create(record({ id: 'mem_o', name: 'mem_o 名', content: '乙项目里另一条', scope: 'workspace', workspacePath: OTHER_WS }))
    await e.store.create(record({ id: 'mem_g', name: 'mem_g 名', content: 'mem_g：用 pnpm' }))
    const g = (await e.store.get('mem_g', GLOBAL))!
    const rule = instructionFixture('统一用 yarn', OTHER_WS).files[0]!
    const other = (await e.decisions.upsert({
      kind: 'rule-conflict', memoryIds: ['mem_g'], workspaces: ['global'], baselineRef: 'AGENTS.md：统一用 yarn', summary: '和乙项目的规则矛盾',
      baselineTarget: { layer: OTHER_WS, file: rule.file, ruleId: rule.rules[0]!.ruleId, path: rule.path }, fingerprint: conflictFingerprint([g], [rule.rules[0]!.ruleId]),
    }, NOW - 1000)).entry
    const m = fakeModel([['mem_g']], DELETE)
    await (await e.checkup({ llm: m.llm, target: PROJECT })).followUp
    expect(m.suggestCalls.every(u => !u.includes('统一用 yarn'))).toBe(true)
    expect((await e.decisions.get(other.id))?.suggestion).toBeUndefined()
    await (await e.checkup({ llm: m.llm })).followUp
    expect((await e.decisions.get(other.id))?.suggestion).toMatchObject({ action: 'delete', basis: { baseline: { workspace: OTHER_WS } } })
  })
})

describe('用户手动指出的横向冲突：不受「梦境范围自动体检后不补」限制', () => {
  /** 全局开了梦境：一对带标记（mem_a、mem_b，先出现）、一对不带（mem_c、mem_d）。 */
  async function seedMarked(e: Env, opts: { markedSummary?: string } = {}) {
    await seedPair(e, 'mem_a', 'mem_b')
    await seedPair(e, 'mem_c', 'mem_d')
    const [a, b, c, d] = await Promise.all(['mem_a', 'mem_b', 'mem_c', 'mem_d'].map(id => e.store.get(id) as Promise<MemoryRecord>))
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: opts.markedSummary ?? '用户写的说明', fingerprint: conflictFingerprint([a!, b!]) }, NOW - 2000)
    await e.sidecar.pending.put(entry.id, { ...entry, via: 'user', missReason: { kind: 'not-flagged' } })
    await e.decisions.upsert({ memoryIds: ['mem_c', 'mem_d'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([c!, d!]) }, NOW - 1000)
    await e.dreams.setEnabled(GLOBAL, true)
    return entry
  }
  const auto = (e: Env, llm: SemanticLlm) => e.suggestions.run({ target: GLOBAL as Scope, by: 'auto', llm, outcome: { kind: 'done', notes: [] } })

  it('自动体检之后：带标记的照常补，不带标记的照旧不补也不记失败', async () => {
    const e = env()
    await seedMarked(e)
    const m = fakeModel([])
    await auto(e, m.llm)
    expect(m.suggestCalls).toHaveLength(1)
    expect(m.suggestCalls[0]).toContain('mem_a')
    expect((await e.entryOf('mem_a', 'mem_b'))?.suggestion).toBeDefined()
    const plain = await e.entryOf('mem_c', 'mem_d')
    expect(plain?.suggestion).toBeUndefined()
    expect(plain?.suggestionFailure).toBeUndefined()
  })

  it('排队之后标记变了：轮到时重读、按同一判定再判，去掉标记的这次不补也不记失败', async () => {
    const e = env()
    await seedMarked(e)
    // 第二对也带标记，两对都排进这一段；第一对在问模型时，第二对的标记被去掉
    const second = (await e.entryOf('mem_c', 'mem_d'))!
    await e.sidecar.pending.put(second.id, { ...second, via: 'user', missReason: { kind: 'not-flagged' } })
    const m = fakeModel([], (_user, n) => (n === 1 ? 'wait' : JSON.stringify({ action: 'keep-a', reason: '以 A 为准' })))
    const run = auto(e, m.llm)
    await m.started()
    const { via: _via, missReason: _reason, ...plain } = (await e.decisions.get(second.id))!
    await e.sidecar.pending.put(second.id, plain)
    m.release()
    await run
    expect(m.suggestCalls).toHaveLength(1)
    expect(m.suggestCalls[0]).toContain('mem_a')
    const after = await e.entryOf('mem_c', 'mem_d')
    expect(after?.suggestion).toBeUndefined()
    expect(after?.suggestionFailure).toBeUndefined()
  })

  it('排队之后才加上标记：轮到时重读再判，不在这一段里补（列表时已经按没标记跳过）', async () => {
    const e = env()
    await seedMarked(e)
    const m = fakeModel([], (_user, n) => (n === 1 ? 'wait' : JSON.stringify({ action: 'keep-a', reason: '以 A 为准' })))
    const run = auto(e, m.llm)
    await m.started()
    const second = (await e.entryOf('mem_c', 'mem_d'))!
    await e.sidecar.pending.put(second.id, { ...second, via: 'user', missReason: { kind: 'not-flagged' } })
    m.release()
    await run
    expect(m.suggestCalls).toHaveLength(1)
    expect((await e.entryOf('mem_c', 'mem_d'))?.suggestion).toBeUndefined()
    // 下一次自动体检按新标记补上
    await auto(e, m.llm)
    expect(m.suggestCalls).toHaveLength(2)
    expect(m.suggestCalls[1]).toContain('mem_c')
  })

  it('用户没写说明：给模型的「矛盾之处」是固定句', async () => {
    const e = env()
    await seedMarked(e, { markedSummary: '' })
    const m = fakeModel([])
    await auto(e, m.llm)
    expect(m.suggestCalls[0]).toContain(JSON.stringify('用户认为这两条互相矛盾，没有说明哪里'))
  })

  it('手动体检之后两对都补', async () => {
    const e = env()
    await seedMarked(e)
    const m = fakeModel([])
    await e.suggestions.run({ target: GLOBAL as Scope, by: 'manual', llm: m.llm, outcome: { kind: 'done', notes: [] } })
    expect(m.suggestCalls).toHaveLength(2)
  })

  it('带标记的条目尝试次数到上限：和普通卡一样不再问', async () => {
    const e = env()
    const entry = await seedMarked(e)
    const current = (await e.decisions.get(entry.id))!
    await e.sidecar.pending.put(entry.id, { ...current, suggestionAttempts: { fingerprint: current.fingerprint, count: SUGGESTION_ATTEMPT_LIMIT } })
    const m = fakeModel([])
    await auto(e, m.llm)
    expect(m.suggestCalls).toHaveLength(0)
  })

  it('带标记的条目上次答了拿不准：同样的依据不再问', async () => {
    const e = env()
    await seedMarked(e)
    const m = fakeModel([], () => JSON.stringify({ action: 'unsure', reason: '分不出哪条对' }))
    await auto(e, m.llm)
    await auto(e, m.llm)
    expect(m.suggestCalls).toHaveLength(1)
  })

  it('自动名额用完：带标记的也记「名额用完」，不调模型', async () => {
    const e = env({ autoLimit: 1 })
    await seedPair(e, 'mem_x', 'mem_y')
    const [x, y] = await Promise.all(['mem_x', 'mem_y'].map(id => e.store.get(id) as Promise<MemoryRecord>))
    // 一条更早的普通项目外冲突先占掉名额（不在梦境范围：放在一个没开梦境的项目里）
    await e.store.create(record({ id: 'mem_p', name: 'mem_p 名', content: 'mem_p：用 pnpm', scope: 'workspace', workspacePath: WS }))
    await e.store.create(record({ id: 'mem_q', name: 'mem_q 名', content: 'mem_q：用 npm', scope: 'workspace', workspacePath: WS }))
    const [p, q] = await Promise.all(['mem_p', 'mem_q'].map(id => e.store.get(id, { workspacePath: WS }) as Promise<MemoryRecord>))
    await e.decisions.upsert({ memoryIds: ['mem_p', 'mem_q'], workspaces: [WS, WS], summary: '矛盾', fingerprint: conflictFingerprint([p!, q!]) }, NOW - 5000)
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_x', 'mem_y'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([x!, y!]) }, NOW - 1000)
    await e.sidecar.pending.put(entry.id, { ...entry, via: 'user' })
    await e.dreams.setEnabled(GLOBAL, true)
    const m = fakeModel([])
    await e.suggestions.run({ target: { kind: 'all' }, by: 'auto', llm: m.llm, outcome: { kind: 'done', notes: [] } })
    expect(m.suggestCalls).toHaveLength(1)
    expect(m.suggestCalls[0]).toContain('mem_p')
    expect((await e.conflictItems()).find(i => i.decisionId === entry.id)?.noSuggestion).toEqual({ code: 'quota-exhausted' })
  })
})
