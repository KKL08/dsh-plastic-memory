import z from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import { SETTING_DEFAULTS } from '../../assembly/settings.ts'
import type { MemoryTypeDefinition } from '../../types.ts'
import type { BuiltinTypeOverride, SceneConfig } from '../../type-registry.ts'
import { OVERFLOW_MODES, type OverflowMode } from '../../contract-codes.ts'
import type { HealthSensitivity } from '../../governance/health-presets.ts'
import { FOCUS_TYPES_DEFAULT } from '../../governance/dreams-tiers.ts'
import { DRILL_MAX_DEFAULT } from '../../governance/drill-down.ts'
import { ACCENTS, type Accent } from '../../gui/contract.ts'
import { SEARCH_SOURCES, type SearchSource } from '../../contract-codes.ts'
import { DREAM_SESSIONS_KEPT } from '../../retention.ts'

/**
 * 进 GUI 的字段标 `.volatile()`：插件页或 yaml 改了它们，宿主 Loader 把新值写进运行中的引用、发 `loader/volatile-update`，
 * 不重挂插件。这些字段一律用时 `.get()`，不把值留到下一次操作。writeMode、memoryRoot 不进 GUI，改了照旧重挂。
 */
export interface Config {
  // reflective（会话结束/空闲时批量提取）是规划中的第二写入模式；实现时再回 schema 加回该取值
  // 及其参数（reflectModel 等）——配置面只声明当前真实生效的字段。
  writeMode: 'proactive'
  snapshotTokenBudget: Volatile<number>
  /** 带入量超过 snapshotTokenBudget 时：relax 自动放宽（需要多少带多少，每进一档 25% 提醒一次）、strict 严格按上限（截断，95% 提醒）。 */
  snapshotOverflow: Volatile<OverflowMode>
  /** 证据下钻档位（模型什么时候回查记忆出处的原始对话）：off 不鼓励回查原始轨迹、strict 仅硬信号、active 开放路标式引导。 */
  evidenceLookup: Volatile<'off' | 'strict' | 'active'>
  /** 当前场景 id：custom（通用，沿用旧模板值）/ coding / office / 自定义场景 id。 */
  template: Volatile<string>
  /** 类型池里的自建类型；勾进场景才会用来新增记忆。 */
  customTypes: Volatile<Record<string, Omit<MemoryTypeDefinition, 'name'>>>
  /** 编码、办公与自定义场景（通用场景固定内置五类，不在这里）。 */
  scenes: Volatile<Record<string, SceneConfig>>
  /** 删掉的预设类型：不进类型池，已有记忆按出厂定义读。改过的预设是 customTypes 里的同名一项。 */
  removedPresetTypes: Volatile<string[]>
  /** 通用五类改过的确认周期（天），按类型名；没写的按出厂周期。 */
  builtinDecayDays: Volatile<Record<string, number>>
  /** 通用五类改过的说明、什么时候记、带入后怎么用、召回档位、治理优先级，按类型名；没写的字段按出厂（设置页只写和出厂不同的字段）。 */
  builtinTypeOverrides: Volatile<Record<string, BuiltinTypeOverride>>
  governance: {
    enabled: Volatile<boolean>
    health: { sensitivity: Volatile<HealthSensitivity> }
    globalPromoteTarget: Volatile<'plugin-global' | 'agents-md'>
    /** 一次体检交给模型的 token 上限（按发出去的提示词估算，重试不算），到了就停，下次接着查。设置页不露，配置文件可改；改了下一次体检生效。 */
    scan: { tokenCap: Volatile<number> }
    /**
     * 沿关联发复查信号（实验，缺省关）：一条记忆做了状态变化或纠错，related 里挂着它的决定进待处理，标「依据已变」。
     * 设置页不露，配置文件可改；改了下一次保存生效，关掉之后下一次体检清掉还没处理的这类条目。
     */
    relatedRecheck: Volatile<boolean>
    /**
     * memory_snapshot、memory_scan、memory_health、memory_promote 什么时候注册：on-demand（缺省）对话开头不注册，模型调 memory_load_tools 后进它那个会话；
     * eager 一开始就注册在插件作用域。设置页不露，配置文件可改；改了当场重注册，已经加载进各会话的一并撤掉。
     * 治理关着时不看这一项：memory_snapshot 一开始就注册，另外三个不注册。
     */
    toolLoading: Volatile<'on-demand' | 'eager'>
  }
  search: {
    /** 嵌入接口只保存凭据引用，发送请求时向宿主取值。 */
    semantic: {
      enabled: Volatile<boolean>
      baseUrl: Volatile<string>
      model: Volatile<string>
      apiKeyRef: Volatile<string>
      /** 请求的向量维度。没有或 null 是没设过，沿用已有向量文件的维度，没有文件就用模型自己的；0 是清空过，用模型自己的。 */
      dimensions: Volatile<number | null | undefined>
    }
    /** jieba 用户词典（每行「词 词频 词性」）的绝对路径，追加在主词典之上；不设只用主词典。改了下一次搜索生效。 */
    userDictionaryPath: Volatile<string | undefined>
    /** memory_search 查哪里：memory 只查记忆，dialogue 只查过往对话的原话，both 两者（缺省）。 */
    source: Volatile<SearchSource>
    /** 一次检索里「其他原话」这一部分最多占多少 token（总量，不是单条上限）；不设就不单独限。按 300 一步取整，见 dialogueBudgetOf。 */
    dialogueTokenBudget: Volatile<number | undefined>
    /** 命中的记忆是否带上出处那一轮的一问一答。缺省开。 */
    memoryQuotes: Volatile<boolean>
    /** 原话检索是否包含工具结果（库里只收报错和短输出）。只在查询时过滤，切换不重建对话记录库。 */
    dialogueToolResults: Volatile<boolean>
    /**
     * memory_search 每次输出最多多少字（码点），和宿主裁剪阈值推出的上限取较小，不低于 3000；规范化见 outputCharBudgetOf。
     * 设置页可调 3000 到 20000，配置文件可写更大；每次检索现读，改了下一次检索生效。
     */
    outputCharBudget: Volatile<number>
  }
  retention: {
    /**
     * 最近删除和改前快照（撤销）的保留天数，两者共用。设置页只显示，配置文件可改；改了下一次清扫、视图、工具结果生效。
     * 调小后，已超过新天数的已删记忆和撤销记录立即不能恢复，下一次清扫清掉。
     * 运行时再查一次，不能用的值按缺省天数算并记 warn（resolveRetentionMs）。
     */
    days: Volatile<number>
  }
  history: {
    /** 同一会话在这么多分钟里接连对同一条记忆做的状态变化只留一次历史版本，后面的原因追加进去。设置页不露，配置文件可改；改了下一次保存生效。 */
    mergeWindowMinutes: Volatile<number>
    /** 自动清理超过保留期的历史版本，缺省关（全部保留）。设置页的开关；改了清掉节流，下一次冻结按新配置清理。 */
    cleanupOldVersions: Volatile<boolean>
    /** 打开清理时的保留期（天），配置文件可改；不是有限正数时这次不清理并记 warn。 */
    keepAllDays: Volatile<number>
  }
  brewingDreams: {
    /** 记忆梦境（实验）的启动条件，设置页和配置文件都可改；改了下一轮检查生效。范围开关不在这里，在记忆根的侧表里（几个进程共用）。 */
    /** 距上次做完至少隔这么多天。 */
    minIntervalDays: Volatile<number>
    /** 上次做完之后内容变了的记忆不少于这么多条才再做。 */
    minChanges: Volatile<number>
    /** 上次做完之后没回看的用户消息不少于这么多条也算有内容可做。 */
    minNewMessages: Volatile<number>
    /** 涉及的工作目录都没有会话在跑、并且安静了这么多分钟才开始。 */
    idleMinutes: Volatile<number>
    /** 最近七天后台用量的上限（token）：到了就不再开始新的一次；0 为不限。 */
    weeklyTokenCap: Volatile<number>
    /** 一次运行最多改动本范围在用记忆的比例（0 到 1），按比例算出的上限不到 10 条时取 10 条；整理的各步共用这一份，同一条记忆做几个操作只算一条。 */
    maxChangeRatio: Volatile<number>
    /** 处理矛盾的档位：gatekeep（把关，缺省）或 trust（信任）。开放取值：不认识的值按把关档跑，并记一条告警。 */
    tier: Volatile<string>
    /** 「这些类型的记忆有矛盾时由我来定」：把关档下改到这些类型的用户明说记忆时先问用户。全局一份。 */
    focusTypes: Volatile<string[]>
    /** 一次运行最多回原对话下钻几处（读到会话日志的才算）；0 是不下钻。坏值按缺省跑，并记一条告警。 */
    maxDrillDowns: Volatile<number>
    /** 跑完的梦境会话怎么留：archive 跑完就归档，recent（缺省）只留最近 keepSessions 场，all 不归档。开放取值：不认识的按 recent，并记一条告警。下一场会话结束时生效。 */
    sessionRetention: Volatile<string>
    /** 只留最近几场时留多少场，最多 100；不是正整数时按缺省，并记一条告警。 */
    keepSessions: Volatile<number>
    /** 运行前给范围拍整份快照（供还原），缺省开。只在配置文件里改，设置页不露；只在一串运行的第一次开始时看。 */
    restoreSnapshots: Volatile<boolean>
  }
  index: {
    /** 一个作用域（全局、每个项目各算）里主题数的上限；到了上限不再新建主题。设置页不露，配置文件可改；改了下一次整理生效。 */
    maxTopics: Volatile<number>
  }
  subagent: {
    /** 每个子会话最多新建几条记忆（只拦 create，按本会话已存条数现数）。设置页不露，配置文件可改；改了下一次保存生效。 */
    maxSavesPerSession: Volatile<number>
  }
  /** 界面主题色（服务端不读，只供设置页写、各面板读）。 */
  accent: Volatile<Accent>
  /** 记忆查看的分组切换里出不出「时间线」（实验，缺省开；服务端不读，只供设置页写、记忆页读）。 */
  timelineView: Volatile<boolean>
  /** 记忆文件根目录，缺省在 ~/.lightcone/plastic-memory/memories；DSH_HOME 指向别处时在它下面的 memories；~/.dsh 单独在别的盘上时可能是 ~/.dsh/memories（hosts/dsh/relocation.ts） */
  memoryRoot: string
}

