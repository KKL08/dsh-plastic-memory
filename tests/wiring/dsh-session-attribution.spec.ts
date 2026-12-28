import { mkdir, mkdtemp, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectAttributionSchema, type ProjectAttribution, type SessionFacts } from '../../src/capabilities/project-attribution.ts'
import type { DelegationHeader } from '../../src/hosts/dsh/cordis-session-reads.ts'
import { createDshAttributor } from '../../src/hosts/dsh/attribution.ts'
import { RegistryManifest } from '../../src/hosts/dsh/registry-manifest.ts'
import { createSessionAttribution } from '../../src/hosts/dsh/session-attribution.ts'
import { createWorkspaceBindings } from '../../src/hosts/dsh/workspace-bindings.ts'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import { createRootLock, type RootLockTimers } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { writesDuring } from '../helpers/fs-writes.ts'
import { manualTimers } from '../helpers/manual-timers.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../helpers/workspace-host.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-writes.ts')).recordWrites(await importOriginal()))

// 一场对话归哪个项目：真实的对照表、记忆表和目录，工作区登记和会话头是替身（宿主边界）。

let base: string
let root: string
/** 三个真实的文件夹：a、b 平级，lib 在 a 里面。 */
let a: string
let b: string
let lib: string
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'pm-session-attribution-')))
  root = join(base, 'memory')
  ;[a, b, lib] = [join(base, 'a'), join(base, 'b'), join(base, 'a', 'lib')]
  for (const dir of [root, b, lib]) await mkdir(dir, { recursive: true })
  vi.stubEnv('DSH_HOME', join(base, 'dsh'))
})
afterEach(() => { vi.unstubAllEnvs(); removeTree(base) })

/** 一个宿主上的一份插件，共用同一个记忆根。ctx 缺省是假宿主的；waitTimers 管「等写入多久就先返回键」。 */
function world(host: FakeWorkspaceHost = fakeWorkspaceHost('0.4.0'), opts: { ctx?: FakeWorkspaceHost['ctx']; waitTimers?: RootLockTimers; now?: () => number } = {}) {
  const warnings: string[] = []
  const log = { info() {}, warn: (message: string) => { warnings.push(message) }, error() {} }
  const ctx = opts.ctx ?? host.ctx
  let clock = 0
  const lock = createRootLock({ root, log })
  const sidecar = new SidecarStore({ root, lock, log, schemas: sidecarSchemas })
  const { store } = createPluginEnv(sidecar, { root, lock, log, stats: sidecar.recallStats }, { log })
  const table = sidecar.workspaceBindings
  const workspaces = createDshWorkspaces(ctx)
  const registryManifest = new RegistryManifest({ memoryRoot: root, localStateDir: localStateDir(root), workspaces })
  const bindings = createWorkspaceBindings({ workspaces, registryManifest, table, store, lock, log, now: opts.now ?? (() => ++clock), timers: opts.waitTimers })
  const headers = new Map<string, DelegationHeader>()
  const turns = new Map<string, ProjectAttribution>()
  const ofSession = createSessionAttribution({
    workspaces, bindings, records: table, ofDirectory: createDshAttributor(ctx).ofDirectory, headerOf: async id => headers.get(id),
    turnAttributionOf: id => turns.get(id), log,
  })
  return {
    host, table, bindings, warnings, headers,
    /** 在本进程里跑着的对话 → 它这一轮的归属。 */
    turns,
    /** 建一场对话，给出它的会话事实；parent 是会话头里的父对话，depth 不给就是用户自己开的（或分叉的）。 */
    session(id: string, cwd: string, { parent, depth = 0 }: { parent?: string; depth?: number } = {}): SessionFacts {
      host.createSession(id)
      headers.set(id, { id, delegationDepth: depth, parentSession: parent })
      return { sessionId: id, cwd, parentSessionId: parent, delegationDepth: depth }
    },
    async attribute(facts: SessionFacts) {
      const result = await ofSession(facts)
      expect(projectAttributionSchema.parse(result)).toEqual(result)
      return result
    },
    /** 新建工作区并建好对照，返回它的 id 和项目键。 */
    async open(mainDirectory: string) {
      const id = host.createWorkspace(mainDirectory)
      return { id, key: (await bindings.keyOf(workspaces.list()!.find(w => w.id === id)!))! }
    },
    /** 主文件夹被用过、只能另起键的工作区。 */
    async openForked(mainDirectory: string) {
      host.deleteWorkspace((await this.open(mainDirectory)).id)
      const opened = await this.open(mainDirectory)
      expect(opened.key).toBe(`${mainDirectory}#${opened.id.slice(0, 8)}`)
      return opened
    },
    /** 只记归属记录，不挂到宿主的账上。 */
    record: (workspaceId: string, sessionId: string, recordedAt = 1) => table.update(workspaceId, row => row && ({ ...row, sessions: [{ sessionId, recordedAt }] })),
    /** 一个工作区的归属记录里有哪些对话。 */
    recorded: async (workspaceId: string) => (await table.get(workspaceId))?.sessions.map(s => s.sessionId),
  }
}

