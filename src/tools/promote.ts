import { newWriteOp } from '../storage/table.ts'
import type { MemoryStore } from '../store.ts'
import type { AgentsMdWriter } from '../storage/agents-md.ts'
import { editFingerprint, type SnapshotStore } from '../governance/snapshots.ts'
import { retentionDays } from '../retention.ts'
import { isPendingDelegated, type MemoryRecord } from '../record-schema.ts'
import type { MemorySnapshot } from '../governance/schema.ts'
import { hasSecret } from '../secrets.ts'
import {
  crossWorkspaceNote, gateRecords, locateCopy, targetStateOf,
  type CrossWorkspaceRejection, type GovernanceContext, type OtherWorkspaceMark,
} from './workspace-gate.ts'
import { sessionScopeOf, writeTargetOf, type Scope } from '../scope.ts'
import { droppedLinksNote, hasDropped, linksOutside, withoutLinks, type DroppedLinks } from '../links.ts'

export type PromoteTarget = 'global' | 'agents-md'

export interface PromoteDeps {
  store: MemoryStore
  /** 不给就是没有指令文件可写：选了 agents-md 的一条都不动，计入 skipped。 */
  agentsMd?: AgentsMdWriter
  snapshots: SnapshotStore
  now?: () => number
}

/** 调用方给的选项，不在工具参数里，模型传不进来。 */
export interface PromoteOptions {
  /** 同 id 多副本时只认这一份（GUI 按页面上那一份、或提升候选所在的项目操作）；缺省按会话 workspace 定位。跨 workspace 门照旧按会话判定。 */
  target?: Scope
  /** 提升待确认的子 agent 记忆为全局即升档，reviewed 记谁：GUI 记 user，memory_promote 记 main；缺省 main。 */
  reviewedBy?: 'user' | 'main'
}

export interface PromoteResult {
  promoted: Array<{ id: string; target: PromoteTarget }>
  dismissed: string[]
  skipped: string[]
  /** 提升为全局时全局已有同 id 的记忆（在用的或最近删除里的），提升会盖掉它，原样留在项目内。 */
  taken: string[]
  /** 属于其他项目、因未带 allowCrossWorkspace 被拒的记录。 */
  rejected: CrossWorkspaceRejection[]
  /** 带参数放行、属于其他项目的记录。 */
  otherWorkspaces: OtherWorkspaceMark[]
  /** 提升前的自动快照；dismiss 或没有目标时为 null。 */
  snapshotId: string | null
  /** 提升为全局时越界去掉的关联和前提（指向项目记忆的），一条记忆一项，没去掉的不列；撤销提升时随作用域一起还原。 */
  droppedLinks: Array<{ id: string } & DroppedLinks>
  message: string
}

/**
 * memory_promote 纯逻辑：把已确认的候选记忆提升到 global 或写入 AGENTS.md。
 * confirmedIds 是用户已确认的 id 列表——确认由模型先调 ask_user_question 完成
 * （工具内部弹窗会被 web 会话拒绝，见 tool-defs/promote.ts），纯逻辑不弹窗，便于测。
 * - target=global：scope 改 global（FileTable persist 检测目录变化自动搬家），清除候选标记。
 * - target=agents-md：内容写进 ~/.dsh/AGENTS.md 专属区块，原项目记忆软删（已脱离插件治理，避免重复）。
 * - 两种 target 下，待确认的子 agent 记忆都同时升档（reviewed 记 options.reviewedBy）。
 *   含密钥（critical 或 allowSecret 放行的 suspected）的记录拒绝写入，原样留在项目内，计入 skipped。
 * - dismiss=true：用户明确不想提升，只清除候选标记、记忆留在项目内，忽略 target。
 */
