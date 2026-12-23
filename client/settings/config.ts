/**
 * 配置模型（纯函数）：宿主 ConfigForm 的结构子集、插件配置段的形状、草稿 → 写入操作、校验，以及记忆页等界面读的那几项（toPluginConfig）。
 * 配置段形状对照 src/index.ts 的 Config schema（客户端只许 import src/gui/contract，这里手写一份）；
 * 只有 `.volatile()` 字段进表单，memoryRoot 只读显示，writeMode 不进。
 */

/** profile 里本插件那一行的 id（cordis.patch.yml insert 的 id），即 configForms 的 entryId。 */
export const ENTRY_ID = 'plastic-memory'

/** plugins.bundle.config 按包名 key。 */
export const PACKAGE_NAME = 'dsh-plastic-memory'

// —— 宿主 ConfigForm 的结构子集：定义在 host.ts，这里转出给设置页用 ——

import type { ConfigPathOp } from '../host.ts'

export type { ConfigForm, ConfigFormSnapshot, ConfigPathOp } from '../host.ts'

// —— 配置段 ——

import {
  ACCENTS, DECAY_DAYS_MAX, GENERAL_SCENE, HISTORY_RETENTION_DEFAULTS, MAX_SCENES, SCENE_MAX_TYPES, SEARCH_SOURCES,
  parseEmbeddingUrl, resolveHistoryRetention, resolveRetentionMs, retentionDays, type SemanticState,
} from '../../src/gui/contract.ts'

export { ACCENTS, DECAY_DAYS_MAX, GENERAL_SCENE, MAX_SCENES, SCENE_MAX_TYPES, SEARCH_SOURCES }

/** 内置五类的英文名，也是通用场景的组成（src/type-registry.ts BUILTIN_TYPES，tests/wiring/contracts/client-settings-mirror.spec.ts 守一致）。自定义类型不能重名。 */
export const BUILTIN_TYPE_NAMES = ['profile', 'preference', 'knowledge', 'project', 'reference'] as const
/** 预设两类（src/type-registry.ts PRESET_TYPES，镜像测试守一致）。 */
export const PRESET_TYPE_NAMES = ['procedure', 'decision'] as const
/** 退役类型：旧记忆照常读，不能再新增，类型清单里不出现（src/type-registry.ts RETIRED_TYPES，镜像测试守一致）。 */
export const RETIRED_TYPE_NAMES = ['commitment', 'person'] as const

export type PresetTypeName = (typeof PRESET_TYPE_NAMES)[number]
export type BuiltinTypeName = (typeof BUILTIN_TYPE_NAMES)[number]

function isBuiltinType(name: string): name is BuiltinTypeName {
  return (BUILTIN_TYPE_NAMES as readonly string[]).includes(name)
}

export function isPresetType(name: string): name is PresetTypeName {
  return (PRESET_TYPE_NAMES as readonly string[]).includes(name)
}

/**
 * 通用五类、预设两类的出厂定义（src/type-registry.ts BUILTIN_TYPES、PRESET_TYPES，镜像测试守一致）：
 * 通用类型「查看」、编辑预设时预填、判断预设改没改过。文字是模型看到的原文，不随界面语言变。
 */
export const TYPE_DEFINITIONS: Readonly<Record<(typeof BUILTIN_TYPE_NAMES)[number] | PresetTypeName, CustomType>> = {
  profile: {
    label: '用户画像',
    description: '用户本人相对稳定的背景和特点。以「用户」开头，同一方面合成一条。例：用户说「我在上海做平面设计，下班后在自学日语，目标是考过 N1」→ 记两条：「用户在上海做平面设计」「用户业余时间在自学日语，目标是通过 N1 考试」',
    whenToSave: '用户说到身份、工作或学习、所在地、语言、生活习惯（作息、饮食、出行）、家庭、兴趣、长期目标，或言行显出对某项知识、技能、工具熟悉还是生疏（「这块我很熟」「第一次接触这个」）。用户没明说的性别、年龄等，不从姓名或上下文推断。',
    howToUse: '按用户的情况调整回答：熟悉的领域直接给结论和关键细节，生疏的领域补上背景、术语先解释再用；举例、时间安排和用语贴合用户的背景、所在地和作息。',
    recall: 'core', decayDays: null, governancePriority: 'low',
  },
  preference: {
    label: '行为偏好',
    description: '用户对你做事方式的长期要求，一条只写一项。写明什么事上要你怎么做，句号后写「原因：」；用户没说原因，就写「背景：」和当时在做的事。',
    whenToSave: '用户对做法、工具、交付格式、沟通方式提出以后都适用的要求，纠正你的做法并要求以后照新的来，明确认可某个做法，或者反复改写、撤销、拒绝同一类做法。',
    howToUse: '同类事情直接照做，不用再问；用户这次的话和这条不一致时，这次按用户的话做，用户表明以后都这样再更新这条。',
    recall: 'core', decayDays: null, governancePriority: 'medium',
  },
  knowledge: {
    label: '事实与经验',
    description: '确认过、以后还用得上的事实和经验。成立条件（版本、环境、适用范围）写进句子；出处是资料的，句号后写「依据：」；没找到、行不通的结论，写明在什么范围试过；推测的写明是推测。例：用户说「财务刚通知，25 号以后交的报销都算下个月」→ 记「公司报销每月 25 日截止，之后提交的计入下月。依据：财务部门通知。」',
    whenToSave: '确认了以后还会用到的规章制度、工具或设备的行为，查明了问题原因，验证了做法有没有效，或者用户贴来的、你查到的资料（报错、接口结构、数据格式）里有以后用得上的事实，这时记事实本身。',
    howToUse: '遇到同类问题先按这条判断，省掉重复排查；条件（版本、环境）和眼前对不上时，先核对再用。',
    recall: 'search', decayDays: 90, governancePriority: 'high',
  },
  project: {
    label: '项目信息',
    description: '进行中的项目或个人事项现在的状态，一件事项一条，写明相关日期。例：用户说「学院礼堂要装修，答辩提前到 12 月 10 日了，我得 11 月底前把初稿交给导师」→ 记「用户的论文答辩提前到 12 月 10 日，初稿要在 11 月 30 日前交给导师。原因：礼堂要装修。」',
    whenToSave: '目标、范围、里程碑、截止日期、分工和对接人、采用的方案定下或改了，里程碑完成，或出现影响后续安排的进展、阻塞（用户告知，或你从资料、执行结果里确认）。',
    howToUse: '用它理解当前请求所处的事项和约束（截止日期、范围、负责人）。这类信息变得快：检索结果和全文里标了「可能过时」的，先核对再用；主题行写了「其中 N 条很久未确认」的，用到这个主题里的记忆前先检索，看哪几条多久没确认。',
    recall: 'search', decayDays: 30, governancePriority: 'high',
  },
  reference: {
    label: '参考引用',
    description: '和项目有关的资料在哪里、里面有什么、什么时候该看。summary 带上位置。',
    whenToSave: '用户指出和项目有关的资料在哪里（路径、链接、外部系统），或者你找到以后会反复用到的资料入口。',
    howToUse: '用户提到相关的资料或问题时，直接按摘要里的位置去查；摘要不够用时，再用 memory_search 按 id 取出全文；你去不了的位置（如别人的系统）告诉用户去哪里找。',
    recall: 'search', decayDays: null, governancePriority: 'medium',
  },
  procedure: {
    label: '可复用流程',
    description: '实际用过、确认有效的多步骤做法。正文先写适用的任务和前提，再按顺序写步骤，最后写容易出错的地方和对策；步骤里写稳定的命令和位置。例：用户说「这次发包挺顺，以后都照这么来」→ 记「发布 npm 包：改版本号 → 打包并核对文件清单 → 发布 → 等十分钟再验证安装。注意：刚发布时安装报 404 属正常。」',
    whenToSave: '同一套做法多次用下来都有效，用户要求以后照一套步骤做，或者做完一件复杂的事，其中的步骤、踩过的坑和解法实际验证有效。',
    howToUse: '做同类任务前先照这条的步骤走；某一步和现状对不上（命令、路径变了）时，做完后更新这条。',
    recall: 'search', decayDays: null, governancePriority: 'medium',
  },
  decision: {
    label: '决定',
    description: '有明确当事人的决定和承诺。决定写成谁定了什么，句号后依次写「依据：」「没选的方案：」「前提：」，说不出的项略过；承诺写成谁答应谁在什么时候之前做什么。例：用户说「跟财务经理定了，Q4 外包预算砍掉，Q3 已经超支，只砍一半补不上；他 11 月 7 日前把新预算表发我」→ 记两条：「用户和财务经理决定砍掉 Q4 外包预算。依据：Q3 超支。没选的方案：只砍一半，补不上缺口。」「财务经理答应在 11 月 7 日前把新预算表发给用户。」',
    whenToSave: '对话里或资料（会议纪要、邮件、聊天记录，包括用户贴来让你处理的）里定下一项决定，或有人做出承诺。用户否决某个方案并说了原因的，连同原因写进「没选的方案：」。',
    howToUse: '处理相关事项时按已定的决定和承诺来；用户问到时说明依据，并提到临近的截止日期。',
    recall: 'search', decayDays: 30, governancePriority: 'high',
  },
}

