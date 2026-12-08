import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSameAsMemory } from '../src/search/memory-quotes.ts'
import { EXPANSION_FAILED_NOTE } from '../src/tools/query-expansion.ts'
import { intakeOf, type DialogueRow } from '../src/search/dialogue-intake.ts'
import { dialogueTerms, hasAllTerms, rankSegments } from '../src/search/dialogue-rank.ts'
import { dialogueTokenizer, type DialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import { isOwnEvent, messageText, sourceKindOf, turnOf } from '../src/session-log.ts'
import { estimateTokens } from '../src/snapshot.ts'
import * as fixture from './fixtures/dialogue-eval.ts'
import type { EvalSession } from './fixtures/dialogue-eval.ts'
import * as shapes from './fixtures/dialogue-eval-shapes.ts'
import * as recorded from './fixtures/dialogue-eval-recorded.ts'
import * as expansions from './fixtures/dialogue-eval-expansions.ts'
import { answerPosition, expansionFateOf, expansionReplay, isAnswerGiven, mainSet, runOne, setup, skipTier, withExpansion } from '../scripts/eval-dialogue.ts'

const { DIALOGUE_EVAL_SESSIONS: sessions, DIALOGUE_EVAL_MEMORIES: memories,
  DIALOGUE_EVAL_QUERIES: queries, DIALOGUE_EVAL_CATEGORIES: categories } = fixture
const collected = () => sessions.flatMap(({ log }) => {
  const result = intakeOf(log, -1)
  expect(result.kind).toBe('rows')
  return result.kind === 'rows' ? result.rows : []
})
const sessionOf = (id: string) => sessions.find(({ log }) => log.header.id === id)!.log

describe('中文原话评测夹具', () => {
  it('每份会话轮次完整且时间序号递增，收录总量在规定范围内', () => {
    expect(sessions.length).toBeGreaterThanOrEqual(12)
    expect(new Set(sessions.map(({ log }) => log.header.id)).size).toBe(sessions.length)
    for (const { log } of sessions) {
      expect(log.header.isSeeded).toBe(false)
      expect(log.inheritedEventCount).toBe(0)
      let inTurn = false
      let count = 0
      for (const [index, event] of log.events.entries()) {
        expect(Number.isSafeInteger(event.seq)).toBe(true)
        expect(Number.isFinite(event.time)).toBe(true)
        if (index > 0) {
          expect(event.seq!).toBeGreaterThan(log.events[index - 1].seq!)
          expect(event.time!).toBeGreaterThan(log.events[index - 1].time!)
        }
        if (event.type === 'turn/start') {
          expect(inTurn).toBe(false)
          inTurn = true
          count++
        } else {
          expect(inTurn).toBe(true)
          if (event.type === 'turn/end') inTurn = false
        }
      }
      expect(inTurn).toBe(false)
      expect(count).toBeGreaterThanOrEqual(6)
      expect(count).toBeLessThanOrEqual(20)
    }
    const rows = collected()
    expect(rows.length).toBeGreaterThanOrEqual(600)
    expect(rows.length).toBeLessThanOrEqual(1200)
    for (const values of [sessions, queries]) {
      const ratio = values.filter(value => value.scene === 'work').length / values.length
      expect(ratio).toBeGreaterThanOrEqual(0.5)
      expect(ratio).toBeLessThanOrEqual(0.7)
    }
  })

  it('每类至少五题且总量合规，答案和干扰项都指向收录消息', () => {
    const rows = collected()
    expect(queries.length).toBe(73)
    expect(queries.length).toBeLessThanOrEqual(80)
    expect(new Set(queries.map(query => query.id)).size).toBe(queries.length)
    for (const category of categories) expect(queries.filter(query => query.category === category).length).toBeGreaterThanOrEqual(5)
    for (const query of queries) {
      expect(categories).toContain(query.category)
      expect(query.query.trim().length).toBeGreaterThan(0)
      if (query.category === 'no-answer') expect(query.answers).toEqual([])
      else expect(query.answers.length).toBeGreaterThan(0)
      if (query.category === 'cross-word') expect(query.distractors!.length).toBeGreaterThan(0)
      for (const ref of [...query.answers, ...query.distractors ?? []]) {
        expect(rows.some(row => row.sessionId === ref.sessionId && row.seq === ref.seq)).toBe(true)
        expect(sessions.find(({ log }) => log.header.id === ref.sessionId)!.scene).toBe(query.scene)
      }
    }
  })

  it('记忆出处属于自己的事件，补找答案位于锚前一到四轮', () => {
    expect(new Set(memories.map(memory => memory.id)).size).toBe(memories.length)
    for (const memory of memories) {
      const log = sessionOf(memory.sessionId)
      expect(log).toBeDefined()
      expect(memory.eventRange[0]).toBeLessThanOrEqual(memory.eventRange[1])
      for (const seq of memory.eventRange) expect(log.events.some(event => event.seq === seq && isOwnEvent(log, event) === true)).toBe(true)
    }
    for (const query of queries.filter(query => ['before-anchor', 'near-verbatim'].includes(query.category))) {
      const memory = memories.find(memory => memory.id === query.anchorMemoryId)!
      expect(memory).toBeDefined()
      const log = sessionOf(memory.sessionId)
      const turns = log.events.filter(event => event.type === 'turn/start').map(event => event.seq!)
      for (const answer of query.answers) {
        expect(answer.sessionId).toBe(memory.sessionId)
        if (query.category === 'before-anchor') {
          expect(answer.seq).toBeLessThan(memory.eventRange[0])
          const distance = turnOf(memory.eventRange[0], turns)! - turnOf(answer.seq, turns)!
          expect(distance).toBeGreaterThanOrEqual(1)
          expect(distance).toBeLessThanOrEqual(4)
        } else if (!query.id.startsWith('near-verbatim-boundary-')) {
          const text = messageText(log.events.find(event => event.seq === answer.seq)!)!.text
          const normalize = (value: string) => value.replace(/[，。！、；\s]/gu, '')
          expect(normalize(text)).toBe(normalize(memory.body))
        }
      }
    }
  })

  it('四道临界负例只差指定值或独有句，原话不能判成重复', () => {
    const cases = [
      ['120', '121'], ['林舟', '林周'], ['staging', 'production'], ['另须保留纸质签收单。', ''],
    ]
    const boundary = queries.filter(q => q.id.startsWith('near-verbatim-boundary-'))
    expect(boundary).toHaveLength(4)
    expect(memories).toHaveLength(14)
    expect(queries.filter(q => q.category === 'near-verbatim')).toHaveLength(9)
    for (const [i, query] of boundary.entries()) {
      const ref = query.answers[0]!
      const text = messageText(sessionOf(ref.sessionId).events.find(e => e.seq === ref.seq)!)!.text
      const memory = memories.find(m => m.id === query.anchorMemoryId)!
      expect(text).toContain(cases[i]![0])
      expect(text.replace(cases[i]![0], cases[i]![1])).toBe(memory.body)
      expect(isSameAsMemory(text, memory.body)).toBe(false)
    }
  })

  it('注入上下文、委派任务和正常长工具结果存在且全部排除', () => {
    const rows = collected()
    const counts = { context: 0, delegation: 0, longTool: 0 }
    for (const { log } of sessions) {
      const delegated = log.header.delegationDepth === 1
        ? log.events.find(event => sourceKindOf(event) === 'user') : undefined
      for (const event of log.events) {
        const context = sourceKindOf(event) === 'runtime-context'
        const message = messageText(event)
        const longTool = event.type === 'tool/result' && estimateTokens(message!.text) > 300
          && (event.data as { message: { isError: boolean } }).message.isError === false
        if (context) counts.context++
        if (event === delegated) counts.delegation++
        if (longTool) counts.longTool++
        if (context || event === delegated || longTool) {
          expect(rows.some(row => row.sessionId === log.header.id && row.seq === event.seq)).toBe(false)
        }
      }
    }
    for (const count of Object.values(counts)) expect(count).toBeGreaterThan(0)
  })

  it('长消息题覆盖后半段和非末条正文，工具题覆盖长报错与短结果', () => {
    const allEvents = sessions.flatMap(({ log }) => log.events)
    expect(allEvents.filter(event => event.type === 'assistant/message' && estimateTokens(messageText(event)!.text) > 300).length).toBeGreaterThanOrEqual(4)
    let tailCount = 0
    let middleCount = 0
    const toolKinds = new Set<string>()
    for (const query of queries) {
      if (!['long-message', 'tool-result'].includes(query.category)) continue
      for (const answer of query.answers) {
        const log = sessionOf(answer.sessionId)
        const event = log.events.find(event => event.seq === answer.seq)!
        const text = messageText(event)!.text
        if (query.category === 'long-message') {
          expect(event.type).toBe('assistant/message')
          if (estimateTokens(text) > 300 && text.indexOf(query.query) > text.length / 2) tailCount++
          const nextEnd = log.events.find(e => e.seq! > answer.seq && e.type === 'turn/end')!.seq!
          if (log.events.some(e => e.seq! > answer.seq && e.seq! < nextEnd && e.type === 'assistant/message')) middleCount++
        } else {
          expect(event.type).toBe('tool/result')
          if (estimateTokens(text) > 300) {
            expect((event.data as { message: { isError: boolean } }).message.isError).toBe(true)
            toolKinds.add('long-error')
          } else toolKinds.add('short')
        }
      }
    }
    expect(tailCount).toBeGreaterThanOrEqual(2)
    expect(middleCount).toBeGreaterThan(0)
    expect([...toolKinds].sort()).toEqual(['long-error', 'short'])
  })

  it('全角题规范化后能对上原文，跨词题同时包含真答案和字面干扰', () => {
    const textOf = (ref: { sessionId: string; seq: number }) =>
      messageText(sessionOf(ref.sessionId).events.find(event => event.seq === ref.seq)!)!.text
    for (const query of queries) {
      if (query.category === 'fullwidth') {
        const text = textOf(query.answers[0])
        expect(text).not.toContain(query.query)
        expect(text.normalize('NFKC')).toContain(query.query.normalize('NFKC'))
      }
      if (query.category === 'cross-word') {
        for (const ref of [...query.answers, ...query.distractors!]) expect(textOf(ref)).toContain(query.query)
        for (const ref of query.distractors!) expect(query.answers).not.toContainEqual(ref)
      }
    }
  })

  it('无答案题中的排除材料确实存在，但其关键文字不进入检索库', () => {
    const rows = collected()
    for (const phrase of ['宿主注入的环境标记', '委派任务验收编号', '露营清点暗格编号']) {
      expect(queries.some(query => query.category === 'no-answer' && query.query === phrase)).toBe(true)
      expect(JSON.stringify(sessions)).toContain(phrase)
      expect(rows.some(row => row.text.includes(phrase))).toBe(false)
    }
  })

  it('每个答案都带能判定答案已给出的一句话，且这句话出自答案消息正文', () => {
    for (const query of queries) for (const answer of query.answers) {
      expect(answer.answerText.trim().length).toBeGreaterThan(0)
      expect(messageText(sessionOf(answer.sessionId).events.find(event => event.seq === answer.seq)!)!.text).toContain(answer.answerText)
    }
  })

  it('全部导出字符串不含本机路径或密钥前缀', () => {
    const strings = (value: unknown): string[] => typeof value === 'string' ? [value]
      : value !== null && typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)]) : []
    const forbidden = new RegExp(['/' + 'Users/', '/' + 'home/', 's' + 'k-'].join('|'))
    for (const value of [...strings(fixture), ...strings(recorded), ...strings(expansions)]) expect(value).not.toMatch(forbidden)
  })

  it('录下的扩查每条请求摘要是 16 位十六进制且互不重复，同一请求不会有两份回答', () => {
    const requests = expansions.DIALOGUE_EVAL_EXPANSIONS.map(entry => entry.request)
    expect(requests.length).toBeGreaterThan(0)
    for (const request of requests) expect(request).toMatch(/^[0-9a-f]{16}$/)
    expect(new Set(requests).size).toBe(requests.length)
  })

  it('录下的调用恰好六十条，整句两类的十道题各六条，查询非空、来源只取三种或不写', () => {
    const calls = recorded.DIALOGUE_EVAL_RECORDED_CALLS
    const ids = queries.filter(q => q.category === 'before-anchor' || q.category === 'paraphrase').map(q => q.id)
    expect(ids).toHaveLength(10)
    expect(calls).toHaveLength(60)
    for (const id of ids) expect(calls.filter(call => call.questionId === id)).toHaveLength(6)
    for (const call of calls) {
      expect(ids).toContain(call.questionId)
      for (const search of call.searches) {
        expect(search.query.trim().length).toBeGreaterThan(0)
        expect([undefined, 'memory', 'dialogue', 'both']).toContain(search.source)
      }
    }
  })

  it('整句两类的题带用户原问题且与手写整句相同，其余题不带', () => {
    for (const query of queries) {
      if (query.category === 'before-anchor' || query.category === 'paraphrase') expect(query.question).toBe(query.query)
      else expect(query).not.toHaveProperty('question')
    }
  })

  it('主集合是五十八道关键词题加 before-anchor 三十八条、paraphrase 四十一条录下的查询，手写整句和缺词题一道都不在里面', () => {
    const main = mainSet
    expect(main).toHaveLength(137)
    expect(main.filter(q => !recorded.isSentenceQuestion(q))).toEqual(queries.filter(q => !recorded.isSentenceQuestion(q) && q.category !== 'missing-term'))
    expect(main.filter(q => q.category === 'before-anchor')).toHaveLength(38)
    expect(main.filter(q => q.category === 'paraphrase')).toHaveLength(41)
    const ids = main.map(q => q.id)
    for (const control of queries.filter(recorded.isSentenceQuestion)) {
      expect(ids).not.toContain(control.id)
      const own = ids.filter(id => id.startsWith(`${control.id}/`))
      expect(own.length).toBeGreaterThan(0)
      expect(own).toEqual(own.map((_, i) => `${control.id}/r${i + 1}`))
    }
  })

  it('按次统计：没调检索的和只查记忆的不进分母，一次调用里任一条查询给出就算给出，只查记忆的查询不拿去判', () => {
    const calls: recorded.RecordedCall[] = [
      { questionId: 'q', searches: [{ query: '甲', source: 'both' }] },
      { questionId: 'q', searches: [] },
      { questionId: 'q', searches: [{ query: '丙', source: 'memory' }] },
      { questionId: 'q', searches: [{ query: '丁' }, { query: '戊', source: 'dialogue' }] },
      { questionId: 'other', searches: [{ query: '甲' }] },
    ]
    const asked: string[] = []
    const counts = recorded.perCallOf(calls, 'q', query => {
      asked.push(query)
      return query === '甲' || query === '戊'
    })
    expect(counts).toEqual({ calls: 4, noSearch: 1, memoryOnly: 1, denominator: 2, given: 2 })
    expect(asked).not.toContain('丙')
  })

  it('缺词题五道：三到四个关键词里有一个在库里零命中，其余词都命中答案消息，没有另一条消息含其余全部词', async () => {
    const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
    expect(tokenizer.degraded).toBe(false)
    const rows = collected()
    const isHit = (text: string, word: string) => rankSegments([{ text }], word, tokenizer)[0]!.matched.length > 0
    const messageOf = (ref: { sessionId: string; seq: number }) => JSON.stringify([ref.sessionId, ref.seq])
    const missing = queries.filter(q => q.category === 'missing-term')
    expect(missing).toHaveLength(5)
    for (const query of missing) {
      const words = query.query.split(' ')
      expect(words.length).toBeGreaterThanOrEqual(3)
      expect(words.length).toBeLessThanOrEqual(4)
      expect(dialogueTerms(query.query, tokenizer)).toHaveLength(words.length)
      const absent = words.filter(word => !rows.some(row => isHit(row.text, word)))
      expect(absent).toHaveLength(1)
      // 回退分词按二元组查，字面上也不能出现。
      expect(rows.some(row => row.text.normalize('NFKC').toLowerCase().includes(absent[0]!.normalize('NFKC').toLowerCase()))).toBe(false)
      const present = words.filter(word => word !== absent[0])
      expect(query.answers).toHaveLength(1)
      const answer = messageOf(query.answers[0]!)
      const hasAll = (message: string) => present.every(word => rows.some(row => messageOf(row) === message && isHit(row.text, word)))
      expect(hasAll(answer)).toBe(true)
      expect([...new Set(rows.map(messageOf))].filter(message => message !== answer && hasAll(message))).toEqual([])
    }
  })
})

