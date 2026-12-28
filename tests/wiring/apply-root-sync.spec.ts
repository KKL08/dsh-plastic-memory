import { createHash } from 'node:crypto'
import { access, chmod, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RegistryManifest } from '../../src/hosts/dsh/registry-manifest.ts'
import { RootSync } from '../../src/hosts/dsh/root-sync.ts'
import { SHARED_SETTING_DEFAULTS } from '../../src/assembly/settings.ts'
import { createSharedSettings } from '../../src/assembly/shared-settings.ts'
import { createTypeTable } from '../../src/assembly/type-table.ts'
import { apply, Config } from '../../src/index.ts'
import { listHosts, readSharedSettings, sharedSetting } from '../../src/storage/root-contract.ts'
import { fakeExec } from '../helpers/exec.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { setup } from '../helpers/plugin-setup.ts'
import { makeTmpRoot, mockCtx, registerPluginCleanup, seedMemory, sidecarAt } from '../helpers/plugin-host.ts'
import { fakeWorkspaceHost, type WorkspaceHostShape } from '../helpers/workspace-host.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/fs-trace.ts')).traceFs(await importOriginal()))

// 例行同步：五秒一拍，把宿主自述、共享设置、登记清单、路径指针写到位，再给没有对照的工作区建对照。每条用例的家目录和用户目录都是自己的临时目录。

registerPluginCleanup()

let home: string
let userDir: string
beforeEach(async () => {
  home = await makeTmpRoot()
  userDir = join(home, 'user-dir')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('PLASTIC_MEMORY_HOME', userDir)
  if (homedir() !== home) throw new Error('家目录没指到临时目录')
})

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as unknown
const exists = (path: string) => access(path).then(() => true, () => false)
const pluginVersion = async () => (await readJson(join(import.meta.dirname, '../../package.json')) as { version: string }).version

/** 宿主的五秒计时器：tick 触发一拍；step 触发一拍，并等这一拍的例行同步跑完。 */
function syncTimer() {
  let callback: (() => unknown) | undefined
  const timer = {
    timeout: () => () => {},
    interval(fn: () => void, ms: number) {
      if (ms !== 5000) return () => {}
      callback = fn
      return () => { callback = undefined }
    },
  }
  const tick = () => { callback?.() }
  const step = async () => {
    const run = vi.spyOn(RootSync.prototype, 'run')
    try {
      tick()
      expect(run).toHaveBeenCalledTimes(1)
      await run.mock.results[0]!.value
    } finally {
      run.mockRestore()
    }
  }
  return { timer, tick, step }
}

/** 装上插件，不开会话。日志按「级别 内容」记下。 */
async function boot(raw: object = {}, services: Record<string, unknown> = {}) {
  const clock = syncTimer()
  const base = mockCtx({ timer: clock.timer })
  const logs: string[] = []
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
  const tools = new Map<string, ToolDef>()
  const log = (message: unknown) => { logs.push(String(message)) }
  const ctx = {
    ...base,
    get: (name: string) => (name in services ? services[name] : base.get(name)),
    tools: { register: (def: ToolDef) => { tools.set(def.name, def); return () => { tools.delete(def.name) } } },
    logger: { info: log, warn: log, error: log },
  }
  // 原话检索关掉：这里不看建库
  await apply(ctx as never, new Config({ search: { source: 'memory', memoryQuotes: false }, ...raw } as never))
  return { ...clock, listeners: base.listeners, syncLogs: () => logs.filter(line => line.includes('例行同步')), dispose: base.dispose, search: () => tools.get('memory_search')!.execute({ query: '内容' }, fakeExec()) }
}

const hostFile = (memoryRoot: string) => join(memoryRoot, '.state/hosts/dsh.json')
const settingsFile = (memoryRoot: string) => join(memoryRoot, '.state/settings/root.json')
const valuesIn = async (memoryRoot: string) => (await readJson(settingsFile(memoryRoot)) as { values: Record<string, unknown> }).values

/** 跑 work 期间，给定目标文件各写了几次（整份替换先写同名的临时文件，按它数）。 */
async function writesDuring(paths: string[], work: () => Promise<unknown>): Promise<number[]> {
  fsTrace.calls = []
  fsTrace.on = true
  try {
    await work()
  } finally {
    fsTrace.on = false
  }
  return paths.map(path => fsTrace.calls.filter(call => call.startsWith(`fs/promises.writeFile(${path}.tmp-`)).length)
}

/** 挂起共享设置的写盘；started 在写盘发起时兑现。 */
function holdSettingsWrite(memoryRoot: string) {
  let release!: () => void
  let markStarted!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { markStarted = resolve })
  fsTrace.hold = call => {
    if (!call.startsWith(`writeFile(${settingsFile(memoryRoot)}`)) return undefined
    markStarted()
    return gate
  }
  return { started, release }
}

