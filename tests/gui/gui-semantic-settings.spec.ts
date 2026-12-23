import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryCommandResultSchema } from '../../src/gui/contract.ts'
import type { SemanticFailure } from '../../src/gui/contract.ts'
import { createSemanticSettings, type SemanticSettings, type SemanticSettingsDeps } from '../../src/gui/semantic-settings.ts'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import { MemoryStore } from '../../src/store.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { VectorBackfill } from '../../src/vector/backfill.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { vectorPath, type VectorSource } from '../../src/vector/identity.ts'
import { env, ok, root } from '../helpers/gui-command-env.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { equalEmbeddings, useVectorClock } from '../helpers/vector.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { secondConnection } from '../helpers/second-connection.ts'
import { canDenyAccess, canDenyFileWrite } from '../helpers/platform.ts'

// 设置页语义检索的服务端：测试连接、检测本机 Ollama、状态和规模估算。网络是进程边界，用假的全局 fetch；向量库、对话库用临时目录里的真库。

const fetcher = vi.fn<typeof fetch>()
const quiet = { info() {}, warn() {}, error() {} }
let dir: string
let vectors: VectorLayer
let key: string | undefined
let saved: string
const opened: DialogueRecordStore[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-semantic-settings-'))
  vi.stubGlobal('fetch', fetcher)
  key = 'sk-test'
  saved = ''
  vectors = new VectorLayer(dir, async () => key)
})

afterEach(() => {
  vectors.close()
  for (const store of opened.splice(0)) store.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  fetcher.mockReset()
  removeTree(dir)
})

function setup(patch: Partial<SemanticSettingsDeps> = {}) {
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  const dialogue = new DialogueRecordStore({ path: join(dir, 'dialogue-records.sqlite'), log: quiet })
  opened.push(dialogue)
  const noReview = new NoReviewList(dir)
  let isDialogueOn = true
  const settings = createSemanticSettings({
    vectors, store,
    dialogue: { store: dialogue, noReview, isEnabled: () => isDialogueOn },
    savedBaseUrl: () => saved,
    resolveKey: async () => key,
    now: () => 1_000,
    ...patch,
  })
  return { settings, store, dialogue, noReview, setDialogue: (on: boolean) => { isDialogueOn = on } }
}

const vector = (n: number) => Array.from({ length: n }, (_, i) => (i === 0 ? 1 : 0))
const embedded = (dimensions: number) => Response.json({ data: [{ index: 0, embedding: vector(dimensions) }] })
const authOf = (call: number) => new Headers(fetcher.mock.calls[call]![1]!.headers).get('Authorization')

