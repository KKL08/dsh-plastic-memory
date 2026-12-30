// 设置页在浏览器半侧手抄的几份服务端常量（客户端只许 import src/gui/contract）：和服务端源头保持一致。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { BUILTIN_TYPE_NAMES, PRESET_TYPE_NAMES, RETIRED_TYPE_NAMES, TYPE_DEFINITIONS } from '../../../client/memory-types.ts'
import { OVERFLOW_MODES, PROMOTE_TARGETS } from '../../../client/plugin-config.ts'
import {
  ENTRY_ID, PACKAGE_NAME, PRESET_SCENES as CLIENT_PRESET_SCENES,
  SENSITIVITY_NUMBERS, buildOps, builtinTypeOf, fieldsOf, removeType, toPluginConfig, withBuiltinType, withDecayDays,
  DREAMS_FOCUS_DEFAULT, DREAMS_TIERS, SEARCH_OUTPUT_DEFAULT_CHARS, SEARCH_OUTPUT_FLOOR_CHARS, STEP_RANGES, focusTypesIn,
} from '../../../client/hosts/dsh/settings/config.ts'
import { DREAMS_TIERS as SERVER_DREAMS_TIERS, FOCUS_TYPES_DEFAULT } from '../../../src/governance/dreams-tiers.ts'
import { DREAMS_DEFAULTS, resolveDreamsConfig } from '../../../src/governance/dreams-gate.ts'
import { applyOps, DEFAULT_SECTION } from '../../../client/hosts/dsh/settings/config-form.fake.ts'
import { Config } from '../../../src/index.ts'
import { resolveDreamSessionRetention } from '../../../src/retention.ts'
import { SENSITIVITY_PRESETS } from '../../../src/governance/health-presets.ts'
import { resolveTokenCap, SCAN_TOKEN_CAP_DEFAULT } from '../../../src/governance/checkup-plan.ts'
import { SEARCH_BUDGET_FLOOR_CHARS, SEARCH_OUTPUT_DEFAULT_CHARS as SERVER_OUTPUT_DEFAULT, outputCharBudgetOf } from '../../../src/tools/search-budget.ts'
import { BUILTIN_TYPES, PRESET_SCENES, PRESET_TYPES, RETIRED_TYPES, buildTypeRegistry } from '../../../src/type-registry.ts'

