import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { fakeExec } from '../helpers/exec.ts'
import { executeScan, renderScanResult, type ScanToolDeps, type ScanArgs, type SingleScanResult } from '../../src/tools/scan.ts'
import { GLOBAL_CACHE_KEY, scoreScope } from '../../src/governance/scope-health.ts'
import { prereadScopes } from '../../src/tools/scope-preread.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { MODEL_UNAVAILABLE_HOST_CODES } from '../../src/base/shapes.ts'
import { hostSemanticLlm } from '../../src/hosts/dsh/host-llm.ts'
import { MemoryStore } from '../../src/store.ts'
import { PendingDecisionsStore, conflictFingerprint } from '../../src/governance/decisions.ts'
import { type CasKvTable } from '../../src/kv-table.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { checkupKey } from '../../src/gui/contract.ts'
import type { CheckupRecord } from '../../src/storage/schema.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { type PendingDecision, type ScanCacheEntry } from '../../src/governance/schema.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { instructionFixture, instructionsOf, noInstructions, withRenderedInstructions } from '../helpers/instructions.ts'
import type { ScanNote } from '../../src/tools/scan.ts'
import { scopeCacheKey, type Scope } from '../../src/scope.ts'

/** host 只给要换的方法，其余用无会话的缺省。 */
type DepsOverrides = Partial<Omit<ScanToolDeps, 'host'>> & { host?: Partial<ScanToolDeps['host']> }

function makeDeps(overrides: DepsOverrides = {}): ScanToolDeps {
  const { host, ...rest } = overrides
  return {
    store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()),
    registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
    decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()),
    cache: new InMemoryKvTable<ScanCacheEntry>(),
    instructions: noInstructions,
    now: () => 9000,
    ...rest,
    host: { contextOf: async () => ({ workspacePath: undefined }), llmOf: () => null, ...host },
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

/** 单层扫描断言助手：结果必须是 single 形态。 */
async function scanSingle(args: ScanArgs, deps: ScanToolDeps): Promise<SingleScanResult> {
  const r = await executeScan(args, deps, fakeExec())
  if (r.kind !== 'single') throw new Error(`expected single, got ${r.kind}`)
  return r
}

const conflictLlm = {
  complete: async () => JSON.stringify({
    findings: [{ type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: '互相矛盾', suggestedAction: '请裁决' }],
  }),
}

describe('executeScan 单层模式', () => {
  it('layers=rule：只跑规则层，不碰 LLM、不写缓存', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => ({ complete: async () => { throw new Error('不该被调') } }) } })
    await deps.store.put(record({ id: 'mem_exp', validTo: 100 }))
    const r = await scanSingle({ layers: 'rule' }, deps)
    expect(r.findings.map(f => f.type)).toEqual(['expired'])
    expect(r.semanticCachedAt).toBeNull()
    expect(r.stats.scanned).toBe(1)
    expect(r.stats.issues).toBe(1)
  })

  it('默认口径=当前 workspace 的可见集合（host.contextOf），无 workspace 会话退到 global 层', async () => {
    const deps = makeDeps({ host: { contextOf: async () => ({ workspacePath: '/proj' }) } })
    await deps.store.put(record({ id: 'mem_ws', scope: 'workspace', workspacePath: '/proj' }))
    await deps.store.put(record({ id: 'mem_g' }))
    await deps.store.put(record({ id: 'mem_other', scope: 'workspace', workspacePath: '/elsewhere' }))
    const r = await scanSingle({ layers: 'rule' }, deps)
    expect(r.layer).toBe('workspace')
    expect(r.workspacePath).toBe('/proj')
    expect(r.stats.scanned).toBe(2) // visible = 本项目 + global，不含别的项目

    const globalDeps = makeDeps()
    await globalDeps.store.put(record({ id: 'mem_g' }))
    await globalDeps.store.put(record({ id: 'mem_other', scope: 'workspace', workspacePath: '/elsewhere' }))
    const g = await scanSingle({ layers: 'rule' }, globalDeps)
    expect(g.layer).toBe('global')
    expect(g.stats.scanned).toBe(1) // 无 cwd 会话只看 global 层
  })

  it('LLM 抛异常时 layers=full 仍返回规则层结果', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => ({ complete: async () => { throw new Error('boom') } }) } })
    await deps.store.put(record({ id: 'mem_exp', validTo: 100 }))
    // 过期的记忆不进内容检查，另放一条在有效期内的，内容检查才有要发的批
    await deps.store.put(record({ id: 'mem_live' }))
    const r = await scanSingle({}, deps)
    expect(r.findings.map(f => f.type)).toContain('expired')
    expect(r.notes.map(n => n.code)).toContain('semantic-failed')
  })

  it('layers=full：语义层结果写缓存（global 层缓存键）、conflict 进待决账本', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => conflictLlm } })
    await deps.store.put(record({ id: 'mem_a', content: '用 pnpm' }))
    await deps.store.put(record({ id: 'mem_b', content: '用 npm' }))
    const r = await scanSingle({}, deps)
    expect(r.findings.some(f => f.type === 'conflict')).toBe(true)
    expect(r.pendingDecisions.created).toBe(1)
    expect(await deps.decisions.list()).toHaveLength(1)
    const cached = (await deps.cache.get(GLOBAL_CACHE_KEY))!
    expect(cached.scannedAt).toBe(9000)
    expect(cached.findings).toHaveLength(1)
    expect(r.semanticCachedAt).toBe(9000)
    // 待决项 id 必须透出，否则 memory_confirm resolve 无法定位（decisionId 不可达）
    expect(r.pendingDecisions.items).toHaveLength(1)
    const item = r.pendingDecisions.items[0]
    expect(item.id).toMatch(/^pd_/)
    expect(item.memoryIds.sort()).toEqual(['mem_a', 'mem_b'])
    expect(item.summary).toBe('互相矛盾')
    expect(item.isNew).toBe(true)
  })

  it('同一冲突再次 scan 不重复建待决项（existing 计数），items 仍带该 id 但 isNew=false', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => conflictLlm } })
    await deps.store.put(record({ id: 'mem_a' }))
    await deps.store.put(record({ id: 'mem_b' }))
    const r1 = await scanSingle({}, deps)
    const firstId = r1.pendingDecisions.items[0].id
    const r2 = await scanSingle({}, deps)
    expect(r2.pendingDecisions.created).toBe(0)
    expect(r2.pendingDecisions.existing).toBe(1)
    expect(await deps.decisions.list()).toHaveLength(1)
    expect(r2.pendingDecisions.items).toHaveLength(1)
    expect(r2.pendingDecisions.items[0].id).toBe(firstId)
    expect(r2.pendingDecisions.items[0].isNew).toBe(false)
  })

  it('llm 为 null 时语义层跳过并留 note', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_a' }))
    const r = await scanSingle({}, deps)
    expect(r.notes.map(n => n.code)).toContain('semantic-unavailable')
  })

  it('语义分析两次解析失败：failed note，缓存不写', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => ({ complete: async () => '不是 JSON' }) } })
    await deps.store.put(record({ id: 'mem_a' }))
    const r = await scanSingle({}, deps)
    expect(r.notes.map(n => n.code)).toContain('semantic-failed')
    expect(await deps.cache.get(GLOBAL_CACHE_KEY)).toBeUndefined()
  })

  it('scope 限定时按 visible 语义扫描（global + 该 workspace），stats.clean 为无问题记忆数', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_w', scope: 'workspace', workspacePath: '/a', validTo: 1 }))
    await deps.store.put(record({ id: 'mem_g', scope: 'global', validTo: 1 }))
    await deps.store.put(record({ id: 'mem_other', scope: 'workspace', workspacePath: '/b', validTo: 1 }))
    await deps.store.put(record({ id: 'mem_ok', scope: 'workspace', workspacePath: '/a' }))
    const r = await scanSingle({ scope: '/a', layers: 'rule' }, deps)
    // global 记忆在该 workspace 同样生效，必须纳入；别的 workspace 的不纳入
    expect(r.stats.scanned).toBe(3)
    expect(r.findings.map(f => f.memoryIds[0]).sort()).toEqual(['mem_g', 'mem_w'])
    expect(r.stats.clean).toBe(1)
  })

  it('规则层扫描输出包含 malformed finding；空 memoryIds 不影响 stats.clean', async () => {
    const { root, store } = await fileBackedStore({ [`${GLOBAL_DIR}/broken.md`]: '---\ntype: preference\n---\n\n缺 name\n' })
    const deps = makeDeps({ store })
    await deps.store.put(record({ id: 'mem_ok' }))
    const r = await scanSingle({ layers: 'rule' }, deps)
    const malformed = r.findings.find(f => f.type === 'malformed')
    expect(malformed).toBeDefined()
    expect(malformed!.memoryIds).toEqual([])
    expect(malformed!.summary).toContain(join(root, GLOBAL_DIR, 'broken.md'))
    // malformed 无对应记录，memoryIds 为空，不进 problemIds——mem_ok 仍算 clean
    expect(r.stats.clean).toBe(1)
    expect(r.stats.issues).toBe(1)
  })

  it('规则层扫描对断掉的记忆文件链接写出 malformed 发现：说明带完整路径和原因，建议是用户要求时帮着处理、删除前先确认', async () => {
    const { root, store } = await fileBackedStore({})
    await mkdir(join(root, GLOBAL_DIR), { recursive: true })
    const link = join(root, GLOBAL_DIR, 'linked.md')
    await symlink(join(root, 'gone.md'), link)
    const r = await scanSingle({ layers: 'rule' }, makeDeps({ store }))
    const malformed = r.findings.filter(f => f.type === 'malformed')
    expect(malformed.map(f => f.summary)).toEqual([`记忆文件读不出：符号链接指向的文件不在 / Symbolic link target is missing：${link} → ${join(root, 'gone.md')}`])
    expect(malformed[0]!.suggestedAction).toContain('用户要求处理时')
    expect(malformed[0]!.suggestedAction).toContain('先向用户确认')
    expect(malformed[0]!.suggestedAction).toContain('提醒一次')
  })

  it('手建文件的 supersedes 里写着密钥：孤儿说明遮盖它，扫描结果和渲染文字里都没有明文', async () => {
    const { store } = await fileBackedStore({
      [`${GLOBAL_DIR}/hand.md`]: encodeRecord(record({ id: 'mem_hand', supersedes: [FAKE_SECRET.sk, 'password=hunter2hunter2'] }), {}),
    })
    const r = await scanSingle({ layers: 'rule' }, makeDeps({ store }))
    const orphan = r.findings.find(f => f.type === 'orphan')
    expect(orphan?.summary).toContain(SECRET_MASK)
    const shown = JSON.stringify(r) + renderScanResult(r)
    expect(shown).not.toContain(FAKE_SECRET.sk)
    expect(shown).not.toContain('hunter2hunter2')
  })

  it('layers=semantic 且无 llm 时如实说明未执行任何检测', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_a' }))
    const r = await scanSingle({ layers: 'semantic' }, deps)
    expect(r.findings).toEqual([])
    expect(r.notes.map(n => n.code)).toContain('no-layer-executed')
  })

  it('语义分析失败时不覆盖已有的好缓存', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => ({ complete: async () => '不是 JSON' }) } })
    await deps.store.put(record({ id: 'mem_a' }))
    await deps.cache.put(GLOBAL_CACHE_KEY, {
      id: GLOBAL_CACHE_KEY, scannedAt: 500, scope: 'global',
      findings: [{ type: 'unclear', layer: 'semantic', severity: 'info', memoryIds: ['mem_a'], summary: '旧发现', suggestedAction: 'a' }],
    })
    const r = await scanSingle({}, deps)
    expect(r.notes.map(n => n.code)).toContain('semantic-failed')
    const cached = (await deps.cache.get(GLOBAL_CACHE_KEY))!
    expect(cached.scannedAt).toBe(500)
    expect(cached.findings[0].summary).toBe('旧发现')
    expect(r.semanticCachedAt).toBe(500)
  })

  it('垂直冲突把 baselineRef 带进待决账本；横向冲突则该键完全不存在', async () => {
    const verticalLlm = {
      complete: async () => JSON.stringify({
        findings: [{ type: 'conflict', memoryIds: ['mem_a'], rule: 'R1', baselineRef: 'AGENTS.md：包管理', summary: '与基线矛盾', suggestedAction: '裁决' }],
      }),
    }
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => verticalLlm }, instructions: instructionsOf({ global: '包管理' }) })
    await deps.store.put(record({ id: 'mem_a' }))
    await scanSingle({}, deps)
    const entry = (await deps.decisions.list())[0]
    expect(entry.baselineRef).toBe('AGENTS.md：包管理')

    // 横向冲突：baselineRef 键必须整个不存在，不能是值为 undefined 的键
    const deps2 = makeDeps({ host: { llmOf: (_exec: unknown) => conflictLlm } })
    await deps2.store.put(record({ id: 'mem_a' }))
    await deps2.store.put(record({ id: 'mem_b' }))
    await scanSingle({}, deps2)
    expect(Object.keys((await deps2.decisions.list())[0])).not.toContain('baselineRef')
  })

  it('记忆超出一批的预算：分批检查，note 带 semantic-batched 与批数，每条都查过，语义层照常完成', async () => {
    const users: string[] = []
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => ({ complete: async ({ user }) => { users.push(user); return JSON.stringify({ findings: [] }) } }) } })
    // 每条约 6,000 token，六条装不进一批
    for (let i = 0; i < 6; i++) await deps.store.put(record({ id: `mem_${i}`, content: '记'.repeat(10_000) }))
    const r = await scanSingle({ layers: 'semantic' }, deps)
    expect(users.length).toBeGreaterThan(1)
    expect(r.semanticBatches).toBe(users.length)
    expect(r.notes.find(n => n.code === 'semantic-batched')?.text).toContain(`分 ${users.length} 批`)
    // 自身检查前两批各查一遍，后续待比允许跨批重复。小类型的十五对都要同屏。
    const batches = users.map(u => [...u.matchAll(/^- id=(mem_\d+)/gm)].map(m => m[1]))
    const ids = ['mem_0', 'mem_1', 'mem_2', 'mem_3', 'mem_4', 'mem_5']
    expect(batches.slice(0, 2).flat().sort()).toEqual(ids)
    for (const batch of batches) {
      expect(new Set(batch).size).toBe(batch.length)
      expect(batch.length).toBeLessThanOrEqual(4)
      expect(batch.every(id => ids.includes(id))).toBe(true)
    }
    for (const [i, id] of ids.entries()) for (const other of ids.slice(i + 1)) {
      expect(batches.some(batch => batch.includes(id) && batch.includes(other))).toBe(true)
    }
    expect(r.semanticCachedAt).toBe(9000)
  })

  it('层里没有记忆：不调用模型，按没有发现的成功扫描写缓存，不带用量', async () => {
    let calls = 0
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => ({ complete: async () => { calls++; return JSON.stringify({ findings: [] }) } }) } })
    const r = await scanSingle({ layers: 'semantic' }, deps)
    expect(calls).toBe(0)
    expect(r.notes.map(n => n.code)).not.toContain('semantic-failed')
    expect(r.semanticCachedAt).toBe(9000)
    expect(await deps.cache.get(GLOBAL_CACHE_KEY)).toMatchObject({ scannedAt: 9000, findings: [] })
    expect(r).not.toHaveProperty('usageTokens')
  })

  it('小库不分批：调用一次，没有分批说明、不带批数', async () => {
    let calls = 0
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => ({ complete: async () => { calls++; return JSON.stringify({ findings: [] }) } }) } })
    for (let i = 0; i < 250; i++) await deps.store.put(record({ id: `mem_${i}` }))
    const r = await scanSingle({ layers: 'semantic' }, deps)
    expect(calls).toBe(1)
    expect(r.notes.map(n => n.code)).not.toContain('semantic-batched')
    expect(r).not.toHaveProperty('semanticBatches')
  })

  it('用量：宿主报的 usage 合计进结果（含重试）；宿主没报时不带用量', async () => {
    let n = 0
    const metered: SemanticLlm = {
      complete: async (_input, _signal, onUsage) => { n++; onUsage?.(1000 + n); return n === 1 ? '不是 JSON' : JSON.stringify({ findings: [] }) },
    }
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => metered } })
    await deps.store.put(record({ id: 'mem_a' }))
    expect((await scanSingle({}, deps)).usageTokens).toBe(1001 + 1002)
    const silent = makeDeps({ host: { llmOf: (_exec: unknown) => ({ complete: async () => JSON.stringify({ findings: [] }) }) } })
    await silent.store.put(record({ id: 'mem_a' }))
    expect(await scanSingle({}, silent)).not.toHaveProperty('usageTokens')
  })

  it('给模型看的文字不写用量', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => ({ complete: async (_input, _signal, onUsage) => { onUsage?.(6800); return JSON.stringify({ findings: [] }) } }) } })
    await deps.store.put(record({ id: 'mem_a' }))
    const r = await scanSingle({}, deps)
    expect(r.usageTokens).toBe(6800)
    expect(renderScanResult(r)).not.toMatch(/6800|6,800|token/)
  })
})

