/**
 * 对话记录库规模基准：在临时目录里生成合成会话日志，用插件自己的对话记录库、追赶编排和检索入口计时，
 * 输出一张结果表（档、项目、数值、单位）和几行判定。手动运行；`--tier ci` 也用于 CI，跑完删除临时目录。
 *
 * 用法：
 *   node scripts/bench-dialogue.ts                         同 --tier all
 *   node scripts/bench-dialogue.ts --tier all              200、1 千、5 千个会话，加单个巨大日志
 *   node scripts/bench-dialogue.ts --tier ci               CI：小规模会话档加一个较小的巨大日志
 *   node scripts/bench-dialogue.ts --sessions 3 --turns 6 --huge-turns 60 --rounds 3
 *                                                          自定规模（档名记作 custom），不能和 --tier 同传
 *   node scripts/bench-dialogue.ts --tier all --corpus shaped
 *                                                          换成 shaped 语料（缺省 default），和 --tier、自定规模都能同传
 *
 * shaped 语料：同样的会话数和轮数，词表两千个词按 1/名次 抽；每十条助手消息里一条是四段以上、检索词分散在各段的长消息；
 * 另加压力样例。会话档多出 2、5、20 个词、21 个词放宽和压力样例五种查询的耗时、分阶段、候选统计，以及带已知裁剪阈值的两者都查。
 * 巨大日志一档沿用 default 语料。新读数都只报告，不加判定。
 *
 * 判定（任何一行 FAIL 退出码为 1）：
 *   - 检索前追赶不超过时间上限：实测 ≤ 预算（CATCHUP_FOCUS_BUDGET_MS）+ 单个会话最长耗时 + 收尾统计。
 *   - 两个进程同时追，库内容一致：两个进程同时从空库建同一批会话，建完的库和单个进程建的逐段相同。
 * 某一档某一项中途抛错：整次失败，写明是哪一档哪一项，不打印残缺的结果表；临时目录照常删。
 * 合成日志只用脚本里的固定词表，不含真实对话；时间从固定起点算，不取当天。
 */
import { fileURLToPath } from 'node:url'
import { fork } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { readdirSync, realpathSync, statSync, statfsSync } from 'node:fs'
import { tmpdir, cpus, platform, arch } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { DialogueRecordStore } from '../src/storage/dialogue-records.ts'
import { DIALOGUE_RECORDS_FILE } from '../src/storage/paths.ts'
import { CATCHUP_FOCUS_BUDGET_MS } from '../src/tools/dialogue-catchup.ts'
import type { SessionLog } from '../src/session-log.ts'

/** 一档的规模：sessions 个会话、每个 turns 轮；hugeTurns 是单个巨大日志的轮数。没有的部分这一档不跑。 */
export interface DialogueBenchScale {
  sessions?: number
  turns?: number
  hugeTurns?: number
}

/**
 * 命名的档。会话档每个会话 20 轮，和日常会话的长度相当；巨大日志 5 万轮，JSONL 约几十 MB，
 * 用来看整份读日志和同步切段对前台的影响。ci 档在共享 runner 上几十秒内跑完。
 */
export const DIALOGUE_BENCH_TIERS = {
  ci: { sessions: 40, turns: 20, hugeTurns: 1_000 },
  '200': { sessions: 200, turns: 20 },
  '1k': { sessions: 1_000, turns: 20 },
  '5k': { sessions: 5_000, turns: 20 },
  huge: { hugeTurns: 50_000 },
} as const satisfies Record<string, DialogueBenchScale>

/** --tier all 依次跑的档。 */
export const DIALOGUE_BENCH_ALL = ['200', '1k', '5k', 'huge'] as const

/** 检索前追赶那一项：开着的会话取 min(会话数, 这个数) 个，每个追加 FOCUS_NEW_TURNS 轮新消息再计时。 */
export const FOCUS_LIVE_SESSIONS = 30
/** 让检索前追赶在 ci 档也确实追不完：每个开着的会话追加的轮数。 */
export const FOCUS_NEW_TURNS = 300
/** 巨大日志建库期间，前台每隔这么久发一次原话检索；开始建库时先发一次。 */
export const FOREGROUND_INTERVAL_MS = 50
/** 查询延迟每项计几轮（--rounds 的缺省）。 */
export const DEFAULT_ROUNDS = 20

