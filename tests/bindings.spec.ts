import { sourceHost } from './helpers/source-host.ts'
import { describe, expect, it } from 'vitest'
import { fakeExec } from './helpers/exec.ts'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { validateJsonSchemaValue, type JsonSchemaNode, type ToolDefinition } from '@deepseek-ai/dsh-tools'

import { createSaveTool } from '../src/tools/save-tool.ts'
import { createSearchTool } from '../src/tools/search-tool.ts'
import { createForgetTool } from '../src/tools/forget-tool.ts'
import { createConfirmTool } from '../src/tools/confirm-tool.ts'
import { createScanTool } from '../src/tools/scan-tool.ts'
import { createHealthTool } from '../src/tools/health-tool.ts'
import { createPromoteTool } from '../src/tools/promote-tool.ts'
import { createSnapshotTool } from '../src/tools/snapshot-tool.ts'
import { createSourceTool } from '../src/tools/source-tool.ts'

import { MemoryStore } from '../src/store.ts'
import { PendingDecisionsStore } from '../src/governance/decisions.ts'
import { SnapshotStore } from '../src/governance/snapshots.ts'
import { buildTypeRegistry, BUILTIN_TYPES, PRESET_TYPES, RETIRED_TYPES } from '../src/type-registry.ts'
import { runSavePipeline } from '../src/pipeline.ts'
import type { MemorySnapshot, PendingDecision, ScanCacheEntry } from '../src/governance/schema.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { InMemoryTable } from './helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from './helpers/in-memory-kv.ts'
import { noInstructions } from './helpers/instructions.ts'
import { userTurnLog } from './helpers/session-log.ts'
import { LINKS_PER_KIND_MAX } from '../src/links.ts'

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

  it('content 的参数说明：结论在前、原因依据接在句号后、第三人称陈述标明主体、概括不搬原话、出处和经过不进正文、只写有依据的内容、具体名称和数值照写、不写很快过时的细节', () => {
    expect(describedParam('content')).toBe('整条正文，会替换原来的全部正文；只改其中几处用 edits。按所选类型说明里的「正文」写法组织：结论在前，类型说明里的「原因：」「依据：」「背景：」接在句号后面，同一段写完、不换行（类型说明没写正文写法的，写清事实和它的依据或情境）。用第三人称陈述句并标明主体（「用户…」「项目定了…」），提到用户时每次都写「用户」，不用「他」「她」代称，日后读到时能和用户当下的话分开。用自己的话概括清楚，去掉口语和语气词；补充说明直接写进句子，正文里不加括号补注：别名和缩写放进 tags，日期按对话里的精度写，对话里没提到的细节直接略过；人名、地名、数字、单位、命令和路径照原样写，不概括成类别；适用范围和确定程度照对话里的写。正文只写这件事本身：这条是用户告诉你的、什么时候记的，记录会自动保存；第三方出处（同事、文档、通知）照常写进正文或「依据：」；写记忆时的操作经过（写入被拒、重试）留在会话里。只写对话或资料里有依据的内容，不替用户编理由。怎么用由类型统一交代，正文里不另列泛泛的使用场景和注意事项；不写行号、临时路径这类很快过时的细节，改用稳定的位置描述。完整经过可以用 memory_source 回查，不用抄进正文。提到别的记忆时正文写它的名称，它的 id 填进 related 或 premises。create 和整条 update 必填；用 edits 时不传就保留原值。')
  })

  it('supersedes 的参数说明：填被整个接替的旧记忆 id，同一件事的新状态走 update 声明 change', () => {
    const supersedes = describedParam('supersedes')!
    expect(supersedes).toContain('action=create 时用')
    expect(supersedes).toContain('action=update 并声明 change')
    expect(supersedes).toContain('历史版本')
  })

  it('related 与 premises 的参数说明：追加不删已有、每条的上限、作用域规则，补挂时只传 id 不用填 change', () => {
    const related = describedParam('related')!
    expect(related).toContain('追加在已有的后面')
    expect(related).toContain(`每条最多 ${LINKS_PER_KIND_MAX} 个`)
    expect(related).toContain('全局记忆只能指向全局记忆')
    expect(related).toContain('不用填 change')
    const premises = describedParam('premises')!
    expect(premises).toContain('「前提」')
    expect(premises).toContain(`每条最多 ${LINKS_PER_KIND_MAX} 个`)
  })

  it('summary 与 tags 分工：summary 一句话说清讲什么，tags 只写文本里没有的检索词', () => {
    expect(describedParam('summary')).toBe('一句话说清这条记忆讲什么，显示在索引里，供人和模型判断相关不相关；不复述 name，不堆关键词。create 和整条 update 必填；用 edits 时不传就保留原值。')
    expect(describedParam('tags')).toBe('只写正文、name、summary 里都没出现、但以后可能被拿来搜它的词：同义词、中英文别名、缩写。不写泛化概念。整条 update 时传的 tags 替换原标签，不传就清空，要保留就一并传回；用 edits 时不传就保留原标签。')
  })

  it('confirmGlobal 的参数说明：原样填这条记忆最近一次未保存提示里的确认码，第一次调用不填；不举具体的码，免得模型直接填示例', () => {
    expect(describedParam('confirmGlobal')).toBe('确认改写全局记忆时用：原样填这条记忆最近一次未保存提示里给的确认码；第一次调用不填。')
    expect(describedParam('confirmGlobal')).not.toMatch(/\d/)
  })

  it('sourceMode 的参数说明逐一定义五种来源，推断链上有一步是推出来的就填 agent-inferred', () => {
    expect(describedParam('sourceMode')).toBe('信息从哪来，决定置信度上限。user-explicit：用户明说的。agent-action-confirmed：你做的事经用户确认有效，或被采纳。user-behavior：用户反复做出的动作（多次改写、撤销、拒绝同一类做法）；对一次举动揣测动机不算。environment-observed：从文件、命令输出、配置里直接读到的事实。agent-inferred：你自己的推断和解读；只要中间有一步是你推出来的、不是直接看到的，就填它。这一轮不是用户本人发起的（定时任务、别的 agent 发来的）时，只能填 environment-observed 或 agent-inferred。')
  })

  it('有效期的参数说明：什么时候填、两种写法、时分由插件补、到点后的效果', () => {
    expect(describedParam('validFrom')).toBe('生效起始，本机时间。只有用户说了从什么时候开始才填；只有截止时间的，填 validTo 就够。用户说了具体时刻写 "YYYY-MM-DD HH:mm"，没说就只写日期 "YYYY-MM-DD"，插件补上现在的时分。填了将来的时间，到点前这条记忆不带入新对话，也搜不到。')
    expect(describedParam('validTo')).toBe('失效截止，本机时间。只有用户明确给了截止时间，或信息本身有确定的到期日（一次活动、临时方案）才填，其余不填。用户说了具体时刻写 "YYYY-MM-DD HH:mm"（比如今天是 2026-10-29，「今天下午三点前」写 "2026-10-29 15:00"），没说就只写日期 "YYYY-MM-DD"，插件补上现在的时分；截止在今天的必须写时刻。必须晚于现在和 validFrom。到点后这条记忆不再带入新对话，也搜不到；已带入当前对话的，到下个会话或上下文压缩后才去掉。update 时传空字符串 "" 清除，不传保留原值。')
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

  it('工具描述开头讲清它管什么、和 grep 怎么分工，再分段讲查询写法与读结果（换行保留）；不限词数，搜几次由模型判断', async () => {
    const tool = await seededTool()
    const d = tool.description
    expect(d.startsWith('查长期记忆用这个工具：想知道某件事有没有记过、记的是什么，或按 id 取一条。\n范围是本项目和全局记忆。')).toBe(true)
    expect(d).toContain('代码和项目文件用 grep 搜；找记忆统一用这个工具：记忆目录里还存着已删除和其他项目的记忆，grep 的结果也不排序。')
    expect(d).toContain('\n查询写法：\n- 查询是空格分隔的关键词，中英文均可，版本号、路径这类原样文字可以直接搜。')
    expect(d).not.toMatch(/\d 到 \d 个/)
    expect(d).toContain('- 几种说法分开搜，每种一次：记忆和原话里的说法可能和用户的不同，开头记忆索引里的说法、用户的原话、你判断意思相近的写法，各用一次查询。')
    expect(d).toContain('中文和英文写法分开匹配')
    expect(d).toContain('想从几个角度找，可以分几次搜，每次一个角度。搜几次、什么时候停，由你根据结果是否已经回答了问题来判断。\n\n记忆结果：\n')
    // 说明只陈述事实：逐条命中标注、各词命中条数、覆盖不到一半时的命中弱；是否再搜以读到的内容为准
    // 词中间的命中也算命中；排最后、标「仅子串命中」的是一个关键词都没命中、只按查询原文片段字面对上的
    expect(d).toContain('- 记忆条目里，同时命中全部关键词的排在最前，其次是命中部分关键词的，最后是一个关键词都没命中、只按查询原文的片段字面对上的（比如只在记忆 id 里）。关键词是某个词的一部分也算命中（deploy 能命中 deployment）。')
    expect(d).toContain('- 不是全命中的结果，头行会注明命中情况：完整对上了哪些关键词，或只对上一部分；排在最后的那种标「仅子串命中」；全命中的不标。')
    expect(d).not.toContain('只以子串出现')
    expect(d).toContain('- 没有记忆同时含全部关键词时，开头会说明；排第一的有关键词没完整对上时，还会列出各关键词在范围内命中几条。')
    expect(d).not.toContain('点名')
    expect(d).toContain('排第一的对上的查询内容不到一半、或结果都是「仅子串命中」时，开头会提示命中弱，并列出各关键词命中几条。')
    expect(d).toContain('这些说明是参考信号，结果是否已经回答了问题，以你读到的内容为准。')
    const query = (schemaOf(tool) as { properties: Record<string, { description?: string }> }).properties.query!
    expect(query.description).toContain('空格分隔的关键词，中英文均可')
    expect(query.description).not.toMatch(/\d 到 \d 个/)
    expect(query.description).not.toContain('/')
    expect(query.description).not.toContain('点名')
    // 命中情况怎么标只在工具说明「记忆结果」里讲一遍，参数说明指过去；参数说明讲清关键词比对哪些字段、也比对主题
    expect(query.description).toContain('比对记忆的名称、摘要、标签和正文，不传 topic 时也比对主题名、曾用名和主题说明，对上的主题列在结果开头。')
    expect(query.description).toContain('结果里命中情况的标注见工具说明「记忆结果」')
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

    it('固定用法文字讲清筛选、不填、类型名来源、只填 types 列一类、其他场景和退役类型也能搜', () => {
      const d = typesParam(toolWith(['alpha', 'beta'])).properties.types!.description!
      expect(d).toContain('按类型筛选')
      expect(d).toContain('不填查全部类型')
      expect(d).toContain('开头记忆索引分组标题括号里的英文名')
      expect(d).toContain('query 留空、只填 types')
      expect(d).toContain('按置信度和最近确认时间排')
      expect(d).toContain('limit')
      expect(d).toContain('其他场景和已退役类型的记忆也能按类型名搜到')
    })

    it('列出当前场景的类型「name（标签）」，core 类型标「通常已整条带入」，其余不标', () => {
      const d = typesParam(toolWith(['alpha', 'beta'])).properties.types!.description!
      expect(d).toContain('alpha（甲类）：通常已整条带入开头的长期记忆')
      expect(d).toContain('beta（乙类）')
      expect(d).not.toContain('beta（乙类）：通常已整条带入')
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

  it('match 参数：可选，取值 any / all，说明两种模式各返回什么；描述「查询写法」一节讲这两种模式', async () => {
    const tool = await seededTool()
    const schema = schemaOf(tool)
    expect(validateJsonSchemaValue(schema, { query: 'auth', match: 'all' })).toEqual([])
    expect(validateJsonSchemaValue(schema, { query: 'auth', match: 'any' })).toEqual([])
    expect(validateJsonSchemaValue(schema, { query: 'auth', match: 'some' }).length).toBeGreaterThan(0)
    const match = (schema as { properties: Record<string, { enum?: string[]; description?: string }> }).properties.match!
    expect(match.enum).toEqual(['any', 'all'])
    expect(match.description).toContain('缺省 any')
    expect(match.description).toContain('同时含全部关键词')
    expect((schema as { required?: string[] }).required ?? []).not.toContain('match')
    const d = tool.description
    const section = d.slice(d.indexOf('查询写法：'), d.indexOf('记忆结果：'))
    expect(section).toContain('- match 缺省为 any，返回按档位排好的全部命中；设为 all 只返回同时含全部关键词的记忆')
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
    const result = await tool.execute({ query: 'zzz无此词zzz' }, exec)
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
