import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { QUERY_TIMEOUT_MS } from '../../src/vector/embedding.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { vectorPath } from '../../src/vector/identity.ts'
import { VectorStore } from '../../src/vector/store.ts'
import { canReplaceOpenDatabase } from '../helpers/platform.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { secondConnection } from '../helpers/second-connection.ts'

const source = { enabled: true, baseUrl: 'https://embed.test', model: 'test' }
const mode = { dimensions: 2, sendDimensions: false }
const copies = ['甲', '乙', '丙', '丁'].map(copyKey => ({ copyKey, fingerprint: '当前' }))
const fetcher = vi.fn<typeof fetch>()
let dir: string
let path: string
let layer: VectorLayer
let store: VectorStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-vector-'))
  path = vectorPath(dir, source)
  vi.stubGlobal('fetch', fetcher)
  layer = new VectorLayer(dir, async () => undefined)
  layer.configure(source)
  store = new VectorStore(dir, source)
})

afterEach(() => {
  store.close()
  layer.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  fetcher.mockReset()
  removeTree(dir)
})

function seed(write: (db: DatabaseSync) => void, dimensions = 2) {
  store.setMode({ ...mode, dimensions })
  const db = secondConnection(path)
  try { write(db) } finally { db.close() }
}

function memories() {
  seed(db => {
    const add = db.prepare('INSERT INTO memory_vectors VALUES (?, ?, ?)')
    add.run('甲', '当前', new Float32Array([0, 1]))
    add.run('乙', '当前', new Float32Array([0.6, 0.8]))
    add.run('丙', '旧', new Float32Array([1, 0]))
    add.run('范围外', '当前', new Float32Array([1, 0]))
  })
}

function response(...vectors: number[][]) {
  return Response.json({ data: vectors.map((embedding, index) => ({ index, embedding })) })
}

it('记忆按副本和当前指纹筛选再取前几名，没有向量的副本不参与', async () => {
  memories()
  fetcher.mockResolvedValueOnce(response([1, 0]))
  expect(await layer.search('查询', { memories: copies }, 2)).toEqual({ memories: ['乙', '甲'], messages: [] })
})

it('近邻只在指纹对得上的副本之间计算，列出缺失和过期项，不发请求', async () => {
  memories()
  expect(await layer.neighbors(copies, 1)).toEqual({
    neighbors: new Map([['甲', ['乙']], ['乙', ['甲']]]), missing: ['丙', '丁'],
  })
  expect(fetcher).not.toHaveBeenCalled()
})