export type DialogueBenchUnit = 'ms' | 'MB' | '次' | '段' | '条' | '行' | '名'
export interface DialogueBenchItem { label: string; unit: DialogueBenchUnit }

/** 会话档每一档都出的行。 */
export const SESSION_TIER_ITEMS = {
  build: { label: '首次建库（后台推进连续跑到建完）', unit: 'ms' },
  buildAdvances: { label: '首次建库用的后台推进次数', unit: '次' },
  buildLogRead: { label: '首次建库期间读会话日志合计', unit: 'ms' },
  logReadMax: { label: '读一份会话日志最长', unit: 'ms' },
  keywordBuild: { label: '已有记录首次建关键词索引', unit: 'ms' },
  keywordSize: { label: '关键词索引体积', unit: 'MB' },
  addOneP50: { label: '逐条新增消息追赶中位数', unit: 'ms' },
  addOneP95: { label: '逐条新增消息追赶 p95', unit: 'ms' },
  dropSession: { label: '删除一个会话及关键词索引', unit: 'ms' },
  dbSize: { label: '建完的库体积', unit: 'MB' },
  buildRss: { label: '建库进程内存峰值', unit: 'MB' },
  rebuild: { label: '整份重建', unit: 'ms' },
  rebuildFilesPeak: { label: '重建期间库文件合计峰值（新旧两代加回滚日志）', unit: 'MB' },
  rebuildFsDrop: { label: '重建期间文件系统可用空间最大降幅（含临时文件）', unit: 'MB' },
  incremental: { label: '增量追赶（开着的会话各追加新轮后追完）', unit: 'ms' },
  focus: { label: '检索前追赶实测', unit: 'ms' },
  focusSessionMax: { label: '检索前追赶中单个会话最长（读日志、切段、第一批）', unit: 'ms' },
  focusTail: { label: '检索前追赶的收尾统计', unit: 'ms' },
  queryAllP50: { label: '原话查询（全部词命中）中位数', unit: 'ms' },
  queryAllP95: { label: '原话查询（全部词命中）p95', unit: 'ms' },
  queryAnyP50: { label: '原话查询（退到任一词命中）中位数', unit: 'ms' },
  queryAnyP95: { label: '原话查询（退到任一词命中）p95', unit: 'ms' },
  countsP50: { label: '计数查询中位数', unit: 'ms' },
  countsP95: { label: '计数查询 p95', unit: 'ms' },
  bothP50: { label: '两者都查端到端中位数', unit: 'ms' },
  bothP95: { label: '两者都查端到端 p95', unit: 'ms' },
  ledgerEmptyP50: { label: '连续检索：账本为空时原话查询中位数', unit: 'ms' },
  ledgerEmptyP95: { label: '连续检索：账本为空时原话查询 p95', unit: 'ms' },
  ledgerPartialP50: { label: '连续检索：候选给过一部分时原话查询中位数', unit: 'ms' },
  ledgerPartialP95: { label: '连续检索：候选给过一部分时原话查询 p95', unit: 'ms' },
  ledgerAllP50: { label: '连续检索：候选和邻居全给过时原话查询中位数', unit: 'ms' },
  ledgerAllP95: { label: '连续检索：候选和邻居全给过时原话查询 p95', unit: 'ms' },
  wRewrite: { label: '换词典后只重算整词列', unit: 'ms' },
  concurrent: { label: '两个进程同时建库（两边都建完）', unit: 'ms' },
  concurrentSuperseded: { label: '两个进程同时建库作废的批', unit: '次' },
  concurrentLogReads: { label: '两个进程同时建库读会话日志合计', unit: '次' },
} as const satisfies Record<string, DialogueBenchItem>

/** 巨大日志那一档（或档里巨大日志那部分）出的行。 */
export const HUGE_TIER_ITEMS = {
  hugeBuild: { label: '巨大日志建库（后台推进连续跑到建完）', unit: 'ms' },
  hugeAdvances: { label: '巨大日志建库用的后台推进次数', unit: '次' },
  hugeIdleAdvances: { label: '巨大日志建库期间空转推进次数', unit: '次' },
  hugeLogRead: { label: '读一次巨大日志', unit: 'ms' },
  hugeRss: { label: '巨大日志建库进程内存峰值', unit: 'MB' },
  hugeForegroundMax: { label: '巨大日志建库期间前台检索延迟最长', unit: 'ms' },
  hugeForegroundP95: { label: '巨大日志建库期间前台检索延迟 p95', unit: 'ms' },
  hugeLoopDelayMax: { label: '巨大日志建库期间事件循环最长停顿', unit: 'ms' },
} as const satisfies Record<string, DialogueBenchItem>

