import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { createGunzip } from 'node:zlib'
import { MemoryStore } from '../../src/store.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { ARCHIVE_DIR, DREAM_SNAPSHOTS_DIR, GLOBAL_DIR, HISTORY_DIR, INDEX_FILE, STATE_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { atomicWrite } from '../../src/storage/state-files.ts'
import { TMP_STALE_MS } from '../../src/storage/stale-tmp.ts'
import { STATE_CHANGE_VERSION, type HistoryVersion } from '../../src/storage/history.ts'
import { tarEntries } from '../../src/storage/tar-stream.ts'
import { DreamSnapshots, PRE_RUN_PACKS_MAX } from '../../src/governance/dream-snapshots.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import { record } from '../helpers/record.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { writeTopicIndex } from '../helpers/topic-fixture.ts'
import { exitedPid } from '../helpers/pids.ts'

// 运行前快照：拍什么、放哪、说明文件、拍不成时、保留和清扫、一串做完没有回执删包。锁外复制、锁内复核在 scope-pack.spec.ts。
// 文件系统和时钟是进程边界：真文件建在临时目录，时钟由用例推进。

const DAY = 86_400_000
const T0 = 1_800_000_000_000
const GLOBAL: Scope = { kind: 'global' }
const WS: Scope = { kind: 'workspace', workspacePath: '/proj/a' }
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-dream-snap-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function world(opts: { isEnabled?: boolean } = {}) {
  const stats = new InMemoryBatchKvTable<RecallStats>()
  const table = new FileTable({ root, stats, log: quiet, now: () => T0 })
  const store = new MemoryStore(table, quiet, stats)
  const clock = { now: T0, retentionDays: 14, isEnabled: opts.isEnabled ?? true }
  const pending = new InMemoryKvTable<PendingDecision>()
  const decisions = new PendingDecisionsStore(pending)
  const warnings: string[] = []
  const snaps = new DreamSnapshots({
    dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store, decisions, atomicWrite,
    retentionMs: () => clock.retentionDays * DAY, isEnabled: () => clock.isEnabled, now: () => clock.now, log: { warn: m => warnings.push(m) },
  })
  return { store, table, snaps, clock, decisions, pending, warnings }
}
type World = ReturnType<typeof world>

const snapDir = (scope: Scope) => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update(scopeKey(scope)).digest('hex'))
const packOf = (scope: Scope, chainId: string) => join(snapDir(scope), `${chainId}.tgz`)
const noteOf = async (scope: Scope, chainId: string) => JSON.parse(await readFile(join(snapDir(scope), `${chainId}.json`), 'utf8')) as Record<string, unknown>
const exists = (path: string) => stat(path).then(() => true, () => false)

/** 包里的路径带目录名前缀：把一个目录的真相换成包里的样子。 */
const prefixed = (name: string, files: Map<string, string>) => new Map([...files].map(([rel, text]) => [`${name}/${rel}`, text]))

async function readPack(path: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for await (const e of tarEntries(createReadStream(path).pipe(createGunzip()))) out.set(e.path, e.data.toString('utf8'))
  return out
}

