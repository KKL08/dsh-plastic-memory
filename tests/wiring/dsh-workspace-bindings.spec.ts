import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RegistryManifest } from '../../src/hosts/dsh/registry-manifest.ts'
import { createWorkspaceBindings } from '../../src/hosts/dsh/workspace-bindings.ts'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { createRootLock, type RootLockTimers } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { writesDuring } from '../helpers/fs-writes.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { record } from '../helpers/record.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { manualTimers } from '../helpers/manual-timers.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../helpers/workspace-host.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const { recordWrites } = await import('../helpers/fs-writes.ts')
  return (await import('../helpers/fs-trace.ts')).tracePromises(recordWrites(await importOriginal<Record<string, unknown>>()))
})

// 每个工作区用哪份项目记忆：真实的对照表、记忆表和登记清单，宿主用假宿主。

const A = '/work/a'
const B = '/work/b'
const C = '/work/c'

let base: string
let root: string
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-bindings-'))
  root = join(base, 'memories')
  await mkdir(root)
  vi.stubEnv('DSH_HOME', join(base, 'dsh'))
})
afterEach(() => {
  fsTrace.hold = undefined
  vi.unstubAllEnvs()
  removeTree(base)
})

/** 一个宿主上的一份插件。ctx 缺省是假宿主的；waitTimers 管「等写入多久就先返回键」，lockTimers 管等写锁。 */
function world(host: FakeWorkspaceHost = fakeWorkspaceHost('0.4.0'), opts: { ctx?: FakeWorkspaceHost['ctx']; waitTimers?: RootLockTimers; lockTimers?: RootLockTimers } = {}) {
  const warnings: string[] = []
  const log = { info() {}, warn: (message: string) => { warnings.push(message) }, error() {} }
  let clock = 0
  const lock = createRootLock({ root, log, timers: opts.lockTimers })
  const sidecar = new SidecarStore({ root, lock, log, schemas: sidecarSchemas })
  const env = createPluginEnv(sidecar, { root, lock, log, stats: sidecar.recallStats }, { log })
  const workspaces = createDshWorkspaces(opts.ctx ?? host.ctx)
  const table = sidecar.workspaceBindings
  const registryManifest = new RegistryManifest({ memoryRoot: root, localStateDir: localStateDir(root), workspaces })
  const bindings = createWorkspaceBindings({ workspaces, registryManifest, table, store: env.store, lock, log, now: () => ++clock, timers: opts.waitTimers })
  const keyOf = (id: string) => bindings.keyOf(workspaces.list()!.find(w => w.id === id)!)
  return {
    ...env, host, lock, sidecar, table, bindings, registryManifest, warnings, keyOf,
    /** 新建工作区并解析一次，返回它的 id 和项目键。 */
    async open(mainDirectory: string) {
      const id = host.createWorkspace(mainDirectory)
      return { id, key: await keyOf(id) }
    },
    /** 换主文件夹，插件随后解析到它。 */
    async move(id: string, mainDirectory: string) {
      host.moveMainDirectory(id, mainDirectory)
      return keyOf(id)
    },
    remember: (workspacePath: string) => env.store.create(record({ scope: 'workspace', workspacePath })),
    /** 用户在记忆页把一份项目记忆给这个工作区用。 */
    reattach: (id: string, projectKey: string) => table.update(id, row => row && ({ ...row, projectKey, usage: [{ projectKey, mainFolder: row.mainFolder }] })),
  }
}

/** 另起的键：主文件夹路径加工作区 id 前 8 位。 */
const forked = (mainDirectory: string, id: string) => `${mainDirectory}#${id.slice(0, 8)}`

/** 跑 fn 期间换上的文件（写入都是先写临时文件再改名），按先后，路径相对记忆根。 */
const filesPlaced = async (fn: () => Promise<unknown>) => (await writesDuring(fn))
  .flatMap(call => /^rename\((.+)\.tmp-[^)]*\)$/.exec(call)?.[1] ?? [])
  .map(path => relative(root, path))
/** 全部对照文件的内容。 */
const bindingFiles = async () => {
  const dir = join(root, '.state', 'workspace-bindings')
  const names = await readdir(dir).catch(() => [])
  return Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(join(dir, name), 'utf8')] as const)))
}
/** 一个工作区的对照文件。 */
const fileOf = (id: string) => join(root, '.state', 'workspace-bindings', `${createHash('sha1').update(id).digest('hex')}.json`)
/** 登记清单的文件。 */
const MANIFEST_FILE = expect.stringMatching(/^\.state[\\/]registries[\\/][0-9a-f]{16}\.json$/)
const BINDING_FILE = expect.stringMatching(/^\.state[\\/]workspace-bindings[\\/][0-9a-f]{40}\.json$/)