// 子 agent 写入的待确认记录在体检里和普通记录一样可见；两条待确认记录的分歧由语义层的成对冲突检测列出（同一批里才检得出）
describe('executeScan × 待确认记录', () => {
  const pending = (id: string, content: string, partial: Parameters<typeof record>[0] = {}) =>
    record({ id, content, delegation: { sessionId: `sub-${id}`, depth: 1, parentSessionId: 'main' }, ...partial })

  it('规则层：待确认记录照常扫描、照常报问题', async () => {
    const deps = makeDeps()
    await deps.store.put(pending('mem_exp', '过期的观察', { validTo: 100 }))
    await deps.store.put(pending('mem_ok', '有效的观察'))
    const r = await scanSingle({ layers: 'rule' }, deps)
    expect(r.stats.scanned).toBe(2)
    expect(r.findings.map(f => [f.type, f.memoryIds[0]])).toEqual([['expired', 'mem_exp']])
  })

  it('语义层：两条待确认记录进同一批模型输入，模型报的冲突照常落待决账本', async () => {
    const users: string[] = []
    const deps = makeDeps({
      host: { llmOf: (_exec: unknown) => ({
        complete: async ({ user }) => {
          users.push(user)
          return JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: '两个子级说法相反', suggestedAction: '请裁决' }] })
        },
      }) },
    })
    await deps.store.put(pending('mem_a', '构建用 pnpm'))
    await deps.store.put(pending('mem_b', '构建用 npm'))
    const r = await scanSingle({ layers: 'semantic' }, deps)
    expect(users).toHaveLength(1)
    expect(users[0]).toContain('id=mem_a')
    expect(users[0]).toContain('id=mem_b')
    expect(r.pendingDecisions.created).toBe(1)
    const [decision] = await deps.decisions.list()
    expect([...decision!.memoryIds].sort()).toEqual(['mem_a', 'mem_b'])
    expect(decision!.summary).toBe('两个子级说法相反')
  })
})

