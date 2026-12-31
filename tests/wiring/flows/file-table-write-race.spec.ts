import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../../src/storage/file-table.ts'
import { encodeRecord, splitFrontmatter } from '../../../src/storage/frontmatter.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, INDEX_FILE } from '../../../src/storage/paths.ts'
import { MemoryStore } from '../../../src/store.ts'
import { scopeAt } from '../../../src/scope.ts'
import { layerOf } from '../../../src/storage/history.ts'
import { ConcurrentModificationError } from '../../../src/errors.ts'
import { SnapshotStore } from '../../../src/governance/snapshots.ts'
import { PendingDecisionsStore } from '../../../src/governance/decisions.ts'
import { executeConfirm } from '../../../src/tools/confirm.ts'
import { executePromote } from '../../../src/tools/promote.ts'
import { globalConfirmCode, runSavePipeline } from '../../../src/pipeline.ts'
import { renderSaveResult } from '../../../src/tools/save.ts'
import { buildTypeRegistry } from '../../../src/type-registry.ts'
import type { MemorySnapshot, PendingDecision } from '../../../src/governance/schema.ts'
import type { RecallStats } from '../../../src/storage/schema.ts'
import type { MemoryRecord } from '../../../src/record-schema.ts'
import type { LocatedFile } from '../../../src/storage/table.ts'
import type { RejectCode } from '../../../src/contract-codes.ts'
import { executeSnapshotTool } from '../../../src/tools/snapshot.ts'
import { record as baseRecord, candidate } from '../../helpers/record.ts'
import { captureRejection } from '../../helpers/errors.ts'
import { FAKE_SECRET } from '../../helpers/secrets.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../../helpers/in-memory-kv.ts'
import { noInstructions } from '../../helpers/instructions.ts'

