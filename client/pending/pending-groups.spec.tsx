import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { type PendingItem } from '../../src/gui/contract.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { ALL_SCOPE, createNavStore } from '../nav.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { PendingTab } from './PendingTab.tsx'
import { config, horizontal, vertical, promote, secret, overflow, unreadable, tidy, view, scannedHealth, setup, ruleConflict, ruleVertical, cardOfTitle, directLabels, openOther, pickDirect, rowLabels } from './test-pending.tsx'


describe('待处理：按三档分组', () => {
  it('页面开着时新来的条目带入场动效（撑开再落进来），打开时已有的不带', () => {
    const { gateway } = setup([horizontal])
    // 入场包在整张卡（行）外面
    const arrivalOf = (title: string) => screen.getByRole('heading', { level: 3, name: title }).closest('.pm-arrive > .pm-arrive-body > .pm-pending-row')
    expect(arrivalOf('测试里怎么准备数据库，两条记忆互相矛盾')).toBeNull()
    act(() => { gateway.setView('pending', view(secret, horizontal)) })
    expect(arrivalOf('这条记忆里有密钥')).not.toBeNull()
    expect(arrivalOf('测试里怎么准备数据库，两条记忆互相矛盾')).toBeNull()
  })

  it('新来的卡命令进行中、视图先刷新掉它：卡片不重挂，按钮仍是进行中', async () => {
    const { gateway } = setup([secret], { respond: () => new Promise<never>(() => {}) })
    act(() => { gateway.setView('pending', view(secret, horizontal)) })
    const card = cardOfTitle('测试里怎么准备数据库，两条记忆互相矛盾')
    pickDirect('保留 A', card)
    await act(async () => { fireEvent.click(within(card.querySelector('.pm-soft-confirm') as HTMLElement).getByRole('button', { name: '保留 A' })) })
    act(() => { gateway.setView('pending', view(secret)) })
    const after = cardOfTitle('测试里怎么准备数据库，两条记忆互相矛盾')
    expect(after).toBe(card)
  })

  it('严重在前、需处理在后，档名带条数；读不出的文件归需处理；档内按视图顺序出卡', () => {
    setup([secret, unreadable, horizontal, vertical, promote, overflow])
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['严重 1', '需处理 5'])
    const severe = screen.getByRole('region', { name: '严重 1' })
    expect(within(severe).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['这条记忆里有密钥'])
    expect(within(screen.getByRole('region', { name: '需处理 5' })).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual([
      '有个文件读不出来', '测试里怎么准备数据库，两条记忆互相矛盾', '包管理器和基线矛盾', '这条适合所有项目', '带入的记忆超出上限',
    ])
  })

  it('密钥卡标红三角；读不出的文件在需处理一档、标琥珀圆点（标题和上面对齐）', () => {
    setup([secret, unreadable])
    const [secretCard] = within(screen.getByRole('region', { name: '严重 1' })).getAllByRole('article')
    // 卡上的档位图标和档名前的一样只是装饰，档名已经说清是哪一档
    expect(secretCard!.querySelector('.pm-pending-head [data-pm-marker="secret"]')).toHaveAttribute('aria-hidden', 'true')
    const [fileCard] = within(screen.getByRole('region', { name: '需处理 1' })).getAllByRole('article')
    expect(fileCard!.querySelector('.pm-pending-head .pm-marker--pending')).not.toBeNull()
  })

  it('某一档没有待处理项：整档不画', () => {
    setup([horizontal])
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['需处理 1'])
    expect(screen.queryByRole('region', { name: /严重/ })).toBeNull()
  })

  it('只有读不出的文件：只画需处理这一档', () => {
    setup([unreadable])
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['需处理 1'])
  })

  it('三档按「严重 / 需处理 / 建议关注」排；档名前是各自的图标（红三角、琥珀实心点、空心圈），档名后各写一句小字', () => {
    setup([secret, horizontal, tidy])
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['严重 1', '需处理 1', '建议关注 1'])
    const head = (name: RegExp) => screen.getByRole('region', { name }).querySelector('.pm-pending-group-head')!
    expect([/^严重/, /^需处理/, /^建议关注/].map(name => head(name).querySelector('.pm-marker')?.getAttribute('data-pm-marker'))).toEqual(['secret', 'pending', 'notice'])
    expect([/^严重/, /^需处理/, /^建议关注/].map(name => head(name).querySelector('.pm-pending-group-note')?.textContent)).toEqual([
      '·有风险，请尽快处理', '·建议尽快处理', '·影响有限，可按需处理',
    ])
    // 图标只是装饰：档名已经说清是哪一档
    expect(head(/^严重/).querySelector('.pm-marker')).toHaveAttribute('aria-hidden', 'true')
  })

  it('一档里的卡都处理完、视图也跟上了：档里还有刚处理的结果行，这一档照常显示，档名不写 0', async () => {
    const { gateway } = setup([secret, horizontal])
    ruleConflict('保留 A')
    await screen.findByText('已保留「postgres-in-tests」')
    act(() => { gateway.setView('pending', view(secret)) })
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['严重 1', '需处理'])
    expect(within(screen.getByRole('region', { name: '需处理' })).getByText('已保留「postgres-in-tests」')).toBeInTheDocument()
  })

  it('只有建议关注折叠：超过 5 张先露 5 张；严重、需处理超过 5 张也全部显示', () => {
    const conflicts = Array.from({ length: 6 }, (_, i) => ({ ...horizontal, decisionId: `d${i}`, summary: `冲突 ${i}` }) as PendingItem)
    const secrets = Array.from({ length: 6 }, (_, i) => ({ ...secret, memory: memory({ id: `s${i}`, content: `token ${i}`, filePath: `/m/app/s${i}.md` }) }) as PendingItem)
    const tidies = Array.from({ length: 6 }, (_, i) => ({ ...tidy, memories: [memory({ id: `t${i}`, name: `很长的一条 ${i}`, digest: `sha1:t${i}`, filePath: `/m/app/t${i}.md` })] }) as PendingItem)
    setup([...secrets, ...conflicts, ...tidies])
    const cardsIn = (name: RegExp) => within(screen.getByRole('region', { name })).getAllByRole('article')
    expect([cardsIn(/^严重/).length, cardsIn(/^需处理/).length, cardsIn(/^建议关注/).length]).toEqual([6, 6, 5])
    expect(screen.getAllByRole('button', { name: /展开其余/ }).map(b => b.textContent)).toEqual(['展开其余 1 条'])
  })

  it('点「展开其余 N 条」：展开出来的卡带入场动效，原来露着的不带', () => {
    const tidies = Array.from({ length: 7 }, (_, i) => ({ ...tidy, memories: [memory({ id: `t${i}`, name: `很长的一条 ${i}`, digest: `sha1:t${i}`, filePath: `/m/app/t${i}.md` })] }) as PendingItem)
    setup(tidies)
    // 入场包在整张卡（行）外面
    const rows = () => [...screen.getByRole('region', { name: /^建议关注/ }).querySelectorAll('.pm-pending-row')]
    expect(rows().filter(row => row.closest('.pm-arrive') !== null)).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '展开其余 2 条' }))
    expect(rows().map(row => row.matches('.pm-arrive > .pm-arrive-body > .pm-pending-row'))).toEqual([false, false, false, false, false, true, true])
  })

  it('全部处理完：档上方写「都处理完了，Agent 之后按你的决定来。」，结果卡还在原位', async () => {
    const { gateway } = setup([horizontal, tidy])
    expect(screen.queryByText('都处理完了，Agent 之后按你的决定来。')).toBeNull()
    ruleConflict('保留 A')
    await screen.findByText('已保留「postgres-in-tests」')
    act(() => { gateway.setView('pending', view(tidy)) })
    // 还剩一条建议关注：不算处理完
    expect(screen.queryByText('都处理完了，Agent 之后按你的决定来。')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '不再提醒' }))
    await screen.findByText('不再扣分；内容改了会重新提醒。')
    const done = screen.getByText('都处理完了，Agent 之后按你的决定来。')
    // 在第一组上面
    expect(done.compareDocumentPosition(screen.getAllByRole('heading', { level: 2 })[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()
  })

  it('裁决后结果卡留在原来那一档；档名的数只算还在等你的', async () => {
    setup([secret, horizontal, promote])
    // 没处理过的卡不带结果卡的淡入
    expect(document.querySelector('.pm-pending-item--result')).toBeNull()
    ruleConflict('保留 A')
    await screen.findByText('已保留「postgres-in-tests」')
    const yourCall = screen.getByRole('region', { name: '需处理 1' })
    expect(within(yourCall).getByText('已保留「postgres-in-tests」')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: '严重 1' })).toBeInTheDocument()
    // 标记列不空出来：处理完仍是这一档的图标，排在结果行最前
    expect(within(yourCall).getByText('已保留「postgres-in-tests」').closest('article')!.querySelector('.pm-result-row .pm-marker--pending')).not.toBeNull()
    expect(within(yourCall).getByText('已保留「postgres-in-tests」').closest('article')).toHaveClass('pm-pending-item--result')
  })
})

