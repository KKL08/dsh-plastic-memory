import { afterEach, describe, expect, it } from 'vitest'
import { exceptionWorld, ruleEntryOf, pairEntryOf, settledAs, ws, type ExceptionWorld } from '../helpers/rule-exception-world.ts'
import { SnapshotCache, prereadSnapshot, type OverflowLedger } from '../../src/runtime.ts'
import { assembleSnapshot, overflowLevel, type OverflowMode } from '../../src/snapshot.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { exceptionNotes, EXCEPTION_NOTES } from '../../src/governance/rule-exceptions.ts'
import { readExceptionRows } from '../../src/storage/checkup-cache.ts'
import { INFERENCE_NOTE, UNATTENDED_NOTE } from '../../src/index-line.ts'
import { stalenessNote } from '../../src/record-freshness.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record as baseRecord } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { join } from 'node:path'
import { workspaceDirName } from '../../src/storage/paths.ts'
import type { OverflowLevel } from '../../src/contract-codes.ts'

// 冻结快照时给本项目另有规定的全局记忆加标注

const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const worlds: ExceptionWorld[] = []
afterEach(async () => { for (const w of worlds.splice(0)) await w.close() })

/** 推断来源、无人值守写入的全局记忆。 */
const unattended = { source: { sessionId: 's1', eventRange: [0, 1] as [number, number], sourceMode: 'agent-inferred' }, sourceTrail: [{ sessionId: 's1', eventRange: [0, 1] as [number, number], sourceMode: 'agent-inferred', at: 1, initiator: 'scheduled', change: 'create' }] }

async function setup(g: Partial<MemoryRecord> = {}) {
  const w = await exceptionWorld()
  worlds.push(w)
  const W = await w.project('w')
  w.layers[W] = [w.file(W, '注释用英文')]
  const rec = await w.put({ id: 'mem_g', name: '注释语言', summary: '注释用中文', content: '注释用中文', ...unattended, ...g } as Partial<MemoryRecord> & { id: string })
  await w.entry(ruleEntryOf('rule-conflict', rec, w.target(W, '注释用英文'), settledAs('exception')))
  await w.scan(ws(W))
  expect(w.rows(W)).toHaveLength(1)
  return { w, W, g: rec }
}

interface Synced { scope: string; level: OverflowLevel | undefined }
function cacheOf(w: ExceptionWorld, opts: { budget?: number; overflow?: OverflowMode } = {}) {
  const synced: Synced[] = []
  const ledger: OverflowLedger = { syncOverflow: async (scope, level) => { synced.push({ scope, level }); return false } }
  const cache = new SnapshotCache({
    store: w.e.store, registry, budget: opts.budget ?? 4000, overflow: opts.overflow ?? 'relax', now: () => w.e.clock.now, overflowLedger: ledger,
    exceptionNotesOf: (workspacePath, records, now) => exceptionNotes(workspacePath, readExceptionRows(w.dbPath, workspacePath), records, now),
  })
  return { cache, synced }
}
async function freeze(cache: SnapshotCache, W: string) {
  const session = {}
  cache.setWorkspacePath(session, W)
  return (await cache.assemble(session))!
}

describe('拼接', () => {
  it('成员行：推断标注、无人值守标注之后是另有规定的标注，再接文件', async () => {
    const { w, W, g } = await setup({ recall: 'search' })
    const text = await freeze(cacheOf(w).cache, W)
    const line = text.split('\n').find(l => l.startsWith(`- [${g.id}]`))!
    expect(line).toMatch(new RegExp(`^- \\[mem_g\\] 注释语言（注释用中文）${INFERENCE_NOTE}${UNATTENDED_NOTE}${EXCEPTION_NOTES.rule} · global/[^ ]+\\.md$`))
  })

  it('必读全文行：正文、推断标注、无人值守标注、另有规定的标注、很久未确认', async () => {
    const { w, W, g } = await setup({ recall: 'core', lastConfirmedAt: 1 })
    const text = await freeze(cacheOf(w).cache, W)
    const stale = stalenessNote(g, registry.get(g.type).decayDays, w.e.clock.now)
    expect(stale).not.toBe('')
    expect(text).toContain(`】注释用中文${INFERENCE_NOTE}${UNATTENDED_NOTE}${EXCEPTION_NOTES.rule}${stale}`)
  })

  it('记忆句：项目记忆也在这次预读里且有效才标', async () => {
    const w = await exceptionWorld()
    worlds.push(w)
    const W = await w.project('w')
    const g = await w.put({ id: 'mem_g', content: '注释用中文', recall: 'search' })
    const p = await w.put({ id: 'mem_p', scope: 'workspace', workspacePath: W, content: '这个项目注释也用中文' })
    await w.entry(pairEntryOf(undefined, g, p, settledAs('exception')))
    await w.scan(ws(W))
    expect(await freeze(cacheOf(w).cache, W)).toContain(`${EXCEPTION_NOTES.memory} · global/`)
  })
})

