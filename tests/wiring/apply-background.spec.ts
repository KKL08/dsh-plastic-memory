import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import { apply, Config } from '../../src/index.ts'
import { useVectorClock } from '../helpers/vector.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { record } from '../helpers/record.ts'
import { MemoryStore } from '../../src/store.ts'
import { GUI_CHECKUP_VIEW_FILE, GUI_VIEW_DIR, checkupViewSchema } from '../../src/gui/contract.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { AutoCheckupSettingStore } from '../../src/governance/auto-checkups.ts'
import { ModelSelectionStore } from '../../src/governance/background-llm.ts'
import { encodeMemoryCommand } from '../../src/gui/contract.ts'
import { breakModelSelection } from '../helpers/model-selection-file.ts'
import { AutoCheckupScheduler } from '../../src/gui/auto-checkup.ts'
import { DreamsScheduler } from '../../src/tools/dreams-scheduler.ts'
import { ViewWriter } from '../../src/gui/view-writer.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { registerPluginCleanup, mockCtx, makeTmpRoot, seedMemory, sidecarAt } from '../helpers/plugin-host.ts'

registerPluginCleanup()

/** 自动体检：宿主有计时服务时创建调度器；没有会话，用宿主默认模型；插件卸载时停。 */
describe('自动体检接线', () => {
  const DEFAULT_ROUTE = { provider: 'deepseek', model: 'deepseek-v4-pro' }
  function fakeTimer() {
    const timers: Array<{ delayMs: number; every: boolean; callback: () => void; isLive: boolean }> = []
    const add = (every: boolean) => (callback: () => void, delayMs: number) => {
      const t = { delayMs, every, callback, isLive: true }
      timers.push(t)
      return () => { t.isLive = false }
    }
    return { timers, timeout: add(false), interval: add(true) }
  }
  /**
   * 到点触发第一次检查（一次性定时器触发后就不在了），分别触发体检和梦境的首拍，等两边各自收尾。
   * 定时器回调不交出 promise：经原型上原样透传的 spy 拿到这两轮各自的返回值，不另调一次 recheck（会多补查一遍）。
   */
  async function fireFirstCheck(first: Array<{ callback: () => void; isLive: boolean }>) {
    const checkupRounds = vi.spyOn(AutoCheckupScheduler.prototype, 'recheck')
    const dreamsRounds = vi.spyOn(DreamsScheduler.prototype, 'recheck')
    try {
      for (const timer of first) { timer.isLive = false; timer.callback() }
      expect(checkupRounds).toHaveBeenCalledTimes(1)
      expect(dreamsRounds).toHaveBeenCalledTimes(1)
      await checkupRounds.mock.results[0]!.value
      await Promise.all(dreamsRounds.mock.results.map(r => r.value))
    } finally {
      checkupRounds.mockRestore()
      dreamsRounds.mockRestore()
    }
  }

  it.each([
    ['timer', 1],
    ['std:timer', 1],
    [undefined, 0],
  ] as const)('宿主的计时服务名是 %s：体检、梦境调度和五秒一拍的追库回填各启动 %i 次', async (timerName, starts) => {
    const timer = fakeTimer()
    const checkup = vi.spyOn(AutoCheckupScheduler.prototype, 'start')
    const dreams = vi.spyOn(DreamsScheduler.prototype, 'start')
    try {
      const ctx = mockCtx(timerName && { timer, timerName })
      await apply(ctx as never, new Config({ memoryRoot: await makeTmpRoot() } as never))
      expect(checkup).toHaveBeenCalledTimes(starts)
      expect(dreams).toHaveBeenCalledTimes(starts)
      expect(timer.timers.filter(t => t.every && t.delayMs === 5000)).toHaveLength(starts)
      await ctx.dispose()
      expect(timer.timers.filter(t => t.isLive)).toEqual([])
    } finally {
      checkup.mockRestore()
      dreams.mockRestore()
    }
  })

  it('后台嵌入遇到意外错误时只警告，这一拍正常结束，下一拍继续', async () => {
    const timer = fakeTimer()
    const ctx = mockCtx({ timer })
    const warn = vi.fn()
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const semantic = { enabled: true, baseUrl: 'https://embed.test', model: 'test' }
    const timeout = useVectorClock(1_700_000_000_000)
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => { throw new Error('外部异常原文') })
      .mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] }))
    try {
      await apply({ ...ctx, logger: { info() {}, warn, error() {} } } as never,
        new Config({ memoryRoot, search: { semantic, source: 'memory', memoryQuotes: false } } as never))
      const tick = timer.timers.find(t => t.every && t.isLive && t.delayMs === 5000)!
      warn.mockClear()
      await tick.callback()
      expect(warn.mock.calls).toEqual([[expect.stringContaining('后台嵌入')]])
      expect(warn.mock.calls[0][0]).not.toContain('外部异常原文')
      vi.setSystemTime(Date.now() + tick.delayMs)
      await tick.callback()
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.dispose()
      fetcher.mockRestore()
      timeout.mockRestore()
      vi.useRealTimers()
    }
  })

  it('只查记忆时五秒首拍回填，注册的检索工具复用同一来源，每次请求现取凭据', async () => {
    const timer = fakeTimer()
    const base = mockCtx({ timer })
    const resolve = vi.fn(async (_ref: string) => ({ value: 'test' }))
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const ctx = {
      ...base, tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      get: (name: string) => name === 'credentials' ? { resolve } : base.get(name),
      logger: { info() {}, warn() {}, error() {} },
    }
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const semantic = { enabled: true, baseUrl: 'https://embed.test', model: 'test', apiKeyRef: 'TEST_REF' }
    const timeout = useVectorClock(1_700_000_000_000)
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] }))
    try {
      await apply(ctx as never, new Config({ memoryRoot, search: { semantic, source: 'memory', memoryQuotes: false } } as never))
      const search = () => defs.get('memory_search')!.execute({ query: 'release' }, fakeExec())
      expect(await search()).toMatchObject({ hits: [] })
      expect(fetcher).not.toHaveBeenCalled()
      const ticks = timer.timers.filter(t => t.every && t.isLive && t.delayMs === 5000)
      for (const tick of ticks) await tick.callback()
      expect(await search()).toMatchObject({ hits: [{ id: 'mem_seed', basis: 'semantic' }] })
      expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).input)).toEqual([['条目\n摘要\n内容'], ['release']])
      expect(resolve.mock.calls).toEqual([['TEST_REF'], ['TEST_REF']])
      await ctx.dispose()
      expect(ticks.every(t => !t.isLive)).toBe(true)
    } finally {
      fetcher.mockRestore()
      timeout.mockRestore()
      vi.useRealTimers()
    }
  })

  it('语义检索默认关闭：填了地址和模型、有记忆可嵌，推进多轮计时器后仍没有向量文件或外发请求', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const timer = fakeTimer()
    const ctx = mockCtx({ timer })
    const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('意外外发'))
    try {
      const semantic = { baseUrl: 'https://embed.test', model: 'test' }
      await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot, search: { semantic } } as never))
      const intervals = timer.timers.filter(t => t.every && t.isLive)
      expect(intervals.length).toBeGreaterThan(0)
      for (let i = 0; i < 3; i++) for (const t of intervals) await t.callback()
      await ctx.dispose()
      const dir = localStateDir(memoryRoot)
      await mkdir(dir, { recursive: true })
      expect((await readdir(dir)).filter(name => name.startsWith('vectors-'))).toEqual([])
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })

  it('到期的范围在后台体检：不借会话，用宿主当前的默认模型，写自动体检的完成记录；卸载后定时器停掉', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const sidecar = sidecarAt(memoryRoot)
    await new AutoCheckupSettingStore(sidecar.autoCheckups).set({ kind: 'all' }, 1)
    const timer = fakeTimer()
    const ctx = mockCtx({ timer, agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    // 自动体检在启动后 8 分钟首次检查，梦境先在 3 分钟检查
    const first = timer.timers.filter(t => !t.every)
    expect(first.map(t => t.delayMs).sort((a, b) => a - b)).toEqual([3 * 60_000, 8 * 60_000])
    // 到点：一次性定时器触发后就不在了
    await fireFirstCheck(timer.timers.filter(t => !t.every && t.isLive))
    expect((await new CheckupRecordStore(sidecar.checkups).list()).map(r => r.completed?.by)).toEqual(['auto'])
    expect(ctx.llmRequests).toHaveLength(1)
    expect(ctx.llmRequests[0]).toMatchObject(DEFAULT_ROUTE)
    // 不借会话：请求带的是这次体检另起的 id，不是哪个对话的
    expect(ctx.llmRequests[0]).toHaveProperty('sessionId', expect.stringMatching(/^plastic-memory-checkup-/))
    // 完成记录由执行器写；之后还要重写视图、放掉认领，认领的心跳停了只剩每 10 分钟的检查
    expect(timer.timers.filter(t => t.isLive).map(t => [t.delayMs, t.every])).toEqual([[5_000, true], [10 * 60_000, false], [10 * 60_000, true]])
    await ctx.dispose()
    expect(timer.timers.filter(t => t.isLive)).toEqual([])
  })

  it.each([
    ['到期的范围马上体检，不等 10 分钟一次的检查', 1, ['auto']],
    ['自动体检是仅手动：查一次，不体检', 'manual', []],
  ] as const)('关掉记忆梦境后自动体检接手：%s', async (_, frequency, completedBy) => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const sidecar = sidecarAt(memoryRoot)
    await new AutoCheckupSettingStore(sidecar.autoCheckups).set({ kind: 'all' }, frequency)
    await new DreamsStore(sidecar.dreams, sidecar.dreamMarks).setEnabled('all', true)
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      timer: fakeTimer(), agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE }, agents: { list: () => [] },
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
    })
    const rounds = vi.spyOn(AutoCheckupScheduler.prototype, 'recheck')
    const dreamsRounds = vi.spyOn(DreamsScheduler.prototype, 'recheck')
    try {
      await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
      const agent = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined } }
      const out = await defs[0]!.handler({ rawInput: encodeMemoryCommand({ cmd: 'set-dreams', scope: { kind: 'all' }, enabled: false }).slice('/memory'.length), agent })
      expect(JSON.parse(out.text!)).toMatchObject({ ok: true })
      // 一个定时器都没触发过：这一轮只能是关梦境叫起来的
      expect(rounds).toHaveBeenCalledTimes(1)
      expect(dreamsRounds).toHaveBeenCalledTimes(1)
      await rounds.mock.results[0]!.value
      expect((await new CheckupRecordStore(sidecar.checkups).list()).map(r => r.completed?.by)).toEqual(completedBy)
      expect(ctx.llmRequests).toHaveLength(completedBy.length)
    } finally {
      rounds.mockRestore()
      dreamsRounds.mockRestore()
      await ctx.dispose()
    }
  })

  it('记忆梦境的下钻上限写坏了：梦境查一轮时坏配置告警点名这个键；写对了不点名', async () => {
    const DREAMS_BAD_CONFIG = '记忆梦境的配置有不能用的值'
    const badConfigWarning = async (brewingDreams: Record<string, number>) => {
      const memoryRoot = await seedMemory(await makeTmpRoot())
      await new AutoCheckupSettingStore(sidecarAt(memoryRoot).autoCheckups).set({ kind: 'all' }, 1)
      const warnings: string[] = []
      const timer = fakeTimer()
      const ctx = mockCtx({ timer, agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE } })
      await apply({ ...ctx, logger: { info() {}, warn: (msg: string) => { warnings.push(msg) }, error() {} } } as never, new Config({ memoryRoot, brewingDreams } as never))
      // 梦境独立首拍查门槛，配置有坏值时记一条告警
      await fireFirstCheck(timer.timers.filter(t => !t.every && t.isLive))
      expect(warnings.some(w => w.includes(DREAMS_BAD_CONFIG))).toBe(true)
      await ctx.dispose()
      return warnings.find(w => w.includes(DREAMS_BAD_CONFIG))!
    }
    expect(await badConfigWarning({ maxDrillDowns: -1 })).toContain('maxDrillDowns')
    // 另一个键写坏了，告警照样出，但不点名写对了的下钻上限
    const other = await badConfigWarning({ maxDrillDowns: 3, minIntervalDays: -1 })
    expect(other).toContain('minIntervalDays')
    expect(other).not.toContain('maxDrillDowns')
  })

  it('会话保留的两项写坏了：坏配置告警点名写坏的那个', async () => {
    const DREAMS_BAD_CONFIG = '记忆梦境的配置有不能用的值'
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await new AutoCheckupSettingStore(sidecarAt(memoryRoot).autoCheckups).set({ kind: 'all' }, 1)
    const warnings: string[] = []
    const timer = fakeTimer()
    const ctx = mockCtx({ timer, agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE } })
    await apply({ ...ctx, logger: { info() {}, warn: (msg: string) => { warnings.push(msg) }, error() {} } } as never,
      new Config({ memoryRoot, brewingDreams: { sessionRetention: 'never', keepSessions: 3 } } as never))
    await fireFirstCheck(timer.timers.filter(t => !t.every && t.isLive))
    const warning = warnings.find(w => w.includes(DREAMS_BAD_CONFIG))
    expect(warning).toContain('sessionRetention')
    expect(warning).not.toContain('keepSessions')
    await ctx.dispose()
  })

  it('启动后会话开始运行，到期的梦境等会话空闲满一分钟才跑', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const sidecar = sidecarAt(memoryRoot)
    const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
    await dreams.setEnabled('all', true)
    const timer = fakeTimer()
    const ctx = mockCtx({ timer, agents: { list: () => [] }, agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE } })
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
    const rounds = vi.spyOn(DreamsScheduler.prototype, 'recheck')
    try {
      await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot, brewingDreams: { minChanges: 1, idleMinutes: 1 } } as never))
      const agent = { session: { header: { id: 'sess-active' } } }
      expect(ctx.listeners.has('agent/status')).toBe(true)
      const status = ctx.listeners.get('agent/status')!
      const fire = async (delayMs: number) => {
        const tick = timer.timers.find(t => !t.every && t.isLive && t.delayMs === delayMs)!
        tick.isLive = false
        vi.advanceTimersByTime(delayMs)
        tick.callback()
        await rounds.mock.results.at(-1)!.value
      }
      status({ agent, status: 'running' })
      await fire(3 * 60_000)
      expect((await dreams.read()).records.size).toBe(0)
      status({ agent, status: 'idle' })
      await fire(61_000)
      expect((await dreams.read()).records.get('global')?.lastResult).toBeDefined()
    } finally {
      rounds.mockRestore()
      vi.useRealTimers()
    }
  })

  it('记忆梦境跑完一次、放掉认领之后，重写待处理视图', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const sidecar = sidecarAt(memoryRoot)
    await new AutoCheckupSettingStore(sidecar.autoCheckups).set({ kind: 'all' }, 1)
    await new DreamsStore(sidecar.dreams, sidecar.dreamMarks).setEnabled('all', true)
    const timer = fakeTimer()
    const ctx = mockCtx({ timer, agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE }, agents: { list: () => [] }, commands: { register: () => () => {} } })
    const finished = vi.spyOn(DreamsStore.prototype, 'complete')
    const stopped = vi.spyOn(DreamsStore.prototype, 'stop')
    const requests = vi.spyOn(ViewWriter.prototype, 'request')
    try {
      await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot, brewingDreams: { minChanges: 1, idleMinutes: 1 } } as never))
      await fireFirstCheck(timer.timers.filter(t => !t.every && t.isLive))
      // 梦境这次运行收了尾（做完或没做完）
      const ended = [...finished.mock.invocationCallOrder, ...stopped.mock.invocationCallOrder]
      expect(ended).toHaveLength(1)
      const pendingAfter = requests.mock.calls.flatMap((args, i) => (args[0]?.includes('pending') === true && requests.mock.invocationCallOrder[i]! > ended[0]! ? [i] : []))
      expect(pendingAfter).not.toEqual([])
    } finally {
      finished.mockRestore()
      stopped.mockRestore()
      requests.mockRestore()
      await ctx.dispose()
    }
  })

  it('立即运行记忆梦境：第一步还没做完时体检视图已写着这次正在运行，运行结束后写着这次的结局', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      timer: fakeTimer(), agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE }, agents: { list: () => [] },
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
    })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    // 第一步（维护）挂起，等测试读完视图再放行
    let reached!: () => void
    const isReached = new Promise<void>(resolve => { reached = resolve })
    let proceed!: () => void
    const gate = new Promise<void>(resolve => { proceed = resolve })
    const maintain = MemoryStore.prototype.maintain
    const held = vi.spyOn(MemoryStore.prototype, 'maintain').mockImplementation(async function (this: MemoryStore, scope) {
      reached()
      await gate
      return maintain.call(this, scope)
    })
    const globalScope = async () => checkupViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_CHECKUP_VIEW_FILE), 'utf8')))
      .scopes.find(s => s.scope.kind === 'global')
    const globalRun = async () => (await globalScope())?.dreams?.run
    try {
      const agent = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined } }
      const ran = defs[0]!.handler({ rawInput: encodeMemoryCommand({ cmd: 'run-dreams', scope: { kind: 'global' }, force: true }).slice('/memory'.length), agent })
      await isReached
      const during = await globalRun()
      const claimedBy = (await globalScope())?.claimedBy
      proceed()
      // 结局取决于替身模型的回复，这里只认它是这次运行收成的那个
      const out = JSON.parse((await ran).text!) as { ok: boolean; dreams: { kind: string; runId: string } }
      expect(out.ok).toBe(true)
      expect(out.dreams.runId).toEqual(expect.any(String))
      expect(during).toMatchObject({ state: 'running', entryId: out.dreams.runId })
      // 梦境的认领不写占用者，界面才照运行状态说
      expect(claimedBy).toBeUndefined()
      expect(await globalRun()).toMatchObject({ state: out.dreams.kind })
    } finally {
      // 断言没过时也要放行：卸载插件会等这次运行收尾
      proceed()
      held.mockRestore()
      await ctx.dispose()
    }
  })

  it('没有计时服务的宿主：不创建调度器，插件照常挂载', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await new AutoCheckupSettingStore(sidecarAt(memoryRoot).autoCheckups).set({ kind: 'all' }, 1)
    const ctx = mockCtx({ agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE } })
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    expect(ctx.registered).toContain('memory_scan')
    expect(ctx.llmRequests).toEqual([])
  })

  it('手动体检用设置里选的模型：没选时用宿主默认模型，都不借发命令那个会话的模型', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
      agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE },
    })
    // 宿主 llm 服务带上列模型的部分：选的模型查得到才会用它
    const models = [{ id: 'deepseek-v4-flash', name: 'flash' }, { id: 'deepseek-v4-pro', name: 'pro' }]
    const hostLlm = { ...(ctx.get('llm') as object), listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }], listModels: async () => models, resolveModelInfo: async () => ({}) }
    const get = (name: string) => (name === 'llm' ? hostLlm : ctx.get(name))
    await apply({ ...ctx, get, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const scan = async (agent: unknown) => JSON.parse((await defs[0]!.handler({ rawInput: ' scan {"layer":{"kind":"global"}}', agent })).text!) as Record<string, unknown>
    const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'session-model' } }
    const modelsOf = (from: number) => ctx.llmRequests.slice(from).map(r => (r as { model?: string }).model)

    expect(await scan(routed)).toMatchObject({ ok: true, cmd: 'scan' })
    expect(modelsOf(0)).not.toHaveLength(0)
    expect(new Set(modelsOf(0))).toEqual(new Set([DEFAULT_ROUTE.model]))

    await new ModelSelectionStore(sidecarAt(memoryRoot).modelSelections).set('checkup', { provider: 'deepseek', model: 'deepseek-v4-flash' })
    const before = ctx.llmRequests.length
    expect(await scan(routed)).toMatchObject({ ok: true, cmd: 'scan' })
    expect(modelsOf(before)).not.toHaveLength(0)
    expect(new Set(modelsOf(before))).toEqual(new Set(['deepseek-v4-flash']))
  })

  it('没选体检的模型、宿主也没有默认模型：手动体检回 llm-unavailable，不改用发命令那个会话的模型', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({ commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'session-model' } }
    const r = JSON.parse((await defs[0]!.handler({ rawInput: ' scan {"layer":{"kind":"global"}}', agent: routed })).text!) as Record<string, unknown>
    expect(r).toMatchObject({ ok: false, cmd: 'scan', code: 'llm-unavailable' })
    expect(ctx.llmRequests).toEqual([])
  })

  it('体检选的模型读不出：手动体检回失败并说明原因，不调任何模型（不退回宿主默认模型，也不借会话的模型）；选择文件原样留着', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const broken = await breakModelSelection(memoryRoot, 'checkup', 'bad-json')
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
      agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE },
    })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'session-model' } }
    const r = JSON.parse((await defs[0]!.handler({ rawInput: ' scan {"layer":{"kind":"global"}}', agent: routed })).text!) as Record<string, unknown>
    expect(r).toMatchObject({ ok: false, code: 'selection-unreadable', detail: expect.stringContaining('读不出来') })
    expect(ctx.llmRequests).toEqual([])
    expect(await readFile(broken.path, 'utf8')).toBe(broken.text)
  })

  it('界面全库体检：用体检的模型，不随发命令的会话变；全局与各项目的记忆都交给内容检查', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    for (const [ws, id] of [['/tmp/pm-wire-proj-a', 'mem_wire_a'], ['/tmp/pm-wire-proj-b', 'mem_wire_b']] as const) {
      const dir = join(memoryRoot, workspaceDirName(ws))
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, WORKSPACE_MARKER), ws, 'utf8')
      await writeFile(join(dir, `${id}.md`), encodeRecord(record({ id, scope: 'workspace', workspacePath: ws }), {}), 'utf8')
    }
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
      agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE },
    })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const agentOn = (sessionId: string, model: string) =>
      ({ session: { header: { id: sessionId }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model } })
    const scan = async (agent: unknown) => JSON.parse((await defs[0]!.handler({ rawInput: ' scan {}', agent })).text!) as Record<string, unknown>

    expect(await scan(agentOn('sess-a', 'session-model'))).toMatchObject({ ok: true, cmd: 'scan' })
    expect(ctx.llmRequests.length).toBeGreaterThan(0)
    expect(ctx.llmRequests.every(r => (r as { model?: string }).model === DEFAULT_ROUTE.model)).toBe(true)
    const sent = JSON.stringify(ctx.llmRequests)
    for (const id of ['mem_seed', 'mem_wire_a', 'mem_wire_b']) expect(sent).toContain(id)

    // 换一个路由到别的模型的会话再体检：添一条记忆，免得内容检查全走缓存、一次请求都不发
    await writeFile(join(memoryRoot, 'global', 'mem_wire_new.md'), encodeRecord(record({ id: 'mem_wire_new' }), {}), 'utf8')
    const before = ctx.llmRequests.length
    expect(await scan(agentOn('sess-b', 'other-session-model'))).toMatchObject({ ok: true, cmd: 'scan' })
    expect(ctx.llmRequests.length).toBeGreaterThan(before)
    expect(ctx.llmRequests.slice(before).every(r => (r as { model?: string }).model === DEFAULT_ROUTE.model)).toBe(true)
  })
})
