/**
 * 设置页顶部的状态卡（Health Banner）：一句结论 + 记忆数与上次体检时间 + 「打开记忆页 ›」。
 * 插件页是全局页面，结论按全部作用域汇总；数据来自视图文件（借一个会话读，没有会话时只写一句提示）。
 * 结论按优先级：配置文件关掉体检 → 有密钥 → 有 N 处等你决定 → 还没有记忆 → 还没体检过 → 上次体检没查全 → 状态良好。
 * 「打开记忆页 ›」落在「全部」的处理视图。这里不放「立即体检」：体检要选范围，设置页没有范围，入口只留记忆页标题行。
 */
import { isAwaitingDecision, type HealthView, type LibraryView, type PendingView } from '../../../../src/gui/contract.ts'
import { useGateway, type ViewState } from '../../../gateway.ts'
import { formatDay, formatNumber, useT, type Translate } from '../../../i18n.tsx'
import { ALL_SCOPE, type NavTarget } from '../../../nav.ts'
import { todoItems } from '../../../pending/items.ts'
import { HealthBanner } from '../../../ui/HealthBanner.tsx'
import { partialOf } from '../../../checkup/coverage.ts'
import type { MarkerKind } from '../../../ui/StatusMarker.tsx'

/** note：次文字下面另起一行的补充（有密钥时待决账本又没读全，写读不全那句）。 */
interface Status { marker?: MarkerKind; conclusion: string; detail?: string; note?: string }

export function summarize(
  views: { pending: PendingView; health: HealthView; library: LibraryView },
  governanceEnabled: boolean,
  now: number,
  t: Translate,
): Status {
  const count = views.library.layers.reduce((sum, group) => sum + group.items.length, 0)
  const scannedAt = views.health.layers.reduce<number | null>(
    (latest, s) => s.lastCheckupAt !== null && (latest === null || s.lastCheckupAt > latest) ? s.lastCheckupAt : latest, null)
  const countText = t(count === 1 ? 'settings.status.count.one' : 'settings.status.count', { n: formatNumber(count) })
  if (!governanceEnabled) return { conclusion: t('settings.governanceOff'), detail: countText }
  const detail = `${countText} · ${scannedAt === null ? t('settings.status.neverScanned') : t('settings.status.lastScan', { date: formatDay(scannedAt, now, t) })}`
  const items = todoItems(views.pending)
  if (items.some(item => item.kind === 'secret')) {
    return { marker: 'secret', conclusion: t('settings.status.secret'), detail, ...(views.pending.isIncomplete === true ? { note: t('settings.status.incomplete') } : {}) }
  }
  // 和待处理页签同一口径：建议关注一档不算
  const decisions = items.filter(isAwaitingDecision).length
  // 待决账本没读全：件数只是读到的，不报件数、不下「状态良好」类的结论；标记按读到的条目
  if (views.pending.isIncomplete === true) return { ...(decisions > 0 ? { marker: 'pending' as const } : {}), conclusion: t('settings.status.incomplete'), detail }
  if (decisions > 0) return { marker: 'pending', conclusion: t('settings.status.pending', { n: formatNumber(decisions) }), detail }
  if (count === 0) return { conclusion: t('settings.status.empty') }
  if (scannedAt === null) return { conclusion: t('settings.status.unscanned'), detail }
  // 有范围上次体检的内容检查没覆盖全、或有记忆却从没体检过：不说「状态良好」
  const partial = partialOf(views.health.layers)
  if (partial.scopes > 1) return { conclusion: t('settings.status.partial.scopes', { n: formatNumber(partial.scopes) }), detail }
  if (partial.scopes === 1) {
    const n = partial.unchecked
    return { conclusion: n > 0 ? t(n === 1 ? 'settings.status.partial.one' : 'settings.status.partial', { n: formatNumber(n) }) : t('settings.status.partial.bare'), detail }
  }
  return { marker: 'ok', conclusion: t('settings.status.ok'), detail }
}

function settled<V>(state: ViewState<V>): V | undefined {
  return state.status === 'ready' ? state.data : undefined
}

export function StatusCard({ governanceEnabled, onOpen, now = Date.now() }: {
  /** 配置文件里的 `governance.enabled`。 */
  governanceEnabled: boolean
  /** 经导航 store 直达记忆页。 */
  onOpen: (target: NavTarget) => void
  now?: number
}) {
  const t = useT()
  const gateway = useGateway()
  const session = gateway.useSession(undefined)
  const pending = settled(gateway.useView(session, 'pending'))
  const health = settled(gateway.useView(session, 'health'))
  const library = settled(gateway.useView(session, 'library'))
  const status: Status = session.kind === 'none'
    ? { conclusion: t('settings.status.noSession') }
    : pending !== undefined && health !== undefined && library !== undefined
      ? summarize({ pending, health, library }, governanceEnabled, now, t)
      : { conclusion: t('settings.status.loading') }
  return (
    <HealthBanner
      {...(status.marker !== undefined ? { marker: status.marker } : {})}
      conclusion={status.conclusion}
      {...(status.detail !== undefined ? { detail: status.note === undefined ? status.detail : <>{status.detail}<br />{status.note}</> } : {})}
      actions={<button type="button" className="pm-link pm-settings-link" onClick={() => { onOpen({ view: 'todo', scope: ALL_SCOPE }) }}>{t('settings.status.open')}</button>}
    />
  )
}
