import { join } from 'node:path'
import type { CoreCapabilities, CoreInputs } from '../../src/assembly/core.ts'
import type { CoreSettings } from '../../src/assembly/settings.ts'

const fixed = <T>(value: T) => ({ get: () => value })

/** 一份固定的设置，不经插件的配置 schema。 */
export function coreSettings(): CoreSettings {
  return {
    template: fixed('custom'), customTypes: fixed({}), scenes: fixed({}), removedPresetTypes: fixed([]),
    builtinDecayDays: fixed({}), builtinTypeOverrides: fixed({}),
    governance: {
      enabled: fixed(true), relatedRecheck: fixed(false),
    },
    search: {
      semantic: { enabled: fixed(false), baseUrl: fixed(''), model: fixed(''), apiKeyRef: fixed('KEY'), dimensions: fixed(undefined) },
    },
    retention: { days: fixed(14) },
    history: { cleanupOldVersions: fixed(false), keepAllDays: fixed(30) },
    brewingDreams: {
      minIntervalDays: fixed(1), minChanges: fixed(5), minNewMessages: fixed(20), idleMinutes: fixed(10),
      weeklyTokenCap: fixed(0), maxChangeRatio: fixed(0.3), restoreSnapshots: fixed(true),
    },
  }
}

/** 什么都给不出的能力：没有凭据、没有指令文件包、没有旧数据可导。 */
export const emptyCapabilities = (): CoreCapabilities => ({
  resolveCredential: async () => undefined,
  loadInstructions: async () => { throw new Error('没有指令文件包') },
})

/** 建核心装配要的全部输入，路径都在 dir 里。 */
export const coreInputs = (dir: string): CoreInputs => ({
  environment: { memoryRoot: join(dir, 'memories') },
  settings: coreSettings(),
  log: { info() {}, warn() {}, error() {} },
  capabilities: emptyCapabilities(),
})
