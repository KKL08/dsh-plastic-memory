/** 从对话、右侧栏、输入框、设置页这些入口打开记忆页：导航目标写进 nav store，面板由宿主切。反方向从记忆页打开一场会话的出口也在这里给。 */
import type { HostContext, ScopedContext } from './host.ts'
import { PANEL_ID, type LegacyNavTarget, type NavStore, type NavTarget } from '../../nav.ts'

/** 入口直达记忆页：先写目标（旧目标先映射），再切面板。 */
export function openMemoryPage(ctx: Pick<HostContext, 'layout'>, nav: NavStore, target: NavTarget | LegacyNavTarget): void {
  nav.enter(target)
  ctx.layout.selectPanel(PANEL_ID)
}

/** 在 `ctx.inject(['uiWorkspace'], …)` 的子上下文里调用：给出打开会话的出口；宿主能取消归档时另给恢复并打开。 */
export function provideSessionExits(ctx: ScopedContext<'uiWorkspace'>, nav: NavStore): void {
  ctx.effect(() => {
    const workspace = ctx.uiWorkspace
    nav.provide('session', (id) => { workspace.openSession(id) })
    if (workspace.unarchiveSession !== undefined) nav.provide('archivedSession', async (id) => { await workspace.unarchiveSession!(id); workspace.openSession(id) })
    return () => { nav.provide('session', undefined); nav.provide('archivedSession', undefined) }
  }, 'plastic-memory: session exits')
}
