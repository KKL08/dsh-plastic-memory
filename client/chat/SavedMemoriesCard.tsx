/**
 * 折叠区外的交付卡（DESIGN.md「Navigation & Entries」）：默认折叠成一行「这轮记住了 N 条新记忆：首条名称 ›」（名称单行截断），
 * 点了展开成「这一轮记住了 N 条」，再点收起；展开与否只在这一次挂载里，不记。
 * 标题里的数是记忆条数：同一条这一轮改了几次只算一条；展开后每次改动各占一行，各有自己的改前改后和撤销。
 * 展开后每条一张记忆卡，行尾垃圾桶图标（软删 `/memory forget`，可撤销，不用红）：点了原位换成「删除这条？ 删除 · 取消」，
 * 点「删除」才发，删后原位留「已删除。也能在最近删除里找回。」和「撤销」；
 * 每条右下角「查看详情 ›」（次文字色、常规字重）打开记忆页「记忆查看」并定位到这一条。
 * 含密钥的记忆不能软删（服务端回 has-secret，什么都没动）：原位确认，「彻底删除」发 hard-delete，删后只留不可恢复的说明、没有撤销。
 * 命令经命令往返模块发出：跨项目确认、失败提示同其他面板；撤销删除失败时那一行还是「已删除」，不另写原因（显式选项）。
 * 删没删读网关的删除状态：在右侧栏、全部记忆里删了同一条，或 agent 在对话里删了它，这里也换成删后的样子。
 * 密钥不会出现在这里：记忆卡在 savedMemoryCard 里已遮盖，口径比视图宽（疑似密钥也遮，见 tool-summary.ts）。
 * 模型标成全局提升候选的（全部记忆视图里的 promotion）：折叠行末尾「· N 条可提升为全局」，展开后那条元信息带「可提升为全局」，
 * 下方「留在本项目」「提升为全局」，处理过的换成结果文字（见 promote-in-place.tsx）。
 * 模型改写已有记忆（update）的也列在这里：折叠行写「改写了 N 条」，展开后那条元信息带「已改写」，下方「改前 / 改后」对照与「撤销修改」；
 * 改写的是全局记忆（按改前那份，参数里的作用域可能填错）时「已改写」后接「全局记忆，影响所有项目」，过期认不出改前那份的不写；
 * 这次调用替代了旧记忆的，那条下方一行「替代了「旧名」」与「撤销修改」，折叠行末尾「· 替代了 N 条旧记忆」（见 model-change.tsx）。
 * 改动按工具调用 id 认领全部记忆视图的 modelChanges，会话结束后照样认得；视图里没有、且调用已超出保留窗口（视图里的 retentionMs，旧视图没有时按缺省保留期）的改写写「已过保留期」。
 * 只传 edits 的改写，参数里没有改后的整条：卡片和「改后」按改前快照应用这次的 edits 算出来（同整条改写只认自己这次调用，之后再被改、撤销也不变），
 * 参数里传了的字段以参数为准；改前快照已过保留窗口（或对不上）时取全部记忆视图里的那条。
 */
import { useId, useMemo, useState } from 'react'
import { applyEdits, maskSecretSurface, RETENTION_MS, sameScope, scopeOfMemory, type LibraryView, type ModelChange, type Scope } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { workspaceOf } from '../session-pick.ts'
import { useT } from '../i18n.tsx'
import type { NavTarget } from '../nav.ts'
import { Button } from '../ui/Button.tsx'
import { useTypeLabel } from '../library/shared.tsx'
import { Icon } from '../ui/Icon.tsx'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import { withRollingNumber } from '../ui/motion.tsx'
import { CommandFeedback, DeleteWithConfirm } from '../command/confirm.tsx'
import { useCommandRunner } from '../command/useCommandRunner.ts'
import { promotionOf, usePromoteInPlace, type InPlacePromotion } from './promote-in-place.tsx'
import { ModelChangeLine } from './model-change.tsx'
import type { SavedMemory } from './saved-turn.ts'

/** 卡片挂上时最近一条记下不超过这么久，算对话进行中刚出现的；翻历史时的卡都更早。 */
const LIVE_MS = 10_000

/** 这一行删除、撤销删除在命令往返里的 key：进行中、等确认、失败都记在这里；删没删读网关的删除状态（别处删的也算，交付卡卸载重挂也还在）。 */
const ROW = 'row'

