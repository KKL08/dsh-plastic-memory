import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, describe, it, vi } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import { assembleReader } from '../../src/assembly/reader.ts'
import { SETTING_DEFAULTS, SHARED_SETTING_DEFAULTS, type CoreSettings } from '../../src/assembly/settings.ts'
import { createSharedSettings } from '../../src/assembly/shared-settings.ts'
import { layerOf } from '../../src/storage/history.ts'
import { saveDefinition } from '../../src/tool-defs/save.ts'
import { vectorPath } from '../../src/vector/identity.ts'
import { bareInputs, writeSharedValues } from '../helpers/core-inputs.ts'
import { makeTmpRoot, registerPluginCleanup } from '../helpers/plugin-host.ts'

// 不管理共享设置的宿主：决定落盘内容和类型表的几项从记忆根的共享设置里逐键取，读不到时不拿缺省顶，其余固定给值。

registerPluginCleanup()

const WS = '/projects/demo'
const regulation = { label: '规章', description: '办事的规矩', whenToSave: '说到规矩时', recall: 'core', decayDays: null, governancePriority: 'high' }
const contract = { ...regulation, label: '合同' }
/** 每一项都和出厂不同；不该取的几项也写上，取了就看得出来。 */
const VALUES = {
  template: 'mine',
  customTypes: { regulation },
  scenes: { mine: { label: '我的', types: ['profile', 'regulation'] } },
  removedPresetTypes: ['decision'],
  builtinDecayDays: { profile: 7 },
  builtinTypeOverrides: { profile: { description: '我改过的' } },
  retention: { days: 40 },
  history: { cleanupOldVersions: true, keepAllDays: 3, mergeWindowMinutes: 30 },
  governance: { enabled: true, relatedRecheck: true, globalPromoteTarget: 'agents-md' },
  index: { maxTopics: 5 },
  search: { source: 'both', memoryQuotes: true, semantic: { enabled: true } },
  snapshotTokenBudget: 1,
}

/** 设置摊成「键 → 此刻的值」；取值抛错的记成 threw。 */
function flat(settings: CoreSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const walk = (node: object, path: string) => {
    for (const [key, value] of Object.entries(node) as Array<[string, { get?: () => unknown }]>) {
      const at = path === '' ? key : `${path}.${key}`
      if (typeof value.get !== 'function') walk(value, at)
      else {
        try {
          out[at] = value.get()
        } catch {
          out[at] = 'threw'
        }
      }
    }
  }
  walk(settings, '')
  return out
}

/** 去掉一项（点隔开的键名）。 */
function without(values: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = structuredClone(values)
  const path = key.split('.')
  const last = path.pop()!
  delete (path.reduce((node, part) => node[part] as Record<string, unknown>, copy))[last]
  return copy
}

async function opened(values: Record<string, unknown> = VALUES) {
  const dir = await makeTmpRoot()
  const memoryRoot = await writeSharedValues(dir, values)
  const shared = createSharedSettings(memoryRoot)
  return { dir, memoryRoot, shared, state: await shared.reload([]) }
}

const FIXED = {
  snapshotTokenBudget: 4000, snapshotOverflow: 'relax', evidenceLookup: 'strict',
  'history.cleanupOldVersions': false, 'history.keepAllDays': 14, 'history.mergeWindowMinutes': 0,
  'governance.globalPromoteTarget': 'plugin-global', 'governance.health.sensitivity': 'normal', 'governance.scan.tokenCap': 200_000,
  'search.source': 'memory', 'search.memoryQuotes': false, 'search.dialogueToolResults': false, 'search.dialogueTokenBudget': undefined,
  'search.userDictionaryPath': undefined, 'search.outputCharBudget': 9000,
  'search.semantic.enabled': false, 'search.semantic.baseUrl': '', 'search.semantic.model': '', 'search.semantic.dimensions': undefined,
  'search.semantic.apiKeyRef': 'PLASTIC_MEMORY_EMBEDDING_API_KEY',
  'brewingDreams.minIntervalDays': 7, 'brewingDreams.minChanges': 30, 'brewingDreams.minNewMessages': 50, 'brewingDreams.idleMinutes': 30,
  'brewingDreams.weeklyTokenCap': 2_000_000, 'brewingDreams.maxChangeRatio': 0.3, 'brewingDreams.restoreSnapshots': true,
  'subagent.maxSavesPerSession': 10,
}
const TYPE_KEYS = ['template', 'customTypes', 'scenes', 'removedPresetTypes', 'builtinDecayDays', 'builtinTypeOverrides'] as const
const SHARED = {
  ...Object.fromEntries(TYPE_KEYS.map(key => [key, VALUES[key]])),
  'retention.days': 40, 'governance.enabled': true, 'governance.relatedRecheck': true, 'index.maxTopics': 5,
}
/** 除类型以外的几项读不到时各给什么。 */
const UNREAD = { 'retention.days': undefined, 'governance.enabled': false, 'governance.relatedRecheck': false, 'index.maxTopics': 0 }

