import { describe, expect, it } from 'vitest'
import { anonymousId, questionFixture } from '../../../scripts/benchmark/retrieval/longmemeval/dataset.ts'
import { accuracy, budgetPerCall, retrievalSummary } from '../../../scripts/benchmark/retrieval/longmemeval/metrics.ts'
import { fill, judgeLabel } from '../../../scripts/benchmark/retrieval/longmemeval/prompts.ts'
import { postJson, RequestError } from '../../../scripts/benchmark/retrieval/longmemeval/clients.ts'

describe('LongMemEval 评测脚本', () => {
  it('会话编号换成固定的散列：sha256(anon:编号) 的前 24 位', () => {
    expect(anonymousId('answer_280352e9')).toBe('c2512566d53f653a2f2f72e0')
    expect(anonymousId('answer_280352e9')).toHaveLength(24)
    expect(anonymousId('a')).not.toBe(anonymousId('b'))
  })

  it('建库后的会话日志里没有原编号、题号和证据标注', () => {
    const fixture = questionFixture({
      question_id: 'q123_abs', question_type: 'multi-session', question: 'Where did I go?', question_date: '2023/05/30 (Tue) 10:00', answer: 'Paris',
      answer_session_ids: ['answer_abc'], haystack_dates: ['2023/05/01 (Mon) 09:00', '2023/05/02 (Tue) 09:00'],
      haystack_session_ids: ['answer_abc', 'sharegpt_xyz'],
      haystack_sessions: [[{ role: 'user', content: 'I went to Paris.', has_answer: true }], [{ role: 'user', content: 'Hello.' }]],
    })
    const text = JSON.stringify(fixture)
    for (const secret of ['answer_abc', 'sharegpt_xyz', 'q123', '_abs', 'has_answer']) expect(text).not.toContain(secret)
  })

  it('每题原话总量平分给各条检索调用，向下取整；没有调用时整份给一条', () => {
    expect(budgetPerCall(20_000, 2)).toBe(10_000)
    expect(budgetPerCall(20_000, 3)).toBe(6666)
    expect(budgetPerCall(20_000, 0)).toBe(20_000)
  })

  it('检索读数：一题各条查询的前 k 名合起来看，命中任一证据会话、找全证据会话；没有排名的题按没中算', () => {
    const summary = retrievalSummary([
      { rankings: [['a', 'b', 'c']], evidence: ['a'] },
      { rankings: [['x', 'b', 'y', 'c']], evidence: ['b', 'c'] },
      { rankings: [['x', 'y'], ['z', 'w']], evidence: ['z'] },
      { rankings: [['b', 'x'], ['c', 'y']], evidence: ['b', 'c'] },
      { rankings: [], evidence: ['a'] },
      { rankings: undefined, evidence: ['a'] },
    ], [1, 3])
    expect(summary.questions).toBe(6)
    expect(summary.hit).toEqual({ 1: 3, 3: 4 })
    expect(summary.all).toEqual({ 1: 3, 3: 3 })
  })

  it('答对率和 Wilson 95% 区间', () => {
    const result = accuracy(400, 500)
    expect(result.rate).toBeCloseTo(0.8, 10)
    expect(result.low).toBeCloseTo(0.76271, 4)
    expect(result.high).toBeCloseTo(0.83272, 4)
    expect(accuracy(0, 10).low).toBe(0)
    expect(accuracy(10, 10).high).toBeCloseTo(1, 10)
  })

  it('裁判回复照官方规则判：小写后含 yes 就算对', () => {
    expect(judgeLabel('yes')).toBe(true)
    expect(judgeLabel(' Yes.')).toBe(true)
    expect(judgeLabel('no')).toBe(false)
    expect(judgeLabel('No, the answer is wrong.')).toBe(false)
  })

  it('模板照 str.format 依次填空，填进去的花括号不再替换', () => {
    expect(fill('Q: {}\nA: {}', ['x {} y', '42'])).toBe('Q: x {} y\nA: 42')
  })

  it('请求撞上 429 时按 Retry-After 等待后重试', async () => {
    const replies = [
      new Response('{}', { status: 429, headers: { 'retry-after': '3' } }),
      new Response('{}', { status: 503 }),
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    ]
    const waits: number[] = []
    const calls: RequestInit[] = []
    const fakeFetch = (async (_url: string, init: RequestInit) => { calls.push(init); return replies.shift()! }) as unknown as typeof fetch
    const body = await postJson('https://example.invalid/v1', 'test-key', { a: 1 }, { fetch: fakeFetch, sleep: async ms => { waits.push(ms) } })
    expect(body).toEqual({ ok: true })
    expect(calls).toHaveLength(3)
    expect(waits[0]).toBe(3000)
    expect(waits).toHaveLength(2)
    expect((calls[0]!.headers as Record<string, string>).authorization).toBe('Bearer test-key')
  })

  it('4xx 不重试，错误里只带状态码和错误类型', async () => {
    let count = 0
    const fakeFetch = (async () => { count++; return new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'key sk-secret' } }), { status: 400 }) }) as unknown as typeof fetch
    const error = await postJson('https://example.invalid/v1', 'k', {}, { fetch: fakeFetch, sleep: async () => {} }).catch((e: unknown) => e) as RequestError
    expect(error).toBeInstanceOf(RequestError)
    expect(error.message).toBe('HTTP 400 invalid_request_error')
    expect(count).toBe(1)
  })

  it('一直限流时重试有上限', async () => {
    let count = 0
    const fakeFetch = (async () => { count++; return new Response('{}', { status: 429 }) }) as unknown as typeof fetch
    await expect(postJson('https://example.invalid/v1', 'k', {}, { fetch: fakeFetch, sleep: async () => {} })).rejects.toThrow('HTTP 429')
    expect(count).toBe(7)
  })
})
