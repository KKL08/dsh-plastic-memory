import { afterEach, expect, it, vi } from 'vitest'
import { EmbeddingClient, embeddingInput } from '../../src/vector/embedding.ts'

const source = { baseUrl: 'https://embed.test/v1', model: 'test' }
const fetcher = vi.fn<typeof fetch>()
const resolve = vi.fn<() => Promise<string | undefined>>()
const native = { dimensions: 2, sendDimensions: false }

async function collect<T>(batches: AsyncIterable<T>) {
  const results: T[] = []
  for await (const batch of batches) results.push(batch)
  return results
}

function setup(dimensions?: number) {
  vi.stubGlobal('fetch', fetcher)
  resolve.mockResolvedValue(undefined)
  return new EmbeddingClient({ ...source, dimensions }, resolve)
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  fetcher.mockReset()
  resolve.mockReset()
})

function response(...vectors: number[][]) {
  return Response.json({ data: vectors.map((embedding, index) => ({ index, embedding })).reverse() })
}

const bodies = () => fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)))

it('只发模型和遮盖后的文本，拒绝跳转，按序号还原并归一化，每次现取凭据', async () => {
  const client = setup()
  resolve.mockResolvedValueOnce('first').mockResolvedValueOnce(undefined)
  fetcher.mockResolvedValueOnce(response([3, 4], [0, -2])).mockResolvedValueOnce(response([0, 1]))
  const [result] = await collect(client.embed(['甲 ghp_' + 'a'.repeat(30), '乙'].map(embeddingInput), native))
  expect(result.vectors).toEqual([new Float32Array([0.6, 0.8]), new Float32Array([0, -1])])
  await client.query('丙', native)
  expect(bodies()).toEqual([{ model: 'test', input: ['甲 [已隐藏]', '乙'] }, { model: 'test', input: ['丙'] }])
  const [url, init] = fetcher.mock.calls[0]
  expect(url).toBe('https://embed.test/v1/embeddings')
  expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
  expect(new Headers(init!.headers).get('Authorization')).toBe('Bearer first')
  expect(new Headers(fetcher.mock.calls[1][1]!.headers).has('Authorization')).toBe(false)
})

it.each([
  ['重复序号', [0, 0], [1, 0]],
  ['序号越界', [0, 2], [1, 0]],
  ['序号缺失', [0], [1, 0]],
  ['维度不一', [0, 1], [1]],
  ['分量不是数', [0, 1], [null, 1]],
  ['非有限数', [0, 1], [Infinity, 1]],
  ['零向量', [0, 1], [0, 0]],
  ['平方和溢出', [0, 1], [1.7e308, 1.7e308]],
] as const)('%s 让整批作废', async (_, indices, bad) => {
  const client = setup()
  const data = indices.map((index, i) => ({ index, embedding: i ? bad : [1, 0] }))
  fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ data }).replace('[null,1]', bad[0] === Infinity ? '[1e400,1]' : '[null,1]')))
  await expect(collect(client.embed(['甲', '乙'].map(embeddingInput), native))).rejects.toThrow('向量')
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('凭据读取失败时这次用不了，不向接口发匿名请求', async () => {
  const client = setup()
  resolve.mockRejectedValueOnce(new Error('凭据不可读'))
  await expect(client.query('甲', native)).rejects.toThrow('凭据')
  expect(fetcher).not.toHaveBeenCalled()
})

it.each([['没设过', undefined], ['清空过', 0]])('维度%s时首次请求不带维度参数，按模型自己的维度', async (_, dimensions) => {
  const client = setup(dimensions)
  fetcher.mockResolvedValueOnce(response([1, 0]))
  const [batch] = await collect(client.embed(['甲'].map(embeddingInput), undefined))
  expect(batch.mode).toEqual(native)
  expect(bodies()).toEqual([{ model: 'test', input: ['甲'] }])
})

