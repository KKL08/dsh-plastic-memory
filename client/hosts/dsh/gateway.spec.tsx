// 宿主网关：它本身就是进程边界的适配层，这里给它一个假的宿主 ctx（远程调用 + 标准 props），断言它发出的命令与读出的视图。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { z } from 'zod'
import { GUI_SESSION_WORKSPACE_MAP_FILE, GUI_VIEW_VERSION, GUI_WORKSPACE_MAP_FILE, MEMORY_RPC_CHANNEL, MEMORY_RPC_PING, MEMORY_RPC_RUN, type CheckupView, type PendingItem, type PendingView, type SessionView } from '../../../src/gui/contract.ts'
import { parseView, viewPath, type BorrowedSession } from '../../gateway.ts'
import { createHostGateway, decodeExecution, fileAddress, MEMORY_ROOT_CONFIG_KEY, MEMORY_ROOT_KEY, PROBE_INCOMPLETE } from './gateway-dsh.ts'
import { createFakeConfigForm, DEFAULT_SECTION } from './settings/config-form.fake.ts'
import { ENTRY_ID } from './settings/config.ts'
import { createTranslator } from '../../i18n.tsx'
import { interpret } from '../../command/protocol.ts'
import { en, zh } from '../../locales.ts'
import { ALL_SCOPE, createNavStore } from '../../nav.ts'
import { PendingTab } from '../../pending/PendingTab.tsx'
import { fakeHostContext, memory } from '../../test-utils.tsx'
import { checkupView, libraryView, pendingView } from '../../test-views.ts'
import { PanelShell } from '../../ui/PanelShell.tsx'
import type { ConfigFormSnapshot, HostContext, RemoteResult, ResourceSnapshot, SessionListState, SessionSummary, WorkspaceFileStat } from './host.ts'

function summary(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return { id, displayTitle: id, running: false, updatedAt: 0, retainedBy: {}, ...patch }
}
function list(...rows: SessionSummary[]): SessionListState {
  return { ids: rows.map(r => r.id), byId: Object.fromEntries(rows.map(r => [r.id, r])), phase: 'ready' }
}

describe('decodeExecution', () => {
  it('成功、失败都按契约 JSON 解析', () => {
    const ok = decodeExecution('undo', { ok: true, value: { commandId: 'c', result: { kind: 'success', text: '{"ok":true,"cmd":"undo","decisionId":"d1"}' } } })
    expect(ok).toEqual({ ok: true, cmd: 'undo', decisionId: 'd1' })
    const err = decodeExecution('forget', { ok: true, value: { commandId: 'c', result: { kind: 'error', text: '{"ok":false,"cmd":"forget","code":"not-found"}' } } })
    expect(err).toEqual({ ok: false, cmd: 'forget', code: 'not-found' })
    // 范围正在体检：busy 是契约里的码，不折成 failed
    const busy = decodeExecution('scan', { ok: true, value: { commandId: 'c', result: { kind: 'error', text: '{"ok":false,"cmd":"scan","code":"busy","detail":"全局 正在体检，查完再来"}' } } })
    expect(busy).toEqual({ ok: false, cmd: 'scan', code: 'busy', detail: '全局 正在体检，查完再来' })
  })

  it('没刷新的旧页面收到带新撤销原因、或不带 op 的回执：对不上它的 undoBlock schema（整段原文进 detail，见非契约文本那条）；这一版都解得出', () => {
    // 视图 24 那一版页面的 undoBlock：op 必带，原因只认这三个
    const undoBlock24 = z.object({ op: z.string(), memoryId: z.string(), reason: z.enum(['changed', 'expired', 'kept-third-party']) })
    const decode = (body: object) => decodeExecution('undo', { ok: true, value: { commandId: 'c', result: { kind: 'error', text: JSON.stringify(body) } } })
    const dreams = { ok: false, cmd: 'undo', code: 'stale', detail: 'x', undoBlock: { op: 'op1', memoryId: 'm1', reason: 'deleted' } }
    const nonDreams = { ok: false, cmd: 'undo', code: 'stale', detail: 'x', undoBlock: { memoryId: 'm1', reason: 'changed' } }
    expect(undoBlock24.safeParse(dreams.undoBlock).success).toBe(false)
    expect(undoBlock24.safeParse(nonDreams.undoBlock).success).toBe(false)
    expect(undoBlock24.safeParse({ op: 'op1', memoryId: 'm1', reason: 'changed' }).success).toBe(true)
    expect(decode(dreams)).toEqual(dreams)
    expect(decode(nonDreams)).toEqual(nonDreams)
  })

  it('非梦境撤销的回执不带 op：这一版页面解得出，按原因显示「在最近删除里」的文案', () => {
    const body = { ok: false, cmd: 'undo', code: 'stale', detail: '记忆 m1 在最近删除里，恢复后才能撤销，未做任何改动', undoBlock: { memoryId: 'm1', reason: 'deleted' } }
    const result = decodeExecution('undo', { ok: true, value: { commandId: 'c', result: { kind: 'error', text: JSON.stringify(body) } } })
    expect(result).toEqual(body)
    const outcome = interpret({ cmd: 'undo', decisionId: 'd1' }, result)
    expect(outcome).toMatchObject({ kind: 'failed', isLocalized: true, detail: 'pending.undo.deleted' })
    expect(createTranslator(zh)((outcome as { detail: 'pending.undo.deleted' }).detail)).toBe('这条记忆在最近删除里，恢复后才能撤销，没有撤销。')
  })

  it('宿主失败、无结果、非契约文本都折成 failed，原话进 detail', () => {
    expect(decodeExecution('scan', { ok: false, error: { code: 'plastic-memory/no-session', message: 'gone' } }))
      .toEqual({ ok: false, cmd: 'scan', code: 'failed', detail: 'plastic-memory/no-session: gone' })
    expect(decodeExecution('scan', { ok: true, value: undefined })).toMatchObject({ ok: false, code: 'failed' })
    expect(decodeExecution('scan', { ok: true, value: { commandId: 'c', result: { kind: 'error', text: 'unknown command' } } }))
      .toEqual({ ok: false, cmd: 'scan', code: 'failed', detail: 'unknown command' })
  })

  it('什么都没执行的三种失败按错误码认出来（会话在别的窗口、会话正忙、通道探活没走完），原话照留在 detail', () => {
    expect(decodeExecution('scan', { ok: false, error: { code: 'session/writer-held', message: 'busy' } }))
      .toEqual({ ok: false, cmd: 'scan', code: 'failed', detail: 'session/writer-held: busy', notRun: 'writer-held' })
    expect(decodeExecution('forget', { ok: false, error: { code: 'session/agent-busy', message: 'agent is running' } }))
      .toMatchObject({ ok: false, code: 'failed', notRun: 'agent-busy' })
    expect(decodeExecution('forget', { ok: false, error: { code: PROBE_INCOMPLETE, message: 'anything' } }))
      .toMatchObject({ ok: false, code: 'failed', notRun: 'probe-incomplete' })
    // 只认错误码，原话再像也不算
    expect(decodeExecution('forget', { ok: false, error: { code: 'thrown', message: 'memory channel probe did not complete' } })).not.toHaveProperty('notRun')
    // 请求发出后断开：结果不明，码一路留给调用方
    expect(decodeExecution('forget', { ok: false, error: { code: 'thrown', message: 'memory channel probe did not complete' } })).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(decodeExecution('forget', { ok: false, error: { code: 'constructor', message: 'x' } })).not.toHaveProperty('notRun')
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
    expect(fileAddress('s1', '/h/m/a b.json')).toBe('dsh-resource://file/session/s1//h/m/a%20b.json')
  })
})

