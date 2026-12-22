import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyListedUnread } from '../../src/storage/listed-unread.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { canMakeFifo } from '../helpers/platform.ts'

// 列得出、没读成的路径再分一次类：真实临时目录里造断链、命名管道、链接环，不换掉文件系统。

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'listed-unread-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('classifyListedUnread', () => {
  it('路径已经不在（列出之后被删）：丢掉', async () => {
    expect(await classifyListedUnread([join(dir, 'gone.md')])).toEqual([])
  })

  it('断链：记成断链，原因中英并写，带完整路径和目标；相对目标按链接所在目录的真实位置换成绝对路径', async () => {
    const rel = join(dir, 'rel.md')
    const abs = join(dir, 'abs.md')
    await symlink('../elsewhere/gone.md', rel)
    await symlink(join(dir, 'missing.md'), abs)
    expect(await classifyListedUnread([rel, abs])).toEqual([
      { path: rel, stage: 'read', error: `符号链接指向的文件不在 / Symbolic link target is missing：${rel} → ${join(await realpath(dir), '..', 'elsewhere', 'gone.md')}` },
      { path: abs, stage: 'read', error: `符号链接指向的文件不在 / Symbolic link target is missing：${abs} → ${join(dir, 'missing.md')}` },
    ])
  })

  it('链接所在的目录本身经过符号链接：相对目标按目录的真实位置换算，和系统实际解析到的一致', async () => {
    await mkdir(join(dir, 'real', 'g'), { recursive: true })
    await mkdir(join(dir, 'via'))
    await symlink(join(dir, 'real', 'g'), join(dir, 'via', 'g'))
    await symlink('../x.md', join(dir, 'real', 'g', 'r.md'))
    const viaLink = join(dir, 'via', 'g', 'r.md')
    expect(await classifyListedUnread([viaLink])).toEqual([
      { path: viaLink, stage: 'read', error: `符号链接指向的文件不在 / Symbolic link target is missing：${viaLink} → ${join(await realpath(dir), 'real', 'x.md')}` },
    ])
  })

  it('读完之后恢复成普通文件或目录：丢掉', async () => {
    await writeFile(join(dir, 'back.md'), '正文')
    await mkdir(join(dir, 'folder.md'))
    await symlink('back.md', join(dir, 'link-back.md'))
    expect(await classifyListedUnread([join(dir, 'back.md'), join(dir, 'folder.md'), join(dir, 'link-back.md')])).toEqual([])
  })

  it.skipIf(!canMakeFifo)('命名管道和指向命名管道的链接：记成「不是普通文件」，带完整路径', async () => {
    const pipe = join(dir, 'pipe.md')
    const link = join(dir, 'pipe-link.md')
    execFileSync('mkfifo', [pipe])
    await symlink('pipe.md', link)
    expect(await classifyListedUnread([pipe, link])).toEqual([
      { path: pipe, stage: 'read', error: `不是普通文件 / Not a regular file：${pipe}` },
      { path: link, stage: 'read', error: `不是普通文件 / Not a regular file：${link}` },
    ])
  })

  it('探测本身报错（链接成环）：按坏文件记，原因是系统原话', async () => {
    const loop = join(dir, 'loop.md')
    await symlink('loop.md', loop)
    const [entry, ...rest] = await classifyListedUnread([loop])
    expect(rest).toEqual([])
    expect(entry!.path).toBe(loop)
    expect(entry!.stage).toBe('read')
    expect(entry!.error).toMatch(/^ELOOP: .*loop\.md/)
  })

  it('原因里的路径和目标过遮挡：链接目标里的密钥不原样出现', async () => {
    const link = join(dir, 'leak.md')
    await symlink(join(dir, `${FAKE_SECRET.sk}.md`), link)
    const [entry] = await classifyListedUnread([link])
    expect(entry!.error).toContain('符号链接指向的文件不在 / Symbolic link target is missing：')
    expect(entry!.error).not.toContain(FAKE_SECRET.sk)
  })
})
