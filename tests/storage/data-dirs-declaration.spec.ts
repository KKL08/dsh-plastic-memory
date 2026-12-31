import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isMemoryFileName, userMemoryRoot } from '../../src/storage/paths.ts'

// package.json 的 dsh.dataDirs：备份插件按它找记忆目录。静态文字，和代码算出来的位置靠这里对齐

const { dsh } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  dsh: { dataDirsVersion?: number; dataDirs?: Array<{ id: string; path: string; exclude: string[] }> }
}

afterEach(() => vi.unstubAllEnvs())

describe('备份用的数据目录声明', () => {
  it('只声明记忆目录的默认位置', () => {
    vi.stubEnv('PLASTIC_MEMORY_HOME', undefined)
    expect(dsh.dataDirsVersion).toBe(1)
    expect(dsh.dataDirs?.map(({ id, path }) => [id, join(homedir(), path)])).toEqual([['memories', userMemoryRoot()]])
  })

  it('不备份的只有锁、缓存、本机登记和认领文件，记忆文件不会被排除', () => {
    // 发布之后只能减不能加：备份插件恢复时按当时装着的声明核对，新加的排除项会让旧备份里的文件恢复失败
    expect(dsh.dataDirs?.[0]?.exclude).toEqual(['.state/lock', '.state/scan-cache', '.state/activity', '.state/registries', '*.claim'])
    expect(isMemoryFileName('示例.claim')).toBe(false)
  })
})
