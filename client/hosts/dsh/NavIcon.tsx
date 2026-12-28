/**
 * 左栏「记忆」图标（sidebar.panellist）：图标本身 + 待处理圆点。宿主没有给面板图标的徽标 API，
 * 插槽只给 `{size, active}` 和根作用域标准 props，所以图标自己借会话读待处理视图、自己画圆点。
 * 视图的 dot 服务端已按「建议关注一档不亮点、密钥红三角盖过琥珀点」算好，裁决 / 忽略后视图重写，点跟着撤；它不算 extraItems 里的切换卡，在这里合上：有卡就至少亮琥珀点。
 * 无障碍名称由侧栏按注册时的 label 渲染、只在注册或切语言时重算，带不上状态；状态文字由记忆页 tab 计数、侧栏和状态卡兜底。
 */
import { extraPendingItems } from '../../../src/gui/contract.ts'
import { useGateway } from '../../gateway.ts'
import { MemoryIcon, type IconMarker } from '../../MemoryIcon.tsx'

/** 图标直接挂在宿主导航里，没有插槽根，用不了 `--pm-*`：标记颜色取宿主的警示色。 */
const MARKER_COLOR: Record<IconMarker, string> = {
  pending: 'var(--dsw-alias-state-warn-primary, #F59E0B)',
  secret: 'var(--dsw-alias-state-error-primary, #EF4444)',
}

export function NavIcon({ size }: { size: number; active: boolean }) {
  const gateway = useGateway()
  // 待处理视图覆盖全部层，借哪个会话都一样
  const pending = gateway.useView(gateway.useSession(undefined), 'pending')
  const dot = pending.status === 'ready' ? pending.data.dot : 'none'
  const hasExtra = pending.status === 'ready' && extraPendingItems(pending.data).length > 0
  const marker: IconMarker | undefined = dot === 'red' ? 'secret' : dot === 'amber' || hasExtra ? 'pending' : undefined
  return <MemoryIcon size={size} marker={marker && { kind: marker, color: MARKER_COLOR[marker] }} />
}