describe('工作区用哪个项目键', () => {
  it('主文件夹的路径没有对照用过：键就是这个路径，记下键、主文件夹和账上的对话', async () => {
    const w = world()
    const id = w.host.createWorkspace(A)
    w.host.createSession('s1')
    w.host.attachSession(id, 's1')
    expect(await w.keyOf(id)).toBe(A)
    expect(await w.table.get(id)).toStrictEqual({
      id, projectKey: A, mainFolder: A, usage: [{ projectKey: A, mainFolder: A }], sessions: [{ sessionId: 's1', recordedAt: expect.any(Number) }], updatedAt: expect.any(Number),
    })
  })

  it('有对照：换了主文件夹仍用对照里的键', async () => {
    const w = world()
    const { id } = await w.open(A)
    expect(await w.move(id, B)).toBe(A)
    expect(await w.move(id, C)).toBe(A)
  })

  it('登记着的另一个工作区在用这个路径当键、主文件夹也是这里：共用', async () => {
    const w = world()
    const first = await w.open(A)
    const second = w.host.createWorkspace(B)
    w.host.moveMainDirectory(second, A)
    expect(await w.keyOf(second)).toBe(A)
    expect((await w.table.get(first.id))!.projectKey).toBe(A)
  })

  it('路径键被用过（工作区删了、或搬走了）：另起一个键', async () => {
    const w = world()
    const deleted = await w.open(A)
    w.host.deleteWorkspace(deleted.id)
    const second = await w.open(A)
    expect(second.key).toBe(forked(A, second.id))
    const moved = await w.open(B)
    await w.move(moved.id, C)
    const fourth = await w.open(B)
    expect(fourth.key).toBe(forked(B, fourth.id))
  })

  it('用着这个键的工作区刚搬走、对照里还是旧的主文件夹：按宿主现在的主文件夹判，不共用', async () => {
    const w = world()
    const moved = await w.open(A)
    w.host.moveMainDirectory(moved.id, B)
    const second = await w.open(A)
    expect(second.key).toBe(forked(A, second.id))
  })

  it('手里的工作区是换主文件夹之前查的、原来的文件夹上已有新工作区：按现在的主文件夹定，不和新工作区共用', async () => {
    const w = world()
    const id = w.host.createWorkspace(A)
    const [stale] = createDshWorkspaces(w.host.ctx).list()!
    w.host.moveMainDirectory(id, B)
    expect((await w.open(A)).key).toBe(A)
    expect(await w.bindings.keyOf(stale!)).toBe(B)
    expect(await w.table.get(id)).toMatchObject({ projectKey: B, mainFolder: B })
  })

  it('手里的工作区刚从宿主里删掉：键照手里这份的主文件夹定，不建对照', async () => {
    const w = world()
    const id = w.host.createWorkspace(A)
    const [deleted] = createDshWorkspaces(w.host.ctx).list()!
    w.host.deleteWorkspace(id)
    expect(await w.bindings.keyOf(deleted!)).toBe(A)
    expect(await w.table.get(id)).toBeUndefined()
    expect(w.warnings).toEqual([])
  })

  it('被别处的工作区接用过的键，换回自己的之后仍算用过', async () => {
    const w = world()
    await w.remember(A)
    const elsewhere = await w.open(B)
    await w.reattach(elsewhere.id, A)
    await w.reattach(elsewhere.id, B)
    const second = await w.open(A)
    expect(second.key).toBe(forked(A, second.id))
  })
})

describe('建对照时写什么', () => {
  it('用路径键、共用别的工作区的键：登记清单之后只写一个对照文件，不建项目目录', async () => {
    const w = world()
    const first = w.host.createWorkspace(A)
    expect(await filesPlaced(() => w.keyOf(first))).toEqual([MANIFEST_FILE, BINDING_FILE])
    const second = w.host.createWorkspace(B)
    w.host.moveMainDirectory(second, A)
    expect(await filesPlaced(() => w.keyOf(second))).toEqual([MANIFEST_FILE, BINDING_FILE])
    expect(await readdir(root)).toEqual(['.state'])
  })

  it('另起键：先写登记清单，再建好项目目录和标记，最后写对照', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    const id = w.host.createWorkspace(A)
    const dir = workspaceDirName(forked(A, id))
    expect(await filesPlaced(() => w.keyOf(id))).toEqual([MANIFEST_FILE, join(dir, WORKSPACE_MARKER), BINDING_FILE])
    expect(await readFile(join(root, dir, WORKSPACE_MARKER), 'utf8')).toBe(`${forked(A, id)}\n`)
  })

  it('另起键的项目目录建不成：照用这个键，不写对照；建得成之后再解析就写上', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    const id = w.host.createWorkspace(A)
    const dir = join(root, workspaceDirName(forked(A, id)))
    await writeFile(dir, '占着目录名的普通文件')
    expect(await w.keyOf(id)).toBe(forked(A, id))
    expect(await w.table.get(id)).toBeUndefined()
    expect(w.warnings.join()).toContain('对照')
    await rm(dir)
    expect(await w.keyOf(id)).toBe(forked(A, id))
    expect((await w.table.get(id))!.projectKey).toBe(forked(A, id))
  })
})

