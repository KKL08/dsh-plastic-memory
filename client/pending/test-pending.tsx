import { expect } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import type { HealthView, MemoryCard, PendingItem, PendingView, Suggestion } from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { type PluginConfig } from '../gateway.ts'
import { ALL_SCOPE, createNavStore, type NavStore } from '../nav.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { healthLayer, healthView, pendingView } from '../test-views.ts'
import { PendingTab } from './PendingTab.tsx'

// 待处理 tab：给定一份待处理视图，断言每类卡渲染出什么、点按钮向网关发了什么命令。

const SESSION = { kind: 'ready', sessionId: 's1', cwd: '/w/app' } as const
const config: PluginConfig = { snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governanceEnabled: true, globalPromoteTarget: 'plugin-global', accent: 'ella', customTypes: {} }

const A = memory({ id: 'a', name: 'postgres-in-tests', content: '测试用真实 Postgres。', sourceMode: 'user-explicit' })
const B = memory({ id: 'b', name: 'mock-db-in-tests', content: '测试里 mock 数据库就行。', sourceMode: 'agent-inferred' })
const horizontal: Extract<PendingItem, { kind: 'conflict-horizontal' }> = { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'd-h', firstSeenAt: 1, summary: '测试里怎么准备数据库，两条记忆互相矛盾', left: A, right: B, preferredId: 'a' }
const vertical: Extract<PendingItem, { kind: 'conflict-vertical' }> = { kind: 'conflict-vertical', level: 'your-call', decisionId: 'd-v', firstSeenAt: 2, summary: '包管理器和基线矛盾', memory: memory({ id: 'v', content: '用 npm。' }), baselineRef: 'AGENTS.md：用 pnpm' }
const promote: Extract<PendingItem, { kind: 'promote-candidate' }> = { kind: 'promote-candidate', level: 'your-call', decisionId: 'd-p', firstSeenAt: 3, memory: memory({ id: 'p', content: '所有项目都用 vitest。' }) }
const secret: Extract<PendingItem, { kind: 'secret' }> = { kind: 'secret', level: 'must-fix', memory: memory({ id: 's', content: '部署 token [已隐藏]', filePath: '/m/app/deploy.md' }) }
const overflow: Extract<PendingItem, { kind: 'overflow' }> = { kind: 'overflow', level: 'your-call', decisionId: 'd-o', firstSeenAt: 4, mode: 'relax', tier: 1, workspacePath: '/w/app' }
const unreadable: PendingItem = {
  kind: 'unreadable-file', level: 'your-call', layer: { kind: 'workspace', workspacePath: '/w/app' }, filePath: '/m/app/broken.md', relativePath: 'app/broken.md',
  error: 'YAMLException: unexpected end of the stream within a flow collection (2:8)',
}

const tidy: Extract<PendingItem, { kind: 'advice' }> = { kind: 'advice', level: 'advice', type: 'bloat', memories: [memory({ id: 't1', name: '很长的一条', digest: 'sha1:t1', filePath: '/m/app/t1.md' })] }

const view = (...items: PendingItem[]): PendingView => pendingView({ dot: 'amber', items, typeLabels: { preference: '行为偏好' } })
const scannedHealth = (at: number | null): HealthView => healthView({ layers: [healthLayer({ totalMemories: 1, score: 1, lastCheckupAt: at })] })

function setup(items: PendingItem[], init: FakeGatewayInit = {}, nav: NavStore = createNavStore()) {
  const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(...items), health: scannedHealth(NOW) }, ...init })
  const utils = renderInShell(<PendingTab nav={nav} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} />, gateway)
  const commands = () => gateway.executed.map(e => e.command)
  return { ...utils, gateway, commands }
}

/** 横向冲突：从「其他处理」的「直接处理」里选一项，再原位确认。 */
const CONFIRM_OF = { '保留 A': '保留 A', '保留 B': '保留 B', '都保留，不算冲突': '都保留，不算冲突', '记成例外': '记成例外' } as const
function ruleConflict(label: keyof typeof CONFIRM_OF, title: string = horizontal.summary) {
  pickDirect(label, cardOfTitle(title))
  fireEvent.click(within(document.querySelector('.pm-soft-confirm') as HTMLElement).getByRole('button', { name: CONFIRM_OF[label] }))
}