/** 让排着的微任务和 I/O 回调跑完；轮数给足，卸载时别的几步收尾也在这里面跑完。 */
const settle = async () => { for (let i = 0; i < 300; i++) await new Promise<void>(resolve => { setImmediate(resolve) }) }

/**
 * 把当前目录换到 dir，装上插件跑 work：插件算出相对路径时，写的东西落在这里。先卸载再换回去，卸载时也会写。
 * cwd 是换过去之后系统报的写法。
 */
async function bootIn(dir: string, raw: object, work: (t: Awaited<ReturnType<typeof boot>>, cwd: string) => Promise<void>): Promise<void> {
  const before = process.cwd()
  process.chdir(dir)
  try {
    const t = await boot(raw)
    try {
      await work(t, process.cwd())
    } finally {
      await t.dispose()
    }
  } finally {
    process.chdir(before)
  }
}

describe('例行同步什么时候写、写什么', () => {
  it('插件装上之后、第一拍之前什么都没写；第一拍写下宿主自述和共享设置', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    const memoryRoot = await makeTmpRoot()
    const regulation = { label: '规章', description: '办事的规矩', whenToSave: '说到规矩时', recall: 'core', decayDays: 90, governancePriority: 'high' }
    const t = await boot({
      memoryRoot, template: 'mine', customTypes: { regulation }, scenes: { mine: { label: '我的', types: ['regulation'] } },
      removedPresetTypes: ['lesson'], builtinDecayDays: { profile: 30 }, builtinTypeOverrides: { project: { description: '各件事的进度' } },
      retention: { days: 21 }, history: { cleanupOldVersions: true, keepAllDays: 45, mergeWindowMinutes: 10 },
      governance: { enabled: false, relatedRecheck: true }, index: { maxTopics: 12 },
    }, { profileContext: { name: 'desktop' } })
    await settle()
    expect(await readdir(memoryRoot)).toEqual([])
    expect(await exists(userDir)).toBe(false)

    await t.step()
    expect(await readJson(join(memoryRoot, '.state/hosts/dsh.json'))).toEqual({ version: 1, host: 'dsh', pluginVersion: await pluginVersion() })
    expect(await readJson(join(memoryRoot, '.state/settings/root.json'))).toEqual({
      version: 1,
      writtenBy: {
        host: 'dsh', profile: 'desktop', pluginVersion: await pluginVersion(),
        instance: createHash('sha256').update(join(home, '.dsh')).digest('hex').slice(0, 16),
      },
      values: {
        template: 'mine', customTypes: { regulation }, scenes: { mine: { label: '我的', types: ['regulation'] } },
        removedPresetTypes: ['lesson'], builtinDecayDays: { profile: 30 }, builtinTypeOverrides: { project: { description: '各件事的进度' } },
        retention: { days: 21 }, history: { cleanupOldVersions: true, keepAllDays: 45, mergeWindowMinutes: 10 },
        governance: { enabled: false, relatedRecheck: true }, index: { maxTopics: 12 },
      },
    })
    expect(t.syncLogs()).toEqual([])
  })

  it('宿主没给 Profile 名：不写这一项，别的照写', async () => {
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot })
    await t.step()
    expect(Object.keys((await readJson(settingsFile(memoryRoot)) as { writtenBy: object }).writtenBy).sort()).toEqual(['host', 'instance', 'pluginVersion'])
  })

  it('配置一项都没动过：同步的每个键都有明确的值，读的一方按键取都取得到', async () => {
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot })
    await t.step()
    const read = await readSharedSettings(memoryRoot)
    if (read.kind !== 'valid') throw new Error('共享设置读不出来')
    const keys = [
      'template', 'customTypes', 'scenes', 'removedPresetTypes', 'builtinDecayDays', 'builtinTypeOverrides', 'retention.days',
      'history.cleanupOldVersions', 'history.keepAllDays', 'history.mergeWindowMinutes', 'governance.enabled', 'governance.relatedRecheck', 'index.maxTopics',
    ]
    expect(keys.filter(key => sharedSetting(read.value, key).kind !== 'valid')).toEqual([])
  })

  it('改一项同步的设置，下一拍跟着变；改一项不同步的，字节不变；内容没变就一次都不写', async () => {
    const clock = syncTimer()
    const t = await setup({}, { timer: clock.timer })
    const files = [hostFile(t.memoryRoot), settingsFile(t.memoryRoot)]
    expect(await writesDuring(files, clock.step)).toEqual([1, 1])
    expect(await writesDuring(files, clock.step)).toEqual([0, 0])

    await t.update({ retention: { days: 40 } })
    expect(await writesDuring(files, clock.step)).toEqual([0, 1])
    expect(await valuesIn(t.memoryRoot)).toMatchObject({ retention: { days: 40 } })

    const before = await readFile(files[1]!, 'utf8')
    await t.update({ retention: { days: 40 }, snapshotTokenBudget: 9000, brewingDreams: { tier: 'trust' } })
    expect(await writesDuring(files, clock.step)).toEqual([0, 0])
    expect(await readFile(files[1]!, 'utf8')).toBe(before)
  })

  it('什么都没改过的配置，发出去的 values 和核心的出厂常量逐键相同', async () => {
    const memoryRoot = await makeTmpRoot()
    const clock = await boot({ memoryRoot })
    await clock.step()
    expect(await valuesIn(memoryRoot)).toStrictEqual(JSON.parse(JSON.stringify(SHARED_SETTING_DEFAULTS)))
  })

  describe('配置校验放行的类型设置，同步出去之后都读得回来', () => {
    const regulation = { label: '规章', description: '办事的规矩', whenToSave: '说到规矩时', recall: 'search', decayDays: 30, governancePriority: 'low' }
    const base = { template: 'mine', customTypes: { regulation }, scenes: { mine: { label: '我的', types: ['knowledge', 'regulation'] } } }

    async function readBack(raw: object) {
      expect(Config['~standard'].validate(raw)).not.toHaveProperty('issues')
      const memoryRoot = await makeTmpRoot()
      const clock = await boot({ memoryRoot, ...raw })
      await clock.step()
      const shared = createSharedSettings(memoryRoot)
      expect(await shared.reload([])).toEqual({ kind: 'ready' })
      return { values: await valuesIn(memoryRoot), registry: createTypeTable(shared.settings, { info() {}, warn() {}, error() {} }).registry }
    }

    it('自定义类型没写确认周期：同步出去没有这个键，读回来是没设周期，类型可用', async () => {
      const { decayDays: _days, ...unset } = regulation
      const { values, registry } = await readBack({ ...base, customTypes: { regulation: unset } })
      expect(values.customTypes).toEqual({ regulation: unset })
      expect(registry.all().map(t => t.name)).toEqual(['knowledge', 'regulation'])
      expect(registry.get('regulation')).toStrictEqual({ name: 'regulation', ...regulation, decayDays: null })
    })

    // YAML 里只写键名不写值，读进来是 null；.inf 写进 JSON 也是 null
    it.each<[string, object]>([
      ['自定义类型的用法留空', { customTypes: { regulation: { ...regulation, howToUse: null } } }],
      ['自定义类型的确认周期留空', { customTypes: { regulation: { ...regulation, decayDays: null } } }],
      ['自定义类型的确认周期是无穷', { customTypes: { regulation: { ...regulation, decayDays: Infinity } } }],
      ['自定义类型多出不认识的键', { customTypes: { regulation: { ...regulation, color: 'red' } } }],
      ['场景的类型列表有空项', { scenes: { mine: { label: '我的', types: ['knowledge', 'regulation', null] } } }],
      ['删掉的预设有空项', { removedPresetTypes: [null, 'decision'] }],
      ['内置类型的确认周期留空', { builtinDecayDays: { knowledge: null } }],
      ['内置类型的确认周期是无穷', { builtinDecayDays: { knowledge: Infinity } }],
      ['内置类型的覆盖项整项留空', { builtinTypeOverrides: { knowledge: null } }],
      ...['howToUse', 'recall', 'governancePriority'].map(key => [`内置类型覆盖项的 ${key} 留空`, { builtinTypeOverrides: { knowledge: { [key]: null } } }] as [string, object]),
      ...['description', 'whenToSave'].map(key => [`不在当前场景里的内置类型，覆盖项的 ${key} 留空`, { builtinTypeOverrides: { profile: { [key]: null } } }] as [string, object]),
      ['内置类型的覆盖项多出不归它管的键', { builtinTypeOverrides: { knowledge: { label: 3, decayDays: '七天' } } }],
      ['六项整项留空', { template: null, customTypes: null, scenes: null, removedPresetTypes: null, builtinDecayDays: null, builtinTypeOverrides: null }],
    ])('%s', async (_name, raw) => {
      const { registry } = await readBack({ ...base, ...raw })
      expect(registry.has('knowledge')).toBe(true)
      expect(registry.get('knowledge').decayDays).toBe(90)
    })
  })

  it('自定义类型改成和内置类型重名：决定类型表的六项仍是原来那份，同一次改的别的设置照发', async () => {
    const clock = syncTimer()
    const regulation = { label: '规章', description: '办事的规矩', whenToSave: '说到规矩时', recall: 'core', decayDays: 90, governancePriority: 'high' }
    const good = { template: 'mine', customTypes: { regulation }, scenes: { mine: { label: '我的', types: ['regulation'] } } }
    const t = await setup(good, { timer: clock.timer })
    await clock.step()
    await t.update({ ...good, customTypes: { regulation, profile: regulation }, builtinDecayDays: { profile: 7 }, retention: { days: 40 } })
    await clock.step()
    expect(await valuesIn(t.memoryRoot)).toMatchObject({ ...good, builtinDecayDays: {}, retention: { days: 40 } })
    expect((await valuesIn(t.memoryRoot)).customTypes).toEqual({ regulation })

    // 改好之后发新的
    await t.update({ ...good, builtinDecayDays: { profile: 7 }, retention: { days: 40 } })
    await clock.step()
    expect(await valuesIn(t.memoryRoot)).toMatchObject({ ...good, builtinDecayDays: { profile: 7 } })
  })

  it('格式版本变成这一版不认识的：这一拍什么都不写，日志只有一条；文件没了下一拍补上', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot })
    const format = join(memoryRoot, '.state/format.json')
    await mkdir(join(memoryRoot, '.state'))
    await writeFile(format, JSON.stringify({ version: 1, read: 1, write: 2 }))
    await t.step()
    await t.step()
    expect(await readdir(join(memoryRoot, '.state'))).toEqual(['format.json'])
    expect(await exists(userDir)).toBe(false)
    expect(t.syncLogs()).toHaveLength(1)

    await rm(format)
    await t.step()
    expect(await Promise.all([hostFile(memoryRoot), settingsFile(memoryRoot), join(userDir, 'pointer.json')].map(exists))).toEqual([true, true, true])
  })
})