describe('executeScan 全库体检', () => {
  /** 语义扫描与跨项目重复分析共用一个 llm：按 prompt 特征分流。 */
  const checkupLlm = {
    complete: async ({ system }: { system: string; user: string }) =>
      system.includes('global 缺位')
        ? JSON.stringify({ duplicates: [{ topic: '包管理用 pnpm', workspaces: ['/proj-a', '/proj-b'], suggestion: '提炼一条 global 偏好' }] })
        : JSON.stringify({ findings: [] }),
  }

  async function seedTwoWs(deps: ScanToolDeps) {
    await deps.store.put(record({ id: 'mem_a1', scope: 'workspace', workspacePath: '/proj-a', content: '包管理用 `pnpm`', globalCandidate: true }))
    await deps.store.put(record({ id: 'mem_b1', scope: 'workspace', workspacePath: '/proj-b', content: '这里也用 `pnpm`' }))
    await deps.store.put(record({ id: 'mem_g1' }))
  }

  it('scopes 列表：逐 workspace + global 各自扫描计分，语义缓存按作用域分别写', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => checkupLlm } })
    await seedTwoWs(deps)
    const r = await executeScan({ scopes: ['/proj-a', '/proj-b'] }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.rows.map(row => row.layer === 'global' ? 'global' : row.workspacePath)).toEqual(['global', '/proj-a', '/proj-b'])
    expect(r.rows.every(row => row.tier === 'green')).toBe(true)
    expect((await deps.cache.get('cache_/proj-a'))?.scannedAt).toBe(9000)
    expect((await deps.cache.get('cache_/proj-b'))?.scannedAt).toBe(9000)
    expect((await deps.cache.get(GLOBAL_CACHE_KEY))?.scannedAt).toBe(9000)
  })


  it('跨项目重复分析输出无法解析：note 带 cross-ws-failed，退用实体聚类', async () => {
    const brokenCrossLlm = {
      complete: async ({ system }: { system: string; user: string }) =>
        system.includes('global 缺位') ? '不是 JSON' : JSON.stringify({ findings: [] }),
    }
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => brokenCrossLlm } })
    await seedTwoWs(deps)
    const r = await executeScan({ scope: 'all' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.notes.map(n => n.code)).toContain('cross-ws-failed')
    expect(r.duplicates.via).toBe('entity')
  })

  it('用量：各层语义检查与跨项目重复检查的 usage 合计；分批的层批数相加', async () => {
    const calls: string[] = []
    const metered: SemanticLlm = {
      complete: async ({ system }, _signal, onUsage) => {
        const isCross = system.includes('global 缺位')
        calls.push(isCross ? 'cross' : 'semantic')
        onUsage?.(isCross ? 500 : 100)
        return isCross ? JSON.stringify({ duplicates: [] }) : JSON.stringify({ findings: [] })
      },
    }
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => metered } })
    await seedTwoWs(deps)
    // /proj-b 记忆多到要分批
    for (let i = 0; i < 6; i++) await deps.store.put(record({ id: `mem_big${i}`, scope: 'workspace', workspacePath: '/proj-b', content: '记'.repeat(10_000) }))
    const r = await executeScan({ scope: 'all' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    const semanticCalls = calls.filter(c => c === 'semantic').length
    expect(calls.filter(c => c === 'cross')).toHaveLength(1)
    expect(r.usageTokens).toBe(semanticCalls * 100 + 500)
    // /proj-a、global 各一批，/proj-b 分了批
    expect(r.semanticBatches).toBe(semanticCalls - 2)
    const batched = r.notes.filter(n => n.code === 'semantic-batched')
    expect(batched).toHaveLength(1)
    expect(batched[0]!.text).toContain('/proj-b')
  })

  it('scope=all 自动枚举库里的全部 workspace', async () => {
    const deps = makeDeps()
    await seedTwoWs(deps)
    const r = await executeScan({ scope: 'all', layers: 'rule' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.rows).toHaveLength(3)
  })

  it('global 视角一：候选按 workspace 聚合 + 跨项目重复主题（语义层）', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => checkupLlm } })
    await seedTwoWs(deps)
    const r = await executeScan({ scope: 'all' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.promoteCandidates.total).toBe(1)
    expect(r.promoteCandidates.byWorkspace[0].workspacePath).toBe('/proj-a')
    expect(r.duplicates.via).toBe('semantic')
    expect(r.duplicates.items[0].topic).toBe('包管理用 pnpm')
    expect(r.duplicates.items[0].workspaces).toEqual(['/proj-a', '/proj-b'])
  })

  it('全量体检：提升候选的摘要手改进高危密钥，按项目聚合的候选只给遮盖后的文字', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_c', scope: 'workspace', workspacePath: '/proj-a', globalCandidate: true, summary: `候选 ${FAKE_SECRET.github}` }))
    const r = await executeScan({ scope: 'all', layers: 'rule' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.promoteCandidates.byWorkspace).toEqual([{ workspacePath: '/proj-a', items: [{ id: 'mem_c', summary: `候选 ${SECRET_MASK}` }] }])
    expect(renderScanResult(r)).not.toContain(FAKE_SECRET.github)
  })

  it('无 LLM 时跨项目重复退用实体聚类保底（疑似级）', async () => {
    const deps = makeDeps()
    await seedTwoWs(deps)
    const r = await executeScan({ scope: 'all', layers: 'rule' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.duplicates.via).toBe('entity')
    expect(r.duplicates.items[0].topic).toBe('pnpm')  // 反引号实体在两个 ws 出现且 global 缺位
  })

  it('单层 malformed 按所在目录归层，与 memory_health 同口径', async () => {
    const { store } = await fileBackedStore({
      [`${workspaceDirName('/proj-a')}/bad.md`]: '没有 frontmatter\n',
      [`${GLOBAL_DIR}/gbad.md`]: '没有 frontmatter\n',
      [`${workspaceDirName('/elsewhere')}/other.md`]: '没有 frontmatter\n',
    }, ['/proj-a', '/elsewhere'])
    const deps = makeDeps({ store, host: { contextOf: async () => ({ workspacePath: '/proj-a' }) } })
    await deps.store.put(record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj-a' }))
    const r = await scanSingle({ layers: 'rule' }, deps)
    expect(r.findings.filter(f => f.type === 'malformed')).toHaveLength(1)
    expect(r.findings.find(f => f.type === 'malformed')!.summary).toContain('bad.md')
  })

  it('体检的 created/existing 从去重后的待决项派生：同一垂直冲突在多个作用域重复扫到不虚增', async () => {
    const verticalLlm = {
      complete: async ({ user }: { system: string; user: string }) =>
        user.includes('mem_g1')
          ? JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['mem_g1'], rule: 'R1', baselineRef: 'AGENTS.md：规则', summary: '与基线矛盾', suggestedAction: '裁决' }] })
          : JSON.stringify({ findings: [] }),
    }
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => verticalLlm }, instructions: instructionsOf({ global: '基线' }) })
    await seedTwoWs(deps)
    const first = await executeScan({ scope: 'all' }, deps, fakeExec())
    if (first.kind !== 'checkup') throw new Error(first.kind)
    // mem_g1 在两个 ws 的 visible 集合里也被模型报出，全局记忆的垂直冲突只在全局这一轮挂账，收敛为一条
    expect(first.pendingDecisions.items).toHaveLength(1)
    expect(first.pendingDecisions.created).toBe(1)
    expect(first.pendingDecisions.existing).toBe(0)
    const second = await executeScan({ scope: 'all' }, deps, fakeExec())
    if (second.kind !== 'checkup') throw new Error(second.kind)
    expect(second.pendingDecisions.created).toBe(0)
    expect(second.pendingDecisions.existing).toBe(1)
  })

  it('体检收尾清理孤儿语义缓存：废弃 workspace 与历史遗留键被删，现存的保留', async () => {
    const deps = makeDeps({ store: (await fileBackedStore({})).store })
    await seedTwoWs(deps)
    await deps.cache.put('cache_/gone-ws', { id: 'cache_/gone-ws', scannedAt: 1, scope: '/gone-ws', findings: [] })
    await deps.cache.put('cache_all', { id: 'cache_all', scannedAt: 1, scope: 'all', findings: [] })
    await deps.cache.put('cache_/proj-a', { id: 'cache_/proj-a', scannedAt: 1, scope: '/proj-a', findings: [] })
    await executeScan({ scope: 'all', layers: 'rule' }, deps, fakeExec())
    expect(await deps.cache.get('cache_/gone-ws')).toBeUndefined()
    expect(await deps.cache.get('cache_all')).toBeUndefined()
    expect(await deps.cache.get('cache_/proj-a')).toBeDefined()
  })

  it('项目记忆全在最近删除时跑全库体检：记忆根下它的目录还在，语义缓存留着（和体检记录、自动体检设置同一口径）', async () => {
    const deps = makeDeps({ store: (await fileBackedStore({})).store })
    await seedTwoWs(deps)
    const kept = { id: 'cache_/proj-a', scannedAt: 1, scope: '/proj-a', findings: [], isTrackedByCheckups: true }
    await deps.cache.put('cache_/proj-a', kept)
    expect(await deps.store.softDelete({ id: 'mem_a1', workspacePath: '/proj-a' })).toBe(true)
    await executeScan({ scope: 'all', layers: 'rule' }, deps, fakeExec())
    expect(await deps.cache.get('cache_/proj-a')).toEqual(kept)
  })

  /** 全库体检收尾清缓存按「项目真正删掉」判断：记忆根和项目路径用真实临时目录，用例结束删掉。 */
  async function cleanupCase(project: (parent: string) => Promise<string>, opts: { midScan?: boolean } = {}) {
    const parent = await mkdtemp(join(tmpdir(), 'pm-scan-folder-'))
    roots.push(parent)
    const deps = makeDeps({ store: (await fileBackedStore({})).store })
    await seedTwoWs(deps)
    const ws = await project(parent)
    const key = scopeCacheKey({ kind: 'workspace', workspacePath: ws })
    const entry = { id: key, scannedAt: 1, scope: ws, findings: [], isTrackedByCheckups: true }
    if (opts.midScan === true) {
      // 列完目录之后另一个会话写进这个项目的第一条记忆、给它写了语义缓存：这次的目录清单里没有它
      const listDirs = deps.store.listWorkspaceDirs.bind(deps.store)
      deps.store.listWorkspaceDirs = async () => {
        const listing = await listDirs()
        deps.store.listWorkspaceDirs = listDirs
        await deps.store.put(record({ id: 'mem_new', scope: 'workspace', workspacePath: ws }))
        await deps.cache.put(key, entry)
        return listing
      }
    } else {
      await deps.cache.put(key, entry)
    }
    await executeScan({ scope: 'all', layers: 'rule' }, deps, fakeExec())
    return { cached: await deps.cache.get(key), entry }
  }

  it('全库体检收尾：项目文件夹还在、记忆根下没有它的目录（还没有自己的记忆），语义缓存留着', async () => {
    const { cached, entry } = await cleanupCase(async parent => parent)
    expect(cached).toEqual(entry)
  })

  it('全库体检收尾：项目文件夹没了、上级文件夹还在，算真正删掉，语义缓存清掉', async () => {
    const { cached } = await cleanupCase(async parent => join(parent, 'gone'))
    expect(cached).toBeUndefined()
  })

  it('全库体检收尾：项目文件夹和上级都不在（像外接盘没挂载），分不清是不是删掉了，语义缓存留着', async () => {
    const { cached, entry } = await cleanupCase(async parent => join(parent, 'volume', 'proj'))
    expect(cached).toEqual(entry)
  })

  it('全库体检收尾：扫描列完目录之后才建的项目，刚写的语义缓存留着', async () => {
    const { cached, entry } = await cleanupCase(async parent => {
      const dir = join(parent, 'new')
      await mkdir(dir)
      return dir
    }, { midScan: true })
    expect(cached).toEqual(entry)
  })

  it('global 视角二：同一 global 记忆被 ≥2 个项目反对时聚合高亮', async () => {
    const deps = makeDeps()
    await seedTwoWs(deps)
    await deps.decisions.upsert({ memoryIds: ['mem_g1', 'mem_a1'], summary: '' }, 500)
    await deps.decisions.upsert({ memoryIds: ['mem_g1', 'mem_b1'], summary: '' }, 500)
    const r = await executeScan({ scope: 'all', layers: 'rule' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.crossLayerConflicts).toHaveLength(1)
    expect(r.crossLayerConflicts[0].globalId).toBe('mem_g1')
    expect(r.crossLayerConflicts[0].workspaces).toEqual(['/proj-a', '/proj-b'])
    const text = renderScanResult(r)
    expect(text).toContain(r.crossLayerConflicts[0].globalId) // 冲突段落带真实 global id，而非锁定整句
  })

  it('用户在首个 workspace 语义扫描期间取消：抛 AbortError，剩余 workspace 不再调 LLM，无新缓存/待决', async () => {
    const controller = new AbortController()
    const calls: string[] = []
    const abortingLlm = {
      complete: async ({ user }: { system: string; user: string }): Promise<string> => {
        calls.push(user)
        controller.abort()
        throw new DOMException('memory_scan cancelled', 'AbortError')
      },
    }
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => abortingLlm } })
    await seedTwoWs(deps)
    await expect(executeScan({ scopes: ['/proj-a', '/proj-b'] }, deps, fakeExec({ signal: controller.signal })))
      .rejects.toThrow(/cancel|abort/i)
    // 首个 workspace 之外不再调用 LLM（语义 + 跨项目重复都未触及）
    expect(calls).toHaveLength(1)
    // 取消发生在写入前：scan_cache 与 pending_decisions 无新增
    expect(await deps.cache.list()).toHaveLength(0)
    expect(await deps.decisions.list()).toHaveLength(0)
  })

  it('layers=rule 体检不发跨项目重复的 LLM 调用，退用实体聚类保底', async () => {
    let calls = 0
    const countingLlm = { complete: async (): Promise<string> => { calls++; return '{"duplicates":[]}' } }
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => countingLlm } })
    await seedTwoWs(deps)
    const r = await executeScan({ scope: 'all', layers: 'rule' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(calls).toBe(0)
    expect(r.duplicates.via).toBe('entity')
  })

  it('never-aborted signal 与不传 signal 结果一致', async () => {
    const emptyLlm = { complete: async (): Promise<string> => '{"findings":[]}' }
    const seed = async (deps: ScanToolDeps) => {
      await deps.store.put(record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj', content: '用 pnpm' }))
    }
    const depsNoSignal = makeDeps({ host: { llmOf: (_exec: unknown) => emptyLlm } })
    await seed(depsNoSignal)
    const withoutSignal = await executeScan({ scope: '/proj' }, depsNoSignal, fakeExec())

    const depsSignal = makeDeps({ host: { llmOf: (_exec: unknown) => emptyLlm } })
    await seed(depsSignal)
    const withSignal = await executeScan({ scope: '/proj' }, depsSignal, fakeExec({ signal: new AbortController().signal }))

    expect(withSignal).toEqual(withoutSignal)
  })
})

