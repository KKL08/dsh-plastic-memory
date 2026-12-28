import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { MemoryStore } from '../../src/store.ts'
import { VectorBackfill } from '../../src/vector/backfill.ts'
import { textHash } from '../../src/vector/embedding.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { VectorStore } from '../../src/vector/store.ts'
import { messageBatch } from '../helpers/dialogue-batch.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { record } from '../helpers/record.ts'
import { sqliteProbe } from '../helpers/sqlite-probe.ts'
import { equalEmbeddings, useVectorClock } from '../helpers/vector.ts'

// 发送前还会复核开关，单看请求数无法发现收录关闭后仍在读清单。
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readdir: vi.fn(fs.readdir) }
})

const source = { enabled: true, model: 'test', baseUrl: 'https://embed.test' }
const fetcher = vi.fn<typeof fetch>()
const resolveKey = vi.fn<() => Promise<string | undefined>>()
let root: string
let store: DialogueRecordStore
let noReview: NoReviewList
let vectors: VectorLayer
let backfill: VectorBackfill
let enabled: boolean
let gen: number

function prepare(intake: number) {
  const state = store.prepare({ segmentRule: 1, tokenizer: 1, intake }, '', '/sessions')
  if (state.status === 'none') throw new Error('准备后应当有库')
  return state.write.gen
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-dialogue-fill-'))
  useVectorClock(1_700_000_000_000)
  store = new DialogueRecordStore({ path: join(root, 'records'), log: { info() {}, warn() {}, error() {} } })
  await mkdir(join(root, STATE_DIR))
  noReview = new NoReviewList(root)
  gen = prepare(1)
  vectors = new VectorLayer(root, resolveKey.mockResolvedValue(undefined))
  vectors.configure(source)
  enabled = true
  backfill = new VectorBackfill(new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), vectors,
    { store, noReview, isEnabled: () => enabled })
  vi.stubGlobal('fetch', fetcher.mockImplementation(equalEmbeddings))
})

afterEach(async () => {
  store.close()
  vectors.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  fetcher.mockReset()
  resolveKey.mockReset()
  await rm(root, { recursive: true, force: true })
})

function append(sessionId: string, texts: string[][], speaker = 'user') {
  const { revision, watermark } = store.startSession(gen, sessionId, { cwd: '/private-project', isSubagent: false })!
  const segments = texts.flatMap((parts, i) => parts.map((text, segment) =>
    ({ turnSeq: 0, seq: watermark + i + 1, segment, speaker, text, at: 1000 })))
  expect(store.commitBatch({ gen, sessionId, revision, fromWatermark: watermark, watermark: watermark + texts.length,
    dictionary: '', turns: [], ...messageBatch(segments, { columns: text => ({ w: text, b: text, c: '' }) }) })).toBe(true)
  return { sessionId, revision }
}

const sent = (): string[][] => fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).input)

it('只发用户和助手的段，正文不附会话身份或路径，已扫过的会话只补新消息', async () => {
  append('private-session', [['问题', '后半段']])
  append('private-session', [['工具输出']], 'tool')
  await backfill.advance()
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body ?? 'null'))).toEqual({ model: 'test', input: ['问题', '后半段'] })
  append('private-session', [['答复']], 'assistant')
  await backfill.advance()
  expect(sent()).toEqual([['问题', '后半段'], ['答复']])
})

type Session = ReturnType<typeof append>
async function hits(...sessions: Session[]) {
  return (await vectors.search('查询', { dialogue: { gen, sessions } }, 50))?.messages
}

it('移出同文会话只撤这一份引用，保留另一份引用和共用向量', async () => {
  const a = append('a', [['相同文本']])
  const b = append('b', [['相同文本']])
  await backfill.advance()
  expect(sent()).toEqual([['相同文本']])
  expect(await hits(a, b)).toHaveLength(2)
  store.removeSession('a')
  await backfill.advance()
  expect(await hits(a, b)).toEqual([{ sessionId: 'b', seq: 0, segment: 0 }])
})

it('对话库删掉重建后即使代号和消息序号相同，也按新修订重建引用', async () => {
  const old = append('a', [['旧正文'], ['第二条']])
  await backfill.advance()
  store.destroy()
  gen = prepare(1)
  expect(gen).toBe(1)
  const current = append('a', [['新正文']])
  await backfill.advance()
  expect(sent().flat()).toEqual(['旧正文', '第二条', '新正文'])
  expect(await hits(old)).toEqual([])
  expect(await hits(current)).toEqual([{ sessionId: 'a', seq: 0, segment: 0 }])
})

