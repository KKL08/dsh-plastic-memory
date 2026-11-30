import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { Config } from '../src/index.ts'
import { PRESET_SCENES } from '../src/type-registry.ts'

describe('Config schema', () => {
  it('空对象得到全部默认值', () => {
    // 传原始输入（模拟 loader 从 YAML 读入的未校验数据），验证默认值填充
    const value = new Config({} as never)
    expect(value.writeMode).toBe('proactive')
    expect(value.evidenceLookup.get()).toBe('strict')
    expect(value.snapshotTokenBudget.get()).toBe(4000)
    expect(value.template.get()).toBe('custom')
    expect(value.governance.enabled.get()).toBe(true)
  })

  it('空配置解析后的完整默认值逐字段锁住：加了字段或改了默认值都要在这里显式改', () => {
    // volatile 引用取 .get() 的当前值，其余原样；undefined 的可选项（如用户词典路径）不出现
    const plain = (v: unknown): unknown => {
      if (v === null || typeof v !== 'object') return v
      if (Array.isArray(v)) return v.map(plain)
      if (typeof (v as { get?: unknown }).get === 'function') return plain((v as { get(): unknown }).get())
      return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, plain(x)]))
    }
    expect(plain(new Config({} as never))).toEqual({
      writeMode: 'proactive',
      snapshotTokenBudget: 4000,
      snapshotOverflow: 'relax',
      evidenceLookup: 'strict',
      template: 'custom',
      customTypes: {},
      scenes: PRESET_SCENES,
      removedPresetTypes: [],
      builtinDecayDays: {},
      governance: { enabled: true, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global', scan: { tokenCap: 200_000 }, relatedRecheck: false },
      search: { source: 'both', dialogueTokenBudget: 1500, memoryQuotes: true, queryExpansion: true, dialogueToolResults: true },
      retention: { days: 14 },
      history: { mergeWindowMinutes: 60, retention: 'thinned', keepAllDays: 14, thinEveryDays: 7, keepRecent: 20 },
      brewingDreams: { minIntervalDays: 7, minChanges: 30, minNewMessages: 50, idleMinutes: 30, weeklyTokenCap: 2_000_000, maxChangeRatio: 0.2, tier: 'gatekeep', focusTypes: ['preference', 'profile', 'decision'], maxDrillDowns: 5 },
      index: { maxTopics: 30 },
      subagent: { maxSavesPerSession: 10 },
      accent: 'ella',
      timelineView: true,
      memoryRoot: '',
    })
  })

  it('进 GUI 的字段是 volatile 引用（用时 .get()），writeMode 与 memoryRoot 不是', () => {
    const value = new Config({} as never)
    const refs = [
      value.template, value.customTypes, value.scenes, value.removedPresetTypes, value.builtinDecayDays, value.snapshotTokenBudget, value.snapshotOverflow, value.evidenceLookup,
      value.governance.enabled, value.governance.health.sensitivity, value.governance.globalPromoteTarget, value.governance.scan.tokenCap,
      value.subagent.maxSavesPerSession, value.accent,
    ]
    for (const ref of refs) expect(typeof ref.get).toBe('function')
    expect(value.governance.globalPromoteTarget.get()).toBe('plugin-global')
    expect(value.customTypes.get()).toEqual({})
    expect(value.writeMode).toBe('proactive')
    expect(value.memoryRoot).toBe('')
  })

  it('template 接受任意场景 id；scenes 显式给出时不补回出厂的编码、办公', () => {
    const value = new Config({ template: 'scene-1', scenes: { 'scene-1': { label: '写作', types: ['preference'] } } } as never)
    expect(value.template.get()).toBe('scene-1')
    expect(value.scenes.get()).toEqual({ 'scene-1': { label: '写作', types: ['preference'] } })
    expect(new Config({ scenes: {} } as never).scenes.get()).toEqual({})
  })

  it('场景缺 types 时 schema 拒绝', () => {
    expect(() => new Config({ scenes: { 'scene-1': { label: '写作' } } } as never)).toThrow()
  })

  it('场景的 types 不是数组时 schema 拒绝', () => {
    expect(() => new Config({ scenes: { 'scene-1': { label: '写作', types: 'preference' } } } as never)).toThrow()
  })

  it('非法 writeMode 抛错', () => {
    // 非法 writeMode 应在运行时被 Schemastery 拒绝
    expect(() => new Config({ writeMode: 'magic' } as never)).toThrow()
  })

  it('governance.health.sensitivity 默认 normal，接受三档，拒绝非法', () => {
    expect(new Config({} as never).governance.health.sensitivity.get()).toBe('normal')
    expect(new Config({ governance: { health: { sensitivity: 'proactive' } } } as never).governance.health.sensitivity.get()).toBe('proactive')
    expect(() => new Config({ governance: { health: { sensitivity: 'aggressive' } } } as never)).toThrow()
  })

  it('snapshotOverflow 默认 relax（自动放宽），接受 strict（严格按上限），拒绝非法', () => {
    expect(new Config({} as never).snapshotOverflow.get()).toBe('relax')
    expect(new Config({ snapshotOverflow: 'strict' } as never).snapshotOverflow.get()).toBe('strict')
    expect(() => new Config({ snapshotOverflow: 'truncate' } as never)).toThrow()
  })

  it('自定义类型可以配 decayDays: null（不衰减），不被当成缺失字段拒绝', () => {
    const value = new Config({
      template: 'custom',
      customTypes: {
        regulation: { label: '合规要求', description: '行业法规', whenToSave: '出现合规要求时', recall: 'core', decayDays: null, governancePriority: 'low' },
      },
    } as never)
    expect(value.customTypes.get().regulation!.decayDays).toBeNull()
  })

  it('通用类型的确认周期 builtinDecayDays：默认不改，YAML 按类型名写天数', () => {
    expect(new Config({} as never).builtinDecayDays.get()).toEqual({})
    expect(new Config(parse('builtinDecayDays:\n  project: 30\n') as never).builtinDecayDays.get()).toEqual({ project: 30 })
    expect(() => new Config({ builtinDecayDays: { project: 'monthly' } } as never)).toThrow()
  })

  it('自定义类型的 howToUse 选填：写了原样读回，不写就没有这一项', () => {
    const value = new Config({
      customTypes: {
        regulation: { label: '合规要求', description: '行业法规', whenToSave: '出现合规要求时', howToUse: '起草对外文件时逐条对照', recall: 'core', decayDays: null, governancePriority: 'low' },
        term: { label: '术语', description: 'd', whenToSave: 'w', recall: 'search', governancePriority: 'medium' },
      },
    } as never)
    expect(value.customTypes.get().regulation!.howToUse).toBe('起草对外文件时逐条对照')
    expect(value.customTypes.get().term!.howToUse).toBeUndefined()
  })

  it('subagent.maxSavesPerSession 默认 10，YAML 可配', () => {
    expect(new Config({} as never).subagent.maxSavesPerSession.get()).toBe(10)
    expect(new Config(parse('subagent:\n  maxSavesPerSession: 3\n') as never).subagent.maxSavesPerSession.get()).toBe(3)
    expect(() => new Config({ subagent: { maxSavesPerSession: 'many' } } as never)).toThrow()
  })

  it('index.maxTopics 默认 30，只收正整数', () => {
    expect(new Config({} as never).index.maxTopics.get()).toBe(30)
    expect(new Config(parse('index:\n  maxTopics: 12\n') as never).index.maxTopics.get()).toBe(12)
    for (const bad of [0, -3, 2.5, '30']) expect(() => new Config({ index: { maxTopics: bad } } as never)).toThrow()
  })

  it('retention.days 默认 14，只收正整数，volatile', () => {
    const value = new Config({} as never)
    expect(value.retention.days.get()).toBe(14)
    expect(new Config(parse('retention:\n  days: 30\n') as never).retention.days.get()).toBe(30)
    for (const bad of [0, -3, 2.5, '30']) expect(() => new Config({ retention: { days: bad } } as never)).toThrow()
  })

  it('历史保留 history.* 四个键：缺省疏化、全留两周、每周留一版、只留最近 20 版；YAML 可配、volatile；模式是开放字符串，不认识的值不挡加载', () => {
    const value = new Config({} as never)
    expect([value.history.retention.get(), value.history.keepAllDays.get(), value.history.thinEveryDays.get(), value.history.keepRecent.get()]).toEqual(['thinned', 14, 7, 20])
    const yaml = new Config(parse('history:\n  retention: recent\n  keepRecent: 5\n') as never)
    expect([yaml.history.retention.get(), yaml.history.keepRecent.get()]).toEqual(['recent', 5])
    expect(new Config({ history: { retention: 'forever' } } as never).history.retention.get()).toBe('forever')
  })

  it('search.userDictionaryPath 可选、volatile，YAML 可配', () => {
    const unset = new Config({} as never)
    expect(typeof unset.search.userDictionaryPath.get).toBe('function')
    expect(unset.search.userDictionaryPath.get()).toBeUndefined()

    const fromYaml = new Config(parse('search:\n  userDictionaryPath: /opt/dict/domain.txt\n') as never)
    expect(fromYaml.search.userDictionaryPath.get()).toBe('/opt/dict/domain.txt')
    expect(() => new Config({ search: { userDictionaryPath: 42 } } as never)).toThrow()
  })

  it('检索来源、原话上限、记忆带原话等键没写时取缺省值，旧配置照常解析', () => {
    for (const raw of [{}, { search: {} }, parse('search:\n  userDictionaryPath: /opt/dict/domain.txt\n')]) {
      const config = new Config(raw as never)
      expect(config.search.source.get()).toBe('both')
      expect(config.search.dialogueTokenBudget.get()).toBe(1500)
      expect(config.search.memoryQuotes.get()).toBe(true)
      expect(config.search.queryExpansion.get()).toBe(true)
      expect(config.search.dialogueToolResults.get()).toBe(true)
    }
  })

  it('检索来源只收三个取值；记忆带原话是布尔值；这几个键 YAML 可配、volatile', () => {
    const config = new Config(parse('search:\n  source: both\n  dialogueTokenBudget: 2400\n  memoryQuotes: true\n  queryExpansion: false\n  dialogueToolResults: false\n') as never)
    expect(config.search.source.get()).toBe('both')
    expect(config.search.dialogueTokenBudget.get()).toBe(2400)
    expect(config.search.memoryQuotes.get()).toBe(true)
    expect(config.search.queryExpansion.get()).toBe(false)
    expect(config.search.dialogueToolResults.get()).toBe(false)
    expect(new Config({ search: { source: 'dialogue' } } as never).search.source.get()).toBe('dialogue')
    expect(() => new Config({ search: { source: 'raw' } } as never)).toThrow()
    expect(() => new Config({ search: { memoryQuotes: 'user' } } as never)).toThrow()
    expect(() => new Config({ search: { dialogueTokenBudget: '1500' } } as never)).toThrow()
  })

  it('附在记忆下面的原话上限、带原话的条数、切段大小不是配置项', () => {
    const keys = Object.keys(new Config({} as never).search).sort()
    expect(keys).toEqual(['dialogueTokenBudget', 'dialogueToolResults', 'memoryQuotes', 'queryExpansion', 'source', 'userDictionaryPath'])
  })
})

describe('配置参考列了历史保留的四个键', () => {
  it('history.retention、keepAllDays、thinEveryDays、keepRecent 各一行，写缺省值', async () => {
    const guide = await readFile(new URL('../guide/configuration.md', import.meta.url), 'utf8')
    const rowOf = (key: string) => guide.split('\n').find(line => line.includes(`\`history.${key}\``))
    expect(rowOf('retention')).toContain("`'thinned'`")
    expect(rowOf('keepAllDays')).toContain('`14`')
    expect(rowOf('thinEveryDays')).toContain('`7`')
    expect(rowOf('keepRecent')).toContain('`20`')
  })
})