/** 垂直冲突：从「其他处理」的「直接处理」里选一项，再原位确认。 */
const VERTICAL_CONFIRM_OF = { '以文件为准，删除这条': '删除这条', '都保留，不算冲突': '都保留，不算冲突', '记成例外': '记成例外' } as const
function ruleVertical(label: keyof typeof VERTICAL_CONFIRM_OF, title: string = vertical.summary) {
  pickDirect(label, cardOfTitle(title))
  fireEvent.click(within(document.querySelector('.pm-soft-confirm') as HTMLElement).getByRole('button', { name: VERTICAL_CONFIRM_OF[label] }))
}

/** 标题是 title 的那张卡（同页有几张卡时用它圈定按钮）。 */
const cardOfTitle = (title: string) => screen.getByRole('heading', { level: 3, name: title }).closest('article') as HTMLElement
/** 标题是 title 的那张卡所在的行（卡片外框）。 */
const rowOfTitle = (title: string) => screen.getByRole('heading', { level: 3, name: title }).closest('.pm-pending-row') as HTMLElement
/** 卡底一行（「其他处理」「按建议处理」等）的按钮名。 */
const rowLabels = (el: HTMLElement) => [...el.querySelectorAll('.pm-unified-actions > button')].map(b => b.textContent)
/** 冲突卡成员读不到：没有按钮行，建议块的位置只写一句原因；除了打开读得到那条的文件和右上角的「暂不处理」，卡上没有可点的。 */
function expectReasonOnly(el: HTMLElement, hint: string) {
  expect(el.querySelector('.pm-unified-actions')).toBeNull()
  expect(el.querySelector('.pm-suggestion, .pm-suggestion-none')).toBeNull()
  expect(within(el).getByText(hint).closest('.pm-advice')).not.toBeNull()
  for (const b of el.querySelectorAll('button')) {
    if (b.classList.contains('pm-dismiss')) expect(b).toHaveAttribute('aria-label', '暂不处理')
    else expect(b).toHaveClass('pm-open-file')
  }
}
/** 点开卡上的「其他处理」。 */
function openOther(scope: HTMLElement = document.body) {
  fireEvent.click(within(scope).getByRole('button', { name: '其他处理' }))
}
/** 「其他处理」里「直接处理」那一排。 */
const directGroup = () => screen.getByRole('group', { name: '直接处理' })
/** 「直接处理」那一排的按钮名。 */
const directLabels = () => within(directGroup()).getAllByRole('button').map(b => b.textContent)
/** 点「其他处理」，再点「直接处理」里的一项。 */
function pickDirect(label: string, scope: HTMLElement = document.body) {
  openOther(scope)
  fireEvent.click(within(within(scope).getByRole('group', { name: '直接处理' })).getByRole('button', { name: label }))
}
/** 点 scope 里叫 name 的按钮，等它引起的更新落定。 */
const click = async (name: string | RegExp, scope: HTMLElement = document.body) => { await act(async () => { fireEvent.click(within(scope).getByRole('button', { name })) }) }

// —— 每种卡各一条，记忆都带版本：测排法和「其他处理」面板用 ——

const DAY = 86_400_000
/** 卡上的「更新于」：两栏信息行的第二行写它。 */
const UPDATED = new Date(2026, 8, 12).getTime()
const LAYER = { kind: 'workspace', workspacePath: '/w/app' } as const
/** 有版本（digest）的项目记忆，能交给模型。 */
const mem = (id: string, overrides: Partial<MemoryCard> = {}) =>
  memory({ id, name: `记忆 ${id}`, content: `${id} 的内容。`, filePath: `/m/app/${id}.md`, digest: `sha1:${id}`, updatedAt: UPDATED, ...overrides })
/** 建议关注的一条。 */
const advice = (type: Extract<PendingItem, { kind: 'advice' }>['type'], memories: MemoryCard[], extra: Partial<Extract<PendingItem, { kind: 'advice' }>> = {}): PendingItem =>
  ({ kind: 'advice', level: 'advice', type, memories, ...extra })

