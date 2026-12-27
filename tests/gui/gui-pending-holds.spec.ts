import { sidecarSchemas, createPluginEnv } from '../helpers/plugin-env.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { ModelSelectionStore } from '../../src/governance/background-llm.ts'
import { STATE_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { createAgentsMdWriter } from '../../src/storage/agents-md.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { AutoCheckupSettingStore } from '../../src/governance/auto-checkups.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { ViewWriter, collectGlobalViews } from '../../src/gui/view-writer.ts'
import { createMemoryCommand } from '../../src/gui/commands.ts'
import { GUI_VIEW_DIR, GUI_VIEW_FILES, MEMORY_COMMAND_NAME, encodeMemoryCommand, healthViewSchema, libraryViewSchema, memoryCommandResultSchema, pendingViewSchema, scopeOfMemory, type MemoryCommand, type MemoryCommandResult, type PendingItem } from '../../src/gui/contract.ts'
import { resolveHealthThresholds } from '../../src/governance/health-presets.ts'
import { executeHealth, renderHealthResult, type CheckupHealthResult, type SingleHealthResult } from '../../src/tools/health.ts'
import { executeScan, renderScanResult, type SingleScanResult } from '../../src/tools/scan.ts'
import { SECRET_MASK, maskSecretSurface } from '../../src/secrets.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { fakeExec } from '../helpers/exec.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { record } from '../helpers/record.ts'
import { noInstructions } from '../helpers/instructions.ts'

// 待处理的搁置：真实临时目录（FileTable + .state 侧表 + 视图文件），宿主那一侧（借来的会话）换成测试桩。
// 断言命令结果、写出的视图、搁置表的终态。

const NOW = 10 * RETENTION_MS
const WS = '/tmp/pm-holds-ws'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-pending-holds-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function env() {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
  const { store, decisions, snapshots, ignores, holds } = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, now: () => NOW })
  const cache = sidecar.scanCache
  const views = new ViewWriter({ memoryRoot: root, collect: () => collectGlobalViews({ store, decisions, cache, ignores, holds, registry, memoryRoot: root, now: () => NOW }), now: () => NOW, sleep: async () => {}, lock: sidecar.lock })
  const command = createMemoryCommand({
    selections: new ModelSelectionStore(sidecar.modelSelections),
    resolveCheckupLlm: async () => ({ llm: null, isSelected: false, fellBack: false }),
    memoryRoot: root, store, decisions, snapshots, cache, checkups: new CheckupRecordStore(sidecar.checkups), autoCheckups: new AutoCheckupSettingStore(sidecar.autoCheckups), ignores, holds, registry, views,
    agentsMd: createAgentsMdWriter(join(root, 'AGENTS.md')),
    host: { commandContextOf: async () => ({ workspacePath: WS, delegationDepth: 0, session: { id: 'sess-1' } }), llmOf: () => null },
    instructions: noInstructions, now: () => NOW,
  })
  const run = async (c: MemoryCommand): Promise<MemoryCommandResult> =>
    memoryCommandResultSchema.parse(JSON.parse((await command.handler({ rawInput: encodeMemoryCommand(c).slice(`/${MEMORY_COMMAND_NAME}`.length), agent: {} })).text!))
  const readView = async (name: keyof typeof GUI_VIEW_FILES) => JSON.parse(await readFile(join(root, GUI_VIEW_DIR, GUI_VIEW_FILES[name]), 'utf8')) as unknown
  const pending = async () => pendingViewSchema.parse(await readView('pending'))
  const health = async () => healthViewSchema.parse(await readView('health'))
  const library = async () => libraryViewSchema.parse(await readView('library'))
  const host = { contextOf: async () => ({ workspacePath: WS }), llmOf: () => null }
  const toolDeps = { store, registry, decisions, cache, ignores, holds, host, instructions: noInstructions, now: () => NOW }
  const healthTool = (scope?: string) => executeHealth(scope === undefined ? {} : { scope }, { ...toolDeps, thresholds: resolveHealthThresholds('normal') }, fakeExec())
  const scanTool = (scope?: string) => executeScan({ layers: 'rule', ...(scope === undefined ? {} : { scope }) }, toolDeps, fakeExec())
  return { store, run, pending, health, library, healthTool, scanTool }
}

type Ok = Extract<MemoryCommandResult, { ok: true }>
type Err = Extract<MemoryCommandResult, { ok: false }>
const ok = (r: MemoryCommandResult): Ok => { expect(r.ok, JSON.stringify(r)).toBe(true); return r as Ok }
const err = (r: MemoryCommandResult): Err => { expect(r.ok, JSON.stringify(r)).toBe(false); return r as Err }

