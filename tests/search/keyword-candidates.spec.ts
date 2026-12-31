import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DialogueCandidateInput, DialogueCandidates } from '../../src/search/dialogue-candidates.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { keywordText } from '../../src/search/dialogue-keyword-text.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { createKeywordCandidates } from '../../src/search/keyword-candidates.ts'
import { splitIntoSegments } from '../../src/search/segments.ts'
import { DialogueKeywordStore } from '../../src/storage/dialogue-keywords.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'

const tokenizer = await dialogueTokenizer()
let dir: string
let records: DialogueRecordStore
let index: DialogueKeywordStore
let gen: number

function prepare(intake: number) {
  const state = records.prepare({ segmentRule: 1, tokenizer: 1, intake }, '', '/sessions')
  if (state.status === 'none') throw new Error('没有记录库')
  records.completeBuild(state.write.gen)
  return state.write.gen
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-keyword-candidates-'))
  records = new DialogueRecordStore({ path: join(dir, 'body'), log: { info() {}, warn() {}, error() {} } })
  gen = prepare(1)
  index = new DialogueKeywordStore(dir, gen)
  vi.spyOn(Date, 'now').mockReturnValue(0)
})
afterEach(() => {
  vi.restoreAllMocks()
  records.close()
  index.close()
  rmSync(dir, { recursive: true, force: true })
})

function collect(texts: string[], sessionId = 's', speaker: 'user' | 'tool' = 'user') {
  const { revision } = records.startSession(gen, sessionId, { isSubagent: false, cwd: undefined })!
  const batch = { sessionId, revision, fromWatermark: -1, watermark: texts.length }
  // 时刻故意和入库顺序相反，不能拿行号代替新旧。
  const segments = texts.flatMap((raw, i) => splitIntoSegments(raw).map((text, segment) =>
    ({ seq: i + 1, turnSeq: 0, speaker, segment, text, at: texts.length - i })))
  expect(records.commitBatch({ ...batch, gen, dictionary: '', segments, turns: [{ turnSeq: 0 }] })).toBe(true)
  const messages = texts.map((raw, i) => ({ seq: i + 1, speaker, at: texts.length - i, ...keywordText(raw) }))
  expect(index.commitBatch({ ...batch, messages })).toBe(true)
}

type Options = Partial<Pick<DialogueCandidateInput, 'sessionIds' | 'includeTools' | 'deadline' | 'conditions'>> & { excluded?: number[] }

async function look(query: string, { excluded = [], ...opts }: Options = {}) {
  const lookup = await createKeywordCandidates({ store: g => {
    expect(g).toBe(gen)
    return index
  }, tokenizer: async () => tokenizer }).prepare()
  const evidence = createDialogueEvidence(records).open()
  if (evidence.status === 'none') throw new Error('没有记录库')
  const seqs = new Set(excluded)
  return lookup({
    query, sessionIds: ['s'], includeTools: false, evidence, deadline: 1000, ...opts,
    contextFilter: { excludeMessages: { sessionId: 's', seqs: excluded }, isInContext: m => m.sessionId === 's' && seqs.has(m.seq) },
  })
}

async function find(query: string, opts?: Options): Promise<DialogueCandidates> {
  const found = await look(query, opts)
  if ('kind' in found) throw new Error('预期可以查询')
  return found
}

it('同一会话三条都给，整词在重复出现的子串前，缺词最后补位', async () => {
  collect(['superuser token token', 'user token', 'user', ...Array(10).fill('other')])
  const found = await find('user token')
  expect(found.messages.map(m => [m.seq, m.tier])).toEqual([[2, 'all'], [1, 'substring'], [3, 'partial']])
  expect(found.fillCount).toBe(1)
  expect(found.relaxation.isRelaxed).toBe(false)
})

it.each([
  ['合成 zebra', '结合成水', '人工合成'],
  ['user zebra', 'superuser', 'user team'],
])('查 %s 时缺词档的词内命中只得整词的三分之一', async (query, part, whole) => {
  collect([part, whole])
  const { messages } = await find(query)
  expect(messages.map(m => [m.seq, m.tier, m.matchedTermCount])).toEqual([[2, 'partial', 1], [1, 'partial', 1]])
  // 英文整词按整词的条数（1）算稀有度，词内命中按含这串字的条数（2）算；中文没有整词条数，两边都按 2 算。
  const rarity = (count: number) => Math.log(1 + 2 / count)
  expect(messages[1]!.score / rarity(2)).toBeCloseTo(messages[0]!.score / rarity(query.startsWith('user') ? 1 : 2) / 3, 8)
})