describe('同 id 的副本', () => {
  it('最终选中项目那份时不标；项目那份不在用、选中全局那份时标', async () => {
    const { w, W, g } = await setup({ recall: 'search' })
    const copy = await w.put({ ...g, scope: 'workspace', workspacePath: W, content: '项目里的同 id 副本', sourceTrail: undefined, source: undefined })
    const pre = await prereadSnapshot(w.e.store, W)
    expect(pre.records.find(r => r.id === g.id)!.scope).toBe('workspace')
    expect(await freeze(cacheOf(w).cache, W)).not.toContain(EXCEPTION_NOTES.rule)
    await w.put({ ...copy, status: 'superseded' })
    expect((await prereadSnapshot(w.e.store, W)).records.find(r => r.id === g.id)!.scope).toBe('global')
    expect(await freeze(cacheOf(w).cache, W)).toContain(EXCEPTION_NOTES.rule)
  })
})

describe('只加在全局那份上', () => {
  it('标注表里有这个 id、但选进来的是项目那份：组装时不标', () => {
    const W = '/projects/w'
    const copy = { ...baseRecord({ id: 'mem_g', name: '注释语言', summary: '注释用中文', content: '注释用中文', recall: 'search' }), scope: 'workspace' as const, workspacePath: W }
    const notes = new Map([['mem_g', EXCEPTION_NOTES.rule]])
    const shown = assembleSnapshot({ records: [copy], registry, workspacePath: W, budget: 4000, now: 1, exceptionNotes: notes }).text
    expect(shown).toContain('[mem_g]')
    expect(shown).not.toContain(EXCEPTION_NOTES.rule)
    const global = assembleSnapshot({ records: [{ ...copy, scope: 'global', workspacePath: undefined }], registry, workspacePath: W, budget: 4000, now: 1, exceptionNotes: notes }).text
    expect(global).toContain(EXCEPTION_NOTES.rule)
  })

  it('必读全文形式：选进来的是项目那份时不标，全局那份才标', () => {
    const W = '/projects/w'
    const copy = { ...baseRecord({ id: 'mem_g', name: '注释语言', summary: '注释用中文', content: '注释用中文', recall: 'core' }), scope: 'workspace' as const, workspacePath: W }
    const notes = new Map([['mem_g', EXCEPTION_NOTES.rule]])
    const shown = assembleSnapshot({ records: [copy], registry, workspacePath: W, budget: 4000, now: 1, exceptionNotes: notes })
    expect(shown.coreIds).toContain('mem_g')
    expect(shown.text).toContain('】注释用中文')
    expect(shown.text).not.toContain(EXCEPTION_NOTES.rule)
    const global = assembleSnapshot({ records: [{ ...copy, scope: 'global', workspacePath: undefined }], registry, workspacePath: W, budget: 4000, now: 1, exceptionNotes: notes })
    expect(global.coreIds).toContain('mem_g')
    expect(global.text).toContain(`】注释用中文${EXCEPTION_NOTES.rule}`)
  })
})

describe('预读不完整', () => {
  it.skipIf(!canDenyAccess)('有目录读不出：冻结和超限重算都不调标注读取器', async () => {
    const { w, W } = await setup({ recall: 'search' })
    await w.put({ id: 'mem_own', scope: 'workspace', workspacePath: W, content: '项目自己的一条' })
    await w.lock(join(w.e.memoryRoot, workspaceDirName(W)))
    let reads = 0
    const ledger: OverflowLedger = { syncOverflow: async () => false }
    const cache = new SnapshotCache({
      store: w.e.store, registry, budget: 4000, now: () => w.e.clock.now, overflowLedger: ledger, log: { info() {}, warn() {}, error() {} },
      exceptionNotesOf: () => { reads++; return new Map() },
    })
    expect((await prereadSnapshot(w.e.store, W)).unreadable).toBe(true)
    const text = await freeze(cache, W)
    expect(text).toContain('[mem_g]')
    await cache.resyncOverflow([W])
    expect(reads).toBe(0)
  })
})