/** 两种语料档；缺省 default。 */
export const DIALOGUE_BENCH_CORPORA = ['default', 'shaped'] as const
export type DialogueBenchCorpus = (typeof DIALOGUE_BENCH_CORPORA)[number]

/** shaped 语料五种查询的名字和说法；耗时、分阶段、候选统计按查询各出一组行。 */
const SHAPED_QUERY_LABELS = { q2: '2 个词', q5: '5 个词', q20: '20 个词', relaxed: '21 个词放宽', pressure: '压力样例 3 个词' } as const
type ShapedQueryKind = keyof typeof SHAPED_QUERY_LABELS
/** 分阶段包含查库和装填；端到端减去这些阶段的耗时，余量沿用库外统计列。 */
export const PHASE_METHODS = ['search', 'stats', 'messages', 'indexedSegmentsOf', 'segmentsOf', 'turnsOf', 'neighborsOf', 'buildWindows'] as const
const queryItems = (kind: ShapedQueryKind) => {
  const label = `原话查询（${SHAPED_QUERY_LABELS[kind]}）`
  return {
    [`${kind}P50`]: { label: `${label}端到端中位数`, unit: 'ms' },
    [`${kind}P95`]: { label: `${label}端到端 p95`, unit: 'ms' },
    ...Object.fromEntries(PHASE_METHODS.flatMap(method => {
      const name = method[0]!.toUpperCase() + method.slice(1)
      return [
        [`${kind}${name}Calls`, { label: `${label}每次 ${method} 调用次数`, unit: '次' }],
        [`${kind}${name}Ms`, { label: `${label}每次 ${method} 耗时`, unit: 'ms' }],
      ]
    })),
    [`${kind}OutsideMs`]: { label: `${label}每次库外耗时`, unit: 'ms' },
    [`${kind}Hits`]: { label: `${label}search 返回的消息数（各次合计）`, unit: '条' },
    [`${kind}Messages`]: { label: `${label}search 返回的不同消息数`, unit: '条' },
    [`${kind}MatchRows`]: { label: `${label}全文匹配行数（不带 LIMIT，各次 search 合计）`, unit: '行' },
  } as Record<string, DialogueBenchItem>
}
/** shaped 语料会话档多出的行。 */
export const SHAPED_TIER_ITEMS = {
  ...queryItems('q2'), ...queryItems('q5'), ...queryItems('q20'), ...queryItems('relaxed'), ...queryItems('pressure'),
  neighbors300P50: { label: '取邻居（最多 300 个目标）中位数', unit: 'ms' },
  neighbors300P95: { label: '取邻居（最多 300 个目标）p95', unit: 'ms' },
  neighbors1200P50: { label: '取邻居（最多 1200 个目标）中位数', unit: 'ms' },
  neighbors1200P95: { label: '取邻居（最多 1200 个目标）p95', unit: 'ms' },
  windowsP50: { label: '窗口装填（最多 300 条四段消息）中位数', unit: 'ms' },
  windowsP95: { label: '窗口装填（最多 300 条四段消息）p95', unit: 'ms' },
  pressureRare: { label: '压力样例：只含罕见标识符的短消息', unit: '条' },
  pressureSingle: { label: '压力样例：另两个词各自单独出现的短消息（每个词）', unit: '条' },
  pressureTargetRank: { label: '压力样例：目标消息在候选消息里的名次', unit: '名' },
  bothPrunedP50: { label: '两者都查（带已知裁剪阈值）端到端中位数', unit: 'ms' },
  bothPrunedP95: { label: '两者都查（带已知裁剪阈值）端到端 p95', unit: 'ms' },
  bothPrunedOk: { label: '两者都查（带已知裁剪阈值）：成功', unit: '次' },
  bothPrunedDegraded: { label: '两者都查（带已知裁剪阈值）：降级', unit: '次' },
  bothPrunedTimeout: { label: '两者都查（带已知裁剪阈值）：超时', unit: '次' },
} as Record<string, DialogueBenchItem>
/** 带已知裁剪阈值那一项用的阈值：取宿主缺省阈值 8192 的整数量级，和原话评测用的相同。 */
export const BENCH_PRUNER_THRESHOLD_CHARS = 8000

