// 设置页配置模型的纯函数：场景的解析与写入、场景 id、类型迁移的合并、类型表单校验，以及界面用到的那几项配置。
import { describe, expect, it } from 'vitest'
import { BUILTIN_TYPE_NAMES, TYPE_DEFINITIONS, type CustomType } from '../../../memory-types.ts'
import { OVERFLOW_MODES, PROMOTE_TARGETS } from '../../../plugin-config.ts'
import {
  EMPTY_TYPE_DRAFT, GENERAL_SCENE, PRESET_SCENES, buildOps, customTypeChanges, droppedTypes, fieldsOf,
  forgetMigrations, isPresetEdited, isPresetTypeEdited, keepMigrations, memoryCountOf, nextSceneId, pendingNames, presetSceneTypes, presetTypeChanges,
  removeType, renameMigrations, renameType, restorePresetType, sceneChanges, sceneTypes, typePool, validateSceneDraft, validateTypeDraft,
  focusTypesIn, toggleFocusType, toPluginConfig, type SettingsFields,
  DECAY_DAYS_MAX, decayDaysOf, parseDecayDays, parsePeriodText, withDecayDays, hasPassageLimit, isDialogueInUse, retentionRulesOf,
  STEP_RANGES, editedFields, stepInRange, stepDreamsCap,
  builtinTypeOf, isBuiltinTypeEdited, withBuiltinType, validateBuiltinTypeDraft, builtinTypeChanges, draftOf, semanticProblem, isDimensionsChanged, shownDimensions,
} from './config.ts'
import { DEFAULT_SECTION } from './config-form.fake.ts'

const term: CustomType = { label: '术语', description: 'd', whenToSave: 'w', recall: 'search', decayDays: null, governancePriority: 'medium' }
const base = (patch: Partial<SettingsFields> = {}): SettingsFields => ({ ...fieldsOf({}), ...patch })

describe('场景字段', () => {
  it('配置里没有 scenes 时用出厂的编码、办公；当前场景默认通用', () => {
    const fields = fieldsOf({})
    expect(fields.template).toBe('custom')
    expect(fields.scenes).toEqual(PRESET_SCENES)
  })

  it('当前场景指向不存在的场景时显示通用；通用不进 scenes，配置里写了也忽略', () => {
    expect(fieldsOf({ template: 'scene-gone', scenes: {} }).template).toBe(GENERAL_SCENE)
    expect(fieldsOf({ template: 'custom', scenes: { custom: { label: 'x', types: ['profile'] } } })).toMatchObject({ template: 'custom', scenes: {} })
  })

  it('组成按类型池顺序取交集、超过 8 类截断；交集为空、通用、不存在都按通用五类', () => {
    const customTypes = { a: term, b: term, c: term }
    const scenes = {
      big: { label: '大', types: ['c', 'b', 'a', 'decision', 'procedure', ...BUILTIN_TYPE_NAMES] },
      retired: { label: '旧', types: ['commitment', 'person'] },
    }
    expect(sceneTypes({ scenes, customTypes }, 'big')).toEqual([...BUILTIN_TYPE_NAMES, 'procedure', 'decision', 'a'])
    expect(sceneTypes({ scenes, customTypes }, 'retired')).toEqual([...BUILTIN_TYPE_NAMES])
    expect(sceneTypes({ scenes, customTypes }, GENERAL_SCENE)).toEqual([...BUILTIN_TYPE_NAMES])
    expect(sceneTypes({ scenes, customTypes }, 'missing')).toEqual([...BUILTIN_TYPE_NAMES])
  })

  it('编码、办公按集合比出厂组成，顺序不同不算改过；自定义场景永远不算', () => {
    expect(isPresetEdited('coding', { label: '编码', types: ['procedure', ...BUILTIN_TYPE_NAMES] })).toBe(false)
    expect(isPresetEdited('coding', { label: '编码', types: ['procedure', 'profile'] })).toBe(true)
    expect(isPresetEdited('scene-1', { label: '写作', types: ['profile'] })).toBe(false)
  })

  it('场景按键 set / unset：新增、修改写整项，删除写 unset，顺序不同不写', () => {
    const saved = base()
    const draft = base({
      template: 'scene-1',
      scenes: {
        coding: { label: '编码', types: ['procedure', ...BUILTIN_TYPE_NAMES] },
        'scene-1': { label: '写作', types: ['preference', 'decision'] },
      },
    })
    expect(buildOps(saved, draft)).toEqual([
      { op: 'set', path: ['template'], value: 'scene-1' },
      { op: 'set', path: ['scenes', 'scene-1'], value: { label: '写作', types: ['preference', 'decision'] } },
      { op: 'unset', path: ['scenes', 'office'] },
    ])
    expect(sceneChanges(saved.scenes, draft.scenes)).toEqual({ added: ['scene-1'], edited: [], removed: ['office'] })
  })

  it('换到类型更少的场景时列出少掉的类型；改名跟着迁过去的不算少掉', () => {
    const saved = base({ template: 'office', customTypes: { term }, scenes: { office: { label: '办公', types: [...BUILTIN_TYPE_NAMES, 'decision', 'term'] } } })
    expect(droppedTypes(saved, { ...saved, template: GENERAL_SCENE })).toEqual(['decision', 'term'])
    const renamed = { ...saved, ...renameType(saved, 'term', 'glossary', term) }
    expect(droppedTypes(saved, renamed)).toEqual(['term'])
    expect(droppedTypes(saved, renamed, { term: { action: 'retype', to: 'glossary' } })).toEqual([])
  })
})

describe('新建场景的 id', () => {
  it('scene- 加毫秒数的 36 进制，撞上已有 id 时顺延一毫秒', () => {
    const now = 1_790_000_000_000
    expect(nextSceneId([], now)).toBe(`scene-${now.toString(36)}`)
    expect(nextSceneId([`scene-${now.toString(36)}`], now)).toBe(`scene-${(now + 1).toString(36)}`)
  })
})

describe('场景草稿校验', () => {
  it('名字必填、去掉首尾空白后不和其他场景重名；至少勾一类', () => {
    expect(validateSceneDraft({ label: '  ', types: [] }, [])).toEqual({ ok: false, errors: { label: 'required', types: 'types-empty' } })
    expect(validateSceneDraft({ label: ' 编码 ', types: ['profile'] }, ['通用', '编码'])).toEqual({ ok: false, errors: { label: 'label-taken' } })
    expect(validateSceneDraft({ label: ' 写作 ', types: ['profile'] }, ['通用'])).toEqual({ ok: true, scene: { label: '写作', types: ['profile'] } })
  })
})

