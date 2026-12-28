// memory_save、memory_search、memory_confirm 和类型说明：长度预算，以及说明里该有的每条规则。
// 只查规则的关键词在不在、放在哪一段，不钉整句措辞；措辞好坏靠真模型评测和提示词审查。
// 结果或拒绝文字已经讲清的细则不在这里查，由对应的结果测试守。
import { describe, expect, it } from 'vitest'
import { buildTypeRegistry, BUILTIN_TYPES, PRESET_SCENES, PRESET_TYPES } from '../../../src/type-registry.ts'
import { GENERAL_SCENE } from '../../../src/contract-codes.ts'
import { CHANGE_KIND_QUESTIONS } from '../../../src/change.ts'
import { CHANGE_KINDS } from '../../../src/record-schema.ts'
import { createSaveTool } from '../../../src/tools/save-tool.ts'
import { createSearchTool } from '../../../src/tools/search-tool.ts'
import { createConfirmTool } from '../../../src/tools/confirm-tool.ts'
import { createForgetTool } from '../../../src/tools/forget-tool.ts'
import { createSourceTool } from '../../../src/tools/source-tool.ts'
import { AgentToolLoads, createLoadToolsTool } from '../../../src/tools/load-tools-tool.ts'
import { createPromoteTool } from '../../../src/tools/promote-tool.ts'
import { gateSubagentWrites } from '../../../src/tools/dsh-tool.ts'
import { MemoryStore } from '../../../src/store.ts'
import { SnapshotStore } from '../../../src/governance/snapshots.ts'
import { VERDICTS_BY_KIND } from '../../../src/governance/schema.ts'
import type { MemorySnapshot } from '../../../src/governance/schema.ts'
import type { TypeRegistry } from '../../../src/type-registry.ts'
import { InMemoryTable } from '../../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../../helpers/in-memory-kv.ts'
import { userTurnLog } from '../../helpers/session-log.ts'
import { guideBlock, lineContaining, lineStartingWith, saveGuideOf } from '../../helpers/save-guide.ts'

/** save「总说明 + 参数说明」的上限（码点）：三个出厂场景都要守住。实量通用 3,887、编码 4,126、办公 4,207。 */
const SAVE_TEXT_BUDGET = 4250
/**
 * 默认加载的工具（五个工具加入口）合计的上限（码点）：编码、办公场景多一个类型，说明更长，上限放宽一档。
 * 实量通用 11,923、编码 12,193、办公 12,269，留 0.6%～1.7% 余量。
 */
const DEFAULT_LOAD_BUDGET: Record<string, number> = { [GENERAL_SCENE]: 12_000, coding: 12_400, office: 12_400 }
/** 通用场景加全部出厂场景。 */
const SCENES = [GENERAL_SCENE, ...Object.keys(PRESET_SCENES)]

const registryOf = (template: string) => buildTypeRegistry({ template, customTypes: {} })
function saveTool(registry: TypeRegistry, options: { allowSubagent?: boolean; allowMessageRef?: boolean } = {}) {
  return createSaveTool({
    store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), registry,
    snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()),
    host: { saveContextOf: async () => ({ workspacePath: '/proj', session: { id: 's', lastSeq: 1 } }), readSessionLog: userTurnLog },
  }, options)
}
function searchTool(registry: TypeRegistry) {
  return createSearchTool({
    store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), registry,
    host: { contextOf: async () => ({ workspacePath: '/proj', session: { id: 's', lastSeq: 1 } }) },
  })
}

/** 参数树里全部 description 字符串的码点数（嵌套的 edits 子字段也算）。 */
function paramDescChars(node: unknown): number {
  if (node === null || typeof node !== 'object') return 0
  let n = 0
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    n += k === 'description' && typeof v === 'string' ? [...v].length : paramDescChars(v)
  }
  return n
}

