import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DialogueCandidateInput, DialogueCandidates } from '../../src/search/dialogue-candidates.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { intakeOf } from '../../src/search/dialogue-intake.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { createHostCandidates } from '../../src/search/host-dialogue-candidates.ts'
import { MESSAGE_INDEX_MAX_TOKENS, splitIntoSegments } from '../../src/search/segments.ts'
import type { RawEvent } from '../../src/session-log.ts'
import { estimateTokens } from '../../src/snapshot.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { CorpusSearch, type CorpusMessage } from '../helpers/corpus-search.ts'
import { assistant, event, user } from '../helpers/source-host.ts'

// 用宿主搜索得出排好名次、挑好段的候选：对话记录库是真的、按真实的收录规则写入，宿主搜索能力是假的

const LOG = { info() {}, warn() {}, error() {} }
const tokenizer = await dialogueTokenizer()
let dir: string
let db: DialogueRecordStore
let gen: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-host-candidates-'))
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG })
  gen = prepare(1)
  db.completeBuild(gen)
})
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(dir, { recursive: true, force: true }) })

function prepare(intake: number): number {
  const state = db.prepare({ segmentRule: 1, tokenizer: 1, intake }, '', '/sessions')
  if (state.status === 'none') throw new Error('没建成库')
  return state.write.gen
}

const start = event(0, 'turn/start')

/** 照收录规则把一个会话的日志收进库。 */
function collect(sessionId: string, events: RawEvent[]): void {
  const session = db.startSession(gen, sessionId, { cwd: undefined, isSubagent: false })!
  const intake = intakeOf({ header: { id: sessionId, isSeeded: true }, inheritedEventCount: 0, events: [start, ...events] }, -1)
  if (intake.kind !== 'rows') throw new Error('预期收录')
  expect(db.commitBatch({ gen, sessionId, revision: session.revision, dictionary: '', fromWatermark: -1, watermark: intake.watermark, segments: intake.rows, turns: intake.turns, writeFullTextIndex: false, index: [] })).toBe(true)
}

/** 一个会话的消息从 1 号起依次是这几段话，记录库和宿主索引里都有；宿主按这个先后返回。 */
function talkIn(sessionId: string, ...texts: string[]): CorpusMessage[] {
  collect(sessionId, texts.map((text, i) => user(i + 1, text)))
  return texts.map((text, i) => ({ sessionId, seq: i + 1, text }))
}
const talk = (...texts: string[]) => talkIn('s', ...texts)

type Over = Partial<Omit<DialogueCandidateInput, 'query' | 'contextFilter' | 'evidence'>> & { inContextSeqs?: number[] | undefined }

/** 查一次；当前会话缺省是一个不在语料里的 now，上下文里什么都没有。 */
async function look(query: string, corpus: readonly CorpusMessage[] | CorpusSearch, { inContextSeqs = [], ...over }: Over = {}) {
  const search = corpus instanceof CorpusSearch ? corpus : new CorpusSearch(corpus)
  const evidence = createDialogueEvidence(db).open()
  if (evidence.status === 'none') throw new Error('没有库')
  const currentSessionId = over.currentSessionId ?? 'now'
  const lookup = await createHostCandidates({ search, tokenizer: async () => tokenizer }).prepare()
  return lookup({
    query, sessionIds: corpus instanceof CorpusSearch ? ['s'] : [...new Set(corpus.map(m => m.sessionId))], includeTools: false, evidence, currentSessionId, deadline: Date.now() + 60_000,
    contextFilter: { excludeMessages: { sessionId: currentSessionId, seqs: inContextSeqs }, isInContext: m => m.sessionId === currentSessionId && inContextSeqs.includes(m.seq) },
    ...over,
  })
}
async function find(...args: Parameters<typeof look>): Promise<DialogueCandidates> {
  const found = await look(...args)
  if ('kind' in found) throw new Error('预期能用')
  return found
}
const seqsOf = (found: DialogueCandidates) => found.messages.map(m => m.seq)