describe('原话评测的形状样例', () => {
  const { DIALOGUE_SHAPE_SESSIONS: shapeSessions, DIALOGUE_SHAPE_QUERIES: shapeQueries, DIALOGUE_SHAPE_CATEGORIES: shapeCategories } = shapes
  let tokenizer: DialogueTokenizer
  let rows: DialogueRow[]
  beforeAll(async () => {
    tokenizer = await dialogueTokenizer({ log: { warn() {} } })
    rows = shapeSessions.flatMap(({ log }) => {
      const result = intakeOf(log, -1)
      if (result.kind !== 'rows') throw new Error('形状样例的会话应整份收录')
      return result.rows
    })
  })
  const isSame = (a: { sessionId: string; seq: number }, b: { sessionId: string; seq: number }) => a.sessionId === b.sessionId && a.seq === b.seq
  const segmentsOf = (ref: { sessionId: string; seq: number }) => rows.filter(row => isSame(row, ref)).sort((a, b) => a.segment - b.segment)
  const matchedOf = (segment: DialogueRow, query: string) => rankSegments([segment], query, tokenizer)[0]!
  /** 单个检索项在这一段里是整词命中（all）、只靠二元组拼出（substring）还是没出现（partial）。 */
  const termTier = (segment: DialogueRow, term: string) => matchedOf(segment, term).tier
  const ofCategory = (category: (typeof shapeCategories)[number]) => shapeQueries.filter(q => q.category === category)

  it('用的是带词典的分词器，整词和二元组命中分得开', () => {
    expect(tokenizer.degraded).toBe(false)
  })

  it('每类至少三题、办公和日常都有，答案消息都收录了且答案句出自答案消息正文', () => {
    expect(new Set(shapeQueries.map(q => q.id)).size).toBe(shapeQueries.length)
    for (const category of shapeCategories) expect(ofCategory(category).length).toBeGreaterThanOrEqual(3)
    expect(new Set(shapeQueries.map(q => q.scene))).toEqual(new Set(['work', 'daily']))
    expect(new Set(shapeSessions.map(({ log }) => log.header.id)).size).toBe(shapeSessions.length)
    for (const query of shapeQueries) {
      expect(query.answers.length).toBeGreaterThan(0)
      for (const answer of query.answers) {
        const event = shapeSessions.find(({ log }) => log.header.id === answer.sessionId)!.log.events.find(e => e.seq === answer.seq)!
        expect(messageText(event)!.text).toContain(answer.answerText)
        expect(segmentsOf(answer).length).toBeGreaterThan(0)
      }
    }
  })

  it('答案在命中消息内部：第一段含全部检索项，答案句所在的后面那段一个检索项都不含', () => {
    for (const query of ofCategory('tail-in-message')) {
      const segments = segmentsOf(query.answers[0]!)
      expect(segments.length).toBeGreaterThanOrEqual(3)
      expect(hasAllTerms(matchedOf(segments[0]!, query.query).tier)).toBe(true)
      const at = segments.findIndex(s => s.text.includes(query.answers[0]!.answerText))
      expect(at).toBeGreaterThanOrEqual(1)
      expect(matchedOf(segments[at]!, query.query).matched).toEqual([])
    }
  })

  it('检索项分散在同一条消息的不同段：没有哪段全中，都预期给得出；库里别处有全中段和没有的两种都有', () => {
    const kinds = new Set<boolean>()
    for (const query of ofCategory('spread-in-message')) {
      const answer = query.answers[0]!
      const segments = segmentsOf(answer)
      expect(segments.length).toBeGreaterThanOrEqual(2)
      for (const segment of segments) expect(hasAllTerms(matchedOf(segment, query.query).tier)).toBe(false)
      const union = new Set(segments.flatMap(s => matchedOf(s, query.query).matched))
      expect([...union].sort()).toEqual([...dialogueTerms(query.query, tokenizer)].sort())
      const elsewhere = rows.filter(row => !isSame(row, answer) && hasAllTerms(matchedOf(row, query.query).tier))
      expect(query.expectAbsent).toBeUndefined()
      kinds.add(elsewhere.length > 0)
    }
    expect([...kinds].sort()).toEqual([false, true])
  })

  it('答案在命中消息后面那条长回答的中部，答案消息一个检索项都不含，预期给不出', () => {
    for (const query of ofCategory('neighbor-far')) {
      expect(query.expectAbsent).toBe(true)
      const answer = query.answers[0]!
      const segments = segmentsOf(answer)
      expect(segments.length).toBeGreaterThanOrEqual(3)
      for (const segment of segments) expect(matchedOf(segment, query.query).matched).toEqual([])
      const at = segments.findIndex(s => s.text.includes(answer.answerText))
      expect(at).toBeGreaterThan(0)
      expect(at).toBeLessThan(segments.length - 1)
      const previous = rows.filter(row => row.sessionId === answer.sessionId && row.seq < answer.seq).map(row => row.seq).reduce((a, b) => Math.max(a, b))
      expect(segmentsOf({ sessionId: answer.sessionId, seq: previous }).some(s => hasAllTerms(matchedOf(s, query.query).tier))).toBe(true)
    }
  })

  it('命中连成一串：同一会话连着至少五条消息全中，另一个会话另有一条全中的消息，两条都是答案', () => {
    for (const query of ofCategory('chain')) {
      const [first, other] = query.answers
      expect(query.answers).toHaveLength(2)
      expect(other!.sessionId).not.toBe(first!.sessionId)
      const isFull = (ref: { sessionId: string; seq: number }) => segmentsOf(ref).some(s => hasAllTerms(matchedOf(s, query.query).tier))
      expect(isFull(other!)).toBe(true)
      const seqs = [...new Set(rows.filter(row => row.sessionId === first!.sessionId).map(row => row.seq))].sort((a, b) => a - b)
      let run = 0
      let longest = 0
      let includesFirst = false
      for (const seq of seqs) {
        run = isFull({ sessionId: first!.sessionId, seq }) ? run + 1 : 0
        if (seq === first!.seq) includesFirst = run > 0
        longest = Math.max(longest, run)
      }
      expect(longest).toBeGreaterThanOrEqual(5)
      expect(includesFirst).toBe(true)
    }
  })

  it('一条消息里一段整词命中一个检索项、另一段只靠二元组命中另一个，没有哪段两个都有', () => {
    for (const query of ofCategory('mixed-match')) {
      const [whole, part] = dialogueTerms(query.query, tokenizer)
      const segments = segmentsOf(query.answers[0]!)
      expect(segments.some(s => termTier(s, whole!) === 'all' && termTier(s, part!) === 'partial')).toBe(true)
      expect(segments.some(s => termTier(s, part!) === 'substring' && termTier(s, whole!) === 'partial')).toBe(true)
      for (const segment of segments) expect(hasAllTerms(matchedOf(segment, query.query).tier)).toBe(false)
    }
  })

  /**
   * 每条消息只去掉指定给它的句子、每句只去一次，再列出仍含某道题检索项的消息，每条写成「会话/序号 题号 命中的检索项」。
   * 同一句出现在别的消息、别的会话，或在本消息里多出现一次，都留在其余文字里被查出来。
   */
  const leaksOf = (sessions: readonly EvalSession[]) => {
    const keys = shapes.DIALOGUE_SHAPE_TERM_SENTENCES
    return sessions.flatMap(({ log }) => log.events.flatMap(event => {
      const text = messageText(event)?.text
      if (text === undefined) return []
      const own = keys.filter(key => key.sessionId === log.header.id && key.seq === event.seq)
      // 换成换行而不是直接删掉，免得前后两句接上后凭空拼出二元组。
      const rest = own.reduce((value, key) => value.replace(key.text, '\n'), text)
      return shapeQueries.flatMap(query => {
        const { matched } = rankSegments([{ text: rest }], query.query, tokenizer)[0]!
        return matched.length === 0 ? [] : [`${log.header.id}/${event.seq} ${query.id} ${matched.join(' ')}`]
      })
    }))
  }
  /** 拷一份形状会话，改写其中一条消息的正文；只用来构造注入，不碰夹具本身。 */
  const withEdited = (ref: { sessionId: string; seq: number }, edit: (text: string) => string) => {
    const copy = structuredClone(shapeSessions)
    const event = copy.find(({ log }) => log.header.id === ref.sessionId)!.log.events.find(e => e.seq === ref.seq)!
    const data = event.data as { content?: Array<{ text: string }>; message?: { content: Array<{ text: string }> } }
    const part = (data.message?.content ?? data.content)![0]!
    part.text = edit(part.text)
    return copy
  }
  const answerOf = (id: string) => shapeQueries.find(q => q.id === id)!.answers[0]!
  const leakAt = (ref: { sessionId: string; seq: number }, id: string) => expect.stringMatching(new RegExp(`^${ref.sessionId}/${ref.seq} ${id} `))

  it('除了各题指定放检索项的那几句，任何消息的其余文字都不含任何一道题的检索项，也拼不出它们的二元组', () => {
    expect(shapes.DIALOGUE_SHAPE_TERM_SENTENCES.length).toBeGreaterThan(0)
    expect(leaksOf(shapeSessions)).toEqual([])
  })

  it('指定句抄进闲聊的助手消息，自检报出这条消息', () => {
    const chat = shapeSessions[0]!.log
    const ref = { sessionId: chat.header.id!, seq: chat.events.find(e => e.type === 'assistant/message')!.seq! }
    expect(leaksOf(withEdited(ref, text => text + '周末的行程如下，按天说明。'))).toContainEqual(leakAt(ref, 'tail-in-message-1'))
  })

  it('一道题的指定句插进另一道题的长回复正文，自检报出这条消息', () => {
    const ref = answerOf('tail-in-message-1')
    const sentence = answerOf('chain-1').answerText
    expect(leaksOf(withEdited(ref, text => text.replace('\n\n', `\n\n${sentence}`)))).toContainEqual(leakAt(ref, 'chain-1'))
  })

  it('指定句在本消息里多出现一次，只豁免一次，多出来的那次报出来', () => {
    const ref = answerOf('tail-in-message-1')
    expect(leaksOf(withEdited(ref, text => text.replace('\n\n', '\n\n周末的行程如下，按天说明。')))).toContainEqual(leakAt(ref, 'tail-in-message-1'))
  })

  it('带分隔符的标识符加两个中文词：答案消息全中，库里另有只含这个标识符的消息', () => {
    for (const query of ofCategory('identifier')) {
      const identifier = query.query.split(' ')[0]!
      expect(identifier).toMatch(/[_.-]/)
      const terms = dialogueTerms(query.query, tokenizer)
      expect(terms).toHaveLength(3)
      const answer = query.answers[0]!
      expect(segmentsOf(answer).some(s => hasAllTerms(matchedOf(s, query.query).tier))).toBe(true)
      const only = rows.filter(row => !isSame(row, answer) && hasAllTerms(matchedOf(row, identifier).tier) && matchedOf(row, query.query).matched.length === 1)
      expect(only.length).toBeGreaterThan(0)
    }
  })
})