export interface SavedMemoriesCardProps {
  sessionId: string
  /** 会话的工作目录：本项目记忆的「查看详情」落在这个作用域。 */
  cwd: string | undefined
  saved: readonly SavedMemory[]
  now: number
  /** 打开记忆页（入口先写导航目标再切面板）。 */
  openDetail: (target: NavTarget) => void
}

/** 这条新记的记忆此刻在全部记忆视图里的样子：先找它所在的作用域，没有再找全局（提升过了）。视图没读到时 undefined。 */
function liveCard(library: LibraryView | undefined, id: string, scope: Scope | undefined) {
  if (library === undefined) return undefined
  const find = (match: (s: Scope) => boolean) => library.layers.find(l => match(l.layer))?.items.find(m => m.id === id)
  return find(s => scope !== undefined && sameScope(s, scope)) ?? find(s => s.kind === 'global')
}

function SavedRow({ session, item, scope, promotion, rewrite, superseded, expiredSupersedes, now, typeLabel, onDetail, onWroteAgentsMd }: {
  session: BorrowedSession & { kind: 'ready' }
  item: SavedMemory
  /** 改写的那次改动（视图里认领到的，或已过保留窗口）；新记的没有。 */
  rewrite: ModelChange | 'expired' | undefined
  /** 这次调用替代掉的旧记忆。 */
  superseded: readonly ModelChange[]
  /** 视图里认不出、已过保留窗口的替代条数（取自回执）：写一行过期说明。 */
  expiredSupersedes: number
  /** 这条记忆所在的作用域：删除、撤销、提升、留下都带上它，同 id 在别的作用域还在用时也只动这一份。 */
  scope: Scope | undefined
  /** 提升为全局的状态（全部记忆视图）。 */
  promotion: InPlacePromotion | undefined
  now: number
  typeLabel: (type: string) => string
  onDetail: () => void
  onWroteAgentsMd: () => void
}) {
  const t = useT()
  const gateway = useGateway()
  const runner = useCommandRunner(session)
  const id = item.memory.id
  const promote = usePromoteInPlace(session, item.memory, scope, promotion, onWroteAgentsMd)
  // 写进了 AGENTS.md：项目里那条进了最近删除，这一行留着结果，不再给删除、查看详情
  const isWrittenToAgentsMd = promotion === 'wrote-agents-md'
  // 记下的时刻取记忆卡上的（结果事件的时间）；没有就用这一行第一次出现的时刻。只有晚于它的视图才拿来判彻底删除
  const [firstSeen] = useState(() => Date.now())
  const savedAt = Number.isFinite(item.memory.updatedAt) && item.memory.updatedAt > 0 ? item.memory.updatedAt : firstSeen
  const how = gateway.useDeletions().of(id, scope, savedAt)
  // 这一行换成「已删除」时收起之前的失败（例如删除失败后别处删了它），撤销回来也不带着
  const [seenHow, setSeenHow] = useState(how)
  if (seenHow !== how) {
    setSeenHow(how)
    if (how === 'soft') runner.cancel(ROW)
  }
  const changes = (
    <>
      {rewrite !== undefined
        ? <ModelChangeLine session={session} change={rewrite} kind="rewrite" after={item.memory} isGlobal={rewrite !== 'expired' && rewrite.before.scope === 'global'} />
        : null}
      {superseded.map(c => <ModelChangeLine key={c.decisionId} session={session} change={c} kind="supersede" />)}
      {expiredSupersedes > 0 ? <ModelChangeLine session={session} change="expired" kind="supersede" count={expiredSupersedes} /> : null}
    </>
  )
  const feedback = <CommandFeedback runner={runner} id={ROW} />
  if (isWrittenToAgentsMd) {
    return (
      <div className="pm-saved-row" data-memory-id={id}>
        <div className="pm-saved-main">
          <MemoryCard memory={item.memory} now={now} typeLabel={typeLabel(item.memory.type)} />
          {promote}
        </div>
      </div>
    )
  }
  if (how === 'hard') {
    return (
      <div className="pm-saved-row pm-saved-row--deleted" data-memory-id={id}>
        <p className="pm-saved-note" tabIndex={-1}>{t('pending.secret.deletedNotice')}</p>
      </div>
    )
  }
  // 撤销在途时仍是已删除：文件要等恢复回执回来才确实回到原位，撤销按钮的忙碌提示就是在途的样子
  if (how === 'soft') {
    return (
      <div className="pm-saved-row pm-saved-row--deleted" data-memory-id={id}>
        <div className="pm-saved-main">
          <p className="pm-saved-note">{t('chat.card.deleted')}</p>
          {feedback}
        </div>
        <Button
          variant="ghost"
          unavailable={runner.unavailable(ROW)}
          onClick={() => { runner.run(ROW, { cmd: 'restore', memoryId: id, layer: scope }, { onFailed: 'silent' }) }}
        >
          {t('chat.card.undo')}
        </Button>
      </div>
    )
  }
  return (
    <div className="pm-saved-row" data-memory-id={id}>
      <div className="pm-saved-main">
        <MemoryCard memory={item.memory} now={now} typeLabel={typeLabel(item.memory.type)} />
        {promote}
        {changes}
        {feedback}
        <div className="pm-saved-foot">
          <button type="button" className="pm-link pm-link--muted" onClick={onDetail}>{t('chat.card.detail')}</button>
        </div>
      </div>
      <DeleteWithConfirm
        onDelete={() => { runner.run(ROW, { cmd: 'forget', memoryId: id, layer: scope }) }}
        trigger={open => (
          <Button
            variant="icon"
            aria-label={t('chat.card.delete')}
            title={t('chat.card.delete')}
            unavailable={runner.unavailable(ROW)}
            onClick={open}
          >
            <Icon name="trash" size={14} />
          </Button>
        )}
      />
    </div>
  )
}

