import type { MemoryTypeDefinition } from './types.ts'
import { TypeRegistryError } from './errors.ts'
import { DECAY_DAYS_MAX, GENERAL_SCENE, SCENE_MAX_TYPES } from './contract-codes.ts'
import { CHANGE_KIND_QUESTIONS, CHANGE_TRAIL_CAP } from './change.ts'
import { injectionText } from './index-line.ts'

/** 场景：从类型池里挑的一组类型（含通用类型），顺序无意义，类型表按类型池顺序排。 */
export interface SceneConfig {
  label: string
  types: readonly string[]
}

export interface TypeRegistryConfig {
  /** 当前场景 id：GENERAL_SCENE（通用）或 scenes 的键。 */
  template: string
  customTypes: Record<string, Omit<MemoryTypeDefinition, 'name'>>
  /** 不传时为出厂的编码、办公两项（同配置 schema 默认值）。 */
  scenes?: Readonly<Record<string, SceneConfig>>
  /** 删掉的预设类型：不进类型池，和退役类型一样只供读取。 */
  removedPresetTypes?: readonly string[]
  /** 通用五类改过的确认周期（天），按类型名；没写的按出厂周期。预设和自建类型的周期在各自定义里。 */
  builtinDecayDays?: Readonly<Record<string, number>>
  /** 通用五类改过的字段，按类型名；只认 BUILTIN_OVERRIDE_FIELDS 五项，没写的字段按出厂。确认周期在 builtinDecayDays。 */
  builtinTypeOverrides?: Readonly<Record<string, BuiltinTypeOverride>>
}

/** 通用类型能改的字段：中文名、英文名锁定，确认周期另存在 builtinDecayDays。 */
const BUILTIN_OVERRIDE_FIELDS = ['description', 'whenToSave', 'howToUse', 'recall', 'governancePriority'] as const

/** 一类通用类型改过的字段；没写的按出厂，写了空串也按用户写的。 */
export type BuiltinTypeOverride = Partial<Pick<MemoryTypeDefinition, typeof BUILTIN_OVERRIDE_FIELDS[number]>>