describe('建对照时记下要不要问接回', () => {
  const PENDING = { status: 'pending' }
  const promptOf = async (w: ReturnType<typeof world>, id: string) => (await w.table.get(id))!.reconnect

  it('同一个文件夹上的工作区删了、留着记忆：新工作区另起键，对照里记成待答，和建对照是同一次写入', async () => {
    const w = world()
    const old = await w.open(A)
    await w.remember(A)
    w.host.deleteWorkspace(old.id)
    const id = w.host.createWorkspace(A)
    expect(await filesPlaced(() => w.keyOf(id))).toEqual([MANIFEST_FILE, join(workspaceDirName(forked(A, id)), WORKSPACE_MARKER), BINDING_FILE])
    expect(await w.table.get(id)).toMatchObject({ projectKey: forked(A, id), reconnect: PENDING })
  })

  it('旧项目里没有记忆（目录还在，记忆全在最近删除）：不记这一项', async () => {
    const w = world()
    const old = await w.open(A)
    await w.store.create(record({ id: 'mem_old', scope: 'workspace', workspacePath: A }))
    expect(await w.store.softDelete({ id: 'mem_old', workspacePath: A })).toBe(true)
    expect((await w.store.listWorkspaceDirs()).entries).toMatchObject([{ workspacePath: A, hasActiveTopLevel: false }])
    w.host.deleteWorkspace(old.id)
    const { id } = await w.open(A)
    expect(await w.table.get(id)).not.toHaveProperty('reconnect')
  })

  it('旧工作区搬到这里之后删了，它的键不是这个文件夹的：新工作区用路径键，不问', async () => {
    const w = world()
    const old = await w.open(A)
    await w.remember(A)
    await w.move(old.id, B)
    w.host.deleteWorkspace(old.id)
    const { id, key } = await w.open(B)
    expect(key).toBe(B)
    expect((await w.table.get(old.id))!.usage).toContainEqual({ projectKey: A, mainFolder: B })
    expect(await promptOf(w, id)).toBeUndefined()
  })

  it('旧项目还有登记着的工作区在用：不问', async () => {
    const w = world()
    const moved = await w.open(A)
    await w.remember(A)
    await w.move(moved.id, B)
    expect(await promptOf(w, (await w.open(A)).id)).toBeUndefined()
  })

  it('原来的工作区换用了别的记忆、又搬走了，还登记着：原来那份没人用，要问', async () => {
    const w = world()
    const first = await w.open(A)
    await w.remember(A)
    await w.remember(C)
    await w.reattach(first.id, C)
    await w.move(first.id, B)
    const { id, key } = await w.open(A)
    expect(key).toBe(forked(A, id))
    expect(await promptOf(w, id)).toEqual(PENDING)
  })

  it('和登记着的工作区共用一个键：不问，哪怕另有对得上的旧项目', async () => {
    const w = world()
    const first = await w.open(A)
    await w.move(first.id, B)
    const old = await w.open(A)
    await w.remember(old.key!)
    w.host.deleteWorkspace(old.id)
    await w.move(first.id, A)
    const id = w.host.createWorkspace(C)
    w.host.moveMainDirectory(id, A)
    expect(await w.keyOf(id)).toBe(A)
    expect(await promptOf(w, id)).toBeUndefined()
  })

  it('对照一直没写成、记忆已经存进自己要用的键：不把自己的当成旧项目问', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    const id = w.host.createWorkspace(A)
    await w.remember(forked(A, id))
    expect(await w.keyOf(id)).toBe(forked(A, id))
    expect(await promptOf(w, id)).toBeUndefined()
  })

  it('没有对照的旧项目按键认：这个文件夹另起过的键要问，名字里碰巧带 # 的别的文件夹不问', async () => {
    const w = world()
    await w.remember(`${A}#2024`)
    await w.remember(`${A}#deadbeef/sub`)
    expect(await promptOf(w, (await w.open(A)).id)).toBeUndefined()
    await w.remember(`${B}#deadbeef`)
    expect(await promptOf(w, (await w.open(B)).id)).toEqual(PENDING)
  })
})

describe('给界面用的：各工作区用哪份、切换、不再提醒', () => {
  it('列出登记着的每个工作区现在的文件夹和键；没有对照的给出会用的键', async () => {
    const w = world()
    const old = await w.open(A)
    await w.remember(A)
    w.host.deleteWorkspace(old.id)
    const asking = await w.open(A)
    const moved = await w.open(B)
    w.host.moveMainDirectory(moved.id, C)
    const fresh = w.host.createWorkspace('/work/d', '新的')
    expect(await writesDuring(async () => {
      expect(await w.bindings.listChecked()).toEqual({
        isComplete: true,
        workspaces: [
          { workspaceId: fresh, title: '新的', projectKey: '/work/d', isBound: false },
          { workspaceId: moved.id, title: 'b', folder: C, projectKey: B, usedProjectKeys: [B], isBound: true, isSwitchOffered: false },
          { workspaceId: asking.id, title: 'a', folder: A, projectKey: forked(A, asking.id), usedProjectKeys: [forked(A, asking.id)], isBound: true, isSwitchOffered: true },
        ],
      })
    })).toEqual([])
  })

  it('用过的项目键：新建的只有自己的；换过主文件夹、又切换过两次的，用过的三个都在，每个只出现一次', async () => {
    const w = world()
    const { id } = await w.open(A)
    const used = async () => (await w.bindings.listChecked())!.workspaces.map(row => row.isBound && row.usedProjectKeys)
    expect(await used()).toEqual([[A]])
    for (const folder of [B, C]) {
      w.host.moveMainDirectory(id, folder)
      await w.keyOf(id)
      await w.bindings.switchProject(id, folder)
    }
    expect((await w.table.get(id))!.usage).toHaveLength(5)
    expect(await used()).toEqual([[A, B, C]])
  })

  it('有工作区的对照读不出：照列，它按没有对照现算一个键，整份标成没读全', async () => {
    const w = world()
    const moved = await w.open(A)
    w.host.moveMainDirectory(moved.id, B)
    await writeFile(fileOf(moved.id), '{"id":')
    expect(await w.bindings.listChecked()).toEqual({ isComplete: false, workspaces: [{ workspaceId: moved.id, title: 'a', projectKey: B, isBound: false }] })
  })

  it('旧宿主、没挂登记表：没有答案；登记表是空的就是空清单', async () => {
    for (const shape of ['legacy', 'unmounted'] as const) expect(await world(fakeWorkspaceHost(shape)).bindings.listChecked()).toBeUndefined()
    expect(await world().bindings.listChecked()).toEqual({ workspaces: [], isComplete: true })
  })

  it('键和文件夹对得上：就是这个路径，或在它上面另起的；名字里碰巧带 # 的不算', () => {
    const { bindings } = world()
    expect([A, `${A}#deadbeef`, `${A}#2024`, `${A}/sub`, B].map(key => bindings.isFromFolder(key, A))).toEqual([true, true, false, false, false])
  })

  it('切换：键换成选中的，使用记录加上新键和现在的主文件夹，记成已答；原来的使用记录和对话都在', async () => {
    const w = world()
    const { id } = await w.open(A)
    w.host.createSession('s1')
    w.host.attachSession(id, 's1')
    await w.keyOf(id)
    w.host.moveMainDirectory(id, B)
    expect(await w.bindings.switchProject(id, C)).toEqual(['s1'])
    const at = expect.any(Number)
    expect(await w.table.get(id)).toStrictEqual({
      id, projectKey: C, mainFolder: B,
      usage: [{ projectKey: A, mainFolder: A }, { projectKey: A, mainFolder: B }, { projectKey: C, mainFolder: B }],
      sessions: [{ sessionId: 's1', recordedAt: at }], reconnect: { status: 'answered', projectKey: C, answeredAt: at }, updatedAt: at,
    })
    expect(await w.keyOf(id)).toBe(C)
  })

  it('不再提醒：只改提示的状态，记成没换', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    await w.remember(A)
    const { id } = await w.open(A)
    const before = await w.table.get(id)
    await w.bindings.declineSwitch(id)
    expect(await w.table.get(id)).toStrictEqual({ ...before, reconnect: { status: 'answered', projectKey: null, answeredAt: expect.any(Number) }, updatedAt: expect.any(Number) })
  })
})