describe('挑段', () => {
  it('长消息尾部的命中给含词的段，不给第 0 段', async () => {
    const text = `${'这是一段很长的铺垫。'.repeat(1500)}最后才说到部署`
    expect(estimateTokens(text)).toBeGreaterThan(MESSAGE_INDEX_MAX_TOKENS)
    collect('s', [assistant(1, text)])
    const { messages: [message] } = await find('部署', [{ sessionId: 's', seq: 1, text, field: 'response' }])
    expect(message).toMatchObject({ sessionId: 's', seq: 1, turnSeq: 0, speaker: 'assistant', tier: 'all', matched: ['部署'] })
    expect(message!.segments).toHaveLength(1)
    expect(message!.segments[0]).toMatchObject({ segment: message!.segmentCount - 1, matched: ['部署'] })
    expect(message!.segments[0]!.text).toContain('部署')
  })

  it('词被切段切开、每一段单独都不中：给切口两侧的两段', async () => {
    const name = 'getUserNameFromCache'
    const textOf = (pad: number) => `${'字'.repeat(pad)}${name}${'字'.repeat(900)}`
    const text = Array.from({ length: 900 }, (_, i) => textOf(i)).find(t => !splitIntoSegments(t).some(s => s.includes(name)))!
    expect(splitIntoSegments(text).length).toBeGreaterThan(2)
    const { messages: [message] } = await find(name, talk(text))
    const { segments } = message!
    expect(segments.map(s => s.matched)).toEqual([['get user name from cache'], ['get user name from cache']])
    expect(segments[1]!.segment).toBe(segments[0]!.segment + 1)
    expect(segments.map(s => s.text).join('')).toContain(name)
  })

  it('有的词在段里、有的词被切开：含词的段和切口两侧的段都给，含词多的在前', async () => {
    const name = 'getUserNameFromCache'
    const textOf = (pad: number) => `部署流程。\n\n${'字'.repeat(pad)}${name}${'字'.repeat(400)}\n\n${'尾'.repeat(200)}部署和缓存`
    const text = Array.from({ length: 900 }, (_, i) => textOf(i)).find(t => !splitIntoSegments(t).some(s => s.includes(name)))!
    const { messages: [message] } = await find(`部署 缓存 ${name}`, talk(text))
    const matched = message!.segments.map(s => s.matched)
    expect(matched[0]).toEqual(['部署', '缓存'])
    expect(matched.filter(m => m.includes('get user name from cache'))).toHaveLength(2)
  })

  it('查询和正文的空白、大小写、全角半角写法不同，照样核对得上、挑得到段', async () => {
    collect('s', [user(1, `${'别的内容。'.repeat(100)}\n\nＤＥＰＬＯＹ　到\u00a0Straße，\nCaChe\t失效了`)])
    const { messages } = await find('deploy STRASSE ｃａｃｈｅ 失效', [{ sessionId: 's', seq: 1, text: 'deploy 到 strasse, cache 失效了' }])
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ tier: 'all', segments: [{ segment: messages[0]!.segmentCount - 1, matched: ['deploy', 'strasse', 'cache', '失效'] }] })
  })

  it('命中只在宿主给工具输出拼的错误码上、正文里没有：不出现在候选里', async () => {
    const call = (seq: number) => event(seq, 'tool/call', { callId: `c${seq}`, name: 'bash', arguments: '{}' })
    const failed = (seq: number, text: string) => event(seq, 'tool/result', { message: { role: 'tool', toolCallId: `c${seq - 1}`, content: [{ type: 'text', text }], isError: true }, error: { code: 'EACCES' } })
    collect('s', [call(1), failed(2, '写不进去'), call(3), failed(4, '部署写不进去')])
    const search = new CorpusSearch([{ sessionId: 's', seq: 2, text: '写不进去 EACCES', field: 'tool-result' }, { sessionId: 's', seq: 4, text: '部署写不进去 EACCES', field: 'tool-result' }])
    search.indexedFields.push('tool-result')
    const found = await find('EACCES', search, { includeTools: true })
    expect(found).toMatchObject({ messages: [], isRereadEmpty: false })
    // 正文里还有别的词的照常给，命中的词只算正文里有的
    expect((await find('部署 EACCES', search, { includeTools: true })).messages).toMatchObject([{ seq: 4, tier: 'partial', matched: ['部署'], segments: [{ matched: ['部署'] }] }])
  })
})

