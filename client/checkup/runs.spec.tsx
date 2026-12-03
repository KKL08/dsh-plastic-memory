// 记忆页这一层的体检与整理状态：直接驱动 useCheckupRuns，断言本窗口算不算在整理、在体检。
import { describe, expect, it } from 'vitest'
import { act } from '@testing-library/react'
import { GUI_VIEW_VERSION, type CheckupView, type MemoryCommandResult, type Scope } from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import { createFakeGateway, type FakeGateway } from '../gateway.fake.ts'
import { useGateway } from '../gateway.ts'
import { ALL_SCOPE } from '../nav.ts'
import { renderInShell } from '../test-utils.tsx'
import { useCheckupRuns, type CheckupRuns } from './runs.ts'

const APP: Scope = { kind: 'workspace', workspacePath: '/w/app' }
const session: BorrowedSession = { kind: 'ready', sessionId: 's1', cwd: '/w/app' }

/** 体检视图：app 一个范围，不在进行中。 */
const checkups: CheckupView = {
  version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: 'manual', allResult: null, model: null,
  scopes: [{ scope: APP, isCheckable: true, frequency: 'manual', isOwn: false, lastCheckupAt: null, nextCheckupAt: null, isDue: false, isInProgress: false, failure: null, modelUnavailable: null, lastResult: null }],
}

function deferred() {
  let resolve!: (r: MemoryCommandResult) => void
  const promise = new Promise<MemoryCommandResult>((r) => { resolve = r })
  return { promise, resolve }
}

/** 挂一个只用 useCheckupRuns 的组件（会话和体检视图从网关取），返回每次渲染后的最新状态。 */
function mountRuns(respond: (cmd: string) => MemoryCommandResult | Promise<MemoryCommandResult>, opts: { hasView?: boolean } = {}) {
  const latest: { runs?: CheckupRuns } = {}
  function Probe() {
    const gateway = useGateway()
    const borrowed = gateway.useSession(undefined)
    const view = gateway.useView(borrowed, 'checkups')
    latest.runs = useCheckupRuns(borrowed, view.status === 'ready' ? view.data : undefined)
    return null
  }
  const gateway = createFakeGateway({ session, ...(opts.hasView === true ? { views: { checkups } } : {}), respond: c => respond(c.cmd) })
  renderInShell(<Probe />, gateway)
  return { runs: () => latest.runs!, gateway }
}

const sent = (gateway: FakeGateway, cmd: string) => gateway.executed.filter(e => e.command.cmd === cmd).length

describe('同一范围的同一动作在途时不重发', () => {
  it('同一 tick 连调两次整理：只发一条，回来前一直算在整理，回来后收起', async () => {
    const first = deferred()
    const { runs, gateway } = mountRuns(() => first.promise)
    await act(async () => { runs().organize.organize(APP); runs().organize.organize(APP) })
    expect(sent(gateway, 'organize-index')).toBe(1)
    expect(runs().isOrganizing(APP)).toBe(true)
    expect(runs().organize.stateOf(APP).isRunning).toBe(true)
    await act(async () => { first.resolve({ ok: false, cmd: 'organize-index', code: 'failed', detail: '模型没调成' }) })
    expect(runs().isOrganizing(APP)).toBe(false)
    expect(runs().organize.stateOf(APP).isRunning).toBe(false)
  })

  it('同一 tick 连调两次撤销：只发一条，回来前一直算在撤销，回来后只有这一条的结果', async () => {
    const undoing = deferred()
    const { runs, gateway } = mountRuns(() => undoing.promise)
    await act(async () => { runs().organize.undo(APP, 'pd1'); runs().organize.undo(APP, 'pd1') })
    expect(sent(gateway, 'undo')).toBe(1)
    expect(runs().organize.stateOf(APP).isUndoing).toBe(true)
    await act(async () => { undoing.resolve({ ok: true, cmd: 'undo', decisionId: 'pd1', memoryIds: [] }) })
    expect(runs().organize.stateOf(APP).isUndoing).toBe(false)
    expect(runs().organize.stateOf(APP).result).toEqual({ kind: 'undone', skipped: 0 })
    expect(runs().organize.stateOf(APP).feedback).toBeUndefined()
  })
})

describe('发起整理的会话换了', () => {
  const s2: BorrowedSession = { kind: 'ready', sessionId: 's2', cwd: '/w/app' }
  const done: MemoryCommandResult = { ok: true, cmd: 'organize-index', organized: { applied: 1, skipped: 0 }, decisionId: 'pd1' }

  it('整理回来、在等体检视图时换了会话或没了会话：不再算在整理', async () => {
    for (const next of [s2, { kind: 'none' } as const]) {
      const { runs, gateway } = mountRuns(() => done, { hasView: true })
      await act(async () => { runs().organize.organize(APP) })
      expect(runs().organize.isMarked(APP)).toBe(true)
      act(() => { gateway.setSession(next) })
      expect(runs().organize.isMarked(APP)).toBe(false)
      expect(runs().busyScope(ALL_SCOPE)).toBeUndefined()
    }
  })

  it('整理在途时换了会话，回来时不等体检视图，当场收起', async () => {
    const organizing = deferred()
    const { runs, gateway } = mountRuns(() => organizing.promise, { hasView: true })
    act(() => { runs().organize.organize(APP) })
    act(() => { gateway.setSession(s2) })
    expect(runs().organize.isMarked(APP)).toBe(true)
    await act(async () => { organizing.resolve(done) })
    expect(runs().organize.isMarked(APP)).toBe(false)
    expect(runs().busyScope(APP)).toBeUndefined()
  })
})

describe('本窗口的体检占着范围时不按整理说', () => {
  it('这个范围本窗口在体检：不算在整理；「全部记忆总览」取到这个范围时同样', async () => {
    const scanning = deferred()
    const organizing = deferred()
    const { runs } = mountRuns(cmd => (cmd === 'scan' ? scanning.promise : organizing.promise))
    act(() => { runs().run(APP) })
    await act(async () => { runs().organize.organize(APP) })
    expect(runs().isChecking(APP)).toBe(true)
    expect(runs().isOrganizing(APP)).toBe(false)
    const busy = runs().busyScope(ALL_SCOPE)
    expect(busy).toEqual(APP)
    expect(runs().isOrganizing(busy!)).toBe(false)
  })
})