describe('核对已有的对照', () => {
  it('主文件夹变了：使用记录加一组；没变就不写', async () => {
    const w = world()
    const { id } = await w.open(A)
    expect(await writesDuring(() => w.keyOf(id))).toEqual([])
    await w.move(id, B)
    expect(await w.table.get(id)).toMatchObject({ projectKey: A, mainFolder: B, usage: [{ projectKey: A, mainFolder: A }, { projectKey: A, mainFolder: B }] })
    expect(await writesDuring(() => w.keyOf(id))).toEqual([])
    await w.move(id, A)
    expect(await w.table.get(id)).toMatchObject({ mainFolder: A, usage: [{ projectKey: A, mainFolder: A }, { projectKey: A, mainFolder: B }] })
  })

  it('主文件夹没变、账上多了对话：补进归属记录，记过的不动', async () => {
    const w = world()
    const id = w.host.createWorkspace(A)
    for (const session of ['s1', 's2']) w.host.createSession(session)
    w.host.attachSession(id, 's1')
    await w.keyOf(id)
    const [first] = (await w.table.get(id))!.sessions
    w.host.attachSession(id, 's2')
    await w.keyOf(id)
    expect((await w.table.get(id))!.sessions).toEqual([first, { sessionId: 's2', recordedAt: expect.any(Number) }])
    expect(await writesDuring(() => w.keyOf(id))).toEqual([])
  })

  it('接回提示的状态在核对时不变', async () => {
    const w = world()
    const old = await w.open(A)
    await w.remember(A)
    w.host.deleteWorkspace(old.id)
    const { id } = await w.open(A)
    await w.move(id, B)
    expect(await w.table.get(id)).toMatchObject({ mainFolder: B, reconnect: { status: 'pending' } })
  })

  it('建对照和核对都只动自己那一条，别的工作区的对照文件字节不变', async () => {
    const w = world()
    const kept = await w.open(A)
    const deleted = await w.open(B)
    w.host.deleteWorkspace(deleted.id)
    const before = await bindingFiles()
    expect(Object.keys(before)).toHaveLength(2)
    const { id } = await w.open(B)
    await w.move(id, C)
    expect(await bindingFiles()).toMatchObject(before)
    expect((await w.table.get(kept.id))!.projectKey).toBe(A)
  })
})

describe('启动时给全部工作区建对照', () => {
  it('没有对照的都建好，不等有对话；已有的逐条核对，账上的对话一并补记', async () => {
    const w = world()
    const { id: moved } = await w.open(A)
    w.host.moveMainDirectory(moved, C)
    const fresh = w.host.createWorkspace(B)
    for (const [id, session] of [[moved, 's1'], [fresh, 's2']] as const) {
      w.host.createSession(session)
      w.host.attachSession(id, session)
    }
    await w.bindings.bindAll()
    expect(await w.table.get(moved)).toMatchObject({ projectKey: A, mainFolder: C, usage: [{ mainFolder: A }, { mainFolder: C }], sessions: [{ sessionId: 's1' }] })
    expect(await w.table.get(fresh)).toMatchObject({ projectKey: B, mainFolder: B, sessions: [{ sessionId: 's2' }] })
    expect(await writesDuring(() => w.bindings.bindAll())).toEqual([])
  })

  it('列工作区时宿主抛错：记日志、这次不建；之后解析到再建', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    let isBroken = true
    const registry = host.ctx.get('workspaceRegistry') as { list(): unknown[]; resolveBySession(id: string): unknown; environments: unknown }
    const list = () => { if (isBroken) throw new Error('登记表没打开'); return registry.list() }
    const w = world(host, { ctx: { get: () => ({ list, resolveBySession: (id: string) => registry.resolveBySession(id), environments: registry.environments }) } })
    const id = host.createWorkspace(A)
    await w.bindings.bindAll()
    expect(await bindingFiles()).toEqual({})
    expect(w.warnings).toEqual([expect.stringContaining('对照')])
    isBroken = false
    expect(await w.keyOf(id)).toBe(A)
    expect(Object.keys(await bindingFiles())).toHaveLength(1)
  })
})