export async function executePromote(
  args: { confirmedIds: string[]; target: PromoteTarget; dismiss?: boolean; allowCrossWorkspace?: boolean },
  context: GovernanceContext,
  deps: PromoteDeps,
  options: PromoteOptions = {},
): Promise<PromoteResult> {
  const now = deps.now?.() ?? Date.now()
  // 预读范围：按 id 逐条两级定位（含非 active，当前 workspace 优先；带 target 时只认那一份），已删的计入 skipped；
  // 定位到的再过跨 workspace 门，其他项目的记录不带参数时单独列出、不动
  const promoted: PromoteResult['promoted'] = []
  const skipped: string[] = []
  const located: MemoryRecord[] = []
  // 指明了副本的按同一个作用域写回，别的作用域里同 id 的副本再新也不改到它头上，也不被当成其余副本清掉
  const fromOf = (r: MemoryRecord) => options.target ?? writeTargetOf(r, sessionScopeOf(context))
  for (const id of args.confirmedIds) {
    const r = options.target === undefined
      ? await deps.store.get(id, { workspacePath: context.workspacePath })
      : await locateCopy(deps.store, id, options.target)
    if (!r || r.status === 'deleted') { skipped.push(id); continue }
    located.push(r)
  }
  const { allowed, rejected, otherWorkspaces } = gateRecords(located, context, args.allowCrossWorkspace)
  const wsNote = crossWorkspaceNote(rejected, otherWorkspaces)
  // AGENTS.md 是宿主的全局指令文件，原文进每个项目的每次会话，不遮密钥，也不归插件管（forget 擦不到）；
  // 原记忆进回收站后，留下的只剩这份明文。
  // 两级密钥一视同仁：suspected 是用户确认过才放行保存的，但那份确认只针对本地记忆库，不针对提交进仓库。
  const secretIds = args.dismiss || args.target !== 'agents-md' ? [] : allowed.filter(hasSecret).map(r => r.id)
  const found = secretIds.length === 0 ? allowed : allowed.filter(r => !secretIds.includes(r.id))
  skipped.push(...secretIds)
  const secretNote = secretIds.length > 0 ? `${secretIds.length} 条含密钥的记忆不能写入 AGENTS.md（该文件原文注入所有项目的会话，插件无法遮盖或删除），已原样保留在项目内，见 skipped。` : ''

  // dismiss：用户表态不提升，清除候选标记即可。清标记可逆（模型可经 update 重新标记），故不拍快照、
  // 不写 AGENTS.md、不搬目录。updatedAt 不动——这不是内容编辑，改了会让快照把记忆误判为"快照后被
  // 编辑过"而拒绝恢复（对齐 confirm refresh 的同款理由）；put 语义保留召回统计。
  if (args.dismiss) {
    const dismissed: string[] = []
    for (const r of found) {
      // 无损 JSON 不变式：解构剔键而非置 undefined。读到之后被别处删掉的计入 skipped，同预读时就不在
      if (await deps.store.updateIfLive(r, ({ globalCandidate, ...rest }) => rest, fromOf(r))) dismissed.push(r.id)
      else skipped.push(r.id)
    }
    const skipNote = skipped.length > 0 ? `（${skipped.length} 条不存在或已删除，见 skipped）` : ''
    return {
      promoted: [], dismissed, skipped, taken: [], rejected, otherWorkspaces, snapshotId: null, droppedLinks: [],
      message: `已清除 ${dismissed.length} 条提升候选标记，这些记忆保留在项目内，之后不再提示提升。${skipNote}${wsNote}`,
    }
  }

  // 全局已有这个 id（在用的或最近删除里的，解析不了但认得出是它的也算）：搬过去会盖掉或撞上它，原样留在项目内，什么都不动；
  // 全局的目录列不出、看不出有没有的，同样留着
  const taken: string[] = []
  const unlisted: string[] = []
  if (args.target === 'global') {
    for (const r of found) {
      if (r.scope !== 'workspace') continue
      const state = await targetStateOf(deps.store, r.id, { kind: 'global' })
      if (state === 'taken') taken.push(r.id)
      if (state === 'unlisted') unlisted.push(r.id)
    }
  }
  skipped.push(...unlisted)
  const { agentsMd } = deps
  const hasNoFile = args.target === 'agents-md' && agentsMd === undefined
  if (hasNoFile) skipped.push(...found.map(r => r.id))
  const targets = hasNoFile ? [] : found.filter(r => !taken.includes(r.id) && !unlisted.includes(r.id))
  const takenNote = taken.length > 0 ? `${taken.length} 条全局已有同一条记忆（也可能在最近删除里），提升会盖掉它，已原样保留在项目内，见 taken。` : ''
  const unlistedNote = unlisted.length > 0 ? `全局记忆的目录读不出，看不出那里有没有同一条记忆，${unlisted.length} 条已原样保留在项目内，见 skipped。` : ''
  const noFileNote = hasNoFile ? '这里没有指令文件可写，记忆已原样保留在项目内，见 skipped。' : ''

  // 缺失/已删的已计 skipped、其他项目被拒的已计 rejected、全局已有的已计 taken，都不进快照；targets 才是本次实际提升的目标。
  // 快照先行（对齐 forget/confirm）：global 分支搬家、agents-md 分支软删，都在改动前对整批目标
  // 拍一次快照——否则 agents-md 软删后过了保留期被清扫就不可恢复。无目标时不拍。
  let snapshot: MemorySnapshot | undefined
  if (targets.length > 0) {
    snapshot = await deps.snapshots.capture({
      operation: 'pre-promote',
      description: `提升 ${targets.length} 条记忆到 ${args.target} 前`,
      records: targets,
    }, now)
  }

  // 待确认的子 agent 记忆提升即升档（两种 target 都算）：global 不让一条谁都看不到的待确认记录落在全局，
  // agents-md 的软删记录从最近删除恢复后也不该回到待确认——正文已经进了 AGENTS.md。
  const review = (r: MemoryRecord): MemoryRecord => isPendingDelegated(r)
    ? { ...r, delegation: { ...r.delegation!, reviewed: { by: options.reviewedBy ?? 'main', at: now } } }
    : r
  // 一条一段：软删、写 AGENTS.md、失败时回滚在同一个写入段里，拿锁超时就整条没做，不会软删了却没写进去
  const droppedLinks: PromoteResult['droppedLinks'] = []
  const batch = new Set(targets.map(r => r.id))
  const promoteOne = (r: MemoryRecord) => deps.store.writeSection(async (): Promise<boolean> => {
    // 快照和搬家（写 AGENTS.md 的正文）都按预读的这一版：读到之后被别处改过、或已被搬到别的作用域（比如另一次提升先搬走了）就不动，
    // 计入 skipped，快照里才总是被提升的那一版
    const isChanged = (current: MemoryRecord) =>
      current.scope !== r.scope || current.workspacePath !== r.workspacePath || editFingerprint(current) !== editFingerprint(r)
    if (args.target === 'global') {
      // 在写入段里按全局重验关联和前提：指向项目记忆的去掉（全局记忆各项目共用，留着到别的项目就悬空）。
      // 按预读的这一版算：锁内内容和它不一样就不写（isChanged），算出来的就是锁内那一版的。
      // 同一批一起提升的按已经在全局算：结果不取决于先处理哪一条
      const dropped = await linksOutside(deps.store, r, { kind: 'global' }, { movingAlong: batch })
      // 无损 JSON 不变式：不能把 workspacePath/globalCandidate 置为 undefined 键，解构剔键。
      // 按原记录的 workspace 定位：同 id 多副本时搬走的才是门放行的这份，不是 global 或别的项目的副本
      const promote = (cur: MemoryRecord): MemoryRecord => {
        const { workspacePath, globalCandidate, ...rest } = withoutLinks(cur, dropped)
        return review({ ...rest, scope: 'global' })
      }
      const op = newWriteOp({ topic: { kind: 'carry' } })
      const written = await deps.store.updateIfLive(r, promote, fromOf(r), { isChanged, op })
      if (written !== undefined) await deps.store.finishOp(op, written)
      const isWritten = written !== undefined   // 没写：读到之后被别处删掉或改过
      if (isWritten && hasDropped(dropped)) droppedLinks.push({ id: r.id, ...dropped })
      return isWritten
    }
    if (agentsMd === undefined) return false   // 上面已排除，不会走到
    // 两步无法原子：先软删再写 AGENTS.md，append 失败回滚软删——失败方向宁可"没提升"
    // 也不能"两处并存"（原顺序 append 成功+softDelete 失败会双份注入且结果谎报 promoted）。
    if (!(await deps.store.updateIfLive(r, cur => review({ ...cur, status: 'deleted', updatedAt: now, deletedAt: cur.deletedAt ?? now }), fromOf(r), { isChanged }))) {
      return false   // 读到之后被别处删掉（软删）或改过：不写 AGENTS.md
    }
    try {
      await agentsMd.append(`${r.name} — ${r.content}`)
    } catch {
      await deps.store.put(r, fromOf(r))
      return false
    }
    return true
  })
  for (const r of targets) {
    if (await promoteOne(r)) promoted.push({ id: r.id, target: args.target })
    else skipped.push(r.id)
  }
  // 同一批里有成员被跳过、还留在项目里：前面按「一起搬」留下的、指向它的关联和前提，在已搬到全局的成员上照越界去掉
  const left = targets.filter(r => !promoted.some(p => p.id === r.id)).map(r => r.id)
  if (args.target === 'global' && left.length > 0) {
    for (const { id } of promoted) await dropLinksToLeft(deps.store, id, left, droppedLinks)
  }

  const snapNote = snapshot ? ` 已自动快照（${snapshot.id}），${retentionDays(deps.snapshots.retentionMs())} 天内可用 memory_snapshot 恢复（工具列表里没有它时先调 memory_load_tools）。` : ''
  const message = promoted.length === 0
    ? (hasNoFile || secretIds.length + taken.length + unlisted.length > 0 && skipped.length === secretIds.length + unlisted.length ? '没有记忆被提升。' : '没有记忆被提升（目标已删除、不存在，或写入失败，见 skipped）。')
    : args.target === 'global'
      ? `已提升 ${promoted.length} 条记忆到全局（插件 global 记忆）。${snapNote}`
      : `已写入 ${promoted.length} 条记忆到 ~/.dsh/AGENTS.md，原项目记忆已归档软删。${snapNote}`
  const linkNote = droppedLinksNote(droppedLinks)
  return {
    promoted, dismissed: [], skipped, taken, rejected, otherWorkspaces, snapshotId: snapshot?.id ?? null, droppedLinks,
    message: `${message}${linkNote}${secretNote}${takenNote}${unlistedNote}${noFileNote}${wsNote}`,
  }
}

/**
 * 已提升到全局的 id 上，指向 left（同批被跳过的成员）且此刻在全局够不着的关联和前提去掉，并进结果的 droppedLinks。
 * 按锁内读到的这一版算、写；期间被改过就不动。
 */
async function dropLinksToLeft(store: MemoryStore, id: string, left: readonly string[], droppedLinks: PromoteResult['droppedLinks']): Promise<void> {
  await store.writeSection(async () => {
    const cur = await store.get(id, { kind: 'global' })
    if (cur === undefined) return
    const outside = await linksOutside(store, cur, { kind: 'global' })
    const extra = { related: outside.related.filter(t => left.includes(t)), premises: outside.premises.filter(t => left.includes(t)) }
    if (!hasDropped(extra)) return
    const isWritten = (await store.updateIfLive(cur, r => withoutLinks(r, extra), { kind: 'global' }, { isChanged: r => editFingerprint(r) !== editFingerprint(cur) })) !== undefined
    if (!isWritten) return
    const known = droppedLinks.find(d => d.id === id)
    if (known === undefined) droppedLinks.push({ id, ...extra })
    else {
      known.related = [...known.related, ...extra.related]
      known.premises = [...known.premises, ...extra.premises]
    }
  })
}
