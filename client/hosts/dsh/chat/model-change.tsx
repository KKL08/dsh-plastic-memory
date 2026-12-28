/**
 * 模型用 memory_save 改写、替代已有记忆的就地撤销（对话交付卡、右侧栏「这次新写入的」共用），数据是全部记忆视图的 modelChanges。
 * 改写：记忆卡下方一行开头写「已改写」，改的是全局记忆时（对话卡按改前那份判断）后接次文字「全局记忆，影响所有项目」，
 * 再后面「改前 / 改后」展开对照；替代：一行「替代了「旧名」」。两种都带「撤销修改」，
 * 按这次改动的 decisionId 发 undo，服务端按改前快照恢复（替代的是让旧记忆回到在用，替代它的那条不动）。撤销不删任何记忆，不用原位确认。
 * 之后又被改过（手改、模型再改、彻底删除）的不覆盖：视图标 changed、或撤销回 stale（命令往返的显式选项：不当失败显示），按钮换成「之后又改过，没法直接撤销」；
 * 视图标 deleted（在最近删除里）的按钮换成「在最近删除里，恢复后才能撤销」；
 * 改前快照过了保留期（视图里已不列、调用时刻超出保留窗口）换成「改前版本已过保留期，无法恢复」；撤销过的写「已撤销」。
 * 这里撤销的结果只顶到视图下一次变化为止，之后跟着视图走。
 */
import { useId, useState } from 'react'
import type { MemoryCard, ModelChange, ModelChangeState } from '../../../../src/gui/contract.ts'
import { CommandFeedback } from '../../../command/confirm.tsx'
import { hasOwnUndoText } from '../../../command/protocol.ts'
import { useCommandRunner } from '../../../command/useCommandRunner.ts'
import type { BorrowedSession } from '../../../gateway.ts'
import { useT } from '../../../i18n.tsx'
import { Button } from '../../../ui/Button.tsx'

/** expired：视图里已没有这次改动、且已过保留窗口（只有对话卡会遇到）。 */
type Shown = ModelChangeState | 'expired'

const UNDO = 'undo'

/** 撤不了时按钮位置写的说明。在最近删除里的不带主语：替代行里在最近删除里的是被替代的旧记忆，不是卡片上这条。 */
const NOTE_KEYS = {
  undone: 'chat.change.undone', changed: 'chat.change.changed', deleted: 'chat.change.deleted', expired: 'chat.change.expired',
} as const satisfies Record<Exclude<Shown, 'undoable'>, string>

/**
 * 一次改动的就地说明与撤销。change 为 'expired' 时只写过期说明（对话卡认不出自己那次改动、调用时刻已超出保留窗口）。
 * after：改写后的那份（对话卡取工具参数，右侧栏取全部记忆视图），改前 / 改后对照用；bySubject：右侧栏替代行写明是谁替代的；
 * count：过期的替代不知道旧记忆叫什么，按条数写；isGlobal：改写的是全局记忆，提醒这次改动所有项目都会带入。
 */
export function ModelChangeLine({ session, change, kind, after, bySubject, count = 1, isGlobal = false }: {
  session: BorrowedSession
  change: ModelChange | 'expired'
  /** change 为 'expired' 时这是哪一种改动。 */
  kind: ModelChange['kind']
  after?: MemoryCard | undefined
  bySubject?: string | undefined
  count?: number
  isGlobal?: boolean
}) {
  const t = useT()
  const runner = useCommandRunner(session)
  const diffId = useId()
  const [isOpen, setOpen] = useState(false)
  const [local, setLocal] = useState<ModelChangeState | undefined>(undefined)
  const viewState: Shown = change === 'expired' ? 'expired' : change.state
  // 视图一变就以视图为准
  const [seen, setSeen] = useState(viewState)
  if (seen !== viewState) {
    setSeen(viewState)
    setLocal(undefined)
    runner.cancel(UNDO)
  }
  const shown: Shown = local ?? viewState
  const undo = () => {
    if (change === 'expired') return
    runner.run(UNDO, { cmd: 'undo', decisionId: change.decisionId }, {
      onOk() { setLocal('undone') },
      onFailed(failure) {
        if (failure.code !== 'stale' || hasOwnUndoText(failure)) return false
        setLocal('changed')
        return true
      },
    })
  }
  const before = change === 'expired' ? undefined : change.before
  const status = shown === 'undoable'
    ? (
      <Button size="sm" unavailable={runner.unavailable(UNDO)} onClick={undo}>
        {t('chat.change.undo')}
      </Button>
    )
    : <span className="pm-change-note" role="status">{t(NOTE_KEYS[shown])}</span>
  const subject = before === undefined ? t(count === 1 ? 'chat.change.supersededOlder.one' : 'chat.change.supersededOlder', { count })
    : bySubject === undefined ? t('chat.change.superseded', { name: before.name }) : t('chat.change.supersededBy', { by: bySubject, name: before.name })
  return (
    <div className="pm-change" data-change={kind}>
      <div className="pm-change-head">
        {kind === 'rewrite'
          ? (
            <span className="pm-change-lead">
              <span className="pm-change-text">{t('chat.change.rewritten')}</span>
              {isGlobal ? <span className="pm-change-scope">{t('chat.change.rewrittenGlobal')}</span> : null}
              {before !== undefined && after !== undefined
                ? (
                  <button type="button" className="pm-link pm-link--muted pm-change-toggle" aria-expanded={isOpen} aria-controls={diffId} onClick={() => { setOpen(!isOpen) }}>
                    {t('chat.change.compare')}
                  </button>
                )
                : null}
            </span>
          )
          : <span className="pm-change-text">{subject}</span>}
        {status}
      </div>
      <CommandFeedback runner={runner} id={UNDO} />
      {kind === 'rewrite' && before !== undefined && after !== undefined
        ? (
          <dl className="pm-change-diff" id={diffId} hidden={!isOpen}>
            <dt>{t('chat.change.before')}</dt>
            <dd>{before.content}</dd>
            <dt>{t('chat.change.after')}</dt>
            <dd>{after.content}</dd>
          </dl>
        )
        : null}
    </div>
  )
}

/** 两处的行都窄：说明与按钮一行，按钮用列表行尾的小号；对照用正文色、保留换行。 */
export const modelChangeCss = `
.pm-change { display: flex; flex-direction: column; gap: 6px; padding-left: 14px; }
.pm-change-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; min-width: 0; }
.pm-change-lead { display: flex; align-items: center; gap: 10px; min-width: 0; }
.pm-change-text { min-width: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-change-scope { min-width: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-change-toggle { font-size: 12px; }
.pm-change-note { min-width: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-change-diff[hidden] { display: none; }
.pm-change-diff {
  display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 10px; margin: 0; padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 8px); background: var(--pm-bg-block); font-size: 12px; line-height: 1.5;
}
.pm-change-diff dt { color: var(--pm-text-2); }
.pm-change-diff dd { margin: 0; min-width: 0; color: var(--pm-text); white-space: pre-wrap; overflow-wrap: anywhere; }
`