it('只折算缺词档里的词内命中，同一词后来完整出现就给足分', async () => {
  collect(['superuser cat', 'user team cat', 'superuser user', 'user user team', ...Array(12).fill('other')])
  const { messages } = await find('user cat zebra')
  const score = (seq: number) => messages.find(m => m.seq === seq)!.score
  const average = (13 * 2 + 14 * 2 + 12 * 5) / 16
  const lengthFactor = 2.2 / (1 + 1.2 * (0.25 + 0.75 * 13 / average))
  expect(score(1)).toBeCloseTo((Math.log(5) / 3 + Math.log(9)) * lengthFactor, 8)
  // 含 user 这串字的有 4 条，整词出现的 3 条。
  expect(score(2)).toBeCloseTo((Math.log(1 + 16 / 3) + Math.log(9)) * lengthFactor, 8)
  expect(score(3)).toBeCloseTo(score(4), 8)
  const full = await find('user cat')
  expect(full.messages.slice(0, 2).map(m => m.tier)).toEqual(['all', 'substring'])
  expect(full.messages[0]!.score - full.messages[1]!.score).toBeCloseTo((Math.log(1 + 16 / 3) - Math.log(5)) * lengthFactor, 8)
})

it('python3 的分隔写法放大索引条数时，精排用正文核准的消息数算稀有度', async () => {
  const texts = ['python3', ...Array(10).fill('python 2'), ...Array(29).fill('other')]
  collect(texts)
  const found = await find('python3 zebra')
  expect(found.relaxation.counts).toMatchObject({ terms: [1, 0], upperBounds: [false, false] })
  expect(found.messages.map(m => m.seq)).toEqual([1])
  const average = texts.join('').length / texts.length
  expect(found.messages[0]!.score).toBeCloseTo(Math.log(41) * 2.2 / (1 + 1.2 * (0.25 + 0.75 * 7 / average)), 8)
})

it('条数超出核对额度时按索引上界打分，仍保留少见的真实命中', async () => {
  collect(['python3', ...Array(2000).fill('python 2')])
  const found = await find('python3 zebra')
  expect(found.relaxation.counts).toMatchObject({ terms: [2001, 0], upperBounds: [true, false] })
  const average = (7 + 2000 * 8) / 2001
  expect(found.messages[0]!.score).toBeCloseTo(Math.log(2) * 2.2 / (1 + 1.2 * (0.25 + 0.75 * 7 / average)), 8)
})

it('粗排优先保留命中稀有词的长消息', async () => {
  collect([...Array(1000).fill('cat'), 'zoo '.repeat(20), ...Array(2400).fill('other')])
  const { messages } = await find('cat zoo')
  expect(messages[0]!.seq).toBe(1001)
})

it('常见词不参与放宽和打分，消息仍标出它，长词只数正文真正命中的', async () => {
  collect(['cat abcd', 'cat abc bcd', 'cat', 'cat', 'zoo', ...Array(5).fill('other')])
  const found = await find('cat abcd zoo')
  expect(found.relaxation).toMatchObject({
    isRelaxed: true, terms: ['abcd', 'zoo'], commonTerms: ['cat'], counts: { total: 10, terms: [4, 1, 1] }, partialMessages: 2,
  })
  expect(found.messages.map(m => m.matched)).toEqual([['zoo'], ['cat', 'abcd']])
  expect(found.messages[1]!.matchedTermCount).toBe(1)
  expect(found.fillCount).toBe(0)
})

it('剔光常见词后只加回条数最少的一项', async () => {
  collect(['cat', 'cat', 'cat', 'dog', 'dog'])
  const found = await find('cat dog')
  expect(found.relaxation).toMatchObject({ terms: ['dog'], commonTerms: ['cat'], partialMessages: 2 })
})

it.each([8, 9])('放宽剩 %i 个词时按保留词数决定是否优先覆盖，长度折算都用四分之三', async n => {
  const terms = ['red', 'sky', 'fox', 'egg', 'box', 'toy', 'sun', 'mud', 'bay'].slice(0, n)
  const long = 'red sky ' + 'z'.repeat(500)
  const texts = [long, 'fox fox', ...terms.slice(3), ...Array(12).fill('cat')]
  collect(texts)
  const { messages } = await find('cat ' + terms.join(' '))
  expect(messages[0]!.seq).toBe(n === 8 ? 1 : 2)
  const average = texts.join('').length / texts.length
  expect(messages.find(m => m.seq === 1)!.score).toBeCloseTo(2 * Math.log(1 + texts.length) * 2.2 / (1 + 1.2 * (0.25 + 0.75 * long.length / average)), 8)
})

it('单个中日韩字的分数减半，词频和长度不算补写的名字', async () => {
  collect(['猫', 'get_user_name'])
  const { messages } = await find('猫 getusername')
  const average = (1 + 25) / 2
  const score = (length: number) => Math.log(3) * 2.2 / (1 + 1.2 * (0.25 + 0.75 * length / average))
  expect(messages.find(m => m.seq === 1)?.score).toBeCloseTo(score(1) / 2, 8)
  expect(messages.find(m => m.seq === 2)?.score).toBeCloseTo(score(13), 8)
})

