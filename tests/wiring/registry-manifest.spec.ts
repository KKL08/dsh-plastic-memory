import { createHash } from 'node:crypto'
import { access, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RegistryManifest } from '../../src/hosts/dsh/registry-manifest.ts'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { makeTmpRoot, registerPluginCleanup } from '../helpers/plugin-host.ts'
import { fakeWorkspaceHost, type WorkspaceHostShape } from '../helpers/workspace-host.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/fs-trace.ts')).traceFs(await importOriginal()))

// 登记清单的生成：直接调 sync()，登记表用假宿主。挂在例行同步上的部分在 apply-root-sync.spec.ts

registerPluginCleanup()

let dshHome: string
let memoryRoot: string
beforeEach(async () => {
  dshHome = await makeTmpRoot()
  memoryRoot = await makeTmpRoot()
  vi.stubEnv('DSH_HOME', dshHome)
})

const digestOf = (path: string) => createHash('sha256').update(path).digest('hex').slice(0, 16)
const registriesDir = () => join(memoryRoot, '.state/registries')
const manifestFile = () => join(registriesDir(), `${digestOf(dshHome)}.json`)
const onDisk = async () => JSON.parse(await readFile(manifestFile(), 'utf8')) as { bindsWorkspaces: boolean; workspaces: { id: string; mainFolder: string }[]; localStateDir: string }
const exists = (path: string) => access(path).then(() => true, () => false)

const manifestOf = (ctx: { get(name: string): unknown }) => new RegistryManifest({ memoryRoot, localStateDir: localStateDir(memoryRoot), workspaces: createDshWorkspaces(ctx) })
const ctxWith = (workspaceRegistry: unknown) => ({ get: (name: string) => (name === 'workspaceRegistry' ? workspaceRegistry : undefined) })
function setup(shape: WorkspaceHostShape = '0.4.0') {
  const host = fakeWorkspaceHost(shape)
  return { host, manifest: manifestOf(host.ctx) }
}

/** 跑 work 期间清单写了几次（整份替换先写同名的临时文件，按它数）。 */
async function writesDuring(work: () => Promise<unknown>): Promise<number> {
  fsTrace.calls = []
  fsTrace.on = true
  try {
    await work()
  } finally {
    fsTrace.on = false
  }
  return fsTrace.calls.filter(call => call.startsWith(`fs/promises.writeFile(${manifestFile()}.tmp-`)).length
}

/** 挂起下一次写清单；started 在写盘发起时兑现，之后的写不再挂。 */
function holdNextWrite() {
  let release!: () => void
  let markStarted!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { markStarted = resolve })
  fsTrace.hold = call => {
    if (!call.startsWith(`writeFile(${manifestFile()}`)) return undefined
    fsTrace.hold = undefined
    markStarted()
    return gate
  }
  return { started, release }
}

/** 让排着的微任务和 I/O 回调跑完。 */
const settle = async () => { for (let i = 0; i < 100; i++) await new Promise<void>(resolve => { setImmediate(resolve) }) }

/** 放一份原有的清单，返回它的原文。 */
async function placeExisting(): Promise<string> {
  const text = '{ "version": 1, "原有的": "一份" }\n'
  await mkdir(registriesDir(), { recursive: true })
  await writeFile(manifestFile(), text)
  return text
}

