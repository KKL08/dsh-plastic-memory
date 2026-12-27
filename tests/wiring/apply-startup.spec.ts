import { mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { apply, Config } from '../../src/index.ts'
import { HISTORY_STEP } from '../../src/commit-change.ts'
import * as opSteps from '../../src/governance/op-steps.ts'
import { GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE, workspaceMapViewSchema } from '../../src/gui/contract.ts'
import { MemoryStore } from '../../src/store.ts'
import { hostSession } from '../helpers/host-session.ts'
import { makeTmpRoot, mockCtx, registerPluginCleanup, startupViewsWritten } from '../helpers/plugin-host.ts'

// 启动时的先后：宿主不等 apply 返回的 promise，也不在 apply 里就给可选的服务。

registerPluginCleanup()

/** 写到一半退出之后要补做的步骤，一种一个处理器。 */
const STEP_KINDS = [HISTORY_STEP, ...Object.entries(opSteps).filter(([name]) => name.endsWith('_STEP')).map(([, kind]) => kind as string)]

const services = () => ({
  commands: { register: () => () => {} },
  timer: { timeout: () => () => {}, interval: () => () => {} },
})

it('apply 同步跑完：调用返回时工具、事件监听都已注册，补做步骤的处理器十二种都已登记', async () => {
  const ctx = { ...mockCtx(services()), logger: { info() {}, warn() {}, error() {} } }
  const config = new Config({ memoryRoot: await makeTmpRoot() } as never)
  const registerSteps = vi.spyOn(MemoryStore.prototype, 'registerSteps')
  const applied = apply(ctx as never, config)
  // 到这里没有 await 过：插件还没有机会写任何东西
  expect(ctx.registered).toEqual(['memory_save', 'memory_search', 'memory_forget', 'memory_source', 'memory_confirm', 'memory_load_tools'])
  expect([...ctx.listeners.keys()]).toEqual(expect.arrayContaining([
    'agent/disposed', 'agent/status', 'loader/volatile-update', 'session/created', 'session/event', 'agent/pre-step', 'agent/request-error', 'agent/request-finish',
  ]))
  const store = registerSteps.mock.contexts[0] as MemoryStore
  registerSteps.mockRestore()
  expect(STEP_KINDS).toHaveLength(12)
  expect(STEP_KINDS.filter(kind => !store.hasStep(kind))).toEqual([])
  await applied
})

it('可选的宿主服务晚于 apply 才给：先走过一轮的会话补记归属，之后开的会话触发第一遍视图', async () => {
  const memoryRoot = await makeTmpRoot()
  const base = mockCtx(services())
  const workspaceRegistry = { resolveByPath: async (path: string) => ({ path }) }
  const requested: string[][] = []
  const deliver: Array<() => void> = []
  const ctx = {
    ...base, get: (name: string) => (name === 'workspaceRegistry' ? workspaceRegistry : base.get(name)),
    logger: { info() {}, warn() {}, error() {} },
    inject: (deps: string[], callback: (child: Record<string, unknown>) => unknown) => {
      requested.push(deps)
      deliver.push(() => { base.inject(deps, callback) })
      return () => {}
    },
  }
  await apply(ctx as never, new Config({ memoryRoot } as never))
  expect(requested).toEqual([['connection', 'webServer', 'typert'], ['commands'], ['timer'], ['std:timer'], ['workspaceRegistry']])

  const cwd = join(await makeTmpRoot(), 'early')
  await mkdir(cwd)
  const created = ctx.listeners.get('session/created')!
  // 视图写入器还没有：第一轮开头认出的归属先留着，再给服务
  const session = hostSession('sess-early', { cwd })
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
  created(session)
  await ctx.listeners.get('agent/pre-step')!({ agent: { session }, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  for (const give of deliver) give()
  await startupViewsWritten(memoryRoot, () => created({ header: { id: 'sess-late' } }))
  const map = workspaceMapViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE), 'utf8')))
  expect(map.cwds).toEqual({ [cwd]: await realpath(cwd) })
})