/** 范围目录里四样真相（顶层 *.md 除 MEMORY.md、.archive/、.history/、_index/ 下的 .md）的相对路径和内容。 */
async function truthOf(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const rel = relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/')
    if (rel === INDEX_FILE || (!rel.includes('/') ? false : !/^(\.archive|\.history|_index)\//.test(rel))) continue
    out.set(rel, await readFile(join(dir, rel), 'utf8'))
  }
  return out
}

const versionOf = (r: MemoryRecord, versionId: string): HistoryVersion => ({ versionId, record: r, extras: {}, startedAt: r.createdAt, endedAt: r.updatedAt + 1, kind: STATE_CHANGE_VERSION, writes: [] })

async function seedGlobal(w: World) {
  const a = record({ id: 'mem_a', name: '甲', content: '甲的正文', createdAt: T0, updatedAt: T0 })
  const b = record({ id: 'mem_b', name: '乙', content: '乙的正文', createdAt: T0, updatedAt: T0 })
  const c = record({ id: 'mem_c', name: '丙', content: '丙的正文', createdAt: T0, updatedAt: T0 })
  for (const r of [a, b, c]) await w.store.create(r)
  await w.store.softDelete({ id: 'mem_c' })
  const dir = join(root, GLOBAL_DIR)
  await w.table.history.write({ dir, loc: { scope: 'global' } }, versionOf(a, '20261101T000000000Z'))
  await writeTopicIndex(dir, [{ name: '发版', about: '发版的说明', members: ['mem_a', 'mem_b'] }])
  await w.store.maintain(GLOBAL)
  return { a, b, c, dir }
}

/** 开一串并拍好包（runDreams 里的顺序：记开始的写入段里开串，读基线之前拍）。 */
async function pack(w: World, scope: Scope, runId: string) {
  const chain = await w.store.writeSection(() => w.snaps.begin(scope, runId, runId))
  await w.snaps.take(scope, chain!)
  return chain!
}

/** 运行记录合成一串用的那张表：运行 id → 串 id（取自 runChains）。 */
const chainsOf = async (w: { snaps: DreamSnapshots }) => new Map([...(await w.snaps.runChains())].map(([runId, c]) => [runId, c.chain]))

describe('包的内容、位置、说明文件', () => {
  it('包里是范围目录的四样真相（不含 MEMORY.md），路径是「目录名/相对目录的路径」（全局范围也带）；放在 .state/dream-snapshots/<范围键的 sha1>/<串的第一个运行 id>.tgz', async () => {
    const w = world()
    const { dir } = await seedGlobal(w)
    expect(await exists(join(dir, INDEX_FILE))).toBe(true)
    const truth = await truthOf(dir)
    expect([...truth.keys()].some(p => p.startsWith('.archive/'))).toBe(true)
    expect([...truth.keys()].some(p => p.startsWith(`${HISTORY_DIR}/`))).toBe(true)
    expect([...truth.keys()].some(p => p.startsWith('_index/'))).toBe(true)
    await pack(w, GLOBAL, 'run_1')
    expect(await readPack(packOf(GLOBAL, 'run_1'))).toEqual(prefixed(GLOBAL_DIR, truth))
  })

  it('说明文件同名 .json：格式版本 1、原始范围键、串的运行 id、拍的时刻、条数（顶层加归档的记忆文件）', async () => {
    const w = world()
    await seedGlobal(w)
    w.clock.now = T0 + 5
    await pack(w, WS, 'run_w')
    await pack(w, GLOBAL, 'run_1')
    expect(await noteOf(GLOBAL, 'run_1')).toEqual({ formatVersion: 1, scopeKey: 'global', runIds: ['run_1'], takenAt: T0 + 5, count: 3 })
    // 项目还没有目录：照样拍，包里什么都没有
    expect(await noteOf(WS, 'run_w')).toEqual({ formatVersion: 1, scopeKey: scopeKey(WS), runIds: ['run_w'], takenAt: T0 + 5, count: 0 })
    expect(await readPack(packOf(WS, 'run_w'))).toEqual(new Map())
  })

  it('项目范围只拍项目自己的目录，只有一个目录也带目录名前缀', async () => {
    const w = world()
    await seedGlobal(w)
    await w.store.create(record({ id: 'mem_p', name: '项目的', scope: 'workspace', workspacePath: WS.workspacePath, createdAt: T0, updatedAt: T0 }))
    await pack(w, WS, 'run_w')
    const files = await readPack(packOf(WS, 'run_w'))
    const name = workspaceDirName(WS.workspacePath)
    expect([...files.keys()]).toEqual([`${name}/项目的.md`])
    expect(files.get(`${name}/项目的.md`)).toBe(await readFile(join(root, name, '项目的.md'), 'utf8'))
  })

  it('项目有好几个目录（标准目录不在，两个改名目录标着同一个项目）：都拍进包，各带自己的目录名；条数按全部目录算', async () => {
    const w = world()
    const p1 = record({ id: 'mem_p1', name: '项目一', scope: 'workspace', workspacePath: WS.workspacePath, createdAt: T0, updatedAt: T0 })
    const p2 = record({ id: 'mem_p2', name: '项目二', scope: 'workspace', workspacePath: WS.workspacePath, createdAt: T0, updatedAt: T0 })
    const p3 = record({ id: 'mem_p3', name: '项目三', scope: 'workspace', workspacePath: WS.workspacePath, createdAt: T0, updatedAt: T0 })
    for (const r of [p1, p2, p3]) await w.store.create(r)
    await w.store.softDelete({ id: 'mem_p3' })
    const standard = join(root, workspaceDirName(WS.workspacePath))
    const one = join(root, '项目甲-一')
    const two = join(root, '项目甲-二')
    await rename(standard, one)
    await mkdir(two)
    await writeFile(join(two, WORKSPACE_MARKER), await readFile(join(one, WORKSPACE_MARKER)))
    await rename(join(one, '项目二.md'), join(two, '项目二.md'))
    await w.table.history.write({ dir: two, loc: { scope: 'workspace', workspacePath: WS.workspacePath } }, versionOf(p2, '20261101T000000000Z'))
    expect((await w.store.readRaw(WS, { includeArchive: true })).records.map(r => r.record.id).sort()).toEqual(['mem_p1', 'mem_p2', 'mem_p3'])
    const truth = new Map([...prefixed('项目甲-一', await truthOf(one)), ...prefixed('项目甲-二', await truthOf(two))])
    expect([...truth.keys()].sort()).toEqual([`项目甲-一/${ARCHIVE_DIR}/项目三.md`, '项目甲-一/项目一.md', `项目甲-二/${HISTORY_DIR}/mem_p2/20261101T000000000Z.md`, '项目甲-二/项目二.md'])
    await pack(w, WS, 'run_w')
    expect(await readPack(packOf(WS, 'run_w'))).toEqual(truth)
    expect(await noteOf(WS, 'run_w')).toMatchObject({ count: 3 })
  })

  it('续跑：按串 id 读那一串的说明，追加运行 id，返回同一串；说明里的范围键和目录对不上的不认', async () => {
    const w = world()
    await seedGlobal(w)
    await pack(w, GLOBAL, 'run_1')
    expect(await w.snaps.begin(GLOBAL, 'run_1', 'run_2')).toBe('run_1')
    expect(await w.snaps.begin(GLOBAL, 'run_1', 'run_3')).toBe('run_1')
    expect((await noteOf(GLOBAL, 'run_1')).runIds).toEqual(['run_1', 'run_2', 'run_3'])
    expect(await chainsOf(w)).toEqual(new Map([['run_1', 'run_1'], ['run_2', 'run_1'], ['run_3', 'run_1']]))
    // 别的范围的说明被挪进全局的目录：范围键对不上，不当成全局的串
    await mkdir(snapDir(WS), { recursive: true })
    await writeFile(join(snapDir(GLOBAL), 'run_x.json'), JSON.stringify({ formatVersion: 1, scopeKey: scopeKey(WS), runIds: ['run_x'], takenAt: T0, count: 0 }))
    expect(await w.snaps.begin(GLOBAL, 'run_x', 'run_y')).toBeUndefined()
    expect((await chainsOf(w)).has('run_x')).toBe(false)
  })

  it('开关关着开新串：不写说明，不拍；没有说明的串续跑也不补', async () => {
    const w = world({ isEnabled: false })
    await seedGlobal(w)
    expect(await w.snaps.begin(GLOBAL, 'run_1', 'run_1')).toBeUndefined()
    w.clock.isEnabled = true
    expect(await w.snaps.begin(GLOBAL, 'run_1', 'run_2')).toBeUndefined()
    expect(await exists(join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR))).toBe(false)
  })

  it('上一版写的没做完的记录没有串 id：续跑按这一串没有说明处理，不补', async () => {
    const w = world()
    await seedGlobal(w)
    await pack(w, GLOBAL, 'run_1')
    expect(await w.snaps.begin(GLOBAL, undefined, 'run_2')).toBeUndefined()
    expect((await noteOf(GLOBAL, 'run_1')).runIds).toEqual(['run_1'])
    expect((await readdir(snapDir(GLOBAL))).sort()).toEqual(['run_1.json', 'run_1.tgz'])
  })

  it('同目录里文件名不是运行 id 的 .json（还原记录、下次运行的注意事项）不当说明读', async () => {
    const w = world()
    await seedGlobal(w)
    await pack(w, GLOBAL, 'run_1')
    await writeFile(join(snapDir(GLOBAL), 'restore.json'), JSON.stringify({ restoredAt: T0 }))
    await writeFile(join(snapDir(GLOBAL), 'next-run-note.json'), 'not json')
    expect(await chainsOf(w)).toEqual(new Map([['run_1', 'run_1']]))
    expect(await w.snaps.begin(GLOBAL, 'run_1', 'run_2')).toBe('run_1')
    expect(w.warnings).toEqual([])
  })

  it('一份说明读不出：运行记录跳过它并告警，别的串、别的范围照常；续跑只在读这一串自己的说明读不出时抛错', async () => {
    const w = world()
    await seedGlobal(w)
    await pack(w, GLOBAL, 'run_1')
    await pack(w, WS, 'run_w')
    await writeFile(join(snapDir(GLOBAL), 'run_z.json'), '{不是 JSON')
    expect(await chainsOf(w)).toEqual(new Map([['run_1', 'run_1'], ['run_w', 'run_w']]))
    expect(w.warnings).toEqual([expect.stringContaining('run_z.json')])
    // 续跑的串读得出：照常追加，不受同目录那份坏说明连累
    expect(await w.snaps.begin(GLOBAL, 'run_1', 'run_2')).toBe('run_1')
    // 这一串没有说明（开串时开关关着）：照常跑、不补，同样不受连累
    expect(await w.snaps.begin(GLOBAL, 'run_q', 'run_5')).toBeUndefined()
    expect(await exists(join(snapDir(GLOBAL), 'run_q.json'))).toBe(false)
    // 坏的正是这一串的说明：抛错，这次不跑
    await expect(w.snaps.begin(GLOBAL, 'run_z', 'run_3')).rejects.toThrow()
    await expect(w.snaps.needsPack(GLOBAL, 'run_z')).rejects.toThrow()
    // 格式对不上（缺运行 id）同样算读不出
    await writeFile(join(snapDir(WS), 'run_v.json'), JSON.stringify({ formatVersion: 1, scopeKey: scopeKey(WS) }))
    expect((await chainsOf(w)).get('run_w')).toBe('run_w')
    await expect(w.snaps.begin(WS, 'run_v', 'run_4')).rejects.toThrow()
  })

  it('开串时还没拍（读不全停下）：needsPack 为真，拍了之后为假', async () => {
    const w = world()
    await seedGlobal(w)
    const chain = await w.store.writeSection(() => w.snaps.begin(GLOBAL, 'run_1', 'run_1'))
    expect(await w.snaps.needsPack(GLOBAL, chain!)).toBe(true)
    expect(await exists(packOf(GLOBAL, 'run_1'))).toBe(false)
    expect(await w.snaps.begin(GLOBAL, 'run_1', 'run_2')).toBe('run_1')
    await w.snaps.take(GLOBAL, 'run_1')
    expect(await w.snaps.needsPack(GLOBAL, 'run_1')).toBe(false)
    expect(await noteOf(GLOBAL, 'run_1')).toMatchObject({ runIds: ['run_1', 'run_2'], count: 3 })
    // 拍过之后包被清掉（续跑途中过了保留期）：不算没拍过，不重拍（重拍会拍到这一串已经改过的样子）
    await rm(packOf(GLOBAL, 'run_1'))
    expect(await w.snaps.needsPack(GLOBAL, 'run_1')).toBe(false)
  })
})

