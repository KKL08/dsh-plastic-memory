import { describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { MemoryCommand, MemoryCommandResult, PendingItem } from '../../src/gui/contract.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createNavStore, type PageScope } from '../nav.ts'
import { en } from '../locales.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { PendingTab } from './PendingTab.tsx'
import { globalDefaultCss } from './global-default.tsx'
import { config, horizontal, scannedHealth, SESSION, setup, tidy, view } from './test-pending.tsx'

// 「几个项目另有规定」卡：只告知，主按钮去记忆查看的全局列表定位这条，右上角的「不再提醒」（保留这条全局记忆）直接生效、能撤销（撤销带这次保留的身份）。
// 断言卡上显示什么、每个按钮发出的命令和参数，以及结果行、撤销、失败时的一行原因

type Card = Extract<PendingItem, { kind: 'global-default' }>

const G = memory({ id: 'mem_g', name: 'indent-two-spaces', content: 'TypeScript 缩进用两个空格。', scope: 'global', workspacePath: undefined, digest: 'sha1:g', updatedAt: 1234 })
const project = (workspace: string, counterparts: Card['projects'][number]['counterparts'] = [{ kind: 'memory', quote: `${workspace} 的原话` }], moreCount = 0) => ({ workspace, counterparts, moreCount })
const card = (projects: Card['projects']): Card => ({ kind: 'global-default', level: 'advice', decisionId: 'd-g', cardFingerprint: 'cf-1', memory: G, projects })
const THREE = card([
  project('/me/code/ds-harness', [{ kind: 'rule', file: 'packages/web/AGENTS.md', quote: 'TypeScript 缩进用 4 个空格。' }]),
  project('/me/code/blog', [{ kind: 'memory', quote: '这个项目沿用老代码，缩进四个空格。' }]),
  project('/me/work/infra', [{ kind: 'rule', file: 'AGENTS.md', quote: '所有代码缩进用 tab。' }]),
])
const TITLE = '3 个项目另有规定'
const cardEl = (title = TITLE) => screen.getByRole('heading', { level: 3, name: title }).closest('article') as HTMLElement
const rowsOf = (el: HTMLElement) => [...el.querySelectorAll('.pm-gd-row')] as HTMLElement[]
const namesOf = (el: HTMLElement) => rowsOf(el).map(r => r.querySelector('.pm-gd-name')!.textContent)
const actionsOf = (el: HTMLElement) => [...el.querySelectorAll(':scope .pm-pending-actions > button')].map(b => b.textContent)
const kept = (command: MemoryCommand): MemoryCommandResult => (command.cmd === 'resolve' ? { ok: true, cmd: 'resolve', decisionId: 'd-g', keepId: 'keep_1' } : { ok: true, cmd: command.cmd }) as MemoryCommandResult

describe('默认态', () => {
  it('标题、「全部记忆总览」里的「全局记忆」胶囊、全局记忆、项目列表、原话时点、建议块、说明、主按钮和右上角的「不再提醒」', () => {
    setup([THREE])
    const el = cardEl()
    expect(within(el).getByText('全局记忆', { selector: '.pm-pending-scope *' })).toBeInTheDocument()
    expect([...el.querySelectorAll('.pm-suggestion .pm-plan-sec')].map(sec => sec.textContent)).toEqual(['建议：这条全局记忆在 3 个项目里另有规定，看看它是否还适合作为全局默认。'])
    expect(within(el).getByText('TypeScript 缩进用两个空格。')).toBeInTheDocument()
    expect(within(el).getByText('另有规定的项目 · 3 个')).toBeInTheDocument()
    expect(within(el).getByText('原话是这张卡生成或更新时记下的，之后项目里改过的不会跟着变。')).toBeInTheDocument()
    expect(within(el).getByText('去记忆查看改写或删除这条后，这张卡会先收起；各项目的规定等下次体检重新核对。').closest('.pm-advice')!.textContent).toMatch(/^说明/)
    // 保留这条全局记忆的入口是右上角的叉
    expect(actionsOf(el)).toEqual(['去改这条记忆'])
    expect(within(el).getByRole('button', { name: '去改这条记忆' })).toHaveClass('pm-btn--primary')
    expect(el.querySelector('.pm-pending-head .pm-dismiss')).toHaveAttribute('aria-label', '不再提醒')
    // 在「建议关注」一组，标题前是这一档的空心圈
    expect(el.closest('section')).toBe(screen.getByRole('region', { name: /^建议关注/ }))
    expect([...el.querySelectorAll('.pm-marker')].map(m => m.getAttribute('data-pm-marker'))).toEqual(['notice'])
  })

  it('项目按显示名排，同名再按路径；项目名悬停看完整路径', () => {
    setup([card([project('/z/alpha'), project('/a/beta'), project('/b/alpha')])])
    const el = cardEl()
    expect(namesOf(el)).toEqual(['alpha', 'alpha', 'beta'])
    expect(rowsOf(el).map(r => r.querySelector('.pm-gd-name')!.getAttribute('title'))).toEqual(['/b/alpha', '/z/alpha', '/a/beta'])
  })

  it('只有末尾不同的长项目名：都完整显示；项目名不单行省略、长的连续字符也能在列内换行，列宽按内容走、有上限', () => {
    const names = ['acme-web-storefront-staging-b', 'acme-web-storefront-staging-d', 'acme-web-storefront-staging-g']
    setup([card(names.map(n => project(`/w/${n}`)))])
    expect(namesOf(cardEl())).toEqual(names)
    // jsdom 不排版、也不按这份样式算计算值：直接看规则本身
    const rule = (selector: string) => new RegExp(`(?:^|\\n)${selector.replace(/[.-]/g, '\\$&')} \\{([^}]*)\\}`).exec(globalDefaultCss)?.[1] ?? ''
    expect(rule('.pm-gd-name')).not.toMatch(/nowrap|ellipsis/)
    expect(rule('.pm-gd-name')).toMatch(/overflow-wrap: anywhere/)
    expect(rule('.pm-gd-list')).toMatch(/grid-template-columns: fit-content\(40%\) minmax\(0, 1fr\)/)
  })

  it('规则写文件名（悬停看完整显示路径）加原话，项目记忆写「项目记忆」加原话；原话为空时只写出处', () => {
    setup([card([
      project('/w/a', [{ kind: 'rule', file: 'packages/web/AGENTS.md', quote: '前端缩进两个空格。' }]),
      project('/w/b', [{ kind: 'rule', file: 'CLAUDE.md', quote: '' }]),
      project('/w/c', [{ kind: 'memory', quote: '' }]),
    ])])
    const [a, b, c] = rowsOf(cardEl())
    expect(a!.querySelector('.pm-gd-what')!.textContent).toBe('AGENTS.md：前端缩进两个空格。')
    expect(within(a!).getByText('AGENTS.md：')).toHaveAttribute('title', 'packages/web/AGENTS.md')
    expect(b!.querySelector('.pm-gd-what')!.textContent).toBe('CLAUDE.md')
    expect(c!.querySelector('.pm-gd-what')!.textContent).toBe('项目记忆')
  })

  it('一个项目几处规定：在同一个项目名右边上下排，截掉的写「还有 N 处」', () => {
    setup([card([
      project('/w/a', [{ kind: 'rule', file: 'AGENTS.md', quote: '一' }, { kind: 'rule', file: 'b/AGENTS.md', quote: '二' }, { kind: 'memory', quote: '三' }], 2),
      project('/w/b'),
    ])])
    const [a] = rowsOf(cardEl('2 个项目另有规定'))
    expect([...a!.querySelectorAll('.pm-gd-what > *')].map(x => x.textContent)).toEqual(['AGENTS.md：一', 'AGENTS.md：二', '项目记忆：三', '还有 2 处'])
  })

  it('超过 3 个项目：先露前 3 个，其余收在「还有 N 个」里；展开后末尾是「收起」', () => {
    setup([card(['/w/a', '/w/b', '/w/c', '/w/d', '/w/e'].map(w => project(w)))])
    const el = cardEl('5 个项目另有规定')
    expect(within(el).getByText('另有规定的项目 · 5 个')).toBeInTheDocument()
    expect(namesOf(el)).toEqual(['a', 'b', 'c'])
    const more = within(el).getByRole('button', { name: '还有 2 个' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(more)
    expect(namesOf(el)).toEqual(['a', 'b', 'c', 'd', 'e'])
    fireEvent.click(within(el).getByRole('button', { name: '收起' }))
    expect(namesOf(el)).toEqual(['a', 'b', 'c'])
  })

  it('正好 3 个项目：全部列出，没有展开按钮', () => {
    setup([THREE])
    expect(rowsOf(cardEl())).toHaveLength(3)
    expect(within(cardEl()).queryByRole('button', { name: /^还有/ })).toBeNull()
  })
})

describe('只在全局记忆和「全部记忆总览」', () => {
  const inScope = (scope: PageScope) => {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(THREE, tidy), health: scannedHealth(NOW) } })
    renderInShell(<PendingTab nav={createNavStore()} session={SESSION} scope={scope} workspacePath="/w/app" now={NOW} />, gateway)
  }

  it('选了「全局记忆」：卡在，不带范围胶囊', () => {
    inScope({ kind: 'global' })
    expect(cardEl().querySelector('.pm-pending-scope')).toBeNull()
  })

  it('选了某个项目（含卡上列出的项目）：卡不在', () => {
    inScope({ kind: 'workspace', workspacePath: '/w/app' })
    expect(screen.queryByRole('heading', { level: 3, name: TITLE })).toBeNull()
    cleanup()
    inScope({ kind: 'workspace', workspacePath: '/me/code/blog' })
    expect(screen.queryByRole('heading', { level: 3, name: TITLE })).toBeNull()
  })
})