/** 不在账上、也没有归属记录的对话。 */
const byFolder = (cwd: string | undefined): SessionFacts => ({ sessionId: 's1', cwd, parentSessionId: undefined, delegationDepth: 0 })
const NONE = { basis: 'none', isProvisional: false }

describe('宿主的账上有这场对话', () => {
  it('用那个工作区的项目键，不看对话目录；依据是宿主的账', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    const facts = w.session('s1', b)
    w.host.attachSession(id, 's1')
    expect(await w.attribute(facts)).toStrictEqual({ projectKey: key, currentDir: a, basis: 'host-membership', isProvisional: false })
  })

  it('工作区还没有对照：当场建，键是主文件夹的路径', async () => {
    const w = world()
    const id = w.host.createWorkspace(a)
    const facts = w.session('s1', lib)
    w.host.attachSession(id, 's1')
    expect(await w.attribute(facts)).toStrictEqual({ projectKey: a, currentDir: a, basis: 'host-membership', isProvisional: false })
    expect(await w.recorded(id)).toEqual(['s1'])
  })

  it('工作区换过主文件夹：键不变，当前目录是新的主文件夹', async () => {
    const w = world()
    const { id } = await w.open(a)
    const facts = w.session('s1', a)
    w.host.attachSession(id, 's1')
    w.host.moveMainDirectory(id, b)
    expect(await w.attribute(facts)).toStrictEqual({ projectKey: a, currentDir: b, basis: 'host-membership', isProvisional: false })
  })

  it('对照里没记过就记一项，记过的不重复记', async () => {
    const w = world()
    const { id } = await w.open(a)
    const facts = w.session('s1', a)
    w.host.attachSession(id, 's1')
    await w.attribute(facts)
    const { sessions } = (await w.table.get(id))!
    expect(sessions).toEqual([{ sessionId: 's1', recordedAt: expect.any(Number) }])
    expect(await writesDuring(() => w.attribute(facts))).toEqual([])
  })

  it('宿主按对话查得到、给出的账单里还没有它：照样记下', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    // 宿主还没读到会话头的对话，账单里先不列，按对话查得到
    const registry = host.ctx.get('workspaceRegistry') as { list(): object[] }
    const list = () => registry.list().map(workspace => ({ ...workspace, sessionIds: [] }))
    const w = world(host, { ctx: { get: () => Object.assign(Object.create(registry) as object, { list, resolveBySession: () => list()[0] }) } })
    await w.attribute(w.session('s1', a))
    expect(await w.recorded(id)).toEqual(['s1'])
  })
})

