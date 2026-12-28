// 视图清单：每份视图的 schema、文件名、能不能请服务端重写只写在 VIEWS 一处，网关别处都从它推出来。
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { z } from 'zod'
import { GUI_VIEW_VERSION, type CheckupView, type PendingView, type SessionView } from '../src/gui/contract.ts'
import { parseView, viewPath, VIEWS, type ViewMap, type ViewMapOf, type ViewName } from './gateway.ts'
import { createHostGateway, fileAddress, MEMORY_ROOT_KEY } from './hosts/dsh/gateway-dsh.ts'
import type { SessionListState } from './hosts/dsh/host.ts'
import { fakeHostContext } from './test-utils.tsx'
import { checkupView, pendingView } from './test-views.ts'

const ROOT = '/h/memories'

/** 挂上一份版本过旧的视图，等到不再有动静，返回发出过的命令；服务端的重写不改变文件内容。 */
async function commandsForOutdated(name: ViewName): Promise<string[]> {
  vi.useFakeTimers()
  localStorage.setItem(MEMORY_ROOT_KEY, ROOT)
  const path = viewPath(ROOT, name, 's1')
  const executed: string[] = []
  const ctx = fakeHostContext({
    remote: {
      commands: {
        execute: async (_sessionId: string, line: string) => {
          executed.push(line)
          return { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify({ ok: true, cmd: 'refresh-views' }) } } }
        },
      },
      workspaceFiles: {
        read: async () => ({ ok: true as const, value: { absolutePath: path, version: 'v1', text: JSON.stringify({ version: 0 }) } }),
      },
    },
  })
  const sessions: SessionListState = { ids: [], byId: {}, phase: 'ready' }
  const gateway = createHostGateway(ctx)({
    useSessions: selector => selector(sessions),
    useResource: address => address === fileAddress('s1', path)
      ? { status: 'live', value: { absolutePath: path, version: 'v1' }, failure: undefined }
      : { status: 'none', value: undefined, failure: undefined },
  })
  const { result } = renderHook(() => gateway.useView({ kind: 'ready', sessionId: 's1', cwd: undefined }, name))
  await act(async () => { await vi.runAllTimersAsync() })
  expect(result.current).toEqual({ status: 'outdated' })
  return executed
}

describe('视图清单', () => {
  const EXPECTED: Array<[ViewName, file: string, isRewritable: boolean]> = [
    ['pending', 'pending.json', true],
    ['health', 'health.json', true],
    ['library', 'library.json', true],
    ['deleted', 'deleted.json', true],
    ['checkups', 'checkups.json', true],
    ['projects', 'projects.json', true],
    ['session', 'session-s1.json', false],
    ['workspaces', 'workspaces.json', false],
    ['sessionWorkspaces', 'session-workspaces.json', false],
  ]

  it('列全了每份视图', () => {
    expect(Object.keys(VIEWS)).toEqual(EXPECTED.map(([name]) => name))
  })

  it.each(EXPECTED)('%s：读 %s，版本过旧时请服务端重写：%s', async (name, file, isRewritable) => {
    expect(viewPath(ROOT, name, 's1')).toBe(`${ROOT}/.state/gui/${file}`)
    expect(await commandsForOutdated(name)).toEqual(isRewritable ? ['/memory refresh-views'] : [])
  })
})