it('原话在允许的代、会话和修订内按消息取最高分，和记忆合查只嵌一次查询', async () => {
  memories()
  seed(db => {
    const add = db.prepare('INSERT INTO segment_vectors VALUES (?, ?)')
    add.run('高', new Float32Array([1, 0]))
    add.run('中', new Float32Array([0.8, 0.6]))
    add.run('低', new Float32Array([0, 1]))
    db.exec(`
      INSERT INTO segment_sessions VALUES (1,'a',1,3,1),(2,'a',2,3,1),(2,'b',3,1,1),(2,'c',4,1,1);
      INSERT INTO segment_refs VALUES (1,'a',3,0,'高'),(2,'b',1,0,'高'),(2,'c',1,0,'高'),
        (2,'a',1,0,'低'),(2,'a',2,0,'低'),(2,'a',2,1,'中'),(2,'a',2,2,'中');
    `)
  })
  const dialogue = { gen: 2, sessions: [{ sessionId: 'a', revision: 2 }, { sessionId: 'b', revision: 99 }] }
  fetcher.mockResolvedValueOnce(response([1, 0]))
  expect(await layer.search('查询', { memories: copies, dialogue }, 2)).toEqual({
    memories: ['乙', '甲'], messages: [{ sessionId: 'a', seq: 2, segment: 1 }, { sessionId: 'a', seq: 1, segment: 0 }],
  })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('关开关或换来源只删自己的上一个文件，重启和改等价地址都复用它', async () => {
  expect(readdirSync(dir)).toEqual([])
  memories()
  store.close()
  const other = { ...source, model: '另一个' }
  const second = new VectorStore(dir, other)
  second.setMode(mode)
  second.close()
  const otherPath = vectorPath(dir, other)
  layer.close()
  layer.configure({ ...source, baseUrl: source.baseUrl + '/' })
  expect((await layer.neighbors(copies, 1))?.missing).toEqual(['丙', '丁'])
  expect(fetcher).not.toHaveBeenCalled()
  layer.configure({ ...source, baseUrl: 'https://next.test' })
  expect(existsSync(path)).toBe(false)
  expect(existsSync(otherPath)).toBe(true)
  layer.configure(other)
  layer.configure({ ...other, enabled: false })
  expect(existsSync(otherPath)).toBe(false)
  expect(await layer.search('查询', { memories: copies }, 1)).toBeUndefined()
  expect(fetcher).not.toHaveBeenCalled()
})

it('没设过维度时照用已有的 512 维文件，不重算，查询仍带 512；清空后删掉它，按模型自己的维度重算', async () => {
  const axis = (n: number, at: number) => Array.from({ length: n }, (_, i) => Number(i === at))
  // 出厂就带 512 的版本留下的文件：名字只看地址和模型，meta 里记着带参数的 512 维
  const oldPath = join(dir, 'vectors-3e47caf3.sqlite')
  seed(db => {
    db.prepare('UPDATE meta SET dimensions = 512, send_dimensions = 1').run()
    const add = db.prepare('INSERT INTO memory_vectors VALUES (?, ?, ?)')
    add.run('甲', '当前', new Float32Array(axis(512, 0)))
    add.run('乙', '当前', new Float32Array(axis(512, 1)))
  }, 512)
  store.close()
  const bodies = () => fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)))
  expect(existsSync(oldPath)).toBe(true)
  expect((await layer.neighbors(copies, 1))?.missing).toEqual(['丙', '丁'])
  expect(fetcher).not.toHaveBeenCalled()
  fetcher.mockResolvedValueOnce(response(axis(512, 1)))
  expect((await layer.search('查询', { memories: copies }, 1))?.memories).toEqual(['乙'])
  expect(bodies()).toEqual([{ model: 'test', input: ['查询'], dimensions: 512 }])

  layer.configure({ ...source, dimensions: 0 })
  expect(existsSync(oldPath)).toBe(false)
  fetcher.mockResolvedValueOnce(response([1, 0, 0]))
  await layer.embed([{ kind: 'memory', copyKey: '甲', text: '正文' }])
  expect(bodies()[1]).toEqual({ model: 'test', input: ['正文'] })
  expect(layer.status([], undefined)?.mode).toEqual({ dimensions: 3, sendDimensions: false })
})

it('换维度只删自己的上一个文件，维度没变不删', async () => {
  const pathOf = (dimensions?: number) => vectorPath(dir, { ...source, dimensions })
  fetcher.mockImplementation(async (_, init) => response(Array(JSON.parse(String(init!.body)).dimensions ?? 2).fill(1)))
  let previous: number | undefined
  for (const dimensions of [undefined, 0, 256, 512, undefined]) {
    layer.configure({ ...source, dimensions })
    await layer.embed([{ kind: 'segment', text: '原话' }])
    if (previous !== dimensions) expect(existsSync(pathOf(previous))).toBe(false)
    layer.configure({ ...source, dimensions })
    expect(existsSync(pathOf(dimensions))).toBe(true)
    previous = dimensions
  }
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).dimensions)).toEqual([undefined, undefined, 256, 512, undefined])
})

it.each(['关闭', '换模型再换回', ...(canReplaceOpenDatabase ? ['原路径换文件'] : [])])('%s 后迟到的查询不排名，也不重建旧文件', async action => {
  memories()
  store.close()
  fetcher.mockImplementationOnce(async () => {
    if (action === '关闭') layer.configure({ ...source, enabled: false })
    if (action === '换模型再换回') {
      layer.configure({ ...source, model: '其他' })
      layer.configure(source)
    }
    if (action === '原路径换文件') rmSync(path)
    return response([1, 0])
  })
  expect(await layer.search('查询', { memories: copies }, 1)).toBeUndefined()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(existsSync(path)).toBe(false)
})

