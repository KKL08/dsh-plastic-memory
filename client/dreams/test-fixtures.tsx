// 记忆梦境视图组件测试的夹具：体检视图、运行报告、稿，以及接上真报告取数的渲染入口。
import { GUI_VIEW_VERSION, RETENTION_MS, type CheckupView, type DreamsOverview, type DreamsRunReport, type MemoryCommand, type MemoryCommandResult, type Scope, type ScopeDreams } from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { createNavStore, type NavStore, type PageScope } from '../nav.ts'
import { render } from '@testing-library/react'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { NOW } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { useRunNowState } from './DreamsControls.tsx'
import { DreamsTab } from './DreamsTab.tsx'
import { useDreamsReport } from './report.ts'
import { useGateway, type BorrowedSession, type ViewState } from '../gateway.ts'

export { NOW }
export const APP: Scope = { kind: 'workspace', workspacePath: '/w/app' }
export const BLOG: Scope = { kind: 'workspace', workspacePath: '/w/blog' }
export const GLOBAL: Scope = { kind: 'global' }

export const overview = (o: Partial<DreamsOverview> = {}): DreamsOverview => ({
  isComplete: true, defaultEnabled: true, defaultSessionReview: false, weekTokens: 48_000, weekCap: 2_000_000, ...o,
})

const scopeRow = (scope: Scope, dreams: ScopeDreams | undefined): CheckupView['scopes'][number] => ({
  scope, isCheckable: true, frequency: 'manual', isOwn: false, lastCheckupAt: null, nextCheckupAt: null, isDue: false,
  isInProgress: false, failure: null, modelUnavailable: null, lastResult: null, ...(dreams !== undefined ? { dreams } : {}),
})

/** 一个范围的梦境：缺省开着、跟随、没跑过；项目带补记（跟随、关）。 */
export const scopeDreams = (scope: Scope, o: Partial<ScopeDreams> = {}): ScopeDreams => ({
  enabled: true, isOwn: false, run: { state: 'never' },
  ...(scope.kind === 'workspace' ? { sessionReview: { enabled: false, isOwn: false, isEffective: false } } : {}),
  ...o,
})

/** 体检视图：dreams 为 null 时不写顶层 dreams（旧进程写的）；scopes 按键给每个范围的梦境，缺省用 scopeDreams。 */
export function checkups({ dreams = overview(), scopes = {}, governanceEnabled = true }: {
  dreams?: DreamsOverview | null
  scopes?: Partial<Record<'global' | '/w/app' | '/w/blog', ScopeDreams | null>>
  governanceEnabled?: boolean
} = {}): CheckupView {
  const row = (scope: Scope) => {
    const key = scope.kind === 'global' ? 'global' : scope.workspacePath as '/w/app' | '/w/blog'
    const own = scopes[key]
    return scopeRow(scope, dreams === null || !dreams.isComplete ? undefined : own === null ? undefined : own ?? scopeDreams(scope))
  }
  return {
    version: GUI_VIEW_VERSION, governanceEnabled, defaultFrequency: 'manual', allResult: null, model: null,
    ...(dreams !== null ? { dreams } : {}), scopes: [row(GLOBAL), row(APP), row(BLOG)],
  }
}

export const run = (o: Partial<DreamsRunReport> = {}): DreamsRunReport => ({
  entryId: 'pd_run1', scope: APP, at: NOW - 3_600_000, state: 'finished', names: {}, changes: [], results: [], indexOps: 0, ...o,
})

export type ReviewItem = NonNullable<DreamsRunReport['review']>['items'][number]

/** 交给用户的稿（原话、新建）。 */
export const draftItem = (o: Partial<ReviewItem> = {}): ReviewItem => ({
  id: 'i1', sessionId: 's1', kind: 'stated', action: 'handed',
  draft: { type: 'preference', name: '提交信息用英文', summary: '提交信息一律用英文', content: '用户要求提交信息一律用英文写。', adopt: { kind: 'create' } },
  draftState: 'open', isAdoptable: true,
  excerpts: [{ sessionId: 's1', seq: 12, speaker: 'user', text: '以后 commit 都用英文' }],
  ...o,
})

export const reviewOf = (items: ReviewItem[], o: Partial<NonNullable<DreamsRunReport['review']>> = {}): NonNullable<DreamsRunReport['review']> => ({
  sessions: [{ sessionId: 's1', title: '重构 runner', state: 'reviewed', throughSeq: 214 }], items, ...o,
})

export type Proposal = NonNullable<DreamsRunReport['drill']>['proposals'][number]

