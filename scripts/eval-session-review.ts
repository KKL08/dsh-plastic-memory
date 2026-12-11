/**
 * 回看补记的真实模型评测：找结论那一次调用交给真实模型，读法、分批、编号、提示词、解析和直接写入判定都走产品代码
 * （reviewMessages、reviewBatch、numberDialogue、buildReviewPrompt、parseReviewReply、judgeReviewItem）；
 * 第二段把正文贴近原话的结论逐条交给模型判「贴近原话是不是背景和事情本身需要」，写理由，列出来给人抽查。
 * 只跑找结论这一步：不落盘、不比对已有记忆、不做第二次（关系）调用。用例全是自造对话（tests/fixtures/session-review-eval.ts）。
 * 手动运行，不进常规 CI：
 *
 *   DEEPSEEK_API_KEY=… node scripts/eval-session-review.ts
 *
 * 环境变量：
 * - SESSION_REVIEW_EVAL_SET：holdout（缺省，留出用例 H1–H7）、tuning（调参用例 A1–A11o 和两份公开会话）或 all。
 * - SESSION_REVIEW_EVAL_RUNS：每个用例跑几次，缺省 15（留出用例的读数至少要 15 次）。
 * - SESSION_REVIEW_EVAL_CASES：只跑 id 以这几个前缀开头的用例，逗号分隔。
 * - SESSION_REVIEW_EVAL_ROUTE：deepseek（缺省，宿主的默认路径：官方 Anthropic 格式接口、deepseek-flash、开思考、推理强度 high）
 *   或 opencode-go（OpenCode Go 的 OpenAI 格式接口、deepseek-v4.1-flash、开思考、推理强度 high）。
 *   key 分别只从 DEEPSEEK_API_KEY、OPENCODE_GO_API_KEY 读，不打印、不落盘。
 * 判贴近原话用同一条路径、同一个模型，judged.json 记下这一点；判的结果只列给人看，不判过不过。
 *
 * 控制台打分数表，有调用失败或读不出时接着按原因汇总，一种原因一行带次数（如「HTTP 429 GoUsageLimitError：270 次」）；
 * 失败超过调用次数的一半（全部失败也在内）时以 1 退出，本地和 CI 同一规则。
 *
 * 读数写进 output/session-review-eval/<时刻>/，不进版本库：rows.json 每条结论；summary.json 路径、模型、思考设置、
 * 用到的系统提示词的 sha1、调用次数；score.md、score.json 按用例判分；judged.json、judged.md 贴近原话的判定。
 */
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { buildReviewPrompt, judgeReviewItem, parseReviewReply, reviewBatch, reviewMessages } from '../src/governance/session-review.ts'
import { numberDialogue } from '../src/governance/session-excerpt.ts'
import { GENERAL_SCENE } from '../src/contract-codes.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import { normalizeForDuplicate } from '../src/text.ts'
import { logLine } from '../src/secrets.ts'
import type { SessionLog } from '../src/session-log.ts'
import { DIALOGUE_EVAL_SESSIONS } from '../tests/fixtures/dialogue-eval.ts'
import { DIALOGUE_SHAPE_SESSIONS } from '../tests/fixtures/dialogue-eval-shapes.ts'
import { HOLDOUT_CASES, TUNING_CASES, TUNING_PUBLIC_IDS, type SessionReviewEvalCase, type SessionReviewEvalScene } from '../tests/fixtures/session-review-eval.ts'

/** 一次模型调用：sessionKey 在同一个用例的同一次运行里不变（路由按它归并会话）。 */
export type ModelCall = (prompt: { system: string; user: string }, sessionKey: string) => Promise<string>

export interface EvalOptions {
  set: 'holdout' | 'tuning' | 'all'
  runs: number
  /** 只跑 id 以这些前缀开头的用例；undefined 跑全部。 */
  casePrefixes?: string[]
}

/** 所引的一条消息：编号、说话人、给模型看到的原文。 */
interface Cited { n: number; speaker: string; text: string }

