import { describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type CheckupView, type MemoryCommandResult, type PendingItem } from '../../src/gui/contract.ts'
import { en } from '../locales.ts'
import { memory, NOW } from '../test-utils.tsx'
import { themeCss } from '../ui/theme.ts'
import { conflictRulingCss } from '../ui/ConflictRuling.tsx'
import { pendingCss } from './PendingTab.tsx'
import { config, horizontal, vertical, promote, secret, overflow, unreadable, tidy, setup, openOther, directLabels, ruleConflict, view, scannedHealth } from './test-pending.tsx'

type Item<K extends PendingItem['kind']> = Extract<PendingItem, { kind: K }>

const OLD = memory({ id: 'old', name: 'port-8100', content: '服务监听 8100。', createdAt: NOW - 9 * 86_400_000 })
const NEW = memory({ id: 'new', name: 'port-8200', content: '服务监听 8200。', createdAt: NOW - 86_400_000 })
const held: Item<'important-pending'> = {
  kind: 'important-pending', level: 'your-call', decisionId: 'd-i', firstSeenAt: 1, summary: '端口从 8100 改成了 8200',
  left: OLD, right: NEW, scopes: [{ kind: 'workspace', workspacePath: '/w/app' }], fromKind: 'conflict', cause: 'locked',
  verdicts: ['keep-left', 'keep-right', 'keep-both', 'dismiss', 'not-conflict', 'exception', 'as-versions'],
}
const missed: Item<'missed-change'> = { kind: 'missed-change', level: 'advice', decisionId: 'd-m', firstSeenAt: 1, summary: '端口从 8100 改成了 8200', left: OLD, right: NEW, current: 'new' }
const RULE = memory({ id: 'rule', name: 'pnpm-everywhere', content: '一律用 pnpm。', scope: 'global', workspacePath: undefined })
const NARROW = memory({ id: 'narrow', name: 'scripts-npm', content: 'scripts/ 下的老脚本用 npm。' })
const exception: Item<'exception'> = { kind: 'exception', level: 'advice', decisionId: 'd-e', firstSeenAt: 2, summary: '老脚本目录另用 npm', memories: [RULE, NARROW] }
const premise: Item<'premise-changed'> = {
  kind: 'premise-changed', level: 'your-call', decisionId: 'd-pc', firstSeenAt: 4, summary: '「暂停归档」依据的「归档容量」改过了',
  decision: memory({ id: 'dec', name: '暂停归档', type: 'decision', content: '归档容量够用，先暂停自动归档。' }), premise: memory({ id: 'cap', name: '归档容量', content: '归档盘只剩 5%。' }),
}
const cross: Item<'cross-duplicate'> = {
  kind: 'cross-duplicate', level: 'your-call', decisionId: 'd-x', firstSeenAt: 5, summary: '两个项目各记了一遍提交规范', promoteId: 'y',
  memories: [
    memory({ id: 'x', name: 'commit-style', content: '提交标题用祈使句。', workspacePath: '/w/app', filePath: '/m/app/x.md' }),
    memory({ id: 'y', name: 'commit-style', content: '提交标题写成祈使句。', workspacePath: '/w/blog', filePath: '/m/blog/y.md' }),
  ],
}
const G = memory({ id: 'mem_g', name: 'indent-two-spaces', content: 'TypeScript 缩进用两个空格。', scope: 'global', workspacePath: undefined, digest: 'sha1:g', updatedAt: 1234 })
const globalDefault: Item<'global-default'> = {
  kind: 'global-default', level: 'advice', decisionId: 'd-g', cardFingerprint: 'cf-1', memory: G,
  projects: ['/w/a', '/w/b'].map(workspace => ({ workspace, counterparts: [{ kind: 'memory' as const, quote: `${workspace} 的原话` }], moreCount: 0 })),
}
const orphan: Item<'advice'> = { kind: 'advice', level: 'advice', type: 'orphan', memories: [memory({ id: 'o1', name: '记忆 o1', filePath: '/m/app/o1.md', digest: 'sha1:o1' })] }
const stale: Item<'advice'> = { kind: 'advice', level: 'advice', type: 'stale', memories: [memory({ id: 's1', name: '记忆 s1', filePath: '/m/app/s1.md', digest: 'sha1:s1', lastConfirmedAt: NOW - 400 * 86_400_000 })] }

