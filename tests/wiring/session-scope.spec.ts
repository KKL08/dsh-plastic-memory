import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import type { CallContext } from '../../src/capabilities/call.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import { SnapshotCache, type SnapshotCacheDeps } from '../../src/runtime.ts'
import { MemoryStore, type QueryScope } from '../../src/store.ts'
import { forgetDefinition } from '../../src/tool-defs/forget.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { memoryBridgeCandidates } from '../../src/tools/memory-bridge.ts'
import { executePromote } from '../../src/tools/promote.ts'
import { executeSave } from '../../src/tools/save.ts'
import { executeSearch } from '../../src/tools/search.ts'
import { executeSnapshotTool } from '../../src/tools/snapshot.ts'
import { restoreDeleted } from '../../src/tools/undo.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { coreInputs } from '../helpers/core-inputs.ts'
import { fakeExec } from '../helpers/exec.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { makeTmpRoot, registerPluginCleanup } from '../helpers/plugin-host.ts'
import { setup } from '../helpers/plugin-setup.ts'
import { candidate, record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 「这场会话用不用全局记忆」从接线传到一批读和写回的地方：DSH 上恒为真；传下去的值不被中途换掉，后台清理不看它。

registerPluginCleanup()
afterEach(() => { vi.restoreAllMocks() })

const WS = '/proj'
const NOW = 1_700_000_000_000
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

/** 快照缓存拿到的依赖：缓存不对外给，从实例上读。 */
const depsOf = (cache: SnapshotCache) => (cache as unknown as { deps: SnapshotCacheDeps }).deps

describe('DSH 上恒为真', () => {
  it('插件接线后，调用上下文和快照缓存拿到的都是真', async () => {
    const assemble = vi.spyOn(SnapshotCache.prototype, 'assemble')
    const t = await setup()
    await t.assembleOnce()
    const deps = depsOf(assemble.mock.contexts[0] as SnapshotCache)
    expect(deps.usesGlobal).toBe(true)
    const host = deps.host as unknown as { contextOf(call: object): Promise<CallContext>; saveContextOf(call: object): Promise<CallContext> }
    const call = fakeExec({ agent: { session: t.session, options: {} } } as never)
    expect((await host.contextOf(call)).usesGlobal).toBe(true)
    expect((await host.saveContextOf(call)).usesGlobal).toBe(true)
  })

  it('核心装配把接线给的值原样交给快照缓存', async () => {
    const core = assembleCore({ ...coreInputs(await makeTmpRoot()), usesGlobal: false })
    expect(depsOf(core.snapshotCache).usesGlobal).toBe(false)
    for (const { run } of [...core.cleanups].reverse()) await run()
  })

  const SRC = fileURLToPath(new URL('../../src/', import.meta.url))
  const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts')).map(f => ({ file: f.replaceAll('\\', '/'), text: readFileSync(SRC + f, 'utf8') }))

  it('src/ 里没有把它设成假的地方', () => {
    expect(sources.some(s => s.text.includes('DSH_USES_GLOBAL = true'))).toBe(true)
    expect(sources.filter(s => /uses_?global\s*(?::|=|\?\?)\s*(?:false|!)/i.test(s.text)).map(s => s.file)).toEqual([])
  })

  it('会话的可见集合只在 visibleScope 里构造', () => {
    expect(sources.filter(s => s.text.includes("kind: 'visible'")).map(s => s.file).sort()).toEqual(['scope.ts', 'store.ts'])
  })
})

function world() {
  const store = new MemoryStore(new InMemoryTable(undefined, () => NOW), undefined, new InMemoryBatchKvTable())
  const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
  const decisions = new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())
  const visible: QueryScope[] = []
  for (const name of ['readRaw', 'queryScope'] as const) {
    const original = store[name].bind(store) as (...args: unknown[]) => unknown
    vi.spyOn(store, name).mockImplementation(((...args: unknown[]) => {
      const scope = name === 'readRaw' ? args[0] : (args[0] as { scope?: QueryScope }).scope
      if ((scope as QueryScope | undefined)?.kind === 'visible') visible.push(scope as QueryScope)
      return original(...args)
    }) as never)
  }
  const deps = { store, snapshots, decisions, registry, instructions: noInstructions, now: () => NOW }
  return { store, snapshots, decisions, visible, deps }
}
const own = (partial: Parameters<typeof record>[0]) => record({ scope: 'workspace', workspacePath: WS, createdAt: NOW - 1000, updatedAt: NOW - 1000, lastConfirmedAt: NOW - 1000, ...partial })
const contextOf = (usesGlobal: boolean) => ({ workspacePath: WS, usesGlobal, delegationDepth: 0, session: { id: 's1', lastSeq: 42, turnStartSeq: undefined } })

