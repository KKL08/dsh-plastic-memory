import { describe, expect, it, vi } from 'vitest'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { setup, type ToolDef } from '../helpers/plugin-setup.ts'
import { okResult } from '../helpers/session-tools.ts'
import { HOST_SESSION_TOOL_NAMES } from '../../src/contract-codes.ts'
import { memoryCommandResultSchema } from '../../src/gui/contract.ts'

// 设置页取检索输出上限时一并拿到「宿主的官方会话工具开没开」（hasHostSessionTools）。

registerPluginCleanup()

type Plugin = Awaited<ReturnType<typeof setup>>

/** 设置页取一次数，返回官方会话工具开没开；agent 是设置页借来的会话的，不给就用一个没有自己工具的。 */
async function isOn(t: Plugin, agent?: unknown) {
  const result = memoryCommandResultSchema.parse((await t.command('/memory search-output-state', agent)).body)
  return result.ok ? result.hasHostSessionTools : undefined
}

const official = (name: string) => ({ name }) as ToolDef

/** 判断不了开没开时设置页拿到的：只有检索输出上限，没有 hasHostSessionTools。 */
const LIMITS_ONLY = { ok: true, cmd: 'search-output-state', searchOutput: { result: 'unneeded', effectiveChars: 7500 } }

describe('查注册', () => {
  it('五个工具名都查不到、也没旁听到调用：没开；检索输出上限照常给', async () => {
    const t = await setup()
    expect((await t.command('/memory search-output-state')).body).toEqual({
      ok: true, cmd: 'search-output-state', searchOutput: { result: 'unneeded', effectiveChars: 7500 }, hasHostSessionTools: false,
    })
  })

  it.each(HOST_SESSION_TOOL_NAMES)('只查得到 %s：开着；没有变化通知，去掉后下次取数就变回没开', async (name) => {
    const t = await setup()
    t.defs.set(name, official(name))
    expect(await isOn(t)).toBe(true)
    t.defs.delete(name)
    expect(await isOn(t)).toBe(false)
  })

  it('只注册在当前会话的 agent 作用域里、还没人调用过：开着；去掉后下次取数就变回没开', async () => {
    const t = await setup()
    const { agent } = t.exec
    t.agentDefs.set(agent, new Map([['session_trace', official('session_trace')]]))
    expect(await isOn(t, agent)).toBe(true)
    expect(await isOn(t)).toBe(false)
    t.agentDefs.delete(agent)
    expect(await isOn(t, agent)).toBe(false)
  })

  it('宿主的工具注册表没有 getRegistration：不带这一项，旁听和变化通知不报错，检索输出上限照常给', async () => {
    const t = await setup({}, {}, { hasGetRegistration: false })
    t.listeners.get('tools/result')!({ ...t.exec, callId: 'call_1', name: 'session_trace', arguments: {}, definition: official('session_trace') }, okResult('Session sess-a'))
    t.listeners.get('tools/change')!()
    expect((await t.command('/memory search-output-state')).body).toEqual({
      ok: true, cmd: 'search-output-state', searchOutput: { result: 'unneeded', effectiveChars: 7500 },
    })
  })
})

describe('旁听调用', () => {
  /** 宿主发一次工具结果的通知；definition 是宿主为这次调用解析到的定义。 */
  const report = (t: Plugin, exec: object = {}, result: object = okResult('Session sess-a')) =>
    t.listeners.get('tools/result')!({ ...t.exec, callId: 'call_1', name: 'session_trace', arguments: {}, definition: official('session_trace'), ...exec }, result)
  const change = (t: Plugin) => t.listeners.get('tools/change')!()

  it('查不到定义、但旁听到一次带真实定义的成功调用：开着', async () => {
    const t = await setup()
    report(t)
    expect(await isOn(t)).toBe(true)
  })

  const failed = (message: string) => ({ isError: true, content: [{ type: 'text', text: message }], error: { message } })

  it.each([
    ['模型叫了没装的工具名', { definition: undefined }, failed('unknown tool')],
    ['调用失败', {}, failed('aborted')],
    ['别的工具', { name: 'read', definition: official('read') }, okResult('文件内容')],
  ])('%s：不算', async (_, exec, result) => {
    const t = await setup()
    report(t, exec, result)
    expect(await isOn(t)).toBe(false)
  })

  it('旁听到过调用，去掉官方工具并收到变化通知之后：变回没开', async () => {
    const t = await setup()
    t.defs.set('session_trace', official('session_trace'))
    report(t)
    t.defs.delete('session_trace')
    change(t)
    expect(await isOn(t)).toBe(false)
  })

  it('官方工具只注册在一个 agent 的作用域里：旁听到它的调用后算开着，无关的变化通知不清掉；从那个作用域去掉后变回没开', async () => {
    const t = await setup()
    t.agentDefs.set(t.exec.agent, new Map([['session_trace', official('session_trace')]]))
    report(t)
    change(t)
    expect(await isOn(t)).toBe(true)
    t.agentDefs.delete(t.exec.agent)
    change(t)
    expect(await isOn(t)).toBe(false)
  })

  it('官方工具还在、收到无关的变化通知：仍是开着', async () => {
    const t = await setup()
    t.defs.set('session_trace', official('session_trace'))
    report(t)
    change(t)
    expect(await isOn(t)).toBe(true)
    // 之后被去掉、又没发通知：旁听到的结论留到下一次变化通知
    t.defs.delete('session_trace')
    expect(await isOn(t)).toBe(true)
    change(t)
    expect(await isOn(t)).toBe(false)
  })

  it('调用过它的 agent 销毁了：不再查它的作用域，下一次变化通知后变回没开', async () => {
    const t = await setup()
    t.agentDefs.set(t.exec.agent, new Map([['session_trace', official('session_trace')]]))
    report(t)
    t.listeners.get('agent/disposed')!({ agent: t.exec.agent })
    change(t)
    expect(await isOn(t)).toBe(false)
  })

  it('重查时注册表抛错（被包含的注册表后来有了同名定义）：错误不出监听器、只记日志；开没开算判断不了，检索输出上限照常给；注册表恢复后按重查的结果', async () => {
    const t = await setup()
    t.agentDefs.set(t.exec.agent, new Map([['session_trace', official('session_trace')]]))
    report(t)
    const broken = vi.spyOn(t.defs, 'get').mockImplementation(() => { throw new Error('several definitions') })
    t.agentDefs.get(t.exec.agent)!.clear()
    expect(() => change(t)).not.toThrow()
    expect(t.warnings.filter(w => w.includes('官方会话工具'))).toHaveLength(1)
    expect((await t.command('/memory search-output-state')).body).toEqual(LIMITS_ONLY)
    broken.mockRestore()
    // 旁听到的结论没有重查成，这时查不到也不能说没开
    expect((await t.command('/memory search-output-state')).body).toEqual(LIMITS_ONLY)
    change(t)
    expect(await isOn(t)).toBe(false)
  })

  it('没旁听到调用、查注册时抛错：同样算判断不了', async () => {
    const t = await setup()
    vi.spyOn(t.defs, 'get').mockImplementation(() => { throw new Error('several definitions') })
    expect(() => change(t)).not.toThrow()
    expect((await t.command('/memory search-output-state')).body).toEqual(LIMITS_ONLY)
  })
})