describe('设置页手抄的服务端常量', () => {
  it('内置类型名与 BUILTIN_TYPES 一致', () => {
    expect([...BUILTIN_TYPE_NAMES].sort()).toEqual(BUILTIN_TYPES.map(t => t.name).sort())
  })

  it('预设类型、退役类型名单与 PRESET_TYPES、RETIRED_TYPES 一致', () => {
    expect([...PRESET_TYPE_NAMES]).toEqual(PRESET_TYPES.map(t => t.name))
    expect([...RETIRED_TYPE_NAMES]).toEqual(RETIRED_TYPES.map(t => t.name))
  })

  it('通用五类、预设两类的出厂定义与 BUILTIN_TYPES、PRESET_TYPES 逐字段一致', () => {
    const server = Object.fromEntries([...BUILTIN_TYPES, ...PRESET_TYPES].map(({ name, ...def }) => [name, def]))
    expect(TYPE_DEFINITIONS).toEqual(server)
  })

  it('编码、办公的出厂组成与 PRESET_SCENES 一致，也是 Config 里 scenes 的默认值', () => {
    expect(CLIENT_PRESET_SCENES).toEqual(PRESET_SCENES)
    expect(fieldsOf({ scenes: new Config({} as never).scenes.get() }).scenes).toEqual(PRESET_SCENES)
  })

  it('设置页测试用的假配置段和 Config 对空配置解析出的整份默认值一致', () => {
    // 宿主发给设置页的是解析后的普通值；Config 在进程内给的是可变包装，逐层取出原值再比
    const plain = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(plain)
      if (typeof value !== 'object' || value === null) return value
      if (typeof (value as { get?: unknown }).get === 'function') return plain((value as { get: () => unknown }).get())
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]))
    }
    expect(DEFAULT_SECTION).toEqual(plain(new Config({} as never)))
  })

  it('超限处理、提升去处的取值与 Config 里的可选值一致', () => {
    type Union = { list: Array<{ value: string }> }
    const options = (schema: unknown) => (schema as Union).list.map(s => s.value)
    const dict = (Config as unknown as { dict: Record<string, { dict: Record<string, unknown> }> }).dict
    expect([...OVERFLOW_MODES]).toEqual(options(dict.snapshotOverflow))
    expect([...PROMOTE_TARGETS]).toEqual(options(dict.governance!.dict.globalPromoteTarget))
  })

  it('灵敏度说明里的数值与预设一致', () => {
    for (const [level, preset] of Object.entries(SENSITIVITY_PRESETS)) {
      expect(SENSITIVITY_NUMBERS[level as keyof typeof SENSITIVITY_NUMBERS])
        .toEqual({ score: preset.actionScoreThreshold, days: preset.pendingOverdueDays })
    }
  })

  it('configForms 的 entryId 是 cordis.patch.yml 插入的行 id，插槽 key 是包名', () => {
    const patch = parse(readFileSync(new URL('../../../cordis.patch.yml', import.meta.url), 'utf8')) as Array<{ insert: Array<{ id: string; name: string }> }>
    expect(patch[0]!.insert[0]).toMatchObject({ id: ENTRY_ID, name: PACKAGE_NAME })
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { name: string }
    expect(pkg.name).toBe(PACKAGE_NAME)
  })

  it('场景写进 Config：删掉的出厂场景保存后不被默认值补回，新建的场景原样读回', () => {
    const saved = fieldsOf({})
    const draft = { ...saved, template: 'scene-1', scenes: { coding: saved.scenes.coding!, 'scene-1': { label: '写作', types: ['preference'] } } }
    const written = applyOps({ scenes: structuredClone(PRESET_SCENES) }, buildOps(saved, draft)!)
    const config = new Config(written as never)
    expect(config.template.get()).toBe('scene-1')
    expect(Object.keys(config.scenes.get())).toEqual(['coding', 'scene-1'])
  })

  it('删预设写进 Config：removedPresetTypes 原样读回，改过的定义去掉，类型表不再有它', () => {
    const saved = fieldsOf({ customTypes: { decision: { ...TYPE_DEFINITIONS.decision, decayDays: 60 } } })
    const written = applyOps({ customTypes: { decision: { ...TYPE_DEFINITIONS.decision, decayDays: 60 } } }, buildOps(saved, removeType(saved, 'decision'))!)
    const config = new Config(written as never)
    expect(config.removedPresetTypes.get()).toEqual(['decision'])
    expect(config.customTypes.get()).toEqual({})
    expect(fieldsOf(written).removedPresets).toEqual(['decision'])
  })

  it.each([
    { days: 90, expected: 90 },
    { days: 60, expected: 60 },
  ])('两端读取改过的流程时照用配置里的 $days 天周期，不跟新出厂值换算', ({ days, expected }) => {
    const procedure = { ...TYPE_DEFINITIONS.procedure, description: '发布步骤', decayDays: days }
    const decision = { ...TYPE_DEFINITIONS.decision, decayDays: 90 }
    const config = { template: 'coding', customTypes: { procedure, decision } }
    const original = structuredClone(config)
    const registry = buildTypeRegistry(config)
    const fields = fieldsOf(config)
    expect(config).toEqual(original)
    expect(fields.customTypes).toEqual({ procedure: { ...procedure, decayDays: expected }, decision })
    expect(registry.get('procedure')).toEqual({ name: 'procedure', ...fields.customTypes.procedure })
    expect(registry.get('decision')).toEqual({ name: 'decision', ...decision })
    expect(buildOps(fields, { ...fields, template: 'office' })).toEqual([{ op: 'set', path: ['template'], value: 'office' }])
  })

  it.each([
    { days: 7, expected: 7 },
    { days: 14, expected: 14 },
  ])('两端读取项目的 $days 天周期时照用：旧界面不写出厂值，配置里的 7 是用户自己选的', ({ days, expected }) => {
    const builtinDecayDays = { project: days, knowledge: 7 }
    const registry = buildTypeRegistry({ template: 'coding', customTypes: {}, builtinDecayDays })
    const fields = fieldsOf({ builtinDecayDays })
    expect(builtinDecayDays).toEqual({ project: days, knowledge: 7 })
    expect(fields.builtinDecayDays).toEqual(builtinDecayDays)
    expect(builtinTypeOf(fields, 'project').decayDays).toBe(expected)
    expect(registry.get('project').decayDays).toBe(expected)
    expect(registry.get('knowledge').decayDays).toBe(7)
    expect(registry.warnings).toEqual([])
  })

  it('确认周期写进 Config：通用类型按类型名读回，预设存成同名 customTypes，类型表都按新周期', () => {
    const saved = fieldsOf({})
    let draft = { ...saved, ...withDecayDays(saved, 'project', 14) }
    draft = { ...draft, ...withDecayDays(draft, 'decision', 60) }
    const config = new Config(applyOps({}, buildOps(saved, draft)!) as never)
    expect(config.builtinDecayDays.get()).toEqual({ project: 14 })
    const registry = buildTypeRegistry({
      template: 'office', customTypes: config.customTypes.get(), builtinDecayDays: config.builtinDecayDays.get(),
    })
    expect([registry.get('project').decayDays, registry.get('decision').decayDays, registry.get('knowledge').decayDays]).toEqual([14, 60, 90])
    expect(registry.warnings).toEqual([])
  })

  it('通用类型的改动写进 Config：服务端类型表拿到的定义和设置页 builtinTypeOf 一致，清空用法是空串', () => {
    const saved = fieldsOf({})
    const edited = {
      ...TYPE_DEFINITIONS.project, description: '我手上的项目', howToUse: '', recall: 'core' as const, governancePriority: 'medium' as const, decayDays: 14,
    }
    const draft = { ...saved, ...withBuiltinType(saved, 'project', edited) }
    const config = new Config(applyOps({}, buildOps(saved, draft)!) as never)
    const registry = buildTypeRegistry({
      template: 'office', customTypes: config.customTypes.get(),
      builtinDecayDays: config.builtinDecayDays.get(), builtinTypeOverrides: config.builtinTypeOverrides.get(),
    })
    const { name, ...server } = registry.get('project')
    expect(name).toBe('project')
    expect(server).toEqual(builtinTypeOf(draft, 'project'))
    expect(server).toEqual(edited)
    expect(registry.warnings).toEqual([])
  })

  it('设置页不读写用户词典路径：保存别的项时不会把配置文件里的路径写回或清掉', () => {
    const section = { search: { userDictionaryPath: '/opt/dict/domain.txt' } }
    const saved = fieldsOf(section)
    expect(buildOps(saved, { ...saved, budget: '5000' })).toEqual([{ op: 'set', path: ['snapshotTokenBudget'], value: 5000 }])
  })

  it.each([
    { name: '没设过的填 256', semantic: {}, text: '256', written: 256 },
    { name: '存着 256 的清空', semantic: { dimensions: 256 }, text: '', written: 0 },
  ])('向量维度：$name，写进 Config 从 search.semantic.dimensions 读回 $written', ({ semantic, text, written }) => {
    const section = { search: { semantic } }
    const saved = fieldsOf(section)
    const config = new Config(applyOps(section, buildOps(saved, { ...saved, semanticDimensions: text })!) as never)
    expect(config.search.semantic.dimensions.get()).toBe(written)
  })

  it('向量维度没设过时 Config 里没有默认值，设置页读成没设过', () => {
    expect(new Config({} as never).search.semantic.dimensions.get()).toBeUndefined()
    expect(fieldsOf({}).semanticDimensions).toBeUndefined()
  })

  it('记忆查看的时间线开关：缺省值与 Config 一致，界面读到的也是这个值', () => {
    const config = new Config({} as never)
    expect(fieldsOf({}).timelineView).toBe(config.timelineView.get())
    expect(toPluginConfig({ snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governance: { enabled: true, globalPromoteTarget: 'plugin-global' } })!.isTimelineEnabled).toBe(config.timelineView.get())
  })

  it('原话检索几项的缺省值与 Config 一致', () => {
    const config = new Config({} as never)
    const fields = fieldsOf({})
    expect({ source: config.search.source.get(), memoryQuotes: config.search.memoryQuotes.get(), toolOutput: config.search.dialogueToolResults.get() })
      .toEqual({ source: fields.searchSource, memoryQuotes: fields.memoryQuotes, toolOutput: fields.searchToolOutput })
  })

  it('记忆梦境的档位、重点关注：取值和缺省与服务端一致，缺省值与 Config 一致', () => {
    expect([...DREAMS_TIERS]).toEqual([...SERVER_DREAMS_TIERS])
    expect([...DREAMS_FOCUS_DEFAULT]).toEqual([...FOCUS_TYPES_DEFAULT])
    const config = new Config({} as never)
    // 没存过时界面取缺省里当前场景有、或库里有记忆的类型；办公场景三类都有，空库下也和服务端缺省相同
    const fields = fieldsOf({ template: 'office' })
    expect({ tier: fields.dreamsTier, focus: focusTypesIn(fields, new Map()) }).toEqual({ tier: config.brewingDreams.tier.get(), focus: config.brewingDreams.focusTypes.get() })
  })

  it('记忆梦境的每周用量上限：缺省与 Config、服务端一致；坏值同服务端按缺省；写进 Config 原样读回', () => {
    const config = new Config({} as never)
    expect(fieldsOf({}).dreamsWeeklyCap).toBe(config.brewingDreams.weeklyTokenCap.get())
    expect(fieldsOf({}).dreamsWeeklyCap).toBe(DREAMS_DEFAULTS.weeklyTokenCap)
    for (const raw of [0, 2_300_000, 12_000_000, -1, Number.NaN, '3000000']) {
      expect(fieldsOf({ brewingDreams: { weeklyTokenCap: raw } }).dreamsWeeklyCap).toBe(resolveDreamsConfig({ weeklyTokenCap: raw }).config.weeklyTokenCap)
    }
    const saved = fieldsOf({})
    const written = applyOps({}, buildOps(saved, { ...saved, dreamsWeeklyCap: 4_500_000 })!)
    expect(new Config(written as never).brewingDreams.weeklyTokenCap.get()).toBe(4_500_000)
  })

  it('梦境会话的保留：缺省与 Config 一致；坏值同服务端按缺省；写进 Config 原样读回', () => {
    const config = new Config({} as never)
    expect({ mode: fieldsOf({}).dreamsRetention, kept: fieldsOf({}).dreamsKeep })
      .toEqual({ mode: config.brewingDreams.sessionRetention.get(), kept: String(config.brewingDreams.keepSessions.get()) })
    for (const [mode, kept] of [['archive', 3], ['all', 12], ['never', 0], [1, 2.5], ['recent', '7'], ['recent', Number.NaN], ['recent', 500]]) {
      const used = resolveDreamSessionRetention(mode, kept)
      const read = fieldsOf({ brewingDreams: { sessionRetention: mode, keepSessions: kept } })
      expect([read.dreamsRetention, read.dreamsKeep]).toEqual([used.mode, String(used.kept)])
    }
    const saved = fieldsOf({})
    const written = new Config(applyOps({}, buildOps(saved, { ...saved, dreamsKeep: '12' })!) as never).brewingDreams
    expect([written.sessionRetention.get(), written.keepSessions.get()]).toEqual(['recent', 12])
  })

  it('单次体检的 token 上限：缺省与服务端常量和 Config 一致，在设置页范围里；读值和服务端对同一组输入一致；写进 Config 原样读回', () => {
    expect(fieldsOf({}).scanTokenCap).toBe(SCAN_TOKEN_CAP_DEFAULT)
    expect(fieldsOf({}).scanTokenCap).toBe(new Config({} as never).governance.scan.tokenCap.get())
    expect(STEP_RANGES.scanTokenCap.min).toBeLessThanOrEqual(SCAN_TOKEN_CAP_DEFAULT)
    expect(STEP_RANGES.scanTokenCap.max).toBeGreaterThanOrEqual(SCAN_TOKEN_CAP_DEFAULT)
    for (const raw of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, 'abc', 0, -5, 1, 123_456.5, 1_500_000]) {
      expect(fieldsOf({ governance: { scan: { tokenCap: raw } } }).scanTokenCap).toBe(resolveTokenCap(raw).cap)
    }
    const saved = fieldsOf({})
    const written = applyOps({}, buildOps(saved, { ...saved, scanTokenCap: 350_000 })!)
    expect(new Config(written as never).governance.scan.tokenCap.get()).toBe(350_000)
  })

  it('检索输出上限：下限、缺省与服务端常量和 Config 一致，下限也是设置页能调的下端，缺省落在整格上；读值和服务端对同一组输入一致；写进 Config 原样读回', () => {
    expect([SEARCH_OUTPUT_FLOOR_CHARS, SEARCH_OUTPUT_DEFAULT_CHARS]).toEqual([SEARCH_BUDGET_FLOOR_CHARS, SERVER_OUTPUT_DEFAULT])
    expect(STEP_RANGES.searchOutputBudget.min).toBe(SEARCH_BUDGET_FLOOR_CHARS)
    expect(STEP_RANGES.searchOutputBudget.max).toBeGreaterThan(SERVER_OUTPUT_DEFAULT)
    expect(SERVER_OUTPUT_DEFAULT % STEP_RANGES.searchOutputBudget.step).toBe(0)
    expect(fieldsOf({}).searchOutputBudget).toBe(new Config({} as never).search.outputCharBudget.get())
    for (const raw of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 'abc', 0, -5, 2000, 2999.9, 3500.7, 8000, 8000.9, 12_000]) {
      expect(fieldsOf({ search: { outputCharBudget: raw } }).searchOutputBudget).toBe(outputCharBudgetOf(raw))
    }
    const saved = fieldsOf({})
    const written = applyOps({}, buildOps(saved, { ...saved, searchOutputBudget: 5000 })!)
    expect(new Config(written as never).search.outputCharBudget.get()).toBe(5000)
  })

  it('记忆梦境四个门槛：缺省与 DREAMS_DEFAULTS、Config 一致且在设置页范围里；读值和 resolveDreamsConfig 对同一组输入一致；写进 Config 原样读回', () => {
    const config = new Config({} as never)
    const keys = [
      ['dreamsIntervalDays', 'minIntervalDays'], ['dreamsMinChanges', 'minChanges'], ['dreamsMinMessages', 'minNewMessages'], ['dreamsIdleMinutes', 'idleMinutes'],
    ] as const
    for (const [field, key] of keys) {
      expect(fieldsOf({})[field]).toBe(DREAMS_DEFAULTS[key])
      expect(fieldsOf({})[field]).toBe(config.brewingDreams[key].get())
      expect(DREAMS_DEFAULTS[key]).toBeGreaterThanOrEqual(STEP_RANGES[field].min)
      expect(DREAMS_DEFAULTS[key]).toBeLessThanOrEqual(STEP_RANGES[field].max)
      for (const raw of [undefined, 0, -1, 0.5, 25, 45, 1000, Number.NaN, Number.POSITIVE_INFINITY, null, '7']) {
        expect(fieldsOf({ brewingDreams: { [key]: raw } })[field]).toBe(resolveDreamsConfig({ [key]: raw }).config[key])
      }
    }
    const saved = fieldsOf({})
    const written = applyOps({}, buildOps(saved, { ...saved, dreamsIntervalDays: 3, dreamsMinChanges: 20, dreamsMinMessages: 60, dreamsIdleMinutes: 45 })!)
    const read = new Config(written as never).brewingDreams
    expect([read.minIntervalDays.get(), read.minChanges.get(), read.minNewMessages.get(), read.idleMinutes.get()]).toEqual([3, 20, 60, 45])
  })

  it('记忆梦境的档位、重点关注写进 Config：原样读回；只换顺序不写', () => {
    const saved = fieldsOf({})
    const written = applyOps({}, buildOps(saved, { ...saved, dreamsTier: 'trust', dreamsFocusTypes: ['preference', 'knowledge'] })!)
    const config = new Config(written as never)
    expect(config.brewingDreams.tier.get()).toBe('trust')
    expect(config.brewingDreams.focusTypes.get()).toEqual(['preference', 'knowledge'])
    expect(fieldsOf(written, written).dreamsFocusTypes).toEqual(['preference', 'knowledge'])
    const layer = { brewingDreams: { focusTypes: ['preference', 'profile', 'decision'] } }
    const stored = fieldsOf(layer, layer)
    expect(buildOps(stored, { ...stored, dreamsFocusTypes: ['decision', 'profile', 'preference'] })).toEqual([])
  })
})

it('语义检索默认关闭，四个热更新字段能从配置草稿往返，密钥只存引用名', () => {
  const saved = fieldsOf({})
  expect(saved).toMatchObject({
    semanticEnabled: false, semanticBaseUrl: '', semanticModel: '', semanticApiKeyRef: 'PLASTIC_MEMORY_EMBEDDING_API_KEY',
  })
  const draft = { ...saved, semanticEnabled: true, semanticBaseUrl: 'https://embed.test', semanticModel: 'test', semanticApiKeyRef: 'OTHER' }
  const written = applyOps({}, buildOps(saved, draft)!)
  expect(written).toEqual({ search: { semantic: { enabled: true, baseUrl: 'https://embed.test', model: 'test', apiKeyRef: 'OTHER' } } })
  expect(fieldsOf(written)).toEqual(draft)
  const refs = new Config(written as never).search.semantic
  expect([refs.enabled.get(), refs.baseUrl.get(), refs.model.get(), refs.apiKeyRef.get()]).toEqual([true, 'https://embed.test', 'test', 'OTHER'])
})