it('建引用每批写完让出一次事件循环，不在一拍里同步跑到时限', async () => {
  append('a', Array.from({ length: 130 }, (_, i) => ['第' + i + '条']))
  append('b', [['短会话']])
  let ticks = 0
  // 不设上限：第一批之前要读文件，磁盘慢时会先空转很多次
  const tick = () => { ticks++; next = setImmediate(tick) }
  let next = setImmediate(tick)
  const seen: number[] = []
  const read = store.messageSeqsAfter.bind(store)
  vi.spyOn(store, 'messageSeqsAfter').mockImplementation((...args) => (seen.push(ticks), read(...args)))
  try {
    await backfill.advance()
  } finally {
    clearImmediate(next)
  }
  // a 三批、b 一批，每两批之间都让出过
  expect(seen).toHaveLength(4)
  for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1])
})

it('换代后一拍只重建了部分会话就到时限：下一拍续扫完，可复用的段向量不删、不重发', async () => {
  append('a', [['甲的正文']])
  append('b', [['乙的正文']])
  expect(store.completeBuild(gen)).toBe(true)
  await backfill.advance()
  expect(sent()).toEqual([['甲的正文', '乙的正文']])
  fetcher.mockClear()
  gen = prepare(2)
  append('a', [['甲的正文']])
  append('b', [['乙的正文']])
  expect(store.completeBuild(gen)).toBe(true)
  const read = store.segmentsOf.bind(store)
  const spy = vi.spyOn(store, 'segmentsOf').mockImplementation((...args) => {
    const result = read(...args)
    if (args[1] === 'a') vi.setSystemTime(Date.now() + 5_000)
    return result
  })
  await backfill.advance()
  expect(spy.mock.calls.map(args => args[1])).toEqual(['a'])
  spy.mockRestore()
  await backfill.advance()
  expect(sent()).toEqual([])
  expect(await hits({ sessionId: 'a', revision: store.session(gen, 'a')!.revision }, { sessionId: 'b', revision: store.session(gen, 'b')!.revision })).toHaveLength(2)
})

it('真实换代分批重建全部引用后才清孤儿，换词典不重发', async () => {
  const texts = Array.from({ length: 130 }, (_, i) => ['答复' + i])
  const old = append('a', [...texts, ['消失的段']])
  expect(store.completeBuild(gen)).toBe(true)
  await backfill.advance()
  expect(sent().flat()).toHaveLength(131)
  fetcher.mockClear()
  const first = gen
  gen = prepare(2)
  expect(gen).not.toBe(first)
  const current = append('a', texts)
  expect(store.completeBuild(gen)).toBe(true)
  await backfill.advance()
  expect(store.beginDictionary(gen, '改词典')).toBe(true)
  await backfill.advance()
  expect(sent()).toEqual([])
  expect(await hits(current)).toHaveLength(50)
  gen = first
  expect(await hits(old)).toEqual([])
  gen = prepare(2)
  fetcher.mockClear()
  append('b', [['消失的段']])
  await backfill.advance()
  expect(sent()).toEqual([['消失的段']])
})

it('收录已关闭时不从原话旧库回填，重开后才发', async () => {
  append('a', [['原话']])
  enabled = false
  vi.mocked(readdir).mockClear()
  await backfill.advance()
  expect(readdir).not.toHaveBeenCalledWith(join(root, STATE_DIR, 'no-review'))
  expect(resolveKey).not.toHaveBeenCalled()
  expect(sent()).toEqual([])
  enabled = true
  await backfill.advance()
  expect(sent()).toEqual([['原话']])
})