describe('renderScanResult', () => {
  it('待决冲突存在时，render 文本含 pd_ id 与 memory_confirm resolve 提示', async () => {
    const deps = makeDeps({ host: { llmOf: (_exec: unknown) => conflictLlm } })
    await deps.store.put(record({ id: 'mem_a', content: '用 pnpm' }))
    await deps.store.put(record({ id: 'mem_b', content: '用 npm' }))
    const result = await scanSingle({}, deps)
    const text = renderScanResult(result)
    expect(text).toContain(result.pendingDecisions.items[0].id)
    expect(text).toContain('memory_confirm resolve')
    expect(text).toContain(result.pendingDecisions.items[0].summary)
    // 证据下钻提示：裁决前引导回查双方出处，垂直冲突核对基线不回查
    expect(text).toContain('memory_source')
    expect(text).toMatch(/垂直冲突.*基线/)
  })

  it('无待决冲突时，render 不追加待裁决段落', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_a' }))
    const result = await scanSingle({ layers: 'rule' }, deps)
    const text = renderScanResult(result)
    expect(text).not.toContain('待裁决冲突')
  })

  it('globalCandidate 记忆进 promoteCandidates + 渲染建议段（限流折叠）', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    for (let i = 0; i < 6; i++) {
      await store.put(record({ id: `mem_c${i}`, scope: 'workspace', workspacePath: '/a', globalCandidate: true, summary: `候选${i}` }))
    }
    await store.put(record({ id: 'mem_plain', scope: 'workspace', workspacePath: '/a', summary: '普通' }))
    const r = await scanSingle({ scope: '/a', layers: 'rule' }, makeDeps({ store }))
    expect(r.promoteCandidates.items.length).toBe(5)  // PROMOTE_LIMIT 限流
    expect(r.promoteCandidates.more).toBe(1)
    expect(r.promoteCandidates.items.every(c => c.id.startsWith('mem_c'))).toBe(true)
    const text = renderScanResult(r)
    expect(text).toContain('建议提升全局')
    expect(text).toContain('memory_promote')
    expect(text).toContain(`另有 ${r.promoteCandidates.more} 条`) // 折叠计数取自结构化 more
    expect(text).toMatch(/memory_source.*出生语境|出生语境.*memory_source/)  // 提升前核验提示
  })

  it('提升候选的摘要手改进高危密钥：体检报告只给遮盖后的文字', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_c', scope: 'workspace', workspacePath: '/a', globalCandidate: true, summary: `候选 ${FAKE_SECRET.github}` }))
    const r = await scanSingle({ scope: '/a', layers: 'rule' }, makeDeps({ store }))
    expect(r.promoteCandidates.items).toEqual([{ id: 'mem_c', summary: `候选 ${SECRET_MASK}` }])
    expect(renderScanResult(r)).not.toContain(FAKE_SECRET.github)
  })

  it('无 globalCandidate 时 promoteCandidates 为空、不渲染建议段', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_x', scope: 'workspace', workspacePath: '/a', summary: '普通' }))
    const r = await scanSingle({ scope: '/a', layers: 'rule' }, makeDeps({ store }))
    expect(r.promoteCandidates.items).toEqual([])
    expect(renderScanResult(r)).not.toContain('建议提升全局')
  })
})

