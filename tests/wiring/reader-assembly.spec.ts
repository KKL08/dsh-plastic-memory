import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { expect, it, vi } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import { assembleReader, type Reader } from '../../src/assembly/reader.ts'
import { DAY_MS } from '../../src/retention.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { DERIVED_INDEX_FILE, OP_JOURNAL_FILE, persistedPathsOf } from '../../src/storage/paths.ts'
import { forgetDefinition } from '../../src/tool-defs/forget.ts'
import { saveDefinition } from '../../src/tool-defs/save.ts'
import { sourceDefinition } from '../../src/tool-defs/source.ts'
import { bareInputs } from '../helpers/core-inputs.ts'
import { makeTmpRoot, registerPluginCleanup, seedMemory } from '../helpers/plugin-host.ts'

// 只读装配：查和看都不写盘。拿整个目录树前后逐项比：多了少了文件、内容、大小、修改时间，任何一样变了都算写过。

registerPluginCleanup()

const WS = '/projects/demo'

/** 目录树的样子：每个目录和文件的大小、修改时间，文件另带内容摘要。 */
async function treeOf(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (path: string) => {
    const s = await lstat(path, { bigint: true })
    const digest = s.isDirectory() ? '' : createHash('sha256').update(await readFile(path)).digest('hex')
    out[relative(root, path) || '.'] = `${s.isDirectory() ? '目录' : s.size} ${s.mtimeNs} ${digest}`
    if (s.isDirectory()) for (const name of await readdir(path)) await walk(join(path, name))
  }
  await walk(root)
  return out
}

/** 一个用过的根：两条记忆，一条有历史版本、有一份快照；一条过期的已裁决条目，一条没写完的操作，没有派生索引。 */
async function usedRoot() {
  const dir = await makeTmpRoot()
  const inputs = bareInputs(dir)
  const { memoryRoot, localStateDir } = inputs.environment
  const core = assembleCore(inputs)
  const save = saveDefinition(core.toolDeps.save)
  const base = { name: '发布流程', type: 'knowledge', content: '发布窗口在周三。', summary: '发布窗口', sourceMode: 'agent-inferred' }
  const saved = await save.execute({ ...base, action: 'create', scope: 'workspace' } as never, {})
  if (saved.kind !== 'saved') throw new Error(JSON.stringify(saved))
  const { id } = saved.record
  await save.execute({ ...base, action: 'update', id, change: 'state-change', content: '发布窗口在周四。' } as never, {})
  const other = await save.execute({ ...base, action: 'create', scope: 'workspace', name: '会议室', content: '周会在三楼小会议室开。', summary: '周会地点' } as never, {})
  if (other.kind !== 'saved') throw new Error(JSON.stringify(other))
  await forgetDefinition(core.toolDeps.forget).execute({ ids: [other.record.id], reason: '不用了' } as never, {})
  const settled = await core.decisions.addSettled({ kind: 'edit', memoryIds: [id], summary: '旧的裁决', workspaces: [WS] }, 'edited', Date.now() - 60 * DAY_MS)
  const found = await core.store.locate(id, { workspacePath: WS })
  for (const { run } of [...core.cleanups].reverse()) await run()

  const journalAt = () => new OpJournal({ path: join(localStateDir, OP_JOURNAL_FILE), paths: persistedPathsOf(memoryRoot), log: inputs.log })
  const journal = journalAt()
  journal.begin({ op: 'op-unfinished', at: Date.now(), target: { kind: 'write', memoryId: id, dir: dirname(found!.filePath), fields: ['content'], after: '没写成' }, steps: [] })
  journal.close()
  for (const suffix of ['', '-wal', '-shm']) await rm(join(localStateDir, DERIVED_INDEX_FILE + suffix), { force: true })
  /** 此刻还有没有没写完的操作。 */
  const hasUnfinished = () => {
    const at = journalAt()
    const { length } = at.pending()
    at.close()
    return length > 0
  }
  return { dir, memoryRoot, localStateDir, inputs, id, settled, hasUnfinished }
}