describe('类型改名、删除与迁移', () => {
  const counts = new Map([['term', 12], ['client', 3]])

  it('改名时场景组成一并换成新名字，列表位置不变；删除时从场景里去掉', () => {
    const pool = { customTypes: { term, client: { ...term, label: '客户名' } }, scenes: { office: { label: '办公', types: ['decision', 'term'] } }, removedPresets: [] }
    const renamed = renameType(pool, 'term', 'glossary', term)
    expect(Object.keys(renamed.customTypes)).toEqual(['glossary', 'client'])
    expect(renamed.scenes.office!.types).toEqual(['decision', 'glossary'])
    expect(removeType(pool, 'term')).toEqual({ customTypes: { client: { ...term, label: '客户名' } }, scenes: { office: { label: '办公', types: ['decision'] } }, removedPresets: [] })
  })

  it('跟着改名：条数归到新名字；改回原名时迁移去掉', () => {
    const once = renameMigrations({}, 'term', 'glossary', 'retype', counts)
    expect(once).toEqual({ term: { action: 'retype', to: 'glossary' } })
    expect(memoryCountOf('glossary', once, counts)).toBe(12)
    expect(memoryCountOf('term', once, counts)).toBe(0)
    const twice = renameMigrations(once, 'glossary', 'words', 'retype', counts)
    expect(twice).toEqual({ term: { action: 'retype', to: 'words' } })
    expect(renameMigrations(twice, 'words', 'term', 'retype', counts)).toEqual({})
  })

  it('改名后又删掉、选移到最近删除：合并成删原名', () => {
    const renamed = renameMigrations({}, 'term', 'glossary', 'retype', counts)
    expect(forgetMigrations(renamed, 'glossary', counts)).toEqual({ term: { action: 'forget' } })
    expect(renameMigrations({}, 'term', 'glossary', 'forget', counts)).toEqual({ term: { action: 'forget' } })
  })

  it('改名后又删掉、选保留记忆：改名迁移去掉，记忆留在原名下；条数读不到时按都有记忆记迁移', () => {
    const renamed = renameMigrations({}, 'term', 'glossary', 'retype', counts)
    expect(keepMigrations(renamed, 'glossary')).toEqual({})
    expect(renameMigrations({}, 'glossary', 'words', 'retype', undefined)).toEqual({ glossary: { action: 'retype', to: 'words' } })
  })

  it('迁移中的原名别的类型不能占用，自己改回原名可以', () => {
    const migrations = renameMigrations({}, 'term', 'glossary', 'retype', counts)
    expect(pendingNames(migrations)).toEqual(['term'])
    expect(pendingNames(migrations, 'glossary')).toEqual([])
  })
})

describe('类型表单校验', () => {
  const filled = { ...EMPTY_TYPE_DRAFT, name: 'glossary', label: '术语', description: 'd', whenToSave: 'w' }

  it('中文名不和类型池里其他类型重复（去掉首尾空白）', () => {
    const result = validateTypeDraft({ ...filled, label: ' 决定 ' }, { names: [], labels: ['决定'] })
    expect(result).toEqual({ ok: false, errors: { label: 'label-taken' } })
  })

  it('英文名不和预设、其他自建类型重名，不占迁移中的原名；退役类型名可以用', () => {
    expect(validateTypeDraft({ ...filled, name: 'decision' }, { names: ['procedure', 'decision'], labels: [] })).toEqual({ ok: false, errors: { name: 'name-taken' } })
    expect(validateTypeDraft({ ...filled, name: 'term' }, { names: [], labels: [], pending: ['term'] })).toEqual({ ok: false, errors: { name: 'name-pending' } })
    expect(validateTypeDraft({ ...filled, name: 'commitment' }, { names: ['procedure', 'decision'], labels: [] })).toMatchObject({ ok: true, name: 'commitment' })
  })

  it('「怎么用」选填：空着不写进类型，填了去掉首尾空白写进去', () => {
    expect(EMPTY_TYPE_DRAFT.howToUse).toBe('')
    const blank = validateTypeDraft({ ...filled, howToUse: '  ' }, { names: [], labels: [] })
    expect(blank.ok && blank.type).toEqual({ label: '术语', description: 'd', whenToSave: 'w', recall: 'search', decayDays: null, governancePriority: 'medium' })
    const used = validateTypeDraft({ ...filled, howToUse: ' 遇到这个词时按记下的含义理解 ' }, { names: [], labels: [] })
    expect(used.ok && used.type.howToUse).toBe('遇到这个词时按记下的含义理解')
  })
})

describe('确认周期', () => {
  it('没改过时各类型的确认周期取出厂值；fieldsOf 只认通用类型名和数字', () => {
    const fields = fieldsOf({})
    expect(fields.builtinDecayDays).toEqual({})
    expect(Object.fromEntries(['profile', 'knowledge', 'project', 'procedure', 'decision'].map(name => [name, decayDaysOf(fields, name)])))
      .toEqual({ profile: null, knowledge: 90, project: 30, procedure: null, decision: 30 })
    expect(fieldsOf({ builtinDecayDays: { project: 14, decision: 3, ghost: 3, knowledge: 'x' } }).builtinDecayDays).toEqual({ project: 14 })
  })

  it('fieldsOf 和类型表认同一批周期：不是 1 到上限的整数的忽略；写的就是出厂周期的算没改过', () => {
    const fields = fieldsOf({ builtinDecayDays: { project: 0, knowledge: 1.5, procedure: 5, reference: DECAY_DAYS_MAX + 1, preference: -5, profile: 30 } })
    expect(fields.builtinDecayDays).toEqual({ profile: 30 })
    expect(fieldsOf({ builtinDecayDays: { project: 30, knowledge: 90, profile: DECAY_DAYS_MAX } }).builtinDecayDays).toEqual({ profile: DECAY_DAYS_MAX })
    const odd = fieldsOf({ builtinDecayDays: { project: 30, knowledge: 0, reference: 1.5 } })
    expect(buildOps(odd, odd)).toEqual([])
  })

  it('配置里手写了出厂周期：改成别的再改回来，不产生改动', () => {
    const saved = fieldsOf({ builtinDecayDays: { project: 30 } })
    const changed = { ...saved, ...withDecayDays(saved, 'project', 14) }
    const back = { ...changed, ...withDecayDays(changed, 'project', 30) }
    expect(buildOps(saved, back)).toEqual([])
  })

  it('只返回改到的那一项：通用类型只给 builtinDecayDays，预设和我加的只给 customTypes', () => {
    const saved = base({ customTypes: { term } })
    expect(Object.keys(withDecayDays(saved, 'project', 14))).toEqual(['builtinDecayDays'])
    expect(Object.keys(withDecayDays(saved, 'project', null))).toEqual(['builtinDecayDays'])
    expect(Object.keys(withDecayDays(saved, 'decision', 60))).toEqual(['customTypes'])
    expect(Object.keys(withDecayDays(saved, 'term', 20))).toEqual(['customTypes'])
    expect(withDecayDays(saved, 'ghost', 20)).toEqual({})
  })

  it('改成不用定期确认：通用类型是回到出厂周期，我加的类型写 null', () => {
    const saved = base({ builtinDecayDays: { profile: 30, project: 14 }, customTypes: { term: { ...term, decayDays: 10 } } })
    expect(withDecayDays(saved, 'profile', null).builtinDecayDays).toEqual({ project: 14 })
    expect(withDecayDays(saved, 'project', null).builtinDecayDays).toEqual({ profile: 30 })
    expect(withDecayDays(saved, 'term', null).customTypes).toEqual({ term: { ...term, decayDays: null } })
  })

  it('改通用类型：写进 builtinDecayDays、按键 set；改回出厂值或恢复默认就去掉这一项（unset）', () => {
    const saved = base()
    const draft = { ...saved, ...withDecayDays(saved, 'project', 14) }
    expect(draft.builtinDecayDays).toEqual({ project: 14 })
    expect(draft.customTypes).toEqual({})
    expect(decayDaysOf(draft, 'project')).toBe(14)
    expect(buildOps(saved, draft)).toEqual([{ op: 'set', path: ['builtinDecayDays', 'project'], value: 14 }])

    const stored = base({ builtinDecayDays: { project: 14, knowledge: 5 } })
    const reset = { ...stored, ...withDecayDays(stored, 'project', 30) }
    expect(reset.builtinDecayDays).toEqual({ knowledge: 5 })
    expect(buildOps(stored, reset)).toEqual([{ op: 'unset', path: ['builtinDecayDays', 'project'] }])
  })

  it('改预设：存成 customTypes 里的同名一项（算改过）；改回出厂值就去掉，还有别的改动时只恢复周期', () => {
    const saved = base()
    const draft = { ...saved, ...withDecayDays(saved, 'decision', 60) }
    expect(draft.customTypes).toEqual({ decision: { ...TYPE_DEFINITIONS.decision, decayDays: 60 } })
    expect(draft.builtinDecayDays).toEqual({})
    expect(isPresetTypeEdited('decision', draft.customTypes)).toBe(true)
    expect(withDecayDays(draft, 'decision', 30).customTypes).toEqual({})

    const relabeled = base({ customTypes: { decision: { ...TYPE_DEFINITIONS.decision, label: '约定', decayDays: 60 } } })
    expect(withDecayDays(relabeled, 'decision', 30).customTypes).toEqual({ decision: { ...TYPE_DEFINITIONS.decision, label: '约定' } })
  })

  it('改我加的类型：改它定义里的 decayDays', () => {
    const saved = base({ customTypes: { term: { ...term, decayDays: 10 } } })
    expect(decayDaysOf(saved, 'term')).toBe(10)
    const draft = { ...saved, ...withDecayDays(saved, 'term', 20) }
    expect(draft.customTypes).toEqual({ term: { ...term, decayDays: 20 } })
    expect(buildOps(saved, draft)).toEqual([{ op: 'set', path: ['customTypes', 'term'], value: { ...term, decayDays: 20 } }])
  })

  it(`天数只收 1 到 ${DECAY_DAYS_MAX} 的整数；类型表单里的确认周期同一个范围，可以留空`, () => {
    expect(['1', ' 30 ', String(DECAY_DAYS_MAX)].map(parseDecayDays)).toEqual([1, 30, DECAY_DAYS_MAX])
    expect(['', '0', '-3', '1.5', '30天', String(DECAY_DAYS_MAX + 1)].map(parseDecayDays)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined])
    const filled = { ...EMPTY_TYPE_DRAFT, name: 'glossary', label: '术语', description: 'd', whenToSave: 'w' }
    expect(validateTypeDraft({ ...filled, decayDays: String(DECAY_DAYS_MAX + 1) }, { names: [], labels: [] })).toEqual({ ok: false, errors: { decayDays: 'decay-invalid' } })
    expect(validateTypeDraft({ ...filled, decayDays: String(DECAY_DAYS_MAX) }, { names: [], labels: [] })).toMatchObject({ ok: true, type: { decayDays: DECAY_DAYS_MAX } })
  })

  it('输入框原文：能留空的类型留空是不用定期确认，不能留空的留空和填错一样不收', () => {
    expect([parsePeriodText(' ', true), parsePeriodText('', false)]).toEqual([null, undefined])
    expect([parsePeriodText('30', true), parsePeriodText('30', false), parsePeriodText('0', true)]).toEqual([30, 30, undefined])
  })
})

