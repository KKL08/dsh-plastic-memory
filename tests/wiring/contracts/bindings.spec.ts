import { sourceHost } from '../../helpers/source-host.ts'
import { describe, expect, it } from 'vitest'
import { fakeExec } from '../../helpers/exec.ts'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { validateJsonSchemaValue, type JsonSchemaNode, type ToolDefinition } from '@deepseek-ai/dsh-tools'

import { createSaveTool } from '../../../src/tools/save-tool.ts'
import { createSearchTool } from '../../../src/tools/search-tool.ts'
import { createForgetTool } from '../../../src/tools/forget-tool.ts'
import { createConfirmTool } from '../../../src/tools/confirm-tool.ts'
import { createScanTool } from '../../../src/tools/scan-tool.ts'
import { createHealthTool } from '../../../src/tools/health-tool.ts'
import { createPromoteTool } from '../../../src/tools/promote-tool.ts'
import { createSnapshotTool } from '../../../src/tools/snapshot-tool.ts'
import { createSourceTool } from '../../../src/tools/source-tool.ts'

import { MemoryStore } from '../../../src/store.ts'
import { PendingDecisionsStore } from '../../../src/governance/decisions.ts'
import { SnapshotStore } from '../../../src/governance/snapshots.ts'
import { buildTypeRegistry, BUILTIN_TYPES, PRESET_TYPES, RETIRED_TYPES } from '../../../src/type-registry.ts'
import { runSavePipeline, type PipelineResult } from '../../../src/pipeline.ts'
import type { MemorySnapshot, PendingDecision, ScanCacheEntry } from '../../../src/governance/schema.ts'
import type { MemoryRecord } from '../../../src/record-schema.ts'
import { InMemoryTable } from '../../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../../helpers/in-memory-kv.ts'
import { confirmCodeOf } from '../../helpers/global-confirm.ts'
import { noInstructions } from '../../helpers/instructions.ts'
import { userTurnLog } from '../../helpers/session-log.ts'
import { guideBlock, saveGuideOf } from '../../helpers/save-guide.ts'

/**
 * 九个工具绑定层（src/tools/*-tool.ts）的契约测试。纯逻辑在 src/tools/<x>.ts 有独立单测；
 * 这里守的是 defineTool 把逻辑接到框架这一层，以及"结果必须是无损 JSON"这条契约。
 * 本文件用真实 defineTool 构造每个工具，喂典型参数，对每个工具独立断言三件事：
 *   (a) 参数 DSL 校验——合法参数过、非法（缺必填 / 违枚举 / 错类型）拒；
 *   (b) execute 结果过宿主同款深度校验 snapshotJsonValue(result) !== undefined；
 *   (c) render 返回非空 ContentBlock[]，且每块过 snapshotJsonValue。
 *
 * 关于 (a) 的取材：dsh 不把作者面的 ParameterSchemaSpec 挂到定义上，defineTool 编译后
 * 只在 def.parameters 上留下等价的 JSON Schema。故用 dsh 自带的 validateJsonSchemaValue
 * 直接校验 def.parameters（宿主发给模型、并据以校验入参的同一份 schema），而不是另造校验器。
 *
 * 契约说明：宿主用 snapshotJsonValue 深校验每个工具结果，任何含 undefined / 非纯对象 /
 * NaN 的值都会被判为不可无损序列化。memory_snapshot 的 show 在被引用记录已从存储硬移除时，
 * diff 条目会带 current: undefined；toToolOutput 出口把结果收成无损 JSON，(b) 钉住这一点。
 * 其余工具的结果在运行时本就不含 undefined（可选字段用条件展开省略、除法有兜底）。
 */

const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const NOW = 1_000_000
/** 绑定层 execute 只从 exec 读 signal（scan）或转交给 host；最小桩即可。 */
const exec = fakeExec()
const jsonOk = (v: unknown): boolean => snapshotJsonValue(v) !== undefined
const schemaOf = (tool: ToolDefinition): JsonSchemaNode => tool.parameters as unknown as JsonSchemaNode

function record(partial: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: 'mem_' + Math.random().toString(36).slice(2), name: '条目', type: 'knowledge', scope: 'global',
    tags: [], content: '内容', summary: '摘要',
    source: { sessionId: 's', eventRange: [0, 1], sourceMode: 'user-explicit' },
    createdAt: 1, updatedAt: 1, lastConfirmedAt: 1, lastRecalledAt: null,
    recallCount: 0, status: 'active', confidence: 0.9, ...partial,
  }
}

