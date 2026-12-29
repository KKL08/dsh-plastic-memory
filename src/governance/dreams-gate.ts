import { createHash } from 'node:crypto'
import type { MemoryRecord } from '../record-schema.ts'
import { scopeOfMemory, scopeKey, type Scope } from '../scope.ts'
import { AUTO_CHECKUP_MAX_FAILURES, AUTO_CHECKUP_RETRY_MS, isRetryLimitReached } from './auto-checkups.ts'
import { dreamsFailureClass, isFullyCovered, type DreamsCause } from '../base/shapes.ts'
import type { DreamsCheckup } from '../storage/schema.ts'
import type { DreamsState, DreamsStore } from './dreams-records.ts'

/**
 * 记忆梦境什么时候可以开始：范围开关的取值、四道门槛、变化计数、七天用量。门槛是纯函数，不读时钟；职责读取器只读侧表。
 *
 * 四道门槛（同时满足才开始）：① 距上次做完满设定的天数，并且期间内容变了的记忆够多、没回看的用户消息够多或上次没做完；
 * ② 这个范围空闲；③ 没有别的梦境、体检、整理占着这个范围（就是认领，由调用方做）；④ 最近七天的用量没到上限。
 * 这里按 ①、④、② 的顺序判：前两道只用侧表里的数，② 要调用方另外去查，没查时不给 isIdle。
 */

const DAY_MS = 86_400_000

export interface DreamsConfig {
  minIntervalDays: number
  minChanges: number
  minNewMessages: number
  idleMinutes: number
  /** 最近七天后台用量的上限（token）；0 为不限。 */
  weeklyTokenCap: number
  /** 一次运行最多改动本范围在用记忆的比例，取 (0, 1]；按比例算出的上限小于 CHANGE_FLOOR 时取 CHANGE_FLOOR。 */
  maxChangeRatio: number
}

export const DREAMS_DEFAULTS: DreamsConfig = { minIntervalDays: 7, minChanges: 30, minNewMessages: 50, idleMinutes: 30, weeklyTokenCap: 2_000_000, maxChangeRatio: 0.3 }

/**
 * 配置里读到的值整理成可用的：间隔、阈值、空闲分钟数要是正数，用量上限要不小于 0，改动比例在 (0, 1] 里；不是的那一项用默认值。
 * badKeys 是用了默认值的键（调用方记日志）。
 */
export function resolveDreamsConfig(raw: Partial<Record<keyof DreamsConfig, unknown>>): { config: DreamsConfig; badKeys: Array<keyof DreamsConfig> } {
  const config = { ...DREAMS_DEFAULTS }
  const badKeys: Array<keyof DreamsConfig> = []
  for (const key of Object.keys(DREAMS_DEFAULTS) as Array<keyof DreamsConfig>) {
    const value = raw[key]
    if (value === undefined) continue
    const isOk = typeof value === 'number' && Number.isFinite(value)
      && (key === 'weeklyTokenCap' ? value >= 0 : key === 'maxChangeRatio' ? value > 0 && value <= 1 : value > 0)
    if (isOk) config[key] = value
    else badKeys.push(key)
  }
  return { config, badKeys }
}

/** 开关表里「全部」的键：它的值是默认值，管没单独设过的范围。 */
export const DREAMS_ALL_KEY = 'all'

/** 范围开关的取值：settings 是开关表的内容（范围键 → 设了的值）。单独设过的用自己的，没设过的跟随默认值，默认值没设是关。 */
export function resolveDreamsEnabled(settings: ReadonlyMap<string, boolean>, scope: Scope): { isEnabled: boolean; isOwn: boolean } {
  const own = settings.get(scopeKey(scope))
  return own === undefined ? { isEnabled: settings.get(DREAMS_ALL_KEY) ?? false, isOwn: false } : { isEnabled: own, isOwn: true }
}

/**
 * 内容指纹：名称、摘要、正文、事实时间、有效期、取代关系。只用来数「内容变了的记忆」：
 * 补证改的来源方式和确认时间、召回统计、标签都不算内容变化。
 */