/** 预设改过没有：customTypes 里有同名一项、且和出厂定义不同（「已改」标记、「恢复默认」据此显示）。 */
export function isPresetTypeEdited(name: string, customTypes: Readonly<Record<string, CustomType>>): boolean {
  return isPresetType(name) && Object.hasOwn(customTypes, name) && !sameType(customTypes[name], TYPE_DEFINITIONS[name])
}

/** 场景：名字 + 组成（含通用类型，顺序无意义，按类型池顺序排）。 */
export interface Scene {
  label: string
  types: string[]
}

export type PresetSceneId = 'coding' | 'office'
/** 编码、办公的出厂组成（src/type-registry.ts PRESET_SCENES，镜像测试守一致）。界面上的名字取 locale，不读这里的 label。 */
export const PRESET_SCENES: Record<PresetSceneId, Scene> = {
  coding: { label: '编码', types: [...BUILTIN_TYPE_NAMES, 'procedure'] },
  office: { label: '办公', types: [...BUILTIN_TYPE_NAMES, 'decision'] },
}

export function isPresetScene(id: string): id is PresetSceneId {
  return Object.hasOwn(PRESET_SCENES, id)
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a)
  return set.size === new Set(b).size && b.every(x => set.has(x))
}

/** 编码、办公的出厂组成，去掉已删的预设类型（恢复默认写回的就是它）。 */
export function presetSceneTypes(id: PresetSceneId, removedPresets: readonly string[]): string[] {
  return PRESET_SCENES[id].types.filter(name => !removedPresets.includes(name))
}

/**
 * 编码、办公改过没有：两边都去掉已删的预设后，组成和出厂组成的集合不同（「已改」标记、「恢复默认」据此显示）。
 * 配置文件里手写删掉预设时，场景可能还列着它（服务端跳过不用），不算改过。
 */
export function isPresetEdited(id: string, scene: Scene, removedPresets: readonly string[] = []): boolean {
  return isPresetScene(id) && !sameSet(scene.types.filter(name => !removedPresets.includes(name)), presetSceneTypes(id, removedPresets))
}

/**
 * 类型池，按池顺序：内置五类 → 预设两类 → 自建类型。和预设同名的一项是改过的预设，占预设的位置；
 * 删掉的预设不在池里（同名一项也不算，同服务端）。
 */
export function typePool(customTypes: Readonly<Record<string, unknown>>, removedPresets: readonly string[] = []): string[] {
  const fixed: readonly string[] = [...BUILTIN_TYPE_NAMES, ...PRESET_TYPE_NAMES]
  return [
    ...fixed.filter(name => !removedPresets.includes(name)),
    ...Object.keys(customTypes).filter(name => !fixed.includes(name)),
  ]
}

/**
 * 场景实际生效的类型，同服务端解析（src/type-registry.ts buildTypeRegistry）：取组成与类型池的交集、按池顺序、超过上限截断；
 * 通用、不存在的场景、交集为空都按通用五类。
 */
export function sceneTypes(fields: Pick<SettingsFields, 'scenes' | 'customTypes'> & Partial<Pick<SettingsFields, 'removedPresets'>>, id: string): string[] {
  const scene = id === GENERAL_SCENE || !Object.hasOwn(fields.scenes, id) ? undefined : fields.scenes[id]
  const pool = typePool(fields.customTypes, fields.removedPresets)
  const picked = scene === undefined ? [] : pool.filter(name => scene.types.includes(name)).slice(0, SCENE_MAX_TYPES)
  return picked.length > 0 ? picked : [...BUILTIN_TYPE_NAMES]
}

/**
 * 保存后不再新增的类型：已存的当前场景有、草稿的当前场景没有的那几类。改名跟着迁过去的按新名字算，不算少掉。
 * @param migrations 草稿里的类型迁移（见 Migrations）。
 */
export function droppedTypes(saved: SettingsFields, draft: SettingsFields, migrations: Migrations = {}): string[] {
  const next = new Set(sceneTypes(draft, draft.template))
  return sceneTypes(saved, saved.template).filter((name) => {
    const m = migrations[name]
    // 要移到最近删除的不算：说明里写的「已有的仍会带入」对它不成立，去向由确认框的迁移行写
    if (m?.action === 'forget') return false
    return !next.has(m?.action === 'retype' ? m.to : name)
  })
}

/** 用了哪些场景（id，按配置顺序）的组成里有这一类。 */
export function scenesUsing(scenes: Readonly<Record<string, Scene>>, name: string): string[] {
  return Object.entries(scenes).filter(([, scene]) => scene.types.includes(name)).map(([id]) => id)
}

/**
 * 新建场景的 id：`scene-` 加创建时刻毫秒数的 36 进制，撞上已有 id 时顺延一毫秒。时间派生，删掉的 id 不会再生成
 * （项目级模板会引用场景 id）。
 */
export function nextSceneId(taken: readonly string[], now: number): string {
  let at = now
  while (taken.includes(`scene-${at.toString(36)}`)) at += 1
  return `scene-${at.toString(36)}`
}

export type SceneError = 'required' | 'label-taken' | 'types-empty'

/**
 * 校验场景弹层的草稿：名字必填、去掉首尾空白后不和其他场景重名；至少勾一类（勾满上限后界面置灰，到不了上限之外）。
 * @param otherLabels 其他场景在界面上的名字（含通用、编码、办公）。
 */
export function validateSceneDraft(draft: Scene, otherLabels: readonly string[]):
  { ok: true; scene: Scene } | { ok: false; errors: { label?: SceneError; types?: SceneError } } {
  const errors: { label?: SceneError; types?: SceneError } = {}
  const label = draft.label.trim()
  if (label === '') errors.label = 'required'
  else if (otherLabels.some(other => other.trim() === label)) errors.label = 'label-taken'
  if (draft.types.length === 0) errors.types = 'types-empty'
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, scene: { label, types: draft.types } }
}

/** 场景的改动（id）：新增、修改、删除（保存确认弹窗用）。 */
export function sceneChanges(saved: Readonly<Record<string, Scene>>, draft: Readonly<Record<string, Scene>>):
  { added: string[]; edited: string[]; removed: string[] } {
  const added: string[] = []
  const edited: string[] = []
  for (const [id, scene] of Object.entries(draft)) {
    const before = Object.hasOwn(saved, id) ? saved[id] : undefined
    if (before === undefined) added.push(id)
    else if (!sameScene(before, scene)) edited.push(id)
  }
  return { added, edited, removed: Object.keys(saved).filter(id => !Object.hasOwn(draft, id)) }
}

function sameScene(a: Scene, b: Scene): boolean {
  return a.label === b.label && sameSet(a.types, b.types)
}

// —— 类型迁移 ——

/** 改名、删除自建类型时对已有记忆的处理：跟着改名，或移到最近删除。保存时在写配置之后经 `migrate-type` 执行。 */
export type MigrationAction = { action: 'retype'; to: string } | { action: 'forget' }
/**
 * 草稿里的类型迁移，按已有记忆当前的类型名（原名）记。改名后又改回原名、改名后又删掉的，合并成最终动作；
 * 一个原名在迁移中时，别的类型不能占用它（validateTypeDraft 的 pending），所以迁移之间没有先后依赖。
 */
export type Migrations = Readonly<Record<string, MigrationAction>>

/** 保存后会落在 name 下的原名：自己（没迁走时）和改名迁到它的。给了条数时只算有记忆的；条数读不到时都算。 */
function sourcesOf(name: string, migrations: Migrations, counts?: ReadonlyMap<string, number>): string[] {
  const moved = Object.entries(migrations).filter(([, m]) => m.action === 'retype' && m.to === name).map(([from]) => from)
  const sources = Object.hasOwn(migrations, name) ? moved : [name, ...moved]
  return counts === undefined ? sources : sources.filter(from => (counts.get(from) ?? 0) > 0)
}

/** 保存后这一类名下的记忆条数（在用的加最近删除里的）：按迁移把原名的条数归过来。 */
export function memoryCountOf(name: string, migrations: Migrations, counts: ReadonlyMap<string, number>): number {
  return sourcesOf(name, migrations).reduce((sum, from) => sum + (counts.get(from) ?? 0), 0)
}

/**
 * 这一类改名为 to：落在它名下的记忆跟着改名（retype），或移到最近删除（forget）。改回原名的那条迁移去掉。
 * @param counts 各原名的记忆条数（在用的加最近删除里的），没有记忆的原名不记迁移；读不到时传 undefined，按都有记忆处理。
 */
export function renameMigrations(migrations: Migrations, from: string, to: string, action: MigrationAction['action'], counts: ReadonlyMap<string, number> | undefined): Migrations {
  const next: Record<string, MigrationAction> = { ...migrations }
  for (const source of sourcesOf(from, migrations, counts)) {
    if (action === 'forget') next[source] = { action: 'forget' }
    else if (source === to) delete next[source]
    else next[source] = { action: 'retype', to }
  }
  return next
}

