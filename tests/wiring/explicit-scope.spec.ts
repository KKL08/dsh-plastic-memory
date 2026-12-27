import { chmod, mkdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import { apply, Config } from '../../src/index.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { workspaceDirName } from '../../src/storage/paths.ts'
import type { HealthToolResult } from '../../src/tools/health.ts'
import type { ScanToolResult } from '../../src/tools/scan.ts'
import { fakeExec } from '../helpers/exec.ts'
import { makeTmpRoot, mockCtx, registerPluginCleanup, seedProjectMemory, sidecarAt } from '../helpers/plugin-host.ts'
import { record } from '../helpers/record.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost, type WorkspaceHostShape } from '../helpers/workspace-host.ts'

// memory_health、memory_scan 里显式指定项目：整个插件接在假宿主上，模型在一场挂在工作区上的对话里调这两个工具。

registerPluginCleanup()

type Tool = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }

/** 装好插件、登记表已挂上；真实的文件夹 a、b、a/sub。 */
async function world(shape: WorkspaceHostShape = '0.4.0') {
  const dir = await realpath(await makeTmpRoot())
  const [a, b, memoryRoot] = [join(dir, 'a'), join(dir, 'b'), join(dir, 'memories')]
  await mkdir(join(a, 'sub'), { recursive: true })
  const host: FakeWorkspaceHost = fakeWorkspaceHost(shape)
  const tools = new Map<string, Tool>()
  const base = mockCtx()
  await apply({
    ...base, logger: { info() {}, warn() {}, error() {} },
    tools: { register: (def: Tool) => { tools.set(def.name, def); return () => {} } },
    get: (name: string) => (name === 'workspaceRegistry' ? host.ctx.get(name) : base.get(name)),
  } as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
  const { workspaceBindings } = sidecarAt(memoryRoot)
  return {
    host, dir, a, b, memoryRoot, workspaceBindings,
    /** 建一场挂在这个工作区上的对话（不给就不挂），返回模型在里面调两个工具的入口。scan、checkup 只跑规则检查。 */
    session(id: string, cwd: string, workspaceId?: string) {
      host.createSession(id)
      if (workspaceId !== undefined) host.attachSession(workspaceId, id)
      const session = { header: { id, cwd }, seq: 0 }
      const call = (name: string, args: object) => tools.get(name)!.execute(args, fakeExec({ agent: { session, options: {} } as unknown as ToolRunContext['agent'] }))
      const checkedBy = (result: HealthToolResult | ScanToolResult) => (result.kind === 'single' ? result.workspacePath ?? 'global' : result.kind)
      const calls = {
        health: (scope?: string) => call('memory_health', scope === undefined ? {} : { scope }) as Promise<HealthToolResult>,
        scan: (scope?: string) => call('memory_scan', { ...(scope === undefined ? {} : { scope }), layers: 'rule' }) as Promise<ScanToolResult>,
        checkup: (scopes: string[]) => call('memory_scan', { scopes, layers: 'rule' }) as Promise<ScanToolResult>,
      }
      return {
        ...calls,
        /** 这样填时两个工具各查的是哪个项目。 */
        checked: async (scope?: string) => [checkedBy(await calls.health(scope)), checkedBy(await calls.scan(scope))],
        /** 勾选这几个范围时，体检报告里列出的项目。 */
        checkedProjects: async (scopes: string[]) => {
          const result = await calls.checkup(scopes)
          return result.kind === 'checkup' ? result.rows.filter(row => row.layer === 'workspace').map(row => row.workspacePath) : result
        },
      }
    },
  }
}

/** 工作区从 a 换到 b、文件夹跟着搬走，项目键还是 a；另有一场对话开在新文件夹里。 */
async function moved() {
  const w = await world()
  const id = w.host.createWorkspace(w.a)
  await seedProjectMemory(w.memoryRoot, w.a)
  await w.session('before', w.a, id).health()
  await vi.waitFor(async () => { expect(await w.workspaceBindings.get(id)).toMatchObject({ projectKey: w.a }) })
  await rename(w.a, w.b)
  w.host.moveMainDirectory(id, w.b)
  return { ...w, id, chat: w.session('after', w.b, id) }
}

describe('换过主文件夹', () => {
  it('不填、填项目键、填当前目录或它的子目录，查到的都是当前项目', async () => {
    const { a, b, chat } = await moved()
    for (const scope of [undefined, a, b, join(b, 'sub')]) expect(await chat.checked(scope)).toEqual([a, a])
    for (const scope of [a, b, join(b, 'sub')]) expect(await chat.checkedProjects([scope])).toEqual([a])
  })

  it('勾选的几个范围里，项目键和它的文件夹同时出现：这个项目只查一次', async () => {
    const { a, b, chat } = await moved()
    expect(await chat.checkedProjects([b, a])).toEqual([a])
  })
})

describe('当前目录正好是另一个项目的键', () => {
  /** 甲当过工作区一的主文件夹，它搬去了乙；之后在甲上建的工作区二用另起的键。对话开在工作区二里。 */
  async function reused() {
    const w = await moved()
    await mkdir(join(w.a, 'sub'), { recursive: true })
    const second = w.host.createWorkspace(w.a)
    const chat = w.session('second', w.a, second)
    await chat.health()
    const key = (await w.workspaceBindings.get(second))!.projectKey
    expect(key).toBe(`${w.a}#${second.slice(0, 8)}`)
    return { ...w, chat, key }
  }

  it('填目录查到那另一个项目，不填、填当前项目的键查到当前项目', async () => {
    const { a, chat, key } = await reused()
    expect(await chat.checked(a)).toEqual([a, a])
    for (const scope of [undefined, key]) expect(await chat.checked(scope)).toEqual([key, key])
  })

  it('子目录不是谁的键：查到这个文件夹上现在的项目，用它另起的键', async () => {
    const { a, chat, key } = await reused()
    expect(await chat.checked(join(a, 'sub'))).toEqual([key, key])
    expect(await chat.checkedProjects([a, join(a, 'sub')])).toEqual([a, key])
  })

  it('那另一个项目的记忆都删掉了、目录还在：仍当它的键，不改查当前项目', async () => {
    const { a, memoryRoot, chat } = await reused()
    await rm(join(memoryRoot, workspaceDirName(a), 'seed.md'))
    expect(await chat.checked(a)).toEqual(['error', 'error'])
    expect(await chat.checkedProjects([a])).toEqual([a])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('那另一个项目的记忆目录这次列不出：同样仍当它的键', async () => {
    const { a, memoryRoot, chat } = await reused()
    const folder = join(memoryRoot, workspaceDirName(a))
    await chmod(folder, 0o300)
    try {
      expect(await chat.checked(a)).toEqual(['error', a])
    } finally {
      await chmod(folder, 0o700)
    }
  })
})

describe('当前目录正好是另一个工作区在用的键，那个项目还没存过记忆', () => {
  /** 工作区一在甲建好对照就搬去了乙，一条记忆都没存；工作区二建在甲上，用另起的键，存了记忆。 */
  async function unsaved() {
    const w = await world()
    const first = w.host.createWorkspace(w.a)
    await w.session('first', w.a, first).health()
    await mkdir(w.b)
    w.host.moveMainDirectory(first, w.b)
    const second = w.host.createWorkspace(w.a)
    const chat = w.session('second', w.a, second)
    await chat.health()
    expect(await w.workspaceBindings.get(first)).toMatchObject({ projectKey: w.a })
    const key = (await w.workspaceBindings.get(second))!.projectKey
    expect(key).toBe(`${w.a}#${second.slice(0, 8)}`)
    // 另起的键不是真实路径，目录和标记建对照时就有了，只放一条记忆
    const own = record({ id: 'mem_second', scope: 'workspace', workspacePath: key })
    await writeFile(join(w.memoryRoot, workspaceDirName(key), 'own.md'), encodeRecord(own, {}))
    return { ...w, first, chat, key }
  }

  it('填这个键：报认不出，不改查占着这个目录的项目；不填仍查当前项目', async () => {
    const { a, dir, chat, key, session } = await unsaved()
    expect(await chat.checked()).toEqual([key, key])
    const message = expect.stringContaining(`无法识别的 workspace：${a}。`)
    for (const caller of [chat, session('elsewhere', dir)]) {
      expect(await caller.health(a)).toEqual({ kind: 'error', message })
      expect(await caller.scan(a)).toEqual({ kind: 'error', message })
      expect(await caller.checkup([a, key])).toEqual({ kind: 'error', message })
    }
  })

  it('在用着这个键的工作区里填它：查到的就是当前项目', async () => {
    const { a, b, first, session } = await unsaved()
    expect(await session('moved', b, first).checked(a)).toEqual([a, a])
  })

  it('用这个键的工作区删掉了：它不再是谁的键，填它查到这个目录上现在的项目', async () => {
    const { a, host, first, chat, key } = await unsaved()
    host.deleteWorkspace(first)
    expect(await chat.checked(a)).toEqual([key, key])
  })
})

describe('文件夹上没有工作区', () => {
  it('查到文件夹自己的项目；经软链接填的也认得', async () => {
    const { dir, a, memoryRoot, session } = await world()
    await seedProjectMemory(memoryRoot, a)
    await symlink(a, join(dir, 'link'))
    const chat = session('elsewhere', dir)
    for (const scope of [a, `${a}/`, join(dir, 'link')]) expect(await chat.checked(scope)).toEqual([a, a])
  })

  it('不存在的文件夹、记忆目录名、相对路径：都报认不出，不去别处找', async () => {
    const { dir, memoryRoot, host, session } = await world()
    // 相对路径不能按插件进程的目录解析：那里正好是个有记忆的项目
    const here = await realpath(process.cwd())
    host.createWorkspace(here)
    await seedProjectMemory(memoryRoot, here)
    const chat = session('elsewhere', dir)
    for (const scope of [join(dir, 'missing'), workspaceDirName(here), 'src']) {
      const message = expect.stringContaining(`无法识别的 workspace：${scope}。`)
      expect(await chat.health(scope)).toEqual({ kind: 'error', message })
      expect(await chat.scan(scope)).toEqual({ kind: 'error', message })
      expect(await chat.checkup([scope])).toEqual({ kind: 'error', message })
    }
  })
})

it.each(['legacy', 'unmounted'] as const)('宿主不建对照（%s）：只认项目键，文件夹不往上找', async (shape) => {
  const { a, memoryRoot, host, session } = await world(shape)
  if (shape === 'legacy') host.createWorkspace(a)
  await seedProjectMemory(memoryRoot, a)
  const chat = session('sess', a)
  for (const scope of [undefined, a]) expect(await chat.checked(scope)).toEqual([a, a])
  const sub = join(a, 'sub')
  expect(await chat.checked(sub)).toEqual(['error', 'error'])
  expect(await chat.checkedProjects([sub])).toMatchObject({ kind: 'error', message: expect.stringContaining(`无法识别的 workspace：${sub}。`) })
})