it('上下文先排除再截断，分批保留全局最好的消息，同分看时刻', async () => {
  collect([...Array(1000).fill('cat'), ...Array(5001).fill('cat cat xxxx'), 'cat cat cat'])
  const excluded = Array.from({ length: 1000 }, (_, i) => i + 1)
  const found = await find('cat', { excluded })
  expect(found.excludedInContext).toBe(1000)
  expect(found.messages).toHaveLength(100)
  expect(found.messages[0]!.seq).toBe(6002)
  expect(found.messages[1]!.seq).toBe(1001)
  expect(found.incomplete ?? []).toEqual([])
})

it('上下文里的全中不挡放宽，放宽后按保留词计排除条数，词数包含上下文', async () => {
  collect(['abcd cat', 'abc bcd', 'cat', 'abcd', ...Array(10).fill('other')])
  const found = await find('abcd cat', { excluded: [1, 2, 3] })
  expect(found.excludedInContext).toBe(2)
  expect(found.relaxation.counts?.terms).toEqual([2, 2])
  expect(found.messages.map(m => m.seq)).toEqual([4])
})

it('索引看似已满百条全中，核对后仍补位，合计最多一百条', async () => {
  collect(['abcd cat', ...Array(99).fill('abc bcd cat'), 'abcd', ...Array(300).fill('other')])
  const found = await find('abcd cat')
  expect(found.messages).toHaveLength(100)
  expect(found.messages[0]!.tier).toBe('all')
  expect(found.messages.some(m => m.seq === 101)).toBe(true)
  expect(found.fillCount).toBe(99)
})

it.each([['cafe', 'café'], ['getusername', 'get_user_name'], ['use-case', 'use / case']])('查 %s 给出长消息尾部的命中段和标注', async (query, text) => {
  collect(['开头。'.repeat(3500) + ' ' + text])
  const found = await find(query)
  const message = found.messages[0]!
  expect(message.segments[0]!.segment).toBeGreaterThan(0)
  expect(message.segments[0]!.text).toContain(text)
  expect(message.segments[0]!.matched).toEqual(found.terms)
  expect(found.matchedTerms(text)).toEqual(found.terms)
})

it('拼合写法跨段时两侧都标命中', async () => {
  const text = Array.from({ length: 1000 }, (_, i) => '字'.repeat(i) + 'get_user_name' + '字'.repeat(900))
    .find(raw => !splitIntoSegments(raw).some(piece => piece.includes('get_user_name')))!
  collect([text])
  const { messages } = await find('getusername')
  expect(messages[0]!.segments.map(s => s.matched)).toEqual([['getusername'], ['getusername']])
})

it('短词只认整词，含 video 的消息不能算命中 id', async () => {
  collect(['video token', 'userId token', ...Array(6).fill('other')])
  const found = await find('id token')
  expect(found.messages.map(m => [m.seq, m.tier, m.matched])).toEqual([[2, 'all', ['id', 'token']], [1, 'partial', ['token']]])
  expect(found.matchedTerms('video token')).toEqual(['token'])
})

it('短词也按分隔写法核对，工具和未放行会话不计入范围', async () => {
  collect(['a b', 'b a'])
  collect(['a b'], 'tool', 'tool')
  collect(['a b'], 'other')
  for (const includeTools of [false, true]) {
    const found = await find('a_b missing', { sessionIds: ['s', 'tool'], includeTools })
    expect(found.relaxation.counts).toMatchObject({ total: includeTools ? 3 : 2, terms: [includeTools ? 2 : 1, 0] })
  }
})

it('按稀少程度先核对，恰满两千条后剩余长词只报上界，三字符仍报准数', async () => {
  collect([...Array(1001).fill('abcd'), ...Array(1000).fill('wxy xyz'), ...Array(1000).fill('efgh')])
  const found = await find('abcd wxyz efgh abc')
  expect(found.relaxation.counts).toEqual({ total: 3001, terms: [1001, 0, 1000, 1001], upperBounds: [true, false, false, false] })
})

it('让出后记录库换代就不可用', async () => {
  collect(['cat'])
  const pending = look('cat')
  await setImmediate()
  prepare(2)
  expect(await pending).toEqual({ kind: 'unavailable' })
})