type Param = { description?: string; items?: { properties?: Record<string, Param> } }
const general = registryOf(GENERAL_SCENE)
/** 通用场景、治理开着（带子 agent 段）、原话开着（带 messageRef）的 save：量的是上界。 */
const save = saveTool(general, { allowSubagent: true, allowMessageRef: true })
const saveParams = (save.parameters as unknown as { properties: Record<string, Param> }).properties
const p = (name: string) => saveParams[name]!.description!
const editField = (name: string) => saveParams.edits!.items!.properties![name]!.description!
const guide = saveGuideOf(general)
const lines = guide.split('\n')
const block = (heading: string) => guideBlock(guide, heading)
/** 「一条记忆记多少」下第 n 条（从 1 数）。 */
const splitRule = (n: number) => block('一条记忆记多少，新建还是更新：').split('\n- ')[n]!
/** 「正文怎么写：」里含某个词的那一条。 */
const writing = (anchor: string) => lineContaining(block('正文怎么写：'), anchor)
const question = (n: number) => CHANGE_KIND_QUESTIONS.split('\n')[n - 1]!
const typeOf = (name: string) => [...BUILTIN_TYPES, ...PRESET_TYPES].find(t => t.name === name)!

/** 一个工具发给模型的定义有多长：名字、说明、参数结构序列化后的码点数。 */
const toolChars = (tool: { name: string; description: string; parameters: unknown }) =>
  [...JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })].length

/**
 * 治理开着、按需加载时对话开头带给模型的六个工具（save 带子 agent 段、原话开着，量的是上界）。只用到工具定义，执行依赖不会被调用。
 * forget、confirm 和注册时一样套上子 agent 只读门（说明末尾多一句）；save 治理开着时放行子 agent，门不改它的说明。
 */
function defaultLoadedTools(registry: TypeRegistry) {
  const gated = (tool: ReturnType<typeof createForgetTool>) => gateSubagentWrites(tool, {} as never)
  return [
    saveTool(registry, { allowSubagent: true, allowMessageRef: true }), searchTool(registry),
    gated(createForgetTool({} as never)), createSourceTool({} as never),
    gated(createConfirmTool({} as never)), createLoadToolsTool(new AgentToolLoads(() => [])),
  ]
}

describe('长度预算', () => {
  it.each(SCENES)('%s 场景：默认加载的六个工具合计不超过上限', (scene) => {
    const tools = defaultLoadedTools(registryOf(scene))
    expect(tools.map(t => t.name).sort()).toEqual([
      'memory_confirm', 'memory_forget', 'memory_load_tools', 'memory_save', 'memory_search', 'memory_source',
    ])
    const total = tools.reduce((n, t) => n + toolChars(t), 0)
    expect(total).toBeLessThanOrEqual(DEFAULT_LOAD_BUDGET[scene]!)
  })

  it.each(SCENES)('%s 场景：save 总说明加参数说明不超过 4,250 字符', (scene) => {
    const tool = saveTool(registryOf(scene), { allowSubagent: true, allowMessageRef: true })
    const chars = [...tool.description].length + paramDescChars(tool.parameters)
    expect(chars).toBeLessThanOrEqual(SAVE_TEXT_BUDGET)
  })
})