/** 断言 render 投影非空且每块无损 JSON——(c) 的共用体。 */
function expectRenderClean(tool: ToolDefinition, args: unknown, value: unknown): void {
  const blocks = tool.output.render(args as never, value as never)
  expect(Array.isArray(blocks)).toBe(true)
  expect(blocks.length).toBeGreaterThan(0)
  for (const block of blocks) expect(jsonOk(block)).toBe(true)
}

// ---------------------------------------------------------------------------
// memory_save
// ---------------------------------------------------------------------------
describe('memory_save 绑定', () => {
  const makeTool = (store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())) => createSaveTool({
    store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()),
    host: { saveContextOf: async () => ({ workspacePath: '/proj', session: { id: 's', lastSeq: 1 } }), readSessionLog: userTurnLog },
  })
  const legal = { action: 'create', name: '标题', type: 'preference', scope: 'global', content: '内容', summary: '摘要', sourceMode: 'user-explicit' }

  const describedParam = (name: string) => (schemaOf(makeTool()) as { properties: Record<string, { description?: string }> }).properties[name]!.description

  const block = (heading: string) => guideBlock(saveGuideOf(registry), heading)

  it('content 的参数说明讲 update 时替换全文；正文写法在保存说明里：结论在前、补充接在句号后、第三人称写明主体、没看过对话也能懂、名称数字照原样、只写有依据的、不写很快过时的细节', () => {
    expect(describedParam('content')).toMatch(/update 时替换全部旧正文/)
    expect(describedParam('edits')).toMatch(/update 时用它只改几处/)
    const writing = block('正文怎么写：')
    for (const rule of ['先写结论', '接在句号后', '第三人称，写明主体', '「用户」', '没看过对话的人也能读懂', '人名、数字、命令、路径照原样写', '只写有依据的内容，不替用户编理由', '行号、临时路径', '记下的时间和经过由插件记录']) {
      expect(writing, rule).toContain(rule)
    }
  })

  it('supersedes 的参数说明：新建时填被整个接替的旧记忆 id；记过的事状态变了更新那条', () => {
    const supersedes = describedParam('supersedes')!
    expect(supersedes).toMatch(/^新建时用/)
    expect(supersedes).toContain('整个接替')
    expect(block('一条记忆记多少')).toMatch(/记过的事状态变了[^\n]*更新那条/)
  })

  it('related 与 premises 的参数说明：都是追加、不删已有；补挂时不带 change', () => {
    expect(describedParam('related')).toContain('追加在已有的后面')
    expect(block('怎么调用：')).toMatch(/只添加 related、premises[^\n]*不带 change/)
    const premises = describedParam('premises')!
    expect(premises).toContain('前提')
    expect(premises).toContain('追加在已有的后面')
  })

  it('summary 与 tags 分工：summary 一句话说清讲什么，tags 只写文本里没有的检索词', () => {
    for (const rule of ['一句话说清讲什么', '不重复 name']) expect(describedParam('summary'), rule).toContain(rule)
    for (const rule of ['正文、name、summary 里没有', '同义词', '缩写']) expect(describedParam('tags'), rule).toContain(rule)
  })

  it('参数表里不列 confidence；被拦下后要填的 allowSecret、force、confirmGlobal 都列，都不是必填', () => {
    const { properties, required } = schemaOf(makeTool()) as { properties: Record<string, { type?: string }>; required: string[] }
    expect(Object.keys(properties)).not.toContain('confidence')
    expect(properties).toMatchObject({ allowSecret: { type: 'boolean' }, force: { type: 'boolean' }, confirmGlobal: { type: 'string' } })
    for (const name of ['allowSecret', 'force', 'confirmGlobal']) expect(required, name).not.toContain(name)
    expect(Object.keys(properties)).toHaveLength(24) // 原话检索关着；开着时多 messageRef
  })

  it('force、confirmGlobal 的参数说明：被拦下之后才用，填什么', () => {
    for (const part of ['拦下', 'true']) expect(describedParam('force'), part).toContain(part)
    for (const part of ['拦下', '确认码']) expect(describedParam('confirmGlobal'), part).toContain(part)
  })

  it('confidence、force、confirmGlobal 传了生效：把握按给的存，几乎一样的按 force 存下，全局记忆按确认码改', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const tool = makeTool(store)
    const args = { ...legal, scope: 'workspace', name: '提交语言', content: '提交信息用英文', summary: '提交用英文' }
    expect(validateJsonSchemaValue(schemaOf(tool), { ...args, confidence: 0.4, force: true, confirmGlobal: '0001' })).toEqual([])
    expect(await tool.execute({ ...args, confidence: 0.4 }, exec)).toMatchObject({ kind: 'saved', record: { confidence: 0.4 } })
    expect(await tool.execute(args, exec)).toMatchObject({ kind: 'duplicate-suspected' })
    expect(await tool.execute({ ...args, force: true }, exec)).toMatchObject({ kind: 'saved' })
    await store.put(record({ id: 'mem_g', scope: 'global', content: '端口 3000' }))
    const update = { action: 'update', id: 'mem_g', change: 'correct', sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '8080' }] }
    const guided = await tool.execute(update, exec) as unknown as PipelineResult
    expect(await tool.execute({ ...update, confirmGlobal: confirmCodeOf(guided) }, exec)).toMatchObject({ kind: 'updated', record: { content: '端口 8080' } })
  })

  it.each([['confidence', '0.4'], ['force', 'yes'], ['confirmGlobal', 1234]])('参数类型填错报类型错：%s', async (name, value) => {
    await expect(makeTool().execute({ ...legal, [name]: value }, exec)).rejects.toThrow(name)
  })

  it('sourceMode 的参数说明逐一定义五种来源，推断链上有一步是推出来的就填 agent-inferred', () => {
    const d = describedParam('sourceMode')!
    for (const mode of ['user-explicit', 'agent-action-confirmed', 'user-behavior', 'environment-observed', 'agent-inferred']) expect(d, mode).toMatch(new RegExp(`${mode}：[^。]+。`))
    expect(d).toMatch(/agent-inferred：中间有一步是你推出来的/)
  })

  it('有效期的参数说明：什么时候填、两种写法、到点前和过期后搜不到、截止时间传空字符串清除', () => {
    const from = describedParam('validFrom')!
    expect(from).toContain('用户说了从什么时候起才成立时填')
    expect(from).toContain('"YYYY-MM-DD HH:mm"')
    expect(from).toContain('"YYYY-MM-DD"')
    expect(from).toContain('到点前搜不到')
    const to = describedParam('validTo')!
    for (const rule of ['用户给了截止时间', '确定的到期日才填', '格式同 validFrom', '过期后搜不到', 'update 传 "" 清除']) expect(to, rule).toContain(rule)
  })

  it('有效期参数是字符串：数字毫秒在 schema 层就不收', () => {
    const schema = schemaOf(makeTool())
    expect(validateJsonSchemaValue(schema, { ...legal, validFrom: '2026-11-01', validTo: '2099-11-05 18:00' })).toEqual([])
    expect(validateJsonSchemaValue(schema, { ...legal, validTo: 4_102_444_800_000 }).length).toBeGreaterThan(0)
  })

  it('(a) 合法参数过、缺必填拒', () => {
    const tool = makeTool()
    expect(validateJsonSchemaValue(schemaOf(tool), legal)).toEqual([])
    // 缺 name/type/scope/content/summary/sourceMode 等必填
    expect(validateJsonSchemaValue(schemaOf(tool), { action: 'create' }).length).toBeGreaterThan(0)
  })

  it('(b) execute 结果无损 JSON', async () => {
    const result = await makeTool().execute(
      { ...legal, scope: 'workspace', name: 'commit 语言', content: 'commit 用英文', summary: 'commit 英文' }, exec)
    expect((result as { kind: string }).kind).toBe('saved')
    expect(jsonOk(result)).toBe(true)
  })

  it('(c) render 块无损 JSON', async () => {
    const tool = makeTool()
    const result = await tool.execute({ ...legal, scope: 'workspace', name: 't', content: 'c', summary: 's' }, exec)
    expectRenderClean(tool, {}, result)
  })
})

