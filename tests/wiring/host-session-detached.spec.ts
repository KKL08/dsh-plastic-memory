import { expect, it } from 'vitest'
import { createCordisHostSession, type CordisHostSession } from '../../src/hosts/dsh/cordis-host-session.ts'
import { attributionBy } from '../helpers/attribution.ts'
import { fakeExec } from '../helpers/exec.ts'
import { hostSession } from '../helpers/host-session.ts'
import { readUserTurn } from '../helpers/session-log.ts'

// 适配器的方法会被单独取出来传给别处（只传一个方法，或摊进另一个对象），离开对象也要照常工作。

const child = hostSession('sess-child', { cwd: '/repo', delegationDepth: 1, parentSession: 'sess-main' })
const exec = fakeExec({ agent: { session: child, options: { provider: 'p', model: 'm' } } } as never)
const pruner = { name: 'pruner' }
const services: Record<string, unknown> = {
  llm: { stream() {}, listProviders() {}, listModels() {}, resolveModelInfo() {} },
  agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'default' }) },
  sessionProjections: { stateOf: (_s: object, key: string) => (key === 'turnBoundary' ? { openTurnStartSeq: 0, lastTurn: 3 } : { identity: { mode: 'continuable' } }) },
  sessionQuery: {
    readSession: readUserTurn, readTitle: async () => ({ title: '标题' }),
    listSessions: async () => [{ header: { id: 'sess-main', cwd: '/repo' }, live: true }],
    filterSessions: async () => [{ header: { id: 'sess-main', delegationDepth: 0 } }],
  },
  sessionPersistence: { list: async () => [{ header: { id: 'sess-main' }, sizeBytes: 12 }], stat: async (id: string) => (id === 'sess-main' ? {} : undefined) },
  workspaceRegistry: { archivedSessionIds: ['sess-old'] },
  toolResultPruner: pruner,
}
const boot = () => createCordisHostSession({ lookup: name => services[name], logger: { warn() {} }, attribution: attributionBy() })

/** 每个方法一组参数，和宿主服务都在时该得到的结果。 */
const CASES: { [K in keyof CordisHostSession]: [args: Parameters<CordisHostSession[K]>, expected: unknown] } = {
  contextOf: [[exec], expect.objectContaining({ workspacePath: '/repo', delegationDepth: 1 })],
  commandContextOf: [[exec], expect.objectContaining({ workspacePath: '/repo', delegationDepth: 1 })],
  saveContextOf: [[exec], expect.objectContaining({ delegation: expect.objectContaining({ rootSessionId: 'sess-main' }) })],
  sessionOf: [[exec], child],
  llmOf: [[exec], expect.objectContaining({ provider: 'p', model: 'm' })],
  defaultLlm: [[], expect.objectContaining({ model: 'default' })],
  llmForRoute: [[{ provider: 'p', model: 'picked' }], expect.objectContaining({ model: 'picked' })],
  modelCatalog: [[], services.llm],
  modeOf: [[child], 'continuable'],
  hasEarlierTurns: [[child], true],
  remember: [[{ id: 'sess-main' as never }], undefined],
  ownSessionIdOf: [[child], 'sess-child'],
  headerOf: [['sess-main'], expect.objectContaining({ id: 'sess-main' })],
  attributionAt: [[child, 1], expect.objectContaining({ projectKey: '/repo', isProvisional: false })],
  turnAttributionOf: [['sess-main'], undefined],
  endTurn: [[child], undefined],
  prewarm: [[child], expect.objectContaining({ projectKey: '/repo', isProvisional: true })],
  sessionTitleOf: [['sess-main'], '标题'],
  readSessionLog: [['sess-main'], expect.objectContaining({ inheritedEventCount: 0 })],
  listSessions: [[], [{ id: 'sess-main', cwd: '/repo', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: true }]],
  sessionLogSizes: [[], new Map([['sess-main', 12]])],
  isUnlistedSessionGone: [['sess-old'], true],
  archivedSessionIds: [[], new Set(['sess-old'])],
  toolResultPrunerOf: [[exec], pruner],
}

it.each(Object.entries(CASES))('%s 单独取出来调用，结果照常', async (name, [args, expected]) => {
  const detached = boot()[name as keyof CordisHostSession] as (...args: unknown[]) => unknown
  expect(await detached(...args)).toEqual(expected)
})

it('上面列全了适配器的方法', () => {
  expect(Object.keys(CASES).sort()).toEqual(Object.keys(boot()).sort())
})