export function dreamContentFingerprint(r: Pick<MemoryRecord, 'name' | 'summary' | 'content' | 'factTime' | 'validFrom' | 'validTo' | 'supersedes'>): string {
  const parts = [r.name, r.summary, r.content, r.factTime ?? null, r.validFrom ?? null, r.validTo ?? null, r.supersedes ?? []]
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
}

/**
 * 变化数：现在有而基线没有的、基线有而现在没有的、两边都有而指纹不同的，各算一条。
 * 没有基线（从没做完过）时每条在用记忆算一条。
 */
export function countChanges(marks: Readonly<Record<string, string>> | undefined, current: Readonly<Record<string, string>>): number {
  if (marks === undefined) return Object.keys(current).length
  let changed = 0
  for (const [id, fingerprint] of Object.entries(current)) if (marks[id] !== fingerprint) changed++
  for (const id of Object.keys(marks)) if (!(id in current)) changed++
  return changed
}

/** 一次运行的改动量上限不低于这么多条：小范围按比例算只剩一两条，合并（至少改两条）永远放不下。 */
export const CHANGE_FLOOR = 10

/** 在用记忆不到这么多条的范围，记忆梦境不合并。 */
export const MERGE_MIN_ACTIVE = 10

/**
 * 一次运行最多改动几条记忆：本范围在用条数乘比例取整，不低于 floor。同一次运行里各步共用这一份，
 * 同一条记忆做几个操作只算一条。
 */
export function changeQuota(activeCount: number, ratio: number, floor = CHANGE_FLOOR): number {
  return Math.max(floor, Math.floor(activeCount * ratio))
}

export interface UsageRun { at: number; tokens: number }

/** 最近 7×24 小时内各次运行的用量之和。按滚动的七天算，不按自然周。 */
export function usageWithin(runs: readonly UsageRun[], now: number): number {
  return runs.reduce((sum, run) => (run.at > now - 7 * DAY_MS ? sum + run.tokens : sum), 0)
}

/** 门槛要看的那部分运行记录。 */
export interface DreamsRunState {
  checkup?: DreamsCheckup
  completed?: { runId: string; startedAt: number; endedAt: number }
  unfinished?: { runId: string; startedAt: number; stoppedAt: number; reason: string }
  failure?: { count: number; failedAt: number }
  /** 最近一次运行的结果；重试隔多久看其中最近一次失败的原因。 */
  lastResult?: { cause?: DreamsCause }
}

export interface DreamsGateInput {
  now: number
  config: DreamsConfig
  /** 这个范围的运行记录；从没跑过为 undefined。 */
  record: DreamsRunState | undefined
  /**
   * 上次做完之后内容变了的记忆数（countChanges）。'unknown'：做完过但基线不可用，不知道变了多少，按够数算；
   * 不给：调用方还没读记忆，这一条先不判（只在间隔、重试、用量上能否决）。
   */
  changes?: number | 'unknown'
  /** 没回看的用户消息数；回看补记没开、不可用时不给。 */
  unreviewedMessages?: number
  usageRuns: readonly UsageRun[]
  /** 这个范围现在空闲；调用方还没查时不给（只判第 1、4 道）。 */
  isIdle?: boolean
  /** 用户手动要跑：不看间隔、变化和空闲。 */
  isManual?: boolean
}

export type DreamsGateResult =
  | { pass: true }
  | { pass: false; gate: 1; reason: 'too-soon' | 'no-changes' | 'retry-later' }
  | { pass: false; gate: 2; reason: 'busy' }
  | { pass: false; gate: 4; reason: 'over-budget' }

/**
 * 梦境第 failure.count 次连续失败之后的重试时间，从失败时刻算：每 3 次一轮，轮末（第 3、6…… 次）等一个间隔周期；
 * 轮中第 2 次（第 2、5…… 次）如果是凭据类或网络类失败（dreamsFailureClass），等 24 小时，补凭据、等网络恢复要的时间比 1 小时长；其余 1 小时。
 * 只看最近一次失败的原因（它和 failure 在同一次写入里写下），failure 不分原因计数。自动体检的节奏另算（autoCheckupRetryAt），不受这里影响。
 */
