import type { TypeRegistryConfig } from '../type-registry.ts'

/** 一项设置，用时现读：设置改了，下一次读到的就是新值。 */
export interface Setting<T> {
  get(): T
}

/** 核心用到的设置。名字和层级跟插件配置一样，接线把配置对象原样传进来；各项的含义写在配置那边。 */
export interface CoreSettings {
  template: Setting<string>
  customTypes: Setting<TypeRegistryConfig['customTypes']>
  scenes: Setting<TypeRegistryConfig['scenes']>
  removedPresetTypes: Setting<TypeRegistryConfig['removedPresetTypes']>
  builtinDecayDays: Setting<TypeRegistryConfig['builtinDecayDays']>
  builtinTypeOverrides: Setting<TypeRegistryConfig['builtinTypeOverrides']>
  governance: {
    enabled: Setting<boolean>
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
  }
  retention: { days: Setting<number> }
  history: {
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
}