it.each(['支持', '拒绝', '忽略'])('接口%s指定维度时，后续请求沿用实测结果', async behavior => {
  const client = setup(512)
  const supported = behavior === '支持'
  const vector = supported ? Array(512).fill(1) : [0, 1]
  if (behavior === '拒绝') fetcher.mockResolvedValueOnce(new Response(null, { status: 400 }))
  fetcher.mockImplementation(async () => response(vector))
  const { mode, rejectedCode } = await client.testConnection()
  expect(mode).toEqual({ dimensions: vector.length, sendDimensions: supported })
  expect(rejectedCode).toBe(behavior === '拒绝' ? 400 : undefined)
  await client.query('查询', mode)
  expect(bodies().map(b => b.dimensions)).toEqual(behavior === '拒绝' ? [512, undefined, undefined] : [512, supported ? 512 : undefined])
})

it('带维度被拒、本拍没来得及重发：下一拍直接不带维度', async () => {
  const client = setup(512)
  fetcher.mockResolvedValueOnce(new Response(null, { status: 400 })).mockResolvedValue(response([1, 0]))
  let allowed = 1
  const canSend = async () => allowed-- > 0
  await expect(collect(client.embed(['甲'].map(embeddingInput), undefined, undefined, canSend))).rejects.toThrow('本轮回填暂停')
  const [batch] = await collect(client.embed(['甲'].map(embeddingInput), undefined, undefined, async () => true))
  expect(batch.mode).toEqual(native)
  expect(bodies().map(b => b.dimensions)).toEqual([512, undefined])
})

/** 单批最多十条、内容带「坏」就拒收，支持指定维度的接口；不带参数时给两维。 */
function limitedEndpoint() {
  fetcher.mockImplementation(async (_, init) => {
    const { input, dimensions = 2 } = JSON.parse(String(init!.body)) as { input: string[]; dimensions?: number }
    if (input.length > 10 || input.includes('坏')) return new Response(null, { status: 400 })
    return response(...input.map(() => Array(dimensions).fill(1)))
  })
}

it.each([['都收', '甲'], ['混进一条被拒的内容', '坏']])('单批上限低于一批条数的接口，%s时仍按要求的维度算', async (_, first) => {
  const client = setup(512)
  limitedEndpoint()
  const batches = await collect(client.embed([first, ...Array(63).fill('乙')].map(embeddingInput), undefined))
  expect(batches.filter(b => b.skipped !== undefined)).toEqual(first === '坏' ? [{ offset: 0, skipped: 400 }] : [])
  const written = batches.filter(b => b.mode !== undefined)
  expect(new Set(written.map(b => JSON.stringify(b.mode)))).toEqual(new Set([JSON.stringify({ dimensions: 512, sendDimensions: true })]))
  expect(written.reduce((n, b) => n + b.vectors!.length, 0)).toBe(first === '坏' ? 63 : 64)
})

it('单批上限低于一批条数、也不支持指定维度的接口，按模型自己的维度算，定下后不再带', async () => {
  const client = setup(512)
  fetcher.mockImplementation(async (_, init) => {
    const { input, dimensions } = JSON.parse(String(init!.body))
    return dimensions || input.length > 10 ? new Response(null, { status: 400 }) : response(...input.map(() => [1, 0]))
  })
  const batches = await collect(client.embed(Array(20).fill('乙').map(embeddingInput), undefined))
  expect(batches.map(b => [b.vectors?.length, b.mode])).toEqual(Array(2).fill([10, native]))
  expect(bodies().map(b => [b.input.length, b.dimensions])).toEqual([[20, 512], [20, undefined], [10, 512], [10, undefined], [10, undefined]])
})

it('不带维度的重发被本拍预算挡下，下一拍补发又被拒：恢复先带维度再拆批', async () => {
  const client = setup(512)
  limitedEndpoint()
  const texts = Array(20).fill('乙').map(embeddingInput)
  let allowed = 1
  await expect(collect(client.embed(texts, undefined, undefined, async () => allowed-- > 0))).rejects.toThrow('本轮回填暂停')
  const batches = await collect(client.embed(texts, undefined, undefined, async () => true))
  expect(batches.map(b => [b.vectors?.length, b.mode])).toEqual(Array(2).fill([10, { dimensions: 512, sendDimensions: true }]))
  expect(bodies().map(b => [b.input.length, b.dimensions])).toEqual([[20, 512], [20, undefined], [10, 512], [10, 512]])
})