export function dreamsRetryAt(failure: NonNullable<DreamsRunState['failure']>, lastResult: DreamsRunState['lastResult'], intervalDays: number): number {
  if (isRetryLimitReached(failure.count)) return failure.failedAt + intervalDays * DAY_MS
  if (failure.count % AUTO_CHECKUP_MAX_FAILURES === AUTO_CHECKUP_MAX_FAILURES - 1 && dreamsFailureClass(lastResult?.cause) !== 'other') return failure.failedAt + DAY_MS
  return failure.failedAt + AUTO_CHECKUP_RETRY_MS
}

export function dreamsGate(input: DreamsGateInput): DreamsGateResult {
  const { now, config, record } = input
  if (input.isManual !== true) {
    const hasUnfinished = record?.unfinished !== undefined
    // 间隔只按做完的那次算；有没做完的运行时不看间隔，空闲了就接着做
    const completedAt = record?.completed?.endedAt
    if (!hasUnfinished && completedAt !== undefined && now - completedAt < config.minIntervalDays * DAY_MS) return { pass: false, gate: 1, reason: 'too-soon' }
    // 连续出错的另有重试时间（dreamsRetryAt）
    const failure = record?.failure
    if (failure !== undefined && failure.count > 0 && now < dreamsRetryAt(failure, record?.lastResult, config.minIntervalDays)) {
      return { pass: false, gate: 1, reason: 'retry-later' }
    }
    const { changes } = input
    const hasEnough = hasUnfinished || (record !== undefined && needsCheckup(record.checkup)) || changes === 'unknown' || (changes ?? 0) >= config.minChanges || (input.unreviewedMessages ?? 0) >= config.minNewMessages
    if (changes !== undefined && !hasEnough) return { pass: false, gate: 1, reason: 'no-changes' }
  }
  if (config.weeklyTokenCap > 0 && usageWithin(input.usageRuns, now) >= config.weeklyTokenCap) return { pass: false, gate: 4, reason: 'over-budget' }
  if (input.isManual !== true && input.isIdle === false) return { pass: false, gate: 2, reason: 'busy' }
  return { pass: true }
}

/** 体检职责：读不全时不猜开关，完整读取时与梦境调度共用范围开关判定。 */
export function checkupDuty(state: Pick<DreamsState, 'isComplete' | 'settings'>, scope: Scope): 'full' | 'dreams' | 'unknown' {
  return !state.isComplete ? 'unknown' : resolveDreamsEnabled(state.settings, scope).isEnabled ? 'dreams' : 'full'
}

/** 一次读取全表；读取失败与不完整都使职责未知。未接梦境的调用方保留完整体检。 */
export async function readCheckupDuties(dreams?: Pick<DreamsStore, 'read'>): Promise<DreamsState> {
  const empty: DreamsState = { isComplete: true, settings: new Map<string, boolean>(), records: new Map(), usageRuns: [] }
  if (dreams === undefined) return empty
  try { return await dreams.read() } catch { return { ...empty, isComplete: false } }
}

/**
 * 按传入顺序返回各范围的自动体检职责。整表读不出时全为未知；只有部分条目读不出时，复读清单里缺的键。
 * 挂账时自动忽略例外仍须读全整表，不能用这里的结果授权。
 */
export async function readAutoCheckupDuties(dreams: Pick<DreamsStore, 'read' | 'getChecked'> | undefined, scopes: readonly Scope[]): Promise<Array<ReturnType<typeof checkupDuty>>> {
  const state = await readCheckupDuties(dreams)
  if (dreams === undefined || !state.hasUnreadEntries) return scopes.map(scope => checkupDuty(state, scope))

  const unread = new Set<string>()
  const { settings, records } = state
  const reread = async (key: string) => {
    const got = await dreams.getChecked(key)
    if (!got.isReadable) unread.add(key)
    else if (got.value?.enabled !== undefined) settings.set(key, got.value.enabled)
  }
  let needsDefault = false
  for (const scope of scopes) {
    const key = scopeKey(scope)
    if (!records.has(key)) await reread(key)
    if (!unread.has(key) && !settings.has(key)) needsDefault = true
  }
  if (needsDefault && !settings.has(DREAMS_ALL_KEY)) await reread(DREAMS_ALL_KEY)
  return scopes.map(scope => {
    const { isOwn, isEnabled } = resolveDreamsEnabled(settings, scope)
    if (unread.has(scopeKey(scope)) || (!isOwn && unread.has(DREAMS_ALL_KEY))) return 'unknown'
    return isEnabled ? 'dreams' : 'full'
  })
}