describe('createHostGateway', () => {
  const pending: PendingView = pendingView({ dot: 'amber' })
  const sessions = list(summary('s1', { cwd: '/w/app', retainedBy: { mainView: 1 } }))
  let executed: string[]
  let resources: Record<string, ResourceSnapshot<WorkspaceFileStat>>
  /** 假服务端的视图文件：refresh-views 写出 pending.json。 */
  let files: Record<string, string>
  const pendingPath = '/h/memories/.state/gui/pending.json'
  let openWorkspacePath: ReturnType<typeof vi.fn>

  function fakeCtx(overrides: Parameters<typeof fakeHostContext>[0] = {}): HostContext {
    return fakeHostContext({
      ...overrides,
      remote: {
        commands: {
          execute: vi.fn(async (_sid: string, line: string) => {
            executed.push(line)
            if (line === '/memory refresh-views') files[pendingPath] = JSON.stringify(pending)
            const text = line.startsWith('/memory info')
              ? JSON.stringify({ ok: true, cmd: 'info', info: { memoryRoot: '/h/memories', viewDir: '/h/memories/.state/gui', views: { pending: '', health: '', library: '', deleted: '' }, version: GUI_VIEW_VERSION } })
              : JSON.stringify({ ok: true, cmd: line.split(' ')[1] })
            return { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text } } }
          }),
        },
        workspaceFiles: {
          read: vi.fn(async (_sid: string, path: string) => files[path] === undefined
            ? { ok: false as const, error: { code: 'workspace-file/not-found', message: path } }
            : { ok: true as const, value: { absolutePath: path, version: 'v1', text: files[path] } }),
        },
        session: { openWorkspacePath },
        ...overrides.remote,
      },
    })
  }

  const props = {
    useSessions: <S,>(selector: (s: SessionListState) => S) => selector(sessions),
    useResource: (address: string) => resources[address] ?? { status: 'none' as const, value: undefined, failure: undefined },
  }

  beforeEach(() => {
    executed = []; resources = {}; files = {}
    openWorkspacePath = vi.fn(async () => ({ ok: true as const, value: { opened: true } }))
  })

  /** 要断言「之后没再发命令」的用例开头装上：假计时器跟着真实时间走（waitFor 照常轮询），断言前再用 settle 跑完排着的计时器。 */
  const useFakeClock = () => { vi.useFakeTimers({ shouldAdvanceTime: true }) }
  const settle = () => act(async () => { await vi.runAllTimersAsync() })

  it('删除状态在插槽根之间共用：一处 forget / hard-delete 成功，另一处读到；restore 后去掉；失败不记', async () => {
    const bind = createHostGateway(fakeCtx())
    const a = bind(props)
    const b = bind({ ...props })
    const { result } = renderHook(() => b.useDeletions())
    const layer = { kind: 'workspace', workspacePath: '/w/app' } as const
    await act(async () => { await a.execute('s1', { cmd: 'forget', memoryId: 'm1', layer }) })
    await act(async () => { await a.execute('s1', { cmd: 'hard-delete', memoryId: 'm2', layer }) })
    expect([result.current.of('m1'), result.current.of('m2')]).toEqual(['soft', 'hard'])
    await act(async () => { await a.execute('s1', { cmd: 'restore', memoryId: 'm1', layer }) })
    expect([result.current.of('m1'), result.current.of('m2')]).toEqual([undefined, 'hard'])

    const failing = createHostGateway(fakeCtx({ remote: { commands: { execute: vi.fn(async () => ({ ok: false as const, error: { code: 'x', message: 'x' } })) } } }))(props)
    await act(async () => { await failing.execute('s1', { cmd: 'forget', memoryId: 'm3', layer }) })
    const { result: other } = renderHook(() => failing.useDeletions())
    expect(other.current.of('m3')).toBeUndefined()
  })

  it('读到的视图也进删除状态：在最近删除里、全部记忆里没有在用副本的算软删；两份里都没有、从没出现过的不算彻底删除', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const deletedPath = '/h/memories/.state/gui/deleted.json'
    const libraryPath = '/h/memories/.state/gui/library.json'
    for (const path of [deletedPath, libraryPath]) resources[fileAddress('s1', path)] = { status: 'live', value: { absolutePath: path, version: 'v1' }, failure: undefined }
    const card = (id: string) => ({ id, name: id, type: 'preference', scope: 'global' as const, summary: '', content: 'x', tags: [], createdAt: 1, updatedAt: 1, lastConfirmedAt: 1, filePath: '' })
    // m8 在别层还有在用的同 id 副本：删掉的那份虽然列在最近删除里，不算删了
    files[deletedPath] = JSON.stringify({ version: GUI_VIEW_VERSION, generatedAt: 5, items: [{ memory: card('m9'), deletedAt: 1, purgeAt: 2 }, { memory: card('m8'), deletedAt: 1, purgeAt: 2 }] })
    files[libraryPath] = JSON.stringify(libraryView({ generatedAt: 5, memoryRoot: '/h/memories', inactiveIds: [], hasUnreadFiles: false, layers: [{ layer: { kind: 'global' }, items: [card('m8')] }] }))
    const gateway = createHostGateway(fakeCtx())(props)
    const { result } = renderHook(() => {
      const session = gateway.useSession(undefined)
      gateway.useView(session, 'deleted')
      gateway.useView(session, 'library')
      return gateway.useDeletions()
    })
    await waitFor(() => { expect(result.current.of('m9')).toBe('soft') })
    expect(result.current.of('m8')).toBeUndefined()
    // 两份都没有的 m7：本页视图里从没出现过，只是缺席，即使视图晚于记下的时刻也不判彻底删除
    expect(result.current.of('m7', undefined, 4)).toBeUndefined()
    expect(result.current.of('m7')).toBeUndefined()
  })

  it('首次：借会话发 info，缓存 memoryRoot，再发一次 refresh-views；资源仍停在 not-found 也直接读出视图', async () => {
    resources[fileAddress('s1', pendingPath)] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
    const gateway = createHostGateway(fakeCtx())(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'pending'))
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    expect(executed).toEqual(['/memory info', '/memory refresh-views'])
    expect(localStorage.getItem(MEMORY_ROOT_KEY)).toBe('/h/memories')
  })

  it('文件缺失且刷新后仍读不到：missing；之后资源推来版本就按版本读', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const address = fileAddress('s1', '/h/memories/.state/gui/library.json')
    resources[address] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
    const gateway = createHostGateway(fakeCtx())(props)
    const { result, rerender } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'library'))
    // 缓存的根刷新后仍读不到：再问一次 info，根没变就留在 missing
    await waitFor(() => { expect(executed).toEqual(['/memory refresh-views', '/memory info']) })
    expect(result.current).toEqual({ status: 'missing' })

    files['/h/memories/.state/gui/library.json'] = JSON.stringify({ version: GUI_VIEW_VERSION + 1 })
    resources[address] = { status: 'live', value: { absolutePath: 'x', version: 'v1' }, failure: undefined }
    rerender()
    await waitFor(() => { expect(result.current).toEqual({ status: 'outdated' }) })
  })

  it('同一份视图几处同时读（每张对话交付卡各挂一个）：每个版本只读一次文件、解析一次，几处拿到同一份', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const address = fileAddress('s1', pendingPath)
    resources[address] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    files[pendingPath] = JSON.stringify(pending)
    const ctx = fakeCtx()
    const read = ctx.remote.workspaceFiles.read as ReturnType<typeof vi.fn>
    const bind = createHostGateway(ctx)
    const a = bind(props)
    const b = bind({ ...props })
    const { result, rerender } = renderHook(() => {
      const session = a.useSession(undefined)
      return [a.useView(session, 'pending'), a.useView(session, 'pending'), b.useView(session, 'pending')]
    })
    await waitFor(() => { expect(result.current.map(v => v.status)).toEqual(['ready', 'ready', 'ready']) })
    expect(read.mock.calls.filter(([, path]) => path === pendingPath)).toHaveLength(1)
    const [first, second, third] = result.current
    expect(second).toBe(first)
    expect(third).toBe(first)

    // 新版本：再读一次，仍然只一次
    files[pendingPath] = JSON.stringify({ ...pending, dot: 'none' })
    resources[address] = { status: 'live', value: { absolutePath: pendingPath, version: 'v2' }, failure: undefined }
    rerender()
    await waitFor(() => { expect(result.current.every(v => v.status === 'ready' && v.data.dot === 'none')).toBe(true) })
    expect(read.mock.calls.filter(([, path]) => path === pendingPath)).toHaveLength(2)
  })

  it('同一份视图后挂上的（切视图、换范围时重挂的列表）：第一帧就是已读到的内容，不先闪读取中；文件没了不拿旧内容顶上', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const address = fileAddress('s1', pendingPath)
    resources[address] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    files[pendingPath] = JSON.stringify(pending)
    const gateway = createHostGateway(fakeCtx())(props)
    const { result: page } = renderHook(() => gateway.useView(gateway.useSession(undefined), 'pending'))
    await waitFor(() => { expect(page.current.status).toBe('ready') })
    const firstFrame = () => {
      const frames: string[] = []
      renderHook(() => { frames.push(gateway.useView(gateway.useSession(undefined), 'pending').status) })
      return frames[0]
    }
    expect(firstFrame()).toBe('ready')

    delete files[pendingPath]
    resources[address] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
    expect(firstFrame()).toBe('missing')
  })

  it('宿主没推来新版本（紧挨着的第二次替换被漏掉）：本页的命令成功后照样重读，之后才挂上的视图也拿到新内容', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    // 资源一直停在 v1：服务端重写了 pending.json，宿主却没推新版本
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    files[pendingPath] = JSON.stringify(pending)
    const settled: PendingView = { ...pending, dot: 'none' }
    const ctx = fakeCtx({
      remote: {
        commands: {
          // 命令返回前视图已写好（服务端等视图写完才回结果）
          execute: vi.fn(async (_sid: string, line: string) => {
            executed.push(line)
            const isResolve = line.startsWith('/memory resolve ')
            if (isResolve) files[pendingPath] = JSON.stringify(settled)
            const text = JSON.stringify(isResolve ? { ok: true, cmd: 'resolve' } : { ok: false, cmd: 'resolve', code: 'failed' })
            return { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text } } }
          }),
        },
      },
    })
    const bind = createHostGateway(ctx)
    const sidebar = bind(props)
    const page = bind({ ...props })
    const { result: mounted } = renderHook(() => sidebar.useView(sidebar.useSession(undefined), 'pending'))
    await waitFor(() => { expect(mounted.current).toEqual({ status: 'ready', data: pending }) })

    await act(async () => { await sidebar.execute('s1', { cmd: 'resolve', decisionId: 'd1', verdict: 'keep-left' }) })
    await waitFor(() => { expect(mounted.current).toEqual({ status: 'ready', data: settled }) })
    const { result: opened } = renderHook(() => page.useView(page.useSession(undefined), 'pending'))
    await waitFor(() => { expect(opened.current).toEqual({ status: 'ready', data: settled }) })
  })

  it('命令因界面落后于磁盘而失败（stale、not-found）：服务端已重写视图，挂着的视图照样重读；别的失败不重读', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    files[pendingPath] = JSON.stringify(pending)
    const rewritten: PendingView = { ...pending, dot: 'none' }
    const ctx = fakeCtx({
      remote: {
        commands: {
          execute: vi.fn(async (_sid: string, line: string) => {
            executed.push(line)
            const code = line.startsWith('/memory forget ') ? 'not-found' : line.startsWith('/memory undo ') ? 'stale' : 'failed'
            if (code !== 'failed') files[pendingPath] = JSON.stringify(code === 'stale' ? pending : rewritten)
            return { ok: true as const, value: { commandId: 'c', result: { kind: 'error' as const, text: JSON.stringify({ ok: false, cmd: 'x', code }) } } }
          }),
        },
      },
    })
    const gateway = createHostGateway(ctx)(props)
    const read = ctx.remote.workspaceFiles.read as ReturnType<typeof vi.fn>
    const { result } = renderHook(() => gateway.useView(gateway.useSession(undefined), 'pending'))
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    const reads = () => read.mock.calls.filter(([, path]) => path === pendingPath).length

    await act(async () => { await gateway.execute('s1', { cmd: 'resolve', decisionId: 'd1', verdict: 'keep-left' }) })
    expect(reads()).toBe(1)
    await act(async () => { await gateway.execute('s1', { cmd: 'forget', memoryId: 'm1', layer: { kind: 'global' } }) })
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: rewritten }) })
    await act(async () => { await gateway.execute('s1', { cmd: 'undo', decisionId: 'd1' }) })
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
  })

  it('改指令文件里一句的两步命令任何失败之后（不能改、认领不到等）：服务端已重写视图，挂着的视图照样重读', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    files[pendingPath] = JSON.stringify(pending)
    const rewritten: PendingView = { ...pending, dot: 'none' }
    const ctx = fakeCtx({
      remote: {
        commands: {
          execute: vi.fn(async (_sid: string, line: string) => {
            executed.push(line)
            const isPrepare = line.startsWith('/memory prepare-rule-edit ')
            files[pendingPath] = JSON.stringify(isPrepare ? rewritten : pending)
            const body = isPrepare ? { ok: false, cmd: 'prepare-rule-edit', code: 'not-editable' } : { ok: false, cmd: 'apply-rule-edit', code: 'claimed' }
            return { ok: true as const, value: { commandId: 'c', result: { kind: 'error' as const, text: JSON.stringify(body) } } }
          }),
        },
      },
    })
    const gateway = createHostGateway(ctx)(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession(undefined), 'pending'))
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    await act(async () => { await gateway.execute('s1', { cmd: 'prepare-rule-edit', decisionId: 'd1', suggestionId: 'sg1' }) })
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: rewritten }) })
    await act(async () => { await gateway.execute('s1', { cmd: 'apply-rule-edit', credentialId: 'k1' }) })
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
  })

  describe('打开记忆页刷新一次视图（外部改过的文件没有监听）', () => {
    it('浏览器缓存了根也发 refresh-views；同一次打开只发一次；关掉再开再发', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      const gateway = createHostGateway(fakeCtx())(props)
      const open = () => renderHook(() => { gateway.useFreshViews(gateway.useSession(undefined)) })
      const first = open()
      await waitFor(() => { expect(executed).toEqual(['/memory refresh-views']) })
      first.rerender()
      first.unmount()
      expect(executed).toEqual(['/memory refresh-views'])
      open()
      await waitFor(() => { expect(executed).toEqual(['/memory refresh-views', '/memory refresh-views']) })
    })

    it('缓存了根、视图文件又缺失：打开时的刷新和补写视图的刷新合成一条', async () => {
      useFakeClock()
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      resources[fileAddress('s1', pendingPath)] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
      const gateway = createHostGateway(fakeCtx())(props)
      const { result } = renderHook(() => {
        const session = gateway.useSession(undefined)
        const view = gateway.useView(session, 'pending')
        gateway.useFreshViews(session)
        return view
      })
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
      await settle()
      expect(executed).toEqual(['/memory refresh-views'])
    })

    it('借来的会话中途换了：同一次打开不再发', async () => {
      useFakeClock()
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      const gateway = createHostGateway(fakeCtx())(props)
      const ready = (sessionId: string): BorrowedSession => ({ kind: 'ready', sessionId, cwd: '/w/app' })
      const { rerender } = renderHook(({ session }) => { gateway.useFreshViews(session) }, { initialProps: { session: ready('s1') } })
      await waitFor(() => { expect(executed).toEqual(['/memory refresh-views']) })
      rerender({ session: ready('s2') })
      await settle()
      expect(executed).toEqual(['/memory refresh-views'])
    })

    it('刷新后挂着的视图读到重写的内容，即使宿主没推新版本', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      // 磁盘上是外部改动之前的视图；refresh-views 按现状重写（假服务端写出 pending）
      files[pendingPath] = JSON.stringify({ ...pending, dot: 'none' })
      const gateway = createHostGateway(fakeCtx())(props)
      const { result } = renderHook(() => {
        const session = gateway.useSession(undefined)
        gateway.useFreshViews(session)
        return gateway.useView(session, 'pending')
      })
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    })

    it('根还没问到：不另发，info 之后那次刷新就算这次打开的', async () => {
      useFakeClock()
      resources[fileAddress('s1', pendingPath)] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
      const gateway = createHostGateway(fakeCtx())(props)
      renderHook(() => {
        const session = gateway.useSession(undefined)
        gateway.useFreshViews(session)
        return gateway.useView(session, 'pending')
      })
      await waitFor(() => { expect(executed).toEqual(['/memory info', '/memory refresh-views']) })
      await settle()
      expect(executed).toEqual(['/memory info', '/memory refresh-views'])
    })
  })

  it('资源一直停在 not-found（新装后首次打开，视图目录当时还不存在）：refresh-views 后读到内容，本页命令成功后照样重读', async () => {
    resources[fileAddress('s1', pendingPath)] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
    const settled: PendingView = { ...pending, dot: 'none' }
    const base = fakeCtx()
    const ctx = fakeCtx({
      remote: {
        commands: {
          execute: vi.fn(async (sid: string, line: string) => {
            if (!line.startsWith('/memory resolve ')) return base.remote.commands.execute(sid, line, [])
            executed.push(line)
            files[pendingPath] = JSON.stringify(settled)
            return { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify({ ok: true, cmd: 'resolve' }) } } }
          }),
        },
      },
    })
    const gateway = createHostGateway(ctx)(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'pending'))
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })

    await act(async () => { await gateway.execute('s1', { cmd: 'resolve', decisionId: 'd1', verdict: 'keep-left' }) })
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: settled }) })
  })

  it('localStorage 里已有 memoryRoot：不发命令直接订阅', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: 'x', version: 'v2' }, failure: undefined }
    files[pendingPath] = JSON.stringify(pending)
    const gateway = createHostGateway(fakeCtx())(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession(undefined), 'pending'))
    await waitFor(() => { expect(result.current.status).toBe('ready') })
    expect(executed).toEqual([])
  })

  it('体检视图：读 checkups.json；版本不认识时同样请服务端重写一次再读', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const checkupsPath = '/h/memories/.state/gui/checkups.json'
    const checkups: CheckupView = checkupView()
    resources[fileAddress('s1', checkupsPath)] = { status: 'live', value: { absolutePath: checkupsPath, version: 'v1' }, failure: undefined }
    files[checkupsPath] = JSON.stringify({ ...checkups, version: GUI_VIEW_VERSION - 1 })
    const ctx = fakeCtx()
    const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
    const ok = execute.getMockImplementation()!
    execute.mockImplementation(async (sid: string, line: string) => {
      if (line === '/memory refresh-views') files[checkupsPath] = JSON.stringify(checkups)
      return ok(sid, line)
    })
    const gateway = createHostGateway(ctx)(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession(undefined), 'checkups'))
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: checkups }) })
    expect(executed).toEqual(['/memory refresh-views'])
  })

  describe('缓存了根、视图文件版本不认识（旧插件写的）', () => {
    const outdatedText = JSON.stringify({ ...pending, version: GUI_VIEW_VERSION - 1 })
    function setup(refresh: 'current' | 'still-old' | 'fail') {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      files[pendingPath] = outdatedText
      const ctx = fakeCtx()
      const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
      const ok = execute.getMockImplementation()!
      execute.mockImplementation(async (sid: string, line: string) => {
        if (line !== '/memory refresh-views' || refresh === 'current') return ok(sid, line)
        executed.push(line)
        if (refresh === 'fail') return { ok: false as const, error: { code: 'plastic-memory/no-session', message: 'gone' } }
        files[pendingPath] = outdatedText // 服务端自己也是旧版本：重写后还是不认识
        return { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify({ ok: true, cmd: 'refresh-views' }) } } }
      })
      const gateway = createHostGateway(ctx)(props)
      const seen: string[] = []
      const hook = renderHook(() => {
        const view = gateway.useView(gateway.useSession('/w/app'), 'pending')
        seen.push(view.status)
        return view
      })
      return { ...hook, seen }
    }

    it('请服务端重写一次再读，不先显示过时；读到新版本就是 ready', async () => {
      const { result, seen } = setup('current')
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
      expect(executed).toEqual(['/memory refresh-views'])
      expect(seen).not.toContain('outdated')
    })

    it('重写后仍不认识：显示过时，只发这一次，重渲染、资源推来新版本都不再发', async () => {
      useFakeClock()
      const { result, rerender } = setup('still-old')
      await waitFor(() => { expect(result.current).toEqual({ status: 'outdated' }) })
      resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v2' }, failure: undefined }
      rerender()
      await settle()
      expect(result.current).toEqual({ status: 'outdated' })
      expect(executed).toEqual(['/memory refresh-views'])
    })

    it('重写失败：显示过时，不反复重试', async () => {
      useFakeClock()
      const { result, rerender } = setup('fail')
      await waitFor(() => { expect(result.current).toEqual({ status: 'outdated' }) })
      rerender()
      await settle()
      expect(executed).toEqual(['/memory refresh-views'])
    })
  })

  it('缓存的 memoryRoot 过期：刷新后仍读不到就再发一次 info，换成新根并从新路径读视图', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/old/memories')
    resources[fileAddress('s1', '/old/memories/.state/gui/pending.json')] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    const gateway = createHostGateway(fakeCtx())(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'pending'))
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    expect(executed).toEqual(['/memory refresh-views', '/memory info'])
    expect(localStorage.getItem(MEMORY_ROOT_KEY)).toBe('/h/memories')
  })

  describe('「这次对话」视图缺失（新对话还没发第一条消息，快照冻结时才写）', () => {
    const notFound = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } } as const

    it('refresh-views 写不出它：不为它发 refresh-views，也不因它刷新后仍缺失再问 info', async () => {
      useFakeClock()
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      resources[fileAddress('s1', viewPath('/h/memories', 'session', 's1'))] = notFound
      const gateway = createHostGateway(fakeCtx())(props)
      const { result } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'session'))
      await settle()
      expect(result.current).toEqual({ status: 'missing' })
      expect(executed).toEqual([])
    })

    it('同时挂着缺失的全局视图：照旧为全局视图发一次 refresh-views，刷新后「这次对话」仍缺失不再问 info', async () => {
      useFakeClock()
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      resources[fileAddress('s1', viewPath('/h/memories', 'session', 's1'))] = notFound
      resources[fileAddress('s1', pendingPath)] = notFound
      const gateway = createHostGateway(fakeCtx())(props)
      const { result } = renderHook(() => {
        const session = gateway.useSession('/w/app')
        return { session: gateway.useView(session, 'session'), pending: gateway.useView(session, 'pending') }
      })
      await waitFor(() => { expect(result.current.pending).toEqual({ status: 'ready', data: pending }) })
      await settle()
      expect(result.current.session).toEqual({ status: 'missing' })
      expect(executed).toEqual(['/memory refresh-views'])
    })
  })

  it('设置里改了 memoryRoot（旧目录还有视图文件）：配置值和缓存时不一样就丢掉缓存，发一次 info，再 refresh-views，从新根读', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/old/memories')
    localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
    files['/old/memories/.state/gui/pending.json'] = JSON.stringify({ ...pending, dot: 'none' })
    resources[fileAddress('s1', '/old/memories/.state/gui/pending.json')] = { status: 'live', value: { absolutePath: 'x', version: 'v1' }, failure: undefined }
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    const form = createFakeConfigForm({ value: { ...DEFAULT_SECTION, memoryRoot: '/h/memories' } })
    const gateway = createHostGateway(fakeCtx({ configForms: { get: () => form } }))(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'pending'))
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    expect(executed).toEqual(['/memory info', '/memory refresh-views'])
    expect(localStorage.getItem(MEMORY_ROOT_KEY)).toBe('/h/memories')
    expect(localStorage.getItem(MEMORY_ROOT_CONFIG_KEY)).toBe('/h/memories')
  })

  describe('打开记忆页时 refresh-views 带回服务端当前的 memoryRoot', () => {
    const oldPath = '/old/memories/.state/gui/pending.json'
    const stale = { ...pending, dot: 'none' }
    const live = (path: string): ResourceSnapshot<WorkspaceFileStat> => ({ status: 'live', value: { absolutePath: path, version: 'v1' }, failure: undefined })

    /** 浏览器缓存了 /old/memories，那里有读得出的旧视图；memoryRoot 是 refresh-views 带回的根，undefined 是旧服务端、不带这个字段。 */
    function setup(memoryRoot: string | undefined, name: 'pending' | 'library' = 'pending') {
      useFakeClock()
      localStorage.setItem(MEMORY_ROOT_KEY, '/old/memories')
      localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
      files[oldPath] = JSON.stringify(stale)
      resources[fileAddress('s1', oldPath)] = live(oldPath)
      resources[fileAddress('s1', pendingPath)] = live(pendingPath)
      const form = createFakeConfigForm()
      const ctx = fakeCtx({ configForms: { get: () => form } })
      const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
      const ok = execute.getMockImplementation()!
      execute.mockImplementation(async (sid: string, line: string) => {
        const r = await ok(sid, line)
        if (line !== '/memory refresh-views') return r
        return { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify({ ok: true, cmd: 'refresh-views', memoryRoot }) } } }
      })
      const subscribed = new Set<string>()
      const gateway = createHostGateway(ctx)({ ...props, useResource: (address: string) => { subscribed.add(address); return props.useResource(address) } })
      const { result } = renderHook(() => {
        const session = gateway.useSession('/w/app')
        gateway.useFreshViews(session)
        return gateway.useView(session, name)
      })
      const reads = () => vi.mocked(ctx.remote.workspaceFiles.read).mock.calls.map(([, path]) => path)
      return { result, subscribed, reads }
    }

    it('和缓存的不同（配置没变、旧根的视图还读得出）：换到新根、从新根读视图，缓存跟着更新，不另发 info', async () => {
      const { result } = setup('/h/memories')
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
      await settle()
      expect(result.current).toEqual({ status: 'ready', data: pending })
      expect(executed).toEqual(['/memory refresh-views'])
      expect(localStorage.getItem(MEMORY_ROOT_KEY)).toBe('/h/memories')
      expect(localStorage.getItem(MEMORY_ROOT_CONFIG_KEY)).toBe('')
    })

    it('换到新根后那里的视图仍缺失：根是刚拿到的，不再问 info', async () => {
      const libraryPath = viewPath('/h/memories', 'library', 's1')
      resources[fileAddress('s1', libraryPath)] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
      const { result } = setup('/h/memories', 'library')
      await waitFor(() => { expect(result.current).toEqual({ status: 'missing' }) })
      await settle()
      expect(executed).toEqual(['/memory refresh-views'])
    })

    it.each([['和缓存的相同', '/old/memories'], ['结果里没有这个字段', undefined]])('%s：留在缓存的根，不订阅别处、刷新后重读一次，不多发请求', async (_name, memoryRoot) => {
      const { result, subscribed, reads } = setup(memoryRoot)
      await waitFor(() => { expect(reads()).toHaveLength(2) })
      await settle()
      expect(result.current).toEqual({ status: 'ready', data: stale })
      expect(executed).toEqual(['/memory refresh-views'])
      expect(reads()).toEqual([oldPath, oldPath])
      expect([...subscribed].filter(address => !address.includes('/old/memories/'))).toEqual([])
      expect(localStorage.getItem(MEMORY_ROOT_KEY)).toBe('/old/memories')
    })
  })

  it('配置值和缓存时一样：不发命令，直接用缓存的根', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    files[pendingPath] = JSON.stringify(pending)
    const form = createFakeConfigForm()
    const gateway = createHostGateway(fakeCtx({ configForms: { get: () => form } }))(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'pending'))
    await waitFor(() => { expect(result.current.status).toBe('ready') })
    expect(executed).toEqual([])
  })

  it('页面开着时配置里的 memoryRoot 变了：同样丢掉缓存重来一次', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/old/memories')
    localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
    files['/old/memories/.state/gui/pending.json'] = JSON.stringify({ ...pending, dot: 'none' })
    resources[fileAddress('s1', '/old/memories/.state/gui/pending.json')] = { status: 'live', value: { absolutePath: 'x', version: 'v1' }, failure: undefined }
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    const form = createFakeConfigForm()
    const gateway = createHostGateway(fakeCtx({ configForms: { get: () => form } }))(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'pending'))
    await waitFor(() => { expect(result.current).toMatchObject({ status: 'ready', data: { dot: 'none' } }) })
    expect(executed).toEqual([])
    act(() => { form.externalChange([{ op: 'set', path: ['memoryRoot'], value: '/h/memories' }]) })
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    expect(executed).toEqual(['/memory info', '/memory refresh-views'])
  })

  it('旧根的 refresh-views 还在途时配置换了根：新根照样发自己的 refresh-views，旧根那条回来不算新根刷新过', async () => {
    useFakeClock()
    localStorage.setItem(MEMORY_ROOT_KEY, '/old/memories')
    localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
    files['/old/memories/.state/gui/pending.json'] = JSON.stringify({ ...pending, dot: 'none' })
    resources[fileAddress('s1', '/old/memories/.state/gui/pending.json')] = { status: 'live', value: { absolutePath: 'x', version: 'v1' }, failure: undefined }
    // 新根下已有格式合法、内容陈旧的视图：缺失、版本检查都不会补写，只能靠这次刷新
    files[pendingPath] = JSON.stringify({ ...pending, dot: 'red' })
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    const form = createFakeConfigForm()
    const ctx = fakeCtx({ configForms: { get: () => form } })
    const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
    const ok = execute.getMockImplementation()!
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let isFirst = true
    execute.mockImplementation(async (sid: string, line: string) => {
      if (line === '/memory refresh-views' && isFirst) {
        isFirst = false
        executed.push(line)
        await held
        return { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify({ ok: true, cmd: 'refresh-views' }) } } }
      }
      return ok(sid, line)
    })
    const gateway = createHostGateway(ctx)(props)
    const { result } = renderHook(() => {
      const session = gateway.useSession('/w/app')
      gateway.useFreshViews(session)
      return gateway.useView(session, 'pending')
    })
    await waitFor(() => { expect(executed).toEqual(['/memory refresh-views']) })
    act(() => { form.externalChange([{ op: 'set', path: ['memoryRoot'], value: '/h/memories' }]) })
    await waitFor(() => { expect(executed).toEqual(['/memory refresh-views', '/memory info', '/memory refresh-views']) })
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    await act(async () => { release() })
    await settle()
    expect(executed).toEqual(['/memory refresh-views', '/memory info', '/memory refresh-views'])
  })

  it('运行中换了新的配置服务、里面的 memoryRoot 不同：同样丢掉缓存重来一次', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/old/memories')
    localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
    files['/old/memories/.state/gui/pending.json'] = JSON.stringify({ ...pending, dot: 'none' })
    resources[fileAddress('s1', '/old/memories/.state/gui/pending.json')] = { status: 'live', value: { absolutePath: 'x', version: 'v1' }, failure: undefined }
    resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    const { gateway, provide } = lateConfigForms()
    provide({})
    const { result } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'pending'))
    await waitFor(() => { expect(result.current).toMatchObject({ status: 'ready', data: { dot: 'none' } }) })
    expect(executed).toEqual([])
    provide({ memoryRoot: '/h/memories' })
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    expect(executed).toEqual(['/memory info', '/memory refresh-views'])
  })

  it('首次（没有缓存）拿到根时把当时的配置值一起记下', async () => {
    resources[fileAddress('s1', pendingPath)] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
    const form = createFakeConfigForm({ value: { ...DEFAULT_SECTION, memoryRoot: '~/mem' } })
    const gateway = createHostGateway(fakeCtx({ configForms: { get: () => form } }))(props)
    const { result } = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'pending'))
    await waitFor(() => { expect(result.current.status).toBe('ready') })
    expect(executed).toEqual(['/memory info', '/memory refresh-views'])
    expect(localStorage.getItem(MEMORY_ROOT_CONFIG_KEY)).toBe('~/mem')
  })

  it('info 失败后是 error；换一个会话时重试', async () => {
    const two = list(summary('s1', { cwd: '/w/a', updatedAt: 1 }), summary('s2', { cwd: '/w/b', updatedAt: 2 }))
    const ctx = fakeCtx()
    const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
    const ok = execute.getMockImplementation()!
    execute.mockImplementation(async (sid: string, line: string) => sid === 's1'
      ? (executed.push(line), { ok: false as const, error: { code: 'boom', message: 'no session' } })
      : ok(sid, line))
    resources[fileAddress('s2', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
    files[pendingPath] = JSON.stringify(pending)
    const gateway = createHostGateway(ctx)({ ...props, useSessions: <S,>(selector: (s: SessionListState) => S) => selector(two) })
    const { result, rerender } = renderHook(({ ws }) => gateway.useView(gateway.useSession(ws), 'pending'), { initialProps: { ws: '/w/a' } })
    await waitFor(() => { expect(result.current).toEqual({ status: 'error', message: 'boom: no session' }) })
    rerender({ ws: '/w/a' })
    expect(executed).toEqual(['/memory info'])

    rerender({ ws: '/w/b' })
    await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
    expect(executed).toEqual(['/memory info', '/memory info', '/memory refresh-views'])
  })

  it('两个视图挂着不同会话、info 都失败：各试一次就停，不来回重试', async () => {
    useFakeClock()
    const two = list(summary('s1', { cwd: '/w/a', updatedAt: 1 }), summary('s2', { cwd: '/w/b', updatedAt: 2 }))
    const ctx = fakeCtx()
    const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
    execute.mockImplementation(async (_sid: string, line: string) => (executed.push(line), { ok: false as const, error: { code: 'boom', message: 'no plugin' } }))
    const gateway = createHostGateway(ctx)({ ...props, useSessions: <S,>(selector: (s: SessionListState) => S) => selector(two) })
    const { result } = renderHook(() => [gateway.useView(gateway.useSession('/w/a'), 'pending'), gateway.useView(gateway.useSession('/w/b'), 'pending')])
    await waitFor(() => { expect(result.current.every(v => v.status === 'error')).toBe(true) })
    await settle()
    expect(executed).toEqual(['/memory info', '/memory info'])
  })

  describe('info 被会话占用拒绝（另一处同时在恢复这个会话）：隔一秒对同一会话再问，最多再问三次', () => {
    const two = list(summary('s1', { cwd: '/w/a', updatedAt: 1 }), summary('s2', { cwd: '/w/b', updatedAt: 2 }))
    // 要逐秒推进、看清每一次再问，所以不用跟着真实时间走的 useFakeClock，手动推假时钟
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

    /** info 的前几次按 refusals 里的错误码拒绝，之后正常；infoSessions 记下每次 info 发给哪个会话，seen 记下视图出现过的每个状态。 */
    function setup(refusals: string[], overrides: Parameters<typeof fakeCtx>[0] = {}) {
      vi.useFakeTimers()
      for (const sid of ['s1', 's2']) resources[fileAddress(sid, pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      files[pendingPath] = JSON.stringify(pending)
      const ctx = fakeCtx(overrides)
      const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
      const ok = execute.getMockImplementation()!
      const infoSessions: string[] = []
      const left = [...refusals]
      execute.mockImplementation(async (sid: string, line: string) => {
        if (line !== '/memory info') return ok(sid, line)
        infoSessions.push(sid)
        const code = left.shift()
        return code === undefined ? ok(sid, line) : { ok: false as const, error: { code, message: 'refused' } }
      })
      const gateway = createHostGateway(ctx)({ ...props, useSessions: <S,>(selector: (s: SessionListState) => S) => selector(two) })
      const seen: string[] = []
      const hook = renderHook(({ ws }) => {
        const view = gateway.useView(gateway.useSession(ws), 'pending')
        seen.push(view.status)
        return view
      }, { initialProps: { ws: '/w/a' } })
      return { ...hook, infoSessions, seen }
    }

    it.each(['session/writer-held', 'session/agent-busy'])('第一次 info 回 %s、第二次正常：同一会话再问一次就 ready，中间一直是读取中、不出 error', async (code) => {
      const { result, infoSessions, seen } = setup([code])
      await tick(0)
      expect(result.current).toEqual({ status: 'loading' })
      expect(infoSessions).toEqual(['s1'])
      await tick(1_000)
      expect(result.current).toEqual({ status: 'ready', data: pending })
      expect(infoSessions).toEqual(['s1', 's1'])
      expect(seen).not.toContain('error')
    })

    it.each([
      ['session/writer-held', zh['view.error.writerHeld']],
      ['session/agent-busy', zh['view.error.agentBusy']],
    ])('连续四次都回 %s：一共问四次，之后是 error、用本地说法不带原话，同一会话不再问；换了会话再试', async (code, text) => {
      const { result, rerender, infoSessions, seen } = setup([code, code, code, code])
      await tick(0)
      for (let i = 0; i < 2; i++) await tick(1_000)
      expect(infoSessions).toEqual(['s1', 's1', 's1'])
      expect(seen).not.toContain('error')
      await tick(1_000)
      expect(infoSessions).toEqual(['s1', 's1', 's1', 's1'])
      expect(result.current).toEqual({ status: 'error', message: text })
      await tick(10_000)
      rerender({ ws: '/w/a' })
      await tick(10_000)
      expect(infoSessions).toEqual(['s1', 's1', 's1', 's1'])

      rerender({ ws: '/w/b' })
      await tick(0)
      expect(infoSessions).toEqual(['s1', 's1', 's1', 's1', 's2'])
      expect(result.current).toEqual({ status: 'ready', data: pending })
    })

    it('等着再问时插件卸载了：到点不再问（通道已撤，再问会借会话执行、在对话里留下命令）', async () => {
      const disposers: (() => void)[] = []
      const { infoSessions } = setup(['session/writer-held'], { effect: (execute: () => () => void) => { disposers.push(execute()) } })
      await tick(0)
      expect(infoSessions).toEqual(['s1'])
      for (const dispose of disposers) dispose()
      await tick(10_000)
      expect(infoSessions).toEqual(['s1'])
    })

    it('等着再问时换了会话：不另发 info，还是等原会话那次再问', async () => {
      const { result, rerender, infoSessions } = setup(['session/writer-held'])
      await tick(0)
      rerender({ ws: '/w/b' })
      await tick(0)
      expect(infoSessions).toEqual(['s1'])
      await tick(1_000)
      expect(infoSessions).toEqual(['s1', 's1'])
      expect(result.current).toEqual({ status: 'ready', data: pending })
    })

    /**
     * 缓存的旧根下视图缺失：刷新后仍读不到就复核一次 info（第 1 次 info，挂着不回，release 后回新根）；
     * 复核还没回时配置换了根，ensureRoot 接着问。第 2 次起的 info 由 refuse 决定：回 true 就是会话被占用。
     */
    function revalidateRace(refuse: (n: number) => Promise<boolean>) {
      vi.useFakeTimers()
      localStorage.setItem(MEMORY_ROOT_KEY, '/old/memories')
      localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
      resources[fileAddress('s1', '/old/memories/.state/gui/pending.json')] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
      resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      files[pendingPath] = JSON.stringify(pending)
      const form = createFakeConfigForm()
      const ctx = fakeCtx({ configForms: { get: () => form } })
      const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
      const ok = execute.getMockImplementation()!
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      let infos = 0
      execute.mockImplementation(async (sid: string, line: string) => {
        if (line !== '/memory info') return ok(sid, line)
        const n = ++infos
        if (n === 1) { await held; return ok(sid, line) }
        return await refuse(n) ? { ok: false as const, error: { code: 'session/writer-held', message: 'held' } } : ok(sid, line)
      })
      const gateway = createHostGateway(ctx)(props)
      const seen: string[] = []
      const { result } = renderHook(() => {
        const view = gateway.useView(gateway.useSession('/w/app'), 'pending')
        seen.push(view.status)
        return view
      })
      const changeRoot = (value: string) => act(() => { form.externalChange([{ op: 'set', path: ['memoryRoot'], value }]) })
      return { result, seen, changeRoot, infos: () => infos, releaseRevalidate: () => act(async () => { release() }) }
    }

    it('等着再问时根已经从别处拿到（缓存的根复核那条 info 回来了）：不再问，不覆盖拿到的根', async () => {
      const race = revalidateRace(async n => n === 2)
      for (let i = 0; i < 5; i++) await tick(0)
      expect(race.infos()).toBe(1)
      race.changeRoot('/h/memories')
      await tick(0)
      expect(race.infos()).toBe(2)
      await race.releaseRevalidate()
      await tick(0)
      await tick(10_000)
      expect(race.infos()).toBe(2)
      expect(race.result.current).toEqual({ status: 'ready', data: pending })
      // 取消的等待不挡之后的 info：配置再换根，照常再问
      race.changeRoot('/x/memories')
      await tick(0)
      expect(race.infos()).toBe(3)
    })

    it('最后一次再问还没回时根已经从别处拿到：这次被拒不当失败，不出 error', async () => {
      let releaseLast!: () => void
      const last = new Promise<void>((resolve) => { releaseLast = resolve })
      const race = revalidateRace(async (n) => { if (n === 5) await last; return true })
      for (let i = 0; i < 5; i++) await tick(0)
      race.changeRoot('/h/memories')
      await tick(0)
      for (let i = 0; i < 3; i++) await tick(1_000)
      expect(race.infos()).toBe(5)
      await race.releaseRevalidate()
      await tick(0)
      await act(async () => { releaseLast() })
      await tick(10_000)
      expect(race.infos()).toBe(5)
      expect(race.result.current).toEqual({ status: 'ready', data: pending })
      expect(race.seen).not.toContain('error')
    })

    it.each(['boom', 'client/probe-incomplete'])('别的错误码（%s）：只问一次，立刻是 error（原话）', async (code) => {
      const { result, infoSessions } = setup([code])
      await tick(0)
      expect(result.current).toEqual({ status: 'error', message: `${code}: refused` })
      await tick(10_000)
      expect(infoSessions).toEqual(['s1'])
    })
  })

  describe('refresh-views 失败后可重试', () => {
    const libraryPath = '/h/memories/.state/gui/library.json'
    const missing = { status: 'failed' as const, value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }

    /** 缓存了根、library 视图缺失；refresh-views 的前 failures 次失败（不是会话被占用、正忙，不会自动再发）。 */
    function setup(failures: number) {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      resources[fileAddress('s1', libraryPath)] = missing
      const ctx = fakeCtx()
      const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
      const ok = execute.getMockImplementation()!
      let left = failures
      execute.mockImplementation(async (sid: string, line: string) => {
        if (line === '/memory refresh-views' && left > 0) {
          left -= 1
          executed.push(line)
          return { ok: false as const, error: { code: 'plastic-memory/no-session', message: 'gone' } }
        }
        if (line === '/memory refresh-views') files[libraryPath] = JSON.stringify({ version: GUI_VIEW_VERSION + 1 })
        return ok(sid, line)
      })
      return createHostGateway(ctx)(props)
    }

    it('失败后再次进入会重发一次', async () => {
      const gateway = setup(1)
      const first = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'library'))
      await waitFor(() => { expect(executed).toEqual(['/memory refresh-views']) })
      expect(first.result.current).toEqual({ status: 'missing' })
      first.unmount()

      const second = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'library'))
      await waitFor(() => { expect(second.result.current).toEqual({ status: 'outdated' }) })
      expect(executed).toEqual(['/memory refresh-views', '/memory refresh-views'])
    })

    it('成功之后不再发', async () => {
      const gateway = setup(0)
      const first = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'library'))
      await waitFor(() => { expect(first.result.current).toEqual({ status: 'outdated' }) })
      first.unmount()

      const second = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'library'))
      await waitFor(() => { expect(second.result.current).toEqual({ status: 'outdated' }) })
      expect(executed).toEqual(['/memory refresh-views'])
    })

    it('同时多处要刷新只发一条', async () => {
      useFakeClock()
      const gateway = setup(1)
      const { result } = renderHook(() => [
        gateway.useView(gateway.useSession('/w/app'), 'library'),
        gateway.useView(gateway.useSession('/w/app'), 'library'),
      ])
      await waitFor(() => { expect(executed).toEqual(['/memory refresh-views']) })
      await settle()
      expect(executed).toEqual(['/memory refresh-views'])
      expect(result.current.every(v => v.status === 'missing')).toBe(true)
    })
  })

  describe('refresh-views 被会话占用拒绝（宿主重启后另一处同时在恢复这个会话）：隔一秒对同一会话再发，最多再发三次', () => {
    const outdatedText = JSON.stringify({ ...pending, version: GUI_VIEW_VERSION - 1 })
    // 要逐秒推进、看清每一次重发，手动推假时钟
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

    /**
     * 缓存了根、待处理视图是旧版本写的；refresh-views 的前几次按 refusals 里的错误码拒绝，之后正常（写出当前版本）。
     * refreshSessions 记下每次 refresh-views 发给哪个会话，seen 记下视图出现过的每个状态。
     */
    function setup(refusals: string[], overrides: Parameters<typeof fakeCtx>[0] = {}) {
      vi.useFakeTimers()
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      files[pendingPath] = outdatedText
      const ctx = fakeCtx(overrides)
      const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
      const ok = execute.getMockImplementation()!
      const refreshSessions: string[] = []
      const left = [...refusals]
      execute.mockImplementation(async (sid: string, line: string) => {
        if (line !== '/memory refresh-views') return ok(sid, line)
        refreshSessions.push(sid)
        const code = left.shift()
        return code === undefined ? ok(sid, line) : { ok: false as const, error: { code, message: 'refused' } }
      })
      const gateway = createHostGateway(ctx)(props)
      const seen: string[] = []
      const hook = renderHook(() => {
        const view = gateway.useView(gateway.useSession('/w/app'), 'pending')
        seen.push(view.status)
        return view
      })
      return { ...hook, gateway, refreshSessions, seen }
    }

    it.each(['session/writer-held', 'session/agent-busy'])('第一次回 %s、第二次正常：同一会话再发一次就读到新版本，中间一直是读取中、不显示过时', async (code) => {
      const { result, refreshSessions, seen } = setup([code])
      await tick(0)
      expect(refreshSessions).toEqual(['s1'])
      expect(result.current).toEqual({ status: 'loading' })
      await tick(1_000)
      expect(refreshSessions).toEqual(['s1', 's1'])
      expect(result.current).toEqual({ status: 'ready', data: pending })
      expect(seen).not.toContain('outdated')
    })

    it.each(['session/writer-held', 'session/agent-busy'])('连续四次都回 %s：一共发四次，之后显示过时，不再发', async (code) => {
      const { result, refreshSessions, seen } = setup([code, code, code, code])
      await tick(0)
      for (let i = 0; i < 2; i++) await tick(1_000)
      expect(refreshSessions).toEqual(['s1', 's1', 's1'])
      expect(seen).not.toContain('outdated')
      await tick(1_000)
      expect(refreshSessions).toEqual(['s1', 's1', 's1', 's1'])
      expect(result.current).toEqual({ status: 'outdated' })
      await tick(10_000)
      expect(refreshSessions).toEqual(['s1', 's1', 's1', 's1'])
    })

    it('四次都回 session/writer-held、显示过时之后，再进入一次记忆页：照常再发，读到新版本', async () => {
      const code = 'session/writer-held'
      const { result, gateway, refreshSessions } = setup([code, code, code, code])
      await tick(0)
      for (let i = 0; i < 3; i++) await tick(1_000)
      expect(result.current).toEqual({ status: 'outdated' })
      expect(refreshSessions).toEqual(['s1', 's1', 's1', 's1'])
      const again = renderHook(() => gateway.useView(gateway.useSession('/w/app'), 'pending'))
      await tick(0)
      expect(refreshSessions).toEqual(['s1', 's1', 's1', 's1', 's1'])
      expect(again.result.current).toEqual({ status: 'ready', data: pending })
    })

    it.each(['boom', 'client/probe-incomplete'])('别的错误码（%s）：只发一次，立刻显示过时', async (code) => {
      const { result, refreshSessions } = setup([code])
      await tick(0)
      expect(result.current).toEqual({ status: 'outdated' })
      await tick(10_000)
      expect(refreshSessions).toEqual(['s1'])
    })

    it.each([['中文', zh], ['英文', en]] as const)('打开记忆页，视图过旧、前两次被拒第三次成功（%s界面）：每一步页面上都没有「需要刷新」，最后显示数据', async (_name, dict) => {
      const advice: PendingItem = { kind: 'advice', level: 'advice', type: 'unclear', memories: [memory({ id: 'm1', content: '全局都用 pnpm。', digest: 'sha1:m1' })] }
      const current: PendingView = { ...pending, items: [advice] }
      vi.useFakeTimers()
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      files[pendingPath] = outdatedText
      const ctx = fakeCtx()
      const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
      const ok = execute.getMockImplementation()!
      const left = ['session/writer-held', 'session/agent-busy']
      execute.mockImplementation(async (sid: string, line: string) => {
        if (line !== '/memory refresh-views') return ok(sid, line)
        executed.push(line)
        const code = left.shift()
        if (code !== undefined) return { ok: false as const, error: { code, message: 'refused' } }
        files[pendingPath] = JSON.stringify(current)
        return { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify({ ok: true, cmd: 'refresh-views' }) } } }
      })
      const gateway = createHostGateway(ctx)(props)
      function Page() {
        const session = gateway.useSession('/w/app')
        gateway.useFreshViews(session)
        return <PendingTab nav={createNavStore()} session={session} scope={ALL_SCOPE} workspacePath="/w/app" />
      }
      render(<PanelShell gateway={gateway} t={createTranslator(dict)}><Page /></PanelShell>)
      const expectNoOutdated = () => { expect(document.body.textContent).not.toContain(dict['view.outdated']) }
      await tick(0)
      expectNoOutdated()
      expect(executed).toEqual(['/memory refresh-views'])
      for (let i = 0; i < 4; i++) { await tick(250); expectNoOutdated() }
      expect(executed).toEqual(['/memory refresh-views', '/memory refresh-views'])
      for (let i = 0; i < 4; i++) { await tick(250); expectNoOutdated() }
      expect(executed).toEqual(['/memory refresh-views', '/memory refresh-views', '/memory refresh-views'])
      expect(screen.getByText('全局都用 pnpm。')).toBeInTheDocument()
      expectNoOutdated()
    })

    it('等着再发时又打开记忆页、又挂上一份版本不认识的视图：不另发，只有到点那一次', async () => {
      const { gateway, refreshSessions } = setup(['session/writer-held'])
      await tick(0)
      expect(refreshSessions).toEqual(['s1'])
      const libraryPath = viewPath('/h/memories', 'library', 's1')
      files[libraryPath] = JSON.stringify({ version: GUI_VIEW_VERSION - 1 })
      resources[fileAddress('s1', libraryPath)] = { status: 'live', value: { absolutePath: libraryPath, version: 'v1' }, failure: undefined }
      const page = renderHook(() => {
        const session = gateway.useSession('/w/app')
        gateway.useFreshViews(session)
        return gateway.useView(session, 'library')
      })
      await tick(0)
      expect(page.result.current).toEqual({ status: 'loading' })
      expect(refreshSessions).toEqual(['s1'])
      await tick(1_000)
      expect(refreshSessions).toEqual(['s1', 's1'])
      await tick(10_000)
      expect(refreshSessions).toEqual(['s1', 's1'])
    })

    it('等着再发时插件卸载了：到点不再发（通道已撤，再发会借会话执行、在对话里留下命令）', async () => {
      const disposers: (() => void)[] = []
      const { refreshSessions } = setup(['session/writer-held'], { effect: (execute: () => () => void) => { disposers.push(execute()) } })
      await tick(0)
      expect(refreshSessions).toEqual(['s1'])
      for (const dispose of disposers) dispose()
      await tick(10_000)
      expect(refreshSessions).toEqual(['s1'])
    })

    /**
     * 缓存的旧根下待处理视图是旧版本写的，打开就请服务端重写；之后配置换到新根，新根下的待处理视图由 newRoot 给出。
     * 每条 refresh-views 都挂着，由 reply(i, code) 回第 i 条：code 是错误码就拒绝，'ok' 是成功（不写文件，要写由用例自己写）。
     */
    function rootChange(newRoot: string) {
      vi.useFakeTimers()
      const oldPath = '/old/memories/.state/gui/pending.json'
      localStorage.setItem(MEMORY_ROOT_KEY, '/old/memories')
      localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
      files[oldPath] = outdatedText
      resources[fileAddress('s1', oldPath)] = { status: 'live', value: { absolutePath: oldPath, version: 'v1' }, failure: undefined }
      files[pendingPath] = newRoot
      resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      const form = createFakeConfigForm()
      const ctx = fakeCtx({ configForms: { get: () => form } })
      const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
      const ok = execute.getMockImplementation()!
      const replies: ((code: string) => void)[] = []
      execute.mockImplementation(async (sid: string, line: string) => {
        if (line !== '/memory refresh-views') return ok(sid, line)
        const code = await new Promise<string>((resolve) => { replies.push(resolve) })
        return code === 'ok'
          ? { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify({ ok: true, cmd: 'refresh-views' }) } } }
          : { ok: false as const, error: { code, message: 'refused' } }
      })
      const gateway = createHostGateway(ctx)(props)
      const seen: string[] = []
      const { result } = renderHook(() => {
        const view = gateway.useView(gateway.useSession('/w/app'), 'pending')
        seen.push(view.status)
        return view
      })
      return {
        gateway, result, seen,
        sent: () => replies.length,
        reply: (i: number, code: string) => act(async () => { replies[i]!(code) }),
        changeRoot: () => act(() => { form.externalChange([{ op: 'set', path: ['memoryRoot'], value: '/h/memories' }]) }),
      }
    }

    it('等着再发时配置换了根：剩下的重发取消，新根照常读', async () => {
      const race = rootChange(JSON.stringify(pending))
      await tick(0)
      expect(race.sent()).toBe(1)
      await race.reply(0, 'session/writer-held')
      race.changeRoot()
      await tick(0)
      // 拿到新根后照常为新根发一条
      expect(race.sent()).toBe(2)
      await race.reply(1, 'ok')
      expect(race.result.current).toEqual({ status: 'ready', data: pending })
      await tick(10_000)
      expect(race.sent()).toBe(2)
    })

    it.each(['ok', 'session/writer-held', 'boom'])('换根前已发出的那条换根后才回来（%s）：不算新根刷新过或失败过，不再发，新根自己那条照常', async (code) => {
      const race = rootChange(outdatedText)
      await tick(0)
      race.changeRoot()
      await tick(0)
      // 拿到新根后照常为新根发一条
      expect(race.sent()).toBe(2)
      await race.reply(0, code)
      await tick(10_000)
      expect(race.sent()).toBe(2)
      expect(race.result.current).toEqual({ status: 'loading' })
      // 新根那条还在途：再挂上一份版本不认识的视图也不另发
      const libraryPath = viewPath('/h/memories', 'library', 's1')
      files[libraryPath] = JSON.stringify({ version: GUI_VIEW_VERSION - 1 })
      resources[fileAddress('s1', libraryPath)] = { status: 'live', value: { absolutePath: libraryPath, version: 'v1' }, failure: undefined }
      renderHook(() => race.gateway.useView(race.gateway.useSession('/w/app'), 'library'))
      await tick(0)
      expect(race.sent()).toBe(2)
      files[pendingPath] = JSON.stringify(pending)
      await race.reply(1, 'ok')
      expect(race.result.current).toEqual({ status: 'ready', data: pending })
      expect(race.seen).not.toContain('outdated')
    })

    it('换根时旧根那条还在途、新根由缓存根的复核拿到（没有为新根发刷新）：之后再打开记忆页照常发', async () => {
      vi.useFakeTimers()
      localStorage.setItem(MEMORY_ROOT_KEY, '/old/memories')
      localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, '')
      resources[fileAddress('s1', '/old/memories/.state/gui/pending.json')] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
      files[pendingPath] = JSON.stringify(pending)
      resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      const form = createFakeConfigForm()
      const ctx = fakeCtx({ configForms: { get: () => form } })
      const execute = ctx.remote.commands.execute as ReturnType<typeof vi.fn>
      const ok = execute.getMockImplementation()!
      // refresh-views、info 都挂着，由用例逐条回：'ok' 照常，否则按错误码拒绝
      const replies: Record<string, ((code: string) => void)[]> = { '/memory refresh-views': [], '/memory info': [] }
      execute.mockImplementation(async (sid: string, line: string) => {
        const queue = replies[line]
        if (queue === undefined) return ok(sid, line)
        const code = await new Promise<string>((resolve) => { queue.push(resolve) })
        return code === 'ok' ? ok(sid, line) : { ok: false as const, error: { code, message: 'refused' } }
      })
      const reply = (line: string, i: number, code: string) => act(async () => { replies[line]![i]!(code) })
      const gateway = createHostGateway(ctx)(props)
      const open = () => renderHook(() => {
        const session = gateway.useSession('/w/app')
        gateway.useFreshViews(session)
        return gateway.useView(session, 'pending')
      })
      const page = open()
      await tick(0)
      // 打开时的刷新成功，旧根下仍读不到：复核缓存的根（这条 info 挂着）
      await reply('/memory refresh-views', 0, 'ok')
      await tick(0)
      expect(replies['/memory info']).toHaveLength(1)
      page.unmount()
      open() // 再打开一次：旧根再刷新一次（挂着）
      await tick(0)
      expect(replies['/memory refresh-views']).toHaveLength(2)
      act(() => { form.externalChange([{ op: 'set', path: ['memoryRoot'], value: '/h/memories' }]) })
      await tick(0)
      // 丢掉根后问新根的 info 被会话占用，等着再问；这时复核那条回来，带回新根
      await reply('/memory info', 1, 'session/writer-held')
      await reply('/memory info', 0, 'ok')
      await tick(1_000)
      await reply('/memory refresh-views', 1, 'ok')
      expect(replies['/memory refresh-views']).toHaveLength(2)
      open()
      await tick(0)
      expect(replies['/memory refresh-views']).toHaveLength(3)
    })
  })

  it('没有会话：idle，不发命令', () => {
    const gateway = createHostGateway(fakeCtx())({ ...props, useSessions: <S,>(selector: (s: SessionListState) => S) => selector(list()) })
    const { result } = renderHook(() => gateway.useView(gateway.useSession(undefined), 'library'))
    expect(result.current).toEqual({ status: 'idle' })
    expect(executed).toEqual([])
  })

  it('execute 按契约编码命令并解析结果；当前工作区等对照读到再定', async () => {
    const gateway = createHostGateway(fakeCtx())(props)
    expect(await gateway.execute('s1', { cmd: 'resolve', decisionId: 'd1', verdict: 'keep-both' })).toEqual({ ok: true, cmd: 'resolve' })
    expect(executed).toEqual(['/memory resolve {"decisionId":"d1","verdict":"keep-both"}'])
    // 根还不知道、对照读不到：先是 loading
    const { result } = renderHook(() => gateway.useCurrentWorkspace())
    expect(result.current).toEqual({ status: 'loading' })
  })

  describe('会话归属与服务端一致', () => {
    const mapPath = `/h/memories/.state/gui/${GUI_WORKSPACE_MAP_FILE}`
    const sessionMapPath = `/h/memories/.state/gui/${GUI_SESSION_WORKSPACE_MAP_FILE}`
    function withSessions(state: SessionListState) {
      return { ...props, useSessions: <S,>(selector: (s: SessionListState) => S) => selector(state) }
    }
    /** 服务端写出的对照文件，经 via 这个会话的文件通道可见。 */
    function serveMap(via: string, cwds: Record<string, string>) {
      files[mapPath] = JSON.stringify({ version: GUI_VIEW_VERSION, cwds })
      resources[fileAddress(via, mapPath)] = { status: 'live', value: { absolutePath: 'x', version: 'v1' }, failure: undefined }
    }
    /** 按对话 id 的对照：不给 sessions 就是文件还没有。 */
    function serveSessionMap(via: string, sessions?: Record<string, string>, version = 'v1') {
      if (sessions !== undefined) files[sessionMapPath] = JSON.stringify({ version: GUI_VIEW_VERSION, sessions })
      resources[fileAddress(via, sessionMapPath)] = sessions === undefined
        ? { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
        : { status: 'live', value: { absolutePath: 'x', version }, failure: undefined }
    }
    beforeEach(() => { serveSessionMap('sel') })
    function mapMissing(via: string) {
      resources[fileAddress(via, mapPath)] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/not-found', message: '' } }
    }

    it('借会话：没选中的会话经软链接开在项目里，对照说它属于这个项目，就进项目这一档', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      serveMap('sel', { '/link/app': '/w/app' })
      const rows = list(
        summary('sel', { cwd: '/w/other', updatedAt: 9, retainedBy: { mainView: 1 } }),
        summary('linked', { cwd: '/link/app', updatedAt: 1 }),
      )
      const gateway = createHostGateway(fakeCtx())(withSessions(rows))
      const { result } = renderHook(() => gateway.useSession('/w/app'))
      await waitFor(() => { expect(result.current).toMatchObject({ sessionId: 'linked', workspaces: { '/link/app': '/w/app' } }) })
      // 只读文件，不为此发命令
      expect(executed).toEqual([])
    })

    it('借会话：服务端没见过的会话在嵌套子项目里，归子项目，不借给外层项目', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      serveMap('sel', { '/w/app/pkg': '/w/app/pkg' })
      const rows = list(
        summary('sel', { cwd: '/w/other', updatedAt: 1, retainedBy: { mainView: 1 } }),
        summary('in-pkg', { cwd: '/w/app/pkg/src', updatedAt: 9 }),
      )
      const gateway = createHostGateway(fakeCtx())(withSessions(rows))
      const { result } = renderHook(() => gateway.useSession('/w/app'))
      await waitFor(() => { expect(result.current).toMatchObject({ workspaces: { '/w/app/pkg': '/w/app/pkg' } }) })
      expect(result.current).toMatchObject({ sessionId: 'sel' })
    })

    it('当前工作区：对照还在读时是 loading，不先拿原始 cwd 顶上；读到后给服务端的项目', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      const rows = list(summary('sel', { cwd: '/link/app/sub', retainedBy: { mainView: 1 } }))
      const gateway = createHostGateway(fakeCtx())(withSessions(rows))
      const { result, rerender } = renderHook(() => gateway.useCurrentWorkspace())
      const seen = [result.current]
      expect(result.current).toEqual({ status: 'loading' })
      serveMap('sel', { '/link/app/sub': '/w/app' })
      rerender()
      await waitFor(() => { seen.push(result.current); expect(result.current).toEqual({ status: 'ready', workspacePath: '/w/app' }) })
      expect(seen.some(v => v.status === 'ready' && v.workspacePath !== '/w/app')).toBe(false)
      expect(executed).toEqual([])
    })

    it('当前工作区：对照文件确认不存在后才按路径判断（最深的已知项目，否则原始 cwd）', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      mapMissing('sel')
      const gateway = createHostGateway(fakeCtx())(withSessions(list(summary('sel', { cwd: '/w/app/sub', retainedBy: { mainView: 1 } }))))
      const { result } = renderHook(() => gateway.useCurrentWorkspace())
      expect(result.current).toEqual({ status: 'ready', workspacePath: '/w/app/sub' })
      // 不为对照发 refresh-views
      expect(executed).toEqual([])
    })

    it('当前工作区：对照里没有这个 cwd 时取包含它的最深已知项目', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      serveMap('sel', { '/elsewhere': '/w/app' })
      const gateway = createHostGateway(fakeCtx())(withSessions(list(summary('sel', { cwd: '/w/app/sub', retainedBy: { mainView: 1 } }))))
      const { result } = renderHook(() => gateway.useCurrentWorkspace())
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', workspacePath: '/w/app' }) })
    })

    /** 同一个目录里的两场对话：sel 选中着。 */
    const sameFolder = () => list(
      summary('sel', { cwd: '/w/app', updatedAt: 9, retainedBy: { mainView: 1 } }),
      summary('other', { cwd: '/w/app', updatedAt: 1 }),
    )

    it('目录相同、归属不同的两场对话：各借给自己的项目，当前工作区按选中的那场认', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      serveMap('sel', { '/w/app': '/w/app' })
      serveSessionMap('sel', { sel: '/w/app#0a1b2c3d', other: '/w/app' })
      const gateway = createHostGateway(fakeCtx())(withSessions(sameFolder()))
      const { result } = renderHook(() => ({
        current: gateway.useCurrentWorkspace(), old: gateway.useSession('/w/app'), fork: gateway.useSession('/w/app#0a1b2c3d'),
      }))
      await waitFor(() => { expect(result.current.current).toEqual({ status: 'ready', workspacePath: '/w/app#0a1b2c3d' }) })
      expect(result.current.old).toMatchObject({ sessionId: 'other' })
      expect(result.current.fork).toMatchObject({ sessionId: 'sel', sessionWorkspaces: { sel: '/w/app#0a1b2c3d' } })
      expect(executed).toEqual([])
    })

    it('当前工作区：目录对照先读到、按对话 id 的还在读时是 loading，不先按目录认', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      serveMap('sel', { '/w/app': '/w/app' })
      delete resources[fileAddress('sel', sessionMapPath)]
      const gateway = createHostGateway(fakeCtx())(withSessions(sameFolder()))
      const { result, rerender } = renderHook(() => ({ current: gateway.useCurrentWorkspace(), dirs: gateway.useView(gateway.useSession('/w/app'), 'workspaces') }))
      await waitFor(() => { expect(result.current.dirs.status).toBe('ready') })
      expect(result.current.current).toEqual({ status: 'loading' })
      serveSessionMap('sel', { sel: '/w/app#0a1b2c3d' })
      rerender()
      await waitFor(() => { expect(result.current.current).toEqual({ status: 'ready', workspacePath: '/w/app#0a1b2c3d' }) })
    })

    it('开着的对话换了项目：服务端改写对照之后，当前工作区换成新的', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      serveMap('sel', { '/w/app': '/w/app' })
      serveSessionMap('sel', { sel: '/w/app#0a1b2c3d' })
      const gateway = createHostGateway(fakeCtx())(withSessions(sameFolder()))
      const { result, rerender } = renderHook(() => gateway.useCurrentWorkspace())
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', workspacePath: '/w/app#0a1b2c3d' }) })
      serveSessionMap('sel', { sel: '/w/old' }, 'v2')
      rerender()
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', workspacePath: '/w/old' }) })
    })

    it('当前工作区：按对话 id 已经认得时，不等目录对照', async () => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      serveSessionMap('sel', { sel: '/w/app#0a1b2c3d' })
      const gateway = createHostGateway(fakeCtx())(withSessions(sameFolder()))
      const { result } = renderHook(() => gateway.useCurrentWorkspace())
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', workspacePath: '/w/app#0a1b2c3d' }) })
    })

    it('宿主报按对话 id 的对照读不出（没有权限）：按目录认；几处同时用只留一条日志', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
        serveMap('sel', { '/w/app': '/w/root' })
        resources[fileAddress('sel', sessionMapPath)] = { status: 'failed', value: undefined, failure: { code: 'workspace-file/denied', message: 'EACCES' } }
        const gateway = createHostGateway(fakeCtx())(withSessions(sameFolder()))
        const { result } = renderHook(() => [gateway.useCurrentWorkspace(), gateway.useCurrentWorkspace()])
        const ready = { status: 'ready', workspacePath: '/w/root' }
        await waitFor(() => { expect(result.current).toEqual([ready, ready]) })
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls[0]).toContainEqual('workspace-file/denied: EACCES')
      } finally {
        warn.mockRestore()
      }
    })

    it.each([['坏 JSON', '{not json'], ['形状不对', JSON.stringify({ version: GUI_VIEW_VERSION, sessions: 1 })]])('按对话 id 的对照解析不了（%s）：按目录认，留一条日志', async (_name, text) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
        serveMap('sel', { '/w/app': '/w/root' })
        serveSessionMap('sel', {})
        files[sessionMapPath] = text
        const gateway = createHostGateway(fakeCtx())(withSessions(sameFolder()))
        const { result } = renderHook(() => gateway.useCurrentWorkspace())
        await waitFor(() => { expect(result.current).toEqual({ status: 'ready', workspacePath: '/w/root' }) })
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls[0]![0]).toContain('[plastic-memory]')
      } finally {
        warn.mockRestore()
      }
    })

    it('当前工作区：没有选中的会话时直接是 ready / undefined', () => {
      const gateway = createHostGateway(fakeCtx())(withSessions(list(summary('a'))))
      const { result } = renderHook(() => gateway.useCurrentWorkspace())
      expect(result.current).toEqual({ status: 'ready', workspacePath: undefined })
    })
  })

  describe('借来的会话中途换了（它开始跑一轮，同项目里另一个会话空闲）', () => {
    const advice: PendingItem = { kind: 'advice', level: 'advice', type: 'unclear', memories: [memory({ id: 'm1', content: '全局都用 pnpm。', digest: 'sha1:m1' })] }
    const view: PendingView = { ...pending, items: [advice] }
    const reply = (text: object) => ({ ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: JSON.stringify(text) } } })

    /** 待处理 tab 借 /w/app 的会话：s1 最新，先借它；switchSession 让 s1 开始跑一轮，同项目里空闲的 s2 顶上。 */
    function setup(execute: (sid: string, line: string) => Promise<ReturnType<typeof reply>>) {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      files[pendingPath] = JSON.stringify(view)
      for (const sid of ['s1', 's2']) resources[fileAddress(sid, pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      const rows = (running: boolean) => list(summary('s1', { cwd: '/w/app', updatedAt: 2, running, retainedBy: { mainView: 1 } }), summary('s2', { cwd: '/w/app', updatedAt: 1 }))
      let state = rows(false)
      const listeners = new Set<() => void>()
      const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
      const useSessions = <S,>(selector: (s: SessionListState) => S) => useSyncExternalStore(subscribe, () => selector(state))
      const gateway = createHostGateway(fakeCtx({ remote: { commands: { execute: vi.fn(execute) } } }))({ ...props, useSessions })
      function Page() {
        return <PendingTab nav={createNavStore()} session={gateway.useSession('/w/app')} scope={ALL_SCOPE} workspacePath="/w/app" />
      }
      render(<PanelShell gateway={gateway} t={createTranslator(zh)}><Page /></PanelShell>)
      return {
        switchSession() {
          act(() => { state = rows(true); for (const fn of listeners) fn() })
          // 全局视图不因换会话回到读取中，列表不重挂
          expect(screen.queryByText('正在读取…')).toBeNull()
        },
      }
    }

    it('让模型改生成在途：面板还在，结果回来照常显示', async () => {
      let finishDraft: (() => void) | undefined
      const { switchSession } = setup(async (_sid, line) => {
        if (!line.startsWith('/memory draft-edit')) return reply({ ok: true, cmd: line.split(' ')[1], model: 'deepseek-flash' })
        await new Promise<void>((resolve) => { finishDraft = resolve })
        return reply({ ok: true, cmd: 'draft-edit', draft: { content: '本项目用 pnpm。', summary: '包管理器' }, model: 'deepseek-flash' })
      })
      fireEvent.click(await screen.findByRole('button', { name: '按建议处理' }))
      // 按建议处理等问到模型后自动生成
      expect(await screen.findByText('正在生成修改……')).toBeInTheDocument()
      switchSession()
      expect(screen.getByText('正在生成修改……')).toBeInTheDocument()
      await act(async () => { finishDraft!() })
      expect(await screen.findByRole('button', { name: '应用' })).toBeInTheDocument()
    })

    it('手动改到一半：编辑框和改过的正文都还在', async () => {
      const { switchSession } = setup(async (_sid, line) => reply({ ok: true, cmd: line.split(' ')[1] }))
      fireEvent.click(await screen.findByRole('button', { name: '其他处理' }))
      fireEvent.click(within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: '自己动手改' }))
      fireEvent.change(screen.getByRole('textbox', { name: '正文' }), { target: { value: '本项目用 pnpm。' } })
      switchSession()
      expect(screen.getByRole('textbox', { name: '正文' })).toHaveValue('本项目用 pnpm。')
    })
  })

  it('useModel：每个会话在页面里只问一次 model-info，几处同时问也只发一条；拿到模型名就是 ready', async () => {
    const replies: Record<string, string> = { s1: JSON.stringify({ ok: true, cmd: 'model-info', model: 'deepseek-v4-flash' }) }
    const execute = vi.fn(async (sid: string, line: string) => {
      executed.push(`${sid} ${line}`)
      return { ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: replies[sid]! } } }
    })
    const bind = createHostGateway(fakeCtx({ remote: { commands: { execute } } }))
    const a = bind(props)
    const b = bind({ ...props })
    const session = { kind: 'ready', sessionId: 's1', cwd: '/w/app' } as const
    const { result } = renderHook(() => [a.useModel(session), b.useModel(session)] as const)
    expect(result.current[0]).toEqual({ status: 'unknown' })
    await waitFor(() => { expect(result.current).toEqual([{ status: 'ready', model: 'deepseek-v4-flash' }, { status: 'ready', model: 'deepseek-v4-flash' }]) })
    renderHook(() => a.useModel(session))
    expect(executed).toEqual(['s1 /memory model-info'])
  })

  it('useModel：拿不到模型是 unavailable；别的失败（宿主出错、旧插件不认）不当成拿不到，按可用处理；没有会话不问', async () => {
    const replies: Record<string, string> = {
      s1: JSON.stringify({ ok: false, cmd: 'model-info', code: 'llm-unavailable' }),
      s2: JSON.stringify({ ok: false, code: 'invalid-args', detail: 'cmd: Invalid input' }),
    }
    const execute = vi.fn(async (sid: string, line: string) => {
      executed.push(`${sid} ${line}`)
      return { ok: true as const, value: { commandId: 'c', result: { kind: 'error' as const, text: replies[sid]! } } }
    })
    const gateway = createHostGateway(fakeCtx({ remote: { commands: { execute } } }))(props)
    const { result } = renderHook(() => [
      gateway.useModel({ kind: 'ready', sessionId: 's1', cwd: undefined }),
      gateway.useModel({ kind: 'ready', sessionId: 's2', cwd: undefined }),
      gateway.useModel({ kind: 'none' }),
    ] as const)
    await waitFor(() => { expect(result.current).toEqual([{ status: 'unavailable' }, { status: 'ready', model: undefined }, { status: 'unknown' }]) })
    expect(executed).toEqual(['s1 /memory model-info', 's2 /memory model-info'])
  })

  it('useModel 只读不问：自己不发 model-info，别处问过之后读到那个会话已知的状态，别的会话仍是 unknown', async () => {
    const execute = vi.fn(async (sid: string, line: string) => {
      executed.push(`${sid} ${line}`)
      const text = JSON.stringify({ ok: false, cmd: 'model-info', code: 'llm-unavailable' })
      return { ok: true as const, value: { commandId: 'c', result: { kind: 'error' as const, text } } }
    })
    const gateway = createHostGateway(fakeCtx({ remote: { commands: { execute } } }))(props)
    const s1 = { kind: 'ready', sessionId: 's1', cwd: undefined } as const
    const s2 = { kind: 'ready', sessionId: 's2', cwd: undefined } as const
    const { result } = renderHook(() => [gateway.useModel(s1, { shouldAsk: false }), gateway.useModel(s2, { shouldAsk: false })] as const)
    expect(result.current).toEqual([{ status: 'unknown' }, { status: 'unknown' }])
    expect(executed).toEqual([])
    renderHook(() => gateway.useModel(s1))
    await waitFor(() => { expect(result.current).toEqual([{ status: 'unavailable' }, { status: 'unknown' }]) })
    expect(executed).toEqual(['s1 /memory model-info'])
  })

  it('openPath：打开只带 path，显示目录带 action: reveal；宿主拒绝或抛错都是 false', async () => {
    const gateway = createHostGateway(fakeCtx())(props)
    expect(await gateway.openPath('/m/app/a.md')).toBe(true)
    expect(await gateway.openPath('/m/app/a.md', 'reveal')).toBe(true)
    expect(openWorkspacePath.mock.calls.map(call => call[0])).toEqual([{ path: '/m/app/a.md' }, { path: '/m/app/a.md', action: 'reveal' }])
    openWorkspacePath.mockResolvedValueOnce({ ok: false, error: { code: 'gateway/bad-request', message: 'no' } })
    expect(await gateway.openPath('/x')).toBe(false)
    openWorkspacePath.mockRejectedValueOnce(new Error('down'))
    expect(await gateway.openPath('/x')).toBe(false)
  })

  it('配置：按 entryId 取表单，ready 时折成界面用的几项；setConfig 走单字段 set', async () => {
    const value = { snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governance: { enabled: true, globalPromoteTarget: 'agents-md' }, accent: 'blue-whale' }
    let snapshot: ConfigFormSnapshot = { status: 'loading', value: undefined, revision: undefined, writable: true }
    const listeners = new Set<() => void>()
    const set = vi.fn(async () => true)
    const get = vi.fn(() => ({ getSnapshot: () => snapshot, subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }, set, mutate: vi.fn(async () => true) }))
    const gateway = createHostGateway(fakeCtx({ configForms: { get } }))(props)
    const { result } = renderHook(() => gateway.useConfig())
    expect(result.current).toBeUndefined()
    act(() => { snapshot = { status: 'ready', value, revision: 1, writable: true }; for (const fn of listeners) fn() })
    expect(result.current).toEqual({ snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governanceEnabled: true, globalPromoteTarget: 'agents-md', accent: 'blue-whale', customTypes: {}, isTimelineEnabled: true })
    expect(get).toHaveBeenCalledWith(ENTRY_ID)
    expect(await gateway.setConfig('snapshotTokenBudget', 5000)).toBe(true)
    expect(set).toHaveBeenCalledWith('snapshotTokenBudget', 5000)
  })

  /** 配置服务由测试决定何时就位、何时换新（宿主运行中重载设置模块）；其余依赖照常立即注入。 */
  function lateConfigForms() {
    let attach: ((scope: HostContext) => void) | undefined
    let dispose: (() => void) | undefined
    const base = fakeCtx()
    const ctx = { ...base, inject: (deps: string[], fn: (scope: HostContext) => void) => { if (deps.includes('configForms')) attach = fn; else base.inject(deps, fn) } } as HostContext
    const provide = (value: Partial<typeof DEFAULT_SECTION>) => act(() => {
      dispose?.()
      const form = createFakeConfigForm({ value: { ...DEFAULT_SECTION, ...value } })
      attach!({ ...ctx, configForms: { get: () => form }, effect: (execute: () => () => void) => { dispose = execute() } } as unknown as HostContext)
    })
    return { gateway: createHostGateway(ctx)(props), provide }
  }

  it('配置服务在组件读过之后才就位：useConfig 读到配置', () => {
    const { gateway, provide } = lateConfigForms()
    const { result } = renderHook(() => gateway.useConfig())
    provide({ accent: 'ella' })
    expect(result.current?.accent).toBe('ella')
  })

  it('配置服务运行中换了新的：useConfig 读新表单', () => {
    const { gateway, provide } = lateConfigForms()
    provide({ accent: 'ella' })
    const { result } = renderHook(() => gateway.useConfig())
    provide({ accent: 'blue-whale' })
    expect(result.current?.accent).toBe('blue-whale')
  })

  it('宿主不服务配置：useConfig 为 undefined，setConfig 为 false', async () => {
    const gateway = createHostGateway(fakeCtx())(props)
    expect(renderHook(() => gateway.useConfig()).result.current).toBeUndefined()
    expect(await gateway.setConfig('snapshotTokenBudget', 5000)).toBe(false)
  })

  it('打开文件 / 在文件管理器中显示走 session.openWorkspacePath；读文件走 workspaceFiles', async () => {
    const openWorkspacePath = vi.fn(async () => ({ ok: true as const, value: { opened: true } }))
    files['/m/a.md'] = '---\nname: a\n---\n正文'
    const gateway = createHostGateway(fakeCtx({ remote: { session: { openWorkspacePath } } }))(props)
    expect(await gateway.openPath('/m/a.md', 'open')).toBe(true)
    expect(await gateway.openPath('/m/a.md', 'reveal')).toBe(true)
    expect(openWorkspacePath.mock.calls).toEqual([[{ path: '/m/a.md' }], [{ path: '/m/a.md', action: 'reveal' }]])
    expect(await gateway.readFile('s1', '/m/a.md')).toBe('---\nname: a\n---\n正文')
    expect(await gateway.readFile('s1', '/m/none.md')).toBeUndefined()
  })

  describe('读文件时位置怎么传：宿主认哪种就传哪种', () => {
    const notePath = '/m/a.md'
    beforeEach(() => {
      localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
      resources[fileAddress('s1', pendingPath)] = { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined }
      files[pendingPath] = JSON.stringify(pending)
      files[notePath] = '正文'
    })
    /** 服务名带点的宿主：第二个参数只收路径字符串。 */
    function dotHost() {
      const ctx = fakeCtx()
      return { ctx, read: ctx.remote.workspaceFiles.read as ReturnType<typeof vi.fn> }
    }
    /** 服务名带冒号的宿主：带点的旧写法也查得到，第二个参数只收带 path 的对象。 */
    function colonHost() {
      const dot = dotHost()
      const read = vi.fn((sessionId: string, location: { path: string }) => dot.read(sessionId, location.path))
      const base = fakeCtx({ remote: { workspaceFiles: { read } } })
      const ctx: HostContext = { ...base, get: name => base.get(name.replaceAll(':', '.')) }
      return { ctx, read }
    }

    it('取得到 remote:workspaceFiles：读视图和读任意文件都传 { path }', async () => {
      const { ctx, read } = colonHost()
      const gateway = createHostGateway(ctx)(props)
      const { result } = renderHook(() => gateway.useView(gateway.useSession(undefined), 'pending'))
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
      expect(await gateway.readFile('s1', notePath)).toBe('正文')
      expect(read.mock.calls).toEqual([['s1', { path: pendingPath }, {}], ['s1', { path: notePath }, {}]])
    })

    it('取不到 remote:workspaceFiles：读视图和读任意文件都传路径字符串', async () => {
      const { ctx, read } = dotHost()
      const gateway = createHostGateway(ctx)(props)
      const { result } = renderHook(() => gateway.useView(gateway.useSession(undefined), 'pending'))
      await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
      expect(await gateway.readFile('s1', notePath)).toBe('正文')
      expect(read.mock.calls).toEqual([['s1', pendingPath, {}], ['s1', notePath, {}]])
    })

    it('服务注入的回调一个都还没来：第一次读取就传对', async () => {
      for (const [host, location] of [[colonHost(), { path: notePath }], [dotHost(), notePath]] as const) {
        const gateway = createHostGateway({ ...host.ctx, inject: vi.fn() })(props)
        expect(await gateway.readFile('s1', notePath)).toBe('正文')
        expect(host.read.mock.calls).toEqual([['s1', location, {}]])
      }
      for (const [host, location] of [[colonHost(), { path: pendingPath }], [dotHost(), pendingPath]] as const) {
        const gateway = createHostGateway({ ...host.ctx, inject: vi.fn() })(props)
        const { result } = renderHook(() => gateway.useView(gateway.useSession(undefined), 'pending'))
        await waitFor(() => { expect(result.current).toEqual({ status: 'ready', data: pending }) })
        expect(host.read.mock.calls).toEqual([['s1', location, {}]])
      }
    })
  })

  it('宿主把打开动作放在 desktopFiles.open 时走它，参数相同；被拒时返回 false', async () => {
    const open = vi.fn(async () => ({ ok: true as const, value: { opened: true } }))
    const gateway = createHostGateway(fakeCtx({ remote: { session: {}, desktopFiles: { open } } }))(props)
    expect(await gateway.openPath('/m/a.md', 'open')).toBe(true)
    expect(await gateway.openPath('/m/a.md', 'reveal')).toBe(true)
    expect(open.mock.calls).toEqual([[{ path: '/m/a.md' }], [{ path: '/m/a.md', action: 'reveal' }]])
    open.mockResolvedValueOnce({ ok: false, error: { code: 'gateway/bad-request', message: 'no' } } as never)
    expect(await gateway.openPath('/m/none.md', 'open')).toBe(false)
  })

  it('凭据走宿主凭据库：读状态只按引用名问、不拿值；写、删之后重读一次', async () => {
    let configured = false
    const describe = vi.fn(async (refs: string[]) => ({ ok: true as const, value: Object.fromEntries(refs.map(ref => [ref, { configured, writable: true, source: 'store' }])) }))
    const set = vi.fn(async () => { configured = true; return { ok: true as const, value: undefined } })
    const unset = vi.fn(async () => { configured = false; return { ok: true as const, value: undefined } })
    const gateway = createHostGateway(fakeCtx({ remote: { credentials: { describe, set, unset } } }))(props)
    const { result } = renderHook(() => gateway.useCredential('EMBED_KEY'))
    await waitFor(() => { expect(result.current.state).toEqual({ configured: false, writable: true, source: 'store' }) })
    expect(await act(() => result.current.set('sk-test'))).toBe(true)
    await waitFor(() => { expect(result.current.state?.configured).toBe(true) })
    expect(await act(() => result.current.unset())).toBe(true)
    await waitFor(() => { expect(result.current.state?.configured).toBe(false) })
    expect(set.mock.calls).toEqual([['EMBED_KEY', 'sk-test']])
    expect(unset.mock.calls).toEqual([['EMBED_KEY']])
    expect(describe.mock.calls.every(([refs]) => refs.length === 1 && refs[0] === 'EMBED_KEY')).toBe(true)
  })

  it('宿主没给凭据通道：状态为 undefined，写、删都是 false；宿主拒绝写入也是 false', async () => {
    const absent = createHostGateway(fakeCtx())(props)
    const { result } = renderHook(() => absent.useCredential('EMBED_KEY'))
    expect(result.current.state).toBeUndefined()
    expect(await act(() => result.current.set('sk-test'))).toBe(false)
    const refused = vi.fn(async () => ({ ok: false as const, error: { code: 'gateway/internal', message: 'no' } }))
    const gateway = createHostGateway(fakeCtx({ remote: { credentials: { describe: refused, set: refused, unset: refused } } }))(props)
    const { result: other } = renderHook(() => gateway.useCredential('EMBED_KEY'))
    expect(await act(() => other.current.unset())).toBe(false)
    expect(other.current.state).toBeUndefined()
  })
})