it('一个会话里前 20 处都只命中宿主给工具输出拼的错误码：不占名额，再往后取到正文里真有这个词的', async () => {
  const failed = (seq: number, text: string, code: string) => [event(seq - 1, 'tool/call', { callId: `c${seq}`, name: 'bash', arguments: '{}' }),
    event(seq, 'tool/result', { message: { role: 'tool', toolCallId: `c${seq}`, content: [{ type: 'text', text }], isError: true }, error: { code } })]
  const seqs = Array.from({ length: 20 }, (_, i) => 2 * i + 2)
  // 正文长过进索引的上限，词在最后：判断看的是整条正文
  const long = `${'这是一段很长的日志。'.repeat(1500)}ＥＡＣＣＥＳ`
  collect('s', [...seqs.flatMap(seq => failed(seq, '写不进去', 'EACCES')), ...failed(42, long, 'OTHER')])
  const search = new CorpusSearch([...seqs.map(seq => ({ sessionId: 's', seq, text: '写不进去 EACCES', field: 'tool-result' as const })), { sessionId: 's', seq: 42, text: 'EACCES OTHER', field: 'tool-result' }])
  search.indexedFields.push('tool-result')
  expect(seqsOf(await find('EACCES', search, { includeTools: true }))).toEqual([42])
})

/** 约 280 token 的一段，含给的词；几段之间空一行，切段时各成一段。 */
const paragraph = (words: string) => `${words}${'字'.repeat(450)}`
const tokensOf = (segments: readonly { text: string }[]) => segments.reduce((sum, s) => sum + estimateTokens(s.text), 0)

describe('挑段的文字量', () => {
  it('单条消息最多给 6000 token 的段，含词多的先留', async () => {
    const text = [...Array.from({ length: 40 }, () => paragraph('部署')), paragraph('部署缓存')].join('\n\n')
    const { messages: [message] } = await find('部署 缓存', talk(text))
    const { segments, segmentCount } = message!
    expect(segmentCount).toBe(41)
    expect(segments.map(s => s.segment)).toEqual([40, ...Array.from({ length: segments.length - 1 }, (_, i) => i)])
    expect(tokensOf(segments)).toBeLessThanOrEqual(6000)
    expect(tokensOf(segments)).toBeGreaterThan(6000 - 300)
  })

  it('一次检索挑够 10 万 token 之后，后面的消息给第 0 段，一条不丢', async () => {
    const text = [paragraph('开头没有要找的词'), ...Array.from({ length: 25 }, () => paragraph('部署'))].join('\n\n')
    const { messages } = await find('部署', talk(...Array.from({ length: 20 }, () => text)))
    expect(messages).toHaveLength(20)
    const picked = messages.filter(m => m.segments[0]!.matched.length > 0)
    const rest = messages.slice(picked.length)
    expect(tokensOf(picked.flatMap(m => m.segments))).toBeGreaterThanOrEqual(100_000)
    expect(tokensOf(picked.slice(0, -1).flatMap(m => m.segments))).toBeLessThan(100_000)
    expect(rest.length).toBeGreaterThan(0)
    for (const message of rest) expect(message).toMatchObject({ matched: ['部署'], segments: [{ segment: 0, matched: [] }] })
    expect(rest.every(m => m.segments.length === 1)).toBe(true)
  })

  it('缺词的消息先给含保留项的段，常见词中得再多也排在后面', async () => {
    const corpus = [...talkIn('a', [paragraph('common other'), paragraph('rare')].join('\n\n')), ...talkIn('b', 'common other'), ...talkIn('c', '无关')]
    const found = await find('common other rare nothing', corpus)
    expect(found.relaxation.terms).toEqual(['rare'])
    expect(found.messages[0]).toMatchObject({ sessionId: 'a', segments: [{ segment: 1, matched: ['rare'] }, { segment: 0, matched: ['common', 'other'] }] })
  })
})