describe('写不进的时候', () => {
  it.skipIf(!canDenyAccess)('.state/ 写不进：同一种错各记一条，路径指针照写，搜索照常；恢复后补写，再坏重新记', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    const memoryRoot = await makeTmpRoot()
    const state = join(memoryRoot, '.state')
    await mkdir(state)
    const t = await boot({ memoryRoot })
    await chmod(state, 0o555)
    try {
      await t.step()
      await t.step()
      expect(t.syncLogs()).toHaveLength(2)
      expect(await readdir(state)).toEqual([])
      expect(await exists(join(userDir, 'pointer.json'))).toBe(true)
      await expect(t.search()).resolves.toMatchObject({ hits: [] })
    } finally {
      await chmod(state, 0o755)
    }
    await t.step()
    expect(await exists(hostFile(memoryRoot))).toBe(true)
    expect(await exists(settingsFile(memoryRoot))).toBe(true)
    expect(t.syncLogs()).toHaveLength(2)
  })

  it('换到目标名上失败：每拍都换一个临时文件名，日志仍只有一条，目录里没有攒下临时文件；好了再坏重新记', async () => {
    const clock = syncTimer()
    const t = await setup({}, { timer: clock.timer })
    const syncLogs = () => t.warnings.filter(line => line.includes('例行同步'))
    const file = settingsFile(t.memoryRoot)
    const occupy = async () => { await mkdir(join(file, '占住'), { recursive: true }) }
    await occupy()
    for (let i = 0; i < 3; i++) await clock.step()
    expect(syncLogs()).toHaveLength(1)
    expect(await readdir(join(t.memoryRoot, '.state/settings'))).toEqual(['root.json'])
    expect(await exists(hostFile(t.memoryRoot))).toBe(true)

    await rm(file, { recursive: true })
    await clock.step()
    expect(await valuesIn(t.memoryRoot)).toMatchObject({ retention: { days: 14 } })
    await rm(file)
    await occupy()
    await t.update({ retention: { days: 40 } })
    await clock.step()
    expect(syncLogs()).toHaveLength(2)
  })
})

