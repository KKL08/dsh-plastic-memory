import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probePath } from '../../src/storage/path-probe.ts'
import { canDenyAccess, canMakeFifo, reportsNotDirectory } from '../helpers/platform.ts'

// 路径探测：真实临时目录里造目录、符号链接、命名管道，不换掉文件系统。

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'path-probe-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** 探测这个路径，断言结果是「存在」，返回带回的 stat 结果。 */
async function presentStats(path: string): Promise<Stats> {
  const probe = await probePath(path)
  expect(probe).toMatchObject({ kind: 'present' })
  if (probe.kind !== 'present') expect.unreachable()
  return probe.stats
}

describe('probePath', () => {
  it('路径上什么都没有（lstat 报 ENOENT）：回「不存在」', async () => {
    expect(await probePath(join(dir, 'nothing'))).toEqual({ kind: 'missing' })
  })

  it('符号链接指向的东西不在（lstat 是链接、stat 报 ENOENT）：回「断链」，带回 readlink 读到的原样目标', async () => {
    await symlink('gone', join(dir, 'relative-link'))
    await symlink(join(dir, 'also-gone'), join(dir, 'absolute-link'))
    expect(await probePath(join(dir, 'relative-link'))).toEqual({ kind: 'broken-link', target: 'gone' })
    expect(await probePath(join(dir, 'absolute-link'))).toEqual({ kind: 'broken-link', target: join(dir, 'also-gone') })
  })

  it('普通目录（lstat 成功、不是链接）：回「存在」，带回的类型是目录', async () => {
    await mkdir(join(dir, 'plain'))
    expect((await presentStats(join(dir, 'plain'))).isDirectory()).toBe(true)
  })

  it('指向存在目录的符号链接：回「存在」，带回的是链接指向的目录（跟随链接后的类型）', async () => {
    await mkdir(join(dir, 'real'))
    await symlink('real', join(dir, 'live-link'))
    const stats = await presentStats(join(dir, 'live-link'))
    expect(stats.isDirectory()).toBe(true)
    expect(stats.isSymbolicLink()).toBe(false)
  })

  it.skipIf(!canMakeFifo)('指向命名管道的符号链接：回「存在」，带回的类型是管道', async () => {
    execFileSync('mkfifo', [join(dir, 'pipe')])
    await symlink('pipe', join(dir, 'pipe-link'))
    expect((await presentStats(join(dir, 'pipe-link'))).isFIFO()).toBe(true)
  })

  it.skipIf(!canDenyAccess)('父目录没有进入权限：lstat 报 EACCES，原样抛出，不归进三种结果', async () => {
    const parent = join(dir, 'locked')
    await mkdir(parent)
    await symlink('gone', join(parent, 'link'))
    await chmod(parent, 0o600)
    try {
      await expect(probePath(join(parent, 'link'))).rejects.toMatchObject({ code: 'EACCES' })
      await expect(probePath(join(parent, 'nothing'))).rejects.toMatchObject({ code: 'EACCES' })
    } finally {
      await chmod(parent, 0o700)
    }
  })

  it('路径末尾带分隔符：断链仍回「断链」，可用的目录链接仍回「存在、目录」', async () => {
    await symlink('gone', join(dir, 'broken'))
    await mkdir(join(dir, 'real'))
    await symlink('real', join(dir, 'live'))
    expect(await probePath(`${join(dir, 'broken')}/`)).toEqual({ kind: 'broken-link', target: 'gone' })
    expect(await probePath(`${join(dir, 'broken')}//`)).toEqual({ kind: 'broken-link', target: 'gone' })
    expect((await presentStats(`${join(dir, 'live')}/`)).isDirectory()).toBe(true)
  })

  it('根路径 / 本身：回「存在、目录」', async () => {
    expect((await presentStats('/')).isDirectory()).toBe(true)
  })

  it('链接指向自己：stat 报 ELOOP，原样抛出，不当成断链', async () => {
    await symlink('self', join(dir, 'self'))
    await expect(probePath(join(dir, 'self'))).rejects.toMatchObject({ code: 'ELOOP' })
  })

  it.skipIf(!reportsNotDirectory)('路径经过普通文件（file/x）：报 ENOTDIR，原样抛出，不当成不存在或断链', async () => {
    await writeFile(join(dir, 'file'), '')
    await symlink('file/x', join(dir, 'through-file'))
    await expect(probePath(join(dir, 'file', 'x'))).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(probePath(join(dir, 'through-file'))).rejects.toMatchObject({ code: 'ENOTDIR' })
  })

  it.skipIf(!canDenyAccess)('链接指向没有进入权限的目录里的文件：stat 报 EACCES，原样抛出，不当成断链', async () => {
    const locked = join(dir, 'locked')
    await mkdir(locked)
    await writeFile(join(locked, 'target'), '')
    await symlink(join(locked, 'target'), join(dir, 'into-locked'))
    await chmod(locked, 0o600)
    try {
      await expect(probePath(join(dir, 'into-locked'))).rejects.toMatchObject({ code: 'EACCES' })
    } finally {
      await chmod(locked, 0o700)
    }
  })
})
