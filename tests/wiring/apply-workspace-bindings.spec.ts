import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE, workspaceMapViewSchema } from '../../src/gui/contract.ts'
import { apply, Config } from '../../src/index.ts'
import { fakeExec } from '../helpers/exec.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { hostSession } from '../helpers/host-session.ts'
import { makeTmpRoot, mockCtx, registerPluginCleanup, seedProjectMemory, sidecarAt, startupViewsWritten, workspaceMapWritten } from '../helpers/plugin-host.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../helpers/workspace-host.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))

// 启动时给宿主登记的工作区建对照：登记表可能晚于插件挂上，也可能一直没有。

registerPluginCleanup()

/** 装好插件；宿主的登记表先不挂，mount 时才像 cordis 那样回调。 */
async function pluginOn(host: FakeWorkspaceHost) {
  const memoryRoot = join(await makeTmpRoot(), 'memories')
  const base = mockCtx({ commands: { register: () => () => {} } })
  const tools = new Map<string, { execute(args: unknown, exec: unknown): Promise<unknown> }>()
  let isMounted = false
  const waiting: Array<() => unknown> = []
  const ctx = {
    ...base, logger: { info() {}, warn() {}, error() {} },
    tools: { register: (def: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) => { tools.set(def.name, def); return () => {} } },
    get: (name: string) => (name === 'workspaceRegistry' ? (isMounted ? host.ctx.get(name) : undefined) : base.get(name)),
    inject: (deps: string[], callback: (child: Record<string, unknown>) => unknown) => {
      if (deps.includes('workspaceRegistry')) waiting.push(() => callback({}))
      else base.inject(deps, callback)
      return () => {}
    },
  }
  await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
  return { ctx, tools, memoryRoot, mount: () => { isMounted = true; for (const callback of waiting.splice(0)) callback() } }
}

it('登记表挂上之后，不等有对话就给每个工作区建好对照', async () => {
  const host = fakeWorkspaceHost('0.4.0')
  const ids = [host.createWorkspace('/work/a'), host.createWorkspace('/work/b')]
  const { memoryRoot, mount } = await pluginOn(host)
  mount()
  const { workspaceBindings } = sidecarAt(memoryRoot)
  await vi.waitFor(async () => { expect(await workspaceBindings.list()).toHaveLength(2) })
  expect((await Promise.all(ids.map(id => workspaceBindings.get(id)))).map(row => row?.projectKey)).toEqual(['/work/a', '/work/b'])
})

it('没有计时服务的入口：启动时先写好登记清单再建对照，卸载等在途的清单写完才返回', async () => {
  const host = fakeWorkspaceHost('0.4.0')
  const id = host.createWorkspace('/work/a')
  const { ctx, memoryRoot, mount } = await pluginOn(host)
  const registries = join(memoryRoot, '.state', 'registries')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => {
    fsTrace.hold = call => {
      if (!call.startsWith(`writeFile(${registries}`)) return undefined
      resolve()
      return gate
    }
  })
  mount()
  await started
  expect(await sidecarAt(memoryRoot).workspaceBindings.list()).toEqual([])
  let isDisposed = false
  const disposing = ctx.dispose().then(() => { isDisposed = true })
  for (let i = 0; i < 100; i++) await new Promise<void>(resolve => { setImmediate(resolve) })
  expect(isDisposed).toBe(false)
  release()
  await disposing
  const [name] = await readdir(registries)
  expect(JSON.parse(await readFile(join(registries, name!), 'utf8'))).toMatchObject({ workspaces: [{ id }] })
  // 清单写完，这次启动的对照接着建好，写入收尾后再清临时目录
  await vi.waitFor(async () => { expect(await sidecarAt(memoryRoot).workspaceBindings.get(id)).toMatchObject({ projectKey: '/work/a' }) })
})

it('宿主一直没有登记表：加载时不碰记忆根，第一个对话照常写出视图，第一轮按目录认项目，不建对照', async () => {
  const { ctx, memoryRoot } = await pluginOn(fakeWorkspaceHost('unmounted'))
  await expect(readdir(memoryRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  const created = ctx.listeners.get('session/created')!
  await startupViewsWritten(memoryRoot, () => created({ header: { id: 'sess-first' } }))
  const cwd = join(await realpath(await makeTmpRoot()), 'project')
  await mkdir(cwd)
  const session = hostSession('sess-project', { cwd })
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
  await workspaceMapWritten(cwd, () => ctx.listeners.get('agent/pre-step')!(
    { agent: { session }, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }),
  ))
  const map = workspaceMapViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE), 'utf8')))
  expect(map.cwds).toEqual({ [cwd]: cwd })
  expect(await readdir(join(memoryRoot, '.state'))).not.toContain('workspace-bindings')
})

it('工作区换过主文件夹：体检按它现在的主文件夹读项目的指令文件', async () => {
  const dir = await realpath(await makeTmpRoot())
  const [before, now] = [join(dir, 'before'), join(dir, 'now')]
  for (const [folder, rule] of [[before, '原来的文件夹里的规则'], [now, '现在的文件夹里的规则']] as const) {
    await mkdir(folder)
    await writeFile(join(folder, 'AGENTS.md'), rule)
  }
  const host = fakeWorkspaceHost('0.4.0')
  const id = host.createWorkspace(before)
  const { ctx, tools, memoryRoot, mount } = await pluginOn(host)
  mount()
  await vi.waitFor(async () => { expect(await sidecarAt(memoryRoot).workspaceBindings.get(id)).toMatchObject({ projectKey: before }) })
  host.moveMainDirectory(id, now)
  await seedProjectMemory(memoryRoot, before)
  await tools.get('memory_scan')!.execute({ scope: before, layers: 'semantic' }, fakeExec({
    agent: { session: { header: { id: 'sess-1', cwd: now }, seq: 0, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
  }))
  const sent = JSON.stringify(ctx.llmRequests)
  expect(sent).toContain('现在的文件夹里的规则')
  expect(sent).not.toContain('原来的文件夹里的规则')
})