describe('去改这条记忆', () => {
  it('切到记忆查看的全局列表、定位这条，不发命令，卡不变', () => {
    const nav = createNavStore()
    const { commands } = setup([THREE], {}, nav)
    fireEvent.click(screen.getByRole('button', { name: '去改这条记忆' }))
    expect(nav.get()).toMatchObject({ view: 'library', scope: { kind: 'global' }, memoryId: 'mem_g' })
    expect(nav.get().detail).toBeUndefined()
    expect(commands()).toEqual([])
  })
})

describe('右上角的「不再提醒」（保留这条全局记忆）', () => {
  it('直接发 resolve 带卡指纹和这条记忆的版本，不加原位确认；在途时两个按钮都不能点', async () => {
    let release!: (r: MemoryCommandResult) => void
    const { commands } = setup([THREE], { respond: () => new Promise(r => { release = r }) })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-g', verdict: 'dismiss', keep: { cardFingerprint: 'cf-1', base: { updatedAt: 1234, digest: 'sha1:g' } } }])
    for (const name of ['去改这条记忆', '不再提醒']) expect(within(cardEl()).getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true')
    await act(async () => { release({ ok: true, cmd: 'resolve', decisionId: 'd-g', keepId: 'keep_1' } as MemoryCommandResult) })
  })

  it('成功：列表、说明和按钮原位换成结果行（标题同叉名「不再提醒」、后果、撤销），全局记忆还在；撤销带这次保留的身份', async () => {
    const { commands } = setup([THREE], { respond: kept })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    const el = cardEl()
    expect(el.querySelector('.pm-result-title')).toHaveTextContent(/^不再提醒$/)
    expect(within(el).getByText('这条全局记忆改了，或又有别的项目另有规定时会再问。')).toBeInTheDocument()
    expect(within(el).getByText('TypeScript 缩进用两个空格。')).toBeInTheDocument()
    expect(within(el).queryByText('另有规定的项目 · 3 个')).toBeNull()
    expect(within(el).queryByRole('button', { name: '不再提醒' })).toBeNull()
    await act(async () => { fireEvent.click(within(el).getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-g', keepId: 'keep_1' })
  })

  it('撤销之后、视图还没带回这张卡：按原样显示默认态，不显示空状态', async () => {
    const { gateway } = setup([THREE], { respond: kept })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    act(() => { gateway.setView('pending', view()) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(within(cardEl()).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
    expect(screen.queryByText('没有要处理的事')).toBeNull()
  })

  it('撤销之后、新的完整视图里没有这张卡：不再画出带「不再提醒」的旧卡', async () => {
    const { gateway } = setup([THREE, tidy], { respond: kept })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    act(() => { gateway.setView('pending', view(tidy)) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    // 撤销刚生效、视图还没换：原样占位
    expect(within(cardEl()).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
    // 撤销之后的新视图没有这张卡（比如体检同步刚把它撤了）：旧卡清掉
    act(() => { gateway.setView('pending', view(tidy)) })
    expect(screen.queryByRole('heading', { level: 3, name: TITLE })).toBeNull()
    // 只剩建议关注那张卡自己的叉
    expect(screen.getAllByRole('button', { name: '不再提醒' })).toHaveLength(1)
  })

  it('撤销挂起期间又到一份不含这张卡的旧视图：撤销返回后仍占位，不显示空状态', async () => {
    let release!: (r: MemoryCommandResult) => void
    const { gateway } = setup([THREE, tidy], { respond: c => (c.cmd === 'undo' ? new Promise(r => { release = r }) : kept(c)) })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    act(() => { gateway.setView('pending', view(tidy)) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    // 撤销还没返回：这份视图是撤销之前写的
    act(() => { gateway.setView('pending', view(tidy)) })
    await act(async () => { release({ ok: true, cmd: 'undo', decisionId: 'd-g' } as MemoryCommandResult) })
    expect(within(cardEl()).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
    expect(screen.queryByText('没有要处理的事')).toBeNull()
  })

  it('撤销之后到的新视图没读全、里面没有这张卡：缓存的卡留着', async () => {
    const { gateway } = setup([THREE, tidy], { respond: kept })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    act(() => { gateway.setView('pending', view(tidy)) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    act(() => { gateway.setView('pending', { ...view(tidy), isIncomplete: true }) })
    expect(within(cardEl()).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
  })

  it('保留之后又收到同一条目、卡指纹换了的卡（中间没见过不含它的视图）：结果行让位，新卡带「不再提醒」', async () => {
    const { gateway } = setup([THREE], { respond: kept })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    expect(cardEl().querySelector('.pm-result-title')).toHaveTextContent(/^不再提醒$/)
    const reopened = { ...card([...THREE.projects, project('/me/work/site')]), cardFingerprint: 'cf-2' }
    act(() => { gateway.setView('pending', view(reopened)) })
    const el = cardEl('4 个项目另有规定')
    expect(el.querySelector('.pm-result-title')).toBeNull()
    expect(within(el).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
  })

  it('保留落盘后、命令收尾前条目已被重开：命令回来时手上就是新指纹的卡，结果行让位', async () => {
    let gw!: ReturnType<typeof setup>['gateway']
    const reopened = { ...THREE, cardFingerprint: 'cf-2' }
    const { gateway } = setup([THREE], {
      respond: (command) => {
        // 同步在命令收尾采集视图之前把条目原地转回未决：视图先换成新指纹的卡，命令再回来
        if (command.cmd === 'resolve') gw.setView('pending', view(reopened))
        return kept(command)
      },
    })
    gw = gateway
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    const el = cardEl()
    expect(el.querySelector('.pm-result-title')).toBeNull()
    expect(within(el).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
  })

  it('卡或全局记忆刚变过（stale）：按钮行下写一行原因，卡留着', async () => {
    setup([THREE], { respond: c => ({ ok: false, cmd: c.cmd, code: 'stale', detail: '服务端原话' }) as MemoryCommandResult })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    expect(within(cardEl()).getByText(/这张卡或这条全局记忆刚变过，刷新后再看。$/)).toBeInTheDocument()
    expect(within(cardEl()).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
  })

  it('写锁不可用：沿用现有的说法', async () => {
    setup([THREE], { respond: c => ({ ok: false, cmd: c.cmd, code: 'lock-unavailable', detail: 'x' }) as MemoryCommandResult })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    expect(within(cardEl()).getByText(/现在拿不到记忆目录的写锁，这次没有修改。$/)).toBeInTheDocument()
  })

  it('正被别处处理（claimed）：原因写在这张卡的按钮行下面，不在卡外；卡和按钮留着', async () => {
    setup([THREE, tidy], { respond: c => ({ ok: false, cmd: c.cmd, code: 'claimed', detail: 'x' }) as MemoryCommandResult })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    const el = cardEl()
    const line = within(el).getByText('这次操作没有生效：这一条正在别处处理，或者刚在别处处理完。')
    expect(line.previousElementSibling).toBe(el.querySelector('.pm-pending-actions'))
    expect(screen.queryByText(`你对「${TITLE}」的选择没有生效：它正在别处处理，或者刚在别处处理完。`)).toBeNull()
    expect(within(el).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
  })

  it('旧结果行的撤销被拒（之后又保留过或已转回待处理）：结果行下写一行原因', async () => {
    setup([THREE], { respond: c => (c.cmd === 'undo' ? { ok: false, cmd: 'undo', code: 'stale', detail: 'x' } as MemoryCommandResult : kept(c)) })
    await act(async () => { fireEvent.click(within(cardEl()).getByRole('button', { name: '不再提醒' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(within(cardEl()).getByText(/这张卡或这条全局记忆刚变过，刷新后再看。$/)).toBeInTheDocument()
    expect(cardEl().querySelector('.pm-result-title')).toHaveTextContent(/^不再提醒$/)
  })
})

describe('「全部补上」', () => {
  it('只给缺建议的冲突生成，不给这张卡发任何命令', async () => {
    type Horizontal = Extract<PendingItem, { kind: 'conflict-horizontal' }>
    const pair = (n: number): PendingItem => ({
      ...horizontal, decisionId: `d${n}`, summary: `第 ${n} 对互相矛盾`, preferredId: `a${n}`, noSuggestion: { code: 'not-generated' },
      left: memory({ id: `a${n}`, name: `A${n}`, content: `A${n} 的内容`, digest: `sha1:a${n}` }), right: memory({ id: `b${n}`, name: `B${n}`, content: `B${n} 的内容`, digest: `sha1:b${n}` }),
    } as Horizontal)
    const { commands } = setup([pair(1), pair(2), THREE], { respond: (command) => ({ ok: true, cmd: command.cmd, ...('decisionId' in command ? { decisionId: command.decisionId } : {}) }) as MemoryCommandResult })
    const row = document.querySelector('.pm-suggest-all') as HTMLElement
    expect(row).toHaveTextContent('2 条还没有建议')
    fireEvent.click(within(row).getByRole('button', { name: '全部补上' }))
    // 一条回来再发下一条：两条冲突都发过之后再等一轮，看有没有轮到这张卡
    await waitFor(() => { expect(commands().filter(c => c.cmd === 'suggest').map(c => 'decisionId' in c && c.decisionId)).toEqual(['d1', 'd2']) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(commands().filter(c => 'decisionId' in c && c.decisionId === 'd-g')).toEqual([])
    expect(commands().every(c => c.cmd !== 'resolve' && c.cmd !== 'undo')).toBe(true)
  })
})

describe('英文文案', () => {
  it('卡上各处和「建议关注」档说明的英文', () => {
    expect(en['pending.globalDefault.title']).toBe('{n} projects set their own rule')
    expect(en['pending.globalDefault.lead']).toBe('This global memory is overridden in {n} projects. See whether it still works as the global default.')
    expect(en['pending.globalDefault.listLabel']).toBe('Projects with their own rule · {n}')
    expect(en['pending.globalDefault.snapshot']).toBe('Quotes were taken when this card was created or last updated and do not follow later edits in the projects.')
    expect(en['pending.globalDefault.note']).toBe('If you rewrite or delete this memory in Browse, this card hides for now; the next checkup rechecks each project.')
    expect(en['pending.globalDefault.edit']).toBe('Edit this memory')
    expect([en['pending.dismiss'], en['pending.globalDefault.keptBody']]).toEqual(["Don't remind me", 'You will be asked again if this global memory changes or another project sets its own rule.'])
    expect(en['pending.globalDefault.stale']).toBe('This card or the global memory just changed. Refresh and look again.')
    expect(en['pending.tier.advice.note']).toBe('Limited impact, handle as needed')
  })
})
