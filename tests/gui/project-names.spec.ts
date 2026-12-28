import { mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GUI_PROJECTS_VIEW_FILE, GUI_VIEW_DIR, projectsViewSchema, type ProjectName } from '../../src/gui/contract.ts'
import { projectNames } from '../../src/gui/project-names.ts'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { env, ok, root, type EnvOpts } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../helpers/workspace-host.ts'

// 界面上一个项目叫什么：谁在用、同名时靠哪级上级目录区分。工作区登记用假宿主，对照、记忆文件和视图都是真的。

beforeEach(() => { vi.stubEnv('DSH_HOME', join(tmpdir(), 'pm-project-names-dsh')) })
afterEach(() => { vi.unstubAllEnvs() })

function world({ host = fakeWorkspaceHost('0.4.0'), ...opts }: Omit<EnvOpts, 'workspaceHost'> & { host?: FakeWorkspaceHost } = {}) {
  const e = env({ ...opts, workspaceHost: host })
  return {
    ...e, host,
    /** 新建工作区并建好对照，返回它的 id 和项目键。 */
    async open(folder: string, title?: string) {
      const id = host.createWorkspace(folder, title)
      return { id, key: (await e.bindings!.keyOf(createDshWorkspaces(host.ctx).list()!.find(w => w.id === id)!))! }
    },
    remember: (projectKey: string, partial: Partial<MemoryRecord> = {}) => e.store.create(record({ scope: 'workspace', workspacePath: projectKey, ...partial })),
    /** 重写视图，读出各项目的名字。 */
    async names(): Promise<Record<string, Omit<ProjectName, 'projectKey'>>> {
      ok(await e.run({ cmd: 'refresh-views' }))
      const { projects } = projectsViewSchema.parse(JSON.parse(await readFile(join(root, GUI_VIEW_DIR, GUI_PROJECTS_VIEW_FILE), 'utf8')))
      return Object.fromEntries(projects.map(({ projectKey, ...rest }) => [projectKey, rest]))
    },
  }
}