const wsDir = () => join(root, workspaceDirName(WS))
const holdFiles = async () => (await readdir(join(root, STATE_DIR, 'pending-holds')).catch(() => [] as string[])).filter(n => n.endsWith('.json'))
const wsHealthOf = async (e: ReturnType<typeof env>) => (await e.health()).layers.find(l => l.layer.kind === 'workspace' && l.layer.workspacePath === WS)!
const unreadableOf = async (e: ReturnType<typeof env>) => (await e.pending()).items.filter((i): i is Extract<PendingItem, { kind: 'unreadable-file' }> => i.kind === 'unreadable-file')

describe('读不出的文件：暂不处理', () => {
  /** 项目里一条正常的记忆和一个读不出的文件。 */
  async function seedBroken(e: ReturnType<typeof env>) {
    await e.store.create(record({ id: 'mem_ok', name: '正常的', content: '短', scope: 'workspace', workspacePath: WS }))
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: [\n---\n正文\n')
    ok(await e.run({ cmd: 'refresh-views' }))
    const [card] = await unreadableOf(e)
    return card!
  }
  const holdOf = (card: Extract<PendingItem, { kind: 'unreadable-file' }>): Extract<MemoryCommand, { cmd: 'hold-unreadable' }> => ({ cmd: 'hold-unreadable', layer: card.layer, filePath: card.filePath, error: card.error })

  it('搁置后卡消失、件数减一；这个项目照旧按读不全扣分，文件里的记忆仍不带入对话', async () => {
    const e = env()
    const card = await seedBroken(e)
    const before = await wsHealthOf(e)
    expect(before.issues).toContainEqual({ type: 'malformed', count: 1 })
    const items = (await e.pending()).items.length

    expect(ok(await e.run(holdOf(card)))).toMatchObject({ cmd: 'hold-unreadable' })
    expect(await unreadableOf(e)).toEqual([])
    expect((await e.pending()).items).toHaveLength(items - 1)
    expect(await wsHealthOf(e)).toEqual(before)
    expect((await e.store.readRaw({ kind: 'workspace', workspacePath: WS })).records.map(l => l.record.id)).toEqual(['mem_ok'])
    expect(await readFile(join(wsDir(), 'broken.md'), 'utf8')).toBe('---\nname: [\n---\n正文\n')
    expect(await holdFiles()).toHaveLength(1)
  })

  it('报错原文变了，卡重新出现', async () => {
    const e = env()
    const card = await seedBroken(e)
    ok(await e.run(holdOf(card)))
    expect(await unreadableOf(e)).toEqual([])
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: ok\nsummary: [x\n---\n正文\n')
    ok(await e.run({ cmd: 'refresh-views' }))
    const [again] = await unreadableOf(e)
    expect(again?.filePath).toBe(card.filePath)
    expect(again?.error).not.toBe(card.error)
  })

  it('卡上的报错原文和文件此刻的对不上回 stale；文件已不是读不出的回 not-found；都不写搁置表', async () => {
    const e = env()
    const card = await seedBroken(e)
    expect(err(await e.run({ ...holdOf(card), error: '另一个报错' }))).toMatchObject({ code: 'stale' })
    expect(err(await e.run({ ...holdOf(card), filePath: join(wsDir(), 'missing.md') }))).toMatchObject({ code: 'not-found' })
    expect(err(await e.run({ ...holdOf(card), layer: { kind: 'global' } }))).toMatchObject({ code: 'not-found' })
    expect(await holdFiles()).toEqual([])
    expect(await unreadableOf(e)).toHaveLength(1)
  })
})

describe('密钥：这是误报', () => {
  type SecretCard = Extract<PendingItem, { kind: 'secret' }>
  const GLOBAL = { kind: 'global' } as const
  const secretsOf = async (e: ReturnType<typeof env>) => (await e.pending()).items.filter((i): i is SecretCard => i.kind === 'secret')
  const secretCard = async (e: ReturnType<typeof env>, id: string) => (await secretsOf(e)).find(i => i.memory.id === id)
  const misreportOf = (card: SecretCard): Extract<MemoryCommand, { cmd: 'misreport-secret' }> =>
    ({ cmd: 'misreport-secret', memoryId: card.memory.id, layer: scopeOfMemory(card.memory)!, base: { updatedAt: card.memory.updatedAt, digest: card.memory.digest! } })
  const misreport = async (e: ReturnType<typeof env>, id: string) => e.run(misreportOf((await secretCard(e, id))!))
  const globalHealthOf = async (e: ReturnType<typeof env>) => (await e.health()).layers.find(l => l.layer.kind === 'global')!
  const libraryCard = async (e: ReturnType<typeof env>, id: string) => (await e.library()).layers.flatMap(l => l.items).find(m => m.id === id)!

  /** 项目里一条带密钥的记忆、一条正常的；全局一条正常的。 */
  async function seedWsSecret(e: ReturnType<typeof env>) {
    await e.store.create(record({ id: 'mem_key', name: '部署说明', content: `token ${FAKE_SECRET.sk}`, scope: 'workspace', workspacePath: WS, lastConfirmedAt: NOW }))
    await e.store.create(record({ id: 'mem_ok', name: '正常的', content: '短', scope: 'workspace', workspacePath: WS, lastConfirmedAt: NOW }))
    await e.store.create(record({ id: 'mem_g', name: '全局正常的', content: '短', lastConfirmedAt: NOW }))
    ok(await e.run({ cmd: 'refresh-views' }))
  }

  it('项目记忆：确认后卡消失、件数减一，红线不算、这个项目恢复打分；不进「不再提醒」列表', async () => {
    const e = env()
    await seedWsSecret(e)
    const before = await wsHealthOf(e)
    expect(before.gate.secret).toBe(true)
    const items = (await e.pending()).items.length

    expect(ok(await misreport(e, 'mem_key'))).toMatchObject({ cmd: 'misreport-secret', memoryIds: ['mem_key'] })
    expect(await secretsOf(e)).toEqual([])
    expect((await e.pending()).items).toHaveLength(items - 1)
    const after = await wsHealthOf(e)
    expect(after.gate.secret).toBe(false)
    expect(after.tier).not.toBe('red')
    expect(before.score).toBeNull()
    expect(after.score).not.toBeNull()
    expect(after.issues.map(i => i.type)).not.toContain('secret')
    expect(after.ignored).toEqual([])
    expect(await holdFiles()).toHaveLength(1)
  })

  it('memory_health、单个范围和全库的 memory_scan 都不再提这一条', async () => {
    const e = env()
    await seedWsSecret(e)
    const plain = await e.healthTool() as SingleHealthResult
    expect(plain.gate.secret).toBe(true)
    expect((await e.scanTool() as SingleScanResult).findings.map(f => f.type)).toContain('secret')
    ok(await misreport(e, 'mem_key'))

    const h = await e.healthTool() as SingleHealthResult
    expect(h.gate.secret).toBe(false)
    expect(h.breakdown.ruleLayer.secret).toBe(0)
    expect(h.recommendationKinds).not.toContain('secret')
    expect(h.score).toBe((await wsHealthOf(e)).score)
    expect(renderHealthResult(h)).not.toContain('密钥')
    const healthAll = await e.healthTool('all') as CheckupHealthResult
    expect(healthAll.rows.find(row => row.workspacePath === WS)).toMatchObject({ gate: { secret: false } })
    expect(renderHealthResult(healthAll)).not.toContain('检出密钥')

    const single = await e.scanTool() as SingleScanResult
    expect(single.findings.map(f => f.type)).not.toContain('secret')
    expect(single.ignoredCount).toBe(0)
    expect(renderScanResult(single)).not.toContain('mem_key')
    const all = await e.scanTool('all')
    if (all.kind !== 'checkup') throw new Error(all.kind)
    expect(all.rows.find(row => row.workspacePath === WS)).toMatchObject({ gate: { secret: false } })
    expect(renderScanResult(all)).not.toContain('检出密钥')
  })

  it('全局记忆：确认后全局恢复打分，项目里的 memory_health 不再报全局密钥', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_gkey', name: '全局部署说明', content: `token ${FAKE_SECRET.sk}`, lastConfirmedAt: NOW }))
    await e.store.create(record({ id: 'mem_ok', name: '正常的', content: '短', scope: 'workspace', workspacePath: WS, lastConfirmedAt: NOW }))
    ok(await e.run({ cmd: 'refresh-views' }))
    expect((await globalHealthOf(e)).gate.secret).toBe(true)
    const plain = await e.healthTool() as SingleHealthResult
    expect(plain.globalSecretAlert).toBe(1)

    ok(await misreport(e, 'mem_gkey'))
    expect(await secretsOf(e)).toEqual([])
    expect((await globalHealthOf(e)).gate.secret).toBe(false)
    const h = await e.healthTool() as SingleHealthResult
    expect(h.globalSecretAlert).toBe(0)
    expect(h.recommendationKinds).not.toContain('global-secret')
    expect(renderHealthResult(h)).not.toContain('密钥')
    expect((await e.scanTool() as SingleScanResult).findings.map(f => f.type)).not.toContain('secret')
  })

  it('同一个 id 在项目和全局各有一份一模一样的含密钥记忆：只确认项目那份，全局那份的卡照旧出、全局照旧不打分', async () => {
    const e = env()
    const same = { id: 'mem_key', name: '部署说明', content: `token ${FAKE_SECRET.sk}`, lastConfirmedAt: NOW }
    await e.store.create(record({ ...same, scope: 'workspace', workspacePath: WS }))
    await e.store.create(record(same))
    ok(await e.run({ cmd: 'refresh-views' }))
    const wsCard = (await secretsOf(e)).find(i => i.memory.scope === 'workspace')!
    expect((await secretsOf(e)).map(i => i.memory.scope).sort()).toEqual(['global', 'workspace'])

    ok(await e.run(misreportOf(wsCard)))
    expect((await secretsOf(e)).map(i => i.memory.scope)).toEqual(['global'])
    expect((await wsHealthOf(e)).gate.secret).toBe(false)
    const global = await globalHealthOf(e)
    expect(global.gate.secret).toBe(true)
    expect(global.score).toBeNull()
  })

  it('遮盖和卡上的拦截不变：遮盖输出前后一致，记忆卡照旧打码、照旧标着含密钥', async () => {
    const e = env()
    await seedWsSecret(e)
    const raw = async () => (await e.store.readRaw({ kind: 'workspace', workspacePath: WS })).records.find(l => l.record.id === 'mem_key')!.record
    const masked = maskSecretSurface(await raw())
    const card = await libraryCard(e, 'mem_key')
    expect(card.content).toContain(SECRET_MASK)
    expect(card.hasSecret).toBe(true)

    ok(await misreport(e, 'mem_key'))
    expect(maskSecretSurface(await raw())).toEqual(masked)
    expect(await libraryCard(e, 'mem_key')).toEqual(card)
  })

  it.each<[string, Partial<MemoryRecord>]>([
    ['正文', { content: `token ${FAKE_SECRET.sk} 改过` }],
    ['名称', { name: '部署说明二' }],
    ['摘要', { summary: '新的摘要' }],
    ['标签', { tags: ['新标签'] }],
  ])('%s改了：误报作废，密钥卡重新出现、红线重新算', async (_field, patch) => {
    const e = env()
    await seedWsSecret(e)
    ok(await misreport(e, 'mem_key'))
    expect(await secretsOf(e)).toEqual([])
    const r = (await e.store.readRaw({ kind: 'workspace', workspacePath: WS })).records.find(l => l.record.id === 'mem_key')!.record
    await e.store.update(r, cur => ({ ...cur, ...patch }))
    ok(await e.run({ cmd: 'refresh-views' }))
    expect((await secretsOf(e)).map(i => i.memory.id)).toEqual(['mem_key'])
    expect((await wsHealthOf(e)).gate.secret).toBe(true)
  })

  it('卡上的版本和记忆此刻的对不上回 stale；记忆不在这个作用域回 not-found；都不写搁置表', async () => {
    const e = env()
    await seedWsSecret(e)
    const card = (await secretCard(e, 'mem_key'))!
    expect(err(await e.run({ ...misreportOf(card), base: { ...misreportOf(card).base, digest: 'sha1:old' } }))).toMatchObject({ code: 'stale' })
    expect(err(await e.run({ ...misreportOf(card), base: { ...misreportOf(card).base, updatedAt: card.memory.updatedAt - 1 } }))).toMatchObject({ code: 'stale' })
    expect(err(await e.run({ ...misreportOf(card), layer: GLOBAL }))).toMatchObject({ code: 'not-found' })
    expect(err(await e.run({ ...misreportOf(card), memoryId: 'mem_nope' }))).toMatchObject({ code: 'not-found' })
    expect(await holdFiles()).toEqual([])
    expect(await secretsOf(e)).toHaveLength(1)
  })

  it('搁置表里的记录没了（旧版本看不见这张表时同样）：密钥卡和红线照旧', async () => {
    const e = env()
    await seedWsSecret(e)
    ok(await misreport(e, 'mem_key'))
    expect(await secretsOf(e)).toEqual([])
    await rm(join(root, STATE_DIR, 'pending-holds'), { recursive: true })
    ok(await e.run({ cmd: 'refresh-views' }))
    expect((await secretsOf(e)).map(i => i.memory.id)).toEqual(['mem_key'])
    expect((await wsHealthOf(e)).gate.secret).toBe(true)
  })
})
