import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { ContractRead } from '../storage/contract-file.ts'
import { readSharedSettings, sharedSetting, type SharedSettings } from '../storage/root-contract.ts'
import { buildTypeRegistry, type TypeRegistryConfig } from '../type-registry.ts'
import { SETTING_DEFAULTS, type CoreSettings, type Setting } from './settings.ts'

const recall = z.enum(['core', 'search', 'passive'])
const governancePriority = z.enum(['high', 'medium', 'low'])

/**
 * 决定类型表的六项各自的形状：形状不对的也算读不出，照着建会用错类型。
 * 不比 DSH 的配置校验（hosts/dsh/config.ts 里同名的六项）严，它写得出来的都要读得了：选填的可以没有，
 * 选填的和列表、字典里的值留空时是 null，多出来的键不管。null 原样交给类型表，和 DSH 建出同一张。
 */
const TYPE_KEYS = {
  template: z.string(),
  customTypes: z.record(z.string(), z.looseObject({
    label: z.string(), description: z.string(), whenToSave: z.string(), howToUse: z.string().nullish(),
    recall, decayDays: z.number().nullable().default(null), governancePriority,
  })),
  scenes: z.record(z.string(), z.looseObject({ label: z.string(), types: z.array(z.string().nullable()) })),
  removedPresetTypes: z.array(z.string().nullable()),
  builtinDecayDays: z.record(z.string(), z.number().nullable()),
  builtinTypeOverrides: z.record(z.string(), z.looseObject({
    description: z.string().nullish(), whenToSave: z.string().nullish(), howToUse: z.string().nullish(),
    recall: recall.nullish(), governancePriority: governancePriority.nullish(),
  })),
} satisfies Record<keyof TypeRegistryConfig, z.ZodType>

/** 重读一遍的结果。unavailable：类型表建不出来，这次调用不带入、不返回正文、不写；reason 说清缺什么，error 是给日志的原始错误。 */
export type SharedSettingsState = { kind: 'ready' } | { kind: 'unavailable'; reason: string; error?: Error }

type SharedRead = ContractRead<SharedSettings>

/** 取一项的值；整份或这一项读不到为 undefined（JSON 里没有 undefined，和写着的值分得开）。 */
function valueOf(read: SharedRead, key: string): unknown {
  if (read.kind !== 'valid') return undefined
  const found = sharedSetting(read.value, key)
  return found.kind === 'valid' ? found.value : undefined
}

/** 六项类型设置，少一项、有一项形状不对都不算读到。 */
function typesOf(read: SharedRead): { kind: 'read'; types: TypeRegistryConfig } | Extract<SharedSettingsState, { kind: 'unavailable' }> {
  if (read.kind === 'missing') return { kind: 'unavailable', reason: '这个记忆根还没有共享设置' }
  if (read.kind === 'unreadable') return { kind: 'unavailable', reason: '共享设置读不出来：文件坏了，或者是更新的版本写的', error: read.error }
  const types: Record<string, unknown> = {}
  for (const [key, shape] of Object.entries(TYPE_KEYS)) {
    const found = sharedSetting(read.value, key)
    if (found.kind !== 'valid') return { kind: 'unavailable', reason: found.error.message }
    const parsed = shape.safeParse(found.value)
    if (!parsed.success) return { kind: 'unavailable', reason: `共享设置里的 ${key} 认不出来`, error: parsed.error }
    types[key] = parsed.data
  }
  return { kind: 'read', types: types as unknown as TypeRegistryConfig }
}

const fixed = <T>(value: T): Setting<T> => ({ get: () => value })

/** 检索一次最多返回多少正文，按 UTF-8 字节：宿主收 10,240 字节，余下的留给标题和提示。 */
const OUTPUT_BUDGET_BYTES = 9000

/**
 * 不管理共享设置的宿主用的设置。决定落盘内容和类型表的几项取自记忆根的共享设置，读不到时不拿缺省顶；
 * 只影响这个宿主自己输出的固定给值。不监听文件：每次调用开头 reload 一遍，之后各处读到的都是这一份，
 * 并发的几次调用由调用方排开。reload 答 ready 之前读类型那六项会抛错。
 */