/** 标题是 title 的那张卡所在的行（卡片外框）。 */
const rowOf = (title: string) => screen.getByRole('heading', { level: 3, name: title }).closest('.pm-pending-row') as HTMLElement
/** 卡片标题行上的档位图标。 */
const markerOf = (title: string) => screen.getByRole('heading', { level: 3, name: title }).parentElement!.querySelector('.pm-marker')?.getAttribute('data-pm-marker')
/** 卡片右上角的叉（读屏名就是展开后的字）。 */
const crossOf = (title: string) => rowOf(title).querySelector('.pm-dismiss')?.getAttribute('aria-label') ?? null

describe('待处理：每件事一张独立的卡', () => {
  it('卡片外框（底、圆角、边缘）加在行上，卡与卡之间隔 8px，行间没有分隔线', () => {
    const row = pendingCss.match(/\.pm-pending-row \{([^}]*)\}/)?.[1] ?? ''
    expect(row).toContain('background: var(--pm-card)')
    expect(row).toContain('box-shadow: var(--pm-card-edge)')
    expect(row).toMatch(/border-radius: var\(--dsw-radius-md, 12px\)/)
    expect(pendingCss).not.toMatch(/\.pm-pending-row \+ \.pm-pending-row/)
    expect(pendingCss).toMatch(/\.pm-pending-group \{[^}]*gap: 8px/)
    setup([horizontal, vertical])
    expect(rowOf(horizontal.summary)).not.toBe(rowOf(vertical.summary))
  })

  it('卡里两条记忆的对照不套描边框：栏头、原文和信息行直接排在卡上', () => {
    expect(pendingCss).toMatch(/\.pm-pending-row \.pm-conflict-side\.pm-unified-box \{[^}]*padding: 0;[^}]*border: 0;/)
  })

  it('右侧栏共用的冲突外壳不带卡片的底和边缘', () => {
    expect(conflictRulingCss).not.toContain('--pm-card')
  })

  it('暗色：决策卡底和边缘、卡里的建议块各有自己的变量，现有的浅底变量不改；大肥鱼主题的建议块沿用它自己的浅底', () => {
    const block = (selector: string) => themeCss.match(new RegExp(`${selector.replace(/[[\]().'=]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? ''
    const light = block('.pm-root')
    expect(light).toContain('--pm-card: var(--pm-bg-raised)')
    expect(light).toContain('--pm-card-edge: 0 0 0 .5px rgba(0, 0, 0, .14), 0 1px 3px var(--dsw-alias-border-l2)')
    expect(light).toContain('--pm-card-tint: var(--pm-accent-tint)')
    const dark = block('body[data-ds-dark-theme] .pm-root')
    expect(dark).toContain('--pm-card: var(--dsw-static-neutral-bluish-750)')
    expect(dark).toContain('--pm-card-edge: 0 0 0 .5px var(--dsw-alias-border-l3)')
    expect(dark).toContain('--pm-card-tint: #383544')
    expect(dark).toContain('--pm-accent-tint: #27252C')
    expect(themeCss).toMatch(/body\[data-ds-dark-theme\] \.pm-root\[data-pm-accent='blue-whale'\] \{[^}]*--pm-card-tint: var\(--pm-accent-tint\)/)
    expect(pendingCss).toMatch(/\.pm-pending-row \.pm-suggestion \{[^}]*background: var\(--pm-card-tint\)/)
  })
})

describe('待处理：档位图标按级别统一给', () => {
  it('卡片标题前的图标跟着所在的档：严重红三角、需处理琥珀圆点、建议关注空心圈', () => {
    setup([secret, unreadable, horizontal, vertical, held, premise, cross, promote, overflow, missed, exception, globalDefault, tidy])
    expect(markerOf('这条记忆里有密钥')).toBe('secret')
    for (const title of ['有个文件读不出来', horizontal.summary, vertical.summary, '锁定的记忆和另一条矛盾，等你定', '决定的依据改过了', '几个项目各记了同一件事', '这条适合所有项目', '带入的记忆超出上限']) {
      expect(markerOf(title), title).toBe('pending')
    }
    for (const title of ['漏记了一次变化', '一条是另一条的例外', '2 个项目另有规定', '内容过长']) expect(markerOf(title), title).toBe('notice')
  })

  it('刚处理完的结果行也带所在档的图标', async () => {
    setup([tidy])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '不再提醒' })) })
    await screen.findByText('不再扣分；内容改了会重新提醒。')
    expect(screen.getByRole('article', { name: '内容过长' }).querySelector('.pm-result-row .pm-marker')?.getAttribute('data-pm-marker')).toBe('notice')
  })
})

describe('待处理：处理完的结果行', () => {
  it('第一行是档位图标、粗体结果、同一行接说明、右侧撤销；第二行是原卡标题；读屏名仍是卡标题', async () => {
    setup([horizontal])
    await act(async () => { fireEvent.click(within(rowOf(horizontal.summary)).getByRole('button', { name: '暂不处理' })) })
    const result = screen.getByRole('article', { name: horizontal.summary })
    const line = result.querySelector('.pm-result-row') as HTMLElement
    expect(line.querySelector('[data-pm-marker="pending"]')).not.toBeNull()
    expect(line.querySelector('strong')?.textContent).toBe('暂不处理')
    expect(line).toHaveTextContent('暂不处理这几条都不变时不再提醒。')
    expect(within(line).getByRole('button', { name: '撤销' })).toBeInTheDocument()
    const subject = result.querySelector('.pm-result-subject') as HTMLElement
    expect(subject).toHaveTextContent(horizontal.summary)
    expect(line.compareDocumentPosition(subject) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(result.querySelector('.pm-chip')).toBeNull()
  })

  it('结果原来带的记忆卡照样画在下面', async () => {
    setup([horizontal])
    ruleConflict('保留 A')
    const result = await screen.findByRole('article', { name: horizontal.summary })
    await within(result).findByText('已保留「postgres-in-tests」')
    expect(result.querySelector('.pm-result-subject ~ * .pm-mc, .pm-result-subject ~ .pm-mc')).not.toBeNull()
  })

  it('卡标题那一行是 12px 次文字色、单行放不下时省略号', () => {
    expect(pendingCss).toMatch(/\.pm-result-subject \{[^}]*font-size: 12px;[^}]*color: var\(--pm-text-2\);[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/)
  })
})

describe('待处理：右上角的叉', () => {
  it('严重档（密钥卡）的叉叫「这是误报」，需处理档叫「暂不处理」，建议关注档叫「不再提醒」；依据已变、很久没确认不带叉', () => {
    setup([secret, unreadable, horizontal, vertical, held, premise, cross, promote, overflow, missed, exception, globalDefault, tidy, orphan, stale])
    // 建议关注一档默认只露前 5 条
    fireEvent.click(screen.getByRole('button', { name: '展开其余 1 条' }))
    for (const title of ['有个文件读不出来', horizontal.summary, vertical.summary, '锁定的记忆和另一条矛盾，等你定', '几个项目各记了同一件事', '这条适合所有项目', '带入的记忆超出上限']) {
      expect(crossOf(title), title).toBe('暂不处理')
    }
    for (const title of ['漏记了一次变化', '一条是另一条的例外', '2 个项目另有规定', '内容过长', '指向的旧记忆已不在']) expect(crossOf(title), title).toBe('不再提醒')
    expect(crossOf('这条记忆里有密钥')).toBe('这是误报')
    for (const title of ['决定的依据改过了', '很久没确认']) expect(crossOf(title), title).toBeNull()
  })

  it.each([
    [horizontal, horizontal.summary, '暂不处理', '这几条都不变时不再提醒。'],
    [vertical, vertical.summary, '暂不处理', '这条记忆和指令文件都不变时不再提醒。'],
    [held, '锁定的记忆和另一条矛盾，等你定', '暂不处理', '这几条都不变时不再提醒。'],
    [cross, '几个项目各记了同一件事', '暂不处理', '这几条都不变时不再提醒。'],
    [promote, '这条适合所有项目', '暂不处理', '这条记忆不变时不再提醒。'],
    [overflow, '带入的记忆超出上限', '暂不处理', '用量再升一档时再提醒你。'],
    [unreadable, '有个文件读不出来', '暂不处理', '这个文件的报错不变就不再提醒。文件里的记忆仍不会带入对话。'],
    [missed, '漏记了一次变化', '不再提醒', '这几条都不变时不再提醒。'],
    [exception, '一条是另一条的例外', '不再提醒', '这几条都不变时不再提醒。'],
    [globalDefault, '2 个项目另有规定', '不再提醒', '这条全局记忆改了，或又有别的项目另有规定时会再问。'],
    [tidy, '内容过长', '不再提醒', '不再扣分；内容改了会重新提醒。'],
  ] as const)('点叉之后结果行的标题和叉同名，说明写之后什么情况会再出现（%#）', async (item, title, crossName, body) => {
    setup([item], { respond: command => (command.cmd === 'resolve' && item === globalDefault ? { ok: true, cmd: 'resolve', decisionId: 'd-g', keepId: 'keep_1' } : { ok: true, cmd: command.cmd }) as MemoryCommandResult })
    expect(crossOf(title)).toBe(crossName)
    await act(async () => { fireEvent.click(within(rowOf(title)).getByRole('button', { name: crossName })) })
    const main = await waitFor(() => rowOf(title).querySelector<HTMLElement>('.pm-result-main')!)
    expect(main.querySelector('.pm-result-title')).toHaveTextContent(new RegExp(`^${crossName}$`))
    expect(main).toHaveTextContent(`${crossName}${body}`)
  })

  it('横向冲突的「暂不处理」发 resolve dismiss，结果行写这几条不变时不再提醒、能撤销', async () => {
    const { commands } = setup([horizontal])
    await act(async () => { fireEvent.click(within(rowOf(horizontal.summary)).getByRole('button', { name: '暂不处理' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-h', verdict: 'dismiss' }])
    const result = rowOf(horizontal.summary)
    expect(result).toHaveTextContent('暂不处理这几条都不变时不再提醒。')
    expect(within(result).getByRole('button', { name: '撤销' })).toBeInTheDocument()
  })

  it('垂直冲突的「暂不处理」发 resolve dismiss，结果行写这条记忆和指令文件不变时不再提醒', async () => {
    const { commands } = setup([vertical])
    await act(async () => { fireEvent.click(within(rowOf(vertical.summary)).getByRole('button', { name: '暂不处理' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-v', verdict: 'dismiss' }])
    expect(rowOf(vertical.summary)).toHaveTextContent('暂不处理这条记忆和指令文件都不变时不再提醒。')
  })

  it('「重要、等你定」的「暂不处理」点了直接发 resolve dismiss，不先确认；卡面上没有「忽略这条发现」', async () => {
    const { commands } = setup([held, { ...held, decisionId: 'd-u', summary: '另一对', right: null }])
    expect(screen.queryByRole('button', { name: '忽略这条发现' })).toBeNull()
    const [first] = screen.getAllByRole('button', { name: '暂不处理' })
    await act(async () => { fireEvent.click(first!) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-i', verdict: 'dismiss' }])
    expect(await screen.findByText('这几条都不变时不再提醒。')).toBeInTheDocument()
  })

  it('「重要、等你定」服务端不给 dismiss 时不带叉', () => {
    setup([{ ...held, verdicts: ['keep-left', 'keep-right'] }])
    expect(crossOf('锁定的记忆和另一条矛盾，等你定')).toBeNull()
  })

  it('跨项目重复的「暂不处理」发 resolve dismiss；「直接处理」里没有「留在各自项目」', async () => {
    const { commands } = setup([cross])
    openOther(rowOf('几个项目各记了同一件事'))
    expect(directLabels()).toEqual(['提升 app 里的这条'])
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await act(async () => { fireEvent.click(within(rowOf('几个项目各记了同一件事')).getByRole('button', { name: '暂不处理' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-x', verdict: 'dismiss' }])
    expect(await screen.findByText('这几条都不变时不再提醒。')).toBeInTheDocument()
  })

  it('提升候选的「暂不处理」发 keep-local；「直接处理」里没有「留在本项目」', async () => {
    const { commands } = setup([promote], { respond: (command) => ({ ok: true, cmd: command.cmd }) })
    openOther(rowOf('这条适合所有项目'))
    expect(screen.queryByRole('button', { name: '留在本项目' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await act(async () => { fireEvent.click(within(rowOf('这条适合所有项目')).getByRole('button', { name: '暂不处理' })) })
    expect(commands()).toEqual([{ cmd: 'keep-local', decisionId: 'd-p' }])
    expect(await screen.findByText('这条记忆不变时不再提醒。')).toBeInTheDocument()
  })

  it('「几个项目另有规定」的「不再提醒」发保留这条全局记忆的命令；卡面上没有「保留」，主按钮是「去改这条记忆」', async () => {
    const { commands } = setup([globalDefault], { respond: (command) => (command.cmd === 'resolve' ? { ok: true, cmd: 'resolve', decisionId: 'd-g', keepId: 'keep_1' } : { ok: true, cmd: command.cmd }) })
    const row = rowOf('2 个项目另有规定')
    expect(within(row).queryByRole('button', { name: '保留' })).toBeNull()
    expect(within(row).getByRole('button', { name: '去改这条记忆' })).toBeInTheDocument()
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '不再提醒' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-g', verdict: 'dismiss', keep: { cardFingerprint: 'cf-1', base: { updatedAt: 1234, digest: 'sha1:g' } } }])
  })

  it('冲突卡卡底的命令在途时卡头的叉不可点；叉的命令在途时卡底的按钮也不可点', async () => {
    const first = setup([horizontal], { respond: () => new Promise<never>(() => {}) })
    ruleConflict('保留 A')
    await act(async () => {})
    expect(first.commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-h', verdict: 'keep-left' }])
    expect(within(rowOf(horizontal.summary)).getByRole('button', { name: '暂不处理' })).toHaveAttribute('aria-disabled', 'true')
    first.unmount()
    setup([horizontal], { respond: () => new Promise<never>(() => {}) })
    await act(async () => { fireEvent.click(within(rowOf(horizontal.summary)).getByRole('button', { name: '暂不处理' })) })
    expect(within(rowOf(horizontal.summary)).getByRole('button', { name: '其他处理' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('叉在命令进行中不可点（半透明、带原因）', async () => {
    setup([horizontal], { respond: () => new Promise<never>(() => {}) })
    const cross = within(rowOf(horizontal.summary)).getByRole('button', { name: '暂不处理' })
    await act(async () => { fireEvent.click(cross) })
    expect(within(rowOf(horizontal.summary)).getByRole('button', { name: '暂不处理' })).toHaveAttribute('aria-disabled', 'true')
  })
})

describe('待处理：告知类卡片的正文改成建议块', () => {
  const planOf = (title: string) => [...rowOf(title).querySelectorAll('.pm-suggestion .pm-plan-sec')].map(sec => sec.textContent)

  it('例外提示：建议是两条都对怎么用，理由是体检写的那一句', () => {
    setup([exception])
    expect(planOf('一条是另一条的例外')).toEqual(['建议：两条都对：在更窄的范围里按它来，其余照通用的那条。看过了就点右上角不再提醒。', '理由：老脚本目录另用 npm。'])
  })

  it('几个项目另有规定：建议是看看它还适不适合当全局默认', () => {
    setup([globalDefault])
    expect(planOf('2 个项目另有规定')).toEqual(['建议：这条全局记忆在 2 个项目里另有规定，看看它是否还适合作为全局默认。'])
  })

  it('指向的旧记忆已不在：建议是去掉失效的那一项，理由是那条旧记忆没了', () => {
    setup([orphan])
    expect(planOf('指向的旧记忆已不在')).toEqual(['建议：打开文件，去掉 supersedes 里失效的那一项。', '理由：它记着取代了一条旧记忆，那条已经删除或找不到了。'])
  })
})

describe('待处理：读不出的文件', () => {
  const APP = { kind: 'workspace', workspacePath: '/w/app' } as const
  const globalBroken: Item<'unreadable-file'> = { ...(unreadable as Item<'unreadable-file'>), layer: { kind: 'global' }, filePath: '/m/global/broken.md', relativePath: 'global/broken.md' }
  /** 体检视图：每个范围普通职责，duties 按范围键覆盖。 */
  const checkupsOf = (duties: Record<string, 'full' | 'dreams'>): CheckupView => ({
    version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: 7, allResult: null, model: null,
    scopes: [{ kind: 'global' } as const, APP].map(scope => ({
      checkupDuty: duties[scope.kind === 'global' ? 'global' : scope.workspacePath] ?? 'full', scope, isCheckable: true, frequency: 7, isOwn: false,
      lastCheckupAt: NOW, nextCheckupAt: NOW, isDue: false, isInProgress: false, failure: null, modelUnavailable: null, lastResult: null,
    })),
  })
  const withDuties = (items: PendingItem[], duties: Record<string, 'full' | 'dreams'>) =>
    setup(items, { views: { pending: view(...items), health: scannedHealth(NOW), checkups: checkupsOf(duties) } })
  const BODY = '这个文件读不出来，里面的记忆暂时不会带入对话，原因见上。可以按原因自己修好，也可以在对话里让 Agent 帮你修；它动手前可能会请你确认，你同意后才会改。修好后重新打开记忆页，这条提醒会消失。'
  const noteOf = (row: Element) => row.querySelector('.pm-advice-text')?.textContent

  it('「暂不处理」发 hold-unreadable，带卡所在的层、文件和卡上的报错原文；结果行写报错不变就不再提醒、没有撤销', async () => {
    const { commands } = setup([unreadable])
    await act(async () => { fireEvent.click(within(rowOf('有个文件读不出来')).getByRole('button', { name: '暂不处理' })) })
    const card = unreadable as Item<'unreadable-file'>
    expect(commands()).toEqual([{ cmd: 'hold-unreadable', layer: APP, filePath: card.filePath, error: card.error }])
    const result = screen.getByRole('article', { name: '有个文件读不出来' })
    expect(result.querySelector('.pm-result-row strong')?.textContent).toBe('暂不处理')
    expect(result.querySelector('.pm-result-row')).toHaveTextContent('暂不处理这个文件的报错不变就不再提醒。文件里的记忆仍不会带入对话。')
    expect(within(result).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('开着记忆梦境的范围，卡上写梦境会停在这里：项目写「这个项目」、全局写「全局记忆」', () => {
    withDuties([unreadable, { ...globalBroken, relativePath: 'global/broken.md' }], { '/w/app': 'dreams', 'global': 'dreams' })
    const [project, global] = screen.getAllByRole('heading', { level: 3, name: '有个文件读不出来' }).map(h => noteOf(h.closest('.pm-pending-row')!))
    expect(project).toBe(`${BODY}这个项目的记忆梦境会停在这里，修好后恢复。`)
    expect(global).toBe(`${BODY}全局记忆的记忆梦境会停在这里，修好后恢复。`)
  })

  it('没开记忆梦境的范围、体检视图还没到时，卡上不提梦境', () => {
    withDuties([unreadable], { global: 'dreams' })
    expect(noteOf(rowOf('有个文件读不出来'))).toBe(BODY)
    cleanup()
    setup([unreadable])
    expect(noteOf(rowOf('有个文件读不出来'))).toBe(BODY)
  })
})

describe('待处理：密钥卡', () => {
  it('密钥卡的「打开文件」打开那个文件', async () => {
    const { gateway } = setup([secret])
    expect(screen.queryByRole('button', { name: '打开文件改写' })).toBeNull()
    await act(async () => { fireEvent.click(within(rowOf('这条记忆里有密钥')).getByRole('button', { name: '打开文件' })) })
    expect(gateway.opened).toEqual([{ path: '/m/app/deploy.md' }])
  })
})

describe('待处理：密钥误报', () => {
  type Secret = Extract<PendingItem, { kind: 'secret' }>
  const secretOf = (id: string, at: { scope: 'global' } | { workspacePath: string }): Secret => ({
    kind: 'secret', level: 'must-fix',
    memory: memory({ id, name: `密钥-${id}`, content: '部署 token [已隐藏]', digest: `sha1:${id}`, filePath: `/m/${id}.md`, hasSecret: true, ...('scope' in at ? { scope: 'global', workspacePath: undefined } : { workspacePath: at.workspacePath }) }),
  })
  const dialog = () => screen.getByRole('dialog', { name: '确认这不是密钥？' })
  /** 第 i 张密钥卡（按页面顺序）上的「这是误报」。 */
  const crossAt = (i: number) => screen.getAllByRole('heading', { level: 3, name: '这条记忆里有密钥' }).map(h => within(h.closest('article')!).getByRole('button', { name: '这是误报' }))[i]!
  /** 记忆 id 为 id 的那张密钥卡上的「这是误报」。 */
  const crossOfMemory = (id: string) => within(document.querySelector(`[data-memory-id="${id}"]`)!.closest('article')!).getByRole('button', { name: '这是误报' })
  const consequence = () => dialog().querySelector('.pm-misreport-consequence')?.textContent

  it('记忆文件开头带 BOM：「显示原文」照样只显示正文', async () => {
    const only = secretOf('s1', { workspacePath: '/w/app' })
    setup([only], { files: { '/m/s1.md': '\uFEFF---\nname: 密钥-s1\n---\n部署 token 不是密钥的一串\n' } })
    fireEvent.click(crossAt(0))
    await act(async () => { fireEvent.click(within(dialog()).getByRole('button', { name: '显示原文' })) })
    expect(within(dialog()).getByText('部署 token 不是密钥的一串')).toBeInTheDocument()
  })

  it('叉打开模态确认框：标题、这条记忆（照旧打码，可显示原文）、后果、小字；按钮「取消」「确认是误报」，初始焦点在「取消」', async () => {
    const only = secretOf('s1', { workspacePath: '/w/app' })
    setup([only], { files: { '/m/s1.md': '---\nname: 密钥-s1\n---\n部署 token 不是密钥的一串\n' } })
    fireEvent.click(crossAt(0))
    const d = dialog()
    expect(d).toHaveAttribute('aria-modal', 'true')
    expect(within(d).getByText('部署 token [已隐藏]')).toBeInTheDocument()
    expect(consequence()).toBe('确认后不再提示这一条，这个项目恢复打分。带入对话时这一段仍会隐藏；想让模型看到原文，打开文件改写这一段。')
    expect(within(d).getByText('记忆内容有改动时会重新检测。')).toHaveClass('pm-misreport-note')
    expect(within(d).getByRole('button', { name: '取消' })).toHaveFocus()
    expect(within(d).getByRole('button', { name: '确认是误报' })).toHaveClass('pm-btn--danger')
    await act(async () => { fireEvent.click(within(d).getByRole('button', { name: '显示原文' })) })
    expect(within(d).getByText('部署 token 不是密钥的一串')).toBeInTheDocument()
    fireEvent.click(within(d).getByRole('button', { name: '隐藏原文' }))
    expect(within(d).getByText('部署 token [已隐藏]')).toBeInTheDocument()
  })

  it('取消、Esc 关掉确认框，不发命令', () => {
    const { commands } = setup([secretOf('s1', { workspacePath: '/w/app' })])
    fireEvent.click(crossAt(0))
    fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(crossAt(0))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(commands()).toEqual([])
  })

  it('确认后发 misreport-secret（带卡所在的层和卡的版本）；结果行写已确认是误报、没有撤销', async () => {
    const card = secretOf('s1', { workspacePath: '/w/app' })
    const { commands } = setup([card])
    fireEvent.click(crossAt(0))
    await act(async () => { fireEvent.click(within(dialog()).getByRole('button', { name: '确认是误报' })) })
    expect(commands()).toEqual([{ cmd: 'misreport-secret', memoryId: 's1', layer: { kind: 'workspace', workspacePath: '/w/app' }, base: { updatedAt: card.memory.updatedAt, digest: 'sha1:s1' } }])
    expect(screen.queryByRole('dialog')).toBeNull()
    const result = screen.getByRole('article', { name: '这条记忆里有密钥' })
    expect(result.querySelector('.pm-result-row strong')?.textContent).toBe('已确认是误报')
    expect(result.querySelector('.pm-result-row')).toHaveTextContent('已确认是误报这条不再按密钥提醒，内容改了会重新检测。')
    expect(within(result).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('同一个项目还有别的密钥卡：写还有几处、处理完才恢复打分；别的项目、全局的不算', () => {
    setup([secretOf('a1', { workspacePath: '/w/app' }), secretOf('a2', { workspacePath: '/w/app' }), secretOf('a3', { workspacePath: '/w/app' }), secretOf('b1', { workspacePath: '/w/blog' }), secretOf('g1', { scope: 'global' })])
    fireEvent.click(crossOfMemory('a2'))
    expect(consequence()).toBe('确认后不再提示这一条。这个项目还有 2 处密钥，处理完才恢复打分。带入对话时这一段仍会隐藏；想让模型看到原文，打开文件改写这一段。')
    fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }))
    fireEvent.click(crossOfMemory('b1'))
    expect(consequence()).toBe('确认后不再提示这一条，这个项目恢复打分。带入对话时这一段仍会隐藏；想让模型看到原文，打开文件改写这一段。')
  })

  it('全局记忆：只有这一处写全局记忆恢复打分；还有别的写全局记忆还有几处', () => {
    setup([secretOf('g1', { scope: 'global' }), secretOf('a1', { workspacePath: '/w/app' })])
    fireEvent.click(crossOfMemory('g1'))
    expect(consequence()).toBe('确认后不再提示这一条，全局记忆恢复打分。带入对话时这一段仍会隐藏；想让模型看到原文，打开文件改写这一段。')
    cleanup()
    setup([secretOf('g1', { scope: 'global' }), secretOf('g2', { scope: 'global' })])
    fireEvent.click(crossAt(0))
    expect(consequence()).toBe('确认后不再提示这一条。全局记忆还有 1 处密钥，处理完才恢复打分。带入对话时这一段仍会隐藏；想让模型看到原文，打开文件改写这一段。')
  })

  it('卡上照旧不能就地改：没有修改入口', () => {
    setup([secretOf('s1', { workspacePath: '/w/app' })])
    const card = screen.getByRole('heading', { level: 3, name: '这条记忆里有密钥' }).closest('article')!
    expect(within(card).queryByRole('button', { name: /修改|自己改/ })).toBeNull()
  })
})

describe('待处理：建议块只写做什么，采纳后的后果写在卡底按钮左边', () => {
  const advice = (type: Item<'advice'>['type'], id: string, overrides: Parameters<typeof memory>[0] = {}): Item<'advice'> => ({
    kind: 'advice', level: 'advice', type, memories: [memory({ id, name: `记忆 ${id}`, filePath: `/m/app/${id}.md`, digest: `sha1:${id}`, ...overrides })],
  })
  const pair: Item<'advice'> = {
    kind: 'advice', level: 'advice', type: 'redundancy', memories: [
      memory({ id: 'r1', name: 'pg-real', content: '左边的内容。', filePath: '/m/app/r1.md', digest: 'sha1:r1' }),
      memory({ id: 'r2', name: 'pg-mock', content: '右边的内容。', filePath: '/m/app/r2.md', digest: 'sha1:r2' }),
    ],
  }
  const heldVersion: Item<'important-pending'> = {
    ...held, cause: 'important', verdicts: ['adopt', ...held.verdicts],
    proposal: { change: 'state-change', newerId: 'new', reason: '后一条是改端口之后记的', excerpts: [] },
  }
  const { promoteId: _promoteId, ...crossNoPlan } = cross
  const { current: _current, ...missedNoPlan } = missed
  const card = () => screen.getAllByRole('article')[0]!
  const suggestionOf = () => card().querySelector('.pm-suggestion .pm-plan-sec')?.textContent
  const consequenceOf = () => card().querySelector('.pm-unified-actions > .pm-unified-consequence')?.textContent
  type Row = readonly [label: string, item: PendingItem, suggestion: string, consequence: string, init: Parameters<typeof setup>[1]]
  const ROWS: readonly Row[] = [
    ['提升候选', promote, '提升为全局。', '所有项目都会带入它，可以撤销。', {}],
    ['提升候选（目标是 AGENTS.md）', promote, '写进 AGENTS.md。', '之后由你自己维护，插件不再体检它，有效期也不再生效。', { config: { ...config, globalPromoteTarget: 'agents-md' } }],
    ['放错层（该放全局）', advice('misplaced', 'mu'), '提升为全局。', '所有项目都会带入它，可以撤销。', {}],
    ['放错层（只和一个项目有关）', advice('misplaced', 'md', { scope: 'global', workspacePath: undefined, filePath: '/m/global/md.md' }), '移到 app。', '以后只在这个项目里带入，可以撤销。', {}],
    ['跨项目重复', cross, '把 blog 里的「commit-style」提升为全局。', '所有项目都会带入它，可以撤销。各项目里的另外几条不动。', {}],
    ['跨项目重复（没有建议提升哪条）', crossNoPlan, '选一个项目里的这条提升为全局。', '所有项目都会带入它，可以撤销。', {}],
    ['漏记的变化', missed, '用「port-8200」替换「port-8100」。', '「port-8100」进「最近删除」，不再带入对话，可以撤销；它里面没有密钥或像密钥的内容时，会留作「port-8200」的历史版本。', {}],
    ['漏记的变化（没判断哪条是现在的）', missedNoPlan, '选出哪条是现在的状态。', '另一条进「最近删除」，不再带入对话，可以撤销；它里面没有密钥或像密钥的内容时，会留作现在那条的历史版本。', {}],
    ['已过有效期', advice('expired', 'e1', { validTo: NOW - 1 }), '删除这条。', '删掉的 14 天内可在「最近删除」恢复。', {}],
    ['和指令文件重复', advice('redundancy', 'rb'), '删除这条。', '删掉的 14 天内可在「最近删除」恢复。', {}],
    ['很久没确认', advice('stale', 's1', { lastConfirmedAt: NOW - 400 * 86_400_000 }), '确认它仍然有效。', '之后照常带入对话。', {}],
    ['内容过长', advice('bloat', 'b1'), '让模型把它压缩成要点。', '会先出稿给你看对照，确认后才改。', {}],
    ['表述不清', advice('unclear', 'u1'), '让模型把缺的背景、对象或条件写清楚。', '会先出稿给你看对照，确认后才改。', {}],
    ['内容重复的两条', pair, '把两条合成一条，各自独有的信息都留下。', '会先出稿给你看对照，确认后才改；被并入的那条进最近删除。', {}],
    ['重要、等你定（新的替换旧的）', heldVersion, '把「port-8100」并为「port-8200」的历史版本', '「port-8100」不再作为独立的当前记忆，可以撤销。', {}],
  ]

  it.each(ROWS)('%s', (_label: string, item: PendingItem, suggestion: string, consequence: string, init: Parameters<typeof setup>[1]) => {
    setup([item], init)
    expect(suggestionOf()).toBe(`建议：${suggestion}`)
    expect(consequenceOf()).toBe(consequence)
    expect(card().querySelector('.pm-suggestion')).not.toHaveTextContent(consequence)
  })

  it('英文同步拆开：建议那句只写做什么，后果另成一句', () => {
    expect(en['pending.unified.promote.global']).toBe('Promote it to global.')
    expect(en['pending.unified.globalAfter']).toBe('Every project brings it in. You can undo this.')
    expect(en['pending.unified.promote.agentsMd']).toBe('Write it into AGENTS.md.')
    expect(en['pending.unified.promote.agentsMdAfter']).toBe('You maintain it from then on: the plugin stops checking it, and its end date no longer applies.')
  })

  it('展开「其他处理」时卡底换成面板，后果说明跟着收起，建议块不变', () => {
    setup([promote])
    const before = suggestionOf()
    openOther(card())
    expect(consequenceOf()).toBeUndefined()
    expect(suggestionOf()).toBe(before)
  })
})
