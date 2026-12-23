import { describe, expect, it } from 'vitest'
import { scoreScope, listWorkspaces, GLOBAL_CACHE_KEY, type ScopeHealthDeps } from '../../src/governance/scope-health.ts'
import { prereadScopes } from '../../src/tools/scope-preread.ts'
import { scopeCacheKey, type Scope } from '../../src/scope.ts'
import { MemoryStore } from '../../src/store.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { buildTypeRegistry, PRESET_TYPES } from '../../src/type-registry.ts'
import { workspaceDirName, GLOBAL_DIR, WORKSPACE_MARKER } from '../../src/storage/paths.ts'
import type { PendingDecision, ScanCacheEntry, Finding } from '../../src/governance/schema.ts'
import { STALENESS_NOTE, stalenessNote } from '../../src/record-freshness.ts'
import { DAY, NOW } from '../helpers/clock.ts'
import { record } from '../helpers/record.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { maskDiagnostic } from '../../src/secrets.ts'

function semantic(type: Finding['type'], memoryIds: string[]): Finding {
  return { type, layer: 'semantic', severity: 'info', memoryIds, summary: '', suggestedAction: '' }
}

/** 评分只吃预读数据；夹具保留存储，score() 经执行器同款预读后再评分。 */
interface Fixture extends ScopeHealthDeps {
  store: MemoryStore
  decisions: PendingDecisionsStore
  cache: InMemoryKvTable<ScanCacheEntry>
}

function makeDeps(): Fixture {
  return {
    store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()),
    registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
    decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()),
    cache: new InMemoryKvTable<ScanCacheEntry>(),
  }
}

/** 与 memory_health 单个作用域同一预读范围：项目连同 global 一起读，全局只读自己。 */
async function score(deps: Fixture, scope: Scope, now: number) {
  const scopes: Scope[] = scope.kind === 'workspace' ? [scope, { kind: 'global' }] : [scope]
  return scoreScope(deps, await prereadScopes(deps, scopes, scope.kind === 'workspace' ? scope.workspacePath : undefined), scope, now)
}

describe('listWorkspaces', () => {
  it('枚举库里实际存在记忆的 workspace（去重排序），global 与 deleted 不算', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ scope: 'workspace', workspacePath: '/b' }))
    await deps.store.put(record({ scope: 'workspace', workspacePath: '/a' }))
    await deps.store.put(record({ scope: 'workspace', workspacePath: '/a' }))
    await deps.store.put(record({ scope: 'global' }))
    await deps.store.put(record({ scope: 'workspace', workspacePath: '/c', status: 'deleted' }))
    expect(listWorkspaces(await deps.store.query({ status: ['active', 'superseded', 'deleted'] }))).toEqual(['/a', '/b'])
  })
})

describe('scopeCacheKey', () => {
  it('workspace 按路径取缓存键，全局单独一个', () => {
    expect(scopeCacheKey({ kind: 'workspace', workspacePath: '/p' })).toBe('cache_/p')
    expect(scopeCacheKey({ kind: 'global' })).toBe(GLOBAL_CACHE_KEY)
  })
})

