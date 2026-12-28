import { mkdir, mkdtemp, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostSessionEntry } from '../../src/capabilities/session-logs.ts'
import type { DelegationHeader } from '../../src/hosts/dsh/cordis-session-reads.ts'
import { createDshAttributor } from '../../src/hosts/dsh/attribution.ts'
import { createListedAttribution } from '../../src/hosts/dsh/listed-attribution.ts'
import { RegistryManifest } from '../../src/hosts/dsh/registry-manifest.ts'
import { createWorkspaceBindings } from '../../src/hosts/dsh/workspace-bindings.ts'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { countUnreviewed, listReviewSessions } from '../../src/tools/dreams-review.ts'
import { sessionReadPolicy, sessionTable } from '../../src/tools/session-access.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { writesDuring } from '../helpers/fs-writes.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { S1, dropWorld, newWorld, reviewDeps } from '../helpers/session-review-world.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../helpers/workspace-host.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const { recordWrites } = await import('../helpers/fs-writes.ts')
  const actual = recordWrites(await importOriginal<typeof import('node:fs/promises')>())
  return { ...actual, readdir: vi.fn(actual.readdir) }
})

// 列出来的一批对话各归哪个项目：对照表、对话记录库和三处用到它的地方都是真的，工作区登记和会话清单是替身（宿主边界）。

let base: string
let root: string
/** 真实的文件夹：a、b 平级，lib 在 a 里面。 */
let a: string
let b: string
let lib: string
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'pm-listed-attribution-')))
  root = join(base, 'memory')
  ;[a, b, lib] = [join(base, 'a'), join(base, 'b'), join(base, 'a', 'lib')]
  for (const dir of [root, b, lib]) await mkdir(dir, { recursive: true })
  vi.stubEnv('DSH_HOME', join(base, 'dsh'))
})
afterEach(() => { vi.unstubAllEnvs(); removeTree(base) })

const log = { info() {}, warn() {}, error() {} }

/** 一个宿主上的一份插件；几份共用同一个记忆根。 */
function world(host: FakeWorkspaceHost = fakeWorkspaceHost('0.4.0')) {
  const lock = createRootLock({ root, log })
  const sidecar = new SidecarStore({ root, lock, log, schemas: sidecarSchemas })
  const { store } = createPluginEnv(sidecar, { root, lock, log, stats: sidecar.recallStats }, { log })
  const table = sidecar.workspaceBindings
  const workspaces = createDshWorkspaces(host.ctx)
  const registryManifest = new RegistryManifest({ memoryRoot: root, localStateDir: localStateDir(root), workspaces })
  const bindings = createWorkspaceBindings({ workspaces, registryManifest, table, store, lock, log })
  const headers = new Map<string, DelegationHeader>()
  const ofListed = createListedAttribution({
    workspaces, bindings, records: table, ofDirectory: createDshAttributor(host.ctx).ofDirectory, headerOf: async id => headers.get(id), log,
  })
  return {
    host, table, headers, ofListed,
    /** 建一场对话；给了工作区就挂到它的账上。 */
    session(id: string, cwd: string | undefined, { on, parent, depth = 0 }: { on?: string; parent?: string; depth?: number } = {}): HostSessionEntry {
      host.createSession(id)
      if (on !== undefined) host.attachSession(on, id)
      return { id, cwd, parentSessionId: parent, delegationDepth: depth, isSubagent: depth > 0, isLive: false }
    },
    /** 新建工作区并建好对照，返回它的 id 和项目键。 */
    async open(mainDirectory: string) {
      const id = host.createWorkspace(mainDirectory)
      return { id, key: (await bindings.keyOf(workspaces.list()!.find(w => w.id === id)!))! }
    },
    rebind: (id: string, projectKey: string) => table.update(id, row => row && { ...row, projectKey, usage: [{ projectKey, mainFolder: row.mainFolder }] }),
    recorded: async (id: string) => (await table.get(id))?.sessions.map(s => s.sessionId),
  }
}
type World = ReturnType<typeof world>

