import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// 包声明支持的宿主版本范围：四个 dsh peer 写同一个范围，有下界，也有挡住下一个不兼容版本线的上界。
// 上界写成 `<X.Y.Z-0`：宿主比较时把预发布号算进去，`<0.4.0` 会放行 0.4.0-alpha.1，`<0.4.0-0` 才连预发布一起挡住。
const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8')) as {
  devDependencies: Record<string, string>
  peerDependencies: Record<string, string>
}
const HOST_PEERS = ['@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-storage-domain', '@deepseek-ai/dsh-tools']
const numbers = (version: string) => version.split('-')[0]!.split('.').map(Number)
const isBelow = (version: string, bound: string) => {
  const [a, b] = [numbers(version), numbers(bound)]
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!
  return false
}

describe('宿主版本范围', () => {
  const ranges = HOST_PEERS.map(name => pkg.peerDependencies[name])
  const [, floor, bound] = /^>=(\d+\.\d+\.\d+(?:-[\w.]+)?) <(\d+\.\d+\.\d+)-0$/.exec(ranges[0] ?? '') ?? []

  it('四个 dsh peer 的范围相同，下界是一个版本号，上界以 -0 结尾（连预发布一起挡）', () => {
    expect(floor, ranges[0]).toBeDefined()
    expect(bound, ranges[0]).toBeDefined()
    expect(new Set(ranges).size).toBe(1)
  })

  it('上界现在是 0.4.0：这条版本线有破坏性改动，还不支持', () => {
    expect(bound).toBe('0.4.0')
  })

  it('dsh 系的 peer 只有这四个', () => {
    expect(Object.keys(pkg.peerDependencies).filter(name => name.startsWith('@deepseek-ai/dsh')).sort()).toEqual([...HOST_PEERS].sort())
  })

  it('开发依赖钉的宿主版本和下界都在上界以下', () => {
    expect(isBelow(pkg.devDependencies['@deepseek-ai/dsh-tools']!, bound!)).toBe(true)
    expect(isBelow(floor!, bound!)).toBe(true)
  })
})