/** 结果表的表头。 */
export const BENCH_TABLE_HEADER = '| 档 | 项目 | 数值 | 单位 |'
/** 这一项这次不适用时「数值」一栏写它（只用于分词器降级、没有整词列可重算的那一行），单位栏写原因。 */
export const BENCH_SKIPPED = '跳过'
/** 两行判定的名字；判定行写作「PASS：<档> / <名字>：<说明>」或「FAIL：…」。 */
export const FOCUS_VERDICT = '检索前追赶不超过时间上限'
export const CONCURRENT_VERDICT = '两个进程同时追，库内容一致'

export interface SyntheticLogOptions {
  sessionId: string
  /** 轮数。 */
  turns: number
  /** 同样的种子生成同样的正文；不同会话给不同的种子。 */
  seed: number
}

/**
 * 合成一个宿主格式的会话日志（readSessionLog 返回的形状）：会话 id、没有继承前缀、不是 seeded；
 * 序号从 0 连续递增，时间从固定起点递增。每轮：turn/start、一条用户本人的消息、一条助手正文、
 * 一次工具调用和它的结果、turn/end。每 10 轮里至少各有一条：超过 300 token、要切成几段的长助手正文，
 * 报错的工具结果，超过 300 token 的普通工具输出（收录时不收）；其余工具结果是短输出。
 * 正文只取自固定词表。多生成几轮时，前面的事件和少生成时逐字节相同（用来模拟开着的会话追加新轮）。
 */
export function syntheticSessionLog(_opts: SyntheticLogOptions): SessionLog {
  let seed = _opts.seed
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const words = ['缓存', '队列', '索引', '日志', '部署', '配置', '连接', '重试']
  const events: SessionLog['events'] = []
  const add = (type: string, data: unknown) => events.push({ type, seq: events.length, time: 1_700_000_000_000 + events.length, data })
  const content = (text: string) => [{ type: 'text', text }]
  for (let turn = 0; turn < _opts.turns; turn++) {
    const text = `${_opts.seed === 1 ? 'foregroundprobe ' : ''}alpha beta ${Array.from({ length: 8 }, () => words[Math.floor(rand() * words.length)]).join(' ')}`
    add('turn/start', {})
    add('user/message', { content: content(text), source: { kind: 'user' } })
    add('assistant/message', { message: { content: content(turn % 10 === 0 ? text.repeat(40) : text) } })
    add('tool/call', { callId: `call-${turn}`, name: 'inspect' })
    add('tool/result', { message: { toolCallId: `call-${turn}`, isError: turn % 10 === 1, content: content(turn % 10 === 2 ? text.repeat(40) : text) } })
    add('turn/end', {})
  }
  return { header: { id: _opts.sessionId, isSeeded: false }, inheritedEventCount: 0, events }
}