describe.each([true, false])('会话给的开关是 %s：各处的一批读都带着它', (usesGlobal) => {
  const expected = { kind: 'visible', workspacePath: WS, usesGlobal }
  const context = contextOf(usesGlobal)
  const host = { contextOf: async () => context, saveContextOf: async () => context, readSessionLog: async () => null }
  const reads: Record<string, (w: ReturnType<typeof world>) => Promise<unknown>> = {
    检索: w => executeSearch({ query: '部署' }, {}, { ...w.deps, host, searchSource: () => 'memory' }),
    '只查原话时取的记忆候选': w => memoryBridgeCandidates({ query: '部署' }, WS, w.deps, usesGlobal),
    '新建时判重': w => executeSave(candidate({ sourceMode: 'agent-inferred' }), {}, { ...w.deps, host }),
    '改不存在的记忆时找最接近的 id': w => executeSave({ ...candidate({ sourceMode: 'agent-inferred' }), action: 'update', change: 'correct', id: 'mem_typo' }, {}, { ...w.deps, host }),
    '挂不存在的关联时找最接近的 id': w => executeSave({ action: 'update', id: 'mem_own', sourceMode: 'agent-inferred', related: ['mem_typo'] } as never, {}, { ...w.deps, host }),
    '新建带不存在的关联时找最接近的 id': w => executeSave({ ...candidate({ sourceMode: 'agent-inferred' }), force: true, related: ['mem_typo'] }, {}, { ...w.deps, host }),
    '遗忘不存在的记忆时找最接近的 id': w => forgetDefinition({ ...w.deps, host }).execute({ ids: ['mem_typo'], reason: '不再适用' }, {}),
    '不给 id 的手动快照': w => executeSnapshotTool({ action: 'create' }, context, w.deps),
    '成组接受子 agent 的记忆': w => executeConfirm({ action: 'accept-subagent', memoryIds: ['mem_sub'] }, context, w.deps),
    '带入会话前的预读': async (w) => {
      const cache = new SnapshotCache({ store: w.store, registry, budget: 4000, now: () => NOW, usesGlobal })
      const session = {}
      cache.setWorkspacePath(session, WS)
      await cache.assemble(session)
    },
    '重算超限提醒': w => new SnapshotCache({ store: w.store, registry, budget: 4000, now: () => NOW, usesGlobal, overflowLedger: w.decisions }).resyncOverflow([WS]),
  }

  it.each(Object.keys(reads))('%s', async (name) => {
    const w = world()
    await w.store.create(own({ id: 'mem_own', content: '部署流程' }))
    await w.store.create(own({ id: 'mem_sub', name: '子会话记的', content: '部署前先跑测试', delegation: { sessionId: 'sub', parentSessionId: 's1', depth: 1 } }))
    await reads[name]!(w)
    expect(w.visible.length).toBeGreaterThan(0)
    for (const scope of w.visible) expect(scope).toEqual(expected)
  })
})

it('冻结时的维护和冻结后的疏化不看会话的开关：全局恒算在内，只有预读跟着它', async () => {
  const w = world()
  const maintain = vi.spyOn(w.store, 'maintain')
  const cache = new SnapshotCache({ ...w.deps, budget: 4000, usesGlobal: false, historyRetention: { cleanupOldVersions: true, keepAllDays: 14 } })
  const session = {}
  cache.setWorkspacePath(session, WS)
  await cache.assemble(session)
  await cache.thinningIdle()
  const cleanup = { kind: 'visible', workspacePath: WS, usesGlobal: true }
  expect(maintain.mock.calls).toEqual([[cleanup]])
  expect(w.visible).toEqual([{ ...cleanup, usesGlobal: false }, cleanup])
})

