import { isDeepStrictEqual } from 'node:util'
import { applyChange, applyMeta, stateStartOf, type Change, type ChangeAnchor, type ChangeFields } from './change.ts'
import { memoryRecordSchema, type ChangeKind, type MemoryRecord } from './record-schema.ts'
import type { LocateTarget, MemoryLogger, MemoryStore } from './store.ts'
import type { SnapshotStore } from './governance/snapshots.ts'
import { freeVersionId, layerOf, newVersionId, REPLACED_VERSION, STATE_CHANGE_VERSION, type HistoryLayer, type HistoryVersion, type VersionHistory } from './storage/history.ts'
import { INDEX_ROW_STEP } from './storage/file-table.ts'
import { newWriteOp, type TopicIntent, type OpStep, type OpStepHandler } from './storage/table.ts'
import { scopeOfMemory } from './scope.ts'
import { toToolOutput } from './output.ts'
import { isCurrentPremise } from './links.ts'

/**
 * 合并窗口的缺省长度：同一会话在这段时间里接连做的状态变化只留一次档。配置项 history.mergeWindowMinutes。
 * 缺省 0（不合并）：并进上一版时，中间那一版哪里都不剩；用户可以自己配成非零。
 */
export const MERGE_WINDOW_MINUTES_DEFAULT = 0
/** 变化原因最多留多少字符：它随记忆文件和历史版本落盘，只要一句话。 */
export const CHANGE_REASON_LIMIT = 500

/** 状态变化、替换写成之后留历史版本：新留一版，或并进上一次留的那版（只有状态变化会并）。 */
export const HISTORY_STEP = 'history-version'

interface HistoryStep extends OpStep {
  kind: typeof HISTORY_STEP
  mode: 'archive' | 'append'
  versionId: string
  snapshotId: string
  at: number
  /** 留档时：改前那一版从什么时候起是当前版。 */
  startedAt?: number
  sessionId?: string
  /** 留档时版本的种类；缺省按状态变化（操作日志里不带这一项的步骤都是状态变化留下的）。 */
  versionKind?: typeof REPLACED_VERSION
}

/** 这次写入改前的那一版，按操作 id 暂存：正常写完时留档直接用它（带着原文件里不认识的键），中断后补做才回头读快照。 */
const pendingBefore = new Map<string, { record: MemoryRecord; extras: Record<string, unknown> }>()

/**
 * 历史版本步骤的处理器。能重复执行：按这一步计划写入的版本 id 读那一版，里面已记着这次操作就不再做（不列全部版本，写入不随版本数变慢）。
 * 补做时那个版本 id 已经被别的写入占了（两次改动的结束时刻相同），另取一个，不盖掉已有的那版。
 * 改前的内容正常取暂存的那份，中断后补做时取改前快照里的；快照已经不在（过期、被彻底删除抹掉）或内容坏了，就留不了档，只记日志。
 * 这条记忆定位不到、又有地方读不出，或快照文件这次没读出来：抛错，这一步留在操作日志里下次再做。
 */
