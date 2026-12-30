// 打开会话的两个出口：宿主有 uiWorkspace 才给，缺取消归档的只给打开。
import { describe, expect, it, vi } from 'vitest'
import { createNavStore } from '../../nav.ts'
import { fakeHostContext } from '../../test-utils.tsx'
import { provideSessionExits } from './nav.ts'

describe('打开会话的出口', () => {
  it('打开走 openSession；恢复并打开先取消归档，成了再打开', async () => {
    const calls: string[] = []
    const uiWorkspace = {
      openSession: vi.fn((id: string) => { calls.push(`open ${id}`) }),
      unarchiveSession: vi.fn(async (id: string) => { await Promise.resolve(); calls.push(`unarchive ${id}`) }),
    }
    const nav = createNavStore()
    provideSessionExits(fakeHostContext({ uiWorkspace }), nav)
    nav.exit('session')!('s1')
    await nav.exit('archivedSession')!('s2')
    expect(calls).toEqual(['open s1', 'unarchive s2', 'open s2'])
  })

  it('取消归档没做成：不打开，错误交给调用方', async () => {
    const uiWorkspace = { openSession: vi.fn(), unarchiveSession: vi.fn(async () => { throw new Error('refused') }) }
    const nav = createNavStore()
    provideSessionExits(fakeHostContext({ uiWorkspace }), nav)
    await expect(nav.exit('archivedSession')!('s1')).rejects.toThrow('refused')
    expect(uiWorkspace.openSession).not.toHaveBeenCalled()
  })

  it('清理之后两个出口都没了', () => {
    const cleanups: Array<() => void> = []
    const nav = createNavStore()
    const uiWorkspace = { openSession: vi.fn(), unarchiveSession: vi.fn(async () => {}) }
    provideSessionExits(fakeHostContext({ uiWorkspace, effect: (run: () => () => void) => { cleanups.push(run()) } }), nav)
    expect([nav.canOpen('session'), nav.canOpen('archivedSession')]).toEqual([true, true])
    for (const cleanup of cleanups) cleanup()
    expect([nav.canOpen('session'), nav.canOpen('archivedSession')]).toEqual([false, false])
  })

  it('宿主没有取消归档：只能打开；没有 uiWorkspace：两个都不能', () => {
    const nav = createNavStore()
    provideSessionExits(fakeHostContext({ uiWorkspace: { openSession: vi.fn() } }), nav)
    expect([nav.canOpen('session'), nav.canOpen('archivedSession')]).toEqual([true, false])
    const bare = createNavStore()
    fakeHostContext().inject(['uiWorkspace'], (scope) => { provideSessionExits(scope, bare) })
    expect([bare.canOpen('session'), bare.canOpen('archivedSession')]).toEqual([false, false])
  })
})
