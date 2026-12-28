/**
 * 工作区的切换卡：工作区的文件夹以前留下过记忆，问要不要换用。卡上只有「切换」和右上角的「不再提醒」，都不用确认、没有撤销。
 * 只有一份候选时直接可以切换；有几份时不替用户选，选了才能点。
 */
import { useState } from 'react'
import type { ProjectSwitchItem } from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import { formatCalendarDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import { projectOf } from '../project-name.tsx'
import { Button } from '../ui/Button.tsx'
import { DismissButton } from '../ui/DismissButton.tsx'
import { PickedRow, PickList, type PickOption } from '../ui/PickList.tsx'
import { Card, ResultShell, titleOf, useCardAction, type Outcome } from './cards.tsx'

/** 「N 条记忆」。 */
export const memoryCountText = (n: number, t: Translate) => t(n === 1 ? 'checkup.status.count.one' : 'checkup.status.count', { n: formatNumber(n) })

function optionOf({ projectKey, memoryCount, updatedAt, latestNames: [first, second] }: ProjectSwitchItem['candidates'][number], now: number, t: Translate): PickOption {
  const { name, hint } = projectOf(projectKey, t)
  return {
    id: projectKey, name, hint, count: memoryCountText(memoryCount, t),
    lines: [
      t('pending.switch.updated', { date: formatCalendarDay(updatedAt, now, t) }),
      second === undefined ? t('pending.switch.latest.one', { first: first! }) : t('pending.switch.latest', { first: first!, second }),
    ],
  }
}

export function ProjectSwitchCard({ item, session, now, onDone, onRefused }: {
  item: ProjectSwitchItem
  session: BorrowedSession
  now: number
  onDone: (outcome: Outcome) => void
  onRefused: () => void
}) {
  const t = useT()
  const [picked, setPicked] = useState<string>()
  const action = useCardAction(session, {
    onOk: (_result, command) => { onDone(command.cmd === 'switch-project' ? { kind: 'switched', projectKey: command.projectKey } : { kind: 'dismissed' }) },
    onHandledElsewhere: onRefused,
  })
  const { workspaceId, candidates, memoryCount } = item
  const chosen = candidates.length === 1 ? candidates[0] : candidates.find(c => c.projectKey === picked)
  const options = candidates.map(c => optionOf(c, now, t))
  const title = titleOf(item, t, session)
  return (
    <Card
      title={title}
      aside={<DismissButton label={t('pending.dismiss')} unavailable={action.unavailable} onClick={() => { action.run({ cmd: 'dismiss-project-switch', workspaceId }) }} />}
      note={memoryCount === 0 ? undefined : t(memoryCount === 1 ? 'pending.switch.current.one' : 'pending.switch.current', { n: formatNumber(memoryCount) })}
    >
      {options.length === 1
        ? <PickedRow option={options[0]!} />
        : <PickList label={title} options={options} value={chosen?.projectKey} disabled={action.unavailable !== undefined} onChange={setPicked} />}
      <div className="pm-unified-actions">
        <Button
          variant="primary"
          unavailable={action.unavailable ?? (chosen === undefined ? t('pending.switch.pickFirst') : undefined)}
          onClick={() => { action.run({ cmd: 'switch-project', workspaceId, projectKey: chosen!.projectKey }) }}
        >
          {t('pending.switch.confirm')}
        </Button>
      </div>
      {action.feedback}
    </Card>
  )
}

/** 处理完的结果行。切换后原来那几条没有工作区在用了，写它们去哪了；原来没有记忆、或还有别的工作区在用时不写。 */
export function ProjectSwitchResult({ item, outcome, session }: { item: ProjectSwitchItem; outcome: Outcome; session: BorrowedSession }) {
  const t = useT()
  const { memoryCount: n, isShared } = item
  const isSwitched = outcome.kind === 'switched'
  return (
    <ResultShell
      title={titleOf(item, t, session)}
      result={t(isSwitched ? 'pending.switch.done' : 'pending.dismiss')}
      body={isSwitched && n > 0 && !isShared ? t(n === 1 ? 'pending.switch.doneBody.one' : 'pending.switch.doneBody', { n: formatNumber(n) }) : null}
      actions={null}
    />
  )
}