describe('主批、补位和放宽', () => {
  it('有全部词都中的：它们是主批、排在前面，只中一部分的补在后面，补位条数就是它们的条数', async () => {
    const found = await find('部署 缓存', talk('部署', '部署缓存', '缓存', '缓存再部署', '只说部署', '先缓存后部署', '清缓存', '部署完了'))
    expect(found.messages.slice(0, 3).map(m => m.seq).sort()).toEqual([2, 4, 6])
    expect(found.messages.slice(3).map(m => m.seq).sort()).toEqual([1, 3, 5, 7, 8])
    expect(found.messages.map(m => m.tier)).toEqual([...Array(3).fill('all'), ...Array(5).fill('partial')])
    expect(found.fillCount).toBe(5)
    expect(found.messages[0]).toMatchObject({ matched: ['部署', '缓存'], matchedTermCount: 2 })
    expect(found.relaxation).toEqual({ isRelaxed: false, terms: [], commonTerms: [], counts: undefined, isLimited: false, partialMessages: 0 })
  })

  it('全部词都中的够 100 条：主批取 100 条，没有补位', async () => {
    // 宿主把全部词一起查时没有交回结果，逐词查才找到：主批过 100 条的同时也有只中一部分的
    const search = new class extends CorpusSearch {
      override async searchSessions(query: Parameters<CorpusSearch['searchSessions']>[0]) {
        const answer = await super.searchSessions(query)
        return query.terms.length > 1 ? { ...answer, hits: [] } : answer
      }
    }(Array.from({ length: 6 }, (_, i) => Array.from({ length: 21 }, (_, j) => ({ sessionId: `s${i}`, seq: j + 1, text: j === 0 ? '部署' : '部署缓存' }))).flat())
    const sessionIds = Array.from({ length: 6 }, (_, i) => `s${i}`)
    for (const id of sessionIds) collect(id, Array.from({ length: 21 }, (_, j) => user(j + 1, j === 0 ? '部署' : '部署缓存')))
    const found = await find('部署 缓存', search, { sessionIds })
    expect(found.messages).toHaveLength(100)
    expect(new Set(found.messages.map(m => m.tier))).toEqual(new Set(['all']))
    expect(found.fillCount).toBe(0)
  })

  it('只有一个词：没有补位，也不放宽', async () => {
    const found = await find('部署', talk('部署', '别的', '再部署'))
    expect(seqsOf(found).sort()).toEqual([1, 3])
    expect(found).toMatchObject({ fillCount: 0, relaxation: { isRelaxed: false } })
    expect(await find('缓存', talkIn('t', '部署'))).toMatchObject({ messages: [], fillCount: 0, relaxation: { isRelaxed: false } })
  })

  it('没有一条全部词都中：放宽，只中一部分的是主批，没有补位', async () => {
    const found = await find('部署 缓存 回滚', talk('部署', '缓存'))
    expect(seqsOf(found).sort()).toEqual([1, 2])
    expect(found).toMatchObject({ fillCount: 0, relaxation: { isRelaxed: true, terms: ['部署', '缓存'], commonTerms: [], counts: undefined, isLimited: false, partialMessages: 2 } })
    expect(found.messages.map(m => [m.tier, m.matchedTermCount])).toEqual([['partial', 1], ['partial', 1]])
  })

  it('放宽的主批最多 100 条', async () => {
    const corpus = Array.from({ length: 6 }, (_, i) => Array.from({ length: 20 }, (_, j) => ({ sessionId: `s${i}`, seq: j + 1, text: '部署' }))).flat()
    for (let i = 0; i < 6; i++) collect(`s${i}`, corpus.filter(m => m.sessionId === `s${i}`).map(m => user(m.seq, m.text)))
    const found = await find('部署 缓存', corpus)
    expect(found.messages).toHaveLength(100)
    expect(found).toMatchObject({ fillCount: 0, relaxation: { isRelaxed: true, isLimited: true, partialMessages: 100 } })
  })
})