const source = { enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' }

async function expectRecorded(settings: SemanticSettings, failure: SemanticFailure, from: VectorSource = source) {
  const db = secondConnection(vectorPath(dir, from))
  try {
    const reason = String(db.prepare('SELECT reason FROM status').get()!.reason)
    expect(reason).not.toContain('接口内部细节')
    expect(JSON.parse(reason)).toStrictEqual(failure)
  } finally { db.close() }
  expect((await settings.state())!.failure).toStrictEqual({ ...failure, at: expect.any(Number) })
}

describe('测试连接', () => {
  it('没填维度时报模型自己的维度；只发一句固定的测试文本，不带维度参数，请求拒绝跳转', async () => {
    fetcher.mockResolvedValueOnce(embedded(1536))
    const { settings } = setup()
    expect(await settings.test('https://embed.test/v1/', 'emb')).toStrictEqual({ status: 'ok', dimensions: 1536 })
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe('https://embed.test/v1/embeddings')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    expect(JSON.parse(String(init!.body))).toEqual({ model: 'emb', input: ['测试连接'] })
  })

  it.each([
    ['按填的给', () => fetcher.mockResolvedValueOnce(embedded(256)), { dimensions: 256 }, [256]],
    ['不接受这个维度时报模型自己的维度和被拒的状态码', () => fetcher.mockResolvedValueOnce(new Response('', { status: 422 })).mockResolvedValueOnce(embedded(3)),
      { dimensions: 3, rejectedCode: 422 }, [256, undefined]],
    ['忽略参数时只报实际的维度', () => fetcher.mockResolvedValueOnce(embedded(3)), { dimensions: 3 }, [256]],
  ] as const)('填了维度，接口%s', async (_, arrange, result, sent) => {
    arrange()
    const { settings } = setup()
    expect(await settings.test('https://embed.test/v1', 'emb', undefined, 256)).toStrictEqual({ status: 'ok', ...result })
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).dimensions)).toEqual(sent)
  })

  it.each([
    ['连不上', () => fetcher.mockRejectedValueOnce(new TypeError('fetch failed')), { kind: 'unreachable' }],
    ['401 是 key 不对', () => fetcher.mockResolvedValueOnce(new Response('', { status: 401 })), { kind: 'auth', code: 401 }],
    ['403 也是 key 不对', () => fetcher.mockResolvedValueOnce(new Response('', { status: 403 })), { kind: 'auth', code: 403 }],
    ['404 是没有这个模型', () => fetcher.mockResolvedValueOnce(new Response('', { status: 404 })), { kind: 'model', code: 404 }],
    ['别的状态码原样给出', () => fetcher.mockResolvedValueOnce(new Response('', { status: 503 })), { kind: 'http', code: 503 }],
    ['回包不是 JSON', () => fetcher.mockResolvedValueOnce(new Response('<html>')), { kind: 'invalid-response' }],
    ['回的不是向量', () => fetcher.mockResolvedValueOnce(Response.json({ data: [] })), { kind: 'invalid-response' }],
  ] as const)('%s', async (_, arrange, failure) => {
    arrange()
    const { settings } = setup()
    expect(await settings.test('https://embed.test/v1', 'emb')).toEqual({ status: 'failed', failure })
    arrange()
    vectors.configure(source)
    await vectors.embed([{ kind: 'segment', text: '甲' }])
    await expectRecorded(settings, failure)
  })

  it.each([
    [400, { code: 'model_not_found', message: '接口内部细节' }, 'model'],
    [400, { message: "The model 'emb' does not exist" }, 'model'],
    [422, 'model "emb" not found', 'model'],
    [400, '模型不存在', 'model'],
    [400, '指定的模型 emb 不存在', 'model'],
    [400, 'model dimension not found', 'http'],
    [400, '模型参数不存在', 'http'],
    [400, { message: 'input too long', input: 'model not found' }, 'http'],
    [400, { message: 'model emb not found' }, 'model'],
    [400, 'model does not support dimensions', 'http'],
    [400, 'input too long', 'http'],
  ] as const)('退回原生维度后按最终响应归类，%i %j 显示为 %s', async (code, error, kind) => {
    const { settings } = setup()
    fetcher.mockResolvedValueOnce(new Response('model not found', { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error }, { status: code }))
    expect(await settings.test('https://embed.test/v1', 'emb', undefined, 512)).toEqual({ status: 'failed', failure: { kind, code } })
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).dimensions)).toEqual([512, undefined])
  })

  it('错误消息里的中文转义按解码后的提示识别', async () => {
    const { settings } = setup()
    fetcher.mockImplementation(async () => new Response('{"error":{"message":"\\u6a21\\u578b\\u4e0d\\u5b58\\u5728"}}', { status: 400 }))
    expect(await settings.test('https://embed.test/v1', 'emb')).toEqual({ status: 'failed', failure: { kind: 'model', code: 400 } })
  })

  it('带维度被拒后直接退回原生维度，首个回包的正文不影响结果', async () => {
    const { settings } = setup()
    const body = new ReadableStream({ start(controller) { controller.error(new Error('首个回包未读完')) } })
    fetcher.mockResolvedValueOnce(new Response(body, { status: 400 })).mockResolvedValueOnce(embedded(2))
    expect(await settings.test('https://embed.test/v1', 'emb', undefined, 512)).toEqual({ status: 'ok', dimensions: 2, rejectedCode: 400 })
  })

  it('模型不存在时保留状态码，后台不拆批、不跳过内容，失败记录里没有回包原文', async () => {
    const { settings } = setup()
    vectors.configure({ ...source, dimensions: 512 })
    fetcher.mockImplementation(async () => new Response('model not found: 接口内部细节', { status: 400 }))
    await vectors.embed([{ kind: 'segment', text: '甲' }, { kind: 'segment', text: '乙' }])
    expect(await settings.state()).toMatchObject({ failure: { kind: 'model', code: 400 }, skipped: 0 })
    expect(fetcher).toHaveBeenCalledTimes(2)
    await expectRecorded(settings, { kind: 'model', code: 400 }, { ...source, dimensions: 512 })
  })

  it('三十秒没有回应报超时', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new DOMException('超时', 'TimeoutError')))
    fetcher.mockImplementation(async (_, init) => { init!.signal!.throwIfAborted(); throw new Error('未传入超时信号') })
    const { settings } = setup()
    expect(await settings.test('https://embed.test/v1', 'emb')).toEqual({ status: 'failed', failure: { kind: 'timeout' } })
    vectors.configure(source)
    await vectors.embed([{ kind: 'segment', text: '甲' }])
    await expectRecorded(settings, { kind: 'timeout' })
  })

  it('宿主凭据库读不出：报凭据读不出，不发请求', async () => {
    const resolveKey = async () => { throw new Error('权限过宽') }
    vectors = new VectorLayer(dir, resolveKey)
    const { settings } = setup({ resolveKey })
    expect(await settings.test('https://embed.test/v1', 'emb')).toEqual({ status: 'failed', failure: { kind: 'credential' } })
    vectors.configure(source)
    await vectors.embed([{ kind: 'segment', text: '甲' }])
    await expectRecorded(settings, { kind: 'credential' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('地址不合要求：不发请求', async () => {
    const { settings } = setup()
    for (const url of ['', 'ftp://embed.test', 'https://u:p@embed.test', 'https://embed.test/v1?x=1', 'https://embed.test/#']) {
      expect(await settings.test(url, 'emb')).toEqual({ status: 'failed', failure: { kind: 'invalid-url' } })
    }
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('key 只发给存它时的地址：已保存的地址为空或相同时带上，地址改了就不带', async () => {
    fetcher.mockImplementation(async () => embedded(2))
    const { settings } = setup()
    await settings.test('https://embed.test/v1', 'emb')
    saved = ' https://embed.test/v1 '
    await settings.test('https://embed.test/v1', 'emb')
    saved = 'https://old.test/v1'
    await settings.test('https://embed.test/v1', 'emb')
    expect([authOf(0), authOf(1), authOf(2)]).toEqual(['Bearer sk-test', 'Bearer sk-test', null])
  })

  it('带了设置页还没保存的 key：用它，不管地址和已保存的是否相同，也不读已存的', async () => {
    fetcher.mockImplementation(async () => embedded(2))
    let reads = 0
    saved = 'https://old.test/v1'
    const { settings } = setup({ resolveKey: async () => { reads++; return key } })
    await settings.test('https://embed.test/v1', 'emb', 'sk-draft')
    expect(authOf(0)).toBe('Bearer sk-draft')
    expect(reads).toBe(0)
  })

  it('没存 key 时不带认证头；本机地址不写路径时补 /v1', async () => {
    key = undefined
    fetcher.mockResolvedValueOnce(embedded(2))
    const { settings } = setup()
    await settings.test('http://127.0.0.1:11434', 'bge-m3:latest')
    expect(fetcher.mock.calls[0]![0]).toBe('http://127.0.0.1:11434/v1/embeddings')
    expect(authOf(0)).toBeNull()
  })

  it('不建向量库文件', async () => {
    fetcher.mockResolvedValueOnce(embedded(2))
    const { settings } = setup()
    await settings.test('https://embed.test/v1', 'emb')
    expect(readdirSync(dir).filter(name => name.startsWith('vectors-'))).toEqual([])
  })
})

describe('检测本机 Ollama', () => {
  it('列出已装的模型，挑出 bge-m3 和 qwen3-embedding 作建议；不带认证头、拒绝跳转', async () => {
    fetcher.mockResolvedValueOnce(Response.json({ models: [
      { name: 'llama3:8b' }, { name: 'bge-m3:latest' }, { name: 'qwen3-embedding:0.6b' }, { name: 'nomic-embed-text:latest' }, { name: 'dengcao/Qwen3-Embedding-8B:Q4_K_M' },
    ] }))
    const { settings } = setup()
    expect(await settings.detectOllama()).toEqual({
      found: true,
      models: ['llama3:8b', 'bge-m3:latest', 'qwen3-embedding:0.6b', 'nomic-embed-text:latest', 'dengcao/Qwen3-Embedding-8B:Q4_K_M'],
      suggested: ['bge-m3:latest', 'qwen3-embedding:0.6b', 'dengcao/Qwen3-Embedding-8B:Q4_K_M'],
    })
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:11434/api/tags')
    expect(init!.signal).toBeUndefined()
    expect(init).toMatchObject({ redirect: 'error' })
    expect(new Headers(init!.headers).has('Authorization')).toBe(false)
  })

  it.each([
    ['连不上', () => fetcher.mockRejectedValueOnce(new TypeError('fetch failed'))],
    ['回了错误状态', () => fetcher.mockResolvedValueOnce(new Response('', { status: 500 }))],
    ['回的不是模型列表', () => fetcher.mockResolvedValueOnce(Response.json({ hello: 1 }))],
    ['回的不是 JSON', () => fetcher.mockResolvedValueOnce(new Response('<html>'))],
  ] as const)('%s：没检测到', async (_, arrange) => {
    arrange()
    const { settings } = setup()
    expect(await settings.detectOllama()).toEqual({ found: false })
  })
})

const V1 = { segmentRule: 1, tokenizer: 1, intake: 1 }

/** 收一个会话：每条消息一段文字，交回这一代的代号。 */
function addSession(store: DialogueRecordStore, sessionId: string, messages: Array<{ speaker: string; texts: string[] }>) {
  const state = store.prepare(V1, '', '/sessions')
  if (state.status === 'none') throw new Error('准备之后应当有库')
  const gen = state.write.gen
  const started = store.startSession(gen, sessionId, { cwd: '/w/app', isSubagent: false })!
  const segments = messages.flatMap((m, seq) => m.texts.map((text, segment) => ({ turnSeq: 0, seq, segment, at: 1, speaker: m.speaker, text })))
  store.commitBatch({
    gen, sessionId, revision: started.revision, dictionary: '', fromWatermark: started.watermark, watermark: messages.length,
    segments, index: messages.map((m, seq) => ({ seq, w: m.texts[0]!, b: m.texts[0]!, c: '' })), turns: [{ turnSeq: 0, at: 1 }],
  })
  store.dequeue(gen, sessionId)
  return gen
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

describe('估算记忆规模', () => {
  async function prepare() {
    const e = env({ semantic: store => setup({ store }).settings })
    await e.store.create(record({ id: 'm1', name: '发布', summary: '核对', content: '清单' }))
    return e
  }

  async function expectFailed(e: ReturnType<typeof env>) {
    const reply = await e.command.handler({ rawInput: ' semantic-state', agent: {} })
    expect(reply.kind).toBe('error')
    const result = JSON.parse(reply.text!)
    // 契约解析会滤掉失败回包的额外字段，直接核对原始回包。
    expect(result).not.toHaveProperty('semanticState')
    expect(memoryCommandResultSchema.parse(result)).toMatchObject({ ok: false, cmd: 'semantic-state', code: 'failed' })
  }

  it('列出的记忆文件是断链时回失败，不报部分条数', async () => {
    const e = await prepare()
    symlinkSync('gone.md', join(root, GLOBAL_DIR, 'broken.md'))
    await expectFailed(e)
  })

  it('全局目录读不了时回失败', async () => {
    const e = env({ semantic: store => setup({ store }).settings })
    symlinkSync('gone', join(root, GLOBAL_DIR))
    await expectFailed(e)
  })

  it('项目目录缺标记时回失败', async () => {
    const e = await prepare()
    mkdirSync(join(root, 'project'))
    await expectFailed(e)
  })

  it.skipIf(!canDenyAccess)('有效记忆文件读不了时回失败，恢复可读后计入条数和 token', async () => {
    const e = await prepare()
    const [{ filePath }] = (await e.store.readRaw(undefined)).records
    chmodSync(filePath, 0o000)
    await expectFailed(e)
    chmodSync(filePath, 0o600)
    expect(ok(await e.run({ cmd: 'semantic-state' })).semanticState).toMatchObject({ memories: { total: 1 }, tokens: 5 })
  })

  it('只有解析失败的文件需要隔离时，照常估算其余记忆', async () => {
    const e = await prepare()
    writeFileSync(join(root, GLOBAL_DIR, 'bad.md'), '没有 frontmatter')
    expect(ok(await e.run({ cmd: 'semantic-state' })).semanticState).toMatchObject({ memories: { total: 1 }, tokens: 5 })
  })
})

describe('状态和规模', () => {
  it('报出文件实际的维度和请求带没带维度参数；关着、还没算过第一批时没有这一项', async () => {
    const { settings } = setup()
    const embed = async (dimensions: number, native: number) => {
      vectors.configure({ ...source, dimensions })
      expect(await settings.state()).not.toHaveProperty('vector')
      fetcher.mockResolvedValueOnce(embedded(native))
      await vectors.embed([{ kind: 'segment', text: '甲' }])
      return (await settings.state())!.vector
    }
    expect(await settings.state()).not.toHaveProperty('vector')
    expect(await embed(256, 256)).toEqual({ dimensions: 256, isRequested: true })
    expect(await embed(512, 3)).toEqual({ dimensions: 3, isRequested: false })
    expect(await embed(0, 3)).toEqual({ dimensions: 3, isRequested: false })
    vectors.configure({ ...source, enabled: false })
    expect(await settings.state()).not.toHaveProperty('vector')
  })

  it('上次失败只存了中文说明时显示原因不明，保留失败时间', async () => {
    const { settings } = setup()
    vectors.configure(source)
    await settings.state()
    const db = secondConnection(vectorPath(dir, source))
    try {
      db.prepare('INSERT INTO status VALUES (?, ?)').run('嵌入请求失败（401）', 123456)
    } finally { db.close() }
    expect((await settings.state())!.failure).toStrictEqual({ kind: 'other', at: 123456 })
  })

  it('记忆已算的指纹与回填实际落盘一致，遮盖和截断后的内容没变就仍算已完成', async () => {
    useVectorClock(1000)
    const { settings, store, dialogue, noReview } = setup()
    vectors.configure({ enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' })
    const r = record({ id: 'm1', name: '核对', summary: '摘要', content: FAKE_SECRET.github + ' ' + '长'.repeat(4000) })
    await store.create(r)
    fetcher.mockImplementation(equalEmbeddings)
    await new VectorBackfill(store, vectors, { store: dialogue, noReview, isEnabled: () => false }).advance()
    expect((await settings.state())!.memories).toEqual({ embedded: 1, total: 1 })
    await store.update(r, () => ({ ...r, content: r.content + '截断外' }))
    expect((await settings.state())!.memories).toEqual({ embedded: 1, total: 1 })
    await store.update(r, current => ({ ...current, summary: '改过的摘要' }))
    expect((await settings.state())!.memories).toEqual({ embedded: 0, total: 1 })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('开关关着：照样数出记忆条数、原话段数和估算 token，不建向量库、不发请求', async () => {
    const { settings, store, dialogue } = setup()
    await store.create(record({ id: 'm1', name: '发布', summary: '核对', content: '清单' }))
    await store.create(record({ id: 'm2', status: 'deleted' }))
    addSession(dialogue, 's1', [{ speaker: 'user', texts: ['甲乙'] }, { speaker: 'assistant', texts: ['丙'] }, { speaker: 'tool', texts: ['工具结果'] }])
    expect(await settings.state()).toEqual({
      // 记忆「发布\n核对\n清单」6 个汉字和 2 个换行（0.6 × 6 + 0.3 × 2 = 4.2，进位 5）；原话两段各进位 2 和 1
      memories: { embedded: 0, total: 1 }, segments: { embedded: 0, total: 2 }, tokens: 5 + 2 + 1, skipped: 0, isPaused: false,
    })
    expect(readdirSync(dir).filter(name => name.startsWith('vectors-'))).toEqual([])
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('原话收录关着：segments 为 null，不读对话库', async () => {
    const { settings, dialogue, setDialogue } = setup()
    addSession(dialogue, 's1', [{ speaker: 'user', texts: ['甲'] }])
    setDialogue(false)
    const spy = vi.spyOn(dialogue, 'state')
    expect((await settings.state())!.segments).toBeNull()
    expect(spy).not.toHaveBeenCalled()
  })

  it('估算按草稿决定是否计入保留的原话，打开设置时的进度仍按已存配置', async () => {
    const { settings, dialogue, setDialogue } = setup()
    addSession(dialogue, 's1', [{ speaker: 'user', texts: ['甲乙'] }])
    setDialogue(false)
    expect(await settings.state(true)).toMatchObject({ segments: { embedded: 0, total: 1 }, tokens: 2 })
    expect((await settings.state())!.segments).toBeNull()
    setDialogue(true)
    expect(await settings.state(false)).toMatchObject({ segments: null, tokens: 0 })
    expect((await settings.state())!.segments).toEqual({ embedded: 0, total: 1 })
  })

  it('不回看的会话、被移出的会话不算；对话库没建时原话为 0', async () => {
    const { settings, dialogue, noReview } = setup()
    expect((await settings.state())!.segments).toEqual({ embedded: 0, total: 0 })
    addSession(dialogue, 's1', [{ speaker: 'user', texts: ['甲'] }])
    addSession(dialogue, 's2', [{ speaker: 'user', texts: ['乙'] }])
    addSession(dialogue, 's3', [{ speaker: 'user', texts: ['丙'] }])
    await noReview.mark('s2', 1000)
    dialogue.removeSession('s3')
    expect((await settings.state())!.segments).toEqual({ embedded: 0, total: 1 })
  })

  it('一条消息只算进了全文索引的那些段', async () => {
    const { settings, dialogue } = setup()
    // 每段 300 个汉字约 180 token：一条消息进索引的累计上限 6000 token，第 34 段起不算
    const long = Array.from({ length: 40 }, () => '汉'.repeat(300))
    addSession(dialogue, 's1', [{ speaker: 'user', texts: long }])
    expect((await settings.state())!.segments).toEqual({ embedded: 0, total: 33 })
  })

  it('消息分页后仍按进索引的段估算，跨页不漏末条也不多算工具段', async () => {
    const { settings, dialogue } = setup()
    const messages = Array.from({ length: 130 }, () => ({ speaker: 'user', texts: ['一', '二'] }))
    addSession(dialogue, 'a', [...messages, { speaker: 'tool', texts: ['略'] }])
    addSession(dialogue, 'b', [{ speaker: 'assistant', texts: ['末条'] }])
    expect(await settings.state()).toMatchObject({ segments: { embedded: 0, total: 261 }, tokens: 262 })
  })

  it('原话进度按当前会话和修订计段，同文共用向量，待补段和跳过分开数', async () => {
    useVectorClock(1000)
    const { settings, store, dialogue, noReview } = setup()
    vectors.configure({ enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' })
    const backfill = new VectorBackfill(store, vectors, { store: dialogue, noReview, isEnabled: () => true })
    addSession(dialogue, 'a', [{ speaker: 'user', texts: ['共用', '待跳过'] }])
    addSession(dialogue, 'b', [{ speaker: 'assistant', texts: ['共用'] }])
    addSession(dialogue, 'c', [{ speaker: 'assistant', texts: ['移出前的内容'] }])
    fetcher.mockImplementation(async (url, init) => JSON.parse(String(init!.body)).input.includes('待跳过')
      ? new Response('input rejected', { status: 400 }) : equalEmbeddings(url, init))
    await backfill.advance()
    expect(await settings.state()).toMatchObject({ segments: { embedded: 3, total: 4 }, skipped: 1 })
    await noReview.mark('b', 1000)
    expect(await settings.state()).toMatchObject({ segments: { embedded: 2, total: 3 }, skipped: 1 })
    dialogue.removeSession('c')
    addSession(dialogue, 'c', [{ speaker: 'user', texts: ['同代新修订'] }])
    expect(await settings.state()).toMatchObject({ segments: { embedded: 1, total: 3 }, skipped: 1 })
    dialogue.removeSession('a')
    expect(await settings.state()).toMatchObject({ segments: { embedded: 0, total: 1 }, skipped: 1 })
  })

  it('开着：已嵌数只算指纹对得上的记忆和这一代引用到的段，另报跳过数、上次失败和暂停', async () => {
    const source = { enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' }
    vectors.configure(source)
    const { settings, store, dialogue } = setup()
    const fresh = record({ id: 'm1', name: '甲', summary: '乙', content: '丙' })
    const stale = record({ id: 'm2', name: '丁', summary: '戊', content: '己' })
    await store.create(fresh)
    await store.create(stale)
    await store.create(record({ id: 'm3' }))
    const gen = addSession(dialogue, 's1', [{ speaker: 'user', texts: ['一'] }, { speaker: 'assistant', texts: ['二'] }])
    // 先让库按这个来源建好，再直接写几行向量
    fetcher.mockRejectedValueOnce(new TypeError('fetch failed'))
    await vectors.embed([{ kind: 'segment', text: '探路' }])
    const db = secondConnection(vectorPath(dir, { baseUrl: source.baseUrl, model: source.model }))
    const vec = new Float32Array([1, 0])
    db.prepare('UPDATE meta SET dimensions = 2, send_dimensions = 0').run()
    db.prepare('INSERT INTO memory_vectors VALUES (?, ?, ?)').run(memberCopyKey(fresh), sha('甲\n乙\n丙'), vec)
    db.prepare('INSERT INTO memory_vectors VALUES (?, ?, ?)').run(memberCopyKey(stale), sha('旧的正文'), vec)
    db.prepare('INSERT INTO segment_vectors VALUES (?, ?)').run('h1', vec)
    // 首批引用已经可查。即使还未扫完整个会话，也要计入已有向量的段。
    db.prepare('INSERT INTO segment_sessions VALUES (?, ?, ?, ?, ?)').run(gen, 's1', dialogue.session(gen, 's1')!.revision, 1, 0)
    db.prepare('INSERT INTO segment_refs VALUES (?, ?, ?, ?, ?)').run(gen, 's1', 0, 0, 'h1')
    db.prepare('INSERT INTO segment_refs VALUES (?, ?, ?, ?, ?)').run(gen, 's1', 1, 0, 'h2')
    db.prepare('INSERT INTO segment_refs VALUES (?, ?, ?, ?, ?)').run(gen + 1, 's1', 0, 0, 'h1')
    db.prepare('INSERT INTO skipped VALUES (?, ?, ?)').run('memory', 'k1', '400')
    db.close()
    const state = (await settings.state())!
    expect(state).toMatchObject({ memories: { embedded: 1, total: 3 }, segments: { embedded: 1, total: 2 }, skipped: 1, isPaused: false })
    expect(state.failure).toEqual({ kind: 'unreachable', at: expect.any(Number) })
  })

  it('查询连续失败两次后报暂停，上次失败按状态码分类', async () => {
    const source = { enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' }
    vectors.configure(source)
    const { settings } = setup()
    fetcher.mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1, 0] }] }))
    await vectors.embed([{ kind: 'segment', text: '定下维度' }])
    fetcher.mockResolvedValue(new Response('', { status: 503 }))
    await vectors.search('甲', {}, 5)
    expect((await settings.state())!.isPaused).toBe(false)
    await vectors.search('乙', {}, 5)
    const state = (await settings.state())!
    expect(state.isPaused).toBe(true)
    expect(state.failure).toMatchObject({ kind: 'http', code: 503 })
  })

  it('key 不对时后台停了，读一次进度就让它再试，不报暂停', async () => {
    vectors.configure({ enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' })
    const { settings } = setup()
    fetcher.mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1, 0] }] }))
    await vectors.embed([{ kind: 'segment', text: '定下维度' }])
    fetcher.mockImplementation(async () => new Response('', { status: 401 }))
    for (const text of ['甲', '乙']) await vectors.search(text, {}, 5)
    fetcher.mockClear()
    await vectors.embed([{ kind: 'segment', text: '新的' }])
    expect(fetcher).not.toHaveBeenCalled()
    expect(await settings.state()).toMatchObject({ isPaused: false, failure: { kind: 'auth', code: 401 } })
    await vectors.embed([{ kind: 'segment', text: '新的' }])
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it.skipIf(!canDenyFileWrite)('向量写不进本地库：读进度时报这一种失败，停下后带上标记，读过一次后台就再试', async () => {
    useVectorClock(1000)
    vectors.configure(source)
    const { settings, store, dialogue, noReview } = setup()
    await store.create(record({ id: 'm1' }))
    await settings.state()
    vectors.close()
    vectors.configure(source)
    chmodSync(vectorPath(dir, source), 0o444)
    fetcher.mockImplementation(equalEmbeddings)
    const backfill = new VectorBackfill(store, vectors, { store: dialogue, noReview, isEnabled: () => false })
    const advance = async (seconds: number) => {
      for (let i = 0; i < seconds; i += 5) {
        await backfill.advance()
        vi.advanceTimersByTime(5000)
      }
    }
    await advance(5)
    expect((await settings.state())!.failure).toStrictEqual({ kind: 'store-write', at: 1000 })
    await advance(300)
    expect(fetcher).toHaveBeenCalledTimes(4)
    expect((await settings.state())!.failure).toStrictEqual({ kind: 'store-write', at: expect.any(Number), isStopped: true })
    await advance(5)
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it('开着但还没嵌过：已嵌、跳过都是 0，没有失败，不发请求', async () => {
    vectors.configure({ enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' })
    const { settings } = setup()
    expect(await settings.state()).toEqual({ memories: { embedded: 0, total: 0 }, segments: { embedded: 0, total: 0 }, tokens: 0, skipped: 0, isPaused: false })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('关掉之后不再读也不留向量库文件', async () => {
    vectors.configure({ enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' })
    const { settings } = setup()
    await settings.state()
    vectors.configure({ enabled: false, baseUrl: 'https://embed.test/v1', model: 'emb' })
    await settings.state()
    expect(existsSync(vectorPath(dir, { baseUrl: 'https://embed.test/v1', model: 'emb' }))).toBe(false)
  })
})