describe('评测里的扩查替身', () => {
  let root: string
  let env: Awaited<ReturnType<typeof setup>>
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'dialogue-eval-expansion-'))
    env = await setup(root)
  })
  afterAll(async () => {
    env.db.close()
    await rm(root, { recursive: true, force: true })
  })
  const pick = (id: string) => [...mainSet, ...queries].find(q => q.id === id)!

  it('回放时夹具里查不到这次请求，评测直接报错并写明要补录，不当成扩查没成接着跑', async () => {
    await expect(runOne(pick('paraphrase-1/r1'), 'both', withExpansion(env.deps, expansionReplay([])))).rejects.toThrow(/--record-expansions 补录/)
  })

  it('替身恒回空文字时，带扩查的读数退回不带扩查的读数，最终文字只多一句扩查没成的说明', async () => {
    for (const id of ['paraphrase-1/r1', 'missing-term-1']) for (const source of ['dialogue', 'both'] as const) {
      const plain = await runOne(pick(id), source, env.deps)
      const replay = expansionReplay([], async () => '')
      const { text, ...expanded } = await runOne(pick(id), source, withExpansion(env.deps, replay))
      expect(replay.used()).toHaveLength(1)
      const { text: plainText, ...rest } = plain
      expect({ ...expanded, answers: expanded.answers.map(({ expansion: _expansion, ...a }) => a) }).toEqual({ ...rest, expansionGroups: [] })
      for (const [i, a] of expanded.answers.entries()) {
        const shape = expanded.shape[i]!
        expect(a.expansion).toEqual({ fate: shape.isGiven ? 'given' : shape.isCandidate ? 'candidate-not-given' : 'no-keywords', rounds: [] })
      }
      expect(plainText).not.toContain(EXPANSION_FAILED_NOTE)
      expect(text.split('\n').filter(line => !line.includes(EXPANSION_FAILED_NOTE))).toEqual(plainText.split('\n'))
    }
  })

  it('替身回的关键词碰到答案消息时，补搜把答案带进最终文字，读数记下扩查词、答案在每组补搜里的名次和去向', async () => {
    const q = pick('paraphrase-3/r1')
    for (const source of ['dialogue', 'both'] as const) {
      expect((await runOne(q, source, env.deps)).shape[0]!.isGiven).toBe(false)
      const replay = expansionReplay([], async () => '校验失败 保留 输入\n表单 提交 失败\n输入 内容 保留')
      const row = await runOne(q, source, withExpansion(env.deps, replay))
      expect(row.expansionGroups).toEqual(['校验失败 保留 输入', '表单 提交 失败', '输入 内容 保留'])
      // 名次按各组自己的补搜算，不是融合后的名次（融合后是第二）。
      // 融合后排第一的那条消息，第一、三组的词分在它不同的段里，按消息索引两组都全中。
      expect(row.answers[0]!.expansion!.rounds.map(round => round.rank)).toEqual([1, 24, 0])
      expect(row.shape[0]!.rank).toBe(2)
      expect(row.answers[0]!.expansion!.fate).toBe('given')
      expect(row.shape[0]!.isGiven).toBe(true)
      expect(replay.used().map(entry => entry.query)).toEqual([q.query])
    }
  })

  it('扩查词按产品分词出现在答案消息里、答案却不在任何一组补搜候选里，没给出的原因记成没进候选，附各组候选数', async () => {
    const q = pick('paraphrase-3/r3')
    const replay = expansionReplay([], async () => '填错 重新填写 提交\n提交失败 无效字段 保留\n错误提示 修正 重新校验')
    const row = await runOne(q, 'both', withExpansion(env.deps, replay))
    expect(row.shape[0]!.isGiven).toBe(false)
    const { fate, rounds } = row.answers[0]!.expansion!
    expect(fate).toBe('not-candidate')
    expect(rounds.map(round => round.group)).toEqual(row.expansionGroups)
    expect(rounds.map(round => round.rank)).toEqual([0, 0, 0])
    expect(rounds.map(round => round.candidates)).toEqual([15, 1, 1])
    // 按产品分词判：「提交失败」拆出的「失败」在答案消息里，字面的「提交失败」不在。
    expect(rounds.map(round => round.termsInAnswer)).toEqual([[], ['失败', '保留'], ['修正', '校验']])
  })
})