describe('逐键取', () => {
  it('决定落盘内容和类型表的十项照文件，其余不管文件里写什么都固定给值', async () => {
    const { shared, state } = await opened()
    expect(state).toEqual({ kind: 'ready' })
    expect(flat(shared.settings)).toStrictEqual({ ...SHARED, ...FIXED })
  })

  it.each(Object.entries(UNREAD))('缺 %s：只这一项按读不到处理，别的照用', async (key, value) => {
    const { shared, state } = await opened(without(VALUES, key))
    expect(state).toEqual({ kind: 'ready' })
    expect(flat(shared.settings)).toStrictEqual({ ...SHARED, ...FIXED, [key]: value })
  })

  it.each(TYPE_KEYS)('缺 %s：答不可用，说清缺哪一项，两套装配都建不出来', async (key) => {
    const { dir, memoryRoot, shared, state } = await opened(without(VALUES, key))
    expect(state).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining(key) })
    const inputs = bareInputs(dir)
    expect(() => assembleCore({ ...inputs, settings: shared.settings })).toThrow(/类型表建不出来/)
    expect(() => assembleReader({ memoryRoot, settings: shared.settings, usesGlobal: true, log: inputs.log, host: inputs.capabilities.host })).toThrow(/类型表建不出来/)
  })

  it.each([
    ['template', 3], ['customTypes', null], ['customTypes', { regulation: { label: '规章' } }], ['scenes', { mine: { label: '我的' } }],
    ['removedPresetTypes', 'decision'], ['builtinDecayDays', { profile: '7' }], ['builtinTypeOverrides', { profile: { recall: 'always' } }],
  ])('%s 的形状不对（%j）：同样不可用，不照着建', async (key, value) => {
    const { state } = await opened({ ...VALUES, [key]: value })
    expect(state).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining(key) })
  })

  it.each([
    ['没有文件', undefined],
    ['版本更高', JSON.stringify({ version: 2, values: VALUES })],
    ['解析不了', '{"version":1,'],
  ])('整份读不到（%s）：等于每一项都读不到', async (_name, text) => {
    const dir = await makeTmpRoot()
    const memoryRoot = join(dir, 'memories')
    if (text !== undefined) {
      await mkdir(join(memoryRoot, '.state/settings'), { recursive: true })
      await writeFile(join(memoryRoot, '.state/settings/root.json'), text)
    }
    const shared = createSharedSettings(memoryRoot)
    expect(await shared.reload([])).toMatchObject({ kind: 'unavailable', reason: expect.any(String) })
    expect(flat(shared.settings)).toStrictEqual({ ...Object.fromEntries(TYPE_KEYS.map(key => [key, 'threw'])), ...UNREAD, ...FIXED })
  })

  it('没有记忆根时读一遍，不建目录', async () => {
    const dir = await makeTmpRoot()
    await createSharedSettings(join(dir, 'memories')).reload([])
    expect(await readdir(dir)).toEqual([])
  })

  it('保留期的值不合法不算读不到：原值照给，由现有规则按缺省天数算', async () => {
    const { shared, state } = await opened({ ...VALUES, retention: { days: 0 } })
    expect(state).toEqual({ kind: 'ready' })
    expect(shared.settings.retention.days.get()).toBe(0)
  })
})