describe('executeScan 完成记录（上次体检）', () => {
  const quiet: SemanticLlm = { complete: async () => JSON.stringify({ findings: [] }) }
  function withCheckups(overrides: DepsOverrides = {}) {
    const checkups = new CheckupRecordStore(new InMemoryKvTable<CheckupRecord>())
    return { checkups, deps: makeDeps({ checkups, ...overrides, host: { llmOf: () => quiet, ...overrides.host } }) }
  }
  const completed = async (checkups: CheckupRecordStore) =>
    Object.fromEntries((await checkups.list()).map(r => [r.id, r.completed]))

  it('memory_scan 做完内容检查：给扫的范围写发起方为 agent 的完成记录；输出和没有记录表时一样', async () => {
    let clock = 9000
    const { checkups, deps } = withCheckups({ now: () => clock, host: { llmOf: () => ({ complete: async () => { clock = 9500; return '{"findings":[]}' } }) } })
    const plain = makeDeps({ host: { llmOf: () => quiet } })
    for (const d of [deps, plain]) await d.store.put(record({ id: 'mem_p', scope: 'workspace', workspacePath: '/proj' }))
    const r = await executeScan({ scope: '/proj' }, deps, fakeExec())
    expect(await completed(checkups)).toEqual({ [checkupKey({ kind: 'workspace', workspacePath: '/proj' })]: { startedAt: 9000, completedAt: 9500, by: 'agent', coverage: expect.any(Object) } })
    expect(r).toEqual(await executeScan({ scope: '/proj' }, plain, fakeExec()))
  })

  it('没有项目的会话扫的是全局层：写全局的完成记录', async () => {
    const { checkups, deps } = withCheckups()
    await deps.store.put(record({ id: 'mem_g' }))
    await executeScan({}, deps, fakeExec())
    expect(await completed(checkups)).toEqual({ [checkupKey({ kind: 'global' })]: { startedAt: 9000, completedAt: 9000, by: 'agent', coverage: expect.any(Object) } })
  })

  it('全库体检：全局和每个项目各写一条；内容检查失败的那一层不写', async () => {
    const { checkups, deps } = withCheckups({
      host: { llmOf: () => ({ complete: async ({ user }) => { if (user.includes('mem_b')) throw new Error('模型报错'); return '{"findings":[]}' } }) },
    })
    await deps.store.put(record({ id: 'mem_g' }))
    await deps.store.put(record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj-a' }))
    await deps.store.put(record({ id: 'mem_b', scope: 'workspace', workspacePath: '/proj-b' }))
    await executeScan({ scope: 'all' }, deps, fakeExec())
    expect(Object.keys(await completed(checkups)).sort()).toEqual([checkupKey({ kind: 'global' }), checkupKey({ kind: 'workspace', workspacePath: '/proj-a' })].sort())
  })

  it.each([
    ['只跑规则检查', { layers: 'rule' as const }, quiet],
    ['只跑内容检查（没跑规则检查）', { layers: 'semantic' as const }, quiet],
    ['内容检查失败', {}, { complete: async () => { throw new Error('模型报错') } }],
  ])('%s：不写完成记录', async (_name, args, llm) => {
    const { checkups, deps } = withCheckups({ host: { llmOf: () => llm } })
    await deps.store.put(record({ id: 'mem_g' }))
    await executeScan(args, deps, fakeExec())
    expect(await checkups.list()).toEqual([])
  })

  it('拿不到模型：不写完成记录', async () => {
    const { checkups, deps } = withCheckups({ host: { llmOf: () => null } })
    await deps.store.put(record({ id: 'mem_g' }))
    await executeScan({}, deps, fakeExec())
    expect(await checkups.list()).toEqual([])
  })

  it('写完视图后取消：提交点已过，完成记录照写，仍抛出取消', async () => {
    const controller = new AbortController()
    const cache = new InMemoryKvTable<ScanCacheEntry>()
    const aborting: CasKvTable<ScanCacheEntry> = {
      get: k => cache.get(k), list: () => cache.list(), listChecked: () => cache.listChecked(), put: (k, v) => cache.put(k, v), delete: k => cache.delete(k), deleteIf: (k, f) => cache.deleteIf(k, f),
      update: async (k, fn) => { const written = await cache.update(k, fn); controller.abort(); return written },
    }
    const { checkups, deps } = withCheckups({ cache: aborting })
    await deps.store.put(record({ id: 'mem_g' }))
    await expect(executeScan({}, deps, fakeExec({ signal: controller.signal }))).rejects.toThrow()
    expect(await cache.list()).toHaveLength(1)
    expect((await checkups.list()).map(r => r.id)).toEqual(['global'])
  })
})

describe('executeScan scope 校验', () => {
  it('scope 传记忆目录名等未知值：报错并列出已知 workspace 路径，不静默扫错层', async () => {
    const deps = makeDeps({ host: { contextOf: async () => ({ workspacePath: '/proj' }) } })
    await deps.store.put(record({ id: 'mem_w', scope: 'workspace', workspacePath: '/proj' }))
    await deps.store.put(record({ id: 'mem_o', scope: 'workspace', workspacePath: '/other' }))
    const r = await executeScan({ scope: 'proj-alpha-8641b727' }, deps, fakeExec())
    expect(r.kind).toBe('error')
    const text = renderScanResult(r)
    expect(text).toContain('proj-alpha-8641b727')
    expect(text).toContain('/proj')
    expect(text).toContain('/other')
  })

  it('体检 scopes 含未知值：整体报错（不部分扫描），"all" 字面量也不属于 scopes', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_w', scope: 'workspace', workspacePath: '/proj' }))
    const bad = await executeScan({ scopes: ['/proj', 'proj-beta-3fb46caf'] }, deps, fakeExec())
    expect(bad.kind).toBe('error')
    const asAll = await executeScan({ scopes: ['all'] }, deps, fakeExec())
    expect(asAll.kind).toBe('error')
  })

  it('当前会话 workspace 即使还没有记忆也算合法 scope', async () => {
    const deps = makeDeps({ host: { contextOf: async () => ({ workspacePath: '/fresh' }) } })
    await deps.store.put(record({ id: 'mem_g' }))
    const r = await scanSingle({ scope: '/fresh', layers: 'rule' }, deps)
    expect(r.workspacePath).toBe('/fresh')
  })

  it('显式扫别的 workspace：文案标注该路径而非「本项目」', async () => {
    const deps = makeDeps({ host: { contextOf: async () => ({ workspacePath: '/proj' }) } })
    await deps.store.put(record({ id: 'mem_w', scope: 'workspace', workspacePath: '/proj' }))
    await deps.store.put(record({ id: 'mem_o', scope: 'workspace', workspacePath: '/other' }))
    const r = await scanSingle({ scope: '/other', layers: 'rule' }, deps)
    expect(r.workspacePath).toBe('/other')
    expect(r.message).toContain('/other')
    const self = await scanSingle({ scope: '/proj', layers: 'rule' }, deps)
    expect(self.workspacePath).toBe('/proj')
    expect(self.message).not.toContain('/proj') // 自己的 workspace 走「本项目」标签，不带路径
  })
})

describe('executeScan 冲突挂账与进行中的裁决', () => {
  it('语义层跑着的时候用户裁决了这对冲突（败方软删、条目 settled 记快照）：扫描结束不把它反撤成未决', async () => {
    const deps = makeDeps({ host: { contextOf: async () => ({ workspacePath: '/proj' }) } })
    const a = record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj', content: '用 pnpm' })
    const b = record({ id: 'mem_b', scope: 'workspace', workspacePath: '/proj', content: '用 npm' })
    await deps.store.put(a)
    await deps.store.put(b)
    // 第一次扫描挂账
    await scanSingle({}, makeDeps({ ...deps, host: { ...deps.host, llmOf: (_exec: unknown) => conflictLlm } }))
    const [entry] = await deps.decisions.list()
    expect(entry!.memoryIds.sort()).toEqual(['mem_a', 'mem_b'])

    // 第二次扫描：模型调用期间用户「以 A 为准」——条目 settled 记快照、B 软删（confirm 执行器做的事）
    const ruleMidScan: SemanticLlm = {
      complete: async () => {
        await deps.decisions.settle(entry!.id, 'keep-left', 9500, { snapshotId: 'snap_ruling' })
        await deps.store.softDelete(b)
        return JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: '互相矛盾', suggestedAction: '留一条' }] })
      },
    }
    const r = await scanSingle({}, makeDeps({ ...deps, host: { ...deps.host, llmOf: (_exec: unknown) => ruleMidScan } }))
    expect(r.findings.filter(f => f.type === 'conflict')).toEqual([])
    expect(await deps.decisions.list()).toEqual([])
    expect((await deps.decisions.listSettled()).map(d => [d.id, d.settled?.verdict, d.settled?.snapshotId])).toEqual([[entry!.id, 'keep-left', 'snap_ruling']])
  })
})