/** 梦境推断出、交给用户的补充（补内容，能采纳）。 */
export const proposal = (o: Partial<Proposal> = {}): Proposal => ({
  memoryId: 'm1', kind: 'refine', content: '用 pnpm，锁文件要提交。', reason: '对话里说过锁文件要进仓库。', excerpts: [],
  id: 'pd_run1:drill:1', state: 'open', original: '用 pnpm。', isAdoptable: true, ...o,
})

/** 一次运行的补充部分：缺省什么都没有。 */
export const drillOf = (o: Partial<NonNullable<DreamsRunReport['drill']>> = {}): NonNullable<DreamsRunReport['drill']> => ({
  drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [], proposals: [], ...o,
})

/** 报告命令的回复：runs 给 ready（带保留期 retentionMs，缺省 14 天）；'unreadable' 给账本读不出；'failed' 给命令失败。 */
export const reportResult = (runs: DreamsRunReport[] | 'unreadable' | 'failed', isComplete = true, retentionMs = RETENTION_MS): MemoryCommandResult =>
  runs === 'failed' ? { ok: false, code: 'failed', detail: '记忆梦境还没准备好' }
    : runs === 'unreadable' ? { ok: true, cmd: 'dreams-report', dreamsReport: { status: 'unreadable' } }
      : { ok: true, cmd: 'dreams-report', dreamsReport: { status: 'ready', isComplete, runs, retentionMs } }

function Harness({ scope, session, nav, view, isGovernanceEnabled, refreshKey }: {
  scope: PageScope
  session: BorrowedSession
  nav: NavStore
  view: CheckupView | undefined
  isGovernanceEnabled: boolean
  refreshKey: string
}) {
  const report = useDreamsReport(session, scope, refreshKey)
  // 立即运行的状态同记忆页，放在视图外面
  const runNow = useRunNowState(session)
  // 视图同记忆页由外面读好传下去：体检视图用这里给的那份（没给时取网关里的状态），待处理取网关里的
  const gateway = useGateway()
  const gatewayCheckups = gateway.useView(session, 'checkups')
  const pendingState = gateway.useView(session, 'pending')
  const checkupsState: ViewState<CheckupView> = view === undefined ? gatewayCheckups : { status: 'ready', data: view }
  return <DreamsTab scope={scope} session={session} nav={nav} checkupsState={checkupsState} pendingState={pendingState} isGovernanceEnabled={isGovernanceEnabled} report={report} runNow={runNow} seen={{ checkups: [] }} now={NOW} />
}

/**
 * 渲染记忆梦境视图：report 是报告命令的回复（缺省空记录），respond 处理其余命令（缺省成功）。
 * rerender(view) 换一份体检视图并触发重取（等同视图重写）；setSession 换借来的会话（不重取）；nav 是视图里跳转用的导航。
 */
export function renderDreams({ scope = APP, view = checkups(), report = reportResult([]), respond, init = {}, locale = 'zh' }: {
  scope?: PageScope
  /** 界面语言，缺省中文。 */
  locale?: 'zh' | 'en'
  view?: CheckupView | undefined
  report?: MemoryCommandResult | ((command: Extract<MemoryCommand, { cmd: 'dreams-report' }>) => MemoryCommandResult | Promise<MemoryCommandResult>)
  respond?: (command: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult> | undefined
  init?: FakeGatewayInit
} = {}) {
  const gateway = createFakeGateway({
    currentWorkspace: '/w/app',
    ...init,
    respond: (command) => {
      if (command.cmd === 'dreams-report') return typeof report === 'function' ? report(command) : report
      return respond?.(command) ?? { ok: true, cmd: command.cmd }
    },
  })
  let session: BorrowedSession = { kind: 'ready', sessionId: 'fake-session', cwd: '/w/app' }
  let shown: CheckupView | undefined = view
  let refresh = 0
  const nav = createNavStore()
  const t = createTranslator(locale === 'en' ? en : zh)
  const element = (v: CheckupView | undefined) => (
    <PanelShell gateway={gateway} t={t}>
      <Harness scope={scope} session={session} nav={nav} view={v} isGovernanceEnabled={v?.governanceEnabled !== false} refreshKey={String(refresh)} />
    </PanelShell>
  )
  const rendered = render(element(view))
  return {
    ...rendered,
    gateway,
    nav,
    rerender: (v: CheckupView | undefined) => { refresh++; shown = v; rendered.rerender(element(v)) },
    setSession: (s: BorrowedSession) => { session = s; rendered.rerender(element(shown)) },
    commands: () => gateway.executed.map(e => e.command),
  }
}
