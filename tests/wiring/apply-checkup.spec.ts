import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { type Session } from '@deepseek-ai/dsh-session'
import { hostSession } from '../helpers/host-session.ts'
import { apply, Config } from '../../src/index.ts'
import { STATE_DIR } from '../../src/storage/sidecar.ts'
import { checkupVectorFixture, writeMemoryFile } from '../helpers/vector.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { buildSemanticPrompt } from '../../src/governance/semantic-scan.ts'
import { SOURCE_CHECK_SYSTEM_PROMPT } from '../../src/tools/finding-sources.ts'
import { record } from '../helpers/record.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { scopeCacheKey } from '../../src/scope.ts'
import { type ScanCacheEntry } from '../../src/governance/schema.ts'
import { INSTRUCTION_MAX_BYTES, createInstructionReader, instructionPrompt } from '../../src/governance/instructions.ts'
import { GUI_VIEW_DIR, GUI_VIEW_FILES, pendingViewSchema } from '../../src/gui/contract.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { CheckupSuggestions } from '../../src/gui/checkup-suggestions.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { registerPluginCleanup, mockCtx, makeTmpRoot, seedMemory, seedProjectMemory, sidecarAt } from '../helpers/plugin-host.ts'
import { setup } from '../helpers/plugin-setup.ts'
import type { ToolDef } from '../helpers/plugin-setup.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/fs-trace.ts')).traceFs(await importOriginal()))

registerPluginCleanup()