/** 删除这一类、记忆移到最近删除。 */
export function forgetMigrations(migrations: Migrations, name: string, counts: ReadonlyMap<string, number> | undefined): Migrations {
  return renameMigrations(migrations, name, name, 'forget', counts)
}

/** 删除这一类、保留记忆：改名迁到它的那些不再迁，记忆留在原名下。 */
export function keepMigrations(migrations: Migrations, name: string): Migrations {
  return Object.fromEntries(Object.entries(migrations).filter(([, m]) => m.action !== 'retype' || m.to !== name))
}

/** 迁移中的原名（保存前旧记忆还挂在这些名字下），除了 name 自己名下的。新建、改名时不能占用。 */
export function pendingNames(migrations: Migrations, name?: string): string[] {
  const own = name === undefined ? [] : sourcesOf(name, migrations)
  return Object.keys(migrations).filter(from => !own.includes(from))
}

/** 自建类型改名：保持在列表里的位置，场景组成里一并换成新名字。 */
export function renameType<P extends Pick<SettingsFields, 'scenes' | 'customTypes'>>(pool: P, from: string, to: string, type: CustomType): P {
  const customTypes = Object.fromEntries(Object.entries(pool.customTypes).map(([name, t]) => name === from ? [to, type] : [name, t]))
  const scenes = Object.fromEntries(Object.entries(pool.scenes).map(([id, scene]) =>
    [id, scene.types.includes(from) ? { ...scene, types: scene.types.map(name => name === from ? to : name) } : scene]))
  return { ...pool, scenes, customTypes }
}

// —— 确认周期 ——

/** 确认周期存在哪：通用类型在 builtinDecayDays，预设和我加的在各自的定义里（customTypes，预设没改过时取出厂定义）。 */
type Periods = Pick<SettingsFields, 'customTypes' | 'builtinDecayDays'>

/** 这一类现在的确认周期（天，null 为不用定期确认）。 */
export function decayDaysOf(fields: Periods, name: string): number | null {
  if (isBuiltinType(name)) return Object.hasOwn(fields.builtinDecayDays, name) ? fields.builtinDecayDays[name]! : TYPE_DEFINITIONS[name].decayDays
  if (Object.hasOwn(fields.customTypes, name)) return fields.customTypes[name]!.decayDays
  return isPresetType(name) ? TYPE_DEFINITIONS[name].decayDays : null
}

/**
 * 改一类的确认周期，只返回改到的那一项（通用类型是 builtinDecayDays，其余是 customTypes）。通用类型改回出厂值就从 builtinDecayDays 去掉；
 * 预设改了周期就是改过的预设（customTypes 同名一项），整条和出厂定义一样时去掉。
 */
export function withDecayDays(fields: Periods, name: string, days: number | null): Partial<Periods> {
  if (isBuiltinType(name)) {
    const { [name]: _old, ...rest } = fields.builtinDecayDays
    // 通用类型没有「不用定期确认」的开关：null 是回到出厂周期
    const isDefault = days === TYPE_DEFINITIONS[name].decayDays || days === null
    return { builtinDecayDays: isDefault ? rest : { ...rest, [name]: days } }
  }
  const base = Object.hasOwn(fields.customTypes, name) ? fields.customTypes[name]! : isPresetType(name) ? TYPE_DEFINITIONS[name] : undefined
  if (base === undefined) return {}
  const next = { ...base, decayDays: days }
  const { [name]: _old, ...others } = fields.customTypes
  const isDefault = isPresetType(name) && sameType(next, TYPE_DEFINITIONS[name])
  return { customTypes: isDefault ? others : { ...fields.customTypes, [name]: next } }
}

// —— 通用类型的定义 ——

/** 通用类型能改的字段（src/type-registry.ts BUILTIN_OVERRIDE_FIELDS）：中文名、英文名锁定，确认周期另存在 builtinDecayDays。 */
const BUILTIN_OVERRIDE_FIELDS = ['description', 'whenToSave', 'howToUse', 'recall', 'governancePriority'] as const

/** 一类通用类型改过的字段；没写的按出厂，写了空串也按用户写的。 */
export type BuiltinTypeOverride = Partial<Pick<CustomType, (typeof BUILTIN_OVERRIDE_FIELDS)[number]>>

/** 从一份定义里挑出五个字段里和出厂不同的（按键在不在取值）。 */
function overrideOf(type: BuiltinTypeOverride, factory: CustomType): BuiltinTypeOverride {
  return Object.fromEntries(BUILTIN_OVERRIDE_FIELDS
    .filter(field => Object.hasOwn(type, field) && type[field] !== factory[field])
    .map(field => [field, type[field]]))
}

/** 通用类型现在的定义：出厂定义套上改过的字段和确认周期。 */
export function builtinTypeOf(fields: Pick<SettingsFields, 'builtinTypeOverrides' | 'builtinDecayDays'>, name: BuiltinTypeName): CustomType {
  const override = Object.hasOwn(fields.builtinTypeOverrides, name) ? fields.builtinTypeOverrides[name]! : {}
  return { ...TYPE_DEFINITIONS[name], ...override, decayDays: decayDaysOf({ customTypes: {}, builtinDecayDays: fields.builtinDecayDays }, name) }
}

/** 通用类型改过没有：五个字段或确认周期有一项和出厂不同（「已改」据此显示，同预设的 isPresetTypeEdited）。 */
export function isBuiltinTypeEdited(fields: Pick<SettingsFields, 'builtinTypeOverrides' | 'builtinDecayDays'>, name: BuiltinTypeName): boolean {
  return !sameType(builtinTypeOf(fields, name), TYPE_DEFINITIONS[name])
}

/**
 * 把一类通用类型改成 type，返回改到的 builtinTypeOverrides、builtinDecayDays：五个字段只存和出厂不同的，一个不剩就去掉这一项；
 * 周期经 withDecayDays。type 的中文名不看（锁定）。
 */
export function withBuiltinType(fields: Pick<SettingsFields, 'builtinTypeOverrides' | 'builtinDecayDays'>, name: BuiltinTypeName, type: CustomType):
  Pick<SettingsFields, 'builtinTypeOverrides' | 'builtinDecayDays'> {
  const { [name]: _old, ...others } = fields.builtinTypeOverrides
  const override = overrideOf(type, TYPE_DEFINITIONS[name])
  return {
    builtinTypeOverrides: Object.keys(override).length > 0 ? { ...others, [name]: override } : others,
    builtinDecayDays: withDecayDays({ customTypes: {}, builtinDecayDays: fields.builtinDecayDays }, name, type.decayDays).builtinDecayDays!,
  }
}

/** 确认周期的输入：只收 1 到 DECAY_DAYS_MAX 的整数；不合法为 undefined。 */
export function parseDecayDays(text: string): number | undefined {
  const n = parsePositiveInt(text)
  return n !== undefined && n <= DECAY_DAYS_MAX ? n : undefined
}

/** 确认周期输入框里的原文：留空在能留空时是不用定期确认（null），否则和填错一样为 undefined。 */
export function parsePeriodText(text: string, canBeNone: boolean): number | null | undefined {
  return text.trim() === '' ? (canBeNone ? null : undefined) : parseDecayDays(text)
}

/** 删掉一类，场景组成里一并去掉。预设类型还要记进 removedPresets，改过的定义一并丢掉。 */
export function removeType<P extends Pool>(pool: P, name: string): P {
  const { [name]: _removed, ...customTypes } = pool.customTypes
  const scenes = Object.fromEntries(Object.entries(pool.scenes).map(([id, scene]) =>
    [id, scene.types.includes(name) ? { ...scene, types: scene.types.filter(n => n !== name) } : scene]))
  const removedPresets = isPresetType(name) && !pool.removedPresets.includes(name) ? [...pool.removedPresets, name] : pool.removedPresets
  return { ...pool, scenes, customTypes, removedPresets }
}

/**
 * 恢复删掉的预设：用出厂定义，场景不自动勾回；这次删除时选的「移到最近删除」一并撤销。
 * 配置文件里手写删除时可能残留同名定义、场景里还列着它，一并去掉，免得恢复后旧定义生效、场景自动勾回。
 */
export function restorePresetType<P extends Pool>(pool: P, migrations: Migrations, name: string): { pool: P; migrations: Migrations } {
  const { [name]: _forget, ...rest } = migrations
  const { [name]: _stale, ...customTypes } = pool.customTypes
  const scenes = Object.fromEntries(Object.entries(pool.scenes).map(([id, scene]) =>
    [id, scene.types.includes(name) ? { ...scene, types: scene.types.filter(n => n !== name) } : scene]))
  return { pool: { ...pool, scenes, customTypes, removedPresets: pool.removedPresets.filter(n => n !== name) }, migrations: rest }
}

/** 类型池那几项字段：场景组成、自建类型（含改过的预设）、删掉的预设。 */
export type Pool = Pick<SettingsFields, 'scenes' | 'customTypes' | 'removedPresets'>