describe('清单的内容', () => {
  it('没有别人触发，直接调就当场写出：返回时文件和本机状态目录都在盘上，返回值和盘上一致', async () => {
    const { host, manifest } = setup()
    const app = host.createWorkspace('/work/app')
    const site = host.createWorkspace('/work/site')
    const localStateDir = join(dshHome, 'plastic-memory', digestOf(memoryRoot))
    const workspaces = [{ id: site, mainFolder: '/work/site' }, { id: app, mainFolder: '/work/app' }]
    expect(await manifest.sync()).toEqual({ workspaces })
    const { version } = JSON.parse(await readFile(join(import.meta.dirname, '../../package.json'), 'utf8')) as { version: string }
    expect(await onDisk()).toEqual({
      version: 1, instance: digestOf(dshHome), host: 'dsh', pluginVersion: version, home: dshHome, localStateDir, bindsWorkspaces: true, workspaces,
    })
    expect((await stat(localStateDir)).isDirectory()).toBe(true)
    expect(await readdir(join(memoryRoot, '.state'))).toEqual(['registries'])
  })

  it('加一个、换主文件夹、删一个：下一次对过之后清单各自对上，返回的都是全部工作区', async () => {
    const { host, manifest } = setup()
    const app = host.createWorkspace('/work/app')
    await manifest.sync()
    const site = host.createWorkspace('/work/site')
    const steps: [() => void, { id: string; mainFolder: string }[]][] = [
      [() => {}, [{ id: site, mainFolder: '/work/site' }, { id: app, mainFolder: '/work/app' }]],
      [() => { host.moveMainDirectory(app, '/work/moved') }, [{ id: site, mainFolder: '/work/site' }, { id: app, mainFolder: '/work/moved' }]],
      [() => { host.deleteWorkspace(site) }, [{ id: app, mainFolder: '/work/moved' }]],
      [() => { host.deleteWorkspace(app) }, []],
    ]
    for (const [change, workspaces] of steps) {
      change()
      expect(await manifest.sync()).toEqual({ workspaces })
      expect((await onDisk()).workspaces).toEqual(workspaces)
    }
  })

  it('登记表是空的：写出空清单', async () => {
    const { manifest } = setup()
    expect(await manifest.sync()).toEqual({ workspaces: [] })
    expect(await onDisk()).toMatchObject({ bindsWorkspaces: true, workspaces: [] })
  })

  it('旧宿主：不建对照，主文件夹取工作区自带的路径', async () => {
    const { host, manifest } = setup('legacy')
    const app = host.createWorkspace('/work/app')
    await manifest.sync()
    expect(await onDisk()).toMatchObject({ bindsWorkspaces: false, workspaces: [{ id: app, mainFolder: '/work/app' }] })
  })

  it('主文件夹是软链接写解析后的路径；两个工作区主文件夹相同，两项都写', async () => {
    const { host, manifest } = setup()
    const dir = await realpath(await makeTmpRoot())
    const link = join(dir, 'link')
    const target = join(dir, 'target')
    // 先登记、后把那个位置换成软链接：假宿主和真宿主一样，登记时就把路径解析掉了
    const app = host.createWorkspace(link)
    await mkdir(target)
    await symlink(target, link, 'junction')
    const site = host.createWorkspace(target)
    const workspaces = [{ id: site, mainFolder: target }, { id: app, mainFolder: target }]
    expect(await manifest.sync()).toEqual({ workspaces })
    expect((await onDisk()).workspaces).toEqual(workspaces)
  })

  it('有的工作区取不到主文件夹：只不写它，别的照写', async () => {
    const manifest = manifestOf(ctxWith({ list: () => [{ id: 'w1', title: 'a' }, { id: 'w2', title: 'b', path: '/work/b' }] }))
    expect(await manifest.sync()).toEqual({ workspaces: [{ id: 'w2', mainFolder: '/work/b' }] })
    expect((await onDisk()).workspaces).toEqual([{ id: 'w2', mainFolder: '/work/b' }])
  })

  it('DSH_HOME 带没展开的 ~：数据目录和实例标识按展开后的算，本机状态目录是插件实际用的那个', async () => {
    const home = await makeTmpRoot()
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    if (homedir() !== home) throw new Error('家目录没指到临时目录')
    vi.stubEnv('DSH_HOME', '~/数据')
    dshHome = join(home, '数据')
    const before = process.cwd()
    // 插件直接用 DSH_HOME 的原文，本机状态目录落在当前目录下一个叫 ~ 的目录里
    process.chdir(await makeTmpRoot())
    try {
      const expected = join(process.cwd(), '~/数据/plastic-memory', digestOf(memoryRoot))
      await setup().manifest.sync()
      expect(await onDisk()).toMatchObject({ instance: digestOf(dshHome), home: dshHome, localStateDir: expected })
      expect((await stat(expected)).isDirectory()).toBe(true)
    } finally {
      process.chdir(before)
    }
  })
})

describe('拿不到登记表', () => {
  it.each<[string, () => unknown]>([
    ['入口没挂登记表', () => undefined],
    ['读登记表抛错', () => ({ list: () => { throw new Error('登记表没打开') } })],
    ['有工作区却都取不到主文件夹', () => ({ list: () => [{ id: 'w1', title: 'a' }, { id: 'w2', title: 'b' }] })],
  ])('%s：返回 undefined，什么都不写，原有的一份字节不变', async (_label, registry) => {
    const manifest = manifestOf(ctxWith(registry()))
    expect(await manifest.sync()).toBeUndefined()
    expect(await readdir(memoryRoot)).toEqual([])

    const text = await placeExisting()
    expect(await manifest.sync()).toBeUndefined()
    expect(await readFile(manifestFile(), 'utf8')).toBe(text)
    expect(await readdir(registriesDir())).toHaveLength(1)
  })
})