describe('executeScan 提升候选入账', () => {
  const candidates = async (deps: ScanToolDeps) => (await deps.decisions.list()).filter(d => d.kind === 'promote-candidate')
  const settledCandidates = async (deps: ScanToolDeps) => (await deps.decisions.listSettled()).filter(d => d.kind === 'promote-candidate')
  const atProj = () => makeDeps({ host: { contextOf: async () => ({ workspacePath: '/proj' }) } })

  it('单层扫描：本项目带 globalCandidate 的记忆各挂一条 promote-candidate（memoryIds、workspaces、summary、指纹）；重扫不重复', async () => {
    const deps = atProj()
    await deps.store.put(record({ id: 'mem_c', scope: 'workspace', workspacePath: '/proj', summary: '候选摘要', globalCandidate: true }))
    await deps.store.put(record({ id: 'mem_plain', scope: 'workspace', workspacePath: '/proj' }))
    await scanSingle({ layers: 'rule' }, deps)
    const [entry, ...rest] = await candidates(deps)
    expect(rest).toEqual([])
    expect(entry).toMatchObject({ kind: 'promote-candidate', memoryIds: ['mem_c'], workspaces: ['/proj'], summary: '候选摘要', firstSeenAt: 9000 })
    expect(entry!.fingerprint).toEqual(expect.any(String))

    await scanSingle({ layers: 'rule' }, deps)
    expect((await candidates(deps)).map(d => d.id)).toEqual([entry!.id])
  })

  it('留在本项目（settled keep-local + 清标记）后重扫不重开；同内容再被标记也不重开；内容改了重新提示', async () => {
    const deps = atProj()
    const rec = record({ id: 'mem_c', scope: 'workspace', workspacePath: '/proj', content: '用 pnpm', globalCandidate: true })
    await deps.store.put(rec)
    await scanSingle({ layers: 'rule' }, deps)
    const [entry] = await candidates(deps)
    await deps.decisions.settle(entry!.id, 'keep-local', 9000)
    const { globalCandidate: _flag, ...unflagged } = rec
    await deps.store.put(unflagged)

    await scanSingle({ layers: 'rule' }, deps)
    expect(await candidates(deps)).toEqual([])
    expect((await settledCandidates(deps)).map(d => d.id)).toEqual([entry!.id])

    await deps.store.put(rec) // 模型又标了一次，内容没变
    await scanSingle({ layers: 'rule' }, deps)
    expect(await candidates(deps)).toEqual([])

    await deps.store.put({ ...rec, content: '用 pnpm，锁文件要提交' })
    await scanSingle({ layers: 'rule' }, deps)
    expect((await candidates(deps)).map(d => d.memoryIds)).toEqual([['mem_c']])
    expect(await settledCandidates(deps)).toEqual([])
  })

  it('未决候选的记忆不再是候选（标记被清 / 已提升为全局 / 记忆没了）：重扫移除条目', async () => {
    const deps = atProj()
    const a = record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj', globalCandidate: true })
    const b = record({ id: 'mem_b', scope: 'workspace', workspacePath: '/proj', globalCandidate: true })
    const c = record({ id: 'mem_c', scope: 'workspace', workspacePath: '/proj', globalCandidate: true })
    for (const r of [a, b, c]) await deps.store.put(r)
    await scanSingle({ layers: 'rule' }, deps)
    expect((await candidates(deps)).map(d => d.memoryIds[0]).sort()).toEqual(['mem_a', 'mem_b', 'mem_c'])

    const { globalCandidate: _a, ...aCleared } = a
    await deps.store.put(aCleared)
    const { globalCandidate: _b, workspacePath: _ws, ...bRest } = b
    await deps.store.put({ ...bRest, scope: 'global' })
    await deps.store.put({ ...c, status: 'deleted', deletedAt: 9000 })
    await scanSingle({ layers: 'rule' }, deps)
    expect(await candidates(deps)).toEqual([])
  })

  it('已提升（settled promoted）的记忆又成了本项目候选（被快照恢复回来）：重新回到待处理', async () => {
    const deps = atProj()
    await deps.store.put(record({ id: 'mem_c', scope: 'workspace', workspacePath: '/proj', globalCandidate: true }))
    await scanSingle({ layers: 'rule' }, deps)
    const [entry] = await candidates(deps)
    await deps.decisions.settle(entry!.id, 'promoted', 9000, { snapshotId: 'snap_x' })

    await scanSingle({ layers: 'rule' }, deps)
    expect((await candidates(deps)).map(d => d.id)).toEqual([entry!.id])
  })

  it('语义层跑着的时候用户在 GUI 里点了「提升」：写账本前按项目重读，不拿扫描开头的旧数据把 promoted 反撤成未决', async () => {
    const deps = atProj()
    const rec = record({ id: 'mem_c', scope: 'workspace', workspacePath: '/proj', content: '用 pnpm', globalCandidate: true })
    await deps.store.put(rec)
    await deps.store.put(record({ id: 'mem_d', scope: 'workspace', workspacePath: '/proj', content: '用 npm' }))
    await scanSingle({ layers: 'rule' }, deps)
    const [entry] = await candidates(deps)

    // 语义层调用期间：条目 settled 为 promoted、记忆变 global（commands-pending.ts 的 promote 做的事）
    const promoteMidScan: SemanticLlm = {
      complete: async () => {
        await deps.decisions.settle(entry!.id, 'promoted', 9500, { snapshotId: 'snap_x' })
        const { globalCandidate: _flag, workspacePath, ...rest } = rec
        await deps.store.put({ ...rest, scope: 'global' }, { workspacePath })
        return '{"findings":[]}'
      },
    }
    await scanSingle({}, makeDeps({ ...deps, host: { ...deps.host, llmOf: (_exec: unknown) => promoteMidScan } }))
    expect(await candidates(deps)).toEqual([])
    expect((await settledCandidates(deps)).map(d => [d.id, d.settled?.verdict])).toEqual([[entry!.id, 'promoted']])
  })

  it('全库体检：每个项目的候选都入账；scopes 子集不动其他项目的条目', async () => {
    const deps = makeDeps()
    await deps.store.put(record({ id: 'mem_a1', scope: 'workspace', workspacePath: '/proj-a', globalCandidate: true }))
    await deps.store.put(record({ id: 'mem_b1', scope: 'workspace', workspacePath: '/proj-b', globalCandidate: true }))
    await executeScan({ scope: 'all', layers: 'rule' }, deps, fakeExec())
    expect((await candidates(deps)).map(d => [d.memoryIds[0], d.workspaces]).sort()).toEqual([['mem_a1', ['/proj-a']], ['mem_b1', ['/proj-b']]])

    // proj-b 的记忆没了，但这次只体检 proj-a：proj-b 的条目留着，等扫到它再说
    await deps.store.put(record({ id: 'mem_b1', scope: 'workspace', workspacePath: '/proj-b', status: 'deleted', deletedAt: 9000 }))
    await executeScan({ scopes: ['/proj-a'], layers: 'rule' }, deps, fakeExec())
    expect((await candidates(deps)).map(d => d.memoryIds[0]).sort()).toEqual(['mem_a1', 'mem_b1'])
  })
})

describe('体检后手改记忆文件（「打开文件」直接改，frontmatter 的 updatedAt 不动）', () => {
  const redundancyLlm = {
    complete: async () => JSON.stringify({
      findings: [{ type: 'redundancy', memoryIds: ['mem_a', 'mem_b'], summary: '说的是一回事', suggestedAction: '删一条' }],
    }),
  }

  async function scanned() {
    const { root, store } = await fileBackedStore({
      [`${GLOBAL_DIR}/a.md`]: encodeRecord(record({ id: 'mem_a', name: '甲', content: '包管理用 pnpm' }), {}),
      [`${GLOBAL_DIR}/b.md`]: encodeRecord(record({ id: 'mem_b', name: '乙', content: '统一用 pnpm 装依赖' }), {}),
    })
    const deps = makeDeps({ store, host: { llmOf: (_exec: unknown) => redundancyLlm } })
    await scanSingle({}, deps)
    const redundancy = async () => scoreScope(deps, await prereadScopes(deps, [{ kind: 'global' }], undefined), { kind: 'global' }, 9000)
      .health.counts.redundancy
    return { root, redundancy }
  }

  it('改了其中一条的正文：那次体检的重复建议不再计', async () => {
    const { root, redundancy } = await scanned()
    expect(await redundancy()).toBe(1)
    const path = join(root, GLOBAL_DIR, 'b.md')
    await writeFile(path, (await readFile(path, 'utf8')).replace('统一用 pnpm 装依赖', 'CI 里缓存 node_modules'))
    expect(await redundancy()).toBe(0)
  })

  it('两条都没改：重复建议照常计', async () => {
    const { redundancy } = await scanned()
    expect(await redundancy()).toBe(1)
    expect(await redundancy()).toBe(1)
  })
})

describe('executeScan 模型错误分类（宿主错误码从模型适配层带到说明码）', () => {
  /** 宿主 llm 服务的替身：按宿主真实的流形状，适配器出错时以带 failure 的 error finish 收尾。 */
  const failingHost = (code: string, message: string) => hostSemanticLlm({
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } } as StreamChunk
    },
  }, { provider: 'deepseek', model: 'deepseek-v4-flash' })

  it('宿主的未登录、缺凭据、提供方已删错误码：说明码是 model-unavailable，不是 semantic-failed；带上宿主的码和原话；不写完成记录', async () => {
    // 宿主 0.2.1-rc.2：账号路由 ACCOUNT_SIGN_IN_REQUIRED / ACCOUNT_TOKEN_INVALID，API key 路由 MISSING_CREDENTIAL / INVALID_CREDENTIAL / AUTH（401、403）；
    // 提供方从宿主里删掉后请求回 NO_ADAPTER
    expect([...MODEL_UNAVAILABLE_HOST_CODES].sort()).toEqual(['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'NO_ADAPTER'])
    for (const code of MODEL_UNAVAILABLE_HOST_CODES) {
      const checkups = new CheckupRecordStore(new InMemoryKvTable<CheckupRecord>())
      const deps = makeDeps({ checkups, host: { llmOf: () => failingHost(code, `host says ${code}`) } })
      await deps.store.put(record({ id: 'mem_g' }))
      const r = await scanSingle({}, deps)
      expect(r.notes.map(n => n.code)).toContain('model-unavailable')
      expect(r.notes.map(n => n.code)).not.toContain('semantic-failed')
      // AUTH 的原话可能回显部分凭据：对齐宿主，不留原话
      expect(r.notes.find(n => n.code === 'model-unavailable')?.cause).toEqual(code === 'AUTH' ? { kind: 'model-error', hostCode: code } : { kind: 'model-error', hostCode: code, message: `host says ${code}` })
      expect(await checkups.list()).toEqual([])
    }
  })

  it('AUTH 的原话不进给模型的说明文字和体检记录', async () => {
    const leaked = 'Incorrect API key provided: sk-abcdefghijklmnop1234'
    const checkups = new CheckupRecordStore(new InMemoryKvTable<CheckupRecord>())
    const deps = makeDeps({ checkups, host: { llmOf: () => failingHost('AUTH', leaked) } })
    await deps.store.put(record({ id: 'mem_g' }))
    const r = await scanSingle({}, deps)
    expect(r.notes.map(n => n.code)).toContain('model-unavailable')
    expect(renderScanResult(r)).not.toContain('abcdefghijklmnop1234')
    expect(JSON.stringify(r)).not.toContain('Incorrect API key')
  })

  it('其他模型错误（限流、超时）：仍是 semantic-failed，带上宿主的码', async () => {
    const deps = makeDeps({ host: { llmOf: () => failingHost('RATE_LIMIT', 'too many requests') } })
    await deps.store.put(record({ id: 'mem_g' }))
    const r = await scanSingle({}, deps)
    expect(r.notes.map(n => n.code)).toContain('semantic-failed')
    expect(r.notes.map(n => n.code)).not.toContain('model-unavailable')
    expect(r.notes.find(n => n.code === 'semantic-failed')?.cause).toEqual({ kind: 'model-error', hostCode: 'RATE_LIMIT', message: 'too many requests' })
  })

  it('输出解析不了：semantic-failed，原因是解析不了', async () => {
    const deps = makeDeps({ host: { llmOf: () => ({ complete: async () => '不是 JSON' }) } })
    await deps.store.put(record({ id: 'mem_g' }))
    const r = await scanSingle({}, deps)
    expect(r.notes.find(n => n.code === 'semantic-failed')?.cause).toEqual({ kind: 'unparseable' })
  })
})

