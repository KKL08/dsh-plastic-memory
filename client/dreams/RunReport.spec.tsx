// 运行记录：每次运行的状态、采纳稿的单撤、还原到这次运行之前、上次还原没做完、上次撤回没做完、回看补记按会话的结果。
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { DREAMS_RESTORE_NOTE_MAX, RETENTION_MS, type DreamsRunReport, type MemoryCommand, type MemoryCommandResult, type PendingItem, type PendingView, type Scope } from '../../src/gui/contract.ts'
import { formatCalendarDay, formatDayTime, createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { changedMemoryCount } from './RunReport.tsx'
import { APP, BLOG, GLOBAL, NOW, checkups, draftItem, drillOf, overview, proposal, renderDreams, reportResult, reviewOf, run, scopeDreams, type Proposal } from './test-fixtures.tsx'
import { pendingView } from '../test-views.ts'

const block = () => screen.getByRole('region', { name: '运行记录' })
const runs = () => within(block()).getAllByRole('listitem').filter(li => li.classList.contains('pm-dreams-run-item'))
const head = (li: HTMLElement) => within(li).getAllByRole('button')[0]!

const names = { m1: '包管理', m2: '提交信息', m3: '旧说法', m4: '新说法', m5: '缩进' }
const change = (o: Partial<DreamsRunReport['changes'][number]> = {}): DreamsRunReport['changes'][number] => ({ op: 'op1', memoryId: 'm1', kind: 'edit', isUndoable: true, ...o })
/** 用户采纳过的推断补充（给「包管理」补内容）：运行记录里留单撤的一种行。 */
const adoptedProposal = (o: Partial<Proposal> = {}): Proposal => proposal({ state: 'adopted', isAdoptable: false, receiptOp: 'op1', ...o })
/** 只有一条采纳过的推断补充的运行。 */
const withAdopted = (o: Partial<Proposal> = {}, r: Partial<DreamsRunReport> = {}) => reportResult([run({ names, drill: drillOf({ proposals: [adoptedProposal(o)] }), ...r })])
const zhT = createTranslator(zh)

describe('列表的几种状态', () => {
  it('空：还没有运行记录', async () => {
    renderDreams()
    expect(await within(await screen.findByRole('region', { name: '运行记录' })).findByText('还没有运行记录。')).toBeInTheDocument()
  })

  it('账本读不出、命令失败：读不到，不写还没有', async () => {
    const { unmount } = renderDreams({ report: reportResult('unreadable') })
    expect(await screen.findByText('读不到运行记录。')).toBeInTheDocument()
    expect(screen.queryByText('还没有运行记录。')).toBeNull()
    unmount()
    renderDreams({ report: reportResult('failed') })
    expect(await screen.findByText('读不到运行记录。')).toBeInTheDocument()
  })

  it('部分读不到：列表上方说有几次读不出', async () => {
    renderDreams({ report: reportResult([run()], false) })
    expect(await screen.findByText('有几次运行的记录读不出，没有列出。')).toBeInTheDocument()
    expect(runs()).toHaveLength(1)
  })

  it('账本有条目读不出、读到的为空：只说有几次读不出，不写还没有', async () => {
    renderDreams({ report: reportResult([], false) })
    expect(await screen.findByText('有几次运行的记录读不出，没有列出。')).toBeInTheDocument()
    expect(screen.queryByText('还没有运行记录。')).toBeNull()
  })

  it('「全部」里没有一个范围开着但有记录：照列，上方说已关；有范围开着时不说（单个范围关着时梦境页只出开启卡，不列记录）', async () => {
    const off = { enabled: false, isOwn: false }
    const { unmount } = renderDreams({ scope: { kind: 'all' }, view: checkups({ dreams: overview({ defaultEnabled: false }), scopes: { global: scopeDreams(GLOBAL, off), '/w/app': scopeDreams(APP, off), '/w/blog': scopeDreams(BLOG, off) } }), report: reportResult([run()]) })
    expect(await screen.findByText('记忆梦境已关，下面是以前的记录。')).toBeInTheDocument()
    unmount()
    renderDreams({ scope: { kind: 'all' }, view: checkups({ dreams: overview({ defaultEnabled: false }), scopes: { '/w/app': scopeDreams(APP, { enabled: true, isOwn: true }) } }), report: reportResult([run()]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(screen.queryByText('记忆梦境已关，下面是以前的记录。')).toBeNull()
  })

  it('最近一次展开、其余收起；超过 5 次的收进「展开更早的」', async () => {
    renderDreams({ report: reportResult(Array.from({ length: 6 }, (_, i) => run({ entryId: `pd_${i}`, at: NOW - i * 86_400_000, changes: [change({ op: `op${i}` })], names }))) })
    await screen.findAllByText(/做完了/)
    expect(runs()).toHaveLength(5)
    expect(runs().map(li => head(li).getAttribute('aria-expanded'))).toEqual(['true', 'false', 'false', 'false', 'false'])
    fireEvent.click(within(block()).getByRole('button', { name: '展开更早的 1 次' }))
    expect(runs()).toHaveLength(6)
  })
})

describe('每次运行的状态', () => {
  const states: Array<[string, Partial<DreamsRunReport>, string]> = [
    ['做完了', {}, '做完了'],
    ['进行中', { state: 'running' }, '正在运行'],
    ['中途停下', { state: 'partial', stopReason: 'yielded' }, '中途停下：有会话开始了'],
    ['中途停下、原因不认识：带原文代码', { state: 'partial', stopReason: 'mystery' }, '中途停下：没做完（mystery）'],
    ['中途停下、带具体原因：停下的原因后面括上具体原因', { state: 'partial', stopReason: 'failed', stopCause: { step: 'edit', kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429' } }, '中途停下：出错（请求太频繁，被限流了）'],
    ['模型用不了、没有可用的模型', { state: 'partial', stopReason: 'model-unavailable', stopCause: { kind: 'no-model' } }, '中途停下：模型用不了（dsh 还没有可用的默认模型）'],
    ['读不出状态', { state: 'unknown' }, '读不出状态'],
    ['已还原：写还原的时刻', { state: 'restored', restoredAt: NOW - 600_000 }, `已还原 · ${formatDayTime(NOW - 600_000, NOW, zhT)}`],
  ]
  for (const [name, o, text] of states) {
    it(name, async () => {
      renderDreams({ report: reportResult([run({ ...o, changes: [change()], names })]) })
      await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent(text) })
    })
  }

  it('进行中：采纳稿那一行的撤销显示、不能点，悬停说运行结束后才能撤；没有还原入口', async () => {
    renderDreams({ report: withAdopted({}, { state: 'running' }) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(within(runs()[0]!).getByRole('button', { name: '撤销' })).toHaveAttribute('title', '运行结束后才能撤')
    expect(within(runs()[0]!).queryByRole('button', { name: '还原到这次运行之前' })).toBeNull()
  })

  it('已整批撤销（报告留着）：没有撤销按钮，稿那一段说不再采纳', async () => {
    renderDreams({ report: reportResult([run({ state: 'undone', undoneAt: NOW, review: reviewOf([draftItem({ isAdoptable: false })]) })]) })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已整批撤销') })
    expect(within(runs()[0]!).queryByRole('button', { name: /^撤销/ })).toBeNull()
    expect(runs()[0]).toHaveTextContent('这次运行已整批撤销，稿不再采纳。')
  })

  it('旧版本整批撤销没撤完的运行：不写已整批撤销，也不再写没撤完、不给撤销', async () => {
    renderDreams({ report: reportResult([run({ state: 'finished', undoneAt: NOW, isUndoIncomplete: true, changes: [change()], names })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(head(runs()[0]!)).not.toHaveTextContent('已整批撤销')
    expect(runs()[0]).not.toHaveTextContent('没有撤完')
    expect(within(runs()[0]!).queryByRole('button', { name: /撤销/ })).toBeNull()
  })

  it('英文界面：采纳稿单撤被依据挡住，依赖方只多一条时用单数，多条时用复数', async () => {
    const premise = (dependentCount: number): MemoryCommandResult => ({ ok: false, code: 'stale', detail: 'x', undoBlock: { op: 'op1', memoryId: 'm1', reason: 'premise', dependents: [{ id: 'm9', name: 'Deploy plan' }], dependentCount } })
    const cases: Array<[number, string]> = [[2, '"Deploy plan" and 1 other memory,'], [4, '"Deploy plan" and 3 other memories,']]
    for (const [n, text] of cases) {
      const { unmount } = renderDreams({ locale: 'en', report: withAdopted(), respond: c => c.cmd === 'undo' ? premise(n) : undefined })
      const region = await screen.findByRole('region', { name: 'Runs' })
      fireEvent.click(await within(region).findByRole('button', { name: 'Undo' }))
      expect(await within(region).findByRole('alert')).toHaveTextContent(text)
      unmount()
    }
  })




})

describe('逐项', () => {
  it('梦境自动整理的：chip、名称，没有撤销；概要行省掉为 0 的段', async () => {
    renderDreams({ report: reportResult([run({ changes: [change(), change({ op: 'op2', memoryId: 'm2', kind: 'link' }), change({ op: 'op3', memoryId: 'm5', kind: 'brand-new', group: 'g1' })], names })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(runs()[0]).toHaveTextContent('改了 3 条记忆')
    expect(runs()[0]).not.toHaveTextContent('份稿等你看')
    const item = (text: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!
    expect(item('包管理')).toHaveTextContent('已改写')
    expect(item('提交信息')).toHaveTextContent('已建关联')
    expect(item('缩进')).toHaveTextContent('已合并')
    expect(within(runs()[0]!).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('概要的「改了几条记忆」按记忆数：同一条记忆的几项改动只算一条', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [change(), change({ op: 'op2', kind: 'link' }), change({ op: 'op3', memoryId: 'm2' })] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改了 2 条记忆') })
  })

  it('合并组按组里每条回执的记忆数：两条并成一条算动了 2 条，概览卡的「整理了」同数', async () => {
    const merged = change({
      op: 'op1', ops: ['op1', 'op2'], memoryId: 'm1', group: 'g1',
      details: [{ memoryId: 'm1', kind: 'edit', fields: ['content'], after: {} }, { memoryId: 'm2', kind: 'forget', fields: [], after: {} }],
    })
    renderDreams({ report: reportResult([run({ names, changes: [merged] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改了 2 条记忆') })
    // 概览卡的「整理了 N 条」用同一个函数数
    expect(changedMemoryCount(run({ changes: [merged] }))).toBe(2)
  })

  it.each([
    ['zh', '2 处改动合在一起。'],
    ['en', '2 changes made together.'],
  ] as const)('合并组那一行只说几处改动合在一起，不提撤销（%s）', async (locale, sentence) => {
    const merged = change({ op: 'op1', ops: ['op1', 'op2'], memoryId: 'm1', group: 'g1' })
    const { unmount } = renderDreams({ locale, report: reportResult([run({ names, changes: [merged] })]) })
    const region = await screen.findByRole('region', { name: locale === 'zh' ? '运行记录' : 'Runs' })
    const item = await waitFor(() => within(region).getAllByRole('listitem').find(li => !li.classList.contains('pm-dreams-run-item') && li.textContent?.includes(sentence))!)
    expect(item).not.toHaveTextContent(/撤|undo/i)
    unmount()
  })

  it('自动整理的行：报告标着过了保留期、之后又改过、有成员已彻底删除，也不写撤不了的说明（没有撤销可说）', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [change({ isUndoable: false, blockReason: 'expired' }), change({ op: 'op2', memoryId: 'm2', isUndoable: false, blockReason: 'changed' }), change({ op: 'op3', memoryId: 'm5', group: 'g1', isUndoable: false, blockReason: 'member-deleted' })],
        results: [{ group: 'g1', op: 'op7', ops: ['op7'], isUndoable: false, blockReason: 'member-deleted', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3', reason: '新说法更晚', excerpts: [] }],
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('历史版本') })
    expect(within(runs()[0]!).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(runs()[0]).not.toHaveTextContent('撤不了')
    expect(runs()[0]).not.toHaveTextContent('这组不能撤销')
  })

  it('不认识的种类写已改动；名称找不到写一条已不在的记忆', async () => {
    renderDreams({ report: reportResult([run({ changes: [change({ memoryId: 'gone', kind: 'teleport' })], names })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('已改动「一条已不在的记忆」') })
  })



  it('采纳稿单撤不了（之后又改过）：原位写没撤；按钮以点下时的结果为准', async () => {
    const { commands } = renderDreams({ report: withAdopted(), respond: c => c.cmd === 'undo' ? { ok: false, code: 'stale', detail: 'x' } : undefined })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op1' })
    expect(await within(runs()[0]!).findByRole('alert')).toHaveTextContent('「包管理」之后又改过，撤销会冲掉之后的改动，没有撤。')
  })

  it('采纳稿单撤时那条在最近删除里、有成员已彻底删除、被当作依据、读不全：原位分别写明，不说之后又改过', async () => {
    const cases: Array<[MemoryCommandResult, string]> = [
      [{ ok: false, code: 'stale', detail: 'x', undoBlock: { op: 'op1', memoryId: 'm1', reason: 'deleted' } }, '「包管理」在最近删除里，恢复后才能撤销，没有撤。'],
      [{ ok: false, code: 'stale', detail: 'x', undoBlock: { op: 'op1', memoryId: 'm1', reason: 'member-deleted' } }, '其中一条记忆已经彻底删除，这组不能撤销。'],
      [{ ok: false, code: 'stale', detail: 'x', undoBlock: { op: 'op1', memoryId: 'm1', reason: 'premise', dependents: [{ id: 'm9', name: '依赖它的决定' }], dependentCount: 1 } },
        '「依赖它的决定」把「包管理」现在的内容当作依据，撤销会让依据对不上，没有撤。'],
      [{ ok: false, code: 'stale', detail: 'x', undoBlock: { op: 'op1', memoryId: 'm1', reason: 'premise', dependents: [{ id: 'm9', name: '依赖它的决定' }], dependentCount: 4 } },
        '「依赖它的决定」等 4 条记忆把「包管理」现在的内容当作依据，撤销会让依据对不上，没有撤。'],
      [{ ok: false, code: 'stale', detail: 'x', undoBlock: { op: 'op1', memoryId: 'm1', reason: 'unreadable', path: '/root/proj' } },
        '有记忆读不出（/root/proj），查不全哪些记忆把「包管理」当作依据，没有撤。把读不出的地方修好后再撤。'],
    ]
    for (const [result, text] of cases) {
      const { unmount } = renderDreams({ report: withAdopted(), respond: c => c.cmd === 'undo' ? result : undefined })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销' }))
      expect(await within(runs()[0]!).findByRole('alert')).toHaveTextContent(text)
      unmount()
    }
  })

  it('直接处理的矛盾：重要的带胶囊，写把旧的并为新的历史版本、理由和没填事实时间的说明，不写依据，没有撤销', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        results: [{
          group: 'g1', op: 'op7', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3', isImportant: true, reason: '新说法更晚',
          excerpts: [{ sessionId: 's1', seq: 3, speaker: 'user', text: '改成两个空格' }], olderBoundNote: '没填事实时间，出处显示最晚2026-09-01已经说过',
        }],
      })]),
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const item = within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes('历史版本'))!
    expect(item).toHaveTextContent('重要')
    expect(item).toHaveTextContent('把「旧说法」并为「新说法」的历史版本')
    expect(item).toHaveTextContent('新说法更晚')
    expect(item).not.toHaveTextContent('改成两个空格')
    expect(item).toHaveTextContent('没填事实时间，出处显示最晚2026-09-01已经说过')
    expect(within(item).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('整理主题写处数；不写存档会话数、读不到的出处，推断出的补充不在运行记录里列', async () => {
    renderDreams({
      report: reportResult([run({
        names, indexOps: 4,
        drill: {
          drills: 3, archivedSessionsRead: 2,
          unreadable: [{ memoryId: 'm1', sessionId: 's9', reason: 'session-gone' }, { memoryId: 'm2', sessionId: 's9', reason: 'weird' }],
          filled: [], proposals: [{ memoryId: 'm5', kind: 'inferred', content: '缩进用两个空格', excerpts: [] }],
        },
      })]),
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(runs()[0]).toHaveTextContent('整理了 4 处主题')
    expect(runs()[0]).not.toHaveTextContent('存档会话')
    expect(runs()[0]).not.toHaveTextContent('出处读不到')
    expect(runs()[0]).not.toHaveTextContent('会话没了')
    expect(runs()[0]).not.toHaveTextContent('缩进用两个空格')
    expect(within(runs()[0]!).queryByRole('button', { name: '采纳' })).toBeNull()
  })
})

describe('采纳稿撤不了的原因和主题整理', () => {
  it('之后又改过（报告预先算）：撤销按钮灰着，悬停说之后又改过，点了不发 undo', async () => {
    const { commands } = renderDreams({ report: withAdopted({ blockReason: 'changed' }) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const button = within(runs()[0]!).getByRole('button', { name: '撤销' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAttribute('title', '之后又改过，撤销会冲掉之后的改动')
    fireEvent.click(button)
    expect(commands().filter(c => c.cmd === 'undo')).toEqual([])
  })

  it('有一条在最近删除里（报告预先算）：撤销按钮灰着，悬停说恢复后才能撤', async () => {
    renderDreams({ report: withAdopted({ blockReason: 'deleted' }) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const button = within(runs()[0]!).getByRole('button', { name: '撤销' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAttribute('title', '这条记忆在最近删除里，恢复后才能撤销')
  })

  it('有成员已彻底删除：不给撤销，写明这组不能撤销', async () => {
    renderDreams({ report: withAdopted({ blockReason: 'member-deleted' }) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('其中一条记忆已经彻底删除，这组不能撤销。') })
    expect(within(runs()[0]!).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('旧版本整批撤销之后（已撤销）：有成员已彻底删除的那一行照旧标着，没有撤销按钮', async () => {
    renderDreams({ report: withAdopted({ blockReason: 'member-deleted' }, { state: 'undone', undoneAt: NOW }) })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已整批撤销') })
    expect(runs()[0]).toHaveTextContent('其中一条记忆已经彻底删除，这组不能撤销。')
    expect(within(runs()[0]!).queryByRole('button', { name: /^撤销/ })).toBeNull()
  })


  it('只做了主题整理的运行：写主题名，不再说主题整理不随撤销还原', async () => {
    renderDreams({ report: reportResult([run({ names, indexOps: 2, indexTopics: ['发版'] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('整理了主题：发版') })
    expect(runs()[0]).not.toHaveTextContent('不随撤销还原')
  })

  it('英文界面：几种说明都有对应说法', async () => {
    renderDreams({
      locale: 'en',
      report: reportResult([run({ names, drill: drillOf({ proposals: [adoptedProposal({ blockReason: 'member-deleted' }), adoptedProposal({ id: 'pd_run1:drill:2', memoryId: 'm2', receiptOp: 'op2', blockReason: 'changed' })] }) })]),
    })
    const region = await screen.findByRole('region', { name: 'Runs' })
    await waitFor(() => { expect(region).toHaveTextContent("One of these memories was permanently deleted, so this group can't be undone.") })
    expect(within(region).getByRole('button', { name: 'Undo' })).toHaveAttribute('title', 'Changed after this run; undoing would overwrite the later edits')
  })
})

describe('逐项的后果和改前改后', () => {
  it('写一句后果；展开后逐字段写改前、改后，不写依据', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [
          change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['summary'], before: { summary: '用 npm' }, after: { summary: '用 pnpm' } }], excerpts: [] }),
          change({ op: 'op2', memoryId: 'm2', kind: 'forget', details: [{ memoryId: 'm2', kind: 'forget', fields: [], after: {} }], excerpts: [{ sessionId: 's1', seq: 4, speaker: 'user', text: '这条不用了' }] }),
        ],
      })]),
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const item = (text: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!
    expect(item('包管理')).toHaveTextContent('改了摘要。')
    expect(item('提交信息')).toHaveTextContent('删掉了这条，可在最近删除找回。')
    const fold = within(item('包管理')).getByRole('button', { name: '看改前改后' })
    // 和本页其它可展开项一样带展开箭头（图标），展开状态写在 aria-expanded 上
    expect(fold).toHaveClass('pm-dreams-fold')
    expect(fold.querySelector('svg')).not.toBeNull()
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    expect(item('包管理')).not.toHaveTextContent('没有记录依据')
    expect(item('包管理')).toHaveTextContent('摘要改前：「用 npm」改后：「用 pnpm」')
    expect(within(item('提交信息')).queryByRole('button', { name: '看改前改后' })).toBeNull()
    expect(item('提交信息')).not.toHaveTextContent('这条不用了')
  })

  it('改前快照不在、改后之后又改过：分别写明', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['content'], after: {}, afterStates: { content: 'changed' } }], excerpts: [] })] })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '看改前改后' }))
    expect(runs()[0]).toHaveTextContent('正文改前：改前版本已不在改后：之后又改过')
  })

  it('清空了、本来没有写空；现在读不到这条写读不到；都不说之后又改过', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [change({
          details: [{
            memoryId: 'm1', kind: 'edit', fields: ['factTime', 'validTo', 'summary'],
            before: { factTime: '2025-01-01', summary: '用 npm' }, beforeStates: { validTo: 'empty' },
            after: { validTo: '1790000000000' }, afterStates: { factTime: 'empty', summary: 'unreadable' },
          }],
          excerpts: [],
        })],
      })]),
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(runs()[0]).toHaveTextContent('事实时间：「2025-01-01」 → 空')
    expect(runs()[0]).toHaveTextContent(`失效时间：空 → 「${formatCalendarDay(1790000000000, NOW, createTranslator(zh))}」`)
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '看改前改后' }))
    expect(runs()[0]).toHaveTextContent('摘要改前：「用 npm」改后：现在读不到这条记忆')
    expect(runs()[0]).not.toHaveTextContent('之后又改过')
    expect(runs()[0]).not.toHaveTextContent('改前版本已不在')
  })

  it('上一个发布版的进程（没有字段状态）：缺的改前改后写读不到，不猜成之后又改过', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['factTime'], before: {}, after: {} }], excerpts: [] })] })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(runs()[0]).toHaveTextContent('事实时间：读不到 → 读不到')
  })

  it('英文界面：空和读不到也有对应说法', async () => {
    renderDreams({
      locale: 'en',
      report: reportResult([run({ names, changes: [change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['factTime', 'summary'], before: { summary: 'npm' }, beforeStates: { factTime: 'empty' }, after: {}, afterStates: { factTime: 'empty', summary: 'unreadable' } }], excerpts: [] })] })]),
    })
    const run0 = await screen.findByRole('region', { name: 'Runs' })
    await waitFor(() => { expect(run0).toHaveTextContent('Fact time: empty → empty') })
    fireEvent.click(within(run0).getByRole('button', { name: 'See before and after' }))
    expect(run0).toHaveTextContent('SummaryBefore: "npm"After: can\'t read this memory now')
  })

  it('推断出的补充：运行记录里不列全文、理由和依据（稿在待处理里看）', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        drill: { drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [], proposals: [{ memoryId: 'm5', kind: 'inferred', content: '缩进用两个空格', reason: '对话里提过两次', excerpts: [{ sessionId: 's1', seq: 2, speaker: 'user', text: '还是两个空格吧' }] }] },
      })]),
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(runs()[0]).not.toHaveTextContent('缩进用两个空格')
    expect(runs()[0]).not.toHaveTextContent('对话里提过两次')
    expect(document.body).not.toHaveTextContent('还是两个空格吧')
  })
})