describe('写回和删除显式给存储目标，按记录自己的项目算', () => {
  // 会话在别的项目、带放行：目标跟着记录走
  const context = { workspacePath: '/other', usesGlobal: true }
  const allow = { allowCrossWorkspace: true }
  const target = { workspacePath: WS }
  const agentsMd = { append: async () => {} }

  it.each([
    ['确认还准确', 'updateIfLive', (w: ReturnType<typeof world>) => executeConfirm({ action: 'refresh', memoryId: 'mem_own', ...allow }, context, w.deps)],
    ['清掉候选标记', 'updateIfLive', (w: ReturnType<typeof world>) => executePromote({ confirmedIds: ['mem_own'], target: 'global', dismiss: true, ...allow }, context, { ...w.deps, agentsMd })],
    ['提升到全局', 'updateIfLive', (w: ReturnType<typeof world>) => executePromote({ confirmedIds: ['mem_own'], target: 'global', ...allow }, context, { ...w.deps, agentsMd })],
    ['写进指令文件', 'updateIfLive', (w: ReturnType<typeof world>) => executePromote({ confirmedIds: ['mem_own'], target: 'agents-md', ...allow }, context, { ...w.deps, agentsMd })],
  ] as const)('%s', async (_name, method, act) => {
    const w = world()
    await w.store.create(own({ id: 'mem_own', globalCandidate: true }))
    const spy = vi.spyOn(w.store, method)
    await act(w)
    expect(spy.mock.calls.map(c => c[2])).toEqual([target])
  })

  it('写指令文件出错：放回原记录也给同一个目标', async () => {
    const w = world()
    await w.store.create(own({ id: 'mem_own' }))
    const put = vi.spyOn(w.store, 'put')
    await executePromote({ confirmedIds: ['mem_own'], target: 'agents-md', ...allow }, context, { ...w.deps, agentsMd: { append: async () => { throw new Error('写不进') } } })
    expect(put.mock.calls.map(c => c[1])).toEqual([target])
  })

  it('遗忘：软删和含密钥的硬删', async () => {
    const w = world()
    await w.store.create(own({ id: 'mem_own' }))
    await w.store.create(own({ id: 'mem_secret', name: '密钥', content: `密钥 ${FAKE_SECRET.sk}` }))
    const soft = vi.spyOn(w.store, 'softDeleteUnlessSecret')
    const hard = vi.spyOn(w.store, 'hardDelete')
    await executeForget({ ids: ['mem_own', 'mem_secret'], reason: '不再适用', ...allow }, context, w.deps)
    expect(soft.mock.calls.map(c => c[1]?.at)).toEqual([target])
    expect(hard.mock.calls.map(c => c[1]?.at)).toEqual([target])
  })

  it('保存更新', async () => {
    const w = world()
    await w.store.create(own({ id: 'mem_own', content: '端口 3000' }))
    const put = vi.spyOn(w.store, 'put')
    const saved = await runSavePipeline({ ...candidate({ content: '端口 4000' }), action: 'update', change: 'correct', id: 'mem_own' }, { ...w.deps, workspacePath: WS, usesGlobal: true, session: { id: 's1', lastSeq: 42 } })
    expect(saved.kind).toBe('updated')
    expect(put.mock.calls.map(c => c[1])).toEqual([target])
  })

  it('按快照恢复：memory_snapshot 和最近删除两条路', async () => {
    const w = world()
    const ignores = { unignoreIfSame: async () => false }
    await w.store.create(own({ id: 'mem_own' }))
    const { snapshotId } = await executeForget({ ids: ['mem_own'], reason: '不再适用', ...allow }, context, w.deps)
    const restore = vi.spyOn(w.snapshots, 'restore')
    const put = vi.spyOn(w.store, 'put')
    expect(await executeSnapshotTool({ action: 'restore', snapshotId: snapshotId!, ...allow }, context, w.deps)).toMatchObject({ restored: ['mem_own'] })
    await executeForget({ ids: ['mem_own'], reason: '不再适用', ...allow }, context, w.deps)
    expect(await restoreDeleted({ memoryId: 'mem_own', ...allow }, context, { ...w.deps, ignores } as never)).toMatchObject({ kind: 'restored' })
    expect(restore.mock.calls.map(c => [c[3].target, c[3].session])).toEqual([['hint', context], ['hint', context]])
    expect(put.mock.calls.map(c => c[1])).toEqual([target, target])
  })

  it('没有快照覆盖的归档记忆恢复', async () => {
    const w = world()
    await w.store.create(own({ id: 'mem_own' }))
    await w.store.softDelete(own({ id: 'mem_own' }), { now: NOW })
    const restoreArchived = vi.spyOn(w.store, 'restoreArchived')
    expect(await restoreDeleted({ memoryId: 'mem_own', ...allow }, context, w.deps as never)).toMatchObject({ kind: 'restored' })
    expect(restoreArchived.mock.calls.map(c => c[1]?.at)).toEqual([target])
  })
})