it('首次后台请求直接协商维度，成功的向量留给这批使用', async () => {
  const client = setup(512)
  fetcher.mockResolvedValueOnce(response([1, 0]))
  const [batch] = await collect(client.embed(['甲'].map(embeddingInput), undefined))
  expect(batch.mode).toEqual(native)
  expect(batch.vectors).toEqual([new Float32Array([1, 0])])
  expect(bodies()).toEqual([{ model: 'test', input: ['甲'], dimensions: 512 }])
})

it('先遮盖再按码点截取开头，每批最多六十四条且合计不超过两万 token', async () => {
  const client = setup()
  const long = '甲'.repeat(4000)
  fetcher.mockImplementation(async (_, init) => response(...JSON.parse(String(init!.body)).input.map(() => [1, 0])))
  await collect(client.embed(Array(65).fill('短句').map(embeddingInput), native))
  await collect(client.embed(Array(11).fill(long).map(embeddingInput), native))
  await client.query('甲'.repeat(3320) + ' ghp_' + 'x'.repeat(40), native)
  expect(bodies().map(b => b.input.length)).toEqual([64, 1, 10, 1, 1])
  expect(bodies()[2].input[0]).toBe('甲'.repeat(3333))
  expect(bodies()[4].input[0]).toBe('甲'.repeat(3320) + ' [已隐藏]')
})

it.each([400, 413, 422])('接口回 %i 时减半，单条仍被拒才跳过，其他输入照常处理', async status => {
  const client = setup()
  fetcher.mockImplementation(async (_, init) => {
    const input: string[] = JSON.parse(String(init!.body)).input
    return input.includes('坏') ? new Response(null, { status }) : response(...input.map(() => [1, 0]))
  })
  const batches = await collect(client.embed(['甲', '坏', '乙', '丙'].map(embeddingInput), native))
  expect(bodies().map(b => b.input)).toEqual([['甲', '坏', '乙', '丙'], ['甲', '坏'], ['甲'], ['坏'], ['乙', '丙']])
  expect(batches.map(b => [b.offset, b.vectors?.length, b.skipped])).toEqual([[0, 1, undefined], [1, undefined, status], [2, 2, undefined]])
})

it.each([0, 401, 403, 429, 503])('连不上或服务异常（%i）时不拆不跳，下次仍发整批', async status => {
  const client = setup(512)
  if (status) fetcher.mockResolvedValueOnce(new Response(null, { status }))
  else fetcher.mockRejectedValueOnce(new TypeError('离线'))
  fetcher.mockResolvedValueOnce(response([1, 0], [0, 1]))
  const run = () => collect(client.embed(['甲', '乙'].map(embeddingInput), undefined))
  await expect(run()).rejects.toThrow()
  expect(fetcher).toHaveBeenCalledTimes(1)
  client.resume()
  expect((await run())[0].vectors).toHaveLength(2)
  expect(bodies()).toEqual(Array(2).fill({ input: ['甲', '乙'], model: 'test', dimensions: 512 }))
})

function timeouts() {
  vi.useFakeTimers()
  const deadlines: AbortController[] = []
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController()
    deadlines.push(controller)
    return controller.signal
  })
  fetcher.mockImplementation(async (_, init) => {
    deadlines.at(-1)!.abort(new DOMException('超时', 'TimeoutError'))
    init!.signal!.throwIfAborted()
    throw new Error('未传入超时信号')
  })
  return timeout
}

