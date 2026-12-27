/**
 * 存储规模基准：在临时目录生成一棵记忆根，用插件自己的存储层与工具执行器计时常见操作，
 * 输出 markdown 表格（各操作的中位数耗时）。默认模式手动运行；规模模式也用于 CI，跑完删除临时目录。
 *
 * 用法：
 *   pnpm bench:storage                                   默认 10 个项目 × 1000 条 + 200 条 global，每项 10 轮
 *   pnpm bench:storage --projects 3 --per-project 100 --rounds 5
 *   node scripts/bench-storage.ts --projects 3 ...       同上（Node ≥23.6 原生执行 .ts）
 *
 *   node scripts/bench-storage.ts --tier all             同一项目的 1 千、5 千、2 万条在用记忆
 *   node scripts/bench-storage.ts --tier 5k --rounds 3    CI：1 千与 5 千同机比较
 *   node scripts/bench-storage.ts --thin-deletes --rounds 3   疏化首轮：100、300、1000 条全局记忆，每条都有一版要删
 *   node scripts/bench-storage.ts --history-versions --rounds 7   一条记忆带 10、100、500 个历史版本时做一次状态变化、替换
 * 规模模式：选大档时自动带上 1 千参照，各档先都生成好；各项报中位数和 p95。整条更新、补证、状态变化三种写入各自按同机比值判定，
 * 新建和这三种写入每轮每档连做 5 次、几档按轮交替计时，抵消单次抖动和机器状态的漂移；
 * 任何一项超门槛退出码非 0；每一档还核对注入的索引区（主题目录和成员行）在严格、放宽两种模式下都不超过绝对上限，
 * 超了同样退出码非 0（项目记忆按 30 个主题加「未整理」写好主题索引）；新建照常计时、算比值，只报告不判定：新建的判重要读整个作用域给候选打分，
 * 随规模增长是已知的，等判重有了索引再加断言。
 * 历史、关联和侧表按固定比例生成；索引与日志放在临时目录中、记忆根之外，避免污染用户状态。
 *
 * 计时口径（每项先空跑一轮预热，不计入；之后跑 --rounds 轮取中位数）：
 *   - 构造：新建 SidecarStore + FileTable，零 I/O（应接近 0 ms）。
 *   - readScope（当前项目 + global）：按范围读两目录（读文件、解析、合并召回统计），执行器切换后每次工具调用的基本成本。
 *     解析缓存是热的（同一个文件表反复读）；另列冷读（每轮新建文件表，缓存是空的）与关缓存两行作对照。
 *     关缓存仍走缓存的冻结与存取，不等于加缓存之前的版本：比冷读有没有变慢，要拿同机的上一个版本背靠背跑。
 *     生成完先等过解析缓存的 racy 窗口（3 s），否则刚写下的文件都不进缓存。表后报缓存填满一次的堆增量。
 *   - 快照冻结：SnapshotCache.assemble，每轮一个新 session（预读可见记录 + 组装 + 首次冻结计召回）。
 *   - 疏化历史版本（规模模式）：打开清理、缺省保留期下对当前项目 + global 疏化一遍；生成的版本都在保留期内，测的是没有要删时的常态，只报告不判定。
 *   - 疏化首轮（--thin-deletes）：每轮新建一棵根，N 条全局记忆各三版、都在保留期之外（打开清理、缺省保留期下三版都删），
 *     计第一次疏化（N 条都要删）和紧接着的第二次（没有要删的）；时钟固定。只报告不判定。
 *   - 带历史版本的写入（--history-versions）：每档一棵根（200 条无关记忆，带派生索引和操作日志），每轮新建一条记忆、铺好 N 个历史版本，
 *     默认配置下经保存管线做一次整段改写的状态变化和一次替换，计耗时和这次写入解析了几个版本文件（生成的记忆没有状态起点，要读最新的一版补起点）。
 *     解析数各档不同时退出码非 0；500 版对 10 版的耗时比值只报告，2 倍是初定的参照线。
 *     另量一份存档样本：带三条变化记录（之前是什么、原因都写满上限）的记忆做一次状态变化，报这次历史版本文件的字节数。
 *   - memory_search / memory_save / update / memory_health：对应执行器；不接 llm / sessionQuery，health 只有规则层。
 *     执行器按范围读：search 与快照读当前项目 + global，health 单层读该层（含 .archive/）+ global，全库体检读全部目录。
 *   - 检索指标（表后单列）：两条查询 × 两个分词档（bigram 档关掉 jieba 加载器得到；jieba 档要装了可选依赖），各报
 *     search 中位数（端到端 executeSearch）、预筛通过率（解析的文件数 / 顶层列出文件数）、打分阶段堆增量，并按门槛判 PASS / FAIL；
 *     门槛相对同机参照算：原查询对同一查询的旧检索路径（全部词项命中的 queryScope + 命中词数排序），全部文件过预筛的
 *     查询对 readScope；固定毫秒基线会把机器快慢误判成回归。
 *     jieba 首次加载在所有计时之前单独测一次，不进任何中位数。堆采样要 gc：没带 --expose-gc 时运行时打开该开关。
 * 页缓存是热的：测的是同一进程内反复操作的稳态，不含冷盘 I/O。
 */
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir, cpus, platform, arch } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { FileTable } from '../src/storage/file-table.ts'
import { ParseCache } from '../src/storage/parse-cache.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { encodeRecord } from '../src/storage/frontmatter.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, HISTORY_DIR, WORKSPACE_MARKER, workspaceDirName } from '../src/storage/paths.ts'
import { resolveDuplicates, type MemoryLogger, type ScopeReadResult } from '../src/storage/table.ts'
import { CONFIDENCE_BY_SOURCE, type MemoryRecord } from '../src/record-schema.ts'
import { MemoryStore } from '../src/store.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import { SnapshotCache, prereadSnapshot } from '../src/runtime.ts'
import { assembleSnapshot } from '../src/snapshot.ts'
import { INDEX_AREA_TOKEN_CAP } from '../src/snapshot-index.ts'
import { memberLine } from '../src/topic-index.ts'
import { INDEX_DIR, INDEX_ENTRY_FILE, INDEX_TOPICS_DIR } from '../src/storage/index-store.ts'
import { PendingDecisionsStore } from '../src/governance/decisions.ts'
import { SnapshotStore } from '../src/governance/snapshots.ts'
import { adviceIgnoreSchema, memorySnapshotSchema, pendingDecisionSchema, scanCacheSchema } from '../src/governance/schema.ts'
import { resolveHealthThresholds } from '../src/governance/health-presets.ts'
import { executeSearch } from '../src/tools/search.ts'
import { executeSave } from '../src/tools/save.ts'
import { executeHealth } from '../src/tools/health.ts'
import { resetJieba, tokenizerForQuery, type JiebaLoader } from '../src/search/jieba-segmenter.ts'
import { rankRecords, RANKING_FIELDS } from '../src/search/ranking.ts'
import { expandQueryTerms, matchScore } from '../src/text.ts'
import { DerivedIndex } from '../src/storage/derived-index.ts'
import { OpJournal } from '../src/storage/op-journal.ts'
import { createRootLock } from '../src/storage/root-lock.ts'
import { FileVersionHistory, newVersionId } from '../src/storage/history.ts'
import { computeDigest } from '../src/storage/frontmatter.ts'
import { DERIVED_INDEX_FILE, OP_JOURNAL_FILE } from '../src/storage/paths.ts'
import { commitChange, historySteps } from '../src/commit-change.ts'
import { runSavePipeline } from '../src/pipeline.ts'
import { CHANGE_TRAIL_CAP, CHANGE_TRAIL_TEXT_LIMIT } from '../src/change.ts'
import { thinHistory } from '../src/history-thinning.ts'
import { HISTORY_RETENTION_DEFAULTS, resolveHistoryRetention } from '../src/retention.ts'
import { ledgerSteps } from '../src/governance/op-steps.ts'
import { goneCopies } from '../src/tools/workspace-gate.ts'
import { stalenessNote } from '../src/record-freshness.ts'
import { withinValidity } from '../src/record-freshness.ts'