export const OVERFLOW_MODES = ['relax', 'strict'] as const
export const EVIDENCE_LEVELS = ['off', 'strict', 'active'] as const
export const SENSITIVITIES = ['conservative', 'normal', 'proactive'] as const
export const PROMOTE_TARGETS = ['plugin-global', 'agents-md'] as const
export const RECALL_MODES = ['core', 'search', 'passive'] as const
export const PRIORITIES = ['high', 'medium', 'low'] as const

export interface CustomType {
  label: string
  description: string
  whenToSave: string
  /** 带入后怎么用（选填，进注入快照）。 */
  howToUse?: string
  recall: (typeof RECALL_MODES)[number]
  decayDays: number | null
  governancePriority: (typeof PRIORITIES)[number]
}

/** 提醒灵敏度三档的数值（src/governance/health-presets.ts 的健康分阈值与冲突逾期天数，tests/wiring/contracts/client-settings-mirror.spec.ts 守一致）。 */
export const SENSITIVITY_NUMBERS: Record<(typeof SENSITIVITIES)[number], { score: number; days: number }> = {
  conservative: { score: 60, days: 14 },
  normal: { score: 70, days: 7 },
  proactive: { score: 80, days: 3 },
}

/** 表单编辑的字段（拍平）。上限存草稿原文，保存时才转数字。 */
export interface SettingsFields {
  /** 当前场景 id。 */
  template: string
  scenes: Record<string, Scene>
  /** 自建类型，和预设同名的一项是改过的预设。 */
  customTypes: Record<string, CustomType>
  /** 删掉的预设类型（配置里的 removedPresetTypes），按预设顺序。 */
  removedPresets: string[]
  /** 通用类型改过的确认周期（天），按类型名；没改的不在这里。 */
  builtinDecayDays: Record<string, number>
  /** 通用类型改过的五个字段（builtinTypeOverrides），按类型名；只放和出厂不同的字段，一个不剩的类型不在这里。 */
  builtinTypeOverrides: Record<string, BuiltinTypeOverride>
  budget: string
  overflow: (typeof OVERFLOW_MODES)[number]
  evidence: (typeof EVIDENCE_LEVELS)[number]
  sensitivity: (typeof SENSITIVITIES)[number]
  promoteTarget: (typeof PROMOTE_TARGETS)[number]
  /** 检索来源（search.source）。 */
  searchSource: (typeof SEARCH_SOURCES)[number]
  /** 检索结果附带原话（search.memoryQuotes）。 */
  memoryQuotes: boolean
  /** 每次检索带的其他原话（search.dialogueTokenBudget，token），已按服务端的口径取整。 */
  dialogueBudget: number
  semanticEnabled: boolean
  semanticBaseUrl: string
  semanticModel: string
  /**
   * 语义检索的向量维度（search.semantic.dimensions），草稿里是框里的文字。undefined 是用户没设过，空串是清空过（配置里的 0）：
   * 没设过时已有的向量文件照旧用，清空过会换文件重算，所以两种要分开。框里显示什么取 shownDimensions。
   */
  semanticDimensions: string | undefined
  semanticApiKeyRef: string
  /** 自动清理超过保留期的历史版本（history.cleanupOldVersions）。 */
  historyCleanup: boolean
  accent: (typeof ACCENTS)[number]
  /** 记忆查看的分组切换里出不出「时间线」（timelineView，实验）。 */
  timelineView: boolean
  /** 记忆梦境处理矛盾的档位（brewingDreams.tier），配置里写的原样：不是 DREAMS_TIERS 之一时界面一项都不选，服务端按把关跑。 */
  dreamsTier: string
  /**
   * 「这些类型的记忆有矛盾时由我来定」（brewingDreams.focusTypes），整段写；只比集合，不比顺序。
   * undefined 是用户没存过（宿主用户层里没有这一项），界面显示的类型取 focusTypesIn。
   */
  dreamsFocusTypes: string[] | undefined
  /** 记忆梦境最近 7 天的用量上限（brewingDreams.weeklyTokenCap，token），已按服务端的口径读：0 是不设上限。 */
  dreamsWeeklyCap: number
  /** 每次检索最多返回的字数（search.outputCharBudget），已按服务端拿去和裁剪阈值比的口径读（searchOutputBudgetOf）。 */
  searchOutputBudget: number
  /** 记忆梦境两次运行的最短间隔（brewingDreams.minIntervalDays，天），以下三项同按 resolveDreamsConfig 的口径读。 */
  dreamsIntervalDays: number
  /** 自动运行要求的记忆变化最少条数（brewingDreams.minChanges）。 */
  dreamsMinChanges: number
  /** 自动运行要求的新消息最少条数（brewingDreams.minNewMessages）。 */
  dreamsMinMessages: number
  /** 自动运行要求的最短空闲时间（brewingDreams.idleMinutes，分钟）。 */
  dreamsIdleMinutes: number
  /** 一次体检发给模型的 token 上限（governance.scan.tokenCap），已按服务端的口径读（scanTokenCapOf）。 */
  scanTokenCap: number
}

/** 不按单个值比较、写入的几项（见 buildOps）。 */
export type ListFields = 'scenes' | 'customTypes' | 'removedPresets' | 'builtinDecayDays' | 'builtinTypeOverrides' | 'dreamsFocusTypes'

/** 各字段在配置段里的路径（scenes、customTypes、builtinDecayDays、builtinTypeOverrides 按键逐条写，removedPresets、dreamsFocusTypes 整段写，见 buildOps）。用户词典路径不进表单：只在配置文件或对话里改。 */
const PATHS: Record<Exclude<keyof SettingsFields, ListFields>, string[]> = {
  template: ['template'],
  budget: ['snapshotTokenBudget'],
  overflow: ['snapshotOverflow'],
  evidence: ['evidenceLookup'],
  sensitivity: ['governance', 'health', 'sensitivity'],
  promoteTarget: ['governance', 'globalPromoteTarget'],
  searchSource: ['search', 'source'],
  memoryQuotes: ['search', 'memoryQuotes'],
  dialogueBudget: ['search', 'dialogueTokenBudget'],
  semanticEnabled: ['search', 'semantic', 'enabled'],
  semanticBaseUrl: ['search', 'semantic', 'baseUrl'],
  semanticModel: ['search', 'semantic', 'model'],
  semanticDimensions: ['search', 'semantic', 'dimensions'],
  semanticApiKeyRef: ['search', 'semantic', 'apiKeyRef'],
  historyCleanup: ['history', 'cleanupOldVersions'],
  accent: ['accent'],
  timelineView: ['timelineView'],
  dreamsTier: ['brewingDreams', 'tier'],
  dreamsWeeklyCap: ['brewingDreams', 'weeklyTokenCap'],
  searchOutputBudget: ['search', 'outputCharBudget'],
  dreamsIntervalDays: ['brewingDreams', 'minIntervalDays'],
  dreamsMinChanges: ['brewingDreams', 'minChanges'],
  dreamsMinMessages: ['brewingDreams', 'minNewMessages'],
  dreamsIdleMinutes: ['brewingDreams', 'idleMinutes'],
  scanTokenCap: ['governance', 'scan', 'tokenCap'],
}

const DREAMS_FOCUS_PATH = ['brewingDreams', 'focusTypes']

/** 记忆梦境的档位、「由我来定」的缺省类型（src/governance/dreams-tiers.ts，镜像测试守一致）。 */
export const DREAMS_TIERS = ['gatekeep', 'trust'] as const
export const DREAMS_FOCUS_DEFAULT: readonly string[] = ['preference', 'profile', 'decision']

const DEFAULTS: SettingsFields = {
  template: 'custom', scenes: PRESET_SCENES, customTypes: {}, removedPresets: [], builtinDecayDays: {}, builtinTypeOverrides: {}, budget: '4000', overflow: 'relax',
  evidence: 'strict', sensitivity: 'normal', promoteTarget: 'plugin-global',
  semanticEnabled: false,
  semanticBaseUrl: '',
  semanticModel: '',
  semanticDimensions: undefined,
  semanticApiKeyRef: 'PLASTIC_MEMORY_EMBEDDING_API_KEY',
  searchSource: 'both', memoryQuotes: true, dialogueBudget: 2400, historyCleanup: HISTORY_RETENTION_DEFAULTS.cleanupOldVersions, accent: 'ella',
  timelineView: true, dreamsTier: 'gatekeep', dreamsFocusTypes: undefined,
  dreamsWeeklyCap: 2_000_000,
  searchOutputBudget: 7500, dreamsIntervalDays: 7, dreamsMinChanges: 30, dreamsMinMessages: 50, dreamsIdleMinutes: 30,
  scanTokenCap: 200_000,
}

/** 各类型名下的记忆条数（全库：全部记忆加最近删除，只含有记忆的类型）；还没读到时 undefined。 */
export type MemoryCounts = ReadonlyMap<string, number> | undefined

/**
 * 重要记忆的类型，界面显示和保存都从这里取：用户存过的原样（含已不在当前场景的类型）；
 * 没存过时取缺省，只去掉当前场景没有、库里（全部记忆加最近删除）也没有这类记忆的类型。
 * 没存过时服务端照样按整份缺省判重要：换过场景的用户库里可能还留着别的场景建的这类记忆，
 * 列出来、勾掉别的类时随整段写进配置，这批记忆才不会悄悄失去「改之前先问」。条数还没读到时照样列出。
 */