describe('子 agent 沿父对话认', () => {
  it('父对话在工作区的账上：用那个工作区的键，依据是父对话', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    w.session('parent', a)
    w.host.attachSession(id, 'parent')
    expect(await w.attribute(w.session('child', a, { parent: 'parent', depth: 1 })))
      .toStrictEqual({ projectKey: key, currentDir: a, basis: 'parent-session', isProvisional: false })
  })

  it('父对话也是子 agent、不在账上：逐级往上，到根对话的账', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    w.session('root', a)
    w.host.attachSession(id, 'root')
    w.session('child', a, { parent: 'root', depth: 1 })
    expect(await w.attribute(w.session('grandchild', a, { parent: 'child', depth: 2 }))).toMatchObject({ projectKey: key, basis: 'parent-session' })
  })

  it('用户分叉出来的对话不沿父对话认；它派出的子 agent 往上也只到它为止', async () => {
    const w = world()
    const { id } = await w.openForked(a)
    w.session('origin', a)
    w.host.attachSession(id, 'origin')
    w.session('fork', a, { parent: 'origin' })
    const byPath = { projectKey: a, basis: 'primary-folder' }
    expect(await w.attribute(w.session('fork', a, { parent: 'origin' }))).toMatchObject(byPath)
    w.session('child', a, { parent: 'fork', depth: 1 })
    // 深度比到分叉为止的级数大：停下靠的是认出分叉是根，不是级数用完
    expect(await w.attribute(w.session('grandchild', a, { parent: 'child', depth: 3 }))).toMatchObject(byPath)
  })

  it('父对话的会话头读不到：只查得到它自己的账和记录，再往上不查', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    w.session('root', a)
    w.host.attachSession(id, 'root')
    const child = w.session('child', a, { parent: 'root', depth: 1 })
    const grandchild = w.session('grandchild', a, { parent: 'child', depth: 2 })
    w.headers.clear()
    expect(await w.attribute(grandchild)).toMatchObject({ projectKey: a, basis: 'primary-folder' })
    expect(await w.attribute(child)).toMatchObject({ projectKey: key, basis: 'parent-session' })
  })

  it('父对话不在账上、有归属记录，工作区已经删了：用记录里的键；子 agent 自己也记下，不重复记', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    await w.record(id, 'parent')
    w.host.deleteWorkspace(id)
    w.session('parent', a)
    const child = w.session('child', a, { parent: 'parent', depth: 1 })
    expect(await w.attribute(child)).toStrictEqual({ projectKey: key, basis: 'parent-session', isProvisional: false })
    expect(await w.recorded(id)).toEqual(['parent', 'child'])
    expect(await writesDuring(() => w.attribute(child))).toEqual([])
  })

  it('父对话在账上：子 agent 不在账上，也记进那个工作区', async () => {
    const w = world()
    const { id } = await w.open(a)
    w.session('parent', a)
    w.host.attachSession(id, 'parent')
    await w.attribute(w.session('child', a, { parent: 'parent', depth: 1 }))
    expect(new Set(await w.recorded(id))).toEqual(new Set(['parent', 'child']))
  })

  it('父对话和子 agent 各有归属记录、不是同一个工作区：以父对话的为准', async () => {
    const w = world()
    const [first, second] = [await w.open(a), await w.open(b)]
    await w.record(first.id, 'child')
    await w.record(second.id, 'parent')
    w.session('parent', a)
    expect(await w.attribute(w.session('child', a, { parent: 'parent', depth: 1 }))).toMatchObject({ projectKey: b, basis: 'parent-session' })
  })
})

describe('父对话在本进程里有这一轮的归属', () => {
  it('这一轮当中对照的键换掉了：子 agent 用父对话这一轮的结果，照样记进那个工作区', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    const parent = w.session('parent', a)
    w.host.attachSession(id, 'parent')
    const turn = await w.attribute(parent)
    w.turns.set('parent', turn)
    await w.table.update(id, row => row && { ...row, projectKey: a })
    expect(await w.attribute(parent)).toMatchObject({ projectKey: a })
    expect(await w.attribute(w.session('child', b, { parent: 'parent', depth: 1 }))).toStrictEqual({ ...turn, projectKey: key, basis: 'parent-session' })
    expect(new Set(await w.recorded(id))).toEqual(new Set(['parent', 'child']))
  })

  it('从近到远找：直接父对话有就用它的，没有再看上一级的', async () => {
    const w = world()
    w.session('root', a)
    w.session('child', a, { parent: 'root', depth: 1 })
    const grandchild = w.session('grandchild', a, { parent: 'child', depth: 2 })
    w.turns.set('root', { projectKey: '/root-turn', basis: 'host-membership', isProvisional: false })
    expect(await w.attribute(grandchild)).toMatchObject({ projectKey: '/root-turn', basis: 'parent-session' })
    w.turns.set('child', { projectKey: '/child-turn', basis: 'parent-session', isProvisional: false })
    expect(await w.attribute(grandchild)).toMatchObject({ projectKey: '/child-turn', basis: 'parent-session' })
  })

  it('父对话这一轮没有项目：子 agent 也没有，不按自己的目录认', async () => {
    const w = world()
    w.session('parent', a)
    w.turns.set('parent', { basis: 'none', isProvisional: false })
    expect(await w.attribute(w.session('child', b, { parent: 'parent', depth: 1 }))).toStrictEqual(NONE)
  })

  it('用户分叉出来的对话不跟：它不是这一轮派出来的', async () => {
    const w = world()
    w.session('origin', a)
    w.turns.set('origin', { projectKey: '/turn', basis: 'host-membership', isProvisional: false })
    expect(await w.attribute(w.session('fork', b, { parent: 'origin' }))).toMatchObject({ projectKey: b, basis: 'session-folder' })
  })
})

