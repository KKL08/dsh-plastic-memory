import { lstat, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { locateRoots } from '../../src/hosts/dsh/relocation.ts'
import { writeRelocationMarker } from '../../src/storage/relocation-marker.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { exists, relocationHome, rememberAt, treeOf, useOnce, withPlugin, type RelocationHome } from '../helpers/relocation-world.ts'
import { writeFaults } from '../helpers/write-faults.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))

// ~/.dsh 单独在一个盘上（容器多半只把它存在外面）时，全新安装的记忆库放哪里：O、S 是 ~/.dsh 下的记忆根和本机状态目录，N、T 是用户目录下的。
// 盘号是换出来的，盘上的东西由真实的插件写出来。

registerPluginCleanup()

let w: RelocationHome
beforeEach(async () => {
  w = await relocationHome()
  vi.stubEnv('PLASTIC_MEMORY_HOME', undefined)
  await mkdir(join(w.home, '.dsh'))
  mount('.dsh')
})
afterEach(() => { writeFaults.devOf = undefined })

const text = '周末去海边看日出'
const quiet = { info() {}, warn() {}, error() {} }
const oldPair = () => ({ memoryRoot: w.O, localStateDir: w.S })
const newPair = () => ({ memoryRoot: w.N, localStateDir: w.T })
const locate = () => locateRoots('', quiet)

/** 家目录下的这几处各在一个别的盘上，其余的和家目录同盘。 */
function mount(...names: string[]) {
  const roots = names.map(name => join(w.home, name))
  writeFaults.devOf = path => {
    const at = roots.findIndex(root => path === root || path.startsWith(root + sep))
    return at < 0 ? undefined : -1 - at
  }
}

/** 建出新位置的空库：同盘时用过一次，没记过东西。 */
async function useNewPlaceOnce() {
  mount()
  await useOnce()
  mount('.dsh')
  expect(await exists(join(w.N, '.state'))).toBe(true)
  expect(await exists(w.O)).toBe(false)
}

/** 启动两次，第一次什么都不记，都用给定的一对；之后记的，再启动还读得到。 */
async function expectAlways(pair: () => { memoryRoot: string; localStateDir: string }) {
  for (let i = 0; i < 2; i++) {
    expect(await locate()).toEqual(pair())
    await useOnce()
  }
  const id = await withPlugin({}, t => t.remember(text))
  expect(await exists(join(pair().localStateDir, 'op-journal.sqlite'))).toBe(true)
  expect(await locate()).toEqual(pair())
  await withPlugin({ memoryRoot: pair().memoryRoot }, async t => { expect(await t.search('海边')).toMatchObject([{ id, content: text }]) })
}

describe('~/.dsh 单独在别的盘上，两处都没有记过东西：用 ~/.dsh 下的那一对', () => {
  it('全新安装：记忆和本机状态都在 ~/.dsh 下，家目录里别的都没了也还读得到，日志里写明用哪里、为什么', async () => {
    const id = await withPlugin({}, async t => {
      const notices = t.logs.filter(line => line.includes(w.O))
      expect(notices).toEqual([expect.stringMatching(/^info .*不在同一个盘/)])
      const saved = await t.remember(text)
      await t.sync()
      return saved
    })
    expect(await exists(join(w.S, 'op-journal.sqlite'))).toBe(true)
    expect(await exists(w.N)).toBe(false)
    expect(await exists(w.T)).toBe(false)
    await rm(join(w.home, '.lightcone'), { recursive: true, force: true })
    await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ id, content: text }]) })
    expect((await lstat(w.O)).isDirectory()).toBe(true)
  })

  it.each([
    ['新位置不存在', async () => {}],
    ['新位置建过但是空的', useNewPlaceOnce],
    ['老位置是空目录', () => mkdir(w.O)],
    ['PLASTIC_MEMORY_HOME 是空白', async () => { vi.stubEnv('PLASTIC_MEMORY_HOME', '  ') }],
    ['~/.dsh 是通向那个盘的链接', async () => {
      await rm(join(w.home, '.dsh'), { recursive: true })
      await mkdir(join(w.home, '数据盘'))
      await symlink(join(w.home, '数据盘'), join(w.home, '.dsh'), 'junction')
    }],
  ])('%s：每次启动都用它', async (_label, arrange) => {
    await arrange()
    await expectAlways(oldPair)
  })
})

describe('照旧用新位置', () => {
  it.each([
    ['~/.dsh 和家目录同盘', () => { mount() }],
    ['~/.lightcone 在另一个盘上，里面还没有东西', async () => { await mkdir(join(w.home, '.lightcone')); mount('.dsh', '.lightcone') }],
    ['用户目录在另一个盘上', async () => { await mkdir(w.userDir, { recursive: true }); mount('.dsh', '.lightcone/plastic-memory') }],
  ])('%s', async (_label, arrange) => {
    await arrange()
    await expectAlways(newPair)
    expect(await exists(w.O)).toBe(false)
  })

  it('设了 PLASTIC_MEMORY_HOME：用它指的位置', async () => {
    const userDir = join(w.home, '我的记忆')
    vi.stubEnv('PLASTIC_MEMORY_HOME', userDir)
    await expectAlways(() => ({ memoryRoot: join(userDir, 'memories'), localStateDir: join(userDir, 'state') }))
    expect(await exists(w.O)).toBe(false)
  })

  it('新位置记过东西：还用它，不搬', async () => {
    const id = await rememberAt(w.N, text)
    expect(await locate()).toEqual(newPair())
    await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
    expect(await exists(w.O)).toBe(false)
  })

  it('新位置记过东西、老位置另有一个空库：每次启动都用新位置', async () => {
    const id = await rememberAt(w.N, text)
    await useOnce({ memoryRoot: w.O })
    for (let i = 0; i < 2; i++) {
      expect(await locate()).toEqual(newPair())
      await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
    }
  })

  it('搬过家、老位置的记忆链接删了，只带来 ~/.dsh：本机状态的链接断了，不用老位置', async () => {
    mount()
    await useOnce({ memoryRoot: w.O })
    await useOnce()
    expect((await lstat(w.S)).isSymbolicLink()).toBe(true)
    await rm(w.O)
    await rm(join(w.home, '.lightcone'), { recursive: true })
    mount('.dsh')
    await expectAlways(newPair)
  })

  it('老位置是别的程序的目录：不混进去', async () => {
    await mkdir(w.O)
    await writeFile(join(w.O, 'USER.md'), '测试数据')
    const before = await treeOf(w.O)
    await expectAlways(newPair)
    expect(await treeOf(w.O)).toEqual(before)
  })

  it('老位置是指向新位置的断链：建出来之后链接通了，还用新位置', async () => {
    await symlink(w.N, w.O, 'junction')
    await expectAlways(newPair)
    expect((await lstat(w.O)).isSymbolicLink()).toBe(true)
  })

  it('新位置是断链，指的地方这次没接上：不换成一个空库', async () => {
    await mkdir(dirname(w.N), { recursive: true })
    await symlink(join(w.home, '没接上的盘'), w.N, 'junction')
    expect(await locate()).toEqual(newPair())
  })

  it('搬到一半的空库：先接着搬完', async () => {
    await useNewPlaceOnce()
    await writeRelocationMarker(w.N, { version: 1, from: oldPair(), to: newPair(), startedAt: 1 })
    expect(await locate()).toEqual(newPair())
    expect((await lstat(w.O)).isSymbolicLink()).toBe(true)
  })
})