export function SavedMemoriesCard({ sessionId, cwd, saved, now, openDetail }: SavedMemoriesCardProps) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  /** 这里写进了 AGENTS.md 的：记忆已离开视图，按 id 留着结果。 */
  const [wroteAgentsMd, setWroteAgentsMd] = useState<ReadonlySet<string>>(new Set())
  const listId = useId()
  // 对话进行中刚出现的卡淡入上浮；翻历史时一屏卡片同时挂上，不动
  const [isLive] = useState(() => saved.some(item => now - item.memory.updatedAt < LIVE_MS))
  const session = useMemo<BorrowedSession & { kind: 'ready' }>(() => ({ kind: 'ready', sessionId, cwd }), [sessionId, cwd])
  const typeLabel = useTypeLabel(session)
  const gateway = useGateway()
  // 本项目记忆的作用域：工具结果里没有项目路径，取服务端给这个会话定的项目（会话视图）；没有会话视图的旧对话
  // 按归属对照定（cwd 是子目录、软链路径时也落到项目上）
  const sessionView = gateway.useView(session, 'session')
  const workspaceMap = gateway.useView(session, 'workspaces')
  const library = gateway.useView(session, 'library')
  const workspacePath = (sessionView.status === 'ready' ? sessionView.data.workspacePath : undefined)
    ?? workspaceOf(cwd, workspaceMap.status === 'ready' ? workspaceMap.data.cwds : {})
  const scopeOf = (memory: SavedMemory['memory']): Scope | undefined => scopeOfMemory(memory)
    ?? (workspacePath === undefined ? undefined : { kind: 'workspace', workspacePath })
  // 提升过的按全局那一份写作用域，删除、撤销、查看详情也落在全局
  const current = (item: SavedMemory): { memory: SavedMemory['memory']; promotion: InPlacePromotion | undefined } => {
    if (wroteAgentsMd.has(item.memory.id)) return { memory: item.memory, promotion: 'wrote-agents-md' }
    // 写下（或改写前）就在全局的，谈不上提升
    if (item.memory.scope === 'global') return { memory: item.memory, promotion: undefined }
    const live = liveCard(library.status === 'ready' ? library.data : undefined, item.memory.id, scopeOf(item.memory))
    const promotion = promotionOf(live)
    if (promotion !== 'promoted') return { memory: item.memory, promotion }
    const { workspacePath: _workspacePath, ...rest } = item.memory
    return { memory: { ...rest, scope: 'global' }, promotion }
  }
  // 这次调用的改动（按会话 + 调用 id 认领）；改写的作用域以改前那份为准（参数里的可能填错）
  const modelChanges = library.status === 'ready' ? library.data.modelChanges ?? [] : []
  const retentionMs = (library.status === 'ready' ? library.data.retentionMs : undefined) ?? RETENTION_MS
  const changesOf = (item: SavedMemory) => modelChanges.filter(c => c.sessionId === sessionId && c.callId === item.callId)
  const rewriteOf = (item: SavedMemory): ModelChange | 'expired' | undefined => {
    if (item.isUpdate !== true) return undefined
    const found = changesOf(item).find(c => c.kind === 'rewrite' && c.memoryId === item.memory.id)
    if (found !== undefined) return found
    return library.status === 'ready' && now - item.memory.updatedAt > retentionMs ? 'expired' : undefined
  }
  const placed = (item: SavedMemory): SavedMemory => {
    const rewrite = rewriteOf(item)
    if (rewrite === undefined || rewrite === 'expired') return item
    const { workspacePath: _workspacePath, ...rest } = item.memory
    const { scope, workspacePath } = rewrite.before
    return { ...item, memory: { ...rest, scope, ...(workspacePath !== undefined ? { workspacePath } : {}) } }
  }
  // 只传 edits 的改写：参数里只有 id 和改动，改后的样子按改前快照重算，算不出时取视图（视图与快照只遮高危密钥，这里同其他卡片连疑似密钥也遮）
  const filled = (item: SavedMemory): SavedMemory => {
    const at = placed(item)
    if (item.edit === undefined) return at
    const rewrite = rewriteOf(item)
    const before = rewrite === undefined || rewrite === 'expired' ? undefined : rewrite.before
    const outcome = before === undefined ? undefined : applyEdits(before.content, item.edit.edits)
    const source = before !== undefined && outcome !== undefined && 'content' in outcome
      ? { ...before, content: outcome.content, ...item.edit.fields }
      : liveCard(library.status === 'ready' ? library.data : undefined, item.memory.id, scopeOf(at.memory))
    if (source === undefined) return at
    const { name, type, summary, content, tags } = source
    return { ...at, memory: maskSecretSurface({ ...at.memory, name, type, summary, content, tags }, { severity: 'suspected' }) }
  }
  const candidates = new Set(saved.filter(item => current(filled(item)).promotion === 'candidate').map(item => item.memory.id)).size
  const firstName = saved[0] === undefined ? undefined : filled(saved[0]).memory.name
  // 数的是记忆条数：同一条一轮里改几次算一条，这轮新记又接着改的只算新记
  const freshIds = new Set(saved.filter(item => item.isUpdate !== true).map(item => item.memory.id))
  const fresh = freshIds.size
  const rewritten = new Set(saved.map(item => item.memory.id).filter(id => !freshIds.has(id))).size
  // 替代：视图里认得出的按条目；认不出（改前快照已过保留窗口、条目随之清掉）的按回执计
  const expiredSupersedesOf = (item: SavedMemory): number =>
    library.status !== 'ready' || changesOf(item).some(c => c.kind === 'supersede')
      || now - item.memory.updatedAt <= retentionMs ? 0 : item.supersededCount
  const supersededCount = saved.reduce((n, item) => n + changesOf(item).filter(c => c.kind === 'supersede').length + expiredSupersedesOf(item), 0)
  const title = fresh === 0 ? t('chat.card.title.rewritten', { count: rewritten })
    : rewritten === 0 ? t('chat.card.title', { count: fresh }) : t('chat.card.title.mixed', { count: fresh, rewritten })
  const folded = fresh === 0 ? t(rewritten === 1 ? 'chat.card.folded.rewritten.one' : 'chat.card.folded.rewritten', { count: rewritten })
    : rewritten === 0 ? t(fresh === 1 ? 'chat.card.folded.one' : 'chat.card.folded', { count: fresh })
    : t('chat.card.folded.mixed', { count: fresh, rewritten })
  // 只有新记的时候数字滚动（同一轮又记下一条）；混着改写的句子有两个数，照常换
  const counted = (key: 'chat.card.title' | 'chat.card.folded' | 'chat.card.folded.one') =>
    withRollingNumber(slot => t(key, { count: slot }), fresh, String(fresh))
  const titleNode = fresh > 0 && rewritten === 0 ? counted('chat.card.title') : title
  const foldedNode = fresh > 0 && rewritten === 0 ? counted(fresh === 1 ? 'chat.card.folded.one' : 'chat.card.folded') : folded
  // 和删除、撤销同一个作用域：全局记忆落在全局；本项目记忆落在服务端给会话定的项目（cwd 可能是项目子目录），都不知道时只带 id
  const detail = (memory: SavedMemory['memory']) => {
    const scope = scopeOf(memory)
    openDetail({ view: 'library', ...(scope === undefined ? {} : { scope }), memoryId: memory.id, fromChat: true })
  }
  return (
    <section className={isLive ? 'pm-saved pm-saved--enter' : 'pm-saved'} data-open={isOpen || undefined} aria-label={title}>
      <h3 className="pm-saved-title">
        <button type="button" className="pm-saved-toggle" aria-expanded={isOpen} aria-controls={listId} onClick={() => { setOpen(!isOpen) }}>
          {isOpen
            ? <span className="pm-saved-lead">{titleNode}</span>
            : (
              <>
                <span className="pm-saved-lead">{foldedNode}</span>
                <span className="pm-saved-first" title={firstName}>{firstName}</span>
                {candidates > 0
                  ? <span className="pm-saved-hint" title={t('chat.card.folded.promote', { count: candidates })}><i className="pm-sep" aria-hidden="true">·</i>{t('chat.card.folded.promote', { count: candidates })}</span>
                  : null}
                {supersededCount > 0
                  ? <span className="pm-saved-hint" title={t('chat.card.folded.superseded', { count: supersededCount })}><i className="pm-sep" aria-hidden="true">·</i>{t('chat.card.folded.superseded', { count: supersededCount })}</span>
                  : null}
              </>
            )}
          <span className="pm-saved-chevron" aria-hidden="true">›</span>
        </button>
      </h3>
      <div className="pm-saved-list" id={listId} hidden={!isOpen}>
        {isOpen ? saved.map((item) => {
          const { memory, promotion } = current(filled(item))
          return (
            <SavedRow
              key={item.callId}
              session={session}
              item={{ ...item, memory }}
              scope={scopeOf(memory)}
              promotion={promotion}
              rewrite={rewriteOf(item)}
              superseded={changesOf(item).filter(c => c.kind === 'supersede')}
              expiredSupersedes={expiredSupersedesOf(item)}
              now={now}
              typeLabel={typeLabel}
              onDetail={() => { detail(memory) }}
              onWroteAgentsMd={() => { setWroteAgentsMd(prev => new Set(prev).add(item.memory.id)) }}
            />
          )
        }) : null}
      </div>
    </section>
  )
}