describe('通用类型的编辑', () => {
  it('读配置只取通用类型名下的五个字段：中文名、确认周期等手写的键和不认识的类型名都不取；写的就是出厂值的算没改过', () => {
    const fields = fieldsOf({ builtinTypeOverrides: {
      profile: { description: '我的画像', label: '画像', decayDays: 3, name: 'x' },
      project: { recall: 'core', howToUse: '', governancePriority: TYPE_DEFINITIONS.project.governancePriority },
      decision: { description: 'd' }, ghost: { description: 'd' },
    } })
    expect(fields.builtinTypeOverrides).toEqual({ profile: { description: '我的画像' }, project: { recall: 'core', howToUse: '' } })
    expect(fieldsOf({}).builtinTypeOverrides).toEqual({})
    expect(builtinTypeOf(fields, 'profile')).toEqual({ ...TYPE_DEFINITIONS.profile, description: '我的画像' })
    expect(builtinTypeOf(fields, 'project')).toEqual({ ...TYPE_DEFINITIONS.project, recall: 'core', howToUse: '' })
  })

  it('存法：和出厂相同的字段不写；清空「带入后怎么用」写出空串；按键 set，字段全恢复后 unset', () => {
    const saved = base()
    const edited = { ...saved, ...withBuiltinType(saved, 'project', { ...TYPE_DEFINITIONS.project, description: '新说明', howToUse: '', recall: 'core' }) }
    expect(edited.builtinTypeOverrides).toEqual({ project: { description: '新说明', howToUse: '', recall: 'core' } })
    expect(edited.builtinDecayDays).toEqual({})
    expect(buildOps(saved, edited)).toEqual([
      { op: 'set', path: ['builtinTypeOverrides', 'project'], value: { description: '新说明', howToUse: '', recall: 'core' } },
    ])

    const stored = base({ builtinTypeOverrides: { project: { recall: 'core' }, profile: { description: 'x' } }, builtinDecayDays: { project: 14 } })
    const reset = { ...stored, ...withBuiltinType(stored, 'project', TYPE_DEFINITIONS.project) }
    expect(reset.builtinTypeOverrides).toEqual({ profile: { description: 'x' } })
    expect(reset.builtinDecayDays).toEqual({})
    expect(buildOps(stored, reset)).toEqual([
      { op: 'unset', path: ['builtinDecayDays', 'project'] },
      { op: 'unset', path: ['builtinTypeOverrides', 'project'] },
    ])
  })

  it('周期照旧写进 builtinDecayDays，五个字段没变时不碰 builtinTypeOverrides', () => {
    const saved = base()
    const draft = { ...saved, ...withBuiltinType(saved, 'knowledge', { ...TYPE_DEFINITIONS.knowledge, decayDays: 30 }) }
    expect(buildOps(saved, draft)).toEqual([{ op: 'set', path: ['builtinDecayDays', 'knowledge'], value: 30 }])
  })

  it('「已改」按和出厂比：五个字段或确认周期有一项不同才算；配置里写的就是出厂值不算', () => {
    expect(isBuiltinTypeEdited(base(), 'project')).toBe(false)
    expect(isBuiltinTypeEdited(base({ builtinTypeOverrides: { project: { howToUse: '' } } }), 'project')).toBe(true)
    expect(isBuiltinTypeEdited(base({ builtinDecayDays: { project: 14 } }), 'project')).toBe(true)
    expect(isBuiltinTypeEdited(base({ builtinTypeOverrides: { profile: { recall: 'passive' } } }), 'project')).toBe(false)
    expect(isBuiltinTypeEdited(fieldsOf({ builtinTypeOverrides: { project: { recall: TYPE_DEFINITIONS.project.recall } } }), 'project')).toBe(false)
    // 绕开读取时的剥离、直接构造：覆盖或周期写的是出厂值，也不算改过
    expect(isBuiltinTypeEdited(base({ builtinTypeOverrides: { project: { recall: TYPE_DEFINITIONS.project.recall } } }), 'project')).toBe(false)
    expect(isBuiltinTypeEdited(base({ builtinDecayDays: { project: TYPE_DEFINITIONS.project.decayDays! } }), 'project')).toBe(false)
  })

  it('表单校验另走一条：说明、什么时候记去掉空白后必填；出厂有周期的不能留空，其余能留空；中文名、英文名不查', () => {
    const draft = draftOf('project', TYPE_DEFINITIONS.project)
    expect(validateBuiltinTypeDraft('project', draft)).toEqual({ ok: true, type: TYPE_DEFINITIONS.project })
    expect(validateBuiltinTypeDraft('project', { ...draft, description: '  ', whenToSave: '', decayDays: '' }))
      .toEqual({ ok: false, errors: { description: 'required', whenToSave: 'required', decayDays: 'decay-invalid' } })
    expect(validateBuiltinTypeDraft('profile', { ...draftOf('profile', TYPE_DEFINITIONS.profile), decayDays: '' }))
      .toEqual({ ok: true, type: TYPE_DEFINITIONS.profile })
    expect(validateBuiltinTypeDraft('profile', { ...draftOf('profile', TYPE_DEFINITIONS.profile), decayDays: '0' }))
      .toEqual({ ok: false, errors: { decayDays: 'decay-invalid' } })
  })

  it('五个文字字段存之前去掉首尾空白：清空用法时残留的空白存成空串，末尾多的空白不算改过', () => {
    const draft = draftOf('project', TYPE_DEFINITIONS.project)
    const result = validateBuiltinTypeDraft('project', { ...draft, description: `${draft.description}\n `, howToUse: ' \n' })
    expect(result).toEqual({ ok: true, type: { ...TYPE_DEFINITIONS.project, howToUse: '' } })
    const saved = base()
    if (result.ok) expect(withBuiltinType(saved, 'project', result.type).builtinTypeOverrides).toEqual({ project: { howToUse: '' } })
  })

  it('确认框那一行逐类只写一种：回到出厂写恢复默认；否则五个字段变了写改了；否则只写周期的前后', () => {
    const saved = base({ builtinTypeOverrides: { profile: { description: 'x' } }, builtinDecayDays: { profile: 30 } })
    const draft = base({ builtinTypeOverrides: { preference: { recall: 'search' } }, builtinDecayDays: { knowledge: 30, preference: 10 } })
    expect(builtinTypeChanges(saved, draft)).toEqual([
      { name: 'profile', kind: 'reset' },
      { name: 'preference', kind: 'edited' },
      { name: 'knowledge', kind: 'period', from: 90, to: 30 },
    ])
    expect(builtinTypeChanges(saved, saved)).toEqual([])
  })
})

