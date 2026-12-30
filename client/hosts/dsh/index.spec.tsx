// 面板注册壳：apply 注册双语字典、左栏图标与记忆页；记忆页挂在宿主标准 props 上能渲染出两态。
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentType } from 'react'
import { apply, inject, PACKAGE_NAME } from './index.tsx'
import { MEMORY_ROOT_CONFIG_KEY, MEMORY_ROOT_KEY } from './gateway-dsh.ts'
import type { RootStandardProps, SessionListState, SessionStandardProps } from './host.ts'
import { createTranslator } from '../../i18n.tsx'
import { en, NS, zh } from '../../locales.ts'
import { PANEL_ID } from '../../nav.ts'
import { createFakeConfigForm } from './settings/config-form.fake.ts'
import { fakeHostContext } from '../../test-utils.tsx'

function setup(overrides: Parameters<typeof fakeHostContext>[0] = {}) {
  const registered: Array<{ options: { name: string; id?: string; key?: string; label?: string | (() => string) }; component: ComponentType<never> }> = []
  const register = vi.fn()
  const ctx = fakeHostContext({
    configForms: { get: () => createFakeConfigForm() },
    slots: {
      inject: (_name, fn) => { fn(); return () => {} },
      register: (options, component) => { registered.push({ options, component: component as ComponentType<never> }); return () => {} },
    },
    locale: { register, bind: () => createTranslator(zh) as (key: string) => string, getSnapshot: () => 0, subscribe: () => () => {} },
    ...overrides,
  })
  apply(ctx)
  return { ctx, registered, register }
}

const props = (state: SessionListState): RootStandardProps => ({
  useSessions: selector => selector(state),
  useResource: () => ({ status: 'none', value: undefined, failure: undefined }),
})