const GLOBAL_COUNT = 200
/** 生成完等这么久再计时：比解析缓存的 racy 窗口（3 s）多一点。 */
const SETTLE_WAIT_MS = 3_100
const DAY = 86_400_000

const { values: opts } = parseArgs({
  options: {
    tier: { type: 'string' },
    projects: { type: 'string', default: '10' },
    'per-project': { type: 'string', default: '1000' },
    rounds: { type: 'string', default: '10' },
    'thin-deletes': { type: 'boolean', default: false },
    'history-versions': { type: 'boolean', default: false },
  },
})
function positiveInt(name: string, raw: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} 必须是正整数：${raw}`)
  return n
}
const projects = positiveInt('projects', opts.projects)
const perProject = positiveInt('per-project', opts['per-project'])
const rounds = positiveInt('rounds', opts.rounds)

const TIERS = { '1k': 1000, '5k': 5000, '20k': 20000 } as const
const tier = opts.tier
if (tier !== undefined) {
  if (tier !== 'all' && !(Object.hasOwn(TIERS, tier))) throw new Error('--tier 只接受 1k、5k、20k、all')
  if (process.argv.slice(2).some(arg => /^--(?:projects|per-project)(?:=|$)/u.test(arg))) {
    throw new Error('--tier 不能与 --projects 或 --per-project 同传')
  }
}

// —— 确定性数据生成 ——

/** mulberry32：同参数每次生成同一棵树，前后两次基准可比。 */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rand = prng(20261022)
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]

// 小写词与中文短语：不带反引号、路径、引号、全大写缩写，避免被去重的实体轴当成实体
const WORDS = ['redis', 'postgres', 'vite', 'kafka', 'docker', 'nginx', 'vitest', 'pnpm', 'zod', 'grpc', 'webpack', 'eslint', 'terraform', 'sqlite', 'prisma', 'rollup', 'deno', 'bun', 'jest', 'helm']
const PHRASES = ['部署流程', '缓存失效', '连接池上限', '迁移脚本', '发版检查', '日志采样', '权限模型', '重试策略', '索引重建', '配置加载', '超时阈值', '构建缓存']
const TYPES = ['profile', 'preference', 'knowledge', 'project', 'reference', 'procedure'] as const
const MODES = ['user-explicit', 'user-behavior', 'environment-observed', 'agent-inferred', 'agent-action-confirmed'] as const

function makeRecord(id: string, name: string, loc: { scope: 'global' } | { scope: 'workspace'; workspacePath: string }, now: number): MemoryRecord {
  const w1 = pick(WORDS), w2 = pick(WORDS), p1 = pick(PHRASES), p2 = pick(PHRASES)
  const roll = rand()
  const status = roll < 0.95 ? 'active' : roll < 0.98 ? 'superseded' : 'deleted'
  const updatedAt = now - Math.floor(rand() * 60 * DAY)
  const createdAt = updatedAt - Math.floor(rand() * 30 * DAY)
  const mode = pick(MODES)
  return {
    id, name, type: pick(TYPES), ...loc,
    tags: [w1, p1],
    content: `${p1}里 ${w1} 与 ${w2} 配合时要先确认${p2}，第 ${Math.floor(rand() * 100)} 次排查记下的经验：改动后重跑 ${w2} 相关检查，再看${p1}是否回归。`,
    summary: `${w1} ${p1}要点`,
    source: { sessionId: `bench-${Math.floor(rand() * 500)}`, eventRange: [0, Math.floor(rand() * 200)], sourceMode: mode },
    createdAt, updatedAt, lastConfirmedAt: updatedAt,
    lastRecalledAt: null, recallCount: 0,
    status,
    // 置信度不超过 sourceMode 上限：否则维护点首次读到会按上限收口并回写，数据集在预热轮被改写
    confidence: Math.min(pick([0.5, 0.8, 0.9]), CONFIDENCE_BY_SOURCE[mode]),
    // deleted 落 .archive/ 且 deletedAt 留在 14 天清扫窗口内，否则维护点会把它们搬家或物理清掉、改变数据集
    ...(status === 'deleted' ? { deletedAt: now - Math.floor(rand() * 5 * DAY) } : {}),
  }
}

/** 按插件自己的布局落盘：非 active 的进 .archive/，和维护点整理后的目录一致，计时轮里没有搬家。 */
async function writeDir(dir: string, records: MemoryRecord[]): Promise<void> {
  await mkdir(join(dir, ARCHIVE_DIR), { recursive: true })
  await Promise.all(records.map(r =>
    writeFile(join(r.status === 'active' ? dir : join(dir, ARCHIVE_DIR), `${r.name}.md`), encodeRecord(r, {}), 'utf8')))
}

async function generate(root: string, workspaces: string[], now: number): Promise<MemoryRecord[]> {
  const all: MemoryRecord[] = []
  const globals = Array.from({ length: GLOBAL_COUNT }, (_, i) =>
    makeRecord(`mem_bench_g_${i}`, `bench-global-${i}`, { scope: 'global' }, now))
  await writeDir(join(root, GLOBAL_DIR), globals)
  all.push(...globals)
  for (const [w, wsPath] of workspaces.entries()) {
    const dir = join(root, workspaceDirName(wsPath))
    const records = Array.from({ length: perProject }, (_, i) =>
      makeRecord(`mem_bench_w${w}_${i}`, `bench-w${w}-${i}`, { scope: 'workspace', workspacePath: wsPath }, now))
    await writeDir(dir, records)
    await writeFile(join(dir, WORKSPACE_MARKER), `${wsPath}\n`, 'utf8')
    all.push(...records)
  }
  return all
}

// —— 计时 ——

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

async function bench(label: string, fn: (round: number) => Promise<unknown>): Promise<{ label: string; ms: number }> {
  await fn(-1) // 预热，不计入
  const samples: number[] = []
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now()
    await fn(i)
    samples.push(performance.now() - t0)
  }
  return { label, ms: median(samples) }
}

// —— 检索指标 ——

/**
 * search 中位数的门槛按「相对同一次运行里的参照」算，不用固定毫秒基线：读盘占检索耗时的大头，而读盘速度随机器
 * 与负载差 1.5 到 2 倍，固定基线会把机器差异误判成回归。参照与被测同机同轮，差值只剩分词、打分和多解析的文件。
 * - legacy：同一查询走改排序之前的检索路径（见下方 legacyMs），给只让少数文件过预筛的查询用。
 * - readScope：按范围读两目录的中位数，给全部文件都过预筛的查询用——它的下限就是一次完整读取。
 */
const SEARCH_MAX_INCREASE_MS = 80
const SCORING_HEAP_LIMIT_MB = 2
/**
 * 原查询只让少数文件过预筛；第二条由每个文件 frontmatter 都有的键 status 与每条生成正文都有的「检查」组成
 * （scope 是保留键、不写进文件，用不上），预筛下全部文件要解析、全部候选进打分，是读盘与打分的最坏情形。
 * minPassRate 用来确认它确实如此。
 */
const SEARCH_QUERIES = [
  { label: '原查询', query: `${WORDS[0]} 部署流程`, minPassRate: 0, reference: 'legacy' },
  { label: '常见词 + frontmatter 键', query: 'status 检查', minPassRate: 0.99, reference: 'readScope' },
] as const

/** 关掉 jieba 的加载器：tokenizerForQuery 退回 bigram，与没装可选依赖时走同一条路。 */
const jiebaOff: JiebaLoader = {
  importJieba: () => Promise.reject(Object.assign(new Error('bench：bigram 档'), { code: 'ERR_MODULE_NOT_FOUND' })),
  readMainDictionary: () => new Uint8Array(),
}

/** 堆采样用的 gc：带 --expose-gc 启动时直接用，否则运行时打开这个 V8 开关再取。 */
function exposeGc(): () => void {
  const exposed = (globalThis as { gc?: () => void }).gc
  if (exposed) return exposed
  setFlagsFromString('--expose-gc')
  return runInNewContext('gc') as () => void
}
const gc = exposeGc()

// —— 主流程 ——

let warnings = 0
const quietLog: MemoryLogger = { info() {}, warn() { warnings++ }, error() { warnings++ } }
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const newSidecar = (root: string, lock?: ReturnType<typeof createRootLock>) => new SidecarStore({
  root, lock,
  schemas: { snapshots: memorySnapshotSchema, pending: pendingDecisionSchema, scanCache: scanCacheSchema, adviceIgnores: adviceIgnoreSchema },
  log: quietLog,
})

// 分词器降级告警收在这里：jieba 档据此判断可用与否，bigram 档的「未安装」告警是预期的
const segmenterWarnings: string[] = []
const searchTokenizer = { log: { warn(message: string) { segmenterWarnings.push(message) } } }

/** 大档每种判定的写入，中位数至多是同次运行中 1 千档的三倍。 */
const WRITE_RATIO_LIMIT = 3
const HISTORY_SHARE = 0.2
const LINK_SHARE = 0.1
const STATS_SHARE = 0.3
const VERSIONS_PER_MEMORY = 2
const WRITE_LABELS = ['新建', '整条更新（refine）', '补证（corroborate）', '状态变化（state-change）'] as const
/** 只报比值、不进退出码的写入（理由见头注释）。 */
const REPORT_ONLY_LABELS: ReadonlySet<string> = new Set([WRITE_LABELS[0]])
/** 规模模式给项目记忆写的主题数（另有「未整理」）。 */
const SCALE_TOPICS = 30
interface ScaleRow { tier: string; label: string; ms: number; p95: number }

/** 给一个目录写主题索引：在用记忆按先后均分进 SCALE_TOPICS 个主题，余下的进「未整理」。 */
async function writeTopicIndex(dir: string, records: readonly MemoryRecord[]): Promise<void> {
  const root = join(dir, INDEX_DIR)
  await mkdir(join(root, INDEX_TOPICS_DIR), { recursive: true })
  const active = records.filter(r => r.status === 'active')
  const per = Math.floor(active.length / (SCALE_TOPICS + 1))
  const line = (r: MemoryRecord) => memberLine({ id: r.id, name: r.name, summary: r.summary, fileName: `${r.name}.md` })
  let entry = '# 记忆索引\n'
  for (let t = 0; t < SCALE_TOPICS; t++) {
    entry += `\n## [规模主题 ${t}](topics/scale-${t}.md)\n这个主题收着同一类排查经验，用来量注入的索引区\n`
    await writeFile(join(root, INDEX_TOPICS_DIR, `scale-${t}.md`), `# 规模主题 ${t}\n\n${active.slice(t * per, (t + 1) * per).map(line).join('\n')}\n`, 'utf8')
  }
  await writeFile(join(root, INDEX_TOPICS_DIR, '_unsorted.md'), `# 未整理\n\n${active.slice(SCALE_TOPICS * per).map(line).join('\n')}\n`, 'utf8')
  await writeFile(join(root, INDEX_ENTRY_FILE), entry, 'utf8')
}

