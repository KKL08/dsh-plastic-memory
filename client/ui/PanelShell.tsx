/**
 * 插槽根的外壳：提供网关与翻译函数（带上服务端给的项目名），套上 `.pm-root`（令牌在它上面定义），并随组件渲染一个 `<style>`——
 * 卸载即移除，不往 document.head 里留东西。每个插槽根各套一层；同时挂多个插槽时样式重复几份，内容相同、无副作用。
 * 主题色挂在根上（`data-pm-accent`）；传送到别处的弹层自己另起 `.pm-root`，也要带上它。
 */
import { useMemo, type ReactNode } from 'react'
import { GatewayProvider, type MemoryGateway } from '../gateway.ts'
import { TranslateProvider, type Translate } from '../i18n.tsx'
import { adviceCss } from './Advice.tsx'
import { buttonCss } from './Button.tsx'
import { chipCss } from './Chip.tsx'
import { conflictRulingCss } from './ConflictRuling.tsx'
import { contextBudgetBarCss } from './ContextBudgetBar.tsx'
import { emptyStateCss } from './EmptyState.tsx'
import { foldCss } from './fold.ts'
import { memoryCardCss } from './MemoryCard.tsx'
import { motionCss } from './motion.tsx'
import { segmentedCss } from './Segmented.tsx'
import { statusMarkerCss } from './StatusMarker.tsx'
import { themeCss } from './theme.ts'

/** 每个插槽根都带的公共样式；只属于某一个面板的样式不放这里，见 `styles.ts`。 */
export const PM_STYLES = {
  themeCss, buttonCss, chipCss, statusMarkerCss, memoryCardCss, adviceCss, conflictRulingCss, contextBudgetBarCss,
  emptyStateCss, motionCss, segmentedCss, foldCss,
}

export const PM_CSS = Object.values(PM_STYLES).join('')

export function PanelShell({ gateway, t, className, children, extraCss = '' }: {
  gateway: MemoryGateway
  t: Translate
  className?: string
  /** 某个插槽根自己的样式（如记忆页布局）。 */
  extraCss?: string
  children: ReactNode
}) {
  const projects = gateway.useProjectNames()
  const translate = useMemo<Translate>(() => Object.assign((...args: Parameters<Translate>) => t(...args), { projects }), [t, projects])
  return (
    <GatewayProvider value={gateway}>
      <TranslateProvider value={translate}>
        <div className={className === undefined ? 'pm-root' : `pm-root ${className}`} data-pm-accent={gateway.useConfig()?.accent}>
          <style data-plastic-memory="">{PM_CSS + extraCss}</style>
          {children}
        </div>
      </TranslateProvider>
    </GatewayProvider>
  )
}
