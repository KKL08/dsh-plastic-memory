import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executePromote } from '../../src/tools/promote.ts'
import { createAgentsMdWriter } from '../../src/storage/agents-md.ts'
import { MemoryStore } from '../../src/store.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemorySnapshot } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record as baseRecord } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 本文件默认造一条 workspace 层、待提升的 preference（agent-inferred，globalCandidate）。
const record = (partial: Partial<MemoryRecord> = {}) => baseRecord({
  type: 'preference', scope: 'workspace', workspacePath: '/proj',
  source: { sessionId: 's', eventRange: [0, 1], sourceMode: 'agent-inferred' },
  createdAt: 0, updatedAt: 0, lastConfirmedAt: 0, confidence: 0.5, globalCandidate: true, ...partial,
})

function fakeAgentsMd() {
  const lines: string[] = []
  return { writer: { append: async (l: string) => { lines.push(l) } }, lines }
}

function makeSnapshots() {
  return new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
}

describe('executePromote', () => {
  it('target=global：scope 改 global、workspacePath 清空、globalCandidate 清除', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_x' }))
    const { writer } = fakeAgentsMd()
    const r = await executePromote({ confirmedIds: ['mem_x'], target: 'global' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots: makeSnapshots() })
    expect(r.promoted).toEqual([{ id: 'mem_x', target: 'global' }])
    const after = (await store.get('mem_x'))!
    expect(after.scope).toBe('global')
    expect(after.workspacePath).toBeUndefined()
    expect(after.globalCandidate).toBeUndefined()
  })

  it('target=global：提升后记录不留 undefined 键（无损 JSON 不变式）', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_x' }))
    const { writer } = fakeAgentsMd()
    await executePromote({ confirmedIds: ['mem_x'], target: 'global' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots: makeSnapshots() })
    const keys = Object.keys((await store.get('mem_x'))!)
    expect(keys).not.toContain('workspacePath')
    expect(keys).not.toContain('globalCandidate')
  })

  it('target=agents-md：写入 AGENTS.md + 原记忆软删', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_y', name: '偏好', content: '用 pnpm' }))
    const { writer, lines } = fakeAgentsMd()
    const r = await executePromote({ confirmedIds: ['mem_y'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots: makeSnapshots() })
    expect(r.promoted).toEqual([{ id: 'mem_y', target: 'agents-md' }])
    expect(lines).toEqual(['偏好 — 用 pnpm'])
    expect((await store.get('mem_y'))!.status).toBe('deleted')
  })

  it('快照先行：两种 target 提升前都对目标整批拍 pre-promote 快照，data 含原记录', async () => {
    for (const target of ['global', 'agents-md'] as const) {
      const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
      await store.put(record({ id: 'mem_s', name: '偏好', content: '用 pnpm' }))
      const snapshots = makeSnapshots()
      const r = await executePromote({ confirmedIds: ['mem_s'], target }, { workspacePath: '/proj' }, { store, agentsMd: fakeAgentsMd().writer, snapshots })
      const list = await snapshots.list()
      expect(list).toHaveLength(1)
      expect(list[0].operation).toBe('pre-promote')
      expect(list[0].memoryIds).toEqual(['mem_s'])
      // 快照存的是改动前的原记录：workspace scope、含 content
      expect(list[0].data[0].scope).toBe('workspace')
      expect(list[0].data[0].content).toBe('用 pnpm')
      expect(r.message).toContain(list[0].id) // 成功话术里带快照 id
      expect(r.message).toContain('可用 memory_snapshot 恢复（工具列表里没有它时先调 memory_load_tools）')
    }
  })

  it('无可提升记录时不拍快照', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const snapshots = makeSnapshots()
    await executePromote({ confirmedIds: ['mem_ghost'], target: 'global' }, { workspacePath: '/proj' }, { store, agentsMd: fakeAgentsMd().writer, snapshots })
    expect(await snapshots.list()).toHaveLength(0)
  })

  // AGENTS.md 原文注入所有项目的会话、不归插件管：含密钥的记忆写进去就是明文外泄，原记忆进回收站后留下的只剩这份明文
  it('target=agents-md 但没有指令文件写入器：不拍快照，记忆原样留着，每条只计一次 skipped 并说明原因', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const records = [record({ id: 'mem_a' }), record({ id: 'mem_sec', content: `密钥 ${FAKE_SECRET}` })]
    for (const r of records) await store.put(r)
    const before = await Promise.all(records.map(r => store.get(r.id)))
    const snapshots = makeSnapshots()
    const r = await executePromote({ confirmedIds: ['mem_a', 'mem_sec', 'mem_ghost'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, snapshots })
    expect(r).toMatchObject({ promoted: [], snapshotId: null })
    expect([...r.skipped].sort()).toEqual(['mem_a', 'mem_ghost', 'mem_sec'])
    expect(r.message).toContain('没有指令文件可写')
    expect(await snapshots.list()).toEqual([])
    expect(await Promise.all(records.map(r => store.get(r.id)))).toEqual(before)

    // 不想提升和写去哪无关，照常清标记
    expect(await executePromote({ confirmedIds: ['mem_a'], target: 'agents-md', dismiss: true }, { workspacePath: '/proj' }, { store, snapshots })).toMatchObject({ dismissed: ['mem_a'], skipped: [] })
  })

  it('target=agents-md：含 critical 密钥的记录拒绝写入，AGENTS.md 不动、记忆仍 active、计入 skipped 并说明原因', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_sec', name: '部署凭证', content: `token ${FAKE_SECRET.sk}` }))
    const { writer, lines } = fakeAgentsMd()
    const snapshots = makeSnapshots()
    const r = await executePromote({ confirmedIds: ['mem_sec'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots })
    expect(r.promoted).toEqual([])
    expect(r.skipped).toEqual(['mem_sec'])
    expect(lines).toEqual([])
    expect((await store.get('mem_sec'))!.status).toBe('active')
    expect(r.message).toContain('含密钥的记忆不能写入 AGENTS.md')
    expect(await snapshots.list()).toHaveLength(0) // 没有实际提升目标，不拍快照
  })

  it('target=agents-md：只含 suspected 密钥（用户放行保存）的记录同样拒绝', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_sus', name: '测试库', content: '数据库密码: hunter2024x' }))
    const { writer, lines } = fakeAgentsMd()
    const r = await executePromote({ confirmedIds: ['mem_sus'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots: makeSnapshots() })
    expect(r.promoted).toEqual([])
    expect(r.skipped).toEqual(['mem_sus'])
    expect(lines).toEqual([])
    expect((await store.get('mem_sus'))!.status).toBe('active')
    expect(r.message).toContain('含密钥的记忆不能写入 AGENTS.md')
  })

  it('target=agents-md：同一批里干净的照常写入，含密钥的被拒', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_ok', name: '偏好', content: '用 pnpm' }))
    await store.put(record({ id: 'mem_sec', name: '部署凭证', content: `token ${FAKE_SECRET.github}` }))
    const { writer, lines } = fakeAgentsMd()
    const snapshots = makeSnapshots()
    const r = await executePromote({ confirmedIds: ['mem_ok', 'mem_sec'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots })
    expect(r.promoted).toEqual([{ id: 'mem_ok', target: 'agents-md' }])
    expect(r.skipped).toEqual(['mem_sec'])
    expect(lines).toEqual(['偏好 — 用 pnpm'])
    expect((await store.get('mem_ok'))!.status).toBe('deleted')
    expect((await store.get('mem_sec'))!.status).toBe('active')
    expect(r.message).toContain('含密钥的记忆不能写入 AGENTS.md')
    expect((await snapshots.list())[0].memoryIds).toEqual(['mem_ok'])
  })

  it('已删除/不存在的 id 跳过、不计入 promoted', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const { writer } = fakeAgentsMd()
    const r = await executePromote({ confirmedIds: ['mem_ghost'], target: 'global' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots: makeSnapshots() })
    expect(r.promoted).toEqual([])
    expect(r.skipped).toEqual(['mem_ghost'])
  })

  it('target=global：提升待确认的子 agent 记忆即升档，reviewed 按调用方记 user 或 main；已接受的、主会话的不动', async () => {
    const NOW = 9_000
    const creator = { sessionId: 'sess-child', depth: 1, parentSessionId: 'sess-main' }
    for (const by of ['user', 'main'] as const) {
      const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
      await store.put(record({ id: 'mem_p', delegation: creator }))
      await store.put(record({ id: 'mem_r', delegation: { ...creator, reviewed: { by: 'main', at: 5 } } }))
      await store.put(record({ id: 'mem_m' }))
      const r = await executePromote({ confirmedIds: ['mem_p', 'mem_r', 'mem_m'], target: 'global' }, { workspacePath: '/proj' },
        { store, agentsMd: fakeAgentsMd().writer, snapshots: makeSnapshots(), now: () => NOW }, { reviewedBy: by })
      expect(r.promoted.map(p => p.id), by).toEqual(['mem_p', 'mem_r', 'mem_m'])
      expect((await store.get('mem_p'))!.delegation, by).toEqual({ ...creator, reviewed: { by, at: NOW } })
      expect((await store.get('mem_r'))!.delegation, by).toEqual({ ...creator, reviewed: { by: 'main', at: 5 } })
      expect((await store.get('mem_m'))!.delegation, by).toBeUndefined()
    }
  })

  it('target=agents-md：提升待确认的子 agent 记忆同样升档，软删的记录带 reviewed，恢复后不再是待确认', async () => {
    const NOW = 9_000
    const creator = { sessionId: 'sess-child', depth: 1, parentSessionId: 'sess-main' }
    for (const by of ['user', 'main'] as const) {
      const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
      await store.put(record({ id: 'mem_p', delegation: creator }))
      await store.put(record({ id: 'mem_m' }))
      const { writer, lines } = fakeAgentsMd()
      const r = await executePromote({ confirmedIds: ['mem_p', 'mem_m'], target: 'agents-md' }, { workspacePath: '/proj' },
        { store, agentsMd: writer, snapshots: makeSnapshots(), now: () => NOW }, { reviewedBy: by })
      expect(r.promoted.map(p => p.id), by).toEqual(['mem_p', 'mem_m'])
      expect(lines, by).toHaveLength(2)
      const p = (await store.get('mem_p'))!
      expect(p.status, by).toBe('deleted')
      expect(p.delegation, by).toEqual({ ...creator, reviewed: { by, at: NOW } })
      expect((await store.get('mem_m'))!.delegation, by).toBeUndefined()
    }
  })

  it('target=agents-md：软删的 updatedAt 与 deletedAt 都取注入的时钟', async () => {
    const NOW = 9_000
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_a' }))
    const { writer } = fakeAgentsMd()
    await executePromote({ confirmedIds: ['mem_a'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots: makeSnapshots(), now: () => NOW })
    expect(await store.get('mem_a')).toMatchObject({ status: 'deleted', updatedAt: NOW, deletedAt: NOW })
  })

  it('只处理 confirmedIds 里的（未确认的不动）', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_a' }))
    await store.put(record({ id: 'mem_b' }))
    const { writer } = fakeAgentsMd()
    await executePromote({ confirmedIds: ['mem_a'], target: 'global' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots: makeSnapshots() })
    expect((await store.get('mem_a'))!.scope).toBe('global')
    expect((await store.get('mem_b'))!.scope).toBe('workspace') // 未确认，不动
  })

  it('dismiss：清除候选标记、记忆留在项目内、scope 与 updatedAt 不变', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_d', updatedAt: 111 }))
    const { writer } = fakeAgentsMd()
    const r = await executePromote({ confirmedIds: ['mem_d'], target: 'global', dismiss: true }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots: makeSnapshots() })
    expect(r.dismissed).toEqual(['mem_d'])
    expect(r.promoted).toEqual([])
    const after = (await store.get('mem_d'))!
    expect(Object.keys(after)).not.toContain('globalCandidate')
    expect(after.status).toBe('active')
    expect(after.scope).toBe('workspace')
    expect(after.updatedAt).toBe(111) // 清标记不是内容编辑，不动 updatedAt
  })

  it('dismiss：不拍快照', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_d' }))
    const snapshots = makeSnapshots()
    await executePromote({ confirmedIds: ['mem_d'], target: 'global', dismiss: true }, { workspacePath: '/proj' }, { store, agentsMd: fakeAgentsMd().writer, snapshots })
    expect(await snapshots.list()).toHaveLength(0)
  })

  it('dismiss：缺失/已删的 id 计入 skipped', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_d' }))
    const r = await executePromote({ confirmedIds: ['mem_d', 'mem_ghost'], target: 'global', dismiss: true }, { workspacePath: '/proj' }, { store, agentsMd: fakeAgentsMd().writer, snapshots: makeSnapshots() })
    expect(r.dismissed).toEqual(['mem_d'])
    expect(r.skipped).toEqual(['mem_ghost'])
  })
})