describe('登记宿主的目录里只有宿主自述', () => {
  it('写到一半时，临时文件不算一个宿主；写完只有自己这一份', async () => {
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot })
    let during: { files: string[]; hosts: string[] } | undefined
    fsTrace.hold = call => {
      if (!call.startsWith(`rename(${hostFile(memoryRoot)}.tmp-`)) return undefined
      fsTrace.hold = undefined
      return (async () => { during = { files: await readdir(dirname(hostFile(memoryRoot))), hosts: await listHosts(memoryRoot) } })()
    }
    await t.step()
    expect(during?.files).toHaveLength(1)
    expect(during?.hosts).toEqual([])
    expect(await readdir(dirname(hostFile(memoryRoot)))).toEqual(['dsh.json'])
    expect(await listHosts(memoryRoot)).toEqual(['dsh'])
  })

  it('一直写不成：目录里没有留下临时文件', async () => {
    const memoryRoot = await makeTmpRoot()
    await mkdir(join(hostFile(memoryRoot), '占住'), { recursive: true })
    const t = await boot({ memoryRoot })
    for (let i = 0; i < 3; i++) await t.step()
    expect(t.syncLogs()).toHaveLength(1)
    expect(await readdir(dirname(hostFile(memoryRoot)))).toEqual(['dsh.json'])
  })
})

