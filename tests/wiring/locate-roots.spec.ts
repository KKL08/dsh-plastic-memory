import { chmod, lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { stateDirAtNewRoot } from '../../src/hosts/dsh/relocation.ts'
import * as plugin from '../../src/index.ts'
import { MemoryStore } from '../../src/store.ts'
import { writeFormatVersion } from '../../src/storage/root-contract.ts'
import { writeRelocationMarker, type RelocationMarker } from '../../src/storage/relocation-marker.ts'
import { relocationPlaces } from '../../src/storage/relocation-places.ts'
import { canNameWithTrailingSpace, canDenyAccess, reportsNotDirectory } from '../helpers/platform.ts'
import { makeTmpRoot, registerPluginCleanup } from '../helpers/plugin-host.ts'
import { boot, exists, relocationHome, rememberAt, treeOf, useOnce, withPlugin, type RelocationHome } from '../helpers/relocation-world.ts'
import { fakeWorkspaceHost } from '../helpers/workspace-host.ts'

// 启动时用哪个记忆根和本机状态目录：记忆库以前缺省在 ~/.dsh 下（O 和 S），现在缺省在用户目录下（N 和 T）。
// 每条用例的家目录都是自己的临时目录，盘上的东西由真实的插件写出来。

registerPluginCleanup()

let w: RelocationHome
beforeEach(async () => { w = await relocationHome() })

const text = '周末去海边看日出'
const otherText = '下周去山里拍星空'

/** 没写完成的搬家标记：从 O、S 搬到 N、T。 */
const unfinished = (): RelocationMarker => ({
  version: 1, from: { memoryRoot: w.O, localStateDir: w.S }, to: { memoryRoot: w.N, localStateDir: w.T }, startedAt: 1,
})

/** 记忆根里的记忆文件，自动生成的索引页不算。 */
const memoryFilesIn = async (root: string) =>
  Object.keys(await treeOf(root)).filter(path => path.endsWith('.md') && !/MEMORY\.md$|[\\/]_index[\\/]/.test(path))

/** 建链接，上级目录不在就先建。 */
async function link(target: string, path: string) {
  await mkdir(dirname(path), { recursive: true })
  await symlink(target, path, 'junction')
}

/** 插件没装上：抛错、什么都没注册、核心没装配，临时家目录里一样东西都没变。返回抛出的错。 */
async function expectRefused(raw: object = {}): Promise<Error> {
  await mkdir(join(w.home, 'work'), { recursive: true })
  const before = await treeOf(w.home)
  const registered: string[] = []
  const registerSteps = vi.spyOn(MemoryStore.prototype, 'registerSteps')
  try {
    const error = await boot(raw, { registered }).then(() => new Error('插件照常启动了'), (err: Error) => err)
    expect(error.message).not.toBe('插件照常启动了')
    expect(registered).toEqual([])
    expect(registerSteps).not.toHaveBeenCalled()
    expect(await treeOf(w.home)).toEqual(before)
    return error
  } finally {
    registerSteps.mockRestore()
  }
}

describe('不按盘上的情况定的', () => {
  /** 用过一次之后：东西都在给定的一对里，用户目录下没有新位置的两个目录。 */
  async function expectUsedOnly(raw: object, memoryRoot: string, stateDir: string) {
    const id = await withPlugin(raw, async t => {
      const saved = await t.remember(text)
      await t.sync()
      return saved
    })
    expect(await memoryFilesIn(memoryRoot)).not.toEqual([])
    expect(await exists(join(stateDir, 'op-journal.sqlite'))).toBe(true)
    // 不搬家的也不去拿搬家锁
    expect(await exists(join(w.userDir, '.state'))).toBe(false)
    expect(await exists(w.N)).toBe(false)
    expect(await exists(w.T)).toBe(false)
    await withPlugin(raw, async t => { expect(await t.search('海边')).toMatchObject([{ id, content: text }]) })
  }
  const digestDirIn = async (dataDir: string) => {
    const names = await readdir(join(dataDir, 'plastic-memory'))
    expect(names).toHaveLength(1)
    return join(dataDir, 'plastic-memory', names[0]!)
  }

  it('配置里指定了记忆根：用它，本机状态目录照旧在 DSH 数据目录下；老位置的记忆不看', async () => {
    const memoryRoot = join(w.home, '我的记忆')
    await withPlugin({ memoryRoot }, t => t.remember(otherText))
    const stateDir = await digestDirIn(join(w.home, '.dsh'))
    await rememberAt(w.O, otherText)
    const before = await treeOf(w.O)
    await expectUsedOnly({ memoryRoot }, memoryRoot, stateDir)
    expect(await treeOf(w.O)).toEqual(before)
  })

  it('配置里明写老位置：还是老位置那一对', async () => {
    await expectUsedOnly({ memoryRoot: w.O }, w.O, w.S)
  })

  it('DSH_HOME 指向别处：用它下面的一对，默认位置的记忆不看', async () => {
    await rememberAt(w.O, otherText)
    const dshHome = join(w.home, '另一处')
    vi.stubEnv('DSH_HOME', dshHome)
    await useOnce()
    await expectUsedOnly({}, join(dshHome, 'memories'), await digestDirIn(dshHome))
  })

  const expectRelativeToCwd = async (raw: string) => {
    await rememberAt(w.O, otherText)
    vi.stubEnv('DSH_HOME', raw)
    const before = process.cwd()
    process.chdir(await makeTmpRoot())
    try {
      await useOnce()
      await expectUsedOnly({}, join(process.cwd(), raw, 'memories'), await digestDirIn(join(process.cwd(), raw)))
    } finally {
      process.chdir(before)
    }
  }
  it.each(['', '~/.dsh'])('DSH_HOME 是 %j：照旧用相对当前目录的那一对', expectRelativeToCwd)
  it.skipIf(!canNameWithTrailingSpace)('DSH_HOME 是 "  "：照旧用相对当前目录的那一对', () => expectRelativeToCwd('  '))

  it.each([
    ['原样', () => w.N],
    ['带末尾的斜杠', () => `${w.N}/`],
    ['相对路径', () => relative(process.cwd(), w.N)],
  ])('配置里明写新位置（%s）：本机状态目录和缺省用新位置的是同一个，~/.dsh 下什么都不建', async (_label, memoryRoot) => {
    const id = await rememberAt(memoryRoot(), text)
    expect(await exists(join(w.T, 'op-journal.sqlite'))).toBe(true)
    expect(await exists(join(w.home, '.dsh'))).toBe(false)
    await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
    expect(await exists(join(w.home, '.dsh'))).toBe(false)
  })

  it('DSH_HOME 指向别处、配置里明写新位置：本机状态目录也是新位置的那一个，那个数据目录下只有它自己的对话记录库和关键词索引', async () => {
    const dshHome = join(w.home, '另一处')
    vi.stubEnv('DSH_HOME', dshHome)
    await rememberAt(w.N, text)
    expect(await exists(join(w.T, 'op-journal.sqlite'))).toBe(true)
    const files = Object.entries(await treeOf(dshHome).catch(() => ({}))).filter(([, kind]) => kind !== '目录').map(([path]) => path)
    expect(files.filter(path => !/^plastic-memory\/[0-9a-f]{16}\/dialogue-(records|keywords-v1-g1)\.sqlite/.test(path))).toEqual([])
  })

  it('DSH_HOME 指向别处、配置里明写新位置：对话记录各收各的，缺省实例收过的那一批不被清掉', async () => {
    /** 这个库现在读的是第几代：整库清掉重收一次就换一代。 */
    const generationOf = (stateDir: string) => {
      const db = new DatabaseSync(join(stateDir, 'dialogue-records.sqlite'), { readOnly: true })
      try {
        return (db.prepare('SELECT gen FROM generations WHERE is_read = 1').get() as { gen: number }).gen
      } finally { db.close() }
    }
    await withPlugin({}, async t => { expect(await t.readOther()).toMatchObject({ kind: 'ok' }) })
    const generation = generationOf(w.T)
    const dshHome = join(w.home, '另一处')
    vi.stubEnv('DSH_HOME', dshHome)
    await withPlugin({ memoryRoot: w.N }, async t => { expect(await t.readOther()).toMatchObject({ kind: 'ok' }) })
    expect(await exists(join(await digestDirIn(dshHome), 'dialogue-records.sqlite'))).toBe(true)
    vi.stubEnv('DSH_HOME', undefined)
    await withPlugin({}, async t => { expect(await t.readOther()).toMatchObject({ kind: 'ok' }) })
    expect(generationOf(w.T)).toBe(generation)
  })
})

describe('缺省情形，按盘上的情况定', () => {
  it.each([
    ['没设', () => undefined],
    ['是默认位置的绝对路径', () => join(w.home, '.dsh')],
    ['是默认位置的绝对路径、带末尾的斜杠', () => `${join(w.home, '.dsh')}/`],
  ])('新装，DSH_HOME %s：记忆建在新位置，本机状态也在新位置，没有链接、没有标记', async (_label, dshHome) => {
    vi.stubEnv('DSH_HOME', dshHome())
    const id = await withPlugin({}, async t => {
      const saved = await t.remember(text)
      await t.freeze()
      await t.sync()
      return saved
    })
    expect(await exists(join(w.home, '.dsh'))).toBe(false)
    expect(await exists(join(w.N, 'global/MEMORY.md'))).toBe(true)
    expect(await exists(join(w.T, 'op-journal.sqlite'))).toBe(true)
    expect(await exists(join(w.N, '.state/relocation.json'))).toBe(false)
    expect(Object.values(await treeOf(w.home)).filter(entry => entry.startsWith('→'))).toEqual([])
    // 重启之后还是这一对
    await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
  })

  it('老位置是断掉的链接、指向还没有的新位置：用新位置，建出来之后老链接恢复可用', async () => {
    await link(w.N, w.O)
    const id = await withPlugin({}, t => t.remember(text))
    expect(await exists(join(w.T, 'op-journal.sqlite'))).toBe(true)
    expect(await memoryFilesIn(w.N)).toHaveLength(1)
    await withPlugin({ memoryRoot: w.O }, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
  })

  it('只有老位置有：搬到新位置，用新位置那一对，老位置是两个链接', async () => {
    const id = await rememberAt(w.O, text)
    await withPlugin({}, async t => {
      expect(await t.search('海边')).toMatchObject([{ id, content: text }])
      await t.remember(otherText)
      await t.sync()
    })
    expect(await memoryFilesIn(w.N)).toHaveLength(2)
    expect((await lstat(w.T)).isDirectory()).toBe(true)
    expect(await readlink(w.O)).toBe(w.N)
    expect(await readlink(w.S)).toBe(w.T)
  })

  it('老位置是用户自己接到别处的链接、新位置不在：用老位置那一对，链接不动', async () => {
    const elsewhere = join(w.home, '网盘/memories')
    await link(elsewhere, w.O)
    await mkdir(elsewhere, { recursive: true })
    const id = await rememberAt(w.O, text)
    await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
    expect((await lstat(w.O)).isSymbolicLink()).toBe(true)
    expect(await exists(w.N)).toBe(false)
    expect(await exists(w.T)).toBe(false)
  })

  it('老位置是用户自己接到别处的链接、里面有记忆，新位置用过但没记过东西：读到链接那一份，新位置原样没动', async () => {
    const elsewhere = join(w.home, '网盘/memories')
    await link(elsewhere, w.O)
    await mkdir(elsewhere, { recursive: true })
    const id = await rememberAt(w.O, text)
    // 链接的目标有一次没挂上，新位置就是那次启动建出来的
    await rename(elsewhere, `${elsewhere}-没挂上`)
    await useOnce()
    await rename(`${elsewhere}-没挂上`, elsewhere)
    const [newRoot, newState] = [await treeOf(w.N), await treeOf(w.T)]
    await withPlugin({}, async t => {
      expect(await t.search('海边')).toMatchObject([{ id, content: text }])
      await t.freeze()
      await t.sync()
    })
    expect((await lstat(w.O)).isSymbolicLink()).toBe(true)
    expect(await treeOf(w.N)).toEqual(newRoot)
    expect(await treeOf(w.T)).toEqual(newState)
  })

  it('两处各有记忆：用新位置，老位置那一对原样不动，每次启动都有一行带两个路径的警告', async () => {
    const id = await withPlugin({}, t => t.remember(text))
    const oldId = await rememberAt(w.O, otherText)
    const [oldRoot, oldState] = [await treeOf(w.O), await treeOf(w.S)]
    for (let i = 0; i < 2; i++) {
      await withPlugin({}, async t => {
        expect(await t.search('海边')).toMatchObject([{ id }])
        expect(await t.search('星空')).toEqual([])
        await t.remember(`第 ${i} 次启动记的`)
        await t.freeze()
        await t.sync()
        expect(t.logs.filter(line => line.startsWith('warn') && line.includes(w.O) && line.includes(w.N))).toHaveLength(1)
      })
    }
    expect(await treeOf(w.O)).toEqual(oldRoot)
    expect(await treeOf(w.S)).toEqual(oldState)
    expect((await lstat(w.S)).isDirectory()).toBe(true)

    // 反过来：用老位置那一份时，新位置那一对也不动
    const [newRoot, newState] = [await treeOf(w.N), await treeOf(w.T)]
    await withPlugin({ memoryRoot: w.O }, async t => { expect(await t.search('星空')).toMatchObject([{ id: oldId }]) })
    expect(await treeOf(w.N)).toEqual(newRoot)
    expect(await treeOf(w.T)).toEqual(newState)
  })

  it('新位置用过但没记过东西、老位置放回了有记忆的备份：读到备份里那条，新位置原样没动', async () => {
    await useOnce()
    // 没记过东西的库也有自动生成的索引页
    expect(await exists(join(w.N, 'global/MEMORY.md'))).toBe(true)
    const [newRoot, newState] = [await treeOf(w.N), await treeOf(w.T)]
    const id = await rememberAt(w.O, text)
    await withPlugin({}, async t => {
      expect(await t.search('海边')).toMatchObject([{ id, content: text }])
      expect(t.logs.filter(line => line.startsWith('info') && line.includes(w.O) && line.includes(w.N))).toHaveLength(1)
      await t.freeze()
      await t.sync()
    })
    expect(await treeOf(w.N)).toEqual(newRoot)
    expect(await treeOf(w.T)).toEqual(newState)
  })

  it('新位置只有「不回看」的会话、老位置有记忆：用新位置，那场对话照旧读不了', async () => {
    await withPlugin({}, async t => {
      expect(await t.readOther()).toMatchObject({ kind: 'ok' })
      await t.markNoReview()
    })
    await rememberAt(w.O, text)
    await withPlugin({}, async t => {
      expect(await t.readOther()).toMatchObject({ kind: 'forbidden' })
      expect(await t.search('海边')).toEqual([])
    })
  })

  it('老位置只有「不回看」的会话、新位置什么都没记过：用老位置，那场对话照旧读不了', async () => {
    await useOnce()
    await withPlugin({ memoryRoot: w.O }, t => t.markNoReview())
    await withPlugin({}, async t => { expect(await t.readOther()).toMatchObject({ kind: 'forbidden' }) })
  })

  it('两处都没记过东西：用新位置，不记日志', async () => {
    await useOnce()
    await useOnce({ memoryRoot: w.O })
    const old = await treeOf(w.O)
    await withPlugin({}, async t => {
      await t.remember(text)
      expect(t.logs.filter(line => line.includes(w.O))).toEqual([])
    })
    expect(await treeOf(w.O)).toEqual(old)
    expect(await memoryFilesIn(w.N)).toHaveLength(1)
  })

  it('新位置搬完了、老位置是指向它的链接：用新位置那一对', async () => {
    const id = await rememberAt(w.O, text)
    await writeRelocationMarker(w.O, { ...unfinished(), completedAt: 2 })
    await mkdir(w.userDir, { recursive: true })
    await rename(w.O, w.N)
    await link(w.N, w.O)
    await rename(w.S, w.T)
    await link(w.T, w.S)
    await withPlugin({}, async t => {
      expect(await t.search('海边')).toMatchObject([{ id }])
      expect(t.logs.filter(line => line.includes(w.O))).toEqual([])
    })
    expect((await lstat(w.O)).isSymbolicLink()).toBe(true)
    expect((await lstat(w.S)).isSymbolicLink()).toBe(true)
  })

  it('登记清单和路径指针里写的是定好的那一对', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    host.createWorkspace('/work/app')
    const t = await boot({}, { services: { workspaceRegistry: host.ctx.get('workspaceRegistry') } })
    await t.sync()
    const registries = join(w.N, '.state/registries')
    const [name] = await readdir(registries)
    expect(JSON.parse(await readFile(join(registries, name!), 'utf8'))).toMatchObject({ home: join(w.home, '.dsh'), localStateDir: w.T })
    expect(JSON.parse(await readFile(join(w.userDir, 'pointer.json'), 'utf8'))).toMatchObject({ memoryRoot: w.N, localStateDir: w.T })
  })
})

it('在真的 cordis 上：看盘、搬家要等，等宿主说插件装好时工具已注册；卸载照常跑完', async () => {
  const host = new Context()
  const tools: string[] = []
  host.provide('tools' as never, { register: (def: { name: string }) => { tools.push(def.name); return () => {} } } as never)
  await rememberAt(w.O, text)
  const fiber = await host.plugin(plugin as never, {} as never)
  expect(tools).toContain('memory_save')
  await fiber.dispose()
  await host.fiber.dispose()
  expect(await readlink(w.O)).toBe(w.N)
})

describe('定不了的时候不装配，盘上不动', () => {
  it.skipIf(!canDenyAccess).each([
    ['用户目录', () => w.userDir],
    ['DSH 数据目录', () => join(w.home, '.dsh')],
  ])('%s没有权限进：停用，不当成没有', async (_label, dir) => {
    await rememberAt(w.O, text)
    await chmod(dir(), 0)
    try {
      const error = await boot().then(() => undefined, (err: unknown) => err)
      expect(error).toMatchObject({ code: 'EACCES' })
    } finally {
      await chmod(dir(), 0o700)
    }
    expect(await exists(w.N)).toBe(false)
    expect(await exists(w.T)).toBe(false)
  })

  it.skipIf(!reportsNotDirectory)('用户目录的位置被一个文件占着：停用，不当成没有', async () => {
    await rememberAt(w.O, text)
    await rm(w.userDir, { recursive: true })
    await writeFile(w.userDir, '占着')
    expect(await expectRefused()).toMatchObject({ code: 'ENOTDIR' })
  })

  it.each([
    ['老位置', () => w.O],
    ['新位置', () => w.N],
  ])('%s的格式版本不认得：不装配，连锁库都没有多出来', async (_label, memoryRoot) => {
    await writeFormatVersion(memoryRoot(), { version: 1, read: 1, write: 2 })
    expect((await expectRefused()).message).toBe('这个记忆库已经被更新版本的插件升级，请升级本插件。')
    expect(await readdir(memoryRoot(), { recursive: true })).toEqual(['.state', join('.state', 'format.json')])
  })

  it('标记读不出：不装配，不猜搬到了哪一步', async () => {
    await rememberAt(w.N, text)
    await writeFile(join(w.N, '.state/relocation.json'), '{ 坏的')
    expect((await expectRefused()).message).toContain(join(w.N, '.state/relocation.json'))
    await expectRefused({ memoryRoot: w.N })
  })

  it.each([
    ['缺省', () => ({})],
    ['配置里明写新位置', () => ({ memoryRoot: w.N })],
  ])('新位置有没写完成的标记、格式版本不认得（%s）：不接着做，盘上不动', async (_label, raw) => {
    await rememberAt(w.O, text)
    await writeRelocationMarker(w.O, unfinished())
    await writeFormatVersion(w.O, { version: 1, read: 1, write: 2 })
    await rename(w.O, w.N)
    expect((await expectRefused(raw())).message).toBe('这个记忆库已经被更新版本的插件升级，请升级本插件。')
  })

  it('没写完成的标记是别的机器带来的：不当成搬到一半，照常用新位置', async () => {
    const id = await rememberAt(w.N, text)
    await writeRelocationMarker(w.N, { ...unfinished(), from: { memoryRoot: '/home/someone/.dsh/memories', localStateDir: '/home/someone/.dsh/plastic-memory/k' } })
    await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
  })
})

describe('记忆根在新位置时用哪个本机状态目录', () => {
  const stateDir = () => stateDirAtNewRoot(relocationPlaces())

  /** 记忆根改了名、本机状态目录还没搬，标记没写完成。 */
  async function interrupt(marker = unfinished()) {
    await rememberAt(w.O, text)
    await writeRelocationMarker(w.O, marker)
    await rename(w.O, w.N)
  }

  it('没有标记：用新的', async () => {
    await rememberAt(w.N, text)
    expect(await stateDir()).toBe(w.T)
  })

  it.each([
    ['不在', async () => {}],
    ['已经是指向新位置的链接', () => link(w.N, w.O)],
  ])('搬到一半，老记忆根%s：先用老的那一个，没有建出新的', async (_label, arrange) => {
    await interrupt()
    await arrange()
    expect(await stateDir()).toBe(w.S)
    expect(await exists(w.T)).toBe(false)
  })

  it.each([
    ['真实目录', () => rememberAt(w.O, otherText)],
    ['指向别处的链接', () => link(w.home, w.O)],
  ])('搬到一半，老记忆根又成了%s：分不清老的本机状态归谁，抛错', async (_label, arrange) => {
    await interrupt()
    await arrange()
    await expect(stateDir()).rejects.toThrow(w.O)
    expect(await exists(w.T)).toBe(false)
  })

  it('搬到一半，两个都在：没记搬过，用老的，新的那个是别的进程建出来的；记了搬过，用新的', async () => {
    await interrupt()
    await mkdir(w.T)
    expect(await stateDir()).toBe(w.S)
    await writeRelocationMarker(w.N, { ...unfinished(), stateMovedAt: 2 })
    expect(await stateDir()).toBe(w.T)
  })

  it('搬到一半，老的不在：用新的', async () => {
    await interrupt()
    await rename(w.S, w.T)
    expect(await stateDir()).toBe(w.T)
    await link(w.T, w.S)
    expect(await stateDir()).toBe(w.T)
    await rm(w.S)
    await rm(w.T, { recursive: true })
    expect(await stateDir()).toBe(w.T)
  })

  it('标记写完成了：用新的，老的还在也不管', async () => {
    await interrupt({ ...unfinished(), completedAt: 2 })
    expect(await exists(w.S)).toBe(true)
    expect(await stateDir()).toBe(w.T)
  })
})
