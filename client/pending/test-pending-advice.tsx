import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type AdviceType, type HealthView, type MemoryCard, type MemoryCommand, type MemoryCommandResult, type PendingItem } from '../../src/gui/contract.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { ALL_SCOPE, createNavStore, type PageScope } from '../nav.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { DecisionBlock } from './DecisionBlock.tsx'
import { PendingTab } from './PendingTab.tsx'
import { SESSION, config, horizontal, secret, tidy, view, setup, directLabels, openOther, pickDirect, rowLabels } from './test-pending.tsx'


// —— 建议关注：卡片不着色、动作按问题类型；删除走 forget，含密钥改走彻底删除确认 ——

describe('待处理：建议关注', () => {
  const advice = (type: AdviceType, id: string, overrides: Partial<MemoryCard> = {}): PendingItem => ({
    kind: 'advice', level: 'advice', type, memories: [memory({ id, name: `记忆 ${id}`, filePath: `/m/app/${id}.md`, digest: `sha1:${id}`, ...overrides })],
  })
  const expired = advice('expired', 'e1', { validTo: NOW - 1 })
  const stale = advice('stale', 's1', { lastConfirmedAt: new Date(2026, 5, 1).getTime() })
  const bloat = advice('bloat', 'b1')
  const orphan = advice('orphan', 'o1')
  const baselineDup = advice('redundancy', 'rb')
  const toGlobal = advice('misplaced', 'mu')
  const toProject = advice('misplaced', 'md', { scope: 'global', workspacePath: undefined, filePath: '/m/global/md.md' })
  const unclear = advice('unclear', 'u1')
  const duplicates = [
    memory({ id: 'r1', name: 'pg-real', content: '左边的内容。', filePath: '/m/app/r1.md', digest: 'sha1:r1' }),
    memory({ id: 'r2', name: 'pg-mock', content: '右边的内容。', filePath: '/m/app/r2.md', digest: 'sha1:r2' }),
  ]
  const pair: PendingItem = { kind: 'advice', level: 'advice', type: 'redundancy', memories: duplicates }
  const layer = { kind: 'workspace', workspacePath: '/w/app' } as const
  const groupOf = () => screen.getByRole('region', { name: /^建议关注/ })
  const cardOf = (title: string) => screen.getByRole('heading', { level: 3, name: title }).closest('article')!
  /** 原位确认里的「删除」。 */
  const confirmIn = (scope: HTMLElement, question = '删除这条？') => within(within(scope).getByRole('group', { name: question })).getByRole('button', { name: '删除' })
  /** 「其他处理」没展开就先展开，再点「直接处理」里的一项。 */
  const pickInPanel = (label: string, scope: HTMLElement) => {
    if (within(scope).queryByRole('group', { name: '直接处理' }) === null) fireEvent.click(within(scope).getByRole('button', { name: '其他处理' }))
    fireEvent.click(within(within(scope).getByRole('group', { name: '直接处理' })).getByRole('button', { name: label }))
  }

  const second = advice('stale', 's2')
  const batchEntry = () => screen.queryByRole('button', { name: '批量确认' })

  it('建议关注混有其他建议时，至少两张很久没确认才出批量确认', () => {
    const { gateway } = setup([bloat, stale])
    expect(batchEntry()).toBeNull()
    act(() => { gateway.setView('pending', view(bloat, stale, second)) })
    expect(batchEntry()?.closest('header')).toHaveTextContent('建议关注 3')
  })

  it('体检页展开建议关注后也能批量确认', () => {
    const gateway = createFakeGateway({ session: SESSION, config })
    renderInShell(
      <DecisionBlock nav={createNavStore()} session={SESSION} scope={layer} source="checkup" now={NOW}
        pendingState={{ status: 'ready', data: view(stale, second) }} checkups={undefined} seen={{ checkups: [] }} />,
      gateway,
    )
    expect(batchEntry()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^建议关注/ }))
    expect(batchEntry()).toBeInTheDocument()
  })

  const startBatch = () => fireEvent.click(batchEntry()!)
  const confirmButton = () => screen.getByRole('button', { name: '确认仍然有效' })

  it('进入批量确认后展开整档，只勾上很久没确认的卡，焦点落在取消', () => {
    setup([stale, bloat, expired, orphan, unclear, second])
    expect(screen.getAllByRole('article')).toHaveLength(5)
    startBatch()
    expect(screen.getAllByRole('article')).toHaveLength(6)
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
    for (const id of ['s1', 's2']) {
      const pick = screen.getByRole('checkbox', { name: `选中「记忆 ${id}」` })
      expect(pick).toBeChecked()
      expect(pick.closest('.pm-pending-head')?.querySelector('.pm-marker')).toBeNull()
    }
    expect(rowLabels(cardOf('内容过长'))).toEqual(['其他处理', '按建议处理'])
    const bar = screen.getByRole('group', { name: '很久没确认的批量操作' })
    expect(bar).toHaveTextContent('已选 2 条')
    expect(within(bar).getAllByRole('button').map(b => b.textContent)).toEqual(['取消', '确认仍然有效'])
    expect(within(bar).getByRole('button', { name: '取消' })).toHaveFocus()
    expect(confirmButton()).toHaveClass('pm-btn--primary')
  })

  it('取消批量确认后恢复图标和入口，不发命令', () => {
    const { commands } = setup([stale, second])
    startBatch()
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(groupOf().querySelectorAll('.pm-pending-head .pm-marker')).toHaveLength(2)
    expect(batchEntry()).toHaveFocus()
    expect(commands()).toEqual([])
  })

  const global = advice('stale', 'g', { scope: 'global', workspacePath: undefined, filePath: '/m/global/g.md' })
  const submitBatch = async () => { await act(async () => { fireEvent.click(confirmButton()) }) }

  const confirmations = (failedId?: string, reason?: 'not-found' | 'cross-workspace') => (c: MemoryCommand): MemoryCommandResult => c.cmd === 'confirm-memories'
    ? { ok: true, cmd: c.cmd, confirmMemories: c.items.map(({ memoryId }) => ({ memoryId, outcome: memoryId === failedId ? reason! : 'confirmed' })) }
    : { ok: true, cmd: c.cmd }

  it('批量确认只发一次，重新勾选仍按卡片顺序逐条带层，不预先授权跨项目', async () => {
    const { commands } = setup([global, second, stale], { respond: confirmations() })
    startBatch()
    const first = screen.getByRole('checkbox', { name: '选中「记忆 g」' })
    fireEvent.click(first)
    fireEvent.click(screen.getByRole('checkbox', { name: '选中「记忆 s2」' }))
    fireEvent.click(first)
    expect(screen.getByText('已选 2 条')).toBeInTheDocument()
    await submitBatch()
    expect(commands()).toStrictEqual([{ cmd: 'confirm-memories', items: [
      { memoryId: 'g', layer: { kind: 'global' } }, { memoryId: 's1', layer },
    ] }])
  })

  it('批量确认成功后只剩结果行，刷新到零张仍保留汇总、原顺序和单条说明，不出撤销和入口', async () => {
    const { gateway } = setup([stale, second], { respond: confirmations() })
    startBatch()
    await submitBatch()
    act(() => { gateway.setView('pending', view()) })
    expect(batchEntry()).toBeNull()
    expect(screen.getByText('确认了 2 条。').closest('header')).toHaveTextContent('建议关注')
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
    const results = screen.getAllByRole('article')
    expect(results.map(r => r.querySelector('[data-memory-id]')?.getAttribute('data-memory-id'))).toEqual(['s1', 's2'])
    for (const result of results) {
      expect(result).toHaveTextContent('已确认仍然有效')
      expect(result).toHaveTextContent('确认时间已更新，这条不再算作很久没确认。')
    }
  })

  it('批量确认中一条已在别处删除，刷新后只在汇总里计入没确认的条数', async () => {
    const { gateway } = setup([stale, second, global], { respond: confirmations('s2', 'not-found') })
    startBatch()
    await submitBatch()
    expect(screen.getByText('这条记忆已不在了。').closest('article')?.querySelector('[data-memory-id]')).toHaveAttribute('data-memory-id', 's2')
    act(() => { gateway.setView('pending', view()) })
    expect(screen.getByText('确认了 2 条；1 条没确认。')).toBeInTheDocument()
    expect(screen.getAllByText('已确认仍然有效')).toHaveLength(2)
    expect(screen.queryByText('这条记忆已不在了。')).toBeNull()
    expect(document.querySelector('[data-memory-id="s2"]')).toBeNull()
  })

  it('批量确认整条命令没做成时，汇总写明都没确认成、可以再试', async () => {
    setup([stale, second], { respond: c => ({ ok: false, cmd: c.cmd, code: 'write-failed', message: '写入失败' }) as MemoryCommandResult })
    startBatch()
    await submitBatch()
    expect(screen.getByText('2 条都没确认成，可以再试一次。')).toBeInTheDocument()
  })

  it('批量确认留下其他项目的卡，单独处理时仍需用户确认跨项目操作', async () => {
    const other = advice('stale', 'other', { workspacePath: '/w/blog', filePath: '/m/blog/other.md' })
    const otherRef = { memoryId: 'other', layer: { kind: 'workspace', workspacePath: '/w/blog' } }
    const batch = confirmations('other', 'cross-workspace')
    const { gateway, commands } = setup([stale, other, global], {
      respond: c => c.cmd === 'confirm' && !c.allowCrossWorkspace
        ? { ok: false, cmd: c.cmd, code: 'cross-workspace', rejected: [{ id: 'other', workspacePath: '/w/blog' }] }
        : batch(c),
    })
    startBatch()
    await submitBatch()
    act(() => { gateway.setView('pending', view(other)) })
    expect(batchEntry()).toBeNull()
    expect(screen.getByText('确认了 2 条；1 条没确认。')).toBeInTheDocument()
    const cards = screen.getAllByRole('article')
    expect(cards.map(r => r.querySelector('[data-memory-id]')?.getAttribute('data-memory-id'))).toEqual(['s1', 'other', 'g'])
    expect(screen.getAllByText('已确认仍然有效')).toHaveLength(2)
    expect(cards[1]).toHaveTextContent('这条记忆属于其他项目，请单独处理。')
    expect(commands()).toStrictEqual([{ cmd: 'confirm-memories', items: [
      { memoryId: 's1', layer }, otherRef, { memoryId: 'g', layer: { kind: 'global' } },
    ] }])
    await act(async () => { fireEvent.click(within(cards[1]!).getByRole('button', { name: '按建议处理' })) })
    expect(commands()[1]).toStrictEqual({ cmd: 'confirm', ...otherRef })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '继续处理' })) })
    expect(commands()[2]).toStrictEqual({ cmd: 'confirm', ...otherRef, allowCrossWorkspace: true })
  })

  it('批量确认超过 100 条时写明上限并拦住提交，减到 100 条就能确认', () => {
    const { commands } = setup(Array.from({ length: 101 }, (_, i) => advice('stale', `m${i}`)))
    startBatch()
    const bar = within(screen.getByRole('group', { name: '很久没确认的批量操作' }))
    const submit = bar.getByRole('button', { name: '确认仍然有效' })
    expect(bar.getByRole('status')).toHaveTextContent('已选 101 条 · 一次最多确认 100 条')
    expect(submit).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(submit)
    expect(commands()).toEqual([])
    fireEvent.click(screen.getByRole('checkbox', { name: '选中「记忆 m0」' }))
    expect(bar.getByRole('status')).toHaveTextContent(/^已选 100 条$/)
    expect(submit).not.toHaveAttribute('aria-disabled')
  })

  it('批量确认后刷新出同 id 的另一层，保留已确认的结果，另一层仍可处理', async () => {
    const { gateway } = setup([global, second], { respond: confirmations() })
    startBatch()
    await submitBatch()
    act(() => { gateway.setView('pending', view(advice('stale', 'g', { name: '项目副本' }))) })
    expect(screen.getAllByText('已确认仍然有效')).toHaveLength(2)
    expect(screen.getByRole('button', { name: '打开文件「项目副本」' })).toBeInTheDocument()
    expect(screen.queryByText('都处理完了')).toBeNull()
  })

  it('批量确认只勾的一条已被删除，刷新后没有建议卡也能看到失败条数', async () => {
    const { gateway } = setup([stale, second], { respond: confirmations('s1', 'not-found') })
    startBatch()
    fireEvent.click(screen.getByRole('checkbox', { name: '选中「记忆 s2」' }))
    await submitBatch()
    act(() => { gateway.setView('pending', view()) })
    expect(screen.getByText('1 条没确认。')).toBeInTheDocument()
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('建议关注一档排在最后，档名带条数；卡片不着色，标题前是这一档的空心圈', () => {
    setup([secret, horizontal, expired, stale, bloat, orphan])
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['严重 1', '需处理 1', '建议关注 4'])
    expect(within(groupOf()).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual([
      '已过有效期', '很久没确认', '内容过长', '指向的旧记忆已不在',
    ])
    // 卡片只带中性的基础样式类和留出图标列的修饰类，没有着色一类的修饰类；标题前是和档名前一样的空心圈
    const cards = within(groupOf()).getAllByRole('article')
    expect(cards).toHaveLength(4)
    for (const card of cards) expect([...card.classList]).toEqual(['pm-pending-item', 'pm-pending-item--marked'])
    for (const card of cards) expect([...card.querySelectorAll('.pm-marker')].map(m => m.getAttribute('data-pm-marker'))).toEqual(['notice'])
  })

  // 卡底一行靠右：次按钮「其他处理」在前，主按钮「按建议处理」在最右；「打开文件」是信息行末尾的图标
  it.each([
    ['已过有效期', expired, true, ['保留，不再提醒']],
    ['很久没确认', stale, false, ['删除这条']],
    ['内容过长', bloat, true, ['自己动手改']],
    ['和指令文件重复', baselineDup, true, ['保留，不再提醒']],
    ['放错层', toGlobal, true, ['保留，不再提醒']],
    ['放错层', toProject, true, ['保留，不再提醒']],
    ['表述不清', unclear, true, ['自己动手改']],
  ] as const)('%s：卡底「其他处理」「按建议处理」，其余动作按问题类型收在「直接处理」里；能忽略的在标题行右上角放叉「不再提醒」', (title, item, isDismissible, direct) => {
    setup([item])
    const id = item.kind === 'advice' ? item.memories[0]!.id : ''
    expect(cardOf(title).querySelector(`[data-memory-id="${id}"]`)).not.toBeNull()
    expect(within(cardOf(title)).getByRole('button', { name: `打开文件「记忆 ${id}」` })).toHaveClass('pm-open-file')
    expect(rowLabels(cardOf(title))).toEqual(['其他处理', '按建议处理'])
    const dismiss = cardOf(title).querySelector('.pm-pending-head .pm-dismiss')
    expect(dismiss === null ? null : dismiss.getAttribute('aria-label')).toBe(isDismissible ? '不再提醒' : null)
    const [other, primary] = cardOf(title).querySelectorAll('.pm-unified-actions > button')
    expect(primary).toHaveClass('pm-btn--primary')
    expect(other).not.toHaveClass('pm-btn--primary')
    for (const b of [primary!, other!]) expect(b.classList.contains('pm-btn--quiet')).toBe(false)
    openOther(cardOf(title))
    expect(directLabels()).toEqual([...direct])
  })

  it('指向的旧记忆已不在：动作行照旧只有「打开文件」（幽灵），右上角放叉「不再提醒」', () => {
    setup([orphan])
    const row = cardOf('指向的旧记忆已不在').querySelector('.pm-pending-actions')!
    expect([...row.querySelectorAll('button')].map(b => b.textContent)).toEqual(['打开文件'])
    expect(row.querySelector('button')).toHaveClass('pm-btn--ghost')
    expect(cardOf('指向的旧记忆已不在').querySelector('.pm-pending-head .pm-dismiss')?.getAttribute('aria-label')).toBe('不再提醒')
  })

  it('叉「不再提醒」发 ignore-advice（类型 + 每条记忆的层和卡片版本），原位换成结果卡；撤销发 unignore-advice，撤销后回到原卡片', async () => {
    const { gateway, commands } = setup([bloat])
    fireEvent.click(within(cardOf('内容过长')).getByRole('button', { name: '不再提醒' }))
    await screen.findByText('不再扣分；内容改了会重新提醒。')
    expect(screen.getByText('不再扣分；内容改了会重新提醒。').closest('article')).toHaveTextContent('不再提醒')
    // 视图重写后这一项不在了，结果卡照旧留在原位
    act(() => { gateway.setView('pending', view()) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    const base = { updatedAt: bloat.kind === 'advice' ? bloat.memories[0]!.updatedAt : 0, digest: 'sha1:b1' }
    expect(commands()).toEqual([
      { cmd: 'ignore-advice', type: 'bloat', memories: [{ memoryId: 'b1', layer, base }] },
      { cmd: 'unignore-advice', type: 'bloat', memoryIds: ['b1'] },
    ])
    act(() => { gateway.setView('pending', view(bloat)) })
    expect(within(cardOf('内容过长')).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
    expect(screen.queryByText('不再扣分；内容改了会重新提醒。')).toBeNull()
  })

  it('内容重复的一对：A、B 两栏只有信息行末尾的「打开文件」图标，删除 A / 删除 B 在「其他处理」的「直接处理」里', () => {
    setup([pair])
    const card = cardOf('内容重复')
    expect(['记忆 A', '记忆 B'].map(side => within(within(card).getByRole('region', { name: side })).getAllByRole('button').map(b => b.getAttribute('aria-label')))).toEqual([
      ['打开文件「pg-real」'], ['打开文件「pg-mock」'],
    ])
    openOther(card)
    expect(directLabels()).toEqual(['删除 A', '删除 B'])
  })

  it('内容重复的一组：标题行右上角一个叉「不再提醒」，带上整组的记忆 id', async () => {
    const { commands } = setup([pair])
    const ignore = within(cardOf('内容重复')).getByRole('button', { name: '不再提醒' })
    expect(ignore).toHaveClass('pm-dismiss')
    expect(ignore.closest('.pm-pending-head')).not.toBeNull()
    fireEvent.click(ignore)
    await screen.findByText('不再扣分；内容改了会重新提醒。')
    expect(commands()).toEqual([{ cmd: 'ignore-advice', type: 'redundancy', memories: duplicates.map(m => ({ memoryId: m.id, layer, base: { updatedAt: m.updatedAt, digest: m.digest } })) }])
    // 结果卡两条都显示，不只左边那条
    const result = screen.getByText('不再扣分；内容改了会重新提醒。').closest('article')!
    expect(within(result).getByText('左边的内容。')).toBeInTheDocument()
    expect(within(result).getByText('右边的内容。')).toBeInTheDocument()
  })

  it('建议块按情形写建议和理由，后果写在卡底按钮左边：和指令文件重复、该放全局、只和项目有关、表述不清、内容过长', () => {
    setup([baselineDup, toGlobal, toProject, unclear, bloat])
    const cardAt = (title: string, n = 0) => screen.getAllByRole('heading', { level: 3, name: title })[n]!.closest('article')!
    const planOf = (title: string, n = 0) => [...cardAt(title, n).querySelectorAll('.pm-plan-sec')].map(sec => sec.textContent)
    const afterOf = (title: string, n = 0) => cardAt(title, n).querySelector('.pm-unified-actions > .pm-unified-consequence')?.textContent
    expect(planOf('和指令文件重复')).toEqual(['建议：删除这条。', '理由：指令文件（AGENTS.md 等）里已经写了同样的内容，这条留着只会重复带入。'])
    expect(afterOf('和指令文件重复')).toBe('删掉的 14 天内可在「最近删除」恢复。')
    expect(planOf('放错层', 0)).toEqual(['建议：提升为全局。', '理由：它看起来对所有项目都适用，现在只放在 app 里。'])
    expect(afterOf('放错层', 0)).toBe('所有项目都会带入它，可以撤销。')
    expect(planOf('放错层', 1)).toEqual(['建议：移到 app。', '理由：它看起来只和某个项目有关，放在全局会被带进每个项目的对话。'])
    expect(afterOf('放错层', 1)).toBe('以后只在这个项目里带入，可以撤销。')
    expect(planOf('表述不清')).toEqual(['建议：让模型把缺的背景、对象或条件写清楚。', '理由：换一个没有上下文的新对话，Agent 很难照这条去做。原文没写的背景模型补不上，可以在「其他处理」里写给它。'])
    expect(afterOf('表述不清')).toBe('会先出稿给你看对照，确认后才改。')
    expect(planOf('内容过长')).toEqual(['建议：让模型把它压缩成要点。', '理由：正文 45 字，超过 2,000 字的上限，带入对话时占用较多。'])
    expect(afterOf('内容过长')).toBe('会先出稿给你看对照，确认后才改。')
  })

  it('内容重复的两条在同一张卡上左右并排（A / B），各自「打开文件」；「其他处理」里删除 B 发 forget（带层）', async () => {
    const { gateway, commands } = setup([pair])
    const card = cardOf('内容重复')
    expect([...card.querySelectorAll('.pm-plan-sec')].map(sec => sec.textContent)).toEqual(['建议：把两条合成一条，各自独有的信息都留下。'])
    expect(card.querySelector('.pm-unified-actions > .pm-unified-consequence')).toHaveTextContent('会先出稿给你看对照，确认后才改；被并入的那条进最近删除。')
    const left = within(card).getByRole('region', { name: '记忆 A' })
    const right = within(card).getByRole('region', { name: '记忆 B' })
    expect(within(left).getByText('左边的内容。')).toBeInTheDocument()
    expect(within(right).getByText('右边的内容。')).toBeInTheDocument()
    expect(within(card).getAllByRole('button').map(b => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['不再提醒', '打开文件「pg-real」', '打开文件「pg-mock」', '其他处理', '按建议处理'])

    await act(async () => { fireEvent.click(within(right).getByRole('button', { name: '打开文件「pg-mock」' })) })
    expect(gateway.opened).toEqual([{ path: '/m/app/r2.md' }])
    pickDirect('删除 B', card)
    expect(commands()).toEqual([])
    fireEvent.click(within(within(card).getByRole('group', { name: 'B 进最近删除。' })).getByRole('button', { name: '删除' }))
    await screen.findByText('已删除')
    expect(commands()).toEqual([{ cmd: 'forget', memoryId: 'r2', layer }])
    // 结果卡写明删的是哪一条
    expect(screen.getByText('「pg-mock」可在「最近删除」恢复。')).toBeInTheDocument()
  })

  it('三条以上互相重复：每条一栏，栏名是记忆名，栏里只有「打开文件」；「其他处理」里按名称删', async () => {
    const { commands } = setup([{ kind: 'advice', level: 'advice', type: 'redundancy', memories: [...duplicates, memory({ id: 'r3', name: '第三条', scope: 'global', workspacePath: undefined })] }])
    const card = cardOf('内容重复')
    expect(screen.getByText('这几条内容有重叠。说的是同一件事，留一条就够；其实是不同的事，点右上角不再提醒。')).toBeInTheDocument()
    expect(within(card).getAllByRole('button').map(b => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['不再提醒', '打开文件「pg-real」', '打开文件「pg-mock」', '打开文件「第三条」', '其他处理'])
    // 不能合并（跨了作用域）：卡底只有「其他处理」，没有「合并」
    expect(rowLabels(card)).toEqual(['其他处理'])
    expect(within(card).getByRole('region', { name: '第三条' })).toBeInTheDocument()
    pickDirect('删除「第三条」', card)
    fireEvent.click(within(within(card).getByRole('group', { name: '「第三条」进最近删除。' })).getByRole('button', { name: '删除' }))
    await screen.findByText('已删除')
    expect(commands()).toEqual([{ cmd: 'forget', memoryId: 'r3', layer: { kind: 'global' } }])
  })

  it('内容重复删掉的那条含密钥：原位改问彻底删除，「彻底删除」发 hard-delete 删的还是那一条', async () => {
    const { commands } = setup([pair], {
      respond: command => command.cmd === 'forget'
        ? { ok: false, cmd: command.cmd, code: 'has-secret' }
        : { ok: true, cmd: command.cmd, memoryIds: ['r1'] },
    })
    pickDirect('删除 A', cardOf('内容重复'))
    await act(async () => { fireEvent.click(within(within(cardOf('内容重复')).getByRole('group', { name: 'A 进最近删除。' })).getByRole('button', { name: '删除' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '彻底删除' })) })
    await screen.findByText('已彻底删除')
    expect(commands()).toEqual([{ cmd: 'forget', memoryId: 'r1', layer }, { cmd: 'hard-delete', memoryId: 'r1', layer }])
  })

  it('放错层（项目 → 全局）：「按建议处理」按记忆 id 发 promote-memory（带层），结果可撤销，撤销发 undo', async () => {
    const { commands } = setup([toGlobal], {
      respond: command => command.cmd === 'promote-memory'
        ? { ok: true, cmd: command.cmd, decisionId: 'pd_m', memoryIds: ['mu'], snapshotId: 'snap_1' }
        : { ok: true, cmd: command.cmd },
    })
    fireEvent.click(screen.getByRole('button', { name: '按建议处理' }))
    await screen.findByText('已提升为全局')
    expect(screen.getByText('所有项目都会带入它，之后可以撤销。')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands()).toEqual([{ cmd: 'promote-memory', memoryId: 'mu', layer }, { cmd: 'undo', decisionId: 'pd_m' }])
  })

  it('很久没确认的「按建议处理」（仍然有效）发 confirm（带这条记忆的层），原位换成结果卡', async () => {
    const { commands } = setup([stale])
    fireEvent.click(screen.getByRole('button', { name: '按建议处理' }))
    await screen.findByText('已确认仍然有效')
    expect(commands()).toEqual([{ cmd: 'confirm', memoryId: 's1', layer }])
    expect(screen.getByText('确认时间已更新，这条不再算作很久没确认。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('已过有效期的「按建议处理」（删除）先原位确认，点确认里的「删除」才发 forget（带层），结果写可在最近删除恢复', async () => {
    const { commands } = setup([expired])
    fireEvent.click(screen.getByRole('button', { name: '按建议处理' }))
    expect(commands()).toEqual([])
    fireEvent.click(confirmIn(cardOf('已过有效期')))
    await screen.findByText('已删除')
    expect(commands()).toEqual([{ cmd: 'forget', memoryId: 'e1', layer }])
    expect(screen.getByText('「记忆 e1」可在「最近删除」恢复。')).toBeInTheDocument()
  })

  it('删除后结果行可撤销：撤销发 restore（带层），卡片回来、按钮照旧', async () => {
    const { gateway, commands } = setup([expired, pair])
    fireEvent.click(within(cardOf('已过有效期')).getByRole('button', { name: '按建议处理' }))
    fireEvent.click(confirmIn(cardOf('已过有效期')))
    await screen.findByText('已删除')
    act(() => { gateway.setView('pending', view(pair)) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(within(cardOf('已过有效期')).getByRole('button', { name: '按建议处理' })).toBeInTheDocument()
    // 成对的那张删 B：撤销恢复的是 B 那条
    pickDirect('删除 B', cardOf('内容重复'))
    fireEvent.click(within(within(cardOf('内容重复')).getByRole('group', { name: 'B 进最近删除。' })).getByRole('button', { name: '删除' }))
    await screen.findByText('已删除')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands()).toEqual([
      { cmd: 'forget', memoryId: 'e1', layer },
      { cmd: 'restore', memoryId: 'e1', layer },
      { cmd: 'forget', memoryId: 'r2', layer },
      { cmd: 'restore', memoryId: 'r2', layer },
    ])
  })

  it('删除含密钥的记忆：forget 回 has-secret（什么都没动），原位出现彻底删除确认；取消不发，「彻底删除」发 hard-delete', async () => {
    const { commands } = setup([stale], {
      respond: command => command.cmd === 'forget'
        ? { ok: false, cmd: command.cmd, code: 'has-secret', detail: '记忆 s1 含密钥，删除后不可恢复，未做任何改动' }
        : { ok: true, cmd: command.cmd, memoryIds: ['s1'] },
    })
    pickDirect('删除这条', cardOf('很久没确认'))
    await act(async () => { fireEvent.click(confirmIn(cardOf('很久没确认'), '这条进最近删除。')) })
    const card = cardOf('很久没确认')
    expect(within(card).getByText('这条记忆里有密钥')).toBeInTheDocument()
    expect(within(card).getByText('彻底删除后不进最近删除、不能恢复，以前快照里的副本也会抹掉。')).toBeInTheDocument()
    // 面板还开着：等彻底删除的确认时，直接处理那一排不可用
    expect(within(card).getByRole('button', { name: '删除这条' })).toHaveAttribute('aria-disabled', 'true')
    expect(within(card).queryByText(/记忆 s1 含密钥/)).toBeNull()
    fireEvent.click(within(within(card).getByRole('group', { name: '彻底删除' })).getByRole('button', { name: '取消' }))
    expect(within(card).queryByText('这条记忆里有密钥')).toBeNull()

    pickInPanel('删除这条', card)
    await act(async () => { fireEvent.click(confirmIn(card, '这条进最近删除。')) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '彻底删除' })) })
    await screen.findByText('已彻底删除')
    expect(commands()).toEqual([
      { cmd: 'forget', memoryId: 's1', layer },
      { cmd: 'forget', memoryId: 's1', layer },
      { cmd: 'hard-delete', memoryId: 's1', layer },
    ])
  })

  // 三个场景各自一例：合在一个用例里单例耗时贴着 5 秒上限
  it.each([
    ['已过有效期的「按建议处理」', '已过有效期', (scope: HTMLElement) => { fireEvent.click(within(scope).getByRole('button', { name: '按建议处理' })) }, '删除这条？', '按建议处理'],
    // 「其他处理」里点的删除：确认留在面板里，收起后面板还开着，再点同一项不用重新展开
    ['一对重复的「删除 A」', '内容重复', (scope: HTMLElement) => { pickInPanel('删除 A', scope) }, 'A 进最近删除。', '删除 A'],
    ['一对重复的「删除 B」', '内容重复', (scope: HTMLElement) => { pickInPanel('删除 B', scope) }, 'B 进最近删除。', '删除 B'],
  ] as const)('建议卡的%s：第一下不发命令，原位换成「删除？ 删除 · 取消」；「取消」、Esc 都收起，什么都不发', (_label, title, open, question, entry) => {
    const { commands } = setup([expired, pair])
    const scope = cardOf(title)
    open(scope)
    const confirm = within(within(scope).getByRole('group', { name: question }))
    expect(confirm.getAllByRole('button').map(b => b.textContent)).toEqual(['删除', '取消'])
    expect(confirm.getByRole('button', { name: '取消' })).toHaveFocus()
    fireEvent.click(confirm.getByRole('button', { name: '取消' }))
    expect(within(scope).queryByRole('group', { name: question })).toBeNull()
    open(scope)
    fireEvent.keyDown(within(within(scope).getByRole('group', { name: question })).getByRole('button', { name: '取消' }), { key: 'Escape' })
    expect(within(scope).queryByRole('group', { name: question })).toBeNull()
    expect(within(scope).getByRole('button', { name: entry })).toBeInTheDocument()
    expect(commands()).toEqual([])
  })

  it('建议卡的删除确认：焦点移到别的控件、在确认区外按下指针都收起，什么都不发', () => {
    const { commands } = setup([expired, bloat])
    const card = cardOf('已过有效期')
    fireEvent.click(within(card).getByRole('button', { name: '按建议处理' }))
    const other = within(cardOf('内容过长')).getByRole('button', { name: '打开文件「记忆 b1」' })
    fireEvent.blur(within(card).getByRole('button', { name: '取消' }), { relatedTarget: other })
    expect(within(card).queryByRole('group', { name: '删除这条？' })).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: '按建议处理' }))
    fireEvent.pointerDown(cardOf('内容过长'))
    expect(within(card).queryByRole('group', { name: '删除这条？' })).toBeNull()
    expect(commands()).toEqual([])
  })

  it('「打开文件」打开这条记忆的文件；打不开时卡片里说明', async () => {
    const { gateway } = setup([bloat], { openOk: false })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '打开文件「记忆 b1」' })) })
    expect(gateway.opened).toEqual([{ path: '/m/app/b1.md' }])
    expect(within(cardOf('内容过长')).getByRole('alert')).toHaveTextContent('没能打开文件。')
  })

  it('组内先显示 5 条，其余收进「展开其余 N 条」；点开后全部显示、按钮收起', () => {
    const many = Array.from({ length: 7 }, (_, i) => advice('bloat', `b${i}`))
    setup(many)
    expect(within(groupOf()).getAllByRole('article')).toHaveLength(5)
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['建议关注 7'])
    const more = screen.getByRole('button', { name: '展开其余 2 条' })
    more.focus()
    fireEvent.click(more)
    expect(within(groupOf()).getAllByRole('article')).toHaveLength(7)
    expect(screen.queryByRole('button', { name: /展开其余/ })).toBeNull()
    // 按钮没了，焦点交给新露出的第一条，不掉回页首
    expect(document.activeElement).toBe(within(groupOf()).getAllByRole('article')[5]!.closest('.pm-pending-row'))
  })

  it('只折叠建议关注：需处理超过 5 条也全部显示', () => {
    const conflicts = Array.from({ length: 6 }, (_, i) => ({ ...horizontal, decisionId: `d${i}`, summary: `冲突 ${i}` }) as PendingItem)
    setup(conflicts)
    expect(screen.queryByRole('button', { name: /展开其余/ })).toBeNull()
    expect(screen.getByText('冲突 5')).toBeInTheDocument()
  })

  it('直达的记忆在折叠里：这一组自动展开，那张卡高亮', () => {
    Element.prototype.scrollIntoView = vi.fn()
    try {
      const many = Array.from({ length: 7 }, (_, i) => advice('bloat', `b${i}`))
      setup(many, {}, createNavStore({ view: 'todo', memoryId: 'b6' }))
      expect(within(groupOf()).getAllByRole('article')).toHaveLength(7)
      expect(document.querySelector('[data-memory-id="b6"]')!.closest('.pm-pending-row')).toHaveClass('pm-flash')
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })
})

