/**
 * 记忆类型：内置、预设、退役三组名字，和内置、预设的出厂定义。
 * 客户端只许 import src/gui/contract，这里照 src/type-registry.ts 手抄一份，镜像测试守一致。
 */

/** 内置五类的英文名，也是通用场景的组成（src/type-registry.ts BUILTIN_TYPES，tests/wiring/contracts/client-settings-mirror.spec.ts 守一致）。自定义类型不能重名。 */
export const BUILTIN_TYPE_NAMES = ['profile', 'preference', 'knowledge', 'project', 'reference'] as const
/** 预设两类（src/type-registry.ts PRESET_TYPES，镜像测试守一致）。 */
export const PRESET_TYPE_NAMES = ['procedure', 'decision'] as const
/** 退役类型：旧记忆照常读，不能再新增，类型清单里不出现（src/type-registry.ts RETIRED_TYPES，镜像测试守一致）。 */
export const RETIRED_TYPE_NAMES = ['commitment', 'person'] as const

export type PresetTypeName = (typeof PRESET_TYPE_NAMES)[number]
export type BuiltinTypeName = (typeof BUILTIN_TYPE_NAMES)[number]

export const RECALL_MODES = ['core', 'search', 'passive'] as const
export const PRIORITIES = ['high', 'medium', 'low'] as const

export interface CustomType {
  label: string
  description: string
  whenToSave: string
  /** 带入后怎么用（选填，进注入快照）。 */
  howToUse?: string
  recall: (typeof RECALL_MODES)[number]
  decayDays: number | null
  governancePriority: (typeof PRIORITIES)[number]
}

/**
 * 通用五类、预设两类的出厂定义（src/type-registry.ts BUILTIN_TYPES、PRESET_TYPES，镜像测试守一致）：
 * 通用类型「查看」、编辑预设时预填、判断预设改没改过。文字是模型看到的原文，不随界面语言变。
 */