it('已移出的会话和查询期间重新收录的同序号消息都不给', async () => {
  collect(['cat'])
  collect(['cat'], 'gone')
  records.removeSession('gone')
  const pending = find('cat', { sessionIds: ['s', 'gone'] })
  await setImmediate()
  records.removeSession('s')
  const { revision } = records.startSession(gen, 's', { isSubagent: false, cwd: undefined })!
  expect(records.commitBatch({ gen, revision, sessionId: 's', dictionary: '', fromWatermark: -1, watermark: 1, turns: [],
    segments: [{ seq: 1, turnSeq: 0, speaker: 'user', segment: 0, text: 'cat' }] })).toBe(true)
  const found = await pending
  expect(found.messages).toEqual([])
  expect(found.isRereadEmpty).toBe(true)
})

it('核对满二十毫秒让出，时限到了只给已核对的消息和未核完的条数上界', async () => {
  collect(['abcd', 'abcd', 'abc bcd'])
  const pending = find('abcd missing')
  // 两次倒排和一批粗排之后，下一次让出应在第一条正文核对后。
  for (let i = 0; i < 3; i++) await setImmediate()
  let now = 0
  vi.mocked(Date.now).mockImplementation(() => (now += 20))
  await setImmediate()
  vi.mocked(Date.now).mockReturnValue(1000)
  const found = await pending
  expect(found.messages.map(m => m.seq)).toEqual([1])
  expect(found.incomplete).toEqual(['timed-out'])
  expect(found.relaxation.counts).toMatchObject({ terms: [3, 0], upperBounds: [true, false] })
})

it('核对中途会话被移出，已经读过的那条也不能交出', async () => {
  collect(['cat', 'cat'])
  const pending = find('cat')
  await setImmediate()
  await setImmediate()
  let now = 0
  vi.mocked(Date.now).mockImplementation(() => (now += 20))
  await setImmediate()
  records.removeSession('s')
  const found = await pending
  expect(found.messages).toEqual([])
  expect(found.isRereadEmpty).toBe(true)
})

it('整条命中但逐段和相邻两段都定位不到时，至少给第零段', async () => {
  collect(['use' + ' / '.repeat(2000) + 'case'])
  const found = await find('use-case')
  expect(found.messages[0]!.matched).toEqual(found.terms)
  expect(found.messages[0]!.segments).toMatchObject([{ segment: 0, matched: [] }])
})

it('只在上下文里的千条全中排除后，仍能从并集找出缺词消息', async () => {
  collect([...Array(1000).fill('red sky'), 'sky', ...Array(2400).fill('other')])
  const found = await find('red sky', { excluded: Array.from({ length: 1000 }, (_, i) => i + 1) })
  expect(found.messages.map(m => [m.seq, m.tier])).toEqual([[1001, 'partial']])
  expect(found.excludedInContext).toBe(1000)
  expect(found.relaxation.counts?.terms).toEqual([1000, 1001])
})

it('数条数时也按二十毫秒让出，时限用完不把未数完的长词报成准数', async () => {
  // abcd 是常见词，候选只核对 sky；余下的时间用来核对 abcd 的条数。
  collect(['sky', 'abc bcd', 'abcd', 'abcd'])
  const pending = find('sky abcd')
  for (let i = 0; i < 3; i++) await setImmediate()
  let now = 0
  vi.mocked(Date.now).mockImplementation(() => (now += 20))
  await setImmediate()
  await setImmediate()
  vi.mocked(Date.now).mockReturnValue(1000)
  const found = await pending
  expect(found.messages.map(m => m.seq)).toEqual([1])
  expect(found.incomplete).toEqual(['timed-out'])
  expect(found.relaxation.counts).toMatchObject({ terms: [1, 3], upperBounds: [false, true] })
})

it('只留粗排前千条，按时刻保留新消息，截断本身不算超时', async () => {
  // 最老一条和其他消息等长，全中档内词频更高；若全量精排，它会跃到第一。
  collect([...Array(1000).fill('cat zoo'), 'cat cat'])
  const found = await find('cat')
  expect(found.messages.map(m => m.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1))
  expect(found.incomplete ?? []).toEqual([])
})

it('命中的消息全都同分时，只读进入核对的一千条正文', async () => {
  collect(Array(3000).fill('cat'))
  const read = vi.spyOn(records, 'segmentsOf')
  expect((await find('cat')).messages[0]!.seq).toBe(1)
  expect(read).toHaveBeenCalledTimes(1000)
})

it('查询按码点截断并去重，空查询不捏造命中和条数', async () => {
  collect(['cat', 'zoo'])
  const query = 'cat cat' + ' '.repeat(2040) + '😀'
  const found = await find(query + 'zoo')
  expect(found.query).toBe(query)
  expect(found.terms).toEqual(['cat'])
  expect(found.messages.map(m => m.seq)).toEqual([1])
  expect(await find('  ')).toMatchObject({ terms: [], messages: [], relaxation: { isRelaxed: false, counts: undefined } })
})

