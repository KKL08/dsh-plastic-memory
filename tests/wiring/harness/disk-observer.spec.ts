import { describe, expect, it, vi } from 'vitest'
import { promises as realFs } from 'node:fs'
import { join, sep } from 'node:path'
import {
  assertSerialEquivalent, diskState, interleavedFs, leftoverTmp, listFiles, phasedScheduler, withTempRoot,
} from '../../helpers/interleave.ts'
import type { Subject } from '../../helpers/interleave.ts'

describe('盘面观测读取失败', () => {
  it('并发多出的文件正常读取时不等价，隐藏目录读不到时比对报错', async () => {
    let failedPath = ''
    const readError = Object.assign(new Error('拒绝读取目录'), { code: 'EACCES' })
    const subject = (hasReadError: boolean): Subject<{ root: string; active: number }, 'write'> => ({
      world: root => ({ root, active: 0 }),
      seed: async ({ root }) => {
        await realFs.mkdir(join(root, '.hidden'))
        await realFs.writeFile(join(root, 'visible.txt'), '相同内容')
      },
      run: async w => {
        const isOverlapping = w.active++ > 0
        await interleavedFs.readFile(join(w.root, 'visible.txt'), 'utf8')
        if (isOverlapping) await interleavedFs.writeFile(join(w.root, '.hidden', 'extra.txt'), '仅并发多出的文件')
        w.active--
      },
      label: () => 'write',
      state: async (_, root) => {
        if (!hasReadError) return diskState(root)
        const readdir = realFs.readdir.bind(realFs)
        // 只让收尾观测失败，播种、业务操作和清理仍走真实文件系统。
        const spy = vi.spyOn(realFs, 'readdir').mockImplementation(async (...args) => {
          if (args[0] === join(root, '.hidden')) {
            failedPath = String(args[0])
            throw readError
          }
          return readdir(...args)
        })
        try { return await diskState(root) } finally { spy.mockRestore() }
      },
    })

    await expect(assertSerialEquivalent(subject(false), phasedScheduler([]), ['write', 'write']))
      .rejects.toThrow('与任何一种串行顺序都不一致')
    await expect(assertSerialEquivalent(subject(true), phasedScheduler([]), ['write', 'write']))
      .rejects.toMatchObject({ message: expect.stringContaining(`${sep}.hidden`), cause: readError })
    expect(failedPath).toMatch(/[\\/]\.hidden$/)
  })

  for (const observe of [listFiles, leftoverTmp, diskState]) {
    it(`${observe.name} 读取不存在的根目录时报告路径`, async () => {
      await withTempRoot(async root => {
        const missing = join(root, 'missing')
        await expect(observe(missing)).rejects.toMatchObject({
          message: expect.stringContaining(missing), cause: expect.objectContaining({ code: 'ENOENT', path: missing }),
        })
      })
    })

    it.each(['EACCES', 'EIO', 'ENOENT'])(`${observe.name} 读取子目录遇到 %s 时报告路径`, async code => {
      await withTempRoot(async root => {
        const hidden = join(root, '.hidden')
        await realFs.mkdir(hidden)
        await realFs.writeFile(join(hidden, 'record.tmp-1-a'), '残留')
        const readError = Object.assign(new Error('目录读取失败'), { code })
        const readdir = realFs.readdir.bind(realFs)
        const spy = vi.spyOn(realFs, 'readdir').mockImplementation(async (...args) => {
          if (args[0] === hidden) throw readError
          return readdir(...args)
        })
        try {
          await expect(observe(root)).rejects.toMatchObject({ message: expect.stringContaining(hidden), cause: readError })
        } finally { spy.mockRestore() }
      })
    })
  }

  it('文件列出后读取正文失败时保留错误和路径', async () => {
    await withTempRoot(async root => {
      const path = join(root, 'record.txt')
      await realFs.writeFile(path, '正文')
      const readError = Object.assign(new Error(`EIO: read '${path}'`), { code: 'EIO', path })
      const spy = vi.spyOn(realFs, 'readFile').mockRejectedValue(readError)
      try { await expect(diskState(root)).rejects.toBe(readError) } finally { spy.mockRestore() }
    })
  })

  it('完整读取时保留隐藏文件、筛选条件和临时文件检查', async () => {
    await withTempRoot(async root => {
      await realFs.mkdir(join(root, '.hidden'))
      await realFs.writeFile(join(root, '.hidden', 'record.txt'), '正文')
      await realFs.writeFile(join(root, 'record.tmp-1-a'), '残留')
      expect(await listFiles(root)).toEqual(['.hidden/record.txt', 'record.tmp-1-a'])
      expect(await leftoverTmp(root)).toEqual(['record.tmp-1-a'])
      expect(await diskState(root)).toEqual([['.hidden/record.txt', '正文'], ['record.tmp-1-a', '残留']])
      expect(await diskState(root, path => path.endsWith('.txt'))).toEqual([['.hidden/record.txt', '正文']])
    })
  })
})