describe('在途的写', () => {
  it('上一拍还没写完，下一拍不另起一份', async () => {
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot })
    const held = holdSettingsWrite(memoryRoot)
    const writes = await writesDuring([hostFile(memoryRoot), settingsFile(memoryRoot)], async () => {
      const first = t.step()
      await held.started
      t.tick()
      await settle()
      held.release()
      await first
    })
    expect(writes).toEqual([1, 1])
  })

  it('卸载等在途的那一次写完才返回，之后不再写；重载后的新实例写的不被旧实例盖掉', async () => {
    const memoryRoot = await makeTmpRoot()
    const old = await boot({ memoryRoot, retention: { days: 20 } })
    const held = holdSettingsWrite(memoryRoot)
    old.tick()
    await held.started
    let isDisposed = false
    const disposing = old.dispose().then(() => { isDisposed = true })
    await settle()
    expect(isDisposed).toBe(false)
    held.release()
    await disposing
    expect(await valuesIn(memoryRoot)).toMatchObject({ retention: { days: 20 } })

    fsTrace.hold = undefined
    const next = await boot({ memoryRoot, retention: { days: 60 } })
    await next.step()
    old.tick()
    await settle()
    expect(await valuesIn(memoryRoot)).toMatchObject({ retention: { days: 60 } })
  })
})

describe('登记清单', () => {
  const registriesDir = (memoryRoot: string) => join(memoryRoot, '.state/registries')
  /** 目录里唯一的那份清单。 */
  async function manifestIn(memoryRoot: string) {
    const names = await readdir(registriesDir(memoryRoot))
    expect(names).toHaveLength(1)
    return await readJson(join(registriesDir(memoryRoot), names[0]!)) as { localStateDir: string; workspaces: { mainFolder: string }[] }
  }
  function workspaceHost() {
    const host = fakeWorkspaceHost('0.4.0')
    host.createWorkspace('/work/app')
    return { host, services: { workspaceRegistry: host.ctx.get('workspaceRegistry') } }
  }

  it('第一拍写出，之后登记变了下一拍跟着变；记的本机状态目录就是插件建库的那个', async () => {
    const { host, services } = workspaceHost()
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const t = await boot({ memoryRoot }, services)
    await settle()
    expect(await exists(registriesDir(memoryRoot))).toBe(false)
    await t.step()
    const manifest = await manifestIn(memoryRoot)
    expect(manifest.workspaces.map(w => w.mainFolder)).toEqual(['/work/app'])
    await expect(t.search()).resolves.toMatchObject({ hits: [{ id: 'mem_seed' }] })
    expect((await readdir(manifest.localStateDir)).filter(name => name.endsWith('.sqlite'))).not.toEqual([])

    host.createWorkspace('/work/site')
    await t.step()
    expect((await manifestIn(memoryRoot)).workspaces.map(w => w.mainFolder)).toEqual(['/work/site', '/work/app'])
    expect(t.syncLogs()).toEqual([])
  })

  it('入口没挂登记表：不写清单，别的照写，也不记日志', async () => {
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot })
    await t.step()
    expect((await readdir(join(memoryRoot, '.state'))).sort()).toEqual(['hosts', 'settings'])
    expect(t.syncLogs()).toEqual([])
  })

  it('读登记表一直抛错：只记一条日志，不写清单，别的照写；好了补上，再坏重新记', async () => {
    const { host, services } = workspaceHost()
    const list = vi.spyOn(services.workspaceRegistry as { list(): unknown }, 'list').mockImplementation(() => { throw new Error('登记表没打开') })
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot }, services)
    for (let i = 0; i < 3; i++) await t.step()
    expect(t.syncLogs()).toEqual([expect.stringContaining('写登记清单')])
    expect((await readdir(join(memoryRoot, '.state'))).sort()).toEqual(['hosts', 'settings'])

    list.mockRestore()
    await t.step()
    expect((await manifestIn(memoryRoot)).workspaces.map(w => w.mainFolder)).toEqual(['/work/app'])
    expect(t.syncLogs()).toHaveLength(1)
    host.createWorkspace('/work/site')
    vi.spyOn(services.workspaceRegistry as { list(): unknown }, 'list').mockImplementation(() => { throw new Error('登记表没打开') })
    await t.step()
    expect(t.syncLogs()).toHaveLength(2)
    expect((await manifestIn(memoryRoot)).workspaces).toHaveLength(1)
  })

  it('清单写不进：只记一条日志，宿主自述、共享设置、路径指针照写；写得进了下一拍补上', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    const memoryRoot = await makeTmpRoot()
    await mkdir(join(memoryRoot, '.state'))
    await writeFile(registriesDir(memoryRoot), '清单目录的位置被一个文件占着')
    const t = await boot({ memoryRoot }, workspaceHost().services)
    await t.step()
    await t.step()
    expect(t.syncLogs()).toHaveLength(1)
    expect(await Promise.all([hostFile(memoryRoot), settingsFile(memoryRoot), join(userDir, 'pointer.json')].map(exists))).toEqual([true, true, true])
    await rm(registriesDir(memoryRoot))
    await t.step()
    expect((await manifestIn(memoryRoot)).workspaces).toHaveLength(1)
  })

  it('例行同步之外调起的那一次还在写：卸载等它写完才返回', async () => {
    const { host, services } = workspaceHost()
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot }, services)
    const sync = vi.spyOn(RegistryManifest.prototype, 'sync')
    let manifest: RegistryManifest
    try {
      await t.step()
      manifest = sync.mock.contexts[0] as RegistryManifest
    } finally {
      sync.mockRestore()
    }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => {
      fsTrace.hold = call => {
        if (!call.startsWith(`writeFile(${registriesDir(memoryRoot)}`)) return undefined
        resolve()
        return gate
      }
    })
    host.createWorkspace('/work/site')
    const running = manifest.sync()
    await started
    let isDisposed = false
    const disposing = t.dispose().then(() => { isDisposed = true })
    await settle()
    expect(isDisposed).toBe(false)
    release()
    await disposing
    expect((await manifestIn(memoryRoot)).workspaces).toHaveLength(2)
    await running
  })
})