describe('预设类型：改、删、恢复', () => {
  const edited: CustomType = { ...TYPE_DEFINITIONS.procedure, label: '我的流程' }

  it('removedPresetTypes 只认预设名、去重；删掉的预设不进类型池，场景里列了也不生效', () => {
    const fields = fieldsOf({ removedPresetTypes: ['decision', 'profile', 'decision', 'ghost'] })
    expect(fields.removedPresets).toEqual(['decision'])
    expect(fieldsOf({}).removedPresets).toEqual([])
    expect(typePool({ decision: term, term }, ['decision'])).toEqual([...BUILTIN_TYPE_NAMES, 'procedure', 'term'])
    const scenes = { office: PRESET_SCENES.office }
    expect(sceneTypes({ scenes, customTypes: {}, removedPresets: ['decision'] }, 'office')).toEqual([...BUILTIN_TYPE_NAMES])
  })

  it('同名 customTypes 和出厂定义不同才算改过', () => {
    expect(isPresetTypeEdited('procedure', {})).toBe(false)
    expect(isPresetTypeEdited('procedure', { procedure: { ...TYPE_DEFINITIONS.procedure } })).toBe(false)
    expect(isPresetTypeEdited('procedure', { procedure: edited })).toBe(true)
    const { howToUse: _cleared, ...withoutUsage } = TYPE_DEFINITIONS.procedure
    expect(isPresetTypeEdited('procedure', { procedure: withoutUsage })).toBe(true)
    expect(isPresetTypeEdited('term', { term })).toBe(false)
  })

  it('删预设：从场景里去掉、改动丢掉、名字记进 removedPresets；写配置是整段 set', () => {
    const saved = base({ customTypes: { procedure: edited } })
    const removed = { ...saved, ...removeType(saved, 'procedure') }
    expect(removed.removedPresets).toEqual(['procedure'])
    expect(removed.customTypes).toEqual({})
    expect(removed.scenes.coding!.types).not.toContain('procedure')
    expect(buildOps(saved, removed)).toEqual(expect.arrayContaining([
      { op: 'unset', path: ['customTypes', 'procedure'] },
      { op: 'set', path: ['removedPresetTypes'], value: ['procedure'] },
    ]))
    // 删自建类型不碰 removedPresets
    expect(removeType(base({ customTypes: { term } }), 'term').removedPresets).toEqual([])
  })

  it('恢复预设：从 removedPresets 去掉，删除时选的移到最近删除一并撤销，场景不自动勾回', () => {
    const saved = base({ removedPresets: ['decision', 'procedure'] })
    const { pool, migrations } = restorePresetType(saved, { decision: { action: 'forget' }, term: { action: 'forget' } }, 'decision')
    expect(pool.removedPresets).toEqual(['procedure'])
    expect(migrations).toEqual({ term: { action: 'forget' } })
    // 配置文件里只写了 removedPresetTypes、场景走默认值时，办公还列着 decision：恢复后不能因此自动勾回
    expect(pool.scenes.office!.types).toEqual([...BUILTIN_TYPE_NAMES])
    expect(pool.scenes.coding).toBe(saved.scenes.coding)
  })

  it('恢复预设：配置里残留的同名定义一并去掉，回到出厂定义', () => {
    const saved = base({ removedPresets: ['procedure'], customTypes: { procedure: { ...TYPE_DEFINITIONS.procedure, label: '旧流程' }, term } })
    const { pool } = restorePresetType(saved, {}, 'procedure')
    expect(pool.customTypes).toEqual({ term })
    expect(buildOps(saved, { ...saved, ...pool })).toEqual(expect.arrayContaining([{ op: 'unset', path: ['customTypes', 'procedure'] }]))
  })

  it('配置文件里手写删掉预设、场景还列着它：编码、办公不算改过', () => {
    const fields = fieldsOf({ removedPresetTypes: ['procedure'] })
    expect(isPresetEdited('coding', fields.scenes.coding!, fields.removedPresets)).toBe(false)
    expect(isPresetEdited('coding', { label: '编码', types: ['procedure', 'profile'] }, ['procedure'])).toBe(true)
  })

  it('编码、办公的出厂组成先去掉已删的预设再比、再恢复默认', () => {
    expect(presetSceneTypes('coding', ['procedure'])).toEqual([...BUILTIN_TYPE_NAMES])
    expect(isPresetEdited('coding', { label: '编码', types: [...BUILTIN_TYPE_NAMES] }, ['procedure'])).toBe(false)
    expect(isPresetEdited('coding', { label: '编码', types: [...BUILTIN_TYPE_NAMES] }, [])).toBe(true)
  })

  it('保存确认的汇总：预设单独一组（改过、恢复默认、删除、恢复），我加的不含预设', () => {
    const saved = base({ customTypes: { procedure: edited, term }, removedPresets: ['decision'] })
    const draft = base({ customTypes: { term, glossary: term }, removedPresets: [] })
    expect(presetTypeChanges(saved, draft)).toEqual({ edited: [], reset: ['procedure'], removed: [], restored: ['decision'] })
    expect(presetTypeChanges(base(), { ...base(), customTypes: { decision: { ...TYPE_DEFINITIONS.decision, decayDays: 60 } } }))
      .toEqual({ edited: ['decision'], reset: [], removed: [], restored: [] })
    const deleted = { ...saved, ...removeType(saved, 'procedure') }
    expect(presetTypeChanges(saved, deleted)).toEqual({ edited: [], reset: [], removed: ['procedure'], restored: [] })
    expect(customTypeChanges(saved.customTypes, draft.customTypes)).toEqual({ added: ['术语'], edited: [], removed: [] })
  })

  it('新建类型用了已删的预设名：单独提示（不是重名）', () => {
    const draft = { ...EMPTY_TYPE_DRAFT, name: 'decision', label: '决策', description: 'd', whenToSave: 'w' }
    const result = validateTypeDraft(draft, { names: ['procedure', 'decision'], labels: [], removedPresets: ['decision'] })
    expect(result).toMatchObject({ ok: false, errors: { name: 'name-removed-preset' } })
  })
})

