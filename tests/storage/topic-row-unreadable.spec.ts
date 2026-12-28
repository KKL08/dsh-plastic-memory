import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DerivedIndex } from '../../src/storage/derived-index.ts'
import { FileTable, type FileTableOptions } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { UNSORTED_TITLE } from '../../src/topic-index.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { applied, expectedRow, placement, rowOf } from '../helpers/topic-placement.ts'
import { breakMidway, clearReadFaults, corruptFile, failRead, type FailingRead, type ReadFault } from '../helpers/read-faults.ts'

// 改一条记忆之后要改它在主题索引里的那一行，这时刚写下的文件一时读不出：不能当它不在而把行去掉，去掉就丢了它归的主题。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL = { kind: 'global' } as const

describe('改摘要时刚写下的文件读不出', () => {
  let root: string
  let before: Record<string, string[]>
  let after: Record<string, string[]>
  let fault: FailingRead | undefined
  let summary: string | undefined
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'pm-topic-unreadable-'))
    const dir = join(root, GLOBAL_DIR)
    const table = new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet })
    await table.create(record({ id: 'mem_a', name: '发版步骤' }))
    await table.create(record({ id: 'mem_b', name: '打标签' }))
    await table.maintain([dir])
    await applied(table, dir, { kind: 'assign', memoryIds: ['mem_a', 'mem_b'], from: UNSORTED_TITLE, to: '发版' })
    before = await placement(dir)
    const { filePath } = (await table.locate('mem_a', GLOBAL))!
    const midway = breakMidway({ written: path => path === filePath }, () => (fault = failRead(filePath, Infinity)))
    await table.update('mem_a', GLOBAL, r => ({ ...r, summary: '改过的摘要' }))
    await midway.restore()
    // 恢复之后再维护一次：缺了行的记忆会被补进「未整理」
    await table.maintain([dir])
    after = await placement(dir)
    summary = (await table.locate('mem_a', GLOBAL))?.record.summary
  })
  afterAll(async () => {
    await clearReadFaults()
    await rm(root, { recursive: true, force: true })
  })

  it('前提：原来归在主题里；改动写成了，写成之后读这个文件失败过', () => {
    expect(before).toEqual({ mem_a: ['发版'], mem_b: ['发版'] })
    expect(summary).toBe('改过的摘要')
    expect(fault?.failed).toBeGreaterThan(0)
  })

  it('还归在原来的主题里', () => {
    expect(after).toEqual({ mem_a: ['发版'], mem_b: ['发版'] })
  })
})

describe('记忆换了作用域，搬出的目录里有一个读不出的文件', () => {
  const WS = '/projects/demo'
  let root: string
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), 'pm-topic-moved-')) })
  afterAll(async () => {
    await clearReadFaults()
    await rm(root, { recursive: true, force: true })
  })

  it('那个文件和它无关：原目录的索引当场去掉它，不留到稍后补做', async () => {
    const dir = join(root, GLOBAL_DIR)
    const warned: string[] = []
    const table = new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: { ...quiet, warn: m => { warned.push(m) } } })
    for (const [id, name] of [['mem_a', '发版步骤'], ['mem_b', '打标签'], ['mem_c', '旁观']] as const) await table.create(record({ id, name }))
    await table.maintain([dir])
    const fault = failRead((await table.locate('mem_c', GLOBAL))!.filePath, Infinity)
    await table.update('mem_a', GLOBAL, r => ({ ...r, scope: 'workspace', workspacePath: WS }))
    expect(fault.failed).toBeGreaterThan(0)
    expect(Object.keys(await placement(dir)).sort()).toEqual(['mem_b', 'mem_c'])
    expect(warned).toEqual([])
  })
})