/**
 * 新建和三种判定的写入每轮每档做几次，每次单独计时，中位数取全部样本：单次写入只有几毫秒，每档只计 --rounds 次时
 * 一两次抖动就能左右中位数。
 */
const WRITE_OPS_PER_ROUND = 5

/** 生成并核验一档的数据，装配存储层和工具执行器依赖。step 报当前步骤（失败时说卡在哪一步），关句柄、删临时目录交给 cleanup。 */
async function buildScaleWorld(name: string, step: (item: string) => void, cleanup: (fn: () => unknown) => void) {
  const initialWarnings = warnings
  step('创建临时目录')
  const temp = await mkdtemp(join(tmpdir(), 'plastic-scale-'))
  cleanup(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'memories')
  const workspacePath = '/bench/project-00'
  const dir = join(root, workspaceDirName(workspacePath))
  const count = TIERS[name as keyof typeof TIERS]
  const now = Date.now()
  step('生成数据')
  const records = Array.from({ length: count }, (_, i) => ({
    ...makeRecord(`mem_scale_${i}`, `scale-${i}`, { scope: 'workspace', workspacePath }, now),
    status: 'active' as const, deletedAt: undefined,
  }))
  for (let i = 0; i < count * LINK_SHARE; i++) {
    const target = records[(i + 1) % count]
    records[i].related = [target.id]
    records[i].premises = [{ id: target.id, digest: computeDigest(target.name, target.summary, target.content) }]
  }
  // 分批写文件，避免大档同时打开数万文件耗尽文件描述符。
  for (let i = 0; i < records.length; i += 100) await writeDir(dir, records.slice(i, i + 100))
  await writeFile(join(dir, WORKSPACE_MARKER), `${workspacePath}\n`, 'utf8')
  await writeTopicIndex(dir, records)
  const globals = Array.from({ length: GLOBAL_COUNT }, (_, i) => ({
    ...makeRecord(`mem_scale_g_${i}`, `scale-global-${i}`, { scope: 'global' }, now),
    status: 'active' as const, deletedAt: undefined,
  }))
  await writeDir(join(root, GLOBAL_DIR), globals)
  const history = new FileVersionHistory()
  const layer = { dir, loc: { scope: 'workspace' as const, workspacePath } }
  for (const record of records.slice(0, count * HISTORY_SHARE)) {
    for (let v = 0; v < VERSIONS_PER_MEMORY; v++) {
      const endedAt = now - (VERSIONS_PER_MEMORY - v) * DAY
      await history.write(layer, {
        versionId: newVersionId(endedAt, []), record: { ...record, content: `${record.content} 旧状态 ${v}` },
        extras: {}, startedAt: endedAt - DAY, endedAt, kind: 'state-change',
        writes: [{ op: `seed-${record.id}-${v}`, at: endedAt }],
      })
    }
  }
  const lock = createRootLock({ root, log: quietLog })
  const sidecar = newSidecar(root, lock)
  const index = new DerivedIndex({ path: join(temp, DERIVED_INDEX_FILE), log: quietLog })
  cleanup(() => index.close())
  const journal = new OpJournal({ path: join(temp, OP_JOURNAL_FILE), log: quietLog })
  cleanup(() => journal.close())
  const table = new FileTable({ root, lock, index, journal, stats: sidecar.recallStats, log: quietLog,
    isStale: (r, at) => stalenessNote(r, registry.get(r.type).decayDays, at) !== '' })
  const store = new MemoryStore(table, quietLog, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, lock)
  const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store) })
  store.registerSteps(ledgerSteps(decisions, quietLog))
  store.registerSteps(historySteps(store, snapshots, quietLog))
  await sidecar.recallStats.putMany(records.slice(0, count * STATS_SHARE).map(r =>
    [r.id, { id: r.id, recallCount: 3, lastRecalledAt: now - DAY }]))
  // 改前快照也按库规模增长，避免在空侧表上测整表读取。
  const seedSnapshots = new SnapshotStore(sidecar.snapshots)
  for (const r of records.slice(0, count * HISTORY_SHARE)) {
    await seedSnapshots.capture({ operation: 'pre-update', description: '历史状态的改前快照', records: [r] }, now - DAY)
  }
  step('核验生成数据')
  const visible = await table.readScope([dir, join(root, GLOBAL_DIR)])
  if (visible.records.length !== count + GLOBAL_COUNT) throw new Error('在用记忆数量不符')
  const historyIds = await history.memoryIds(dir)
  let versions = 0
  for (const id of historyIds) versions += (await history.list(layer, id)).versions.length
  const related = visible.records.filter(r => r.record.related?.length).length
  const premises = visible.records.filter(r => r.record.premises?.length).length
  if (historyIds.length !== count * HISTORY_SHARE || versions !== count * HISTORY_SHARE * VERSIONS_PER_MEMORY
    || related !== count * LINK_SHARE || premises !== count * LINK_SHARE) throw new Error('历史或关联数量不符')
  if (warnings !== initialWarnings) throw new Error('生成或装配出现存储告警，不能作为正常路径计时')
  console.log(`${name} 数据核验：项目在用 ${count}，global ${GLOBAL_COUNT}，带历史 ${historyIds.length}，版本文件 ${versions}，related ${related}，premises ${premises}`)
  await new Promise(resolve => setTimeout(resolve, SETTLE_WAIT_MS))
  const exec = { signal: new AbortController().signal } as ToolRunContext
  const contextOf = async () => ({ workspacePath, session: { id: 'scale-session', lastSeq: 10, turnStartSeq: 5 } })
  const readSessionLog = async () => ({ header: { isSeeded: false }, inheritedEventCount: 0,
    events: [{ type: 'turn/start', seq: 5, time: 1 }, { type: 'user/message', seq: 6,
      data: { role: 'user', content: [{ type: 'text', text: '记一下' }], source: { kind: 'user' } } }] })
  const deps = { store, registry, snapshots, decisions, host: { saveContextOf: contextOf, readSessionLog } }
  return { name, count, root, lock, workspacePath, records, history, layer, store, snapshots, exec, contextOf, deps }
}
type ScaleWorld = Awaited<ReturnType<typeof buildScaleWorld>>