export const TYPE_DEFINITIONS: Readonly<Record<(typeof BUILTIN_TYPE_NAMES)[number] | PresetTypeName, CustomType>> = {
  profile: {
    label: '用户画像',
    description: '用户本人相对稳定的背景和特点。以「用户」开头，同一方面合成一条。例：用户说「我在上海做平面设计，下班后在自学日语，目标是考过 N1」→ 记两条：「用户在上海做平面设计」「用户业余时间在自学日语，目标是通过 N1 考试」',
    whenToSave: '用户说到身份、工作或学习、所在地、语言、生活习惯（作息、饮食、出行）、家庭、兴趣、长期目标，或言行显出对某项知识、技能、工具熟悉还是生疏（「这块我很熟」「第一次接触这个」）。用户没明说的性别、年龄等，不从姓名或上下文推断。',
    howToUse: '按用户的情况调整回答：熟悉的领域直接给结论和关键细节，生疏的领域补上背景、术语先解释再用；举例、时间安排和用语贴合用户的背景、所在地和作息。',
    recall: 'core', decayDays: null, governancePriority: 'low',
  },
  preference: {
    label: '行为偏好',
    description: '用户对你做事方式的长期要求，一条只写一项。写明什么事上要你怎么做，句号后写「原因：」；用户没说原因，就写「背景：」和当时在做的事。',
    whenToSave: '用户对做法、工具、交付格式、沟通方式提出以后都适用的要求，纠正你的做法并要求以后照新的来，明确认可某个做法，或者反复改写、撤销、拒绝同一类做法。',
    howToUse: '同类事情直接照做，不用再问；用户这次的话和这条不一致时，这次按用户的话做，用户表明以后都这样再更新这条。',
    recall: 'core', decayDays: null, governancePriority: 'medium',
  },
  knowledge: {
    label: '事实与经验',
    description: '确认过、以后还用得上的事实和经验。成立条件（版本、环境、适用范围）写进句子；出处是资料的，句号后写「依据：」；没找到、行不通的结论，写明在什么范围试过；推测的写明是推测。例：用户说「财务刚通知，25 号以后交的报销都算下个月」→ 记「公司报销每月 25 日截止，之后提交的计入下月。依据：财务部门通知。」',
    whenToSave: '确认了以后还会用到的规章制度、工具或设备的行为，查明了问题原因，验证了做法有没有效，或者用户贴来的、你查到的资料（报错、接口结构、数据格式）里有以后用得上的事实，这时记事实本身。',
    howToUse: '遇到同类问题先按这条判断，省掉重复排查；条件（版本、环境）和眼前对不上时，先核对再用。',
    recall: 'search', decayDays: 90, governancePriority: 'high',
  },
  project: {
    label: '项目信息',
    description: '进行中的项目或个人事项现在的状态，一件事项一条，写明相关日期。例：用户说「学院礼堂要装修，答辩提前到 12 月 10 日了，我得 11 月底前把初稿交给导师」→ 记「用户的论文答辩提前到 12 月 10 日，初稿要在 11 月 30 日前交给导师。原因：礼堂要装修。」',
    whenToSave: '目标、范围、里程碑、截止日期、分工和对接人、采用的方案定下或改了，里程碑完成，或出现影响后续安排的进展、阻塞（用户告知，或你从资料、执行结果里确认）。',
    howToUse: '用它理解当前请求所处的事项和约束（截止日期、范围、负责人）。这类信息变得快：检索结果和全文里标了「可能过时」的，先核对再用；主题行写了「其中 N 条很久未确认」的，用到这个主题里的记忆前先检索，看哪几条多久没确认。',
    recall: 'search', decayDays: 30, governancePriority: 'high',
  },
  reference: {
    label: '参考引用',
    description: '和项目有关的资料在哪里、里面有什么、什么时候该看。summary 带上位置。',
    whenToSave: '用户指出和项目有关的资料在哪里（路径、链接、外部系统），或者你找到以后会反复用到的资料入口。',
    howToUse: '用户提到相关的资料或问题时，直接按摘要里的位置去查；摘要不够用时，再用 memory_search 按 id 取出全文；你去不了的位置（如别人的系统）告诉用户去哪里找。',
    recall: 'search', decayDays: null, governancePriority: 'medium',
  },
  procedure: {
    label: '可复用流程',
    description: '实际用过、确认有效的多步骤做法。正文先写适用的任务和前提，再按顺序写步骤，最后写容易出错的地方和对策；步骤里写稳定的命令和位置。例：用户说「这次发包挺顺，以后都照这么来」→ 记「发布 npm 包：改版本号 → 打包并核对文件清单 → 发布 → 等十分钟再验证安装。注意：刚发布时安装报 404 属正常。」',
    whenToSave: '同一套做法多次用下来都有效，用户要求以后照一套步骤做，或者做完一件复杂的事，其中的步骤、踩过的坑和解法实际验证有效。',
    howToUse: '做同类任务前先照这条的步骤走；某一步和现状对不上（命令、路径变了）时，做完后更新这条。',
    recall: 'search', decayDays: null, governancePriority: 'medium',
  },
  decision: {
    label: '决定',
    description: '有明确当事人的决定和承诺。决定写成谁定了什么，句号后依次写「依据：」「没选的方案：」「前提：」，说不出的项略过；承诺写成谁答应谁在什么时候之前做什么。例：用户说「跟财务经理定了，Q4 外包预算砍掉，Q3 已经超支，只砍一半补不上；他 11 月 7 日前把新预算表发我」→ 记两条：「用户和财务经理决定砍掉 Q4 外包预算。依据：Q3 超支。没选的方案：只砍一半，补不上缺口。」「财务经理答应在 11 月 7 日前把新预算表发给用户。」',
    whenToSave: '对话里或资料（会议纪要、邮件、聊天记录，包括用户贴来让你处理的）里定下一项决定，或有人做出承诺。用户否决某个方案并说了原因的，连同原因写进「没选的方案：」。',
    howToUse: '处理相关事项时按已定的决定和承诺来；用户问到时说明依据，并提到临近的截止日期。',
    recall: 'search', decayDays: 30, governancePriority: 'high',
  },
}