describe('比对登记表时建工作区对照', () => {
  const bindingsDir = (memoryRoot: string) => join(memoryRoot, '.state/workspace-bindings')
  const registriesDir = (memoryRoot: string) => join(memoryRoot, '.state/registries')
  const boundIds = async (memoryRoot: string) => (await sidecarAt(memoryRoot).workspaceBindings.list()).map(([id]) => id).sort()
  /** 登记表已挂上，启动时不另外触发建对照：这里只看每一拍做了什么。 */
  async function bootOn(shape: WorkspaceHostShape = '0.4.0') {
    const host = fakeWorkspaceHost(shape)
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot }, { workspaceRegistry: host.ctx.get('workspaceRegistry') })
    return { host, memoryRoot, t }
  }
  /** 清单写了几次（整份替换先写临时文件，按它数）。 */
  async function manifestWrites(work: () => Promise<unknown>): Promise<number> {
    fsTrace.calls = []
    fsTrace.on = true
    try {
      await work()
    } finally {
      fsTrace.on = false
    }
    return fsTrace.calls.filter(call => /^fs\/promises\.writeFile\(.*[\\/]registries[\\/]/.test(call)).length
  }

  it('开着的时候新建工作区、不开对话：下一拍它的对照就建好了', async () => {
    const { host, memoryRoot, t } = await bootOn()
    const app = host.createWorkspace('/work/app')
    await t.step()
    expect(await boundIds(memoryRoot)).toEqual([app])
    const site = host.createWorkspace('/work/site')
    await t.step()
    expect(await boundIds(memoryRoot)).toEqual([app, site])
    expect(await sidecarAt(memoryRoot).workspaceBindings.get(site)).toMatchObject({ projectKey: '/work/site', mainFolder: '/work/site' })
    expect(t.syncLogs()).toEqual([])
  })

  it('清单写成、对照写不进：同一种错只记一条日志；写得进了，登记没变、清单不重写，下一拍照样建好', async () => {
    const { host, memoryRoot, t } = await bootOn()
    const app = host.createWorkspace('/work/app')
    fsTrace.hold = call => (call.startsWith(`writeFile(${bindingsDir(memoryRoot)}`) ? Promise.reject(new Error('盘满了')) : undefined)
    await t.step()
    await t.step()
    expect(await boundIds(memoryRoot)).toEqual([])
    expect(await readdir(registriesDir(memoryRoot))).toHaveLength(1)
    expect(t.syncLogs()).toEqual([expect.stringContaining('对照')])
    fsTrace.hold = undefined
    expect(await manifestWrites(t.step)).toBe(0)
    expect(await boundIds(memoryRoot)).toEqual([app])
  })

  it('接连新建两个、先在前一个里开对话：对话只给前一个建，后一个下一拍也建好，不用等它有对话', async () => {
    const { host, memoryRoot, t } = await bootOn()
    const [first, second] = [host.createWorkspace('/work/first'), host.createWorkspace('/work/second')]
    host.createSession('s1')
    host.attachSession(first, 's1')
    t.listeners.get('session/created')!({ header: { id: 's1', cwd: '/work/first' } })
    await vi.waitFor(async () => { expect(await boundIds(memoryRoot)).toEqual([first]) })
    await t.step()
    expect(await boundIds(memoryRoot)).toEqual([first, second])
  })

  it('清单写不进的那几拍：不建对照；写得进了下一拍建好', async () => {
    const { host, memoryRoot, t } = await bootOn()
    const app = host.createWorkspace('/work/app')
    await mkdir(join(memoryRoot, '.state'))
    await writeFile(registriesDir(memoryRoot), '清单目录的位置被一个文件占着')
    await t.step()
    expect(await exists(bindingsDir(memoryRoot))).toBe(false)
    await rm(registriesDir(memoryRoot))
    await t.step()
    expect(await boundIds(memoryRoot)).toEqual([app])
  })

  it.each(['legacy', 'unmounted'] as const)('宿主不能按对话查工作区（%s）：不建对照，不记日志', async shape => {
    const { host, memoryRoot, t } = await bootOn(shape)
    host.createWorkspace('/work/app')
    await t.step()
    await t.step()
    expect(await exists(bindingsDir(memoryRoot))).toBe(false)
    expect(t.syncLogs()).toEqual([])
  })

  it('对照卡在写盘：路径指针已经写好；卸载等它写完才返回', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    const { host, memoryRoot, t } = await bootOn()
    const app = host.createWorkspace('/work/app')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => {
      fsTrace.hold = call => {
        if (!call.startsWith(`writeFile(${bindingsDir(memoryRoot)}`)) return undefined
        resolve()
        return gate
      }
    })
    t.tick()
    await started
    expect(await exists(join(userDir, 'pointer.json'))).toBe(true)
    let isDisposed = false
    const disposing = t.dispose().then(() => { isDisposed = true })
    await settle()
    expect(isDisposed).toBe(false)
    release()
    await disposing
    expect(await boundIds(memoryRoot)).toEqual([app])
  })

  it('卸载之后才解析到新工作区：清单不再写，也不建对照', async () => {
    const { host, memoryRoot, t } = await bootOn()
    const app = host.createWorkspace('/work/app')
    await t.step()
    await t.dispose()
    const site = host.createWorkspace('/work/site')
    host.createSession('s1')
    host.attachSession(site, 's1')
    expect(await manifestWrites(async () => {
      t.listeners.get('session/created')!({ header: { id: 's1', cwd: '/work/site' } })
      await settle()
    })).toBe(0)
    expect(await boundIds(memoryRoot)).toEqual([app])
  })
})