export function historySteps(store: MemoryStore, snapshots: SnapshotStore, log: MemoryLogger = console): Record<string, OpStepHandler> {
  return {
    [HISTORY_STEP]: async (raw, { op, record }) => {
      const step = raw as HistoryStep
      if (record === undefined) return
      const scope = scopeOfMemory(record)
      const found = scope === undefined ? undefined : await store.locateChecked(record.id, scope)
      if (found?.isReadable === false) throw new Error(`记忆 ${record.id} 的修改已经保存，不要重复提交。它这一刻读不出，改前的内容还没留成历史版本。`)
      if (found?.value === undefined) return
      const layer = layerOf(found.value)
      const planned = await store.history.read(layer, record.id, step.versionId)
      const isOwn = (version: HistoryVersion) => version.writes.some(w => w.op === op)
      if (planned.kind === 'found' && isOwn(planned.version)) return
      // 原因不进操作日志（日志不留记忆里的文字）：从写成的那一版的最近一次内容改动里取
      const reason = record.lastChange?.op === op ? record.lastChange.reason : undefined
      const write = { op, at: step.at, snapshot: step.snapshotId, ...(reason !== undefined ? { reason } : {}) }
      if (step.mode === 'append') {
        if (planned.kind === 'found') await store.history.write(layer, { ...planned.version, writes: [...planned.version.writes, write] })
        return
      }
      let { versionId } = step
      if (planned.kind !== 'missing') {
        // 上次补做可能已经另取版本 id 写下，只是没来得及销账
        if ((await store.history.list(layer, record.id)).versions.some(isOwn)) return
        versionId = freeVersionId(versionId, await store.history.versionIds(layer, record.id))
      }
      const stashed = pendingBefore.get(op)
      const snapshot = stashed === undefined ? await snapshots.getChecked(step.snapshotId) : undefined
      if (snapshot?.isReadable === false && snapshot.reason === 'read-failed') throw new Error(`快照 ${step.snapshotId} 这一刻读不出，记忆 ${record.id} 改前的内容还没留成历史版本`)
      const before = stashed?.record ?? snapshot?.value?.data.find(r => r.id === record.id && r.redacted !== true)
      if (before === undefined) {
        log.warn(`[plastic-memory] 操作 ${op} 改前的内容从快照 ${step.snapshotId} 里取不到了，记忆 ${record.id} 这次改动没有留下历史版本`)
        return
      }
      const version: HistoryVersion = {
        versionId,
        record: before,
        extras: stashed?.extras ?? {},
        startedAt: step.startedAt ?? before.createdAt,
        endedAt: step.at,
        kind: step.versionKind ?? STATE_CHANGE_VERSION,
        ...(step.sessionId !== undefined ? { sessionId: step.sessionId } : {}),
        writes: [write],
      }
      await store.history.write(layer, version)
    },
  }
}

/**
 * 内容改动写成之后的钩子（沿关联发复查信号用，见 tools/related-recheck.ts）：commitChange 在写入段里、提交后步骤做完之后调一次，
 * 只对写下了最近一次内容改动的写入（细化、纠错、状态变化）调，补证和只改元数据的不调。page 是这次写下的那一版，store 是这次写入用的存储。
 * 钩子自己处理失败、不抛：写入已经提交，结果按写成的算。
 * replaced：page 不是改了内容、而是离开了现行（被取代、并成另一条的历史版本）时由调用方给：by 是接替它的现行页，
 * op、at 是这次写入的操作 id 和时刻。给了就按状态变化算，不看 page 的最近一次内容改动。
 */
export type RelatedRecheckHook = (page: MemoryRecord, store: MemoryStore, replaced?: { by: MemoryRecord; op: string; at: number }) => Promise<void>

export interface CommitChangeDeps {
  store: MemoryStore
  /** 改前快照：撤销按它恢复，中断后补留历史版本也读它。 */
  snapshots: SnapshotStore
  /** 合并窗口，毫秒；缺省按 MERGE_WINDOW_MINUTES_DEFAULT。 */
  mergeWindowMs?: number
  log?: MemoryLogger
  /** 沿关联发复查信号的钩子；不给就不发。 */
  relatedRecheck?: RelatedRecheckHook
}