describe('toPluginConfig：配置段 → 界面用到的几项', () => {
  it('设置里超限处理、提升去处的每个取值都能转成插件配置', () => {
    for (const overflow of OVERFLOW_MODES) {
      for (const target of PROMOTE_TARGETS) {
        const section = { ...DEFAULT_SECTION, snapshotOverflow: overflow, governance: { ...DEFAULT_SECTION.governance, globalPromoteTarget: target } }
        expect(toPluginConfig(section)).toMatchObject({ snapshotOverflow: overflow, globalPromoteTarget: target })
      }
    }
  })

  it('结构不对、取值不认识时不认整份', () => {
    expect(toPluginConfig({ snapshotTokenBudget: '4000' })).toBeUndefined()
    expect(toPluginConfig({ ...DEFAULT_SECTION, snapshotOverflow: 'cut' })).toBeUndefined()
    expect(toPluginConfig({ ...DEFAULT_SECTION, governance: { ...DEFAULT_SECTION.governance, globalPromoteTarget: 'readme' } })).toBeUndefined()
  })

  it('主题色取不到或不认识时按艾拉主题色，不连累其余几项', () => {
    const base = { snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governance: { enabled: true, globalPromoteTarget: 'plugin-global' } }
    expect(toPluginConfig(base)?.accent).toBe('ella')
    expect(toPluginConfig({ ...base, accent: 'neon' })?.accent).toBe('ella')
  })

  it('customTypes 只取显示名；没名字或结构不对的条目按没改名处理，不连累其余几项', () => {
    const base = { snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governance: { enabled: true, globalPromoteTarget: 'plugin-global' } }
    const customTypes = { procedure: { label: '发版手册', description: 'd' }, term: { label: '' }, broken: null, odd: { label: 3 } }
    expect(toPluginConfig({ ...base, customTypes })?.customTypes).toEqual({ procedure: { label: '发版手册' } })
    expect(toPluginConfig({ ...base, customTypes: 'x' })?.customTypes).toEqual({})
    expect(toPluginConfig(base)?.customTypes).toEqual({})
  })
})

describe('类型表单里的说明跟着注入的样子写', () => {
  it('治理优先级：讲语义体检先查哪类、索引读不出时按它排，不再说带入时排在前面；中英文一致', async () => {
    const { settingsZh, settingsEn } = await import('../../../locales/settings.ts')
    expect(settingsZh['settings.type.priorityHint']).toMatch(/语义体检.*先查.*主题索引读不出/)
    expect(settingsZh['settings.type.priorityHint']).not.toContain('带入时排在前面')
    expect(settingsEn['settings.type.priorityHint']).toMatch(/semantic checkup.*first.*topic index cannot be read/)
    expect(settingsEn['settings.type.priorityHint']).not.toMatch(/brought in first/)
  })

  it('确认周期：成员行不逐条标陈旧，说明不写「带入时」', async () => {
    const { settingsZh } = await import('../../../locales/settings.ts')
    expect(settingsZh['settings.type.decayDaysHint']).not.toContain('带入时')
    expect(settingsZh['settings.type.decayDaysHintRequired']).not.toContain('带入时')
  })
})

describe('检索和体检的新设置项', () => {
  it('旧配置文件没有 search 段：按缺省值显示（两者都查、附带原话开）', () => {
    expect(fieldsOf(DEFAULT_SECTION)).toMatchObject({ searchSource: 'both', memoryQuotes: true })
    expect(fieldsOf({ search: 'bad', governance: null })).toMatchObject({ searchSource: 'both', memoryQuotes: true })
  })

  it('读配置里写的值；不认识的取值按缺省；旧配置留着的 queryExpansion 不读进草稿', () => {
    const old = fieldsOf({ search: { source: 'memory', memoryQuotes: false, queryExpansion: false } })
    expect(old).toMatchObject({ searchSource: 'memory', memoryQuotes: false })
    expect(old).not.toHaveProperty('queryExpansion')
    expect(fieldsOf({ search: { source: 'web', memoryQuotes: 'yes' } }))
      .toMatchObject({ searchSource: 'both', memoryQuotes: true })
  })

  it('改了写各自的路径，没改的不写', () => {
    const saved = base()
    expect(buildOps(saved, { ...saved, searchSource: 'memory', memoryQuotes: false })).toEqual([
      { op: 'set', path: ['search', 'source'], value: 'memory' },
      { op: 'set', path: ['search', 'memoryQuotes'], value: false },
    ])
    expect(buildOps(saved, base())).toEqual([])
  })

  it('检索工具输出：缺省关，读配置里写的值，坏值按关，改了写 search.dialogueToolResults', () => {
    expect(fieldsOf(DEFAULT_SECTION).searchToolOutput).toBe(false)
    expect(fieldsOf({ search: { dialogueToolResults: true } }).searchToolOutput).toBe(true)
    expect(fieldsOf({ search: { dialogueToolResults: 'yes' } }).searchToolOutput).toBe(false)
    const saved = base()
    expect(buildOps(saved, { ...saved, searchToolOutput: true })).toEqual([{ op: 'set', path: ['search', 'dialogueToolResults'], value: true }])
  })

  it('对话记录库用不用得上：检索来源含原话、或检索结果附带原话开着', () => {
    expect(isDialogueInUse(base({ searchSource: 'memory', memoryQuotes: false }))).toBe(false)
    expect(isDialogueInUse(base({ searchSource: 'memory', memoryQuotes: true }))).toBe(true)
    expect(isDialogueInUse(base({ searchSource: 'dialogue', memoryQuotes: false }))).toBe(true)
  })
})