/** 同一批对话分别交给会话表、建库对账、回看清单，各自给出「哪些对话算这个项目的」。 */
const consumers: Record<string, (w: World, listed: HostSessionEntry[], workspacePath: string) => Promise<string[]>> = {
  会话表: async (w, listed, workspacePath) => {
    const table = await sessionTable({ listSessions: async () => listed }, { sessionIds: async () => new Set() }, w.ofListed)
    expect(table.isComplete).toBe(true)
    return listed.map(e => e.id).filter(id => sessionReadPolicy(table, id, { workspacePath }).ok)
  },
  建库对账: async (w, listed, workspacePath) => {
    const store = new DialogueRecordStore({ path: join(base, 'dialogue.sqlite'), log })
    const tokenizer = await dialogueTokenizer({ log })
    const catchup = new DialogueCatchup({
      store, host: { listSessions: async () => listed, readSessionLog: async id => S1(id) }, noReview: new NoReviewList(root),
      tokenizer: async () => tokenizer, workspacesOf: w.ofListed, knownWorkspaces: async () => [workspacePath], isEnabled: () => true, sessionStore: '/sessions', log,
    })
    try {
      const ready = await catchup.advance(60_000)
      if (ready.kind !== 'ready') throw new Error(`库没备好：${ready.kind}`)
      return listed.map(e => e.id).filter(id => store.session(ready.gen, id) !== undefined)
    } finally {
      catchup.destroy()
    }
  },
  回看清单: async (w, listed, workspacePath) => {
    const result = await listReviewSessions({ kind: 'workspace', workspacePath }, {
      host: { listSessions: async () => listed, archivedSessionIds: async () => new Set(), readSessionLog: async () => null, sessionTitleOf: async () => undefined },
      noReview: new NoReviewList(root), workspacesOf: w.ofListed,
    })
    expect(result.state).toBe('ok')
    return result.sessions!.map(s => s.sessionId)
  },
}

/** 甲上的工作区开过一场对话，删掉后在原址重建，又开了一场；另有一场只有目录、不在任何账上的。三场目录相同。 */
async function rebuilt(w: World) {
  const old = await w.open(a)
  const oldSession = w.session('s-old', a, { on: old.id })
  await w.ofListed([oldSession])
  w.host.deleteWorkspace(old.id)
  const now = await w.open(a)
  expect(now.key).toBe(`${a}#${now.id.slice(0, 8)}`)
  return { old, now, listed: [oldSession, w.session('s-new', a, { on: now.id }), w.session('s-loose', a)] }
}

describe.each(Object.keys(consumers))('%s：同一个目录里的对话各判各的', name => {
  const sessionsOf = consumers[name]!

  it.each(['原顺序', '倒过来'])('工作区删掉后在原址重建，%s：旧对话不算新项目的，只有目录的归文件夹路径那个项目', async order => {
    const w = world()
    const { old, now, listed } = await rebuilt(w)
    if (order === '倒过来') listed.reverse()
    expect(await sessionsOf(w, listed, now.key)).toEqual(['s-new'])
    expect((await sessionsOf(w, listed, old.key)).sort()).toEqual(['s-loose', 's-old'])
  })

  it('把新工作区的对照换成旧键：旧对话算它的', async () => {
    const w = world()
    const { old, now, listed } = await rebuilt(w)
    await w.rebind(now.id, old.key)
    expect(await sessionsOf(w, listed, old.key)).toEqual(['s-old', 's-new', 's-loose'])
  })

  it('换过主文件夹的工作区被删：它在新文件夹里的旧对话仍算它那份记忆', async () => {
    const w = world()
    const { id, key } = await w.open(a)
    w.host.moveMainDirectory(id, b)
    const listed = [w.session('s-moved', b, { on: id })]
    await w.ofListed(listed)
    w.host.deleteWorkspace(id)
    expect(await sessionsOf(w, listed, key)).toEqual(['s-moved'])
    expect(await sessionsOf(w, listed, b)).toEqual([])
  })

  it('目录已经不存在、对话还挂在工作区上：算原项目', async () => {
    const w = world()
    const { id, key } = await w.open(a)
    expect(await sessionsOf(w, [w.session('s1', join(base, 'gone'), { on: id }), w.session('s2', join(base, 'gone'))], key)).toEqual(['s1'])
  })
})