it('粗排第一千条也参与词频打分，第一千零一条不参加', async () => {
  collect([...Array(999).fill('cat zoo zoo'), 'cat cat zoo', 'cat cat cat'])
  const found = await find('cat')
  expect(found.messages[0]!.seq).toBe(1000)
})

it('长词有两千零一条待核时保留索引上界，不把已看的前千条当准数', async () => {
  collect([...Array<string>(2000).fill('abc bcd'), 'abcd'])
  const found = await find('abcd')
  expect(found.messages.map(m => m.seq)).toEqual([2001])
  expect(found.relaxation.counts).toEqual({ total: 2001, terms: [2001], upperBounds: [true] })
})

it('长词的索引命中全部核对过、一条都没有时，条数报零', async () => {
  collect(Array<string>(2001).fill('abc bcd'))
  const found = await find('abcd')
  expect(found.messages).toEqual([])
  expect(found.relaxation.counts).toEqual({ total: 2001, terms: [0], upperBounds: [false] })
})

it('核对的批数按取到的条数封顶，索引每次都给新的行也会停', async () => {
  collect(Array<string>(1001).fill('abc bcd'))
  const messages = index.messages.bind(index)
  let calls = 0
  vi.spyOn(index, 'messages').mockImplementation(ids => {
    if (++calls > 10) throw new Error('一直在重查')
    return messages(ids).map(row => ({ ...row, docId: row.docId + calls * 10_000 }))
  })
  expect((await find('abcd')).messages).toEqual([])
})

it('索引命中的前一千条核对后都不算，接着核对后面的，真命中不会漏', async () => {
  // 陪跑的短消息同时有 error 和 code 但不相邻，长度短、排在真命中前面
  collect([...Array<string>(1200).fill('error x code'), 'error code ' + '背景 '.repeat(20)])
  const found = await find('error-code')
  expect(found.messages.map(m => m.seq)).toEqual([1201])
})

it('保留的词核对后一条都没有，改用被剔掉的常见词里条数最少的一个', async () => {
  // v2、4、1 都在，但没有这个版本号
  collect([...Array<string>(6).fill('部署完成'), 'v2 有 4 个和 1 个', ...Array<string>(6).fill('无关')])
  const found = await find('部署 v2.4.1')
  expect(found.messages.map(m => m.seq).sort()).toEqual([1, 2, 3, 4, 5, 6])
  expect(found.relaxation).toMatchObject({ isRelaxed: true, terms: ['部署'], commonTerms: [] })
  expect(found.relaxation.counts!.terms).toEqual([6, 0])
})

it('重收后同序号的正文恰好含长词，也不算作旧修订的命中条数', async () => {
  collect(['abc bcd'])
  const pending = find('abcd')
  await setImmediate()
  records.removeSession('s')
  const { revision } = records.startSession(gen, 's', { isSubagent: false, cwd: undefined })!
  expect(records.commitBatch({ gen, revision, sessionId: 's', dictionary: '', fromWatermark: -1, watermark: 1, turns: [],
    segments: [{ seq: 1, turnSeq: 0, speaker: 'user', segment: 0, text: 'abcd' }] })).toBe(true)
  const found = await pending
  expect(found.relaxation.counts?.terms).toEqual([0])
  expect(found.messages).toEqual([])
})

it('上下文核对到一半超时，只能报已排除条数的下界', async () => {
  collect(['abcd', 'abcd'])
  const pending = find('abcd', { excluded: [1, 2] })
  await setImmediate()
  await setImmediate()
  let now = 0
  vi.mocked(Date.now).mockImplementation(() => (now += 20))
  await setImmediate()
  vi.mocked(Date.now).mockReturnValue(1000)
  expect(await pending).toMatchObject({ excludedInContext: 1, isExcludedAtLeast: true, incomplete: ['timed-out'] })
})

it('短词来自拼合写法时按原文跨度标出切口两侧', async () => {
  collect(['x'.repeat(997) + ' i_d'])
  const found = await find('id')
  expect(found.messages[0]!.segments.map(s => [s.segment, s.matched])).toEqual([[0, ['id']], [1, ['id']]])
})

it.each([
  { stage: '读正文', texts: ['cat', 'cat'], steps: 1 },
  { stage: '挑段', texts: ['cat'], steps: 2 },
])('$stage 让出后换代，已核对的消息也不交出', async ({ texts, steps }) => {
  collect(texts)
  const pending = look('cat')
  await setImmediate()
  await setImmediate()
  let now = 0
  vi.mocked(Date.now).mockImplementation(() => (now += 20))
  // 单条消息核对后让一次，再让出时已挑好段。
  for (let i = 0; i < steps; i++) await setImmediate()
  prepare(2)
  expect(await pending).toEqual({ kind: 'unavailable' })
})

