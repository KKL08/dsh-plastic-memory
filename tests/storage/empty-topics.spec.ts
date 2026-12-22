import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { DerivedIndex } from '../../src/storage/derived-index.ts'
import { INDEX_DIR, INDEX_ENTRY_FILE, INDEX_TOPICS_DIR, readIndexFiles } from '../../src/storage/index-store.ts'
import { removeEmptyTopicPages, type EmptyTopicDeps } from '../../src/storage/empty-topics.ts'
import { workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { readIndex, type IndexFiles } from '../../src/topic-index.ts'
import { breakTopicIndex, writeTopicIndex, type IndexTopicFixture } from '../helpers/topic-fixture.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'

// 到上限前去掉空主题的存储操作：真实临时目录。

let root = ''
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-empty-topics-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const topicsDir = (dir: string) => join(dir, INDEX_DIR, INDEX_TOPICS_DIR)
/** total 个主题，序号在 empty 里的没有成员，其余各有一条（m_序号）。页名是 t序号.md。 */
const topics = (total: number, empty: readonly number[]): IndexTopicFixture[] =>
  Array.from({ length: total }, (_, i) => ({ name: `主题${i}`, about: `主题${i}的说明`, members: empty.includes(i) ? [] : [`m_${i}`] }))
const pagesOn = async (dir: string) => (await readdir(topicsDir(dir))).sort()
const named = (dir: string) => async () => readIndex((await readIndexFiles(dir))!).topics.map(t => t.name)

function deps(extra: Partial<EmptyTopicDeps> = {}) {
  const log = { warn: vi.fn() }
  return { log, deps: { write: (filePath: string, text: string) => writeFile(filePath, text), mask: (files: IndexFiles) => files, record: async () => {}, log, ...extra } }
}

describe('判线', () => {
  it('上限 30：主题数 26（含 2 个空页）什么都不去；主题数 27 正好压在线上，2 个空页都去掉', async () => {
    const dir = join(root, 'a')
    await writeTopicIndex(dir, topics(26, [3, 20]))
    const before = await readIndexFiles(dir)
    expect(await removeEmptyTopicPages(dir, 30, deps().deps)).toBeUndefined()
    expect(await readIndexFiles(dir)).toEqual(before)

    await writeTopicIndex(dir, topics(27, [3, 20]))
    const swept = await removeEmptyTopicPages(dir, 30, deps().deps)
    expect(swept).toEqual(['t3.md', 't20.md'])
    expect(await pagesOn(dir)).not.toContain('t3.md')
    expect(await pagesOn(dir)).not.toContain('t20.md')
    const entry = await readFile(join(dir, INDEX_DIR, INDEX_ENTRY_FILE), 'utf8')
    expect(entry).not.toContain('主题3的说明')
    expect(entry).not.toContain('主题20的说明')
    expect(entry).toContain('主题4的说明')
    expect(await named(dir)()).toHaveLength(25)
  })

  it('默认上限、30 个主题里 4 个空的：4 个空页都去掉，其余 26 个连同说明都在', async () => {
    const dir = join(root, 'a')
    await writeTopicIndex(dir, topics(30, [0, 9, 17, 29]))
    expect(await removeEmptyTopicPages(dir, 30, deps().deps)).toEqual(['t0.md', 't9.md', 't17.md', 't29.md'])
    const left = readIndex((await readIndexFiles(dir))!).topics
    expect(left).toHaveLength(26)
    expect(left.every(t => t.about === `${t.name}的说明` && t.memberIds.length === 1)).toBe(true)
  })

  it('上限 1、2、3：一个空主题时去掉；两个主题一空一满时去掉空的；上限 3、主题数 2 时不去', async () => {
    const one = join(root, 'one')
    await writeTopicIndex(one, topics(1, [0]))
    expect(await removeEmptyTopicPages(one, 1, deps().deps)).toEqual(['t0.md'])
    const two = join(root, 'two')
    await writeTopicIndex(two, topics(2, [1]))
    expect(await removeEmptyTopicPages(two, 2, deps().deps)).toEqual(['t1.md'])
    const three = join(root, 'three')
    await writeTopicIndex(three, topics(2, [1]))
    expect(await removeEmptyTopicPages(three, 3, deps().deps)).toBeUndefined()
    expect(await pagesOn(three)).toContain('t1.md')
  })

  it('去掉以后跌回线下（27 → 25）：再新空出一个主题，下一次主题数 26 没到线，留着', async () => {
    const dir = join(root, 'a')
    await writeTopicIndex(dir, topics(27, [1, 2]))
    await removeEmptyTopicPages(dir, 30, deps().deps)
    expect(await named(dir)()).toHaveLength(25)
    await writeFile(join(topicsDir(dir), 't5.md'), '# 主题5\n\n')
    expect(await removeEmptyTopicPages(dir, 30, deps().deps)).toBeUndefined()
    expect(await pagesOn(dir)).toContain('t5.md')
  })

  it('「未整理」不算主题数：26 个具名主题加有成员的「未整理」，上限 30 不去', async () => {
    const dir = join(root, 'a')
    await writeTopicIndex(dir, topics(26, [0, 1]), ['m_x'])
    expect(await removeEmptyTopicPages(dir, 30, deps().deps)).toBeUndefined()
    expect(await pagesOn(dir)).toContain('t0.md')
  })

  it('到线但空页都写了备注：一个文件都不写', async () => {
    const dir = join(root, 'a')
    await writeTopicIndex(dir, topics(27, [0, 1]))
    await appendFile(join(topicsDir(dir), 't0.md'), '以后放部署相关的。\n')
    await appendFile(join(topicsDir(dir), 't1.md'), '留着别删。\n')
    const before = await readIndexFiles(dir)
    const write = vi.fn(writeFile)
    expect(await removeEmptyTopicPages(dir, 30, deps({ write }).deps)).toBeUndefined()
    expect(write).not.toHaveBeenCalled()
    expect(await readIndexFiles(dir)).toEqual(before)
  })
})

describe('写回与失败', () => {
  it('索引读不出（主题页目录换成文件）：不抛，记一行日志，回空', async () => {
    const dir = join(root, 'a')
    await breakTopicIndex(dir)
    const { deps: d, log } = deps()
    expect(await removeEmptyTopicPages(dir, 1, d)).toBeUndefined()
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('还没有索引：什么都不做', async () => {
    const { deps: d, log } = deps()
    expect(await removeEmptyTopicPages(join(root, 'none'), 1, d)).toBeUndefined()
    expect(log.warn).not.toHaveBeenCalled()
  })
})

describe('经存储层（FileTable、MemoryStore）', () => {
  const WS = '/项目'
  const scope = { kind: 'workspace' as const, workspacePath: WS }
  const quiet = { info() {}, warn() {}, error() {} }
  function world() {
    const stats = new InMemoryBatchKvTable<RecallStats>()
    const index = new DerivedIndex({ path: join(root, '.state', 'derived.sqlite'), log: quiet })
    const store = new MemoryStore(new FileTable({ root, stats, index, log: quiet, now: () => 0 }), undefined, stats)
    return { store, index, dir: join(root, workspaceDirName(WS)) }
  }
  const memory = (id: string) => record({ id, name: id, summary: `${id} 的摘要`, scope: 'workspace', workspacePath: WS, createdAt: 0, updatedAt: 0, lastConfirmedAt: 0 })

  it('唯一成员的文件写坏了：维护后它的行还在，这一页不当空页去掉', async () => {
    const { store, index, dir } = world()
    await store.create(memory('m_q'))
    await writeTopicIndex(dir, [{ name: '庚', members: ['m_q'] }])
    await store.maintain(scope)
    const file = (await readdir(dir)).find(f => f.startsWith('m_q'))!
    await writeFile(join(dir, file), '---\n坏: [\n---\n')
    await store.maintain(scope)
    expect(await store.removeEmptyTopics(scope, 1)).toBeUndefined()
    expect(await pagesOn(dir)).toContain('t0.md')
    index.close()
  })

  it('没有主题索引的实现（内存表）：什么都不做', async () => {
    const { InMemoryTable } = await import('../helpers/in-memory-table.ts')
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    expect(await store.removeEmptyTopics(scope, 1)).toBeUndefined()
  })
})