describe('一批里有一场问不出归哪个项目', () => {
  /** lib 在 a 里面，没注册；从它往上问到 a 时登记表出错。b 上的、挂在账上的都不用问 a。 */
  async function halfKnown() {
    const w = world()
    const { id, key } = await w.open(b)
    const registry = w.host.ctx.get('workspaceRegistry') as { resolveByPath(path: string): Promise<unknown> }
    const resolveByPath = registry.resolveByPath.bind(registry)
    vi.spyOn(registry, 'resolveByPath').mockImplementation(async path => {
      if (path === a) throw new Error('registry\nunavailable')
      return resolveByPath(path)
    })
    return { w, key, listed: [w.session('s-lib', lib), w.session('s-b', b), w.session('s-lib2', lib), w.session('s-on', lib, { on: id })] }
  }

  it.each(Object.keys(consumers))('%s：其余各场照常认，问不出来的不算任何项目的', async name => {
    const { w, key, listed } = await halfKnown()
    expect(await consumers[name]!(w, listed, key)).toEqual(['s-b', 's-on'])
    expect(await consumers[name]!(w, listed, lib)).toEqual([])
  })

  it('问不出来的没有归属，一批只记一条日志', async () => {
    const { w, key, listed } = await halfKnown()
    const warned = vi.spyOn(log, 'warn')
    expect(await w.ofListed(listed)).toEqual([undefined, key, undefined, key])
    expect(warned.mock.calls).toEqual([[expect.stringMatching(/2 场对话.*registry unavailable/)]])
    warned.mockRestore()
  })
})

describe('一批对话共用读盘和解析', () => {
  /** 期间列了几次对照目录：每次都把全部对照文件重读一遍。 */
  async function rereads(run: () => Promise<unknown>): Promise<number> {
    vi.mocked(readdir).mockClear()
    await run()
    return vi.mocked(readdir).mock.calls.filter(([path]) => String(path).endsWith('workspace-bindings')).length
  }

  it('有的在账上、有的凭记录、有的按路径认：对照文件只重读一遍', async () => {
    const w = world()
    const { listed } = await rebuilt(w)
    const more = ['p1', 'p2', 'p3'].map(id => w.session(id, b))
    expect(await rereads(() => w.ofListed([...listed, ...more]))).toBe(1)
  })

  it('按路径认的，同一个目录只解析一次；目录不同的各解析各的', async () => {
    const w = world()
    await w.open(a)
    const looked = vi.spyOn(w.host.ctx.get('workspaceRegistry') as { resolveByPath(path: string): Promise<unknown> }, 'resolveByPath')
    const listSessions = vi.fn(async () => [w.session('s1', lib), w.session('s2', lib), w.session('s3', b), w.session('s4', lib)])
    const table = await sessionTable({ listSessions }, { sessionIds: async () => new Set() }, w.ofListed)
    expect(['s1', 's2', 's3', 's4'].map(id => table.get(id)?.workspacePath)).toEqual([a, a, b, a])
    expect(listSessions).toHaveBeenCalledTimes(1)
    expect(looked.mock.calls.filter(([path]) => path === lib)).toHaveLength(1)
    expect(looked.mock.calls.filter(([path]) => path === b)).toHaveLength(1)
  })

  it('一批子 agent 都跟着父对话，全部记进归属记录；对照文件最多写两次，再来一次不写', async () => {
    const w = world()
    const { id, key } = await w.open(a)
    const parent = w.session('s1', a, { on: id })
    const children = Array.from({ length: 20 }, (_, i) => w.session(`c${i}`, b, { parent: 's1', depth: 1 }))
    let keys: Array<string | undefined> = []
    const writes = await writesDuring(async () => { keys = await w.ofListed([parent, ...children]) })
    expect(new Set(keys)).toEqual(new Set([key]))
    expect(writes.filter(call => call.startsWith('rename')).length).toBeLessThanOrEqual(2)
    expect((await w.recorded(id))!.sort()).toEqual(['s1', ...children.map(c => c.id)].sort())
    expect(await writesDuring(() => w.ofListed([parent, ...children]))).toEqual([])
  })
})