export function focusTypesIn(fields: Pick<SettingsFields, 'dreamsFocusTypes' | 'template' | 'scenes' | 'customTypes' | 'removedPresets'>, counts: MemoryCounts): string[] {
  if (fields.dreamsFocusTypes !== undefined) return fields.dreamsFocusTypes
  const types = sceneTypes(fields, fields.template)
  return DREAMS_FOCUS_DEFAULT.filter(name => types.includes(name) || counts === undefined || counts.has(name))
}

/**
 * 保存前的重要记忆类型，按草稿的场景算：用户存过的原样，没存过时是草稿场景的缺省（同 focusTypesIn）。
 * 没存过的缺省跟着场景走，换了场景再勾选时要和新场景的缺省比，保存、确认框、改动标记都用这一份。
 */
export function focusTypesBefore(saved: Pick<SettingsFields, 'dreamsFocusTypes'>, draft: SettingsFields, counts: MemoryCounts): string[] {
  return focusTypesIn({ ...draft, dreamsFocusTypes: saved.dreamsFocusTypes }, counts)
}

/**
 * 勾上或去掉一类后草稿里的重要记忆类型。结果和保存前的那份（focusTypesBefore）集合相同时，撤回成已存的值：
 * 没存过的用户勾掉又勾回，草稿就回到「没存过」，缺省继续跟着场景走，不会被定在勾选那一刻的场景上。
 */
export function toggleFocusType(saved: SettingsFields, draft: SettingsFields, name: string, counts: MemoryCounts): string[] | undefined {
  const current = focusTypesIn(draft, counts)
  const next = current.includes(name) ? current.filter(n => n !== name) : [...current, name]
  return sameSet(next, focusTypesBefore(saved, draft, counts)) ? saved.dreamsFocusTypes : next
}

/** 重要记忆的类型要不要写：草稿里改过、且和保存前的那份（focusTypesBefore）集合不同。没存过的缺省不会因为换了场景、存了别的项而落盘。 */
export function isFocusTypesChanged(saved: SettingsFields, draft: SettingsFields, counts: MemoryCounts): boolean {
  return draft.dreamsFocusTypes !== undefined && !sameSet(draft.dreamsFocusTypes, focusTypesBefore(saved, draft, counts))
}

/** 每次检索带的其他原话：一段的 token 数（src/search/dialogue-format.ts，镜像测试守一致）；后面的缺省只是没写时页面显示的值，服务端没写就不限。 */
export const DIALOGUE_BUDGET_STEP = 300
export const DIALOGUE_BUDGET_DEFAULT = DEFAULTS.dialogueBudget
/** 设置页能调的范围：2–10 段。配置文件里可以写范围外的值，服务端照用，界面照实显示。 */
export const DIALOGUE_BUDGET_MIN = 2 * DIALOGUE_BUDGET_STEP
export const DIALOGUE_BUDGET_MAX = 10 * DIALOGUE_BUDGET_STEP

/** 配置里的其他原话上限 → 服务端实际用的值（dialogueBudgetOf 的口径：不是一段的倍数向下取整，最少一段）。 */
function dialogueBudgetOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULTS.dialogueBudget
  return Math.max(DIALOGUE_BUDGET_STEP, Math.floor(value / DIALOGUE_BUDGET_STEP) * DIALOGUE_BUDGET_STEP)
}

/** 步进一段（direction 为 1 或 -1），结果停在设置页的范围里：范围外的值点一下就回到最近的一端。 */
export function stepDialogueBudget(current: number, direction: 1 | -1): number {
  return Math.min(DIALOGUE_BUDGET_MAX, Math.max(DIALOGUE_BUDGET_MIN, current + direction * DIALOGUE_BUDGET_STEP))
}

/** 记忆梦境每周用量上限：设置页能调 200 万–1,000 万、每档 50 万（缺省值见 src/governance/dreams-gate.ts，镜像测试守一致）。配置文件里可以写范围外的值（0 是不设上限），服务端照用，界面照实显示。 */
export const DREAMS_CAP_STEP = 500_000
export const DREAMS_CAP_MIN = 2_000_000
export const DREAMS_CAP_MAX = 10_000_000

/** 配置里的用量上限 → 服务端实际用的值（resolveDreamsConfig 的口径：不是非负有限数就按缺省）。 */
function weeklyCapOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULTS.dreamsWeeklyCap
}

/** 步进一档（direction 为 1 或 -1）：落到上一个或下一个 50 万的整档，结果停在设置页的范围里。 */
export function stepDreamsCap(current: number, direction: 1 | -1): number {
  return stepInRange(current, direction, { min: DREAMS_CAP_MIN, max: DREAMS_CAP_MAX, step: DREAMS_CAP_STEP })
}

/** 一个步进项在设置页能调的范围和一步的大小。 */
export interface StepRange {
  min: number
  max: number
  step: number
}

/**
 * 步进一格（direction 为 1 或 -1）：落到上一个或下一个整格（step 的整数倍），结果停在 [min, max] 里。
 * 整格上的值一次走一格；配置文件里写的不在整格上的值先落到相邻整格，范围外的值一次回到最近的一端。
 */
export function stepInRange(current: number, direction: 1 | -1, { min, max, step }: StepRange): number {
  const next = direction === 1 ? Math.floor(current / step) * step + step : Math.ceil(current / step) * step - step
  return Math.min(max, Math.max(min, next))
}

/** 检索输出上限的下限（手抄 src/tools/search-budget.ts，镜像测试守一致）：配置里更低的值按它算，也是设置页能调的下端。 */
export const SEARCH_OUTPUT_FLOOR_CHARS = 3000
/**
 * 检索输出上限的缺省（手抄 src/tools/search-budget.ts，镜像测试守一致）：配置里不是有限数时按它算，也是设置页能调的上端；
 * 配置文件里写更大的数服务端照用（仍不超过裁剪阈值推出的上限）。
 */
export const SEARCH_OUTPUT_DEFAULT_CHARS = DEFAULTS.searchOutputBudget

/**
 * 配置里的检索输出上限 → 服务端拿去和裁剪阈值比的那个数（同服务端的读法）：不是有限数按缺省；
 * 有限数向下取整、低于下限按下限（含 0 和负数），高于缺省照用。设置页不读阈值，显示的就是这个数。
 */
function searchOutputBudgetOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return SEARCH_OUTPUT_DEFAULT_CHARS
  return Math.max(SEARCH_OUTPUT_FLOOR_CHARS, Math.floor(value))
}

/** 配置里的体检 token 上限 → 服务端实际用的值（src/governance/checkup-plan.ts resolveTokenCap 的口径：不是正的有限数就按缺省，镜像测试守一致）。 */
function scanTokenCapOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULTS.scanTokenCap
}