export interface CommitChangeInput<Stop = never> {
  /** 本次写入之后归主题的要求。 */
  topic?: TopicIntent
  /**
   * 按它定位、按它写回。给作用域只动那一份，别的作用域里同 id 的副本不碰；给会话视角的目标（用全局记忆的会话，保存按 writeTargetOf 给的就是它）时
   * 当前项目优先，写回时顺带清掉另一层的同 id 副本（会话里它们是同一条的重复）。不给时按 target 自己的项目做会话视角。
   */
  scope?: LocateTarget
  /** 调用方读到的那一版，用来找到要改的那一份：锁内看到它不在了、状态变了或换了作用域就不写。别的字段不比，按锁内读到的最新版拼。 */
  target: MemoryRecord
  /** meta：只改元数据（注入档位、关联和前提），不动修改时间、出处清单和最近一次内容改动，照常拍改前快照。 */
  kind: ChangeKind | 'meta'
  /** 要改的字段（见 Change.fields）；补证时不生效。只放这次要改的：没列的字段保留锁内读到的值。 */
  fields?: ChangeFields
  /**
   * 要改的字段得看最新内容才定得下来时用它（和 fields 二选一，都给时用它）：锁内拿刚读到的那一版算，在拍快照之前。
   * 返回 stop 即不写，原样交回调用方。可以是异步的（要在写入段里再读别的记忆时）。
   * 要对着最新内容核对之前是什么时，核对过的摘录随 previous 交回，优先于入参的 previous。
   */
  prepare?: (current: MemoryRecord) => Prepared<Stop> | Promise<Prepared<Stop>>
  /** 这次写入的出处；没有会话可指的后台写入不给。 */
  anchor?: ChangeAnchor
  /** 原话出处（见 Change.quote）；只有前台保存带 messageRef 时给。 */
  quote?: ChangeAnchor
  /** 谁写的：记进锚、最近一次内容改动和操作日志。 */
  by: string
  /** 状态变化、替换的原因，随历史版本留着，也记进变化记录。 */
  reason?: string
  /** 之前是什么（见 Change.previous）。 */
  previous?: string
  /** 这次显式给了的事实时间（见 Change.givenFactTime）。 */
  givenFactTime?: string
  /** 这份内容定下来的时间，随最近一次改动保存。 */
  asOf?: Change['asOf']
  /** 发起这次写入的会话：合并窗口只对同一个会话开，不给就每次都留档。 */
  sessionId?: string
  at: number
  /** 和目标拍进同一份改前快照的别的记录（这次写入随后还要动的）。 */
  alsoSnapshot?: readonly MemoryRecord[]
  /** 调用方在这次写入提交之后要补的账，拿到改前快照的 id 再定；处理器由调用方登记。 */
  steps?: (snapshotId: string) => OpStep[]
  /** 这次写入的操作 id 和要写下的那一版定下来就告诉调用方（落盘之前）：写方法抛错时调用方凭它查落没落盘、认写下的是什么。 */
  onOp?: (opId: string, planned: MemoryRecord) => void
  /** 用户在界面里亲手定下的内容：确认时间记为这一刻（不靠出处判断）。只改元数据的操作不生效。 */
  isUserConfirmed?: boolean
  /** 补证平时不拍改前快照（没有可撤的）；要给它留撤销入口时设为 true，照样拍。 */
  isSnapshotForced?: boolean
  /** 调用方另外的不写条件：对锁内看到的当前内容求值。 */
  isBlocked?: (current: MemoryRecord) => boolean
}

type Prepared<Stop> = { fields: ChangeFields; previous?: string } | { stop: Stop }

export type CommitChangeResult<Stop = never> =
  /**
   * snapshotId：改前快照，补证不拍。version：这次状态变化、替换留下或并进去的历史版本。
   * isAppended：追加式状态变化，旧正文原样在新正文开头，按规则没有另存历史版本（没有 version 不等于这个：找不到位置时也没有）。
   */
  | { kind: 'written'; isTopicPending: boolean; /** 这次写入的操作 id。 */ op: string; record: MemoryRecord; /** 写入段里读到、这次改动拼在它上面的那一版；整条替换时被盖掉的内容以它为准。 */ before: MemoryRecord; snapshotId?: string; version?: { id: string; isMerged: boolean }; isAppended?: true }
  /** 调用方读到之后目标不在了、状态变了、换了作用域，或过不了调用方另给的条件，没写。 */
  | { kind: 'changed'; current: MemoryRecord | undefined }
  /** prepare 看了最新内容之后叫停，没写。 */
  | { kind: 'stopped'; stop: Stop }
  /** 拼出来的记录过不了格式校验，没写。 */
  | { kind: 'invalid'; reason: string }