async function runScale(selected: string): Promise<void> {
  const names = selected === 'all' ? ['1k', '5k', '20k'] : selected === '1k' ? ['1k'] : ['1k', selected]
  const rows: ScaleRow[] = []
  const initialWarnings = warnings
  let failing = `${names[0]} / 创建临时目录`
  const cleanups: Array<() => unknown> = []
  /**
   * 计一项：每档先预热 1 次不计入，之后 rounds 轮、每轮每档连做 perRound 次，每次单独计时。各档按轮交替，先后顺序逐轮正反调换
   * （1k、5k，5k、1k，……），机器状态的漂移（降频、别的进程抢占）落在各档上大致相同，比值不取决于各档碰上的时段。
   * 同一档的几次连着做：单次操作紧跟在另一档的操作后面会变快，逐次穿插会把小档量得偏快。
   */
  const measure = async (worlds: readonly ScaleWorld[], label: string, perRound: number, fn: (world: ScaleWorld, seq: number) => Promise<unknown>) => {
    const samples = new Map(worlds.map(world => [world, [] as number[]]))
    for (const world of worlds) {
      failing = `${world.name} / ${label}`
      await fn(world, -1)
    }
    for (let r = 0; r < rounds; r++) {
      for (const world of r % 2 === 0 ? worlds : [...worlds].reverse()) {
        failing = `${world.name} / ${label}`
        for (let k = 0; k < perRound; k++) {
          const start = performance.now()
          await fn(world, r * perRound + k)
          samples.get(world)!.push(performance.now() - start)
        }
      }
    }
    if (warnings !== initialWarnings) throw new Error('计时出现存储告警，不能作为正常路径计时')
    for (const world of worlds) {
      const sorted = samples.get(world)!.sort((a, b) => a - b)
      rows.push({ tier: world.name, label, ms: median(sorted), p95: sorted[Math.ceil(sorted.length * 0.95) - 1] })
    }
  }
  try {
    // 各档先都生成好、同时留着，判定比值的写入才能交替计时
    const worlds: ScaleWorld[] = []
    for (const name of names) worlds.push(await buildScaleWorld(name, item => { failing = `${name} / ${item}` }, fn => { cleanups.push(fn) }))
    await tokenizerForQuery('预热', searchTokenizer)
    await measure(worlds, WRITE_LABELS[0], WRITE_OPS_PER_ROUND, async ({ exec, deps }, seq) => {
      const words = Array.from({ length: 6 }, () => Math.random().toString(36).slice(2, 10))
      const r = await executeSave({ action: 'create', name: `scale-save-${seq + 1}`, type: 'knowledge',
        scope: 'workspace', content: words.join(' '), summary: words.slice(0, 2).join(' '), sourceMode: 'user-explicit' }, exec, deps)
      if (r.kind !== 'saved') throw new Error(`未落盘：${r.kind}`)
    })
    for (const [i, change] of (['refine', 'corroborate', 'state-change'] as const).entries()) {
      await measure(worlds, WRITE_LABELS[i + 1], WRITE_OPS_PER_ROUND, async ({ records, count, exec, deps }, seq) => {
        const target = records[(seq + 1) % Math.floor(count * HISTORY_SHARE)]
        // 状态变化整段改写：在原文后面追加的状态变化不另存历史版本，量不到留档
        const content = change === 'state-change' ? `第 ${seq + 2} 次变化：${target.content}` : `${target.content} ${change} 第 ${seq + 2} 次变化`
        const r = await executeSave(change === 'corroborate'
          ? { action: 'update', id: target.id, change, sourceMode: 'user-explicit' }
          : { action: 'update', id: target.id, change, name: target.name, type: target.type, scope: 'workspace',
              content, summary: target.summary, sourceMode: 'user-explicit' }, exec, deps)
        if (r.kind !== 'updated') throw new Error(`未更新：${r.kind}`)
      })
    }
    for (const world of worlds) {
      const { name, root, lock, workspacePath, records, history, layer, store, snapshots, exec, contextOf } = world
      failing = `${name} / 核验状态变化留档`
      // 预热改的是 records[0]，计时从 records[1] 起：两边各查一条
      for (const target of [records[0], records[1]]) {
        if ((await history.list(layer, target.id)).versions.length <= VERSIONS_PER_MEMORY) {
          throw new Error(`状态变化没有给 ${target.id} 留下新历史版本`)
        }
      }
      const cache = new SnapshotCache({ store, registry, budget: 4000, memoryRoot: root, evidenceLookup: 'strict', log: quietLog, snapshots })
      await measure([world], '快照冻结（当前项目 + global）', 1, async () => {
        const session = {}
        cache.setWorkspacePath(session, workspacePath)
        if (!(await cache.assemble(session))?.startsWith('# 长期记忆')) throw new Error('快照未组装')
      })
      // 打开清理时，冻结点在维护之后疏化同一范围的历史版本。生成的版本都在保留期内，测的是疏化过之后的常态：逐条列版本、没有要删的
      const thinRule = resolveHistoryRetention({ ...HISTORY_RETENTION_DEFAULTS, cleanupOldVersions: true })
      if (!thinRule.ok) throw new Error(thinRule.problem)
      await measure([world], '疏化历史版本（当前项目 + global，没有要删的）', 1, async () => {
        const outcome = await thinHistory({ store, snapshots }, { kind: 'visible', workspacePath, usesGlobal: true }, thinRule.retention, Date.now(), quietLog)
        if (outcome.removed.length > 0 || outcome.deferred.length > 0) throw new Error('疏化删了版本或没做完')
      })
      // 规模不变量：注入的索引区和记忆条数脱钩。冻结已做过维护，这里按冻结的同一套预读和组装量索引区
      failing = `${name} / 注入索引区上限`
      const preread = await prereadSnapshot(store, workspacePath)
      for (const overflow of ['strict', 'relax'] as const) {
        const { indexArea } = assembleSnapshot({ ...preread, registry, budget: 4000, now: Date.now(), workspacePath, memoryRoot: root, overflow })
        const pass = indexArea.tokens <= INDEX_AREA_TOKEN_CAP
        console.log(`${pass ? 'PASS' : 'FAIL'}：${name} / 注入索引区（${overflow}）约 ${indexArea.tokens} token，上限 ${INDEX_AREA_TOKEN_CAP}`)
        if (!pass) process.exitCode = 1
      }
      await measure([world], 'memory_search', 1, async () => {
        const r = await executeSearch({ query: `${WORDS[0]} 部署流程` }, exec, { store, registry, host: { contextOf } })
        if (!r.hits.length) throw new Error('检索没有命中')
      })
      // 主题路径只报告耗时，沿用当前档位和数据，不另设门槛。
      await measure([world], '按主题列出', 1, async () => {
        const r = await executeSearch({ topic: '规模主题 0' }, exec, { store, registry, host: { contextOf } })
        if (!r.browse?.total) throw new Error('主题没有成员')
      })
      await measure([world], '主题内检索', 1, async () => {
        const r = await executeSearch({ topic: '规模主题 0', query: `${WORDS[0]} 部署流程` }, exec, { store, registry, host: { contextOf } })
        if (!r.hits.length) throw new Error('主题内检索没有命中')
      })
      // 每轮新建侧表：同一个侧表反复读会命中按文件签名缓存的解析结果，量不出整表读随条数的增长
      await measure([world], '扫描整张召回统计表 冷读（stats.list，每轮新侧表）', 1, () => newSidecar(root, lock).recallStats.list())
      await measure([world], '冻结时整份改前快照清单（SnapshotStore.list）', 1, () => snapshots.list())
    }
  } catch (error) {
    console.error(`FAIL：${failing}：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  } finally {
    for (const fn of cleanups.reverse()) await fn()
  }
  // 写入交替计时，各档的行混在一起：按档位顺序重排（排序稳定，档内保持计时顺序）
  rows.sort((a, b) => names.indexOf(a.tier) - names.indexOf(b.tier))
  console.log(`每项每档预热 1 次；新建和三种写入计 ${rounds} 轮 × 每轮 ${WRITE_OPS_PER_ROUND} 次、各档按轮交替，其余计 ${rounds} 轮；p95 取排序后的第 ceil(样本数 × 0.95) 项`)
  console.log('| 规模 | 操作 | 中位数 ms | p95 ms |')
  console.log('| --- | --- | ---: | ---: |')
  for (const row of rows) console.log(`| ${row.tier} | ${row.label} | ${row.ms.toFixed(2)} | ${row.p95.toFixed(2)} |`)
  for (const name of names.slice(1)) for (const label of WRITE_LABELS) {
    const baseline = rows.find(r => r.tier === '1k' && r.label === label)!.ms
    const ratio = rows.find(r => r.tier === name && r.label === label)!.ms / baseline
    if (REPORT_ONLY_LABELS.has(label)) {
      console.log(`仅报告：${name} / 1k ${label} = ${ratio.toFixed(3)}，不判定`)
      continue
    }
    const pass = Number.isFinite(ratio) && ratio <= WRITE_RATIO_LIMIT
    console.log(`${pass ? 'PASS' : 'FAIL'}：${name} / 1k ${label} = ${ratio.toFixed(3)}，门槛 ≤ ${WRITE_RATIO_LIMIT}`)
    if (!pass) process.exitCode = 1
  }
}

/** 疏化首轮：打开清理、每条记忆都有超过保留期的版本要删时，一次疏化（持写锁、整段完整核对）的耗时。 */
async function runThinDeletes(): Promise<void> {
  const fixedNow = 1001 * DAY
  const rule = resolveHistoryRetention({ ...HISTORY_RETENTION_DEFAULTS, cleanupOldVersions: true })
  if (!rule.ok) throw new Error(rule.problem)
  const rows: Array<{ count: number; first: number; again: number }> = []
  for (const count of [100, 300, 1000]) {
    const first: number[] = []
    const again: number[] = []
    for (let r = 0; r < rounds; r++) {
      const temp = await mkdtemp(join(tmpdir(), 'plastic-thin-'))
      const index = new DerivedIndex({ path: join(temp, DERIVED_INDEX_FILE), log: quietLog })
      try {
        const root = join(temp, 'memories')
        const sidecar = newSidecar(root)
        const store = new MemoryStore(new FileTable({ root, index, stats: sidecar.recallStats, log: quietLog, now: () => fixedNow }), quietLog, sidecar.recallStats)
        const deps = { store, snapshots: new SnapshotStore(sidecar.snapshots) }
        const layer = { dir: join(root, GLOBAL_DIR), loc: { scope: 'global' as const } }
        await mkdir(layer.dir, { recursive: true })
        for (let n = 0; n < count; n++) {
          const rec = { ...makeRecord(`mem_thin_${n}`, `thin-${n}`, { scope: 'global' }, fixedNow), status: 'active' as const, deletedAt: undefined }
          await writeFile(join(layer.dir, `thin-${n}.md`), encodeRecord(rec, {}))
          for (const day of [946, 947, 948]) {
            await store.history.write(layer, { versionId: newVersionId(day * DAY, []), record: { ...rec, content: `第 ${day} 天` }, extras: {}, startedAt: (day - 1) * DAY, endedAt: day * DAY, kind: 'state-change', writes: [] })
          }
        }
        await store.maintain({ kind: 'global' })
        const t0 = performance.now()
        const out = await thinHistory(deps, { kind: 'global' }, rule.retention, fixedNow, quietLog)
        first.push(performance.now() - t0)
        if (out.removed.length !== count || out.deferred.length > 0) throw new Error(`首轮疏化应删 ${count} 条、没有推迟：删了 ${out.removed.length}，推迟 ${out.deferred.length}`)
        const t1 = performance.now()
        const second = await thinHistory(deps, { kind: 'global' }, rule.retention, fixedNow, quietLog)
        again.push(performance.now() - t1)
        if (second.removed.length > 0 || second.deferred.length > 0) throw new Error('第二次疏化不该再删或推迟')
      } finally {
        index.close()
        await rm(temp, { recursive: true, force: true })
      }
    }
    rows.push({ count, first: median(first), again: median(again) })
  }
  console.log(`疏化首轮：每档 ${rounds} 轮，每轮新建一棵根；取中位数`)
  console.log('| 全局记忆数 | 首次疏化（都要删）ms | 再次疏化（没有要删）ms |')
  console.log('| ---: | ---: | ---: |')
  for (const row of rows) console.log(`| ${row.count} | ${row.first.toFixed(2)} | ${row.again.toFixed(2)} |`)
}

/**
 * 带历史版本的写入：一条记忆已有 N 个历史版本时，默认配置下一次状态变化、替换要解析几个版本文件、耗时多少。
 * 写入不该随版本数变慢：留档只列目录取版本 id，补做查重只读计划写入的那一版。
 */
async function runHistoryVersions(): Promise<void> {
  const sizes = [10, 100, 500]
  const changes = ['state-change', 'replace'] as const
  let parsed = 0
  const read = FileVersionHistory.prototype.read
  // 按 id 读到不存在的文件不算解析（补做查重读计划写入的那一版，正常写入时它还没写下）
  FileVersionHistory.prototype.read = async function (...args) {
    const result = await read.apply(this, args)
    if (result.kind !== 'missing') parsed++
    return result
  }
  const workspacePath = '/bench/history-versions'
  const rows: Array<{ size: number; change: string; ms: number; parsed: number }> = []
  try {
    for (const size of sizes) {
      const temp = await mkdtemp(join(tmpdir(), 'plastic-history-'))
      const index = new DerivedIndex({ path: join(temp, DERIVED_INDEX_FILE), log: quietLog })
      const journal = new OpJournal({ path: join(temp, OP_JOURNAL_FILE), log: quietLog })
      try {
        const root = join(temp, 'memories')
        const dir = join(root, workspaceDirName(workspacePath))
        const now = Date.now()
        await writeDir(dir, Array.from({ length: GLOBAL_COUNT }, (_, i) =>
          ({ ...makeRecord(`mem_hv_other_${i}`, `hv-other-${i}`, { scope: 'workspace', workspacePath }, now), status: 'active' as const, deletedAt: undefined })))
        await writeFile(join(dir, WORKSPACE_MARKER), `${workspacePath}\n`, 'utf8')
        const lock = createRootLock({ root, log: quietLog })
        const sidecar = newSidecar(root, lock)
        const store = new MemoryStore(new FileTable({ root, lock, index, journal, stats: sidecar.recallStats, log: quietLog }), quietLog, sidecar.recallStats)
        const decisions = new PendingDecisionsStore(sidecar.pending, lock)
        const snapshots = new SnapshotStore(sidecar.snapshots)
        store.registerSteps(ledgerSteps(decisions, quietLog))
        store.registerSteps(historySteps(store, snapshots, quietLog))
        const history = new FileVersionHistory()
        let seq = 0
        /** 新建一条记忆、铺好 size 个历史版本，再经保存管线整段改写一次；返回耗时和解析数。 */
        const once = async (change: (typeof changes)[number], round: number) => {
          const id = `mem_hv_${change}_${round + 1}`
          const created = { ...makeRecord(id, `hv-${change}-${round + 1}`, { scope: 'workspace', workspacePath }, now), status: 'active' as const, deletedAt: undefined }
          await store.create(created)
          const found = (await store.locate(id, { kind: 'workspace', workspacePath }))!
          const layer = { dir: found.dir, loc: { scope: 'workspace' as const, workspacePath } }
          for (let v = 0; v < size; v++) {
            const endedAt = created.createdAt - (size - v) * DAY
            await history.write(layer, { versionId: newVersionId(endedAt, []), record: { ...created, content: `${created.content} 旧状态 ${v}` }, extras: {},
              startedAt: endedAt - DAY, endedAt, kind: 'state-change', sessionId: 'old-session', writes: [{ op: `seed-${v}`, at: endedAt, reason: `第 ${v} 次变化` }] })
          }
          parsed = 0
          seq++
          const t0 = performance.now()
          const r = await runSavePipeline({ action: 'update', id, change, changeReason: '换了部署方式', type: created.type, scope: 'workspace', name: created.name,
            summary: created.summary, content: `部署改用 Kubernetes，第 ${round + 2} 次`, sourceMode: 'user-explicit', tags: created.tags },
          { store, registry, workspacePath, session: { id: `hv-session-${seq}`, lastSeq: seq, turnStartSeq: seq }, snapshots, decisions, callId: `hv-${seq}`, now: () => Date.now() })
          const ms = performance.now() - t0
          if (r.kind !== 'updated') throw new Error(`未更新：${JSON.stringify(r)}`)
          if ((await history.versionIds(layer, id)).length !== size + 1) throw new Error(`${size} 版的 ${change} 没有新留一版`)
          return { ms, parsed }
        }
        for (const change of changes) {
          await once(change, -1)
          const samples = []
          for (let r = 0; r < rounds; r++) samples.push(await once(change, r))
          rows.push({ size, change, ms: median(samples.map(s => s.ms)), parsed: median(samples.map(s => s.parsed)) })
        }
      } finally {
        index.close()
        journal.close()
        await rm(temp, { recursive: true, force: true })
      }
    }
  } finally {
    FileVersionHistory.prototype.read = read
  }
  console.log(`带历史版本的写入（默认配置，保存管线）：每档 ${rounds} 轮取中位数，预热 1 次不计`)
  console.log('| 历史版本数 | 写入 | 解析的版本文件数 | 中位数 ms |')
  console.log('| ---: | --- | ---: | ---: |')
  for (const row of rows) console.log(`| ${row.size} | ${row.change} | ${row.parsed} | ${row.ms.toFixed(2)} |`)
  for (const change of changes) {
    const of = (size: number) => rows.find(r => r.size === size && r.change === change)!
    const isFlat = sizes.every(size => of(size).parsed === of(sizes[0]).parsed)
    console.log(`${isFlat ? 'PASS' : 'FAIL'}：${change} 解析的版本文件数各档相同（${sizes.map(size => of(size).parsed).join('、')}）`)
    if (!isFlat) process.exitCode = 1
    console.log(`仅报告：${change} 500 版 / 10 版耗时 = ${(of(500).ms / of(10).ms).toFixed(3)}，参照线 2`)
  }
  await archiveSample()
}

/** 存档样本：变化记录满 CHANGE_TRAIL_CAP 条、之前是什么和原因都写到上限的记忆，再做一次状态变化，量这次历史版本文件的字节数。 */
async function archiveSample(): Promise<void> {
  const temp = await mkdtemp(join(tmpdir(), 'plastic-archive-'))
  try {
    const root = join(temp, 'memories')
    const sidecar = newSidecar(root)
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quietLog }), quietLog, sidecar.recallStats)
    const deps = { store, snapshots: new SnapshotStore(sidecar.snapshots), log: quietLog }
    const now = Date.now()
    const base = { ...makeRecord('mem_archive_sample', 'archive-sample', { scope: 'global' }, now), status: 'active' as const, deletedAt: undefined }
    await store.create(base)
    const full = (char: string) => char.repeat(CHANGE_TRAIL_TEXT_LIMIT)
    for (let n = 0; n <= CHANGE_TRAIL_CAP; n++) {
      const target = (await store.get(base.id, { kind: 'global' }))!
      const r = await commitChange({ target, kind: 'state-change', fields: { content: `第 ${n + 2} 版：${base.content}` }, by: 'main',
        previous: full('旧'), reason: full('因'), at: now + (n + 1) * 1000 }, deps)
      if (r.kind !== 'written' || r.version === undefined) throw new Error(`存档样本第 ${n + 1} 次没有留档`)
    }
    const historyDir = join(root, GLOBAL_DIR, HISTORY_DIR, base.id)
    const last = (await readdir(historyDir)).sort().at(-1)!
    const { size } = await stat(join(historyDir, last))
    const trail = (await store.get(base.id, { kind: 'global' }))!.changeTrail!
    console.log(`存档样本：变化记录 ${trail.length} 条（之前是什么、原因各 ${CHANGE_TRAIL_TEXT_LIMIT} 字）的记忆做一次状态变化，这次的历史版本文件 ${size} 字节`)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

if (opts['thin-deletes']) {
  await runThinDeletes()
} else if (opts['history-versions']) {
  await runHistoryVersions()
} else if (tier !== undefined) {
  await runScale(tier)
} else {
const temp = await mkdtemp(join(tmpdir(), 'plastic-bench-'))
const root = join(temp, 'memories')
const index = new DerivedIndex({ path: join(temp, DERIVED_INDEX_FILE), log: quietLog })
const journal = new OpJournal({ path: join(temp, OP_JOURNAL_FILE), log: quietLog })
try {
  const now = Date.now()
  // 虚构的 workspace 路径：只写进 .workspace 标记，不需要在本机存在
  const workspaces = Array.from({ length: projects }, (_, i) => `/bench/project-${String(i).padStart(2, '0')}`)
  const currentWs = workspaces[0]
  const t0 = performance.now()
  const seeded = await generate(root, workspaces, now)
  // 约三成记录带召回统计，接近用过一阵的库
  const seedSidecar = newSidecar(root)
  await seedSidecar.recallStats.putMany(seeded.filter(() => rand() < 0.3)
    .map(r => [r.id, { id: r.id, recallCount: 1 + Math.floor(rand() * 20), lastRecalledAt: now - Math.floor(rand() * 30 * DAY) }]))
  const genMs = performance.now() - t0
  await new Promise(resolve => setTimeout(resolve, SETTLE_WAIT_MS))

  // 工具共用的一份运行时（对应插件加载后的接线对象；记忆本身不常驻内存）
  const sidecar = newSidecar(root)
  const newTable = (parseCache?: ParseCache<never>) =>
    new FileTable({ root, index, journal, stats: sidecar.recallStats, log: quietLog, parseCache })
  const fileTable = newTable()
  const uncached = newTable(new ParseCache({ maxEntries: 0 }))
  const visibleDirs = [join(root, workspaceDirName(currentWs)), join(root, GLOBAL_DIR)]
  const store = new MemoryStore(fileTable, quietLog, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  const exec = { signal: new AbortController().signal } as ToolRunContext
  const session = { id: 'bench-session', lastSeq: 10, turnStartSeq: 5 }
  const contextOf = async () => ({ workspacePath: currentWs, session })
  // 保存时读的会话日志：用户本人开的一轮，用户明说照常能写
  const userTurn = {
    header: { isSeeded: false }, inheritedEventCount: 0,
    events: [{ type: 'turn/start', seq: 5, time: 1 }, { type: 'user/message', seq: 6, data: { role: 'user', content: [{ type: 'text', text: '记一下' }], source: { kind: 'user' } } }],
  }
  const readSessionLog = async () => userTurn
  const snapshotCache = new SnapshotCache({ store, registry, budget: 4000, memoryRoot: root, evidenceLookup: 'strict', log: quietLog })
  const healthDeps = {
    store, registry, decisions, cache: sidecar.scanCache,
    thresholds: resolveHealthThresholds('normal'),
    host: { contextOf },
  }
  const updateTargets = seeded.filter(r => r.workspacePath === currentWs && r.status === 'active')
  // 顶层只有 active（非 active 在 .archive/，缺省不读）
  const visibleActive = seeded.filter(r => r.status === 'active' && (r.scope === 'global' || r.workspacePath === currentWs)).length
  const readVisible = async (table: FileTable) => {
    const r = await table.readScope(visibleDirs)
    if (r.records.length !== visibleActive) throw new Error(`readScope 记录数不对：${r.records.length}，应为 ${visibleActive}`)
  }

  // jieba 首次加载（import 包 + 读主词典建实例）在一切计时之前单独测；之后的搜索都是热的
  const tJieba = performance.now()
  await tokenizerForQuery('预热', searchTokenizer)
  const jiebaLoadMs = performance.now() - tJieba
  const jiebaAvailable = segmenterWarnings.length === 0

  const results = [
    await bench('构造（零 I/O）', async () => {
      new FileTable({ root, index, journal, stats: newSidecar(root).recallStats, log: quietLog })
    }),
    await bench('readScope（当前项目 + global）', () => readVisible(fileTable)),
    await bench('readScope 冷读（每轮新缓存）', () => readVisible(newTable())),
    await bench('readScope 关缓存', () => readVisible(uncached)),
    await bench('快照冻结（当前项目 + global）', async () => {
      const s = {}
      snapshotCache.setWorkspacePath(s, currentWs)
      const text = await snapshotCache.assemble(s)
      if (!text?.startsWith('# 长期记忆')) throw new Error('快照没有组装出记忆内容')
    }),
    await bench('memory_search', async () => {
      const r = await executeSearch({ query: `${WORDS[0]} 部署流程` }, exec, { store, registry, host: { contextOf } })
      if (r.hits.length === 0) throw new Error('memory_search 没有命中')
    }),
    await bench('memory_save（create）', async round => {
      // 正文全是随机词：每轮都要真的落盘，不能被 bigram 相似度判成前几轮样本的重复
      const words = Array.from({ length: 6 }, () => Math.random().toString(36).slice(2, 10))
      const r = await executeSave({
        action: 'create', name: `bench-save-${round + 1}-${words[0]}`, type: 'knowledge', scope: 'workspace',
        content: words.join(' '), summary: words.slice(0, 2).join(' '), sourceMode: 'user-explicit',
      }, exec, { store, registry, snapshots, host: { saveContextOf: contextOf, readSessionLog } })
      if (r.kind !== 'saved') throw new Error(`memory_save 未落盘：${r.kind}`)
    }),
    await bench('memory_save（update）', async round => {
      const target = updateTargets[(round + 1) % updateTargets.length]
      const r = await executeSave({
        action: 'update', id: target.id, change: 'refine', name: target.name, type: target.type, scope: 'workspace',
        content: `${target.content}（第 ${round + 2} 次更新）`, summary: target.summary, sourceMode: 'user-explicit',
      }, exec, { store, registry, snapshots, host: { saveContextOf: contextOf, readSessionLog } })
      if (r.kind !== 'updated') throw new Error(`update 未落盘：${r.kind}`)
    }),
    await bench('memory_health 单层（当前项目）', async () => {
      await executeHealth({}, healthDeps, exec)
    }),
    await bench(`memory_health 全库（global + ${projects} 个项目）`, async () => {
      await executeHealth({ scope: 'all' }, healthDeps, exec)
    }),
  ]

  const cpu = cpus()[0]?.model ?? 'unknown'
  console.log(`Node ${process.version}，${platform()} ${arch()}，${cpu}`)
  console.log(`记录数：${projects} 个项目 × ${perProject} 条 + ${GLOBAL_COUNT} 条 global = ${seeded.length} 条（约 5% 非 active）；生成耗时 ${Math.round(genMs)} ms`)
  console.log(`每项预热 1 轮后计 ${rounds} 轮取中位数；存储层告警 ${warnings} 条`)
  console.log('')
  console.log('| 操作 | 中位数 ms | 轮数 |')
  console.log('| --- | ---: | ---: |')
  for (const r of results) console.log(`| ${r.label} | ${r.ms.toFixed(1)} | ${rounds} |`)

  // 解析缓存填满一次的内存：新建一个文件表读一遍可见目录，持有它再 gc，读数相对之前的基线
  gc()
  const heap0 = process.memoryUsage().heapUsed
  const cache = new ParseCache<never>()
  await newTable(cache).readScope(visibleDirs)   // 前面 memory_save 已加了记录，不核对条数
  gc()
  const mb = (bytes: number) => (bytes / 2 ** 20).toFixed(1)
  console.log('')
  console.log(`解析缓存填满一次（${cache.size} 条）：堆增量 ${mb(process.memoryUsage().heapUsed - heap0)} MB`)

  // —— 检索指标 ——
  // 包一层 store 截下执行器自己那次按范围读取的结果：预筛词、候选、listedCount 都是执行器实际用的，bench 不重算
  let lastRead: ScopeReadResult | undefined
  const probeStore: MemoryStore = Object.create(store)
  probeStore.readRaw = async (scope, opts) => {
    const read = await store.readRaw(scope, opts)
    if (opts?.prefilterTerms !== undefined) lastRead = read
    return read
  }
  const searchDeps = { store: probeStore, registry, host: { contextOf }, tokenizer: searchTokenizer }

  /**
   * 打分阶段堆增量：对执行器读到的同一批候选，在 gc 后的基线上做查询分词与 rankRecords（含逐条记录分词），
   * 取过程中活跃堆相对基线的最大增长。采样点：分词器每被调用约总次数的 1/8 做一次 gc 后读数
   * （rankRecords 逐条收集词频，已处理记录的统计量此时都还活着），返回后持有结果再 gc 读一次。
   * 读数都在 gc 之后，只算活对象、不算已成垃圾的分词中间结果；候选记录与读盘结果在基线之前就在堆里，不计入。
   * 跑 rounds 轮取最大。
   */
  function scoringHeapMb(query: string, tokenize: (text: string) => string[], read: ScopeReadResult): number {
    const now = Date.now()
    const candidates = resolveDuplicates(read.records, { workspacePath: currentWs })
      .filter(l => l.record.status === 'active' && withinValidity(l.record, now)).map(l => l.record)
    const every = Math.max(1, Math.floor(candidates.length * RANKING_FIELDS.length / 8))
    let worst = 0
    for (let i = 0; i < rounds; i++) {
      gc()
      const base = process.memoryUsage().heapUsed
      let peak = 0
      const sample = () => { gc(); peak = Math.max(peak, process.memoryUsage().heapUsed - base) }
      let calls = 0
      const sampled = (text: string) => { if (++calls % every === 0) sample(); return tokenize(text) }
      const tokens = [...new Set(tokenize(query))]
      // 执行器会剔掉单字母、纯数字 token；两条查询都没有这类 token，这里不重做那道过滤
      if (tokens.some(t => /^\p{N}+$/u.test(t) || /^[a-z]$/i.test(t))) throw new Error(`bench 查询含噪声 token：${query}`)
      const ranked = rankRecords({ tokens, legacyTerms: expandQueryTerms(query), records: candidates, listedCount: read.listedCount, tokenize: sampled })
      sample()
      if (ranked.length === 0) throw new Error(`rankRecords 没有结果：${query}`)
      worst = Math.max(worst, peak)
    }
    return worst / 2 ** 20
  }

  async function measureSearch(tier: 'bigram' | 'jieba', q: (typeof SEARCH_QUERIES)[number]) {
    const { ms } = await bench(q.label, async () => {
      const r = await executeSearch({ query: q.query }, exec, searchDeps)
      if (r.hits.length === 0) throw new Error(`memory_search 没有命中：${q.query}`)
    })
    const read = lastRead!
    const passRate = read.records.length / read.listedCount
    if (passRate < q.minPassRate) throw new Error(`「${q.query}」预筛通过率 ${passRate.toFixed(2)}，低于预期的 ${q.minPassRate}`)
    const heapMb = scoringHeapMb(q.query, await tokenizerForQuery(q.query, searchTokenizer), read)
    return { tier, ...q, ms, passRate, parsed: read.records.length, listed: read.listedCount, heapMb }
  }

  /**
   * 改排序之前的检索路径：queryScope 全部词项命中（all 模式预筛）→ validTo；零命中且不止一个词项时
   * 再按任一命中（any 模式预筛）读一遍 → 命中词数排序 → 前 10 条记召回。frontmatter 键不在可匹配字段里，第二条查询会走这次回退。
   */
  const legacyMs = new Map<string, number>()
  for (const q of SEARCH_QUERIES) {
    const terms = expandQueryTerms(q.query)
    const { ms } = await bench(q.label, async () => {
      const now = Date.now()
      const find = async (keywordMatch: 'all' | 'any') =>
        (await store.queryScope({ keyword: q.query, keywordMatch, scope: { kind: 'visible', workspacePath: currentWs, usesGlobal: true } }))
          .records.filter(r => withinValidity(r, now))
      let found = await find('all')
      if (found.length === 0 && terms.length > 1) found = await find('any')
      const top = found
        .map(r => ({ r, score: matchScore(r, terms) }))
        .sort((x, y) => y.score - x.score || y.r.confidence - x.r.confidence || y.r.lastConfirmedAt - x.r.lastConfirmedAt)
        .slice(0, 10)
      if (top.length === 0) throw new Error(`旧检索路径没有命中：${q.query}`)
      await store.markRecalled(top.map(e => e.r.id))
    })
    legacyMs.set(q.query, ms)
  }

  const searchRows = []
  if (jiebaAvailable) for (const q of SEARCH_QUERIES) searchRows.push(await measureSearch('jieba', q))
  resetJieba(jiebaOff)
  for (const q of SEARCH_QUERIES) searchRows.push(await measureSearch('bigram', q))
  resetJieba()

  console.log('')
  console.log(`检索指标：当前项目 ${perProject} 条 + global ${GLOBAL_COUNT} 条；search 中位数是端到端 executeSearch（预筛读盘 + 分词 + 打分 + 召回计数），每项预热 1 轮后计 ${rounds} 轮`)
  console.log(jiebaAvailable
    ? `jieba 首次加载 ${jiebaLoadMs.toFixed(1)} ms（单独计，不进中位数）`
    : `jieba 不可用，只跑 bigram 档：${segmenterWarnings[0]}`)
  const readScopeMs = results.find(r => r.label.startsWith('readScope'))!.ms
  console.log(`门槛：search 中位数相对同机参照的增幅 ≤ ${SEARCH_MAX_INCREASE_MS} ms；打分阶段堆增量 < ${SCORING_HEAP_LIMIT_MB} MB（${rounds} 轮取最大）`)
  console.log(`参照：原查询对同一查询的旧检索路径（改排序之前，全部词项命中、零命中再按任一命中读一遍）；全部文件过预筛的查询对 readScope（${readScopeMs.toFixed(1)} ms），它的下限就是一次完整读取`)
  console.log('')
  console.log('| 分词档 | 查询 | search 中位数 ms | 参照 ms | 增幅 ms | 预筛通过率 | 打分堆增量 MB | 判定 |')
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |')
  for (const r of searchRows) {
    const reference = r.reference === 'legacy' ? legacyMs.get(r.query)! : readScopeMs
    const increase = r.ms - reference
    const over = [
      ...(increase > SEARCH_MAX_INCREASE_MS ? ['中位数'] : []),
      ...(r.heapMb >= SCORING_HEAP_LIMIT_MB ? ['堆'] : []),
    ]
    const verdict = over.length === 0 ? 'PASS' : `FAIL（${over.join('、')}）`
    console.log(`| ${r.tier} | ${r.label}「${r.query}」 | ${r.ms.toFixed(1)} | ${reference.toFixed(1)}（${r.reference === 'legacy' ? '旧路径' : 'readScope'}） | ${increase >= 0 ? '+' : ''}${increase.toFixed(1)} | ${(r.passRate * 100).toFixed(1)}%（${r.parsed} / ${r.listed}） | ${r.heapMb.toFixed(2)} | ${verdict} |`)
  }
} finally {
  index.close()
  journal.close()
  await rm(temp, { recursive: true, force: true })
}

}