describe('什么时候写', () => {
  it('登记没变时连调两次只写一次，两次都返回全部工作区', async () => {
    const { host, manifest } = setup()
    const workspaces = [{ id: host.createWorkspace('/work/app'), mainFolder: '/work/app' }]
    const results: unknown[] = []
    expect(await writesDuring(async () => { results.push(await manifest.sync(), await manifest.sync()) })).toBe(1)
    expect(results).toEqual([{ workspaces }, { workspaces }])
  })

  it('卡在写盘时登记了新工作区、又来几个调用：它们合并成重新对的一次，返回时盘上和返回值里都有新工作区', async () => {
    const { host, manifest } = setup()
    const app = host.createWorkspace('/work/app')
    const held = holdNextWrite()
    const writes = await writesDuring(async () => {
      const first = manifest.sync()
      await held.started
      const site = host.createWorkspace('/work/site')
      let isLaterDone = false
      const later = [manifest.sync(), manifest.sync()].map(async run => {
        const result = await run
        isLaterDone = true
        return { result, disk: (await onDisk()).workspaces }
      })
      await settle()
      expect(isLaterDone).toBe(false)
      held.release()
      expect(await first).toEqual({ workspaces: [{ id: app, mainFolder: '/work/app' }] })
      const workspaces = [{ id: site, mainFolder: '/work/site' }, { id: app, mainFolder: '/work/app' }]
      expect(await Promise.all(later)).toEqual([{ result: { workspaces }, disk: workspaces }, { result: { workspaces }, disk: workspaces }])
    })
    expect(writes).toBe(2)
  })

  it('一次刚结束、排着的那次还没开始时又来调用：不同时跑两个', async () => {
    const { host, manifest } = setup()
    host.createWorkspace('/work/app')
    const held = holdNextWrite()
    const writes = await writesDuring(async () => {
      // 回调登记在排队之前，前一次一结束就先轮到它
      const afterFirst = manifest.sync().then(() => manifest.sync())
      await held.started
      const queued = manifest.sync()
      host.createWorkspace('/work/site')
      held.release()
      const results = await Promise.all([queued, afterFirst])
      expect(results.map(result => result?.workspaces.length)).toEqual([2, 2])
    })
    expect(writes).toBe(2)
  })

  it('写失败：抛错，不留临时文件；写得进了，下一次调用写成', async () => {
    const { host, manifest } = setup()
    const workspaces = [{ id: host.createWorkspace('/work/app'), mainFolder: '/work/app' }]
    await mkdir(join(manifestFile(), '占住'), { recursive: true })
    await expect(manifest.sync()).rejects.toThrow()
    expect(await readdir(registriesDir())).toHaveLength(1)
    await rm(manifestFile(), { recursive: true })
    expect(await manifest.sync()).toEqual({ workspaces })
    expect((await onDisk()).workspaces).toEqual(workspaces)
  })

  it('在途的写失败，排在后面的那次照跑：前一个抛错，后一个写成', async () => {
    const { host, manifest } = setup()
    const workspaces = [{ id: host.createWorkspace('/work/app'), mainFolder: '/work/app' }]
    fsTrace.hold = call => {
      if (!call.startsWith(`writeFile(${manifestFile()}`)) return undefined
      fsTrace.hold = undefined
      return Promise.reject(new Error('盘满了'))
    }
    const failing = expect(manifest.sync()).rejects.toThrow('盘满了')
    const queued = manifest.sync()
    await failing
    expect(await queued).toEqual({ workspaces })
    expect((await onDisk()).workspaces).toEqual(workspaces)
  })

  it('格式版本变成这一版写不了的：抛错、不写，登记没变时也一样；文件没了照常写', async () => {
    const { host, manifest } = setup()
    host.createWorkspace('/work/app')
    const format = join(memoryRoot, '.state/format.json')
    await mkdir(join(memoryRoot, '.state'))
    await writeFile(format, JSON.stringify({ version: 1, read: 1, write: 2 }))
    await expect(manifest.sync()).rejects.toThrow('更新版本的插件')
    expect(await readdir(join(memoryRoot, '.state'))).toEqual(['format.json'])
    expect(await readdir(dshHome)).toEqual([])

    await rm(format)
    await manifest.sync()
    expect(await exists(manifestFile())).toBe(true)
    await writeFile(format, JSON.stringify({ version: 1, read: 1, write: 2 }))
    await expect(manifest.sync()).rejects.toThrow('更新版本的插件')
  })

  it('卸载等在途的和排着的都写完才返回；在途的写失败，卸载不跟着抛错', async () => {
    const { host, manifest } = setup()
    host.createWorkspace('/work/app')
    const held = holdNextWrite()
    const first = manifest.sync()
    await held.started
    host.createWorkspace('/work/site')
    const queued = manifest.sync()
    let isDisposed = false
    const disposing = manifest.dispose().then(() => { isDisposed = true })
    await settle()
    expect(isDisposed).toBe(false)
    held.release()
    await disposing
    expect((await onDisk()).workspaces).toHaveLength(2)
    await Promise.all([first, queued])

    await rm(manifestFile())
    await mkdir(join(manifestFile(), '占住'), { recursive: true })
    host.createWorkspace('/work/more')
    const failing = expect(manifest.sync()).rejects.toThrow()
    await manifest.dispose()
    await failing
  })
})