describe('面板动作的通道', () => {
  const okText = (cmd: string) => JSON.stringify({ ok: true, cmd })
  const props = {
    useSessions: <S,>(selector: (s: SessionListState) => S) => selector(list(summary('s1', { cwd: '/w/app', retainedBy: { mainView: 1 } }))),
    useResource: () => ({ status: 'none' as const, value: undefined, failure: undefined }),
  }
  const layer = { kind: 'workspace', workspacePath: '/w/app' } as const
  const commandExecute = () => vi.fn(async (_sid: string, line: string) => ({ ok: true as const, value: { commandId: 'c', result: { kind: 'success' as const, text: okText(line.split(' ')[1]!) } } }))
  type Call = (channel: string, endpoint: string, payload: unknown) => Promise<RemoteResult<unknown>>
  const rpcOf = (run: (payload: { sessionId: string; input: string }) => unknown, ping: () => unknown = () => ({ ok: true, value: { ok: true } })) =>
    // 返回值故意不收紧：要喂形状不对的回应
    vi.fn<Call>(async (_channel, endpoint, payload) => (endpoint === MEMORY_RPC_PING ? ping() : run(payload as { sessionId: string; input: string })) as RemoteResult<unknown>)

  it('宿主有连接服务：动作走插件自己的通道，不借会话执行命令', async () => {
    const execute = commandExecute()
    const call = rpcOf(({ input }) => ({ ok: true, value: { result: { kind: 'success', text: okText(input.split(' ')[0]!) } } }))
    const gateway = createHostGateway(fakeHostContext({ remote: { commands: { execute } }, connection: { rpc: { call } } }))(props)
    expect(await gateway.execute('s1', { cmd: 'forget', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'forget' })
    expect(call).toHaveBeenCalledWith(MEMORY_RPC_CHANNEL, MEMORY_RPC_RUN, { sessionId: 's1', input: expect.stringMatching(/^forget \{/) })
    await gateway.execute('s1', { cmd: 'restore', memoryId: 'm1', layer })
    expect(call.mock.calls.filter(c => c[1] === MEMORY_RPC_PING)).toHaveLength(1)
    expect(execute).not.toHaveBeenCalled()
  })

  it('通道上的失败照常变成失败结果，不改走命令再执行一次', async () => {
    const execute = commandExecute()
    const call = rpcOf(() => ({ ok: false, error: { code: 'plastic-memory/no-session', message: 'gone', details: {} } }))
    const gateway = createHostGateway(fakeHostContext({ remote: { commands: { execute } }, connection: { rpc: { call } } }))(props)
    expect(await gateway.execute('s1', { cmd: 'forget', memoryId: 'm1', layer })).toMatchObject({ ok: false, code: 'failed', detail: 'plastic-memory/no-session: gone' })
    const thrown = createHostGateway(fakeHostContext({ remote: { commands: { execute } }, connection: { rpc: { call: rpcOf(() => { throw new Error('offline') }) } } }))(props)
    // 通道探通之后请求抛错：命令可能已经执行，结果不明
    expect(await thrown.execute('s1', { cmd: 'forget', memoryId: 'm1', layer })).toMatchObject({ ok: false, code: 'outcome-unknown' })
    const odd = createHostGateway(fakeHostContext({ remote: { commands: { execute } }, connection: { rpc: { call: rpcOf(() => ({ ok: true, value: 'what' })) } } }))(props)
    expect(await odd.execute('s1', { cmd: 'forget', memoryId: 'm1', layer })).toMatchObject({ ok: false, code: 'failed' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('通道探不通（宿主那一半没注册上）：这个页面之后都借会话执行命令，只探一次', async () => {
    const execute = commandExecute()
    // 宿主那一半没注册时请求得到 HTTP 405，宿主的调用方把非 2xx 一律抛错
    const call = rpcOf(() => { throw new Error('unreachable') }, () => { throw new Error('transport failure: HTTP 405') })
    const gateway = createHostGateway(fakeHostContext({ remote: { commands: { execute } }, connection: { rpc: { call } } }))(props)
    expect(await gateway.execute('s1', { cmd: 'forget', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'forget' })
    expect(await gateway.execute('s1', { cmd: 'restore', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'restore' })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('探活被中断、请求没发出去、或宿主回了临时的错误状态码：不借会话执行命令，当场再探一次，探通了照常走通道', async () => {
    for (const failure of [new DOMException('The operation was aborted.', 'AbortError'), new TypeError('Failed to fetch'), new Error('transport failure: HTTP 503'), new Error('transport failure: HTTP 401')]) {
      const execute = commandExecute()
      let pings = 0
      const call = rpcOf(
        ({ input }) => ({ ok: true, value: { result: { kind: 'success', text: okText(input.split(' ')[0]!) } } }),
        () => { if (pings++ === 0) throw failure; return { ok: true, value: { ok: true } } },
      )
      const gateway = createHostGateway(fakeHostContext({ remote: { commands: { execute } }, connection: { rpc: { call } } }))(props)
      expect(await gateway.execute('s1', { cmd: 'forget', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'forget' })
      expect(await gateway.execute('s1', { cmd: 'restore', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'restore' })
      expect(pings).toBe(2)
      expect(execute).not.toHaveBeenCalled()
    }
  })

  it('再探一次还是没走完（页面正在卸载、断线）：这一次失败，不发命令，也不记成探不通，下一条动作重新探', async () => {
    const execute = commandExecute()
    let pings = 0
    const call = rpcOf(
      ({ input }) => ({ ok: true, value: { result: { kind: 'success', text: okText(input.split(' ')[0]!) } } }),
      () => { if (pings++ < 2) throw new TypeError('Failed to fetch'); return { ok: true, value: { ok: true } } },
    )
    const gateway = createHostGateway(fakeHostContext({ remote: { commands: { execute } }, connection: { rpc: { call } } }))(props)
    expect(await gateway.execute('s1', { cmd: 'forget', memoryId: 'm1', layer })).toMatchObject({ ok: false, code: 'failed', notRun: 'probe-incomplete' })
    expect(pings).toBe(2)
    expect(await gateway.execute('s1', { cmd: 'restore', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'restore' })
    expect(pings).toBe(3)
    expect(execute).not.toHaveBeenCalled()
  })

  it('探活回了失败（宿主那一半拒绝）：和探不通一样，之后都借会话执行命令，只探一次', async () => {
    const execute = commandExecute()
    const call = rpcOf(() => { throw new Error('unreachable') }, () => ({ ok: false, error: { code: 'plastic-memory/forbidden', message: 'no', details: {} } }))
    const gateway = createHostGateway(fakeHostContext({ remote: { commands: { execute } }, connection: { rpc: { call } } }))(props)
    expect(await gateway.execute('s1', { cmd: 'forget', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'forget' })
    expect(await gateway.execute('s1', { cmd: 'restore', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'restore' })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('两条动作等同一次没走完的探活：都失败、不发命令，一共只探两次，下一条动作重新探', async () => {
    const execute = commandExecute()
    let pings = 0
    const call = rpcOf(
      ({ input }) => ({ ok: true, value: { result: { kind: 'success', text: okText(input.split(' ')[0]!) } } }),
      () => { if (pings++ < 2) throw new TypeError('Failed to fetch'); return { ok: true, value: { ok: true } } },
    )
    const gateway = createHostGateway(fakeHostContext({ remote: { commands: { execute } }, connection: { rpc: { call } } }))(props)
    const [first, second] = await Promise.all([
      gateway.execute('s1', { cmd: 'forget', memoryId: 'm1', layer }),
      gateway.execute('s1', { cmd: 'forget', memoryId: 'm2', layer }),
    ])
    expect(first).toMatchObject({ ok: false, code: 'failed' })
    expect(second).toMatchObject({ ok: false, code: 'failed' })
    expect(pings).toBe(2)
    expect(await gateway.execute('s1', { cmd: 'restore', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'restore' })
    expect(await gateway.execute('s1', { cmd: 'restore', memoryId: 'm2', layer })).toEqual({ ok: true, cmd: 'restore' })
    expect(pings).toBe(3)
    expect(execute).not.toHaveBeenCalled()
  })

  it('宿主没有连接服务：借会话执行命令', async () => {
    const execute = commandExecute()
    const gateway = createHostGateway(fakeHostContext({ remote: { commands: { execute } } }))(props)
    expect(await gateway.execute('s1', { cmd: 'forget', memoryId: 'm1', layer })).toEqual({ ok: true, cmd: 'forget' })
    expect(execute).toHaveBeenCalledTimes(1)
  })
})
