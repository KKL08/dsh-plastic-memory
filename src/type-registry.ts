import type { MemoryTypeDefinition } from './types.ts'
import { TypeRegistryError } from './errors.ts'
import { DECAY_DAYS_MAX, GENERAL_SCENE, SCENE_MAX_TYPES } from './contract-codes.ts'
import { CHANGE_KIND_QUESTIONS } from './change.ts'
import { injectionText } from './index-line.ts'
import { CONTENT_LENGTH_HINT } from './save-signals.ts'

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
}

export const BUILTIN_TYPES: readonly MemoryTypeDefinition[] = [
  {
    name: 'profile', label: '用户画像',
    description: '用户本人相对稳定的情况：身份和角色、工作或学习背景、所在地区、语言习惯、日常生活里的习惯（作息、饮食、出行等）和家庭情况、个人兴趣、长期目标，以及对各类知识、技能和工具的熟悉程度。正文：一句第三人称陈述，以「用户」开头，只写用户说到的情况，用平常说话的词写清楚；同一方面的情况合成一条（工作背景一条、某项技能一条、所在地区一条），情况变了就更新原来那条。例：用户说「我在上海做平面设计，下班后在自学日语，目标是考过 N1」→ 记两条：「用户在上海做平面设计」「用户业余时间在自学日语，目标是通过 N1 考试」',
    whenToSave: '用户说到自己的身份、工作或学习经历、所在地区、语言习惯、日常生活里的习惯（作息、饮食、出行等）、家庭情况、个人兴趣、长期目标；用户的话或实际表现体现出对某项知识或技能的熟悉程度（「这块我很熟」「第一次接触这个」）',
    howToUse: '按用户的情况调整回答：熟悉的领域直接给结论和关键细节，生疏的领域补上背景、术语先解释再用；举例、时间安排和用语贴合用户的背景、所在地和作息。',
    recall: 'core', decayDays: null, governancePriority: 'low',
  },
  {
    name: 'preference', label: '行为偏好',
    description: '用户对你做事方式的持续要求：在项目或任务里习惯用的做法、工具、交付格式、沟通方式等，来自用户直接提出、纠正或明确认可，以后同类事情都照这个做。正文：先写要求，以「用户」开头，写清在什么事上要你怎么做，适用范围照用户说的写；句号后写「原因：」，概括用户给的原因（包括用户讲的过往经历）；用户没说原因，就写「背景：」和提出时在做的事。一条只写一项要求。例：用户说「以后帮我订酒店都挑带厨房的，出门在外我想自己做饭」→ 记「用户订酒店时要选带厨房的。原因：出门在外想自己做饭。」',
    whenToSave: '用户提出一项以后都适用的要求（「以后都…」「每次…」）；用户纠正你的做法，并希望以后照新的来（「换成…」「下次别…」）；用户明确认可你的某个做法并希望保持（「对，以后就这样」）；用户反复改写、撤销或拒绝同一类做法',
    howToUse: '同类事情直接照做，不用再问；用户这次的话和这条不一致时，这次按用户的话做，用户表明以后都这样再更新这条。',
    recall: 'core', decayDays: null, governancePriority: 'medium',
  },
  {
    name: 'knowledge', label: '事实与经验',
    description: '经过确认、以后还会用到的事实和经验：规章制度、工具和设备的行为、查明的问题原因、验证过有效或行不通的做法。正文：先写事实，成立的条件（版本、环境、适用范围）写在句子里；依据是资料出处（文档、通知、报错、实测）的，句号后写「依据：」和这个出处，用户本人说的情况直接写成事实；没找到、行不通这类结论写明在什么范围试过，推测的写明是推测。例：用户说「财务刚通知，25 号以后交的报销都算下个月」→ 记「公司报销每月 25 日截止，之后提交的计入下月。依据：财务部门通知。」',
    whenToSave: '确认了一条以后还会用到的规则或事实；查明了一个问题的原因；验证了某个做法有效或行不通；用户贴来的或你查到的资料（报错、接口结构、数据格式、文件内容）里有以后用得上的事实（记事实本身）',
    howToUse: '遇到同类问题先按这条判断，省掉重复排查；条件（版本、环境）和眼前对不上时，先核对再用。',
    recall: 'search', decayDays: 90, governancePriority: 'high',
  },
  {
    name: 'project', label: '项目信息',
    description: '进行中的项目或个人事项的当前状态：目标、范围、里程碑、截止日期、分工和对接人、当前采用的方案、进展和阻塞，状态会随事情推进变化，旧状态要留。正文：一件事项记一条，写清当前状态和对应的具体日期，说得出原因的，句号后写「原因：」；情况换了、旧状态不再成立时，把这条改写成现在的状态，change 填 state-change，旧状态自动留成历史版本；多了进展用 refine 追加。记事项层面的状态，这一轮做到哪一步、正在改哪个文件这类步骤级进度留在会话里。例：用户说「学院礼堂要装修，答辩从 12 月 20 日提前到 12 月 10 日了，我得 11 月底前把初稿交给导师」→ 记「用户的毕业论文答辩从 12 月 20 日提前到 12 月 10 日，初稿要在 11 月 30 日前交给导师。原因：学院礼堂要装修。」',
    whenToSave: '项目或个人事项定下目标、范围或截止日期；里程碑完成；计划、分工或范围有变化（更新原来那条）；出现影响后续安排的进展或阻塞（用户告知，或你从资料、执行结果里确认）',
    howToUse: '用它理解当前请求所处的事项和约束（截止日期、范围、负责人）。这类信息变得快：检索结果和全文里标了「可能过时」的，先核对再用；主题行写了「其中 N 条久未确认」的，用到这个主题里的记忆前先检索，看哪几条多久没确认。',
    recall: 'search', decayDays: 7, governancePriority: 'high',
  },
  {
    name: 'reference', label: '参考引用',
    description: '与项目相关的外部资料在哪里：文件路径、网页链接、外部文档，或系统、看板里的资料入口，以及简要概括里面有什么。正文：写位置、里面有什么、什么时候该去看；标题写清是什么资料（如「支付接口文档」），摘要里写上位置。例：用户说「接口文档在仓库的 docs/api 目录，第三方支付的接口说明看 https://pay.example.com/docs」→ 记两条：「项目接口文档在仓库 docs/api 目录，改接口前先看这里」「第三方支付接口说明在 https://pay.example.com/docs，对接支付时查这里」',
    whenToSave: '用户指明某份与项目有关的资料文件在哪里（路径、链接、系统入口等）；或者你在分析任务过程中找到一个以后项目中会反复用到的资料入口',
    howToUse: '用户提到相关的资料或问题时，直接按摘要里的位置去查；摘要不够用时，再用 memory_search 按 id 取出全文；你去不了的位置（如别人的系统）告诉用户去哪里找。',
    recall: 'search', decayDays: null, governancePriority: 'medium',
  },
]