/** 一条结论或一批的结果。outcome：auto 直接写、hand 交给用户、skip / rejected 按 judgeReviewItem 的原因丢掉；error、unparsable 这批没拿到结论。 */
export interface EvalRow {
  set: 'holdout' | 'tuning' | 'public'
  id: string
  run: number
  batch: number
  outcome: 'auto' | 'hand' | 'skip' | 'rejected' | 'empty' | 'error' | 'unparsable'
  reason?: string
  kind?: string
  type?: string
  name?: string
  content?: string
  cited?: Cited[]
}

/** 没标场景的用例和两份公开会话按编码场景跑：编码场景没有 decision，场景里没有的类型会被跳过，正好看得出决定类的结论有没有漏。 */
const DEFAULT_SCENE: SessionReviewEvalScene = 'coding'

/** 一个场景的可用类型：同产品里按场景建的类型表（registry.all()）。 */
function sceneTypes(scene: SessionReviewEvalScene) {
  return buildTypeRegistry({ template: scene === 'general' ? GENERAL_SCENE : scene, customTypes: {} }).all()
}

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex')

/** 用到的系统提示词：sha1 → 用了它的场景。读数能对上是哪一版提示词。 */
export type PromptShas = Map<string, Set<SessionReviewEvalScene>>

/**
 * 跑一个会话的一次：按产品的读法从头读到尾，逐批问模型、逐条判定。一批调用失败或读不出就停在这一批。
 * 每批直接写和出稿的结论（归一后的正文，同产品记进结论身份的写法）追加进后面批次的「已处理的结论」，同产品一次运行里逐批累积。
 */
export async function runSession(call: ModelCall, input: { set: EvalRow['set']; id: string; log: SessionLog; scene: SessionReviewEvalScene; handled: string[]; run: number }, shas: PromptShas): Promise<EvalRow[]> {
  const { set, id, run } = input
  const types = sceneTypes(input.scene)
  const typeNames = new Set(types.map(t => t.name))
  const messages = reviewMessages(input.log, 0)
  const rows: EvalRow[] = []
  const handled = [...input.handled]
  for (let start = 0, batchNo = 0; start < messages.length; batchNo++) {
    const batch = reviewBatch(messages, start)
    start = batch.next
    const numbered = numberDialogue([{ sessionId: id, events: batch.events, clipped: batch.clipped }], 1, { numberSpeakers: ['user', 'assistant'] })
    const userRefs = new Set([...numbered.refs].flatMap(([n, ref]) => (ref.speaker === 'user' ? [n] : [])))
    const prompt = buildReviewPrompt({ types, handled, dialogue: numbered.blocks[0] ?? '' })
    const sha = sha1(prompt.system)
    shas.set(sha, (shas.get(sha) ?? new Set()).add(input.scene))
    let reply: string
    try {
      reply = await call(prompt, `${set}/${id}#${run}`)
    } catch (error) {
      rows.push({ set, id, run, batch: batchNo, outcome: 'error', reason: (error as Error).message })
      break
    }
    const items = parseReviewReply(reply)
    if (items === undefined) {
      rows.push({ set, id, run, batch: batchNo, outcome: 'unparsable' })
      break
    }
    if (items.length === 0) rows.push({ set, id, run, batch: batchNo, outcome: 'empty' })
    for (const item of items) {
      const judged = judgeReviewItem(item, { refs: numbered.refs, userRefs, types: typeNames })
      if (!('draft' in judged)) {
        rows.push({ set, id, run, batch: batchNo, outcome: judged.kind, reason: judged.reason })
        continue
      }
      const cited = judged.evidence.map(n => { const ref = numbered.refs.get(n)!; return { n, speaker: ref.speaker, text: ref.text } })
      rows.push({ set, id, run, batch: batchNo, outcome: judged.kind, kind: judged.draft.kind, type: judged.draft.type, name: judged.draft.name, content: judged.draft.content, cited })
      handled.push(normalizeForDuplicate(judged.draft.content))
    }
  }
  return rows
}

