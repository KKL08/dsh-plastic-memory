import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { VectorBackfill } from '../../src/vector/backfill.ts'
import { memoryFingerprint } from '../../src/vector/embedding.ts'
import { vectorPath } from '../../src/vector/identity.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { canDenyFileWrite } from '../helpers/platform.ts'
import { record } from '../helpers/record.ts'
import { secondConnection } from '../helpers/second-connection.ts'
import { useVectorClock, writeMemoryFile } from '../helpers/vector.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 请求单飞仍有可能重复扫目录，计时器重入时在文件系统边界观察。
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readdir: vi.fn(fs.readdir) }
})

const start = 1_700_000_000_000
const source = { enabled: true, model: 'test', baseUrl: 'https://embed.test' }
const fetcher = vi.fn<typeof fetch>()
const resolveKey = vi.fn<() => Promise<string | undefined>>()
const warn = vi.fn()
let root: string
let store: MemoryStore
let vectors: VectorLayer
let backfill: VectorBackfill
let time: number

function success(input: string[]) {
  return Response.json({ data: input.map((_, index) => ({ index, embedding: [3, 4] })) })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-vector-fill-'))
  useVectorClock(start)
  time = start
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const stats = new InMemoryBatchKvTable<RecallStats>()
  store = new MemoryStore(new FileTable({ root, stats, now: () => time }), undefined, stats)
  vectors = new VectorLayer(join(root, '.state'), resolveKey.mockResolvedValue(undefined), { warn })
  vectors.configure(source)
  backfill = new VectorBackfill(store, vectors, {
    store: new DialogueRecordStore({ path: join(root, 'records'), log: { info() {}, warn() {}, error() {} } }),
    noReview: new NoReviewList(root), isEnabled: () => false,
  })
  vi.stubGlobal('fetch', fetcher.mockImplementation(async (_, init) => success(JSON.parse(String(init!.body)).input)))
})

afterEach(async () => {
  vectors.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  fetcher.mockReset()
  resolveKey.mockReset()
  warn.mockReset()
  await rm(root, { recursive: true, force: true })
})

const sent = (): string[][] => fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).input)
const copy = (r: MemoryRecord) => ({ copyKey: memberCopyKey(r), fingerprint: memoryFingerprint(r) })
const missing = async (...records: MemoryRecord[]) => (await vectors.neighbors(records.map(copy), 1))?.missing

const write = (r: MemoryRecord) => writeMemoryFile(root, r)

it('开启后首拍按作用域回填在用和未来生效的记忆，正文遮盖，标签和元数据不外发', async () => {
  const current = record({ id: 'mem_current', name: '标题', summary: '摘要', content: '正文 ' + FAKE_SECRET.github, tags: ['标签'] })
  const future = record({ id: current.id, scope: 'workspace', workspacePath: '/project', validFrom: start + 86400000, content: '未来' })
  await write(current)
  await write(future)
  await write(record({ id: 'mem_expired', validTo: start - 86400000 }))
  await write(record({ id: 'mem_deleted', status: 'deleted' }))
  await backfill.advance()
  expect(sent().flat().sort()).toEqual(['标题\n摘要\n正文 [已隐藏]', '条目\n摘要\n未来'].sort())
  expect(await missing(current, future)).toEqual([])
})

it('每五分钟对账，只发新建、改正文和手改过的内容，软删后清掉向量', async () => {
  const old = record({ id: 'mem_old', name: '旧', content: '第一版' })
  const hand = record({ id: 'mem_hand', name: '文件' })
  await store.put(old)
  await write(hand)
  await backfill.advance()
  expect(await missing(old, hand)).toEqual([])
  fetcher.mockClear()
  const added = record({ id: 'mem_new', name: '新建' })
  await store.put(added)
  const updated = { ...old, content: '第二版' }
  await store.update(old, () => updated)
  const edited = { ...hand, content: '手改内容' }
  await write(edited)
  time += 299_999
  await backfill.advance()
  expect(sent()).toEqual([])
  time++
  await backfill.advance()
  expect(sent().flat().sort()).toEqual(['旧\n摘要\n第二版', '文件\n摘要\n手改内容', '新建\n摘要\n内容'].sort())
  expect(await missing(updated, edited, added)).toEqual([])
  await store.softDelete(added)
  await write({ ...edited, tags: ['只改标签'] })
  time += 300_000
  await backfill.advance()
  expect(sent().flat()).toHaveLength(3)
  expect(await missing(updated, edited, added)).toEqual([memberCopyKey(added)])
})