export const Config = z.object({
  writeMode: z.const('proactive').default('proactive'),
  snapshotTokenBudget: z.number().default(SETTING_DEFAULTS.snapshotTokenBudget).volatile(),
  snapshotOverflow: z.union(OVERFLOW_MODES).default(SETTING_DEFAULTS.snapshotOverflow).volatile(),
  evidenceLookup: z.union(['off', 'strict', 'active'] as const).default(SETTING_DEFAULTS.evidenceLookup).volatile(),
  template: z.string().default(SETTING_DEFAULTS.template).volatile(),
  customTypes: z.dict(z.object({
    label: z.string().required(),
    description: z.string().required(),
    whenToSave: z.string().required(),
    howToUse: z.string(),
    recall: z.union(['core', 'search', 'passive'] as const).required(),
    decayDays: z.union([z.number(), z.const(null)]).default(null),
    governancePriority: z.union(['high', 'medium', 'low'] as const).required(),
  })).default(SETTING_DEFAULTS.customTypes).volatile(),
  scenes: z.dict(z.object({
    label: z.string().required(),
    types: z.array(z.string()).required(),
  })).default(SETTING_DEFAULTS.scenes).volatile(),
  // 不用 union 校验名字：预设名单以后变了，老配置照样能加载（类型表忽略不认识的并警告）
  removedPresetTypes: z.array(z.string()).default([...SETTING_DEFAULTS.removedPresetTypes]).volatile(),
  // 天数范围、类型名由类型表校验（不对的忽略并警告）；值的类型在这里校验
  builtinDecayDays: z.dict(z.number()).default(SETTING_DEFAULTS.builtinDecayDays).volatile(),
  // 类型名由类型表校验（不是通用类型的忽略并警告）；字段取值同 customTypes，全部选填
  builtinTypeOverrides: z.dict(z.object({
    description: z.string(),
    whenToSave: z.string(),
    howToUse: z.string(),
    recall: z.union(['core', 'search', 'passive'] as const),
    governancePriority: z.union(['high', 'medium', 'low'] as const),
  })).default(SETTING_DEFAULTS.builtinTypeOverrides).volatile(),
  governance: z.object({
    enabled: z.boolean().default(SETTING_DEFAULTS.governance.enabled).volatile(),
    health: z.object({
      sensitivity: z.union(['conservative', 'normal', 'proactive'] as const).default(SETTING_DEFAULTS.governance.health.sensitivity).volatile(),
    }).default(SETTING_DEFAULTS.governance.health),
    globalPromoteTarget: z.union(['plugin-global', 'agents-md'] as const).default(SETTING_DEFAULTS.governance.globalPromoteTarget).volatile(),
    // 0、负数：体检回落默认值并记日志（governance/checkup-plan.ts resolveTokenCap）；类型不对、非有限数（.inf、.nan）由配置校验报错
    scan: z.object({
      tokenCap: z.number().default(SETTING_DEFAULTS.governance.scan.tokenCap).volatile(),
    }),
    relatedRecheck: z.boolean().default(SETTING_DEFAULTS.governance.relatedRecheck).volatile(),
    toolLoading: z.union(['on-demand', 'eager'] as const).default('on-demand').volatile(),
  }),
  search: z.object({
    semantic: z.object({
      enabled: z.boolean().default(SETTING_DEFAULTS.search.semantic.enabled).volatile(),
      baseUrl: z.string().default(SETTING_DEFAULTS.search.semantic.baseUrl).volatile(),
      model: z.string().default(SETTING_DEFAULTS.search.semantic.model).volatile(),
      apiKeyRef: z.string().role('credential-ref').default(SETTING_DEFAULTS.search.semantic.apiKeyRef).volatile(),
      // 不设默认值：没设过和清空过要分得开。也不设上限，模型不支持的数由接口拒绝
      dimensions: z.natural().volatile(),
    }),
    userDictionaryPath: z.string().volatile(),
    source: z.union(SEARCH_SOURCES).default(SETTING_DEFAULTS.search.source).volatile(),
    dialogueTokenBudget: z.number().volatile(),
    memoryQuotes: z.boolean().default(SETTING_DEFAULTS.search.memoryQuotes).volatile(),
    dialogueToolResults: z.boolean().default(SETTING_DEFAULTS.search.dialogueToolResults).volatile(),
    outputCharBudget: z.number().default(SETTING_DEFAULTS.search.outputCharBudget).volatile(),
  }),
  retention: z.object({
    days: z.natural().min(1).default(SETTING_DEFAULTS.retention.days).volatile(),
  }),
  // 保留天数不在这里拦：清理会删文件，坏值在用的时候按「这次不清理」处理（resolveHistoryRetention），不让整份配置加载失败。
  // 配置文件里可能还留着早先的 retention、thinEveryDays、keepRecent：schema 不认识的键原样带过、不报错，也不起作用
  history: z.object({
    mergeWindowMinutes: z.number().default(SETTING_DEFAULTS.history.mergeWindowMinutes).volatile(),
    cleanupOldVersions: z.boolean().default(SETTING_DEFAULTS.history.cleanupOldVersions).volatile(),
    keepAllDays: z.number().default(SETTING_DEFAULTS.history.keepAllDays).volatile(),
  }),
  // 取值范围不在这里拦：坏值在用的时候换成默认值并记日志（resolveDreamsConfig），不让整份配置加载失败
  brewingDreams: z.object({
    minIntervalDays: z.number().default(SETTING_DEFAULTS.brewingDreams.minIntervalDays).volatile(),
    minChanges: z.number().default(SETTING_DEFAULTS.brewingDreams.minChanges).volatile(),
    minNewMessages: z.number().default(SETTING_DEFAULTS.brewingDreams.minNewMessages).volatile(),
    idleMinutes: z.number().default(SETTING_DEFAULTS.brewingDreams.idleMinutes).volatile(),
    weeklyTokenCap: z.number().default(SETTING_DEFAULTS.brewingDreams.weeklyTokenCap).volatile(),
    maxChangeRatio: z.number().default(SETTING_DEFAULTS.brewingDreams.maxChangeRatio).volatile(),
    tier: z.string().default('gatekeep').volatile(),
    focusTypes: z.array(z.string()).default([...FOCUS_TYPES_DEFAULT]).volatile(),
    // 一次运行最多回原对话下钻几处；坏值在用的时候换成默认值（resolveMaxDrillDowns）
    maxDrillDowns: z.number().default(DRILL_MAX_DEFAULT).volatile(),
    // 坏值在用的时候换成默认值（resolveDreamSessionRetention）
    sessionRetention: z.string().default('recent').volatile(),
    keepSessions: z.number().default(DREAM_SESSIONS_KEPT).volatile(),
    restoreSnapshots: z.boolean().default(SETTING_DEFAULTS.brewingDreams.restoreSnapshots).volatile(),
  }),
  index: z.object({
    maxTopics: z.natural().min(1).default(SETTING_DEFAULTS.index.maxTopics).volatile(),
  }),
  subagent: z.object({
    maxSavesPerSession: z.number().default(SETTING_DEFAULTS.subagent.maxSavesPerSession).volatile(),
  }),
  accent: z.union(ACCENTS).default('ella').volatile(),
  timelineView: z.boolean().default(true).volatile(),
  memoryRoot: z.string().default(''),
})