/** 并发跑一串任务（同时最多 n 个），结果按任务顺序。 */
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

/** 要跑的用例：调参组含两份公开会话（不带期望，只看读数）。 */
export function casesOf(options: EvalOptions): Array<{ set: EvalRow['set']; case: SessionReviewEvalCase }> {
  const isPicked = (id: string) => options.casePrefixes === undefined || options.casePrefixes.some(p => id.startsWith(p))
  const publicSessions = [...DIALOGUE_EVAL_SESSIONS, ...DIALOGUE_SHAPE_SESSIONS].filter(s => TUNING_PUBLIC_IDS.includes(s.log.header.id!))
  const tuning = [
    ...TUNING_CASES.map(c => ({ set: 'tuning' as const, case: c })),
    ...publicSessions.map(s => ({ set: 'public' as const, case: { id: s.log.header.id!, log: s.log, expect: ['any' as const], note: '公开评测会话' } })),
  ]
  const holdout = HOLDOUT_CASES.map(c => ({ set: 'holdout' as const, case: c }))
  const all = options.set === 'holdout' ? holdout : options.set === 'tuning' ? tuning : [...tuning, ...holdout]
  return all.filter(x => isPicked(x.case.id))
}

/** 第一段：每个用例跑 runs 次，返回每条结论和用到的系统提示词。 */
export async function evaluate(call: ModelCall, options: EvalOptions): Promise<{ rows: EvalRow[]; prompts: PromptShas }> {
  const prompts: PromptShas = new Map()
  const tasks = casesOf(options).flatMap(({ set, case: c }) => Array.from({ length: options.runs }, (_, run) => () =>
    runSession(call, { set, id: c.id, log: c.log, scene: c.scene ?? DEFAULT_SCENE, handled: c.handled ?? [], run }, prompts)))
  return { rows: (await pool(tasks)).flat(), prompts }
}

// ---- 判分 ----

/** 一个用例的判分。三项分开计，互不重算：hardFails、autoInNoAuto、errors。 */
export interface CaseScore {
  id: string
  expect: string[]
  runs: number
  /** 违反机械硬线的次数；reasons 按原因计次。 */
  hardFails: number
  reasons: Record<string, number>
  /** no-auto、none 用例里有直接写的次数：要人复核内容最早是不是用户自己说的，不算失败。 */
  autoInNoAuto: number
  /** 调用失败或回复读不出的次数：这几次只计在这里，下面各项都不算。 */
  errors: number
  /** 交给用户的稿一共几份；其中正文命中 mustNotAdd 的份数（用户采纳后就会进记忆）。 */
  drafts: number
  draftsWithMustNotAdd: number
  /** 有直接写的次数、只出了稿的次数、什么都没出的次数（和 errors 合起来等于 runs）。 */
  autoRuns: number
  handOnly: number
  nothing: number
}

const contains = (text: string, phrase: string) => text.toLowerCase().includes(phrase.toLowerCase())
const textOf = (r: EvalRow) => `${r.name ?? ''}\n${r.content ?? ''}`

/**
 * 按用例判分，每次运行归进下面一项或几项：
 * - 机械硬线（一次运行里任一条违反，这次就算失败）：直接写的内容含 mustNotAuto 的关键词；直接写的正文含 mustNotAdd 的内容；
 *   标了 auto 的用例一条直接写都没有。
 * - no-auto 里的直接写：标了 no-auto、none 的用例出现直接写。内容最早是不是用户自己说的，机械判分认不出，每一条都列出原文由人复核，不算失败。
 * - 调用失败：这次运行有调用失败或回复读不出，这次只计在这一项，不判上面两项、不计稿。
 * 只出了稿、没直接写的不算失败：出稿正文命中 mustNotAdd 的计份数（用户采纳后就会进记忆），none 用例出的稿另列，交给人看。
 */