describe('待处理：各类卡', () => {

  it('横向冲突：A / B 原文、类型显示名；「保留 B」确认后发对应 verdict', async () => {
    const { commands } = setup([horizontal])
    const a = screen.getByRole('region', { name: '记忆 A' })
    expect(within(a).getByText('测试用真实 Postgres。')).toBeInTheDocument()
    expect(within(a).getByText('行为偏好')).toBeInTheDocument()
    ruleConflict('保留 B')
    await waitFor(() => { expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-h', verdict: 'keep-right' }]) })
  })

  it('横向冲突：没有可采纳的建议、不能交给模型时直接处理一排（同一范围的一对没有记成例外）、不带说明行（后果写在各自的原位确认里），决定前按哪条写在标题下；结果带撤销', async () => {
    const { commands } = setup([horizontal])
    // 卡底只有「其他处理」；展开后是「直接处理」一排，上面写不能交给模型的原因
    expect(rowLabels(cardOfTitle(horizontal.summary))).toEqual(['其他处理'])
    openOther()
    expect(directLabels()).toEqual(['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突'])
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByText('决定之前，Agent 按你明确说过的 A 来做。')).toBeInTheDocument()
    expect(document.querySelector('.pm-keep-line')).toBeNull()
    ruleConflict('都保留，不算冲突')
    await screen.findByText('按你的选择处理。两条都留着；它们都不变时，体检不再报这一对。')
    expect(screen.queryByRole('group')).toBeNull()
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-h', verdict: 'not-conflict' }])
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()
  })

  it('偏好方不是你明确说过的：只写按哪条', () => {
    setup([{ ...horizontal, preferredId: 'b' } as PendingItem])
    expect(screen.getByText(/决定之前，Agent 按 B 来做。/)).toBeInTheDocument()
  })

  it('垂直冲突：写明指令文件不会被改动、处理只针对这条记忆；直接处理原位确认后走裁决：「都保留，不算冲突」= not-conflict、「以文件为准，删除这条」= keep-right', async () => {
    const { commands, gateway } = setup([vertical])
    expect(screen.getByText('指令文件不会被改动，处理只针对这条记忆。')).toBeInTheDocument()
    expect(screen.getByText('基线：AGENTS.md：用 pnpm')).toBeInTheDocument()
    ruleVertical('都保留，不算冲突')
    await screen.findByText('已标为不冲突')
    act(() => { gateway.setView('pending', view(vertical)) })
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => { expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-v' }) })
    await waitFor(() => { expect(within(cardOfTitle(vertical.summary)).getByRole('button', { name: '其他处理' })).toBeInTheDocument() })
    ruleVertical('以文件为准，删除这条')
    await screen.findByText('这条记忆已删除，可在「最近删除」恢复。')
    expect(commands()).toEqual([
      { cmd: 'resolve', decisionId: 'd-v', verdict: 'not-conflict' },
      { cmd: 'undo', decisionId: 'd-v' },
      { cmd: 'resolve', decisionId: 'd-v', verdict: 'keep-right' },
    ])
  })

  it('提升候选：「按建议处理」直接发 promote（不再弹确认），结果可撤销；「留在本项目」发 keep-local', async () => {
    const { commands } = setup([promote])
    expect(screen.getByText('提升为全局。')).toBeInTheDocument()
    expect(screen.getByText('所有项目都会带入它，可以撤销。')).toHaveClass('pm-unified-consequence')
    fireEvent.click(screen.getByRole('button', { name: '按建议处理' }))
    await screen.findByText('已提升为全局')
    expect(screen.getByText('所有项目都会带入它，之后可以撤销。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()
    expect(commands()).toEqual([{ cmd: 'promote', decisionId: 'd-p', target: 'global' }])
  })

  it('留在本项目（右上角的「暂不处理」）：结果写「这条记忆不变时不再提醒」', async () => {
    const { commands } = setup([promote])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '暂不处理' })) })
    await screen.findByText('这条记忆不变时不再提醒。')
    expect(commands()).toEqual([{ cmd: 'keep-local', decisionId: 'd-p' }])
  })

  it('候选在本项目里：标题和按钮不写项目名', () => {
    setup([promote])
    expect(screen.getByRole('heading', { name: '这条适合所有项目' })).toBeInTheDocument()
    expect(screen.getByText('提升为全局。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '按建议处理' })).toBeInTheDocument()
  })

  it('提升目标是 AGENTS.md：建议写「写进 AGENTS.md」并说明插件不再管理；结果不能撤销', async () => {
    const { commands } = setup([promote], { config: { ...config, globalPromoteTarget: 'agents-md' } })
    expect(screen.getByText('写进 AGENTS.md。')).toBeInTheDocument()
    expect(screen.getByText('之后由你自己维护，插件不再体检它，有效期也不再生效。')).toHaveClass('pm-unified-consequence')
    fireEvent.click(screen.getByRole('button', { name: '按建议处理' }))
    await screen.findByText('已写进 AGENTS.md')
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
    expect(commands()).toEqual([{ cmd: 'promote', decisionId: 'd-p', target: 'agents-md' }])
  })

  it('候选在别的项目里：标题写明项目名；还没读到配置时「按建议处理」不可用', () => {
    const other: PendingItem = { ...promote, memory: memory({ id: 'p2', workspacePath: '/w/blog' }) } as PendingItem
    setup([other], { config: undefined })
    expect(screen.getByRole('heading', { name: '「blog」里的这条适合所有项目' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '按建议处理' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('button', { name: '按建议处理' })).toHaveAttribute('title', '正在读取设置…')
  })

  it('候选在别的项目里：处理后结果卡的标题仍写项目名，和处理前一致', async () => {
    const other: PendingItem = { ...promote, memory: memory({ id: 'p2', workspacePath: '/w/blog' }) } as PendingItem
    setup([other])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '暂不处理' })) })
    await screen.findByText('这条记忆不变时不再提醒。')
    expect(screen.getByRole('heading', { name: '「blog」里的这条适合所有项目' })).toBeInTheDocument()
  })

  it('别的项目里的记忆：卡上元信息写项目名，不写「本项目」；本项目的照旧写「本项目」', () => {
    const other: PendingItem = { ...promote, memory: memory({ id: 'p2', workspacePath: '/w/blog' }) } as PendingItem
    const cross: PendingItem = { ...horizontal, right: memory({ id: 'b2', content: '博客里 mock 数据库。', workspacePath: '/w/blog' }) } as PendingItem
    const { container } = setup([other, cross])
    const metas = [...container.querySelectorAll('.pm-mc-meta')].map(el => el.textContent)
    expect(metas).toHaveLength(3)
    expect(metas[0]).toMatch(/^行为偏好blog你/)
    expect(metas[1]).toMatch(/^行为偏好本项目你/)
    expect(metas[2]).toMatch(/^行为偏好blog你/)
  })

  it('候选是否在别的项目：按会话归属判断（对照里的软链接、项目子目录都算本项目；嵌套子项目里的会话看外层的记忆算别的项目）', () => {
    const check = (session: { kind: 'ready'; sessionId: string; cwd: string; workspaces?: Record<string, string>; sessionWorkspaces?: Record<string, string> }, heading: string) => {
      const gateway = createFakeGateway({ session, config, views: { pending: view(promote), health: scannedHealth(NOW) } })
      const { unmount } = renderInShell(<PendingTab nav={createNavStore()} session={session} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} />, gateway)
      expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument()
      unmount()
    }
    check({ kind: 'ready', sessionId: 's1', cwd: '/link/app', workspaces: { '/link/app': '/w/app' } }, '这条适合所有项目')
    check({ kind: 'ready', sessionId: 's1', cwd: '/w/app/sub' }, '这条适合所有项目')
    check({ kind: 'ready', sessionId: 's1', cwd: '/w/app/pkg', workspaces: { '/w/app/pkg': '/w/app/pkg' } }, '「app」里的这条适合所有项目')
    // 有按对话 id 的归属时以它为准，不看目录
    check({ kind: 'ready', sessionId: 's1', cwd: '/w/app', sessionWorkspaces: { s1: '/w/app#0a1b2c3d' } }, '「app」里的这条适合所有项目')
    check({ kind: 'ready', sessionId: 's1', cwd: '/w/blog', sessionWorkspaces: { s1: '/w/app' } }, '这条适合所有项目')
  })

  it('超限：「整理记忆 ›」去全部记忆，作用域是这张卡那一层（项目或全局），不发命令', () => {
    const nav = createNavStore()
    const global: PendingItem = { kind: 'overflow', level: 'your-call', decisionId: 'd-g', firstSeenAt: 5, mode: 'strict', tier: 0 }
    const { commands } = setup([overflow, global], {}, nav)
    const [projectLink, globalLink] = screen.getAllByRole('button', { name: '整理记忆 ›' })
    fireEvent.click(projectLink!)
    expect(nav.get()).toMatchObject({ view: 'library', scope: { kind: 'workspace', workspacePath: '/w/app' }, memoryId: undefined })
    fireEvent.click(globalLink!)
    expect(nav.get()).toMatchObject({ view: 'library', scope: { kind: 'global' }, memoryId: undefined })
    expect(commands()).toEqual([])
  })

  it('超限：写出超出量与放宽到的档位；右上角叉「暂不处理」发 dismiss-overflow', async () => {
    const { commands } = setup([overflow])
    expect(screen.getByText('超出上限 25% 以上，已自动放宽到 5,000（上限 4,000）。')).toBeInTheDocument()
    // 范围由胶囊或当前范围交代，不再另写一行「在 X 项目里」
    expect(screen.queryByText('在 app 项目里')).toBeNull()
    const dismiss = screen.getByRole('button', { name: '暂不处理' })
    expect(dismiss).toHaveClass('pm-dismiss')
    expect(dismiss.closest('.pm-pending-head')).not.toBeNull()
    fireEvent.click(dismiss)
    await screen.findByText('用量再升一档时再提醒你。')
    expect(commands()).toEqual([{ cmd: 'dismiss-overflow', decisionId: 'd-o' }])
    // 忽略的提醒可撤销：撤销发 undo，提醒卡回来
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-o' })
    expect(screen.getByRole('button', { name: '暂不处理' })).toBeInTheDocument()
  })

  it('超限：「调高上限」走单字段配置写入，默认填下一档；不比当前上限大的值不写', async () => {
    const { gateway } = setup([overflow])
    const input = screen.getByRole('textbox', { name: /调高上限/ })
    expect(input).toHaveValue('6000')
    fireEvent.change(input, { target: { value: '3000' } })
    expect(screen.getByText('填一个比 4,000 大的整数。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(gateway.configWrites).toEqual([])
    fireEvent.change(input, { target: { value: '5500' } })
    expect(screen.getByText('触发新上限前不会再提醒。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await screen.findByText('上限已调到 5,500')
    expect(gateway.configWrites).toEqual([{ field: 'snapshotTokenBudget', value: 5500 }])
    expect(gateway.executed).toEqual([])
  })

  it('超限：宿主没写进上限时，卡上写没保存成功，卡留着、上限框还在，可以再保存', async () => {
    const { gateway } = setup([overflow], { configOk: false })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('没有保存成功，再试一次。')
    expect(gateway.configWrites).toEqual([{ field: 'snapshotTokenBudget', value: 6000 }])
    expect(screen.queryByText('上限已调到 6,000')).toBeNull()
    expect(screen.getByRole('textbox', { name: /调高上限/ })).toHaveValue('6000')
    expect(screen.getByRole('button', { name: '保存' })).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('超限：还没读到设置时「保存」的提示写正在读取设置，不写缺数字的「填一个比  大的整数」', () => {
    setup([overflow], { config: undefined })
    expect(screen.getByRole('button', { name: '保存' })).toHaveAttribute('title', '正在读取设置…')
  })

  it('超限：保存上限期间右上角的叉「暂不处理」不可用', async () => {
    const { gateway, commands } = setup([overflow])
    let finish: ((ok: boolean) => void) | undefined
    gateway.setConfig = () => new Promise<boolean>((resolve) => { finish = resolve })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    const dismiss = screen.getByRole('button', { name: '暂不处理' })
    expect(dismiss).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(dismiss)
    expect(commands()).toEqual([])
    await act(async () => { finish?.(true) })
    await screen.findByText('上限已调到 6,000')
  })

  it('严格模式超限：写 95%', () => {
    setup([{ ...overflow, mode: 'strict', tier: 0 } as PendingItem])
    expect(screen.getByText('已用到上限 4,000 的 95%，再多的记忆不会带入。')).toBeInTheDocument()
  })

  it('读不出的文件：相对路径 + 解析器原话；「打开文件」「在…中显示」走宿主打开', async () => {
    const { gateway } = setup([unreadable])
    expect(screen.getByText('app/broken.md')).toBeInTheDocument()
    expect(screen.getByText(unreadable.kind === 'unreadable-file' ? unreadable.error : '')).toBeInTheDocument()
    expect(screen.getByText('这个文件读不出来，里面的记忆暂时不会带入对话，原因见上。可以按原因自己修好，也可以在对话里让 Agent 帮你修；它动手前可能会请你确认，你同意后才会改。修好后重新打开记忆页，这条提醒会消失。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    fireEvent.click(screen.getByRole('button', { name: /中显示/ }))
    await waitFor(() => { expect(gateway.opened).toEqual([{ path: '/m/app/broken.md' }, { path: '/m/app/broken.md', action: 'reveal' }]) })
  })

  it('命令失败：原话显示在卡片里', async () => {
    setup([promote], { respond: () => ({ ok: false, code: 'governance-disabled', detail: '体检已关闭，可在配置文件里把 governance.enabled 改成 true 打开' }) })
    fireEvent.click(screen.getByRole('button', { name: '按建议处理' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('没有成功：体检已关闭，可在配置文件里把 governance.enabled 改成 true 打开')
  })
})