// 写路径锁内 locate 之后、写盘之前，别的宿主进程或用户改了这个文件：update 要在新内容上重算，put 要基于新的
// 位置与附加字段重写，都不能拿旧读数盖掉新内容。fs 是进程边界：只给 readFile 套一层，在指定路径第 n 次读完
// 之后用真实 writeFile 换掉内容（与 file-table-maintain-race.spec.ts 同法）。
// writeGate：让一次写临时文件停在半路直到放行，用来把写锁占住。
const { triggers, writeGate } = vi.hoisted(() => ({
  triggers: new Map<string, { afterRead: number; reads: number; text: string | undefined }>(),
  writeGate: { current: undefined as { match: (path: string) => boolean; entered: () => void; release: Promise<void> } | undefined },
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const readFile = vi.fn(async (...args: Parameters<typeof actual.readFile>) => {
    const out = await actual.readFile(...args)
    const t = triggers.get(String(args[0]))
    if (t !== undefined && ++t.reads === t.afterRead) {
      triggers.delete(String(args[0]))
      if (t.text === undefined) await actual.rm(String(args[0]))
      else await actual.writeFile(String(args[0]), t.text, 'utf8')
    }
    return out
  })
  const writeFile = vi.fn(async (...args: Parameters<typeof actual.writeFile>) => {
    const g = writeGate.current
    if (g !== undefined && g.match(String(args[0]))) {
      writeGate.current = undefined
      g.entered()
      await g.release
    }
    return actual.writeFile(...args)
  })
  return { ...actual, readFile, writeFile }
})

/** 让 path 在第 afterRead 次被读完之后换成 text（只触发一次）；text 缺省时删掉这个文件。 */
function changeAfterRead(path: string, text: string | undefined, afterRead: number) {
  triggers.set(path, { afterRead, reads: 0, text })
}

const record = (partial: Partial<MemoryRecord> = {}) => baseRecord({
  id: 'mem_race', name: '竞态', type: 'preference', content: '旧正文',
  createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, lastConfirmedAt: 1_700_000_000_000, ...partial,
})

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-write-race-')) })
afterEach(async () => {
  triggers.clear()
  writeGate.current = undefined
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

const globalDir = () => join(root, GLOBAL_DIR)
const mds = async (dir: string) => (await readdir(dir).catch(() => [] as string[])).filter(n => n.endsWith('.md') && n !== INDEX_FILE).sort()
const newTable = () => new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() })

async function seed(fileName: string, r: MemoryRecord, extras: Record<string, unknown> = {}): Promise<string> {
  await mkdir(globalDir(), { recursive: true })
  const path = join(globalDir(), fileName)
  await writeFile(path, encodeRecord(r, extras), 'utf8')
  return path
}

// 一次 locate 对目标文件读两次：扫 id 行一次、完整解析一次。第 2 次读完即「locate 刚结束」。
const AFTER_LOCATE = 2

describe('update：locate 之后文件被改，在新内容上重算再写', () => {
  it('并发修改不丢；fn 先后见到旧内容与新内容', async () => {
    const path = await seed('竞态.md', record())
    changeAfterRead(path, encodeRecord(record({ content: '并发改的' }), {}), AFTER_LOCATE)
    const seen: string[] = []
    const t = newTable()
    await t.update('mem_race', {}, r => { seen.push(r.content); return { ...r, summary: 'fn 改的摘要' } })
    expect(seen).toEqual(['旧正文', '并发改的'])
    const fm = splitFrontmatter(await readFile(path, 'utf8'))
    expect(fm.body).toContain('并发改的')
    expect(fm.data.summary).toBe('fn 改的摘要')
  })

  it('等锁期间文件被外部改了：update 拿到锁之后才读，fn 只被调一次、见到的就是外部改过的内容', async () => {
    const path = await seed('竞态.md', record())
    await seed('占锁.md', record({ id: 'mem_hold', name: '占锁' }))
    const t = newTable()
    let entered!: () => void
    const isEntered = new Promise<void>(resolve => { entered = resolve })
    let release!: () => void
    writeGate.current = { match: p => p.startsWith(join(globalDir(), '占锁.md.tmp-')), entered, release: new Promise<void>(resolve => { release = resolve }) }
    const holding = t.update('mem_hold', {}, r => ({ ...r, content: '占锁的写' }))
    await isEntered // 写锁被占着

    const seen: string[] = []
    const waiting = t.update('mem_race', {}, r => { seen.push(r.content); return { ...r, summary: 'fn 改的摘要' } })
    await writeFile(path, encodeRecord(record({ content: '等锁时外部改的' }), {}), 'utf8')
    release()
    await holding
    await waiting

    expect(seen).toEqual(['等锁时外部改的'])
    const fm = splitFrontmatter(await readFile(path, 'utf8'))
    expect(fm.body).toContain('等锁时外部改的')
    expect(fm.data.summary).toBe('fn 改的摘要')
  })

  it('每次重读都又被改：到上限报错，不覆盖别人的内容', async () => {
    const path = await seed('竞态.md', record())
    let calls = 0
    const t = newTable()
    // fn 运行时正处于 locate 与写盘之间：在这里同步写盘，等于每一轮都有别的进程抢先改了文件
    const err = await captureRejection(t.update('mem_race', {}, r => {
      calls++
      writeFileSync(path, encodeRecord(record({ content: `第 ${calls} 次并发` }), {}), 'utf8')
      return { ...r, summary: '不该落盘' }
    }))
    expect(err).toBeInstanceOf(ConcurrentModificationError)
    expect(calls).toBe(3)
    const text = await readFile(path, 'utf8')
    expect(text).toContain('第 3 次并发')
    expect(text).not.toContain('不该落盘')
  })

  it.each([
    ['占名之前', AFTER_LOCATE],
    ['占名之后、删旧文件之前', AFTER_LOCATE + 1],
  ])('改名（文件搬家）时%s源文件被改：源文件的新内容保留，重算后才搬', async (_label, afterRead) => {
    const path = await seed('竞态.md', record())
    changeAfterRead(path, encodeRecord(record({ content: '并发改的' }), {}), afterRead)
    const t = newTable()
    await t.update('mem_race', {}, r => ({ ...r, name: '改名后' }))
    expect(await mds(globalDir())).toEqual(['改名后.md'])
    const text = await readFile(join(globalDir(), '改名后.md'), 'utf8')
    expect(text).toContain('并发改的')
    expect(text).toContain('name: 改名后')
  })
})

describe('put：locate 之后文件被改，按新的位置与附加字段重写', () => {
  it('并发加上的未知 frontmatter 字段不丢，正文以 put 的值为准', async () => {
    const path = await seed('竞态.md', record())
    changeAfterRead(path, encodeRecord(record({ content: '并发改的' }), { owner: 'me' }), AFTER_LOCATE)
    await newTable().put(record({ content: 'put 的正文' }), {})
    const fm = splitFrontmatter(await readFile(path, 'utf8'))
    expect(fm.data.owner).toBe('me')
    expect(fm.body).toContain('put 的正文')
  })
})

/** 工具读到目标之后、写回之前，别处动了这条记忆（经工具自己那次 get 的时机注入，动作走真实文件）。 */
function afterGet(store: MemoryStore, id: string, act: (loc: LocatedFile) => Promise<void>) {
  const get = store.get.bind(store)
  let fired = false
  vi.spyOn(store, 'get').mockImplementation(async (gid, hint, opts) => {
    const r = await get(gid, hint, opts)
    if (gid === id && !fired && r !== undefined) {
      fired = true
      await act((await store.locate(gid, hint))!)
    }
    return r
  })
}
function changeContentAfterGet(store: MemoryStore, id: string, content: string) {
  afterGet(store, id, loc => writeFile(loc.filePath, encodeRecord({ ...loc.record, content }, loc.extras), 'utf8'))
}
/** 别处把它删了：硬删 = 文件没了；软删 = 文件里 status 改成 deleted（随后维护点才搬进 .archive/）。 */
const removals = {
  硬删: (loc: LocatedFile) => rm(loc.filePath),
  软删: (loc: LocatedFile) => writeFile(loc.filePath, encodeRecord({ ...loc.record, status: 'deleted', deletedAt: Date.now() }, loc.extras), 'utf8'),
}

describe('读改写的工具调用：读到之后被别处改过的正文不丢', () => {
  const newStore = () => new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
  const bodyOf = async (store: MemoryStore, id: string) => (await store.get(id))!.content

  it('memory_confirm refresh 只改 lastConfirmedAt', async () => {
    const store = newStore()
    await store.put(record())
    changeContentAfterGet(store, 'mem_race', '并发改的')
    const deps = {
      store, now: () => 5000, instructions: noInstructions,
      decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()),
      snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()),
    }
    expect((await executeConfirm({ action: 'refresh', memoryId: 'mem_race' }, { workspacePath: '/proj' }, deps)).kind).toBe('refreshed')
    vi.restoreAllMocks()
    expect(await bodyOf(store, 'mem_race')).toBe('并发改的')
    expect((await store.get('mem_race'))!.lastConfirmedAt).toBe(5000)
  })

  const wsRecord = () => record({ scope: 'workspace', workspacePath: '/proj', globalCandidate: true })
  const promoteDeps = (store: MemoryStore) => ({
    store, agentsMd: { append: async () => {} }, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()),
  })

  it('memory_promote dismiss 只清候选标记', async () => {
    const store = newStore()
    await store.put(wsRecord())
    changeContentAfterGet(store, 'mem_race', '并发改的')
    const r = await executePromote({ confirmedIds: ['mem_race'], target: 'global', dismiss: true }, { workspacePath: '/proj' }, promoteDeps(store))
    expect(r.dismissed).toEqual(['mem_race'])
    vi.restoreAllMocks()
    const after = (await store.get('mem_race', { workspacePath: '/proj' }))!
    expect(after.content).toBe('并发改的')
    expect(after.globalCandidate).toBeUndefined()
  })

  it('memory_promote 提升到 global：读到之后正文被改过就不搬，计入 skipped，新正文留在项目里', async () => {
    const store = newStore()
    await store.put(wsRecord())
    changeContentAfterGet(store, 'mem_race', '并发改的')
    const r = await executePromote({ confirmedIds: ['mem_race'], target: 'global' }, { workspacePath: '/proj' }, promoteDeps(store))
    expect(r.promoted).toEqual([])
    expect(r.skipped).toEqual(['mem_race'])
    vi.restoreAllMocks()
    const after = (await store.get('mem_race', { workspacePath: '/proj' }))!
    expect(after.scope).toBe('workspace')
    expect(after.content).toBe('并发改的')
  })

  it('memory_save 的 supersedes 只改旧记忆的 status', async () => {
    const store = newStore()
    const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
    const deps = { store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), workspacePath: '/proj' as string | undefined, session: { id: 's1', lastSeq: 42 } }
    const old = await runSavePipeline(candidate({ content: '旧说法' }), deps)
    if (old.kind !== 'saved') throw new Error(old.kind)
    changeContentAfterGet(store, old.record.id, '并发改的')
    await runSavePipeline(candidate({ content: '完全不同的新说法', force: true, supersedes: [old.record.id] }), deps)
    vi.restoreAllMocks()
    const after = (await store.get(old.record.id, { workspacePath: '/proj' }))!
    expect(after.status).toBe('superseded')
    expect(after.content).toBe('并发改的')
  })
})

