import { expect, it } from 'vitest'
import { vectorSource, vectorPath } from '../../src/vector/identity.ts'

it.each(['localhost', 'app.localhost', 'localhost.', '127.0.0.2', '[::1]', '[::ffff:7f00:1]', '[::]', '0.0.0.0'])('回环地址 %s 缺路径时补齐兼容路径', host => {
  expect(vectorSource(`http://${host}:11434/`, 'test')?.baseUrl).toBe(`http://${host}:11434/v1`)
})

it.each(['host/v1', 'file:///dir', 'https://user:pass@host', 'https://host?', 'http://host/#', 'https://host?a=1'])('拒绝不合规的接口地址 %s', url => {
  expect(vectorSource(url, 'test')).toBeUndefined()
})

it('文件名只看规范化地址和模型，保留自定义路径，远端不补路径', () => {
  const path = (url: string, model = 'a') => vectorPath('state', vectorSource(url, model)!)
  expect(path('HTTPS://EXAMPLE.test:443/custom///')).toBe(path('https://example.test/custom'))
  expect(path('https://example.test')).toMatch(/vectors-[a-f0-9]{8}\.sqlite$/)
  expect(path('https://example.test')).not.toBe(path('https://example.test/v1'))
  expect(path('https://example.test')).not.toBe(path('https://example.test', 'b'))
})