describe('只中一部分词的怎么排', () => {
  it('保留项不超过 8 个：覆盖保留项多的在前，分数再高也越不过', async () => {
    const found = await find('alpha beta gamma', talk('alpha alpha alpha', `alpha beta ${'别的话'.repeat(40)}`))
    expect(seqsOf(found)).toEqual([2, 1])
    expect(found.messages[0]!.score).toBeLessThan(found.messages[1]!.score)
  })

  it('保留项是不常见又有命中的词：只中了常见词的不进候选', async () => {
    // 放行 4 个会话，命中 2 个就算常见
    const corpus = [{ sessionId: 'a', seq: 1, text: 'common other' }, { sessionId: 'b', seq: 1, text: 'common other' }, { sessionId: 'c', seq: 1, text: `rare ${'别的话'.repeat(40)}` }, { sessionId: 'd', seq: 1, text: '无关' }]
    for (const m of corpus) collect(m.sessionId, [user(m.seq, m.text)])
    const found = await find('common other rare nothing', corpus)
    expect(found.relaxation).toMatchObject({ isRelaxed: true, terms: ['rare'], commonTerms: ['common', 'other'] })
    expect(found.messages.map(m => [m.sessionId, m.matchedTermCount])).toEqual([['c', 1]])
  })

  it('有全中的消息时，只中了常见词的也不进补位', async () => {
    // 放行 10 个会话，命中 5 个就算常见
    const corpus = [...talkIn('a', 'common rare'), ...talkIn('b', 'rare'), ...talkIn('c', 'common'), ...'def'.split('').flatMap(id => talkIn(id, 'common')), ...'ghij'.split('').flatMap(id => talkIn(id, '无关'))]
    const found = await find('common rare', corpus)
    expect(found.messages.map(m => m.sessionId)).toEqual(['a', 'b'])
    expect(found).toMatchObject({ fillCount: 1, relaxation: { isRelaxed: false } })
  })

  it('各词都没单独查过、定不出保留项时，只中一部分词的照样是候选', async () => {
    // 宿主说 100 条都全中，就不再逐词查；正文里却只有其中一个词
    const corpus = Array.from({ length: 5 }, (_, i) => talkIn(`s${i}`, ...Array.from({ length: 20 }, () => 'alpha'))).flat().map(m => ({ ...m, text: 'alpha beta' }))
    const found = await find('alpha beta', corpus)
    expect(found.messages).toHaveLength(100)
    expect(found.relaxation).toMatchObject({ isRelaxed: true, terms: [], commonTerms: [] })
  })

  it('有命中的词都常见：保留命中会话最少的那一个，它不算剔掉的', async () => {
    const corpus = [['a', 'alpha'], ['b', 'alpha'], ['c', 'alpha'], ['d', 'beta'], ['e', 'beta']].map(([sessionId, text]) => ({ sessionId: sessionId!, seq: 1, text: text! }))
    for (const m of corpus) collect(m.sessionId, [user(m.seq, m.text)])
    const found = await find('alpha beta nothing', corpus)
    expect(found.relaxation).toMatchObject({ terms: ['beta'], commonTerms: ['alpha'] })
    expect(found.messages.map(m => m.sessionId)).toEqual(['d', 'e'])
  })

  it('保留项超过 8 个：照样按覆盖的保留项数排，中了常见词不加分', async () => {
    const rare = Array.from({ length: 9 }, (_, i) => `rare${'abcdefghi'[i]}`)
    const long = '别的话'.repeat(40)
    const texts: Record<string, string> = { a: 'common', b: 'common', c: `common rarea rareb rarec ${long}`, d: 'rarea rareb rarec', e: 'raree', f: rare.slice(5).join(' '), g: 'rared', h: 'common' }
    const corpus = Object.entries(texts).map(([sessionId, text]) => ({ sessionId, seq: 1, text }))
    for (const m of corpus) collect(m.sessionId, [user(m.seq, m.text)])
    const found = await find([...rare, 'common', 'nothing'].join(' '), corpus)
    expect(found.relaxation).toMatchObject({ isRelaxed: true, commonTerms: ['common'] })
    expect(found.relaxation.terms).toHaveLength(9)
    // f 覆盖四个保留项；c 和 d 都是三个，c 另外中了常见词、分数比 d 低
    expect(found.messages.map(m => m.sessionId).slice(0, 3)).toEqual(['f', 'd', 'c'])
    expect(found.messages.slice(0, 3).map(m => m.matchedTermCount)).toEqual([4, 3, 3])
  })

  it('保留项超过 8 个：覆盖保留项多的在前，分数再高也越不过', async () => {
    const rare = Array.from({ length: 9 }, (_, i) => `rare${'abcdefghi'[i]}`)
    const found = await find([...rare, 'nothing'].join(' '), talk('rarea '.repeat(5), `rareb rarec ${'别的话'.repeat(700)}`, ...rare.slice(3)))
    expect(found.relaxation.terms).toHaveLength(9)
    expect(found.messages[0]!.seq).toBe(2)
    expect(found.messages[0]!.score).toBeLessThan(found.messages[1]!.score)
  })
})