describe('拍不成', () => {
  it('四样里有读不出的（历史版本目录里一个失效的符号链接）：抛错，不留包', async () => {
    const w = world()
    const { dir } = await seedGlobal(w)
    const { symlink } = await import('node:fs/promises')
    await symlink(join(root, 'nowhere.md'), join(dir, HISTORY_DIR, 'mem_a', '20261103T000000000Z.md'))
    const chain = await w.store.writeSection(() => w.snaps.begin(GLOBAL, 'run_1', 'run_1'))
    await expect(w.snaps.take(GLOBAL, chain!)).rejects.toThrow()
    expect((await readdir(snapDir(GLOBAL))).filter(f => f.includes('.tgz'))).toEqual([])
    expect(await w.snaps.needsPack(GLOBAL, 'run_1')).toBe(true)
  })
})

describe('保留', () => {
  /** 按天开一串新包：时钟往前一天再拍。 */
  async function packDaily(w: World, scope: Scope, n: number, from = 1) {
    for (let i = from; i < from + n; i++) {
      w.clock.now = T0 + i * DAY
      await pack(w, scope, `run_${i}`)
    }
  }
  const packs = async (scope: Scope) => (await readdir(snapDir(scope))).filter(f => f.endsWith('.tgz')).sort()

  it(`每个范围最多留 ${PRE_RUN_PACKS_MAX} 份运行前包：拍第 6 份前删掉最旧的；说明文件留着`, async () => {
    const w = world()
    await seedGlobal(w)
    await packDaily(w, GLOBAL, 5)
    expect(await packs(GLOBAL)).toEqual(['run_1.tgz', 'run_2.tgz', 'run_3.tgz', 'run_4.tgz', 'run_5.tgz'])
    await packDaily(w, GLOBAL, 1, 6)
    expect(await packs(GLOBAL)).toEqual(['run_2.tgz', 'run_3.tgz', 'run_4.tgz', 'run_5.tgz', 'run_6.tgz'])
    expect(await exists(join(snapDir(GLOBAL), 'run_1.json'))).toBe(true)
    // 别的文件（不是运行前包的）不计入、不删
    await writeFile(join(snapDir(GLOBAL), 'other.tgz'), 'x')
    await packDaily(w, GLOBAL, 1, 7)
    expect(await packs(GLOBAL)).toEqual(['other.tgz', 'run_3.tgz', 'run_4.tgz', 'run_5.tgz', 'run_6.tgz', 'run_7.tgz'])
  })

  it('拍新包前按保留天数清掉这个范围过期的', async () => {
    const w = world()
    await seedGlobal(w)
    await packDaily(w, GLOBAL, 2)
    w.clock.retentionDays = 3
    // run_1 拍于第 1 天：第 4 天整还在（恰好到期不删），第 5 天拍新包前被清
    w.clock.now = T0 + 4 * DAY
    await pack(w, GLOBAL, 'run_4')
    expect(await packs(GLOBAL)).toEqual(['run_1.tgz', 'run_2.tgz', 'run_4.tgz'])
    w.clock.now = T0 + 5 * DAY
    await pack(w, GLOBAL, 'run_5')
    expect(await packs(GLOBAL)).toEqual(['run_2.tgz', 'run_4.tgz', 'run_5.tgz'])
  })

  it('冻结时的清扫只按天数、各个范围都清（含梦境关掉的范围）', async () => {
    const w = world()
    await seedGlobal(w)
    await packDaily(w, GLOBAL, 2)
    w.clock.now = T0 + DAY
    await pack(w, WS, 'run_w')
    // 梦境关掉、运行前快照也关掉之后照样清
    w.clock.isEnabled = false
    await w.snaps.sweep(T0 + 15 * DAY + 1)
    expect(await packs(GLOBAL)).toEqual(['run_2.tgz'])
    expect(await packs(WS)).toEqual([])
    // 这一串的运行账本里都没有：包一清，说明也删（见「说明文件的删除」）
    expect(await exists(join(snapDir(WS), 'run_w.json'))).toBe(false)
    // 没有快照目录时什么都不做
    await rm(join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), { recursive: true })
    await w.snaps.sweep(T0 + 30 * DAY)
  })

  it('包改名到位、说明没补上拍的时刻就停下的：按包文件的修改时刻判期', async () => {
    const w = world()
    await seedGlobal(w)
    await w.store.writeSection(() => w.snaps.begin(GLOBAL, 'run_1', 'run_1'))
    await w.store.packScope(GLOBAL, packOf(GLOBAL, 'run_1'))
    const at = new Date(T0 + DAY)
    await utimes(packOf(GLOBAL, 'run_1'), at, at)
    await w.snaps.sweep(T0 + 15 * DAY)
    expect(await packs(GLOBAL)).toEqual(['run_1.tgz'])
    await w.snaps.sweep(T0 + 15 * DAY + 1)
    expect(await packs(GLOBAL)).toEqual([])
  })

  it('清扫遇到读不出的说明：跳过、告警、不删它，别的包照常清', async () => {
    const w = world()
    await seedGlobal(w)
    await packDaily(w, GLOBAL, 2)
    await writeFile(join(snapDir(GLOBAL), 'run_z.json'), '{不是 JSON')
    await w.snaps.sweep(T0 + 15 * DAY + 1)
    expect(await packs(GLOBAL)).toEqual(['run_2.tgz'])
    expect(await exists(join(snapDir(GLOBAL), 'run_z.json'))).toBe(true)
    expect(w.warnings).toEqual([expect.stringContaining('run_z.json')])
  })

  describe('说明文件的删除', () => {
    /** 一串两次运行：run_1 有批次条目（结清于 T0 + DAY），run_2 没写过、账本里没有它。包拍于 T0 + DAY。 */
    async function chainWithEntry(w: World) {
      await seedGlobal(w)
      w.clock.now = T0 + DAY
      await pack(w, GLOBAL, 'run_1')
      await w.snaps.begin(GLOBAL, 'run_1', 'run_2')
      await w.decisions.addDreamsRun('run_1', { summary: '记忆梦境', workspace: 'global' }, T0 + DAY)
    }
    const hasNote = () => exists(join(snapDir(GLOBAL), 'run_1.json'))

    it('还没拍过的串（开串之后、拍包之前，或读不全停下等重试）：没有包、账本里也没有它，说明照样留着', async () => {
      const w = world()
      await seedGlobal(w)
      await w.store.writeSection(() => w.snaps.begin(GLOBAL, 'run_1', 'run_1'))
      await w.snaps.sweep(T0 + 30 * DAY)
      expect(await hasNote()).toBe(true)
      expect(await w.snaps.needsPack(GLOBAL, 'run_1')).toBe(true)
    })

    it('包还在：说明不删（批次条目不在账本里也一样）', async () => {
      const w = world()
      await seedGlobal(w)
      await pack(w, GLOBAL, 'run_1')
      await w.snaps.sweep(T0 + DAY)
      expect(await hasNote()).toBe(true)
    })

    it('包过期删掉、批次条目也过了撤销期：说明删掉', async () => {
      const w = world()
      await chainWithEntry(w)
      w.clock.retentionDays = 3
      // 包拍于第 1 天、条目结清于第 1 天，保留 3 天：第 4 天整都还在
      await w.snaps.sweep(T0 + 4 * DAY)
      expect(await hasNote()).toBe(true)
      await w.snaps.sweep(T0 + 4 * DAY + 1)
      expect(await packs(GLOBAL)).toEqual([])
      expect(await hasNote()).toBe(false)
    })

    it('包不在了（按份数清掉）、批次条目还在撤销期：说明留着', async () => {
      const w = world()
      await chainWithEntry(w)
      // 包按份数清掉（条目的撤销期按天数）：再拍 5 份
      for (let i = 2; i <= 6; i++) {
        w.clock.now = T0 + i * DAY
        await pack(w, GLOBAL, `run_${i + 10}`)
      }
      expect(await exists(packOf(GLOBAL, 'run_1'))).toBe(false)
      await w.snaps.sweep(T0 + 7 * DAY)
      expect(await hasNote()).toBe(true)
    })

    it('这一串的运行都不在账本里（没写过的运行不建批次条目、过期条目已被账本清掉）：包不在了就删说明', async () => {
      const w = world()
      await chainWithEntry(w)
      await w.pending.delete('run_1')
      for (let i = 2; i <= 6; i++) {
        w.clock.now = T0 + i * DAY
        await pack(w, GLOBAL, `run_${i + 10}`)
      }
      await w.snaps.sweep(T0 + 7 * DAY)
      expect(await hasNote()).toBe(false)
      // 别的串的说明（包还在）不动
      expect(await exists(join(snapDir(GLOBAL), 'run_16.json'))).toBe(true)
    })
  })

  it('崩溃留下的临时文件：写入进程已不在、放过 60 秒的清掉（各范围都清）；进程还在的、不到 60 秒的留着', async () => {
    const w = world()
    await seedGlobal(w)
    await pack(w, GLOBAL, 'run_1')
    const now = T0 + DAY
    const dead = exitedPid()
    const old = new Date(now - TMP_STALE_MS - 1)
    const young = new Date(now - 1000)
    const tmp = (pid: number, tag: string) => join(snapDir(GLOBAL), `run_9.tgz.tmp-${pid}-${tag}`)
    for (const [path, at] of [[tmp(dead, 'a1b2c3'), old], [tmp(process.pid, 'd4e5f6'), old], [tmp(dead, 'g7h8i9'), young]] as const) {
      await writeFile(path, 'x')
      await utimes(path, at, at)
    }
    // 另一个范围的目录里也有一份遗弃的：各范围一起清
    await pack(w, WS, 'run_w')
    const other = join(snapDir(WS), `run_8.json.tmp-${dead}-j1k2l3`)
    await writeFile(other, 'x')
    await utimes(other, old, old)
    await w.snaps.sweep(now)
    expect((await readdir(snapDir(GLOBAL))).filter(f => f.includes('.tmp-')).sort()).toEqual([`run_9.tgz.tmp-${dead}-g7h8i9`, `run_9.tgz.tmp-${process.pid}-d4e5f6`].sort())
    expect((await readdir(snapDir(WS))).filter(f => f.includes('.tmp-'))).toEqual([])
  })
})

describe('一串做完', () => {
  it('这一串的批次条目上没有任何回执：删包，留说明；有回执的留着', async () => {
    const w = world()
    await seedGlobal(w)
    await pack(w, GLOBAL, 'run_1')
    await w.snaps.begin(GLOBAL, 'run_1', 'run_2')
    await w.decisions.addDreamsRun('run_2', { summary: '记忆梦境', workspace: 'global' }, T0)
    await w.snaps.finish(GLOBAL, 'run_1')
    expect(await exists(packOf(GLOBAL, 'run_1'))).toBe(false)
    expect(await exists(join(snapDir(GLOBAL), 'run_1.json'))).toBe(true)

    w.clock.now = T0 + DAY
    await pack(w, GLOBAL, 'run_3')
    await w.decisions.addDreamsRun('run_3', { summary: '记忆梦境', workspace: 'global' }, T0 + DAY)
    const entry = (await w.pending.get('run_3'))!
    await w.pending.put('run_3', { ...entry, indexRun: { receipts: [{ op: 'op_1', plan: { kind: 'order-topics', order: [], previous: [] } as never }] } })
    await w.snaps.finish(GLOBAL, 'run_3')
    expect(await exists(packOf(GLOBAL, 'run_3'))).toBe(true)
  })
})