// ---------------------------------------------------------------------------
// memory_search
// ---------------------------------------------------------------------------
describe('memory_search 绑定', () => {
  async function seededTool() {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const r = await runSavePipeline({
      action: 'create', name: '认证位置', type: 'knowledge', scope: 'workspace',
      content: '认证逻辑在 src/auth.ts', summary: 'auth 位置', tags: ['auth'], sourceMode: 'user-explicit', force: true,
    }, { store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), workspacePath: '/proj', session: { id: 's', lastSeq: 1 } })
    if (r.kind !== 'saved') throw new Error(r.kind)
    return createSearchTool({ store, registry, host: { contextOf: async () => ({ workspacePath: '/proj', session: { id: 's', lastSeq: 1 } }) } })
  }

  it('工具描述开头讲清它管什么、和 grep 怎么分工，再分段讲几种查法、查询写法和原话（换行保留）；不限词数，搜几次由模型判断', async () => {
    const tool = await seededTool()
    const d = tool.description
    expect(d.split('\n')[0]).toMatch(/^查长期记忆（本项目和全局）和本项目过往对话的原话/)
    expect(d.split('\n')[0]).toMatch(/代码和项目文件用 grep[^。]*已删除和别的项目的记忆[^。]*不排序/)
    const sections = ['\n\n几种查法：\n', '\n\n查询写法：\n', '\n\n原话：\n'].map(h => d.indexOf(h))
    expect(sections.every(i => i > 0), JSON.stringify(sections)).toBe(true)
    expect([...sections].sort((a, b) => a - b)).toEqual(sections)
    expect(d).not.toMatch(/\d 到 \d 个/)
    expect(d).toMatch(/- 写要找的那段内容里会一起出现的几个词，空格分开/)
    expect(d).toMatch(/索引里的说法、用户这次的说法、意思相近的写法、另一种语言，各搜一次/)
    expect(d).toContain('中英文写法不互通')
    expect(d).toMatch(/搜几次、什么时候停，看结果是否已经回答了问题/)
    expect(d).not.toContain('点名')
    const query = (schemaOf(tool) as { properties: Record<string, { description?: string }> }).properties.query!
    expect(query.description).toContain('空格分隔的关键词')
    expect(query.description).not.toMatch(/\d 到 \d 个/)
    expect(query.description).not.toContain('/')
    expect(query.description).not.toContain('点名')
    // 参数说明讲清关键词比对哪些字段：也比对主题名和状态变化时记下的旧说法
    expect(query.description).toContain('比对记忆的名称、摘要、标签、正文、主题名，以及状态变化时记下的旧说法')
  })

  describe('types 参数说明从类型表生成', () => {
    // 两三类的假场景：不依赖内置类型的名字，也用来断言说明里没有写死的类型名
    const sceneRegistry = (types: string[]) => buildTypeRegistry({
      template: 'trial',
      customTypes: {
        alpha: { label: '甲类', description: '甲', whenToSave: '甲', howToUse: '甲', recall: 'core', decayDays: null, governancePriority: 'low' },
        beta: { label: '乙类', description: '乙', whenToSave: '乙', howToUse: '乙', recall: 'search', decayDays: 30, governancePriority: 'high' },
        gamma: { label: '丙类', description: '丙', whenToSave: '丙', howToUse: '丙', recall: 'passive', decayDays: null, governancePriority: 'medium' },
      },
      scenes: { trial: { label: '试验', types } },
    })
    const toolWith = (types: string[]) => createSearchTool({
      store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()),
      registry: sceneRegistry(types),
      host: { contextOf: async () => ({ workspacePath: '/proj', session: { id: 's', lastSeq: 1 } }) },
    })
    const typesParam = (tool: ToolDefinition) =>
      (schemaOf(tool) as { properties: Record<string, { description?: string; enum?: unknown; items?: { enum?: unknown } }>; required?: string[] })

    it('固定用法文字讲清筛选、不填、只给 types 列一类、其他场景和退役类型也能搜', () => {
      const d = typesParam(toolWith(['alpha', 'beta'])).properties.types!.description!
      expect(d).toContain('按类型筛选')
      expect(d).toContain('不填查全部')
      expect(d).toContain('只给 types')
      expect(d).toContain('按置信度和最近确认时间')
      expect(d).toContain('别的场景和已退役类型的名字也能用')
    })

    it('列出当前场景的类型「name（标签）」，core 类型标「通常已在开头带入」，其余不标', () => {
      const d = typesParam(toolWith(['alpha', 'beta'])).properties.types!.description!
      expect(d).toContain('alpha（甲类，通常已在开头带入）')
      expect(d).toContain('beta（乙类）')
      expect(d).not.toContain('beta（乙类，通常已在开头带入）')
      expect(d).not.toContain('gamma')
    })

    it('换一个场景的类型表，说明随之变化；不含任何内置或预设类型名', () => {
      const d = typesParam(toolWith(['beta', 'gamma'])).properties.types!.description!
      expect(d).toContain('beta（乙类）')
      expect(d).toContain('gamma（丙类）')
      expect(d).not.toContain('alpha')
      for (const name of [...BUILTIN_TYPES, ...PRESET_TYPES, ...RETIRED_TYPES].map(t => t.name)) expect(d).not.toContain(name)
    })

    it('types 是字符串数组，不设枚举、不必填', () => {
      const schema = typesParam(toolWith(['alpha', 'beta']))
      expect(schema.properties.types!.enum).toBeUndefined()
      expect(schema.properties.types!.items!.enum).toBeUndefined()
      expect(schema.required ?? []).not.toContain('types')
      expect(validateJsonSchemaValue(schemaOf(toolWith(['alpha'])), { query: '', types: ['commitment', 'whatever'] })).toEqual([])
    })
  })

  it('match 参数：可选，取值 any / all，说明两种模式各返回什么', async () => {
    const tool = await seededTool()
    const schema = schemaOf(tool)
    expect(validateJsonSchemaValue(schema, { query: 'auth', match: 'all' })).toEqual([])
    expect(validateJsonSchemaValue(schema, { query: 'auth', match: 'any' })).toEqual([])
    expect(validateJsonSchemaValue(schema, { query: 'auth', match: 'some' }).length).toBeGreaterThan(0)
    const match = (schema as { properties: Record<string, { enum?: string[]; description?: string }> }).properties.match!
    expect(match.enum).toEqual(['any', 'all'])
    expect(match.description).toMatch(/缺省 any，返回全部命中/)
    expect(match.description).toMatch(/all 只要含全部关键词的记忆/)
    expect((schema as { required?: string[] }).required ?? []).not.toContain('match')
  })

  it('(a) 合法参数过、类型不对拒；query 不必填，什么都没给由执行器回参数错误', async () => {
    const tool = await seededTool()
    expect(validateJsonSchemaValue(schemaOf(tool), { query: 'auth' })).toEqual([])
    expect(validateJsonSchemaValue(schemaOf(tool), { query: 1 }).length).toBeGreaterThan(0)
    expect(validateJsonSchemaValue(schemaOf(tool), {})).toEqual([])
    expect((await tool.execute({}, exec) as { noteCode?: string }).noteCode).toBe('invalid-args')
  })

  it('(b) 命中结果无损 JSON', async () => {
    const tool = await seededTool()
    const result = await tool.execute({ query: '认证' }, exec)
    expect((result as { hits: unknown[] }).hits.length).toBeGreaterThan(0)
    expect(jsonOk(result)).toBe(true)
  })

  it('(b) 零命中结果无损 JSON', async () => {
    const tool = await seededTool()
    // 只用汉字：id 是小写字母加数字，字母词可能碰巧命中随机 id
    const result = await tool.execute({ query: '查无此词' }, exec)
    expect((result as { hits: unknown[] }).hits.length).toBe(0)
    expect(jsonOk(result)).toBe(true)
  })

  it('(c) render 块无损 JSON', async () => {
    const tool = await seededTool()
    const result = await tool.execute({ query: '认证' }, exec)
    expectRenderClean(tool, { query: '认证' }, result)
  })
})

