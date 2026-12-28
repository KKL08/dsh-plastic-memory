import { MERGE_WINDOW_MINUTES_DEFAULT } from '../commit-change.ts'
import type { OverflowMode, SearchSource } from '../contract-codes.ts'
import type { EvidenceLookupLevel } from '../evidence-guidance.ts'
import { SCAN_TOKEN_CAP_DEFAULT } from '../governance/checkup-plan.ts'
import { DREAMS_DEFAULTS } from '../governance/dreams-gate.ts'
import type { HealthSensitivity } from '../governance/health-presets.ts'
import { SUBAGENT_MAX_SAVES_DEFAULT } from '../pipeline.ts'
import { HISTORY_RETENTION_DEFAULTS, RETENTION_DAYS_DEFAULT } from '../retention.ts'
import { SEARCH_OUTPUT_DEFAULT_CHARS } from '../tools/search-budget.ts'
import { INDEX_MAX_TOPICS_DEFAULT } from '../topic-index.ts'
import { PRESET_SCENES, type TypeRegistryConfig } from '../type-registry.ts'

/** 一项设置，用时现读：设置改了，下一次读到的就是新值。 */
export interface Setting<T> {
  get(): T
}

/** 核心用到的设置。名字和层级跟插件配置一样，接线把配置对象原样传进来；各项的含义写在配置那边。 */
export interface CoreSettings {
  snapshotTokenBudget: Setting<number>
  snapshotOverflow: Setting<OverflowMode>
  evidenceLookup: Setting<EvidenceLookupLevel>
  template: Setting<string>
  customTypes: Setting<TypeRegistryConfig['customTypes']>
  scenes: Setting<TypeRegistryConfig['scenes']>
  removedPresetTypes: Setting<TypeRegistryConfig['removedPresetTypes']>
  builtinDecayDays: Setting<TypeRegistryConfig['builtinDecayDays']>
  builtinTypeOverrides: Setting<TypeRegistryConfig['builtinTypeOverrides']>
  governance: {
    enabled: Setting<boolean>
    health: { sensitivity: Setting<HealthSensitivity> }
    globalPromoteTarget: Setting<'plugin-global' | 'agents-md'>
    scan: { tokenCap: Setting<number> }
    relatedRecheck: Setting<boolean>
  }
  search: {
    semantic: {
      enabled: Setting<boolean>
      baseUrl: Setting<string>
      model: Setting<string>
      apiKeyRef: Setting<string>
      dimensions: Setting<number | null | undefined>
    }
    userDictionaryPath: Setting<string | undefined>
    source: Setting<SearchSource>
    dialogueTokenBudget: Setting<number | undefined>
    memoryQuotes: Setting<boolean>
    dialogueToolResults: Setting<boolean>
    outputCharBudget: Setting<number>
  }
  /** 没规整过的原值，值不合法由 retentionMsReader 处理；undefined 是读不到。 */
  retention: { days: Setting<unknown> }
  history: {
    mergeWindowMinutes: Setting<number>
    cleanupOldVersions: Setting<boolean>
    keepAllDays: Setting<number>
  }
  brewingDreams: {
    minIntervalDays: Setting<number>
    minChanges: Setting<number>
    minNewMessages: Setting<number>
    idleMinutes: Setting<number>
    weeklyTokenCap: Setting<number>
    maxChangeRatio: Setting<number>
    restoreSnapshots: Setting<boolean>
  }
  index: { maxTopics: Setting<number> }
  subagent: { maxSavesPerSession: Setting<number> }
}

/** 一组设置去掉读取方法、只剩值的样子。 */
type SettingValues<S> = { readonly [K in keyof S]: S[K] extends Setting<infer T> ? T : SettingValues<S[K]> }

/** 核心用到的每一项设置的出厂值。DSH 的配置缺省从这里取；各项的含义写在配置那边。 */
export const SETTING_DEFAULTS = {
  snapshotTokenBudget: 4000,
  snapshotOverflow: 'relax',
  evidenceLookup: 'strict',
  template: 'custom',
  customTypes: {},
  scenes: PRESET_SCENES,
  removedPresetTypes: [],
  builtinDecayDays: {},
  builtinTypeOverrides: {},
  governance: {
    enabled: true,
    health: { sensitivity: 'normal' },
    globalPromoteTarget: 'plugin-global',
    scan: { tokenCap: SCAN_TOKEN_CAP_DEFAULT },
    relatedRecheck: false,
  },
  search: {
    semantic: { enabled: false, baseUrl: '', model: '', apiKeyRef: 'PLASTIC_MEMORY_EMBEDDING_API_KEY', dimensions: undefined },
    userDictionaryPath: undefined,
    source: 'both',
    dialogueTokenBudget: undefined,
    memoryQuotes: true,
    dialogueToolResults: false,
    outputCharBudget: SEARCH_OUTPUT_DEFAULT_CHARS,
  },
  retention: { days: RETENTION_DAYS_DEFAULT },
  history: { mergeWindowMinutes: MERGE_WINDOW_MINUTES_DEFAULT, ...HISTORY_RETENTION_DEFAULTS },
  brewingDreams: { ...DREAMS_DEFAULTS, restoreSnapshots: true },
  index: { maxTopics: INDEX_MAX_TOPICS_DEFAULT },
  subagent: { maxSavesPerSession: SUBAGENT_MAX_SAVES_DEFAULT },
} as const satisfies SettingValues<CoreSettings>

/**
 * 共享设置（`.state/settings/root.json`）里 values 的出厂值，和 DSH 出厂配置同步出去的逐键相同：
 * DSH 没来过的记忆根，由别的宿主第一次写共享设置时用它。
 */
export const SHARED_SETTING_DEFAULTS = {
  template: SETTING_DEFAULTS.template,
  customTypes: SETTING_DEFAULTS.customTypes,
  scenes: SETTING_DEFAULTS.scenes,
  removedPresetTypes: SETTING_DEFAULTS.removedPresetTypes,
  builtinDecayDays: SETTING_DEFAULTS.builtinDecayDays,
  builtinTypeOverrides: SETTING_DEFAULTS.builtinTypeOverrides,
  retention: SETTING_DEFAULTS.retention,
  history: SETTING_DEFAULTS.history,
  governance: { enabled: SETTING_DEFAULTS.governance.enabled, relatedRecheck: SETTING_DEFAULTS.governance.relatedRecheck },
  index: SETTING_DEFAULTS.index,
} as const