it('项目目录标记缺失时保留项目向量，标记恢复后不用重发', async () => {
  const workspacePath = '/project'
  const project = record({ id: 'mem_project', scope: 'workspace', workspacePath })
  await write(project)
  await backfill.advance()
  expect(await missing(project)).toEqual([])
  const marker = join(root, workspaceDirName(workspacePath), WORKSPACE_MARKER)
  await rm(marker)
  time += 300_000
  await backfill.advance()
  expect(await missing(project)).toEqual([])
  await writeFile(marker, workspacePath)
  time += 300_000
  await backfill.advance()
  expect(sent()).toHaveLength(1)
})

it('作用域有文件没读全时保留旧向量，别的作用域照常清理，读全后再删', async () => {
  const global = record({ id: 'mem_global' })
  const project = record({ id: 'mem_project', scope: 'workspace', workspacePath: '/project' })
  const globalFile = await write(global)
  const projectFile = await write(project)
  await backfill.advance()
  await rm(globalFile)
  await rm(projectFile)
  const bad = join(root, GLOBAL_DIR, 'broken.md')
  await writeFile(bad, '---\nid: [\n---\n损坏的条目')
  time += 300_000
  await backfill.advance()
  expect(await missing(global, project)).toEqual([memberCopyKey(project)])
  await rm(bad)
  time += 300_000
  await backfill.advance()
  expect(await missing(global)).toEqual([memberCopyKey(global)])
})

it('一拍内连续发批，每批立即可查，四秒到点停在下一批之前，下一拍续上', async () => {
  const rows = Array.from({ length: 129 }, (_, i) => record({ id: 'mem_' + i, name: '条目' + i }))
  await Promise.all(rows.map(write))
  fetcher.mockImplementation(async (_, init) => {
    time += 2000
    return success(JSON.parse(String(init!.body)).input)
  })
  await backfill.advance()
  expect(sent().map(b => b.length)).toEqual([64, 64])
  expect(await missing(...rows)).toHaveLength(1)
  time += 1000
  await backfill.advance()
  expect(sent().map(b => b.length)).toEqual([64, 64, 1])
  expect(await missing(...rows)).toEqual([])
})

it('服务拒绝时这一拍结束，下一拍先重发同一批，再继续别的作用域', async () => {
  await write(record({ id: 'mem_global', name: '全局' }))
  await write(record({ id: 'mem_project', name: '项目', scope: 'workspace', workspacePath: '/project' }))
  fetcher.mockResolvedValueOnce(new Response(null, { status: 429 }))
  await backfill.advance()
  expect(sent()).toEqual([['全局\n摘要\n内容']])
  time += 5000
  await backfill.advance()
  expect(sent()).toEqual([['全局\n摘要\n内容'], ['全局\n摘要\n内容'], ['项目\n摘要\n内容']])
})

it('上一拍还在等回包时不启动第二次对账，换模型和重开都在首拍重新对账', async () => {
  await write(record({ id: 'mem_first' }))
  let done!: (response: Response) => void
  const sentFirst = new Promise<void>(started => {
    fetcher.mockImplementationOnce(() => new Promise<Response>(finish => { done = finish; started() }))
  })
  const first = backfill.advance()
  await sentFirst
  await write(record({ id: 'mem_second' }))
  time += 5000
  vi.mocked(readdir).mockClear()
  await backfill.advance()
  const scans = vi.mocked(readdir).mock.calls.length
  done(success(['首条']))
  await first
  expect(scans).toBe(0)
  expect(sent().map(b => b.length)).toEqual([1])
  vectors.configure({ ...source, model: 'next' })
  await backfill.advance()
  expect(sent().map(b => b.length)).toEqual([1, 2])
  vectors.configure({ ...source, enabled: false })
  await backfill.advance()
  vectors.configure(source)
  await backfill.advance()
  expect(sent().map(b => b.length)).toEqual([1, 2, 2])
})