describe('memory_snapshot restore：预读之后被改的记录按「快照后被修改」跳过', () => {
  async function setup() {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ content: '快照时' }))
    const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
    const snap = await snapshots.capture({ operation: 'manual', description: 'd', records: [(await store.get('mem_race'))!] }, Date.now())
    changeContentAfterGet(store, 'mem_race', '并发改的')
    return { store, deps: { store, snapshots }, snap }
  }

  it('overwriteChanged=false：不覆盖并发修改，计入 skipped，提示里给出 overwriteChanged 参数', async () => {
    const { store, deps, snap } = await setup()
    const r = await executeSnapshotTool({ action: 'restore', snapshotId: snap.id }, { workspacePath: '/proj' }, deps)
    vi.restoreAllMocks()
    if (r.kind !== 'restored') throw new Error(r.kind)
    expect(r.restored).toEqual([])
    expect(r.skipped).toEqual(['mem_race'])
    expect(r.message).toContain('overwriteChanged: true')
    expect((await store.get('mem_race'))!.content).toBe('并发改的')
  })

  it('overwriteChanged=true：照常覆盖', async () => {
    const { store, deps, snap } = await setup()
    const r = await executeSnapshotTool({ action: 'restore', snapshotId: snap.id, overwriteChanged: true }, { workspacePath: '/proj' }, deps)
    vi.restoreAllMocks()
    if (r.kind !== 'restored') throw new Error(r.kind)
    expect(r.restored).toEqual(['mem_race'])
    expect((await store.get('mem_race'))!.content).toBe('快照时')
  })
})