it('查询时维度漂移让旧库失效，重新打开仍是新维度', async () => {
  memories()
  fetcher.mockResolvedValueOnce(response([1, 0, 0]))
  expect(await layer.search('查询', { memories: copies }, 1)).toBeUndefined()
  expect((await layer.neighbors(copies, 2))?.missing).toEqual(['甲', '乙', '丙', '丁'])
  expect(store.mode()).toEqual({ dimensions: 3, sendDimensions: false })
})

it('后台写入按实际输入算指纹，拒收按内容记住，内容变了再发，段向量只存哈希和浮点数据', async () => {
  const bad = { kind: 'memory', copyKey: '乙', text: '拒收' } as const
  const first = { kind: 'memory', copyKey: '甲', text: 'ghp_' + 'a'.repeat(30) } as const
  const segment = { kind: 'segment', text: '原话' } as const
  store.setMode(mode)
  fetcher.mockImplementation(async (_, init) => {
    const input = JSON.parse(String(init!.body)).input
    return input.includes('拒收') ? new Response(null, { status: 422 }) : response(...input.map(() => [3, 4]))
  })
  await layer.embed([first, bad, segment])
  await layer.embed([bad])
  await layer.embed([{ ...bad, text: '改了' }])
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).input)).toEqual([
    ['[已隐藏]', '拒收', '原话'], ['[已隐藏]'], ['拒收', '原话'], ['拒收'], ['原话'], ['改了'],
  ])
  const db = secondConnection(path)
  try {
    const sha = (text: string) => createHash('sha256').update(text).digest('hex')
    expect(db.prepare('SELECT copy_key, fingerprint, vec FROM memory_vectors ORDER BY copy_key').all()).toEqual([
      { copy_key: '乙', fingerprint: sha('改了'), vec: new Uint8Array(new Float32Array([0.6, 0.8]).buffer) },
      { copy_key: '甲', fingerprint: sha('[已隐藏]'), vec: new Uint8Array(new Float32Array([0.6, 0.8]).buffer) },
    ])
    expect(db.prepare('SELECT text_hash, length(vec) AS size FROM segment_vectors').all()).toEqual([{ text_hash: sha('原话'), size: 8 }])
    expect(db.prepare('SELECT kind, key, reason FROM skipped').all()).toEqual([{ kind: 'memory', key: sha('拒收'), reason: '422' }])
  } finally { db.close() }
})

it.each(['关闭再开启', '换源', ...(canReplaceOpenDatabase ? ['换文件'] : [])])('%s 后后台迟到的结果不写库', async action => {
  fetcher.mockImplementationOnce(async () => {
    if (action === '关闭再开启') {
      layer.configure({ ...source, enabled: false })
      layer.configure(source)
    } else if (action === '换源') layer.configure({ ...source, model: '其他' })
    else rmSync(path)
    return response([1, 0])
  })
  await layer.embed([{ kind: 'memory', copyKey: '甲', text: '第一条' }])
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(readdirSync(dir).filter(name => name.endsWith('.sqlite'))).toEqual([])
})

it('查询不可用时和零命中区分开，失败状态只记录原因和时间', async () => {
  memories()
  const now = vi.spyOn(Date, 'now').mockReturnValue(123456)
  try {
    fetcher.mockResolvedValueOnce(new Response('正文', { status: 429 }))
    expect(await layer.search('查询', { memories: copies }, 1)).toBeUndefined()
    const db = secondConnection(path)
    try {
      expect(db.prepare('SELECT * FROM status').all()).toEqual([{ reason: JSON.stringify({ kind: 'http', code: 429 }), failed_at: 123456 }])
    } finally { db.close() }
    fetcher.mockResolvedValueOnce(response([1, 0]))
    expect(await layer.search('查询', { memories: copies.slice(2) }, 1)).toEqual({ memories: [], messages: [] })
  } finally { now.mockRestore() }
})