export const BUILTIN_TYPES: readonly MemoryTypeDefinition[] = [
  {
    name: 'profile', label: '用户画像',
    description: '用户本人相对稳定的背景和特点。正文以「用户」开头，同一方面合成一条。例：用户说「我在上海做平面设计，下班后在自学日语，目标是考过 N1」→ 记两条：「用户在上海做平面设计」「用户业余时间在自学日语，目标是通过 N1 考试」',
    whenToSave: '用户说到自己的身份、工作或学习背景、所在地区、语言、生活习惯（作息、饮食、出行）、家庭、兴趣、长期目标；或者言行显出对某项知识、技能、工具熟悉还是生疏（「这块我很熟」「第一次接触这个」）。用户没明说的性别、年龄等不从姓名或上下文推断。',
    howToUse: '按用户的情况调整回答：熟悉的领域直接给结论和关键细节，生疏的领域补上背景、术语先解释再用；举例、时间安排和用语贴合用户的背景、所在地和作息。',
    recall: 'core', decayDays: null, governancePriority: 'low',
  },
  {
    name: 'preference', label: '行为偏好',
    description: '用户对你做事方式的持续要求。正文先写在什么事上要你怎么做，适用范围照用户说的写，句号后写「原因：」，用户没说原因就写「背景：」和当时在做的事；一条只写一项要求。例：用户说「以后帮我订酒店都挑带厨房的，出门在外我想自己做饭」→ 记「用户订酒店时要选带厨房的。原因：出门在外想自己做饭。」',
    whenToSave: '用户对做法、工具、交付格式、沟通方式提出以后都适用的要求（「以后都…」「每次…」），纠正你的做法并要以后照新的来（「换成…」「下次别…」），明确认可你的某个做法（「对，以后就这样」），或者反复改写、撤销、拒绝同一类做法。',
    howToUse: '同类事情直接照做，不用再问；用户这次的话和这条不一致时，这次按用户的话做，用户表明以后都这样再更新这条。',
    recall: 'core', decayDays: null, governancePriority: 'medium',
  },
  {
    name: 'knowledge', label: '事实与经验',
    description: '确认过、以后还用得上的事实和经验。正文把成立条件（版本、环境、适用范围）写进句子，出处是资料的，句号后写「依据：」；没找到、行不通这类结论写明在什么范围试过，推测的写明是推测。例：用户说「财务刚通知，25 号以后交的报销都算下个月」→ 记「公司报销每月 25 日截止，之后提交的计入下月。依据：财务部门通知。」',
    whenToSave: '确认了以后还会用到的规章制度，工具、设备的行为，查明了一个问题的原因，验证了某个做法有效或行不通，或者用户贴来的、你查到的资料（报错、接口结构、数据格式）里有以后用得上的事实，这时记事实本身。',
    howToUse: '遇到同类问题先按这条判断，省掉重复排查；条件（版本、环境）和眼前对不上时，先核对再用。',
    recall: 'search', decayDays: 90, governancePriority: 'high',
  },
  {
    name: 'project', label: '项目信息',
    description: '进行中的项目或个人事项现在的状态，一件事项一条，写明对应的日期。例：用户说「学院礼堂要装修，答辩从 12 月 20 日提前到 12 月 10 日了，我得 11 月底前把初稿交给导师」→ 记「用户的毕业论文答辩从 12 月 20 日提前到 12 月 10 日，初稿要在 11 月 30 日前交给导师。原因：学院礼堂要装修。」',
    whenToSave: '项目或个人事项定下或改了目标、范围、里程碑、截止日期、分工和对接人、采用的方案，里程碑完成，或者出现影响后续安排的进展、阻塞（用户告知，或你从资料、执行结果里确认）。',
    howToUse: '用它理解当前请求所处的事项和约束（截止日期、范围、负责人）。这类信息变得快：检索结果和全文里标了「可能过时」的，先核对再用；主题行写了「其中 N 条很久未确认」的，用到这个主题里的记忆前先检索，看哪几条多久没确认。',
    recall: 'search', decayDays: 30, governancePriority: 'high',
  },
  {
    name: 'reference', label: '参考引用',
    description: '和项目有关的资料在哪里、里面有什么。正文写位置、内容和什么时候该去看；name 写清是什么资料，summary 带上位置。例：用户说「接口文档在仓库的 docs/api 目录，第三方支付的接口说明看 https://pay.example.com/docs」→ 记两条：「项目接口文档在仓库 docs/api 目录，改接口前先看这里」「第三方支付接口说明在 https://pay.example.com/docs，对接支付时查这里」',
    whenToSave: '用户指出和项目有关的资料在哪里（文件路径、网页链接、外部文档、系统或看板入口），或者你在任务里找到以后会反复用到的资料入口。',
    howToUse: '用户提到相关的资料或问题时，直接按摘要里的位置去查；摘要不够用时，再用 memory_search 按 id 取出全文；你去不了的位置（如别人的系统）告诉用户去哪里找。',
    recall: 'search', decayDays: null, governancePriority: 'medium',
  },
]

/** 预设类型：编码、办公出厂场景各带一类，自定义场景也能勾选。 */
export const PRESET_TYPES: readonly MemoryTypeDefinition[] = [
  {
    name: 'procedure', label: '可复用流程',
    description: '实际用过、确认有效的多步骤做法。正文先写适用的任务和前提，再按顺序写步骤，最后写容易出错的地方和对策；步骤里写稳定的命令和位置。例：用户说「发版就按这个顺序，用了三次都顺：改版本号和 CHANGELOG，打包核对文件清单，再发布；刚发布装不上报 404 是正常的，等十分钟再试」→ 记「发布 npm 包的步骤，已顺利用过三次：改版本号和 CHANGELOG → 打包并核对文件清单 → 发布 → 等十分钟再验证安装。注意：刚发布时安装报 404 属正常，按最后一步等十分钟即可。」',
    whenToSave: '同一套做法多次用下来都有效；用户要求以后照一套多步骤做法来做；做完一件复杂的事，其中的步骤、踩过的坑和解法实际验证有效。',
    howToUse: '做同类任务前先照这条的步骤走；某一步和现状对不上（命令、路径变了）时，做完后更新这条。',
    recall: 'search', decayDays: null, governancePriority: 'medium',
  },
  {
    name: 'decision', label: '决定',
    description: '有明确当事人的决定和承诺。决定写成谁定了什么，句号后依次写「依据：」「没选的方案：」「前提：」，说不出的项略过；承诺写成谁答应谁在什么时候前做什么。例：用户说「和财务经理定了，Q3 超支，Q4 外包预算先砍掉，只砍一半补不上缺口，前提是 Q4 不再接新项目；他答应 11 月 7 日前把新预算表发我」→ 记两条：「用户和财务经理决定先砍掉 Q4 外包预算。依据：Q3 超支。没选的方案：只砍一半，补不上缺口。前提：Q4 不再接新项目。」「财务经理答应在 11 月 7 日前把新预算表发给用户。」',
    whenToSave: '对话里或你查阅的资料（会议纪要、邮件、聊天记录）里定下一项决定或有人做出承诺时记。用户否决某个方案并说了原因的，连同原因写进「没选的方案：」。',
    howToUse: '处理相关事项时按已定的决定和承诺来；用户问到时说明依据，并提到临近的截止日期。',
    recall: 'search', decayDays: 30, governancePriority: 'high',
  },
]

