import { expect, onTestFinished } from 'vitest'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AdviceIgnoreStore } from '../../../../src/governance/advice-ignores.ts'
import { collectGlobalViews } from '../../../../src/gui/view-writer.ts'
import { apply, Config } from '../../../../src/index.ts'
import { scopeCacheKey, type Scope } from '../../../../src/scope.ts'
import { checkupEnv, stubModel } from '../../../helpers/checkup-env.ts'
import { fakeExec } from '../../../helpers/exec.ts'
import { NOW, env, registry, root } from '../../../helpers/gui-command-env.ts'
import { hostSession } from '../../../helpers/host-session.ts'
import { linkProjectOutside } from '../../../helpers/linked-project.ts'
import { makeTmpRoot, mockCtx, sidecarAt } from '../../../helpers/plugin-host.ts'
import { createPluginEnv } from '../../../helpers/plugin-env.ts'
import { breakDirectory } from '../../../helpers/read-faults.ts'
import { record } from '../../../helpers/record.ts'
import type { UnreadableEntry } from './entry.ts'

// 清不在了的项目的东西、认当前项目：记忆根没看全、宿主的登记表问不出来时，不能当成项目不在、没注册。

const projectOf = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })
const expectLogged = (logged: readonly string[], text: string) => { expect(logged).toContainEqual(expect.stringContaining(text)) }

/** 项目文件夹已经删掉，记忆目录是自己起名的链接。三样都按它的路径存了一条。 */
async function viewed() {
  const outside = await mkdtemp(join(tmpdir(), 'pm-projects-'))
  onTestFinished(() => rm(outside, { recursive: true, force: true }))
  await mkdir(join(outside, 'projects'))
  const project = join(outside, 'projects', 'gone')
  const e = env()
  const ignores = new AdviceIgnoreStore(e.sidecar.adviceIgnores)
  await e.store.create(record({ id: 'mem_p', scope: 'workspace', workspacePath: project }))
  await ignores.ignore('unclear', [(await e.store.get('mem_p', projectOf(project)))!], NOW - 1)
  await e.checkups.recordOrganized(projectOf(project), NOW - 1)
  await e.autoCheckups.set(projectOf(project), 7)
  const link = await linkProjectOutside(root, join(outside, 'volume'), project, 'my-project')
  const collect = () => collectGlobalViews({
    store: e.store, decisions: e.decisions, snapshots: e.snapshots, cache: e.cache, checkups: e.checkups, autoCheckups: e.autoCheckups, ignores, registry,
    memoryRoot: root, now: () => NOW,
  })
  const left = async () => ({
    checkups: (await e.checkups.list()).length, autoCheckups: (await e.autoCheckups.read()).size, ignores: (await ignores.list()).length,
  })
  return { e, link, collect, left }
}

export const PROJECT_ENTRIES: UnreadableEntry[] = [
  {
    entry: '生成视图时清掉不在了的项目的体检记录、自动体检设置和建议忽略', fault: '项目的记忆目录是自己起名的链接，断了',
    async run(logged) {
      const { e, link, collect, left } = await viewed()
      const fault = await breakDirectory(link)
      await collect()
      return {
        isHit: (await e.store.census())!.unverified.length === 1,
        expectKept: async () => { expect(await left()).toEqual({ checkups: 1, autoCheckups: 1, ignores: 1 }) },
        expectReported: () => {
          expectLogged(logged(), '清单里没有的 1 个项目的体检记录、自动体检设置先留着')
          expectLogged(logged(), '1 条对不上记忆的建议忽略先留着')
        },
        after: { redone: async () => {
          await fault.restore()
          await rm(link)
          await collect()
          expect(await left()).toEqual({ checkups: 0, autoCheckups: 0, ignores: 0 })
        } },
      }
    },
  },
  {
    entry: '全库体检清掉不在了的项目的体检视图和查过的结论', fault: '项目的记忆目录是自己起名的链接，断了',
    async run() {
      const e = await checkupEnv()
      onTestFinished(() => e.close())
      await mkdir(join(e.root, 'projects'))
      const project = join(e.root, 'projects', 'gone')
      await e.store.put(record({ id: 'mem_p', scope: 'workspace', workspacePath: project }))
      const link = await linkProjectOutside(e.memoryRoot, join(e.root, 'volume'), project, 'my-project')
      const rescan = async () => {
        e.clock.now += 1000
        await e.scan({ llm: stubModel(), target: { kind: 'checkup' } })
      }
      await rescan()
      const left = async () => ({ rows: e.db.readRound(project)?.rows.length ?? 0, hasView: await e.views.get(scopeCacheKey(projectOf(project))) !== undefined })
      const fault = await breakDirectory(link)
      await rescan()
      return {
        isHit: (await e.store.census())!.unverified.length === 1,
        expectKept: async () => { expect(await left()).toEqual({ rows: 1, hasView: true }) },
        expectReported: () => expectLogged(e.logs, '清单里没有的 1 个项目的体检视图和查过的结论先留着'),
        after: { redone: async () => {
          await fault.restore()
          await rm(link)
          await rescan()
          expect(await left()).toEqual({ rows: 0, hasView: false })
        } },
      }
    },
  },
  {
    entry: 'memory_save 存进当前项目', fault: '从子目录开的会话，往上问到项目根时宿主的登记表出错',
    async run() {
      const project = await realpath(await makeTmpRoot())
      const cwd = join(project, 'packages', 'app')
      await mkdir(cwd, { recursive: true })
      const memoryRoot = await makeTmpRoot()
      const logs: string[] = []
      let failures = 0
      let isFailing = true
      const resolveByPath = async (path: string) => {
        if (path !== project) return undefined
        if (!isFailing) return { path }
        failures++
        throw new Error('registry unavailable')
      }
      const base = mockCtx()
      const tools = new Map<string, { execute(args: unknown, exec: unknown): Promise<unknown> }>()
      await apply({
        ...base,
        tools: { register: (def: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) => { tools.set(def.name, def); return () => {} } },
        get: (name: string) => (name === 'workspaceRegistry' ? { list: () => [], resolveByPath } : base.get(name)),
        logger: { info() {}, warn: (...args: unknown[]) => { logs.push(args.map(String).join(' ')) }, error() {} },
      } as never, new Config({ memoryRoot } as never))
      const exec = fakeExec({ agent: { session: hostSession('sess-1', { cwd }), options: {} } as unknown as ToolRunContext['agent'] })
      const save = () => tools.get('memory_save')!.execute({
        action: 'create', name: '包管理', summary: '用 pnpm', content: '这个项目用 pnpm', type: 'knowledge', scope: 'workspace', sourceMode: 'environment-observed', tags: [],
      }, exec)
      const outcome = await save().then(() => 'resolved', (err: unknown) => String(err))
      const sidecar = sidecarAt(memoryRoot)
      const { store } = createPluginEnv(sidecar, { root: memoryRoot, stats: sidecar.recallStats })
      const projects = async () => (await store.listWorkspaceDirs()).entries.map(x => x.workspacePath)
      return {
        isHit: failures > 0,
        expectKept: async () => { expect(await projects()).toEqual([]) },
        expectReported: () => {
          expect(outcome).toBe('Error: registry unavailable')
          expectLogged(logs, '没认出对话归哪个项目')
        },
        after: { redone: async () => {
          isFailing = false
          expect(await save()).toMatchObject({ kind: 'saved' })
          expect(await projects()).toEqual([project])
        } },
      }
    },
  },
]