describe('打分', () => {
  it('分数按词的稀有程度、词频和消息长度算', async () => {
    const corpus = [{ sessionId: 's', seq: 1, text: 'alpha alpha gamma' }, { sessionId: 't', seq: 1, text: 'gamma' }]
    for (const m of corpus) collect(m.sessionId, [user(m.seq, m.text)])
    // 放行 7 个会话，命中 2 个的 gamma 不算常见
    const { messages } = await find('alpha gamma', corpus, { sessionIds: ['s', 't', 'u', 'v', 'w', 'x', 'y'] })
    expect(messages.map(m => m.sessionId)).toEqual(['s', 't'])
    expect(messages[0]!.score).toBeCloseTo(3.708625061703523, 10)
    expect(messages[1]!.score).toBeCloseTo(1.9360996277652043, 10)
  })

  it('都全中时分数高的在前；同分按宿主返回的先后', async () => {
    collect('s', [user(1, 'alpha 说了一次，后面都是别的'), user(2, 'alpha alpha alpha alpha 别的别的'), user(3, 'alpha 说了一次，后面都是别的')])
    const corpus = [3, 1, 2].map(seq => ({ sessionId: 's', seq, text: 'alpha' }))
    expect(seqsOf(await find('alpha', corpus))).toEqual([2, 3, 1])
  })

  it('一个词最多按出现 50 次算', async () => {
    expect(seqsOf(await find('alpha', talk('alpha '.repeat(50) + 'other '.repeat(10), 'alpha '.repeat(60))))).toEqual([1, 2])
    expect(seqsOf(await find('alpha', talkIn('t', 'alpha '.repeat(49) + 'other '.repeat(11), 'alpha '.repeat(60))))).toEqual([2, 1])
  })

  it('没有单独查过的词按命中一个会话算；宿主报没有会话命中、正文里却有的也是', async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `s${i}`)
    const corpus = ids.flatMap(sessionId => Array.from({ length: 20 }, (_, i) => ({ sessionId, seq: i + 1, text: 'alpha beta' })))
    for (const id of ids) collect(id, Array.from({ length: 20 }, (_, i) => user(i + 1, 'alpha beta')))
    // 每个词 ln(1 + 5 / 1) × 1 × 2.2 / (1 + 1.2)，消息都一样长
    const unasked = await find('alpha beta', corpus)
    expect(unasked.messages).toHaveLength(100)
    expect(unasked.messages[0]!.score).toBeCloseTo(3.58351893845611, 10)
    collect('t', [user(1, 'alpha beta')])
    const unseen = await find('alpha beta', [{ sessionId: 't', seq: 1, text: 'alpha' }])
    // 每个词 ln(1 + 1 / 1)
    expect(unseen.messages).toMatchObject([{ tier: 'all' }])
    expect(unseen.messages[0]!.score).toBeCloseTo(1.386294361119891, 10)
  })
})

describe('读取时的变动', () => {
  const corpus = () => [...talkIn('s', '部署到测试环境'), ...talkIn('t', '部署到生产环境')]
  /** 最后一次宿主查询给结果之前做一件事；那时前面的命中都判过了。 */
  const during = (messages: CorpusMessage[], change: () => void) => {
    const search = new CorpusSearch(messages)
    search.beforeAnswer = () => { if (search.askedFields.length === 3) change() }
    return search
  }

  it('判过可以返回的命中、读正文时都不在了：没有候选，说明是读取时有变动', async () => {
    const search = during(corpus(), () => { db.removeSession('s'); db.removeSession('t') })
    expect(await find('部署', search, { sessionIds: ['s', 't'] })).toMatchObject({ messages: [], isRereadEmpty: true })
  })

  it('只有一部分不在了：其余照常给，不算有变动', async () => {
    const found = await find('部署', during(corpus(), () => { db.removeSession('s') }), { sessionIds: ['s', 't'] })
    expect(found.messages.map(m => m.sessionId)).toEqual(['t'])
    expect(found.isRereadEmpty).toBe(false)
  })

  it('命中全是按收录规则不收的：没有候选，不算读取时有变动', async () => {
    collect('s', [event(1, 'turn/end'), event(2, 'turn/end')])
    expect(await find('部署', [{ sessionId: 's', seq: 1, text: '部署' }])).toMatchObject({ messages: [], isRereadEmpty: false, incomplete: [] })
  })

  it('等宿主查询时记录库换了代：这一路不可用', async () => {
    expect(await look('部署', during(corpus(), () => { db.completeBuild(prepare(2)) }), { sessionIds: ['s', 't'] })).toEqual({ kind: 'unavailable' })
  })
})