/** 退役类型：0.1.x 办公模板的承诺（并进决定）、人物。已有记忆按原定义读，任何场景都不能再新增；自建同名类型就是新类型，旧记忆按新定义读。 */
export const RETIRED_TYPES: readonly MemoryTypeDefinition[] = [
  { name: 'commitment', label: '承诺', description: '谁答应了什么、面向谁、截止时间', whenToSave: '谁答应了什么、面向谁、截止什么时候', howToUse: '用户问到相关事项时，说明这项承诺和它的截止日期。', recall: 'core', decayDays: 14, governancePriority: 'high' },
  { name: 'person', label: '人物', description: '协作者的角色、沟通偏好、负责范围', whenToSave: '协作者的角色、沟通偏好、负责范围', howToUse: '和这位协作者打交道或给对方写东西时，按对方的角色和沟通偏好来。', recall: 'search', decayDays: null, governancePriority: 'medium' },
]

const BUILTIN_NAMES = BUILTIN_TYPES.map(t => t.name)

/** 编码、办公的出厂组成，也是配置 scenes 的默认值。 */
export const PRESET_SCENES: Record<'coding' | 'office', { label: string; types: string[] }> = {
  coding: { label: '编码', types: [...BUILTIN_NAMES, 'procedure'] },
  office: { label: '办公', types: [...BUILTIN_NAMES, 'decision'] },
}

export const FALLBACK_POLICY: Omit<MemoryTypeDefinition, 'name' | 'label' | 'description'> = {
  whenToSave: '跨会话可能还有用、未来的你会因此做得更好', recall: 'search', decayDays: 90, governancePriority: 'high',
}

// 通用层：跨类型的原则、写法、粒度、更新规则。各类型记什么（description）、什么时候记（whenToSave）由 renderSaveDescription 拼在其后；
// 带入后怎么用（howToUse）不在这里，在注入快照里贴着记忆写（snapshot.ts）。改动性质的问题和变化记录条数取自 change.ts。
// 细则（正文过长、全局记忆只并入通用内容等）由保存结果和拒绝文字讲，这里只讲决策和参数怎么配合。
// messageRef 只在原话检索开着时能用（关着时入口拒绝），补证那行按注册时的开关写，关着时不提它。
const saveGuide = (allowMessageRef: boolean) => `在任务过程中主动记下跨会话有用的信息，标准是以后的你会因为这条做得更好。
用户明确要你记住的，或者你推断需要记住的信息，按最贴合的类型记下。存下的记忆界面会展示给用户，不必专门回应，不用提 id 和类型。
这些不记：步骤级进度、还没落地的探索、你没被采纳的提议、AGENTS.md 和 CLAUDE.md 里已有的、项目里随时能读到的代码和文件、没有依据的猜测、琐碎的事。

分条：
- 一条记一件事或一个状态。两部分会在不同场景用到、或会各自变化，就分开；同一件事的前因后果、拿不准要不要分的，并成一条；不同主体的事、不同日期的独立事件各记一条。
- 和已有记忆是同一件事（状态变了、多了细节），更新那条；是相关的另一件事，新建，用 topic 归进同一主题或用 related 连上。拿不准有没有，先用 memory_search 查。
- 持续推进的事项用一条记当前状态，属于它的决定、事实、资料入口单独成条，用 related 连过去。

几种调用：
- 新建：action=create，带 name、type、scope、content、summary。
- 改内容：action=update，带 id 和 change。改几处用 edits；用 content 重写整条时还要带 name、type、summary 和 tags，content 替换全文，先读全文（memory_search 的 query 填 id）。
- 补证：update 带 id 和 change=corroborate${allowMessageRef ? '，可带 messageRef' : ''}。
- 只改事实时间：update 带 id、change 和 factTime。
- 只挂关联、前提或换主题：update 带 id 和 related、premises 或 topic，不带 change。

change 按顺序问：
${CHANGE_KIND_QUESTIONS}

旧内容去哪：state-change 和 replace 把旧正文存成历史版本，memory_search 用 id 配 history 能读到。关键词检索只比对现在的内容，以及变化记录（最多留 ${CHANGE_TRAIL_CAP} 条）里 previous 摘的那句，命中那句时给的也是现在的内容。supersedes 接替的旧记忆会失效、搜不到。有 id 找不到时整条不保存。旧状态以后还要作为一条记忆被查到，就把新状态另建一条，用 related 连上；旧那条里现在不成立的部分照上面第 3 问改。

正文写法：
- 结论在前；原因、依据这类补充接在句号后，写在同一段，不加括号补注。
- 第三人称，写明主体，提到用户都写「用户」。
- 用自己的话概括，不看对话也能懂：谁、什么情况、定了什么写上；人名、数字、命令、路径照原样写，适用范围和确定程度照原话。
- 相对时间换成具体日期，确定不了的保留原精度，不编日期。
- 记决定时写清谁定了什么、依据、没选的方案和原因、前提。
- 只写有依据的，不替用户编理由；使用场景和注意事项只写类型说明要的，不写行号、临时路径这类很快过时的细节；提到别的记忆写名称，id 填进 related 或 premises。
- 记下的时间、写入经过插件会记，正文不写；第三方出处写进「依据：」。

要记的和 AGENTS.md、CLAUDE.md 的规定对不上时，告诉用户哪里不一致，问要不要改指令文件。`