/**
 * 追加式：两边去掉首尾空白后，旧正文不空，新正文以它开头、比它长，并且接缝落在句子之间：
 * 旧正文以句末标点收尾（中文的 。！？；… 直接算；英文的 . ! ? ; 还要求接上来的部分以空白开头，挡住「3.5」「Inc.com」这类续写），
 * 或者接上来的部分以换行开头（另起一行、列表加一项）。
 * 只认句末：数字、标识符、闭括号、空格后面接着写，改的是旧正文最后那个词或那句话的意思（「版本 3」→「版本 3.5」、
 * 「负责（后端）」→「负责（后端）以外的部分」），旧状态在新正文里已经读不出来。
 * 只认开头：前面加几个字就能把意思反过来（「已不在……」）。宁可多存：真追加被判成另存只多一个文件，反过来就丢了旧状态。
 */
function isAppendOnly(before: string, after: string): boolean {
  const old = before.trim()
  const next = after.trim()
  if (old === '' || next.length <= old.length || !next.startsWith(old)) return false
  const tail = next.slice(old.length)
  return /[。！？；…]$/u.test(old) || (/[.!?;]$/.test(old) && /^\s/.test(tail)) || /^\r?\n/.test(tail)
}

type HistoryPlan = Pick<HistoryStep, 'mode' | 'versionId' | 'startedAt'>

/** 新留一版：版本 id 按结束时刻生成并避开目录里已有的文件名（写版本是改名覆盖，同名会盖掉旧版本）。 */
async function archivePlan(history: VersionHistory, layer: HistoryLayer, target: MemoryRecord, at: number): Promise<HistoryPlan> {
  const ids = await history.versionIds(layer, target.id)
  return { mode: 'archive', versionId: newVersionId(at, ids), startedAt: stateStartOf(target, target.stateSince === undefined ? await lastEndedAt(history, layer, target.id, ids) : undefined) }
}

/** 最新的一版什么时候结束：从 id 最大的往前读，读不出的跳过（和列全部版本时跳过坏文件一样）。 */
async function lastEndedAt(history: VersionHistory, layer: HistoryLayer, memoryId: string, ids: readonly string[]): Promise<number | undefined> {
  for (const id of ids.toReversed()) {
    const read = await history.read(layer, memoryId, id)
    if (read.kind === 'found') return read.version.endedAt
  }
  return undefined
}

/**
 * 窗口非零时判并不并：同一会话在窗口里接着改的并进上一次留的那版，窗口从上一次留档算起、不随追加往后延。要看上一版的会话和写入清单，列全部版本。
 * 接着改才并：当前这一版得是那个版本最后一笔写下的。中间别人改过正文（另一个会话纠错、界面里改）就另留一版，不然中间那一版哪里都不剩。
 * 当前这一版被某条决定引用为前提时也另留一版：决定依据的那个状态要留得住。上一版是替换留下的也不并（只认状态变化版本）。
 */
async function mergePlan(store: MemoryStore, layer: HistoryLayer, target: MemoryRecord, at: number, windowMs: number, sessionId: string): Promise<HistoryPlan> {
  const { versions, isComplete } = await store.history.list(layer, target.id)
  const last = versions.at(-1)
  const lastWrite = last?.writes.at(-1)
  const isMerged = isComplete && last !== undefined && last.kind === STATE_CHANGE_VERSION
    && last.sessionId === sessionId && at >= last.endedAt && at - last.endedAt < windowMs
    && lastWrite !== undefined && target.lastChange?.op === lastWrite.op && target.updatedAt === lastWrite.at
    && !(await isCurrentPremise(store, target))
  return isMerged
    ? { mode: 'append', versionId: last.versionId }
    : { mode: 'archive', versionId: newVersionId(at, versions.map(v => v.versionId)), startedAt: stateStartOf(target, last?.endedAt) }
}

