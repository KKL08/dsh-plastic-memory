import { afterEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { fakeExec } from '../helpers/exec.ts'
import { executeHealth, renderHealthResult, type HealthToolDeps, type HealthArgs, type HealthToolResult, type SingleHealthResult, TIER_LABEL } from '../../src/tools/health.ts'
import { executeScan, renderScanResult } from '../../src/tools/scan.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { scopeCacheKey } from '../../src/scope.ts'
import { collectGlobalViews } from '../../src/gui/view-writer.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { resolveHealthThresholds } from '../../src/governance/health-presets.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { MemoryStore } from '../../src/store.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import type { AutoCheckupSetting, CheckupRecord } from '../../src/storage/schema.ts'
import { AutoCheckupSettingStore } from '../../src/governance/auto-checkups.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import type { PendingDecision, ScanCacheEntry, Finding } from '../../src/governance/schema.ts'
import { record } from '../helpers/record.ts'
import { DAY } from '../helpers/clock.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'

function semantic(type: Finding['type'], memoryIds: string[], summary = ''): Finding {
  return { type, layer: 'semantic', severity: 'info', memoryIds, summary, suggestedAction: '' }
}

// 内置 decayDays（src/type-registry.ts）：knowledge=90, project=30, decision=30；
// profile / preference / reference / procedure = null（不参与新鲜度）。
function makeDeps(now: number, workspacePath?: string): HealthToolDeps {
  return {
    store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()),
    registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
    decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()),
    cache: new InMemoryKvTable<ScanCacheEntry>(),
    thresholds: { actionScoreThreshold: 70, pendingOverdueDays: 7, scanStaleDays: 7 },
    host: { contextOf: async () => ({ workspacePath }) },
    now: () => now,
  }
}

/** 真实记忆根（FileTable）：隔离文件只能从真实目录读出来。files 的键是相对 memoryRoot 的路径；markers 给 workspace 目录写 .workspace。 */
async function fileBackedStore(files: Record<string, string>, workspaces: string[] = []): Promise<{ root: string; store: MemoryStore }> {
  const root = await mkdtemp(join(tmpdir(), 'pm-broken-'))
  roots.push(root)
  for (const ws of workspaces) {
    await mkdir(join(root, workspaceDirName(ws)), { recursive: true })
    await writeFile(join(root, workspaceDirName(ws), WORKSPACE_MARKER), ws + '\n')
  }
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true })
    await writeFile(join(root, rel), text)
  }
  return { root, store: new MemoryStore(new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable()) }
}
const roots: string[] = []
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }) })

/** 单层视图断言助手：结果必须是 single 形态。 */
async function runSingle(args: HealthArgs, deps: HealthToolDeps, exec: ToolRunContext = fakeExec()): Promise<SingleHealthResult> {
  const r = await executeHealth(args, deps, exec)
  if (r.kind !== 'single') throw new Error(`expected single, got ${r.kind}`)
  return r
}

