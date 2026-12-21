import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { GUI_VIEW_VERSION, RETENTION_MS, type MemoryCommand, type MemoryCommandResult, type PendingView } from '../src/gui/contract.ts'
import { createFakeGateway, takeContractViolations } from './gateway.fake.ts'

// 假网关和真网关、服务端一样按契约把关：界面发出服务端会拒收的命令、测试喂了真网关会判失败的回复或视图，用例要失败。

const SESSION = { kind: 'ready', sessionId: 's1', cwd: '/w/app' } as const
const pending: PendingView = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', items: [], typeLabels: {} }
/** 缺必填的 typeLabels：真网关读到这份文件判成 error。 */
const offContractPending = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', items: [] } as unknown as PendingView

describe('视图', () => {
  it('初始视图不合契约：建假网关时就报错，指出哪份视图', () => {
    expect(() => createFakeGateway({ views: { pending: offContractPending } })).toThrow(/pending.*typeLabels/s)
  })

  it('推来的视图不合契约：setView 报错', () => {
    const gateway = createFakeGateway({ views: { pending } })
    expect(() => gateway.setView('pending', offContractPending)).toThrow(/pending.*typeLabels/s)
  })

  it('视图版本不是当前版本也算不合契约', () => {
    const outdated = { ...pending, version: GUI_VIEW_VERSION - 1 } as unknown as PendingView
    expect(() => createFakeGateway({ views: { pending: outdated } })).toThrow(/pending.*版本/)
  })

  it('读取中、没有、读坏了这几种状态照旧放行；合契约的视图照常读到', () => {
    const gateway = createFakeGateway({ views: { pending, health: { status: 'loading' }, library: { status: 'error', message: 'x' } } })
    gateway.setView('deleted', { status: 'missing' })
    expect(renderHook(() => gateway.useView(SESSION, 'pending')).result.current).toEqual({ status: 'ready', data: pending })
  })
})

describe('命令', () => {
  it('界面发出服务端会拒收的命令：照服务端回 invalid-args，记一条违规，不交给 respond', async () => {
    let isAsked = false
    const gateway = createFakeGateway({ respond: () => { isAsked = true; return { ok: true, cmd: 'confirm-memories' } } })
    const command = { cmd: 'confirm-memories', items: [] } as MemoryCommand
    const result = await gateway.execute('s1', command)
    expect(result).toMatchObject({ ok: false, cmd: 'confirm-memories', code: 'invalid-args' })
    expect(isAsked).toBe(false)
    expect(gateway.executed.map(e => e.command)).toEqual([command])
    expect(takeContractViolations()).toEqual([expect.stringMatching(/confirm-memories.*items/s)])
  })

  // 违规留给每个用例结束时的检查（test-setup）：组件接住了失败、用例本身没断言到，也照样失败
  it.fails('违规没被取走：用例在结束时失败', async () => {
    await createFakeGateway().execute('s1', { cmd: 'confirm-memories', items: [] } as MemoryCommand)
  })

  it('合契约的命令不记违规', async () => {
    const gateway = createFakeGateway()
    await expect(gateway.execute('s1', { cmd: 'info' })).resolves.toEqual({ ok: true, cmd: 'info' })
    expect(takeContractViolations()).toEqual([])
  })
})

describe('回复', () => {
  it('respond 给了不合契约的回复：照真网关当失败交回，记一条违规', async () => {
    const offContract = { ok: false, cmd: 'info', code: 'pending' } as MemoryCommandResult
    const gateway = createFakeGateway({ respond: () => offContract })
    const result = await gateway.execute('s1', { cmd: 'info' })
    expect(result).toMatchObject({ ok: false, cmd: 'info', code: 'failed' })
    expect(takeContractViolations()).toEqual([expect.stringMatching(/info.*jobId/s)])
  })
})

describe('故意喂不合契约的数据', () => {
  it('offContract：不合契约的视图和回复原样交给界面，不记违规', async () => {
    const offContract = { ok: false, cmd: 'info', code: 'pending' } as MemoryCommandResult
    const gateway = createFakeGateway({ offContract: true, views: { pending: offContractPending }, respond: () => offContract })
    gateway.setView('pending', offContractPending)
    expect(renderHook(() => gateway.useView(SESSION, 'pending')).result.current).toEqual({ status: 'ready', data: offContractPending })
    await expect(gateway.execute('s1', { cmd: 'info' })).resolves.toBe(offContract)
    expect(takeContractViolations()).toEqual([])
  })

  it('offContract 也不放过界面发出的命令', async () => {
    const gateway = createFakeGateway({ offContract: true })
    await gateway.execute('s1', { cmd: 'confirm-memories', items: [] } as MemoryCommand)
    expect(takeContractViolations()).toHaveLength(1)
  })
})

describe('插件配置', () => {
  it('configOk: false：写配置回 false，写过的字段照记', async () => {
    const gateway = createFakeGateway({ configOk: false })
    await expect(gateway.setConfig('snapshotTokenBudget', 5000)).resolves.toBe(false)
    expect(gateway.configWrites).toEqual([{ field: 'snapshotTokenBudget', value: 5000 }])
  })

  it('缺省写配置回 true', async () => {
    await expect(createFakeGateway().setConfig('snapshotTokenBudget', 5000)).resolves.toBe(true)
  })
})