describe('parseView', () => {
  const pending: PendingView = pendingView()
  it('合法视图 → ready；版本号不认识 → outdated；结构不对 → error', () => {
    expect(parseView('pending', JSON.stringify(pending))).toEqual({ status: 'ready', data: pending })
    expect(parseView('pending', JSON.stringify({ ...pending, version: GUI_VIEW_VERSION + 1 }))).toEqual({ status: 'outdated' })
    expect(parseView('pending', JSON.stringify({ version: GUI_VIEW_VERSION, dot: 'blue', items: [] })).status).toBe('error')
    expect(parseView('pending', '{').status).toBe('error')
  })

  it('带「重要、等你定」的待处理视图：这一版（25）的读端读上一版（24）写的视图判为过期；同版本里不认识的种类是 error；多出的可选键被忽略、读不全的标记照常读出', () => {
    const held = {
      kind: 'important-pending', level: 'your-call', decisionId: 'd', firstSeenAt: 1, summary: 's', left: null, right: null,
      fromKind: 'conflict', cause: 'locked', verdicts: ['dismiss'], scopes: [],
    }
    const view = { ...pending, items: [held], isIncomplete: true }
    expect(GUI_VIEW_VERSION).toBe(27)
    expect(parseView('pending', JSON.stringify({ ...view, version: 24 }))).toEqual({ status: 'outdated' })
    expect(parseView('pending', JSON.stringify({ ...view, items: [{ ...held, kind: 'from-the-future' }] })).status).toBe('error')
    expect(parseView('pending', JSON.stringify({ ...view, futureKey: 1 }))).toEqual({ status: 'ready', data: view })
  })

  it('页面还是旧的、视图由更新的插件写，带这一版不认识的种类：按版本判为过期，不当成结构错误', () => {
    const items = [{ kind: 'from-the-future', decisionId: 'd' }]
    expect(parseView('pending', JSON.stringify({ ...pending, items })).status).toBe('error')
    expect(parseView('pending', JSON.stringify({ ...pending, version: GUI_VIEW_VERSION + 1, items }))).toEqual({ status: 'outdated' })
  })

  it('上一版插件写的待处理视图（版本 3，条目不带级别）→ outdated，交给重新生成，不当成结构错误', () => {
    const v3 = { version: 3, dot: 'amber', typeLabels: {}, items: [{ kind: 'conflict-horizontal', decisionId: 'd', firstSeenAt: 1, summary: 's', left: null, right: null }] }
    expect(parseView('pending', JSON.stringify(v3))).toEqual({ status: 'outdated' })
  })

  it('升级前写的「这次对话」视图照常读：等下一条消息才会重写，不能一直提示刷新；读不懂的、比页面新的仍是 outdated', () => {
    const session: SessionView = {
      version: GUI_VIEW_VERSION, sessionId: 's1', workspacePath: '/w/app', frozenAt: 1, origin: 'start', budget: 4000, overflowMode: 'relax',
      tokens: { workspace: 1, global: 2, fixed: 3 }, usedTokens: 6, injectedIds: ['mem_a'], coreIds: ['mem_a'], titleOnlyIds: [], omittedCount: 0, savedIds: ['mem_b'],
    }
    // 16 是 0.2.0 写的，26 是上一版写的
    for (const version of [16, 26]) expect(parseView('session', JSON.stringify({ ...session, version }))).toEqual({ status: 'ready', data: session })
    expect(parseView('session', JSON.stringify({ ...session, version: 26, injectedIds: undefined }))).toEqual({ status: 'outdated' })
    expect(parseView('session', JSON.stringify({ ...session, version: GUI_VIEW_VERSION + 1 }))).toEqual({ status: 'outdated' })
    expect(parseView('session', JSON.stringify({ ...session, version: undefined }))).toEqual({ status: 'outdated' })
  })

  it('体检视图按契约校验：合法 → ready；缺字段 → error；版本不认识 → outdated', () => {
    const checkups: CheckupView = checkupView({ defaultFrequency: 7 })
    expect(parseView('checkups', JSON.stringify(checkups))).toEqual({ status: 'ready', data: checkups })
    expect(parseView('checkups', JSON.stringify({ version: GUI_VIEW_VERSION, governanceEnabled: true })).status).toBe('error')
    expect(parseView('checkups', JSON.stringify({ ...checkups, version: GUI_VIEW_VERSION - 1 }))).toEqual({ status: 'outdated' })
  })

  it('同版本号、没有自动体检所选模型的体检视图（上一个发布版的进程写的）→ ready，不判成过期或结构错误', () => {
    const { model: _model, ...older } = checkupView({ defaultFrequency: 7 })
    expect(parseView('checkups', JSON.stringify(older))).toEqual({ status: 'ready', data: older })
  })

  it('视图路径与文件资源地址', () => {
    expect(viewPath('/h/memories/', 'pending', 's1')).toBe('/h/memories/.state/gui/pending.json')
    expect(viewPath('/h/memories', 'session', 's 1')).toBe('/h/memories/.state/gui/session-s%201.json')
    expect(viewPath('/h/memories', 'checkups', 's1')).toBe('/h/memories/.state/gui/checkups.json')
  })
})

describe('清单里加一项，别处不用改', () => {
  const extra = {
    schema: z.object({ version: z.literal(GUI_VIEW_VERSION), note: z.string() }),
    file: (sessionId: string) => `extra-${sessionId}.json`,
    isRewritable: true,
  }
  const name = 'extra' as ViewName
  const add = (view: typeof extra) => { Object.assign(VIEWS, { extra: view }) }
  afterEach(() => { Reflect.deleteProperty(VIEWS, 'extra') })

  it('视图的类型从清单推出：加的这项按它的 schema 得到内容类型，视图名里也有它', () => {
    expectTypeOf<ViewMap>().toEqualTypeOf<ViewMapOf<typeof VIEWS>>()
    expectTypeOf<ViewName>().toEqualTypeOf<keyof typeof VIEWS>()
    type Extended = ViewMapOf<typeof VIEWS & { extra: typeof extra }>
    expectTypeOf<keyof Extended>().toEqualTypeOf<ViewName | 'extra'>()
    expectTypeOf<Extended['extra']>().toEqualTypeOf<{ version: typeof GUI_VIEW_VERSION; note: string }>()
  })

  it('按名字取到它的 schema 和文件路径', () => {
    add(extra)
    const view = { version: GUI_VIEW_VERSION, note: 'n' }
    expect(parseView(name, JSON.stringify(view))).toEqual({ status: 'ready', data: view })
    expect(parseView(name, JSON.stringify({ ...view, note: 1 })).status).toBe('error')
    expect(viewPath(ROOT, name, 's1')).toBe(`${ROOT}/.state/gui/extra-s1.json`)
  })

  it.each([[true, ['/memory refresh-views']], [false, []]])('能不能请服务端重写取它写明的值：%s', async (isRewritable, commands) => {
    add({ ...extra, isRewritable })
    expect(await commandsForOutdated(name)).toEqual(commands)
  })
})