describe('保存说明的段落顺序', () => {
  it('依次是：开头、这些不记、指令文件、记多少、怎么调用、改动性质、正文怎么写', () => {
    const order = ['主动记下', '这些不记：', '指令文件', '一条记忆记多少，新建还是更新：', '怎么调用：', 'change 按顺序问：', CHANGE_KIND_QUESTIONS, '正文怎么写：']
    const at = order.map(anchor => guide.indexOf(anchor))
    expect(at.every(i => i >= 0), JSON.stringify(at)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })
})

describe('保存说明的规则：开头和不记清单', () => {
  it('开头第一句讲主动记下，标准是以后的你会因为这条做得更好', () => {
    expect(lines[0]).toContain('主动记下')
    expect(lines[0]).toContain('以后的你会因为这条做得更好')
  })

  it('用户没开口、你判断值得的也记，sourceMode 参数写明 agent-inferred', () => {
    expect(lines[0]).toContain('你判断值得记的')
    expect(p('sourceMode')).toContain('agent-inferred')
  })

  it('按最贴合的类型记，回复里不用提 id 和类型；没有调用成功就不说已经记下', () => {
    expect(lines[0]).toContain('最贴合的类型')
    expect(lines[0]).toContain('不用说 id 和类型')
    expect(lines[0]).toMatch(/没有调用成功，就不要说已经记下/)
  })

  it('不记清单列全七项，进度在第一项', () => {
    const notSaved = lineStartingWith(guide, '这些不记：')
    for (const item of ['做到第几步之类的进度', '还没落地的探索', '你提了但没被采纳的建议', 'AGENTS.md 和 CLAUDE.md 里已有的', '项目里随时能读到的代码和文件', '没有依据的猜测', '琐碎的事']) {
      expect(notSaved, item).toContain(item)
    }
    expect(notSaved.indexOf('做到第几步')).toBeLessThan(notSaved.indexOf('还没落地的探索'))
  })

  it('不从姓名或上下文推断个人属性，写在 profile 的什么时候记里', () => {
    expect(typeOf('profile').whenToSave).toContain('不从姓名或上下文推断')
  })
})

describe('保存说明的规则：一条记忆记多少', () => {
  it('一条一件事，各自变化就分开，拿不准要不要分就合成一条，不同主体的事、不同日期的独立事件也分开', () => {
    for (const word of ['一件事', '各自变化', '拿不准要不要分', '不同主体', '独立事件']) expect(splitRule(1), word).toContain(word)
  })

  it('记过的事更新那条，相关的另一件事归进 topic，拿不准先用 memory_search 查', () => {
    for (const word of ['更新那条', 'topic', '先用 memory_search 查']) expect(splitRule(2), word).toContain(word)
  })

  it('topic 参数写明 topic 传 * 列主题，topicAbout 和 topic 一起传', () => {
    expect(p('topic')).toContain('topic 传 *')
    expect(p('topicAbout')).toContain('和 topic 一起传')
  })

  it('持续推进的事项用一条记当前状态，其余用 related 连过去', () => {
    expect(splitRule(3)).toContain('当前状态')
    expect(splitRule(3)).toContain('related')
  })
})

describe('保存说明的规则：正文怎么写', () => {
  it('用自己的话写到没看过对话的人也能读懂；messageRef 讲原话出处和 memory_source', () => {
    expect(block('正文怎么写：')).toContain('让没看过对话的人也能读懂')
    expect(p('messageRef')).toContain('原话')
    expect(p('messageRef')).toContain('memory_source')
  })

  it('记决定那一条写依据、没选的方案、前提', () => {
    const line = writing('记决定')
    for (const word of ['依据', '没选的方案', '前提']) expect(line, word).toContain(word)
  })

  it('decision 的什么时候记写明否决的方案进「没选的方案」', () => {
    expect(typeOf('decision').whenToSave).toContain('没选的方案')
  })

  it('premises 参数讲前提、不和决定绑定；正文怎么写里 id 可填 premises', () => {
    expect(p('premises')).toContain('前提')
    expect(p('premises')).not.toContain('决定的前提')
    expect(block('正文怎么写：')).toContain('premises')
  })

  it('相对时间换成具体日期，不编日期', () => {
    expect(block('正文怎么写：')).toContain('具体日期')
    expect(block('正文怎么写：')).toContain('不编日期')
  })
})

describe('messageRef 随原话检索开关', () => {
  it('原话关着：参数里没有 messageRef，总说明和各参数说明都不提它', () => {
    const off = saveTool(general)
    const params = (off.parameters as unknown as { properties: Record<string, Param> }).properties
    expect(Object.keys(params)).not.toContain('messageRef')
    expect(off.description).not.toContain('messageRef')
    for (const [name, param] of Object.entries(params)) expect(param.description ?? '', name).not.toContain('messageRef')
  })

  it('原话开着：参数里有 messageRef，总说明和关着时一样', () => {
    expect(Object.keys(saveParams)).toContain('messageRef')
    expect(saveTool(general, { allowMessageRef: true }).description).toBe(saveTool(general).description)
  })
})

describe('保存说明的规则：怎么调用和参数', () => {
  it('只添加关联不带 change；content 重写先读全文；又被提到时填 corroborate，change 参数写明它要带 change', () => {
    const calls = block('怎么调用：')
    expect(calls).toMatch(/只添加 related、premises 或只换 topic 时，不带 change/)
    expect(calls).toMatch(/重写整条用 content[^\n]*先用 memory_search 读全文/)
    expect(question(1)).toContain('corroborate')
    expect(p('change')).toContain('记 corroborate 时必填')
  })

  it('只改事实时间或有效期：传 id、change 和要改的那一项', () => {
    expect(lineContaining(block('怎么调用：'), '只改事实时间或有效期')).toBe('- 只改事实时间或有效期：传 id、change 和要改的那一项。')
  })

  it('oldString 从当前正文原样摘取', () => {
    expect(editField('oldString')).toContain('原样摘取')
  })

  it('content 在 update 时替换全部旧正文', () => {
    expect(p('content')).toContain('update 时替换全部旧正文')
  })

  it('supersedes 接替的旧记忆搜不到', () => {
    expect(p('supersedes')).toContain('搜不到')
  })

  it('validFrom、validTo、factTime 在 update 时传 "" 清除', () => {
    expect(p('validTo')).toContain('""')
    expect(p('validTo')).toContain('清除')
    expect(p('factTime')).toContain('""')
    expect(p('validFrom')).toContain('update 传 "" 清除')
  })

  it('scope 新建时必填、通常填 workspace，用户明说才填 global，用户确认后才提升', () => {
    for (const word of ['新建时必填', '通常填 workspace', '明说', '用户确认后才提升']) expect(p('scope'), word).toContain(word)
    expect(p('scope')).not.toContain('默认')
  })

  it('整条 update 不用带 scope：更新那行列出 content 之外还要带的 name、type、summary、tags，scope 只在新建那行和参数的新建必填里', () => {
    const calls = block('怎么调用：')
    expect(lineContaining(calls, '更新：')).toContain('重写整条用 content，同时带 name、type、summary、tags')
    expect(lineContaining(calls, '更新：')).not.toContain('scope')
    expect(lineContaining(calls, '新建：')).toContain('scope')
  })

  it('新建必填的 name、type、scope、content、summary 在各自的参数里写明', () => {
    for (const name of ['name', 'type', 'scope', 'content', 'summary']) expect(p(name), name).toContain('新建时必填')
  })

  it('tags 写正文里没有的同义词和中英文别名，整条重写时不传就清空', () => {
    expect(p('tags')).toContain('中英文别名')
    expect(p('tags')).toContain('不传就清空')
  })

  it('非用户本人发起的轮次只能填后两种：说明和枚举的最后两项都是 environment-observed、agent-inferred', () => {
    expect(p('sourceMode')).toMatch(/不是用户本人发起[^。]*只能填后两种/)
    expect((saveParams.sourceMode as unknown as { enum: string[] }).enum.slice(-2)).toEqual(['environment-observed', 'agent-inferred'])
    const listed = [...p('sourceMode').matchAll(/([a-z]+-[a-z-]+)：/g)].map(m => m[1])
    expect(listed).toEqual((saveParams.sourceMode as unknown as { enum: string[] }).enum)
  })
})

describe('保存说明的规则：改动性质', () => {
  it('五种性质都在；第 2 问含补细节，第 3 问分出状态变化、纠错、替换', () => {
    for (const kind of CHANGE_KINDS) expect(CHANGE_KIND_QUESTIONS, kind).toContain(kind)
    expect(question(1)).toContain('corroborate')
    expect(question(2)).toContain('补细节')
    for (const kind of ['state-change', 'correct', 'replace']) expect(question(3), kind).toContain(kind)
  })

  it('第 2 问把进展算作 refine，旧内容里成立的信息都留着', () => {
    expect(question(2)).toContain('进展')
    expect(question(2)).toContain('refine')
    expect(question(2)).toContain('成立的信息都留着')
  })

  it('晚到的记成过去、分不清先后不改；不知道哪天变的照常更新', () => {
    for (const word of ['晚到', '分不清先后', '不知道哪天变的', '照常更新']) expect(question(4), word).toContain(word)
  })

  it('保存说明里的改动性质就是共用常量', () => {
    expect(guide).toContain(CHANGE_KIND_QUESTIONS)
  })
})

describe('保存说明的规则：旧状态、指令文件、子 agent', () => {
  it('旧状态还要单独查到时给新状态另建一条、用 related 连上，旧那条照第 3 问改；不出现「另一件事整个接替」', () => {
    const line = lineContaining(block('怎么调用：'), '旧状态')
    expect(line).toMatch(/给新状态另建一条，用 related 连上/)
    expect(line).toMatch(/旧那条里现在不成立的部分[^\n]*第 3 问/)
    expect(guide).not.toContain('另一件事整个接替了旧的那件')
  })

  it('和指令文件对不上时告诉用户，问要不要改', () => {
    const line = lineContaining(guide, '指令文件')
    expect(line).toContain('告诉用户')
    expect(line).toContain('问要不要改指令文件')
  })

  it('子 agent 段只在治理开着时出现', () => {
    expect(saveTool(general, { allowSubagent: true }).description).toContain('子 agent 会话里：')
    expect(saveTool(general).description).not.toContain('子 agent 会话里')
  })

  it('当前场景每个类型的 name 和 label 都列在说明里', () => {
    for (const scene of SCENES) {
      const registry = registryOf(scene)
      const description = saveTool(registry).description
      for (const t of registry.all()) expect(description, `${scene}/${t.name}`).toContain(`- ${t.name}（${t.label}）：`)
    }
  })
})

describe('类型说明的关键事实', () => {
  it('每类的什么时候记写出本类的典型情形', () => {
    const expected: Record<string, string> = {
      profile: '熟悉还是生疏', preference: '交付格式', knowledge: '规章制度', project: '分工和对接人', reference: '外部系统', decision: '没选的方案',
    }
    for (const [name, word] of Object.entries(expected)) expect(typeOf(name).whenToSave, name).toContain(word)
  })

  it('procedure 的定义只写一句定位，步骤怎么写交给写法和例子，不罗列「完成某类任务的顺序、关键命令或操作」', () => {
    expect(typeOf('procedure').description).not.toContain('完成某类任务的顺序、关键命令或操作')
  })

  it('行为偏好、参考引用不带例子，写法一句话说得清；其余五类带', () => {
    expect([...BUILTIN_TYPES, ...PRESET_TYPES].filter(t => t.description.includes('例：')).map(t => t.name)).toEqual(['profile', 'knowledge', 'project', 'procedure', 'decision'])
  })
})

describe('memory_search 说明的关键事实', () => {
  const search = searchTool(general)
  const params = (search.parameters as unknown as { properties: Record<string, Param> }).properties
  const all = [search.description, ...Object.values(params).map(x => x.description ?? '')].join('\n')

  it('代码去 grep 查；query 填 id 取全文；history、version 看历史；只给 types 按类型列；topic 传 * 列主题', () => {
    expect(search.description).toContain('grep')
    expect(search.description).toContain('- 取一条的当前全文：query 填它的 id，source 传 memory。')
    expect(search.description).toMatch(/history[^\n]*version/)
    expect(search.description).toContain('只给 types')
    expect(all).toContain('topic 传 *')
  })

  it('原话不翻页，引用交给 memory_source，中英文写法不互通', () => {
    expect(search.description).not.toContain('补搜')
    expect(search.description).toContain('- 原话不翻页；结果里写着会接着给时，原样带上 query 再搜一次。连着搜原话有次数上限。')
    expect(search.description).toContain('memory_source')
    expect(search.description).toContain('中英文写法不互通')
  })
})

describe('memory_confirm 说明的关键事实', () => {
  // 只用到工具定义，执行依赖不会被调用
  const confirm = createConfirmTool({} as never)
  /** 全部裁决名：八个写死，不从常量推，表和常量才能真的互相校验。 */
  const ALL_VERDICTS = ['keep-left', 'keep-right', 'keep-both', 'not-conflict', 'exception', 'dismiss', 'as-versions', 'adopt']
  const tableBlock = confirm.description.split('\n\n').find(b => b.startsWith('每种发现能用的裁决：'))
  if (tableBlock === undefined) throw new Error('memory_confirm 说明里没有「每种发现能用的裁决：」一段')
  const table = tableBlock.split('\n').slice(1)
  /** 对照表里写着某个发现种类的那一行。 */
  const rowOf = (kind: string) => table.filter(l => l.includes(`（${kind}）`))
  /** 按整词找裁决名：rule-exception、（exception）这类发现种类名里的不算。 */
  const hasVerdict = (text: string, verdict: string) => new RegExp(`(^|[^\\w-])${verdict}($|[^\\w-（）])`).test(text)
  /**
   * 一行冒号后各分句里的裁决：「adopt 以外的全部」展开成其余七个，「不能用 X」这种排除句不算，
   * 其余分句出现裁决名就算数，分号后多写一个裁决也会被比出来。
   */
  const verdictsIn = (row: string) => {
    const found = new Set<string>()
    for (const clause of row.slice(row.indexOf('：') + 1).split('；')) {
      if (clause.includes('不能用')) continue
      const all = clause.includes('adopt 以外的全部')
      for (const v of ALL_VERDICTS) if (all ? v !== 'adopt' : hasVerdict(clause, v)) found.add(v)
    }
    return [...found]
  }

  it('写明 refresh、accept-subagent、resolve 三个动作', () => {
    for (const action of ['refresh', 'accept-subagent', 'resolve']) expect(confirm.description, action).toContain(`action=${action}：`)
  })

  it('八个发现种类名和全部裁决名都在，写明选错会误删记忆', () => {
    for (const kind of [...Object.keys(VERDICTS_BY_KIND), 'important-pending']) expect(confirm.description, kind).toContain(`（${kind}）`)
    for (const verdict of ALL_VERDICTS) expect(hasVerdict(confirm.description, verdict), verdict).toBe(true)
    expect(confirm.description).toContain('选错会误删记忆')
    expect(confirm.description).toContain('指令文件现在的内容')
  })

  it('不指向默认不加载的 memory_scan、memory_promote', () => {
    const params = (confirm.parameters as unknown as { properties: Record<string, Param> }).properties
    const all = [confirm.description, ...Object.values(params).map(x => x.description ?? '')].join('\n')
    expect(all).not.toContain('memory_scan')
    expect(all).not.toContain('memory_promote')
  })

  it('对照表每种发现能用的裁决和 VERDICTS_BY_KIND 逐项一致', () => {
    for (const [kind, verdicts] of Object.entries(VERDICTS_BY_KIND)) {
      const rows = rowOf(kind)
      expect(rows, kind).toHaveLength(1)
      expect([...verdictsIn(rows[0]!)].sort(), kind).toEqual([...verdicts].sort())
    }
  })

  it('keep-left、keep-right 那条写明保留发现里 memoryIds 的第一条或第二条', () => {
    expect(lineStartingWith(confirm.description, '- keep-left、keep-right：')).toContain('第一条或第二条')
  })

  it('对照表里「重要、等你定」按原来的种类裁决，带梦境方案的另有 adopt', () => {
    const [row] = rowOf('important-pending')
    expect(row).toContain('原来的发现种类')
    expect(row).toContain('adopt')
  })
})

describe('memory_load_tools 说明的关键事实', () => {
  const entry = createLoadToolsTool(new AgentToolLoads(() => []))

  it('写明四个工具在这次调用返回后才可用，不让模型以为同一次回复里就能接着调', () => {
    expect(entry.description).toContain('这次返回后，这四个工具就能调用')
    expect(entry.description).not.toContain('下一步')
  })

  it('四个工具各占一行，写明做什么事时用它', () => {
    const uses: Record<string, string[]> = {
      memory_snapshot: ['恢复误删或改坏的记忆', '手动备份', '和现在的差别'],
      memory_scan: ['体检记忆', '矛盾', '重复', '过期', '疑似密钥', '和指令文件冲突'],
      memory_health: ['健康分', '待处理发现', '处理建议'],
      memory_promote: ['提升到全局', '写进 AGENTS.md'],
    }
    for (const [tool, words] of Object.entries(uses)) {
      const line = lineStartingWith(entry.description, `- ${tool}：`)
      for (const word of words) expect(line, `${tool} ${word}`).toContain(word)
    }
  })

  it('开头写明调用时机：要做这些事而列表里没有对应工具时先调它、不用带参数；同一个会话加载一次就够', () => {
    expect(entry.description.split('\n')[0]).toMatch(/工具列表里又没有对应的工具时，先调用它，不用带参数：$/)
    expect(entry.description).toMatch(/同一个会话加载一次就够。$/)
  })
})

describe('memory_promote 说明的关键事实', () => {
  it('用户点名的直接提升，提升建议里的候选先让用户勾选', () => {
    const d = createPromoteTool({} as never).description
    expect(d).toContain('用户点名要提升的记忆直接提升')
    expect(d).toContain('提升建议里的候选，调用前先用 ask_user_question 让用户勾选')
    expect(d).not.toContain('必须先用 ask_user_question 让用户勾选确认要提升哪些')
  })
  const promote = createPromoteTool({} as never)
  const params = (promote.parameters as unknown as { properties: Record<string, Param> }).properties

  it('能提升任意项目记忆，ids 可以是提升建议里的，也可以是用户点名的', () => {
    expect(promote.description.split('。')[0]).not.toContain('候选')
    expect(lineContaining(promote.description.replaceAll('。', '\n'), 'ids 取')).toContain('用户点名的记忆')
  })

  it('target 不写死默认值：不传时按用户设置，出厂是 global', () => {
    for (const word of ['不传时按用户设置', '出厂是 global']) expect(params.target!.description, word).toContain(word)
    expect(params.target!.description).not.toContain('默认')
  })
})