describe('读改写的工具调用：读到之后记录被别处删掉，返回可读结果而不是抛错', () => {
  const newStore = () => new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
  const confirmDeps = (store: MemoryStore) => ({
    store, now: () => 5000, instructions: noInstructions,
    decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()),
    snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()),
  })
  const wsRecord = () => record({ scope: 'workspace', workspacePath: '/proj', globalCandidate: true })
  const promoteDeps = (store: MemoryStore) => ({
    store, agentsMd: { append: async () => {} }, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()),
  })

  it.each(Object.keys(removals) as Array<keyof typeof removals>)('memory_confirm refresh（%s）：返回 error「记忆不存在或已删除」', async how => {
    const store = newStore()
    await store.put(record())
    afterGet(store, 'mem_race', removals[how])
    const r = await executeConfirm({ action: 'refresh', memoryId: 'mem_race' }, { workspacePath: '/proj' }, confirmDeps(store))
    expect(r).toMatchObject({ kind: 'error', message: '记忆不存在或已删除：mem_race' })
  })

  it.each(Object.keys(removals) as Array<keyof typeof removals>)('memory_promote dismiss（%s）：计入 skipped', async how => {
    const store = newStore()
    await store.put(wsRecord())
    afterGet(store, 'mem_race', removals[how])
    const r = await executePromote({ confirmedIds: ['mem_race'], target: 'global', dismiss: true }, { workspacePath: '/proj' }, promoteDeps(store))
    expect(r.dismissed).toEqual([])
    expect(r.skipped).toEqual(['mem_race'])
    expect(r.message).toContain('不存在或已删除')
  })

  it.each(Object.keys(removals) as Array<keyof typeof removals>)('memory_promote 提升到 global（%s）：计入 skipped，不报已提升', async how => {
    const store = newStore()
    await store.put(wsRecord())
    afterGet(store, 'mem_race', removals[how])
    const r = await executePromote({ confirmedIds: ['mem_race'], target: 'global' }, { workspacePath: '/proj' }, promoteDeps(store))
    expect(r.promoted).toEqual([])
    expect(r.skipped).toEqual(['mem_race'])
    vi.restoreAllMocks()
    const after = await store.get('mem_race', { workspacePath: '/proj' })
    expect(after === undefined || after.scope === 'workspace').toBe(true)
  })

  it.each(Object.keys(removals) as Array<keyof typeof removals>)('memory_promote 写入 AGENTS.md（%s）：计入 skipped，不写 AGENTS.md', async how => {
    const store = newStore()
    await store.put(wsRecord())
    afterGet(store, 'mem_race', removals[how])
    const lines: string[] = []
    const deps = { ...promoteDeps(store), agentsMd: { append: async (l: string) => { lines.push(l) } } }
    const r = await executePromote({ confirmedIds: ['mem_race'], target: 'agents-md' }, { workspacePath: '/proj' }, deps)
    expect(r.promoted).toEqual([])
    expect(r.skipped).toEqual(['mem_race'])
    expect(lines).toEqual([])
  })

  it('memory_save 的 supersedes 目标被硬删：照常保存新记忆，静默跳过（同目标本就不存在时）', async () => {
    const store = newStore()
    const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
    const deps = { store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), workspacePath: '/proj' as string | undefined, session: { id: 's1', lastSeq: 42 } }
    const old = await runSavePipeline(candidate({ content: '旧说法' }), deps)
    if (old.kind !== 'saved') throw new Error(old.kind)
    afterGet(store, old.record.id, removals.硬删)
    const r = await runSavePipeline(candidate({ content: '完全不同的新说法', force: true, supersedes: [old.record.id] }), deps)
    expect(r.kind).toBe('saved')
    vi.restoreAllMocks()
    expect(await store.get(old.record.id, { workspacePath: '/proj' })).toBeUndefined()
  })
})

