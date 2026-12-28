/** 从对话、右侧栏、输入框、设置页这些入口打开记忆页：导航目标写进 nav store，面板由宿主切。 */
import type { HostContext } from './host.ts'
import { PANEL_ID, type LegacyNavTarget, type NavStore, type NavTarget } from '../../nav.ts'

/** 入口直达记忆页：先写目标（旧目标先映射），再切面板。 */
export function openMemoryPage(ctx: Pick<HostContext, 'layout'>, nav: NavStore, target: NavTarget | LegacyNavTarget): void {
  nav.enter(target)
  ctx.layout.selectPanel(PANEL_ID)
}
