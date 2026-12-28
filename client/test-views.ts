// 全部记忆、待处理、健康、体检四种视图的样板：只填契约要求的必填字段，内容（条目、层、计数）由用例覆盖。
// 这四种视图加必填字段时改这里。
import {
  GUI_VIEW_VERSION, RETENTION_MS, type CheckupView, type HealthView, type LibraryView, type PendingView, type ProjectSwitchItem,
} from '../src/gui/contract.ts'

/** 全部记忆视图：缺省一层也没有。 */
export const libraryView = (overrides: Partial<LibraryView> = {}): LibraryView => ({
  version: GUI_VIEW_VERSION, memoryRoot: '/m', directoryIssues: [], layers: [], ...overrides,
})

/** 待处理视图：缺省没有条目，圆点不亮。 */
export const pendingView = (overrides: Partial<PendingView> = {}): PendingView => ({
  version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', items: [], typeLabels: {}, ...overrides,
})

/** 工作区的切换卡（待处理视图的 extraItems 里）：缺省是 app 工作区现在用着 3 条记忆，它的文件夹以前留下过一份 12 条的。 */
export const projectSwitch = (overrides: Partial<ProjectSwitchItem> = {}): ProjectSwitchItem => ({
  kind: 'project-switch', level: 'your-call', workspaceId: 'ws-app', title: 'app', projectKey: '/w/app', memoryCount: 3, isShared: false,
  candidates: [{ projectKey: '/w/app#0c1d2e3f', memoryCount: 12, updatedAt: new Date(2026, 9, 3).getTime(), latestNames: ['发布流程', '接口超时'] }],
  ...overrides,
})

type HealthLayer = HealthView['layers'][number]
type CheckupScope = CheckupView['scopes'][number]

/** 健康视图：缺省治理开着、一层也没有。 */
export const healthView = (overrides: Partial<HealthView> = {}): HealthView => ({
  version: GUI_VIEW_VERSION, governanceEnabled: true, layers: [], ...overrides,
})

/** 健康视图的一层：缺省是全局记忆，一条、满分、没有问题、没体检过。 */
export const healthLayer = (overrides: Partial<HealthLayer> = {}): HealthLayer => ({
  layer: { kind: 'global' }, totalMemories: 1, score: 100, tier: 'green', gate: { secret: false }, issues: [], lastCheckupAt: null, ignored: [],
  deductions: { rule: { points: 0, types: [] }, content: { points: 0, types: [] }, freshness: { points: 0, types: [] } },
  ...overrides,
})

/** 体检视图：缺省治理开着、手动体检、一个范围也没有。 */
export const checkupView = (overrides: Partial<CheckupView> = {}): CheckupView => ({
  version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: 'manual', allResult: null, model: null, scopes: [], ...overrides,
})

/** 体检视图的一个范围：缺省是全局记忆，能体检、仅手动、没体检过也没在跑。 */
export const checkupScope = (overrides: Partial<CheckupScope> = {}): CheckupScope => ({
  scope: { kind: 'global' }, isCheckable: true, frequency: 'manual', isOwn: false, lastCheckupAt: null, nextCheckupAt: null, isDue: false,
  isInProgress: false, failure: null, modelUnavailable: null, lastResult: null, ...overrides,
})