it.each(['不回看', '读不出清单', '移出', '同代重收', '关闭收录', '关闭语义'])('取凭据期间发生%s，整批不发并撤掉失效会话的旧引用', async change => {
  const old = append('a', [['已有引用']])
  await backfill.advance()
  fetcher.mockClear()
  append('a', [['待发段']])
  append('b', [['同批的另一条']])
  resolveKey.mockImplementationOnce(async () => {
    if (change === '不回看') await noReview.mark('a', Date.now())
    if (change === '读不出清单') await symlink(join(root, STATE_DIR, 'no-review'), join(root, STATE_DIR, 'no-review'))
    if (change === '移出' || change === '同代重收') store.removeSession('a')
    if (change === '同代重收') append('a', [['另一个版本']])
    if (change === '关闭收录') enabled = false
    if (change === '关闭语义') vectors.configure({ ...source, enabled: false })
    return undefined
  })
  await backfill.advance()
  expect(sent()).toEqual([])
  if (['不回看', '移出', '同代重收'].includes(change)) expect(await hits(old)).toEqual([])
})

it.each([
  ['只标 a 不回看，整批不发', 'a', 0],
  ['只标 b 不回看，整批不发', 'b', 0],
  ['都不标，只发一段', undefined, 1],
] as const)('两个会话的原话相同，取凭据期间%s', async (_, marked, count) => {
  append('a', [['相同文本']])
  append('b', [['相同文本']])
  resolveKey.mockImplementationOnce(async () => {
    if (marked) await noReview.mark(marked, Date.now())
    return undefined
  })
  await backfill.advance()
  expect(sent().flat()).toHaveLength(count)
})

it('对账时撤掉已标不回看的旧引用，即使没有待发段也生效', async () => {
  const a = append('a', [['可见']])
  await backfill.advance()
  await noReview.mark('a', Date.now())
  await backfill.advance()
  expect(await hits(a)).toEqual([])
})

it('接口拒绝 key、还有记忆没算上时，标了不回看的会话照常撤掉引用', async () => {
  const a = append('a', [['可见']])
  await backfill.advance()
  const memories = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  await memories.create(record({ id: 'mem_waiting' }))
  backfill = new VectorBackfill(memories, vectors, { store, noReview, isEnabled: () => enabled })
  fetcher.mockImplementation(async () => new Response(null, { status: 401 }))
  await noReview.mark('a', Date.now())
  await backfill.advance()
  fetcher.mockImplementation(equalEmbeddings)
  expect(await hits(a)).toEqual([])
})

it('前一批在途时下一会话被移出，取不到待发段就当场撤掉该会话的旧引用', async () => {
  const b = append('b', [['已有']])
  await backfill.advance()
  fetcher.mockClear()
  append('a', Array.from({ length: 64 }, (_, i) => ['先发' + i]))
  append('b', [['待发']])
  fetcher.mockImplementationOnce(async () => {
    store.removeSession('b')
    return Response.json({ data: Array.from({ length: 64 }, (_, index) => ({ index, embedding: [1, 0] })) })
  })
  await backfill.advance()
  expect(sent().map(batch => batch.length)).toEqual([64])
  expect(await hits(b)).toEqual([])
})

// 每段 300 token，进全文索引的上限在第 20 段
const HEAD = Array.from({ length: 20 }, (_, i) => String.fromCodePoint(0x4e00 + i).repeat(500))

it('整条消息的段都发，超出全文索引上限的也发', async () => {
  const a = append('a', [[...HEAD, '超限的段', '末段']])
  await backfill.advance()
  expect(sent().flat()).toEqual([...HEAD, '超限的段', '末段'])
  expect(await hits(a)).toHaveLength(1)
})

/** 造出只收了开头的旧库：引用只到上限为止，会话记成已扫完。 */
async function trimToHead({ sessionId, revision }: Session, maxSeq: number, isScanned = true) {
  await vectors.runBackfill(async db => {
    db.removeSegmentSession(gen, sessionId)
    db.appendReferences(gen, sessionId, revision, maxSeq, isScanned, HEAD.map((text, segment) => ({ seq: 0, segment, hash: textHash(text) })))
    db.removeOrphanSegments()
  })
}