// ---------------------------------------------------------------------------
// memory_forget
// ---------------------------------------------------------------------------
describe('memory_forget 绑定', () => {
  async function makeTool(seed = true) {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    if (seed) await store.put(record({ id: 'mem_f' }))
    return createForgetTool({
      store, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()),
      decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()), now: () => NOW,
      host: { contextOf: async () => ({ workspacePath: '/proj' }) },
    })
  }

  it('(a) 合法参数过、缺必填（ids/reason）拒', async () => {
    const tool = await makeTool()
    expect(validateJsonSchemaValue(schemaOf(tool), { ids: ['mem_f'], reason: '过期' })).toEqual([])
    expect(validateJsonSchemaValue(schemaOf(tool), { ids: ['mem_f'] }).length).toBeGreaterThan(0)
  })

  it('(b) 遗忘成功结果无损 JSON', async () => {
    const result = await (await makeTool()).execute({ ids: ['mem_f'], reason: '过期' }, exec)
    expect((result as { ok: boolean }).ok).toBe(true)
    expect(jsonOk(result)).toBe(true)
  })

  it('(b) 全部未命中结果无损 JSON', async () => {
    const result = await (await makeTool(false)).execute({ ids: ['mem_none'], reason: '过期' }, exec)
    expect((result as { ok: boolean }).ok).toBe(false)
    expect(jsonOk(result)).toBe(true)
  })

  it('(c) render 块无损 JSON', async () => {
    const tool = await makeTool()
    const result = await tool.execute({ ids: ['mem_f'], reason: '过期' }, exec)
    expectRenderClean(tool, {}, result)
  })
})

