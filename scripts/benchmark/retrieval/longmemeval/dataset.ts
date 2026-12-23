/**
 * LongMemEval-S（cleaned）：读数据文件、校验 sha256，把一道题的 haystack 写成宿主会话日志。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import type { RawEvent } from '../../../../src/session-log.ts'
import type { EvalSession } from '../../../../tests/fixtures/dialogue-eval.ts'

/** longmemeval_s_cleaned.json 的 sha256。 */
export const DATASET_SHA256 = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442'

export const LongMemEvalItem = z.object({
  question_id: z.string(),
  question_type: z.string(),
  question: z.string(),
  question_date: z.string(),
  answer: z.union([z.string(), z.number()]),
  answer_session_ids: z.array(z.string()),
  haystack_dates: z.array(z.string()),
  haystack_session_ids: z.array(z.string()),
  haystack_sessions: z.array(z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string(), has_answer: z.boolean().optional() }))),
})
export type LongMemEvalItem = z.infer<typeof LongMemEvalItem>

export async function loadDataset(path: string): Promise<LongMemEvalItem[]> {
  const bytes = await readFile(path)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== DATASET_SHA256) throw new Error(`数据文件的 sha256 是 ${sha256}，应为 ${DATASET_SHA256}`)
  return z.array(LongMemEvalItem).parse(JSON.parse(bytes.toString('utf8')))
}

/** 拒答题的题号带 `_abs` 后缀：问的细节不在对话里。 */
export const isAbstention = (questionId: string) => questionId.endsWith('_abs')

/** 证据会话的编号以 `answer_` 开头，检索结果又会带出会话编号，所以一律换成散列。 */
export const anonymousId = (id: string) => createHash('sha256').update(`anon:${id}`).digest('hex').slice(0, 24)

/** 数据里的时间形如 `2023/05/30 (Tue) 23:40`，不带时区，按 UTC 读。 */
function parseDate(text: string): number {
  const match = /^(\d{4})\/(\d{2})\/(\d{2}) \(\w+\) (\d{2}):(\d{2})$/.exec(text)
  assert(match, `认不出的日期：${text}`)
  const [, year, month, day, hour, minute] = match.map(Number) as [number, number, number, number, number, number]
  return Date.UTC(year, month - 1, day, hour, minute)
}

/** 同一会话里相邻两条消息相隔一秒。 */
const EVENT_STEP_MS = 1000
/** 当前会话里问题那条消息的事件序号。 */
const QUESTION_SEQ = 1

type Turn = LongMemEvalItem['haystack_sessions'][number][number]

/**
 * 一段 haystack 会话写成宿主日志：每条用户消息开一轮，连着的助手消息归同一轮；
 * 会话以助手开头时先开一轮，否则这条消息不会被收录。
 */
function sessionLog(id: string, turns: readonly Turn[], startMs: number): EvalSession {
  const events: RawEvent[] = []
  const add = (type: string, data: unknown) => { events.push({ seq: events.length, type, time: startMs + events.length * EVENT_STEP_MS, data }) }
  const content = (text: string) => [{ type: 'text', text }]
  let turn = -1
  let step = 0
  let isTurnOpen = false
  const endTurn = () => { add('turn/end', { turn }); isTurnOpen = false }
  const startTurn = () => { turn++; step = 0; add('turn/start', { turn }); isTurnOpen = true }
  for (const message of turns) {
    if (message.role === 'user') {
      if (isTurnOpen) endTurn()
      startTurn()
      add('user/message', { id: `u${events.length}`, role: 'user', content: content(message.content), source: { kind: 'user' } })
      continue
    }
    if (!isTurnOpen) startTurn()
    step++
    add('assistant/message', { turn, step, message: { id: `a${events.length}`, role: 'assistant', content: content(message.content) }, stream: [] })
  }
  if (isTurnOpen) endTurn()
  return { scene: 'daily', log: { header: { id, isSeeded: false }, inheritedEventCount: 0, events } }
}

/** 一道题建好的日志：sessions[0] 是提问所在的当前会话，其余是 haystack。 */
export interface QuestionFixture {
  sessions: EvalSession[]
  currentSessionId: string
  /** 问题那条消息的序号：列进当前会话的上下文，检索时照插件的做法把它排除。 */
  questionSeq: number
}

/**
 * 一道题建成一组会话日志。当前会话只有一轮，里面是问题原文，时间取问题日期。
 * 同一题里重复出现的会话编号从第二次起加 `#2`、`#3` 后缀。
 */
export function questionFixture(item: LongMemEvalItem): QuestionFixture {
  const currentSessionId = anonymousId(`current:${item.question_id}`)
  const askedMs = parseDate(item.question_date)
  const current: EvalSession = { scene: 'daily', log: { header: { id: currentSessionId, isSeeded: false }, inheritedEventCount: 0, events: [
    { seq: 0, time: askedMs, type: 'turn/start', data: { turn: 0 } },
    { seq: QUESTION_SEQ, time: askedMs + EVENT_STEP_MS, type: 'user/message', data: { id: 'question', role: 'user', content: [{ type: 'text', text: item.question }], source: { kind: 'user' } } },
  ] } }
  const seen = new Map<string, number>()
  const ids = item.haystack_session_ids.map(id => {
    const count = (seen.get(id) ?? 0) + 1
    seen.set(id, count)
    return anonymousId(count === 1 ? id : `${id}#${count}`)
  })
  const haystack = item.haystack_sessions.map((turns, i) => sessionLog(ids[i]!, turns, parseDate(item.haystack_dates[i]!)))
  return { sessions: [current, ...haystack], currentSessionId, questionSeq: QUESTION_SEQ }
}

/** 证据会话在建库后的编号。 */
export const evidenceSessions = (item: LongMemEvalItem) => item.answer_session_ids.map(anonymousId)