describe('存储里的保留设置', () => {
  it('自动清理历史版本：缺省关；配置里写了照读；写的不是布尔按关；作废的 history.retention 不影响开关', () => {
    expect(fieldsOf(DEFAULT_SECTION).historyCleanup).toBe(false)
    expect(fieldsOf({ history: { cleanupOldVersions: true } }).historyCleanup).toBe(true)
    expect(fieldsOf({ history: { cleanupOldVersions: 'yes' } }).historyCleanup).toBe(false)
    expect(fieldsOf({ history: { retention: 'thinned' } }).historyCleanup).toBe(false)
    expect(fieldsOf({ history: 'bad' }).historyCleanup).toBe(false)
  })

  it('打开开关写 history.cleanupOldVersions，别的 history 键不动；没改不写', () => {
    const saved = base()
    expect(buildOps(saved, { ...saved, historyCleanup: true })).toEqual([{ op: 'set', path: ['history', 'cleanupOldVersions'], value: true }])
    expect(buildOps(saved, { ...saved })).toEqual([])
  })

  it('保留规则的数值只读：保留天数、历史版本的保留期按配置读，取不到按缺省；保留期不能用时为 undefined（服务端这次不清理）', () => {
    expect(retentionRulesOf(DEFAULT_SECTION)).toEqual({ days: 14, historyDays: 14 })
    expect(retentionRulesOf({ retention: { days: 30 }, history: { keepAllDays: 3 } })).toEqual({ days: 30, historyDays: 3 })
    expect(retentionRulesOf({ retention: { days: 0 }, history: { keepAllDays: -1 } })).toEqual({ days: 14, historyDays: undefined })
  })
})

describe('重要记忆的类型：没存过时按当前场景和库里有没有取缺省', () => {
  const focusOps = (ops: ReturnType<typeof buildOps>) => ops!.filter(op => op.path.join('.') === 'brewingDreams.focusTypes')
  /** 库里一条记忆都没有（条数已读到）。 */
  const EMPTY = new Map<string, number>()

  it('用户层里存过空列表算用户的设置，不按缺省补', () => {
    const layer = { template: 'office', brewingDreams: { focusTypes: [] } }
    const fields = fieldsOf(layer, layer)
    expect(fields.dreamsFocusTypes).toEqual([])
    expect(focusTypesIn(fields, new Map([['decision', 3]]))).toEqual([])
  })

  it('没存过时只在草稿里换了场景：显示跟着新场景的缺省走，保存不写这一项', () => {
    const saved = fieldsOf({ ...DEFAULT_SECTION, template: 'coding' })
    expect(focusTypesIn(saved, EMPTY)).toEqual(['preference', 'profile'])
    const draft = { ...saved, template: 'office' }
    expect(focusTypesIn(draft, EMPTY)).toEqual(['preference', 'profile', 'decision'])
    expect(focusOps(buildOps(saved, draft, EMPTY))).toEqual([])
  })

  it('没存过时勾掉又勾回、和草稿场景的缺省相同：不写；和缺省不同才整段写', () => {
    const saved = fieldsOf({ ...DEFAULT_SECTION, template: 'coding' })
    expect(focusOps(buildOps(saved, { ...saved, dreamsFocusTypes: ['profile', 'preference'] }, EMPTY))).toEqual([])
    expect(focusOps(buildOps(saved, { ...saved, dreamsFocusTypes: ['profile'] }, EMPTY)))
      .toEqual([{ op: 'set', path: ['brewingDreams', 'focusTypes'], value: ['profile'] }])
  })

  it('没存过、当前场景没有决定、库里有决定类记忆：缺省照常含决定，勾掉用户画像写偏好和决定', () => {
    const saved = fieldsOf({ ...DEFAULT_SECTION, template: 'coding' })
    const counts = new Map([['decision', 1]])
    expect(focusTypesIn(saved, counts)).toEqual(['preference', 'profile', 'decision'])
    const draft = { ...saved, dreamsFocusTypes: toggleFocusType(saved, saved, 'profile', counts) }
    expect(focusOps(buildOps(saved, draft, counts))).toEqual([{ op: 'set', path: ['brewingDreams', 'focusTypes'], value: ['preference', 'decision'] }])
  })

  it('没存过、当前场景没有决定、库里没有决定类记忆：缺省不含决定，勾掉用户画像只写偏好', () => {
    const saved = fieldsOf({ ...DEFAULT_SECTION, template: 'coding' })
    const counts = new Map([['preference', 2], ['knowledge', 1]])
    expect(focusTypesIn(saved, counts)).toEqual(['preference', 'profile'])
    const draft = { ...saved, dreamsFocusTypes: toggleFocusType(saved, saved, 'profile', counts) }
    expect(focusOps(buildOps(saved, draft, counts))).toEqual([{ op: 'set', path: ['brewingDreams', 'focusTypes'], value: ['preference'] }])
  })

  it('条数还没读到：缺省照常含决定，勾掉用户画像写偏好和决定', () => {
    const saved = fieldsOf({ ...DEFAULT_SECTION, template: 'coding' })
    expect(focusTypesIn(saved, undefined)).toEqual(['preference', 'profile', 'decision'])
    const draft = { ...saved, dreamsFocusTypes: toggleFocusType(saved, saved, 'profile', undefined) }
    expect(focusOps(buildOps(saved, draft))).toEqual([{ op: 'set', path: ['brewingDreams', 'focusTypes'], value: ['preference', 'decision'] }])
  })

  it('存过的列表原样用，库里有没有都不影响', () => {
    const layer = { template: 'coding', brewingDreams: { focusTypes: ['preference', 'profile'] } }
    const fields = fieldsOf(layer, layer)
    expect(focusTypesIn(fields, new Map([['decision', 1]]))).toEqual(['preference', 'profile'])
    expect(focusTypesIn(fields, undefined)).toEqual(['preference', 'profile'])
  })
})

describe('检索输出上限、梦境四个门槛：读值同服务端', () => {
  const search = (raw: unknown) => fieldsOf({ search: { outputCharBudget: raw } }).searchOutputBudget
  const dreams = (raw: unknown) => fieldsOf({ brewingDreams: { minIntervalDays: raw, minChanges: raw, minNewMessages: raw, idleMinutes: raw } })

  it('检索输出上限没写、不是有限数时按 7,500；有限数向下取整、低于 3,000 按 3,000，高于 7,500 照用', () => {
    expect(fieldsOf({}).searchOutputBudget).toBe(7500)
    for (const raw of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 'abc', '5000']) expect(search(raw)).toBe(7500)
    expect(search(2999.9)).toBe(3000)
    expect(search(2000)).toBe(3000)
    expect(search(0)).toBe(3000)
    expect(search(-5)).toBe(3000)
    expect(search(3500.7)).toBe(3500)
    expect(search(8000.9)).toBe(8000)
    expect(search(12_000)).toBe(12_000)
  })

  it('四个门槛没写、不是有限正数时按缺省 7 天、30 条、50 条、30 分钟；范围外的正数、小数照用', () => {
    const defaults = { dreamsIntervalDays: 7, dreamsMinChanges: 30, dreamsMinMessages: 50, dreamsIdleMinutes: 30 }
    expect(fieldsOf({})).toMatchObject(defaults)
    for (const raw of [0, -1, null, Number.NaN, Number.POSITIVE_INFINITY, '7']) expect(dreams(raw)).toMatchObject(defaults)
    expect(dreams(0.5)).toMatchObject({ dreamsIntervalDays: 0.5, dreamsMinChanges: 0.5, dreamsMinMessages: 0.5, dreamsIdleMinutes: 0.5 })
    expect(dreams(1000)).toMatchObject({ dreamsIntervalDays: 1000, dreamsMinChanges: 1000, dreamsMinMessages: 1000, dreamsIdleMinutes: 1000 })
  })
})