describe('executeHealth 单层视图', () => {
  it('空库满分绿色；无 workspace 会话默认落 global 层', async () => {
    const deps = makeDeps(1000)
    const r = await runSingle({}, deps)
    expect(r.score).toBe(100)
    expect(r.tier).toBe('green')
    expect(r.layer).toBe('global')
    expect(r.totalMemories).toBe(0)
  })

  it('默认口径=当前 workspace：分母是本项目自身规模，global 记忆不掺进来', async () => {
    const deps = makeDeps(1000, '/proj')
    await deps.store.put(record({ id: 'mem_ws', scope: 'workspace', workspacePath: '/proj' }))
    await deps.store.put(record({ id: 'mem_g1' }))
    await deps.store.put(record({ id: 'mem_g2' }))
    const r = await runSingle({}, deps)
    expect(r.layer).toBe('workspace')
    expect(r.workspacePath).toBe('/proj')
    expect(r.totalMemories).toBe(1)
  })

  it('从未 scan：semanticLayer.cachedAt 为 null，recommendation 建议首扫', async () => {
    const deps = makeDeps(1000)
    await deps.store.put(record({ id: 'mem_a' }))
    const r = await runSingle({}, deps)
    expect(r.breakdown.semanticLayer.cachedAt).toBeNull()
    expect(r.recommendationKinds).toContain('semantic-never-scanned')
  })

  it('语义缓存早于 scanStaleDays：recommendation 带 semantic-stale', async () => {
    const now = 100 * DAY
    const deps = makeDeps(now)
    await deps.store.put(record({ id: 'mem_a' }))
    await deps.cache.put('cache_global', { id: 'cache_global', scannedAt: now - 8 * DAY, scope: 'global', findings: [] })
    const r = await runSingle({}, deps)
    expect(r.recommendationKinds).toContain('semantic-stale')
    expect(r.recommendationKinds).not.toContain('semantic-never-scanned')
  })

  it('上次体检取完成记录：缓存很旧、完成记录在期限内时不提醒重新扫描，「基于 N 天前」按完成记录算', async () => {
    const now = 100 * DAY
    const checkups = new CheckupRecordStore(new InMemoryKvTable<CheckupRecord>())
    const deps = { ...makeDeps(now), checkups }
    await deps.store.put(record({ id: 'mem_a' }))
    await deps.cache.put('cache_global', { id: 'cache_global', scannedAt: now - 30 * DAY, scope: 'global', findings: [] })
    await checkups.complete([{ kind: 'global' }], { startedAt: now - 2 * DAY - 1000, completedAt: now - 2 * DAY, by: 'agent' })
    const r = await runSingle({}, deps)
    expect(r.recommendationKinds).not.toContain('semantic-stale')
    expect(r.breakdown.semanticLayer.cachedAt).toBe(now - 2 * DAY)
    expect(r.message).toContain('2 天前')
    const all = await executeHealth({ scope: 'all' }, deps, fakeExec())
    expect(all.kind === 'checkup' && all.rows[0]!.semanticCachedAt).toBe(now - 2 * DAY)
  })

  it('自动体检开着的范围不提醒「语义扫描已是 N 天前」；仅手动（含跟随仅手动）的范围照旧提醒', async () => {
    const now = 100 * DAY
    const sidecar = new InMemoryKvTable<AutoCheckupSetting>()
    const autoCheckups = new AutoCheckupSettingStore(sidecar)
    const deps = { ...makeDeps(now, '/proj'), autoCheckups }
    await deps.store.put(record({ id: 'mem_ws', scope: 'workspace', workspacePath: '/proj' }))
    await deps.store.put(record({ id: 'mem_g' }))
    for (const key of ['cache_global', 'cache_/proj']) await deps.cache.put(key, { id: key, scannedAt: now - 30 * DAY, scope: key, findings: [] })
    // 「全部」每 7 天、全局单独设成仅手动
    await autoCheckups.set({ kind: 'all' }, 7)
    await autoCheckups.set({ kind: 'global' }, 'manual')
    const project = await runSingle({}, deps)
    expect(project.recommendationKinds).not.toContain('semantic-stale')
    expect(project.recommendation).not.toContain('语义扫描已是')
    const global = await runSingle({}, { ...deps, host: { contextOf: async () => ({ workspacePath: undefined }) } })
    expect(global.recommendationKinds).toContain('semantic-stale')
    // 改回什么都没设：项目跟随仅手动，照旧提醒
    await autoCheckups.set({ kind: 'all' }, 'manual')
    expect((await runSingle({}, deps)).recommendationKinds).toContain('semantic-stale')
  })

  it('红线门：本层 secret 直接判死——tier 强制红、score 压进红区', async () => {
    const deps = makeDeps(1000)
    await deps.store.put(record({ id: 'mem_s', content: `key: ${FAKE_SECRET.sk}` }))
    const r = await runSingle({}, deps)
    expect(r.gate.secret).toBe(true)
    expect(r.tier).toBe('red')
    expect(r.score).toBe(40)
    expect(r.recommendationKinds).toEqual(['secret'])
  })

  it('workspace 视图兜住 global 层密钥：报警置顶但不计本层分数', async () => {
    const deps = makeDeps(1000, '/proj')
    await deps.store.put(record({ id: 'mem_ws', scope: 'workspace', workspacePath: '/proj' }))
    await deps.store.put(record({ id: 'mem_gs', content: `key: ${FAKE_SECRET.sk}` })) // global
    const r = await runSingle({}, deps)
    expect(r.gate.secret).toBe(false)   // 本层干净
    expect(r.score).toBe(100)           // global 密钥不扣本层分
    expect(r.globalSecretAlert).toBe(1)
    expect(r.recommendationKinds).toEqual(['global-secret'])
  })

  it('语义层读缓存计数；conflict 须仍在待决账本（裁决后即时回血）', async () => {
    const deps = makeDeps(1000)
    await deps.store.put(record({ id: 'mem_a' }))
    await deps.store.put(record({ id: 'mem_b' }))
    await deps.cache.put('cache_global', {
      id: 'cache_global', scannedAt: 500, scope: 'global',
      findings: [semantic('conflict', ['mem_a', 'mem_b']), semantic('redundancy', ['mem_a'])],
    })
    // 无对应待决项（已被裁决 keep-both/dismiss）：conflict 不再计分
    const resolved = await runSingle({}, deps)
    expect(resolved.breakdown.semanticLayer.conflict).toBe(0)
    expect(resolved.breakdown.semanticLayer.redundancy).toBe(1)
    // 账本里有对应条目：正常计分
    await deps.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '' }, 500)
    const pending = await runSingle({}, deps)
    expect(pending.breakdown.semanticLayer.conflict).toBe(1)
    expect(pending.breakdown.semanticLayer.cachedAt).toBe(500)
  })

  it('缓存里引用已删除记忆的噪音 finding 不再计入（清理后分数回升）', async () => {
    const deps = makeDeps(1000)
    await deps.store.put(record({ id: 'mem_live' }))
    await deps.cache.put('cache_global', {
      id: 'cache_global', scannedAt: 500, scope: 'global',
      findings: [semantic('unclear', ['mem_gone']), semantic('unclear', ['mem_live'])],
    })
    const r = await runSingle({}, deps)
    expect(r.breakdown.semanticLayer.unclear).toBe(1)
  })

  it('新鲜度当第八类：超期条数走双轴进度，不再单条打满', async () => {
    const now = 200 * DAY
    const deps = makeDeps(now)
    // knowledge decayDays=90：(200−20)/90 = 2.0 超期；profile decayDays=null 不参与
    await deps.store.put(record({ id: 'mem_k', type: 'knowledge', lastConfirmedAt: 20 * DAY }))
    await deps.store.put(record({ id: 'mem_p', type: 'profile', lastConfirmedAt: 1 }))
    const r = await runSingle({}, deps)
    expect(r.totalMemories).toBe(2)
    expect(r.breakdown.freshness.avgRatio).toBe(2)
    expect(r.breakdown.freshness.staleCount).toBe(1)
    // 进度 min(1, 1/3, (1/1)/10%) = 1/3 → 15 × 1/3 = 5
    expect(r.breakdown.freshness.penalty).toBe(5)
    expect(r.score).toBe(95)
  })

  it('quarantined 文件按所在目录归层计 malformed', async () => {
    const { store } = await fileBackedStore({
      [`${GLOBAL_DIR}/a.md`]: '没有 frontmatter\n',
      [`${GLOBAL_DIR}/b.md`]: '---\nname: [未闭合\n---\n',
      [`${workspaceDirName('/other')}/c.md`]: '别的 workspace 的坏文件\n',
    }, ['/other'])
    const r = await runSingle({}, { ...makeDeps(1000), store })
    expect(r.breakdown.ruleLayer.malformed).toBe(2) // 只算 global 目录下的
    // total=0 时占比轴缺席：进度 2/3 → 6×2/3=4 → 96
    expect(r.score).toBe(96)
  })

  it('待决项 ≥7 天标 overdue 并进 recommendation', async () => {
    const now = 10 * DAY
    const deps = makeDeps(now)
    await deps.store.put(record({ id: 'mem_a' }))
    await deps.store.put(record({ id: 'mem_b' }))
    await deps.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '老冲突' }, now - 7 * DAY - 1)
    const r = await runSingle({}, deps)
    expect(r.pendingDecisions.total).toBe(1)
    expect(r.pendingDecisions.overdue).toBe(1)
    expect(r.recommendationKinds).toContain('pending-overdue')
  })

  it('workspace 视图的待决项含跨层冲突（global vs 本项目），不含别的项目的', async () => {
    const deps = makeDeps(1000, '/proj-a')
    await deps.store.put(record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj-a' }))
    await deps.store.put(record({ id: 'mem_b', scope: 'workspace', workspacePath: '/proj-b' }))
    await deps.store.put(record({ id: 'mem_g' }))
    await deps.decisions.upsert({ memoryIds: ['mem_a', 'mem_g'], summary: '跨层冲突' }, 500)
    await deps.decisions.upsert({ memoryIds: ['mem_b', 'mem_g'], summary: '别家的冲突' }, 500)
    const r = await runSingle({}, deps)
    expect(r.pendingDecisions.items.map(i => i.summary)).toEqual(['跨层冲突'])
  })

  it('提升候选是闲时事务：库健康时才进 recommendation，有行动项时让位', async () => {
    const now = 1000
    const deps = makeDeps(now, '/proj')
    await deps.store.put(record({ id: 'mem_c', scope: 'workspace', workspacePath: '/proj', globalCandidate: true }))
    await deps.cache.put('cache_/proj', { id: 'cache_/proj', scannedAt: now, scope: '/proj', findings: [] })
    const idle = await runSingle({}, deps)
    expect(idle.promoteCandidates).toBe(1)
    expect(idle.recommendationKinds).toEqual(['promote-candidates'])
    // 有更高优先级行动项（从未扫描）时候选让位，但字段常在
    const busy = makeDeps(now, '/proj')
    await busy.store.put(record({ id: 'mem_c', scope: 'workspace', workspacePath: '/proj', globalCandidate: true }))
    const r2 = await runSingle({}, busy)
    expect(r2.promoteCandidates).toBe(1)
    expect(r2.recommendationKinds).not.toContain('promote-candidates')
  })

  it('message 用中文 tier 文案，结构化 tier 仍是枚举；conflict 计条压黄', async () => {
    const green = await runSingle({}, makeDeps(1000))
    expect(green.message).toContain(`（${TIER_LABEL.green}）`)
    expect(green.tier).toBe('green')
    // 3 条待决 conflict → −30 → 70 黄
    const deps = makeDeps(1000)
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) await deps.store.put(record({ id: `mem_${id}` }))
    const pairs = [['mem_a', 'mem_b'], ['mem_c', 'mem_d'], ['mem_e', 'mem_f']]
    await deps.cache.put('cache_global', {
      id: 'cache_global', scannedAt: 1000, scope: 'global',
      findings: pairs.map(ids => semantic('conflict', ids)),
    })
    for (const ids of pairs) await deps.decisions.upsert({ memoryIds: ids, workspaces: ['global', 'global'], summary: '' }, 999)
    const amber = await runSingle({}, deps)
    expect(amber.score).toBe(70)
    expect(amber.tier).toBe('amber')
    expect(amber.message).toContain(`（${TIER_LABEL.amber}）`)
  })

  it('有 findings 但分数 ≥ 阈值时，recommendation 说"有 N 类问题"而非"无需操作"', async () => {
    const now = 1000
    const deps = makeDeps(now)
    await deps.store.put(record({ id: 'mem_a' }))
    await deps.cache.put('cache_global', {
      id: 'cache_global', scannedAt: now, scope: 'global',
      findings: [semantic('redundancy', ['mem_a'])],
    })
    const r = await runSingle({}, deps)
    expect(r.score).toBe(98) // 6 × min(1, 1/3, 10) = 2
    expect(r.recommendationKinds).toContain('issues-below-threshold')
  })

  it('行动项并列：陈旧提示不再埋没档位早提示——proactive 两句并列，conservative 无早提示', async () => {
    // 6 条 workspace knowledge 全陈旧（freshness 15）+ 其中 3 条已过 validTo（expired 6）→ 79 分。
    // 旧单选链在 staleCount>0 时永远停在衰退期句，sensitivity 差异不可观察——此测钉住并列行为。
    const mk = async (threshold: number) => {
      const deps = makeDeps(200 * DAY, '/proj')
      deps.thresholds = { actionScoreThreshold: threshold, pendingOverdueDays: 7, scanStaleDays: 30 }
      for (let i = 0; i < 3; i++) {
        await deps.store.put(record({ id: `mem_stale_${i}`, scope: 'workspace', workspacePath: '/proj', lastConfirmedAt: 1 }))
        await deps.store.put(record({ id: `mem_exp_${i}`, scope: 'workspace', workspacePath: '/proj', lastConfirmedAt: 1, validTo: 100 * DAY }))
      }
      return runSingle({}, deps)
    }
    const proactive = await mk(80)
    expect(proactive.score).toBe(79)
    expect(proactive.recommendationKinds).toContain('freshness-stale')
    expect(proactive.recommendationKinds).toContain('score-below-threshold')
    const conservative = await mk(60)
    expect(conservative.recommendationKinds).toContain('freshness-stale')
    expect(conservative.recommendationKinds).not.toContain('score-below-threshold')
  })

  it('sensitivity：同一库（70 分），proactive(80) 提示待清理、normal(70) 只软提', async () => {
    const now = 1000
    const make = async () => {
      const deps = makeDeps(now)
      for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) await deps.store.put(record({ id: `mem_${id}` }))
      const pairs = [['mem_a', 'mem_b'], ['mem_c', 'mem_d'], ['mem_e', 'mem_f']]
      await deps.cache.put('cache_global', {
        id: 'cache_global', scannedAt: now, scope: 'global',
        findings: pairs.map(ids => semantic('conflict', ids)),
      })
      for (const ids of pairs) await deps.decisions.upsert({ memoryIds: ids, workspaces: ['global', 'global'], summary: '' }, now - 1)
      return deps
    }
    const proactive = await runSingle({}, { ...(await make()), thresholds: { actionScoreThreshold: 80, pendingOverdueDays: 3, scanStaleDays: 3 } })
    expect(proactive.recommendationKinds).toContain('score-below-threshold')
    const normal = await runSingle({}, await make())
    expect(normal.recommendationKinds).toContain('issues-below-threshold')
    expect(normal.recommendationKinds).not.toContain('score-below-threshold')
  })

  it('overdue 跟随 pendingOverdueDays：10 天挂起在 normal(7) overdue、conservative(14) 不 overdue', async () => {
    const now = 20 * DAY
    const make = async () => {
      const deps = makeDeps(now)
      await deps.store.put(record({ id: 'mem_a' }))
      await deps.store.put(record({ id: 'mem_b' }))
      await deps.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '挂 10 天' }, now - 10 * DAY)
      return deps
    }
    const normal = await runSingle({}, await make())
    expect(normal.pendingDecisions.overdue).toBe(1)
    expect(normal.pendingDecisions.items[0].overdue).toBe(true)
    const conservative = await runSingle({}, { ...(await make()), thresholds: { actionScoreThreshold: 60, pendingOverdueDays: 14, scanStaleDays: 30 } })
    expect(conservative.pendingDecisions.overdue).toBe(0)
    expect(conservative.pendingDecisions.items[0].overdue).toBe(false)
  })
})

