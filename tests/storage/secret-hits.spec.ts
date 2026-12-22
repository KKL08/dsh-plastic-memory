import { expect, it } from 'vitest'
import { detectSecrets, secretHits } from '../../src/secrets.ts'

const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123'

it('逐处列出密钥命中：同一种出现两次各算一处，区间是字符串下标', () => {
  const text = `中文 Bearer ${TOKEN}\n再来 Bearer ${TOKEN}x`
  const hits = secretHits(text).filter(h => h.name === 'Bearer token')
  expect(hits.map(h => text.slice(h.start, h.end))).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}x`])
  expect(hits[0]!.start).toBe(3)
  expect(hits.every(h => h.severity === 'critical')).toBe(true)
})

it('两级都列出，命中的种类和整段检测一致', () => {
  const text = `password: abc123xyz\napi_key = ${TOKEN}`
  expect([...new Set(secretHits(text).map(h => h.name))].sort()).toEqual(detectSecrets(text).map(h => h.name).sort())
  expect(secretHits(text).map(h => h.severity).sort()).toEqual(['suspected', 'suspected'])
})

it('跨行的命中区间跨过换行', () => {
  const text = `Bearer\n${TOKEN}`
  const [hit] = secretHits(text)
  expect(hit).toMatchObject({ start: 0, end: text.length })
})