it('关闭发生在取凭据期间时，排队中的正文不外发', async () => {
  layer = new VectorLayer(dir, async () => {
    layer.configure({ ...source, enabled: false })
    return undefined
  })
  layer.configure(source)
  fetcher.mockResolvedValueOnce(response([1, 0]))
  await layer.embed([{ kind: 'segment', text: '原话' }])
  expect(fetcher).not.toHaveBeenCalled()
  expect(existsSync(path)).toBe(false)
})

it.each(['全部准入', '只有一份项目记忆'])('三千份低维向量在%s时也会在近邻计算途中让出，取消后不返回半份排名', async kind => {
  const rows = Array.from({ length: 3000 }, (_, i) => ({ copyKey: String(i), fingerprint: 'f' }))
  const vector = new Float32Array([1, 0])
  store.setMode(mode)
  store.write(rows.map(row => ({ kind: 'memory', copyKey: row.copyKey, key: row.fingerprint })), rows.map(() => vector))
  const caller = new AbortController()
  setImmediate(() => caller.abort())
  // 项目轮中两份全局记忆不能配对，绝大多数计算都花在判准入上。
  const eligible = kind === '全部准入' ? undefined : (left: string, right: string) => left === '0' || right === '0'
  const result = await layer.neighbors(rows, 4, caller.signal, eligible)
  expect(result === undefined).toBe(true)
})

it('近邻计算按乘加次数让出，少量高维副本也能在计算途中取消', async () => {
  const rows = Array.from({ length: 105 }, (_, i) => ({ copyKey: String(i), fingerprint: 'f' }))
  const vector = new Float32Array(2048)
  vector[0] = 1
  seed(db => {
    const insert = db.prepare('INSERT INTO memory_vectors VALUES (?, ?, ?)')
    for (const row of rows) insert.run(row.copyKey, row.fingerprint, vector)
  }, vector.length)
  const caller = new AbortController()
  setImmediate(() => caller.abort())
  expect(await layer.neighbors(rows, 2, caller.signal)).toBeUndefined()
})

it('扫描按乘加次数让出，取向量和扫描共用查询时限，到点丢弃部分排名', async () => {
  const vector = new Float32Array(2048)
  vector[0] = 1
  seed(db => {
    db.prepare('INSERT INTO segment_vectors VALUES (?, ?)').run('内容', vector)
    db.exec(`
      INSERT INTO segment_sessions VALUES (1,'s',1,5000,1);
      WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n < 5000)
      INSERT INTO segment_refs SELECT 1, 's', n, 0, '内容' FROM numbers;
    `)
  }, vector.length)
  const dialogue = { gen: 1, sessions: [{ sessionId: 's', revision: 1 }] }
  const now = vi.spyOn(Date, 'now').mockReturnValue(0)
  try {
    fetcher.mockImplementationOnce(async () => {
      now.mockReturnValue(QUERY_TIMEOUT_MS * 2 / 3)
      setImmediate(() => now.mockReturnValue(QUERY_TIMEOUT_MS))
      return response([...vector])
    })
    expect(await layer.search('查询', { dialogue }, 1)).toBeUndefined()
    expect(layer.status([], undefined)?.failure).toEqual({ kind: 'scan-timeout', at: QUERY_TIMEOUT_MS })
  } finally { now.mockRestore() }
})

it('比对没赶上时限的记录，取到查询向量、写进一批都不清，按时比完一次才清', async () => {
  memories()
  const now = vi.spyOn(Date, 'now').mockReturnValue(0)
  const failure = () => layer.status([], undefined)?.failure
  fetcher.mockImplementation(async () => response([1, 0]))
  const slow = async () => {
    now.mockReturnValue(QUERY_TIMEOUT_MS)
    return { memories: copies }
  }
  try {
    expect(await layer.search('查询', slow, 1)).toBeUndefined()
    expect(failure()).toEqual({ kind: 'scan-timeout', at: QUERY_TIMEOUT_MS })
    await layer.embed([{ kind: 'segment', text: '原话' }])
    expect(failure()?.kind).toBe('scan-timeout')
    const search = await layer.prepareQuery('查询', undefined, QUERY_TIMEOUT_MS * 2)
    expect(failure()?.kind).toBe('scan-timeout')
    expect((await search!({ memories: copies }, 1))?.memories).toEqual(['乙'])
    expect(failure()).toBeUndefined()
  } finally { now.mockRestore() }
})