// ---------------------------------------------------------------------------
// memory_promote
// ---------------------------------------------------------------------------
describe('memory_promote 绑定', () => {
  async function makeTool() {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_p', scope: 'workspace', workspacePath: '/proj', globalCandidate: true }))
    return createPromoteTool({
      store, agentsMd: { append: async () => {} } as never,
      snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), defaultTarget: 'global', now: () => NOW,
      host: { contextOf: async () => ({ workspacePath: '/proj' }) },
    })
  }

  it('(a) 合法参数过、缺必填（ids）拒', async () => {
    const tool = await makeTool()
    expect(validateJsonSchemaValue(schemaOf(tool), { ids: ['mem_p'] })).toEqual([])
    expect(validateJsonSchemaValue(schemaOf(tool), { target: 'global' }).length).toBeGreaterThan(0)
  })

  it('(b) 提升成功结果无损 JSON', async () => {
    const result = await (await makeTool()).execute({ ids: ['mem_p'] }, exec)
    expect((result as { promoted: unknown[] }).promoted).toHaveLength(1)
    expect(jsonOk(result)).toBe(true)
  })

  it('(b) 空 ids 结果无损 JSON', async () => {
    const result = await (await makeTool()).execute({ ids: [] }, exec)
    expect((result as { promoted: unknown[] }).promoted).toHaveLength(0)
    expect(jsonOk(result)).toBe(true)
  })

  it('(c) render 块无损 JSON', async () => {
    const tool = await makeTool()
    const result = await tool.execute({ ids: ['mem_p'] }, exec)
    expectRenderClean(tool, { ids: ['mem_p'] }, result)
  })

  it('提升待确认的子 agent 记忆：reviewed 记为 main', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_s', scope: 'workspace', workspacePath: '/proj', globalCandidate: true, delegation: { sessionId: 'sess-child', depth: 1, parentSessionId: 'sess-main' } }))
    const tool = createPromoteTool({
      store, agentsMd: { append: async () => {} } as never,
      snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), defaultTarget: 'global', now: () => NOW,
      host: { contextOf: async () => ({ workspacePath: '/proj' }) },
    })
    await tool.execute({ ids: ['mem_s'] }, exec)
    expect((await store.get('mem_s'))!.delegation?.reviewed).toEqual({ by: 'main', at: NOW })
  })
})