describe('建议关注：不再提醒的条目', () => {
  const healthScope = (scope: HealthView['layers'][number]['layer'], ignored: HealthView['layers'][number]['ignored']): HealthView['layers'][number] => ({
    layer: scope, totalMemories: 3, score: 90, tier: 'green', gate: { secret: false }, issues: [], lastCheckupAt: NOW, ignored,
    deductions: { rule: { points: 0, types: [] }, content: { points: 0, types: [] }, freshness: { points: 0, types: [] } },
  })
  const app = { kind: 'workspace', workspacePath: '/w/app' } as const
  const health: HealthView = {
    version: GUI_VIEW_VERSION,
    governanceEnabled: true,
    layers: [
      healthScope({ kind: 'global' }, [{ type: 'unclear', memories: [{ id: 'g1', name: '模糊那条', summary: '' }] }]),
      healthScope(app, [
        { type: 'bloat', memories: [{ id: 'i1', name: '太长那条', summary: '' }] },
        { type: 'redundancy', memories: [{ id: 'i2', name: '甲', summary: '' }, { id: 'i3', name: '乙', summary: '' }] },
      ]),
    ],
  }
  function render(items: PendingItem[], scope: PageScope) {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(...items), health } })
    renderInShell(<PendingTab nav={createNavStore()} session={SESSION} scope={scope} workspacePath={scope.kind === 'workspace' ? scope.workspacePath : undefined} now={NOW} />, gateway)
    return { gateway, commands: () => gateway.executed.map(e => e.command) }
  }
  const ignoredList = () => screen.getByRole('list', { name: /^不再提醒的/ })

  it('「建议关注」组底部一行「不再提醒的 N 条 查看」，默认收起；只算这个范围的', () => {
    render([tidy], app)
    const group = screen.getByRole('region', { name: /^建议关注/ })
    expect(within(group).getByText('不再提醒的 2 条')).toBeInTheDocument()
    const toggle = within(group).getByRole('button', { name: '查看' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: /^不再提醒的/ })).toBeNull()
    // 在组里最后
    expect(group.lastElementChild).toContainElement(toggle)
  })

  it('展开逐条写问题类型和记忆名，每条「恢复提醒」发 unignore-advice（类型 + 全部记忆 id）', async () => {
    const { commands } = render([tidy], app)
    fireEvent.click(screen.getByRole('button', { name: '查看' }))
    expect(screen.getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true')
    const rows = within(ignoredList()).getAllByRole('listitem')
    expect(rows.map(r => r.textContent)).toEqual(['内容过长 · 太长那条恢复提醒', '内容重复 · 甲 · 乙恢复提醒'])
    await act(async () => { fireEvent.click(within(rows[1]!).getByRole('button', { name: '恢复提醒' })) })
    expect(commands()).toEqual([{ cmd: 'unignore-advice', type: 'redundancy', memoryIds: ['i2', 'i3'] }])
  })

  it('「总览」里列所有范围的，每条带范围胶囊', () => {
    render([tidy], ALL_SCOPE)
    expect(screen.getByText('不再提醒的 3 条')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看' }))
    const rows = within(ignoredList()).getAllByRole('listitem')
    expect(rows.map(r => r.querySelector('.pm-chip')?.textContent)).toEqual(['全局记忆', 'app', 'app'])
  })

  it('选了具体范围不带范围胶囊', () => {
    render([tidy], app)
    fireEvent.click(screen.getByRole('button', { name: '查看' }))
    expect(ignoredList().querySelector('.pm-chip')).toBeNull()
  })

  it('这个范围没有忽略过：不画这一行', () => {
    render([tidy], { kind: 'workspace', workspacePath: '/w/other' })
    expect(screen.queryByText(/^不再提醒的/)).toBeNull()
  })

  it('没有建议关注的条目、别的档有：建议关注一档不画，「不再提醒的 N 条」接在最后一档下面', () => {
    render([horizontal], app)
    expect(screen.queryByRole('region', { name: /^建议关注/ })).toBeNull()
    const line = screen.getByText('不再提醒的 2 条')
    const last = screen.getByRole('region', { name: '需处理 1' })
    expect(last).not.toContainElement(line)
    expect(last.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('三组都空：照常是空状态，「不再提醒的 N 条」跟在下面', () => {
    render([], app)
    expect(screen.getByRole('status')).toHaveTextContent('没有要处理的事')
    expect(screen.getByText('不再提醒的 2 条')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull()
  })
})