describe('六个步进项的步进', () => {
  const { searchOutputBudget: search, dreamsIntervalDays: days, dreamsMinChanges: changes, dreamsMinMessages: messages, dreamsIdleMinutes: idle, scanTokenCap: cap } = STEP_RANGES

  it('范围、一步：检索 3,000–20,000 一步 500；间隔 1–30 天一步 1；变化 10–200、新消息 10–500 一步 10；空闲 5–120 分钟一步 5；体检上限 10 万–100 万一步 5 万', () => {
    expect(STEP_RANGES).toEqual({
      searchOutputBudget: { min: 3000, max: 20_000, step: 500 },
      dreamsIntervalDays: { min: 1, max: 30, step: 1 },
      dreamsMinChanges: { min: 10, max: 200, step: 10 },
      dreamsMinMessages: { min: 10, max: 500, step: 10 },
      dreamsIdleMinutes: { min: 5, max: 120, step: 5 },
      scanTokenCap: { min: 100_000, max: 1_000_000, step: 50_000 },
    })
  })

  it('整格上的值一次走一格，两端停住', () => {
    expect([stepInRange(7, 1, days), stepInRange(7, -1, days), stepInRange(1, -1, days), stepInRange(30, 1, days)]).toEqual([8, 6, 1, 30])
    expect([stepInRange(30, 1, changes), stepInRange(30, -1, changes), stepInRange(10, -1, changes), stepInRange(200, 1, changes)]).toEqual([40, 20, 10, 200])
    expect([stepInRange(50, 1, messages), stepInRange(500, 1, messages)]).toEqual([60, 500])
    expect([stepInRange(30, 1, idle), stepInRange(30, -1, idle), stepInRange(5, -1, idle), stepInRange(120, 1, idle)]).toEqual([35, 25, 5, 120])
    expect([stepInRange(7500, -1, search), stepInRange(7000, 1, search), stepInRange(3000, -1, search), stepInRange(20_000, 1, search)]).toEqual([7000, 7500, 3000, 20_000])
    expect([stepInRange(200_000, 1, cap), stepInRange(200_000, -1, cap), stepInRange(100_000, -1, cap), stepInRange(1_000_000, 1, cap)]).toEqual([250_000, 150_000, 100_000, 1_000_000])
  })

  it('不在整格上的值先落到相邻整格：0.5 天加是 1 天，29.5 天加是 30、减是 29，25 条加是 30、减是 20', () => {
    expect(stepInRange(0.5, 1, days)).toBe(1)
    expect([stepInRange(29.5, 1, days), stepInRange(29.5, -1, days)]).toEqual([30, 29])
    expect([stepInRange(25, 1, changes), stepInRange(25, -1, changes)]).toEqual([30, 20])
    expect([stepInRange(33, 1, idle), stepInRange(33, -1, idle)]).toEqual([35, 30])
    expect([stepInRange(7782, 1, search), stepInRange(7782, -1, search)]).toEqual([8000, 7500])
  })

  it('范围外的值一次回到最近的一端：45 天加减都是 30，检索 30,000 减是 20,000，0.5 天减是 1 天', () => {
    expect([stepInRange(45, 1, days), stepInRange(45, -1, days)]).toEqual([30, 30])
    expect(stepInRange(30_000, -1, search)).toBe(20_000)
    expect(stepInRange(0.5, -1, days)).toBe(1)
    expect(stepInRange(1000, -1, messages)).toBe(500)
  })

  it('每周用量上限的步进不变：不在整档上落到相邻整档，范围外回到最近一端', () => {
    expect([stepDreamsCap(2_300_000, 1), stepDreamsCap(2_300_000, -1), stepDreamsCap(0, 1), stepDreamsCap(12_000_000, -1), stepDreamsCap(12_000_000, 1)])
      .toEqual([2_500_000, 2_000_000, 2_000_000, 10_000_000, 10_000_000])
  })
})

describe('「已改」：实际生效的值和默认值不同才算', () => {
  const ALL = ['searchOutputBudget', 'dreamsIntervalDays', 'dreamsMinChanges', 'dreamsMinMessages', 'dreamsIdleMinutes'] as const

  it('都是默认值时一项都不算', () => {
    expect(editedFields(fieldsOf({}), ALL)).toEqual([])
  })

  it('和默认值不同的才算，按给的顺序列出', () => {
    expect(editedFields(base({ dreamsIdleMinutes: 60, dreamsMinChanges: 20 }), ALL)).toEqual(['dreamsMinChanges', 'dreamsIdleMinutes'])
    expect(editedFields(base({ dreamsIdleMinutes: 60, dreamsMinChanges: 20 }), ['dreamsIntervalDays', 'dreamsMinMessages'])).toEqual([])
  })

  it('配置里存成默认值、写了坏值都不算', () => {
    expect(editedFields(fieldsOf({ brewingDreams: { idleMinutes: 30, minIntervalDays: 0, minChanges: -5, minNewMessages: null } }), ALL)).toEqual([])
  })

  it('检索那项按读出的值比：配置写 2,000（读出 3,000）算，写 7,500.9（读出 7,500）不算', () => {
    expect(editedFields(fieldsOf({ search: { outputCharBudget: 2000 } }), ALL)).toEqual(['searchOutputBudget'])
    expect(editedFields(fieldsOf({ search: { outputCharBudget: 7500.9 } }), ALL)).toEqual([])
  })
})

describe('检索输出上限、梦境四个门槛的写入', () => {
  it('配置里写着原话段数上限：改检索输出上限时同一次清掉，只改别的项时不动', () => {
    const saved = base()
    expect(hasPassageLimit({ search: { dialogueTokenBudget: 600 } })).toBe(true)
    expect(hasPassageLimit({ search: { dialogueTokenBudget: 0 } })).toBe(true)
    expect(hasPassageLimit(DEFAULT_SECTION)).toBe(false)
    expect(buildOps(saved, { ...saved, searchOutputBudget: 5000 }, undefined, undefined, true)).toEqual([
      { op: 'set', path: ['search', 'outputCharBudget'], value: 5000 },
      { op: 'unset', path: ['search', 'dialogueTokenBudget'] },
    ])
    expect(buildOps(saved, { ...saved, searchSource: 'memory' }, undefined, undefined, true)).toEqual([{ op: 'set', path: ['search', 'source'], value: 'memory' }])
    expect(buildOps(saved, saved, undefined, undefined, true)).toEqual([])
  })

  it('改了哪项只写哪项的路径', () => {
    const saved = base()
    expect(buildOps(saved, { ...saved, searchOutputBudget: 5000 })).toEqual([{ op: 'set', path: ['search', 'outputCharBudget'], value: 5000 }])
    expect(buildOps(saved, { ...saved, dreamsIntervalDays: 3, dreamsMinChanges: 20, dreamsMinMessages: 60, dreamsIdleMinutes: 45 })).toEqual([
      { op: 'set', path: ['brewingDreams', 'minIntervalDays'], value: 3 },
      { op: 'set', path: ['brewingDreams', 'minChanges'], value: 20 },
      { op: 'set', path: ['brewingDreams', 'minNewMessages'], value: 60 },
      { op: 'set', path: ['brewingDreams', 'idleMinutes'], value: 45 },
    ])
  })

  it('配置里的坏值没动就不写回，改了别的项也一样', () => {
    const saved = fieldsOf({ brewingDreams: { minIntervalDays: 0, minChanges: -5 }, search: { outputCharBudget: Number.NaN } })
    expect(buildOps(saved, { ...saved, accent: 'blue-whale' })).toEqual([{ op: 'set', path: ['accent'], value: 'blue-whale' }])
  })
})