it('以前只收了开头的长消息补上后面的段：开头不重发，会话进度不变，补过一次不再写也不再发', async () => {
  const a = append('a', [[...HEAD, '超限的段'], ['后一条']])
  await backfill.advance()
  await trimToHead(a, 1)
  fetcher.mockClear()
  // 换一个进程，补过的记录不带过去
  backfill = new VectorBackfill(new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), vectors, { store, noReview, isEnabled: () => true })
  await backfill.advance()
  expect(sent().flat()).toEqual(['超限的段'])
  await vectors.runBackfill(async db => {
    expect(db.segmentSessions()).toEqual([{ gen, sessionId: 'a', revision: a.revision, maxSeq: 1, scanned: 1 }])
  })
  const appendReferences = vi.spyOn(VectorStore.prototype, 'appendReferences')
  fetcher.mockClear()
  await backfill.advance()
  expect(appendReferences).not.toHaveBeenCalled()
  expect(sent()).toEqual([])
  // 之后来的长消息扫到时整条收，下一拍不当成要补的
  append('a', [[...HEAD, '新消息的末段']])
  await backfill.advance()
  await backfill.advance()
  expect(appendReferences).toHaveBeenCalledTimes(1)
  expect(sent().flat()).toEqual(['新消息的末段'])
})

it('补到一半就到点：下一拍从没补的那条接着来', async () => {
  const a = append('a', [[...HEAD, '第一条的末段'], [...HEAD, '第二条的末段']])
  await trimToHead(a, 1)
  // 每写完一条就到点：每一拍都要往前走，不能回头重写已补好的
  const write = VectorStore.prototype.appendReferences
  const slow = vi.spyOn(VectorStore.prototype, 'appendReferences').mockImplementation(function (this: VectorStore, ...args) {
    write.apply(this, args)
    vi.advanceTimersByTime(4000)
  })
  await backfill.advance()
  await backfill.advance()
  expect(slow.mock.calls.map(([, , , , , refs]) => refs[0]?.seq)).toEqual([0, 1])
  expect(sent()).toEqual([])
  slow.mockRestore()
  await backfill.advance()
  expect(sent().flat()).toEqual([...HEAD, '第一条的末段', '第二条的末段'])
})

it('旧库扫到一半的会话：已扫的长消息补齐，没扫的接着扫', async () => {
  const a = append('a', [[...HEAD, '超限的段'], ['还没扫的']])
  await trimToHead(a, 0, false)
  await backfill.advance()
  expect(sent().flat().sort()).toEqual([...HEAD, '超限的段', '还没扫的'].sort())
})

it('库里收了工具输出：一段都不发，也不建引用', async () => {
  append('a', [['问题']])
  append('a', [[...HEAD, '工具输出的末段']], 'tool')
  await backfill.advance()
  await backfill.advance()
  expect(sent()).toEqual([['问题']])
  await vectors.runBackfill(async db => {
    expect(db.missingSegments(gen, 64)).toEqual([])
    expect(db.embeddedSegments(gen, db.segmentSessions())).toBe(1)
  })
})

it('拆批和维度协商都重新核对收录权限，拒收之后撤权就不再发', async () => {
  append('a', [['甲'], ['乙']])
  fetcher.mockImplementationOnce(async () => {
    await noReview.mark('a', Date.now())
    return new Response(null, { status: 400 })
  })
  await backfill.advance()
  expect(sent()).toEqual([['甲', '乙']])
})

it('四秒到点只写完在途的原话批，下一拍续发缺向量的段', async () => {
  append('a', Array.from({ length: 65 }, (_, i) => ['段' + i]))
  fetcher.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(4000)
    return Response.json({ data: Array.from({ length: 64 }, (_, index) => ({ index, embedding: [1, 0] })) })
  })
  await backfill.advance()
  expect(sent().map(batch => batch.length)).toEqual([64])
  await backfill.advance()
  expect(sent()[1]).toEqual(['段64'])
})

it('读到旧代就绪后另一连接完成换代，旧快照不能触发孤儿清理', async () => {
  append('a', [['沿用的原话']])
  store.completeBuild(gen)
  await backfill.advance()
  fetcher.mockClear()
  const probe = sqliteProbe()
  const library = new DialogueRecordStore({ path: join(root, 'records'), log: { info() {}, warn() {}, error() {} }, loadSqlite: () => probe.module })
  const concurrent = new VectorBackfill(new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), vectors,
    { store: library, noReview, isEnabled: () => true })
  probe.beforeExecute = ({ sql }) => {
    if (!sql.startsWith('SELECT session_id FROM sessions')) return
    probe.beforeExecute = undefined
    gen = prepare(2)
    append('a', [['沿用的原话']])
    store.completeBuild(gen)
  }
  try {
    await concurrent.advance()
    expect(gen).toBe(2)
    await concurrent.advance()
    expect(sent()).toEqual([])
  } finally { library.close() }
})