it('独立数字挤满粗排名额时仍保留真正写着版本号的长消息', async () => {
  collect([...Array(1010).fill('1 2'), '版本 '.repeat(100) + '1.2.2'])
  const found = await find('1.2.2')
  expect(found.messages.map(m => m.seq)).toEqual([1011])
  expect(found.relaxation.counts?.terms).toEqual([1])
})

it.each([
  ['iPhone17', 'iPhone 17 Pro'],
  ['OAuth2', 'OAuth 2.0'],
  ['get_user_name', 'getUser name'],
])('查 %s 时标识符的部分边界可以没有分隔符', async (query, body) => {
  collect([body])
  const found = await find(query)
  expect(found.messages.map(m => m.seq)).toEqual([1])
  expect(found.relaxation.counts?.terms).toEqual([1])
})

it('按标点拆开的版本号仍要求每处都有分隔符', async () => {
  collect(['0 22 2', '0 2 2', '0 22'])
  expect((await find('0.2.2')).messages.map(m => m.seq)).toEqual([2])
})

it('核对后没有命中的消息，数条数时也不再读一次', async () => {
  collect(['abc bcd'])
  const pending = find('abcd', { deadline: 3 })
  await setImmediate()
  await setImmediate()
  // 开始核对和读完一条各用一毫秒，再读一遍就超时。
  let now = 0
  vi.mocked(Date.now).mockImplementation(() => ++now)
  const found = await pending
  expect(found.incomplete).toEqual([])
  expect(found.relaxation.counts).toMatchObject({ terms: [0], upperBounds: [false] })
})

it('只够核对一百条时，按粗排分块再按会话读，保留排在第一的消息', async () => {
  collect(Array(100).fill('cat more'), 'a')
  collect(['cat'], 'z')
  const pending = find('cat', { sessionIds: ['a', 'z'], deadline: 100 })
  await setImmediate()
  await setImmediate()
  let now = 0
  vi.mocked(Date.now).mockImplementation(() => now++ < 100 ? 0 : 100)
  const found = await pending
  expect(found.incomplete).toEqual(['timed-out'])
  expect(found.messages[0]!.sessionId).toBe('z')
})

it('四成消息同时含 python 和 3 时，放宽仍保留 python3', async () => {
  collect(['python3', 'venv', ...Array(4).fill('python 3'), ...Array(4).fill('other')])
  const found = await find('python3 venv')
  expect(found.relaxation.terms).toEqual(['python 3', 'venv'])
  expect(found.relaxation.counts?.terms).toEqual([5, 1])
  expect(found.messages.map(m => m.seq)).toContain(1)
})

it('两个常见长词共用同一批未命中的正文，数条数只读一遍', async () => {
  collect(['sky', 'abc bcd efg fgh', 'abcd efgh'])
  const pending = find('sky abcd efgh', { deadline: 5 })
  for (let i = 0; i < 4; i++) await setImmediate()
  let now = 0
  vi.mocked(Date.now).mockImplementation(() => ++now)
  const found = await pending
  expect(found.incomplete).toEqual([])
  expect(found.relaxation.counts).toMatchObject({ terms: [1, 1, 1], upperBounds: [false, false, false] })
})

it('长句里多命中一个分隔写法，不会把原本命中其他词的消息挤出前千', async () => {
  collect([...Array(1000).fill('cat'), 'cat pi web', ...Array(2400).fill('other')])
  const found = await find('cat pi-web red sky fox egg box toy sun')
  expect(found.messages[0]!.seq).toBe(1001)
})

it('粗排稀有度只算原写法和拼合写法，分隔候选多也能排进前千', async () => {
  collect([...Array(1000).fill('cat'), 'python3', ...Array(1000).fill('python 2'), ...Array(1400).fill('other')])
  const found = await find('cat python3')
  expect(found.messages[0]!.seq).toBe(1001)
})

it('同一词要查直接和分隔两组倒排时分开让出，换代后停止查找', async () => {
  collect(['python3'])
  const pending = look('python3')
  // 首次让出后时钟固定，避免正文核对也触发让出。
  await setImmediate()
  vi.mocked(Date.now).mockReset().mockReturnValue(20)
  await setImmediate()
  await setImmediate()
  prepare(2)
  expect(await pending).toEqual({ kind: 'unavailable' })
})

const segmentsOf = (...texts: string[]) => texts.map((text, segment) => ({ sessionId: 't', seq: 1, turnSeq: 0, segment, speaker: 'user' as const, at: 0, text }))

it('没有一条全中时，向量找到的消息含两个以上查询词就算命中，常见词也算', async () => {
  collect(['部署', '部署', '部署', '缓存'])
  const { missedHit, relaxation } = await find('deploy 部署 缓存')
  expect(relaxation.commonTerms).toEqual(['部署'])
  expect(missedHit!(segmentsOf('先部署，再清缓存'))).toMatchObject({ matched: ['部署', '缓存'], segments: [{ matched: ['部署', '缓存'] }] })
  expect(missedHit!(segmentsOf('Ｄeploy 的缓存'))).toMatchObject({ matched: ['deploy', '缓存'] })
  expect(missedHit!(segmentsOf('只提缓存'))).toBeUndefined()
})