describe('列出来的子 agent', () => {
  it('父对话也列出来了：沿清单里的父对话往上认，不逐个问宿主会话头', async () => {
    const w = world()
    const { id, key } = await w.open(a)
    const listed = [w.session('c2', b, { parent: 'c1', depth: 2 }), w.session('c1', b, { parent: 's1', depth: 1 }), w.session('s1', a, { on: id })]
    const asked = vi.spyOn(w.headers, 'get')
    expect(await w.ofListed(listed)).toEqual([key, key, key])
    expect(asked).not.toHaveBeenCalled()
  })

  it('中间那级不在清单里：问宿主要它的会话头，接着往上', async () => {
    const w = world()
    const { id, key } = await w.open(a)
    w.session('s1', a, { on: id })
    w.headers.set('c1', { id: 'c1', delegationDepth: 1, parentSession: 's1' })
    expect(await w.ofListed([w.session('c2', b, { parent: 'c1', depth: 2 })])).toEqual([key])
  })
})

describe('先后认到同一个工作区', () => {
  it('先凭记录认到、后凭账认到：账上的照常核对主文件夹', async () => {
    const w = world()
    const { id, key } = await w.open(a)
    const recorded = w.session('s-rec', b)
    // 两场都记过了，这一批没有要补记的，只剩主文件夹要核对
    await w.table.update(id, row => row && { ...row, sessions: ['s-rec', 's1'].map(sessionId => ({ sessionId, recordedAt: 1 })) })
    w.host.moveMainDirectory(id, b)
    expect(await w.ofListed([recorded, w.session('s1', b, { on: id })])).toEqual([key, key])
    expect(await w.table.get(id)).toMatchObject({ mainFolder: b, projectKey: a })
  })
})

it('旧宿主、没挂登记表：已有归属记录的凭记录认，其余按路径，什么都不写', async () => {
  const w = world()
  const { now, listed } = await rebuilt(w)
  await w.ofListed(listed)
  for (const shape of ['legacy', 'unmounted'] as const) {
    const reader = world(fakeWorkspaceHost(shape, { idsFrom: 50 }))
    const child = reader.session('c1', b, { parent: 's-new', depth: 1 })
    let keys: Array<string | undefined> = []
    expect(await writesDuring(async () => { keys = await reader.ofListed([...listed, child, reader.session('s-lib', lib)]) })).toEqual([])
    expect(keys).toEqual([a, now.key, a, now.key, lib])
  }
})

it('共用记忆根的另一个实例刚记下一场对话的归属：这边的梦境未回看计数里没有它', async () => {
  const review = await newWorld()
  try {
    const here = world(fakeWorkspaceHost('0.4.0'))
    const there = world(fakeWorkspaceHost('0.4.0', { idsFrom: 50 }))
    const scope = { kind: 'workspace', workspacePath: a } as const
    await review.dreams.setEnabled(scope, true)
    await review.dreams.setSessionReview(scope, true)
    const s1 = here.session('s1', a)
    review.entries = [s1]
    const count = async () => countUnreviewed(scope, await review.dreams.read(), { ...reviewDeps(review), workspacesOf: here.ofListed })
    // 对照：没有记录时按路径认，算这个文件夹的项目
    expect(await count()).toBe(2)
    const { id } = await there.open(b)
    await there.ofListed([there.session('s1', a, { on: id })])
    expect(await count()).toBe(0)
  } finally {
    await dropWorld(review)
  }
})