export interface TypeRegistry {
  get(name: string): MemoryTypeDefinition
  has(name: string): boolean
  all(): MemoryTypeDefinition[]
  /** allowMessageRef：原话检索开着时为真，说明里写补证可带 messageRef；缺省按关着写。 */
  renderSaveDescription(options?: { allowMessageRef?: boolean }): string
}

/** buildTypeRegistry 的结果：类型表本身，外加场景配置有问题时的警告（由调用方打日志）。 */
export interface BuiltTypeRegistry extends TypeRegistry {
  readonly warnings: readonly string[]
}

export function assertNoBuiltinCollision(types: readonly MemoryTypeDefinition[], origin: string): void {
  for (const t of types) {
    if (BUILTIN_TYPES.some(b => b.name === t.name)) {
      throw new TypeRegistryError('builtin-collision', `${origin}类型 "${t.name}" 与内置类型重名，内置五类不可覆盖`)
    }
  }
}

/** 通用五类套上改过的确认周期；不是通用类型的名字、不是 1 到 DECAY_DAYS_MAX 的整数的周期忽略并警告。 */
function withDecayDays(periods: Readonly<Record<string, number>>, warnings: string[]): MemoryTypeDefinition[] {
  const names = Object.keys(periods)
  const unknown = names.filter(name => !BUILTIN_NAMES.includes(name))
  if (unknown.length > 0) warnings.push(`builtinDecayDays 里的 ${unknown.join('、')} 不是通用类型，已忽略`)
  const isValid = (days: number) => Number.isInteger(days) && days >= 1 && days <= DECAY_DAYS_MAX
  const invalid = names.filter(name => BUILTIN_NAMES.includes(name) && !isValid(periods[name]!))
  if (invalid.length > 0) warnings.push(`builtinDecayDays 里 ${invalid.join('、')} 的天数不是 1 到 ${DECAY_DAYS_MAX} 的整数，按出厂周期`)
  return BUILTIN_TYPES.map((t) => {
    const days = Object.hasOwn(periods, t.name) ? periods[t.name]! : undefined
    return days !== undefined && isValid(days) ? { ...t, decayDays: days } : t
  })
}

/**
 * 通用五类套上用户改过的字段：只取 BUILTIN_OVERRIDE_FIELDS 五项、按键在不在取值（空串也算改过）。
 * 宿主解析配置不严格，一项里手写的 label、decayDays 等会留在解析结果里，所以不整项展开合并。不是通用类型的名字忽略并警告。
 */