describe('交给上层的其余几样', () => {
  it('检索项去重；给一段文字算命中项时用和挑段相同的规整，按子串算', async () => {
    const found = await find('ｄｅｐｌｏｙ 缓存 deploy', talk('deploy 缓存'))
    expect(found.terms).toEqual(['deploy', '缓存'])
    expect(found.matchedTerms('REDEPLOYED')).toEqual(['deploy'])
    expect(found.matchedTerms('清掉缓存，Ｄeploy')).toEqual(['deploy', '缓存'])
    expect(found.matchedTerms('别的')).toEqual([])
    expect(found.termGroups()).toHaveLength(3)
  })

  it('没查全的原因、工具输出没有索引、分词器状态原样交回', async () => {
    const search = new CorpusSearch(talk('部署'))
    search.partial.add('s')
    expect(await find('部署', search, { includeTools: true })).toMatchObject({ incomplete: ['session-incomplete'], isToolOutputUnindexed: true, isTokenizerDegraded: false })
    expect(await find('部署', new CorpusSearch([]))).toMatchObject({ messages: [], incomplete: [], isToolOutputUnindexed: false })
  })

  it('查询只用前 2048 个码点，交回的是截断后的', async () => {
    const found = await find(`${'😀'.repeat(2045)}部署缓存`, talk('部署'))
    expect([...found.query]).toHaveLength(2048)
    expect(found.query.endsWith('部署缓')).toBe(true)
  })

  it('一个检索项都没有：没有候选，也不发查询', async () => {
    const search = new CorpusSearch(talk('部署'))
    expect(await find('，。！', search, { sessionIds: ['s', 'now'] })).toMatchObject({ terms: [], messages: [], fillCount: 0, excludedInContext: 0, relaxation: { isRelaxed: false }, incomplete: [] })
    expect(search.askedFields).toEqual([])
  })

  it('一条全中的都没有时，交回一条都没命中的词；没单独查过、没查成的词不算在内', async () => {
    expect((await find('部署 缓存 回滚', talk('部署'))).relaxation).toMatchObject({ isRelaxed: true, terms: ['部署'], unmatchedTerms: ['缓存', '回滚'], counts: undefined })
    expect((await find('缓存', talkIn('t', '部署'))).relaxation).toMatchObject({ isRelaxed: false, unmatchedTerms: ['缓存'] })
    expect((await find('部署 缓存', talkIn('u', '部署缓存', '部署'))).relaxation.unmatchedTerms).toBeUndefined()
    expect((await find('部署 缓存', [], { deadline: Date.now() - 1 })).relaxation).toMatchObject({ unmatchedTerms: [], terms: [] })
  })

  /** 一条没进候选的消息，按段给正文。 */
  const segmentsOf = (...texts: string[]) => texts.map((text, segment) => ({ sessionId: 't', seq: 1, turnSeq: 0, segment, speaker: 'user' as const, at: undefined, text }))

  it('没有一条全中时，正文里有两个以上查询词的算宿主漏给的命中', async () => {
    const { missedHit } = await find('deploy 部署 缓存', talk('部署'))
    expect(missedHit!(segmentsOf('先部署，再清缓存'))).toMatchObject({ matched: ['部署', '缓存'], segments: [{ matched: ['部署', '缓存'] }] })
    expect(missedHit!(segmentsOf('Ｄeploy 的缓存'))).toMatchObject({ matched: ['deploy', '缓存'] })
    expect(missedHit!(segmentsOf('只提缓存'))).toBeUndefined()
  })

  it('宿主漏给的命中只挑含词的段，含词多的在前；两个词分在两段里也算；词被切段切开时给切口两侧的段', async () => {
    const { missedHit } = await find('deploy 部署 缓存', talk('部署'))
    expect(missedHit!(segmentsOf('背景', '清缓存', '背景', '部署后 deploy'))!.segments).toMatchObject([{ segment: 3, matched: ['deploy', '部署'] }, { segment: 1, matched: ['缓存'] }])
    expect(missedHit!(segmentsOf('背景', '部署，先 dep', 'loy'))!.segments).toMatchObject([{ segment: 1, matched: ['deploy', '部署'] }, { segment: 2, matched: ['deploy'] }])
  })

  it('有全中的消息、或只有一个词时，不判宿主漏给的命中', async () => {
    expect((await find('部署 缓存', talk('部署缓存'))).missedHit).toBeUndefined()
    expect((await find('部署', talkIn('t', '部署'))).missedHit).toBeUndefined()
  })

  it('读不出当前会话有哪些消息在上下文里：打分的放行会话数不含它，也不去数上下文里的命中', async () => {
    const [a, b] = [talkIn('s', '部署'), talkIn('t', '缓存')]
    const evidence = createDialogueEvidence(db).open()
    if (evidence.status === 'none') throw new Error('没有库')
    const search = new CorpusSearch([...a, ...b])
    const lookup = await createHostCandidates({ search, tokenizer: async () => tokenizer }).prepare()
    const found = await lookup({ query: '部署', sessionIds: ['s', 't', 'now'], includeTools: false, evidence, currentSessionId: 'now', deadline: Date.now() + 60_000, contextFilter: { excludeMessages: undefined, isInContext: m => m.sessionId === 'now' } })
    // ln(1 + 2 / 1) × 1
    expect((found as DialogueCandidates).messages[0]!.score).toBeCloseTo(1.0986122886681098, 10)
    expect(search.within.map(q => q.sessionId)).toEqual(['s'])
  })
})