/** 配置里的梦境门槛 → 服务端实际用的值（resolveDreamsConfig 的口径：不是有限正数就按缺省，范围外的正数和小数照用）。 */
function dreamsThresholdOf(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/** 设置页上按 STEP_RANGES 步进的六项：检索输出上限、梦境四个门槛、单次体检的 token 上限。 */
export type StepField = 'searchOutputBudget' | 'dreamsIntervalDays' | 'dreamsMinChanges' | 'dreamsMinMessages' | 'dreamsIdleMinutes' | 'scanTokenCap'

/**
 * 六个步进项能调的范围和一步（缺省都在范围里，缺省值见 DEFAULTS，梦境四项同 src/governance/dreams-gate.ts DREAMS_DEFAULTS）。
 * 前五项是用户定的推荐范围。体检上限：缺省 20 万（1,000 条记忆整库过一遍约 19 万），上端 100 万给大库一次多查，下端 10 万给想省用量的人。
 */
export const STEP_RANGES: Readonly<Record<StepField, StepRange>> = {
  searchOutputBudget: { min: SEARCH_OUTPUT_FLOOR_CHARS, max: SEARCH_OUTPUT_DEFAULT_CHARS, step: 1000 },
  dreamsIntervalDays: { min: 1, max: 30, step: 1 },
  dreamsMinChanges: { min: 10, max: 200, step: 10 },
  dreamsMinMessages: { min: 10, max: 500, step: 10 },
  dreamsIdleMinutes: { min: 5, max: 120, step: 5 },
  scanTokenCap: { min: 100_000, max: 1_000_000, step: 50_000 },
}

/**
 * keys 里哪几项「已改」（按 keys 的顺序）：读出的值（服务端实际用的值，或草稿里改了还没存的值）和缺省不同才算。
 * 配置里存成缺省值、写了坏值（读出来就是缺省）都不算。「更多运行条件」那一行的「已改 N 项」和项名后的「已改」都用它。
 */
export function editedFields<K extends StepField>(fields: Pick<SettingsFields, StepField>, keys: readonly K[]): K[] {
  return keys.filter(key => fields[key] !== DEFAULTS[key])
}

/** 对话记录库用不用得上：检索来源含原话、或检索结果附带原话开着（同服务端 isDialogueEnabled）。 */
export function isDialogueInUse(fields: Pick<SettingsFields, 'searchSource' | 'memoryQuotes'>): boolean {
  return fields.searchSource !== 'memory' || fields.memoryQuotes
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function at(value: unknown, path: readonly string[]): unknown {
  let cur = value
  for (const key of path) {
    if (typeof cur !== 'object' || cur === null) return undefined
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur
}

const isOneOf = <T extends string>(choices: readonly T[], value: unknown): value is T => choices.includes(value as T)

function oneOf<T extends string>(choices: readonly T[], value: unknown, fallback: T): T {
  return isOneOf(choices, value) ? value : fallback
}

/** 配置段里的 scenes：结构不对的项跳过；整段取不到时用出厂的编码、办公。 */
function scenesOf(value: unknown): Record<string, Scene> {
  if (typeof value !== 'object' || value === null) return structuredClone(PRESET_SCENES)
  const scenes: Record<string, Scene> = {}
  for (const [id, scene] of Object.entries(value as Record<string, unknown>)) {
    const label = at(scene, ['label'])
    const types = at(scene, ['types'])
    if (id === GENERAL_SCENE || typeof label !== 'string' || !Array.isArray(types)) continue
    scenes[id] = { label, types: types.filter((name): name is string => typeof name === 'string') }
  }
  return scenes
}

/** 配置段里的 removedPresetTypes：只认预设名（别的服务端也忽略），去重、按预设顺序。 */
function removedPresetsOf(value: unknown): string[] {
  return Array.isArray(value) ? PRESET_TYPE_NAMES.filter(name => value.includes(name)) : []
}

/**
 * 配置段里的 builtinDecayDays：和服务端类型表认同一批，只认通用类型名、1 到 DECAY_DAYS_MAX 的整数（别的服务端忽略、按出厂周期）。
 * 写的就是出厂周期的也去掉，算没改过：否则改成别的再改回来，会多出一条删掉这一项的改动。
 */
function builtinDecayDaysOf(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null) return {}
  return Object.fromEntries(Object.entries(value).filter(([name, days]) =>
    isBuiltinType(name) && Number.isInteger(days) && days >= 1 && days <= DECAY_DAYS_MAX && days !== TYPE_DEFINITIONS[name].decayDays))
}

/**
 * 配置段里的 builtinTypeOverrides：和服务端类型表认同一批，只认通用类型名、只取 BUILTIN_OVERRIDE_FIELDS 五项（宿主解析不严格，手写的 label、decayDays 会留在解析结果里）。
 * 值的类型由配置 schema 校验。写的就是出厂值的字段去掉，算没改过，理由同 builtinDecayDaysOf。
 */
function builtinTypeOverridesOf(value: unknown): Record<string, BuiltinTypeOverride> {
  if (typeof value !== 'object' || value === null) return {}
  const overrides: Record<string, BuiltinTypeOverride> = {}
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!isBuiltinType(name) || typeof entry !== 'object' || entry === null) continue
    const picked = overrideOf(entry as BuiltinTypeOverride, TYPE_DEFINITIONS[name])
    if (Object.keys(picked).length > 0) overrides[name] = picked
  }
  return overrides
}

/**
 * 配置段 → 表单字段。宿主给的是解析过的值，取不到时回落到 schema 默认值。
 * 当前场景指向不存在的场景时服务端按通用运行，这里也显示通用。
 * @param user 宿主快照的用户层：重要记忆的类型只有在这里出现才算用户存过，解析值里的那一份可能只是 schema 默认值。
 */
export function fieldsOf(section: unknown, user?: unknown): SettingsFields {
  const budget = at(section, PATHS.budget)
  const types = at(section, ['customTypes'])
  const template = at(section, PATHS.template)
  const scenes = scenesOf(at(section, ['scenes']))
  return {
    template: typeof template !== 'string' || template === '' ? DEFAULTS.template
      : template === GENERAL_SCENE || Object.hasOwn(scenes, template) ? template : GENERAL_SCENE,
    scenes,
    customTypes: typeof types === 'object' && types !== null ? types as Record<string, CustomType> : {},
    removedPresets: removedPresetsOf(at(section, ['removedPresetTypes'])),
    builtinDecayDays: builtinDecayDaysOf(at(section, ['builtinDecayDays'])),
    builtinTypeOverrides: builtinTypeOverridesOf(at(section, ['builtinTypeOverrides'])),
    budget: typeof budget === 'number' ? String(budget) : DEFAULTS.budget,
    overflow: oneOf(OVERFLOW_MODES, at(section, PATHS.overflow), DEFAULTS.overflow),
    evidence: oneOf(EVIDENCE_LEVELS, at(section, PATHS.evidence), DEFAULTS.evidence),
    sensitivity: oneOf(SENSITIVITIES, at(section, PATHS.sensitivity), DEFAULTS.sensitivity),
    promoteTarget: oneOf(PROMOTE_TARGETS, at(section, PATHS.promoteTarget), DEFAULTS.promoteTarget),
    searchSource: oneOf(SEARCH_SOURCES, at(section, PATHS.searchSource), DEFAULTS.searchSource),
    memoryQuotes: booleanOr(at(section, PATHS.memoryQuotes), DEFAULTS.memoryQuotes),
    dialogueBudget: dialogueBudgetOf(at(section, PATHS.dialogueBudget)),
    semanticEnabled: booleanOr(at(section, PATHS.semanticEnabled), DEFAULTS.semanticEnabled),
    semanticBaseUrl: stringOr(at(section, PATHS.semanticBaseUrl), DEFAULTS.semanticBaseUrl),
    semanticModel: stringOr(at(section, PATHS.semanticModel), DEFAULTS.semanticModel),
    semanticDimensions: dimensionsTextOf(at(section, PATHS.semanticDimensions)),
    semanticApiKeyRef: stringOr(at(section, PATHS.semanticApiKeyRef), DEFAULTS.semanticApiKeyRef),
    historyCleanup: booleanOr(at(section, PATHS.historyCleanup), DEFAULTS.historyCleanup),
    accent: oneOf(ACCENTS, at(section, PATHS.accent), DEFAULTS.accent),
    timelineView: booleanOr(at(section, PATHS.timelineView), DEFAULTS.timelineView),
    dreamsTier: stringOr(at(section, PATHS.dreamsTier), DEFAULTS.dreamsTier),
    dreamsFocusTypes: at(user, DREAMS_FOCUS_PATH) === undefined ? undefined : focusTypesOf(at(section, DREAMS_FOCUS_PATH)),
    dreamsWeeklyCap: weeklyCapOf(at(section, PATHS.dreamsWeeklyCap)),
    searchOutputBudget: searchOutputBudgetOf(at(section, PATHS.searchOutputBudget)),
    dreamsIntervalDays: dreamsThresholdOf(at(section, PATHS.dreamsIntervalDays), DEFAULTS.dreamsIntervalDays),
    dreamsMinChanges: dreamsThresholdOf(at(section, PATHS.dreamsMinChanges), DEFAULTS.dreamsMinChanges),
    dreamsMinMessages: dreamsThresholdOf(at(section, PATHS.dreamsMinMessages), DEFAULTS.dreamsMinMessages),
    dreamsIdleMinutes: dreamsThresholdOf(at(section, PATHS.dreamsIdleMinutes), DEFAULTS.dreamsIdleMinutes),
    scanTokenCap: scanTokenCapOf(at(section, PATHS.scanTokenCap)),
  }
}

/** 配置里的 focusTypes：不是数组时按缺省（undefined），数组里只收字符串（同服务端 schema）。 */
function focusTypesOf(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : undefined
}