/** 请求的时限由测试触发。 */
function requestTimer() {
  const timer = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
  return () => { timer.abort(new DOMException('超时', 'TimeoutError')) }
}

it.each(['请求被时限打断', '回包到得太晚'])('取查询向量没赶上时限（%s）：记成检索超时，后台写进一批不清，按时查完一次才清', async cause => {
  memories()
  const now = vi.spyOn(Date, 'now').mockReturnValue(0)
  const failure = () => layer.status([], undefined)?.failure
  const expire = requestTimer()
  fetcher.mockImplementationOnce(async () => {
    now.mockReturnValue(QUERY_TIMEOUT_MS)
    if (cause === '请求被时限打断') expire()
    return response([1, 0])
  })
  try {
    expect(await layer.search('查询', { memories: copies }, 1)).toBeUndefined()
    expect(failure()).toEqual({ kind: 'scan-timeout', at: QUERY_TIMEOUT_MS })
    vi.mocked(AbortSignal.timeout).mockRestore()
    now.mockReturnValue(QUERY_TIMEOUT_MS + 100)
    fetcher.mockImplementation(async () => response([1, 0]))
    await layer.embed([{ kind: 'segment', text: '原话' }])
    expect(failure()?.kind).toBe('scan-timeout')
    expect((await layer.search('查询', { memories: copies }, 1))?.memories).toEqual(['乙'])
    expect(failure()).toBeUndefined()
  } finally { now.mockRestore() }
})

it('后台写入时请求超时，照旧记请求超时，下一批写进去就清掉', async () => {
  memories()
  const failure = () => layer.status([], undefined)?.failure
  const expire = requestTimer()
  fetcher.mockImplementationOnce(async () => { expire(); return response([1, 0]) })
  await layer.embed([{ kind: 'segment', text: '原话' }])
  expect(failure()?.kind).toBe('timeout')
  vi.mocked(AbortSignal.timeout).mockRestore()
  fetcher.mockImplementation(async () => response([1, 0]))
  layer.resume()
  await layer.embed([{ kind: 'segment', text: '原话' }])
  expect(failure()).toBeUndefined()
})

it('取查询向量途中调用方取消，即使时限也过了，也不记检索超时', async () => {
  memories()
  const now = vi.spyOn(Date, 'now').mockReturnValue(0)
  const caller = new AbortController()
  const expire = requestTimer()
  fetcher.mockImplementationOnce(async () => {
    now.mockReturnValue(QUERY_TIMEOUT_MS)
    caller.abort()
    expire()
    return response([1, 0])
  })
  try {
    expect(await layer.search('查询', { memories: copies }, 1, caller.signal)).toBeUndefined()
    expect(layer.status([], undefined)?.failure).toBeUndefined()
  } finally { now.mockRestore() }
})

it('同一次检索一路按时比完、另一路没赶上时限，记录还在', async () => {
  memories()
  const now = vi.spyOn(Date, 'now').mockReturnValue(0)
  fetcher.mockResolvedValueOnce(response([1, 0]))
  try {
    const search = (await layer.prepareQuery('查询', undefined, QUERY_TIMEOUT_MS))!
    let finish!: () => void
    const ready = new Promise<void>(done => { finish = done })
    const late = search(async () => {
      await ready
      return { memories: copies }
    }, 1)
    expect((await search({ memories: copies }, 1))?.memories).toEqual(['乙'])
    now.mockReturnValue(QUERY_TIMEOUT_MS)
    finish()
    expect(await late).toBeUndefined()
    expect(layer.status([], undefined)?.failure?.kind).toBe('scan-timeout')
  } finally { now.mockRestore() }
})