// ---------------------------------------------------------------------------
// memory_confirm
// ---------------------------------------------------------------------------
describe('memory_confirm 绑定', () => {
  async function makeTool() {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_c' }))
    return createConfirmTool({
      instructions: noInstructions, store, decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()),
      snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), now: () => NOW,
      host: { contextOf: async () => ({ workspacePath: '/proj' }) },
    })
  }

  it('(a) 合法参数过、缺必填（action）拒', async () => {
    const tool = await makeTool()
    expect(validateJsonSchemaValue(schemaOf(tool), { action: 'refresh', memoryId: 'mem_c' })).toEqual([])
    expect(validateJsonSchemaValue(schemaOf(tool), { memoryId: 'mem_c' }).length).toBeGreaterThan(0)
  })

  it('(b) refresh 结果无损 JSON', async () => {
    const result = await (await makeTool()).execute({ action: 'refresh', memoryId: 'mem_c' }, exec)
    expect((result as { kind: string }).kind).toBe('refreshed')
    expect(jsonOk(result)).toBe(true)
  })

  it('(b) 未知 decisionId 的 error 结果无损 JSON', async () => {
    const result = await (await makeTool()).execute({ action: 'resolve', decisionId: 'pd_unknown', verdict: 'dismiss' }, exec)
    expect((result as { kind: string }).kind).toBe('error')
    expect(jsonOk(result)).toBe(true)
  })

  it('(c) render 块无损 JSON', async () => {
    const tool = await makeTool()
    const result = await tool.execute({ action: 'refresh', memoryId: 'mem_c' }, exec)
    expectRenderClean(tool, {}, result)
  })
})

