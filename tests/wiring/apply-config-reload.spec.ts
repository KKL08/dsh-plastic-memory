import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import { apply, Config } from '../../src/index.ts'
import { vectorPath } from '../../src/vector/identity.ts'
import { VectorStore } from '../../src/vector/store.ts'
import { DIALOGUE_RECORDS_FILE } from '../../src/storage/paths.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { overflowLevel } from '../../src/snapshot.ts'
import { SnapshotCache } from '../../src/runtime.ts'
import { PRESET_SCENES } from '../../src/type-registry.ts'
import { STALENESS_NOTE } from '../../src/record-freshness.ts'
import { EVIDENCE_GUIDANCE, evidenceGuidance } from '../../src/evidence-guidance.ts'
import { GUI_VIEW_DIR, GUI_VIEW_FILES, pendingViewSchema, type PendingView } from '../../src/gui/contract.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { defaultJiebaLoader } from '../../src/search/jieba-segmenter.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { registerPluginCleanup, mockCtx, makeTmpRoot, seedProjectMemory, sidecarAt, globalViewsWritten } from '../helpers/plugin-host.ts'
import { RECONCILE_INTERVAL_MS } from '../../src/tools/dialogue-catchup.ts'
import { messageFrom, readUserTurn } from '../helpers/session-log.ts'
import { dialogueTimer, setup, globalView } from '../helpers/plugin-setup.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/fs-trace.ts')).traceFs(await importOriginal()))

registerPluginCleanup()

// 用户词典热生效的用例要真实 @node-rs/jieba（可选依赖没装上或平台二进制缺失时 skip）。
const hasRealJieba = await defaultJiebaLoader.importJieba().then(() => true, () => false)

/**
 * 配置热生效：宿主 Loader 只把 volatile 字段的新值写进运行中的引用、再向本插件发一次 loader/volatile-update
 * （载荷是变化路径的键数组），不重挂插件。这里用 setup() 返回的 update 当 Loader 的替身，其余全走 apply 注册出来的真实接线。
 */