it('取凭据期间被删掉的条目不会发出，下一拍只发送还在的条目', async () => {
  const path = await write(record({ id: 'mem_removed', name: '移除' }))
  await write(record({ id: 'mem_kept', name: '保留' }))
  resolveKey.mockImplementationOnce(async () => { await rm(path); return undefined })
  await backfill.advance()
  time += 5000
  await backfill.advance()
  expect(sent().flat()).toEqual(['保留\n摘要\n内容'])
})

it('减半重发之前再核对内容，原文手改后不继续外发旧版本', async () => {
  const r = record({ id: 'mem_first', content: '原文' })
  await write(r)
  await write(record({ id: 'mem_second', content: '另一个' }))
  fetcher.mockImplementationOnce(async () => {
    await write({ ...r, content: '改过的内容' })
    return new Response(null, { status: 400 })
  })
  await backfill.advance()
  time += 5000
  await backfill.advance()
  expect(sent().flat().filter(t => t.endsWith('原文'))).toHaveLength(1)
  expect(sent().flat()).toContain('条目\n摘要\n改过的内容')
})

it('连续查询失败后暂停期间不对账，到期首拍才读取新增文件', async () => {
  const r = record({ id: 'mem_first', name: '第一条' })
  await write(r)
  await backfill.advance()
  time += 300_000
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 503 }))
  for (let i = 0; i < 2; i++) await vectors.search('检索', { memories: [copy(r)] }, 1)
  fetcher.mockClear()
  await backfill.advance()
  await write(record({ id: 'mem_more', name: '新建' }))
  time += 60_000
  await backfill.advance()
  expect(sent()).toEqual([['新建\n摘要\n内容']])
})

function timeoutNextBatch() {
  fetcher.mockImplementationOnce(async (_, init) => {
    time += 30_000
    vi.advanceTimersByTime(30_000)
    init!.signal!.throwIfAborted()
    return success([])
  })
}

it('整批超时跨过四秒预算时，下拍从半批接着发，成功的半批只落一次', async () => {
  for (let i = 0; i < 4; i++) await write(record({ id: 'mem_' + i, name: '条目' + i }))
  timeoutNextBatch()
  await backfill.advance()
  expect(sent().map(b => b.length)).toEqual([4])
  time += 5000
  await backfill.advance()
  const [first] = sent()
  expect(sent()).toEqual([first, first.slice(0, 2), first.slice(2)])
})

it('拆到单条后连续超时，仍从这条续发，不合回大批也不跳过', async () => {
  for (let i = 0; i < 2; i++) await write(record({ id: 'mem_' + i, name: '条目' + i }))
  for (let i = 0; i < 3; i++) {
    timeoutNextBatch()
    await backfill.advance()
    time += 10_000
  }
  await backfill.advance()
  const [first] = sent()
  expect(sent()).toEqual([first, first.slice(0, 1), first.slice(0, 1), first.slice(0, 1), first.slice(1)])
})

// 宿主每五秒叫一次后台，返回各次请求离第一次叫的秒数。
async function sendTimes(seconds: number) {
  const from = time
  const at: number[] = []
  for (; time <= from + seconds * 1000; time += 5000) {
    const before = fetcher.mock.calls.length
    await backfill.advance()
    if (fetcher.mock.calls.length > before) at.push((time - from) / 1000)
  }
  return at
}

it('接口一直不通时间隔逐次翻倍，最长五分钟，写进一批后重新从五秒起', async () => {
  await write(record({ id: 'mem_first' }))
  fetcher.mockRejectedValue(new TypeError('fetch failed'))
  expect(await sendTimes(1000)).toEqual([0, 5, 15, 35, 75, 155, 315, 615, 915])

  fetcher.mockImplementation(async (_, init) => success(JSON.parse(String(init!.body)).input))
  expect(await sendTimes(600)).toHaveLength(1)
  await write(record({ id: 'mem_second', name: '新建' }))
  fetcher.mockRejectedValue(new TypeError('fetch failed'))
  const [first, second, third] = await sendTimes(600)
  expect([second - first, third - second]).toEqual([5, 10])
})

it.each([
  ['key 不对', () => new Response(null, { status: 401 })],
  ['没有权限', () => new Response(null, { status: 403 })],
  ['没有这个地址', () => new Response(null, { status: 404 })],
  ['没有这个模型', () => Response.json({ error: { code: 'model_not_found' } }, { status: 400 })],
])('%s：后台只发一次就停，用户看一次进度再试一次', async (_, reply) => {
  await write(record({ id: 'mem_first' }))
  fetcher.mockImplementation(async () => reply())
  expect(await sendTimes(3600)).toEqual([0])
  vectors.resume()
  expect(await sendTimes(3600)).toEqual([0])
})