describe('路径指针', () => {
  const pointerFile = () => join(userDir, 'pointer.json')
  const candidateFile = () => join(userDir, 'candidates/dsh.json')
  const digestOf = (path: string) => createHash('sha256').update(path).digest('hex').slice(0, 16)
  /** 数据目录在默认位置时，用这个记忆根的插件该写的那一份。 */
  const pointerFor = (memoryRoot: string) => ({
    version: 1, memoryRoot, localStateDir: join(home, '.dsh/plastic-memory', digestOf(memoryRoot)), writtenBy: 'dsh',
  })
  const oldRoot = () => join(home, '.dsh/memories')
  /** 没有指定记忆根、老位置也没有东西时该写的那一份。 */
  const defaultPointer = () => ({ version: 1, memoryRoot: join(userDir, 'memories'), localStateDir: join(userDir, 'state'), writtenBy: 'dsh' })
  async function place(path: string, text: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text)
  }

  it.each([
    ['没设', () => undefined],
    ['设成默认位置的绝对路径', () => join(home, '.dsh')],
  ])('DSH_HOME %s、指针不在：写下插件实际打开的记忆根和本机状态目录', async (_label, dshHome) => {
    vi.stubEnv('DSH_HOME', dshHome())
    await seedMemory(join(userDir, 'memories'))
    const t = await boot()
    await t.step()
    const pointer = await readJson(pointerFile()) as { memoryRoot: string; localStateDir: string }
    expect(pointer).toEqual(defaultPointer())
    expect(await exists(candidateFile())).toBe(false)
    expect(t.syncLogs()).toEqual([])
    // 真去查一次：读到的是指针里那个根的记忆，本机的库建在指针里那个目录下
    await expect(t.search()).resolves.toMatchObject({ hits: [{ id: 'mem_seed' }] })
    expect(await readdir(pointer.localStateDir)).not.toEqual([])
  })

  it('配置里的记忆根是相对路径：指针里写成绝对路径', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    await bootIn(home, { memoryRoot: '记忆' }, async (t, cwd) => {
      await t.step()
      expect(await readJson(pointerFile())).toEqual(pointerFor(join(cwd, '记忆')))
    })
  })

  it('数据目录不在默认位置：用户目录下什么都不写，也不记日志', async () => {
    const t = await boot({ memoryRoot: await makeTmpRoot() })
    await t.step()
    expect(await exists(userDir)).toBe(false)
    expect(t.syncLogs()).toEqual([])
  })

  it.each(['~/.dsh', '', '  '])('DSH_HOME 是 %j，宿主认成默认位置、插件的目录却是相对路径：不写指针也不写候选，记一条日志', async raw => {
    vi.stubEnv('DSH_HOME', raw)
    await bootIn(await makeTmpRoot(), {}, async t => {
      await t.step()
      await t.step()
      expect(await exists(userDir)).toBe(false)
      expect(t.syncLogs()).toHaveLength(1)
      expect(t.syncLogs()[0]).toContain('DSH_HOME')
    })
  })

  it.each([
    ['~/.dsh', '.dsh/work'], ['', '.dsh/work'], ['  ', '.dsh/work'],
    ['~/.dsh', '.dsh'], ['', '.dsh'], ['  ', '.dsh'],
  ])('DSH_HOME 是 %j、当前目录是家目录下的 %s，插件的目录碰巧在默认数据目录里：照样不写', async (raw, folder) => {
    // 当前目录是系统报的写法，家目录也用解析过软链接的，两边才对得上
    const real = await realpath(home)
    vi.stubEnv('HOME', real)
    vi.stubEnv('USERPROFILE', real)
    vi.stubEnv('DSH_HOME', raw)
    const dir = join(real, folder)
    await mkdir(dir, { recursive: true })
    await bootIn(dir, {}, async (t, cwd) => {
      expect(cwd).toBe(dir)
      await t.step()
      expect(await exists(userDir)).toBe(false)
      expect(t.syncLogs()).toHaveLength(1)
    })
  })

  it('指针在、和自己的一样：不动指针，删掉和自己一样的候选', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    // 多带一个字段、换个写法：一个字节都不该变
    const text = JSON.stringify({ ...defaultPointer(), writtenBy: 'x', later: 1 }, null, 2)
    await place(pointerFile(), text)
    await place(candidateFile(), JSON.stringify(defaultPointer()))
    const t = await boot()
    await t.step()
    expect(await readFile(pointerFile(), 'utf8')).toBe(text)
    expect(await readdir(dirname(candidateFile()))).toEqual([])
  })

  it.each([
    ['记忆根不同', () => JSON.stringify({ ...defaultPointer(), memoryRoot: '/别处' })],
    ['本机状态目录不同', () => JSON.stringify({ ...defaultPointer(), localStateDir: '/别处' })],
    ['读不出来', () => '{ 坏的'],
  ])('指针和自己的一样、候选%s：候选留着', async (_label, text) => {
    vi.stubEnv('DSH_HOME', undefined)
    await place(pointerFile(), JSON.stringify(defaultPointer()))
    await place(candidateFile(), text())
    const t = await boot()
    await t.step()
    expect(await readFile(candidateFile(), 'utf8')).toBe(text())
  })

  it.each([
    ['记忆根不同', () => JSON.stringify({ ...defaultPointer(), memoryRoot: '/别处' })],
    ['本机状态目录不同', () => JSON.stringify({ ...defaultPointer(), localStateDir: '/别处' })],
    ['版本更高', () => JSON.stringify({ ...defaultPointer(), version: 2 })],
    ['JSON 坏了', () => '{ 坏的'],
  ])('指针%s：指针一个字节不动，自己这一份写成候选', async (_label, text) => {
    vi.stubEnv('DSH_HOME', undefined)
    await place(pointerFile(), text())
    const t = await boot()
    await t.step()
    expect(await readFile(pointerFile(), 'utf8')).toBe(text())
    expect(await readJson(candidateFile())).toEqual(defaultPointer())
  })

  it('两个 Profile 用不同的记忆根：先来的写指针，后来的写候选，先来的重启后候选还在', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    const other = await makeTmpRoot()
    for (const memoryRoot of [oldRoot(), other, oldRoot()]) {
      const t = await boot({ memoryRoot })
      await t.step()
      await t.dispose()
    }
    expect(await readJson(pointerFile())).toEqual(pointerFor(oldRoot()))
    expect(await readJson(candidateFile())).toEqual(pointerFor(other))
  })

  it('正要写指针时别的宿主抢先写了一份：不盖掉它，下一拍把自己这一份写成候选', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    const theirs = JSON.stringify({ ...defaultPointer(), memoryRoot: '/别处', writtenBy: 'x' })
    const t = await boot()
    fsTrace.hold = call => {
      if (!call.startsWith(`writeFile(${pointerFile()}.tmp-`)) return undefined
      fsTrace.hold = undefined
      return writeFile(pointerFile(), theirs)
    }
    await t.step()
    expect(await readFile(pointerFile(), 'utf8')).toBe(theirs)
    await t.step()
    expect(await readFile(pointerFile(), 'utf8')).toBe(theirs)
    expect(await readJson(candidateFile())).toEqual(defaultPointer())
  })

  it('第一次写失败：记一条日志，下一拍补上；写成之后这个进程不再碰', async () => {
    vi.stubEnv('DSH_HOME', undefined)
    await writeFile(userDir, '用户目录的位置被一个文件占着')
    const memoryRoot = await makeTmpRoot()
    const t = await boot({ memoryRoot })
    await t.step()
    await t.step()
    expect(t.syncLogs()).toHaveLength(1)
    await rm(userDir)
    await t.step()
    expect(await readJson(pointerFile())).toEqual(pointerFor(memoryRoot))
    await rm(userDir, { recursive: true })
    await t.step()
    expect(await exists(userDir)).toBe(false)
  })
})