describe('配置热生效（loader/volatile-update）', () => {
  const GOVERNANCE_TOOLS = ['memory_confirm', 'memory_health', 'memory_promote', 'memory_scan']
  const regulation = { label: '合规要求', description: '行业法规', whenToSave: '出现合规要求时', recall: 'core', decayDays: null, governancePriority: 'high' }

  /** 缺省设置（检索来源两者、记忆带原话开）下各档的下钻引导。 */
  const defaultGuidance = (level: 'strict' | 'active') => evidenceGuidance(level, { memoryQuotes: true, searchSource: 'both' })

  it('处理配置变化时出错（重注册工具时宿主抛错）：只记日志，监听器返回的 promise 不 reject（宿主发事件不接它）', async () => {
    const errors: unknown[][] = []
    let isRegisterBroken = false
    const base = mockCtx()
    const ctx = {
      ...base,
      logger: { info() {}, warn() {}, error: (...args: unknown[]) => { errors.push(args) } },
      tools: {
        register: (def: { name: string }) => {
          if (isRegisterBroken) throw new Error('宿主拒绝注册工具\napi_key＝TESTONLY12345678')
          return base.tools.register(def)
        },
      },
    }
    await apply(ctx as never, new Config({ memoryRoot: await makeTmpRoot() } as never))
    isRegisterBroken = true
    await expect(ctx.listeners.get('loader/volatile-update')!([['governance', 'enabled']])).resolves.toBeUndefined()
    expect(errors).toContainEqual(['[plastic-memory] 处理配置热更新出错:', expect.stringMatching(/^Error: 宿主拒绝注册工具 \[已隐藏\] +at [^\r\n]+$/)])
  })

  it('热更新换模型、关语义检索时，即使本次启动还没打开向量库也删除旧文件', async () => {
    const semantic = { enabled: true, model: 'a', baseUrl: 'http://localhost/v1' }
    const t = await setup({ search: { semantic } })
    const dir = localStateDir(t.memoryRoot)
    const next = { ...semantic, model: 'b' }
    for (const source of [semantic, next]) {
      const store = new VectorStore(dir, source)
      store.setMode({ dimensions: 2, sendDimensions: false })
      store.close()
    }
    await t.update({ search: { semantic: next } })
    await expect(stat(vectorPath(dir, semantic))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await stat(vectorPath(dir, next))).isFile()).toBe(true)
    await t.update({ search: { semantic: { ...next, enabled: false } } })
    await expect(stat(vectorPath(dir, next))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('热更新改向量维度就换文件，从没设过变成 0 也换；null 当没设过，不换', async () => {
    const semantic = { enabled: true, model: 'a', baseUrl: 'http://localhost/v1' }
    const t = await setup({ search: { semantic } })
    const dir = localStateDir(t.memoryRoot)
    const pathOf = (dimensions?: number) => vectorPath(dir, { ...semantic, dimensions })
    for (const dimensions of [undefined, 0, 256]) {
      const store = new VectorStore(dir, { ...semantic, dimensions })
      store.setMode({ dimensions: 2, sendDimensions: false })
      store.close()
    }
    const update = (dimensions: number | null) => t.update({ search: { semantic: { ...semantic, dimensions } } })
    expect(await update(null)).toEqual([['search', 'semantic', 'dimensions']])
    expect((await stat(pathOf())).isFile()).toBe(true)
    await update(0)
    await expect(stat(pathOf())).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await stat(pathOf(0))).isFile()).toBe(true)
    await update(256)
    await expect(stat(pathOf(0))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await stat(pathOf(256))).isFile()).toBe(true)
  })

  it('改上限、超限处理、溯源档位后，同一会话下一次组装就按新值（不等压缩）', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日' })
    const first = await t.withSessionView('write', t.assembleOnce)
    expect(first).toContain(defaultGuidance('strict'))
    expect(first).toContain('mem_k')
    await t.sessionView(v => expect(v).toMatchObject({ budget: 4000, overflowMode: 'relax', injectedIds: ['mem_k'], omittedCount: 0 }))
    expect(await t.assembleOnce()).toBe(first) // 没改配置：冻结快照不动

    const paths = await t.update({ snapshotTokenBudget: 1.5, snapshotOverflow: 'strict', evidenceLookup: 'active' })
    expect(paths).toEqual([['snapshotTokenBudget'], ['snapshotOverflow'], ['evidenceLookup']])
    const second = await t.withSessionView('write', t.assembleOnce)
    expect(second).toContain(defaultGuidance('active'))
    expect(second).not.toContain(defaultGuidance('strict'))
    expect(second).not.toContain('- [mem_k]') // 严格按 1.5 token 的上限：这条装不下
    // 上限是 number（配置就是 number），会话视图原样带出
    await t.sessionView(v => expect(v).toMatchObject({ budget: 1.5, overflowMode: 'strict', injectedIds: [], omittedCount: 1 }))
  })

  it('改记忆带原话或检索来源后，下一次组装换下钻引导的文案；不改设置时冻结的快照不动', async () => {
    // 从只查记忆、不带原话起步，逐个打开
    const t = await setup({ search: { source: 'memory', memoryQuotes: false } })
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日' })
    const first = await t.assembleOnce()
    expect(first).toContain(EVIDENCE_GUIDANCE.strict)
    expect(await t.assembleOnce()).toBe(first)

    expect(await t.update({ search: { source: 'memory', memoryQuotes: true } })).toEqual([['search', 'memoryQuotes']])
    const quoted = await t.assembleOnce()
    expect(quoted).toContain(evidenceGuidance('strict', { memoryQuotes: true, searchSource: 'memory' }))
    expect(quoted).not.toContain(EVIDENCE_GUIDANCE.strict)
    expect(await t.assembleOnce()).toBe(quoted)

    expect(await t.update({ search: { memoryQuotes: true, source: 'both' } })).toEqual([['search', 'source']])
    expect(await t.assembleOnce()).toContain(evidenceGuidance('strict', { memoryQuotes: true, searchSource: 'both' }))
  })

  it('改检索输出上限后，下一次 memory_search 按新值收尾，工具不重注册', async () => {
    // 没有裁剪服务：预算就是配置的上限
    const t = await setup({ search: { source: 'memory', outputCharBudget: 4000 } })
    for (let i = 0; i < 12; i++) await t.putGlobal({ id: `mem_b${String(i).padStart(2, '0')}`, content: '用来撑长度的说明文字。'.repeat(150), lastConfirmedAt: 10_000 - i })
    const searchTool = t.tool('memory_search')
    const search = async () => (await t.tool('memory_search').execute({ query: '', limit: 12 }, fakeExec()) as { budgetNote?: string }).budgetNote
    expect(await search()).toContain('本次输出上限 4000 字')

    expect(await t.update({ search: { source: 'memory', outputCharBudget: 6000 } })).toEqual([['search', 'outputCharBudget']])
    expect(await search()).toContain('本次输出上限 6000 字')
    expect(t.tool('memory_search')).toBe(searchTool)
  })

  it('检索输出上限改到宿主阈值允许的量以上：检索、设置页的查询都会调高宿主阈值，memory_health 只读不调', async () => {
    const eager = { governance: { toolLoading: 'eager' } }
    const pruner = (): { config: { thresholdChars: number } } => ({ config: Object.freeze({ thresholdChars: 8192 }) })
    const services = { toolResultPruner: pruner() }
    const t = await setup({ ...eager, search: { source: 'memory' } }, services)
    const state = async () => (await t.command('/memory search-output-state')).body.searchOutput
    expect(await state()).toEqual({ result: 'unneeded', effectiveChars: 7500 })
    expect(services.toolResultPruner.config.thresholdChars).toBe(8192)

    await t.update({ ...eager, search: { source: 'memory', outputCharBudget: 12_000 } })
    await t.tool('memory_health').execute({}, t.exec)
    expect(services.toolResultPruner.config.thresholdChars).toBe(8192)
    await t.tool('memory_search').execute({ query: '' }, t.exec)
    expect(services.toolResultPruner.config.thresholdChars).toBe(12_632)

    services.toolResultPruner = pruner()
    expect(await state()).toEqual({ result: 'ok', effectiveChars: 12_000 })
    expect(services.toolResultPruner.config.thresholdChars).toBe(12_632)
  })

  it.each(['检索', '设置页的查询'])('宿主阈值调不动，先跑%s：当场记一条日志，另一个再跑不重复记', async (first) => {
    const toolResultPruner = Object.freeze({ config: Object.freeze({ thresholdChars: 8192 }) })
    const t = await setup({ search: { source: 'memory', outputCharBudget: 12_000 } }, { toolResultPruner })
    const runs = [
      async () => { await t.tool('memory_search').execute({ query: '' }, t.exec) },
      async () => { expect((await t.command('/memory search-output-state')).body.searchOutput).toEqual({ result: 'failed', effectiveChars: 7782 }) },
    ]
    if (first === '设置页的查询') runs.reverse()
    const raiseWarnings = () => t.warnings.filter(w => w.includes('工具结果裁剪阈值'))
    for (const run of runs) {
      await run()
      expect(raiseWarnings()).toHaveLength(1)
    }
  })

  it('memory_health 按配置的检索输出上限判上限偏低，改了下一次就按新值', async () => {
    // 阈值 5000 推出 4750：配置 3000 时上限是用户自己设的，不列；改成 8000 后是阈值在压，列 4750
    const eager = { governance: { toolLoading: 'eager' } }
    const t = await setup({ ...eager, search: { outputCharBudget: 3000 } }, { toolResultPruner: { config: { thresholdChars: 5000 } } })
    const health = async () => (await t.tool('memory_health').execute({}, t.exec) as { lowSearchBudget?: unknown }).lowSearchBudget
    expect(await health()).toBeUndefined()

    expect(await t.update({ ...eager, search: { outputCharBudget: 8000 } })).toEqual([['search', 'outputCharBudget']])
    expect(await health()).toEqual({ thresholdChars: 5000, budgetChars: 4750 })
  })

  it('热更新后组装出的文本没变就不发：只在文本变了时恰好多一份', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日' })
    const first = await t.withSessionView('write', t.assembleOnce)
    expect(t.snapshotCount()).toBe(1)

    // 放宽上限：这条本来就装得下，文本不变；会话视图换成新上限，说明这次热更新确实重新组装过
    expect(await t.update({ snapshotTokenBudget: 8000 })).toEqual([['snapshotTokenBudget']])
    expect(await t.withSessionView('write', t.assembleOnce)).toBe(first)
    await t.sessionView(v => expect(v).toMatchObject({ budget: 8000, injectedIds: ['mem_k'] }))
    expect(t.snapshotCount()).toBe(1)

    expect(await t.update({ snapshotTokenBudget: 8000, evidenceLookup: 'active' })).toEqual([['evidenceLookup']])
    expect(await t.assembleOnce()).toContain(defaultGuidance('active'))
    expect(t.snapshotCount()).toBe(2)
    expect(await t.assembleOnce()).toContain(defaultGuidance('active'))
    expect(t.snapshotCount()).toBe(2)
  })

  it('改主题色、提升路径、体检灵敏度这类不进快照的设置：冻结快照不重建；改进快照的设置才重建', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日' })
    const first = await t.assembleOnce()
    // 盘上新增一条记忆（绕过 memory_save，不标过期）：快照只有重建时才会带上它
    await t.putGlobal({ id: 'mem_new', type: 'knowledge', name: '差旅标准', content: '差旅住宿每晚不超过 500 元', summary: '差旅标准' })

    expect(await t.update({
      accent: 'blue-whale',
      governance: { globalPromoteTarget: 'agents-md', health: { sensitivity: 'proactive' } },
      subagent: { maxSavesPerSession: 9 },
    })).toEqual([['governance', 'health', 'sensitivity'], ['governance', 'globalPromoteTarget'], ['subagent', 'maxSavesPerSession'], ['accent']])
    expect(await t.assembleOnce()).toBe(first)

    await t.update({ accent: 'blue-whale', governance: { globalPromoteTarget: 'agents-md', health: { sensitivity: 'proactive' } }, subagent: { maxSavesPerSession: 9 }, evidenceLookup: 'active' })
    expect(await t.assembleOnce()).toContain('mem_new')
  })

  it('改场景与自定义类型：memory_save 重注册（类型枚举重算），写时只认新场景，带入按类型池定义', async () => {
    const t = await setup({ template: 'coding' })
    await t.putGlobal({ id: 'mem_reg', type: 'regulation', content: '数据出境要先过安全评估', summary: '数据出境' })
    const saveDef = t.tool('memory_save')
    expect(saveDef.parameters.properties.type!.enum).toContain('procedure')
    expect(saveDef.parameters.properties.type!.enum).not.toContain('regulation')
    expect(await t.assembleOnce()).not.toContain('【记忆·合规要求】')
    await expect(t.save({ type: 'regulation', name: '合规', content: '某条合规' })).rejects.toThrow(/type/) // 宿主按枚举校验参数

    const scenes = { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference', 'decision', 'regulation'] } }
    expect(await t.update({ template: 'scene-1', customTypes: { regulation }, scenes })).toEqual([['template'], ['customTypes'], ['scenes']])
    const resaved = t.tool('memory_save')
    expect(resaved).not.toBe(saveDef)
    expect(resaved.parameters.properties.type!.enum).toEqual(['preference', 'decision', 'regulation'])
    expect(resaved.description).toContain('regulation（合规要求）')
    // 自定义类型是全文（core）：下一次组装就以完整正文带入；旧场景独有类型的记忆照常带入成员行
    await t.putGlobal({ id: 'mem_proc', type: 'procedure', name: '发版流程', summary: '发版步骤' })
    const switched = await t.assembleOnce()
    expect(switched).toContain('【记忆·合规要求】数据出境要先过安全评估')
    expect(switched).toMatch(/^- \[mem_proc\] 发版流程（发版步骤）/m)
    await expect(t.save({ type: 'procedure', name: '流程', content: '旧场景的类型' })).rejects.toThrow(/type/)
    await expect(t.save({ type: 'profile', name: '画像', content: '场景去掉的通用类型' })).rejects.toThrow(/type/)
    expect(await t.save({ type: 'decision', name: '定了用 A', content: '周会定了选型用 A 方案' })).toMatchObject({ kind: 'saved' })
  })

  it('类型配置变化：memory_search 注销再注册，types 说明换成新场景的类型', async () => {
    const t = await setup()
    const searchDef = t.tool('memory_search')
    expect(searchDef.parameters.properties.types!.description).not.toContain('regulation')
    const scenes = { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference', 'regulation'] } }
    await t.update({ template: 'scene-1', customTypes: { regulation }, scenes })
    const researched = t.tool('memory_search')
    expect(researched).not.toBe(searchDef)
    expect(researched.parameters.properties.types!.description).toContain('regulation（合规要求，通常已在开头带入）')
    expect(researched.parameters.properties.types!.description).not.toContain('procedure')
    // 只删预设类型也是类型键：说明里随之去掉
    await t.update({ template: 'coding' })
    expect(t.tool('memory_search').parameters.properties.types!.description).toContain('procedure')
    await t.update({ removedPresetTypes: ['procedure'] })
    expect(t.tool('memory_search').parameters.properties.types!.description).not.toContain('procedure')
  })

  it('改通用类型的说明和召回档位：类型表重建，memory_save 说明换成用户写的，memory_search 类型清单跟着档位变', async () => {
    const t = await setup()
    const saveDef = t.tool('memory_save')
    const searchDef = t.tool('memory_search')
    expect(searchDef.parameters.properties.types!.description).toContain('project（项目信息）')

    expect(await t.update({ builtinTypeOverrides: { project: { description: '我手上各件事的进度', recall: 'core' } } })).toEqual([['builtinTypeOverrides']])
    const resaved = t.tool('memory_save')
    expect(resaved).not.toBe(saveDef)
    expect(resaved.description).toContain('- project（项目信息）：我手上各件事的进度')
    expect(t.tool('memory_search').parameters.properties.types!.description).toContain('project（项目信息，通常已在开头带入）')
    // 召回改成全文：下一次组装就以完整正文带入
    await t.putGlobal({ id: 'mem_proj', type: 'project', name: '答辩提前', content: '答辩提前到 12 月 10 日', summary: '答辩提前' })
    expect(await t.assembleOnce()).toContain('【记忆·项目信息】答辩提前到 12 月 10 日')

    await t.update({ builtinTypeOverrides: {} })
    expect(t.tool('memory_save').description).not.toContain('我手上各件事的进度')
    expect(t.tool('memory_search').parameters.properties.types!.description).toContain('project（项目信息）')
  })

  it('类型表重建失败（自定义类型与内置重名）：memory_save 与 memory_search 都保持原样', async () => {
    const t = await setup()
    const saveDef = t.tool('memory_save')
    const searchDef = t.tool('memory_search')
    // decayDays 用数字：schema 把 null 当缺失必填值（同加载即抛错那条用例）
    await t.update({ customTypes: { profile: { ...regulation, decayDays: 90 } } })
    expect(t.tool('memory_save')).toBe(saveDef)
    expect(t.tool('memory_search')).toBe(searchDef)
  })

  it('切到只查记忆并关闭附原话后，后台保留旧记录，停止收录新消息', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
    try {
      const { timer, step } = dialogueTimer()
      const log = await readUserTurn()
      const t = await setup({}, { timer, sessionQuery: {
        listSessions: async () => [{ header: t.session.header, live: true }],
        readSession: async () => ({ ...log, session: t.session.header }),
      } })
      await seedProjectMemory(t.memoryRoot, t.session.header.cwd!)
      const dir = localStateDir(t.memoryRoot)
      await step()
      const db = new DatabaseSync(join(dir, DIALOGUE_RECORDS_FILE), { readOnly: true })
      try {
        const messages = () => db.prepare('SELECT text FROM segments ORDER BY seq').all()
        expect(messages()).toEqual([{ text: '记一下' }])
        await t.update({ search: { source: 'memory', memoryQuotes: false } })
        log.events.push({ type: 'turn/start', seq: 2, time: 2 }, messageFrom('user', 3, '新消息'))
        vi.advanceTimersByTime(RECONCILE_INTERVAL_MS)
        await step()
        expect(messages()).toEqual([{ text: '记一下' }])
        await t.update({ search: { source: 'both', memoryQuotes: false } })
        await step()
        expect(messages()).toEqual([{ text: '记一下' }, { text: '新消息' }])
      } finally {
        db.close()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('关掉原话检索（检索来源只查记忆、记忆不带原话）：memory_save 重注册，参数里没有 messageRef，说明不提它', async () => {
    const t = await setup()
    const saveDef = t.tool('memory_save')
    expect(Object.keys(saveDef.parameters.properties)).toContain('messageRef')

    expect(await t.update({ search: { source: 'memory', memoryQuotes: false } })).toEqual([['search', 'source'], ['search', 'memoryQuotes']])
    const off = t.tool('memory_save')
    expect(off).not.toBe(saveDef)
    expect(Object.keys(off.parameters.properties)).not.toContain('messageRef')
    expect(off.description).not.toContain('messageRef')
  })

  it('打开原话检索（只开记忆带原话）：memory_save 重注册，参数里出现 messageRef', async () => {
    const t = await setup({ search: { source: 'memory', memoryQuotes: false } })
    const saveDef = t.tool('memory_save')
    expect(Object.keys(saveDef.parameters.properties)).not.toContain('messageRef')
    expect(saveDef.description).not.toContain('messageRef')

    expect(await t.update({ search: { source: 'memory', memoryQuotes: true } })).toEqual([['search', 'memoryQuotes']])
    const on = t.tool('memory_save')
    expect(on).not.toBe(saveDef)
    expect(Object.keys(on.parameters.properties)).toContain('messageRef')
  })

  it('只变 governance.enabled：memory_search 不重注册', async () => {
    const t = await setup()
    const searchDef = t.tool('memory_search')
    await t.update({ governance: { enabled: false } })
    expect(t.tool('memory_search')).toBe(searchDef)
  })

  it('删掉预设类型：memory_save 重注册、不能再新增；已有记忆照常带入', async () => {
    const t = await setup({ template: 'coding' })
    await t.putGlobal({ id: 'mem_proc', type: 'procedure', name: '发版流程', summary: '发版步骤' })
    expect(await t.update({ template: 'coding', removedPresetTypes: ['procedure'] })).toEqual([['removedPresetTypes']])
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('procedure')
    await expect(t.save({ type: 'procedure', name: '流程', content: '删掉的预设' })).rejects.toThrow(/type/)
    expect(await t.assembleOnce()).toMatch(/^- \[mem_proc\] 发版流程（发版步骤）/m)
    await t.update({ template: 'coding', removedPresetTypes: [] })
    expect(t.tool('memory_save').parameters.properties.type!.enum).toContain('procedure')
  })

  /** 按 query（可带 types）检索，回命中的 id、类型和陈旧说明。 */
  const searchHits = async (t: Awaited<ReturnType<typeof setup>>, args: { query: string; types?: string[] }) =>
    ((await t.tool('memory_search').execute(args, fakeExec())) as { hits: Array<{ id: string; type: string; stalenessNote: string }> })
      .hits.map(h => ({ id: h.id, type: h.type, stalenessNote: h.stalenessNote }))
  const DAY_MS = 24 * 60 * 60 * 1000

  it('切场景后旧场景独有类型的记忆：不能再新增，照常带入、按类型和关键词都能搜到，中文名与衰退天数不变', async () => {
    const t = await setup({ template: 'coding' })
    // 可复用流程不设确认周期，切换场景后也不按未知类型标注
    await t.putGlobal({ id: 'mem_proc', type: 'procedure', name: '发版流程', content: '发版先跑测试再打包', summary: '发版步骤', lastConfirmedAt: Date.now() - 200 * DAY_MS })
    const before = await searchHits(t, { query: '发版', types: ['procedure'] })
    expect(before).toEqual([{ id: 'mem_proc', type: 'procedure', stalenessNote: '' }])

    await t.update({ template: 'scene-1', scenes: { ...PRESET_SCENES, 'scene-1': { label: '写作', types: ['preference', 'decision'] } } })
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('procedure')
    await expect(t.save({ type: 'procedure', name: '流程', content: '旧场景的类型' })).rejects.toThrow(/type/)
    expect(await t.assembleOnce()).toMatch(/^- \[mem_proc\] 发版流程（发版步骤）/m)
    expect(await searchHits(t, { query: '发版', types: ['procedure'] })).toEqual(before)
    expect(await searchHits(t, { query: '打包' })).toEqual(before)
  })

  it('当前场景去掉通用类型 profile：不能再新增，已有的画像照常带入、能搜到', async () => {
    const t = await setup({ template: 'coding' })
    await t.putGlobal({ id: 'mem_prof', type: 'profile', name: '常驻城市', content: '用户住在杭州，周末带孩子去西湖', summary: '住杭州' })
    await t.update({ template: 'scene-1', scenes: { ...PRESET_SCENES, 'scene-1': { label: '写作', types: ['preference', 'knowledge'] } } })
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('profile')
    await expect(t.save({ type: 'profile', name: '画像', content: '场景去掉的通用类型' })).rejects.toThrow(/type/)
    expect(await t.assembleOnce()).toContain('【记忆·用户画像】用户住在杭州，周末带孩子去西湖')
    expect((await searchHits(t, { query: '杭州', types: ['profile'] })).map(h => h.id)).toEqual(['mem_prof'])
  })

  it('删掉自建类型、选保留记忆：不能再新增；已有的照常带入、能搜到，类型显示英文名，按 90 天衰退', async () => {
    const scenes = { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference', 'regulation'] } }
    const t = await setup({ template: 'scene-1', customTypes: { regulation }, scenes })
    await t.putGlobal({ id: 'mem_reg', type: 'regulation', name: '数据出境', content: '数据出境要先过安全评估', summary: '数据出境', lastConfirmedAt: Date.now() - 100 * DAY_MS })
    expect(await t.assembleOnce()).toContain('【记忆·合规要求】数据出境要先过安全评估')
    // 删除前按自建定义不衰退
    expect(await searchHits(t, { query: '出境' })).toEqual([{ id: 'mem_reg', type: 'regulation', stalenessNote: '' }])

    // 保留记忆：只改配置，不动记忆
    await t.update({ template: 'scene-1', customTypes: {}, scenes: { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference'] } } })
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('regulation')
    await expect(t.save({ type: 'regulation', name: '合规', content: '删掉的类型' })).rejects.toThrow(/type/)
    const after = await t.assembleOnce()
    expect(after).not.toContain('合规要求')
    expect(after).toMatch(/^- \[mem_reg\] 数据出境/m)
    expect(await searchHits(t, { query: '出境', types: ['regulation'] })).toEqual([{ id: 'mem_reg', type: 'regulation', stalenessNote: expect.stringMatching(/\S/) }])
  })

  it('改场景、删类型、退回出厂场景：已有记忆文件逐字节不变', async () => {
    const t = await setup({ template: 'coding' })
    const seeds = [
      { id: 'mem_prof', type: 'profile', content: '用户住在杭州' },
      { id: 'mem_pref', type: 'preference', content: '测试里不要 mock 数据库' },
      { id: 'mem_proc', type: 'procedure', content: '发版先跑测试再打包' },
      { id: 'mem_ref', type: 'reference', content: '设计稿在共享盘' },
      { id: 'mem_reg', type: 'regulation', content: '数据出境要先过安全评估' },
    ]
    for (const s of seeds) await t.putGlobal(s)
    const files = seeds.map(s => join(t.memoryRoot, 'global', `${s.id}.md`))
    const read = () => Promise.all(files.map(f => readFile(f, 'utf8')))
    const before = await read()

    await t.assembleOnce()
    await t.update({ template: 'scene-1', customTypes: { regulation }, scenes: { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference', 'regulation'] } } })
    await t.assembleOnce()
    await t.update({ template: 'scene-1', customTypes: {}, scenes: { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference'] } } })
    await t.assembleOnce()
    await t.update({ template: 'coding', removedPresetTypes: ['procedure'] })
    await t.assembleOnce()
    await searchHits(t, { query: '测试' })
    expect(await read()).toEqual(before)
  })

  it('自定义类型只加进类型池不生效；勾进当前场景后不重启就能 memory_save', async () => {
    const t = await setup({ template: 'coding' })
    await t.update({ template: 'coding', customTypes: { regulation } })
    await expect(t.save({ type: 'regulation', name: '合规', content: '某条合规' })).rejects.toThrow(/type/)
    expect(await t.update({ template: 'coding', customTypes: { regulation }, scenes: { ...PRESET_SCENES, coding: { label: '编码', types: [...PRESET_SCENES.coding.types, 'regulation'] } } }))
      .toEqual([['scenes']])
    const saved = await t.save({ type: 'regulation', name: '数据出境', content: '数据出境要先过安全评估' })
    expect(saved).toMatchObject({ kind: 'saved' })
    const files = (await readdir(t.memoryRoot, { recursive: true })).filter(f => f.endsWith('.md') && !f.startsWith('.state'))
    const texts = await Promise.all(files.map(f => readFile(join(t.memoryRoot, f), 'utf8')))
    const written = texts.find(text => text.includes(`id: ${saved.record!.id}`))
    expect(written).toBeDefined()
    expect(written).toMatch(/^type: regulation$/m)
    expect(written).toContain('数据出境要先过安全评估')
  })

  it('退役的承诺记忆照常按原定义带入（全文、中文名），但办公场景不能再新增', async () => {
    const t = await setup({ template: 'office' })
    await t.putGlobal({ id: 'mem_promise', type: 'commitment', content: '周五前给客户回方案', summary: '周五回方案' })
    expect(await t.assembleOnce()).toContain('【记忆·承诺】周五前给客户回方案')
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('commitment')
    await expect(t.save({ type: 'commitment', name: '承诺', content: '下周交付' })).rejects.toThrow(/type/)
  })

  it('关闭体检：四个治理工具注销、治理类子命令返回 governance-disabled、其余照常；重开后恢复，记忆不变', async () => {
    const t = await setup({ governance: { toolLoading: 'eager' } })
    await t.putGlobal({ id: 'mem_keep', content: '一直都在的记忆' })
    const before = await readFile(join(t.memoryRoot, 'global', 'mem_keep.md'), 'utf8')
    expect([...t.defs.keys()]).toEqual(expect.arrayContaining(GOVERNANCE_TOOLS))

    expect(await t.update({ governance: { enabled: false, toolLoading: 'eager' } })).toEqual([['governance', 'enabled']])
    expect([...t.defs.keys()].sort()).toEqual(['memory_forget', 'memory_save', 'memory_search', 'memory_snapshot', 'memory_source'])
    for (const line of [
      '/memory resolve {"decisionId":"pd_x","verdict":"keep-left"}', '/memory undo {"decisionId":"pd_x"}',
      '/memory promote {"decisionId":"pd_x","target":"global"}', '/memory promote-memory {"memoryId":"mem_keep"}',
      '/memory keep-local {"decisionId":"pd_x"}',
      '/memory scan',
    ]) {
      expect(await t.command(line)).toMatchObject({ kind: 'error', body: { ok: false, code: 'governance-disabled' } })
    }
    // 超限提醒在体检关闭时照样入账，忽略它不属于治理动作
    expect((await t.command('/memory dismiss-overflow {"decisionId":"pd_x"}')).body).toMatchObject({ ok: false, code: 'not-found' })
    expect((await t.command('/memory info')).body).toMatchObject({ ok: true, cmd: 'info' })
    expect((await t.command('/memory refresh-views')).body).toEqual({ ok: true, cmd: 'refresh-views', memoryRoot: t.memoryRoot })
    expect((await t.command('/memory restore {"memoryId":"mem_keep"}')).body).toMatchObject({ ok: false, code: 'not-found' })
    // 「仍然有效」在体检关闭时照常可用：很久没确认的建议不靠模型，关闭时照样列出
    expect((await t.command('/memory confirm {"memoryId":"mem_none"}')).body).toMatchObject({ ok: false, code: 'not-found' })

    await t.update({ governance: { enabled: true, toolLoading: 'eager' } })
    expect([...t.defs.keys()]).toEqual(expect.arrayContaining(GOVERNANCE_TOOLS))
    expect((await t.command('/memory resolve {"decisionId":"pd_x","verdict":"keep-left"}')).body).toMatchObject({ ok: false, code: 'not-found' })
    expect(await readFile(join(t.memoryRoot, 'global', 'mem_keep.md'), 'utf8')).toBe(before)
  })

  it('配置热更新之后重写一遍全局视图', async () => {
    const t = await setup()
    // 文件出现不代表启动写入收尾；刷新命令排在写入器队列后面，等整次写入结束再删目录。
    await t.command('/memory refresh-views')
    await rm(join(t.memoryRoot, GUI_VIEW_DIR), { recursive: true })
    await t.update({ governance: { health: { sensitivity: 'proactive' } } })
    for (const file of Object.values(GUI_VIEW_FILES)) await stat(join(t.memoryRoot, GUI_VIEW_DIR, file))
  })

  it('配置热更新一次：每个全局视图文件恰好替换一次（在文件系统边界数 rename）', async () => {
    const t = await setup()
    const viewDir = join(t.memoryRoot, GUI_VIEW_DIR)
    fsTrace.calls = []
    fsTrace.on = true
    try {
      await t.update({ governance: { health: { sensitivity: 'proactive' } } })
    } finally {
      fsTrace.on = false
    }
    const replaced = (file: string) => fsTrace.calls.filter(c => c.startsWith(`fs/promises.rename(${join(viewDir, file)}.tmp-`)).length
    expect(Object.fromEntries(Object.values(GUI_VIEW_FILES).map(f => [f, replaced(f)]))).toEqual(Object.fromEntries(Object.values(GUI_VIEW_FILES).map(f => [f, 1])))
  })

  // 观察切法：查询「插件记忆」，记录只写了「插件的记忆」。只用主词典时查询切成 插件 / 记忆，记录全命中；
  // 用户词典加了「插件记忆」后查询多出这个整词，记录只部分命中，结果带 or-fallback。
  it.skipIf(!hasRealJieba)('改 search.userDictionaryPath：下一次 memory_search 按新词典切分，清空回到只用主词典', async () => {
    const t = await setup()
    const dict = join(t.memoryRoot, 'user.dict.txt')
    await writeFile(dict, '插件记忆 10 n\n')
    await t.putGlobal({ id: 'mem_plugin', content: '插件的记忆放在这里' })
    const search = () => t.tool('memory_search').execute({ query: '插件记忆' }, fakeExec()) as Promise<{ hits: Array<{ id: string }>; noteCode?: string }>

    expect(await search()).toMatchObject({ hits: [{ id: 'mem_plugin' }] })
    expect((await search()).noteCode).toBeUndefined()

    expect(await t.update({ search: { userDictionaryPath: dict } })).toEqual([['search', 'userDictionaryPath']])
    expect(await search()).toMatchObject({ hits: [{ id: 'mem_plugin' }], noteCode: 'or-fallback' })

    expect(await t.update({})).toEqual([['search', 'userDictionaryPath']])
    expect((await search()).noteCode).toBeUndefined()
  })

  it('快照来历：首次冻结是对话开始时；失败的压缩不改；配置热更新后文本变了是对话中重新带入；成功压缩后重建是压缩后，压缩前新写入的进了带入', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_p', type: 'preference', content: '测试里不要 mock 数据库' })
    await t.withSessionView('write', t.assembleOnce)
    await t.sessionView(v => expect(v).toMatchObject({ origin: 'start', coreIds: ['mem_p'], injectedIds: ['mem_p'] }))
    const saved = await t.withSessionView('write', () => t.save({ type: 'project', name: '冻结到 3 月', content: 'merge freeze 到 3 月 5 日' }))
    const id = saved.record!.id

    // 失败的压缩不标过期、不重建，视图还是首次冻结那份
    await t.withSessionView('unchanged', () => {
      t.endCompaction(4_000, 'summarizer failed')
      return t.assembleOnce()
    })
    const unchanged = await t.sessionView(v => expect(v).toMatchObject({ origin: 'start', savedIds: [id] }))
    expect(unchanged.compactedAt).toBeUndefined()

    // 配置热更新重建：期间新记了一条，文本变了要补发，来历是对话中重新带入
    await t.update({ evidenceLookup: 'active' })
    await t.withSessionView('write', t.assembleOnce)
    await t.sessionView(v => {
      expect(v).toMatchObject({ origin: 'refreshed', savedIds: [id] })
      expect(v.compactedAt).toBeUndefined()
    })

    t.endCompaction(5_000)
    await t.withSessionView('write', t.assembleOnce)
    await t.sessionView(v => {
      expect(v).toMatchObject({ origin: 'compacted', compactedAt: 5_000, savedIds: [id] })
      expect(v.injectedIds).toContain(id)
    })
  })

  it('调高上限：超限提醒当场按新上限重算（不等下一次组装），用量回到上限以内就了结，视图跟着重写', async () => {
    const t = await setup({ snapshotTokenBudget: 20 })
    await t.putGlobal({ id: 'mem_long', type: 'preference', name: '长偏好', summary: '长偏好', content: '回答先给结论再讲理由，'.repeat(30) })
    await globalViewsWritten(() => t.withSessionView('write', t.assembleOnce))
    const { usedTokens, workspacePath } = await t.sessionView(v => expect(v.usedTokens).toBeGreaterThan(40))
    await globalView(t, 'pending', pendingViewSchema, v => expect(v.items.map(i => i.kind)).toEqual(['overflow']))
    const readNow = async <T>(name: keyof typeof GUI_VIEW_FILES, schema: { parse(v: unknown): T }) =>
      schema.parse(JSON.parse(await readFile(join(t.memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES[name]), 'utf8')))

    // 还超，但档位按新上限算：用量约为新上限的 1.1 倍，落在第 1 档
    const mid = Math.ceil(usedTokens / 1.1)
    await t.update({ snapshotTokenBudget: mid })
    const expected = overflowLevel('relax', usedTokens, mid)!
    expect((await readNow('pending', pendingViewSchema)).items).toEqual([
      expect.objectContaining({ kind: 'overflow', mode: 'relax', tier: expected.tier, workspacePath }),
    ])
    expect(expected.tier).toBe(1)

    await t.update({ snapshotTokenBudget: usedTokens + 1000 })
    const pending = await readNow('pending', pendingViewSchema)
    expect([pending.items, pending.dot]).toEqual([[], 'none'])
    expect(await new PendingDecisionsStore(sidecarAt(t.memoryRoot).pending).listOverflow()).toEqual([])
  })

  it('一次热更新既要重注册工具又改了上限：工具都重注册完，才重算超限提醒', async () => {
    const t = await setup({ snapshotTokenBudget: 20 })
    const registered = vi.spyOn(t.defs, 'set')
    const resynced = vi.spyOn(SnapshotCache.prototype, 'resyncOverflow')
    try {
      await t.update({ snapshotTokenBudget: 4000, template: 'coding', governance: { toolLoading: 'eager' }, search: { source: 'memory' } })
      expect(new Set(registered.mock.calls.map(([name]) => name))).toEqual(new Set([
        'memory_save', 'memory_search', 'memory_confirm', 'memory_snapshot', 'memory_scan', 'memory_health', 'memory_promote',
      ]))
      expect(resynced).toHaveBeenCalledTimes(1)
      expect(Math.max(...registered.mock.invocationCallOrder)).toBeLessThan(resynced.mock.invocationCallOrder[0]!)
    } finally {
      resynced.mockRestore()
    }
  })

  it('改体检灵敏度、提升的默认目标后，下一次 memory_health、memory_promote 按新值，工具不重注册', async () => {
    const t = await setup({ governance: { toolLoading: 'eager' } })
    for (const id of ['mem_left', 'mem_right']) await t.putGlobal({ id })
    await new PendingDecisionsStore(sidecarAt(t.memoryRoot).pending)
      .upsert({ memoryIds: ['mem_left', 'mem_right'], summary: '两条矛盾', workspaces: ['global', 'global'], fingerprint: 'fp' }, Date.now() - 5 * DAY_MS)
    const [health, promoteTool] = [t.tool('memory_health'), t.tool('memory_promote')]
    const advice = async () => (await t.tool('memory_health').execute({}, t.exec) as { recommendation: string }).recommendation
    const promote = async (name: string) => {
      const { record } = await t.save({ name, type: 'preference', content: `${name}的正文` })
      return (await t.tool('memory_promote').execute({ ids: [record!.id] }, t.exec) as { promoted: Array<{ target: string }> }).promoted.map(p => p.target)
    }
    expect(await advice()).not.toContain('冲突挂起超')
    expect(await promote('回答风格')).toEqual(['global'])

    expect(await t.update({ governance: { toolLoading: 'eager', health: { sensitivity: 'proactive' }, globalPromoteTarget: 'agents-md' } }))
      .toEqual([['governance', 'health', 'sensitivity'], ['governance', 'globalPromoteTarget']])
    expect(await advice()).toContain('1 条冲突挂起超 3 天')
    expect(await promote('提交信息的写法')).toEqual(['agents-md'])
    expect(t.tool('memory_health')).toBe(health)
    expect(t.tool('memory_promote')).toBe(promoteTool)
  })

  it('改通用类型的确认周期：带入和检索的可能过时说明、待处理的很久没确认都按新周期', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_proj', type: 'project', name: '答辩提前', content: '答辩提前到 12 月 10 日', summary: '答辩提前', lastConfirmedAt: Date.now() - 31 * DAY_MS })
    const staleIds = (v: PendingView) => v.items.flatMap(i => i.kind === 'advice' && i.type === 'stale' ? i.memories.map(m => m.id) : [])
    // 出厂 30 天：31 天没确认就算很久没确认（注入里在主题行上计数）
    expect(await t.assembleOnce()).toContain('### 未整理（1 条，其中 1 条很久未确认）')
    expect(await searchHits(t, { query: '答辩' })).toEqual([{ id: 'mem_proj', type: 'project', stalenessNote: STALENESS_NOTE(31) }])
    await t.command('/memory refresh-views')
    await globalView(t, 'pending', pendingViewSchema, v => expect(staleIds(v)).toEqual(['mem_proj']))

    expect(await t.update({ builtinDecayDays: { project: 60 } })).toEqual([['builtinDecayDays']])
    await globalView(t, 'pending', pendingViewSchema, v => expect(staleIds(v)).toEqual([]))
    const after = await t.assembleOnce()
    expect(after).toContain('[mem_proj]')
    expect(after).toContain('### 未整理（1 条）')
    expect(await searchHits(t, { query: '答辩' })).toEqual([{ id: 'mem_proj', type: 'project', stalenessNote: '' }])

    // 调短到 5 天：知识类 10 天没确认也算很久没确认
    await t.putGlobal({ id: 'mem_know', type: 'knowledge', name: '报销截止', content: '报销每月 25 日截止', summary: '报销截止', lastConfirmedAt: Date.now() - 10 * DAY_MS })
    await t.update({ builtinDecayDays: { project: 60, knowledge: 5 } })
    await globalView(t, 'pending', pendingViewSchema, v => expect(staleIds(v)).toEqual(['mem_know']))
    expect(await searchHits(t, { query: '报销' })).toEqual([{ id: 'mem_know', type: 'knowledge', stalenessNote: STALENESS_NOTE(10) }])
  })
})