it('检索碰到 key 不对，后台也停，下一次检索成功后接着算', async () => {
  const r = record({ id: 'mem_first' })
  await write(r)
  await backfill.advance()
  await write(record({ id: 'mem_second', name: '新建' }))
  time += 300_000
  fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }))
  await vectors.search('检索', { memories: [copy(r)] }, 1)
  expect(await sendTimes(600)).toEqual([])
  await vectors.search('检索', { memories: [copy(r)] }, 1)
  expect(await sendTimes(0)).toEqual([0])
})

it('检索碰到服务出错，后台的间隔也跟着拉长，检索成功一次就马上再试', async () => {
  const r = record({ id: 'mem_first' })
  await write(r)
  await backfill.advance()
  await write(record({ id: 'mem_second', name: '新建' }))
  time += 300_000
  const search = () => vectors.search('检索', { memories: [copy(r)] }, 1)
  fetcher.mockRejectedValue(new TypeError('fetch failed'))
  await search()
  expect(await sendTimes(60)).toEqual([5, 15, 35])

  fetcher.mockImplementation(async (_, init) => success(JSON.parse(String(init!.body)).input))
  await search()
  expect(await sendTimes(0)).toEqual([0])
})

it('检索超时不影响后台的间隔', async () => {
  const r = record({ id: 'mem_first' })
  await write(r)
  await backfill.advance()
  await write(record({ id: 'mem_second', name: '新建' }))
  time += 300_000
  timeoutNextBatch()
  await vectors.search('检索', { memories: [copy(r)] }, 1)
  expect(await sendTimes(0)).toEqual([0])
})

it('间隔拉长后碰到 key 不对，换了 key 下一拍就接着算', async () => {
  const r = record({ id: 'mem_first' })
  await write(r)
  await backfill.advance()
  const added = record({ id: 'mem_second', name: '新建' })
  await write(added)
  time += 300_000
  fetcher.mockRejectedValue(new TypeError('fetch failed'))
  await sendTimes(400)
  fetcher.mockImplementation(async () => new Response(null, { status: 401 }))
  await vectors.search('检索', { memories: [copy(r)] }, 1)
  resolveKey.mockResolvedValue('new')
  fetcher.mockImplementation(async (_, init) => success(JSON.parse(String(init!.body)).input))
  expect(await sendTimes(0)).toEqual([0])
  expect(await missing(added)).toEqual([])
})

it('停下时检索也在暂停：改好 key 后看一次进度，下一拍就算上', async () => {
  const r = record({ id: 'mem_first' })
  await write(r)
  await backfill.advance()
  const added = record({ id: 'mem_second', name: '新建' })
  await write(added)
  time += 300_000
  fetcher.mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(new Response(null, { status: 401 }))
  for (let i = 0; i < 2; i++) await vectors.search('检索', { memories: [copy(r)] }, 1)
  vectors.resume()
  await backfill.advance()
  expect(await missing(r, added)).toEqual([])
})

it('停下后换了 key，没人看进度也在下一拍接着算', async () => {
  const r = record({ id: 'mem_first' })
  await write(r)
  resolveKey.mockResolvedValue('old')
  fetcher.mockImplementation(async (_, init) => new Headers(init!.headers).get('Authorization') === 'Bearer new'
    ? success(JSON.parse(String(init!.body)).input) : new Response(null, { status: 401 }))
  expect(await sendTimes(60)).toEqual([0])
  resolveKey.mockResolvedValue('new')
  expect(await sendTimes(0)).toEqual([0])
  expect(await missing(r)).toEqual([])
})

it('停止重试期间删掉的记忆，本地向量照常清掉', async () => {
  const gone = record({ id: 'mem_gone' })
  await store.put(gone)
  await backfill.advance()
  await write(record({ id: 'mem_new', name: '新建' }))
  fetcher.mockImplementation(async () => new Response(null, { status: 401 }))
  time += 300_000
  await sendTimes(0)
  await store.put({ ...gone, status: 'deleted' })
  expect(await sendTimes(300)).toEqual([])
  expect(await missing(gone)).toEqual([copy(gone).copyKey])
})