it('查询时限为一千二百毫秒，超时不重试，调用方可提前取消', async () => {
  const client = setup()
  const timeout = timeouts()
  await expect(client.query('甲', native)).rejects.toThrow('超时')
  expect(timeout.mock.calls).toEqual([[1200]])
  expect(fetcher).toHaveBeenCalledTimes(1)
  const caller = new AbortController()
  fetcher.mockImplementationOnce(async (_, init) => {
    caller.abort()
    init!.signal!.throwIfAborted()
    return response([1, 0])
  })
  await expect(client.query('乙', native, caller.signal)).rejects.toThrow()
})

it('后台请求三十秒超时只减半，单条超时留给下一拍', async () => {
  const client = setup()
  const timeout = timeouts()
  await expect(collect(client.embed(['甲', '乙'].map(embeddingInput), native))).rejects.toThrow('超时')
  expect(timeout.mock.calls).toEqual([[30_000], [30_000]])
  expect(bodies().map(b => b.input)).toEqual([['甲', '乙'], ['甲']])
  client.resume()
  fetcher.mockResolvedValueOnce(response([1, 0]))
  expect((await collect(client.embed(['甲'].map(embeddingInput), native)))[0].vectors).toHaveLength(1)
})

it('连续两次查询失败暂停一分钟，后台同停，到点只放一个试探，成功后恢复', async () => {
  vi.useFakeTimers()
  const client = setup()
  fetcher.mockImplementation(async () => new Response(null, { status: 503 }))
  const query = () => client.query('甲', native)
  const background = () => collect(client.embed(['乙'].map(embeddingInput), native))
  await expect(query()).rejects.toThrow()
  await expect(query()).rejects.toThrow()
  vi.advanceTimersByTime(59_999)
  await expect(query()).rejects.toThrow('暂停')
  await expect(background()).rejects.toThrow('暂停')
  expect(fetcher).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(1)
  await expect(query()).rejects.toThrow('503')
  await expect(query()).rejects.toThrow('暂停')
  vi.advanceTimersByTime(60_000)
  fetcher.mockImplementation(async () => response([1, 0]))
  const probe = query()
  await expect(query()).rejects.toThrow('暂停')
  await probe
  await background()
  expect(fetcher).toHaveBeenCalledTimes(5)
})

it('后台只允许一批在途', async () => {
  const client = setup()
  fetcher.mockImplementation(async () => response([1, 0]))
  const send = () => collect(client.embed(['甲'].map(embeddingInput), native))
  const first = send()
  await expect(send()).rejects.toThrow()
  await first
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('取凭据一直未完成时查询也按时退出，迟到的凭据不会触发请求', async () => {
  const client = setup()
  const timeout = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  let release!: () => void
  resolve.mockImplementationOnce(() => new Promise<undefined>(done => { release = () => done(undefined) }))
  const query = client.query('甲', native)
  timeout.abort(new DOMException('超时', 'TimeoutError'))
  const result = await Promise.race([query.catch(() => '已退出'), new Promise(done => setImmediate(() => done('还在等')))])
  release()
  expect(result).toBe('已退出')
  expect(fetcher).not.toHaveBeenCalled()
})

it('凭据无法写进请求头时，失败原因不带凭据原值', async () => {
  const client = setup()
  resolve.mockResolvedValue('第一行\n第二行')
  fetcher.mockImplementation(async (url, init) => {
    new Request(url, init)
    return response([1, 0])
  })
  await expect(client.query('甲', native)).rejects.toThrow(/^无法连接嵌入接口$/)
})

it('较早发出的查询迟到成功，不能取消连续失败刚触发的暂停', async () => {
  vi.useFakeTimers()
  const client = setup()
  let finish!: (response: Response) => void
  fetcher.mockImplementationOnce(() => new Promise<Response>(done => { finish = done }))
  fetcher.mockImplementation(async () => new Response(null, { status: 503 }))
  const query = () => client.query('甲', native)
  const early = query()
  await expect(query()).rejects.toThrow('503')
  await expect(query()).rejects.toThrow('503')
  finish(response([1, 0]))
  await early
  await expect(query()).rejects.toThrow('暂停')
  expect(fetcher).toHaveBeenCalledTimes(3)
})

