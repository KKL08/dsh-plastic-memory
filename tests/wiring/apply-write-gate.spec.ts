import { afterEach, describe, expect, it, vi } from 'vitest'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { ViewWriter } from '../../src/gui/view-writer.ts'
import { currentWriteSession } from '../../src/storage/recent-changes.ts'
import { fakeExec } from '../helpers/exec.ts'
import { hostSession } from '../helpers/host-session.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { setup } from '../helpers/plugin-setup.ts'
import { USER_TURN_BOUNDARY } from '../helpers/session-log.ts'

// 写工具外面的只读门：先看是不是子 agent，再校验参数；被拒的调用什么都不留下。

registerPluginCleanup()
afterEach(() => { vi.restoreAllMocks() })

const WRITE_TOOLS = ['memory_save', 'memory_forget', 'memory_confirm', 'memory_snapshot', 'memory_scan', 'memory_promote']

/**
 * 治理工具直接注册。每取一次会话上下文，正好问宿主一次当轮起点；
 * asked 按先后记下每次问的时候，这个异步上下文标着在替哪个会话写。
 */
async function boot(isGovernanceOn: boolean) {
  const asked: Array<string | undefined> = []
  const sessionProjections = {
    stateOf: (_session: object, key: string) => {
      if (key !== 'turnBoundary') return undefined
      asked.push(currentWriteSession())
      return USER_TURN_BOUNDARY
    },
  }
  const t = await setup({ governance: { enabled: isGovernanceOn, toolLoading: 'eager' } }, { sessionProjections })
  const child = hostSession('sess-child', { cwd: t.session.header.cwd, delegationDepth: 1, parentSession: 'sess-hot' })
  const inChild = fakeExec({ agent: { session: child, options: {} } } as never)
  asked.length = 0
  return { ...t, asked, inChild }
}

/** memory_save 在治理开着时收子 agent 的写入，关着时才拒；其余几个治理开着才注册。 */
const isGovernanceOnFor = (tool: string) => tool !== 'memory_save'

describe('子 agent 调写工具', () => {
  it.each(WRITE_TOOLS)('%s：参数不合法也先按只读拒绝，主会话用同样的参数报参数错误', async (name) => {
    const t = await boot(isGovernanceOnFor(name))
    const invalid = { action: 1, ids: 1, scope: 1 }
    expect(await t.tool(name).execute(invalid, t.inChild)).toMatchObject({ kind: 'rejected', code: 'subagent-readonly' })
    await expect(t.tool(name).execute(invalid, t.exec)).rejects.toThrow('invalid arguments')
  })

  it.each(WRITE_TOOLS)('%s：被拒的调用不标写入会话，也不重写界面视图；主会话的调用结束后重写', async (name) => {
    const t = await boot(isGovernanceOnFor(name))
    const requested = vi.spyOn(ViewWriter.prototype, 'request')
    expect(await t.tool(name).execute({}, t.inChild)).toMatchObject({ code: 'subagent-readonly' })
    expect(t.asked).toEqual([undefined])
    expect(requested).not.toHaveBeenCalled()

    await t.tool(name).execute({}, t.exec).catch(() => {})
    expect(requested).toHaveBeenCalledTimes(1)
  })
})

it('放行的一次 memory_save 只取两次会话上下文：门里一次，还没标写入会话；执行时一次，已经标上', async () => {
  const t = await boot(true)
  expect(await t.save({ name: '周会时间', type: 'project', content: '周会每周三十点开。' })).toMatchObject({ kind: 'saved' })
  expect(t.asked).toEqual([undefined, 'sess-hot'])
})

it('写入会话标的是调用方会话的 id；没有会话的调用不标', async () => {
  const t = await boot(true)
  const during: Array<string | undefined> = []
  vi.spyOn(SnapshotStore.prototype, 'sweep').mockImplementation(async () => { during.push(currentWriteSession()) })
  await t.tool('memory_snapshot').execute({ action: 'list' }, t.exec)
  await t.tool('memory_snapshot').execute({ action: 'list' }, fakeExec())
  expect(during).toEqual(['sess-hot', undefined])
})

it('memory_save 放不放行子 agent 每次调用现读治理开关：开关改之前拿到的工具对象也按新值', async () => {
  const t = await boot(true)
  const saveTool = t.tool('memory_save')
  const args = { action: 'create', scope: 'workspace', sourceMode: 'environment-observed', name: '测试命令', type: 'knowledge', summary: '摘要', content: '测试用 vitest 跑。' }
  await t.update({ governance: { enabled: false, toolLoading: 'eager' } })
  expect(await saveTool.execute(args, t.inChild)).toMatchObject({ code: 'subagent-readonly' })
  await t.update({ governance: { enabled: true, toolLoading: 'eager' } })
  expect(await saveTool.execute(args, t.inChild)).toMatchObject({ kind: 'saved' })
})