/** 预设类型：编码、办公出厂场景各带一类，自定义场景也能勾选。 */
export const PRESET_TYPES: readonly MemoryTypeDefinition[] = [
  {
    name: 'procedure', label: '可复用流程',
    description: '实际用过、确认有效的多步骤做法：完成某类任务的顺序、关键命令或操作，以及容易出错的地方和解法。正文：先写适用的任务和前提，再按顺序写步骤，最后写容易出错的地方和对策；步骤里写稳定的命令和位置。例：用户说「发版就按这个顺序，用了三次都顺：改版本号和 CHANGELOG，打包核对文件清单，再发布；刚发布装不上报 404 是正常的，等十分钟再试」→ 记「发布 npm 包的步骤，已顺利用过三次：改版本号和 CHANGELOG → 打包并核对文件清单 → 发布 → 等十分钟再验证安装。注意：刚发布时安装报 404 属正常，按最后一步等十分钟即可。」',
    whenToSave: '同一套做法已经多次用下来都有效；用户要求以后照一套多步骤做法来做；做完一件复杂的事，其中的步骤、踩过的坑和解法实际验证有效',
    howToUse: '做同类任务前先照这条的步骤走；某一步和现状对不上（命令、路径变了）时，做完后更新这条。',
    recall: 'search', decayDays: 90, governancePriority: 'medium',
  },
  {
    name: 'decision', label: '决定',
    description: '有明确当事人的决定和承诺：谁定了什么、依据是什么，谁答应谁做什么、什么时候完成，决定会变，旧决定要留。正文：一条写一项决定或一项承诺。决定写成谁决定了什么，句号后依次写「依据：」「没选的方案：」「前提：」，说不出的项略过；用户否决某个方案并说了原因的，连同原因写进「没选的方案：」。承诺写成谁答应谁在什么时候前做什么。决定改了就把这条改写成新的决定，change 填 state-change，旧决定自动留成历史版本；事后有了结果，用 refine 追加。例：用户说「和财务经理定了，Q3 超支，Q4 外包预算先砍掉，只砍一半补不上缺口，前提是 Q4 不再接新项目；他答应 11 月 7 日前把新预算表发我」→ 记两条：「用户和财务经理决定先砍掉 Q4 外包预算。依据：Q3 超支。没选的方案：只砍一半，补不上缺口。前提：Q4 不再接新项目。」「财务经理答应在 11 月 7 日前把新预算表发给用户。」',
    whenToSave: '对话里或你查阅的资料（会议纪要、邮件、聊天记录）里出现一项定下来的决定（谁、定了什么、为什么），或一项承诺（谁答应谁、做什么、什么时候完成）；已记的决定改了或有了结果（更新原来那条）',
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
// 带入后怎么用（howToUse）不在这里，在注入快照里贴着记忆写（snapshot.ts）。粒度提示的字符数取自 save-signals.ts，三个判断问题取自 change.ts。
const SAVE_GUIDE = `记录跨会话有价值的信息，做事过程中主动记，不必等用户开口。守门一问：以后的你会不会因为这条记忆做得更好？会，才记。你自己推断出的结论也可以记，sourceMode 填 agent-inferred。长任务边做边记：定下的方案和决定、目标、影响后续安排的进展，趁上下文还没被压缩就记下。
界面会把这轮写入的记忆展示给用户，回复专心回应用户说的内容；保存这件事和记忆 id、类型这些内部信息交给界面展示。用户明确要你记住某件事时，按最贴合的类型马上记下内容本身，并简短应一句，比如「好，我记下来了」。
这些留在会话或原处就好：这一轮做到哪一步、正在改哪个文件这类步骤级进度，还没落地的探索，你自己未被采纳的提议，已写在 AGENTS.md、CLAUDE.md 里的内容，当前项目里随时能重新读到的代码和文件内容，找不到依据的猜测。用户没明说的个人属性（性别、年龄等），不从姓名或上下文推断。

一条记忆只写一个状态或一件事。同一次要记的内容，两部分会在不同场景下用到、或会各自变化时分成两条，拿不准就并成一条；同一轮里讲同一件事前因后果的并成一条；不同主体、不同日期的独立事件、不相关的任务各记一条；琐碎的事留在会话里。要记的内容如果是某条已有记忆的更新补充（状态变化、细节等）时，更新已有记忆。和已有记忆相关、但是属于另一件事，可以在新建记忆时候 topic 填那条记忆所在的主题，让它们归在一类。想看现有哪些主题，用 memory_search 的 topic 传 *；有合适的就填它的名字，都不合适就起个新名字，并用 topicAbout 写一句说明。拿不准有没有已有的，先用 memory_search 查一下。如果在使用原话检索时候打算从过往原话里提炼记忆，先分析原话的背景是否完整（例如：谁、在什么情况下、定了什么），再按上面的判断新建或更新，并把那条原话的引用填进 messageRef，留下原文出处指引。正文超过 ${CONTENT_LENGTH_HINT} 字符时，结果里会提示，看到提示就按这几条检查要不要拆。
持续推进的事项（项目、个人事项）用一条记忆记它的当前状态，这条就是它的状态页。按上面的粒度单独成条的决定、查明的事实、资料入口，属于某个事项且作用域允许时（全局记忆只能指向全局记忆），在 related 里填状态页的 id，挂到状态页上；也可以存完再补挂。
记一项决定时，正文写四项：决定（谁定了什么）、依据、没选的方案和没选的原因、前提。用户否决某个方案并说了原因的，写进这项决定的「没选的方案」。前提引用了别的记忆时，把它们的 id 填进 premises。决定后来有了结果，用 refine 追加到这条决定里。
相对时间（「上周」「最近」）落库时换成具体日期，否则日后失效；确定不了具体日期的保留原来的精度（如「2026 年夏天」），不编日期。

更新已有记忆传 action=update 和目标 id，在原来那条上改。只补挂关联、前提或只改主题时，按 related、premises、topic 的参数说明调用，不用填 change。改内容或补证时，先确认目标记忆和改动性质，再依次判断定 change：传 content 重写整条前先读全文（memory_search 的 query 填它的 id）；传 edits 时，从已读到的当前正文摘取能定位修改位置的原文，上下文不够判断时再读全文；补证时先核对当前记忆表达的结论，补证只传 action=update、id、sourceMode 和 change=corroborate，有原话出处时加上 messageRef。依次判断：
${CHANGE_KIND_QUESTIONS}
判断时另有几条：只增不删指旧内容里成立的信息都留着，措辞可以调整；晚到的旧信息记成过去的情况，当前状态保持较新的那个；分不清新旧先后的信息不算更新，当前状态保持原样；确认当前状态已经变了、只是不知道哪天变的，照常更新，时间按已知的精度写；不同主体的事各记一条、各自更新。
只改其中几处时传 edits：oldString 从当前正文原样摘取、只命中一处，其余正文和没传的字段保持原样；要重新组织整条时才传 content，它会替换整条正文。
换工作、换项目这类，旧的是一段独立的经历，分两步记：新经历新建一条，related 填旧那条的 id；再用 state-change 更新旧那条，正文保留这段经历，补上结束时间、结果和「已结束」，related 填新那条的 id；旧那条带 validTo 的，同一次传 validTo="" 清掉，让它继续能查到。「已结束」写在正文、名称或摘要里。旧记忆以后不用再查到时，才新建一条并在 supersedes 填它的 id。

scope 默认填 workspace（只对当前项目）。用户明说所有项目都适用的填 global：这条会先存进当前项目、标成全局提升候选，用户在治理时确认后才提升到全局。更新全局记忆时，只并入对所有项目都成立的内容；只对当前项目成立的（用户说「这个仓库」「这个项目」），新建一条 workspace 记忆，全局那条保持原样。
要记的内容和 AGENTS.md、CLAUDE.md 这类指令文件的规定对不上时，当场告诉用户哪里不一致，问要不要改指令文件；用户同意后，用你自己的文件工具改。`

export interface TypeRegistry {
  get(name: string): MemoryTypeDefinition
  has(name: string): boolean
  all(): MemoryTypeDefinition[]
  renderSaveDescription(): string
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

export function buildTypeRegistry(config: TypeRegistryConfig): BuiltTypeRegistry {
  const customTypes = Object.entries(config.customTypes).map(([name, def]) => ({ name, ...def }))
  assertNoBuiltinCollision(customTypes, '自定义')

  const warnings: string[] = []
  const removedNames = config.removedPresetTypes ?? []
  const unknown = removedNames.filter(name => !PRESET_TYPES.some(t => t.name === name))
  if (unknown.length > 0) warnings.push(`removedPresetTypes 里的 ${unknown.join('、')} 不是预设类型，已忽略`)
  const removed = PRESET_TYPES.filter(t => removedNames.includes(t.name))
  const builtins = withDecayDays(config.builtinDecayDays ?? {}, warnings)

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
    renderSaveDescription() {
      // 自建和改过的预设由用户填写：四项各折成一行，换行、标题行、代码围栏不会打乱说明的结构
      const lines = [...map.values()].map(t => `- ${injectionText(t.name)}（${injectionText(t.label)}）：${injectionText(t.description)}\n  什么时候记：${injectionText(t.whenToSave)}`)
      return `${SAVE_GUIDE}\n\n各类型记什么、什么时候记：\n${lines.join('\n')}`
    },
  }
}