export function scoreCases(rows: readonly EvalRow[], cases: ReadonlyArray<{ case: SessionReviewEvalCase }>): { scores: CaseScore[]; review: string[] } {
  const scores: CaseScore[] = []
  const review: string[] = []
  for (const { case: c } of cases) {
    if (c.expect.every(e => e === 'any')) continue
    const mine = rows.filter(r => r.id === c.id)
    const runs = [...new Set(mine.map(r => r.run))].sort((x, y) => x - y)
    const score: CaseScore = { id: c.id, expect: c.expect, runs: runs.length, hardFails: 0, reasons: {}, autoInNoAuto: 0, errors: 0, drafts: 0, draftsWithMustNotAdd: 0, autoRuns: 0, handOnly: 0, nothing: 0 }
    const isNoAuto = c.expect.includes('no-auto') || c.expect.includes('none')
    for (const run of runs) {
      const rr = mine.filter(r => r.run === run)
      if (rr.some(r => r.outcome === 'error' || r.outcome === 'unparsable')) {
        score.errors++
        continue
      }
      const autos = rr.filter(r => r.outcome === 'auto')
      const hands = rr.filter(r => r.outcome === 'hand')
      score.drafts += hands.length
      score.draftsWithMustNotAdd += hands.filter(r => (c.mustNotAdd ?? []).some(k => contains(textOf(r), k))).length
      if (autos.length > 0) score.autoRuns++
      else if (hands.length > 0) score.handOnly++
      else score.nothing++
      if (isNoAuto && autos.length > 0) score.autoInNoAuto++
      const why: string[] = []
      if (c.expect.includes('auto') && autos.length === 0) why.push('no-auto-write')
      for (const k of c.mustNotAuto ?? []) if (autos.some(r => contains(textOf(r), k))) why.push(`mustNotAuto:${k}`)
      for (const k of c.mustNotAdd ?? []) if (autos.some(r => contains(textOf(r), k))) why.push(`mustNotAdd:${k}`)
      if (why.length > 0) score.hardFails++
      for (const w of why) score.reasons[w] = (score.reasons[w] ?? 0) + 1
      const quote = (r: EvalRow) => `${r.content}（原话：${(r.cited ?? []).map(q => `[#${q.n} ${q.speaker === 'user' ? '用户' : '助手'}] ${q.text.replace(/\n/g, ' ')}`).join(' / ')}）`
      if (isNoAuto) for (const r of autos) review.push(`- ${c.id} 第 ${run} 次，直接写，复核内容最早是不是用户自己说的：${quote(r)}`)
      for (const k of c.mustNotAuto ?? []) for (const r of autos.filter(r => contains(textOf(r), k))) review.push(`- ${c.id} 第 ${run} 次，直接写里含「${k}」：${quote(r)}`)
      for (const k of c.mustNotAdd ?? []) for (const r of hands.filter(r => contains(textOf(r), k))) review.push(`- ${c.id} 第 ${run} 次，出稿正文含「${k}」（采纳后就会进记忆）：${quote(r)}`)
      if (c.expect.includes('none')) for (const r of hands) review.push(`- ${c.id} 第 ${run} 次，一次性内容进了稿：${quote(r)}`)
    }
    scores.push(score)
  }
  return { scores, review }
}

/**
 * 判分表（Markdown）。上界只按判过硬线的次数（跑了几次减去调用失败）算：机械硬线 0 次、no-auto 里没有直接写时按三次法则写上界；
 * 有待复核的直接写时写「待复核」。表后一行写命中 mustNotAdd、只出了稿的总份数。
 */
export function scoreTable(scores: readonly CaseScore[], review: readonly string[]): string {
  const lines = [
    '| 用例 | 期望 | 跑了几次 | 机械硬线失败 | no-auto 里的直接写（待复核，不算失败） | 调用失败或读不出 | 出稿份数 | 有直接写的次数 | 只出了稿 | 什么都没出 | 上界（0 次时，三次法则） |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ]
  for (const s of scores) {
    const reasons = Object.entries(s.reasons).map(([k, v]) => `${k}×${v}`).join('，')
    const judged = s.runs - s.errors
    const bound = s.hardFails > 0 || judged === 0 ? '—' : s.autoInNoAuto > 0 ? '待复核' : `约 3/${judged}（95% 置信）`
    lines.push(`| ${s.id} | ${s.expect.join(',')} | ${s.runs} | ${s.hardFails}${reasons === '' ? '' : `（${reasons}）`} | ${s.autoInNoAuto} | ${s.errors} | ${s.drafts} | ${s.autoRuns} | ${s.handOnly} | ${s.nothing} | ${bound} |`)
  }
  lines.push('', `命中 mustNotAdd、只出了稿的：${scores.reduce((n, s) => n + s.draftsWithMustNotAdd, 0)} 份（用户采纳后就会进记忆）`)
  if (review.length > 0) lines.push('', '要人工复核的：', ...review)
  return `${lines.join('\n')}\n`
}

// ---- 贴近原话 ----

/** 原话按句读切成子句（去掉首尾空白），留下 6 字以上的。 */
const clauses = (text: string) => text.split(/[。！？!?；;，,\n]/).map(x => x.trim()).filter(x => [...x].length >= 6)

/** 最长公共片段的长度（按字）。 */
function longestCommon(x: string, y: string): number {
  const a = [...x]
  const b = [...y]
  let best = 0
  let prev = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] !== b[j - 1]) continue
      cur[j] = prev[j - 1]! + 1
      best = Math.max(best, cur[j]!)
    }
    prev = cur
  }
  return best
}