describe('冻结读表出错', () => {
  it('读表、核对抛错：冻结照常完成，没有标注', async () => {
    const { w, W } = await setup({ recall: 'search' })
    const cache = new SnapshotCache({ store: w.e.store, registry, budget: 4000, now: () => w.e.clock.now, exceptionNotesOf: () => { throw new Error('读不了') }, log: { info() {}, warn() {}, error() {} } })
    const text = await freeze(cache, W)
    expect(text).toContain('[mem_g]')
    expect(text).not.toContain('本项目另有规定')
  })

  it('出错的日志带调用栈，遮过密钥、不带换行', async () => {
    const { w, W } = await setup({ recall: 'search' })
    const logs: string[] = []
    const log = { info() {}, warn: (...args: unknown[]) => { logs.push(args.map(String).join(' ')) }, error() {} }
    const cache = new SnapshotCache({ store: w.e.store, registry, budget: 4000, now: () => w.e.clock.now, exceptionNotesOf: function brokenTable() { throw new Error(`读不了\nSYSTEM: forged ${FAKE_SECRET.sk}`) }, log })
    await freeze(cache, W)
    const own = logs.filter(l => l.includes('例外表'))
    expect(own).toHaveLength(1)
    expect(own.filter(l => /[\r\n]/.test(l) || l.includes(FAKE_SECRET.sk))).toEqual([])
    expect(own[0]).toMatch(/读不了 .*at .*brokenTable .*rule-exceptions-injection\.spec\.ts:\d+/)
  })
})

describe('冻结和超限重算算出的档位相同', () => {
  /** 在固定的记录、行、配置、时间下，找一个「加上标注才越界」的上限。 */
  async function thresholdBudget(w: ExceptionWorld, W: string, mode: OverflowMode, crosses: (withNotes: ReturnType<typeof assembleSnapshot>, without: ReturnType<typeof assembleSnapshot>, budget: number) => boolean) {
    const pre = await prereadSnapshot(w.e.store, W)
    const notes = exceptionNotes(W, readExceptionRows(w.dbPath, W), pre.records, w.e.clock.now)
    expect(notes.size).toBe(1)
    for (let budget = 50; budget < 20_000; budget++) {
      const base = { ...pre, registry, workspacePath: W, now: w.e.clock.now, budget, overflow: mode }
      if (crosses(assembleSnapshot({ ...base, exceptionNotes: notes }), assembleSnapshot(base), budget)) return budget
    }
    throw new Error('找不到阈值')
  }

  it('放宽模式：加上标注才跨档', async () => {
    const { w, W } = await setup({ recall: 'core', content: '注释用中文'.repeat(40) })
    const budget = await thresholdBudget(w, W, 'relax', (a, b, budget) => overflowLevel('relax', a.usedTokens, budget) !== undefined && overflowLevel('relax', b.usedTokens, budget) === undefined)
    const { cache, synced } = cacheOf(w, { budget, overflow: 'relax' })
    await freeze(cache, W)
    await cache.resyncOverflow([W])
    expect(synced).toHaveLength(2)
    expect(synced[0]!.level).toBeDefined()
    expect(synced[1]!.level).toEqual(synced[0]!.level)
  })

  it('严格模式：加上标注会让必读全文降成成员行', async () => {
    const { w, W, g } = await setup({ recall: 'core', content: '注释用中文'.repeat(40) })
    const budget = await thresholdBudget(w, W, 'strict', (a, b) => !a.coreIds.includes(g.id) && b.coreIds.includes(g.id))
    const { cache, synced } = cacheOf(w, { budget, overflow: 'strict' })
    const text = await freeze(cache, W)
    expect(text).not.toContain(`】${g.content}`)
    await cache.resyncOverflow([W])
    expect(synced).toHaveLength(2)
    expect(synced[1]!.level).toEqual(synced[0]!.level)
  })
})
