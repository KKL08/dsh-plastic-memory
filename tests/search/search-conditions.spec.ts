import { afterAll, beforeAll, expect, it } from 'vitest'
import { conditionsNote, parseConditions } from '../../src/search/search-conditions.ts'

const savedTz = process.env.TZ
beforeAll(() => { process.env.TZ = 'Asia/Singapore' })
afterAll(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz })

const at = (text: string) => new Date(text).getTime()
const now = at('2026-12-31T12:00:00+08:00')
const after = (text: string) => parseConditions({ query: '部署', after: text }, now)

it.each([
  ['2026-12-24', '2026-12-24T00:00:00+08:00'],
  ['2026-12-24 15:00', '2026-12-24T15:00:00+08:00'],
  ['2026-12-24T15:00', '2026-12-24T15:00:00+08:00'],
  ['2026-12-24 15:00:30', '2026-12-24T15:00:30+08:00'],
  ['2026-12-24T15:00:30.999', '2026-12-24T15:00:30.999+08:00'],
  ['2026-12-24T15:00:30.999Z', '2026-12-24T15:00:30.999Z'],
  ['2026-12-24T15:00Z', '2026-12-24T15:00:00Z'],
  ['2026-12-24 15:00+02:00', '2026-12-24T15:00:00+02:00'],
  ['24h', '2026-12-30T12:00:00+08:00'],
  ['7d', '2026-12-24T12:00:00+08:00'],
  ['2w', '2026-12-17T12:00:00+08:00'],
])('认得 %s', (text, expected) => expect(after(text)).toEqual({ after: at(expected) }))

it.each(['', '上周', '2026-02-30', '2026-02-30T10:00Z', '2026-13-01', '2026-12-24 24:00', '2026-12-24 10:60', '2026-12-24 10:00:60', '2026-12-24 10:00:305', '0d', '-7d', '1.5d', '7 d', '7m', '99999999w', '2026/12/24', '1766505600'])('认不出 %j，写明可填什么', text => {
  expect(after(text)).toBe('after 认不出这个时间。可填 2026-12-24、2026-12-24 15:00，或往回算的 24h、7d、2w。')
})

it('起点要早于终点', () => {
  expect(parseConditions({ query: '部署', after: '7d', before: '24h' }, now)).toEqual({ after: now - 7 * 86_400_000, before: now - 86_400_000 })
  for (const [from, to] of [['24h', '7d'], ['2026-12-24', '2026-12-24']]) expect(parseConditions({ query: '部署', after: from, before: to }, now)).toBe('after 要早于 before。')
})

it.each([['after', '7d'], ['before', '7d'], ['role', 'user']] as const)('%s 要配 query，不和 id 一起用', (name, value) => {
  for (const query of [undefined, '', '  ']) expect(parseConditions({ query, [name]: value }, now)).toBe(`${name} 要配 query 用，请在 query 里填关键词。`)
  expect(parseConditions({ id: 'mem_a', [name]: value }, now)).toBe(`按 id 查历史时，请去掉 ${name}。`)
})

it('范围写成具体时刻，边界带秒时写到秒', () => {
  const range = { after: at('2026-12-24T00:00:00+08:00'), before: at('2026-12-31T00:00:05+08:00') }
  expect(conditionsNote({ ...range, role: 'user' }, true)).toBe('只看 2026-12-24 00:00 起、2026-12-31 00:00:05 前的内容，原话只看用户说的。')
  expect(conditionsNote({ role: 'assistant' }, true)).toBe('原话只看助手说的。')
  expect(conditionsNote({ role: 'assistant' }, false)).toBe('这次只查了记忆，role 只管原话，没有生效。')
  expect(conditionsNote({ before: range.after }, false)).toBe('只看 2026-12-24 00:00 前的内容。')
})