export const savedMemoriesCardCss = `
.pm-saved {
  display: flex; flex-direction: column; gap: 10px; margin: 4px 0; padding: 12px 14px;
  border: 0.5px solid var(--pm-line-card); border-radius: var(--dsw-radius-lg, 16px); background: var(--pm-bg);
}
.pm-saved--enter { transition: opacity 200ms ease-out, transform 200ms cubic-bezier(0.23, 1, 0.32, 1); }
@starting-style { .pm-saved--enter { opacity: 0; transform: translateY(4px); } }
@media (prefers-reduced-motion: reduce) { .pm-saved--enter { transition: none; } }
.pm-saved-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-saved-toggle {
  display: flex; align-items: baseline; width: 100%; min-width: 0; padding: 0; border: 0; background: none;
  font: inherit; color: inherit; text-align: left; cursor: pointer;
}
.pm-saved-lead { flex: none; white-space: pre; }
.pm-saved-first { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 400; color: var(--pm-text-2); }
/* 末尾的提示和首条名称一起收缩，窄的时候写省略号，不画出卡片 */
.pm-saved-hint { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 400; color: var(--pm-text-2); }
.pm-saved-chevron { flex: none; margin-left: auto; padding-left: 8px; font-weight: 400; color: var(--pm-text-2); transition: transform 120ms ease; }
.pm-saved[data-open] .pm-saved-chevron { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .pm-saved-chevron { transition: none; } }
.pm-saved-toggle:hover .pm-saved-chevron, .pm-saved-toggle:hover .pm-saved-first, .pm-saved-toggle:hover .pm-saved-hint { color: var(--pm-text); }
.pm-saved-list[hidden] { display: none; }
.pm-saved-list { display: flex; flex-direction: column; gap: 12px; }
.pm-saved-row { display: flex; align-items: flex-start; gap: 8px; }
.pm-saved-row--deleted { align-items: center; justify-content: space-between; }
.pm-saved-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.pm-saved-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-saved-foot { display: flex; justify-content: flex-end; }
.pm-saved-foot .pm-link { font-size: 12px; }
`
