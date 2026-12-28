/** 界面要用的插件配置：形状和取值。配置段怎么读成这个形状由各宿主的壳决定。 */
import type { ACCENTS } from '../src/gui/contract.ts'

export const OVERFLOW_MODES = ['relax', 'strict'] as const
export const PROMOTE_TARGETS = ['plugin-global', 'agents-md'] as const

/** 记忆页、右侧栏等界面用到的配置项（配置段的子集，值已按 schema 带上默认值）。 */
export interface PluginConfig {
  snapshotTokenBudget: number
  snapshotOverflow: (typeof OVERFLOW_MODES)[number]
  governanceEnabled: boolean
  globalPromoteTarget: (typeof PROMOTE_TARGETS)[number]
  accent: (typeof ACCENTS)[number]
  /** 我加的类型和改过的预设（配置 customTypes），界面只用到显示名。 */
  customTypes: Readonly<Record<string, { label: string }>>
  /** 记忆查看的分组切换里出不出「时间线」（实验）；缺省按开。 */
  isTimelineEnabled?: boolean
}

/** 正整数文本 → 数字；不是正整数为 undefined。 */
export function parsePositiveInt(text: string): number | undefined {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const n = Number(trimmed)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}