describe('采纳稿的撤销入口', () => {
  const item = (text: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!

  it('交给你的稿采纳过（离开再回来，已不在等你看的稿里）：运行记录里照样能单撤', async () => {
    const adopted = draftItem({ id: 'h1', draftState: 'adopted', receiptOp: 'op8', memoryId: 'm2', isAdoptable: false })
    const { commands } = renderDreams({ report: reportResult([run({ names, changes: [change({ op: 'op8', memoryId: 'm2', kind: 'create' })], review: reviewOf([adopted]) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('交给你：「提交信息用英文」') })
    fireEvent.click(within(item('交给你：「提交信息用英文」')).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op8' })
  })

  it('采纳过、改前快照过了保留期：不给撤销，写过期', async () => {
    const adopted = draftItem({ id: 'h1', draftState: 'adopted', receiptOp: 'op8', memoryId: 'm2', isAdoptable: false, blockReason: 'expired' })
    renderDreams({ report: reportResult([run({ names, changes: [change({ op: 'op8', memoryId: 'm2', kind: 'corroborate', isUndoable: false, blockReason: 'expired' })], review: reviewOf([adopted]) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('交给你：「提交信息用英文」') })
    expect(within(item('交给你：「提交信息用英文」')).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(item('交给你：「提交信息用英文」')).toHaveTextContent('改前版本已超过 14 天，撤不了')
  })

  it('直接补记的、矛盾处理组（梦境自动做的）：不给撤销，过了保留期也不写过期', async () => {
    const created = draftItem({ id: 'c', action: 'corroborated', receiptOp: 'op5', memoryId: 'm1', draft: undefined, draftState: undefined, isAdoptable: false, blockReason: 'expired' })
    renderDreams({
      report: reportResult([run({
        names, changes: [change({ op: 'op5', memoryId: 'm1', kind: 'corroborate', isUndoable: false, blockReason: 'expired' })],
        results: [{ group: 'g1', op: 'op7', ops: ['op7'], isUndoable: false, blockReason: 'expired', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3', reason: '新说法更晚', excerpts: [] }],
        review: reviewOf([created]),
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('历史版本') })
    expect(within(item('历史版本')).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(within(item('给「包管理」补上出处')).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(runs()[0]).not.toHaveTextContent('改前版本已超过')
  })

  it('只补回历史版本的运行（梦境自动补的）：逐项写补回了哪条，没有撤销，旧版本单撤过的也不挂已撤销', async () => {
    const filled = { memoryId: 'm1', kind: 'recovered', gap: 'fact-gap', opId: 'op_v', receiptOp: 'op_v', excerpts: [{ sessionId: 's1', seq: 3, speaker: 'user', text: '以前用的是 npm' }] }
    renderDreams({
      report: reportResult([run({ names, drill: { drills: 2, archivedSessionsRead: 0, unreadable: [], proposals: [], filled: [filled, { ...filled, memoryId: 'm2', opId: 'op_w', receiptOp: undefined, isUndone: true }] } })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('补回了「包管理」的一个历史版本') })
    expect(item('补回了「包管理」')).not.toHaveTextContent('以前用的是 npm')
    expect(runs()[0]).not.toHaveTextContent('这次没有改动')
    expect(item('补回了「提交信息」')).not.toHaveTextContent('已撤销')
    expect(within(runs()[0]!).queryByRole('button', { name: /撤销/ })).toBeNull()
  })

  it('只有自动补出处的运行：概要算上补出处，不写这次没有改动', async () => {
    const corroborated = draftItem({ id: 'k', action: 'corroborated', receiptOp: 'op6', memoryId: 'm1', draft: undefined, draftState: undefined, isAdoptable: false })
    renderDreams({ report: reportResult([run({ names, changes: [change({ op: 'op6', kind: 'corroborate' })], review: reviewOf([corroborated]) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改了 1 条记忆') })
    expect(runs()[0]).not.toHaveTextContent('这次没有改动')
  })

  it('采纳稿单撤要动别的项目：原位问一句，「继续处理」带上跨项目确认重发', async () => {
    const { commands } = renderDreams({
      report: withAdopted(),
      respond: c => c.cmd === 'undo' && c.allowCrossWorkspace !== true ? { ok: false, cmd: 'undo', code: 'cross-workspace', rejected: [{ id: 'm1', workspacePath: '/w/blog' }] } : undefined,
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销' }))
    fireEvent.click(await within(runs()[0]!).findByRole('button', { name: '继续处理' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op1', allowCrossWorkspace: true })
    await waitFor(() => { expect(item('补上了缺的内容')).toHaveTextContent('已撤销') })
  })

})

describe('还原到这次运行之前', () => {
  type Counts = NonNullable<Extract<MemoryCommandResult, { ok: true }>['dreamsRestore']>
  const counts = (o: Partial<Counts> = {}): Counts => ({ restored: 3, created: 2, changedAfter: 0, skipped: 0, skippedItems: [], ...o })
  const restorable = (o: Partial<DreamsRunReport> = {}) => run({ chain: 'pd_run1', isRestorable: true, names, changes: [change()], ...o })
  /** 预览和真的还原都回这份条数。 */
  const respondWith = (c: Counts) => (command: MemoryCommand): MemoryCommandResult | undefined =>
    command.cmd === 'restore-dreams-run' ? { ok: true, cmd: command.cmd, dreamsRestore: c } : undefined
  const TITLE = '还原到这次运行之前'
  const dialog = () => screen.getByRole('dialog', { name: TITLE })
  const entry = () => within(runs()[0]!).getByRole('button', { name: TITLE })

  it('入口只在这一串此刻能还原时出现，在展开后正文的末尾', async () => {
    const { unmount } = renderDreams({ report: reportResult([restorable()]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(runs()[0]!.querySelector('.pm-dreams-run-body')!.lastElementChild).toContainElement(entry())
    unmount()
    renderDreams({ report: reportResult([run({ chain: 'pd_run1', names, changes: [change()] })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(within(runs()[0]!).queryByRole('button', { name: TITLE })).toBeNull()
  })

  it('点入口先发预览拿条数；确认框写测试中、说明和条数，焦点在「取消」，「还原」是危险样式；取消什么都不再发', async () => {
    const { commands } = renderDreams({ report: reportResult([restorable()]), respond: respondWith(counts({ changedAfter: 1, skipped: 2 })) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    await screen.findByRole('dialog', { name: TITLE })
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'restore-dreams-run', scope: APP, chain: 'pd_run1', preview: true })
    expect(dialog()).toHaveTextContent('测试中')
    expect(dialog()).toHaveTextContent('还原是测试中的功能。还原前会留一份现在的样子，可以撤回。')
    expect(dialog()).toHaveTextContent('记忆梦境这次动过的 3 条记忆回到运行前，这次新建的 2 条移到最近删除。之后新存的记忆保留。其中 1 条在这之后又改过，也会回到运行前的样子。')
    expect(dialog()).toHaveTextContent('有 2 条不会还原（已彻底删除、换了位置、已被你删除，或找不到改动前的样子）。')
    expect(within(dialog()).getByRole('button', { name: '取消' })).toHaveFocus()
    expect(within(dialog()).getByRole('button', { name: '还原' })).toHaveClass('pm-btn--danger')
    fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(commands().filter(c => c.cmd === 'restore-dreams-run')).toHaveLength(1)
  })

  it('条数为 0 的半句省掉；之后又改过、不会还原的为 0 时不写（全局范围，只有默认选项）', async () => {
    const cases: Array<[Counts, string, string[]]> = [
      [counts({ created: 0 }), '记忆梦境这次动过的 3 条记忆回到运行前。之后新存的记忆保留。', ['最近删除', '又改过', '不会还原']],
      [counts({ restored: 0 }), '记忆梦境这次新建的 2 条记忆移到最近删除。之后新存的记忆保留。', ['回到运行前', '又改过', '不会还原']],
      [counts({ restored: 0, created: 0, skipped: 1 }), '这次运行没有要还原的记忆。有 1 条不会还原', ['最近删除', '又改过']],
      [counts({ restored: 0, created: 0, historyOnly: 1 }), '这次给 1 条记忆补回的历史版本会移除，这 1 条现在的内容不变。', ['没有要还原的记忆', '回到运行前', '最近删除']],
      [counts({ created: 0, changedAfter: 1, historyOnly: 2 }), '记忆梦境这次动过的 3 条记忆回到运行前。之后新存的记忆保留。其中 1 条在这之后又改过，也会回到运行前的样子。这次给 2 条记忆补回的历史版本会移除，这 2 条现在的内容不变。', []],
    ]
    for (const [c, text, absent] of cases) {
      const { unmount } = renderDreams({ scope: { kind: 'global' }, report: reportResult([restorable({ scope: GLOBAL })]), respond: respondWith(c) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      fireEvent.click(entry())
      const box = await screen.findByRole('dialog', { name: TITLE })
      expect(box).toHaveTextContent(text)
      for (const a of absent) expect(box).not.toHaveTextContent(a)
      unmount()
    }
  })

  it('英文界面：按单复数取句子，标签写 Beta（全局范围，只有默认选项）', async () => {
    const cases: Array<[Counts, string]> = [
      [counts({ restored: 1, created: 1, changedAfter: 1, skipped: 1 }), "The memory Brewing Dreams changed in this run goes back to how it was before the run, and the one it created moves to Recently deleted. Memories saved since then are kept. One of them was changed after the run; it also goes back to how it was before it.1 won't be restored (permanently deleted, moved elsewhere, deleted by you, or its earlier version is no longer available)."],
      [counts({ skipped: 2 }), "2 won't be restored (permanently deleted, moved elsewhere, deleted by you, or their earlier version is no longer available)."],
      [counts({ changedAfter: 2 }), 'The 3 memories Brewing Dreams changed in this run go back to how they were before the run, and the 2 it created move to Recently deleted. Memories saved since then are kept. 2 of them were changed after the run; they also go back to how they were before it.'],
      [counts({ restored: 1, created: 2 }), 'The memory Brewing Dreams changed in this run goes back to how it was before the run, and the 2 it created move to Recently deleted.'],
      [counts({ created: 1 }), 'The 3 memories Brewing Dreams changed in this run go back to how they were before the run, and the one it created moves to Recently deleted.'],
      [counts({ restored: 1, created: 0 }), 'The memory Brewing Dreams changed in this run goes back to how it was before the run. Memories saved since then are kept.'],
      [counts({ restored: 0, created: 1 }), 'The memory Brewing Dreams created in this run moves to Recently deleted. Memories saved since then are kept.'],
    ]
    for (const [c, text] of cases) {
      const { unmount } = renderDreams({ locale: 'en', scope: { kind: 'global' }, report: reportResult([restorable({ scope: GLOBAL })]), respond: respondWith(c) })
      fireEvent.click(await within(await screen.findByRole('region', { name: 'Runs' })).findByRole('button', { name: 'Restore to before this run' }))
      const box = await screen.findByRole('dialog', { name: 'Restore to before this run' })
      expect(box).toHaveTextContent('Beta')
      expect(box).toHaveTextContent(text)
      unmount()
    }
  })

  it('确认后发还原（运行所在的范围、串的 id），做成后重取：这一串写已还原和时刻、列出跳过的几条，入口没了', async () => {
    const at = NOW - 60_000
    let isRestored = false
    const { commands } = renderDreams({
      report: () => reportResult([isRestored ? run({ chain: 'pd_run1', state: 'restored', restoredAt: at, names, changes: [change()] }) : restorable()]),
      respond: (c) => {
        if (c.cmd !== 'restore-dreams-run') return undefined
        if (c.preview !== true) isRestored = true
        return { ok: true, cmd: c.cmd, dreamsRestore: counts({ skipped: 3, skippedItems: [{ memoryId: 'm2', reason: 'gone' }, { memoryId: 'm1', reason: 'no-snapshot' }, { memoryId: 'm9', reason: 'teleported' }] }) }
      },
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    fireEvent.click(within(await screen.findByRole('dialog', { name: TITLE })).getByRole('button', { name: '还原' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'restore-dreams-run', scope: APP, chain: 'pd_run1' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent(`已还原 · ${formatDayTime(at, NOW, zhT)}`) })
    expect(runs()[0]).toHaveTextContent('有 3 条没有还原：')
    expect(runs()[0]).toHaveTextContent('「提交信息」：已彻底删除')
    expect(runs()[0]).toHaveTextContent('「包管理」：找不到梦境改动前的样子')
    expect(runs()[0]).toHaveTextContent('「一条已不在的记忆」：其他原因（teleported）')
    expect(within(runs()[0]!).queryByRole('button', { name: TITLE })).toBeNull()
  })

  it('「全部」里：命令带这次运行所在的范围', async () => {
    const { commands } = renderDreams({ scope: { kind: 'all' }, report: reportResult([restorable({ scope: BLOG })]), respond: respondWith(counts()) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    await screen.findByRole('dialog', { name: TITLE })
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'restore-dreams-run', scope: BLOG, chain: 'pd_run1', preview: true })
  })

  it('正忙、此刻不能还原、读不全：原位写明，不开确认框；此刻不能还原时重取报告', async () => {
    const cases: Array<[MemoryCommandResult, string]> = [
      [{ ok: false, code: 'busy', detail: '/w/app 正在体检、整理或运行记忆梦境，做完再来' }, '这个范围正在体检、整理或运行记忆梦境，等它做完再试。'],
      [{ ok: false, code: 'stale', detail: '这次运行此刻不能还原' }, '这次运行现在不能还原了，运行记录已刷新。'],
      [{ ok: false, code: 'failed', detail: '有 1 个文件读不出。先修好读不出的文件再还原' }, '有 1 个文件读不出。先修好读不出的文件再还原'],
    ]
    for (const [answer, text] of cases) {
      const { unmount, commands } = renderDreams({ report: reportResult([restorable()]), respond: c => (c.cmd === 'restore-dreams-run' ? answer : undefined) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      const reports = commands().filter(c => c.cmd === 'dreams-report').length
      fireEvent.click(entry())
      expect(await within(runs()[0]!).findByRole('alert')).toHaveTextContent(text)
      expect(screen.queryByRole('dialog')).toBeNull()
      if (answer.ok === false && answer.code === 'stale') await waitFor(() => { expect(commands().filter(c => c.cmd === 'dreams-report').length).toBeGreaterThan(reports) })
      unmount()
    }
  })

  it('确认框里有「这次整理哪里不满意？（选填）」输入框：带示例和说明，焦点仍在「取消」；写了的意见随还原命令发出（去掉首尾空白），只写空白不带', async () => {
    const cases: Array<[string | undefined, string | undefined]> = [['  合并得太多，说的不是一回事的不要并\n', '合并得太多，说的不是一回事的不要并'], ['  \n', undefined], [undefined, undefined]]
    for (const [typed, sent] of cases) {
      const { unmount, commands } = renderDreams({ report: reportResult([restorable()]), respond: respondWith(counts()) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      fireEvent.click(entry())
      const box = await screen.findByRole('dialog', { name: TITLE })
      const note = within(box).getByRole('textbox', { name: '这次整理哪里不满意？（选填）' })
      expect(note).toHaveAttribute('placeholder', '例如：合并得太多，说的不是一回事的不要并')
      expect(box).toHaveTextContent('下次整理时会参考。不写的话，下次可能做出相同的整理。')
      expect(within(box).getByRole('button', { name: '取消' })).toHaveFocus()
      if (typed !== undefined) fireEvent.change(note, { target: { value: typed } })
      fireEvent.click(within(box).getByRole('button', { name: '还原' }))
      expect(commands().filter(c => c.cmd === 'restore-dreams-run' && c.preview !== true)).toEqual([
        { cmd: 'restore-dreams-run', scope: APP, chain: 'pd_run1', ...(sent !== undefined ? { note: sent } : {}) },
      ])
      unmount()
    }
  })

  it(`意见最多 ${DREAMS_RESTORE_NOTE_MAX} 字：多出的打不进去（按字数算，表情不拆开）`, async () => {
    renderDreams({ report: reportResult([restorable()]), respond: respondWith(counts()) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    const note = within(await screen.findByRole('dialog', { name: TITLE })).getByRole('textbox', { name: '这次整理哪里不满意？（选填）' })
    fireEvent.change(note, { target: { value: '😀'.repeat(DREAMS_RESTORE_NOTE_MAX + 3) } })
    expect([...(note as HTMLTextAreaElement).value]).toHaveLength(DREAMS_RESTORE_NOTE_MAX)
    expect((note as HTMLTextAreaElement).value).toBe('😀'.repeat(DREAMS_RESTORE_NOTE_MAX))
  })

  it('这次运行处理过矛盾：确认框加一句会重新出现在待处理里；没处理过不写', async () => {
    for (const [c, isShown] of [[counts({ findings: 2 }), true], [counts(), false]] as const) {
      const { unmount } = renderDreams({ report: reportResult([restorable()]), respond: respondWith(c) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      fireEvent.click(entry())
      const box = await screen.findByRole('dialog', { name: TITLE })
      if (isShown) expect(box).toHaveTextContent('这次运行处理掉的矛盾会重新出现在待处理里。')
      else expect(box).not.toHaveTextContent('矛盾')
      unmount()
    }
  })

  it('还原时写了意见的一串：正文开头写「还原时的说明：……」；没写的不出这一行', async () => {
    const note = '合并得太多，说的不是一回事的不要并'
    const { unmount } = renderDreams({ report: reportResult([run({ chain: 'pd_run1', state: 'restored', restoredAt: NOW - 60_000, restoreNote: note, names, changes: [change()] })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const body = runs()[0]!.querySelector('.pm-dreams-run-body')!
    expect(body.firstElementChild).toHaveTextContent(`还原时的说明：${note}`)
    unmount()
    renderDreams({ report: reportResult([run({ chain: 'pd_run1', state: 'restored', restoredAt: NOW - 60_000, names, changes: [change()] })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(runs()[0]).not.toHaveTextContent('还原时的说明')
  })

  it('一串里有几次运行：还原时的说明在合成的那一项上写一次', async () => {
    const note = '合并得太多'
    const at = NOW - 60_000
    renderDreams({
      report: reportResult([
        run({ entryId: 'pd_run2', chain: 'pd_run1', at: NOW - 1_000, state: 'restored', restoredAt: at, restoreNote: note, names, changes: [change({ op: 'op2' })] }),
        run({ entryId: 'pd_run1', chain: 'pd_run1', at: NOW - 2_000, state: 'restored', restoredAt: at, restoreNote: note, names, changes: [change()] }),
      ]),
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(runs()[0]!.textContent!.split('还原时的说明').length - 1).toBe(1)
    expect(runs()[0]).toHaveTextContent(`还原时的说明：${note}`)
  })

  it('英文界面：输入框、示例、说明、矛盾那一句和运行记录里的说明', async () => {
    const { unmount } = renderDreams({ locale: 'en', report: reportResult([restorable()]), respond: respondWith(counts({ findings: 1 })) })
    fireEvent.click(await within(await screen.findByRole('region', { name: 'Runs' })).findByRole('button', { name: 'Restore to before this run' }))
    const box = await screen.findByRole('dialog', { name: 'Restore to before this run' })
    const note = within(box).getByRole('textbox', { name: 'What was wrong with this tidy-up? (optional)' })
    expect(note).toHaveAttribute('placeholder', "For example: it merged too much — don't merge memories that are about different things")
    expect(box).toHaveTextContent("The next tidy-up will take this into account. If you leave it blank, the next one may make the same changes.")
    expect(box).toHaveTextContent('Contradictions this run resolved will show up in To do again.')
    unmount()
    renderDreams({ locale: 'en', report: reportResult([run({ chain: 'pd_run1', state: 'restored', restoredAt: NOW - 60_000, restoreNote: 'Too much merging', names, changes: [change()] })]) })
    expect(await screen.findByRole('region', { name: 'Runs' })).toHaveTextContent('Restore note: Too much merging')
  })

  it('已还原的一串：不写稿等你看，没有入口；采纳稿那一行仍能单撤（采纳不在还原清单里）', async () => {
    const { commands } = renderDreams({ report: withAdopted({}, { state: 'restored', restoredAt: NOW - 60_000, chain: 'pd_run1', review: reviewOf([draftItem()]) }) })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已还原') })
    expect(runs()[0]).not.toHaveTextContent('份稿等你看')
    expect(within(runs()[0]!).queryByRole('button', { name: TITLE })).toBeNull()
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op1' })
  })
})

describe('完整还原和撤回这次还原', () => {
  type Counts = NonNullable<Extract<MemoryCommandResult, { ok: true }>['dreamsRestore']>
  type UndoCounts = NonNullable<Extract<MemoryCommandResult, { ok: true }>['dreamsRestoreUndo']>
  const counts = (o: Partial<Counts> = {}): Counts => ({ restored: 3, created: 2, changedAfter: 0, skipped: 0, skippedItems: [], ...o })
  const restorable = (o: Partial<DreamsRunReport> = {}) => run({ chain: 'pd_run1', isRestorable: true, names, changes: [change()], ...o })
  const TITLE = '还原到这次运行之前'
  const entry = () => within(runs()[0]!).getByRole('button', { name: TITLE })
  /** 预览按选项回一份条数（带 full 回完整还原的），真的还原回所选的那份。 */
  const respondBoth = (keep: Counts, full: Counts | undefined) => (c: MemoryCommand): MemoryCommandResult | undefined => {
    if (c.cmd !== 'restore-dreams-run') return undefined
    if (c.preview === true) return c.option === 'full' ? { ok: true, cmd: c.cmd, dreamsRestoreFull: full! } : { ok: true, cmd: c.cmd, dreamsRestore: keep }
    return { ok: true, cmd: c.cmd, dreamsRestore: c.option === 'full' ? full! : keep }
  }
  const restoredRun = (o: Partial<DreamsRunReport> = {}) => run({ chain: 'pd_run1', state: 'restored', restoredAt: NOW - 60_000, names, changes: [change()], ...o })
  const withUndo = (runs: DreamsRunReport[], undos: Array<{ scope: Scope; chain: string; restoredAt: number; isSuperseded?: true }>): MemoryCommandResult => ({
    ok: true, cmd: 'dreams-report', dreamsReport: { status: 'ready', isComplete: true, runs, retentionMs: RETENTION_MS, restoreUndos: undos },
  })
  const UNDO = '撤回这次还原'

  it('项目范围：两个选项各有标题和说明，默认选中「保留之后新存的记忆」；选中完整还原时才预览它的条数，确认后命令带 option: full', async () => {
    const { commands } = renderDreams({ report: reportResult([restorable()]), respond: respondBoth(counts({ changedAfter: 1 }), counts({ restored: 4, created: 3, skipped: 1 })) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    const box = await screen.findByRole('dialog', { name: TITLE })
    const options = within(box).getAllByRole('radio')
    expect(options).toHaveLength(2)
    expect(within(box).getByRole('radio', { name: '保留之后新存的记忆' })).toBeChecked()
    expect(within(box).getByRole('radio', { name: '保留之后新存的记忆' })).toHaveAccessibleDescription('记忆梦境这次动过的 3 条记忆回到运行前，这次新建的 2 条移到最近删除。之后新存的记忆保留。其中 1 条在这之后又改过，也会回到运行前的样子。')
    // 选中之前不算完整还原的条数，说明不带条数
    expect(within(box).getByRole('radio', { name: '完整还原' })).toHaveAccessibleDescription('这个项目的记忆整个回到运行前。之后新存的移到最近删除，之后改过的回到当时的样子。')
    expect(commands().filter(c => c.cmd === 'restore-dreams-run')).toEqual([{ cmd: 'restore-dreams-run', scope: APP, chain: 'pd_run1', preview: true }])
    expect(within(box).getByRole('button', { name: '取消' })).toHaveFocus()
    // 跳过的条数按选中的选项算
    expect(box).not.toHaveTextContent('不会还原')
    fireEvent.click(within(box).getByRole('radio', { name: '完整还原' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'restore-dreams-run', scope: APP, chain: 'pd_run1', preview: true, option: 'full' })
    await waitFor(() => { expect(within(box).getByRole('radio', { name: '完整还原' })).toHaveAccessibleDescription('这个项目的记忆整个回到运行前。之后新存的 3 条移到最近删除，之后改过的 4 条回到当时的样子。') })
    expect(box).toHaveTextContent('有 1 条不会还原')
    // 已经算过的，再选一次不再取
    fireEvent.click(within(box).getByRole('radio', { name: '保留之后新存的记忆' }))
    fireEvent.click(within(box).getByRole('radio', { name: '完整还原' }))
    expect(commands().filter(c => c.cmd === 'restore-dreams-run' && c.option === 'full')).toHaveLength(1)
    fireEvent.click(within(box).getByRole('button', { name: '还原' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'restore-dreams-run', scope: APP, chain: 'pd_run1', option: 'full' })
  })

  it('完整还原的条数还在算：写正在算，「还原」不可用；算出来之后能还原', async () => {
    let answer: ((r: MemoryCommandResult) => void) | undefined
    const { commands } = renderDreams({
      report: reportResult([restorable()]),
      respond: (c) => {
        if (c.cmd !== 'restore-dreams-run') return undefined
        if (c.preview === true && c.option === 'full') return new Promise<MemoryCommandResult>((resolve) => { answer = resolve })
        return respondBoth(counts(), counts({ restored: 4 }))(c)
      },
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    const box = await screen.findByRole('dialog', { name: TITLE })
    fireEvent.click(within(box).getByRole('radio', { name: '完整还原' }))
    expect(within(box).getByRole('status')).toHaveTextContent('正在算完整还原要动的条数…')
    expect(within(box).getByRole('button', { name: '还原' })).toHaveAttribute('title', '正在算完整还原要动的条数…')
    fireEvent.click(within(box).getByRole('button', { name: '还原' }))
    expect(commands().filter(c => c.cmd === 'restore-dreams-run' && c.preview !== true)).toEqual([])
    answer!({ ok: true, cmd: 'restore-dreams-run', dreamsRestoreFull: counts({ restored: 4 }) })
    await waitFor(() => { expect(within(box).queryByRole('status')).toBeNull() })
    fireEvent.click(within(box).getByRole('button', { name: '还原' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'restore-dreams-run', scope: APP, chain: 'pd_run1', option: 'full' })
  })

  it('算完整还原的条数没做成：确认框里写没算出、稍后再试，「还原」仍不可用、悬停说明同一句', async () => {
    renderDreams({
      report: reportResult([restorable()]),
      respond: (c) => {
        if (c.cmd !== 'restore-dreams-run') return undefined
        if (c.preview === true && c.option === 'full') return { ok: false, code: 'failed', detail: '读不出运行前包' }
        return respondBoth(counts(), counts())(c)
      },
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    const box = await screen.findByRole('dialog', { name: TITLE })
    fireEvent.click(within(box).getByRole('radio', { name: '完整还原' }))
    expect(await within(box).findByRole('alert')).toHaveTextContent('没算出完整还原要动的条数，稍后再试。')
    expect(within(box).queryByRole('status')).toBeNull()
    expect(box).not.toHaveTextContent('正在算')
    expect(within(box).getByRole('button', { name: '还原' })).toHaveAttribute('aria-disabled', 'true')
    expect(within(box).getByRole('button', { name: '还原' })).toHaveAttribute('title', '没算出完整还原要动的条数，稍后再试。')
  })

  it('算着完整还原的条数时取消、马上重开：上一次的结果不挂到新开的框上，新框选中完整还原时重新算', async () => {
    const answers: Array<(r: MemoryCommandResult) => void> = []
    const { commands } = renderDreams({
      report: reportResult([restorable()]),
      respond: (c) => {
        if (c.cmd !== 'restore-dreams-run') return undefined
        if (c.preview === true && c.option === 'full') return new Promise<MemoryCommandResult>((resolve) => { answers.push(resolve) })
        return respondBoth(counts(), counts())(c)
      },
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    const first = await screen.findByRole('dialog', { name: TITLE })
    fireEvent.click(within(first).getByRole('radio', { name: '完整还原' }))
    fireEvent.click(within(first).getByRole('button', { name: '取消' }))
    fireEvent.click(entry())
    const box = await screen.findByRole('dialog', { name: TITLE })
    answers[0]!({ ok: true, cmd: 'restore-dreams-run', dreamsRestoreFull: counts({ restored: 9, created: 9 }) })
    fireEvent.click(within(box).getByRole('radio', { name: '完整还原' }))
    expect(commands().filter(c => c.cmd === 'restore-dreams-run' && c.option === 'full')).toHaveLength(2)
    await waitFor(() => { expect(within(box).getByRole('status')).toHaveTextContent('正在算完整还原要动的条数…') })
    expect(box).not.toHaveTextContent('9 条')
    answers[1]!({ ok: true, cmd: 'restore-dreams-run', dreamsRestoreFull: counts({ restored: 4, created: 3 }) })
    await waitFor(() => { expect(within(box).getByRole('radio', { name: '完整还原' })).toHaveAccessibleDescription('这个项目的记忆整个回到运行前。之后新存的 3 条移到最近删除，之后改过的 4 条回到当时的样子。') })
  })

  it('默认选项确认：命令不带 option', async () => {
    const { commands } = renderDreams({ report: reportResult([restorable()]), respond: respondBoth(counts(), counts()) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    fireEvent.click(within(await screen.findByRole('dialog', { name: TITLE })).getByRole('button', { name: '还原' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'restore-dreams-run', scope: APP, chain: 'pd_run1' })
  })

  it('全局范围：只有「保留之后新存的记忆」一个选项，不给单选', async () => {
    renderDreams({ scope: { kind: 'global' }, report: reportResult([restorable({ scope: GLOBAL })]), respond: respondBoth(counts(), undefined) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    const box = await screen.findByRole('dialog', { name: TITLE })
    expect(within(box).queryAllByRole('radio')).toHaveLength(0)
    expect(box).toHaveTextContent('保留之后新存的记忆')
    expect(box).not.toHaveTextContent('完整还原')
  })

  it('还原更早的一串：写之后几次一并还原；只还原最新一串时不写', async () => {
    for (const [later, text] of [[2, '之后的 2 次运行也会一并还原。'], [0, undefined]] as const) {
      const { unmount } = renderDreams({ report: reportResult([restorable()]), respond: respondBoth(counts(later > 0 ? { laterRuns: later } : {}), counts()) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      fireEvent.click(entry())
      const box = await screen.findByRole('dialog', { name: TITLE })
      if (text === undefined) expect(box).not.toHaveTextContent('一并还原')
      else expect(box).toHaveTextContent(text)
      unmount()
    }
  })

  it('完整还原为 0 的半句省掉', async () => {
    const cases: Array<[Counts, string, string[]]> = [
      [counts({ restored: 0, created: 2 }), '这个项目的记忆整个回到运行前。之后新存的 2 条移到最近删除。', ['改过的']],
      [counts({ restored: 2, created: 0 }), '这个项目的记忆整个回到运行前。之后改过的 2 条回到当时的样子。', ['最近删除']],
      [counts({ restored: 0, created: 0 }), '这个项目的记忆和运行前一样，没有要还原的。', ['最近删除', '改过的']],
    ]
    for (const [full, text, absent] of cases) {
      const { unmount } = renderDreams({ report: reportResult([restorable()]), respond: respondBoth(counts(), full) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      fireEvent.click(entry())
      const radio = within(await screen.findByRole('dialog', { name: TITLE })).getByRole('radio', { name: '完整还原' })
      fireEvent.click(radio)
      await waitFor(() => { expect(radio).toHaveAccessibleDescription(text) })
      for (const a of absent) expect(radio).not.toHaveAccessibleDescription(new RegExp(a))
      unmount()
    }
  })

  it('英文界面：两个选项的标题和说明按单复数取句子，之后几次一并还原', async () => {
    renderDreams({ locale: 'en', report: reportResult([restorable()]), respond: respondBoth(counts({ laterRuns: 1 }), counts({ restored: 1, created: 1 })) })
    fireEvent.click(await within(await screen.findByRole('region', { name: 'Runs' })).findByRole('button', { name: 'Restore to before this run' }))
    const box = await screen.findByRole('dialog', { name: 'Restore to before this run' })
    expect(within(box).getByRole('radio', { name: 'Keep memories saved since then' })).toBeChecked()
    expect(within(box).getByRole('radio', { name: 'Full restore' })).toHaveAccessibleDescription("All of this project's memories go back to how they were before the run. Memories saved since then move to Recently deleted, and ones changed since then go back to how they were.")
    fireEvent.click(within(box).getByRole('radio', { name: 'Full restore' }))
    await waitFor(() => { expect(within(box).getByRole('radio', { name: 'Full restore' })).toHaveAccessibleDescription("All of this project's memories go back to how they were before the run. The one saved since then moves to Recently deleted, and the one changed since then goes back to how it was.") })
    expect(box).toHaveTextContent('The later run is restored along with it.')
  })

  it('已还原的一串：末尾有「撤回这次还原」；点了先发预览，确认框写还原动过几条、之后又改过几条，焦点在「取消」；确认发撤回（带着报告里这次还原的时刻）、做成后重取，「已还原」和按钮没了', async () => {
    let isUndone = false
    const undoCounts: UndoCounts = { restored: 4, changedAfter: 1 }
    const { commands } = renderDreams({
      report: () => (isUndone ? reportResult([run({ chain: 'pd_run1', names, changes: [change()] })]) : withUndo([restoredRun()], [{ scope: APP, chain: 'pd_run1', restoredAt: NOW - 60_000 }])),
      respond: (c) => {
        if (c.cmd !== 'undo-dreams-restore') return undefined
        if (c.preview !== true) isUndone = true
        return { ok: true, cmd: c.cmd, dreamsRestoreUndo: undoCounts }
      },
    })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已还原') })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: UNDO }))
    const box = await screen.findByRole('dialog', { name: UNDO })
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'undo-dreams-restore', scope: APP, preview: true })
    expect(box).toHaveTextContent('测试中')
    expect(box).toHaveTextContent('这次还原动过的 4 条记忆回到还原之前的样子。还原之后新存的记忆不受影响。其中 1 条在还原之后又改过，这些改动也会撤回。')
    expect(within(box).getByRole('button', { name: '取消' })).toHaveFocus()
    expect(within(box).getByRole('button', { name: '撤回' })).toHaveClass('pm-btn--danger')
    fireEvent.click(within(box).getByRole('button', { name: '撤回' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'undo-dreams-restore', scope: APP, restoredAt: NOW - 60_000 })
    await waitFor(() => { expect(head(runs()[0]!)).not.toHaveTextContent('已还原') })
    expect(within(runs()[0]!).queryByRole('button', { name: UNDO })).toBeNull()
  })

  it('还原和撤回执行中：确认框关上，入口旁写正在还原、正在撤回，入口不可用；做完这一句没了', async () => {
    const answers: Array<(r: MemoryCommandResult) => void> = []
    const pending = () => new Promise<MemoryCommandResult>((resolve) => { answers.push(resolve) })
    renderDreams({
      report: reportResult([restorable()]),
      respond: (c) => {
        if (c.cmd !== 'restore-dreams-run') return undefined
        return c.preview === true ? respondBoth(counts(), counts())(c) : pending()
      },
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(entry())
    fireEvent.click(within(await screen.findByRole('dialog', { name: TITLE })).getByRole('button', { name: '还原' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(runs()[0]!).getByRole('status')).toHaveTextContent('正在还原…')
    expect(entry()).toHaveAttribute('aria-disabled', 'true')
    answers[0]!({ ok: true, cmd: 'restore-dreams-run', dreamsRestore: counts() })
    await waitFor(() => { expect(within(runs()[0]!).queryByRole('status')).toBeNull() })
  })

  it.each([
    [{ restored: 0, changedAfter: 0, historyOnly: 1 }, '还原时从 1 条记忆移除的历史版本会放回来，这 1 条现在的内容不变。', false],
    [{ restored: 2, changedAfter: 0, historyOnly: 1 }, '还原时从 1 条记忆移除的历史版本会放回来，这 1 条现在的内容不变。', true],
  ])('撤回的确认框写清只放回历史版本的几条：%o', async (dreamsRestoreUndo, text, hasChanged) => {
    renderDreams({
      report: withUndo([restoredRun()], [{ scope: APP, chain: 'pd_run1', restoredAt: NOW - 60_000 }]),
      respond: c => (c.cmd === 'undo-dreams-restore' ? { ok: true, cmd: c.cmd, dreamsRestoreUndo } : undefined),
    })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已还原') })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: UNDO }))
    const box = await screen.findByRole('dialog', { name: UNDO })
    expect(box).toHaveTextContent(text)
    expect(box.textContent.includes('条记忆回到还原之前的样子')).toBe(hasChanged)
  })

  it('撤回执行中：确认框关上，入口旁写正在撤回，入口不可用', async () => {
    renderDreams({
      report: withUndo([restoredRun()], [{ scope: APP, chain: 'pd_run1', restoredAt: NOW - 60_000 }]),
      respond: (c) => {
        if (c.cmd !== 'undo-dreams-restore') return undefined
        return c.preview === true ? { ok: true, cmd: c.cmd, dreamsRestoreUndo: { restored: 1, changedAfter: 0 } } : new Promise<MemoryCommandResult>(() => {})
      },
    })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已还原') })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: UNDO }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: UNDO })).getByRole('button', { name: '撤回' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(runs()[0]!).getByRole('status')).toHaveTextContent('正在撤回…')
    expect(within(runs()[0]!).getByRole('button', { name: UNDO })).toHaveAttribute('aria-disabled', 'true')
  })

  it('还原之后梦境又运行过：不给按钮，写一句说明', async () => {
    renderDreams({ report: withUndo([restoredRun()], [{ scope: APP, chain: 'pd_run1', restoredAt: NOW - 60_000, isSuperseded: true }]) })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已还原') })
    expect(within(runs()[0]!).queryByRole('button', { name: UNDO })).toBeNull()
    expect(runs()[0]).toHaveTextContent('还原之后记忆梦境又运行过，这次还原不能再撤回。')
  })

  it('所选那一串已不在运行记录里：单独一块写什么时候还原的，按钮照样能撤回', async () => {
    const at = NOW - 3_600_000
    const { commands } = renderDreams({
      report: withUndo([run({ names, changes: [change()] })], [{ scope: APP, chain: 'pd_gone', restoredAt: at }]),
      respond: c => (c.cmd === 'undo-dreams-restore' ? { ok: true, cmd: c.cmd, dreamsRestoreUndo: { restored: 1, changedAfter: 0 } } : undefined),
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const group = within(block()).getByRole('group', { name: `${formatDayTime(at, NOW, zhT)} 还原过一次运行` })
    fireEvent.click(within(group).getByRole('button', { name: UNDO }))
    const box = await screen.findByRole('dialog', { name: UNDO })
    expect(box).toHaveTextContent('这次还原动过的 1 条记忆回到还原之前的样子。还原之后新存的记忆不受影响。')
    expect(box).not.toHaveTextContent('又改过')
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'undo-dreams-restore', scope: APP, preview: true })
  })

  it('撤回此刻不能做了：原位写明并重取报告，不开确认框', async () => {
    const { commands } = renderDreams({
      report: withUndo([restoredRun()], [{ scope: APP, chain: 'pd_run1', restoredAt: NOW - 60_000 }]),
      respond: c => (c.cmd === 'undo-dreams-restore' ? { ok: false, code: 'stale', detail: '没有能撤回的还原' } : undefined),
    })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已还原') })
    const reports = commands().filter(c => c.cmd === 'dreams-report').length
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: UNDO }))
    expect(await within(runs()[0]!).findByRole('alert')).toHaveTextContent('这次还原现在不能撤回了，运行记录已刷新。')
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => { expect(commands().filter(c => c.cmd === 'dreams-report').length).toBeGreaterThan(reports) })
  })

  it('英文界面的撤回', async () => {
    renderDreams({
      locale: 'en',
      report: withUndo([restoredRun()], [{ scope: APP, chain: 'pd_run1', restoredAt: NOW - 60_000 }]),
      respond: c => (c.cmd === 'undo-dreams-restore' ? { ok: true, cmd: c.cmd, dreamsRestoreUndo: { restored: 1, changedAfter: 1 } } : undefined),
    })
    fireEvent.click(await within(await screen.findByRole('region', { name: 'Runs' })).findByRole('button', { name: 'Undo this restore' }))
    const box = await screen.findByRole('dialog', { name: 'Undo this restore' })
    expect(box).toHaveTextContent("The memory this restore changed goes back to how it was before it. Memories saved since the restore aren't affected. One of them was changed after the restore; that change is undone too.")
    expect(within(box).getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })
})

describe('上次还原没做完', () => {
  const STARTED = NOW - 3_600_000
  const interrupted = (scopes: Scope[]): MemoryCommandResult => ({
    ok: true, cmd: 'dreams-report',
    dreamsReport: { status: 'ready', isComplete: true, runs: [run({ names, changes: [change()] })], retentionMs: RETENTION_MS, interruptedRestores: scopes.map(scope => ({ scope, startedAt: STARTED })) },
  })
  const box = () => within(block()).getByRole('group', { name: '上次还原没做完' })

  it('排在运行列表上面：琥珀圆点、写什么时候开始的、两个同样式的按钮', async () => {
    renderDreams({ report: interrupted([APP]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(box()).toHaveTextContent(`${formatDayTime(STARTED, NOW, zhT)} 开始的还原中途停下了。处理之前，记忆梦境不会运行。`)
    expect(box().compareDocumentPosition(runs()[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const buttons = within(box()).getAllByRole('button')
    expect(buttons.map(b => b.textContent)).toEqual(['继续还原', '回到还原前'])
    expect(buttons[0]!.className).toBe(buttons[1]!.className)
    expect(box().querySelector('[data-pm-marker="pending"]')).not.toBeNull()
  })

  for (const [label, choice] of [['继续还原', 'continue'], ['回到还原前', 'rollback']] as const) {
    it(`「${label}」发 resume-dreams-restore（${choice}），做成后重取报告，这一块没了`, async () => {
      let isDone = false
      const { commands } = renderDreams({
        report: () => (isDone ? reportResult([run({ names, changes: [change()] })]) : interrupted([APP])),
        respond: (c) => { if (c.cmd === 'resume-dreams-restore') { isDone = true; return { ok: true, cmd: c.cmd } } return undefined },
      })
      fireEvent.click(within(await within(await screen.findByRole('region', { name: '运行记录' })).findByRole('group', { name: '上次还原没做完' })).getByRole('button', { name: label }))
      expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'resume-dreams-restore', scope: APP, choice })
      await waitFor(() => { expect(within(block()).queryByRole('group', { name: '上次还原没做完' })).toBeNull() })
    })
  }

  for (const [label, text] of [['继续还原', '正在还原…'], ['回到还原前', '正在回到还原前…']] as const) {
    it(`「${label}」执行中：这一块写「${text}」，两个按钮都不可用`, async () => {
      renderDreams({ report: interrupted([APP]), respond: c => (c.cmd === 'resume-dreams-restore' ? new Promise<MemoryCommandResult>(() => {}) : undefined) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      fireEvent.click(within(box()).getByRole('button', { name: label }))
      expect(within(box()).getByRole('status')).toHaveTextContent(text)
      expect(within(box()).getAllByRole('button').map(b => b.getAttribute('aria-disabled'))).toEqual(['true', 'true'])
    })
  }

  it('那次还原已经处理过：写明并重取报告；正忙时写明', async () => {
    const cases: Array<[MemoryCommandResult, string]> = [
      [{ ok: false, code: 'stale', detail: '没有做到一半的还原' }, '这次还原已经处理过了。'],
      [{ ok: false, code: 'busy', detail: '/w/app 正在体检、整理或运行记忆梦境，做完再来' }, '这个范围正在体检、整理或运行记忆梦境，等它做完再试。'],
    ]
    for (const [answer, text] of cases) {
      const { unmount, commands } = renderDreams({ report: interrupted([APP]), respond: c => (c.cmd === 'resume-dreams-restore' ? answer : undefined) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      const reports = commands().filter(c => c.cmd === 'dreams-report').length
      fireEvent.click(within(box()).getByRole('button', { name: '继续还原' }))
      expect(await within(box()).findByRole('alert')).toHaveTextContent(text)
      if (answer.ok === false && answer.code === 'stale') await waitFor(() => { expect(commands().filter(c => c.cmd === 'dreams-report').length).toBeGreaterThan(reports) })
      unmount()
    }
  })

  it('有做到一半的还原的范围：这个范围的运行不出还原入口，别的范围照旧', async () => {
    const restorable = (scope: Scope, entryId: string) => run({ entryId, chain: entryId, scope, isRestorable: true, names, changes: [change()] })
    renderDreams({
      scope: { kind: 'all' },
      report: { ok: true, cmd: 'dreams-report', dreamsReport: { status: 'ready', isComplete: true, retentionMs: RETENTION_MS, runs: [restorable(APP, 'pd_a'), { ...restorable(BLOG, 'pd_b'), at: NOW - 7_200_000 }], interruptedRestores: [{ scope: APP, startedAt: STARTED }] } },
    })
    await waitFor(() => { expect(runs()).toHaveLength(2) })
    expect(within(runs()[0]!).queryByRole('button', { name: '还原到这次运行之前' })).toBeNull()
    fireEvent.click(within(runs()[1]!).getByRole('button', { name: /^.*做完了/ }))
    expect(within(runs()[1]!).getByRole('button', { name: '还原到这次运行之前' })).toBeInTheDocument()
  })

  it('「全部」里每个范围一块，写是哪个范围，按钮带那个范围发', async () => {
    const { commands } = renderDreams({ scope: { kind: 'all' }, report: interrupted([GLOBAL, BLOG]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const boxes = within(block()).getAllByRole('group', { name: /^上次还原没做完/ })
    expect(boxes).toHaveLength(2)
    expect(boxes[0]).toHaveTextContent('全局')
    expect(boxes[1]).toHaveTextContent('blog')
    fireEvent.click(within(boxes[1]!).getByRole('button', { name: '回到还原前' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'resume-dreams-restore', scope: BLOG, choice: 'rollback' })
  })

  it('英文界面', async () => {
    renderDreams({ locale: 'en', report: interrupted([APP]) })
    const group = await within(await screen.findByRole('region', { name: 'Runs' })).findByRole('group', { name: "The last restore didn't finish" })
    expect(group).toHaveTextContent(`The restore started ${formatDayTime(STARTED, NOW, createTranslator(en))} stopped partway. Brewing Dreams won't run until you choose one of these.`)
    expect(within(group).getAllByRole('button').map(b => b.textContent)).toEqual(['Continue restoring', 'Go back to before the restore'])
  })
})

describe('还原、回到还原前、撤回正在做', () => {
  const runningReport = (running: Array<{ scope: Scope; doing: 'restore' | 'rollback' | 'undo' }>, runs = [run({ chain: 'pd_run1', isRestorable: true, names, changes: [change()] })]): MemoryCommandResult => ({
    ok: true, cmd: 'dreams-report', dreamsReport: { status: 'ready', isComplete: true, runs, retentionMs: RETENTION_MS, runningRestores: running },
  })

  for (const [doing, text] of [['restore', '正在还原…'], ['rollback', '正在回到还原前…'], ['undo', '正在撤回…']] as const) {
    it(`在做「${doing}」：运行列表上面写「${text}」，没有中断块和按钮，这个范围的运行不出还原入口`, async () => {
      renderDreams({ report: runningReport([{ scope: APP, doing }]) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      const status = within(block()).getAllByRole('status').find(el => el.textContent === text)
      expect(status).toBeDefined()
      expect(status!.compareDocumentPosition(runs()[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(within(block()).queryByRole('group', { name: /没做完/ })).toBeNull()
      expect(within(runs()[0]!).queryByRole('button', { name: '还原到这次运行之前' })).toBeNull()
    })
  }

  it('「全部」里写是哪个范围；英文界面', async () => {
    const { unmount } = renderDreams({ scope: { kind: 'all' }, report: runningReport([{ scope: BLOG, doing: 'undo' }]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(within(block()).getAllByRole('status').find(el => el.textContent?.startsWith('正在撤回…'))).toHaveTextContent('blog')
    unmount()
    renderDreams({ locale: 'en', report: runningReport([{ scope: APP, doing: 'rollback' }, { scope: GLOBAL, doing: 'undo' }]) })
    const region = await screen.findByRole('region', { name: 'Runs' })
    await waitFor(() => { expect(within(region).getAllByRole('status').map(el => el.textContent)).toEqual(expect.arrayContaining(['Going back to before the restore…', 'Undoing the restore…'])) })
  })
})

describe('上次撤回没做完', () => {
  const STARTED = NOW - 3_600_000
  const undoing = (scopes: Scope[]): MemoryCommandResult => ({
    ok: true, cmd: 'dreams-report',
    dreamsReport: { status: 'ready', isComplete: true, runs: [run({ names, changes: [change()] })], retentionMs: RETENTION_MS, interruptedUndos: scopes.map(scope => ({ scope, startedAt: STARTED })) },
  })
  const box = () => within(block()).getByRole('group', { name: '上次撤回没做完' })

  it('排在运行列表上面：琥珀圆点、写撤回什么时候开始的、只有「继续撤回」', async () => {
    renderDreams({ report: undoing([APP]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(box()).toHaveTextContent(`${formatDayTime(STARTED, NOW, zhT)} 开始的撤回中途停下了。处理之前，记忆梦境不会运行。`)
    expect(box().compareDocumentPosition(runs()[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(box()).getAllByRole('button').map(b => b.textContent)).toEqual(['继续撤回'])
    expect(box().querySelector('[data-pm-marker="pending"]')).not.toBeNull()
  })

  it('「继续撤回」发 undo-dreams-restore，做成后重取报告，这一块没了', async () => {
    let isDone = false
    const { commands } = renderDreams({
      report: () => (isDone ? reportResult([run({ names, changes: [change()] })]) : undoing([APP])),
      respond: (c) => { if (c.cmd === 'undo-dreams-restore') { isDone = true; return { ok: true, cmd: c.cmd, dreamsRestoreUndo: { restored: 1, changedAfter: 0 } } } return undefined },
    })
    fireEvent.click(within(await within(await screen.findByRole('region', { name: '运行记录' })).findByRole('group', { name: '上次撤回没做完' })).getByRole('button', { name: '继续撤回' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'undo-dreams-restore', scope: APP })
    await waitFor(() => { expect(within(block()).queryByRole('group', { name: '上次撤回没做完' })).toBeNull() })
  })

  it('「继续撤回」执行中：这一块写正在撤回，按钮不可用', async () => {
    renderDreams({ report: undoing([APP]), respond: c => (c.cmd === 'undo-dreams-restore' ? new Promise<MemoryCommandResult>(() => {}) : undefined) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(box()).getByRole('button', { name: '继续撤回' }))
    expect(within(box()).getByRole('status')).toHaveTextContent('正在撤回…')
    expect(within(box()).getByRole('button', { name: '继续撤回' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('那次撤回已经处理过：写明并重取报告', async () => {
    const { commands } = renderDreams({ report: undoing([APP]), respond: c => (c.cmd === 'undo-dreams-restore' ? { ok: false, code: 'stale', detail: '没有能撤回的还原' } : undefined) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const reports = commands().filter(c => c.cmd === 'dreams-report').length
    fireEvent.click(within(box()).getByRole('button', { name: '继续撤回' }))
    expect(await within(box()).findByRole('alert')).toHaveTextContent('这次撤回已经处理过了。')
    await waitFor(() => { expect(commands().filter(c => c.cmd === 'dreams-report').length).toBeGreaterThan(reports) })
  })

  it('有做到一半的撤回的范围：这个范围的运行不出还原入口', async () => {
    renderDreams({
      report: { ok: true, cmd: 'dreams-report', dreamsReport: { status: 'ready', isComplete: true, retentionMs: RETENTION_MS, runs: [run({ entryId: 'pd_a', chain: 'pd_a', scope: APP, isRestorable: true, names, changes: [change()] })], interruptedUndos: [{ scope: APP, startedAt: STARTED }] } },
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    // 第一条运行默认展开，入口在展开后的正文末尾
    expect(runs()[0]!.querySelector('.pm-dreams-run-body')).not.toBeNull()
    expect(within(runs()[0]!).queryByRole('button', { name: '还原到这次运行之前' })).toBeNull()
  })

  it('「全部」里写是哪个范围，按钮带那个范围发', async () => {
    const { commands } = renderDreams({ scope: { kind: 'all' }, report: undoing([GLOBAL, BLOG]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const boxes = within(block()).getAllByRole('group', { name: /^上次撤回没做完/ })
    expect(boxes.map(b => b.textContent?.includes(b === boxes[0] ? '全局' : 'blog'))).toEqual([true, true])
    fireEvent.click(within(boxes[1]!).getByRole('button', { name: '继续撤回' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'undo-dreams-restore', scope: BLOG })
  })

  it('英文界面', async () => {
    renderDreams({ locale: 'en', report: undoing([APP]) })
    const group = await within(await screen.findByRole('region', { name: 'Runs' })).findByRole('group', { name: "The last undo didn't finish" })
    expect(group).toHaveTextContent(`The undo started ${formatDayTime(STARTED, NOW, createTranslator(en))} stopped partway. Brewing Dreams won't run until you continue it.`)
    expect(within(group).getAllByRole('button').map(b => b.textContent)).toEqual(['Continue undoing'])
  })
})

describe('回看补记', () => {
  it('记忆梦境页签里不再列稿（稿在待处理里处理）：只有运行记录里写有几份稿等你看', async () => {
    renderDreams({ report: reportResult([run({ review: reviewOf([draftItem()]), drill: drillOf({ proposals: [proposal()] }) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('有 2 份稿等你看') })
    expect(screen.queryByRole('heading', { name: '等你看的稿' })).toBeNull()
    expect(screen.queryByRole('button', { name: '采纳' })).toBeNull()
    expect(document.querySelector('.pm-dreams-draft')).toBeNull()
  })

  it('交给你的稿还开着：概要写有稿等你看；「看了哪些对话」里那一行只有名称，不留空的状态行', async () => {
    renderDreams({ report: reportResult([run({ review: reviewOf([draftItem()]) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('有 1 份稿等你看') })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '看了哪些对话' }))
    const row = within(screen.getByRole('region', { name: '运行记录' })).getAllByRole('listitem').find(li => li.textContent?.includes('交给你：「提交信息用英文」'))!
    expect([...row.querySelectorAll('p')].filter(p => p.textContent === '')).toEqual([])
  })

  const session = (state: string, reason?: string, extra: Record<string, unknown> = {}) => ({ sessionId: 's1', title: '重构 runner', state, ...(reason !== undefined ? { reason } : {}), ...extra })
  const rows: Array<[ReturnType<typeof session>, string]> = [
    [session('reviewed', undefined, { throughSeq: 214 }), '读到第 214 条，补记 1 条、补出处 0 条、交给你 1 份'],
    [session('no-new-messages'), '没有新消息'],
    [session('incomplete', 'log-unreadable'), '对话记录读不出，这次没读'],
    [session('incomplete', 'seq-gap'), '对话记录不完整，这次没读'],
    [session('incomplete', 'mark-mismatch'), '对话记录和上次读到的位置对不上，这次没读'],
    [session('invalid', 'entry-invalid'), '这个会话的回看记录坏了，停止回看它'],
    [session('stopped', 'archived'), '会话已存档，这次停下'],
    [session('stopped', 'no-review'), '标了不回看，这次停下'],
    [session('stopped', 'stopped'), '有会话开始了，先停下'],
    [session('stopped', 'review-off'), '回看补记关了或读不到开关，先停下'],
    [session('stopped', 'review-unknown'), '回看补记关了或读不到开关，先停下'],
    [session('stopped', 'archive-unknown'), '没读完（stopped · archive-unknown）'],
    [session('failed'), '模型的回复读不出，这一段下次重读'],
    [session('weird', 'odd'), '没读完（weird · odd）'],
  ]
  for (const [s, text] of rows) {
    it(`会话结果 ${s.state}${s.reason !== undefined ? ` + ${s.reason}` : ''}`, async () => {
      const items = s.state === 'reviewed' ? [draftItem({ id: 'c', action: 'created', receiptOp: 'op5', memoryId: 'm2', draft: undefined, draftState: undefined, isAdoptable: false }), draftItem()] : []
      renderDreams({ report: reportResult([run({ names, changes: s.state === 'reviewed' ? [change({ op: 'op5', memoryId: 'm2', kind: 'create' })] : [], review: { sessions: [s], items } })]) })
      fireEvent.click(await within(block()).findByRole('button', { name: '看了哪些对话' }))
      expect(runs()[0]).toHaveTextContent('会话「重构 runner」')
      expect(runs()[0]).toHaveTextContent(text)
    })
  }

  it('补记写到的那条在全局、名字读不到：不借项目里同 id 那条的名字', async () => {
    const corroborated = draftItem({ id: 'k', action: 'corroborated', receiptOp: 'op6', memoryId: 'mem_same', scope: GLOBAL, draft: undefined, draftState: undefined, isAdoptable: false })
    renderDreams({ report: reportResult([run({ names: { ...names, mem_same: '项目同名副本' }, review: reviewOf([corroborated]) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('给「全局里一条名字读不到的记忆」补上出处') })
    expect(runs()[0]).not.toHaveTextContent('项目同名副本')
  })

  it('不认识的处理方式、稿状态：写通用说明带原文代码；稿状态读不懂的照列稿正文', async () => {
    const items = [
      draftItem({ id: 'x', action: 'teleported', draft: undefined, draftState: undefined, isAdoptable: false }),
      draftItem({ id: 'y', draftState: 'mystery', isAdoptable: false }),
    ]
    renderDreams({ report: reportResult([run({ names, review: reviewOf(items) })]) })
    fireEvent.click(await within(block()).findByRole('button', { name: '看了哪些对话' }))
    expect(runs()[0]).toHaveTextContent('处理了一条（teleported）')
    const row = within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes('交给你'))!
    expect(row).toHaveTextContent('读不懂这份稿的状态（mystery）')
    expect(row).toHaveTextContent('用户要求提交信息一律用英文写。')
  })

  it('采纳过、忽略过的稿在运行记录里照列稿正文', async () => {
    const items = [draftItem({ id: 'h1', draftState: 'dismissed', isAdoptable: false })]
    renderDreams({ report: reportResult([run({ names, review: reviewOf(items) })]) })
    fireEvent.click(await within(block()).findByRole('button', { name: '看了哪些对话' }))
    expect(runs()[0]).toHaveTextContent('已忽略')
    expect(runs()[0]).toHaveTextContent('用户要求提交信息一律用英文写。')
  })

  it('没标题的会话写未命名会话加 id 前 8 位；不认识的代码用等宽字', async () => {
    renderDreams({ report: reportResult([run({ review: { sessions: [{ sessionId: 'abcdef1234567', state: 'weird' }], items: [] } })]) })
    fireEvent.click(await within(block()).findByRole('button', { name: '看了哪些对话' }))
    expect(runs()[0]).toHaveTextContent('会话「未命名会话 abcdef12」')
    expect(runs()[0]!.querySelector('code')).toHaveTextContent('weird')
  })

  it('步骤级读不到：小段上方写这次一个会话都没读', async () => {
    renderDreams({ report: reportResult([run({ review: { unavailable: { reason: 'archive-unknown' }, sessions: [], items: [] } })]) })
    fireEvent.click(await within(block()).findByRole('button', { name: '看了哪些对话' }))
    expect(runs()[0]).toHaveTextContent('读不到哪些会话已存档，这次一个会话都没读。')
  })

  it('每条的写法：补记写下的不能单撤、旧版本撤过的不挂已撤销，采纳后又撤的写不能再采纳、忽略的写已忽略；不写「已证实」', async () => {
    const items = [
      draftItem({ id: 'c', action: 'created', receiptOp: 'op5', memoryId: 'm2', draft: undefined, draftState: undefined, isAdoptable: false }),
      draftItem({ id: 'k', action: 'corroborated', receiptOp: 'op6', memoryId: 'm1', draft: undefined, draftState: undefined, isAdoptable: false, isUndone: true }),
      draftItem({ id: 'a', action: 'already-anchored', memoryId: 'm5', draft: undefined, draftState: undefined, isAdoptable: false }),
      draftItem({ id: 's', action: 'skipped', reason: 'too-short', draft: undefined, draftState: undefined, isAdoptable: false }),
      draftItem({ id: 'h1', draftState: 'adopted', receiptOp: 'op8', memoryId: 'm9', isUndone: true, isAdoptable: false }),
      draftItem({ id: 'h2', draftState: 'dismissed', isAdoptable: false, draft: { ...draftItem().draft!, name: '另一份稿' } }),
    ]
    renderDreams({ report: reportResult([run({ names, changes: [change({ op: 'op5', memoryId: 'm2', kind: 'create' })], review: reviewOf(items) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('已补记「提交信息」') })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '看了哪些对话' }))
    const item = (text: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!
    expect(item('给「包管理」补上出处')).not.toHaveTextContent('已撤销')
    expect(item('「缩进」已有这段出处')).toBeDefined()
    expect(item('跳过：其他原因（too-short）。')).toBeDefined()
    expect(item('交给你：「提交信息用英文」')).toHaveTextContent('采纳后又撤销了，这份稿不能再采纳。')
    expect(item('交给你：「另一份稿」')).toHaveTextContent('已忽略')
    expect(runs()[0]).not.toHaveTextContent('已证实')
    expect(within(item('已补记「提交信息」')).queryByRole('button', { name: '撤销' })).toBeNull()
  })
})


it('事实时间说明按完整句显示，不再套一层说明', async () => {
  const note = '没填事实时间，出处显示最晚2025-03-01已经说过'
  renderDreams({ report: reportResult([run({ names, results: [{
    group: 'g1', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3',
    reason: '新说法更晚', excerpts: [], olderBoundNote: note,
  }] })]) })
  expect(await screen.findAllByText(note, { exact: true })).toHaveLength(1)
})

describe('出处上限的说明', () => {
  const bounded = (patch: Partial<DreamsRunReport['results'][number]>) => reportResult([run({ names, results: [{
    group: 'g1', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3', reason: '新说法更晚', excerpts: [], ...patch,
  }] })])

  it('报告给时刻：按界面语言写成一句，不显示服务端存的整句', async () => {
    renderDreams({ report: bounded({ olderBoundAt: new Date(2026, 1, 18, 9, 0).getTime(), olderBoundNote: '没填事实时间，出处显示最晚2026-02-18已经说过' }) })
    expect(await screen.findByText('旧的那条没填事实时间，出处显示它最晚 2 月 18 日已经说过。')).toBeInTheDocument()
    expect(screen.queryByText('没填事实时间，出处显示最晚2026-02-18已经说过')).toBeNull()
  })

  it('报告给时刻：英文界面写英文', async () => {
    renderDreams({ locale: 'en', report: bounded({ olderBoundAt: new Date(2025, 2, 1, 9, 0).getTime(), olderBoundNote: '没填事实时间，出处显示最晚2025-03-01已经说过' }) })
    expect(await screen.findByText(/^The older memory has no fact time\. Its source shows it was said by .*2025 at the latest\.$/)).toBeInTheDocument()
    expect(screen.queryByText(/没填事实时间/)).toBeNull()
  })
})

describe('按记忆列的改动清单', () => {
  const row = (text: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!
  const tagsChange = (before: string | undefined, after: string) => change({
    details: [{ memoryId: 'm1', kind: 'edit', fields: ['tags'], ...(before !== undefined ? { before: { tags: before } } : {}), after: { tags: after } }],
  })

  it('只改了标签：写加了哪些、去掉了哪些，徽标写已改标签，不显示 JSON 数组', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [tagsChange('["a","b"]', '["b","c","d"]')] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('加了标签：c、d') })
    expect(row('包管理')).toHaveTextContent('去掉了标签：a')
    expect(row('包管理')).toHaveTextContent('已改标签')
    expect(row('包管理')).not.toHaveTextContent('已改写')
    expect(runs()[0]).not.toHaveTextContent('["')
    expect(within(row('包管理')).queryByRole('button', { name: '看改前改后' })).toBeNull()
  })

  it('标签值不是合法的 JSON 数组：那一侧退回显示原字符串，另一侧照常按标签写，不报错', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [tagsChange('坏的', '["a"]')] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('标签：「坏的」 → 「a」') })
  })

  it('时间类字段、召回档位直接写在行里；名称、摘要、正文的改前改后收在「看改前改后」里，默认收起', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [change({
          details: [{ memoryId: 'm1', kind: 'edit', fields: ['summary', 'validTo'], before: { summary: '用 npm', validTo: String(new Date(2026, 0, 1).getTime()) }, after: { summary: '用 pnpm', validTo: String(new Date(2026, 5, 1).getTime()) } }],
        })],
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('失效时间：「1 月 1 日」 → 「6 月 1 日」') })
    expect(row('包管理')).toHaveTextContent('改了摘要。')
    expect(row('包管理')).toHaveTextContent('已改写')
    const fold = within(row('包管理')).getByRole('button', { name: '看改前改后' })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(row('包管理')).not.toHaveTextContent('用 npm')
    fireEvent.click(fold)
    expect(row('包管理')).toHaveTextContent('改前：「用 npm」')
    expect(row('包管理')).toHaveTextContent('改后：「用 pnpm」')
  })

  it('调有效期、调召回档位：只写改前改后一句；档位写界面上的名字，不写内部取值', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [
          change({ kind: 'set-recall', details: [{ memoryId: 'm1', kind: 'set-recall', fields: ['recall'], before: { recall: 'search' }, after: { recall: 'core' } }] }),
          change({ op: 'op2', memoryId: 'm2', kind: 'set-validity', details: [{ memoryId: 'm2', kind: 'set-validity', fields: ['validTo'], before: {}, beforeStates: { validTo: 'empty' }, after: { validTo: String(new Date(2027, 5, 30).getTime()) } }] }),
          change({ op: 'op3', memoryId: 'm5', kind: 'set-recall', details: [{ memoryId: 'm5', kind: 'set-recall', fields: ['recall'], before: { recall: 'unlisted' }, after: { recall: 'mystery' } }] }),
        ],
      })]),
    })
    await waitFor(() => { expect(row('包管理')).toHaveTextContent('召回档位：「摘要」 → 「全文」') })
    expect(row('包管理')).not.toHaveTextContent('调了召回档位。')
    expect(row('提交信息')).toHaveTextContent('失效时间：空 → 「2027 年 6 月 30 日」')
    expect(row('提交信息')).not.toHaveTextContent('调了有效期。')
    expect(row('缩进')).toHaveTextContent('召回档位：「不列入」 → 「mystery」')
  })

  it('时间类字段值过长：截断加省略号', async () => {
    const long = 'x'.repeat(200)
    renderDreams({ report: reportResult([run({ names, changes: [change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['factTime'], before: { factTime: long }, after: { factTime: '2026' } }] })] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('…」 → 「2026」') })
    expect(runs()[0]).not.toHaveTextContent(long)
  })

  it('不再出现依据引文、分组标题、存档会话数、读不到的出处和内部词', async () => {
    const quote = (text: string) => [{ sessionId: 's1', seq: 3, speaker: 'user', text }]
    renderDreams({
      report: reportResult([run({
        names,
        changes: [change({ excerpts: quote('引文一'), details: [{ memoryId: 'm1', kind: 'edit', fields: ['summary'], before: { summary: 'a' }, after: { summary: 'b' } }] })],
        results: [{ group: 'g1', op: 'op7', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3', reason: '新说法更晚', excerpts: quote('引文二') }],
        drill: drillOf({
          archivedSessionsRead: 2, unreadable: [{ memoryId: 'm2', sessionId: 's9', reason: 'session-gone' }],
          filled: [{ memoryId: 'm5', kind: 'recovered', opId: 'op_v', receiptOp: 'op_v', excerpts: quote('引文三') }],
          proposals: [proposal({ excerpts: quote('引文四') })],
        }),
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('补回了「缩进」的一个历史版本') })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '看改前改后' }))
    for (const text of ['引文一', '引文二', '引文三', '引文四', '没有记录依据', '存档会话', '出处读不到', '会话没了', '下钻', '回执', '补写稿', '直接做了的', '直接处理的矛盾', '依据和改前改后']) {
      expect(runs()[0]).not.toHaveTextContent(text)
    }
    expect(runs()[0]!.querySelector('.pm-dreams-evidence')).toBeNull()
    expect(runs()[0]!.querySelector('h3')).toBeNull()
  })

  it('处理矛盾进同一份清单：写把哪条并为哪条的历史版本和一行理由，没有撤销', async () => {
    renderDreams({
      report: reportResult([run({ names, changes: [change()], results: [{ group: 'g1', op: 'op7', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3', reason: '新说法更晚', excerpts: [] }] })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('把「旧说法」并为「新说法」的历史版本') })
    const list = within(runs()[0]!).getByRole('list', { name: '改了哪些记忆' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    expect(row('历史版本')).toHaveTextContent('新说法更晚')
    expect(within(row('历史版本')).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('补上缺的内容并进清单：一行一句、没有撤销；同一回执的改动不再重复列，改前改后收在这一行的折叠里', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [change({ op: 'op_r', details: [{ memoryId: 'm1', kind: 'edit', fields: ['content'], before: { content: '用 pnpm。' }, after: { content: '用 pnpm，锁文件要提交。' } }] })],
        drill: drillOf({ filled: [{ memoryId: 'm1', kind: 'refine', opId: 'op_f', receiptOp: 'op_r', excerpts: [] }] }),
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('给「包管理」补上了缺的内容') })
    const list = within(runs()[0]!).getByRole('list', { name: '改了哪些记忆' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    fireEvent.click(within(row('补上了缺的内容')).getByRole('button', { name: '看改前改后' }))
    expect(row('补上了缺的内容')).toHaveTextContent('改后：「用 pnpm，锁文件要提交。」')
    expect(within(row('补上了缺的内容')).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('采纳过的推断补充：进清单、能撤；还没定的不在报告里列全文', async () => {
    const { commands } = renderDreams({
      report: reportResult([run({
        names,
        changes: [change({ op: 'pd_run1:drill:1' })],
        drill: drillOf({ proposals: [proposal({ state: 'adopted', isAdoptable: false, receiptOp: 'pd_run1:drill:1' }), proposal({ id: 'pd_run1:drill:2', memoryId: 'm2', content: '还没定的全文' })] }),
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('给「包管理」补上了缺的内容') })
    expect(runs()[0]).not.toHaveTextContent('还没定的全文')
    fireEvent.click(within(row('补上了缺的内容')).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'pd_run1:drill:1' })
  })

  it('概要一行：改了几条记忆、整理了几个主题、几份稿等你看', async () => {
    renderDreams({
      report: reportResult([run({
        names, changes: [change(), change({ op: 'op2', memoryId: 'm2', kind: 'create' }), change({ op: 'op3', memoryId: 'm5', kind: 'forget' })],
        indexOps: 3, indexTopics: ['部署', '测试'],
        review: reviewOf([draftItem()]), drill: drillOf({ proposals: [proposal()] }),
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改了 3 条记忆 · 整理了 2 个主题 · 2 份稿等你看') })
  })

  it('主题有名字：列出名字，超过 3 个写另有几个；没有名字退回处数', async () => {
    const { unmount } = renderDreams({ report: reportResult([run({ names, indexOps: 5, indexTopics: ['部署', '测试', '提交', '发版'] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('整理了主题：部署、测试、提交，另有 1 个') })
    unmount()
    const second = renderDreams({ report: reportResult([run({ names, indexOps: 2, indexTopics: ['部署', '测试'] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('整理了主题：部署、测试') })
    expect(runs()[0]).not.toHaveTextContent('另有')
    second.unmount()
    renderDreams({ report: reportResult([run({ names, indexOps: 4 })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('整理了 4 处主题') })
  })

  it('有稿时写「有 N 份稿等你看」，点了留在梦境页，展开本页「需要你决策的事」的「建议关注」', async () => {
    const draft = (decisionId: string, itemId: string, source: 'review' | 'drill'): PendingItem => ({
      kind: 'dreams-draft', level: 'advice', ref: { decisionId, itemId, source }, draftKind: source === 'review' ? 'create' : 'refine',
      runAt: NOW, scopes: [APP], content: '稿', excerpts: [],
    })
    const pending: PendingView = pendingView({ items: [draft('pd_other', 'i9', 'review'), draft('pd_run1', 'i1', 'review'), draft('pd_run1', 'pd_run1:drill:1', 'drill')] })
    const { nav } = renderDreams({
      report: reportResult([run({ names: { ...names, m1: 'a 包管理' }, review: reviewOf([draftItem()]), drill: drillOf({ proposals: [proposal()] }) })]),
      init: { views: { pending } },
    })
    const advice = () => screen.getByRole('button', { name: /^建议关注/ })
    expect(advice()).toHaveAttribute('aria-expanded', 'false')
    const before = nav.get()
    fireEvent.click(await within(block()).findByRole('button', { name: '有 2 份稿等你看' }))
    // 不导航：不跳到待处理、不带定位
    expect(nav.get()).toBe(before)
    expect(advice()).toHaveAttribute('aria-expanded', 'true')
    expect(advice()).toHaveFocus()
  })

  it('整批撤销过的运行：不写稿等你看', async () => {
    renderDreams({ report: reportResult([run({ state: 'undone', undoneAt: NOW, review: reviewOf([draftItem({ isAdoptable: false })]) })]) })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已整批撤销') })
    expect(runs()[0]).not.toHaveTextContent('份稿等你看')
  })

  it('先露 5 行，其余「展开其余 N 条」', async () => {
    renderDreams({ report: reportResult([run({ names, changes: Array.from({ length: 7 }, (_, i) => change({ op: `op${i}`, memoryId: `x${i}` })) })]) })
    const list = await within(block()).findByRole('list', { name: '改了哪些记忆' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(5)
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '展开其余 2 条' }))
    expect(within(list).getAllByRole('listitem')).toHaveLength(7)
  })


  it('回看没有读过会话、也没有记原因时，不出「看了哪些对话」', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [change()], review: { sessions: [], items: [] } })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(within(runs()[0]!).queryByRole('button', { name: '看了哪些对话' })).toBeNull()
  })

  it('「看了哪些对话」默认收起，展开后写每个会话读到哪、没进清单的条目', async () => {
    const skipped = draftItem({ id: 's', action: 'skipped', reason: 'too-short', draft: undefined, draftState: undefined, isAdoptable: false })
    renderDreams({ report: reportResult([run({ names, review: reviewOf([skipped]) })]) })
    const fold = await within(block()).findByRole('button', { name: '看了哪些对话' })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(runs()[0]).not.toHaveTextContent('重构 runner')
    fireEvent.click(fold)
    expect(runs()[0]).toHaveTextContent('会话「重构 runner」')
    expect(runs()[0]).toHaveTextContent('跳过：其他原因（too-short）。')
  })

  it('上一个发布版写的报告（没有主题名、补充没有 id 和状态）：照样显示，退回处数', async () => {
    renderDreams({
      report: reportResult([run({
        names, indexOps: 2, changes: [change()],
        drill: { drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [], proposals: [{ memoryId: 'm1', kind: 'refine', content: '旧稿', excerpts: [] }] },
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改了 1 条记忆 · 整理了 2 处主题') })
  })

  it('有效期在报告里是毫秒数：按日期写，不写数字；读不成数字的照原样', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [change({ kind: 'set-validity', details: [{ memoryId: 'm1', kind: 'set-validity', fields: ['validFrom', 'validTo'], before: { validFrom: String(new Date(2026, 2, 3).getTime()), validTo: '不是数字' }, after: { validFrom: String(new Date(2026, 3, 4).getTime()) }, afterStates: { validTo: 'empty' } }] })],
      })]),
    })
    await waitFor(() => { expect(row('包管理')).toHaveTextContent('生效时间：「3 月 3 日」 → 「4 月 4 日」') })
    expect(row('包管理')).toHaveTextContent('失效时间：「不是数字」 → 空')
    expect(row('包管理')).not.toHaveTextContent('000')
  })

  it('有效期早于 1970 年（负毫秒数）也按日期写；改前改后是同一天、时刻不同时带上时刻', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [change({ kind: 'set-validity', details: [{
          memoryId: 'm1', kind: 'set-validity', fields: ['validFrom', 'validTo'],
          before: { validFrom: String(new Date(1960, 5, 1).getTime()), validTo: String(new Date(2026, 5, 1, 9, 0).getTime()) },
          after: { validFrom: String(new Date(1961, 5, 1).getTime()), validTo: String(new Date(2026, 5, 1, 18, 0).getTime()) },
        }] })],
      })]),
    })
    await waitFor(() => { expect(row('包管理')).toHaveTextContent('生效时间：「1960 年 6 月 1 日」 → 「1961 年 6 月 1 日」') })
    expect(row('包管理')).toHaveTextContent('失效时间：「6 月 1 日 09:00」 → 「6 月 1 日 18:00」')
  })

  it('标签只有一侧读得到（改前版本不在、改后又改过或读不到）：那一侧按标签写，不写 JSON 数组', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [
          change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['tags'], after: { tags: '["a","b"]' } }] }),
          change({ op: 'op2', memoryId: 'm2', details: [{ memoryId: 'm2', kind: 'edit', fields: ['tags'], before: { tags: '["x","y"]' }, after: {}, afterStates: { tags: 'changed' } }] }),
          change({ op: 'op3', memoryId: 'm5', details: [{ memoryId: 'm5', kind: 'edit', fields: ['tags'], before: { tags: '[]' }, after: {}, afterStates: { tags: 'unreadable' } }] }),
        ],
      })]),
    })
    await waitFor(() => { expect(row('包管理')).toHaveTextContent('标签：改前版本已不在 → 「a、b」') })
    expect(row('提交信息')).toHaveTextContent('标签：「x、y」 → 之后又改过')
    expect(row('缩进')).toHaveTextContent('标签：空 → 现在读不到这条记忆')
    expect(runs()[0]).not.toHaveTextContent('["')
  })

  it('单撤采纳过的补充之后：同一回执只剩一行、写已撤销，概要不翻倍', async () => {
    let isUndone = false
    renderDreams({
      report: () => reportResult([run({
        names,
        changes: isUndone ? [] : [change({ op: 'op_r', details: [{ memoryId: 'm1', kind: 'edit', fields: ['content'], before: { content: 'a' }, after: { content: 'b' } }] })],
        drill: drillOf({ proposals: [adoptedProposal({ receiptOp: 'op_r', ...(isUndone ? { isUndone: true as const } : {}) })] }),
      })]),
      respond: (c) => { if (c.cmd === 'undo') { isUndone = true; return { ok: true, cmd: 'undo' } } return undefined },
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改了 1 条记忆') })
    fireEvent.click(within(row('补上了缺的内容')).getByRole('button', { name: '撤销' }))
    await waitFor(() => { expect(row('补上了缺的内容')).toHaveTextContent('已撤销') })
    const list = within(runs()[0]!).getByRole('list', { name: '改了哪些记忆' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(runs()[0]).toHaveTextContent('改了 1 条记忆')
  })

  it('没有 id 的旧补充不算进「有 N 份稿等你看」：和页签、块标题同一个判断', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [change()], drill: drillOf({ proposals: [{ memoryId: 'm1', kind: 'refine', content: '旧稿', excerpts: [] }] }) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改了 1 条记忆') })
    expect(runs()[0]).not.toHaveTextContent('份稿等你看')
  })

  it('英文界面：名字的引号走英文引号，句首的字段名大写，只有 1 份稿时用单数', async () => {
    renderDreams({
      locale: 'en',
      report: reportResult([run({
        names,
        changes: [change({ op: 'op2', memoryId: 'm2', kind: 'link' }), change({ kind: 'set-validity', details: [{ memoryId: 'm1', kind: 'set-validity', fields: ['factTime'], before: {}, beforeStates: { factTime: 'empty' }, after: { factTime: 'x' } }] })],
        review: reviewOf([draftItem()]),
      })]),
    })
    const region = await screen.findByRole('region', { name: 'Runs' })
    await waitFor(() => { expect(region).toHaveTextContent('"提交信息"') })
    expect(region).not.toHaveTextContent('「')
    expect(region).toHaveTextContent('Fact time: empty → "x"')
    expect(region).toHaveTextContent('See the draft waiting for you')
    expect(region).not.toHaveTextContent('See the drafts')
  })

  it('整次撤销之后：补上的、采纳的稿、回看补记写下的都不再逐行挂已撤销，只在整次那里写一次', async () => {
    renderDreams({
      report: reportResult([run({
        names, state: 'undone', undoneAt: NOW,
        drill: drillOf({
          filled: [{ memoryId: 'm1', kind: 'recovered', opId: 'op_f', isUndone: true, excerpts: [] }],
          proposals: [proposal({ id: 'pd_run1:drill:2', memoryId: 'm2', state: 'adopted', receiptOp: 'pd_run1:drill:2', isUndone: true, isAdoptable: false })],
        }),
        review: reviewOf([draftItem({ id: 'c', action: 'created', receiptOp: 'op8', memoryId: 'm5', draft: undefined, draftState: undefined, isAdoptable: false, isUndone: true })]),
      })]),
    })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已整批撤销') })
    const list = within(runs()[0]!).getByRole('list', { name: '改了哪些记忆' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
    expect(list).not.toHaveTextContent('已撤销')
  })

  it('「展开其余 N 条」之后焦点落到新露出的第一行', async () => {
    renderDreams({ report: reportResult([run({ names, changes: Array.from({ length: 7 }, (_, i) => change({ op: `op${i}`, memoryId: `x${i}` })) })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '展开其余 2 条' }))
    const items = within(within(runs()[0]!).getByRole('list', { name: '改了哪些记忆' })).getAllByRole('listitem')
    expect(items[5]).toHaveFocus()
  })

  it('「展开更早的 N 次」之后焦点落到新露出的第一次运行', async () => {
    renderDreams({ report: reportResult(Array.from({ length: 6 }, (_, i) => run({ entryId: `pd_${i}`, at: NOW - i * 60_000, changes: [change({ op: `op${i}` })], names }))) })
    fireEvent.click(await within(block()).findByRole('button', { name: '展开更早的 1 次' }))
    expect(runs()[5]).toHaveFocus()
  })

  it('每一次的标题行是共用的分档行（列表里的一行，带同一个展开箭头）', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [change()] })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(head(runs()[0]!)).toHaveClass('pm-disclosure--inline')
    expect(head(runs()[0]!).querySelector('.pm-disclosure-chevron')).not.toBeNull()
  })

  it('展开控件带 aria-controls，指向展开后的那一块', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        changes: [change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['summary'], before: { summary: 'a' }, after: { summary: 'b' } }] })],
        review: reviewOf([draftItem({ id: 's', action: 'skipped', reason: 'x', draft: undefined, draftState: undefined, isAdoptable: false })]),
      })]),
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const toggle = head(runs()[0]!)
    expect(document.getElementById(toggle.getAttribute('aria-controls') ?? '')).not.toBeNull()
    for (const name of ['看改前改后', '看了哪些对话']) {
      const fold = within(runs()[0]!).getByRole('button', { name })
      fireEvent.click(fold)
      expect(document.getElementById(fold.getAttribute('aria-controls') ?? '')).not.toBeNull()
    }
  })

  it('「看了哪些对话」：会话标题和下面的条目分层；没有条目的会话不画空列表', async () => {
    const skipped = draftItem({ id: 's', action: 'skipped', reason: 'x', draft: undefined, draftState: undefined, isAdoptable: false })
    renderDreams({ report: reportResult([run({ names, review: reviewOf([skipped], { sessions: [{ sessionId: 's1', title: '甲', state: 'reviewed', throughSeq: 3 }, { sessionId: 's2', title: '乙', state: 'no-new-messages' }] }) })]) })
    fireEvent.click(await within(block()).findByRole('button', { name: '看了哪些对话' }))
    const details = runs()[0]!.querySelector('.pm-dreams-sessions .pm-dreams-details')!
    expect(details.querySelectorAll('ul')).toHaveLength(1)
    expect(details.querySelectorAll('.pm-dreams-run-session-title')).toHaveLength(2)
  })

  it('英文界面：同样的写法', async () => {
    renderDreams({ locale: 'en', report: reportResult([run({ names, changes: [tagsChange('["a"]', '["a","b"]')], indexOps: 1, indexTopics: ['deploy'] })]) })
    const region = await screen.findByRole('region', { name: 'Runs' })
    await waitFor(() => { expect(region).toHaveTextContent('Added tags: b') })
    expect(region).toHaveTextContent('Tags changed')
    expect(region).toHaveTextContent('Memories changed: 1 · Topics tidied: 1')
    expect(region).toHaveTextContent('Tidied topics: deploy')
  })
})

describe('处理矛盾的结果行按实际改动写', () => {
  type Result = DreamsRunReport['results'][number]
  const result = (o: Partial<Result> = {}): Result => ({
    group: 'g1', op: 'op7', ops: ['op7'], isUndoable: true, fromKind: 'conflict', change: 'correct', newer: 'm4', older: 'm3', reason: '用户说过改用新说法', excerpts: [], ...o,
  })
  const corrected = result({
    details: [{ memoryId: 'm3', kind: 'edit', fields: ['content'], before: { content: '团队用 npm' }, after: { content: '团队统一用 pnpm 9' } }], targets: ['m3'],
  })
  const versioned = result({
    change: 'state-change', details: [{ memoryId: 'm3', kind: 'forget', fields: [], before: {}, after: {} }], targets: ['m3'],
  })
  const row = (text: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!

  it('纠正：写按新的纠正了旧的，带看改前改后（旧条的改前改后），摘要只算被改的那一条', async () => {
    renderDreams({ report: reportResult([run({ names, results: [corrected] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('按「新说法」纠正了「旧说法」') })
    expect(runs()[0]).toHaveTextContent('改了 1 条记忆')
    expect(runs()[0]).not.toHaveTextContent('替换')
    fireEvent.click(within(row('纠正了')).getByRole('button', { name: '看改前改后' }))
    expect(row('纠正了')).toHaveTextContent('团队用 npm')
    expect(row('纠正了')).toHaveTextContent('团队统一用 pnpm 9')
  })

  it('并成历史版本：写把旧的并为新的历史版本，没有看改前改后，摘要算 1 条', async () => {
    renderDreams({ report: reportResult([run({ names, results: [versioned] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('把「旧说法」并为「新说法」的历史版本') })
    expect(runs()[0]).toHaveTextContent('改了 1 条记忆')
    expect(runs()[0]).not.toHaveTextContent('替换')
    expect(within(row('历史版本')).queryByRole('button', { name: '看改前改后' })).toBeNull()
  })

  it('不认识的处理方式：用通用句，不写替换', async () => {
    renderDreams({ report: reportResult([run({ names, results: [result({ change: 'split-later', targets: ['m3'] })] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('处理了「新说法」和「旧说法」这一对矛盾') })
    expect(runs()[0]).not.toHaveTextContent('替换')
  })

  it('采纳稿单撤被挡：服务端回了 undoBlock 时按它点名（可能是组里另一条），没回时点名这一行的记忆', async () => {
    const cases: Array<[MemoryCommandResult, string]> = [
      [{ ok: false, code: 'stale', detail: 'x', undoBlock: { op: 'op1', memoryId: 'm3', reason: 'changed' } }, '「旧说法」之后又改过，撤销会冲掉之后的改动，没有撤。'],
      [{ ok: false, code: 'stale', detail: 'x' }, '「包管理」之后又改过，撤销会冲掉之后的改动，没有撤。'],
    ]
    for (const [answer, text] of cases) {
      const { unmount } = renderDreams({ report: withAdopted(), respond: c => (c.cmd === 'undo' ? answer : undefined) })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销' }))
      expect(await within(runs()[0]!).findByRole('alert')).toHaveTextContent(text)
      unmount()
    }
  })

})

describe('旧版本撤过的项（undoneChanges）', () => {
  const undone = (o: Partial<NonNullable<DreamsRunReport['undoneChanges']>[number]> = {}): NonNullable<DreamsRunReport['undoneChanges']>[number] => ({ op: 'op1', ops: ['op1'], memoryId: 'm1', kind: 'edit', ...o })

  it('不再逐行列出，概要照旧把它们算进改了几条记忆', async () => {
    renderDreams({ report: reportResult([run({ names: { ...names, m1: '包管理（撤后）' }, changes: [change({ op: 'op2', memoryId: 'm2' })], undoneChanges: [undone()] })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改了 2 条记忆') })
    expect(runs()[0]).not.toHaveTextContent('包管理（撤后）')
    expect(runs()[0]).not.toHaveTextContent('已撤销')
  })

  it('整批撤销过、条目还留着（有回看补记）：概要写撤销了几条记忆的改动，不给撤销', async () => {
    renderDreams({ report: reportResult([run({
      state: 'undone', undoneAt: NOW, names,
      undoneChanges: [undone(), undone({ op: 'op3', ops: ['op3', 'op4'], memoryId: 'm5', group: 'g1' })],
      review: reviewOf([draftItem({ isAdoptable: false })]),
    })]) })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已整批撤销') })
    expect(within(runs()[0]!).queryByRole('button', { name: /^撤销/ })).toBeNull()
    expect(runs()[0]).toHaveTextContent('撤销了 2 条记忆的改动')
    expect(runs()[0]).not.toHaveTextContent('改了 2 条记忆')
  })

  it('英文界面：整批撤销过的运行概要写 Undid changes to N memories', async () => {
    renderDreams({ locale: 'en', report: reportResult([run({ state: 'undone', undoneAt: NOW, names, undoneChanges: [undone()], review: reviewOf([draftItem({ isAdoptable: false })]) })]) })
    expect(await screen.findByText(/Undid changes to 1 memories/)).toBeInTheDocument()
  })
})

describe('运行中跳过的', () => {
  const ONE_ZH = '运行中跳过了 2 处：回看补记写出的结论用了这个项目的场景里没有的类型，没有记下。'
  const MANY = {
    total: 11, counts: [
      { step: 'tidy-memories', reason: 'basis-changed', n: 2 },
      { step: 'merge-fragments', reason: 'field-changed', n: 1 },
      { step: 'session-review', reason: 'unknown-type', n: 2 },
      { step: 'session-review', reason: 'has-secret', n: 1 },
      { step: 'session-review', reason: 'candidates-unreadable', n: 1 },
      { step: 'merge-fragments', reason: 'quota', n: 2 },
      { step: 'resolve-findings', reason: 'locked', n: 1 },
      { step: 'drill-down', reason: 'not-a-known-code', n: 1 },
    ],
  }
  const MANY_ZH = [
    '3 处：要处理的记忆在这次运行期间变了，记忆梦境没有动它，下次运行再看。',
    '2 处：回看补记写出的结论用了这个项目的场景里没有的类型，没有记下。',
    '2 处：这次运行改动的记忆条数到了上限，剩下的留到下次运行。',
    '1 处：内容里有疑似密钥，没有写下。',
    '1 处：记忆上了锁，记忆梦境不改上锁的记忆。',
    '1 处：有文件没读全，这次先不做，下次运行再试。',
    '1 处：其他原因（not-a-known-code）。',
  ]
  const MANY_EN = [
    '3: What it was working on changed during this run, so Brewing Dreams left it alone. The next run will look again.',
    "2: A conclusion from session review used a type this project's scene doesn't have, so it wasn't saved.",
    '2: This run reached its limit on how many memories it may change; the rest waits for the next run.',
    "1: It looked like it contained a secret, so it wasn't written.",
    "1: The memory is locked, and Brewing Dreams doesn't change locked memories.",
    "1: Some files couldn't be read in full, so this waits for the next run.",
    '1: Other reasons (not-a-known-code).',
  ]
  const latest = (skipped?: DreamsRunReport['skipped']) => reportResult([run({ names, changes: [change()], ...(skipped !== undefined ? { skipped } : {}) })])
  /** 折叠展开后的各项（按折叠按钮的 aria-controls 找）。 */
  const rowsOf = (fold: HTMLElement) => [...document.getElementById(fold.getAttribute('aria-controls')!)!.querySelectorAll('li')].map(el => el.textContent)

  it('只有一种原因：展开后第一句写处数和原因（概要在标题行），不折叠', async () => {
    renderDreams({ report: latest({ total: 2, counts: [{ step: 'session-review', reason: 'unknown-type', n: 2 }] }) })
    const note = await within(block()).findByText(ONE_ZH)
    expect(note).toHaveClass('pm-dreams-note')
    expect(note.previousElementSibling).toBeNull()
    expect(head(runs()[0]!)).toHaveTextContent('改了 1 条记忆')
    expect(within(runs()[0]!).queryByRole('button', { name: /运行中跳过了/ })).toBeNull()
  })

  it('只有一种原因、原因不认识：写其他原因并带原因码', async () => {
    renderDreams({ report: latest({ total: 1, counts: [{ step: 'drill-down', reason: 'mystery', n: 1 }] }) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('运行中跳过了 1 处：其他原因（mystery）。') })
    expect(runs()[0]!.querySelector('code')).toHaveTextContent('mystery')
  })

  it('多种原因：收成一行，点开按处数从多到少列，处数相同按原因的固定顺序，其他原因最后', async () => {
    renderDreams({ report: latest(MANY) })
    const fold = await within(block()).findByRole('button', { name: '运行中跳过了 11 处' })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(runs()[0]).not.toHaveTextContent('记忆上了锁')
    fireEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    expect(rowsOf(fold)).toEqual(MANY_ZH)
    fireEvent.click(fold)
    expect(runs()[0]).not.toHaveTextContent('记忆上了锁')
  })

  it('增量体检的跳过按步骤归一组，原因码不单列', async () => {
    renderDreams({ report: latest({ total: 3, counts: [{ step: 'checkup', reason: 'failed', n: 1 }, { step: 'checkup', reason: 'model-unavailable', n: 1 }, { step: 'edit', reason: 'failed', n: 1 }] }) })
    const fold = await within(block()).findByRole('button', { name: '运行中跳过了 3 处' })
    fireEvent.click(fold)
    expect(rowsOf(fold)).toEqual(['2 处：这次的增量体检没做成。', '1 处：其他原因（failed）。'])
  })

  it('其他原因有几种原因码：合成一行，原因码都列出', async () => {
    renderDreams({ report: latest({ total: 4, counts: [{ step: 'tidy-memories', reason: 'no-change', n: 2 }, { step: 'thin-history', reason: 'not-exclusive', n: 1 }, { step: 'tidy-memories', reason: 'locked', n: 1 }] }) })
    const fold = await within(block()).findByRole('button', { name: '运行中跳过了 4 处' })
    fireEvent.click(fold)
    expect(rowsOf(fold)).toEqual(['1 处：记忆上了锁，记忆梦境不改上锁的记忆。', '3 处：其他原因（no-change、not-exclusive）。'])
  })


  it('旧记录只有总数：只写总数一句，不分原因、不折叠', async () => {
    renderDreams({ report: latest({ total: 5 }) })
    expect(await within(block()).findByText('运行中跳过了 5 处。')).toHaveClass('pm-dreams-note')
    expect(within(runs()[0]!).queryByRole('button', { name: /运行中跳过了/ })).toBeNull()
  })

  it('没有跳过：不出现这一行', async () => {
    renderDreams({ report: latest() })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改了 1 条记忆') })
    expect(runs()[0]).not.toHaveTextContent('跳过')
  })

  it('英文：一种原因、多种原因点开、只有总数都按整句写', async () => {
    const { unmount } = renderDreams({ locale: 'en', report: latest({ total: 2, counts: [{ step: 'session-review', reason: 'unknown-type', n: 2 }] }) })
    expect(await screen.findByText("2 skipped during the run: A conclusion from session review used a type this project's scene doesn't have, so it wasn't saved.")).toBeInTheDocument()
    unmount()
    const many = renderDreams({ locale: 'en', report: latest(MANY) })
    const fold = await screen.findByRole('button', { name: '11 skipped during the run' })
    fireEvent.click(fold)
    expect(rowsOf(fold)).toEqual(MANY_EN)
    many.unmount()
    renderDreams({ locale: 'en', report: latest({ total: 5 }) })
    expect(await screen.findByText('5 skipped during the run.')).toBeInTheDocument()
  })

  const GROUP_ZH = {
    type: '回看补记写出的结论用了这个项目的场景里没有的类型，没有记下。',
    secret: '内容里有疑似密钥，没有写下。',
    unusable: '模型给的结果不合要求（格式不对、缺内容、太长，或指向不存在的消息、记忆、主题），没有用。',
    'topics-full': '主题数到了上限，没有新建主题。',
    archived: '相关对话已归档，记忆梦境补写时不读归档的对话。',
    changed: '要处理的记忆在这次运行期间变了，记忆梦境没有动它，下次运行再看。',
    locked: '记忆上了锁，记忆梦境不改上锁的记忆。',
    gone: '要处理的记忆或发现已经不在了，或已经处理过。',
    unreadable: '有文件没读全，这次先不做，下次运行再试。',
    quota: '这次运行改动的记忆条数到了上限，剩下的留到下次运行。',
    limit: '这次运行处理矛盾、补缺口的次数到了上限，剩下的留到下次运行。',
    busy: '同一项正在别处处理，这次没有动。',
    undone: '你撤销过同样的合并，记忆梦境不再做。',
    checkup: '这次的增量体检没做成。',
  } as const
  /** 各步骤真会记进处数的原因码（盘点表），各归哪一组；other 的写其他原因带原因码。 */
  const CODE_GROUPS: Array<[string, string, keyof typeof GROUP_ZH | 'other']> = [
    ['session-review', 'unknown-type', 'type'],
    ['session-review', 'has-secret', 'secret'], ['merge-fragments', 'foreign-secret', 'secret'],
    ['tidy-memories', 'unusable', 'unusable'], ['drill-down', 'draft-unusable', 'unusable'], ['drill-down', 'malformed', 'unusable'],
    ['session-review', 'unknown-ref', 'unusable'], ['merge-fragments', 'too-long', 'unusable'], ['tidy-memories', 'invalid', 'unusable'],
    ['tidy-memories', 'link-invalid', 'unusable'], ['drill-down', 'bad-query', 'unusable'], ['drill-down', 'unknown-purpose', 'unusable'],
    ['drill-down', 'unknown-memory', 'unusable'], ['drill-down', 'duplicate', 'unusable'], ['drill-down', 'purpose-elsewhere', 'unusable'],
    ['drill-down', 'anchor-not-owned', 'unusable'], ['organize-index', 'topic-gone', 'unusable'], ['organize-index', 'bad-name', 'unusable'],
    ['organize-index', 'name-taken', 'unusable'], ['organize-index', 'not-in-topic', 'unusable'], ['organize-index', 'bad-about', 'unusable'],
    ['organize-index', 'topics-full', 'topics-full'],
    ['drill-down', 'archived-fill-gap', 'archived'],
    ['tidy-memories', 'basis-changed', 'changed'], ['merge-fragments', 'field-changed', 'changed'], ['resolve-findings', 'moved', 'changed'],
    ['tidy-memories', 'changed', 'changed'], ['session-review', 'candidates-changed', 'changed'], ['organize-index', 'basis-changed', 'changed'],
    ['resolve-findings', 'locked', 'locked'],
    ['tidy-memories', 'gone', 'gone'], ['resolve-findings', 'entry-changed', 'gone'], ['resolve-findings', 'member-gone', 'gone'],
    ['session-review', 'candidates-unreadable', 'unreadable'], ['drill-down', 'history-unreadable', 'unreadable'],
    ['resolve-findings', 'source-unreadable', 'unreadable'], ['drill-down', 'boundary-unknown', 'unreadable'],
    ['merge-fragments', 'quota', 'quota'],
    ['resolve-findings', 'run-limit', 'limit'], ['drill-down', 'over-limit', 'limit'],
    ['resolve-findings', 'busy', 'busy'], ['organize-index', 'index-busy', 'busy'], ['organize-index', 'cleanup-pending', 'busy'],
    ['merge-fragments', 'undone-before', 'undone'],
    ['checkup', 'failed', 'checkup'], ['checkup', 'capped', 'checkup'],
    ['tidy-memories', 'unsupported', 'other'], ['tidy-memories', 'id-taken', 'other'], ['organize-index', 'page-unfit', 'other'], ['organize-index', 'no-index', 'other'],
  ]
  it.each(CODE_GROUPS)('%s 的 %s 归 %s 组', async (step, code, group) => {
    renderDreams({ report: latest({ total: 1, counts: [{ step, reason: code, n: 1 }] }) })
    const sentence = group === 'other' ? `其他原因（${code}）。` : GROUP_ZH[group]
    await waitFor(() => { expect(runs()[0]).toHaveTextContent(`运行中跳过了 1 处：${sentence}`) })
  })

  it('处数相同按固定组序：type、secret、unusable、topics-full、archived、changed、locked、gone、unreadable、quota、limit、busy、undone、checkup，其他最后', async () => {
    const order = Object.keys(GROUP_ZH) as Array<keyof typeof GROUP_ZH>
    const codeOf = (group: keyof typeof GROUP_ZH) => CODE_GROUPS.find(([, , g]) => g === group)!
    const counts = [['tidy-memories', 'mystery'] as const, ...[...order].reverse().map(g => codeOf(g))].map(([step, reason]) => ({ step, reason, n: 1 }))
    renderDreams({ report: latest({ total: counts.length, counts }) })
    const fold = await within(block()).findByRole('button', { name: `运行中跳过了 ${counts.length} 处` })
    fireEvent.click(fold)
    expect(rowsOf(fold)).toEqual([...order.map(g => `1 处：${GROUP_ZH[g]}`), '1 处：其他原因（mystery）。'])
  })

  it('英文：改过和新开的组句按整句写', async () => {
    const counts = [
      { step: 'tidy-memories', reason: 'link-invalid', n: 6 }, { step: 'resolve-findings', reason: 'member-gone', n: 5 }, { step: 'tidy-memories', reason: 'changed', n: 4 },
      { step: 'resolve-findings', reason: 'run-limit', n: 3 }, { step: 'organize-index', reason: 'topics-full', n: 2 }, { step: 'drill-down', reason: 'archived-fill-gap', n: 1 },
    ]
    renderDreams({ locale: 'en', report: latest({ total: 21, counts }) })
    const fold = await screen.findByRole('button', { name: '21 skipped during the run' })
    fireEvent.click(fold)
    expect(rowsOf(fold)).toEqual([
      "6: The model's result didn't meet the requirements (malformed, incomplete, too long, or pointing at a message, memory or topic that doesn't exist), so it wasn't used.",
      '5: The memory or finding it was about is gone or has already been handled.',
      '4: What it was working on changed during this run, so Brewing Dreams left it alone. The next run will look again.',
      '3: This run reached its cap on resolving conflicts and filling gaps; the rest waits for the next run.',
      '2: The topic limit was reached, so no new topic was created.',
      "1: The chat it came from is archived, and Brewing Dreams doesn't read archived chats when filling gaps.",
    ])
  })

  it('「看了哪些对话」里跳过的那条：写原因的白话，不认识的原因码归其他原因带原因码', async () => {
    const items = [
      draftItem({ id: 's1', action: 'skipped', reason: 'has-secret', draft: undefined, draftState: undefined, isAdoptable: false }),
      draftItem({ id: 's2', action: 'skipped', reason: 'too-short', draft: undefined, draftState: undefined, isAdoptable: false }),
    ]
    renderDreams({ report: reportResult([run({ names, review: reviewOf(items) })]) })
    fireEvent.click(await within(block()).findByRole('button', { name: '看了哪些对话' }))
    expect(runs()[0]).toHaveTextContent('跳过：内容里有疑似密钥，没有写下。')
    expect(runs()[0]).toHaveTextContent('跳过：其他原因（too-short）。')
    expect(runs()[0]!.querySelector('code')).toHaveTextContent('too-short')
  })

  it('「看了哪些对话」里跳过的那条，英文同样写白话', async () => {
    const items = [draftItem({ id: 's1', action: 'skipped', reason: 'candidates-changed', draft: undefined, draftState: undefined, isAdoptable: false })]
    renderDreams({ locale: 'en', report: reportResult([run({ names, review: reviewOf(items) })]) })
    fireEvent.click(await screen.findByRole('button', { name: 'Chats read' }))
    expect(await screen.findByText('Skipped: What it was working on changed during this run, so Brewing Dreams left it alone. The next run will look again.')).toBeInTheDocument()
  })
})

describe('回看补记更新了已有记忆', () => {
  const written = (o: Parameters<typeof draftItem>[0]) => draftItem({ draft: undefined, draftState: undefined, isAdoptable: false, ...o })
  const row = (text: string) => within(within(runs()[0]!).getByRole('list', { name: '改了哪些记忆' })).getAllByRole('listitem').find(li => li.textContent?.includes(text))!
  const edited = (op: string) => change({ op, memoryId: 'm1', details: [{ memoryId: 'm1', kind: 'edit', fields: ['content'], before: { content: '用 npm。' }, after: { content: '用 pnpm。' } }] })
  const openSessions = async (name = '看了哪些对话') => { fireEvent.click(await screen.findByRole('button', { name })) }

  it('更新的一条：写按后来的对话更新了哪条，改前改后收在这一行里；没有单条撤销；同一回执不再单列，不带「重要」', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [edited('op_u')], review: reviewOf([written({ action: 'updated', receiptOp: 'op_u', memoryId: 'm1' })]) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('按后来的对话更新了「包管理」') })
    expect(within(within(runs()[0]!).getByRole('list', { name: '改了哪些记忆' })).getAllByRole('listitem')).toHaveLength(1)
    expect(within(row('更新了')).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(row('更新了')).not.toHaveTextContent('重要')
    fireEvent.click(within(row('更新了')).getByRole('button', { name: '看改前改后' }))
    expect(row('更新了')).toHaveTextContent('改前：「用 npm。」')
    expect(row('更新了')).toHaveTextContent('改后：「用 pnpm。」')
    expect(runs()[0]!.querySelector('.pm-dreams-run-summary')).toHaveTextContent('改了 1 条记忆')
  })

  it('更新的是重要记忆：行首带「重要」标签', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [edited('op_u')], review: reviewOf([written({ action: 'updated', isImportant: true, receiptOp: 'op_u', memoryId: 'm1' })]) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('按后来的对话更新了「包管理」') })
    expect(row('更新了').querySelector('.pm-dreams-row-main')!.firstElementChild).toHaveTextContent(/^重要$/)
  })

  it('补回历史版本的一条：用补缺口补回那一句，没有撤销；不算进会话那一行的几条里', async () => {
    renderDreams({ report: reportResult([run({ names, review: reviewOf([written({ action: 'recovered', receiptOp: 'op_v', memoryId: 'm1' })]) })]) })
    await waitFor(() => { expect(row('补回了')).toHaveTextContent(/^补回了「包管理」的一个历史版本$/) })
    await openSessions()
    expect(runs()[0]).toHaveTextContent('读到第 214 条，补记 0 条、补出处 0 条、交给你 0 份')
  })

  it('会话那一行：更新过才写更新几条，为 0 时和原来一样', async () => {
    const items = [written({ id: 'u1', action: 'updated', receiptOp: 'op_u', memoryId: 'm1' }), written({ id: 'c1', action: 'created', receiptOp: 'op_c', memoryId: 'm2' })]
    renderDreams({ report: reportResult([run({ names, changes: [edited('op_u')], review: reviewOf(items) })]) })
    await openSessions()
    expect(runs()[0]).toHaveTextContent('读到第 214 条，补记 1 条、更新 1 条、补出处 0 条、交给你 0 份')
  })

  it('说的是更早情况的那条：在「看了哪些对话」里写现在的内容没有改，不带原因码；没有计进跳过几处也看得到', async () => {
    renderDreams({ report: reportResult([run({ names, review: reviewOf([written({ action: 'skipped', reason: 'older-than-update' })]) })]) })
    await openSessions()
    expect(runs()[0]).toHaveTextContent('跳过：说的是更早的情况，现在的内容没有改')
    expect(runs()[0]).not.toHaveTextContent('older-than-update')
    expect(runs()[0]).not.toHaveTextContent('运行中跳过了')
  })

  it('交给你的更新稿：忽略过的照列改完的正文；采纳过的写已采纳、能单撤，带改前改后', async () => {
    const draft = { type: 'reference', name: '包管理', summary: '用 pnpm', content: '用 pnpm。', reason: '统一工具', conversationAt: NOW, adopt: { kind: 'update', memoryId: 'm1', scope: APP, name: '包管理', original: '用 npm。' } }
    const items = [
      draftItem({ id: 'h1', draft, draftState: 'adopted', receiptOp: 'op_u', memoryId: 'm1', isAdoptable: false }),
      draftItem({ id: 'h2', draft: { ...draft, name: '缩进', content: '缩进两格。' }, draftState: 'dismissed', isAdoptable: false }),
    ]
    renderDreams({ report: reportResult([run({ names, changes: [edited('op_u')], review: reviewOf(items) })]) })
    await waitFor(() => { expect(row('交给你：「包管理」')).toHaveTextContent('已采纳') })
    expect(within(row('交给你：「包管理」')).getByRole('button', { name: '撤销' })).toBeInTheDocument()
    fireEvent.click(within(row('交给你：「包管理」')).getByRole('button', { name: '看改前改后' }))
    expect(row('交给你：「包管理」')).toHaveTextContent('改前：「用 npm。」')
    await openSessions()
    const dismissed = within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes('交给你：「缩进」'))!
    expect(dismissed).toHaveTextContent('已忽略')
    expect(dismissed).toHaveTextContent('缩进两格。')
  })

  it('英文界面', async () => {
    const items = [
      written({ id: 'u1', action: 'updated', isImportant: true, receiptOp: 'op_u', memoryId: 'm1' }),
      written({ id: 'v1', action: 'recovered', receiptOp: 'op_v', memoryId: 'm2' }),
      written({ id: 's1', action: 'skipped', reason: 'older-than-update' }),
    ]
    renderDreams({ locale: 'en', report: reportResult([run({ names, changes: [edited('op_u')], review: reviewOf(items) })]) })
    expect(await screen.findByText('Updated "包管理" from a later conversation')).toBeInTheDocument()
    expect(screen.getByText('Important')).toBeInTheDocument()
    expect(screen.getByText('Restored an earlier version of "提交信息"')).toBeInTheDocument()
    await openSessions('Chats read')
    expect(screen.getByText('Read through message 214: 0 saved, 1 updated, 0 sources added, 0 for you')).toBeInTheDocument()
    expect(screen.getByText('Skipped: Refers to an earlier state; the current content was kept')).toBeInTheDocument()
  })
})

describe('一串运行合成一项', () => {
  // 让路两次再做完：三个批次条目同属一串 pd_a（串的第一个运行 id）
  const chain = () => reportResult([
    run({ entryId: 'pd_c', chain: 'pd_a', at: NOW - 60_000, changes: [change({ op: 'op3', memoryId: 'm3' })], names }),
    run({ entryId: 'pd_b', chain: 'pd_a', at: NOW - 120_000, state: 'partial', stopReason: 'yielded', changes: [change({ op: 'op2', memoryId: 'm2' })], names }),
    run({ entryId: 'pd_a', chain: 'pd_a', at: NOW - 180_000, state: 'partial', stopReason: 'yielded', changes: [change({ op: 'op1', memoryId: 'm1' }), change({ op: 'op1b', memoryId: 'm2', kind: 'set-recall' })], names }),
    run({ entryId: 'pd_old', at: NOW - 86_400_000, changes: [change({ op: 'op9', memoryId: 'm5' })], names }),
  ])

  it('同一串的三次列成一项：标题按最后一次写时刻和状态，概要按整串数记忆；标题的次数按串数', async () => {
    renderDreams({ report: chain() })
    await waitFor(() => { expect(runs()).toHaveLength(2) })
    expect(block().querySelector('.pm-module-count')).toHaveTextContent('2')
    expect(head(runs()[0]!)).toHaveTextContent('做完了')
    expect(head(runs()[0]!)).toHaveTextContent('改了 3 条记忆')
  })

  it('采纳稿的单撤按这一项所在的批次条目发', async () => {
    const adoptedIn = (entryId: string, op: string, memoryId: string) => ({ drill: drillOf({ proposals: [adoptedProposal({ id: `${entryId}:drill:1`, receiptOp: op, memoryId })] }) })
    const { commands } = renderDreams({
      report: reportResult([
        run({ entryId: 'pd_c', chain: 'pd_a', at: NOW - 60_000, names, ...adoptedIn('pd_c', 'op3', 'm3') }),
        run({ entryId: 'pd_a', chain: 'pd_a', at: NOW - 180_000, state: 'partial', stopReason: 'yielded', names, ...adoptedIn('pd_a', 'op1', 'm1') }),
      ]),
      respond: c => c.cmd === 'undo' ? { ok: true, cmd: 'undo' } : undefined,
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const rowOf = (name: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(name))!
    fireEvent.click(within(rowOf('旧说法')).getByRole('button', { name: '撤销' }))
    await waitFor(() => { expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'undo', decisionId: 'pd_c', op: 'op3' }) })
    fireEvent.click(within(rowOf('包管理')).getByRole('button', { name: '撤销' }))
    await waitFor(() => { expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'undo', decisionId: 'pd_a', op: 'op1' }) })
  })

  it('还原按整串发：入口在合成的那一项末尾，命令带运行所在的范围和串的 id', async () => {
    const restorable = (o: Partial<DreamsRunReport>) => run({ chain: 'pd_a', isRestorable: true, names, ...o })
    const { commands } = renderDreams({
      report: reportResult([
        restorable({ entryId: 'pd_c', at: NOW - 60_000, changes: [change({ op: 'op3', memoryId: 'm3' })] }),
        restorable({ entryId: 'pd_a', at: NOW - 180_000, state: 'partial', stopReason: 'yielded', changes: [change({ op: 'op1', memoryId: 'm1' })] }),
      ]),
      respond: c => c.cmd === 'restore-dreams-run' ? { ok: true, cmd: c.cmd, dreamsRestore: { restored: 2, created: 0, changedAfter: 0, skipped: 0, skippedItems: [] } } : undefined,
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '还原到这次运行之前' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: '还原到这次运行之前' })).getByRole('button', { name: '还原' }))
    expect(commands().filter(c => c.cmd === 'restore-dreams-run')).toEqual<MemoryCommand[]>([
      { cmd: 'restore-dreams-run', scope: APP, chain: 'pd_a', preview: true }, { cmd: 'restore-dreams-run', scope: APP, chain: 'pd_a' },
    ])
  })

  it('串里的一次带着已还原：合成的那一项写已还原和还原的时刻', async () => {
    const at = NOW - 600_000
    renderDreams({
      report: reportResult([
        run({ entryId: 'pd_c', chain: 'pd_a', at: NOW - 60_000, state: 'restored', restoredAt: at, names }),
        run({ entryId: 'pd_a', chain: 'pd_a', at: NOW - 180_000, state: 'restored', restoredAt: at, names }),
      ]),
    })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent(`已还原 · ${formatDayTime(at, NOW, zhT)}`) })
  })

  it('没有串的（运行前快照关着时开始的）逐次显示', async () => {
    renderDreams({ report: reportResult([run({ entryId: 'pd_b', at: NOW - 60_000, names }), run({ entryId: 'pd_a', at: NOW - 120_000, names })]) })
    await waitFor(() => { expect(runs()).toHaveLength(2) })
  })
})