describe('归属记录里有这场对话', () => {
  it('工作区还登记着、账上没有这场对话：用那个工作区的键，当前目录是它的主文件夹', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    await w.record(id, 's1')
    expect(await w.attribute(w.session('s1', b))).toStrictEqual({ projectKey: key, currentDir: a, basis: 'attribution-record', isProvisional: false })
  })

  it('工作区已经删了：仍用它的键，另起的键没有当前目录', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    await w.record(id, 's1')
    w.host.deleteWorkspace(id)
    expect(await w.attribute(w.session('s1', a))).toStrictEqual({ projectKey: key, basis: 'attribution-record', isProvisional: false })
  })

  it('删掉的工作区用的是路径键：当前目录就是这个文件夹；原址重建之后，旧对话的键不变、当前目录没有了', async () => {
    const w = world()
    const { id } = await w.open(a)
    await w.record(id, 's1')
    w.host.deleteWorkspace(id)
    const facts = w.session('s1', a)
    expect(await w.attribute(facts)).toStrictEqual({ projectKey: a, currentDir: a, basis: 'attribution-record', isProvisional: false })
    await w.open(a)
    expect(await w.attribute(facts)).toStrictEqual({ projectKey: a, basis: 'attribution-record', isProvisional: false })
  })

  it('子 agent 沿父对话认不出：再看它自己的记录', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    await w.record(id, 'child')
    w.session('parent', a)
    expect(await w.attribute(w.session('child', a, { parent: 'parent', depth: 1 }))).toMatchObject({ projectKey: key, basis: 'attribution-record' })
  })

  it('别的进程刚记下、本进程先前已经读过对照：第一次认这场对话就认到', async () => {
    const [here, there] = [world(), world(fakeWorkspaceHost('0.4.0', { idsFrom: 50 }))]
    expect(await here.attribute(here.session('earlier', a))).toMatchObject({ basis: 'session-folder' })
    const { id, key } = await there.openForked(a)
    const facts = there.session('s1', a)
    there.host.attachSession(id, 's1')
    await there.attribute(facts)
    expect(await here.attribute(facts)).toMatchObject({ projectKey: key, basis: 'attribution-record' })
  })
})