describe('memory_save supersedes：读到旧记忆之后、置 superseded 之前它被改过，不动', () => {
  const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
  const later = 1_700_000_005_000
  const changes: Array<[string, (store: MemoryStore, loc: LocatedFile) => Promise<unknown>]> = [
    ['被别的会话改写过', (store, loc) => store.update(loc.record, r => ({ ...r, content: '别的会话改的', updatedAt: later }))],
    ['被提升为全局、时间戳没变', (store, loc) => store.update(loc.record, ({ workspacePath: _, ...r }) => ({ ...r, scope: 'global' }))],
  ]

  it.each(changes)('%s：新记忆照常保存，旧记忆保持在用', async (_label, change) => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    const deps = { store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), workspacePath: '/proj' as string | undefined, session: { id: 's1', lastSeq: 42 } }
    const old = await runSavePipeline(candidate({ content: '旧说法' }), deps)
    if (old.kind !== 'saved') throw new Error(old.kind)
    afterGet(store, old.record.id, async loc => { await change(store, loc) })
    const r = await runSavePipeline(candidate({ content: '完全不同的新说法', force: true, supersedes: [old.record.id] }), deps)
    expect(r.kind).toBe('saved')
    vi.restoreAllMocks()
    expect((await store.get(old.record.id, { workspacePath: '/proj' }))!.status).toBe('active')
  })

  it.each([
    ['新建', false],
    ['更新', true],
  ])('%s：其间被别的会话改写过的目标不进主记录，回执写它写入时被别处改动', async (_label, isUpdate) => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    const deps = { store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), workspacePath: '/proj' as string | undefined, session: { id: 's1', lastSeq: 42 } }
    const old = await runSavePipeline(candidate({ content: '旧说法' }), deps)
    const live = await runSavePipeline(candidate({ name: '另一条旧的', content: '另一件事的旧说法', force: true }), deps)
    const target = await runSavePipeline(candidate({ name: '要更新的', content: '要更新的说法', force: true }), deps)
    if (old.kind !== 'saved' || live.kind !== 'saved' || target.kind !== 'saved') throw new Error('seed')
    afterGet(store, old.record.id, loc => store.update(loc.record, r => ({ ...r, content: '别的会话改的', updatedAt: later })).then(() => {}))
    const supersedes = [old.record.id, live.record.id]
    const r = await runSavePipeline(isUpdate
      ? candidate({ action: 'update', change: 'correct', id: target.record.id, name: '要更新的', content: '改过的说法', supersedes })
      : candidate({ content: '完全不同的新说法', force: true, supersedes }), deps)
    vi.restoreAllMocks()
    if (r.kind !== 'saved' && r.kind !== 'updated') throw new Error(r.kind)
    expect((await store.get(r.record.id, { workspacePath: '/proj' }))!.supersedes).toEqual([live.record.id])
    expect(renderSaveResult(r)).toContain(`${old.record.id} 写入时被别处改动，没有接替。`)
    expect((await store.get(old.record.id, { workspacePath: '/proj' }))!.status).toBe('active')
  })
})

describe('memory_save update 带 supersedes：读到目标之后、写入之前它的 supersedes 被别处改过', () => {
  const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
  const later = 1_700_000_005_000

  it('别的写入给它记上了已失效的 A，再传 A：按写入时的原记录判原有关系保留', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    const deps = { store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), workspacePath: '/proj' as string | undefined, session: { id: 's1', lastSeq: 42 } }
    const a = await runSavePipeline(candidate({ content: '旧说法' }), deps)
    if (a.kind !== 'saved') throw new Error(a.kind)
    const successor = await runSavePipeline(candidate({ name: '真正的接替者', content: '完全不同的新说法', force: true, supersedes: [a.record.id] }), deps)
    const target = await runSavePipeline(candidate({ name: '要更新的', content: '要更新的说法', force: true }), deps)
    if (successor.kind !== 'saved' || target.kind !== 'saved') throw new Error('seed')
    afterGet(store, target.record.id, loc => store.update(loc.record, r => ({ ...r, supersedes: [a.record.id], updatedAt: later })).then(() => {}))
    const r = await runSavePipeline(candidate({ action: 'update', change: 'correct', id: target.record.id, name: '要更新的', content: '改过的说法', supersedes: [a.record.id] }), deps)
    vi.restoreAllMocks()
    if (r.kind !== 'updated') throw new Error(r.kind)
    expect((await store.get(target.record.id, { workspacePath: '/proj' }))!.supersedes).toEqual([a.record.id])
    expect(renderSaveResult(r)).toContain(`${a.record.id} 已失效，原有关系保留。`)
  })
})

