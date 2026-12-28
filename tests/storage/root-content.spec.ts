import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { ARCHIVE_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { countMemories, hasUserContent, mayHoldUserContent } from '../../src/storage/root-content.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { record } from '../helpers/record.ts'

// 一个记忆根里有没有用户的东西：记忆正文，或者「不回看」的会话。记忆用真实的文件表写进去。

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-root-content-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const table = (at = root) => new FileTable({ root: at, stats: new InMemoryKvTable(), log: { info() {}, warn() {}, error() {} } })
const project = '/work/app'

describe('有没有用户内容', () => {
  it('目录不在、是空的：没有', async () => {
    expect(await hasUserContent(join(root, '不在'))).toBe(false)
    expect(await hasUserContent(root)).toBe(false)
  })

  it('全局层有一条：有；彻底删掉、只剩自动生成的索引页：没有', async () => {
    const memory = record({ scope: 'global' })
    await table().create(memory)
    expect(await hasUserContent(root)).toBe(true)
    await table().delete(memory.id, { kind: 'global' })
    await table().maintain([join(root, 'global')])
    expect(await hasUserContent(root)).toBe(false)
  })

  it('只有一个项目里有：有', async () => {
    await table().create(record({ scope: 'workspace', workspacePath: project }))
    expect(await hasUserContent(root)).toBe(true)
  })

  it.each([
    ['全局层', { scope: 'global' }, 'global'],
    ['项目层', { scope: 'workspace', workspacePath: project }, workspaceDirName(project)],
  ] as const)('%s只剩归档里的：有', async (_label, scope, dir) => {
    await table().create(record({ ...scope, status: 'deleted' }))
    // 归档的确是唯一的一处
    await rename(join(root, dir, ARCHIVE_DIR), join(root, '挪开'))
    expect(await hasUserContent(root)).toBe(false)
    await rename(join(root, '挪开'), join(root, dir, ARCHIVE_DIR))
    expect(await hasUserContent(root)).toBe(true)
  })

  it('没有标记的文件夹不是项目，里面的 .md 不算', async () => {
    await mkdir(join(root, '笔记'))
    await writeFile(join(root, '笔记', 'README.md'), '说明')
    expect(await hasUserContent(root)).toBe(false)
    await writeFile(join(root, '笔记', WORKSPACE_MARKER), project)
    expect(await hasUserContent(root)).toBe(true)
  })

  it('项目目录是接到别处的链接：照样认', async () => {
    const elsewhere = join(root, '别处')
    await table(elsewhere).create(record({ scope: 'workspace', workspacePath: project }))
    const memoryRoot = join(root, 'memories')
    await mkdir(memoryRoot)
    await symlink(join(elsewhere, workspaceDirName(project)), join(memoryRoot, workspaceDirName(project)), 'junction')
    expect(await hasUserContent(memoryRoot)).toBe(true)
  })

  it.skipIf(!canDenyAccess)('项目目录是接到别处的链接、标记读不了：说不准里面有没有，按有算', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'pm-root-content-outside-'))
    try {
      await table(outside).create(record({ scope: 'workspace', workspacePath: project }))
      const dir = join(outside, workspaceDirName(project))
      await symlink(dir, join(root, 'my-project'), 'junction')
      await chmod(join(dir, WORKSPACE_MARKER), 0o000)
      expect(await hasUserContent(root)).toBe(true)
      expect(await mayHoldUserContent(root)).toBe(true)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('只有「不回看」的会话：有；取消之后没有', async () => {
    const list = new NoReviewList(root)
    await list.mark('s1', 100)
    expect(await hasUserContent(root)).toBe(true)
    await list.unmark('s1')
    expect(await hasUserContent(root)).toBe(false)
  })

  it('「不回看」的文件坏了：照样算有', async () => {
    await new NoReviewList(root).mark('s1', 100)
    await writeFile(join(root, '.state/no-review/坏的.json'), '{ 坏的')
    expect(await hasUserContent(root)).toBe(true)
  })

  it.skipIf(!canDenyAccess).each(['global', '.state/no-review'])('%s 列不出来：抛错，不当成没有', async dir => {
    await mkdir(join(root, dir), { recursive: true })
    await chmod(join(root, dir), 0)
    try {
      await expect(hasUserContent(root)).rejects.toMatchObject({ code: 'EACCES' })
    } finally {
      await chmod(join(root, dir), 0o700)
    }
  })
})

describe('挪走之前更保守的那一问', () => {
  it('空的、只有自动生成的索引页：没有', async () => {
    expect(await mayHoldUserContent(root)).toBe(false)
    const memories = [record({ scope: 'global' }), record({ scope: 'workspace', workspacePath: project })]
    for (const memory of memories) await table().create(memory)
    await table().maintain([join(root, 'global'), join(root, workspaceDirName(project))])
    await table().delete(memories[0]!.id, { kind: 'global' })
    await table().delete(memories[1]!.id, { kind: 'workspace', workspacePath: project })
    await table().maintain([join(root, 'global'), join(root, workspaceDirName(project))])
    expect(await mayHoldUserContent(root)).toBe(false)
  })

  it.each([
    ['项目目录里没有标记文件', workspaceDirName(project)],
    ['没有标记文件的项目目录的归档', join(workspaceDirName(project), ARCHIVE_DIR)],
    ['记忆根顶层', '.'],
    ['更深的目录', join('挪过来的', '旧的', 'global')],
  ])('%s有记忆文件：有', async (_label, dir) => {
    await mkdir(join(root, dir), { recursive: true })
    await writeFile(join(root, dir, '部署方式.md'), '正文')
    expect(await hasUserContent(root)).toBe(false)
    expect(await mayHoldUserContent(root)).toBe(true)
  })

  it('只有「不回看」的会话：有', async () => {
    await new NoReviewList(root).mark('s1', 100)
    expect(await mayHoldUserContent(root)).toBe(true)
  })
})

describe('有几条在用的记忆', () => {
  it.each(['._旧名字.md', '.#旧名字.md'])('%s 里是合法记忆就数，是系统或编辑器生成的不数', async name => {
    const memory = record({ scope: 'global' })
    await table().create(memory)
    const [file] = (await readdir(join(root, 'global'))).filter(entry => entry.endsWith('.md') && entry !== 'MEMORY.md')
    await rename(join(root, 'global', file!), join(root, 'global', name))
    // 核心读得到，数出来也要有
    expect((await table().readScope([join(root, 'global')])).records).toHaveLength(1)
    expect(await countMemories(root)).toBe(1)
    await writeFile(join(root, 'global', name), '二进制')
    expect(await countMemories(root)).toBe(0)
  })

  it('全局层和各项目层的都数；归档里的、不是项目的文件夹里的、系统的伴生文件不数', async () => {
    expect(await countMemories(join(root, '不在'))).toBe(0)
    await table().create(record({ scope: 'global' }))
    await table().create(record({ scope: 'workspace', workspacePath: project }))
    await table().create(record({ scope: 'workspace', workspacePath: project, status: 'deleted' }))
    await writeFile(join(root, 'global', '._x.md'), '')
    await mkdir(join(root, '笔记'))
    await writeFile(join(root, '笔记', 'README.md'), '说明')
    expect(await countMemories(root)).toBe(2)
  })

  it('有一个项目接到别处、现在跟不到：数不准，不给数', async () => {
    await table().create(record({ scope: 'global' }))
    await symlink(join(root, '没挂载', 'app'), join(root, 'app'), 'junction')
    expect(await countMemories(root)).toBeUndefined()
  })
})