// 音节拼出的假词，末尾统一加 q：不和英文停用词、真实单词撞上，分词时各自是一个整词。
const SYLLABLES = 'bdfghjklmnprstvw'.split('').flatMap(c => 'aeiou'.split('').map(v => c + v))
/** shaped 语料的词表大小。 */
export const SHAPED_VOCABULARY_SIZE = 2000
const VOCABULARY = Array.from({ length: SHAPED_VOCABULARY_SIZE }, (_, i) => `${SYLLABLES[Math.floor(i / SYLLABLES.length)]}${SYLLABLES[i % SYLLABLES.length]}q`)
// 第 r 名（从 1 起）被抽中的概率正比于 1/r；累计权重表配二分查找。
const CUMULATIVE = VOCABULARY.reduce<number[]>((acc, _, i) => { acc.push((acc.at(-1) ?? 0) + 1 / (i + 1)); return acc }, [])
const zipf = (r: number) => {
  const target = r * CUMULATIVE.at(-1)!
  let lo = 0, hi = CUMULATIVE.length - 1
  while (lo < hi) { const mid = (lo + hi) >> 1; if (CUMULATIVE[mid]! < target) lo = mid + 1; else hi = mid }
  return VOCABULARY[lo]!
}
/** shaped 语料的三种查询各用词表里哪几个词：高频、中频、低频都有，长消息把其中一组分散写进各段。 */
const QUERY_WORDS = {
  q2: [VOCABULARY[119]!, VOCABULARY[699]!],
  q5: [3, 40, 150, 600, 1500].map(i => VOCABULARY[i]!),
  q20: Array.from({ length: 20 }, (_, i) => VOCABULARY[i < 10 ? i * 3 + 1 : 500 + (i - 10) * 97]!),
} as const
/** 压力样例的三个词都不在词表里：一个罕见标识符，另两个只在目标长回答里同时出现。 */
export const PRESSURE_WORDS = { rare: 'qzrareident', one: 'qztgtone', two: 'qztgttwo' } as const
/** shaped 语料五种查询的原文。 */
export const SHAPED_QUERIES: Record<ShapedQueryKind, string> = {
  q2: QUERY_WORDS.q2.join(' '), q5: QUERY_WORDS.q5.join(' '), q20: QUERY_WORDS.q20.join(' '),
  relaxed: [...QUERY_WORDS.q20, 'absentword'].join(' '),
  pressure: [PRESSURE_WORDS.rare, PRESSURE_WORDS.one, PRESSURE_WORDS.two].join(' '),
}
/** 只含罕见标识符的短消息条数。 */
export const PRESSURE_RARE_MESSAGES = 305
/** 另两个词各自单独出现的短消息条数：会话数够 3000 取 3000，不够按会话数缩，最少 100。 */
const PRESSURE_SINGLE_MAX = 3000
const PRESSURE_SINGLE_MIN = 100
/** 一段长消息里的词数：约 250 token，两段合起来超过切段上限，每段各自成一段。 */
const PARAGRAPH_WORDS = 150

/**
 * 压力样例在这个规模下的布局：各类短消息的条数，目标长回答放在哪个会话的哪一轮。
 * 第 j 条短消息（罕见标识符在前，再是两个词各自的）放进第 j % sessions 个会话、第 ⌊j / sessions⌋ % turns 轮，
 * 跟在那一轮的用户消息后面；布局只看规模，同一会话多生成几轮时不变。
 */
export function pressureLayout(scale: { sessions: number; turns: number }) {
  const single = Math.max(PRESSURE_SINGLE_MIN, Math.min(PRESSURE_SINGLE_MAX, scale.sessions))
  return { rare: PRESSURE_RARE_MESSAGES, single, targetSession: Math.floor(scale.sessions / 2), targetTurn: scale.turns > 1 ? 1 : 0 }
}

const mulberry = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/**
 * shaped 语料里第 index 个会话（id 为 s<index>，种子 index + 1）的日志，形状同 syntheticSessionLog：每轮 turn/start、
 * 一条用户消息（开头带 alpha beta，原有各项照常能查）、一条助手正文、一次工具调用和结果、turn/end。
 * 第 0、10、20… 轮的助手正文是四段的长消息，某一组查询词分散写进各段；压力样例的短消息按 pressureLayout 插在用户消息后面。
 * turns 缺省取规模的轮数；多生成几轮时，前面的事件和少生成时逐字节相同。
 */