// ---------------------------------------------------------------------------
// memory_snapshot
// ---------------------------------------------------------------------------
describe('memory_snapshot 绑定', () => {
  const makeTool = (store: MemoryStore, snapshots: SnapshotStore) =>
    createSnapshotTool({ store, snapshots, now: () => NOW, host: { contextOf: async () => ({ workspacePath: '/proj' }) } })

  it('(a) 合法参数过、缺必填（action）拒', () => {
    const tool = makeTool(new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()))
    expect(validateJsonSchemaValue(schemaOf(tool), { action: 'create' })).toEqual([])
    expect(validateJsonSchemaValue(schemaOf(tool), { description: '无 action' }).length).toBeGreaterThan(0)
  })

  it('(b) 空库 create 结果无损 JSON', async () => {
    const tool = makeTool(new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()))
    const result = await tool.execute({ action: 'create' }, exec)
    expect((result as { kind: string }).kind).toBe('created')
    expect(jsonOk(result)).toBe(true)
  })

  it('(b) list 结果无损 JSON', async () => {
    const tool = makeTool(new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()))
    expect(jsonOk(await tool.execute({ action: 'list' }, exec))).toBe(true)
  })

  // 边界：show 的 diff 条目在被引用记录已从存储硬移除时带 current: undefined，
  // 宿主 snapshotJsonValue 深校验会因此返回 undefined；这里断言出口交出的仍是无损 JSON。
  it('(b) show 悬空记录（快照后被移除）结果须为无损 JSON', async () => {
    const table = new InMemoryTable()
    const store = new MemoryStore(table, undefined, new InMemoryBatchKvTable())
    const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
    const rec = record({ id: 'mem_gone' })
    await store.put(rec)
    const snap = await snapshots.capture({ operation: 'manual', description: '清理前', records: [rec] }, NOW)
    await table.delete('mem_gone', {}) // 记录文件被移除，快照仍引用它 → diff.current = undefined
    const result = await makeTool(store, snapshots).execute({ action: 'show', snapshotId: snap.id }, exec)
    expect((result as { kind: string }).kind).toBe('shown')
    expect(snapshotJsonValue(result)).not.toBe(undefined)
  })

  it('(c) render 块无损 JSON', async () => {
    const tool = makeTool(new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()))
    const result = await tool.execute({ action: 'create' }, exec)
    expectRenderClean(tool, {}, result)
  })
})

// ---------------------------------------------------------------------------
// memory_source
// ---------------------------------------------------------------------------
describe('memory_source 绑定', () => {
  async function makeTool() {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_s', scope: 'workspace', workspacePath: '/proj' }))
    return createSourceTool({
      store,
      host: { ...sourceHost(), contextOf: async () => ({ workspacePath: '/proj' }) },
    })
  }

  it('(a) 合法参数过；记忆标识和消息引用都没给时由执行器拒', async () => {
    const tool = await makeTool()
    expect(validateJsonSchemaValue(schemaOf(tool), { memoryId: 'mem_s' })).toEqual([])
    expect(validateJsonSchemaValue(schemaOf(tool), { memoryId: 5 }).length).toBeGreaterThan(0)
    expect(await tool.execute({ window: 5 }, exec)).toMatchObject({ kind: 'rejected', code: 'invalid-args' })
  })

  it('(b) 悬空锚（服务不可用）结果无损 JSON', async () => {
    const result = await (await makeTool()).execute({ memoryId: 'mem_s' }, exec)
    expect((result as { kind: string }).kind).toBe('unavailable')
    expect(jsonOk(result)).toBe(true)
  })

  it('(b) 记忆不存在（not-found）结果无损 JSON', async () => {
    const result = await (await makeTool()).execute({ memoryId: 'mem_none' }, exec)
    expect((result as { kind: string }).kind).toBe('not-found')
    expect(jsonOk(result)).toBe(true)
  })

  it('(c) render 块无损 JSON', async () => {
    const tool = await makeTool()
    const result = await tool.execute({ memoryId: 'mem_s' }, exec)
    expectRenderClean(tool, { memoryId: 'mem_s' }, result)
  })
})