describe('向量算好了却写不进本地库', () => {
  // 宿主每五秒叫一次后台，五分钟是 60 拍
  const FIVE_MINUTES = 295
  const failure = () => vectors.status([], undefined)?.failure
  const reject = async () => new Response(null, { status: 400 })

  /** 库文件设成只读。已经打开的连接照样能写，所以先关掉重开。 */
  async function makeReadOnly() {
    vectors.status([], undefined)
    vectors.close()
    vectors.configure(source)
    await chmod(vectorPath(join(root, '.state'), source), 0o444)
  }

  /** 别的连接占着写锁，交回放开它的函数。 */
  function holdWriteLock() {
    vectors.status([], undefined)
    const db = secondConnection(vectorPath(join(root, '.state'), source))
    db.exec('BEGIN IMMEDIATE')
    return () => { db.exec('ROLLBACK'); db.close() }
  }

  /** 库里已有一条向量，还差一条没算。 */
  async function seedOne() {
    const old = record({ id: 'mem_old', name: '已有' })
    await write(old)
    await backfill.advance()
    await write(record({ id: 'mem_new', name: '新建' }))
    time += 300_000
    fetcher.mockClear()
    return old
  }

  it.skipIf(!canDenyFileWrite).each(['全新的库', '已有向量的库'])('一直写不进时只发三次请求就停：%s', async kind => {
    if (kind === '全新的库') await write(record({ id: 'mem_new' }))
    else await seedOne()
    await makeReadOnly()
    await sendTimes(FIVE_MINUTES)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it.skipIf(!canDenyFileWrite)('接口拒收一条、又记不下这次跳过时，也不会每拍重新拆批', async () => {
    await write(record({ id: 'mem_a', name: '甲' }))
    await write(record({ id: 'mem_b', name: '乙' }))
    fetcher.mockImplementation(reject)
    await makeReadOnly()
    expect(await sendTimes(FIVE_MINUTES)).toHaveLength(3)
    expect(sent().map(batch => batch.length)).toEqual([2, 1, 2, 1, 2, 1])
  })

  it.skipIf(!canDenyFileWrite)('第一次写失败后隔五秒再发，第二次后隔十秒', async () => {
    await write(record({ id: 'mem_new' }))
    await makeReadOnly()
    expect(await sendTimes(FIVE_MINUTES)).toEqual([0, 5, 15])
  })

  it('接口接连报错后恢复、向量却没写进库：再报错时间隔接着拉长，不从五秒重来', async () => {
    await write(record({ id: 'mem_new' }))
    const fail = async () => new Response(null, { status: 500 })
    fetcher.mockImplementationOnce(fail).mockImplementationOnce(fail).mockImplementationOnce(fail)
    expect(await sendTimes(30)).toEqual([0, 5, 15])
    const release = holdWriteLock()
    expect(await sendTimes(0)).toEqual([0])
    release()
    fetcher.mockImplementation(fail)
    expect(await sendTimes(60)).toEqual([0, 40])
  })

  it('失败两次后写成功：接着算后面的，失败次数从头数，不再显示失败', async () => {
    await write(record({ id: 'mem_first', name: '全局' }))
    await write(record({ id: 'mem_project', name: '项目', scope: 'workspace', workspacePath: '/project' }))
    let release = holdWriteLock()
    expect(await sendTimes(5)).toEqual([0, 5])
    expect(failure()?.kind).toBe('store-write')
    release()
    expect(await sendTimes(FIVE_MINUTES)).toEqual([5])
    expect(sent().slice(2)).toEqual([['全局\n摘要\n内容'], ['项目\n摘要\n内容']])
    expect(failure()).toBeUndefined()

    await write(record({ id: 'mem_more', name: '新建' }))
    time += 300_000
    release = holdWriteLock()
    expect(await sendTimes(30)).toHaveLength(3)
    release()
  })

  it.skipIf(!canDenyFileWrite)('停下后检索照常能用，检索成功不会让后台再发', async () => {
    const old = await seedOne()
    await makeReadOnly()
    await sendTimes(FIVE_MINUTES)
    for (let i = 0; i < 3; i++) expect((await vectors.search('检索', { memories: [copy(old)] }, 1))?.memories).toEqual([memberCopyKey(old)])
    fetcher.mockClear()
    expect(await sendTimes(FIVE_MINUTES)).toEqual([])
  })

  it.skipIf(!canDenyFileWrite)('写失败一次后检索成功，下一次不提前', async () => {
    const old = await seedOne()
    await makeReadOnly()
    await backfill.advance()
    await vectors.search('检索', { memories: [copy(old)] }, 1)
    fetcher.mockClear()
    time += 1000
    await backfill.advance()
    expect(fetcher).not.toHaveBeenCalled()
    time += 4000
    await backfill.advance()
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it.skipIf(!canDenyFileWrite)('停下后换 key、接口改报 key 错误，都不会让后台再发', async () => {
    const old = await seedOne()
    await makeReadOnly()
    await sendTimes(FIVE_MINUTES)
    fetcher.mockImplementation(async () => new Response(null, { status: 401 }))
    await vectors.search('检索', { memories: [copy(old)] }, 1)
    resolveKey.mockResolvedValue('new')
    fetcher.mockClear()
    expect(await sendTimes(FIVE_MINUTES)).toEqual([])
  })

  it.skipIf(!canDenyFileWrite)('停下后用户看一次进度就再试，仍写不进时发满三次又停，失败一直显示', async () => {
    await write(record({ id: 'mem_new' }))
    await makeReadOnly()
    await sendTimes(FIVE_MINUTES)
    vectors.resume()
    expect(failure()?.kind).toBe('store-write')
    expect(await sendTimes(FIVE_MINUTES)).toEqual([0, 5, 15])
  })

  it.skipIf(!canDenyFileWrite).each([['模型', { model: 'next' }], ['维度', { dimensions: 2 }]])('停下后换%s，照常发，不再显示失败', async (_, patch) => {
    const r = record({ id: 'mem_new' })
    await write(r)
    await makeReadOnly()
    await sendTimes(FIVE_MINUTES)
    vectors.configure({ ...source, ...patch })
    expect(failure()).toBeUndefined()
    expect(await sendTimes(0)).toEqual([0])
    expect(await missing(r)).toEqual([])
    expect(failure()).toBeUndefined()
  })

  it.skipIf(!canDenyFileWrite)('库里留着一次请求失败时，先显示写不进', async () => {
    await write(record({ id: 'mem_new' }))
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await backfill.advance()
    expect(failure()?.kind).toBe('http')
    await makeReadOnly()
    await backfill.advance()
    expect(failure()).toEqual({ kind: 'store-write', at: time })
  })

  it.skipIf(!canDenyFileWrite)('停下时写一条日志，带上库报的原因，之后不重复；恢复后再停下再写一条', async () => {
    await write(record({ id: 'mem_new' }))
    await makeReadOnly()
    await sendTimes(5)
    expect(warn).not.toHaveBeenCalled()
    time += 5000
    await sendTimes(FIVE_MINUTES)
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.stringContaining('readonly'))
    vectors.resume()
    await sendTimes(FIVE_MINUTES)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('请求发出前就写不进的不计数：不停、不显示失败，放开写锁后照常发', async () => {
    const gone = record({ id: 'mem_gone' })
    const file = await write(gone)
    await backfill.advance()
    await rm(file)
    const added = record({ id: 'mem_new', name: '新建' })
    await write(added)
    time += 300_000
    fetcher.mockClear()
    const release = holdWriteLock()
    expect(await sendTimes(55)).toEqual([])
    expect(failure()).toBeUndefined()
    release()
    expect(await sendTimes(0)).toEqual([0])
    expect(await missing(added)).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('接口报错不算写不进：照旧拉长间隔，不停下', async () => {
    await write(record({ id: 'mem_new' }))
    fetcher.mockImplementation(async () => new Response(null, { status: 500 }))
    expect(await sendTimes(FIVE_MINUTES)).toEqual([0, 5, 15, 35, 75, 155])
    expect(failure()).toMatchObject({ kind: 'http', code: 500 })
  })

  it('只有一次写不进时多发一批，下一拍写进去后不再显示失败', async () => {
    const r = record({ id: 'mem_new' })
    await write(r)
    const release = holdWriteLock()
    await backfill.advance()
    release()
    time += 5000
    expect(await sendTimes(FIVE_MINUTES)).toEqual([0])
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(await missing(r)).toEqual([])
    expect(failure()).toBeUndefined()
  })
})
