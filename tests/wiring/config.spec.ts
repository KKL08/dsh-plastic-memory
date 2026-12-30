import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import z from '@deepseek-ai/schemastery'
import { Config } from '../../src/index.ts'
import { BUILTIN_TYPES, PRESET_SCENES, buildTypeRegistry } from '../../src/type-registry.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { formatMessageRef } from '../../src/search/dialogue-format.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { searchDialogue, renderDialogueSearch } from '../../src/tools/dialogue-search.ts'
import { executeSource, renderSourceResult } from '../../src/tools/source.ts'
import { MemoryStore } from '../../src/store.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { sourceHost, sessionLog, user, assistant } from '../helpers/source-host.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { commitIndexedBatch, keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'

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
      builtinTypeOverrides: {},
      governance: { enabled: true, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global', scan: { tokenCap: 200_000 }, relatedRecheck: false, toolLoading: 'on-demand' },
      search: { semantic: { enabled: false, baseUrl: '', model: '', apiKeyRef: 'PLASTIC_MEMORY_EMBEDDING_API_KEY' }, source: 'both', memoryQuotes: true, dialogueToolResults: false, outputCharBudget: 7500 },
      retention: { days: 14 },
      history: { mergeWindowMinutes: 0, cleanupOldVersions: false, keepAllDays: 14 },
      brewingDreams: { minIntervalDays: 7, minChanges: 30, minNewMessages: 50, idleMinutes: 30, weeklyTokenCap: 2_000_000, maxChangeRatio: 0.3, tier: 'gatekeep', focusTypes: ['preference', 'profile', 'decision'], maxDrillDowns: 5, restoreSnapshots: true, sessionRetention: 'recent', keepSessions: 5 },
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
      value.template, value.customTypes, value.scenes, value.removedPresetTypes, value.builtinDecayDays, value.builtinTypeOverrides, value.snapshotTokenBudget, value.snapshotOverflow, value.evidenceLookup,
      value.governance.enabled, value.governance.health.sensitivity, value.governance.globalPromoteTarget, value.governance.scan.tokenCap, value.governance.toolLoading,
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

  it('governance.toolLoading 默认按需，接受 eager，拒绝别的值', () => {
    expect(new Config({} as never).governance.toolLoading.get()).toBe('on-demand')
    expect(new Config({ governance: { toolLoading: 'eager' } } as never).governance.toolLoading.get()).toBe('eager')
    expect(() => new Config({ governance: { toolLoading: 'lazy' } } as never)).toThrow()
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
    expect(new Config(parse('builtinDecayDays:\n  project: 14\n') as never).builtinDecayDays.get()).toEqual({ project: 14 })
    expect(() => new Config({ builtinDecayDays: { project: 'monthly' } } as never)).toThrow()
  })

  it('通用类型的改动 builtinTypeOverrides：默认不改，五个字段都选填，取值和 customTypes 同名字段一样校验', () => {
    expect(new Config({} as never).builtinTypeOverrides.get()).toEqual({})
    const yaml = 'builtinTypeOverrides:\n  project:\n    recall: core\n    howToUse: ""\n  profile:\n    description: 我的背景\n    whenToSave: 说到自己时\n    governancePriority: high\n'
    expect(new Config(parse(yaml) as never).builtinTypeOverrides.get()).toEqual({
      project: { recall: 'core', howToUse: '' },
      profile: { description: '我的背景', whenToSave: '说到自己时', governancePriority: 'high' },
    })
    expect(() => new Config({ builtinTypeOverrides: { project: { recall: 'always' } } } as never)).toThrow()
    expect(() => new Config({ builtinTypeOverrides: { project: { governancePriority: 'urgent' } } } as never)).toThrow()
    expect(() => new Config({ builtinTypeOverrides: { project: { description: 3 } } } as never)).toThrow()
  })

  it('还不认识 builtinTypeOverrides 的旧版本读到带它的配置：照常加载、这一项原样留着，类型表按出厂', () => {
    // 旧版本的 schema = 现在的 schema 去掉这个键
    const { builtinTypeOverrides: _added, ...olderFields } = Config.dict!
    const OlderConfig = z.object(olderFields)
    const raw = { template: 'coding', builtinDecayDays: { project: 14 }, builtinTypeOverrides: { project: { description: '我改的说明', recall: 'core' } } }
    const older = new OlderConfig(raw as never) as unknown as Config & { builtinTypeOverrides: unknown }
    expect(older.builtinTypeOverrides).toEqual({ project: { description: '我改的说明', recall: 'core' } })
    const registry = buildTypeRegistry({
      template: older.template.get(), customTypes: older.customTypes.get(), scenes: older.scenes.get(),
      removedPresetTypes: older.removedPresetTypes.get(), builtinDecayDays: older.builtinDecayDays.get(),
    })
    expect(registry.get('project')).toEqual({ ...BUILTIN_TYPES.find(t => t.name === 'project'), decayDays: 14 })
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

  it('历史保留 history.* 两个键：缺省不清理、保留期 14 天；YAML 可配、volatile', () => {
    const value = new Config({} as never)
    expect([value.history.cleanupOldVersions.get(), value.history.keepAllDays.get()]).toEqual([false, 14])
    const yaml = new Config(parse('history:\n  cleanupOldVersions: true\n  keepAllDays: 3\n') as never)
    expect([yaml.history.cleanupOldVersions.get(), yaml.history.keepAllDays.get()]).toEqual([true, 3])
  })

  it('配置里还写着作废的 history.retention、thinEveryDays、keepRecent：照常加载，清理开关仍是关的', () => {
    for (const retention of ['thinned', 'recent']) {
      const yaml = new Config(parse(`history:\n  retention: ${retention}\n  thinEveryDays: 7\n  keepRecent: 1\n`) as never)
      expect(yaml.history.cleanupOldVersions.get()).toBe(false)
    }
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
      expect(config.search.dialogueTokenBudget.get()).toBeUndefined()
      expect(config.search.memoryQuotes.get()).toBe(true)
      expect(config.search.dialogueToolResults.get()).toBe(false)
    }
  })

  it('旧配置保留 queryExpansion 为 false 时仍能加载检索设置', () => {
    const config = new Config({ search: { queryExpansion: false } } as never)
    expect(config.search.source.get()).toBe('both')
    expect(config.search).toHaveProperty('queryExpansion', false)
  })

  it('检索来源只收三个取值；记忆带原话是布尔值；这几个键 YAML 可配、volatile', () => {
    const config = new Config(parse('search:\n  source: both\n  dialogueTokenBudget: 1800\n  memoryQuotes: true\n  queryExpansion: false\n  dialogueToolResults: false\n') as never)
    expect(config.search.source.get()).toBe('both')
    expect(config.search.dialogueTokenBudget.get()).toBe(1800)
    expect(config.search.memoryQuotes.get()).toBe(true)
    expect(config.search.dialogueToolResults.get()).toBe(false)
    expect(new Config({ search: { source: 'dialogue' } } as never).search.source.get()).toBe('dialogue')
    expect(() => new Config({ search: { source: 'raw' } } as never)).toThrow()
    expect(() => new Config({ search: { memoryQuotes: 'user' } } as never)).toThrow()
    expect(() => new Config({ search: { dialogueTokenBudget: '1500' } } as never)).toThrow()
  })

  it('向量维度没有默认值，0 和正整数原样读出，不收小数、负数和字符串', () => {
    const dimensions = (value: unknown) => new Config({ search: { semantic: { dimensions: value } } } as never).search.semantic.dimensions.get()
    expect(new Config({} as never).search.semantic.dimensions.get()).toBeUndefined()
    expect([null, 0, 256].map(dimensions)).toEqual([null, 0, 256])
    for (const bad of [-1, 1.5, '256']) expect(() => dimensions(bad)).toThrow()
  })

  it('附在记忆下面的原话上限、带原话的条数、切段大小不是配置项', () => {
    const keys = Object.keys(new Config({} as never).search).sort()
    expect(keys).toEqual(['dialogueTokenBudget', 'dialogueToolResults', 'memoryQuotes', 'outputCharBudget', 'semantic', 'source', 'userDictionaryPath'])
  })
})

describe('原话工具共用解析后的工具结果配置', () => {
  const catchups: DialogueCatchup[] = []
  let dir: string
  let db: DialogueRecordStore
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'config-dialogue-'))
    db = new DialogueRecordStore({ path: join(dir, 'records.sqlite'), log: { info() {}, warn() {}, error() {} } })
  })
  afterEach(async () => { for (const item of catchups.splice(0)) item.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })

  async function setup(raw: object) {
    const config = new Config(raw as never)
    const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
    const state = db.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
    if (state.status === 'none') throw new Error('未建库')
    const gen = state.write.gen
    const session = db.startSession(gen, 's', { cwd: '/proj', isSubagent: false })!
    const texts = ['备用路线用户问题', '备用路线助手回答', '备用路线工具输出']
    commitIndexedBatch(dir, db, { gen, sessionId: 's', revision: session.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 100,
      segments: texts.map((text, i) => ({ seq: i + 1, turnSeq: 0, segment: 0, speaker: ['user', 'assistant', 'tool'][i]!, text })), turns: [{ turnSeq: 0 }] })
    db.completeBuild(gen)
    const host = { ...sourceHost({ s: sessionLog([user(1, texts[0]!), assistant(2, texts[1]!)]) }),
      listSessions: async () => [{ id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }] }
    const noReview = new NoReviewList(dir)
    const workspacesOf = ownDirectory
    const catchup = new DialogueCatchup({ keywordDir: dir, store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: { info() {}, warn() {}, error() {} }, now: () => 1000 })
    catchups.push(catchup)
    const context = { workspacePath: '/proj', session: { id: 's', lastSeq: 100, ...readsOf({ surface: { nodes: [] } }) } }
    return { config, context,
      dialogue: { candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(db), catchup, host, noReview, workspacesOf, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer,
        budget: () => config.search.dialogueTokenBudget.get(), includeTools: () => config.search.dialogueToolResults.get() },
      source: { store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), host, noReview, workspacesOf, dialogueEvidence: createDialogueEvidence(db),
        isDialogueEnabled: () => true, dialogueToolResults: () => config.search.dialogueToolResults.get() },
    }
  }

  describe.each([
    { label: '没设过配置', raw: {}, enabled: false },
    { label: '显式开启工具结果', raw: { search: { dialogueToolResults: true } }, enabled: true },
  ])('$label', ({ raw, enabled }) => {
    it('原话检索按配置包含工具命中，用户和助手命中分别给出', async () => {
      const { context, dialogue } = await setup(raw)
      const result = await searchDialogue({ query: '备用路线' }, context, dialogue)
      expect(result.kind).toBe('ready')
      const messages = result.windows.flatMap(window => window.messages)
      expect(messages.map(message => message.seq).sort()).toEqual(enabled ? [1, 2, 3] : [1, 2])
      const text = renderDialogueSearch(result)
      expect(text).toContain('备用路线用户问题')
      expect(text).toContain('备用路线助手回答')
      expect(text.includes('备用路线工具输出')).toBe(enabled)
    })

    it('引用展开按配置保留用户和助手消息并决定是否带工具消息', async () => {
      const { config, context, source } = await setup(raw)
      const result = await executeSource({ messageRef: formatMessageRef({ sessionId: 's', seq: 2 }) }, context, source)
      expect(result).toMatchObject({ kind: 'ok', via: 'reference', counts: { total: 3, given: enabled ? 3 : 2, skipped: enabled ? 0 : 1 } })
      const text = renderSourceResult(result)
      expect(text).toContain('备用路线用户问题')
      expect(text).toContain('备用路线助手回答')
      expect(text.includes('备用路线工具输出')).toBe(enabled)
      expect(config.search.dialogueToolResults.get()).toBe(enabled)
    })
  })
})

describe('配置参考列了历史保留的两个键', () => {
  it('history.cleanupOldVersions、keepAllDays 各一行，写缺省值；作废的三个键不再列', async () => {
    const guide = await readFile(new URL('../../guide/configuration.md', import.meta.url), 'utf8')
    const rowOf = (key: string) => guide.split('\n').find(line => line.includes(`\`history.${key}\``))
    expect(rowOf('cleanupOldVersions')).toContain('`false`')
    expect(rowOf('keepAllDays')).toContain('`14`')
    for (const retired of ['retention', 'thinEveryDays', 'keepRecent']) expect(rowOf(retired)).toBeUndefined()
  })
})
