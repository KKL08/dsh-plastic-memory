import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { arch, release, type } from 'node:os'
import { readEnvironment, systemName } from '../../src/hosts/dsh/environment.ts'

describe('反馈链接用的运行环境', () => {
  it('宿主版本取自宿主的 dsh-llm 包，系统取自本机', async () => {
    const manifest = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-llm/package.json')
    const { version } = JSON.parse(await readFile(manifest, 'utf8')) as { version: string }
    const environment = readEnvironment()
    expect(environment.hostVersion).toBe(version)
    expect(environment.system).toContain(`(${type()} ${release()}, ${arch()})`)
    expect(Object.keys(environment).sort()).toEqual(['hostVersion', 'system'])
  })

  it('系统名写成常用叫法，没列的写平台原名', () => {
    expect(systemName('darwin')).toBe('macOS')
    expect(systemName('win32')).toBe('Windows')
    expect(systemName('linux')).toBe('Linux')
    expect(systemName('freebsd')).toBe('freebsd')
  })
})