describe('apply', () => {
  it('依赖 locale 与 layout；注册命名空间的中英字典', () => {
    expect(inject).toEqual(expect.arrayContaining(['slots', 'locale', 'layout', 'remote.commands', 'remote.workspaceFiles', 'remote.session']))
    const { register } = setup()
    expect(register).toHaveBeenCalledWith(NS, { zh, en })
  })

  it('停用再启用（同一页面里卸载后重新 apply）：字典随插件卸载撤掉，第二次 apply 照常注册', () => {
    // 宿主 locale 同一命名空间同一语言只许一个占用者，重复注册抛错；register 返回的撤销函数要由插件自己挂到 effect 上
    const owned = new Set<string>()
    const register = vi.fn((ns: string, dicts: Record<string, Record<string, string>>) => {
      const keys = Object.keys(dicts).map(lang => `${ns}/${lang}`)
      for (const key of keys) if (owned.has(key)) throw new Error(`locale namespace "${ns}" already has locale "${key}"`)
      for (const key of keys) owned.add(key)
      return () => { for (const key of keys) owned.delete(key) }
    })
    const lifecycle = () => {
      const disposers: Array<() => void> = []
      const ctx = fakeHostContext({
        effect: (execute: () => () => void) => { disposers.push(execute()) },
        locale: { register, bind: () => createTranslator(zh) as (key: string) => string, getSnapshot: () => 0, subscribe: () => () => {} },
      })
      return { ctx, dispose: () => { for (const dispose of disposers.splice(0).reverse()) dispose() } }
    }
    const first = lifecycle()
    apply(first.ctx)
    first.dispose()
    expect(owned.size).toBe(0)
    const second = lifecycle()
    expect(() => apply(second.ctx)).not.toThrow()
    expect(register).toHaveBeenCalledTimes(2)
  })

  it('右侧栏、插件页导航、配置表单是可选服务，不进 inject（缺了插件照常加载）', () => {
    for (const service of ['sidebarRight', 'sidebarRightTabs', 'pluginNavigation', 'configForms']) expect(inject).not.toContain(service)
  })

  it('宿主有插件页导航：记忆页左栏底部「插件设置」跳插件页里本插件的详情', () => {
    const { registered, ctx } = setup()
    const Page = registered.find(r => r.options.name === 'main')!.component as ComponentType<RootStandardProps>
    render(<Page {...props({ ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: false, updatedAt: 1, retainedBy: {} } }, phase: 'ready' })} />)
    fireEvent.click(screen.getByRole('button', { name: '插件设置' }))
    expect(ctx.pluginNavigation!.openBundle).toHaveBeenCalledWith(PACKAGE_NAME)
  })

  it('宿主能打开会话：运行记录里的「查看过程」打开梦境那场会话', async () => {
    const uiWorkspace = { openSession: vi.fn() }
    const { registered, ctx } = setup({ uiWorkspace })
    const session = { sessionId: 'dream-1', state: 'executed', note: '两条都还成立。', at: 1 }
    const run = { entryId: 'r1', scope: { kind: 'workspace', workspacePath: '/w/app' }, at: 1, state: 'finished', names: {}, changes: [], results: [], indexOps: 0, investigation: { sessions: [session], kept: [], rejected: [] } }
    const report = { ok: true, cmd: 'dreams-report', dreamsReport: { status: 'ready', isComplete: true, runs: [run], retentionMs: 1 } }
    vi.mocked(ctx.remote.commands.execute).mockImplementation(async (_sid, line) => ({
      ok: true as const,
      value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify(line.startsWith('/memory dreams-report') ? report : { ok: true, cmd: line.split(' ')[1] }) } },
    }))
    const Page = registered.find(r => r.options.name === 'main')!.component as ComponentType<RootStandardProps>
    render(<Page {...props({ ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: false, cwd: '/w/app', updatedAt: 1, retainedBy: { mainView: 1 } } }, phase: 'ready' })} />)
    fireEvent.click(screen.getByRole('tab', { name: '记忆梦境' }))
    fireEvent.click(await screen.findByRole('button', { name: '查看过程 ›' }))
    expect(uiWorkspace.openSession).toHaveBeenCalledWith('dream-1')
  })

  it('宿主缺可选服务：记忆页照常注册，不注册右侧栏 tab 与设置页，也不画「插件设置」', () => {
    const { registered } = setup({ sidebarRight: undefined, sidebarRightTabs: undefined, pluginNavigation: undefined, configForms: undefined })
    expect(registered.map(r => r.options.name)).toEqual(expect.arrayContaining(['main', 'sidebar.panellist', 'conversation.composer.dock']))
    expect(registered.map(r => r.options.name)).not.toContain('sidebar.right.pane.tab')
    expect(registered.map(r => r.options.name)).not.toContain('plugins.bundle.config')
    const Page = registered.find(r => r.options.name === 'main')!.component as ComponentType<RootStandardProps>
    render(<Page {...props({ ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: false, updatedAt: 1, retainedBy: {} } }, phase: 'ready' })} />)
    expect(screen.getAllByRole('tab')).toHaveLength(5)
    expect(screen.queryByRole('button', { name: '插件设置' })).toBeNull()
  })

  it('左栏图标与记忆页同 id，图标名称走 locale', () => {
    const { registered } = setup()
    const icon = registered.find(r => r.options.name === 'sidebar.panellist')!
    const page = registered.find(r => r.options.name === 'main')!
    expect(icon.options.id).toBe(PANEL_ID)
    expect(page.options.key).toBe(PANEL_ID)
    expect((icon.options.label as () => string)()).toBe('记忆')
  })

  it('记忆页接宿主 props：没有会话显示空态，有会话显示五个视图', () => {
    const { registered } = setup()
    const Page = registered.find(r => r.options.name === 'main')!.component as ComponentType<RootStandardProps>
    const { unmount } = render(<Page {...props({ ids: [], byId: {}, phase: 'ready' })} />)
    expect(screen.getByText('开一个会话后这里可用')).toBeInTheDocument()
    unmount()
    render(<Page {...props({ ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: false, updatedAt: 1, retainedBy: {} } }, phase: 'ready' })} />)
    expect(screen.getAllByRole('tab')).toHaveLength(5)
  })

  it('左栏图标接宿主 {size, active} + 根作用域 props；没有会话时只画图标、不亮点', () => {
    const { registered } = setup()
    const Icon = registered.find(r => r.options.name === 'sidebar.panellist')!.component as ComponentType<RootStandardProps & { size: number; active: boolean }>
    const { container } = render(<Icon {...props({ ids: [], byId: {}, phase: 'ready' })} size={18} active={false} />)
    const svg = container.querySelector('svg')!
    expect(svg).toHaveAttribute('width', '18')
    expect(svg).not.toHaveAttribute('data-marker')
  })

  it('左栏图标与记忆页共用一个网关：借会话要 memoryRoot 只发一次 info', () => {
    const { registered, ctx } = setup()
    const Icon = registered.find(r => r.options.name === 'sidebar.panellist')!.component as ComponentType<RootStandardProps & { size: number; active: boolean }>
    const Page = registered.find(r => r.options.name === 'main')!.component as ComponentType<RootStandardProps>
    const state: SessionListState = { ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: true, updatedAt: 1, retainedBy: {} } }, phase: 'ready' }
    const infoCalls = () => vi.mocked(ctx.remote.commands.execute).mock.calls.filter(([, line]) => line === '/memory info')
    // 图标自己就要读待处理视图
    const icon = render(<Icon {...props(state)} size={18} active={false} />)
    expect(infoCalls()).toHaveLength(1)
    icon.unmount()
    render(<><Icon {...props(state)} size={18} active /><Page {...props(state)} /></>)
    expect(infoCalls()).toHaveLength(1)
  })

  it('记忆页、输入框按钮、右侧栏 tab、设置页共用一个网关：一次页面加载只发一次 info 和一次 refresh-views（设置页另列一次能选的模型、取一次对话记录库的状态、查一次检索输出上限）', async () => {
    const { registered, ctx } = setup()
    const info = JSON.stringify({ ok: true, cmd: 'info', info: { memoryRoot: '/home/me/.dsh/memories', viewDir: '/home/me/.dsh/memories/.state/gui', views: { pending: '', health: '', library: '', deleted: '' }, version: 1 } })
    vi.mocked(ctx.remote.commands.execute).mockImplementation(async (_sid, line) => ({
      ok: true as const,
      value: { commandId: 'c', result: { kind: 'success' as const, text: line === '/memory info' ? info : JSON.stringify({ ok: true, cmd: line.split(' ')[1] }) } },
    }))
    const component = <P,>(name: string) => registered.find(r => r.options.name === name)!.component as ComponentType<P>
    const Page = component<RootStandardProps>('main')
    const Dock = component<SessionStandardProps>('conversation.composer.dock')
    const Side = component<SessionStandardProps>('sidebar.right.pane.tab')
    const Settings = component<RootStandardProps & { view: 'page' }>('plugins.bundle.config')
    const state: SessionListState = { ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: true, cwd: '/w/app', updatedAt: 1, retainedBy: { mainView: 1 } } }, phase: 'ready' }
    const session = { ...props(state), sessionId: 's1', useProjection: () => undefined }
    render(<><Page {...props(state)} /><Dock {...session} /><Side {...session} /><Settings {...props(state)} view="page" /></>)
    await waitFor(() => expect(vi.mocked(ctx.remote.commands.execute).mock.calls.map(([, line]) => line).sort()).toEqual(['/memory dialogue-records-state', '/memory info', '/memory list-models', '/memory refresh-views', '/memory search-output-state']))
  })

  it('浏览器缓存了根：几个插槽根同时挂上，只有记忆页打开时那一次 refresh-views，不发 info', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/home/me/.dsh/memories')
    // 缓存时配置里的 memoryRoot 也记着（空 = 默认位置），和当前配置一致，不重新问 info
    localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
    const { registered, ctx } = setup()
    vi.mocked(ctx.remote.commands.execute).mockImplementation(async (_sid, line) => ({
      ok: true as const,
      value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify({ ok: true, cmd: line.split(' ')[1] }) } },
    }))
    const component = <P,>(name: string) => registered.find(r => r.options.name === name)!.component as ComponentType<P>
    const Page = component<RootStandardProps>('main')
    const Dock = component<SessionStandardProps>('conversation.composer.dock')
    const Side = component<SessionStandardProps>('sidebar.right.pane.tab')
    const Settings = component<RootStandardProps & { view: 'page' }>('plugins.bundle.config')
    const state: SessionListState = { ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: true, cwd: '/w/app', updatedAt: 1, retainedBy: { mainView: 1 } } }, phase: 'ready' }
    const session = { ...props(state), sessionId: 's1', useProjection: () => undefined }
    const lines = () => vi.mocked(ctx.remote.commands.execute).mock.calls.map(([, line]) => line)
    const { unmount } = render(<><Page {...props(state)} /><Dock {...session} /><Side {...session} /><Settings {...props(state)} view="page" /></>)
    // 设置页另列一次能选的模型（体检和记忆梦境的模型选择）、取一次对话记录库的状态、查一次检索输出上限
    await waitFor(() => expect(lines().sort()).toEqual(['/memory dialogue-records-state', '/memory list-models', '/memory refresh-views', '/memory search-output-state']))
    unmount()
    render(<Dock {...session} />)
    await act(async () => {})
    expect(lines().sort()).toEqual(['/memory dialogue-records-state', '/memory list-models', '/memory refresh-views', '/memory search-output-state'])
  })
})