describe('scoreScope 归属规则', () => {
  it('语义 finding 计"全员存活且任一方属本作用域"——纯 global 不进 ws，跨作用域的条目归 ws', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_w1', scope: 'workspace', workspacePath: '/p' }))
    await deps.store.put(record({ id: 'mem_w2', scope: 'workspace', workspacePath: '/p' }))
    await deps.store.put(record({ id: 'mem_g1' }))
    await deps.store.put(record({ id: 'mem_g2' }))
    // ws 的语义输入是 visible（含 global），缓存里混着三类发现
    await deps.cache.put('cache_/p', {
      id: 'cache_/p', scannedAt: 100, scope: '/p',
      findings: [
        semantic('redundancy', ['mem_w1', 'mem_w2']),   // 纯 ws → 计
        semantic('redundancy', ['mem_g1', 'mem_g2']),   // 纯 global → 不计（全局自己算）
        semantic('unclear', ['mem_w1', 'mem_g1']),      // 跨作用域 → 归 ws（全局看不到 ws 侧，此处不计则两边失明）
        semantic('unclear', ['mem_w2', 'mem_gone']),    // 引用已消失记忆 → 不计（全员存活不满足）
      ],
    })
    const r = await score(deps, { kind: 'workspace', workspacePath: '/p' }, 200)
    expect(r.health.counts.redundancy).toBe(1)
    expect(r.health.counts.unclear).toBe(1)
    expect(r.records.map(x => x.id).sort()).toEqual(['mem_w1', 'mem_w2'])
  })

  it('conflict 计"任一方属于本作用域"，且必须仍在待决账本（裁决后即时回血）', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_w', scope: 'workspace', workspacePath: '/p' }))
    await deps.store.put(record({ id: 'mem_g' }))
    await deps.cache.put('cache_/p', {
      id: 'cache_/p', scannedAt: 100, scope: '/p',
      findings: [semantic('conflict', ['mem_w', 'mem_g'])],
    })
    // 未挂账（已被裁决 keep-both/dismiss）：不计
    expect((await score(deps, { kind: 'workspace', workspacePath: '/p' }, 200)).health.counts.conflict).toBe(0)
    // 挂账中：跨作用域的冲突归 ws（污染的是该 ws 的会话）
    await deps.decisions.upsert({ memoryIds: ['mem_w', 'mem_g'], workspaces: ['/p', 'global'], summary: '' }, 100)
    expect((await score(deps, { kind: 'workspace', workspacePath: '/p' }, 200)).health.counts.conflict).toBe(1)
  })

  it('全局用 global-only 集合与单独的缓存键，misplaced 走重 cap', async () => {
    const deps = makeDeps()
    for (const id of ['mem_g1', 'mem_g2', 'mem_g3']) await deps.store.put(record({ id }))
    await deps.store.put(record({ id: 'mem_w', scope: 'workspace', workspacePath: '/p' }))
    await deps.cache.put(GLOBAL_CACHE_KEY, {
      id: GLOBAL_CACHE_KEY, scannedAt: 100, scope: 'global',
      findings: [
        semantic('misplaced', ['mem_g1']),
        semantic('misplaced', ['mem_g2']),
        semantic('misplaced', ['mem_g3']),
      ],
    })
    const r = await score(deps, { kind: 'global' }, 200)
    expect(r.records).toHaveLength(3)
    // 3 条且 100% 占比 → 进度满格 → 全局 misplaced cap 10（ws 是 6）
    expect(r.health.semanticPenalty).toBeCloseTo(10)
  })

  it('malformed 按所在目录归作用域：只算本作用域目录下的隔离文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pm-scope-'))
    try {
      await mkdir(join(root, GLOBAL_DIR), { recursive: true })
      await writeFile(join(root, GLOBAL_DIR, 'bad1.md'), '没有 frontmatter\n')
      const wsDir = join(root, workspaceDirName('/p'))
      await mkdir(wsDir, { recursive: true })
      await writeFile(join(wsDir, WORKSPACE_MARKER), '/p\n')
      await writeFile(join(wsDir, 'bad2.md'), '没有 frontmatter\n')
      const deps: Fixture = { ...makeDeps(), store: new MemoryStore(new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable()) }
      expect((await score(deps, { kind: 'global' }, 200)).health.counts.malformed).toBe(1)
      // 项目的预读同时读了 global，global 的坏文件不算进本项目（不跨作用域重复扣分）
      expect((await score(deps, { kind: 'workspace', workspacePath: '/p' }, 200)).health.counts.malformed).toBe(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('全局里一个断掉的记忆文件链接：malformed 计 1、分数和只有一个坏文件时相同；说明写一次路径和原因，建议是用户要求时帮着处理、删除前先确认', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pm-scope-'))
    try {
      await mkdir(join(root, GLOBAL_DIR), { recursive: true })
      const fileBacked = (): Fixture => ({ ...makeDeps(), store: new MemoryStore(new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable()) })
      const bad = join(root, GLOBAL_DIR, 'bad.md')
      await writeFile(bad, '没有 frontmatter\n')
      const withBadFile = await score(fileBacked(), { kind: 'global' }, 200)
      await rm(bad)
      const link = join(root, GLOBAL_DIR, 'linked.md')
      await symlink(join(root, 'gone.md'), link)
      const r = await score(fileBacked(), { kind: 'global' }, 200)
      expect(r.health.counts.malformed).toBe(1)
      // 前提：坏文件确实扣了分
      expect(withBadFile.health.score).toBeLessThan(100)
      expect(r.health.score).toBe(withBadFile.health.score)
      const [finding] = r.ruleFindings.filter(f => f.type === 'malformed')
      expect(finding!.summary).toBe(`记忆文件读不出：符号链接指向的文件不在 / Symbolic link target is missing：${link} → ${join(root, 'gone.md')}`)
      expect(finding!.suggestedAction).toContain('用户要求处理时')
      expect(finding!.suggestedAction).toContain('或用 memory_save 重建这条记忆（重建后原来那个文件还在，要删掉它，删除前先向用户确认）')
      expect(finding!.suggestedAction).toContain('先向用户确认')
      expect(finding!.suggestedAction).toContain('提醒一次')
      expect(finding!.suggestedAction).not.toContain('请用户处理')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    ['形似 API key 的串', `deploy-${FAKE_SECRET.sk}.md`],
    ['api_key=…', 'api_key=abcd1234efgh5678ijkl.md'],
    ['password=…', 'password=hunter2hunter2.md'],
  ])('断链的文件名里带疑似密钥（%s）：说明里遮过的路径只出现一次，没有原样的密钥', async (_shape, name) => {
    const root = await mkdtemp(join(tmpdir(), 'pm-scope-'))
    try {
      await mkdir(join(root, GLOBAL_DIR), { recursive: true })
      const link = join(root, GLOBAL_DIR, name)
      await symlink(join(root, 'gone.md'), link)
      const deps: Fixture = { ...makeDeps(), store: new MemoryStore(new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable()) }
      const [finding] = (await score(deps, { kind: 'global' }, 200)).ruleFindings.filter(f => f.type === 'malformed')
      const secret = name.replace(/\.md$/, '').replace(/^deploy-/, '')
      expect(finding!.summary).not.toContain(secret)
      expect(finding!.summary.split(maskDiagnostic(link)).length - 1).toBe(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('解析失败的文件：原因里没有路径，说明写「记忆文件读不出：路径（原因）」', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pm-scope-'))
    try {
      await mkdir(join(root, GLOBAL_DIR), { recursive: true })
      const bad = join(root, GLOBAL_DIR, 'bad.md')
      await writeFile(bad, '没有 frontmatter\n')
      const deps: Fixture = { ...makeDeps(), store: new MemoryStore(new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable()) }
      const data = await prereadScopes(deps, [{ kind: 'global' }])
      const [entry] = data.quarantined.get(GLOBAL_CACHE_KEY)!
      expect(entry!.error).not.toContain(bad)
      const [finding] = scoreScope(deps, data, { kind: 'global' }, 200).ruleFindings.filter(f => f.type === 'malformed')
      expect(finding!.summary).toBe(`记忆文件读不出：${bad}（${entry!.error}）`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('提升候选只在项目里计数', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_c', scope: 'workspace', workspacePath: '/p', globalCandidate: true }))
    await deps.store.put(record({ id: 'mem_n', scope: 'workspace', workspacePath: '/p' }))
    expect((await score(deps, { kind: 'workspace', workspacePath: '/p' }, 200)).promoteCandidates).toBe(1)
    expect((await score(deps, { kind: 'global' }, 200)).promoteCandidates).toBe(0)
  })
})

// 子 agent 写入的待确认记录在健康分里和普通记录一样可见：计入总数、规则发现与语义发现
describe('scoreScope × 待确认记录', () => {
  const delegation = { sessionId: 'sub', depth: 1, parentSessionId: 'main' }

  it('待确认记录计入本作用域记录、规则发现与语义发现', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_p1', scope: 'workspace', workspacePath: '/p', delegation, validTo: 100 }))
    await deps.store.put(record({ id: 'mem_p2', scope: 'workspace', workspacePath: '/p', delegation }))
    await deps.cache.put('cache_/p', {
      id: 'cache_/p', scannedAt: 100, scope: '/p',
      findings: [semantic('redundancy', ['mem_p1', 'mem_p2'])],
    })
    const r = await score(deps, { kind: 'workspace', workspacePath: '/p' }, 200)
    expect(r.records.map(x => x.id).sort()).toEqual(['mem_p1', 'mem_p2'])
    expect(r.health.counts.expired).toBe(1)
    expect(r.health.counts.redundancy).toBe(1)
  })
})

describe('scoreScope 确认周期', () => {
  it.each([
    { type: 'project', days: 20, isStale: false },
    { type: 'project', days: 30, isStale: false },
    { type: 'project', days: 31, isStale: true },
    { type: 'procedure', days: 200, isStale: false },
  ])('出厂配置下 $type 已有 $days 天未确认，标注和待处理一致，超期为 $isStale', async ({ type, days, isStale }) => {
    const deps = makeDeps()
    const item = record({ type, lastConfirmedAt: NOW - days * DAY })
    await deps.store.put(item)
    expect(stalenessNote(item, deps.registry.get(type).decayDays, NOW)).toBe(isStale ? STALENESS_NOTE(days) : '')
    expect((await score(deps, { kind: 'global' }, NOW)).staleIds).toEqual(isStale ? [item.id] : [])
  })

  it('项目周期设为 14 天时，20 天未确认的项目信息标为过时并进入待处理', async () => {
    const deps = makeDeps()
    deps.registry = buildTypeRegistry({ template: 'coding', customTypes: {}, builtinDecayDays: { project: 14 } })
    const item = record({ type: 'project', lastConfirmedAt: NOW - 20 * DAY })
    await deps.store.put(item)
    expect(stalenessNote(item, deps.registry.get('project').decayDays, NOW)).toBe(STALENESS_NOTE(20))
    expect((await score(deps, { kind: 'global' }, NOW)).staleIds).toEqual([item.id])
  })

  it.each([
    { days: 90, isStale: true },
    { days: 150, isStale: false },
  ])('改过说明的流程配置为 $days 天，100 天未确认时标注和待处理的超期判断均为 $isStale', async ({ days, isStale }) => {
    const deps = makeDeps()
    const { name, ...factory } = PRESET_TYPES.find(t => t.name === 'procedure')!
    const procedure = { ...factory, description: '发布流程', decayDays: days }
    deps.registry = buildTypeRegistry({ template: 'coding', customTypes: { procedure } })
    const item = record({ type: name, lastConfirmedAt: NOW - 100 * DAY })
    await deps.store.put(item)
    expect(stalenessNote(item, deps.registry.get(name).decayDays, NOW)).toBe(isStale ? STALENESS_NOTE(100) : '')
    expect((await score(deps, { kind: 'global' }, NOW)).staleIds).toEqual(isStale ? [item.id] : [])
  })

  it('改了通用类型的确认周期：超期条数、很久没确认的记忆和新鲜度扣分都按新周期', async () => {
    const now = 100 * DAY
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_proj', type: 'project', lastConfirmedAt: now - 31 * DAY }))
    await deps.store.put(record({ id: 'mem_know', type: 'knowledge', lastConfirmedAt: now - 10 * DAY }))
    const before = await score(deps, { kind: 'global' }, now)
    expect(before.staleIds).toEqual(['mem_proj'])
    expect(before.health.freshness.staleCount).toBe(1)

    const after = await score({ ...deps, registry: buildTypeRegistry({ template: 'coding', customTypes: {}, builtinDecayDays: { project: 60, knowledge: 5 } }) }, { kind: 'global' }, now)
    expect(after.staleIds).toEqual(['mem_know'])
    expect(after.health.freshness.staleCount).toBe(1)
    expect(after.health.freshness.avgRatio).toBeCloseTo((31 / 60 + 10 / 5) / 2)
  })
})

describe('scoreScope 体检后改过的记忆', () => {
  it('旧缓存（没有记忆指纹）：仍按 updatedAt 是否晚于体检时间判断', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_a', updatedAt: 50 }))
    await deps.store.put(record({ id: 'mem_b', updatedAt: 150 }))
    await deps.cache.put(GLOBAL_CACHE_KEY, {
      id: GLOBAL_CACHE_KEY, scannedAt: 100, scope: 'global',
      findings: [semantic('unclear', ['mem_a']), semantic('unclear', ['mem_b'])],
    })
    expect((await score(deps, { kind: 'global' }, 200)).semanticFindings.map(f => f.memoryIds)).toEqual([['mem_a']])
  })
})