const keepA: Suggestion = { id: 'sg_1', action: 'keep-a', reason: 'A 是你明确说过的。', isSourced: false, ops: [{ kind: 'keep', memoryId: 'a' }, { kind: 'forget', memoryId: 'b' }] }
const conflict = (extra: Partial<Extract<PendingItem, { kind: 'conflict-horizontal' }>> = {}): PendingItem => ({
  ...horizontal, left: mem('a', { name: 'postgres-in-tests' }), right: mem('b', { name: 'mock-db-in-tests' }), ...extra,
})
/** 和指令文件矛盾：记忆带版本、有「删除」建议（vertical 没有）。 */
const verticalOf = (extra: Partial<Extract<PendingItem, { kind: 'conflict-vertical' }>> = {}): PendingItem => ({
  kind: 'conflict-vertical', level: 'your-call', decisionId: 'd-v', firstSeenAt: 2, summary: '包管理器和指令文件矛盾', memory: mem('v', { content: '用 npm。' }),
  baselineRef: 'AGENTS.md：用 pnpm 装依赖', suggestion: { id: 'sg_v', action: 'delete', reason: '指令文件是团队约定。', isSourced: false, ops: [{ kind: 'forget', memoryId: 'v' }] },
  ...extra,
})
const OLD = mem('old', { name: 'port-8100', content: '服务监听 8100。', createdAt: NOW - 9 * DAY })
const NEW = mem('new', { name: 'port-8200', content: '服务监听 8200。', createdAt: NOW - DAY })
const missed: PendingItem = { kind: 'missed-change', level: 'advice', decisionId: 'd-m', firstSeenAt: 3, summary: '端口从 8100 改成了 8200', left: OLD, right: NEW, current: 'new' }
const held: PendingItem = {
  kind: 'important-pending', level: 'your-call', decisionId: 'd-i', firstSeenAt: 1, summary: '端口从 8100 改成了 8200', left: OLD, right: NEW,
  scopes: [LAYER], fromKind: 'conflict', cause: 'important', verdicts: ['adopt', 'keep-left', 'keep-right', 'keep-both', 'dismiss', 'not-conflict', 'as-versions'],
  proposal: { change: 'state-change', newerId: 'new', reason: '后一条是改端口之后记的', excerpts: [] },
}
const crossDup: PendingItem = {
  kind: 'cross-duplicate', level: 'your-call', decisionId: 'd-x', firstSeenAt: 4, summary: '两个项目都写了用 vitest',
  memories: [mem('x1', { workspacePath: '/w/app' }), mem('x2', { workspacePath: '/w/web', filePath: '/m/web/x2.md' })], promoteId: 'x1',
}
/** 适合所有项目：记忆带版本（promote 没有）。 */
const promotable: PendingItem = { kind: 'promote-candidate', level: 'your-call', decisionId: 'd-p', firstSeenAt: 5, memory: mem('p') }
const pair = advice('redundancy', [mem('r1'), mem('r2')], { reason: '「记忆 r1」和「记忆 r2」都写了测试数据库' })
const baselineDup = advice('redundancy', [mem('rb')], { reason: '指令文件里写过同样的话', baseline: { file: 'AGENTS.md', text: '用 pnpm 装依赖', path: '/w/app/AGENTS.md' } })
const expired = advice('expired', [mem('e1', { validTo: new Date(2026, 8, 30).getTime() })])
const stale = advice('stale', [mem('s1', { lastConfirmedAt: new Date(2026, 5, 1).getTime() })])
const bloat = advice('bloat', [mem('b1', { content: 'x'.repeat(2400) })])
const unclear = advice('unclear', [mem('u1')], { reason: '没写清「那个超时」指什么' })
const toGlobal = advice('misplaced', [mem('mg')], { reason: '「记忆 mg」对所有项目都适用' })
const toProject = advice('misplaced', [mem('mp', { scope: 'global', workspacePath: undefined, filePath: '/m/global/mp.md' })], { reason: '只和 app 项目有关' })
/** 会话拿得到模型：能交给模型的按钮都可用。 */
const MODEL = { model: 'deepseek-v4-flash' }

export { SESSION, config, A, B, horizontal, vertical, promote, secret, overflow, unreadable, tidy, view, scannedHealth, setup, CONFIRM_OF, ruleConflict, rowLabels, expectReasonOnly, cardOfTitle, rowOfTitle, click, openOther, directGroup, directLabels, pickDirect, VERTICAL_CONFIRM_OF, ruleVertical }
export {
  UPDATED, LAYER, mem, advice, keepA, conflict, verticalOf, OLD, NEW, missed, held, crossDup, promotable, pair, baselineDup, expired, stale, bloat,
  unclear, toGlobal, toProject, MODEL,
}
