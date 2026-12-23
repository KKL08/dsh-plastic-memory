import { chmod, chown, link, lstat, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { composeRuleEdit, locateRuleLine, replaceRuleLine, type RuleEdit } from '../../src/governance/rule-edit.ts'
import { listingOf, projectFile } from '../helpers/rule-edit-world.ts'
import { canDenyAccess, hasFileModes } from '../helpers/platform.ts'

async function edit(read: Parameters<typeof locateRuleLine>[0], target: Parameters<typeof locateRuleLine>[1], replacement: string): Promise<RuleEdit> {
  const line = await locateRuleLine(read, target)
  if ('ok' in line) throw new Error(`定位失败：${line.reason}`)
  const composed = composeRuleEdit(line, replacement)
  if ('ok' in composed) throw new Error(`改后不合格：${composed.reason}`)
  return composed
}

const write = (e: RuleEdit) => replaceRuleLine(e.read, e.lines, e.hasBom, e.lineIndex, e.afterLine)
const temps = async (dir: string) => (await readdir(dir)).filter(name => name.endsWith('.tmp'))

/** 当前用户所属的组；Windows 没有组，换组的用例都造不出。 */
const groups = [...new Set(process.getgroups?.() ?? [])]

/** 在目录里新建一个文件，看它默认得到哪个组（macOS 随目录，Linux 随进程的主组），看完删掉。 */
async function defaultGid(dir: string): Promise<number> {
  const probe = join(dir, 'probe')
  await writeFile(probe, '')
  const { gid } = await stat(probe)
  await rm(probe)
  return gid
}

/**
 * 要一个组不是当前用户所属组的原文件，不用 root 只能靠「新建文件随目录得到组」（macOS 的行为）：在共享临时目录里新建文件，
 * 看它实际得到的组；这个组恰好是当前用户所属的组、目录不存在、或系统让新文件随进程的组（Linux）时都造不出来，跳过。
 */
const FOREIGN_PARENT = '/private/tmp'
const foreignGid = await (async (): Promise<number | undefined> => {
  let dir: string
  try { dir = await mkdtemp(join(FOREIGN_PARENT, 'pm-rule-edit-gid-')) } catch { return undefined }
  try {
    const gid = await defaultGid(dir)
    return groups.includes(gid) ? undefined : gid
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})()

describe('替换指令文件里的一行', () => {
  describe('属主', () => {
    const getuid = Object.getOwnPropertyDescriptor(process, 'getuid')
    const setGetuid = (value: (() => number) | undefined) => Object.defineProperty(process, 'getuid', { value, configurable: true, writable: true })
    afterEach(() => {
      if (getuid === undefined) delete process.getuid
      else Object.defineProperty(process, 'getuid', getuid)
    })

    it('系统没有属主概念（Windows 没有 process.getuid）：照常定位、替换', async () => {
      setGetuid(undefined)
      const w = await projectFile('- 用 npm 安装依赖\n')
      expect(await write(await edit(w.read, w.target('- 用 npm 安装依赖'), '用 pnpm 安装依赖'))).toEqual({ ok: true })
      expect(await readFile(w.path, 'utf8')).toBe('- 用 pnpm 安装依赖\n')
    })

    it('属主不是当前用户：不能改', async () => {
      const w = await projectFile('- 用 npm 安装依赖\n')
      const { uid } = await stat(w.path)
      setGetuid(() => uid + 1)
      expect(await locateRuleLine(w.read, w.target('- 用 npm 安装依赖'))).toEqual({ ok: false, reason: 'file-unsupported' })
    })
  })

  it.each([
    ['普通行', '# 包管理\n\n用 npm 安装依赖\n', '用 npm 安装依赖', '# 包管理\n\n用 pnpm 安装依赖\n'],
    ['列表项', '- 先跑测试\n- 用 npm 安装依赖\n', '- 用 npm 安装依赖', '- 先跑测试\n- 用 pnpm 安装依赖\n'],
    ['空格缩进的列表项', '- 外层\n  - 用 npm 安装依赖\n', '  - 用 npm 安装依赖', '- 外层\n  - 用 pnpm 安装依赖\n'],
    ['有序列表项', '1. 先跑测试\n2) 用 npm 安装依赖\n', '2) 用 npm 安装依赖', '1. 先跑测试\n2) 用 pnpm 安装依赖\n'],
    ['行尾带两个空格', '- 用 npm 安装依赖  \n- 别的\n', '- 用 npm 安装依赖  ', '- 用 pnpm 安装依赖  \n- 别的\n'],
    ['CRLF 文件', '# 标题\r\n\r\n- 用 npm 安装依赖\r\n- 别的\r\n', '- 用 npm 安装依赖', '# 标题\r\n\r\n- 用 pnpm 安装依赖\r\n- 别的\r\n'],
    ['混合换行', '- 别的\r- 用 npm 安装依赖\r\n- 第三\n', '- 用 npm 安装依赖', '- 别的\r- 用 pnpm 安装依赖\r\n- 第三\n'],
    ['带 BOM 的文件的首行', '﻿- 用 npm 安装依赖\n- 别的\n', '- 用 npm 安装依赖', '﻿- 用 pnpm 安装依赖\n- 别的\n'],
    ['最后一行没有换行', '- 别的\n- 用 npm 安装依赖', '- 用 npm 安装依赖', '- 别的\n- 用 pnpm 安装依赖'],
  ])('%s：只换这一行，BOM、各行行尾、权限位不变', async (_, text, rule, expected) => {
    const w = await projectFile(text)
    await chmod(w.path, 0o640)
    const { mode } = await stat(w.path)
    expect(await write(await edit(w.read, w.target(rule), '用 pnpm 安装依赖'))).toEqual({ ok: true })
    expect(await readFile(w.path, 'utf8')).toBe(expected)
    expect((await stat(w.path)).mode).toBe(mode)
    expect(await temps(w.project)).toEqual([])
  })

  it('发现路径是软链接时改它指向的文件，软链接还在且指向不变', async () => {
    const w = await projectFile('占位\n')
    const real = join(w.root, 'elsewhere.md')
    await writeFile(real, '- 用 npm 安装依赖\n')
    const linkPath = join(w.project, 'CLAUDE.md')
    await symlink(real, linkPath)
    const read = listingOf(() => [{ layer: w.project, file: 'CLAUDE.md', path: linkPath }])
    const e = await edit(read, { layer: w.project, file: 'CLAUDE.md', ruleId: ruleId('- 用 npm 安装依赖'), path: linkPath }, '用 pnpm 安装依赖')
    expect(await write(e)).toEqual({ ok: true })
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true)
    expect(await readlink(linkPath)).toBe(real)
    expect(await readFile(real, 'utf8')).toBe('- 用 pnpm 安装依赖\n')
  })

  describe('写前重读发现文件变了就不写', () => {
    const RULE = '- 用 npm 安装依赖'
    const ORIGINAL = `${RULE}\n- 别的\n`

    it('内容变了', async () => {
      const w = await projectFile(ORIGINAL)
      const e = await edit(w.read, w.target(RULE), '用 pnpm 安装依赖')
      await writeFile(w.path, `${ORIGINAL}- 新加的\n`)
      expect(await write(e)).toEqual({ ok: false, reason: 'changed' })
      expect(await readFile(w.path, 'utf8')).toBe(`${ORIGINAL}- 新加的\n`)
    })

    it.skipIf(!hasFileModes)('权限位变了（仍可写）', async () => {
      const w = await projectFile(ORIGINAL)
      const e = await edit(w.read, w.target(RULE), '用 pnpm 安装依赖')
      const { mode } = await stat(w.path)
      await chmod(w.path, (mode & 0o7777) === 0o600 ? 0o640 : 0o600)
      expect(await write(e)).toEqual({ ok: false, reason: 'changed' })
      expect(await readFile(w.path, 'utf8')).toBe(ORIGINAL)
      expect(await temps(w.project)).toEqual([])
    })

    // 要换到当前用户所属的另一个组，用户只属于一个组时造不出这种变化
    it.skipIf(groups.length < 2)('组变了', async () => {
      const w = await projectFile(ORIGINAL)
      const e = await edit(w.read, w.target(RULE), '用 pnpm 安装依赖')
      const { gid } = await stat(w.path)
      await chown(w.path, process.getuid!(), groups.find(g => g !== gid)!)
      expect(await write(e)).toEqual({ ok: false, reason: 'changed' })
      expect(await readFile(w.path, 'utf8')).toBe(ORIGINAL)
      expect(await temps(w.project)).toEqual([])
    })

    it('同内容换了 inode', async () => {
      const w = await projectFile(ORIGINAL)
      const e = await edit(w.read, w.target(RULE), '用 pnpm 安装依赖')
      await writeFile(join(w.project, 'swap'), ORIGINAL)
      await rename(join(w.project, 'swap'), w.path)
      expect(await write(e)).toEqual({ ok: false, reason: 'changed' })
      expect(await readFile(w.path, 'utf8')).toBe(ORIGINAL)
    })

    it('发现路径的软链接改指向了同内容的另一份', async () => {
      const w = await projectFile('占位\n')
      const [a, b] = [join(w.root, 'a.md'), join(w.root, 'b.md')]
      await writeFile(a, ORIGINAL)
      await writeFile(b, ORIGINAL)
      const linkPath = join(w.project, 'CLAUDE.md')
      await symlink(a, linkPath)
      const read = listingOf(() => [{ layer: w.project, file: 'CLAUDE.md', path: linkPath }])
      const e = await edit(read, { layer: w.project, file: 'CLAUDE.md', ruleId: ruleId(RULE), path: linkPath }, '用 pnpm 安装依赖')
      await unlink(linkPath)
      await symlink(b, linkPath)
      expect(await write(e)).toEqual({ ok: false, reason: 'changed' })
      expect([await readFile(a, 'utf8'), await readFile(b, 'utf8')]).toEqual([ORIGINAL, ORIGINAL])
    })

    it('属主没有写权限了', async () => {
      const w = await projectFile(ORIGINAL)
      const e = await edit(w.read, w.target(RULE), '用 pnpm 安装依赖')
      await chmod(w.path, 0o444)
      expect(await write(e)).toEqual({ ok: false, reason: 'changed' })
      expect(await readFile(w.path, 'utf8')).toBe(ORIGINAL)
    })

    it('多了一个硬链接', async () => {
      const w = await projectFile(ORIGINAL)
      const e = await edit(w.read, w.target(RULE), '用 pnpm 安装依赖')
      await link(w.path, join(w.root, 'twin.md'))
      expect(await write(e)).toEqual({ ok: false, reason: 'changed' })
      expect(await readFile(join(w.root, 'twin.md'), 'utf8')).toBe(ORIGINAL)
      expect(await temps(w.project)).toEqual([])
    })
  })

  describe('原文件的组和临时文件默认的组不同', () => {
    const RULE = '- 用 npm 安装依赖'
    // 原文件要换到当前用户所属的另一个组，用户只属于一个组时造不出这种差异
    it.skipIf(groups.length < 2)('当前用户属于原文件的组：临时文件改成原文件的组后照常替换', async () => {
      const w = await projectFile(`${RULE}\n`)
      const fallback = await defaultGid(w.project)
      const own = groups.find(g => g !== fallback)!
      await chown(w.path, process.getuid!(), own)
      expect((await stat(w.path)).gid).not.toBe(fallback)
      expect(await write(await edit(w.read, w.target(RULE), '用 pnpm 安装依赖'))).toEqual({ ok: true })
      expect((await stat(w.path)).gid).toBe(own)
      expect(await readFile(w.path, 'utf8')).toBe('- 用 pnpm 安装依赖\n')
    })

    it.skipIf(foreignGid === undefined)('当前用户改不成原文件的组：改名前拒绝，原文件不动、临时文件删掉', async () => {
      const w = await projectFile('占位\n')
      await chown(w.project, process.getuid!(), process.getgid!())
      const outside = await mkdtemp(join(FOREIGN_PARENT, 'pm-rule-edit-gid-'))
      try {
        const made = join(outside, 'AGENTS.md')
        await writeFile(made, `${RULE}\n`)
        expect((await stat(made)).gid).toBe(foreignGid)
        await rm(w.path)
        await rename(made, w.path)
        expect(await defaultGid(w.project)).not.toBe(foreignGid)
        const e = await edit(w.read, w.target(RULE), '用 pnpm 安装依赖')
        expect(await write(e)).toEqual({ ok: false, reason: 'group' })
        expect(await readFile(w.path, 'utf8')).toBe(`${RULE}\n`)
        expect(await temps(w.project)).toEqual([])
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    })
  })

  it.skipIf(!canDenyAccess)('建不了临时文件时报读写出错、原文件不动、不留临时文件', async () => {
    const w = await projectFile('- 用 npm 安装依赖\n')
    const e = await edit(w.read, w.target('- 用 npm 安装依赖'), '用 pnpm 安装依赖')
    await chmod(w.project, 0o555)
    try {
      expect(await write(e)).toEqual({ ok: false, reason: 'io' })
    } finally {
      await chmod(w.project, 0o755)
    }
    expect(await readFile(w.path, 'utf8')).toBe('- 用 npm 安装依赖\n')
    expect(await temps(w.project)).toEqual([])
  })
})