it('向量找到的命中只挑含词的段，词分在两段或被切开时也认得出', async () => {
  collect(['部署'])
  const { missedHit } = await find('deploy 部署 缓存')
  expect(missedHit!(segmentsOf('背景', '清缓存', '背景', '部署后 deploy'))!.segments).toMatchObject([{ segment: 3, matched: ['deploy', '部署'] }, { segment: 1, matched: ['缓存'] }])
  expect(missedHit!(segmentsOf('背景', '部署，先 dep', 'loy'))!.segments).toMatchObject([{ segment: 1, matched: ['deploy', '部署'] }, { segment: 2, matched: ['deploy'] }])
})

it('有全中的消息或只有一个词时，不另判向量找到的命中', async () => {
  collect(['部署缓存'])
  expect((await find('部署 缓存')).missedHit).toBeUndefined()
  expect((await find('部署')).missedHit).toBeUndefined()
})

it('英文词夹在别的词里不算整词：不会因此被当成常见词，整词出现的消息按整词的稀有度排', async () => {
  collect(['my age is 30', '他的age字段', 'manage the page', 'image storage', 'language package', 'usage message', 'birthday party', ...Array.from({ length: 8 }, (_, i) => `背景${i}`)])
  const found = await find('age birthday')
  expect(found.relaxation).toMatchObject({ isRelaxed: true, commonTerms: [] })
  expect(found.messages.slice(0, 3).map(m => m.seq).sort()).toEqual([1, 2, 7])
  // 夹在别的词里的仍然找得到。
  expect(found.messages.map(m => m.seq).sort()).toEqual([1, 2, 3, 4, 5, 6, 7])
})

it('只夹在别的词里出现的英文词按子串条数算；标识符拆出的一段算整词', async () => {
  collect(['manage', 'image', 'page', 'storage', '生日', '背景'])
  expect((await find('age 生日')).relaxation.commonTerms).toEqual(['age'])
  collect(['getAgeLimit', 'manage', 'image', 'page', '生日', '背景'], 't')
  expect((await find('age 生日', { sessionIds: ['t'] })).relaxation.commonTerms).toEqual([])
})

it('取完倒排后会话被移出索引，照常返回没有结果，不反复重查', async () => {
  collect(['zebra 部署'])
  const messages = index.messages.bind(index)
  let calls = 0
  vi.spyOn(index, 'messages').mockImplementation(ids => {
    if (++calls > 10) throw new Error('一直在重查')
    index.dropSession('s')
    return messages(ids)
  })
  expect((await find('zebra')).messages).toEqual([])
})

// 常见问法的底线：该找到的要找到，整词和夹在词里的要分开，不相干的不能混进来。
// 目前还找不到的说法不写在这里，以后补上了不该让测试变红。
it.each<[string, string, Record<string, 'all' | 'substring' | 'partial' | 'none'>]>([
  ['两个中文词分开、换序都算全中', '部署脚本', { 部署脚本放在这里: 'all', '脚本写好了，部署还没做': 'all', 今天只部署了前端: 'partial' }],
  ['词典里没有的新词', '墨舟', { 项目代号叫墨舟了: 'all', 水墨舟山图: 'substring', 墨水和小舟: 'none' }],
  ['英文短词先整词', 'age', { 'my age is 30': 'all', 'manage the page': 'substring', image: 'substring' }],
  ['两个字母只认整词', 'id', { 'the id field': 'all', userId: 'all', user_id: 'all', 'video player': 'none' }],
  ['原形找得到变形', 'deploy', { 'we deploy daily': 'all', 'deployed yesterday': 'substring', redeploy: 'substring' }],
  ['标识符的几种写法', 'getUserName', { 'getUserName()': 'all', get_user_name: 'all', 'get user name': 'all' }],
  ['分开写查连写', 'user name', { 'getUserName()': 'all', user_name: 'all', username: 'substring' }],
  ['文件路径', 'src/search/index.ts', { '改了 src/search/index.ts': 'all' }],
  ['版本号', '1.2.2', { 'v1.2.2': 'all', '1.2.20 发布': 'substring', '第 1 条，2 个，2 次': 'none' }],
  ['报错码的一截', 'NNREF', { 'connect ECONNREFUSED 127.0.0.1': 'substring' }],
  ['提交号的一截', '4c71d52', { 'commit 4c71d528': 'substring' }],
  ['大小写和全角', 'ＡＰＩ', { '调用 api': 'all' }],
  ['变音符', 'cafe', { 'café 开门': 'all' }],
  ['假名', 'データベース', { データベースを更新: 'all', ベース: 'none' }],
])('常见问法：%s', async (_, query, expected) => {
  const texts = Object.keys(expected)
  // 垫几条无关消息，避免只有几条时每个词都算常见词
  collect([...texts, ...Array<string>(12).fill('无关的背景文字')])
  const tiers = new Map((await find(query)).messages.map(m => [m.seq, m.tier]))
  expect(Object.fromEntries(texts.map((text, i) => [text, tiers.get(i + 1) ?? 'none']))).toEqual(expected)
})