describe('executeScan 垂直冲突按记忆所在项目取指令文件', () => {
  const GLOBAL_TEXT = '全局：注释用英文'
  const A_TEXT = `${GLOBAL_TEXT}\nA：用 pnpm`
  const B_TEXT = `${GLOBAL_TEXT}\nB：用 yarn`
  const files = instructionsOf({ global: GLOBAL_TEXT, '/proj-a': A_TEXT, '/proj-b': B_TEXT })

  /**
   * 假模型：发给它的指令文件里有 rules 里那句、记忆列表里有那条记忆，就报这条记忆和指令文件冲突。
   * 它不分全局记忆和项目记忆，扫描自己决定哪些发现算数；跨项目重复检查回空。
   */
  const verticalWhen = (rules: Record<string, string>, calls: string[] = []): SemanticLlm => ({
    complete: async ({ system, user }) => {
      if (system.includes('global 缺位')) return JSON.stringify({ duplicates: [] })
      const [instructionPart, list] = user.split('## 记忆列表')
      calls.push(instructionPart!)
      const findings = Object.entries(rules)
        .filter(([id, text]) => list!.includes(`id=${id} `) && instructionPart!.includes(text))
        .map(([id, text]) => ({ type: 'conflict', memoryIds: [id], rule: 'R1', baselineRef: `AGENTS.md：${text}`, summary: '和指令文件矛盾', suggestedAction: '裁决' }))
      return JSON.stringify({ findings })
    },
  })

  async function seed(deps: ScanToolDeps) {
    const a = record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj-a', content: '用 npm' })
    const b = record({ id: 'mem_b', scope: 'workspace', workspacePath: '/proj-b', content: '用 npm' })
    const g1 = record({ id: 'mem_g1', content: '全局都用 npm' })
    const g2 = record({ id: 'mem_g2', content: '注释用中文' })
    for (const r of [a, b, g1, g2]) await deps.store.put(r)
    return { a, b, g1, g2 }
  }
  const verticalIds = async (deps: ScanToolDeps) => (await deps.decisions.list()).filter(e => e.baselineRef !== undefined).map(e => e.memoryIds[0]).sort()
  /** 纵向条目的格子：记忆、记忆副本的作用域、规则所在的层。 */
  const verticalCells = async (deps: ScanToolDeps) => (await deps.decisions.list()).filter(e => e.baselineRef !== undefined)
    .map(e => [e.memoryIds[0], e.workspaces![0], e.baselineTarget!.layer].join(' ')).sort()
  const ruleIdOf = (text: string) => instructionFixture(text).files[0]!.rules[0]!.ruleId

  it('「全部」体检：每个项目对照自己的指令文件，项目记忆和全局记忆对项目文件的冲突都记在项目，全局记忆对全局文件的记在全局', async () => {
    const llm = verticalWhen({ mem_a: 'A：用 pnpm', mem_b: 'B：用 yarn', mem_g1: 'A：用 pnpm', mem_g2: '注释用英文' })
    // 会话在 /proj-a 也一样：哪个项目都按它自己的指令文件查
    const deps = makeDeps({ host: { contextOf: async () => ({ workspacePath: '/proj-a' }), llmOf: () => llm }, instructions: files })
    const { a, b, g2 } = await seed(deps)
    const r = await executeScan({ scope: 'all' }, deps, fakeExec())
    if (r.kind !== 'checkup') throw new Error(r.kind)
    // 测试读取器把项目的整份指令文本当成项目层：全局记忆 mem_g2 对两个项目的文件各记一条、对全局文件记一条
    expect(await verticalCells(deps)).toEqual([
      'mem_a /proj-a /proj-a', 'mem_b /proj-b /proj-b', 'mem_g1 global /proj-a', 'mem_g2 global /proj-a', 'mem_g2 global /proj-b', 'mem_g2 global global',
    ])
    const fingerprintOf = async (id: string, layer: string) => (await deps.decisions.list()).find(e => e.memoryIds[0] === id && e.baselineTarget?.layer === layer)?.fingerprint
    expect(await fingerprintOf('mem_a', '/proj-a')).toBe(conflictFingerprint([a], [ruleIdOf(A_TEXT)]))
    expect(await fingerprintOf('mem_b', '/proj-b')).toBe(conflictFingerprint([b], [ruleIdOf(B_TEXT)]))
    expect(await fingerprintOf('mem_g2', 'global')).toBe(conflictFingerprint([g2], [ruleIdOf(GLOBAL_TEXT)]))
    expect(r.notes.map(n => n.code)).not.toContain('baseline-missing')
  })

  it('「全部」体检：发给模型的提示词写明这次检查的是哪个项目，每个项目只拿到自己的指令文件，会话不在的项目也一样', async () => {
    const calls: string[] = []
    const llm = verticalWhen({}, calls)
    const deps = makeDeps({ host: { contextOf: async () => ({ workspacePath: '/proj-a' }), llmOf: () => llm }, instructions: files })
    await seed(deps)
    await executeScan({ scope: 'all' }, deps, fakeExec())
    const forProject = (ws: string) => calls.filter(c => c.includes(`这次检查的是项目 ${ws} 的记忆`))
    for (const [ws, own, other] of [['/proj-a', 'A：用 pnpm', 'B：用 yarn'], ['/proj-b', 'B：用 yarn', 'A：用 pnpm']] as const) {
      expect(forProject(ws)).toHaveLength(1)
      expect(forProject(ws)[0]).toContain(`下面的基线是取自项目 ${ws} 的指令文件`)
      expect(forProject(ws)[0]).toContain(own)
      expect(forProject(ws)[0]).not.toContain(other)
    }
    // 全局这一轮不写项目说明
    expect(calls.filter(c => !c.includes('这次检查的是项目'))).toHaveLength(1)
  })

  it('单个项目体检：对照这个项目的指令文件，和会话在哪个项目无关；全局记忆对这个项目文件的冲突记在这个项目', async () => {
    const llm = verticalWhen({ mem_b: 'B：用 yarn', mem_g2: '注释用英文' })
    const deps = makeDeps({ host: { contextOf: async () => ({ workspacePath: '/proj-a' }), llmOf: () => llm }, instructions: files })
    await seed(deps)
    const r = await scanSingle({ scope: '/proj-b' }, deps)
    expect(await verticalCells(deps)).toEqual(['mem_b /proj-b /proj-b', 'mem_g2 global /proj-b'])
    expect(r.notes).toEqual([])
  })

  it.each([
    ['「全部」体检', { scope: 'all' }],
    ['单个项目体检', { scope: '/proj-a' }],
  ] as const)('%s：项目记忆和全局 AGENTS.md 里的规则矛盾，照常报，指纹按记忆和规则号算', async (_, args) => {
    const llm = verticalWhen({ mem_c: '注释用英文' })
    const deps = makeDeps({ host: { contextOf: async () => ({ workspacePath: '/proj-b' }), llmOf: () => llm }, instructions: files })
    const c = record({ id: 'mem_c', scope: 'workspace', workspacePath: '/proj-a', content: '注释用中文' })
    await deps.store.put(c)
    await executeScan(args, deps, fakeExec())
    const [entry, ...rest] = (await deps.decisions.list()).filter(e => e.baselineRef !== undefined)
    expect(rest).toEqual([])
    expect(entry).toMatchObject({ memoryIds: ['mem_c'], baselineRef: 'AGENTS.md：全局：注释用英文 A：用 pnpm', fingerprint: conflictFingerprint([c], [ruleIdOf(A_TEXT)]) })
  })

  it('全局层很长（9000 字符）、项目层只有一条规则：项目记忆和这条规则矛盾照常报，不打截断说明', async () => {
    const longGlobal = '全局约定'.repeat(2250)
    expect(longGlobal).toHaveLength(9000)
    const llm = verticalWhen({ mem_a: 'A：用 pnpm' })
    const deps = makeDeps({ host: { llmOf: () => llm }, instructions: instructionsOf({ global: longGlobal, '/proj-a': `${longGlobal}\nA：用 pnpm` }) })
    await seed(deps)
    const r = await scanSingle({ scope: '/proj-a' }, deps)
    expect(await verticalIds(deps)).toEqual(['mem_a'])
    expect(r.notes).toEqual([])
  })

  it('没有任何指令文件：没有可查的，不打说明', async () => {
    const calls: string[] = []
    const deps = makeDeps({ host: { llmOf: () => verticalWhen({}, calls) } })
    await seed(deps)
    const notes = new Map<string, readonly ScanNote[]>()
    const r = await executeScan({ scope: 'all' }, deps, fakeExec(), { onScopeNotes: (scope, n) => { notes.set(scope.kind === 'global' ? 'global' : scope.workspacePath, n) } })
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(r.notes).toEqual([])
    expect([...notes.values()].every(n => n.length === 0)).toBe(true)
    expect(calls.every(text => text.includes('无权威配置基线'))).toBe(true)
  })

  it('某个项目的指令文件取不到：这个项目打 baseline-missing（带原因）、不查垂直，别的照查', async () => {
    const llm = verticalWhen({ mem_a: 'A：用 pnpm', mem_b: 'B：用 yarn' })
    const deps = makeDeps({
      host: { llmOf: () => llm },
      instructions: instructionsOf({ global: GLOBAL_TEXT, '/proj-a': { kind: 'unavailable', reason: `EACCES token=${FAKE_SECRET.github}` }, '/proj-b': B_TEXT }),
    })
    await seed(deps)
    const notes = new Map<string, readonly ScanNote[]>()
    const r = await executeScan({ scope: 'all' }, deps, fakeExec(), { onScopeNotes: (scope, n) => { notes.set(scope.kind === 'global' ? 'global' : scope.workspacePath, n) } })
    if (r.kind !== 'checkup') throw new Error(r.kind)
    expect(await verticalIds(deps)).toEqual(['mem_b'])
    expect(notes.get('/proj-a')!.map(n => n.code)).toEqual(['baseline-missing'])
    // 原因原话同诊断文字：密钥遮住
    const [missing] = notes.get('/proj-a')!
    expect(missing!.text).toContain('EACCES')
    expect(missing!.cause).toEqual({ kind: 'error', message: expect.stringContaining('EACCES') })
    expect(`${missing!.text}${missing!.cause?.message}`).not.toContain(FAKE_SECRET.github)
    expect(notes.get('/proj-b')).toEqual([])
    expect(notes.get('global')).toEqual([])
    expect(r.notes.map(n => n.code)).toEqual(['baseline-missing'])
  })

  it('宿主渲染时截断了、但规则条全部发出：不打截断说明，照常查', async () => {
    const llm = verticalWhen({ mem_a: 'A：用 pnpm' })
    const deps = makeDeps({ host: { llmOf: () => llm }, instructions: instructionsOf({ '/proj-a': { ...instructionFixture(A_TEXT, '/proj-a'), isTruncated: true, rendered: { omitted: [], truncated: ['AGENTS.md'] } } }) })
    await seed(deps)
    const r = await scanSingle({ scope: '/proj-a' }, deps)
    expect(r.notes).toEqual([])
    expect(await verticalIds(deps)).toEqual(['mem_a'])
  })

  it('指令文件的规则条超过上限、没全部发出：那个作用域打 baseline-truncated，发出的规则照常查', async () => {
    const llm = verticalWhen({ mem_a: 'A：用 pnpm' })
    const deps = makeDeps({ host: { llmOf: () => llm }, instructions: instructionsOf({ '/proj-a': instructionFixture(`${A_TEXT}\n\n${'长'.repeat(30_000)}`, '/proj-a') }) })
    await seed(deps)
    const r = await scanSingle({ scope: '/proj-a' }, deps)
    expect(r.notes.map(n => n.code)).toEqual(['baseline-truncated'])
    expect(await verticalIds(deps)).toEqual(['mem_a'])
  })

  it('同一次体检里每个作用域的指令文件只读一次', async () => {
    const reads: string[] = []
    const deps = makeDeps({
      host: { llmOf: () => verticalWhen({}) },
      instructions: withRenderedInstructions(async (scope: Scope) => { reads.push(scope.kind === 'global' ? 'global' : scope.workspacePath); return files(scope) }),
    })
    await seed(deps)
    await executeScan({ scope: 'all' }, deps, fakeExec())
    expect(reads.sort()).toEqual(['/proj-a', '/proj-b', 'global'])
  })

  it('旧形状的纵向条目（没有规则目标）体检一律不自动清：只查项目、全局层取不到、内容检查没做完、全局全覆盖都留着', async () => {
    const deps = makeDeps({ host: { llmOf: () => verticalWhen({}) }, instructions: files })
    const { a, g1, g2 } = await seed(deps)
    const g3 = record({ id: 'mem_g3', content: '全局：缩进两格' })
    await deps.store.put(g3)
    const legacy = (await deps.decisions.upsert({ memoryIds: ['mem_g1'], baselineRef: 'A', summary: '遗留', fingerprint: conflictFingerprint([g1], instructionFixture(A_TEXT).texts) }, 1)).entry
    const current = (await deps.decisions.upsert({ memoryIds: ['mem_g2'], baselineRef: 'G', summary: '仍对得上', fingerprint: conflictFingerprint([g2], instructionFixture(GLOBAL_TEXT).texts) }, 1)).entry
    const settled = (await deps.decisions.upsert({ memoryIds: ['mem_g3'], baselineRef: 'A', summary: '已裁决', fingerprint: conflictFingerprint([g3], instructionFixture(A_TEXT).texts) }, 1)).entry
    await deps.decisions.settle(settled.id, 'keep-left', 2)
    const project = (await deps.decisions.upsert({ memoryIds: ['mem_a'], baselineRef: 'A', summary: '项目', fingerprint: conflictFingerprint([a], instructionFixture(A_TEXT).texts) }, 1)).entry

    await scanSingle({ scope: '/proj-a' }, deps)
    expect(await deps.decisions.get(legacy.id)).toBeDefined()

    const unavailable = { ...deps, instructions: instructionsOf({ global: { kind: 'unavailable', reason: 'EACCES' } }) }
    await executeScan({}, unavailable, fakeExec(), { isGlobalOnly: true })
    expect(await deps.decisions.get(legacy.id)).toBeDefined()

    const failing = { ...deps, host: { ...deps.host, llmOf: () => ({ complete: async () => '不是 JSON' }) } }
    const failed = await executeScan({}, failing, fakeExec(), { isGlobalOnly: true })
    if (failed.kind !== 'single') throw new Error(failed.kind)
    expect(failed.notes.map(n => n.code)).toContain('semantic-failed')
    expect(await deps.decisions.get(legacy.id)).toBeDefined()

    await executeScan({}, deps, fakeExec(), { isGlobalOnly: true })
    expect(await deps.decisions.get(legacy.id)).toBeDefined()
    expect(await deps.decisions.get(current.id)).toBeDefined()
    expect((await deps.decisions.listSettled()).map(e => e.id)).toEqual([settled.id])
    expect(await deps.decisions.get(project.id)).toBeDefined()
  })
})