describe('软删一条记忆，同一个目录里另有读不出的文件', () => {
  let root: string
  let dir: string
  let table: FileTable
  let journal: OpJournal
  let index: DerivedIndex
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'pm-topic-archived-'))
    dir = join(root, 'memories', GLOBAL_DIR)
    journal = new OpJournal({ path: join(root, 'journal', 'op-journal.sqlite'), log: quiet })
    index = new DerivedIndex({ path: join(root, 'index', 'derived.sqlite'), log: quiet })
    table = open()
    await table.create(record({ id: 'mem_a', name: '发版步骤' }))
    await table.create(record({ id: 'mem_b', name: '打标签' }))
    await table.maintain([dir])
    await applied(table, dir, { kind: 'assign', memoryIds: ['mem_a', 'mem_b'], from: UNSORTED_TITLE, to: '发版' })
  })
  afterEach(async () => {
    journal.close()
    index.close()
    await clearReadFaults()
    await rm(root, { recursive: true, force: true })
  })
  const open = (extra: Partial<FileTableOptions> = {}) => new FileTable({ root: join(root, 'memories'), stats: new InMemoryKvTable<RecallStats>(), log: quiet, journal, ...extra })
  /** 另一个进程的文件表，带派生库。hintRacyMs 取负数：刚改过的目录也直接用派生库的提示（正式环境要等过时间戳粒度）。 */
  const reopenIndexed = () => (table = open({ index, hintRacyMs: -60_000 }))
  const forget = () => table.update('mem_a', GLOBAL, r => ({ ...r, status: 'deleted' }))
  const touch = () => table.update('mem_b', GLOBAL, r => ({ ...r, summary: '改一下' }))

  it('读不出的是它自己还在用的另一份：主题里的行留着、这一步留待补做，恢复后还在原来的主题里', async () => {
    await table.create(record({ id: 'mem_a', name: '另一份' }))
    const twin = join(dir, '另一份.md')
    const fault = await corruptFile(twin, s => s.replace(/^type: .*$/m, 'type: ['))
    await forget()
    expect((await table.locateChecked('mem_a', GLOBAL))).toMatchObject({ value: { record: { status: 'deleted' } }, unread: [{ reason: 'same-id', path: twin }] })
    expect((await placement(dir)).mem_a).toEqual(['发版'])
    expect(journal.pending()).toHaveLength(1)
    await fault.restore()
    await touch()
    expect((await placement(dir)).mem_a).toEqual(['发版'])
    expect(await rowOf(dir, 'mem_a')).toBe(await expectedRow(table, 'mem_a', GLOBAL))
    expect(journal.pending()).toEqual([])
  })

  it.each<[string, (path: string) => ReadFault | Promise<ReadFault>]>([
    ['读取失败', path => failRead(path, Infinity)],
    ['解析不了', path => corruptFile(path, s => s.replace(/^type: .*$/m, 'type: ['))],
  ])('还在用的另一份%s，其间维护过一次、派生库整层重记过：定位仍说有一处读不出，补做仍不去掉它的行', async (_what, breaking) => {
    await table.create(record({ id: 'mem_a', name: '另一份' }))
    const twin = join(dir, '另一份.md')
    const fault = await breaking(twin)
    await forget()
    reopenIndexed()
    // 第一次维护可能改到目录里的文件，第二次什么都不改：之后目录没变过，查找直接用这次重记的提示
    await table.maintain([dir])
    await table.maintain([dir])
    reopenIndexed()
    expect(await table.locateChecked('mem_a', GLOBAL)).toMatchObject({ value: { record: { status: 'deleted' } }, unread: [{ path: twin }] })
    expect((await placement(dir)).mem_a).toEqual(['发版'])
    expect(journal.pending()).toHaveLength(1)
    await fault.restore()
    reopenIndexed()
    await touch()
    expect((await placement(dir)).mem_a).toEqual(['发版'])
    expect(await rowOf(dir, 'mem_a')).toBe(await expectedRow(table, 'mem_a', GLOBAL))
    expect(journal.pending()).toEqual([])
  })

  it('坏文件的 id 行认得出是别的记忆：当场去掉它的行', async () => {
    await corruptFile((await table.locate('mem_b', GLOBAL))!.filePath, s => s.replace(/^type: .*$/m, 'type: ['))
    await forget()
    expect((await placement(dir)).mem_a).toBeUndefined()
    expect(journal.pending()).toEqual([])
  })

  it('有文件连内容都读不出、认不出是谁的：行先留着，恢复后补做时去掉', async () => {
    await table.create(record({ id: 'mem_c', name: '旁观' }))
    const fault = failRead((await table.locate('mem_c', GLOBAL))!.filePath, Infinity)
    await forget()
    expect(fault.failed).toBeGreaterThan(0)
    expect((await placement(dir)).mem_a).toEqual(['发版'])
    await fault.restore()
    await touch()
    expect((await placement(dir)).mem_a).toBeUndefined()
    expect(journal.pending()).toEqual([])
  })
})