// ---------------------------------------------------------------------------
// memory_scan
// ---------------------------------------------------------------------------
describe('memory_scan 绑定', () => {
  async function makeTool(workspacePath?: string, seed?: (store: MemoryStore) => Promise<void>) {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await seed?.(store)
    return createScanTool({
      store, registry,
      decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()),
      cache: new InMemoryKvTable<ScanCacheEntry>(),
      // 无 LLM：语义层跳过，只跑规则层
      instructions: noInstructions, host: { contextOf: async () => ({ workspacePath }), llmOf: () => null },
      now: () => NOW,
    })
  }

  it('(a) 合法参数过、非法枚举（layers）拒', async () => {
    const tool = await makeTool()
    // scan 无必填参数，故 (a) 的"拒"改测枚举违例
    expect(validateJsonSchemaValue(schemaOf(tool), { layers: 'full' })).toEqual([])
    expect(validateJsonSchemaValue(schemaOf(tool), { layers: 'bogus' }).length).toBeGreaterThan(0)
  })

  it('(b) 空库单层（global）结果无损 JSON', async () => {
    const result = await (await makeTool()).execute({}, exec)
    expect((result as { kind: string }).kind).toBe('single')
    expect(jsonOk(result)).toBe(true)
  })

  it('(b) 无 LLM 的 rule 层结果无损 JSON', async () => {
    const tool = await makeTool('/proj', async store => {
      await store.put(record({ id: 'mem_ws', scope: 'workspace', workspacePath: '/proj', validTo: 100 }))
    })
    const result = await tool.execute({ layers: 'rule' }, exec)
    expect((result as { findings: unknown[] }).findings.length).toBeGreaterThan(0) // expired
    expect(jsonOk(result)).toBe(true)
  })

  it('(c) render 块无损 JSON', async () => {
    const tool = await makeTool()
    const result = await tool.execute({}, exec)
    expectRenderClean(tool, {}, result)
  })
})

// ---------------------------------------------------------------------------
// memory_health
// ---------------------------------------------------------------------------
describe('memory_health 绑定', () => {
  async function makeTool(workspacePath?: string, seed?: (store: MemoryStore) => Promise<void>) {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await seed?.(store)
    return createHealthTool({
      store, registry,
      decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()),
      cache: new InMemoryKvTable<ScanCacheEntry>(),
      thresholds: { actionScoreThreshold: 70, pendingOverdueDays: 7, scanStaleDays: 7 },
      host: { contextOf: async () => ({ workspacePath }) },
      now: () => NOW,
    })
  }

  it('(a) 合法参数过、错类型（scope 非字符串）拒', async () => {
    const tool = await makeTool()
    // health 无必填参数，故 (a) 的"拒"改测类型违例
    expect(validateJsonSchemaValue(schemaOf(tool), { scope: 'all' })).toEqual([])
    expect(validateJsonSchemaValue(schemaOf(tool), { scope: 123 }).length).toBeGreaterThan(0)
  })

  it('(b) 空库单层结果无损 JSON', async () => {
    const result = await (await makeTool()).execute({}, exec)
    expect((result as { kind: string }).kind).toBe('single')
    expect(jsonOk(result)).toBe(true)
  })

  it('(b) scope=all 多 workspace 分层表结果无损 JSON', async () => {
    const tool = await makeTool('/proj', async store => {
      await store.put(record({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj' }))
      await store.put(record({ id: 'mem_b', scope: 'workspace', workspacePath: '/proj2' }))
      await store.put(record({ id: 'mem_g' }))
    })
    const result = await tool.execute({ scope: 'all' }, exec)
    expect((result as { kind: string }).kind).toBe('checkup')
    expect((result as { rows: unknown[] }).rows.length).toBe(3) // global + 2 ws
    expect(jsonOk(result)).toBe(true)
  })

  it('(c) render 块无损 JSON', async () => {
    const tool = await makeTool()
    const result = await tool.execute({}, exec)
    expectRenderClean(tool, {}, result)
  })
})
