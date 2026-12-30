import { chmod, lstat, mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { locateRoots } from '../../src/hosts/dsh/relocation.ts'
import { workspaceDirName } from '../../src/storage/paths.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { record } from '../helpers/record.ts'
import { exists, expectMovedIn, relocationHome, treeOf, withPlugin, type RelocationHome } from '../helpers/relocation-world.ts'
import { writeMemoryFile } from '../helpers/vector.ts'

registerPluginCleanup()

let w: RelocationHome
beforeEach(async () => { w = await relocationHome() })

const text = '测试记忆'
const oldMemory = () => record({ name: '旧版测试记忆', summary: '旧版测试记忆', content: '旧版测试记忆' })
const quiet = { info() {}, warn() {}, error() {} }

async function writeOtherData() {
  for (const file of ['MEMORY.md', 'USER.md', 'SUGGESTIONS.jsonl', 'daily/2026-12-30.md', 'projects/3f2a9c/MEMORY.md']) {
    const path = join(w.O, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `测试数据 ${file}\n`)
  }
}

async function expectLeftAlone() {
  const before = await treeOf(w.O)
  const check = async (logs: string[], first: boolean) => {
    expect((await lstat(w.O)).isSymbolicLink()).toBe(false)
    expect(await treeOf(w.O)).toEqual(before)
    expect(await exists(join(w.userDir, '.state'))).toBe(false)
    expect(await exists(w.S)).toBe(false)
    expect(await exists(join(w.T, 'op-journal.sqlite'))).toBe(true)
    const project = workspaceDirName(join(w.home, 'work'))
    expect(await readFile(join(w.N, project, `${text}.md`), 'utf8')).toContain(text)
    expect(logs.filter(line => line.includes('两个位置各有一份'))).toEqual([])
    const notices = logs.filter(line => line.startsWith('info') && line.includes(w.O))
    expect(notices).toHaveLength(first ? 1 : 0)
    if (first) {
      expect(notices[0]).toContain('没有本插件写过的内容，没有动它')
      expect(notices[0]).toContain(w.N)
    }
  }
  const { id, logs } = await withPlugin({}, async t => {
    const id = await t.remember(text)
    await t.sync()
    return { id, logs: t.logs }
  })
  await check(logs, true)
  const next = await withPlugin({}, async t => {
    expect(await t.search(text)).toMatchObject([{ id, content: text }])
    return t.logs
  })
  await check(next, false)
}

it('老位置只有其他程序的测试数据，存记忆、同步和重启都用新位置，老目录原样不动', async () => {
  await writeOtherData()
  await expectLeftAlone()
})

it('老位置是空目录，存记忆、同步和重启后仍是空目录', async () => {
  await mkdir(w.O, { recursive: true })
  await expectLeftAlone()
})

it.each([
  ['global 里的一条记忆', () => writeMemoryFile(w.O, oldMemory())],
  ['空的 .state 目录', () => mkdir(join(w.O, '.state'), { recursive: true })],
  ['带空 .workspace 的目录', async () => {
    await mkdir(join(w.O, '项目'), { recursive: true })
    await writeFile(join(w.O, '项目/.workspace'), '')
  }],
  ['丢了 .workspace 的项目目录名', () => mkdir(join(w.O, '项目-1a2b3c4d'), { recursive: true })],
])('老位置只有%s，照常搬完', async (_label, arrange) => {
  await arrange()
  const before = await treeOf(w.O)
  await locateRoots('', quiet)
  await expectMovedIn(w)
  expect(await treeOf(w.N)).toMatchObject(before)
})

it('只有一个项目目录和一条测试记忆，没有 .state，搬完还能查到这条记忆', async () => {
  const memory = record({ name: text, summary: text, content: text, scope: 'workspace', workspacePath: join(w.home, 'work') })
  const path = await writeMemoryFile(w.O, memory)
  // 旧版项目记忆没有正文摘要字段 digest。
  await writeFile(path, (await readFile(path, 'utf8')).replace(/^digest: .*\n/m, ''))
  await withPlugin({}, async t => {
    expect(await t.search(text)).toMatchObject([{ id: memory.id, content: text }])
  })
  await expectMovedIn(w)
})

it('测试记忆和其他程序的测试数据混在一起，整个目录原样搬过去', async () => {
  await writeOtherData()
  await writeMemoryFile(w.O, oldMemory())
  const before = await treeOf(w.O)
  await locateRoots('', quiet)
  await expectMovedIn(w)
  expect(await treeOf(w.N)).toMatchObject(before)
})

it.skipIf(!canDenyAccess).each([
  ['能进老目录但列不出内容', () => w.O, 0o300],
  ['进不了子目录，查不到 .workspace', () => join(w.O, '项目'), 0],
] as const)('%s，仍尝试搬家，检查失败后用老位置', async (_label, dir, mode) => {
  await mkdir(dir(), { recursive: true })
  await chmod(dir(), mode)
  const info = vi.fn()
  try {
    expect(await locateRoots('', { ...quiet, info })).toEqual({ memoryRoot: w.O, localStateDir: w.S })
    expect(info).toHaveBeenCalledWith(expect.stringContaining('没有搬到新位置'))
  } finally {
    await chmod(dir(), 0o700)
  }
})

it('老位置只有指向外部目录的 global 链接，留在老位置，测试记忆仍能查到', async () => {
  const memory = oldMemory()
  const path = await writeMemoryFile(w.home, memory)
  await mkdir(w.O, { recursive: true })
  await symlink(dirname(path), join(w.O, 'global'), 'junction')
  await withPlugin({}, async t => {
    expect(await t.search('旧版')).toMatchObject([{ id: memory.id, content: memory.content }])
    expect(t.logs.some(line => line.includes('没有搬到新位置'))).toBe(true)
  })
  expect(await exists(join(w.S, 'op-journal.sqlite'))).toBe(true)
  expect(await exists(w.N)).toBe(false)
})

it('其他程序的目录里有指向文件的链接，老目录和链接都不动', async () => {
  await writeOtherData()
  await symlink(join(w.O, 'USER.md'), join(w.O, '链接'))
  await expectLeftAlone()
})

it('同名普通文件、近似目录名和更深一层的记号都不触发搬家', async () => {
  await mkdir(join(w.O, '项目-1234ABCD/global'), { recursive: true })
  await mkdir(join(w.O, '项目-1234567'), { recursive: true })
  await mkdir(join(w.O, '项目-12345678x'), { recursive: true })
  await writeFile(join(w.O, 'global'), '测试数据')
  await writeFile(join(w.O, '项目-12345678'), '测试数据')
  await expectLeftAlone()
})

it('项目链接指向的目录里有空 .workspace，仍走搬家检查，因有链接用老位置', async () => {
  await mkdir(w.O, { recursive: true })
  await writeFile(join(w.home, '.workspace'), '')
  await symlink(w.home, join(w.O, '项目'), 'junction')
  expect(await locateRoots('', quiet)).toEqual({ memoryRoot: w.O, localStateDir: w.S })
})

it('项目目录名对得上，链接断了也用老位置', async () => {
  await mkdir(w.O, { recursive: true })
  await symlink(join(w.home, '项目'), join(w.O, '项目-1234abcd'), 'junction')
  expect(await locateRoots('', quiet)).toEqual({ memoryRoot: w.O, localStateDir: w.S })
})

it('在新位置记过之后老位置换成了旧版记忆库，重启提示有两份，用新位置，两边都不搬', async () => {
  await writeOtherData()
  const id = await withPlugin({}, t => t.remember(text))
  expect((await lstat(w.O)).isDirectory()).toBe(true)
  await rename(w.O, join(w.home, '测试数据'))
  await writeMemoryFile(w.O, oldMemory())
  const [oldRoot, newRoot] = [await treeOf(w.O), await treeOf(w.N)]
  const warn = vi.fn()
  expect(await locateRoots('', { ...quiet, warn })).toEqual({ memoryRoot: w.N, localStateDir: w.T })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('两个位置各有一份'))
  expect(await treeOf(w.N)).toEqual(newRoot)
  await withPlugin({}, async t => {
    expect(await t.search(text)).toMatchObject([{ id, content: text }])
    expect(await t.search('旧版')).toEqual([])
  })
  expect(await treeOf(w.O)).toEqual(oldRoot)
})