describe('扩查后答案没给出的原因', () => {
  const round = (over: Partial<{ candidates: number; rank: number; termsInAnswer: string[] }> = {}) => ({ candidates: 3, rank: 0, termsInAnswer: [], ...over })
  it('按给出、进了候选、没返回关键词、补搜零候选、词不在答案消息里、词在但没进候选的先后取第一个成立的', () => {
    expect(expansionFateOf({ isGiven: true, isCandidate: false }, [])).toBe('given')
    expect(expansionFateOf({ isGiven: false, isCandidate: true }, [round()])).toBe('candidate-not-given')
    expect(expansionFateOf({ isGiven: false, isCandidate: true }, [])).toBe('candidate-not-given')
    expect(expansionFateOf({ isGiven: false, isCandidate: false }, [])).toBe('no-keywords')
    expect(expansionFateOf({ isGiven: false, isCandidate: false }, [round({ candidates: 0, termsInAnswer: ['保留'] }), round({ candidates: 0 })])).toBe('zero-candidates')
    expect(expansionFateOf({ isGiven: false, isCandidate: false }, [round({ candidates: 0 }), round({ candidates: 0 })])).toBe('zero-candidates')
    expect(expansionFateOf({ isGiven: false, isCandidate: false }, [round(), round({ candidates: 0 })])).toBe('terms-absent')
    expect(expansionFateOf({ isGiven: false, isCandidate: false }, [round(), round({ termsInAnswer: ['保留'] })])).toBe('not-candidate')
  })
})