describe('当前会话里还在上下文里的命中', () => {
  const current = { currentSessionId: 's', sessionIds: ['s'] }

  it('不列出，另数条数：全部词一起查、不限序号范围、条数用单次上限', async () => {
    const search = new CorpusSearch(talk('部署缓存', '部署', '部署缓存', '缓存部署'))
    const found = await find('部署 缓存', search, { ...current, inContextSeqs: [2, 3, 4] })
    expect(seqsOf(found)).toEqual([1])
    expect(found).toMatchObject({ excludedInContext: 2, isExcludedAtLeast: false })
    const counting = search.within.filter(q => q.seqRange === undefined)
    expect(counting).toMatchObject([{ sessionId: 's', terms: ['部署', '缓存'], limit: 100 }])
  })

  it('宿主还有更多：交代只是至少这么多', async () => {
    const search = new CorpusSearch(talk('部署', '部署', '部署', '部署'))
    search.maxLimit = 3
    expect(await find('部署', search, { ...current, inContextSeqs: [2, 3, 4] })).toMatchObject({ excludedInContext: 2, isExcludedAtLeast: true })
  })

  /** 跨会话查询还没轮到当前会话（宿主的索引在后台补），单查它时才补齐。 */
  const behind = (messages: CorpusMessage[]) => {
    const search = new CorpusSearch(messages)
    const across = search.searchSessions.bind(search)
    search.searchSessions = query => across({ ...query, excludeSessionIds: [...query.excludeSessionIds, 's'] })
    return search
  }

  it('跨会话查询没给当前会话：单查它找到的、不在上下文里的消息照样是候选，和别的会话的一起打分；不多发查询', async () => {
    const search = behind([...talk('部署缓存', '部署', '部署缓存 部署缓存', '缓存部署'), ...talkIn('t', '这里说的是别的事，顺带提到部署和缓存')])
    const found = await find('部署 缓存', search, { currentSessionId: 's', sessionIds: ['s', 't'], inContextSeqs: [4] })
    expect(found.messages.map(m => `${m.sessionId}#${m.seq}`)).toEqual(['s#3', 's#1', 't#1'])
    expect(found).toMatchObject({ excludedInContext: 1, relaxation: { isRelaxed: false } })
    expect(search.within.filter(q => q.sessionId === 's')).toHaveLength(1)
  })

  it('单查当前会话找到的最多取 20 条，和每个会话取的一样多；仍在上下文里的、记录库按规则不收的不占', async () => {
    const texts = Array.from({ length: 30 }, () => '部署')
    const search = behind([...talk(...texts), { sessionId: 's', seq: 0, text: '部署' }].sort((a, b) => a.seq - b.seq))
    expect(seqsOf(await find('部署', search, { ...current, inContextSeqs: [1, 2] }))).toEqual(Array.from({ length: 20 }, (_, i) => i + 3))
    // 跨会话查询给了当前会话、已经进去取过 20 条的，不再多取
    expect((await find('部署', new CorpusSearch(texts.map((text, i) => ({ sessionId: 's', seq: i + 1, text }))), current)).messages).toHaveLength(20)
  })

  it('单查当前会话找到的消息记录库还没收到：不给，算没查全', async () => {
    const search = behind([...talk('别的'), { sessionId: 's', seq: 9, text: '部署' }])
    expect(await find('部署', search, current)).toMatchObject({ messages: [], incomplete: ['not-caught-up'] })
  })

  it('当前会话不在放行清单里：不数', async () => {
    const search = new CorpusSearch([...talk('部署'), ...talkIn('t', '部署')])
    expect(await find('部署', search, { currentSessionId: 's', sessionIds: ['t'], inContextSeqs: [1] })).toMatchObject({ excludedInContext: 0 })
    expect(search.within.map(q => q.sessionId)).toEqual(['t'])
  })

  it('这个会话的历史没法全搜：跨会话查询没找到它，也算没查全', async () => {
    const search = new CorpusSearch(talk('部署'))
    search.partial.add('s')
    expect(await find('缓存', search, current)).toMatchObject({ messages: [], incomplete: ['session-incomplete'] })
  })
})