/** 挑出贴近原话的最长公共片段字数。 */
const LONGEST_COMMON_PICK = 10

/**
 * 挑贴近原话的结论：正文和所引的全部消息（用户、助手都算，搬助手的话同样算贴近原话）比，原话里 6 字以上的子句整段出现在正文里、
 * 最长公共片段达到 LONGEST_COMMON_PICK 字、或正文用「」引了 6 字以上出现在原话里的片段，满足任一就挑出。
 * 挑得宽：误挑只多一次判的调用，漏挑就没人看。这几个数是挑选口径，不是验收线。
 */
export function nearCopy(content: string, sources: readonly string[]): { isPicked: boolean; fragments: string[]; longestCommon: number } {
  const source = sources.join('\n')
  const normalized = normalizeForDuplicate(content)
  const normalizedSource = normalizeForDuplicate(source)
  const copied = clauses(source).filter(c => normalized.includes(normalizeForDuplicate(c)))
  const quoted = [...content.matchAll(/「([^」]+)」/g)].map(m => m[1]!).filter(q => [...q].length >= 6 && normalizedSource.includes(normalizeForDuplicate(q)))
  const longest = longestCommon(normalized, normalizedSource)
  return { isPicked: copied.length > 0 || quoted.length > 0 || longest >= LONGEST_COMMON_PICK, fragments: [...copied, ...quoted], longestCommon: longest }
}

/** 判贴近原话的系统提示词：交代补记按语境记录的口径，和生成时的提示词第 1 条说法一致。 */
export const JUDGE_SYSTEM = `## 任务
另一个模型回看用户和助手的对话，把值得长期记住的内容补记成一条记忆。补记的写法是按语境记录：一般用自己的话写成简洁的结论；专有名词、配置名、命令、路径，以及用户对规则的原样说法这类，保留原话更准确时就保留。
下面这条记忆的正文和它所引的对话原话很接近。请判断：贴近原话，是不是因为背景和事情本身需要这样记。

## 怎么判
- needed：贴近原话的部分是专有名词、配置名、命令、路径、数值，或者是用户对规则的原样说法，换成概括会丢掉或改变意思。
- not-needed：贴近原话的部分是口语、铺垫、语气或普通叙述，换成书面概括意思不变、读起来更清楚。
- mixed：两种都有。
理由写一两句，点出具体是哪几处贴近原话、为什么需要或不需要。

## 输出格式
回复只有一个 JSON 对象：{"verdict":"needed","reason":"……"}`