/** 横向配对归项目成员所在范围，两条全局记忆归全局。 */
export function pairOwner(records: readonly [MemoryRecord, MemoryRecord]): Scope {
  return scopeOfMemory(records.find(r => r.scope === 'workspace') ?? records[0])!
}

/** 体检步骤的覆盖状态，按表顺序取优先项。 */
export type DreamsCoverage = 'unreadable' | 'never' | 'quota' | 'failed' | 'incomplete' | 'unknown' | 'stale' | 'ok'
/** 覆盖新鲜度暂按三周判断，与整次梦境的完成时间无关。 */
export const DREAMS_COVERAGE_STALE_MS = 21 * DAY_MS
const CHECKUP_CLOSINGS = ['complete', 'capped', 'not-reached', 'failed', 'model-unavailable', 'read-incomplete', 'error']

/** 变化门槛只为已有运行的缺失、失败或未全覆盖体检让路；其他门槛照常判。 */
function needsCheckup(checkup: DreamsCheckup | undefined): boolean {
  return checkup === undefined || checkup.closing !== 'complete' || checkup.coverage === undefined || !isFullyCovered(checkup.coverage)
}

/**
 * 缺字段的旧记录保持未知；已知从未运行与首次体检未成功分别按事实显示从未成功。
 * hasRun：这个范围有运行痕迹（做完、没做完或最近一次结果之一）；只在开关表里有一行不算。
 */
export function dreamsCoverage(input: { isComplete: boolean; hasRun: boolean; checkup?: DreamsCheckup; isOverBudget: boolean; now: number }): DreamsCoverage {
  const { checkup } = input
  if (!input.isComplete) return 'unreadable'
  if (!input.hasRun || (checkup !== undefined && CHECKUP_CLOSINGS.includes(checkup.closing) && checkup.succeededAt === undefined)) return 'never'
  if (input.isOverBudget) return 'quota'
  if (checkup !== undefined && ['failed', 'model-unavailable', 'error'].includes(checkup.closing)) return 'failed'
  if (checkup !== undefined && CHECKUP_CLOSINGS.includes(checkup.closing) && (checkup.closing !== 'complete' || (checkup.coverage !== undefined && !isFullyCovered(checkup.coverage)))) return 'incomplete'
  if (checkup === undefined || !CHECKUP_CLOSINGS.includes(checkup.closing) || checkup.coverage === undefined) return 'unknown'
  if (input.now - checkup.succeededAt! > DREAMS_COVERAGE_STALE_MS) return 'stale'
  return 'ok'
}

/**
 * 同一次预读为健康、体检视图和工具结果提供相同职责及覆盖状态。职责是 full（没开梦境）时返回 undefined：
 * 这两个字段只在开了梦境或开关读不全时输出。
 */
export function dreamsScopeStatus(state: DreamsState, scope: Scope, config: DreamsConfig, now: number): { checkupDuty: 'dreams' | 'unknown'; dreamsCoverage: DreamsCoverage } | undefined {
  const duty = checkupDuty(state, scope)
  if (duty === 'full') return undefined
  const record = state.records.get(scopeKey(scope))
  const hasRun = record?.completed !== undefined || record?.unfinished !== undefined || record?.lastResult !== undefined
  return {
    checkupDuty: duty,
    dreamsCoverage: dreamsCoverage({ isComplete: state.isComplete, hasRun, checkup: record?.checkup, isOverBudget: config.weeklyTokenCap > 0 && usageWithin(state.usageRuns, now) >= config.weeklyTokenCap, now }),
  }
}

/** 覆盖说明只报告实际状态，不恢复自动体检。 */
export function dreamsCoverageText(coverage: DreamsCoverage): string {
  const labels: Record<DreamsCoverage, string> = {
    unreadable: '梦境设置或记录读不全', never: '梦境体检从未成功', quota: '梦境本周额度已用完', failed: '梦境上次体检失败或模型不可用',
    incomplete: '梦境上次体检尚未全覆盖', unknown: '梦境体检覆盖未知', stale: '梦境上次体检成功已超过 21 天', ok: '梦境体检已全覆盖',
  }
  return labels[coverage]
}