describe('按目录认', () => {
  it('不在账上、没有归属记录：归往上找到的主文件夹，键是它的路径，不是那个工作区对照里的键', async () => {
    const w = world()
    const { key } = await w.openForked(a)
    for (const dir of [a, lib]) {
      const result = await w.attribute(w.session(`in ${dir}`, dir))
      expect(result.projectKey).not.toBe(key)
      // 主文件夹现在归用另起键的工作区，路径键的项目没有当前目录
      expect(result).toStrictEqual({ projectKey: a, basis: 'primary-folder', isProvisional: false })
    }
  })

  it('用这个路径当键的工作区搬走了、原址上另有工作区：键是路径，当前目录跟着搬走的那个', async () => {
    const w = world()
    const moved = await w.open(a)
    w.host.moveMainDirectory(moved.id, b)
    const { id, key } = await w.open(a)
    expect(key).toBe(`${a}#${id.slice(0, 8)}`)
    expect(await w.attribute(w.session('s1', a))).toStrictEqual({ projectKey: a, currentDir: b, basis: 'primary-folder', isProvisional: false })
  })

  it('没有目录：没有项目', async () => {
    expect(await world().attribute(byFolder(undefined))).toStrictEqual(NONE)
  })

  it('目录已不存在：没有项目', async () => {
    expect(await world().attribute(byFolder(join(base, 'gone')))).toStrictEqual(NONE)
  })

  it('没挂登记表：归目录本身，软链接解析成真实路径', async () => {
    const link = join(base, 'link')
    await symlink(b, link)
    expect(await world(fakeWorkspaceHost('unmounted')).attribute(byFolder(link))).toStrictEqual({ projectKey: b, currentDir: b, basis: 'session-folder', isProvisional: false })
  })

  it.each([['0.4.0', '就是主文件夹', () => a], ['0.4.0', '在主文件夹下面', () => lib], ['legacy', '就是主文件夹', () => a], ['legacy', '在主文件夹下面', () => lib]] as const)('%s 形态，目录%s：归这个主文件夹', async (shape, _where, dir) => {
    const w = world(fakeWorkspaceHost(shape))
    w.host.createWorkspace(a)
    expect(await w.attribute(byFolder(dir()))).toStrictEqual({ projectKey: a, currentDir: a, basis: 'primary-folder', isProvisional: false })
  })

  it('按目录查登记表抛错：归目录本身', async () => {
    const w = world(undefined, { ctx: { get: () => ({ list: () => [], resolveByPath: async () => { throw new Error('boom') } }) } })
    expect(await w.attribute(byFolder(lib))).toStrictEqual({ projectKey: lib, currentDir: lib, basis: 'session-folder', isProvisional: false })
  })

  it('记忆根里有别的工作区的对照：目录不在任何主文件夹下的对话，键仍是目录本身', async () => {
    const w = world()
    await w.openForked(a)
    expect(await w.attribute(w.session('s1', b))).toStrictEqual({ projectKey: b, currentDir: b, basis: 'session-folder', isProvisional: false })
  })

  it('对话目录在一个工作区的附加文件夹里：不归那个工作区', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    // 宿主的环境按资源列表给全部文件夹，第一个是主文件夹
    const registry = host.ctx.get('workspaceRegistry') as { environments: object }
    const resources = [{ kind: 'dir', path: a }, { kind: 'dir', path: b }]
    Object.assign(registry.environments, { get: () => ({ resources }), require: () => ({ resources }) })
    const w = world(host)
    await w.open(a)
    expect(await w.attribute(w.session('s1', b))).toStrictEqual({ projectKey: b, currentDir: b, basis: 'session-folder', isProvisional: false })
  })

  it('没有对话 id：不查账、父对话和归属记录，直接按目录认', async () => {
    const w = world()
    const { id } = await w.openForked(a)
    w.session('parent', a)
    w.host.attachSession(id, 'parent')
    expect(await w.attribute({ sessionId: undefined, cwd: b, parentSessionId: 'parent', delegationDepth: 1 })).toMatchObject({ projectKey: b, basis: 'session-folder' })
  })
})

describe('对话目录已经不存在', () => {
  it('账上、父对话、归属记录认得出的照常给键', async () => {
    const w = world()
    const { id, key } = await w.openForked(a)
    const gone = join(base, 'gone')
    const attached = w.session('attached', gone)
    w.host.attachSession(id, 'attached')
    expect(await w.attribute(attached)).toMatchObject({ projectKey: key, basis: 'host-membership' })
    expect(await w.attribute(w.session('child', gone, { parent: 'attached', depth: 1 }))).toMatchObject({ projectKey: key, basis: 'parent-session' })
    await w.record(id, 'old')
    expect(await w.attribute(w.session('old', gone))).toMatchObject({ projectKey: key, basis: 'attribution-record' })
  })
})

describe.each(['legacy', 'unmounted'] as const)('宿主不能按对话查工作区（%s）', shape => {
  it('新开的对话按路径认，不建对照、不写归属记录', async () => {
    const w = world(fakeWorkspaceHost(shape))
    const id = w.host.createWorkspace(a)
    const facts = w.session('s1', a)
    w.host.attachSession(id, 's1')
    expect(await writesDuring(async () => {
      expect(await w.attribute(facts)).toStrictEqual({ projectKey: a, currentDir: a, basis: shape === 'legacy' ? 'primary-folder' : 'session-folder', isProvisional: false })
    })).toEqual([])
  })

  it('别的宿主留下了归属记录：旧对话用记录的键，目录相同的子 agent 跟着父对话用同一个键，都只读', async () => {
    const other = world(fakeWorkspaceHost('0.4.0', { idsFrom: 50 }))
    const { id, key } = await other.openForked(a)
    await other.record(id, 'old')
    const w = world(fakeWorkspaceHost(shape))
    w.host.createWorkspace(a)
    expect(await writesDuring(async () => {
      expect(await w.attribute(w.session('old', a))).toStrictEqual({ projectKey: key, basis: 'attribution-record', isProvisional: false })
      expect(await w.attribute(w.session('child', a, { parent: 'old', depth: 1 }))).toStrictEqual({ projectKey: key, basis: 'parent-session', isProvisional: false })
    })).toEqual([])
    expect(await w.recorded(id)).toEqual(['old'])
  })
})