it('检索、看出处、看历史、列快照、看快照、快照预读：记忆根和本机状态目录前后逐字节相同，没有新文件', async () => {
  const w = await usedRoot()
  expect(w.hasUnfinished()).toBe(true)
  const { host } = w.inputs.capabilities
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const before = await treeOf(w.dir)

  // 会话对象拿得到、拿不到各跑一遍：记召回走的是两条路
  for (const handle of [undefined, {}]) {
    const contextOf = async () => {
      const context = await host.contextOf()
      return { ...context, session: { ...context.session, ...(handle === undefined ? {} : { handle }) } }
    }
    const reader = assembleReader({ memoryRoot: w.memoryRoot, settings: w.inputs.settings, usesGlobal: true, log, host: { ...host, contextOf } })
    const search = reader.tools.search()
    expect(await search.execute({ query: '发布窗口' }, {})).toMatchObject({ hits: [{ id: w.id, content: '发布窗口在周四。' }] })
    expect(await search.execute({ query: w.id }, {})).toMatchObject({ hits: [{ id: w.id }] })
    expect(await search.execute({ query: 'mem_nowhere' }, {})).toMatchObject({ hits: [] })
    expect(await search.execute({ types: ['knowledge'] }, {})).toMatchObject({ hits: [{ id: w.id }] })
    expect(await search.execute({ topic: '*' }, {})).toBeDefined()
    const listing = await search.execute({ id: w.id, history: true }, {})
    expect(listing.history?.versions).toHaveLength(1)
    expect(await search.execute({ id: w.id, version: listing.history!.versions[0]!.versionId }, {})).toMatchObject({ hits: [{ content: '发布窗口在周三。' }] })
    const source = reader.tools.source()
    expect(await source.execute({ memoryId: w.id }, {})).toHaveProperty('kind')
    expect(await source.execute({ memoryId: 'mem_nowhere' }, {})).toMatchObject({ kind: 'not-found' })
    const snapshot = reader.tools.snapshot()
    const listed = await snapshot.execute({ action: 'list' }, {})
    if (listed.kind !== 'listed') throw new Error(listed.kind)
    expect(listed.snapshots.length).toBeGreaterThan(0)
    for (const { id } of listed.snapshots) expect(await snapshot.execute({ action: 'show', snapshotId: id }, {})).toMatchObject({ kind: 'shown' })
    expect((await reader.preread(WS)).records.map(r => r.id)).toEqual([w.id])
    expect(reader.registry.has('knowledge')).toBe(true)
  }
  expect(await treeOf(w.dir)).toEqual(before)
  // 顺带的写是没接，不是写的时候被拦下：拦下的会记进日志
  expect([log.info, log.warn, log.error].flatMap(f => f.mock.calls)).toEqual([])

  // 同样的盘面换成正常装配：查一次就建派生索引，写一次就补做、清过期条目，上面的比对不是空跑
  const core = assembleCore(w.inputs)
  await sourceDefinition(core.toolDeps.source).execute({ memoryId: w.id }, {})
  expect(existsSync(join(w.localStateDir, DERIVED_INDEX_FILE))).toBe(true)
  await core.decisions.sweep(Date.now())
  expect(await core.decisions.getIncludingSettled(w.settled.id)).toBeUndefined()
  for (const { run } of [...core.cleanups].reverse()) await run()
  expect(w.hasUnfinished()).toBe(false)
})

it('经只读装配写：当场抛错，盘上不变', async () => {
  const w = await usedRoot()
  const { host } = w.inputs.capabilities
  const reader = assembleReader({ memoryRoot: w.memoryRoot, settings: w.inputs.settings, usesGlobal: true, log: w.inputs.log, host })
  const before = await treeOf(w.dir)
  // @ts-expect-error 快照只给列和看
  await expect(reader.tools.snapshot().execute({ action: 'create' }, {})).rejects.toThrow(/只读/)
  expect(await treeOf(w.dir)).toEqual(before)
})

it('没有记忆根也能装配和查：什么都查不到，不建目录', async () => {
  const dir = await makeTmpRoot()
  const inputs = bareInputs(dir)
  const reader = assembleReader({ memoryRoot: inputs.environment.memoryRoot, settings: inputs.settings, usesGlobal: true, log: inputs.log, host: inputs.capabilities.host })
  expect(await reader.tools.search().execute({ query: '发布' }, {})).toMatchObject({ hits: [] })
  expect((await reader.preread(WS)).records).toEqual([])
  expect(await readdir(dir)).toEqual([])
})

it('会话不用全局记忆时，快照预读不读全局那一层', async () => {
  const dir = await makeTmpRoot()
  const inputs = bareInputs(dir)
  const reader = (usesGlobal: boolean) => assembleReader({ memoryRoot: inputs.environment.memoryRoot, settings: inputs.settings, usesGlobal, log: inputs.log, host: inputs.capabilities.host })
  await seedMemory(inputs.environment.memoryRoot)
  expect((await reader(true).preread(WS)).records.map(r => r.id)).toEqual(['mem_seed'])
  expect((await reader(false).preread(WS)).records).toEqual([])
})

it('返回的只有读操作：存储、历史、快照的写方法从返回值上取不到', async () => {
  const dir = await makeTmpRoot()
  const inputs = bareInputs(dir)
  const reader = assembleReader({ memoryRoot: inputs.environment.memoryRoot, settings: inputs.settings, usesGlobal: true, log: inputs.log, host: inputs.capabilities.host })
  expect(Object.keys(reader).sort()).toEqual(['preread', 'rebuildTypes', 'registry', 'tools'])
  expect(Object.keys(reader.tools).sort()).toEqual(['search', 'snapshot', 'source'])

  // 只查类型，不真的调。返回类型放宽了，下面的标记就是多余的，类型检查会报错
  const _writes = (r: Reader) => {
    // @ts-expect-error 记忆存储不给：上面有删历史、打包、彻底删除
    void r.store
    // @ts-expect-error 执行器的依赖不给：里面带着整个存储
    void r.toolDeps
    // @ts-expect-error 快照存储不给
    void r.snapshots
    // @ts-expect-error 定义上只有执行和排版，不带依赖
    void r.tools.search().deps
    // @ts-expect-error 快照不能恢复
    void r.tools.snapshot().execute({ action: 'restore', snapshotId: 'snap_1' }, {})
  }
})