function withOverrides(types: readonly MemoryTypeDefinition[], overrides: Readonly<Record<string, BuiltinTypeOverride>>, warnings: string[]): MemoryTypeDefinition[] {
  const unknown = Object.keys(overrides).filter(name => !BUILTIN_NAMES.includes(name))
  if (unknown.length > 0) warnings.push(`builtinTypeOverrides 里的 ${unknown.join('、')} 不是通用类型，已忽略`)
  return types.map((t) => {
    const override = Object.hasOwn(overrides, t.name) ? overrides[t.name]! : {}
    const picked = Object.fromEntries(BUILTIN_OVERRIDE_FIELDS.filter(field => Object.hasOwn(override, field)).map(field => [field, override[field]]))
    return Object.keys(picked).length > 0 ? { ...t, ...picked } : t
  })
}

export function buildTypeRegistry(config: TypeRegistryConfig): BuiltTypeRegistry {
  const customTypes = Object.entries(config.customTypes).map(([name, def]) => ({ name, ...def }))
  assertNoBuiltinCollision(customTypes, '自定义')

  const warnings: string[] = []
  const removedNames = config.removedPresetTypes ?? []
  const unknown = removedNames.filter(name => !PRESET_TYPES.some(t => t.name === name))
  if (unknown.length > 0) warnings.push(`removedPresetTypes 里的 ${unknown.join('、')} 不是预设类型，已忽略`)
  const removed = PRESET_TYPES.filter(t => removedNames.includes(t.name))
  const builtins = withOverrides(withDecayDays(config.builtinDecayDays ?? {}, warnings), config.builtinTypeOverrides ?? {}, warnings)

  // 类型池：内置 → 预设 → 自建（自建与预设同名 = 改过的预设，与退役同名 = 新类型）。删掉的预设只供读取，同名自建不生效
  const pool = new Map<string, MemoryTypeDefinition>()
  for (const t of [...builtins, ...PRESET_TYPES]) {
    if (!removed.includes(t)) pool.set(t.name, t)
  }
  const retired = new Map([...RETIRED_TYPES, ...removed].map(t => [t.name, t]))
  for (const t of customTypes) {
    if (removed.some(r => r.name === t.name)) {
      warnings.push(`预设类型 "${t.name}" 已删除，customTypes 里的同名定义不生效`)
      continue
    }
    pool.set(t.name, t)
    retired.delete(t.name)
  }

  const general = () => BUILTIN_TYPES.map(t => t.name)
  const pickScene = (): string[] => {
    if (config.template === GENERAL_SCENE) return general()
    const scenes: Readonly<Record<string, SceneConfig>> = config.scenes ?? PRESET_SCENES
    const scene = Object.hasOwn(scenes, config.template) ? scenes[config.template] : undefined
    if (scene === undefined) {
      warnings.push(`场景 "${config.template}" 不存在，按通用场景运行`)
      return general()
    }
    const skipped = scene.types.filter(name => !pool.has(name))
    if (skipped.length > 0) warnings.push(`场景 "${config.template}" 里的类型 ${skipped.join('、')} 不存在、已退役或已删除，已跳过`)
    const picked = [...pool.keys()].filter(name => scene.types.includes(name))
    if (picked.length === 0) {
      warnings.push(`场景 "${config.template}" 没有可用的类型，按通用场景运行`)
      return general()
    }
    if (picked.length > SCENE_MAX_TYPES) {
      warnings.push(`场景 "${config.template}" 超过 ${SCENE_MAX_TYPES} 类，只用前 ${SCENE_MAX_TYPES} 类`)
      return picked.slice(0, SCENE_MAX_TYPES)
    }
    return picked
  }
  const map = new Map(pickScene().map(name => [name, pool.get(name)!]))

  return {
    warnings,
    // 读时认得类型池和退役类型（切场景、退役后已有记忆照常带入、能搜到），写时 has 只认当前场景
    get: name => map.get(name) ?? pool.get(name) ?? retired.get(name) ?? { name, label: name, description: '', ...FALLBACK_POLICY },
    has: name => map.has(name),
    all: () => [...map.values()],
    renderSaveDescription(options = {}) {
      // 自建和改过的预设由用户填写：四项各折成一行，换行、标题行、代码围栏不会打乱说明的结构
      const lines = [...map.values()].map(t => `- ${injectionText(t.name)}（${injectionText(t.label)}）：${injectionText(t.description)}\n  什么时候记：${injectionText(t.whenToSave)}`)
      return `${saveGuide(options.allowMessageRef === true)}\n\n各类型记什么、什么时候记：\n${lines.join('\n')}`
    },
  }
}
