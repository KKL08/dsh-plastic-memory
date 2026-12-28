import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { DerivedIndex } from '../../src/storage/derived-index.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, WORKSPACE_MARKER, deriveFileId, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { LocateTarget } from '../../src/storage/table.ts'
import { MemoryStore } from '../../src/store.ts'
import { locateCopyChecked } from '../../src/tools/workspace-gate.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'

// 三值的按 id 定位：找到、确认没有、读不出（带原因和所在目录）。真实目录，带和不带派生库各跑一遍。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL = { kind: 'global' } as const
const WS = '/projects/demo'
const OTHER = '/projects/other'
const IN_WS = { kind: 'workspace', workspacePath: WS } as const
const inWs = (workspacePath: string) => ({ scope: 'workspace', workspacePath }) as const
/** id 行留着，别的字段写坏。 */
const keepId = (s: string) => s.replace(/^type: .*$/m, 'type: [')

describe.each([['带派生库', true], ['不带派生库', false]])('%s', (_name, hasIndex) => {
  let base: string
  let root: string
  let table: FileTable
  let index: DerivedIndex | undefined
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'pm-locate-checked-'))
    root = join(base, 'memories')
    index = hasIndex ? new DerivedIndex({ path: join(base, 'derived.sqlite'), log: quiet }) : undefined
    table = new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, ...(index !== undefined ? { index } : {}) })
  })
  afterEach(async () => {
    index?.close()
    await clearReadFaults()
    await rm(base, { recursive: true, force: true })
  })

  const dirOf = (workspacePath?: string) => join(root, workspacePath === undefined ? GLOBAL_DIR : workspaceDirName(workspacePath))
  const save = async (partial: Partial<MemoryRecord>, at: LocateTarget = GLOBAL) => {
    const saved = record(partial)
    await table.create(saved)
    return (await table.locate(saved.id, at))!.filePath
  }
  const outcome = async (id: string, target: LocateTarget) => {
    const { value, isReadable, unread } = await table.locateChecked(id, target)
    return { value: value?.record.content, isReadable, unread: unread.map(u => [u.reason, relative(root, u.dir)]) }
  }
  const absent = { value: undefined, isReadable: true, unread: [] }

  it('找到在用的一份：不管同一层有没有别的坏文件', async () => {
    await save({ id: 'mem_a', content: '在用的' })
    await corruptFile(await save({ id: 'mem_b', name: '旁观' }))
    expect(await outcome('mem_a', GLOBAL)).toEqual({ value: '在用的', isReadable: true, unread: [] })
    expect(await outcome('mem_a', {})).toEqual({ value: '在用的', isReadable: true, unread: [] })
  })

  it('确认没有：目录还没建、整个记忆根还没建、读全了没有它，都算', async () => {
    expect(await outcome('mem_a', GLOBAL)).toEqual(absent)
    expect(await outcome('mem_a', IN_WS)).toEqual(absent)
    await save({ id: 'mem_b' })
    for (const target of [GLOBAL, IN_WS, {}, { workspacePath: WS }]) expect(await outcome('mem_a', target)).toEqual(absent)
  })

  it('id 行写着别的 id 的坏文件不算读不出', async () => {
    await corruptFile(await save({ id: 'mem_b' }), keepId)
    expect(await outcome('mem_a', GLOBAL)).toEqual(absent)
  })

  it('id 行就是它、解析不了：读不出，给出所在目录；归档里的给归档目录', async () => {
    const path = await save({ id: 'mem_a' })
    await corruptFile(path, keepId)
    expect(await outcome('mem_a', GLOBAL)).toEqual({ value: undefined, isReadable: false, unread: [['same-id', GLOBAL_DIR]] })
    const { unread } = await table.locateChecked('mem_a', GLOBAL)
    expect(unread.map(u => u.path)).toEqual([path])
    await rm(path)
    await corruptFile(await save({ id: 'mem_a', status: 'deleted', deletedAt: Date.now() }), keepId)
    expect(await outcome('mem_a', GLOBAL)).toMatchObject({ isReadable: false, unread: [['same-id', join(GLOBAL_DIR, ARCHIVE_DIR)]] })
  })

  it('没有 id 行的坏文件按路径派生的 id 认', async () => {
    await mkdir(dirOf(), { recursive: true })
    const path = join(dirOf(), '手写的.md')
    await writeFile(path, '---\ntype: [\n---\n正文\n')
    expect(await outcome(deriveFileId(relative(root, path)), GLOBAL)).toMatchObject({ isReadable: false, unread: [['same-id', GLOBAL_DIR]] })
    expect(await outcome('mem_a', GLOBAL)).toEqual(absent)
  })

  it('有文件连内容都读不出：认不出是谁的，哪怕它原来就是这一条', async () => {
    failRead(await save({ id: 'mem_b' }), Infinity)
    for (const id of ['mem_a', 'mem_b']) expect(await outcome(id, GLOBAL)).toEqual({ value: undefined, isReadable: false, unread: [['unidentified', GLOBAL_DIR]] })
  })

  it('以记忆文件名起名的目录不算读不出', async () => {
    await mkdir(join(dirOf(), '一个目录.md'), { recursive: true })
    expect(await outcome('mem_a', GLOBAL)).toEqual(absent)
  })

  it('这一层列不出：归档目录是断链、整个作用域目录是断链', async () => {
    await save({ id: 'mem_b', status: 'deleted', deletedAt: Date.now() })
    await breakDirectory(join(dirOf(), ARCHIVE_DIR))
    expect(await outcome('mem_a', GLOBAL)).toEqual({ value: undefined, isReadable: false, unread: [['unlisted', join(GLOBAL_DIR, ARCHIVE_DIR)]] })
    await save({ id: 'mem_c', ...inWs(WS) }, IN_WS)
    await breakDirectory(dirOf(WS))
    expect(await outcome('mem_a', IN_WS)).toEqual({ value: undefined, isReadable: false, unread: [['unlisted', workspaceDirName(WS)]] })
  })

  it('记忆根本身是断链：列不出，只记根这一处', async () => {
    await save({ id: 'mem_a' })
    await breakDirectory(root)
    for (const target of [GLOBAL, IN_WS, {}]) expect(await outcome('mem_a', target)).toEqual({ value: undefined, isReadable: false, unread: [['unlisted', '']] })
  })

  it('项目目录的标记读不出：列不出；标记没了：认不出是谁的', async () => {
    await save({ id: 'mem_a', ...inWs(WS) }, IN_WS)
    const marker = join(dirOf(WS), WORKSPACE_MARKER)
    const fault = failRead(marker, Infinity)
    expect(await outcome('mem_a', IN_WS)).toEqual({ value: undefined, isReadable: false, unread: [['unlisted', workspaceDirName(WS)]] })
    await fault.restore()
    await rm(marker)
    expect(await outcome('mem_a', IN_WS)).toEqual({ value: undefined, isReadable: false, unread: [['unidentified', workspaceDirName(WS)]] })
  })

  it('标准目录名那里标着别的项目：不是这个项目的，不算读不出', async () => {
    await save({ id: 'mem_a', ...inWs(WS) }, IN_WS)
    const marker = join(dirOf(WS), WORKSPACE_MARKER)
    await writeFile(marker, `${OTHER}\n`)
    expect(await outcome('mem_a', IN_WS)).toEqual(absent)
    await writeFile(marker, '')
    expect(await outcome('mem_a', IN_WS)).toEqual({ value: undefined, isReadable: false, unread: [['unidentified', workspaceDirName(WS)]] })
  })

  it.skipIf(!canDenyAccess)('标准目录名那里标着别的项目、目录又列不出：照样不算', async () => {
    await save({ id: 'mem_a', ...inWs(WS) }, IN_WS)
    await writeFile(join(dirOf(WS), WORKSPACE_MARKER), `${OTHER}\n`)
    await chmod(dirOf(WS), 0o100)
    try {
      expect(await outcome('mem_a', IN_WS)).toEqual(absent)
    } finally {
      await chmod(dirOf(WS), 0o700)
    }
  })

  it('用户改过名的项目目录照样认得出，里面读不出的照样报', async () => {
    const path = await save({ id: 'mem_a', ...inWs(WS), content: '项目里的' }, IN_WS)
    await rename(dirOf(WS), join(root, '改过的名字'))
    expect(await outcome('mem_a', IN_WS)).toMatchObject({ value: '项目里的', isReadable: true })
    await corruptFile(join(root, '改过的名字', relative(dirOf(WS), path)), keepId)
    expect(await outcome('mem_a', IN_WS)).toEqual({ value: undefined, isReadable: false, unread: [['same-id', '改过的名字']] })
  })

  it.skipIf(!canDenyAccess)('标记读得到、目录列不出：标着别的项目的不影响这个项目，标着这个项目的算列不出', async () => {
    await save({ id: 'mem_b', ...inWs(OTHER) }, { kind: 'workspace', workspacePath: OTHER })
    await chmod(dirOf(OTHER), 0o100)
    try {
      expect(await outcome('mem_a', IN_WS)).toEqual(absent)
      expect(await outcome('mem_a', {})).toMatchObject({ isReadable: false, unread: expect.arrayContaining([['unlisted', workspaceDirName(OTHER)]]) })
      // 改过名的项目目录：标准目录名那里什么都没有，靠标记认出是它的
      await chmod(dirOf(OTHER), 0o700)
      await rename(dirOf(OTHER), join(root, '改过的名字'))
      await chmod(join(root, '改过的名字'), 0o100)
      expect(await outcome('mem_a', { kind: 'workspace', workspacePath: OTHER })).toEqual({ value: undefined, isReadable: false, unread: [['unlisted', '改过的名字']] })
    } finally {
      for (const dir of [dirOf(OTHER), join(root, '改过的名字')]) await chmod(dir, 0o700).catch(() => {})
    }
  })

  it('别的项目的归档目录列不出：不影响这个项目，全部项目都看的算读不出', async () => {
    await save({ id: 'mem_b', ...inWs(OTHER), status: 'deleted', deletedAt: Date.now() }, { kind: 'workspace', workspacePath: OTHER })
    await breakDirectory(join(dirOf(OTHER), ARCHIVE_DIR))
    expect(await outcome('mem_a', IN_WS)).toEqual(absent)
    expect(await outcome('mem_a', {})).toEqual({ value: undefined, isReadable: false, unread: [['unlisted', join(workspaceDirName(OTHER), ARCHIVE_DIR)]] })
  })

  it('整个记忆库里找：别的项目里那一份解析不了，算读不出；只看全局时确实没有', async () => {
    await corruptFile(await save({ id: 'mem_a', ...inWs(OTHER) }, { kind: 'workspace', workspacePath: OTHER }), keepId)
    expect(await outcome('mem_a', {})).toEqual({ value: undefined, isReadable: false, unread: [['same-id', workspaceDirName(OTHER)]] })
    expect(await outcome('mem_a', GLOBAL)).toEqual(absent)
  })

  it('只找到归档里的、在用的那一份解析不了：给出归档那份，同时说有一处读不出', async () => {
    const path = await save({ id: 'mem_a', name: '在用的' })
    await table.create(record({ id: 'mem_a', name: '删掉的', content: '归档里的', status: 'deleted', deletedAt: Date.now() }))
    await corruptFile(path, keepId)
    expect(await outcome('mem_a', GLOBAL)).toEqual({ value: '归档里的', isReadable: true, unread: [['same-id', GLOBAL_DIR]] })
  })

  it('只找到归档里的、同一层有一个连内容都读不出的文件：每次都说有一处读不出', async () => {
    failRead(await save({ id: 'mem_a', name: '在用的' }), Infinity)
    await table.create(record({ id: 'mem_a', name: '删掉的', content: '归档里的', status: 'deleted', deletedAt: Date.now() }))
    for (let i = 0; i < 2; i++) expect(await outcome('mem_a', GLOBAL)).toEqual({ value: '归档里的', isReadable: true, unread: [['unidentified', GLOBAL_DIR]] })
  })

  it('id 行带行尾注释：读得出时照常找到，解析不了时认得出是它', async () => {
    const path = await save({ id: 'mem_a', content: '在用的' })
    await corruptFile(path, s => s.replace(/^id: .*$/m, 'id: mem_a # 手写的说明'))
    expect(await outcome('mem_a', GLOBAL)).toEqual({ value: '在用的', isReadable: true, unread: [] })
    await corruptFile(path, keepId)
    expect(await outcome('mem_a', GLOBAL)).toEqual({ value: undefined, isReadable: false, unread: [['same-id', GLOBAL_DIR]] })
  })

  it('id 行写坏、解释不了：认不出是谁的', async () => {
    await corruptFile(await save({ id: 'mem_b' }), s => s.replace(/^id: .*$/m, 'id: [mem_b'))
    expect(await outcome('mem_a', GLOBAL)).toEqual({ value: undefined, isReadable: false, unread: [['unidentified', GLOBAL_DIR]] })
  })

  it.runIf(hasIndex)('派生库的提示缺了一个文件、或查不出来：不当成没有读不出的', async () => {
    const quick = new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, index: index!, hintRacyMs: -60_000 })
    const live = await save({ id: 'mem_a', name: '在用的' })
    await table.create(record({ id: 'mem_a', name: '删掉的', status: 'deleted', deletedAt: Date.now() }))
    failRead(live, Infinity)
    const isTold = async () => (await quick.locateChecked('mem_a', GLOBAL)).unread.map(u => u.path)
    // 库里原有的整层记录可能漏了读不出的文件：没记下文件名列表的摘要，说不清覆盖了哪些文件
    await quick.locateChecked('mem_ghost', GLOBAL)
    const scan = index!.levelScan(dirOf())!
    expect(index!.replaceLevel(dirOf(), { ...scan, listing: '' }, [], scan.rev)).toBe(true)
    expect(await isTold()).toEqual([live])
    // 这一层查不出来、归档那一层照常查到
    const filesOf = index!.filesOf.bind(index!)
    const failing = vi.spyOn(index!, 'filesOf').mockImplementation((level, id) => (level === dirOf() ? undefined : filesOf(level, id)))
    expect(await isTold()).toEqual([live])
    failing.mockRestore()
  })

  it('按副本定位的三值写法：归档里还写着在用的按已删给，读不出的原样带出', async () => {
    const store = new MemoryStore(table, quiet, new InMemoryBatchKvTable<RecallStats>())
    const path = await save({ id: 'mem_a', content: '项目里的', ...inWs(WS) }, IN_WS)
    expect(await locateCopyChecked(store, 'mem_a', IN_WS)).toMatchObject({ value: { content: '项目里的', status: 'active' }, isReadable: true, unread: [] })
    expect(await locateCopyChecked(store, 'mem_a', GLOBAL)).toEqual(absent)
    const archived = join(dirname(path), ARCHIVE_DIR, '手工挪的.md')
    await mkdir(dirname(archived), { recursive: true })
    await rename(path, archived)
    expect(await locateCopyChecked(store, 'mem_a', IN_WS)).toMatchObject({ value: { status: 'deleted' }, isReadable: true })
    await corruptFile(archived, keepId)
    expect(await locateCopyChecked(store, 'mem_a', IN_WS)).toMatchObject({ value: undefined, isReadable: false, unread: [{ reason: 'same-id', path: archived }] })
  })
})