/** 范围内放 inside，范围外另放一百条不相关的；返回只圈住 inside 的起点。 */
const beside = (inside: string[], sessionId: string) => {
  collect([...inside, ...Array(100).fill('无关背景')], sessionId)
  return { after: 101 }
}

it('带条件时常见词按范围内的条数算：过了三成又满二十条才剔', async () => {
  // 「我们」「可以」各 30 条，「灰度」只有 1 条，另外两个词那条里都没有
  const week = beside([...Array(30).fill('我们可以先看看'), '灰度方案', ...Array(29).fill('别的话题')], 'sixty')
  const ranked = await find('我们 可以 灰度', { sessionIds: ['sixty'], conditions: week })
  expect(ranked.relaxation.commonTerms).toEqual(['我们', '可以'])
  expect(ranked.messages[0]!.seq).toBe(31)
  const few = beside([...Array(5).fill('发布计划'), '回滚', ...Array(4).fill('别的话题')], 'few')
  expect((await find('发布 回滚', { sessionIds: ['few'], conditions: few })).relaxation.commonTerms).toEqual([])
  const at20 = beside([...Array(20).fill('发布计划'), '回滚', ...Array(19).fill('别的话题')], 'at20')
  expect((await find('发布 回滚', { sessionIds: ['at20'], conditions: at20 })).relaxation.commonTerms).toEqual(['发布'])
  const at19 = beside([...Array(19).fill('发布计划'), '回滚', ...Array(20).fill('别的话题')], 'at19')
  expect((await find('发布 回滚', { sessionIds: ['at19'], conditions: at19 })).relaxation.commonTerms).toEqual([])
})

it('同样十条：不带条件剔掉的常见词，带条件时留着', async () => {
  collect([...Array(5).fill('发布计划'), '回滚', ...Array(4).fill('别的话题')])
  expect((await find('发布 回滚')).relaxation.commonTerms).toEqual(['发布'])
  expect((await find('发布 回滚', { conditions: { after: 1 } })).relaxation.commonTerms).toEqual([])
})

it('没有时刻的消息：限时间时不出现，也不算范围外的；只限说话人时照常算', async () => {
  const { revision } = records.startSession(gen, 's', { isSubagent: false, cwd: undefined })!
  const batch = { sessionId: 's', revision, fromWatermark: -1, watermark: 2 }
  expect(records.commitBatch({ ...batch, gen, dictionary: '', turns: [{ turnSeq: 0 }], segments: [{ seq: 1, turnSeq: 0, speaker: 'user', segment: 0, text: '灰度比例' }] })).toBe(true)
  expect(index.commitBatch({ ...batch, messages: [{ seq: 1, speaker: 'user', ...keywordText('灰度比例') }] })).toBe(true)
  for (const conditions of [{ after: 5 }, { before: 5 }]) {
    const found = await find('灰度 比例', { conditions })
    expect(found.messages).toEqual([])
    expect(found.outside).toEqual({ kind: 'none' })
  }
  expect((await find('灰度 比例', { conditions: { role: 'user' } })).messages).toHaveLength(1)
  expect((await find('灰度 比例', { conditions: { role: 'assistant' } })).outside).toEqual({ kind: 'found', speaker: 'user' })
})

it('范围外前一百条都核对不上、后面还有时，不下结论', async () => {
  // 时刻从大到小，离范围最近的在前
  collect([...Array(100).fill('abc bcd'), 'abcd'])
  expect((await find('abcd', { conditions: { after: 1000 } })).outside).toBeUndefined()
  collect([...Array(99).fill('abc bcd'), 'abcd'], 'fit')
  expect((await find('abcd', { sessionIds: ['fit'], conditions: { after: 1000 } })).outside).toEqual({ kind: 'found', at: 1 })
})

it('包含工具结果时，只限时间照样收，带 role 时不收也不算条件之外的', async () => {
  collect(['灰度比例'], 's', 'tool')
  expect((await find('灰度 比例', { includeTools: true, conditions: { before: 100 } })).messages).toHaveLength(1)
  expect((await find('灰度 比例', { includeTools: true, conditions: { role: 'user' } })).outside).toEqual({ kind: 'none' })
})