/** 体检后续段：手动体检之后在后台给新冲突生成处理建议；插件卸载时取消它，视图文件里不留「正在生成」。 */
describe('体检后续段接线', () => {
  type CommandDef = { handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }
  const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'session-model' } }
  const CHECKUP_ROUTE = { provider: 'deepseek', model: 'deepseek-v4-flash' }
  const conflictFound: StreamChunk[] = [
    { type: 'text-delta', index: 0, text: JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: '包管理器矛盾', suggestedAction: '裁决' }] }) },
    { type: 'finish', reason: { kind: 'stop' } },
  ]

  /**
   * 两条互相矛盾的全局记忆；llm 缺省用替身 ctx 的脚本化假模型，给了就换成它。
   * sessionQuery：宿主会话查询的替身（缺省缺席）；给了时两条记忆各带一段出处（会话 sess-<记忆 id>）。
   */
  async function boot(llm?: { stream(req: unknown): AsyncIterable<StreamChunk> }, o: { sessionQuery?: unknown } = {}) {
    const memoryRoot = await makeTmpRoot()
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    for (const [id, content] of [['mem_a', '用 pnpm'], ['mem_b', '用 npm']] as const) {
      const source = o.sessionQuery === undefined ? {} : { source: { sessionId: `sess-${id}`, eventRange: [0, 2] as [number, number], sourceMode: 'user-explicit' as const } }
      await writeFile(join(memoryRoot, 'global', `${id}.md`), encodeRecord(record({ id, name: id, content, ...source }), {}), 'utf8')
    }
    const defs: CommandDef[] = []
    // 体检用宿主默认模型（没选体检模型）：和下面借来的会话的模型不是同一个
    const ctx = mockCtx({
      commands: { register: (def) => { defs.push(def as CommandDef); return () => {} } }, agentDefaultModel: { currentSelection: () => CHECKUP_ROUTE },
      ...(o.sessionQuery !== undefined ? { sessionQuery: o.sessionQuery } : {}),
    })
    const get = (name: string) => (name === 'llm' && llm !== undefined ? llm : ctx.get(name))
    const tools = new Map<string, { execute(args: unknown, exec: unknown): Promise<unknown> }>()
    const register = (def: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) => { tools.set(def.name, def); return ctx.tools.register(def) }
    await apply({ ...ctx, get, tools: { register }, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const scanGlobal = async () => JSON.parse((await defs[0]!.handler({ rawInput: ' scan {"layer":{"kind":"global"}}', agent: routed })).text!) as Record<string, unknown>
    const pendingView = async () => pendingViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES.pending), 'utf8')))
    const ledger = () => new PendingDecisionsStore(sidecarAt(memoryRoot).pending).list()
    return { ctx, tools, scanGlobal, pendingView, ledger, memoryRoot }
  }
  /**
   * 后续段在后台跑（手动体检不等它）：经原型上原样透传的 spy 记下之后每一段的返回值，用例结束时恢复。
   * settled() 确认只起了一段，等它跑完（写完账本、重写完待处理视图）。
   */
  let suggestionRuns: { mockRestore(): void } | undefined
  afterEach(() => {
    suggestionRuns?.mockRestore()
    suggestionRuns = undefined
  })
  function watchSuggestionRuns() {
    const runs = vi.spyOn(CheckupSuggestions.prototype, 'run')
    suggestionRuns = runs
    return {
      async settled() {
        expect(runs).toHaveBeenCalledTimes(1)
        await runs.mock.results[0]!.value
      },
    }
  }

  it('手动体检扫出横向冲突后，后续段在后台用同一个模型生成建议：账本条目记上建议，待处理视图带着它', async () => {
    const t = await boot()
    t.ctx.llmScript.push(conflictFound, [
      { type: 'text-delta', index: 0, text: '{"action":"keep-a","reason":"A 是明确说过的"}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const suggestions = watchSuggestionRuns()
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    await suggestions.settled()
    const [entry] = await t.ledger()
    expect(entry).toMatchObject({ memoryIds: ['mem_a', 'mem_b'], suggestion: { action: 'keep-a' } })
    const item = (await t.pendingView()).items.find(i => i.kind === 'conflict-horizontal')
    expect(item).toMatchObject({ decisionId: entry!.id, suggestion: { action: 'keep-a' } })
    expect(item).not.toHaveProperty('isGeneratingSuggestion')
    expect(t.ctx.llmRequests).toHaveLength(2)
    expect(t.ctx.llmRequests[1]).toMatchObject({ provider: 'deepseek', model: 'deepseek-v4-flash' })
  })

  it('体检复判与后续建议各回查双方出处：三次模型调用按序执行，原话进入两段提示词并记下回查状态', async () => {
    const reads: string[] = []
    const sessionQuery = {
      readEvent: async ({ sessionId }: { sessionId: string }) => {
        reads.push(sessionId)
        return { events: [{ type: 'user/message', seq: 1, data: { id: `u-${sessionId}`, role: 'user', content: [{ type: 'text', text: `${sessionId} 里的原话` }], source: { kind: 'user' } } }] }
      },
    }
    const t = await boot(undefined, { sessionQuery })
    t.ctx.llmScript.push(conflictFound, [
      { type: 'text-delta', index: 0, text: '{"verdict":"conflict","summary":"出处确认包管理器矛盾","suggestedAction":"裁决"}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ], [
      { type: 'text-delta', index: 0, text: '{"action":"keep-a","reason":"A 是明确说过的"}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const suggestions = watchSuggestionRuns()
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    await suggestions.settled()
    expect((await t.ledger())[0]).toMatchObject({ sourceCheck: 'checked', suggestion: { action: 'keep-a', isSourced: true } })
    expect(reads.sort()).toEqual(['sess-mem_a', 'sess-mem_a', 'sess-mem_b', 'sess-mem_b'])
    expect(t.ctx.llmRequests).toHaveLength(3)
    expect(t.ctx.llmRequests[1]).toMatchObject({ system: SOURCE_CHECK_SYSTEM_PROMPT })
    expect(t.ctx.llmRequests[2]).toMatchObject({
      system: expect.stringContaining('给出一个处理结论和一句理由。用户看过结论和理由后，再决定是否采纳。'),
    })
    for (const request of t.ctx.llmRequests.slice(1)) {
      const prompt = JSON.stringify(request.messages)
      expect(prompt).toContain('sess-mem_a 里的原话')
      expect(prompt).toContain('sess-mem_b 里的原话')
    }
  })

  it('对话里 agent 调 memory_scan 扫出冲突：不跟着生成建议；之后在记忆页手动体检才生成，用的是体检的模型', async () => {
    /** 生成建议的那几次调用各用了哪个模型；体检的内容检查一律回一条横向冲突。 */
    const suggestionModels: string[] = []
    const llm = {
      async *stream(req: { model?: string; messages: unknown[] }): AsyncIterable<StreamChunk> {
        if (!JSON.stringify(req.messages).includes('## 记忆 A')) {
          yield* conflictFound
          return
        }
        suggestionModels.push(req.model ?? '')
        yield { type: 'text-delta', index: 0, text: '{"action":"keep-a","reason":"A 是明确说过的"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const t = await boot(llm)
    const cwd = await makeTmpRoot()
    await seedProjectMemory(t.memoryRoot, cwd)
    const exec = fakeExec({
      agent: { session: { header: { id: 'sess-chat', cwd }, seq: 0, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'chat-model' } } as unknown as ToolRunContext['agent'],
    })
    const suggestions = watchSuggestionRuns()
    await t.tools.get('memory_scan')!.execute({ layers: 'semantic' }, exec)
    const [entry] = await t.ledger()
    expect(entry).toMatchObject({ memoryIds: ['mem_a', 'mem_b'] })
    expect(entry!.suggestion).toBeUndefined()
    // 对话里那次如果也跟出一段，会先于下面这段用对话的模型生成；这里只该有记忆页这一段、用体检的模型
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    await suggestions.settled()
    expect((await t.ledger())[0]).toMatchObject({ id: entry!.id, suggestion: { action: 'keep-a' } })
    expect(suggestionModels).toEqual(['deepseek-v4-flash'])
  })

  it('建议生成到一半（模型调用一直不返回）时卸载插件：卸载照常完成，落盘的待处理视图里不留「正在生成」标记', async () => {
    let calls = 0
    let markStarted!: () => void
    const suggestionStarted = new Promise<void>(resolve => { markStarted = resolve })
    // 第一次调用是体检的内容检查，回一条横向冲突；之后是生成建议，挂住不返回，也不理取消信号
    const llm = {
      async *stream(): AsyncIterable<StreamChunk> {
        if (++calls === 1) {
          yield* conflictFound
          return
        }
        markStarted()
        await new Promise<never>(() => {})
      },
    }
    const t = await boot(llm)
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    await suggestionStarted
    // 前提：生成开始前已写出带标记的视图
    expect((await t.pendingView()).items.find(i => i.kind === 'conflict-horizontal')).toMatchObject({ isGeneratingSuggestion: true })

    await t.ctx.dispose()

    const items = (await t.pendingView()).items
    expect(items.map(i => i.kind)).toContain('conflict-horizontal')
    expect(items.filter(i => 'isGeneratingSuggestion' in i)).toEqual([])
  })

  it('卸载时后续段正卡在读账本（读盘不受取消管，收不了尾）：卸载不等它，自己清掉标记、重写待处理视图，文件里不留「正在生成」', async () => {
    const t = await boot()
    t.ctx.llmScript.push(conflictFound)
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    // 体检返回后，待处理视图的下一次替换是后续段写出标记；紧接着它重读这条冲突的账本文件，在这里挂住（只挂这一次）
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let markHeld!: () => void
    const held = new Promise<void>(resolve => { markHeld = resolve })
    let isArmed = false
    const ledgerDir = `${join(STATE_DIR, 'pending')}${sep}`
    fsTrace.hold = call => {
      if (call.startsWith('rename(') && call.includes(`${GUI_VIEW_FILES.pending}.tmp-`)) isArmed = true
      else if (isArmed && call.startsWith('readFile(') && call.includes(ledgerDir) && call.endsWith('.json)')) {
        isArmed = false
        fsTrace.hold = undefined
        markHeld()
        return gate
      }
      return undefined
    }
    try {
      await held
      // 前提：后续段挂住时，盘上的视图带着标记
      expect((await t.pendingView()).items.find(i => i.kind === 'conflict-horizontal')).toMatchObject({ isGeneratingSuggestion: true })

      await t.ctx.dispose()

      const items = (await t.pendingView()).items
      expect(items.map(i => i.kind)).toContain('conflict-horizontal')
      expect(items.filter(i => 'isGeneratingSuggestion' in i)).toEqual([])
    } finally {
      release()
    }
  })
})

/**
 * 语义扫描发给宿主 llm 的请求形状：只发一次、不进会话的辅助请求用宿主的 RequestUserInput
 * （只有 role + content，没有 id/source）。exec 里的假 agent 带 options.provider/model，
 * makeSemanticLlm 走三层解析的第二层拿到路由，才会真的调 stream。
 */
describe('语义扫描请求形状', () => {
  it.each([false, true])('语义检索开关为 %s 时，注册的体检工具按开关选取已有向量', async enabled => {
    const memoryRoot = await makeTmpRoot()
    const { records, source, seed } = checkupVectorFixture(localStateDir(memoryRoot))
    for (const r of records) await writeMemoryFile(memoryRoot, r)
    seed()
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base, tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    const search = { semantic: { ...source, enabled } }
    await apply(ctx as never, new Config({ memoryRoot, search, governance: { toolLoading: 'eager' } } as never))
    const session = { header: { id: 'sess-1', cwd: await makeTmpRoot() }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({ agent: { session, options: { provider: 'stub', model: 'test' } } as unknown as ToolRunContext['agent'] })
    await defs.get('memory_scan')!.execute({ scope: 'all', layers: 'semantic' }, exec)
    const batches = base.llmRequests.map(req => JSON.stringify(req.messages).match(/mem_(?:alpha|bravo|charlie)/g))
    expect(batches).toEqual(enabled ? [['mem_alpha', 'mem_charlie'], ['mem_bravo']] : [['mem_alpha', 'mem_bravo'], ['mem_charlie']])
  })

  it('memory_scan 语义层发出的 messages[0] 是 RequestUserInput：只有 role 与 content', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const cwd = await makeTmpRoot()
    await seedProjectMemory(memoryRoot, cwd)
    const session = { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({
      agent: { session, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    await defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec)

    expect(base.llmRequests).toHaveLength(1)
    const [request] = base.llmRequests
    expect(request).toMatchObject({ provider: 'deepseek', model: 'deepseek-chat' })
    const msg = request!.messages[0]
    expect(msg).toEqual({ role: 'user', content: [{ type: 'text', text: expect.stringContaining('id=mem_seed') }] })
    expect(msg).not.toHaveProperty('id')
    expect(msg).not.toHaveProperty('source')
  })

  it('流已吐出可解析 JSON 后以 error 收尾：按失败处理（重试一次后 semantic-failed），语义缓存保持原样', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const cwd = await makeTmpRoot()
    await seedProjectMemory(memoryRoot, cwd)
    const cacheId = scopeCacheKey({ kind: 'workspace', workspacePath: await realpath(cwd) }) // 无 workspaceRegistry 时规范化 cwd 即目录作用域
    const prior: ScanCacheEntry = {
      id: cacheId, scannedAt: 1, scope: await realpath(cwd),
      findings: [{
        type: 'conflict', layer: 'semantic', severity: 'critical', memoryIds: ['mem_a', 'mem_b'],
        summary: '先前缓存的冲突', suggestedAction: '裁决',
      }],
    }
    const cache = sidecarAt(memoryRoot).scanCache
    await cache.put(cacheId, prior)
    // 首次与重试都是：先吐完整 JSON，再以 error 终止（DeepSeek 适配器在 message_stop 前断流）
    const brokenStream = (): StreamChunk[] => [
      { type: 'text-delta', index: 0, text: '{"findings":[]}' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED', message: 'stream ended before message_stop' } } },
    ]
    base.llmScript.push(brokenStream(), brokenStream())

    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const session = { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({
      agent: { session, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    const out = await defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec) as { notes?: Array<{ code: string }> }

    expect(base.llmRequests).toHaveLength(2)
    expect(out.notes?.map(n => n.code)).toContain('semantic-failed')
    expect(await cache.get(cacheId)).toEqual(prior)
  })

  it('流以 aborted 收尾而 signal 未触发：按取消拒绝（AbortError、不重试），不当成功', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    base.llmScript.push([
      { type: 'text-delta', index: 0, text: '{"findings":[]}' },
      { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'request aborted' } } },
    ])
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const cwd = await makeTmpRoot()
    await seedProjectMemory(memoryRoot, cwd)
    const session = { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({
      agent: { session, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    await expect(defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec)).rejects.toMatchObject({ name: 'AbortError' })
    expect(base.llmRequests).toHaveLength(1)
    expect(await sidecarAt(memoryRoot).scanCache.get(scopeCacheKey({ kind: 'workspace', workspacePath: await realpath(cwd) }))).toBeUndefined()
  })

  it('用量取每条流最后一个 usage 块，宿主在出错收尾前报了用量的也计入；一次都没报时结果不带用量', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    base.llmScript.push(
      // 首次：报了用量后断流（error），进重试
      [
        { type: 'text-delta', index: 0, text: '{"findings":[]}' },
        { type: 'usage', usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000 } },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED', message: 'closed' } } },
      ],
      // 重试：两个 usage 块，以最后一个为准
      [
        { type: 'text-delta', index: 0, text: '{"findings":[]}' },
        { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
        { type: 'usage', usage: { inputTokens: 1000, outputTokens: 300, totalTokens: 2600 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    )
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const cwd = await makeTmpRoot()
    await seedProjectMemory(memoryRoot, cwd)
    const session = { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({
      agent: { session, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    const metered = await defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec) as { usageTokens?: number }
    expect(base.llmRequests).toHaveLength(2)
    expect(metered.usageTokens).toBe(4200 + 2600)

    // 脚本用完回默认流：没有 usage 块
    const silent = await defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec)
    expect(silent).not.toHaveProperty('usageTokens')
  })
})

/**
 * 指令文件按项目现读：apply() 把宿主的指令文件包接到体检上。全局层指到临时目录（DSH_HOME、DSH_AGENTS_HOME），
 * 项目层在会话 cwd 里放 AGENTS.md；断言发给模型的指令文件段和宿主函数直接取到的渲染一致。
 */
describe('指令文件：体检按项目读宿主的指令文件', () => {
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
  type ScanOut = { notes?: Array<{ code: string }> }

  async function boot() {
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = { ...base, tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } }, logger: { info() {}, warn() {}, error() {} } }
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const execIn = (cwd: string) => fakeExec({
      agent: { session: { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    const scan = async (cwd: string) => await defs.get('memory_scan')!.execute({ layers: 'semantic' }, execIn(cwd)) as ScanOut
    const confirm = async (args: unknown, cwd: string) => await defs.get('memory_confirm')!.execute(args, execIn(cwd))
    return { scan, confirm, memoryRoot, llmRequests: base.llmRequests }
  }
  /** prompt 里的指令文件段（记忆列表之前的部分）。 */
  const instructionPart = (user: string) => user.split('\n\n## 记忆列表')[0]!
  const promptOf = (request: { messages: unknown[] } | undefined) =>
    instructionPart((request?.messages[0] as { content: Array<{ text: string }> }).content[0]!.text)

  it('会话所在项目和全局层的两条规则原文都外发，提示词与读取结果一致且没有基线缺失或截断说明', async () => {
    const dshHome = process.env.DSH_HOME!
    await mkdir(dshHome, { recursive: true })
    await writeFile(join(dshHome, 'AGENTS.md'), '全局：注释用英文')
    const project = await realpath(await makeTmpRoot())
    await writeFile(join(project, 'AGENTS.md'), '项目：不要 mock 数据库')
    const { scan, llmRequests, memoryRoot } = await boot()
    await seedProjectMemory(memoryRoot, project)
    const out = await scan(project)
    const { loadBaselineInstructions } = await import('@deepseek-ai/dsh-agent-instructions')
    const direct = await loadBaselineInstructions({ cwd: project, maxBytes: INSTRUCTION_MAX_BYTES })
    expect(direct?.text).toContain('不要 mock 数据库')
    expect(direct?.text).toContain('注释用英文')
    expect(llmRequests).toHaveLength(1)
    const files = await createInstructionReader(() => import('@deepseek-ai/dsh-agent-instructions'))({ kind: 'workspace', workspacePath: project })
    expect(promptOf(llmRequests[0])).toBe(instructionPart(buildSemanticPrompt([], instructionPrompt(files), project).user))
    expect(promptOf(llmRequests[0])).toContain('全局：注释用英文')
    expect(promptOf(llmRequests[0])).toContain('项目：不要 mock 数据库')
    expect(out.notes?.map(n => n.code) ?? []).not.toContain('baseline-truncated')
    expect(out.notes?.map(n => n.code) ?? []).not.toContain('baseline-missing')
  })

  it('agent 裁决没有指纹的旧垂直条目「保留」：按这条全局记忆对应的全局层现算指纹记下', async () => {
    const dshHome = process.env.DSH_HOME!
    await mkdir(dshHome, { recursive: true })
    await writeFile(join(dshHome, 'AGENTS.md'), '全局：注释用英文')
    const { confirm, memoryRoot } = await boot()
    const ledger = new PendingDecisionsStore(sidecarAt(memoryRoot).pending)
    const { entry } = await ledger.upsert({ memoryIds: ['mem_seed'], workspaces: ['global'], baselineRef: 'AGENTS.md：注释语言', summary: '与全局指令矛盾' }, 1)
    expect(entry.fingerprint).toBeUndefined()
    await confirm({ action: 'resolve', decisionId: entry.id, verdict: 'keep-left' }, await realpath(await makeTmpRoot()))
    const settled = await ledger.listSettled()
    expect(settled.map(d => [d.id, d.settled?.verdict])).toEqual([[entry.id, 'keep-left']])
    expect(settled[0]!.fingerprint).toEqual(expect.any(String))
  })
})

describe('治理工具按需加载', () => {
  const ON_DEMAND = ['memory_confirm', 'memory_forget', 'memory_load_tools', 'memory_save', 'memory_search', 'memory_source']
  const EAGER = ['memory_confirm', 'memory_forget', 'memory_health', 'memory_promote', 'memory_save', 'memory_scan', 'memory_search', 'memory_snapshot', 'memory_source']
  const GOVERNANCE_OFF = ['memory_forget', 'memory_save', 'memory_search', 'memory_snapshot', 'memory_source']
  const LOADED = ['memory_health', 'memory_promote', 'memory_scan', 'memory_snapshot']
  type LoadOut = { kind: string; message: string }
  const memoryTools = (defs: Map<string, unknown>) => [...defs.keys()].filter(name => name.startsWith('memory_')).sort()

  type Setup = Awaited<ReturnType<typeof setup>>
  /** 宿主 agent 的替身：带自己作用域的 ctx.tools.register，同一作用域里重名注册直接抛错（宿主同样如此）。load 在这个 agent 里调一次入口。 */
  function scopedAgent(t: Setup, session: Session) {
    const scoped = new Map<string, ToolDef>()
    const agent = {
      session, options: {},
      ctx: {
        tools: {
          register: (def: ToolDef) => {
            if (scoped.has(def.name)) throw new Error(`tool "${def.name}" is already registered in this scope`)
            scoped.set(def.name, def)
            return () => { scoped.delete(def.name) }
          },
        },
      },
    }
    const exec = fakeExec({ agent } as never)
    return { agent, scoped, exec, load: async () => await t.tool('memory_load_tools').execute({}, exec) as LoadOut }
  }
  it('默认配置：五个工具加入口，没有快照、体检、健康分、提升', async () => {
    const t = await setup()
    expect(memoryTools(t.defs)).toEqual(ON_DEMAND)
  })

  it('调入口后四个工具注册进这个 agent 的作用域，health、snapshot 能调通，回执列出四个并写明下一步起可用；插件作用域里照旧没有', async () => {
    const t = await setup()
    const main = scopedAgent(t, t.session)
    const out = await main.load()
    expect(out.kind).toBe('loaded')
    expect(out.message).toContain('下一步')
    for (const name of LOADED) expect(out.message, name).toContain(name)
    expect([...main.scoped.keys()].sort()).toEqual(LOADED)
    expect(memoryTools(t.defs)).toEqual(ON_DEMAND)
    expect(await main.scoped.get('memory_health')!.execute({}, main.exec)).toMatchObject({ kind: 'single', score: expect.any(Number) })
    expect(await main.scoped.get('memory_snapshot')!.execute({ action: 'list' }, main.exec)).toMatchObject({ kind: 'listed' })
  })

  it('删掉的记忆，加载后能用快照工具恢复', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_gone', content: '误删的记忆' })
    const forgot = await t.tool('memory_forget').execute({ ids: ['mem_gone'], reason: '误删' }, t.exec) as { snapshotId: string }
    const main = scopedAgent(t, t.session)
    await main.load()
    expect(await main.scoped.get('memory_snapshot')!.execute({ action: 'restore', snapshotId: forgot.snapshotId }, main.exec)).toMatchObject({ restored: ['mem_gone'] })
  })

  it('拿不到会话的调用：报错，不加载', async () => {
    const t = await setup()
    await expect(t.tool('memory_load_tools').execute({}, fakeExec())).rejects.toThrow('拿不到会话')
  })

  it('同一 agent 再调一次入口：不报错、不再注册，回执是已加载', async () => {
    const t = await setup()
    const main = scopedAgent(t, t.session)
    await main.load()
    const again = await main.load()
    expect(again.kind).toBe('already-loaded')
    expect(again.message).toContain('已加载过')
    for (const name of LOADED) expect(again.message, name).toContain(name)
    expect([...main.scoped.keys()].sort()).toEqual(LOADED)
  })

  it('另一个 agent 里没有这四个工具，要自己调入口；子会话里 scan、promote、snapshot 只读拒绝，health 可用', async () => {
    const t = await setup()
    const main = scopedAgent(t, t.session)
    await main.load()
    const other = scopedAgent(t, hostSession('sess-other', { cwd: t.session.header.cwd }))
    expect(other.scoped.size).toBe(0)
    expect((await other.load()).kind).toBe('loaded')

    const childSession = hostSession('sess-child', { cwd: t.session.header.cwd, delegationDepth: 1, parentSession: 'sess-hot' as never })
    t.listeners.get('session/created')!(childSession)
    const child = scopedAgent(t, childSession)
    expect(child.scoped.size).toBe(0)
    expect((await child.load()).kind).toBe('loaded')
    expect(await child.scoped.get('memory_scan')!.execute({ layers: 'rule' }, child.exec)).toMatchObject({ code: 'subagent-readonly' })
    expect(await child.scoped.get('memory_promote')!.execute({ ids: ['mem_x'] }, child.exec)).toMatchObject({ code: 'subagent-readonly' })
    for (const args of [{ action: 'create' }, { action: 'list' }]) expect(await child.scoped.get('memory_snapshot')!.execute(args, child.exec)).toMatchObject({ code: 'subagent-readonly' })
    expect(await child.scoped.get('memory_health')!.execute({}, child.exec)).toMatchObject({ kind: 'single', score: expect.any(Number) })
  })

  it('全加载配置：九个工具都在，没有入口', async () => {
    const t = await setup({ governance: { toolLoading: 'eager' } })
    expect(memoryTools(t.defs)).toEqual(EAGER)
  })

  it('热更新：按需改全加载，四个工具进插件作用域、入口消失、agent 作用域的登记清空；改回来反过来', async () => {
    const t = await setup()
    const main = scopedAgent(t, t.session)
    await main.load()
    expect(await t.update({ governance: { toolLoading: 'eager' } })).toEqual([['governance', 'toolLoading']])
    expect(memoryTools(t.defs)).toEqual(EAGER)
    expect(main.scoped.size).toBe(0)

    await t.update({ governance: { toolLoading: 'on-demand' } })
    expect(memoryTools(t.defs)).toEqual(ON_DEMAND)
    // 切回按需后记账表也是空的：再调入口重新注册
    expect((await main.load()).kind).toBe('loaded')
    expect([...main.scoped.keys()].sort()).toEqual(LOADED)
  })

  it.each(['on-demand', 'eager'] as const)('治理关着（加载方式 %s）：没有入口，快照工具直接可用', async toolLoading => {
    const t = await setup({ governance: { enabled: false, toolLoading } })
    expect(memoryTools(t.defs)).toEqual(GOVERNANCE_OFF)
    expect(await t.tool('memory_snapshot').execute({ action: 'list' }, t.exec)).toMatchObject({ kind: 'listed' })
  })

  it('关掉治理：入口、confirm、agent 作用域里加载的四个工具都没了，快照工具改为直接可用；重开回到按需', async () => {
    const t = await setup()
    const main = scopedAgent(t, t.session)
    await main.load()
    await t.update({ governance: { enabled: false } })
    expect(memoryTools(t.defs)).toEqual(GOVERNANCE_OFF)
    expect(main.scoped.size).toBe(0)
    await t.update({ governance: { enabled: true } })
    expect(memoryTools(t.defs)).toEqual(ON_DEMAND)
  })

  it('治理和加载方式来回切换：每一步的工具清单都对，每个工具只注册一份', async () => {
    const t = await setup()
    const steps: Array<[{ enabled: boolean; toolLoading: string }, string[]]> = [
      [{ enabled: false, toolLoading: 'on-demand' }, GOVERNANCE_OFF],
      [{ enabled: false, toolLoading: 'eager' }, GOVERNANCE_OFF],
      [{ enabled: true, toolLoading: 'eager' }, EAGER],
      [{ enabled: false, toolLoading: 'eager' }, GOVERNANCE_OFF],
      [{ enabled: true, toolLoading: 'on-demand' }, ON_DEMAND],
      [{ enabled: true, toolLoading: 'eager' }, EAGER],
    ]
    for (const [governance, expected] of steps) {
      await t.update({ governance })
      expect(memoryTools(t.defs), JSON.stringify(governance)).toEqual(expected)
    }
  })

  it('agent 销毁后移出记账表，同一个 agent 再调入口重新注册；插件卸载时撤掉表里剩下的注册', async () => {
    const t = await setup()
    const main = scopedAgent(t, t.session)
    await main.load()
    // 宿主销毁 agent 时先撤掉它作用域里的注册，再发 agent/disposed
    main.scoped.clear()
    t.listeners.get('agent/disposed')!({ agent: main.agent })
    expect((await main.load()).kind).toBe('loaded')
    expect([...main.scoped.keys()].sort()).toEqual(LOADED)

    const other = scopedAgent(t, hostSession('sess-other', { cwd: t.session.header.cwd }))
    await other.load()
    await t.dispose()
    expect(main.scoped.size).toBe(0)
    expect(other.scoped.size).toBe(0)
  })
})