describe('executeHealth 全库体检（scope=all）', () => {
  it('输出 global + 各 workspace 行，各层独立分母计分', async () => {
    const deps = makeDeps(1000)
    await deps.store.put(record({ id: 'mem_g' }))
    await deps.store.put(record({ id: 'mem_a1', scope: 'workspace', workspacePath: '/proj-a' }))
    await deps.store.put(record({ id: 'mem_a2', scope: 'workspace', workspacePath: '/proj-a' }))
    await deps.store.put(record({ id: 'mem_b1', scope: 'workspace', workspacePath: '/proj-b' }))
    const r = await executeHealth({ scope: 'all' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.rows.map(row => row.layer === 'global' ? 'global' : row.workspacePath)).toEqual(['global', '/proj-a', '/proj-b'])
    expect(r.rows[0].totalMemories).toBe(1)
    expect(r.rows[1].totalMemories).toBe(2)
    expect(r.rows[2].totalMemories).toBe(1)
  })

  it('跨层冲突聚合：同一 global 记忆被 ≥2 个项目反对才高亮，单项目不聚合', async () => {
    const deps = makeDeps(1000)
    await deps.store.put(record({ id: 'mem_g1' }))
    await deps.store.put(record({ id: 'mem_g2' }))
    await deps.store.put(record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj-a' }))
    await deps.store.put(record({ id: 'mem_b', scope: 'workspace', workspacePath: '/proj-b' }))
    await deps.decisions.upsert({ memoryIds: ['mem_g1', 'mem_a'], summary: '' }, 500)
    await deps.decisions.upsert({ memoryIds: ['mem_g1', 'mem_b'], summary: '' }, 500)
    await deps.decisions.upsert({ memoryIds: ['mem_g2', 'mem_a'], summary: '' }, 500)
    const r = await executeHealth({ scope: 'all' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.crossLayerConflicts).toHaveLength(1)
    expect(r.crossLayerConflicts[0].globalId).toBe('mem_g1')
    expect(r.crossLayerConflicts[0].workspaces).toEqual(['/proj-a', '/proj-b'])
    expect(r.crossLayerConflicts[0].decisionIds).toHaveLength(2)
  })

  it('提升候选按 workspace 聚合', async () => {
    const deps = makeDeps(1000)
    await deps.store.put(record({ id: 'mem_c1', scope: 'workspace', workspacePath: '/proj-a', globalCandidate: true }))
    await deps.store.put(record({ id: 'mem_c2', scope: 'workspace', workspacePath: '/proj-a', globalCandidate: true }))
    await deps.store.put(record({ id: 'mem_c3', scope: 'workspace', workspacePath: '/proj-b', globalCandidate: true }))
    await deps.store.put(record({ id: 'mem_n', scope: 'workspace', workspacePath: '/proj-b' }))
    const r = await executeHealth({ scope: 'all' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.promoteCandidates.total).toBe(3)
    expect(r.promoteCandidates.byWorkspace).toEqual([
      { workspacePath: '/proj-a', count: 2 },
      { workspacePath: '/proj-b', count: 1 },
    ])
  })
})

describe('renderHealthResult', () => {
  it('单层：含三层扣分摘要，有待决项时含 pd_ id', async () => {
    const now = 10 * DAY
    const deps = makeDeps(now)
    await deps.store.put(record({ id: 'mem_s' }))
    await deps.store.put(record({ id: 'mem_b' }))
    await deps.decisions.upsert({ memoryIds: ['mem_s', 'mem_b'], summary: '待裁决冲突摘要' }, now - 7 * DAY - 1)
    const result = await runSingle({}, deps)
    const text = renderHealthResult(result)
    expect(text).toContain('规则层扣分')
    expect(text).toContain('语义层扣分')
    expect(text).toContain('新鲜度扣分')
    expect(text).toContain(result.pendingDecisions.items[0].id)
    expect(text).toContain('待裁决冲突摘要')
  })

  it('overdue 文案跟随 pendingOverdueDays：proactive(3) 显示"挂起超 3 天"而非硬编码 7 天', async () => {
    const now = 10 * DAY
    const deps: HealthToolDeps = { ...makeDeps(now), thresholds: { actionScoreThreshold: 80, pendingOverdueDays: 3, scanStaleDays: 3 } }
    await deps.store.put(record({ id: 'mem_a' }))
    await deps.store.put(record({ id: 'mem_b' }))
    await deps.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '挂 4 天的冲突' }, now - 4 * DAY)
    const text = renderHealthResult(await runSingle({}, deps))
    expect(text).toContain(`挂起超 ${deps.thresholds.pendingOverdueDays} 天`) // 天数取自结构化阈值
    expect(text).not.toContain('超 7 天')                                    // 不回退到硬编码默认
  })

  it('体检表：每层一行分数，跨层冲突与候选聚合各有段落', async () => {
    const deps = makeDeps(1000)
    await deps.store.put(record({ id: 'mem_g1' }))
    await deps.store.put(record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj-a', globalCandidate: true }))
    await deps.store.put(record({ id: 'mem_b', scope: 'workspace', workspacePath: '/proj-b' }))
    await deps.decisions.upsert({ memoryIds: ['mem_g1', 'mem_a'], summary: '' }, 500)
    await deps.decisions.upsert({ memoryIds: ['mem_g1', 'mem_b'], summary: '' }, 500)
    const r = await executeHealth({ scope: 'all' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    // 结构化事实：跨层冲突的 global id 与提升候选合计如实计算
    expect(r.crossLayerConflicts[0].globalId).toBe('mem_g1')
    expect(r.crossLayerConflicts[0].workspaces).toHaveLength(2)
    expect(r.promoteCandidates.total).toBe(1)
    const text = renderHealthResult(r)
    // 一条渲染冒烟：分层成行、冲突段落带上结构化 global id，而非锁定手写整句
    expect(text).toContain('- global：')
    expect(text).toContain('- /proj-a：')
    expect(text).toContain(r.crossLayerConflicts[0].globalId)
  })

  it('scope 传未知 workspace 值：报错列出合法路径，不静默算错层', async () => {
    const deps = makeDeps(1000, '/proj')
    await deps.store.put(record({ id: 'mem_w', scope: 'workspace', workspacePath: '/proj' }))
    const r = await executeHealth({ scope: 'proj-8641b727' }, deps, fakeExec())
    expect(r.kind).toBe('error')
    const text = renderHealthResult(r)
    expect(text).toContain('proj-8641b727')
    expect(text).toContain('/proj')
  })

  it('显式看别的 workspace：文案标注该路径而非「本项目」', async () => {
    const deps = makeDeps(1000, '/proj')
    await deps.store.put(record({ id: 'mem_w', scope: 'workspace', workspacePath: '/proj' }))
    await deps.store.put(record({ id: 'mem_o', scope: 'workspace', workspacePath: '/other' }))
    const r = await runSingle({ scope: '/other' }, deps)
    expect(r.workspacePath).toBe('/other')
    expect(r.message).toContain('/other')
  })
})

/**
 * 还没有自己记忆的项目：记忆根下没有它的目录，会话可见的只有全局记忆。真实记忆根加侧表，扫描、视图生成、健康检查走接线层的那一串。
 * 扫描不给这种项目写完成记录，健康检查说本项目还没有自己的记忆、不建议首扫；视图生成的清理就碰不到它，扫描前后口径一致。
 */
describe('还没有自己记忆的项目', () => {
  const WS = '/work/proj'
  const NOW = 100 * DAY
  async function scanEnv() {
    const root = await mkdtemp(join(tmpdir(), 'pm-ownless-'))
    roots.push(root)
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats }), undefined, sidecar.recallStats)
    const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
    const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
    const checkups = new CheckupRecordStore(sidecar.checkups)
    const host = { contextOf: async () => ({ workspacePath: WS }), llmOf: () => ({ complete: async () => '{"findings":[]}' }) }
    const now = () => NOW
    const scan = () => executeScan({}, { store, registry, decisions, cache: sidecar.scanCache, checkups, instructions: noInstructions, host, now }, fakeExec())
    const health = () => executeHealth({}, { store, registry, decisions, cache: sidecar.scanCache, checkups, thresholds: resolveHealthThresholds('normal'), host, now }, fakeExec())
    const refreshViews = () => collectGlobalViews({ store, decisions, cache: sidecar.scanCache, checkups, registry, memoryRoot: root, now })
    return { root, store, checkups, cache: sidecar.scanCache, scan, health, refreshViews }
  }
  const expectOwnless = (r: HealthToolResult) => {
    expect(r.kind === 'single' && r.recommendationKinds).not.toContain('semantic-never-scanned')
    const text = renderHealthResult(r)
    expect(text).toContain('本项目还没有自己的记忆')
    expect(text).not.toContain('从未做过语义扫描')
    expect(text).not.toContain('建议首次运行 memory_scan')
  }

  it('项目会话只有全局记忆：memory_scan 做完、视图重新生成之后，memory_health 说本项目还没有自己的记忆，不说从未做过语义扫描', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1', content: '全局一' }))
    await e.store.create(record({ id: 'mem_g2', content: '全局二' }))
    expect(await e.scan()).toMatchObject({ kind: 'single', layer: 'workspace', stats: { scanned: 2, issues: 0 } })
    expectOwnless(await e.health())
    await e.refreshViews()
    expectOwnless(await e.health())
  })

  it('项目没有自己的记忆、也没有发现：memory_scan 回执说没有可体检的内容，不说发现 0 个问题；返回结构不变', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1', content: '全局一' }))
    const r = await e.scan()
    expect(r).toMatchObject({ kind: 'single', layer: 'workspace', findings: [], stats: { scanned: 1, issues: 0 } })
    const text = renderScanResult(r)
    expect(text).toContain('本项目没有可体检的内容')
    expect(text).not.toContain('发现 0 个问题')
  })

  it('项目没有自己的记忆、全局记忆有问题：照常报发现', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1', content: `key: ${FAKE_SECRET.sk}` }))
    const r = await e.scan()
    expect(r.kind === 'single' && r.findings.map(f => f.type)).toEqual(['secret'])
    const text = renderScanResult(r)
    expect(text).toContain('发现 1 个问题')
    expect(text).not.toContain('没有可体检的内容')
  })

  it('没扫描过也一样：不建议首扫', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    expectOwnless(await e.health())
  })

  it('扫描不给这种项目写完成记录', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    await e.scan()
    expect(await e.checkups.list()).toEqual([])
  })

  it('项目有了自己的记忆：从没体检过照旧建议首扫；扫描写完成记录，视图重新生成后仍按这次扫描算上次体检', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    await e.store.create(record({ id: 'mem_w1', scope: 'workspace', workspacePath: WS }))
    const before = await e.health()
    expect(before.kind === 'single' && before.recommendationKinds).toContain('semantic-never-scanned')
    await e.scan()
    expect((await e.checkups.list()).map(r => r.id)).toEqual([WS])
    await e.refreshViews()
    const after = await e.health()
    expect(after.kind === 'single' && after.breakdown.semanticLayer.cachedAt).toBe(NOW)
    expect(renderHealthResult(after)).not.toContain('本项目还没有自己的记忆')
  })

  const expectNeverScanned = (r: HealthToolResult) => {
    expect(r.kind === 'single' && r.recommendationKinds).toContain('semantic-never-scanned')
    expect(renderHealthResult(r)).toContain('从未做过语义扫描')
  }

  it('项目记忆全进了最近删除（目录还在）：扫描不写完成记录，健康检查说还没有自己的记忆；恢复后照旧建议首扫', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    await e.store.create(record({ id: 'mem_w1', scope: 'workspace', workspacePath: WS }))
    // 删除时刻取真实时间：记忆根的保留期按真实时钟算，用测试时钟会被当成早已过期清掉
    expect(await e.store.softDelete({ id: 'mem_w1', workspacePath: WS })).toBe(true)
    await e.scan()
    expect(await e.checkups.list()).toEqual([])
    expectOwnless(await e.health())
    expect(await e.store.restoreArchived({ id: 'mem_w1', workspacePath: WS }, { at: { kind: 'workspace', workspacePath: WS } })).toBe(true)
    expectNeverScanned(await e.health())
  })

  it('项目记忆彻底删光（目录还在）：扫描不写完成记录；再写进第一条记忆后照旧建议首扫', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    await e.store.create(record({ id: 'mem_w1', scope: 'workspace', workspacePath: WS }))
    expect(await e.store.hardDelete({ id: 'mem_w1', workspacePath: WS })).toBe(true)
    await e.scan()
    expect(await e.checkups.list()).toEqual([])
    await e.store.create(record({ id: 'mem_w2', scope: 'workspace', workspacePath: WS }))
    expectNeverScanned(await e.health())
  })

  it('扫描列完目录、还没读记忆时写进了项目的第一条记忆：这条被扫到，扫描照常写完成记录，健康检查按这次扫描算', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    // 只在扫描列目录的那一次插进新建：列完之后、读记忆之前，另一个会话写进了第一条项目记忆
    const listDirs = e.store.listWorkspaceDirs.bind(e.store)
    e.store.listWorkspaceDirs = async () => {
      const listing = await listDirs()
      e.store.listWorkspaceDirs = listDirs
      await e.store.create(record({ id: 'mem_w1', scope: 'workspace', workspacePath: WS }))
      return listing
    }
    expect(await e.scan()).toMatchObject({ kind: 'single', stats: { scanned: 2 } })
    expect((await e.checkups.list()).map(r => r.id)).toEqual([WS])
    const r = await e.health()
    expect(r.kind === 'single' && r.breakdown.semanticLayer.cachedAt).toBe(NOW)
    expect(renderHealthResult(r)).not.toContain('从未做过语义扫描')
  })

  it('项目只有坏文件（进了隔离）：不算还没有自己的记忆，照旧建议首扫；扫描照查，坏文件不算没读全，照常写完成记录', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    const dir = join(e.root, workspaceDirName(WS))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, WORKSPACE_MARKER), WS + '\n')
    await writeFile(join(dir, 'broken.md'), '没有 frontmatter\n')
    const before = await e.health()
    expect(before.kind === 'single' && before.breakdown.ruleLayer.malformed).toBe(1)
    expectNeverScanned(before)
    expect(renderHealthResult(before)).not.toContain('还没有自己的记忆')
    expect(await e.scan()).toMatchObject({ kind: 'single', stats: { scanned: 1 } })
    expect((await e.checkups.list()).map(r => r.id)).toEqual([WS])
  })

  it('升级前只有语义缓存、没有完成记录的项目：记忆全进最近删除后扫描、再恢复，上次体检仍按那份缓存的时间算', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    await e.store.create(record({ id: 'mem_w1', scope: 'workspace', workspacePath: WS }))
    const key = scopeCacheKey({ kind: 'workspace', workspacePath: WS })
    // 升级前写的缓存：没有「已由体检记录接管」的标记，上次体检暂按它的时间算
    await e.cache.put(key, { id: key, scannedAt: NOW - 2 * DAY, scope: WS, findings: [] })
    expect(await e.store.softDelete({ id: 'mem_w1', workspacePath: WS })).toBe(true)
    await e.scan()
    expect(await e.store.restoreArchived({ id: 'mem_w1', workspacePath: WS }, { at: { kind: 'workspace', workspacePath: WS } })).toBe(true)
    const r = await e.health()
    expect(r.kind === 'single' && r.breakdown.semanticLayer.cachedAt).toBe(NOW - 2 * DAY)
  })

  it('项目的记忆目录缺项目标记：这次读不全，不说还没有自己的记忆，照旧建议首扫', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    const dir = join(e.root, workspaceDirName(WS))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'kept.md'), encodeRecord(record({ id: 'mem_w1', scope: 'workspace', workspacePath: WS }), {}))
    const r = await e.health()
    expectNeverScanned(r)
    expect(renderHealthResult(r)).not.toContain('还没有自己的记忆')
  })

  it('项目的记忆目录读不了（没权限）：这次读不全，不说还没有自己的记忆，照旧建议首扫', async () => {
    const e = await scanEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    await e.store.create(record({ id: 'mem_w1', scope: 'workspace', workspacePath: WS }))
    const dir = join(e.root, workspaceDirName(WS))
    await chmod(dir, 0o000)
    try {
      const r = await e.health()
      expectNeverScanned(r)
      expect(renderHealthResult(r)).not.toContain('还没有自己的记忆')
    } finally {
      await chmod(dir, 0o755)
    }
  })

  it('从别的会话查一个还没有自己记忆的项目：括号里说「这个项目」，不说「本项目」', async () => {
    const table = new InMemoryTable()
    const deps = { ...makeDeps(NOW, WS), store: new MemoryStore(table, undefined, new InMemoryBatchKvTable()) }
    // 记忆根下有这个项目的目录，顶层只有一份已删的记录：体检清单认得它，在用的记忆一条没有
    table.seedFile({ dir: join('/in-memory', workspaceDirName('/other')), fileName: 'old.md', record: { ...record({ id: 'mem_o', scope: 'workspace', workspacePath: '/other' }), status: 'deleted', deletedAt: NOW } })
    const r = await runSingle({ scope: '/other' }, deps)
    expect(r.message).toContain('workspace /other 记忆')
    expect(r.message).toContain('（这个项目还没有自己的记忆）')
    expect(r.message).not.toContain('本项目')
    expect(r.recommendationKinds).not.toContain('semantic-never-scanned')
  })
})