describe('先有登记清单，再建对照', () => {
  const registries = () => join(root, '.state', 'registries')
  /** 清单目录的位置被一个文件占着，写不进；调用返回的函数恢复。 */
  async function blockManifest(): Promise<() => Promise<void>> {
    await mkdir(join(root, '.state'), { recursive: true })
    await rm(registries(), { recursive: true, force: true })
    await writeFile(registries(), '占着')
    return () => rm(registries())
  }
  /** 挂起写清单；started 在写盘发起时兑现。 */
  function holdManifest() {
    let release!: () => void
    let markStarted!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { markStarted = resolve })
    fsTrace.hold = call => {
      if (!call.startsWith(`writeFile(${registries()}`)) return undefined
      markStarted()
      return gate
    }
    return { started, release }
  }
  type World = ReturnType<typeof world>
  /** 比对一次登记表，和例行同步一样把清单里的全部工作区交过去。 */
  const compare = async (w: World) => { await w.bindings.bindMissing((await w.registryManifest.sync())!) }
  const bindBy: Array<[string, (w: World, id: string) => Promise<unknown>]> = [
    ['启动', w => w.bindings.bindAll()],
    ['解析到它', (w, id) => w.keyOf(id)],
    ['比对登记表', w => compare(w)],
  ]

  it.each(bindBy)('%s：对照写上的时候，清单里已经有这个工作区', async (_label, bind) => {
    const w = world()
    await w.open(A)
    const id = w.host.createWorkspace(B)
    let published: string[] | undefined
    fsTrace.hold = call => {
      if (!call.startsWith(`rename(${fileOf(id)}.tmp-`)) return undefined
      fsTrace.hold = undefined
      return (async () => {
        const [name] = await readdir(registries())
        published = (JSON.parse(await readFile(join(registries(), name!), 'utf8')) as { workspaces: Array<{ id: string }> }).workspaces.map(x => x.id)
      })()
    }
    await bind(w, id)
    expect(published).toContain(id)
    expect(await w.table.get(id)).toMatchObject({ projectKey: B })
  })

  it('启动时列出来、写进清单之前被删掉的工作区：不建，别的照建', async () => {
    const w = world()
    const [deleted, kept] = [w.host.createWorkspace(A), w.host.createWorkspace(B)]
    const held = holdManifest()
    const running = w.registryManifest.sync()
    await held.started
    // 清单正在写，启动这次要等它写完、重新读一遍登记表
    const binding = w.bindings.bindAll()
    w.host.deleteWorkspace(deleted)
    held.release()
    await Promise.all([running, binding])
    expect(await w.table.get(deleted)).toBeUndefined()
    expect(await w.table.get(kept)).toMatchObject({ projectKey: B })
  })

  it.each(bindBy.slice(0, 2))('%s时清单写不进：不建对照，记日志；写得进了再来一次就建好', async (_label, bind) => {
    const w = world()
    const id = w.host.createWorkspace(A)
    const restore = await blockManifest()
    await bind(w, id)
    expect(await bindingFiles()).toEqual({})
    expect(w.warnings).toEqual([expect.stringContaining('登记清单')])
    await restore()
    await bind(w, id)
    expect(await w.table.get(id)).toMatchObject({ projectKey: A })
  })

  it('清单写不进：解析照样拿到算出来的键，启动照样核对已有的对照', async () => {
    const w = world()
    const { id } = await w.open(A)
    w.host.moveMainDirectory(id, B)
    await blockManifest()
    expect((await w.open(C)).key).toBe(C)
    await w.bindings.bindAll()
    expect(await w.table.get(id)).toMatchObject({ projectKey: A, mainFolder: B })
  })

  it('宿主列不出全部工作区：解析照样拿到键，不建对照；列得出之后再解析就建', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    const registry = host.ctx.get('workspaceRegistry') as { list(): unknown[]; resolveBySession(id: string): unknown; environments: unknown }
    let canList = false
    const resolveBySession = (id: string) => registry.resolveBySession(id)
    const w = world(host, { ctx: { get: () => ({ resolveBySession, environments: registry.environments, ...(canList ? { list: () => registry.list() } : {}) }) } })
    host.createWorkspace(A)
    const workspace = createDshWorkspaces(host.ctx).list()![0]!
    expect(await w.bindings.keyOf(workspace)).toBe(A)
    expect(await bindingFiles()).toEqual({})
    canList = true
    expect(await w.bindings.keyOf(workspace)).toBe(A)
    expect(await w.table.get(workspace.id)).toMatchObject({ projectKey: A })
  })

  it('清单卡在写盘：解析不到 1.5 秒就返回算出来的键，期间不占写锁；写完之后对照补上', async () => {
    const waitTimers = manualTimers()
    const w = world(fakeWorkspaceHost('0.4.0'), { waitTimers })
    const id = w.host.createWorkspace(A)
    const held = holdManifest()
    const key = w.keyOf(id)
    expect(await waitTimers.scheduled()).toBeLessThan(1500)
    await held.started
    await w.lock.run(async () => {})
    waitTimers.fire()
    expect(await key).toBe(A)
    expect(await w.table.get(id)).toBeUndefined()
    expect(w.warnings).toEqual([expect.stringContaining('对照')])
    held.release()
    await vi.waitFor(async () => { expect(await w.table.get(id)).toMatchObject({ projectKey: A }) })
  })

  it('比对只建没有的：已有的不核对，读不出的不重建，都有了就什么都不写', async () => {
    const w = world()
    const [moved, broken] = [await w.open(A), await w.open(B)]
    w.host.moveMainDirectory(moved.id, C)
    await writeFile(fileOf(broken.id), '{"id":')
    const before = await bindingFiles()
    await compare(w)
    expect(await bindingFiles()).toEqual(before)
    expect(await writesDuring(() => compare(w))).toEqual([])
  })

  it('比对时一个写不进：等别的都建完才抛错；下一次比对补上', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    // 宿主把后登记的排在前面：写不进的先轮到
    const [fine, blocked] = [w.host.createWorkspace(B), w.host.createWorkspace(A)]
    const dir = join(root, workspaceDirName(forked(A, blocked)))
    await writeFile(dir, '占着目录名的普通文件')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => {
      fsTrace.hold = call => {
        if (!call.startsWith(`writeFile(${fileOf(fine)}.tmp-`)) return undefined
        resolve()
        return gate
      }
    })
    let isSettled = false
    const comparing = compare(w).finally(() => { isSettled = true })
    const failing = expect(comparing).rejects.toThrow()
    await started
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => { setImmediate(resolve) })
    expect(isSettled).toBe(false)
    release()
    await failing
    expect(await w.table.get(blocked)).toBeUndefined()
    expect(await w.table.get(fine)).toMatchObject({ projectKey: B })
    await rm(dir)
    await compare(w)
    expect(await w.table.get(blocked)).toMatchObject({ projectKey: forked(A, blocked) })
  })
})

