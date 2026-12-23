import { describe, expect, it } from 'vitest'
import { executeForget } from '../../src/tools/forget.ts'
import { MemoryStore } from '../../src/store.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import { record } from '../helpers/record.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'

function makeForgetDeps(store: MemoryStore) {
  const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
  const decisions = new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())
  return { store, snapshots, decisions, now: () => 1000 }
}

describe('executeForget（可一次遗忘多条）', () => {
  it('单条遗忘：先快照后软删', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_a', content: '要删的' }))
    const deps = makeForgetDeps(store)
    const result = await executeForget({ ids: ['mem_a'], reason: '用户要求' }, { workspacePath: '/proj' }, deps)
    expect(result.ok).toBe(true)
    expect(result.forgotten).toEqual(['mem_a'])
    expect((await store.get('mem_a'))!.status).toBe('deleted')
    const snaps = await deps.snapshots.list()
    expect(snaps).toHaveLength(1)
    expect(snaps[0].operation).toBe('pre-forget')
    expect(snaps[0].data[0].content).toBe('要删的')
    expect(snaps[0].data[0].status).toBe('active') // 快照存的是删除前的状态
    expect(result.snapshotId).toBe(snaps[0].id)
  })

  it('子 agent 存的待确认记录照旧：先快照后软删，快照里带着委派信息', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const delegation = { sessionId: 'sess-child', depth: 1, parentSessionId: 'sess-main' }
    await store.put(record({ id: 'mem_p', scope: 'workspace', workspacePath: '/proj', delegation }))
    const deps = makeForgetDeps(store)
    const result = await executeForget({ ids: ['mem_p'], reason: '子 agent 的观察不对' }, { workspacePath: '/proj' }, deps)
    expect(result.forgotten).toEqual(['mem_p'])
    expect((await store.get('mem_p', { workspacePath: '/proj' }))!.status).toBe('deleted')
    expect((await deps.snapshots.list())[0].data[0].delegation).toEqual(delegation)
  })

  it('批量遗忘：一个快照包含全部受影响记忆', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_a' }))
    await store.put(record({ id: 'mem_b' }))
    const deps = makeForgetDeps(store)
    const result = await executeForget({ ids: ['mem_a', 'mem_b'], reason: 'scan 清理' }, { workspacePath: '/proj' }, deps)
    expect(result.forgotten.sort()).toEqual(['mem_a', 'mem_b'])
    expect(await deps.snapshots.list()).toHaveLength(1)
    expect((await deps.snapshots.list())[0].memoryIds.sort()).toEqual(['mem_a', 'mem_b'])
  })

  it('部分命中：找不到/已删除的进 missing，找到的正常删', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_a' }))
    await store.put(record({ id: 'mem_gone', status: 'deleted' }))
    const deps = makeForgetDeps(store)
    const result = await executeForget({ ids: ['mem_a', 'mem_gone', 'mem_ghost'], reason: 'r' }, { workspacePath: '/proj' }, deps)
    expect(result.forgotten).toEqual(['mem_a'])
    expect(result.missing.sort()).toEqual(['mem_ghost', 'mem_gone'])
    expect(result.ok).toBe(true)
  })

  it('全部未命中：不写快照，ok=false', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const deps = makeForgetDeps(store)
    const result = await executeForget({ ids: ['mem_ghost'], reason: 'r' }, { workspacePath: '/proj' }, deps)
    expect(result.ok).toBe(false)
    expect(result.snapshotId).toBeNull()
    expect(await deps.snapshots.list()).toHaveLength(0)
  })

  it('遗忘后清理引用被删记忆的 pending-decisions 条目', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_a' }))
    const deps = makeForgetDeps(store)
    await deps.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '冲突' }, 1)
    await deps.decisions.upsert({ memoryIds: ['mem_x', 'mem_y'], summary: '无关' }, 2)
    await executeForget({ ids: ['mem_a'], reason: 'r' }, { workspacePath: '/proj' }, deps)
    expect((await deps.decisions.list()).map(e => e.summary)).toEqual(['无关'])
  })

  it('重复 id 只当一条处理：快照不重复存、计数不虚报', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_a' }))
    await store.put(record({ id: 'mem_b' }))
    const deps = makeForgetDeps(store)
    const result = await executeForget({ ids: ['mem_a', 'mem_a', 'mem_b'], reason: 'r' }, { workspacePath: '/proj' }, deps)
    expect(result.forgotten.sort()).toEqual(['mem_a', 'mem_b'])
    const snap = (await deps.snapshots.list())[0]
    expect(snap.memoryIds.sort()).toEqual(['mem_a', 'mem_b'])
    expect(snap.data).toHaveLength(2)
  })
})