export function shapedSessionLog(scale: { sessions: number; turns: number }, index: number, turns = scale.turns): SessionLog {
  const rand = mulberry(index + 1)
  const words = (n: number) => Array.from({ length: n }, () => zipf(rand()))
  const layout = pressureLayout(scale)
  const extras = new Map<number, string[]>()
  for (let j = index; j < layout.rare + 2 * layout.single; j += scale.sessions) {
    const turn = Math.floor(j / scale.sessions) % scale.turns
    const text = j < layout.rare ? PRESSURE_WORDS.rare : `${j < layout.rare + layout.single ? PRESSURE_WORDS.one : PRESSURE_WORDS.two} ${words(2).join(' ')}`
    extras.set(turn, [...extras.get(turn) ?? [], text])
  }
  // 填充词里去掉要分散写进各段的词，保证没有哪一段凑巧含全。
  const paragraphs = (inserts: ReadonlyArray<readonly string[]>) => inserts.map(extra => {
    const body = words(PARAGRAPH_WORDS).filter(word => !inserts.some(words => words.includes(word)))
    for (const word of extra) body.splice(Math.floor(rand() * body.length), 0, word)
    return body.join(' ')
  }).join('\n\n')
  const events: SessionLog['events'] = []
  const add = (type: string, data: unknown) => events.push({ type, seq: events.length, time: 1_700_000_000_000 + events.length, data })
  const content = (text: string) => [{ type: 'text', text }]
  for (let turn = 0; turn < turns; turn++) {
    add('turn/start', {})
    add('user/message', { content: content(`alpha beta ${words(8).join(' ')}`), source: { kind: 'user' } })
    for (const text of extras.get(turn) ?? []) add('user/message', { content: content(text), source: { kind: 'user' } })
    let answer: string
    if (index === layout.targetSession && turn === layout.targetTurn) answer = paragraphs([[PRESSURE_WORDS.one], [], [PRESSURE_WORDS.two], []])
    else if (turn % 10 === 0) {
      const query = Object.values(QUERY_WORDS)[Math.floor(rand() * 3)]!
      answer = paragraphs([0, 1, 2, 3].map(p => query.filter((_, k) => k % 4 === p)))
    } else answer = words(12).join(' ')
    add('assistant/message', { message: { content: content(answer) } })
    const text = words(8).join(' ')
    add('tool/call', { callId: `call-${turn}`, name: 'inspect' })
    add('tool/result', { message: { toolCallId: `call-${turn}`, isError: turn % 10 === 1, content: content(turn % 10 === 2 ? text.repeat(60) : text) } })
    add('turn/end', {})
  }
  return { header: { id: `s${index}`, isSeeded: false }, inheritedEventCount: 0, events }
}

/** 压力样例目标长回答的位置。 */
export function pressureTargetOf(scale: { sessions: number; turns: number }): { sessionId: string; seq: number } {
  const layout = pressureLayout(scale)
  const log = shapedSessionLog(scale, layout.targetSession)
  const has = (text: string, word: string) => text.split(/\s+/u).includes(word)
  const event = log.events.find(e => e.type === 'assistant/message' && [PRESSURE_WORDS.one, PRESSURE_WORDS.two].every(word => has((e.data as { message: { content: Array<{ text: string }> } }).message.content[0]!.text, word)))!
  return { sessionId: log.header.id!, seq: event.seq! }
}

