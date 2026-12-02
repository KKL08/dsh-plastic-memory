// 运行记录：每次运行的状态、逐项和整批撤销、回看补记按会话的结果。
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { DreamsRunReport, MemoryCommand, MemoryCommandResult } from '../../src/gui/contract.ts'
import { APP, GLOBAL, NOW, checkups, draftItem, renderDreams, reportResult, reviewOf, run, scopeDreams } from './test-fixtures.tsx'

const block = () => screen.getByRole('region', { name: '运行记录' })
const runs = () => within(block()).getAllByRole('listitem').filter(li => li.classList.contains('pm-dreams-run-item'))
const head = (li: HTMLElement) => within(li).getAllByRole('button')[0]!

const names = { m1: '包管理', m2: '提交信息', m3: '旧说法', m4: '新说法', m5: '缩进' }
const change = (o: Partial<DreamsRunReport['changes'][number]> = {}): DreamsRunReport['changes'][number] => ({ op: 'op1', memoryId: 'm1', kind: 'edit', isUndoable: true, ...o })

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

  it('功能关着但有记录：照列，上方说已关', async () => {
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { enabled: false, isOwn: true }) } }), report: reportResult([run()]) })
    expect(await screen.findByText('记忆梦境已关，下面是以前的记录。')).toBeInTheDocument()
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
    ['中途停下', { state: 'partial', stopReason: 'yielded' }, '中途停下：有会话开始了，已做的照样可撤'],
    ['中途停下、原因不认识：带原文代码', { state: 'partial', stopReason: 'mystery' }, '中途停下：没做完（mystery），已做的照样可撤'],
    ['读不出状态', { state: 'unknown' }, '读不出状态'],
  ]
  for (const [name, o, text] of states) {
    it(name, async () => {
      renderDreams({ report: reportResult([run({ ...o, changes: [change()], names })]) })
      await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent(text) })
    })
  }

  it('进行中：逐项和整批撤销都显示、不能点，悬停说运行结束后才能撤', async () => {
    renderDreams({ report: reportResult([run({ state: 'running', changes: [change()], names })]) })
    const item = (await screen.findAllByRole('listitem')).find(li => li.textContent?.includes('包管理'))!
    expect(within(item).getByRole('button', { name: '撤销' })).toHaveAttribute('title', '运行结束后才能撤')
    expect(within(runs()[0]!).getByRole('button', { name: '撤销这次全部' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('已整批撤销（报告留着）：没有撤销按钮，稿那一段说不再采纳', async () => {
    renderDreams({ report: reportResult([run({ state: 'undone', undoneAt: NOW, review: reviewOf([draftItem({ isAdoptable: false })]) })]) })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已整批撤销') })
    expect(within(runs()[0]!).queryByRole('button', { name: /^撤销/ })).toBeNull()
    expect(runs()[0]).toHaveTextContent('这次运行已整批撤销，稿不再采纳。')
  })

  it('只有报告、没有可撤的：不出「撤销这次全部」', async () => {
    renderDreams({ report: reportResult([run({ review: reviewOf([draftItem()]) })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(within(runs()[0]!).queryByRole('button', { name: '撤销这次全部' })).toBeNull()
  })
})

describe('逐项', () => {
  it('直接做了的：chip、名称、撤销按 op 发 undo，做成写已撤销；计数行省掉为 0 的段', async () => {
    const { commands } = renderDreams({ report: reportResult([run({ changes: [change(), change({ op: 'op2', memoryId: 'm2', kind: 'link' }), change({ op: 'op3', memoryId: 'm5', kind: 'brand-new', group: 'g1' })], names })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    expect(runs()[0]).toHaveTextContent('直接做了 3 项')
    expect(runs()[0]).not.toHaveTextContent('处理矛盾 0')
    const item = (text: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!
    expect(item('包管理')).toHaveTextContent('已改写')
    expect(item('提交信息')).toHaveTextContent('已建关联')
    expect(item('缩进')).toHaveTextContent('已合并')
    fireEvent.click(within(item('包管理')).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op1' })
    await waitFor(() => { expect(item('包管理')).toHaveTextContent('已撤销') })
  })

  it('单撤做成后重取的报告里这一项没了（矛盾组也没了 op）：这次停留期间仍列着、写已撤销', async () => {
    let isUndone = false
    const result = { group: 'g1', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3', reason: '新说法更晚', excerpts: [] }
    renderDreams({
      report: () => reportResult([run({
        names,
        changes: isUndone ? [change({ op: 'op2', memoryId: 'm2' })] : [change(), change({ op: 'op2', memoryId: 'm2' })],
        results: [isUndone ? result : { ...result, op: 'op7' }],
      })]),
      respond: (c) => { if (c.cmd === 'undo') { isUndone = true; return { ok: true, cmd: 'undo' } } return undefined },
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const item = (text: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!
    fireEvent.click(within(item('包管理')).getByRole('button', { name: '撤销' }))
    await waitFor(() => { expect(item('包管理')).toHaveTextContent('已撤销') })
    expect(within(item('包管理')).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(item('提交信息')).toBeDefined()
    // 矛盾组的 op 没了：撤过了
    expect(item('替代了')).toHaveTextContent('已撤销')
  })

  it('单撤做成后重取的报告不再带这一项的名字：这一行仍写当时显示的名字', async () => {
    let isUndone = false
    let fetches = 0
    const { m1: _m1, ...namesWithoutM1 } = names
    renderDreams({
      report: () => {
        fetches += 1
        return reportResult([run({
          names: isUndone ? namesWithoutM1 : names,
          changes: isUndone ? [change({ op: 'op2', memoryId: 'm2' })] : [change(), change({ op: 'op2', memoryId: 'm2' })],
        })])
      },
      respond: (c) => { if (c.cmd === 'undo') { isUndone = true; return { ok: true, cmd: 'undo' } } return undefined },
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const fetchesBefore = fetches
    const rows = () => within(runs()[0]!).getAllByRole('listitem')
    fireEvent.click(within(rows().find(li => li.textContent?.includes('包管理'))!).getByRole('button', { name: '撤销' }))
    await waitFor(() => { expect(fetches).toBeGreaterThan(fetchesBefore) })
    await waitFor(() => { expect(rows().find(li => li.textContent?.includes('已撤销'))).toHaveTextContent('「包管理」') })
    expect(runs()[0]).not.toHaveTextContent('一条已不在的记忆')
  })

  it('不认识的种类写已改动；名称找不到写一条已不在的记忆', async () => {
    renderDreams({ report: reportResult([run({ changes: [change({ memoryId: 'gone', kind: 'teleport' })], names })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('已改动「一条已不在的记忆」') })
  })

  it('撤销按钮以点下时的结果为准：报告里标着暂时撤不了（没写原因）的也照样能点、发 undo', async () => {
    const { commands } = renderDreams({ report: reportResult([run({ changes: [change({ isUndoable: false })], names })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op1' })
  })

  it('过了保留期：没有撤销，写撤不了和保留天数', async () => {
    renderDreams({ report: reportResult([run({ changes: [change({ isUndoable: false, blockReason: 'expired' })], names })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('改前版本已超过 14 天，撤不了') })
    expect(within(runs()[0]!).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('撤不了（之后又改过）：原位写没撤；按钮以点下时的结果为准', async () => {
    renderDreams({ report: reportResult([run({ changes: [change()], names })]), respond: c => c.cmd === 'undo' ? { ok: false, code: 'stale', detail: 'x' } : undefined })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销' }))
    expect(await within(runs()[0]!).findByRole('alert')).toHaveTextContent('「包管理」之后又改过，撤销会冲掉之后的改动，没有撤。')
  })

  it('直接处理的矛盾：重要的带胶囊，写替代了谁、理由、依据和没填事实时间的说明，撤销按组的 op', async () => {
    const { commands } = renderDreams({
      report: reportResult([run({
        names,
        results: [{
          group: 'g1', op: 'op7', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3', isImportant: true, reason: '新说法更晚',
          excerpts: [{ sessionId: 's1', seq: 3, speaker: 'user', text: '改成两个空格' }], olderBoundNote: '没填事实时间，出处显示最晚2026-09-01已经说过',
        }],
      })]),
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    const item = within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes('替代了'))!
    expect(item).toHaveTextContent('重要')
    expect(item).toHaveTextContent('「新说法」替代了「旧说法」的说法')
    expect(item).toHaveTextContent('新说法更晚')
    expect(item).toHaveTextContent('改成两个空格')
    expect(item).toHaveTextContent('没填事实时间，出处显示最晚2026-09-01已经说过')
    fireEvent.click(within(item).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op7' })
  })

  it('整理索引一行；下钻写存档会话数、读不到的出处（展开写原因）、推断的补写稿只列内容', async () => {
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
    expect(runs()[0]).toHaveTextContent('读了 2 个存档会话')
    const unreadable = within(runs()[0]!).getByRole('button', { name: '2 处出处读不到' })
    expect(unreadable.querySelector('svg')).not.toBeNull()
    fireEvent.click(unreadable)
    expect(runs()[0]).toHaveTextContent('「包管理」：会话没了')
    expect(runs()[0]).toHaveTextContent('「提交信息」：读不到（weird）')
    expect(runs()[0]).toHaveTextContent('缩进用两个空格')
    expect(within(runs()[0]!).queryByRole('button', { name: '采纳' })).toBeNull()
  })
})

describe('逐项的后果、依据和改前改后', () => {
  it('写一句后果；展开后写依据（没有时写明没有）和逐字段的改前改后', async () => {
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
    const fold = within(item('包管理')).getByRole('button', { name: '依据和改前改后' })
    // 和本页其它可展开项一样带展开箭头（图标），展开状态写在 aria-expanded 上
    expect(fold).toHaveClass('pm-dreams-fold')
    expect(fold.querySelector('svg')).not.toBeNull()
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    expect(item('包管理')).toHaveTextContent('没有记录依据。')
    expect(item('包管理')).toHaveTextContent('摘要：「用 npm」 → 「用 pnpm」')
    fireEvent.click(within(item('提交信息')).getByRole('button', { name: '依据和改前改后' }))
    expect(item('提交信息')).toHaveTextContent('这条不用了')
  })

  it('改前快照不在、改后之后又改过：分别写明', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['content'], after: {}, afterStates: { content: 'changed' } }], excerpts: [] })] })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '依据和改前改后' }))
    expect(runs()[0]).toHaveTextContent('正文：改前版本已不在 → 之后又改过')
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
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '依据和改前改后' }))
    expect(runs()[0]).toHaveTextContent('事实时间：「2025-01-01」 → 空')
    expect(runs()[0]).toHaveTextContent('失效时间：空 → 「1790000000000」')
    expect(runs()[0]).toHaveTextContent('摘要：「用 npm」 → 现在读不到这条记忆')
    expect(runs()[0]).not.toHaveTextContent('之后又改过')
    expect(runs()[0]).not.toHaveTextContent('改前版本已不在')
  })

  it('上一个发布版的进程（没有字段状态）：缺的改前改后写读不到，不猜成之后又改过', async () => {
    renderDreams({ report: reportResult([run({ names, changes: [change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['factTime'], before: {}, after: {} }], excerpts: [] })] })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '依据和改前改后' }))
    expect(runs()[0]).toHaveTextContent('事实时间：读不到 → 读不到')
  })

  it('英文界面：空和读不到也有对应说法', async () => {
    renderDreams({
      locale: 'en',
      report: reportResult([run({ names, changes: [change({ details: [{ memoryId: 'm1', kind: 'edit', fields: ['factTime', 'summary'], before: { summary: 'npm' }, beforeStates: { factTime: 'empty' }, after: {}, afterStates: { factTime: 'empty', summary: 'unreadable' } }], excerpts: [] })] })]),
    })
    const run0 = await screen.findByRole('region', { name: 'Runs' })
    fireEvent.click(await within(run0).findByRole('button', { name: 'Evidence and before/after' }))
    expect(run0).toHaveTextContent('fact time: empty → empty')
    expect(run0).toHaveTextContent('summary: "npm" → can\'t read this memory now')
  })

  it('下钻推断出的补写稿：写内容、理由和依据', async () => {
    renderDreams({
      report: reportResult([run({
        names,
        drill: { drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [], proposals: [{ memoryId: 'm5', kind: 'inferred', content: '缩进用两个空格', reason: '对话里提过两次', excerpts: [{ sessionId: 's1', seq: 2, speaker: 'user', text: '还是两个空格吧' }] }] },
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('缩进用两个空格') })
    expect(runs()[0]).toHaveTextContent('对话里提过两次')
    expect(runs()[0]).toHaveTextContent('还是两个空格吧')
  })
})

describe('撤销入口', () => {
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

  it('直接补记的、矛盾处理组过了保留期：不给撤销，写过期', async () => {
    const created = draftItem({ id: 'c', action: 'corroborated', receiptOp: 'op5', memoryId: 'm1', draft: undefined, draftState: undefined, isAdoptable: false, blockReason: 'expired' })
    renderDreams({
      report: reportResult([run({
        names, changes: [change({ op: 'op5', memoryId: 'm1', kind: 'corroborate', isUndoable: false, blockReason: 'expired' })],
        results: [{ group: 'g1', op: 'op7', ops: ['op7'], isUndoable: false, blockReason: 'expired', fromKind: 'conflict', change: 'state-change', newer: 'm4', older: 'm3', reason: '新说法更晚', excerpts: [] }],
        review: reviewOf([created]),
      })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('替代了') })
    expect(within(item('替代了')).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(item('替代了')).toHaveTextContent('改前版本已超过 14 天，撤不了')
    expect(within(item('给「包管理」补上出处')).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(item('给「包管理」补上出处')).toHaveTextContent('改前版本已超过 14 天，撤不了')
  })

  it('只补回历史版本的运行：下钻逐项写内容和依据、能单撤，也有「撤销这次全部」；撤过的写已撤销', async () => {
    const filled = { memoryId: 'm1', kind: 'recovered', gap: 'fact-gap', opId: 'op_v', receiptOp: 'op_v', excerpts: [{ sessionId: 's1', seq: 3, speaker: 'user', text: '以前用的是 npm' }] }
    const { commands } = renderDreams({
      report: reportResult([run({ names, drill: { drills: 2, archivedSessionsRead: 0, unreadable: [], proposals: [], filled: [filled, { ...filled, memoryId: 'm2', opId: 'op_w', receiptOp: undefined, isUndone: true }] } })]),
    })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('补回了「包管理」的一个历史版本') })
    expect(within(runs()[0]!).getByRole('button', { name: '撤销这次全部' })).toBeInTheDocument()
    expect(item('补回了「包管理」')).toHaveTextContent('以前用的是 npm')
    expect(runs()[0]).not.toHaveTextContent('这次没有改动')
    expect(item('补回了「提交信息」')).toHaveTextContent('已撤销')
    fireEvent.click(within(item('补回了「包管理」')).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op_v' })
  })

  it('只有自动补出处的运行：计数算上补出处，不写这次没有改动', async () => {
    const corroborated = draftItem({ id: 'k', action: 'corroborated', receiptOp: 'op6', memoryId: 'm1', draft: undefined, draftState: undefined, isAdoptable: false })
    renderDreams({ report: reportResult([run({ names, changes: [change({ op: 'op6', kind: 'corroborate' })], review: reviewOf([corroborated]) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('补出处 1 条') })
    expect(runs()[0]).not.toHaveTextContent('这次没有改动')
  })

  it('整批撤销要动别的项目：原位问一句，「继续处理」带上跨项目确认重发', async () => {
    const { commands } = renderDreams({
      report: reportResult([run({ names, changes: [change()] })]),
      respond: c => c.cmd === 'undo' && c.allowCrossWorkspace !== true ? { ok: false, cmd: 'undo', code: 'cross-workspace', rejected: [{ id: 'm1', workspacePath: '/w/blog' }] } : undefined,
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销这次全部' }))
    fireEvent.click(within(screen.getByRole('group', { name: /撤销这次运行的全部改动/ })).getByRole('button', { name: '撤销' }))
    fireEvent.click(await within(runs()[0]!).findByRole('button', { name: '继续处理' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', allowCrossWorkspace: true })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已整批撤销') })
  })

  const blockedOn = (op: string): MemoryCommandResult => ({ ok: false, code: 'stale', detail: 'x', undoBlock: { op, memoryId: 'm2', reason: 'changed' } })
  const cases: Array<[string, Partial<DreamsRunReport>, string]> = [
    ['矛盾处理组', { results: [{ group: 'g1', op: 'op7', ops: ['op7', 'op8'], isUndoable: true, fromKind: 'conflict', change: 'state-change', newer: 'm2', older: 'm3', reason: '新说法更晚', excerpts: [] }] }, '替代了'],
    ['成组改动的第二条回执', { changes: [change({ op: 'op7', memoryId: 'm2', kind: 'merge', group: 'g2', ops: ['op7', 'op8'] })] }, '已合并'],
    ['回看补记写下的', { changes: [change({ op: 'op8', memoryId: 'm2', kind: 'create' })], review: reviewOf([draftItem({ id: 'c', action: 'created', receiptOp: 'op8', memoryId: 'm2', draft: undefined, draftState: undefined, isAdoptable: false })]) }, '已补记'],
    ['下钻补回的', { drill: { drills: 1, archivedSessionsRead: 0, unreadable: [], proposals: [], filled: [{ memoryId: 'm2', kind: 'recovered', opId: 'op8', receiptOp: 'op8', excerpts: [] }] } }, '补回了'],
  ]
  for (const [name, o, text] of cases) {
    it(`整批撤销被${name}挡住：点名称展开这次运行、焦点落到那一项`, async () => {
      renderDreams({
        report: reportResult([run({ entryId: 'pd_new', at: NOW, changes: [change({ op: 'op0' })], names }), run({ names, ...o })]),
        respond: c => c.cmd === 'undo' ? blockedOn('op8') : undefined,
      })
      await waitFor(() => { expect(runs()).toHaveLength(2) })
      fireEvent.click(within(runs()[1]!).getByRole('button', { name: '撤销这次全部' }))
      fireEvent.click(within(screen.getByRole('group', { name: /撤销这次运行的全部改动/ })).getByRole('button', { name: '撤销' }))
      const note = await within(runs()[1]!).findByRole('alert')
      fireEvent.click(within(note).getByRole('button', { name: '提交信息' }))
      expect(head(runs()[1]!)).toHaveAttribute('aria-expanded', 'true')
      const target = within(runs()[1]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!
      expect(target).toHaveFocus()
    })
  }
})

describe('整批撤销', () => {
  const withCreate = () => reportResult([run({ changes: [change(), change({ op: 'op2', memoryId: 'm2', kind: 'create' })], names })])

  it('先原位确认（写新建几条会删掉、几天内能找回），取消什么都不发、焦点回到按钮；确认后发 undo，做成标已整批撤销并写没撤的处数', async () => {
    const { commands } = renderDreams({ report: withCreate(), respond: c => c.cmd === 'undo' ? { ok: true, cmd: 'undo', undoSkipped: 2 } : undefined })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销这次全部' }))
    const confirm = screen.getByRole('group', { name: '撤销这次运行的全部改动？新建的 1 条会删掉，14 天内可在最近删除找回。' })
    expect(within(confirm).getByRole('button', { name: '取消' })).toHaveFocus()
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }))
    expect(within(runs()[0]!).getByRole('button', { name: '撤销这次全部' })).toHaveFocus()
    expect(commands().some(c => c.cmd === 'undo')).toBe(false)
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销这次全部' }))
    fireEvent.click(within(screen.getByRole('group', { name: /撤销这次运行的全部改动/ })).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual<MemoryCommand>({ cmd: 'undo', decisionId: 'pd_run1' })
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已整批撤销') })
    expect(runs()[0]).toHaveTextContent('2 处之后又改过，没撤')
  })

  it('没有新建的：确认里省掉后半句', async () => {
    renderDreams({ report: reportResult([run({ changes: [change()], names })]) })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销这次全部' }))
    expect(screen.getByRole('group', { name: '撤销这次运行的全部改动？' })).toBeInTheDocument()
  })

  it('撤销之后条目没了（没有补记报告的运行）：这次停留期间仍列着、标已整批撤销', async () => {
    let isUndone = false
    renderDreams({
      report: () => reportResult(isUndone ? [] : [run({ changes: [change()], names })]),
      respond: (c) => { if (c.cmd === 'undo') { isUndone = true; return { ok: true, cmd: 'undo' } } return undefined },
    })
    await waitFor(() => { expect(runs()).toHaveLength(1) })
    fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销这次全部' }))
    fireEvent.click(within(screen.getByRole('group', { name: /撤销这次运行的全部改动/ })).getByRole('button', { name: '撤销' }))
    await waitFor(() => { expect(head(runs()[0]!)).toHaveTextContent('已整批撤销') })
  })

  const blocks: Array<['changed' | 'expired' | 'kept-third-party', string]> = [
    ['changed', '没有撤：「提交信息」在这次运行之后又改过。可以先逐项撤其余的。'],
    ['expired', '没有撤：「提交信息」的改前版本已超过 14 天。可以先逐项撤其余的。'],
    ['kept-third-party', '没有撤：「提交信息」刚在别处又改过。可以先逐项撤其余的。'],
  ]
  for (const [reason, text] of blocks) {
    it(`被挡住（${reason}）：说卡在哪一项，名称点了把焦点放到那一项`, async () => {
      const blocked: MemoryCommandResult = { ok: false, code: 'stale', detail: 'x', undoBlock: { op: 'op2', memoryId: 'm2', reason } }
      renderDreams({ report: withCreate(), respond: c => c.cmd === 'undo' ? blocked : undefined })
      await waitFor(() => { expect(runs()).toHaveLength(1) })
      fireEvent.click(within(runs()[0]!).getByRole('button', { name: '撤销这次全部' }))
      fireEvent.click(within(screen.getByRole('group', { name: /撤销这次运行的全部改动/ })).getByRole('button', { name: '撤销' }))
      const note = await within(runs()[0]!).findByRole('alert')
      expect(note).toHaveTextContent(text)
      // 琥珀圆点那套提示：标记在句首，句子和运行正文一样缩进
      expect(note.querySelector('[data-pm-marker="pending"]')).not.toBeNull()
      expect(note).toHaveClass('pm-dreams-blocked')
      fireEvent.click(within(note).getByRole('button', { name: '提交信息' }))
      const target = within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes('已新建「提交信息」'))!
      expect(target).toHaveFocus()
    })
  }
})

describe('回看补记', () => {
  it('交给你的稿还开着：那一行只有名称和原话，不留空的状态行', async () => {
    renderDreams({ report: reportResult([run({ review: reviewOf([draftItem()]) })]) })
    const row = await waitFor(() => within(screen.getByRole('region', { name: '运行记录' })).getAllByRole('listitem').find(li => li.textContent?.includes('交给你：「提交信息用英文」'))!)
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
      await waitFor(() => { expect(runs()[0]).toHaveTextContent('会话「重构 runner」') })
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
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('处理了一条（teleported）') })
    const row = within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes('交给你'))!
    expect(row).toHaveTextContent('读不懂这份稿的状态（mystery）')
    expect(row).toHaveTextContent('用户要求提交信息一律用英文写。')
  })

  it('采纳过、忽略过的稿在运行记录里照列稿正文', async () => {
    const items = [draftItem({ id: 'h1', draftState: 'dismissed', isAdoptable: false })]
    renderDreams({ report: reportResult([run({ names, review: reviewOf(items) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('已忽略') })
    expect(runs()[0]).toHaveTextContent('用户要求提交信息一律用英文写。')
  })

  it('没标题的会话写未命名会话加 id 前 8 位；不认识的代码用等宽字', async () => {
    renderDreams({ report: reportResult([run({ review: { sessions: [{ sessionId: 'abcdef1234567', state: 'weird' }], items: [] } })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('会话「未命名会话 abcdef12」') })
    expect(runs()[0]!.querySelector('code')).toHaveTextContent('weird')
  })

  it('步骤级读不到：小段上方写这次一个会话都没读', async () => {
    renderDreams({ report: reportResult([run({ review: { unavailable: { reason: 'archive-unknown' }, sessions: [], items: [] } })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('读不到哪些会话已存档，这次一个会话都没读。') })
  })

  it('每条的写法：补记能撤、撤过的写已撤销、采纳后又撤的写不能再采纳、忽略的写已忽略；不写「已证实」', async () => {
    const items = [
      draftItem({ id: 'c', action: 'created', receiptOp: 'op5', memoryId: 'm2', draft: undefined, draftState: undefined, isAdoptable: false }),
      draftItem({ id: 'k', action: 'corroborated', receiptOp: 'op6', memoryId: 'm1', draft: undefined, draftState: undefined, isAdoptable: false, isUndone: true }),
      draftItem({ id: 'a', action: 'already-anchored', memoryId: 'm5', draft: undefined, draftState: undefined, isAdoptable: false }),
      draftItem({ id: 's', action: 'skipped', reason: 'too-short', draft: undefined, draftState: undefined, isAdoptable: false }),
      draftItem({ id: 'h1', draftState: 'adopted', receiptOp: 'op8', memoryId: 'm9', isUndone: true, isAdoptable: false }),
      draftItem({ id: 'h2', draftState: 'dismissed', isAdoptable: false, draft: { ...draftItem().draft!, name: '另一份稿' } }),
    ]
    const { commands } = renderDreams({ report: reportResult([run({ names, changes: [change({ op: 'op5', memoryId: 'm2', kind: 'create' })], review: reviewOf(items) })]) })
    await waitFor(() => { expect(runs()[0]).toHaveTextContent('已补记「提交信息」') })
    const item = (text: string) => within(runs()[0]!).getAllByRole('listitem').find(li => li.textContent?.includes(text))!
    expect(item('给「包管理」补上出处')).toHaveTextContent('已撤销')
    expect(item('「缩进」已有这段出处')).toBeDefined()
    expect(item('跳过：too-short')).toBeDefined()
    expect(item('交给你：「提交信息用英文」')).toHaveTextContent('采纳后又撤销了，这份稿不能再采纳。')
    expect(item('交给你：「另一份稿」')).toHaveTextContent('已忽略')
    expect(runs()[0]).not.toHaveTextContent('已证实')
    fireEvent.click(within(item('已补记「提交信息」')).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op5' })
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