describe('memory_save update：读到目标之后、写入之前目标被别处动过', () => {
  const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
  const saveDeps = (store: MemoryStore, snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())) => ({
    store, registry, workspacePath: '/proj' as string | undefined, session: { id: 's1', lastSeq: 42 }, snapshots,
  })
  const later = 1_700_000_005_000
  // 管线读目标那一次 locate 读完即改：之后的去重、密钥检测都在旧读数上做，进了写入段才读到新内容
  const changes: Array<[string, string | undefined, RejectCode]> = [
    ['软删了', encodeRecord(record({ status: 'deleted', deletedAt: later, updatedAt: later }), {}), 'target-missing'],
    ['硬删了', undefined, 'target-missing'],
  ]

  it.each([['界面直接改过', '用户改的'], ['别的会话改写过', '别的会话改的']])('%s 正文：整条替换照常落盘，被盖掉的那一版在改前快照里', async (_label, content) => {
    const path = await seed('mem_race.md', record())
    changeAfterRead(path, encodeRecord(record({ content, updatedAt: later }), {}), AFTER_LOCATE)
    const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    const r = await runSavePipeline(candidate({ action: 'update', change: 'correct', id: 'mem_race', confirmGlobal: globalConfirmCode('s1', record()), name: '竞态', type: 'preference', content: '模型想改成这样' }), saveDeps(store, snapshots))
    expect(r.kind).toBe('updated')
    expect((await store.get('mem_race'))!.content).toBe('模型想改成这样')
    expect((await snapshots.list()).map(s => s.data.map(d => d.content))).toEqual([[content]])
  })

  it.each(changes)('%s：回拒绝，记录保持改过之后那一版', async (_label, text, code) => {
    const path = await seed('mem_race.md', record())
    changeAfterRead(path, text, AFTER_LOCATE)
    const r = await runSavePipeline(candidate({ action: 'update', change: 'correct', id: 'mem_race', confirmGlobal: globalConfirmCode('s1', record()), name: '竞态', type: 'preference', content: '模型想改成这样' }), saveDeps(new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())))
    expect(r).toMatchObject({ kind: 'rejected', code, subcode: 'changed-after-read' })
    expect(await readFile(path, 'utf8').catch(() => undefined)).toBe(text)
  })

  it('精确修改：算好新正文之后正文被别处改过，在最新正文上重做一次，结果说明期间有人改过并附合并后的全文', async () => {
    const path = await seed('mem_race.md', record({ content: '端口 3000，超时 5 秒' }))
    changeAfterRead(path, encodeRecord(record({ content: '端口 3000，超时 30 秒', updatedAt: later }), {}), AFTER_LOCATE)
    const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    const r = await runSavePipeline(
      { action: 'update', change: 'correct', id: 'mem_race', confirmGlobal: globalConfirmCode('s1', record({ content: '端口 3000，超时 5 秒' })), sourceMode: 'user-explicit', edits: [{ oldString: '端口 3000', newString: '端口 8080' }] },
      saveDeps(store, snapshots),
    )
    if (r.kind !== 'updated') throw new Error(r.kind)
    expect(r.record.content).toBe('端口 8080，超时 30 秒')
    expect(r.warnings).toContainEqual(expect.objectContaining({ code: 'edit-rebased', text: expect.stringContaining('端口 8080，超时 30 秒') }))
    expect((await store.get('mem_race'))!.content).toBe('端口 8080，超时 30 秒')
    // 撤销只撤这一次：改前快照是别处改过之后的那一版
    expect((await snapshots.list()).map(s => s.data[0]!.content)).toEqual(['端口 3000，超时 30 秒'])
  })

  it('精确修改：别处把要替换的那段原文改掉了，重做命不中，回拒绝并附最新正文，别处改的原样留着', async () => {
    const path = await seed('mem_race.md', record({ content: '端口 3000，超时 5 秒' }))
    const text = encodeRecord(record({ content: '端口 9000，超时 5 秒', updatedAt: later }), {})
    changeAfterRead(path, text, AFTER_LOCATE)
    const r = await runSavePipeline(
      { action: 'update', change: 'correct', id: 'mem_race', confirmGlobal: globalConfirmCode('s1', record({ content: '端口 3000，超时 5 秒' })), sourceMode: 'user-explicit', edits: [{ oldString: '端口 3000', newString: '端口 8080' }] },
      saveDeps(new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())),
    )
    expect(r).toMatchObject({ kind: 'rejected', code: 'edit-not-found', reason: expect.stringContaining('端口 9000，超时 5 秒') })
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('精确修改没传名称和摘要：别处改过的名称、摘要、标签都留着，不被预读的旧值盖回', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ scope: 'workspace', workspacePath: '/proj', content: '端口 3000' }))
    afterGet(store, 'mem_race', async loc => { await store.update(loc.record, r => ({ ...r, name: '新名称', summary: '新摘要', tags: ['新标签'] })) })
    const r = await runSavePipeline({ action: 'update', change: 'correct', id: 'mem_race', sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '8080' }] }, saveDeps(store))
    expect(r.kind).toBe('updated')
    vi.restoreAllMocks()
    expect(await store.get('mem_race', { workspacePath: '/proj' })).toMatchObject({ content: '端口 8080', name: '新名称', summary: '新摘要', tags: ['新标签'] })
  })

  const update = () => candidate({ action: 'update', change: 'correct', id: 'mem_race', confirmGlobal: globalConfirmCode('s1', record()), name: '竞态', type: 'preference', content: '模型想改成这样' })

  it('整条替换期间别处清了候选标记、改了注入档位、有效期和锁：落盘后都还在', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ scope: 'workspace', workspacePath: '/proj', globalCandidate: true }))
    const validTo = Date.now() + 30 * 86_400_000
    afterGet(store, 'mem_race', async loc => {
      await store.update(loc.record, r => ({ ...r, globalCandidate: false, recall: 'pinned', locked: true, lockedUntil: validTo, validTo, related: ['mem_other'] }))
    })
    const r = await runSavePipeline({ ...update(), scope: 'workspace' }, saveDeps(store))
    expect(r.kind).toBe('updated')
    vi.restoreAllMocks()
    expect(await store.get('mem_race', { workspacePath: '/proj' })).toMatchObject({
      content: '模型想改成这样', globalCandidate: false, recall: 'pinned', locked: true, lockedUntil: validTo, related: ['mem_other'],
    })
    // 有效期落盘到分钟
    expect(Math.abs((await store.get('mem_race', { workspacePath: '/proj' }))!.validTo! - validTo)).toBeLessThan(60_000)
  })

  it('这次传了截止时间，别处同时把起点改到它之后：锁内拼出的有效期颠倒，回拒绝，别处改的留着', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ scope: 'workspace', workspacePath: '/proj' }))
    const day = 86_400_000
    const now = new Date(2030, 0, 10, 12, 0).getTime()
    afterGet(store, 'mem_race', async loc => { await store.update(loc.record, r => ({ ...r, validFrom: now + 20 * day })) })
    const r = await runSavePipeline({ ...update(), scope: 'workspace', validTo: '2030-01-20 12:00' }, { ...saveDeps(store), now: () => now })
    expect(r).toMatchObject({ kind: 'rejected', code: 'validity-reversed' })
    vi.restoreAllMocks()
    expect(await store.get('mem_race', { workspacePath: '/proj' })).toMatchObject({ content: '旧正文', validFrom: now + 20 * day })
  })

  it('精确修改没传名称，别处同时把名称改成带密钥的：锁内按合并后的记录重查，回拒绝', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ scope: 'workspace', workspacePath: '/proj', content: '端口 3000' }))
    afterGet(store, 'mem_race', async loc => { await store.update(loc.record, r => ({ ...r, name: `部署口令 ${FAKE_SECRET.github}` })) })
    const r = await runSavePipeline({ action: 'update', change: 'correct', id: 'mem_race', sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '8080' }] }, saveDeps(store))
    expect(r).toMatchObject({ kind: 'rejected', code: 'secret-critical' })
    vi.restoreAllMocks()
    expect((await store.get('mem_race', { workspacePath: '/proj' }))!.content).toBe('端口 3000')
  })

  it('两个会话同时补证同一条：两次都生效，出处清单里两个锚都在、原来的也在', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ scope: 'workspace', workspacePath: '/proj' }))
    const corroborate = (sessionId: string) => runSavePipeline(
      { action: 'update', change: 'corroborate', id: 'mem_race', sourceMode: 'environment-observed' },
      { ...saveDeps(store), session: { id: sessionId, lastSeq: 7 } })
    // 第一个会话读到目标之后，第二个会话的补证整个做完
    let nested: Promise<unknown> | undefined
    afterGet(store, 'mem_race', async () => { nested = corroborate('s2'); await nested })
    expect((await corroborate('s1')).kind).toBe('updated')
    expect(await nested).toMatchObject({ kind: 'updated' })
    vi.restoreAllMocks()
    expect((await store.get('mem_race', { workspacePath: '/proj' }))!.sourceTrail?.map(a => a.sessionId)).toEqual(['s1', 's2', 's'])
  })

  it('子 agent 精确修改没传类型，别处同时把类型改成子 agent 写不了的：锁内按最新类型重判，回拒绝', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    const delegation = { sessionId: 'child', depth: 1, parentSessionId: 'root', rootSessionId: 'root' }
    await store.put(record({ scope: 'workspace', workspacePath: '/proj', type: 'knowledge', content: '端口 3000', delegation }))
    let hits = 0
    // 归属检查、管线预读各读一次目标，第二次读完再改
    const get = store.get.bind(store)
    vi.spyOn(store, 'get').mockImplementation(async (id, hint, opts) => {
      const r = await get(id, hint, opts)
      if (id === 'mem_race' && ++hits === 2) await store.update(r!, cur => ({ ...cur, type: 'preference' }))
      return r
    })
    const r = await runSavePipeline(
      { action: 'update', change: 'correct', id: 'mem_race', sourceMode: 'environment-observed', edits: [{ oldString: '3000', newString: '8080' }] },
      { ...saveDeps(store), session: { id: 'child', lastSeq: 42 }, delegation: { depth: 1, parentSessionId: 'root', rootSessionId: 'root', mode: 'one-shot' as const } })
    vi.restoreAllMocks()
    expect(hits).toBeGreaterThanOrEqual(2)
    expect(r).toMatchObject({ kind: 'rejected', code: 'subagent-restricted', subcode: 'changed-after-read' })
    expect(await store.get('mem_race', { workspacePath: '/proj' })).toMatchObject({ content: '端口 3000', type: 'preference' })
  })

  it('要替代的旧记忆在读到之后被别处上了锁（修改时间没变）：照常替代，锁留着，改前快照里也带着锁', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_old', name: '旧说法', scope: 'workspace', workspacePath: '/proj' }))
    afterGet(store, 'mem_old', async loc => { await store.update(loc.record, r => ({ ...r, locked: true })) })
    const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
    const r = await runSavePipeline(candidate({ scope: 'workspace', content: '完全不同的新说法', force: true, supersedes: ['mem_old'] }), saveDeps(store, snapshots))
    expect(r.kind).toBe('saved')
    vi.restoreAllMocks()
    expect(await store.get('mem_old', { workspacePath: '/proj' })).toMatchObject({ status: 'superseded', locked: true })
    expect((await snapshots.list()).map(s => s.data.map(d => [d.id, d.locked]))).toEqual([[['mem_old', true]]])
  })

  it('别的会话刚做完一次状态变化，这次的状态变化落在它上面：它那一版留成历史版本，不并进这个会话的合并窗口', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ scope: 'workspace', workspacePath: '/proj' }))
    const change = (sessionId: string, content: string) => runSavePipeline(
      { ...update(), scope: 'workspace', change: 'state-change', content },
      { ...saveDeps(store), session: { id: sessionId, lastSeq: 7 } })
    let nested: Promise<unknown> | undefined
    afterGet(store, 'mem_race', async () => { nested = change('s2', '别的会话的新状态'); await nested })
    expect((await change('s1', '这个会话的新状态')).kind).toBe('updated')
    expect(await nested).toMatchObject({ kind: 'updated' })
    vi.restoreAllMocks()
    const loc = (await store.locate('mem_race', { workspacePath: '/proj' }))!
    expect(loc.record.content).toBe('这个会话的新状态')
    const { versions } = await store.history.list(layerOf(loc), 'mem_race')
    expect(versions.map(v => v.record.content)).toEqual(['旧正文', '别的会话的新状态'])
    expect(versions.every(v => v.endedAt >= v.startedAt)).toBe(true)
  })

  const moves: Array<[string, (store: MemoryStore, loc: LocatedFile) => Promise<unknown>]> = [
    ['提升为全局', (store, loc) => store.update(loc.record, ({ workspacePath: _, ...r }) => ({ ...r, scope: 'global' }))],
    ['软删', (store, loc) => store.softDelete(loc.record, { now: later })],
    ['移到别的项目', (store, loc) => store.put({ ...loc.record, workspacePath: '/other' }, { kind: 'workspace', workspacePath: '/proj' })],
    ['标成已取代', (store, loc) => store.update(loc.record, r => ({ ...r, status: 'superseded' }))],
  ]
  it.each(moves)('预读之后目标被%s：回拒绝，不按预读时的判断写进去', async (_label, move) => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ scope: 'workspace', workspacePath: '/proj' }))
    afterGet(store, 'mem_race', async loc => { await move(store, loc) })
    const snapshotsOf = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
    const r = await runSavePipeline({ ...update(), scope: 'workspace' }, saveDeps(store, snapshotsOf))
    expect(r).toMatchObject({ kind: 'rejected', code: 'target-missing', subcode: 'changed-after-read' })
    vi.restoreAllMocks()
    const copies = [await store.get('mem_race', { workspacePath: '/proj' }), await store.get('mem_race', { workspacePath: '/other' })].filter(c => c !== undefined)
    expect(copies.map(c => c.content)).toEqual(copies.map(() => '旧正文'))
    expect(await snapshotsOf.list()).toEqual([])
  })

  it('文件原样移进 .archive/（frontmatter 没改）：按已删除回拒绝，不搬回顶层', async () => {
    const path = await seed('mem_race.md', record())
    const archived = join(globalDir(), ARCHIVE_DIR, 'mem_race.md')
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    afterGet(store, 'mem_race', async () => {
      await mkdir(join(globalDir(), ARCHIVE_DIR), { recursive: true })
      await rename(path, archived)
    })
    const r = await runSavePipeline(update(), saveDeps(store))
    expect(r).toMatchObject({ kind: 'rejected', code: 'target-missing', subcode: 'changed-after-read' })
    expect(await mds(globalDir())).toEqual([])
    expect(await readFile(archived, 'utf8')).toBe(encodeRecord(record(), {}))
  })

  it('本项目那份被只删这一层、global 有同 id 同时间戳的副本：回拒绝，global 那份不动、不被搬走', async () => {
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ content: '全局那份' }))
    await store.put(record({ scope: 'workspace', workspacePath: '/proj', content: '项目那份' }), { kind: 'workspace', workspacePath: '/proj' })
    afterGet(store, 'mem_race', async loc => {
      expect(loc.record.content).toBe('项目那份')
      expect(await store.hardDelete(loc.record, { at: scopeAt(loc.record.workspacePath) })).toBe(true)
    })
    const r = await runSavePipeline(update(), saveDeps(store))
    expect(r).toMatchObject({ kind: 'rejected', code: 'target-missing', subcode: 'changed-after-read' })
    vi.restoreAllMocks()
    expect(await store.get('mem_race', { workspacePath: '/proj' })).toMatchObject({ scope: 'global', content: '全局那份' })
  })

  it('读到之后没人动过：照常写入', async () => {
    await seed('mem_race.md', record())
    const store = new MemoryStore(newTable(), undefined, new InMemoryBatchKvTable())
    const r = await runSavePipeline(candidate({ action: 'update', change: 'correct', id: 'mem_race', confirmGlobal: globalConfirmCode('s1', record()), name: '竞态', type: 'preference', content: '模型想改成这样' }), saveDeps(store))
    expect(r.kind).toBe('updated')
    expect((await store.get('mem_race'))!.content).toBe('模型想改成这样')
  })
})