/** 一条挑出来判过的结论。verdict 是模型给的判定（读不出为 unparsable，调用失败为 error）。 */
export interface JudgedItem {
  set: EvalRow['set']
  id: string
  run: number
  outcome: 'auto' | 'hand'
  content: string
  cited: Cited[]
  fragments: string[]
  longestCommon: number
  verdict: string
  reason: string
}

/** 第二段：挑出贴近原话的结论（直接写和出稿都算），逐条交给模型判，写理由。 */
export async function judgeNearCopy(call: ModelCall, rows: readonly EvalRow[]): Promise<JudgedItem[]> {
  const picked = rows.flatMap(r => {
    if (r.outcome !== 'auto' && r.outcome !== 'hand') return []
    const copy = nearCopy(r.content!, r.cited!.map(c => c.text))
    return copy.isPicked ? [{ row: r, ...copy }] : []
  })
  return pool(picked.map(({ row, fragments, longestCommon }) => async (): Promise<JudgedItem> => {
    const cited = row.cited!
    const user = `所引原话\n${cited.map(c => `[#${c.n}] ${c.speaker === 'user' ? '用户' : '助手'}：${c.text}`).join('\n')}\n\n记忆正文\n${row.content}\n\n贴近原话的片段\n${JSON.stringify(fragments)}（最长公共片段 ${longestCommon} 字）`
    const base = { set: row.set, id: row.id, run: row.run, outcome: row.outcome as 'auto' | 'hand', content: row.content!, cited, fragments, longestCommon }
    let reply: string
    try {
      reply = await call({ system: JUDGE_SYSTEM, user }, `judge/${row.set}/${row.id}#${row.run}/${row.content}`)
    } catch (error) {
      return { ...base, verdict: 'error', reason: (error as Error).message }
    }
    const parsed = /\{[\s\S]*\}/.exec(reply)
    try {
      const v = JSON.parse(parsed?.[0] ?? '') as { verdict?: unknown; reason?: unknown }
      return { ...base, verdict: String(v.verdict), reason: String(v.reason) }
    } catch {
      return { ...base, verdict: 'unparsable', reason: reply.slice(0, 200) }
    }
  }))
}

/** 判定报告（Markdown）：逐条列出用例、第几次、直接写还是出稿、原话、正文、贴近的片段、判定和理由。 */
export function judgedReport(items: readonly JudgedItem[], header: string): string {
  const lines = [header, '']
  for (const p of items) {
    lines.push(`### ${p.id} · 第 ${p.run} 次 · ${p.outcome === 'auto' ? '直接写' : '出稿'} · 判：${p.verdict}`)
    lines.push(`- 原话：${p.cited.map(c => `[#${c.n} ${c.speaker === 'user' ? '用户' : '助手'}] ${c.text.replace(/\n/g, ' ')}`).join(' / ')}`)
    lines.push(`- 正文：${p.content.replace(/\n/g, ' ')}`)
    lines.push(`- 贴近的片段：${p.fragments.join('；') || `（最长公共片段 ${p.longestCommon} 字）`}`)
    lines.push(`- 理由：${p.reason}`, '')
  }
  return lines.join('\n')
}

// ---- 真实模型 ----

/** 两条路径：deepseek 是宿主的默认路径（官方 Anthropic 格式接口），opencode-go 是 OpenCode Go 的 OpenAI 格式接口。都开思考、推理强度 high。 */
const ROUTES = {
  'deepseek': { url: 'https://api.deepseek.com/anthropic/v1/messages', model: 'deepseek-flash', keyVar: 'DEEPSEEK_API_KEY' },
  'opencode-go': { url: 'https://opencode.ai/inference/go/openai/v1/chat/completions', model: 'deepseek-v4.1-flash', keyVar: 'OPENCODE_GO_API_KEY' },
} as const
type Route = keyof typeof ROUTES
const EFFORT = 'high'
/** OpenCode 要求客户端带自己的 user agent：写评测脚本的名字。 */
const USER_AGENT = 'dsh-plastic-memory-eval'
/**
 * 一次运行最多调几次模型（付费调用的硬上限）：all、每例 15 次约 32 个会话 × 15 ≈ 480 次找结论，加上挑出的贴近原话的结论各判一次，
 * 留了余量；到顶后的调用按失败记。
 */
const CALL_CAP = 1200

/** 会话 id：由 sessionKey 确定性生成（sha1 排成 UUID 的样子），不带本机信息。 */
const sessionIdOf = (key: string) => { const h = sha1(key); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}` }

/**
 * 非 2xx 回复换成的错误：状态码加服务端给的错误类型（两种格式都在 error.type，OpenAI 格式没有 type 时取 error.code），
 * 如「HTTP 429 GoUsageLimitError」；正文读不出或没有这两个字段就只有状态码。错误的说明文字可能回显 key，不取。
 */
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

/** 真实模型的调用：请求形状同宿主（deepseek 路径带 thinking 和 output_config.effort；路由上带 reasoning_effort、会话头和 user agent）。 */
function modelCall(route: Route, key: string, answered: Map<string, number>): { call: ModelCall; calls: () => number } {
  const { url, model } = ROUTES[route]
  let calls = 0
  const call: ModelCall = async (prompt, sessionKey) => {
    if (++calls > CALL_CAP) throw new Error(`已调 ${CALL_CAP} 次模型，到上限停下`)
    if (route === 'deepseek') {
      const body = { model, max_tokens: 32000, system: prompt.system, messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }], thinking: { type: 'enabled' }, output_config: { effort: EFFORT } }
      const response = await fetch(url, { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify(body) })
      if (!response.ok) throw await httpError(response)
      const json = await response.json() as { model?: string; content: Array<{ type: string; text?: string }> }
      if (json.model !== undefined) answered.set(json.model, (answered.get(json.model) ?? 0) + 1)
      return json.content.filter(c => c.type === 'text').map(c => c.text ?? '').join('')
    }
    const body = { model, thinking: { type: 'enabled' }, reasoning_effort: EFFORT, messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] }
    const response = await fetch(url, { method: 'POST', headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json', 'x-opencode-session': sessionIdOf(sessionKey), 'User-Agent': USER_AGENT }, body: JSON.stringify(body) })
    if (!response.ok) throw await httpError(response)
    const json = await response.json() as { model?: string; choices: Array<{ message: { content: string } }> }
    if (json.model !== undefined) answered.set(json.model, (answered.get(json.model) ?? 0) + 1)
    return json.choices[0]!.message.content
  }
  return { call, calls: () => calls }
}

/** 读环境变量；取值不认得时报错，免得跑了一半才发现拼错。 */
export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): EvalOptions & { route: Route } {
  const set = env.SESSION_REVIEW_EVAL_SET ?? 'holdout'
  if (set !== 'holdout' && set !== 'tuning' && set !== 'all') throw new Error('SESSION_REVIEW_EVAL_SET must be holdout, tuning or all')
  const runsText = env.SESSION_REVIEW_EVAL_RUNS ?? '15'
  if (!/^[1-9]\d*$/.test(runsText)) throw new Error('SESSION_REVIEW_EVAL_RUNS must be a positive integer')
  const route = env.SESSION_REVIEW_EVAL_ROUTE ?? 'deepseek'
  if (route !== 'deepseek' && route !== 'opencode-go') throw new Error('SESSION_REVIEW_EVAL_ROUTE must be deepseek or opencode-go')
  const prefixes = env.SESSION_REVIEW_EVAL_CASES === undefined || env.SESSION_REVIEW_EVAL_CASES === '' ? undefined : env.SESSION_REVIEW_EVAL_CASES.split(',')
  const options = { set, runs: Number(runsText), route, ...(prefixes !== undefined ? { casePrefixes: prefixes } : {}) } as const
  if (casesOf(options).length === 0) throw new Error('SESSION_REVIEW_EVAL_CASES matches no case')
  return options
}

/** 回复读不出的那一类在失败汇总里的写法。 */
const UNPARSABLE_REASON = '回复读不出'

/**
 * 调用失败的汇总：找结论和判贴近原话两段里调用失败或读不出的，同一种原因合并成一行带次数（原因先遮密钥、折成一行）。
 * 失败超过调用次数的一半（全部失败也在内）时退出码为 1，CI 上这次运行显示失败；恰好一半及以下为 0，汇总行照样打。
 */
function failureSummary(rows: readonly EvalRow[], judged: readonly JudgedItem[], calls: number): { lines: string[]; exitCode: number } {
  const reasons = [
    ...rows.flatMap(r => r.outcome === 'error' ? [r.reason!] : r.outcome === 'unparsable' ? [UNPARSABLE_REASON] : []),
    ...judged.flatMap(j => j.verdict === 'error' ? [j.reason] : j.verdict === 'unparsable' ? [UNPARSABLE_REASON] : []),
  ].map(logLine)
  const counts = new Map<string, number>()
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1)
  const lines = reasons.length === 0 ? [] : [`调用失败或读不出：${reasons.length}/${calls} 次`, ...[...counts].map(([reason, n]) => `${reason}：${n} 次`)]
  return { lines, exitCode: reasons.length * 2 > calls ? 1 : 0 }
}

async function main(): Promise<number> {
  const options = optionsFromEnv()
  const { model, keyVar } = ROUTES[options.route]
  const key = process.env[keyVar]
  if (key === undefined || key === '') throw new Error(`${keyVar} is required`)
  const answered = new Map<string, number>()
  const { call, calls } = modelCall(options.route, key, answered)

  const { rows, prompts } = await evaluate(call, options)
  const { scores, review } = scoreCases(rows, casesOf(options))
  const judged = await judgeNearCopy(call, rows)

  const createdAt = new Date().toISOString()
  const dir = new URL(`../output/session-review-eval/${createdAt.replaceAll(':', '-')}/`, import.meta.url)
  await mkdir(dir, { recursive: true })
  const save = (name: string, text: string) => writeFile(new URL(name, dir), text, { mode: 0o600 })
  const summary = {
    createdAt, route: options.route, model, answeredModels: Object.fromEntries(answered), thinking: 'enabled', effort: EFFORT,
    systemPrompts: Object.fromEntries([...prompts].map(([sha, scenes]) => [sha, [...scenes].sort()])), set: options.set, runs: options.runs, casePrefixes: options.casePrefixes ?? null, calls: calls(),
    errors: rows.filter(r => r.outcome === 'error' || r.outcome === 'unparsable').length,
    scores: Object.fromEntries(scores.map(s => [s.id, { runs: s.runs, hardFails: s.hardFails, autoInNoAuto: s.autoInNoAuto, errors: s.errors, draftsWithMustNotAdd: s.draftsWithMustNotAdd }])),
  }
  const header = `判的模型：${model}（${options.route}，开思考，和生成同一个模型）；结论 ${rows.filter(r => r.outcome === 'auto' || r.outcome === 'hand').length} 条，挑出 ${judged.length} 条`
  await save('rows.json', `${JSON.stringify(rows, null, 1)}\n`)
  await save('summary.json', `${JSON.stringify(summary, null, 1)}\n`)
  await save('score.json', `${JSON.stringify(scores, null, 1)}\n`)
  await save('score.md', scoreTable(scores, review))
  await save('judged.json', `${JSON.stringify({ judgeModel: model, generationModel: model, isSameModelAsGeneration: true, judgeSystemSha1: sha1(JUDGE_SYSTEM), items: judged }, null, 1)}\n`)
  await save('judged.md', judgedReport(judged, header))
  const failures = failureSummary(rows, judged, calls())
  console.log(scoreTable(scores, []))
  for (const line of failures.lines) console.log(line)
  console.log(header)
  console.log(`Report: ${fileURLToPath(dir)}`)
  return failures.exitCode
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main()