describe('录制扩查时有一档没跑', () => {
  it('回放时只打印说明接着跑；录制时报错退出，不拿没跑全的结果写回夹具', () => {
    expect(() => skipTier('词典不可用，跳过词典档', false)).not.toThrow()
    expect(() => skipTier('词典不可用，跳过词典档', true)).toThrow(/词典不可用.*不写回/)
  })
})

describe('评测判定答案是否给出', () => {
  it('两边都做兼容规范化、去掉全部空白，渲染时消息折行的缩进先还原', () => {
    expect(isAnswerGiven('前文\n  兼容入口写成\n  ＡＰＩ Ｖ２，后文', '兼容入口写成 API V2')).toBe(true)
    expect(isAnswerGiven('周日傍晚 坐七点的渡轮返回', '周日傍晚坐七点的渡轮返回')).toBe(true)
    expect(isAnswerGiven('周日傍晚坐八点的渡轮返回', '周日傍晚坐七点的渡轮返回')).toBe(false)
  })

  it('答案位置按独立命中、独立背景、记忆附的原话、记忆正文的先后取第一个成立的', () => {
    const answer = '周日傍晚坐七点的渡轮返回。'
    const hit = { text: `行程如下。${answer}`, matched: ['行程'] }
    const neighbor = { text: answer, matched: [] }
    const other = { text: '别的内容。', matched: ['行程'] }
    const output = `记忆正文里也写了：${answer}`
    expect(answerPosition(answer, { messages: [neighbor, hit], quoted: [answer], output })).toBe('independent-hit')
    expect(answerPosition(answer, { messages: [other, neighbor], quoted: [answer], output })).toBe('independent-neighbor')
    expect(answerPosition(answer, { messages: [other], quoted: ['无关', answer], output })).toBe('memory-quote')
    expect(answerPosition(answer, { messages: [other], quoted: [], output })).toBe('memory-body')
    expect(answerPosition(answer, { messages: [other], quoted: [], output: '没有' })).toBe('none')
  })
})