describe('宿主不建对照时', () => {
  it('旧宿主：键是工作区的路径，不建、不写、不核对；已有的对照照读，文件字节不变', async () => {
    const w = world(fakeWorkspaceHost('legacy'))
    const [bound, unbound] = [w.host.createWorkspace(A), w.host.createWorkspace(B)]
    w.host.createSession('s1')
    w.host.attachSession(bound, 's1')
    const pair = { projectKey: forked(C, bound), mainFolder: C }
    await w.table.update(bound, () => ({ id: bound, ...pair, usage: [pair], sessions: [], updatedAt: 1 }))
    const before = await bindingFiles()
    await w.bindings.bindAll()
    await w.bindings.bindMissing({ workspaces: [{ id: unbound, mainFolder: B }] })
    expect(await w.keyOf(bound)).toBe(forked(C, bound))
    expect(await w.keyOf(unbound)).toBe(B)
    expect(await bindingFiles()).toEqual(before)
  })

  it('没挂登记表：启动时什么都不做', async () => {
    const w = world(fakeWorkspaceHost('unmounted'))
    await w.bindings.bindAll()
    expect(await readdir(root)).toEqual([])
    expect(w.warnings).toEqual([])
  })
})

describe('对照写不进、读不出', () => {
  /** 别的进程占着记忆根的写锁，直到调用返回的函数。 */
  async function holdLock(): Promise<() => Promise<void>> {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let markHeld!: () => void
    const held = new Promise<void>(resolve => { markHeld = resolve })
    const running = createRootLock({ root, log: { info() {}, warn() {}, error() {} } }).run(async () => { markHeld(); await gate })
    await held
    return async () => { release(); await running }
  }

  it('写锁被别的进程占住：等不到 1.5 秒就返回算出来的键，锁放开后对照补上', async () => {
    const waitTimers = manualTimers()
    const w = world(fakeWorkspaceHost('0.4.0'), { waitTimers })
    w.host.deleteWorkspace((await w.open(A)).id)
    const id = w.host.createWorkspace(A)
    const release = await holdLock()
    while (waitTimers.pending > 0) waitTimers.fire()
    const key = w.keyOf(id)
    expect(await waitTimers.scheduled()).toBeLessThan(1500)
    waitTimers.fire()
    expect(await key).toBe(forked(A, id))
    expect(await w.table.get(id)).toBeUndefined()
    expect(w.warnings).toEqual([expect.stringContaining('对照')])
    await release()
    await vi.waitFor(async () => { expect(await w.table.get(id)).toMatchObject({ projectKey: forked(A, id) }) })
  })

  it('手里的工作区是换主文件夹之前查的，写锁又被占住：先返回的键也按现在的主文件夹算', async () => {
    const waitTimers = manualTimers()
    const w = world(fakeWorkspaceHost('0.4.0'), { waitTimers })
    const id = w.host.createWorkspace(A)
    const [stale] = createDshWorkspaces(w.host.ctx).list()!
    w.host.moveMainDirectory(id, B)
    expect((await w.open(A)).key).toBe(A)
    const release = await holdLock()
    while (waitTimers.pending > 0) waitTimers.fire()
    const key = w.bindings.keyOf(stale!)
    await waitTimers.scheduled()
    waitTimers.fire()
    expect(await key).toBe(B)
    expect(await w.table.get(id)).toBeUndefined()
    await release()
    await vi.waitFor(async () => { expect(await w.table.get(id)).toMatchObject({ projectKey: B, mainFolder: B }) })
  })

  it('核对时写锁被占住：同样先返回对照里的键', async () => {
    const waitTimers = manualTimers()
    const w = world(fakeWorkspaceHost('0.4.0'), { waitTimers })
    const { id } = await w.open(A)
    const release = await holdLock()
    while (waitTimers.pending > 0) waitTimers.fire()
    const key = w.move(id, B)
    await waitTimers.scheduled()
    waitTimers.fire()
    expect(await key).toBe(A)
    await release()
    await vi.waitFor(async () => { expect(await w.table.get(id)).toMatchObject({ mainFolder: B }) })
  })

  it('核对时等着写锁，主文件夹又换了一次：写下的是最后那个', async () => {
    const waitTimers = manualTimers()
    const w = world(fakeWorkspaceHost('0.4.0'), { waitTimers })
    const { id } = await w.open(A)
    const release = await holdLock()
    while (waitTimers.pending > 0) waitTimers.fire()
    const key = w.move(id, B)
    await waitTimers.scheduled()
    w.host.moveMainDirectory(id, C)
    await release()
    expect(await key).toBe(A)
    expect(await w.table.get(id)).toMatchObject({ mainFolder: C, usage: [{ mainFolder: A }, { mainFolder: C }] })
  })

  it('等写锁等到上限仍写不进：返回算出来的键，只记日志，下次解析再写', async () => {
    const w = world(fakeWorkspaceHost('0.4.0'), { lockTimers: { setTimeout: fn => setImmediate(fn) }, waitTimers: { setTimeout() {} } })
    const release = await holdLock()
    const { id, key } = await w.open(A)
    expect(key).toBe(A)
    expect(w.warnings).toEqual([expect.stringContaining('对照')])
    await release()
    expect(await w.table.get(id)).toBeUndefined()
    expect(await w.keyOf(id)).toBe(A)
    expect((await w.table.get(id))!.projectKey).toBe(A)
  })

  it('自己的对照文件在但读不出：不重建、不建项目目录，这次用现算的键，记日志', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    const id = w.host.createWorkspace(A)
    await writeFile(fileOf(id), '{"id":')
    const before = await bindingFiles()
    expect(await writesDuring(async () => { expect(await w.keyOf(id)).toBe(forked(A, id)) })).toEqual([])
    expect(await writesDuring(() => w.bindings.bindAll())).toEqual([])
    expect(await bindingFiles()).toEqual(before)
    expect(await readdir(root)).toEqual(['.state'])
    expect(w.warnings[0]).toContain(fileOf(id))
  })
})