describe('项目的名字', () => {
  it('一个工作区在用：用它的标题；标题是空的用主文件夹名', async () => {
    const w = world()
    await w.open('/work/pay-service', '支付服务')
    await w.open('/work/notes', '  ')
    expect(await w.names()).toEqual({
      '/work/pay-service': { name: '支付服务', folder: '/work/pay-service' },
      '/work/notes': { name: 'notes', folder: '/work/notes' },
    })
  })

  it('工作区换过主文件夹：没有标题时用现在的文件夹名', async () => {
    const w = world()
    const { id, key } = await w.open('/work/before', ' ')
    w.host.moveMainDirectory(id, '/work/after')
    expect((await w.names())[key]).toEqual({ name: 'after', folder: '/work/after' })
  })

  it('没有工作区在用：文件夹名，标成未关联，带以前的文件夹和最近更新的时间；工作区删掉后不留它的标题', async () => {
    const w = world()
    const { id } = await w.open('/work/blog', '我的博客')
    await w.remember('/work/blog', { updatedAt: 20 })
    await w.remember('/work/blog', { id: 'mem_later', updatedAt: 30 })
    w.host.deleteWorkspace(id)
    expect(await w.names()).toEqual({ '/work/blog': { name: 'blog', folder: '/work/blog', isUnlinked: true, updatedAt: 30 } })
  })

  it('几个工作区共用：文件夹名，带各自的标题，按宿主列工作区的顺序', async () => {
    const w = world()
    const { id, key } = await w.open('/work/site', '官网')
    const other = w.host.createWorkspace('/work/event', '活动页')
    await w.sidecar.workspaceBindings.update(other, () => ({ id: other, projectKey: key, mainFolder: '/work/event', usage: [], sessions: [], updatedAt: 1 }))
    expect(id).not.toBe(other)
    expect(await w.names()).toEqual({ '/work/site': { name: 'site', folder: '/work/site', sharedBy: ['活动页', '官网'] } })
  })

  it('另起的键：在用时是工作区的标题，没人用时是文件夹名，都没有 # 后缀；同一个文件夹的几份不加上级目录', async () => {
    const w = world()
    const first = await w.open('/work/app', '应用')
    await w.remember('/work/app', { updatedAt: 10 })
    w.host.deleteWorkspace(first.id)
    const second = await w.open('/work/app', '应用')
    await w.remember(second.key, { updatedAt: 20 })
    expect(second.key).toMatch(/#[0-9a-f]{8}$/)
    expect(await w.names()).toEqual({
      '/work/app': { name: 'app', folder: '/work/app', isUnlinked: true, updatedAt: 10 },
      [second.key]: { name: '应用', folder: '/work/app' },
    })
    w.host.deleteWorkspace(second.id)
    expect((await w.names())[second.key]).toEqual({ name: 'app', folder: '/work/app', isUnlinked: true, updatedAt: 20 })
  })

  it('真有一个文件夹叫这样的名字：原样写', async () => {
    const w = world()
    const folder = join(root, 'real', 'app#0c1d2e3f')
    await mkdir(folder, { recursive: true })
    await w.remember(folder)
    expect((await w.names())[folder]).toMatchObject({ name: 'app#0c1d2e3f', folder })
  })
})

describe('名字相同时的上级目录', () => {
  const hints = async (w: ReturnType<typeof world>) => Object.fromEntries(Object.entries(await w.names()).map(([key, { hint }]) => [key, hint]))

  it('几个都带，取能区分的最短一段；没有工作区在用的也算；不同名的不带', async () => {
    const w = world()
    await w.open('/work/company/api')
    await w.open('/work/blog/server', 'api')
    await w.remember('/legacy/api')
    await w.open('/work/notes')
    expect(await hints(w)).toEqual({ '/work/company/api': 'company', '/work/blog/server': 'blog', '/legacy/api': 'legacy', '/work/notes': undefined })
  })

  it('上一级也相同：再往上取一级', async () => {
    const w = world()
    await w.open('/work/a/server/api')
    await w.open('/work/b/server/api')
    expect(await hints(w)).toEqual({ '/work/a/server/api': 'a/server', '/work/b/server/api': 'b/server' })
  })

  it('在同一个上级目录里：用文件夹自己的名字', async () => {
    const w = world()
    await w.open('/work/one', '服务')
    await w.open('/work/two', '服务')
    expect(await hints(w)).toEqual({ '/work/one': 'one', '/work/two': 'two' })
  })

  it('家目录那一级写成 ~，不带出用户名；别人的家目录照写', async () => {
    const w = world({ homeDir: '/home/zhangsan' })
    await w.open('/home/zhangsan/app')
    await w.open('/home/zhangsan/work/app')
    await w.open('/home/zhangsan-old/app')
    expect(await hints(w)).toEqual({ '/home/zhangsan/app': '~', '/home/zhangsan/work/app': 'work', '/home/zhangsan-old/app': 'zhangsan-old' })
  })

  it('要写到家目录才区分得开的，和家目录本身就是项目的，也写 ~', async () => {
    const w = world({ homeDir: '/home/zhangsan' })
    await w.open('/home/zhangsan/work/app')
    await w.open('/srv/work/app')
    await w.open('/home/zhangsan', '主目录')
    await w.open('/home/lisi', '主目录')
    expect(await hints(w)).toEqual({ '/home/zhangsan/work/app': '~/work', '/srv/work/app': 'srv/work', '/home/zhangsan': '~', '/home/lisi': 'home' })
  })

  it('Windows 的路径一样', async () => {
    const open = (folder: string) => ({ workspaceId: folder, title: '应用', isBound: true as const, folder, projectKey: folder, usedProjectKeys: [folder], isSwitchOffered: false })
    const names = await projectNames([String.raw`C:\Users\zhangsan\app`, String.raw`C:\work\app`].map(open), new Map(), String.raw`C:\Users\zhangsan`)
    expect(names.map(({ hint }) => hint)).toEqual(['~', 'work'])
  })

  it('换走之后留下的空项目不算同名', async () => {
    const w = world()
    await w.open('/work/api')
    await w.store.ensureWorkspaceDir('/old/api')
    expect((await hints(w))['/work/api']).toBeUndefined()
  })
})

describe('问不到工作区', () => {
  it('宿主不按工作区分记忆：名字是文件夹名，不标未关联、不加上级目录；别的宿主留下的另起键没有后缀', async () => {
    const w = world({ host: fakeWorkspaceHost('legacy') })
    w.host.createWorkspace('/work/pay-service', '支付服务')
    for (const key of ['/work/pay-service', '/work/app#0c1d2e3f', '/other/app']) await w.remember(key)
    expect(await w.names()).toEqual({
      '/work/pay-service': { name: 'pay-service', folder: '/work/pay-service' },
      '/work/app#0c1d2e3f': { name: 'app', folder: '/work/app' },
      '/other/app': { name: 'app', folder: '/other/app' },
    })
  })

  it('列工作区时出错：退回文件夹名，记日志', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    let isBroken = false
    const get = (name: string) => {
      if (isBroken) throw new Error('登记表没打开')
      return host.ctx.get(name)
    }
    const warnings: string[] = []
    const w = world({ host: { ...host, ctx: { get } }, log: { info() {}, warn: (message: string) => { warnings.push(message) }, error() {} } })
    await w.open('/work/pay-service', '支付服务')
    await w.remember('/work/pay-service')
    expect((await w.names())['/work/pay-service']!.name).toBe('支付服务')
    isBroken = true
    expect(await w.names()).toEqual({ '/work/pay-service': { name: 'pay-service', folder: '/work/pay-service' } })
    expect(warnings).toEqual([expect.stringContaining('工作区')])
  })
})

it('视图内容没变就不重写', async () => {
  const w = world()
  await w.open('/work/app')
  await w.names()
  const read = () => readFile(join(root, GUI_VIEW_DIR, GUI_PROJECTS_VIEW_FILE), 'utf8')
  const before = await read()
  w.clock.now += 60_000
  ok(await w.run({ cmd: 'refresh-views' }))
  expect(await read()).toBe(before)
})