describe('executePromote × 真实 AgentsMdWriter', () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-promote-real-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it('并发提升两条到 agents-md：两次都报 promoted 时，两条内容都必须在目标文件里', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_p1', name: '甲', content: '并发提升的第一条' }))
    await store.put(record({ id: 'mem_p2', name: '乙', content: '并发提升的第二条' }))
    const writer = createAgentsMdWriter(join(dir, 'AGENTS.md'))
    const snapshots = makeSnapshots()
    const [r1, r2] = await Promise.all([
      executePromote({ confirmedIds: ['mem_p1'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots }),
      executePromote({ confirmedIds: ['mem_p2'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, agentsMd: writer, snapshots }),
    ])
    expect(r1.promoted.map(p => p.id)).toEqual(['mem_p1'])
    expect(r2.promoted.map(p => p.id)).toEqual(['mem_p2'])
    const text = await readFile(join(dir, 'AGENTS.md'), 'utf8')
    expect(text).toContain('- 甲 — 并发提升的第一条')
    expect(text).toContain('- 乙 — 并发提升的第二条')
    expect((await store.get('mem_p1'))!.status).toBe('deleted')
    expect((await store.get('mem_p2'))!.status).toBe('deleted')
  })

  it('串行提升前缀相同的两条：两条都进目标文件，源记录都软删', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_long', name: '包管理', content: '使用 pnpm 安装依赖并运行测试' }))
    await store.put(record({ id: 'mem_short', name: '包管理', content: '使用 pnpm 安装依赖' }))
    const writer = createAgentsMdWriter(join(dir, 'AGENTS.md'))
    const deps = { store, agentsMd: writer, snapshots: makeSnapshots() }
    await executePromote({ confirmedIds: ['mem_long'], target: 'agents-md' }, { workspacePath: '/proj' }, deps)
    await executePromote({ confirmedIds: ['mem_short'], target: 'agents-md' }, { workspacePath: '/proj' }, deps)
    const text = await readFile(join(dir, 'AGENTS.md'), 'utf8')
    expect(text.split('\n').filter(l => l.startsWith('- 包管理 — '))).toHaveLength(2)
  })

  it.skipIf(!canDenyAccess)('agents-md 分支写入失败（目录只读）时回滚软删：记忆仍 active、计入 skipped、不谎报 promoted', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_z', name: '偏好', content: '用 pnpm' }))
    await chmod(dir, 0o500) // AGENTS.md 还不存在，临时文件写不进去
    let r: Awaited<ReturnType<typeof executePromote>>
    try {
      r = await executePromote({ confirmedIds: ['mem_z'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, agentsMd: createAgentsMdWriter(join(dir, 'AGENTS.md')), snapshots: makeSnapshots() })
    } finally {
      await chmod(dir, 0o700)
    }
    expect(r.promoted).toEqual([])
    expect(r.skipped).toEqual(['mem_z'])
    expect((await store.get('mem_z'))!.status).toBe('active')  // 软删已回滚，记忆没有丢
  })

  it('AGENTS.md 读取报权限错误：提升失败、记忆仍 active，文件原文一字不变', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_ro', name: '偏好', content: '用 pnpm' }))
    const file = join(dir, 'AGENTS.md')
    const original = '# 用户手写\n别动这段\n'
    await writeFile(file, original, 'utf8')
    await chmod(file, 0o000)
    let r: Awaited<ReturnType<typeof executePromote>>
    try {
      r = await executePromote({ confirmedIds: ['mem_ro'], target: 'agents-md' }, { workspacePath: '/proj' }, { store, agentsMd: createAgentsMdWriter(file), snapshots: makeSnapshots() })
    } finally {
      await chmod(file, 0o644)
    }
    expect(r.promoted).toEqual([])
    expect(r.skipped).toEqual(['mem_ro'])
    expect((await store.get('mem_ro'))!.status).toBe('active')
    expect(await readFile(file, 'utf8')).toBe(original)
  })
})