export function createSharedSettings(memoryRoot: string) {
  let read: SharedRead = { kind: 'missing' }
  /** 上一次读到的类型设置：之后读不到的也留着，读得到时拿来比变没变。 */
  let types: TypeRegistryConfig | undefined
  const typeSetting = <K extends keyof TypeRegistryConfig>(key: K): Setting<TypeRegistryConfig[K]> => ({
    get: () => {
      if (types === undefined) throw new Error(`共享设置里的 ${key} 还没读到，类型表建不出来`)
      return types[key]
    },
  })
  const isOn = (key: string): Setting<boolean> => ({ get: () => valueOf(read, key) === true })
  const defaults = SETTING_DEFAULTS
  const dreams = defaults.brewingDreams

  const settings: CoreSettings = {
    template: typeSetting('template'), customTypes: typeSetting('customTypes'), scenes: typeSetting('scenes'),
    removedPresetTypes: typeSetting('removedPresetTypes'), builtinDecayDays: typeSetting('builtinDecayDays'),
    builtinTypeOverrides: typeSetting('builtinTypeOverrides'),
    retention: { days: { get: () => valueOf(read, 'retention.days') } },
    // 读不到给 0：只归进已有的主题，不新建
    index: { maxTopics: { get: () => { const value = valueOf(read, 'index.maxTopics'); return typeof value === 'number' ? value : 0 } } },
    snapshotTokenBudget: fixed(defaults.snapshotTokenBudget), snapshotOverflow: fixed(defaults.snapshotOverflow), evidenceLookup: fixed(defaults.evidenceLookup),
    // 历史版本不清、不合并：管设置的宿主可能有几份不同的设置，文件里只是最后写的那份
    history: { cleanupOldVersions: fixed(false), keepAllDays: fixed(defaults.history.keepAllDays), mergeWindowMinutes: fixed(0) },
    governance: {
      enabled: isOn('governance.enabled'), relatedRecheck: isOn('governance.relatedRecheck'), globalPromoteTarget: fixed('plugin-global'),
      // 体检不跑，占位
      health: { sensitivity: fixed(defaults.governance.health.sensitivity) }, scan: { tokenCap: fixed(defaults.governance.scan.tokenCap) },
    },
    search: {
      source: fixed('memory'), memoryQuotes: fixed(false), dialogueToolResults: fixed(false), dialogueTokenBudget: fixed(undefined), userDictionaryPath: fixed(undefined),
      outputCharBudget: fixed(OUTPUT_BUDGET_BYTES),
      semantic: {
        enabled: fixed(false), baseUrl: fixed(defaults.search.semantic.baseUrl), model: fixed(defaults.search.semantic.model),
        apiKeyRef: fixed(defaults.search.semantic.apiKeyRef), dimensions: fixed(undefined),
      },
    },
    // 梦境不跑，占位
    brewingDreams: {
      minIntervalDays: fixed(dreams.minIntervalDays), minChanges: fixed(dreams.minChanges), minNewMessages: fixed(dreams.minNewMessages),
      idleMinutes: fixed(dreams.idleMinutes), weeklyTokenCap: fixed(dreams.weeklyTokenCap), maxChangeRatio: fixed(dreams.maxChangeRatio),
      restoreSnapshots: fixed(dreams.restoreSnapshots),
    },
    // 子代理只读，占位
    subagent: { maxSavesPerSession: fixed(defaults.subagent.maxSavesPerSession) },
  }

  return {
    settings,
    /**
     * 重读一遍，答这一次能不能用。rebuildTypes 是用这份设置建出的各套装配重建类型表的入口：类型那六项变了才调，
     * 重名建不成的由它们沿用原表。从没读到过时没有原表可沿用，重名就是不能用。
     */
    async reload(rebuildTypes: ReadonlyArray<() => unknown>): Promise<SharedSettingsState> {
      read = await readSharedSettings(memoryRoot)
      const found = typesOf(read)
      if (found.kind === 'unavailable') return found
      const previous = types
      if (previous === undefined) {
        try {
          buildTypeRegistry(found.types)
        } catch (err) {
          return { kind: 'unavailable', reason: `共享设置里的类型建不成类型表：${(err as Error).message}`, error: err as Error }
        }
      }
      types = found.types
      if (previous !== undefined && !isDeepStrictEqual(previous, types)) for (const rebuild of rebuildTypes) rebuild()
      return { kind: 'ready' }
    },
  }
}