/** 全库健康报告的项目清单和读不全的判定，和 memory_scan 全库同口径。真实记忆根加侧表。 */
describe('memory_health 全库：读不出或只有坏文件的项目', () => {
  const NOW = 100 * DAY
  const A = '/work/a'
  const B = '/work/b'
  async function allEnv() {
    const root = await mkdtemp(join(tmpdir(), 'pm-health-all-'))
    roots.push(root)
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats }), undefined, sidecar.recallStats)
    const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
    const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
    const checkups = new CheckupRecordStore(sidecar.checkups)
    const host = { contextOf: async () => ({ workspacePath: undefined }), llmOf: () => ({ complete: async () => '{"findings":[]}' }) }
    const now = () => NOW
    const healthDeps: HealthToolDeps = { store, registry, decisions, cache: sidecar.scanCache, checkups, thresholds: resolveHealthThresholds('normal'), host, now }
    const health = async (scope: string) => executeHealth({ scope }, healthDeps, fakeExec())
    const healthAll = async () => {
      const r = await health('all')
      if (r.kind !== 'checkup') throw new Error(r.kind)
      return r
    }
    const scanAll = async () => {
      const r = await executeScan({ scope: 'all', layers: 'rule' }, { store, registry, decisions, cache: sidecar.scanCache, checkups, instructions: noInstructions, host, now }, fakeExec())
      if (r.kind !== 'checkup') throw new Error(r.kind)
      return r
    }
    const brokenProject = async (ws: string) => {
      const dir = join(root, workspaceDirName(ws))
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, WORKSPACE_MARKER), ws + '\n')
      await writeFile(join(dir, 'broken.md'), '没有 frontmatter\n')
    }
    return { store, health, healthAll, scanAll, brokenProject }
  }
  const nameOf = (row: { layer: string; workspacePath?: string }) => (row.layer === 'global' ? 'global' : row.workspacePath)

  it('项目只有坏文件：全库报告有这一行，坏文件计数和单个项目的 memory_health 一致', async () => {
    const e = await allEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    await e.store.create(record({ id: 'mem_a1', scope: 'workspace', workspacePath: A }))
    await e.brokenProject(B)
    const all = await e.healthAll()
    expect(all.rows.map(nameOf)).toEqual(['global', A, B])
    const single = await e.health(B)
    if (single.kind !== 'single') throw new Error(single.kind)
    expect(single.breakdown.ruleLayer.malformed).toBe(1)
    const row = all.rows.find(r => r.workspacePath === B)!
    expect(row.issueSummary).toContain('malformed 1')
    expect(row.score).toBe(single.score)
  })

  it('一个项目读取抛错：调用不报错，这一行照出、标明这次没读全，不显示健康；别的项目的分数和没出错时相同', async () => {
    const e = await allEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    await e.store.create(record({ id: 'mem_a1', scope: 'workspace', workspacePath: A }))
    await e.store.create(record({ id: 'mem_b1', scope: 'workspace', workspacePath: B }))
    const before = await e.healthAll()
    // 存储边界：读 B 这一层时抛错
    const readRaw = e.store.readRaw.bind(e.store)
    e.store.readRaw = async (scope, opts) => {
      if (scope?.kind === 'workspace' && scope.workspacePath === B) throw new Error('读盘失败')
      return readRaw(scope, opts)
    }
    const after = await e.healthAll()
    expect(after.rows.map(nameOf)).toEqual(['global', A, B])
    const rowB = after.rows.find(r => r.workspacePath === B)!
    expect(rowB.isReadComplete).toBe(false)
    expect(after.rows.filter(r => r.workspacePath !== B).every(r => r.isReadComplete === undefined)).toBe(true)
    for (const name of ['global', A]) {
      const [was, now] = [before.rows.find(r => nameOf(r) === name)!, after.rows.find(r => nameOf(r) === name)!]
      expect([now.score, now.tier]).toEqual([was.score, was.tier])
    }
    const text = renderHealthResult(after)
    const line = text.split('\n').find(l => l.startsWith(`- ${B}：`))!
    expect(line).toContain('这次没读全')
    expect(line).not.toContain(TIER_LABEL.green)
    // 没有目录说明时只叫人看各行；有目录说明时一并指过去
    expect(after.directoryNotes).toEqual([])
    expect(text).toContain('1 个范围这次没读全（见各行），处理后再运行一次 memory_health')
    const withNote = renderHealthResult({ ...after, directoryNotes: [{ code: 'dir-unreadable', level: 'info', text: '读不出这个目录', path: `${B}/.memory` }] })
    expect(withNote).toContain('1 个范围这次没读全（见各行和目录说明），处理后再运行一次 memory_health')
  })

  it('同一份库：memory_health 全库和 memory_scan 全库列出的项目相同', async () => {
    const e = await allEnv()
    await e.store.create(record({ id: 'mem_g1' }))
    await e.store.create(record({ id: 'mem_a1', scope: 'workspace', workspacePath: A }))
    await e.brokenProject(B)
    expect((await e.healthAll()).rows.map(nameOf)).toEqual((await e.scanAll()).rows.map(nameOf))
  })
})