/** 配置里的向量维度 → 框里的文字：没有这一项或 null 是没设过，0 是清空过。 */
function dimensionsTextOf(value: unknown): string | undefined {
  if (typeof value !== 'number') return undefined
  return value === 0 ? '' : String(value)
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

/**
 * 存储小节里只读的保留规则：保留天数（retention.days，同服务端 resolveRetentionMs 的口径，不能用的按缺省天数）和
 * 历史版本的保留期（history.keepAllDays，同服务端 resolveHistoryRetention 打开清理时的口径；不能用时为 undefined，服务端这次不清理）。
 */
export function retentionRulesOf(section: unknown): { days: number; historyDays: number | undefined } {
  const keepAllDays = at(section, ['history', 'keepAllDays'])
  const history = resolveHistoryRetention({ cleanupOldVersions: true, keepAllDays: keepAllDays === undefined ? HISTORY_RETENTION_DEFAULTS.keepAllDays : keepAllDays })
  return {
    days: retentionDays(resolveRetentionMs(at(section, ['retention', 'days'])).ms),
    historyDays: history.ok && history.retention.mode === 'cleanup' ? history.retention.keepAllDays : undefined,
  }
}

/** 体检开关 `governance.enabled`：只在配置文件里改，不进表单。 */
const GOVERNANCE_ENABLED = ['governance', 'enabled']

/** 设置页只读体检开关来置灰依赖体检的项。取不到时按 schema 默认开着。 */
export function governanceEnabled(section: unknown): boolean {
  return at(section, GOVERNANCE_ENABLED) !== false
}

/** 配置里写的 memoryRoot（空 = 默认位置）。 */
export function configuredRoot(section: unknown): string {
  const root = at(section, ['memoryRoot'])
  return typeof root === 'string' ? root : ''
}

/** 记忆页、右侧栏等界面用到的配置项（配置段的子集，值已按 schema 带上默认值）。 */
export interface PluginConfig {
  snapshotTokenBudget: number
  snapshotOverflow: (typeof OVERFLOW_MODES)[number]
  governanceEnabled: boolean
  globalPromoteTarget: (typeof PROMOTE_TARGETS)[number]
  accent: (typeof ACCENTS)[number]
  /** 我加的类型和改过的预设（配置 customTypes），界面只用到显示名。 */
  customTypes: Readonly<Record<string, { label: string }>>
  /** 记忆查看的分组切换里出不出「时间线」（实验）；缺省按开。 */
  isTimelineEnabled?: boolean
}

/** 配置段 → 界面用到的几项；结构不对为 undefined。和表单字段读同一套路径、认同一套取值。 */
export function toPluginConfig(section: unknown): PluginConfig | undefined {
  const budget = at(section, PATHS.budget)
  const overflow = at(section, PATHS.overflow)
  const enabled = at(section, GOVERNANCE_ENABLED)
  const target = at(section, PATHS.promoteTarget)
  if (typeof budget !== 'number' || !isOneOf(OVERFLOW_MODES, overflow) || typeof enabled !== 'boolean' || !isOneOf(PROMOTE_TARGETS, target)) return undefined
  // 主题色只管外观：取不到或不认识时按默认主题色，不让整份配置作废
  const accent = oneOf(ACCENTS, at(section, PATHS.accent), DEFAULTS.accent)
  // 类型名同理：只收带字符串名字的条目，坏条目按没改名显示
  const types = at(section, ['customTypes'])
  const customTypes = typeof types === 'object' && types !== null
    ? Object.fromEntries(Object.entries(types).flatMap(([name, type]) => {
      const label = at(type, ['label'])
      return typeof label === 'string' && label !== '' ? [[name, { label }]] : []
    }))
    : {}
  const isTimelineEnabled = booleanOr(at(section, PATHS.timelineView), DEFAULTS.timelineView)
  return { snapshotTokenBudget: budget, snapshotOverflow: overflow, governanceEnabled: enabled, globalPromoteTarget: target, accent, customTypes, isTimelineEnabled }
}

/** 正整数文本 → 数字；不是正整数为 undefined。 */
export function parsePositiveInt(text: string): number | undefined {
  const trimmed = text.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const n = Number(trimmed)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

function sameType(a: CustomType | undefined, b: CustomType | undefined): boolean {
  return a !== undefined && b !== undefined && (Object.keys(b) as (keyof CustomType)[]).every(k => a[k] === b[k])
    && Object.keys(a).length === Object.keys(b).length
}

function sameOverride(a: BuiltinTypeOverride | undefined, b: BuiltinTypeOverride): boolean {
  return a !== undefined && Object.keys(a).length === Object.keys(b).length && BUILTIN_OVERRIDE_FIELDS.every(k => a[k] === b[k])
}

export const SEMANTIC_FIELDS = ['semanticEnabled', 'semanticBaseUrl', 'semanticModel', 'semanticDimensions'] as const

/** 向量文件实际的维度和请求带没带维度参数（semantic-state 的 vector）。 */
export type SemanticVector = NonNullable<SemanticState['vector']>

/** 向量维度框里的文字 → 要写进配置的数：空着是 0，不是正整数为 undefined。 */
export function parseDimensions(text: string): number | undefined {
  return text.trim() === '' ? 0 : parsePositiveInt(text)
}

/**
 * 没动过维度时框里显示的内容，也是判断改没改的基准：存过的照存的写；没设过、草稿里地址和模型也没换时，
 * 正在用的向量文件是带着维度参数算的就写它的维度，免得用户以为用的是模型自己的维度；其余是空的。
 */
export function shownDimensions(saved: SettingsFields, draft: SettingsFields, vector: SemanticVector | undefined): string {
  if (saved.semanticDimensions !== undefined) return saved.semanticDimensions
  const isSameModel = draft.semanticBaseUrl.trim() === saved.semanticBaseUrl.trim() && draft.semanticModel.trim() === saved.semanticModel.trim()
  return isSameModel && vector?.isRequested === true ? String(vector.dimensions) : ''
}

/** 草稿里的维度和框里原来显示的不同。没设过的人填了又删掉不算改：写了 0 会换文件重算。 */
export function isDimensionsChanged(saved: SettingsFields, draft: SettingsFields, vector: SemanticVector | undefined): boolean {
  return draft.semanticDimensions !== undefined
    && parseDimensions(draft.semanticDimensions) !== parseDimensions(shownDimensions(saved, draft, vector))
}

/**
 * 语义检索那几项哪一项不能存：地址填了就要合要求（http、https，不带用户名密码、查询串和片段）；开启时地址、模型都不能空着；维度只能是正整数或空着。
 * 改了这几项而有一项不能存时，保存锁住（buildOps 返回 undefined）。
 */
export function semanticProblem(f: Pick<SettingsFields, (typeof SEMANTIC_FIELDS)[number]>): 'baseUrl' | 'model' | 'dimensions' | undefined {
  const url = f.semanticBaseUrl.trim()
  if ((url !== '' || f.semanticEnabled) && parseEmbeddingUrl(url) === undefined) return 'baseUrl'
  if (f.semanticEnabled && f.semanticModel.trim() === '') return 'model'
  if (parseDimensions(f.semanticDimensions ?? '') === undefined) return 'dimensions'
  return undefined
}

/**
 * 草稿 → 一次提交的操作。只写和已存值不同的字段；scenes、customTypes 按键 set / unset，不整段覆盖
 * （宿主 unset 字典里的键时从 schema 默认值起算再删，删掉的出厂场景不会被补回）。
 * 上限草稿不合法时返回 undefined（调用方不提交）。
 * @param counts 各类型的记忆条数，只用来算没存过时重要记忆类型的缺省（focusTypesIn）；不给按还没读到。
 * @param vector 正在用的向量文件，只用来算没设过维度时框里原来显示什么（shownDimensions）；不给按还没读到。
 */
export function buildOps(saved: SettingsFields, draft: SettingsFields, counts?: MemoryCounts, vector?: SemanticVector): ConfigPathOp[] | undefined {
  const ops: ConfigPathOp[] = []
  const isNewDimensions = isDimensionsChanged(saved, draft, vector)
  if (SEMANTIC_FIELDS.some(key => key === 'semanticDimensions' ? isNewDimensions : draft[key] !== saved[key]) && semanticProblem(draft) !== undefined) return undefined
  for (const key of Object.keys(PATHS) as (keyof typeof PATHS)[]) {
    if (draft[key] === saved[key]) continue
    if (key === 'semanticBaseUrl' || key === 'semanticModel') {
      if (draft[key].trim() !== saved[key]) ops.push({ op: 'set', path: PATHS[key], value: draft[key].trim() })
      continue
    }
    if (key === 'semanticDimensions') {
      if (isNewDimensions) ops.push({ op: 'set', path: PATHS[key], value: parseDimensions(draft.semanticDimensions ?? '') })
      continue
    }
    if (key === 'budget') {
      const n = parsePositiveInt(draft.budget)
      if (n === undefined) return undefined
      if (String(n) !== saved.budget) ops.push({ op: 'set', path: PATHS.budget, value: n })
      continue
    }
    ops.push({ op: 'set', path: PATHS[key], value: draft[key] })
  }
  for (const [name, type] of Object.entries(draft.customTypes)) {
    if (!sameType(saved.customTypes[name], type)) ops.push({ op: 'set', path: ['customTypes', name], value: type })
  }
  for (const name of Object.keys(saved.customTypes)) {
    if (!(name in draft.customTypes)) ops.push({ op: 'unset', path: ['customTypes', name] })
  }
  for (const [name, days] of Object.entries(draft.builtinDecayDays)) {
    if (saved.builtinDecayDays[name] !== days) ops.push({ op: 'set', path: ['builtinDecayDays', name], value: days })
  }
  for (const name of Object.keys(saved.builtinDecayDays)) {
    if (!Object.hasOwn(draft.builtinDecayDays, name)) ops.push({ op: 'unset', path: ['builtinDecayDays', name] })
  }
  for (const [name, override] of Object.entries(draft.builtinTypeOverrides)) {
    if (!sameOverride(saved.builtinTypeOverrides[name], override)) ops.push({ op: 'set', path: ['builtinTypeOverrides', name], value: override })
  }
  for (const name of Object.keys(saved.builtinTypeOverrides)) {
    if (!Object.hasOwn(draft.builtinTypeOverrides, name)) ops.push({ op: 'unset', path: ['builtinTypeOverrides', name] })
  }
  if (isFocusTypesChanged(saved, draft, counts)) ops.push({ op: 'set', path: DREAMS_FOCUS_PATH, value: [...focusTypesIn(draft, counts)] })
  if (!sameSet(saved.removedPresets, draft.removedPresets)) {
    ops.push({ op: 'set', path: ['removedPresetTypes'], value: PRESET_TYPE_NAMES.filter(name => draft.removedPresets.includes(name)) })
  }
  const scenes = sceneChanges(saved.scenes, draft.scenes)
  for (const id of [...scenes.added, ...scenes.edited]) {
    ops.push({ op: 'set', path: ['scenes', id], value: { label: draft.scenes[id]!.label, types: [...draft.scenes[id]!.types] } })
  }
  for (const id of scenes.removed) ops.push({ op: 'unset', path: ['scenes', id] })
  return ops
}

/** 自建类型的改动，按中文名汇总（保存确认弹窗用）：修改、新增取草稿里的名字，删除取已存的。改过的预设不算，见 presetTypeChanges。 */
export function customTypeChanges(saved: SettingsFields['customTypes'], draft: SettingsFields['customTypes']):
  { added: string[]; edited: string[]; removed: string[] } {
  const added: string[] = []
  const edited: string[] = []
  for (const [name, type] of Object.entries(draft)) {
    if (isPresetType(name)) continue
    if (!(name in saved)) added.push(type.label)
    else if (!sameType(saved[name], type)) edited.push(type.label)
  }
  const removed = Object.entries(saved).filter(([name]) => !isPresetType(name) && !(name in draft)).map(([, type]) => type.label)
  return { added, edited, removed }
}

/** 预设类型的改动（英文名，保存确认弹窗用）：改了定义、恢复默认、删除、恢复。删掉和恢复的不再算改没改定义。 */
export function presetTypeChanges(saved: Pool, draft: Pool): { edited: string[]; reset: string[]; removed: string[]; restored: string[] } {
  const parts = { edited: [] as string[], reset: [] as string[], removed: [] as string[], restored: [] as string[] }
  for (const name of PRESET_TYPE_NAMES) {
    const wasRemoved = saved.removedPresets.includes(name)
    const isRemoved = draft.removedPresets.includes(name)
    if (isRemoved !== wasRemoved) {
      (isRemoved ? parts.removed : parts.restored).push(name)
      continue
    }
    if (isRemoved) continue
    const before = isPresetTypeEdited(name, saved.customTypes)
    const after = isPresetTypeEdited(name, draft.customTypes)
    if (after && (!before || !sameType(saved.customTypes[name], draft.customTypes[name]))) parts.edited.push(name)
    else if (before && !after) parts.reset.push(name)
  }
  return parts
}

/** 一类通用类型这次怎么变的（保存确认框那一行逐类写一种）。 */
export type BuiltinTypeChange =
  | { name: BuiltinTypeName; kind: 'reset' | 'edited' }
  | { name: BuiltinTypeName; kind: 'period'; from: number | null; to: number | null }

/**
 * 通用类型的改动，按类型顺序：改完和出厂完全一样的是恢复默认；否则五个字段有变化的是改了；否则只有周期变了，带前后天数。
 */
export function builtinTypeChanges(saved: SettingsFields, draft: SettingsFields): BuiltinTypeChange[] {
  return BUILTIN_TYPE_NAMES.flatMap((name): BuiltinTypeChange[] => {
    const before = builtinTypeOf(saved, name)
    const after = builtinTypeOf(draft, name)
    if (sameType(before, after)) return []
    if (!isBuiltinTypeEdited(draft, name)) return [{ name, kind: 'reset' }]
    if (BUILTIN_OVERRIDE_FIELDS.some(field => before[field] !== after[field])) return [{ name, kind: 'edited' }]
    return [{ name, kind: 'period', from: before.decayDays, to: after.decayDays }]
  })
}

// —— 自定义类型 ——

/** 弹层草稿：选择项未选时为空串，确认周期是原文。 */
export interface CustomTypeDraft {
  name: string
  label: string
  description: string
  whenToSave: string
  howToUse: string
  recall: CustomType['recall'] | ''
  governancePriority: CustomType['governancePriority'] | ''
  decayDays: string
}

export type CustomTypeError = 'required' | 'name-format' | 'name-builtin' | 'name-removed-preset' | 'name-taken' | 'name-pending' | 'label-taken' | 'decay-invalid'

/** 新增类型的初始草稿：召回方式、治理优先级预选「搜索」「中」，分段控件打开就有选中项。 */
export const EMPTY_TYPE_DRAFT: CustomTypeDraft = {
  name: '', label: '', description: '', whenToSave: '', howToUse: '', recall: 'search', governancePriority: 'medium', decayDays: '',
}

/** 从一类现有定义预填的草稿：两个选择项一定有值。通用类型的表单只用它（档位只会换成另一档，不会变回未选）。 */
export type FilledTypeDraft = CustomTypeDraft & Pick<CustomType, 'recall' | 'governancePriority'>

export function draftOf(name: string, type: CustomType): FilledTypeDraft {
  return { name, ...type, howToUse: type.howToUse ?? '', decayDays: type.decayDays === null ? '' : String(type.decayDays) }
}

/**
 * 校验类型表单草稿。英文名：小写字母和连字符（types.ts 的类型标识符约定），不与内置类型、taken.names 重名，
 * 不占用迁移中的原名（旧记忆保存后才迁走）；中文名去掉首尾空白后不与 taken.labels 重复。退役类型不算重名：同名自建就是新类型。
 * @param taken names：预设和其他自建类型的英文名（编辑预设时不含它自己）；labels：类型池里其他类型的中文名（含删掉的预设）；
 *   pending：迁移中的原名（见 pendingNames）；removedPresets：删掉的预设（名字仍占着，单独提示能恢复）。
 */
export function validateTypeDraft(draft: CustomTypeDraft, taken: {
  names: readonly string[]; labels: readonly string[]; pending?: readonly string[]; removedPresets?: readonly string[]
}):
  { ok: true; name: string; type: CustomType } | { ok: false; errors: Partial<Record<keyof CustomTypeDraft, CustomTypeError>> } {
  const errors: Partial<Record<keyof CustomTypeDraft, CustomTypeError>> = {}
  const name = draft.name.trim()
  if (name === '') errors.name = 'required'
  else if (!/^[a-z]+(?:-[a-z]+)*$/.test(name)) errors.name = 'name-format'
  else if ((BUILTIN_TYPE_NAMES as readonly string[]).includes(name)) errors.name = 'name-builtin'
  else if (taken.removedPresets?.includes(name) === true) errors.name = 'name-removed-preset'
  else if (taken.names.includes(name)) errors.name = 'name-taken'
  else if (taken.pending?.includes(name) === true) errors.name = 'name-pending'
  if (draft.label.trim() !== '' && taken.labels.some(label => label.trim() === draft.label.trim())) errors.label = 'label-taken'
  for (const key of ['label', 'description', 'whenToSave', 'recall', 'governancePriority'] as const) {
    if (draft[key].trim() === '') errors[key] = 'required'
  }
  const decayDays = parsePeriodText(draft.decayDays, true)
  if (decayDays === undefined) errors.decayDays = 'decay-invalid'
  if (Object.keys(errors).length > 0 || draft.recall === '' || draft.governancePriority === '' || decayDays === undefined) {
    return { ok: false, errors }
  }
  const howToUse = draft.howToUse.trim()
  return {
    ok: true,
    name,
    type: {
      label: draft.label.trim(), description: draft.description.trim(), whenToSave: draft.whenToSave.trim(),
      ...(howToUse === '' ? {} : { howToUse }),
      recall: draft.recall, decayDays, governancePriority: draft.governancePriority,
    },
  }
}

/**
 * 校验通用类型的表单草稿（不走 validateTypeDraft：它对通用类型名必报重名）。说明、什么时候记去掉首尾空白后必填；
 * 确认周期出厂有的不能留空，出厂没有的能留空。中文名、英文名只读，取出厂的。通过时给这一类的完整定义，五个文字字段去掉首尾空白。
 */
export function validateBuiltinTypeDraft(name: BuiltinTypeName, draft: FilledTypeDraft):
  { ok: true; type: CustomType } | { ok: false; errors: Partial<Record<keyof CustomTypeDraft, CustomTypeError>> } {
  const factory = TYPE_DEFINITIONS[name]
  const errors: Partial<Record<keyof CustomTypeDraft, CustomTypeError>> = {}
  for (const key of ['description', 'whenToSave'] as const) {
    if (draft[key].trim() === '') errors[key] = 'required'
  }
  const decayDays = parsePeriodText(draft.decayDays, factory.decayDays === null)
  if (decayDays === undefined) return { ok: false, errors: { ...errors, decayDays: 'decay-invalid' } }
  if (Object.keys(errors).length > 0) return { ok: false, errors }
  return {
    ok: true,
    type: {
      label: factory.label, description: draft.description.trim(), whenToSave: draft.whenToSave.trim(), howToUse: draft.howToUse.trim(),
      recall: draft.recall, decayDays, governancePriority: draft.governancePriority,
    },
  }
}