describe('别的工作区的对照读不出时', () => {
  const bindBy: Array<[string, (w: ReturnType<typeof world>, id: string) => Promise<unknown>]> = [
    ['启动', w => w.bindings.bindAll()],
    ['解析到它', (w, id) => w.keyOf(id)],
    ['比对登记表', async w => { await w.bindings.bindMissing((await w.registryManifest.sync())!) }],
  ]

  it.each(bindBy)('%s：不给新工作区建对照，读不出的文件不动；读得出之后再来一次，另起键并要问', async (_label, bind) => {
    const w = world()
    const old = await w.open(A)
    await w.remember(A)
    w.host.deleteWorkspace(old.id)
    const intact = await readFile(fileOf(old.id), 'utf8')
    await writeFile(fileOf(old.id), '{"id":')
    const before = await bindingFiles()
    const id = w.host.createWorkspace(A)
    await bind(w, id)
    expect(await bindingFiles()).toEqual(before)
    await writeFile(fileOf(old.id), intact)
    await bind(w, id)
    expect(await w.table.get(id)).toMatchObject({ projectKey: forked(A, id), reconnect: { status: 'pending' } })
  })

  it('解析照样拿到算出来的键；已有对照的工作区照常核对', async () => {
    const w = world()
    const [broken, moved] = [await w.open(A), await w.open(B)]
    await writeFile(fileOf(broken.id), '{"id":')
    expect((await w.open(C)).key).toBe(C)
    expect(await w.move(moved.id, `${B}/sub`)).toBe(B)
    expect(await w.table.get(moved.id)).toMatchObject({ projectKey: B, mainFolder: `${B}/sub` })
  })
})