describe('语义检索的写入和校验', () => {
  it('接口地址或模型空着不能开启：保存锁住，按缺的那项报', () => {
    const saved = base()
    expect(semanticProblem({ ...saved, semanticEnabled: true })).toBe('baseUrl')
    expect(semanticProblem({ ...saved, semanticEnabled: true, semanticBaseUrl: 'https://embed.test/v1', semanticModel: '  ' })).toBe('model')
    expect(buildOps(saved, { ...saved, semanticEnabled: true, semanticBaseUrl: 'https://embed.test/v1' })).toBeUndefined()
    expect(buildOps(saved, { ...saved, semanticEnabled: true, semanticModel: 'emb' })).toBeUndefined()
  })

  it('地址不合要求时不管开没开都锁住保存；关着时地址、模型可以空着', () => {
    const saved = base()
    for (const url of ['embed.test', 'ftp://embed.test', 'https://u:p@embed.test', 'https://embed.test/v1?x=1']) {
      expect(semanticProblem({ ...saved, semanticBaseUrl: url })).toBe('baseUrl')
      expect(buildOps(saved, { ...saved, semanticBaseUrl: url })).toBeUndefined()
    }
    expect(semanticProblem(saved)).toBeUndefined()
    expect(buildOps(saved, { ...saved, semanticModel: 'emb' })).toEqual([{ op: 'set', path: ['search', 'semantic', 'model'], value: 'emb' }])
  })

  it('开启时写开关、去掉首尾空白的地址和模型', () => {
    const saved = base()
    expect(buildOps(saved, { ...saved, semanticEnabled: true, semanticBaseUrl: ' http://127.0.0.1:11434 ', semanticModel: ' bge-m3:latest ' })).toEqual([
      { op: 'set', path: ['search', 'semantic', 'enabled'], value: true },
      { op: 'set', path: ['search', 'semantic', 'baseUrl'], value: 'http://127.0.0.1:11434' },
      { op: 'set', path: ['search', 'semantic', 'model'], value: 'bge-m3:latest' },
    ])
  })

  it('配置里已经开着、地址是空的：没动语义检索那几项时不挡别的保存', () => {
    const saved = fieldsOf({ search: { semantic: { enabled: true, baseUrl: '' } } })
    expect(buildOps(saved, { ...saved, accent: 'blue-whale' })).toEqual([{ op: 'set', path: ['accent'], value: 'blue-whale' }])
  })
})

describe('语义检索的向量维度', () => {
  const PATH = ['search', 'semantic', 'dimensions']
  const on = (dimensions?: number | null) => fieldsOf({ search: { semantic: { enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb', ...(dimensions === undefined ? {} : { dimensions }) } } })
  /** 旧版留下的向量文件：带着维度参数算的 512 维。 */
  const LEGACY = { dimensions: 512, isRequested: true }

  it.each([[undefined, undefined], [null, undefined], [0, ''], [256, '256']])('配置里是 %s：读成 %s，没设过和清空过分得开', (dimensions, text) => {
    expect(on(dimensions).semanticDimensions).toBe(text)
  })

  it('没设过：框是空的；填了数写数字，去掉首尾空白', () => {
    const saved = on()
    expect(shownDimensions(saved, saved, undefined)).toBe('')
    expect(buildOps(saved, { ...saved, semanticDimensions: ' 256 ' })).toEqual([{ op: 'set', path: PATH, value: 256 }])
  })

  it('没设过：填了又删掉不算改动，不写 0', () => {
    const saved = on()
    const draft = { ...saved, semanticDimensions: '' }
    expect(isDimensionsChanged(saved, draft, undefined)).toBe(false)
    expect(buildOps(saved, draft)).toEqual([])
  })

  it('存着数：清空写 0，改成别的写数字，改回原数不写', () => {
    const saved = on(256)
    expect(buildOps(saved, { ...saved, semanticDimensions: '' })).toEqual([{ op: 'set', path: PATH, value: 0 }])
    expect(buildOps(saved, { ...saved, semanticDimensions: '1024' })).toEqual([{ op: 'set', path: PATH, value: 1024 }])
    expect(buildOps(saved, { ...saved, semanticDimensions: '256' })).toEqual([])
  })

  it('清空过：填了又删掉不写', () => {
    const saved = on(0)
    expect(buildOps(saved, { ...saved, semanticDimensions: '' })).toEqual([])
    expect(buildOps(saved, { ...saved, semanticDimensions: '768' })).toEqual([{ op: 'set', path: PATH, value: 768 }])
  })

  it('没设过、旧文件带着 512 维算的：显示 512；改回 512 不写，清空写 0，改成别的写数字', () => {
    const saved = on()
    expect(shownDimensions(saved, saved, LEGACY)).toBe('512')
    expect(buildOps(saved, { ...saved, semanticDimensions: '512' }, undefined, LEGACY)).toEqual([])
    expect(buildOps(saved, { ...saved, semanticDimensions: '' }, undefined, LEGACY)).toEqual([{ op: 'set', path: PATH, value: 0 }])
    expect(buildOps(saved, { ...saved, semanticDimensions: '256' }, undefined, LEGACY)).toEqual([{ op: 'set', path: PATH, value: 256 }])
  })

  it('旧文件是模型自己的维度：不显示', () => {
    const saved = on()
    expect(shownDimensions(saved, saved, { dimensions: 1536, isRequested: false })).toBe('')
  })

  it.each([{ semanticBaseUrl: 'https://new.test/v1' }, { semanticModel: 'emb-2' }])('草稿里换了 %o：旧文件的 512 不再显示，框空着就不写维度', (patch) => {
    const saved = on()
    const draft = { ...saved, ...patch }
    expect(shownDimensions(saved, draft, LEGACY)).toBe('')
    expect(buildOps(saved, { ...draft, semanticDimensions: '' }, undefined, LEGACY)!.map(op => op.path[2])).toEqual([Object.keys(patch)[0] === 'semanticModel' ? 'model' : 'baseUrl'])
  })

  it('用户设过的数换了模型还在', () => {
    const saved = on(256)
    expect(shownDimensions(saved, { ...saved, semanticModel: 'emb-2' }, LEGACY)).toBe('256')
  })

  it.each(['0', 'abc', '1.5', '-1', '1.5k'])('填 %s 不合要求：开没开都锁住保存', (text) => {
    for (const saved of [on(), fieldsOf({})]) {
      const draft = { ...saved, semanticDimensions: text }
      expect(semanticProblem(draft)).toBe('dimensions')
      expect(buildOps(saved, draft)).toBeUndefined()
    }
  })

  it('配置里已经开着、地址是空的：维度填了又删掉不锁保存', () => {
    const saved = fieldsOf({ search: { semantic: { enabled: true, baseUrl: '' } } })
    expect(buildOps(saved, { ...saved, semanticDimensions: '', accent: 'blue-whale' })).toEqual([{ op: 'set', path: ['accent'], value: 'blue-whale' }])
  })
})