describe('查宿主或写对照出错', () => {
  /** 假宿主的登记表，按需让某个方法抛错。 */
  function flaky(host: FakeWorkspaceHost) {
    const registry = host.ctx.get('workspaceRegistry') as { list(): unknown[]; resolveBySession(id: string): unknown }
    const broken = { list: false, resolveBySession: false }
    const guard = <K extends 'list' | 'resolveBySession'>(name: K) => (...args: string[]) => {
      if (broken[name]) throw new Error('登记表没打开')
      return (registry[name] as (...args: string[]) => unknown).apply(registry, args)
    }
    const facade = Object.assign(Object.create(registry) as object, { list: guard('list'), resolveBySession: guard('resolveBySession') })
    return { broken, ctx: { get: (name: string) => (name === 'workspaceRegistry' ? facade : undefined) } }
  }

  it('按对话查账抛错：当没查到，接着看父对话和自己的归属记录', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    const { broken, ctx } = flaky(host)
    const w = world(host, { ctx })
    const { id, key } = await w.openForked(a)
    await w.record(id, 'old')
    broken.resolveBySession = true
    expect(await w.attribute(w.session('old', a))).toMatchObject({ projectKey: key, basis: 'attribution-record' })
    expect(await w.attribute(w.session('child', a, { parent: 'old', depth: 1 }))).toMatchObject({ projectKey: key, basis: 'parent-session' })
    expect(await w.attribute(w.session('new', b))).toMatchObject({ projectKey: b, basis: 'session-folder' })
  })

  it('选键时列工作区抛错：这次用主文件夹的路径、记日志；登记表恢复后，同一场对话再认就是该用的键', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    const { broken, ctx } = flaky(host)
    const w = world(host, { ctx })
    host.deleteWorkspace((await w.open(a)).id)
    const id = host.createWorkspace(a)
    const facts = w.session('s1', join(base, 'gone'))
    host.attachSession(id, 's1')
    broken.list = true
    expect(await w.attribute(facts)).toStrictEqual({ projectKey: a, basis: 'host-membership', isProvisional: false })
    expect(w.warnings).toContainEqual(expect.stringContaining(`工作区 ${id} `))
    expect(await w.recorded(id)).toBeUndefined()
    broken.list = false
    expect(await w.attribute(facts)).toStrictEqual({ projectKey: `${a}#${id.slice(0, 8)}`, currentDir: a, basis: 'host-membership', isProvisional: false })
    expect(await w.recorded(id)).toEqual(['s1'])
  })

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

  it.each([['账上的对话', 's1', 'host-membership'], ['父对话在账上的子 agent', 'child', 'parent-session']])('写锁被别的进程占住，%s：1.5 秒内拿到该用的键，锁放开后补上归属记录', async (_label, sessionId, basis) => {
    const waitTimers = manualTimers()
    const w = world(undefined, { waitTimers })
    w.host.deleteWorkspace((await w.open(a)).id)
    const id = w.host.createWorkspace(a)
    const s1 = w.session('s1', b)
    w.host.attachSession(id, 's1')
    const facts = sessionId === 's1' ? s1 : w.session(sessionId, b, { parent: 's1', depth: 1 })
    const release = await holdLock()
    while (waitTimers.pending > 0) waitTimers.fire()
    const waitedBefore = waitTimers.elapsed
    const result = w.attribute(facts)
    await waitTimers.scheduled()
    waitTimers.fire()
    expect(await result).toStrictEqual({ projectKey: `${a}#${id.slice(0, 8)}`, currentDir: a, basis, isProvisional: false })
    expect(waitTimers.elapsed - waitedBefore).toBeLessThan(1500)
    expect(waitTimers.pending).toBe(0)
    await release()
    await vi.waitFor(async () => { expect(await w.recorded(id)).toContain(sessionId) })
  })
})
