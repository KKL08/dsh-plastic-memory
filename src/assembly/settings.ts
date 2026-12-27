import type { OverflowMode, SearchSource } from '../contract-codes.ts'
import type { EvidenceLookupLevel } from '../evidence-guidance.ts'
import type { HealthSensitivity } from '../governance/health-presets.ts'
import type { TypeRegistryConfig } from '../type-registry.ts'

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
  retention: { days: Setting<number> }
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