/** 召回统计之外整条相等：清候选标记、搬作用域这类不碰修改时间的改动也算改过。 */
export function isSameRecord(a: MemoryRecord, b: MemoryRecord): boolean {
  const { recallCount: _ra, lastRecalledAt: _la, ...restA } = a
  const { recallCount: _rb, lastRecalledAt: _lb, ...restB } = b
  return isDeepStrictEqual(restA, restB)
}

/**
 * 把一次声明了性质的改动落到一条已有的记忆上：改前快照、按性质拼出新记录、写文件、状态变化和替换留历史版本，整段在一个写入段里。
 * 新记录是锁内读到的最新版加上这次要改的字段：调用方读到之后别处改的注入档位、有效期、关联、锁都留着，改前快照拍的也是最新版。
 * 这里只管落盘：调用方是谁、该不该改、内容合不合规由调用方先判。前台保存在外面套确认码和子 agent 的规则，没有会话的后台写入直接调。
 *
 * 顺序：先拍快照，再写记忆文件，历史版本记成提交之后的一步。写文件之前断掉，只多一份没人用的快照；
 * 写完文件断掉，下一次进写入段按操作日志从快照补上历史版本。任何时刻都不会有一个和当前页内容相同的历史版本。
 */
export async function commitChange<Stop = never>(input: CommitChangeInput<Stop>, deps: CommitChangeDeps): Promise<CommitChangeResult<Stop>> {
  const { store } = deps
  const { kind } = input
  return store.writeSection(async () => {
    // 定位和落盘同一个口径（会话视角，当前项目优先）：本项目那份没了、读到的是全局的同 id 副本时，作用域对不上，不写
    const from = input.scope ?? { workspacePath: input.target.workspacePath }
    const current = await store.get(input.target.id, from)
    const isSamePlace = current !== undefined && current.status !== 'deleted' && current.status === input.target.status
      && current.scope === input.target.scope && current.workspacePath === input.target.workspacePath
    if (!isSamePlace || input.isBlocked?.(current) === true) return { kind: 'changed', current }
    const target = current
    // 调用方的时刻是它开始时取的：别处在那之后写过这条，这次落盘排在它后面，时间不往回写
    const at = Math.max(input.at, current.updatedAt, current.lastConfirmedAt)
    const prepared = (await input.prepare?.(current)) ?? { fields: input.fields ?? {} }
    if ('stop' in prepared) return { kind: 'stopped', stop: prepared.stop }

    const isContentChange = kind !== 'corroborate'
    const alsoSnapshot = input.alsoSnapshot ?? []
    const snapshot = isContentChange || alsoSnapshot.length > 0 || input.isSnapshotForced === true
      ? await deps.snapshots.capture({ operation: 'pre-update', description: `更新记忆 ${target.id} 前`, records: [target, ...alsoSnapshot] }, at)
      : undefined

    // 状态变化：追加式的不另存；其余新留一版，还是并进上一次留的那版（见 mergePlan）。
    // 替换永远新留一版：被替换的内容没核实过当时成不成立，不和别的版本混在一起
    let history: HistoryStep | undefined
    let before: { record: MemoryRecord; extras: Record<string, unknown> } | undefined
    const isReplace = kind === 'replace'
    // 当前这一版被某条决定引为前提时照常另存：决定依据的那个状态要留得住
    const isAppended = kind === 'state-change' && isAppendOnly(target.content, prepared.fields.content ?? target.content)
      && !(await isCurrentPremise(store, target))
    if ((kind === 'state-change' || isReplace) && snapshot !== undefined && !isAppended) {
      const scope = scopeOfMemory(target)
      const found = scope === undefined ? undefined : await store.locateChecked(target.id, scope)
      // 刚才还读得到：不能当成没有而不留档，紧接着落盘又读得出的话，改前的内容就只剩快照里那份了
      if (found?.isReadable === false) throw new Error(`记忆 ${target.id} 这一刻读不出，改前的内容留不成历史版本，这次没有改动它；稍后重试`)
      if (found?.value !== undefined) {
        const layer = layerOf(found.value)
        const windowMs = deps.mergeWindowMs ?? MERGE_WINDOW_MINUTES_DEFAULT * 60_000
        // 并不了的（窗口 0、替换、没有会话）不解析全部版本：重名避让只要目录里的文件名，起点只在记录缺状态起点时读最新的一版
        const plan = !isReplace && windowMs > 0 && input.sessionId !== undefined
          ? await mergePlan(store, layer, target, at, windowMs, input.sessionId)
          : await archivePlan(store.history, layer, target, at)
        history = {
          kind: HISTORY_STEP,
          ...plan,
          snapshotId: snapshot.id,
          at,
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          ...(isReplace ? { versionKind: REPLACED_VERSION } : {}),
        }
        before = { record: target, extras: found.value.extras }
      }
    }
    if (history !== undefined && !store.hasStep(HISTORY_STEP)) store.registerSteps(historySteps(store, deps.snapshots, deps.log))

    const steps = [...(history !== undefined ? [history] : []), ...(snapshot !== undefined ? input.steps?.(snapshot.id) ?? [] : [])]
    const op = newWriteOp({ initiator: input.by, steps, topic: input.topic })
    const reason = kind === 'state-change' || isReplace ? input.reason?.trim().slice(0, CHANGE_REASON_LIMIT) : undefined
    const previous = prepared.previous ?? input.previous
    const change: Change = {
      kind: kind === 'meta' ? 'refine' : kind, fields: prepared.fields, anchor: input.anchor, quote: input.quote, by: input.by, op: op.id, at,
      ...(reason !== undefined && reason !== '' ? { reason } : {}),
      ...(isAppended ? { unversioned: 'appended' as const } : history?.mode === 'append' ? { unversioned: 'merged' as const } : {}),
      ...(previous !== undefined ? { previous } : {}),
      ...(input.asOf ? { asOf: input.asOf } : {}),
      ...(input.givenFactTime !== undefined ? { givenFactTime: input.givenFactTime } : {}),
    }
    const applied = kind === 'meta' ? applyMeta(target, prepared.fields) : applyChange(target, change)
    const parsed = memoryRecordSchema.safeParse(kind !== 'meta' && input.isUserConfirmed === true ? { ...applied, lastConfirmedAt: at } : applied)
    if (!parsed.success) return { kind: 'invalid', reason: parsed.error.issues.map(i => i.message).join('；') }
    // 值是 undefined 的键去掉：记录要能无损序列化
    const next = toToolOutput(parsed.data) as unknown as MemoryRecord

    // 写入段挡不住不拿锁的写（手改文件）：落盘那一刻和刚读到的不是同一版就不写
    const seen: { current?: MemoryRecord } = {}
    const isChangedSinceRead = (latest: MemoryRecord | undefined) => {
      seen.current = latest
      return latest === undefined || !isSameRecord(latest, target)
    }
    input.onOp?.(op.id, next)
    if (before !== undefined) pendingBefore.set(op.id, before)
    try {
      const written = await store.put(next, from, isChangedSinceRead, op)
      if (written === undefined) return { kind: 'changed', current: seen.current }
      const isTopicPending = input.topic !== undefined && store.hasUnfinishedOwnStep(op.id, INDEX_ROW_STEP)
      await store.finishOp(op, written)
      if (kind !== 'meta' && kind !== 'corroborate') await deps.relatedRecheck?.(written, store)
      return {
        kind: 'written', isTopicPending,
        op: op.id,
        record: next,
        before: target,
        ...(snapshot !== undefined ? { snapshotId: snapshot.id } : {}),
        ...(history !== undefined ? { version: { id: history.versionId, isMerged: history.mode === 'append' } } : {}),
        ...(isAppended ? { isAppended } : {}),
      }
    } finally {
      pendingBefore.delete(op.id)
    }
  })
}