describe('项目现在的文件夹', () => {
  it('恰好一个登记着的工作区在用：是它现在的主文件夹，不等对照跟上', async () => {
    const w = world()
    const { id } = await w.open(A)
    expect(await w.bindings.folderOf(A)).toBe(A)
    w.host.moveMainDirectory(id, B)
    expect(await w.bindings.folderOf(A)).toBe(B)
  })

  it('用着另起的键的工作区：也是它现在的主文件夹', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    const { id, key } = await w.open(A)
    expect(key).toBe(forked(A, id))
    expect(await w.bindings.folderOf(key!)).toBe(A)
    await w.move(id, B)
    expect(await w.bindings.folderOf(key!)).toBe(B)
  })

  it('几个登记着的工作区共用：主文件夹一样就是它，不一样没有答案', async () => {
    const w = world()
    const first = await w.open(A)
    const second = w.host.createWorkspace(B)
    w.host.moveMainDirectory(second, A)
    expect(await w.keyOf(second)).toBe(A)
    expect(await w.bindings.folderOf(A)).toBe(A)
    w.host.moveMainDirectory(first.id, C)
    expect(await w.bindings.folderOf(A)).toBeUndefined()
  })

  it('没有登记着的工作区在用：真实路径的键是它自己，另起的键没有答案', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    const second = await w.open(A)
    w.host.deleteWorkspace(second.id)
    expect(await w.bindings.folderOf(second.key!)).toBeUndefined()
    // 对照没写成的另起键也一样：没有对照用它，这个路径上也没有文件夹
    expect(await w.bindings.folderOf(`${A}#deadbeef`)).toBeUndefined()
    expect(await w.bindings.folderOf(A)).toBe(A)
    expect(await w.bindings.folderOf(C)).toBe(C)
  })

  it('没有登记着的工作区在用、这个路径现在归用别的键的工作区：没有答案', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    await w.open(A)
    expect(await w.bindings.folderOf(A)).toBeUndefined()
  })

  it('登记着的工作区还没建对照：按它会用的键算，只查不写', async () => {
    const w = world()
    w.host.deleteWorkspace((await w.open(A)).id)
    const [reused, fresh] = [w.host.createWorkspace(A), w.host.createWorkspace(B)]
    expect(await writesDuring(async () => {
      expect(await w.bindings.folderOf(A)).toBeUndefined()
      expect(await w.bindings.folderOf(forked(A, reused))).toBe(A)
      expect(await w.bindings.folderOf(B)).toBe(B)
    })).toEqual([])
    expect(await w.table.get(fresh)).toBeUndefined()
  })

  it.each(['legacy', 'unmounted'] as const)('宿主不建对照（%s）：真实路径的键是它自己，另起的键没有答案', async shape => {
    const w = world(fakeWorkspaceHost(shape))
    // 共用记忆根的另一个宿主给同一个工作区记过另起的键：这个宿主上的对话按路径认，不用它
    const id = w.host.createWorkspace(A)
    const pair = { projectKey: forked(A, id), mainFolder: A }
    await w.table.update(id, () => ({ id, ...pair, usage: [pair], sessions: [], updatedAt: 1 }))
    expect(await w.bindings.folderOf(A)).toBe(A)
    expect(await w.bindings.folderOf(B)).toBe(B)
    expect(await w.bindings.folderOf(pair.projectKey)).toBeUndefined()
  })

  it('列工作区抛错：没有答案，记日志', async () => {
    const w = world(undefined, { ctx: { get: () => ({ resolveBySession: () => undefined, list: () => { throw new Error('boom') } }) } })
    expect(await w.bindings.folderOf(A)).toBeUndefined()
    expect(w.warnings).toHaveLength(1)
  })
})

describe('反复搬走、删除、重建、接回', () => {
  /** 登记着的工作区里，主文件夹不同的两个不会用同一个键。每一步之后都查一遍。 */
  async function expectKeysApart(w: ReturnType<typeof world>) {
    const rows = await Promise.all(createDshWorkspaces(w.host.ctx).list()!.map(async ({ id, mainDirectory }) => ({ mainDirectory, key: (await w.table.get(id))?.projectKey })))
    for (const row of rows) expect(rows.filter(other => other.key === row.key && other.mainDirectory !== row.mainDirectory)).toEqual([])
  }
  /** 同一个 world，每个动作之后查一遍。 */
  function checked(w = world()) {
    const step = <Args extends unknown[], R>(act: (...args: Args) => R | Promise<R>) => async (...args: Args): Promise<R> => {
      const result = await act(...args)
      await expectKeysApart(w)
      return result
    }
    return { table: w.table, remember: w.remember, open: step(w.open), move: step(w.move), remove: step(w.host.deleteWorkspace), reattach: step(w.reattach) }
  }

  it('搬走、删除、在最后的文件夹重建并接回、再搬走，之后在那里建的工作区另起键', async () => {
    const w = checked()
    const w1 = await w.open(A)
    await w.remember(A)
    await w.move(w1.id, B)
    await w.remove(w1.id)
    const w2 = await w.open(B)
    expect(w2.key).toBe(B)
    await w.reattach(w2.id, A)
    expect(await w.move(w2.id, C)).toBe(A)
    const w3 = await w.open(B)
    expect(w3.key).toBe(forked(B, w3.id))
  })

  it('搬走、删除，先在原址建、再在最后的文件夹建：两个都不接上旧的那份，只有原址那个要问', async () => {
    const w = checked()
    const w1 = await w.open(A)
    await w.remember(A)
    await w.move(w1.id, B)
    await w.remove(w1.id)
    const w2 = await w.open(A)
    const w3 = await w.open(B)
    expect([w2.key, w3.key]).toEqual([forked(A, w2.id), B])
    expect((await w.table.get(w2.id))!.reconnect).toEqual({ status: 'pending' })
    expect((await w.table.get(w3.id))!.reconnect).toBeUndefined()
  })

  it('删除后被别处的工作区手动接回，再在原址建：另起键，不问', async () => {
    const w = checked()
    const w1 = await w.open(A)
    await w.remember(A)
    await w.remove(w1.id)
    const w2 = await w.open(B)
    await w.reattach(w2.id, A)
    const w3 = await w.open(A)
    expect(w3.key).toBe(forked(A, w3.id))
    expect((await w.table.get(w3.id))!.reconnect).toBeUndefined()
  })

  it('两个删掉的工作区都记着同一个主文件夹、键都不是它的：在那里建的工作区两份都不接，也不问', async () => {
    const w = checked()
    const [w1, w2] = [await w.open(A), await w.open(B)]
    for (const key of [A, B]) await w.remember(key)
    for (const { id } of [w1, w2]) {
      await w.move(id, C)
      await w.remove(id)
    }
    const w3 = await w.open(C)
    expect(w3.key).toBe(C)
    expect((await w.table.get(w3.id))!.reconnect).toBeUndefined()
    await w.remove(w3.id)
    const w4 = await w.open(C)
    expect(w4.key).toBe(forked(C, w4.id))
  })
})