it.each(['调用方取消', '换源', '停用', '换维度'])('比对途中%s，即使时限也过了，也不记没赶上时限', async action => {
  memories()
  const now = vi.spyOn(Date, 'now').mockReturnValue(0)
  const caller = new AbortController()
  fetcher.mockResolvedValueOnce(response([1, 0]))
  try {
    expect(await layer.search('查询', async () => {
      now.mockReturnValue(QUERY_TIMEOUT_MS)
      if (action === '调用方取消') caller.abort()
      if (action === '换源') layer.configure({ ...source, model: '其他' })
      if (action === '停用') layer.configure({ ...source, enabled: false })
      if (action === '换维度') store.setMode({ ...mode, dimensions: 3 })
      return { memories: copies }
    }, 1, caller.signal)).toBeUndefined()
    expect(layer.status([], undefined)?.failure).toBeUndefined()
    expect(existsSync(path)).toBe(action === '调用方取消' || action === '换维度')
  } finally { now.mockRestore() }
})

it.skipIf(!canReplaceOpenDatabase)('文件被移走后才到的失败回包也不能写状态或重建文件', async () => {
  memories()
  store.close()
  fetcher.mockImplementationOnce(async () => {
    rmSync(path)
    return new Response(null, { status: 503 })
  })
  expect(await layer.search('查询', { memories: copies }, 1)).toBeUndefined()
  expect(existsSync(path)).toBe(false)
})

it('暂停期间保留上一次真实请求的失败原因', async () => {
  vi.useFakeTimers()
  memories()
  fetcher.mockImplementation(async () => new Response(null, { status: 503 }))
  for (let i = 0; i < 3; i++) await layer.search('查询', { memories: copies }, 1)
  expect(fetcher).toHaveBeenCalledTimes(2)
  const db = secondConnection(path)
  try {
    expect(db.prepare('SELECT reason FROM status').get()?.reason).toBe(JSON.stringify({ kind: 'http', code: 503 }))
  } finally { db.close() }
})

it.each(['取到查询向量', '写进一批向量'])('请求失败留下记录，%s后清掉', async action => {
  memories()
  const failure = () => layer.status([], undefined)?.failure
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }))
  await layer.search('查询', { memories: copies }, 1)
  expect(failure()).toMatchObject({ kind: 'http', code: 503 })
  fetcher.mockResolvedValueOnce(response([1, 0]))
  if (action === '取到查询向量') await layer.search('查询', { memories: copies }, 1)
  else {
    layer.resume()
    await layer.embed([{ kind: 'segment', text: '原话' }])
  }
  expect(failure()).toBeUndefined()
})

it('没有失败记录时查询不写库，别的连接正在写也照常查', async () => {
  memories()
  const writer = secondConnection(path)
  try {
    writer.exec('BEGIN IMMEDIATE')
    fetcher.mockResolvedValueOnce(response([1, 0]))
    expect((await layer.search('查询', { memories: copies }, 1))?.memories).toEqual(['乙'])
    writer.exec('ROLLBACK')
  } finally { writer.close() }
})

it('更相似的副本排在输入末尾时，检索和双向近邻都只保留前一名', async () => {
  memories()
  seed(db => {
    db.prepare('INSERT INTO memory_vectors VALUES (?, ?, ?)').run('丁', '当前', new Float32Array([1, 0]))
  })
  fetcher.mockResolvedValueOnce(response([1, 0]))
  expect((await layer.search('查询', { memories: copies }, 1))?.memories).toEqual(['丁'])
  expect((await layer.neighbors(copies, 1))?.neighbors).toEqual(new Map([
    ['甲', ['乙']], ['乙', ['甲']], ['丁', ['乙']],
  ]))
})

it('相同的原话段在同一批和以后的批次都复用一份向量', async () => {
  const item = { kind: 'segment', text: '相同的一段' } as const
  fetcher.mockImplementation(async (_, init) => response(...JSON.parse(String(init!.body)).input.map(() => [1, 0])))
  await layer.embed([item, item])
  await layer.embed([item])
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).input)).toEqual([[item.text]])
})