function options() {
  const { values } = parseArgs({ options: Object.fromEntries(['tier', 'sessions', 'turns', 'huge-turns', 'rounds', 'corpus'].map(k => [k, { type: 'string' as const }])) })
  const number = (key: string, fallback?: number) => {
    if (values[key] === undefined) return fallback
    const n = Number(values[key])
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--${key} 应为正整数`)
    return n
  }
  const sessions = number('sessions'), turns = number('turns'), hugeTurns = number('huge-turns')
  const rounds = number('rounds', DEFAULT_ROUNDS)!
  const custom = sessions !== undefined || turns !== undefined || hugeTurns !== undefined
  if (values.tier !== undefined && custom) throw new Error('--tier 与 --sessions、--turns、--huge-turns 互斥')
  if ((sessions === undefined) !== (turns === undefined)) throw new Error('--sessions 和 --turns 应成对给出')
  const corpus = (values.corpus ?? 'default') as DialogueBenchCorpus
  if (!DIALOGUE_BENCH_CORPORA.includes(corpus)) throw new Error('--corpus 只能是 default 或 shaped')
  const tier = values.tier ?? 'all'
  if (tier !== 'all' && !Object.hasOwn(DIALOGUE_BENCH_TIERS, tier)) throw new Error('--tier 取值不认识')
  const tiers: Array<[string, DialogueBenchScale]> = custom ? [['custom', { sessions, turns, hugeTurns }]]
    : (tier === 'all' ? DIALOGUE_BENCH_ALL : [tier]).map(t => [t, DIALOGUE_BENCH_TIERS[t as keyof typeof DIALOGUE_BENCH_TIERS]])
  return { tiers, rounds, corpus }
}

async function main() {
  const { tiers, rounds, corpus } = options()
  // 只在基准子进程计时真实调用，业务代码保持原样；钩子在模块加载前安装。
  const timingHook = `import { registerHooks } from 'node:module';
registerHooks({ load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  if (!url.endsWith('/src/search/dialogue-windows.ts')) return result;
  const source = typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
  const measured = source.replace('export function buildWindows(', 'function measuredBuildWindows(');
  if (measured === source) throw new Error('buildWindows 计时替换未命中');
  return { ...result, source: measured + \`
export function buildWindows(input: BuildWindowsInput): DialogueWindowFill {
  const start = performance.now();
  try { return measuredBuildWindows(input) }
  finally { Reflect.get(globalThis, Symbol.for('dialogue.bench.windowTime'))?.(performance.now() - start) }
}
\` };
} });`
  const rows: string[] = [], verdicts: string[] = []
  let failed = false
  for (const [tier, scale] of tiers) {
    const root = await mkdtemp(join(tmpdir(), 'dialogue-bench-'))
    let item = '生成合成日志'
    const logs = join(root, 'logs')
    const addRows = (items: Record<string, DialogueBenchItem>, values: Record<string, number | string>) => {
      for (const [key, meta] of Object.entries(items)) {
        const value = values[key]
        const shown = typeof value !== 'number' ? value : meta.unit === 'ms' || meta.unit === 'MB' || !Number.isInteger(value) ? value.toFixed(2) : value
        rows.push(`| ${tier} | ${meta.label} | ${shown} | ${value === BENCH_SKIPPED ? '分词器降级，没有整词列' : meta.unit} |`)
      }
    }
    const workers = new Set<ReturnType<typeof fork>>()
    const concurrentReady: Array<ReturnType<typeof fork>> = []
    let concurrentStart = 0, concurrentElapsed = 0
    const worker = (mode: string, db: string, count: number) => new Promise<Record<string, number | string>>((resolve, reject) => {
      const child = fork(fileURLToPath(new URL('./bench-dialogue-worker.ts', import.meta.url)), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [...process.execArgv, '--import', 'data:text/javascript,' + encodeURIComponent(timingHook)] })
      workers.add(child)
      let stderr = '', result: Record<string, number | string>
      child.stderr!.on('data', chunk => { stderr += chunk })
      child.on('message', message => {
        if (message === 'ready') {
          concurrentReady.push(child)
          if (concurrentReady.length === 2) {
            concurrentStart = performance.now()
            for (const ready of concurrentReady) ready.send('go')
          }
        } else {
          result = message as typeof result
          if (mode === 'concurrent') concurrentElapsed = performance.now() - concurrentStart
        }
      })
      child.on('error', error => { workers.delete(child); reject(error) })
      child.on('close', (code, signal) => {
        workers.delete(child)
        if (code === 0) resolve(result)
        else reject(new Error(`子进程退出：code=${code}，signal=${signal}；${stderr}`))
      })
      child.send({ mode, root, logs, db, count, turns: scale.turns, rounds, corpus })
    })
    const writeLogs = async (count: number, turns: number, kind = corpus) => {
      await mkdir(logs, { recursive: true })
      for (let i = 0; i < count; i++) {
        const log = kind === 'shaped' ? shapedSessionLog({ sessions: count, turns }, i) : syntheticSessionLog({ sessionId: `s${i}`, turns, seed: i + 1 })
        await writeFile(join(logs, `s${i}.jsonl`), log.events.map(e => JSON.stringify(e)).join('\n'))
      }
    }
    try {
      if (scale.sessions !== undefined) {
        await writeLogs(scale.sessions, scale.turns!)
        const db = join(root, DIALOGUE_RECORDS_FILE)
        item = SESSION_TIER_ITEMS.build.label
        const values = await worker('build', db, scale.sessions)
        item = SESSION_TIER_ITEMS.concurrent.label
        const concurrentDb = join(root, 'concurrent.sqlite')
        const both = await Promise.allSettled([worker('concurrent', concurrentDb, scale.sessions), worker('concurrent', concurrentDb, scale.sessions)])
        values.concurrent = concurrentElapsed
        const results = both.map(r => { if (r.status === 'rejected') throw r.reason; return r.value })
        values.concurrentSuperseded = results.reduce((n, r) => n + Number(r.superseded), 0)
        values.concurrentLogReads = results.reduce((n, r) => n + Number(r.reads), 0)
        const stores = [db, concurrentDb].map(path => new DialogueRecordStore({ path, log: { warn() {}, info() {}, error() {} } }))
        let equal = true
        try {
          for (let i = 0; i < scale.sessions; i++) {
            const segments = stores.map(store => {
              const state = store.state()
              if (state.status === 'none') throw new Error('建完应有可读代')
              return store.segmentsOf(state.read.gen, `s${i}`, 0, Number.MAX_SAFE_INTEGER).map(({ turnSeq, seq, segment, speaker, text }) => [turnSeq, seq, segment, speaker, text])
            })
            equal &&= JSON.stringify(segments[0]) === JSON.stringify(segments[1])
          }
        } finally { stores.forEach(store => store.close()) }
        verdicts.push(`${equal ? 'PASS' : 'FAIL'}：${tier} / ${CONCURRENT_VERDICT}：逐会话逐段比较`)
        failed ||= !equal
        item = SESSION_TIER_ITEMS.rebuild.label
        const filesSize = () => readdirSync(root).filter(n => n === DIALOGUE_RECORDS_FILE || n.startsWith(`${DIALOGUE_RECORDS_FILE}-`)).reduce((n, file) => n + (statSync(join(root, file), { throwIfNoEntry: false })?.size ?? 0), 0)
        const free = () => { const s = statfsSync(root); return s.bavail * s.bsize }
        const before = free()
        let peak = filesSize(), drop = 0
        const sample = () => { peak = Math.max(peak, filesSize()); drop = Math.max(drop, before - free()) }
        // 定时器异常交回本项的错误路径，仍等待子进程退出并清理临时目录。
        let sampleError: unknown
        const timer = setInterval(() => {
          try { sample() } catch (error) { sampleError = error; clearInterval(timer) }
        }, 5)
        try {
          Object.assign(values, await worker('rebuild', db, scale.sessions))
          if (sampleError !== undefined) throw sampleError
          sample()
        }
        finally { clearInterval(timer) }
        values.rebuildFilesPeak = peak / 1024 ** 2
        values.rebuildFsDrop = drop / 1024 ** 2
        item = '增量追赶、查询和词典重算'
        Object.assign(values, await worker('measure', db, scale.sessions))
        const focus = Number(Number(values.focus).toFixed(2)), max = Number(Number(values.focusSessionMax).toFixed(2)), tail = Number(Number(values.focusTail).toFixed(2))
        const pass = focus <= CATCHUP_FOCUS_BUDGET_MS + max + tail
        verdicts.push(`${pass ? 'PASS' : 'FAIL'}：${tier} / ${FOCUS_VERDICT}：实测 ${focus}，预算 ${CATCHUP_FOCUS_BUDGET_MS}，单个会话最长 ${max}，收尾统计 ${tail}`)
        failed ||= !pass
        addRows(SESSION_TIER_ITEMS, values)
        rows.push(`| ${tier} | 两者都查：降级 | ${values.bothDegraded}/${rounds} | 次 |`)
        rows.push(`| ${tier} | 连续检索（账本各状态合计）：降级 | ${values.ledgerDegraded}/${values.ledgerRounds} | 次 |`)
        if (corpus === 'shaped') addRows(SHAPED_TIER_ITEMS, values)
      }
      if (scale.hugeTurns !== undefined) {
        item = HUGE_TIER_ITEMS.hugeBuild.label
        await rm(logs, { recursive: true, force: true })
        await writeLogs(1, 1, 'default')
        const huge = syntheticSessionLog({ sessionId: 's1', turns: scale.hugeTurns, seed: 2 })
        await writeFile(join(logs, 's1.jsonl'), huge.events.map(e => JSON.stringify(e)).join('\n'))
        addRows(HUGE_TIER_ITEMS, await worker('huge', join(root, 'huge.sqlite'), 2))
      }
    } catch (error) { throw new Error(`FAIL：${tier} / ${item}：${String(error)}`) }
    finally {
      await Promise.all([...workers].filter(child => child.exitCode === null && child.signalCode === null).map(child => new Promise<void>(resolve => { child.once('close', () => resolve()); child.kill() })))
      await rm(root, { recursive: true, force: true })
    }
  }
  console.log(`Node ${process.version} · ${platform()} ${arch()} · ${cpus()[0]?.model}`)
  if (corpus === 'shaped') console.log('语料：shaped（巨大日志一档沿用 default 语料）')
  console.log([BENCH_TABLE_HEADER, '| --- | --- | ---: | --- |', ...rows, ...verdicts].join('\n'))
  if (failed) process.exitCode = 1
}
if (process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  try { await main() } catch (error) { console.error(String(error)); process.exitCode = 1 }
}
