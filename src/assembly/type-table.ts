import type { MemoryLogger } from '../storage/table.ts'
import { buildTypeRegistry, type TypeRegistry, type TypeRegistryConfig } from '../type-registry.ts'
import type { CoreSettings } from './settings.ts'

/** 决定类型表的六项设置。 */
export type TypeSettings = Pick<CoreSettings, 'template' | 'customTypes' | 'scenes' | 'removedPresetTypes' | 'builtinDecayDays' | 'builtinTypeOverrides'>

/**
 * 能重建的类型表：各处拿到的 registry 是转发到当前表的同一个对象。建的时候自定义类型与内置重名就抛错；
 * 场景配置写错只警告（按通用或截断运行），不抛错。
 */
export function createTypeTable(settings: TypeSettings, log: MemoryLogger) {
  let source: TypeRegistryConfig
  const build = () => {
    const from = {
      template: settings.template.get(), customTypes: settings.customTypes.get(), scenes: settings.scenes.get(),
      removedPresetTypes: settings.removedPresetTypes.get(), builtinDecayDays: settings.builtinDecayDays.get(),
      builtinTypeOverrides: settings.builtinTypeOverrides.get(),
    }
    const built = buildTypeRegistry(from)
    source = from
    for (const warning of built.warnings) log.warn(`[plastic-memory] ${warning}`)
    return built
  }
  let current = build()
  const registry: TypeRegistry = {
    get: name => current.get(name),
    has: name => current.has(name),
    all: () => current.all(),
    renderSaveDescription: () => current.renderSaveDescription(),
  }
  return {
    registry,
    /** 当前类型表是用哪份设置建的：重建不成功时仍是原来那份。 */
    source: () => source,
    /** 按此刻的设置重建，返回成没成功。自定义类型与内置重名时不成功：原类型表照用。 */
    rebuild: (): boolean => {
      try {
        current = build()
        return true
      } catch (err) {
        log.error('[plastic-memory] 类型配置热更新失败，沿用原类型表:', err)
        return false
      }
    },
  }
}