describe('重读', () => {
  const ids = { scenes: { mine: { label: '我的', types: ['profile', 'regulation', 'contract'] } } }

  /** 两套装配共用一份设置，都装好。 */
  async function world() {
    const w = await opened()
    const inputs = bareInputs(w.dir)
    const error = vi.fn()
    const log = { ...inputs.log, error }
    const core = assembleCore({ ...inputs, log, settings: w.shared.settings })
    const reader = assembleReader({ memoryRoot: w.memoryRoot, settings: w.shared.settings, usesGlobal: true, log, host: inputs.capabilities.host })
    const rebuilds = [vi.fn(core.settingChanges.types), vi.fn(reader.rebuildTypes)]
    const reload = async (values: Record<string, unknown>) => {
      await writeSharedValues(w.dir, values)
      return w.shared.reload(rebuilds)
    }
    const names = () => [core.registry, reader.registry].map(r => r.all().map(t => t.name))
    return { ...w, core, error, rebuilds, reload, names }
  }

  it('文件里新加的类型，重读之后两套类型表都有；重读之前仍是原来那份', async () => {
    const w = await world()
    expect(w.names()).toEqual([['profile', 'regulation'], ['profile', 'regulation']])
    await writeSharedValues(w.dir, { ...VALUES, ...ids, customTypes: { regulation, contract }, retention: { days: 60 } })
    expect([w.shared.settings.retention.days.get(), w.names()[0]]).toEqual([40, ['profile', 'regulation']])

    expect(await w.shared.reload(w.rebuilds)).toEqual({ kind: 'ready' })
    expect(w.shared.settings.retention.days.get()).toBe(60)
    expect(w.names()).toEqual([['profile', 'regulation', 'contract'], ['profile', 'regulation', 'contract']])
    const saved = await saveDefinition(w.core.toolDeps.save).execute({
      action: 'create', name: '采购合同', type: 'contract', scope: 'workspace', content: '采购合同走法务审一遍。', summary: '采购合同要法务审', sourceMode: 'agent-inferred',
    } as never, {})
    expect(saved).toMatchObject({ kind: 'saved', record: { type: 'contract' } })
  })

  it('类型那几项没变就不重建', async () => {
    const w = await world()
    await w.reload({ ...VALUES, retention: { days: 60 } })
    expect(w.rebuilds.map(f => f.mock.calls.length)).toEqual([0, 0])
  })

  it('新加的类型和内置重名：沿用原来的类型表，记日志；改好之后用新的', async () => {
    const w = await world()
    expect(await w.reload({ ...VALUES, ...ids, customTypes: { regulation, contract, profile: regulation } })).toEqual({ kind: 'ready' })
    expect(w.names()).toEqual([['profile', 'regulation'], ['profile', 'regulation']])
    expect(w.error).toHaveBeenCalledTimes(2)
    await w.reload({ ...VALUES, ...ids, customTypes: { regulation, contract } })
    expect(w.names()[0]).toEqual(['profile', 'regulation', 'contract'])
  })

  it('一开始就重名：没有原表可沿用，答不可用；改好之后能用', async () => {
    const w = await opened({ ...VALUES, customTypes: { regulation, profile: regulation } })
    expect(w.state).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('profile') })
    await writeSharedValues(w.dir, VALUES)
    expect(await w.shared.reload([])).toEqual({ kind: 'ready' })
  })

  it('中途读不出：这一次不可用；读得出之后接着用，类型没变就不重建', async () => {
    const w = await world()
    expect(await w.reload(without(VALUES, 'scenes'))).toMatchObject({ kind: 'unavailable' })
    expect(await w.reload(VALUES)).toEqual({ kind: 'ready' })
    expect(w.rebuilds.map(f => f.mock.calls.length)).toEqual([0, 0])
  })
})

describe('用这份设置装配', () => {
  const create = { action: 'create', name: '发布流程', type: 'knowledge', scope: 'workspace', content: '发布窗口在周三。', summary: '发布窗口', sourceMode: 'agent-inferred' }

  async function saver(values: Record<string, unknown>) {
    const w = await opened(values)
    const core = assembleCore({ ...bareInputs(w.dir), settings: w.shared.settings })
    const save = async (args: object) => {
      const result = await saveDefinition(core.toolDeps.save).execute(args as never, {})
      if (result.kind !== 'saved' && result.kind !== 'updated') throw new Error(JSON.stringify(result))
      return result
    }
    return { ...w, core, save }
  }

  it('同一场对话接连两次状态变化各留一版，单纯追加不留；共享设置里的合并窗口不管用', async () => {
    const { core, save } = await saver({ ...SHARED_SETTING_DEFAULTS, history: VALUES.history })
    const { record: { id } } = await save(create)
    const versions = async () => {
      const found = await core.store.locate(id, { workspacePath: WS })
      const { versions } = await core.store.history.list(layerOf(found!), id)
      return versions.map(v => v.record.content).sort()
    }
    const change = (content: string) => save({
      action: 'update', id, change: 'state-change', content, name: create.name, type: create.type, summary: create.summary, sourceMode: 'agent-inferred',
    })
    await change('发布窗口在周三。改期要提前一天说。')
    expect(await versions()).toEqual([])
    await change('发布窗口在周四。')
    await change('发布窗口在周五。')
    expect(await versions()).toEqual(['发布窗口在周三。改期要提前一天说。', '发布窗口在周四。'])
  })

  it('读不到主题上限：不新建主题，记忆照存', async () => {
    const { save } = await saver(without(SHARED_SETTING_DEFAULTS, 'index.maxTopics'))
    expect(await save({ ...create, topic: '发布' })).toMatchObject({ kind: 'saved', warnings: [{ code: 'topic-full' }] })
  })

  it('本机状态目录里已有的向量库不动', async () => {
    const w = await opened(SHARED_SETTING_DEFAULTS)
    const inputs = bareInputs(w.dir)
    const { localStateDir } = inputs.environment
    await mkdir(localStateDir, { recursive: true })
    // 一份是开过语义检索的实例留下的，一份正好对上这里给的占位地址和模型
    const files = [{ baseUrl: 'https://api.example.com/v1', model: 'embed-1' }, SETTING_DEFAULTS.search.semantic].map(source => vectorPath(localStateDir, source))
    for (const file of files) await writeFile(file, '向量')
    const core = assembleCore({ ...inputs, settings: w.shared.settings })
    core.settingChanges.semantic()
    for (const { run } of [...core.cleanups].reverse()) await run()
    expect(await Promise.all(files.map(file => readFile(file, 'utf8')))).toEqual(['向量', '向量'])
  })
})