describe('体检说明文字里的密钥：落进账本、缓存和输出前遮住', () => {
  /** 记忆根下全部文件的文本（侧表、缓存都在 .state/ 里）。 */
  async function allFileText(root: string): Promise<string> {
    const names = await readdir(root, { recursive: true, withFileTypes: true })
    const files = names.filter(d => d.isFile()).map(d => join(d.parentPath, d.name))
    return (await Promise.all(files.map(f => readFile(f, 'utf8')))).join('\n')
  }
  async function sidecarDeps(llm: SemanticLlm | null) {
    const { root, store } = await fileBackedStore({})
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
    const deps = makeDeps({
      store, decisions: new PendingDecisionsStore(sidecar.pending, sidecar.lock), cache: sidecar.scanCache, checkups: new CheckupRecordStore(sidecar.checkups),
      host: { llmOf: () => llm },
    })
    return { root, deps }
  }

  it('模型在冲突说明、基线引用、处理建议里引用的两级密钥：待决账本和体检缓存的文件、扫描结果与渲染文字里都没有原文', async () => {
    const llm: SemanticLlm = {
      complete: async () => JSON.stringify({
        findings: [
          { type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: `两条都写了 ${FAKE_SECRET.sk}`, suggestedAction: '改成 password: Hunter2-2026 之外的写法' },
          { type: 'conflict', memoryIds: ['mem_a'], rule: 'R1', baselineRef: `AGENTS.md：token ${FAKE_SECRET.github}`, summary: '与基线里 api_key: TESTONLY0000000000000000 矛盾', suggestedAction: '裁决' },
        ],
      }),
    }
    const { root, deps } = await sidecarDeps(llm)
    deps.instructions = instructionsOf({ global: `token ${FAKE_SECRET.github}` })
    await deps.store.put(record({ id: 'mem_a', content: '网关走内网' }))
    await deps.store.put(record({ id: 'mem_b', content: '网关走公网' }))
    const r = await scanSingle({}, deps)

    expect(r.pendingDecisions.created).toBe(2)
    expect((await deps.decisions.list()).map(e => e.summary).sort()).toEqual([`两条都写了 ${SECRET_MASK}`, `与基线里 ${SECRET_MASK} 矛盾`].sort())
    expect((await deps.cache.get(GLOBAL_CACHE_KEY))!.findings).toHaveLength(2)
    const persisted = await allFileText(root)
    const shown = JSON.stringify(r) + renderScanResult(r)
    for (const text of [persisted, shown]) {
      for (const secret of [FAKE_SECRET.sk, FAKE_SECRET.github, 'Hunter2-2026', 'TESTONLY0000000000000000']) expect(text).not.toContain(secret)
      expect(text).toContain(SECRET_MASK)
    }
  })

  it('解析报错：真实读不出的文件名里带两级密钥，扫描结果与渲染文字里都遮成占位，所在目录照给', async () => {
    const broken = '---\nname: [\n---\n正文\n'
    const { root, store } = await fileBackedStore({
      [`${GLOBAL_DIR}/部署 ${FAKE_SECRET.sk}.md`]: broken,
      [`${GLOBAL_DIR}/测试库 password=Hunter2-2026.md`]: broken,
    })
    const r = await scanSingle({ layers: 'rule' }, makeDeps({ store }))
    const malformed = r.findings.filter(f => f.type === 'malformed')
    expect(malformed).toHaveLength(2)
    for (const f of malformed) {
      expect(f.summary).toContain(join(root, GLOBAL_DIR))
      expect(f.summary).toContain(SECRET_MASK)
    }
    const shown = JSON.stringify(r) + renderScanResult(r)
    expect(shown).not.toContain(FAKE_SECRET.sk)
    expect(shown).not.toContain('Hunter2-2026')
  })
})

describe('对规则条的发现按规则条挂账，不看宿主渲染', () => {
  it.each((['完整', '省略', '截断', '现读改变'] as const).flatMap(state => (['conflict', 'exception'] as const).map(type => [state, type] as const)))('宿主渲染%s时，%s照样按规则条挂账、覆盖算完整', async (state, type) => {
    const files = instructionFixture('使用 npm')
    if (state === '省略') files.rendered.omitted = ['AGENTS.md']
    if (state === '截断') files.rendered.truncated = ['AGENTS.md']
    if (state === '现读改变') files.texts = ['Instructions from: AGENTS.md\n\n使用 yarn']
    const deps = makeDeps({ instructions: instructionsOf({ global: files }), host: { llmOf: () => ({ complete: async () => JSON.stringify({ findings: [{ type, memoryIds: ['mem_rule'], rule: 'R1', summary: '不一致', suggestedAction: '裁决' }] }) }) } })
    const memory = record({ id: 'mem_rule', content: '使用 pnpm' })
    await deps.store.put(memory)
    const result = await scanSingle({}, deps)
    const entries = await deps.decisions.list()
    expect(entries).toHaveLength(1)
    expect(entries[0]!.kind).toBe(`rule-${type}`)
    expect(entries[0]!.fingerprint).toBe(conflictFingerprint([memory], [files.files[0]!.rules[0]!.ruleId]))
    expect(entries[0]).toMatchObject({ workspaces: ['global'], baselineTarget: { layer: 'global', file: 'AGENTS.md', ruleId: files.files[0]!.rules[0]!.ruleId } })
    expect(result.notes).not.toContainEqual(expect.objectContaining({ code: 'baseline-truncated' }))
  })
})
