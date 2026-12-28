import { lstatSync, readFileSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { absolutePath, createContractFile, parseContract, readContractDir, readContractFile, readFailure, writeContractFile, type ContractRead } from './contract-file.ts'
import { STATE_DIR, pathDigest } from './paths.ts'
import { folderPresence } from './project-folder.ts'
import { errnoCode } from './state-files.ts'

/**
 * 记忆根 `.state/` 下几个宿主共用的文件，各宿主的插件都按这里的位置和格式读写。发出去之后就难改：加字段不用动格式，
 * 必填项和已有字段的含义不能动。每样都带自己的 `version`，这一版只认 1。
 */

const FORMAT_FILE = 'format.json'
const HOSTS_DIR = 'hosts'
const SETTINGS_DIR = 'settings'
const ROOT_SETTINGS_FILE = 'root.json'
const REGISTRIES_DIR = 'registries'

/**
 * 格式版本（`.state/format.json`）：读、写这个记忆根至少要认到第几版格式，管记忆文件、侧表和待决账本。
 * 文件不在就是第 1 版。
 */
const formatVersionSchema = z.looseObject({
  version: z.literal(1),
  read: z.number(),
  write: z.number(),
})
export type FormatVersion = z.infer<typeof formatVersionSchema>

/** 这一版插件认到第几版格式：`read`、`write` 比它大，就是更新的版本升级过这个记忆根。 */
export const SUPPORTED_FORMAT_VERSION = 1

/** 格式版本文件的位置：报错文案里要给出它。 */
export const formatVersionPath = (memoryRoot: string) => join(memoryRoot, STATE_DIR, FORMAT_FILE)

/** 同步读：装配时要在建任何存储对象之前就知道结果。 */
export function readFormatVersion(memoryRoot: string): ContractRead<FormatVersion> {
  const path = formatVersionPath(memoryRoot)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    const failure = readFailure(err)
    // 软链接指向的东西不在时也报 ENOENT：链接还在，不能当成第 1 版
    if (failure.kind === 'missing' && lstatSync(path, { throwIfNoEntry: false }) !== undefined) return { kind: 'unreadable', error: err as Error }
    return failure
  }
  return parseContract(text, formatVersionSchema)
}

/** 格式更新时排查用的细节，放进报错的 cause。 */
const newerFormat = (path: string, { read, write }: FormatVersion) => new Error(`格式版本文件要求 read ${read}、write ${write}，这一版认到 ${SUPPORTED_FORMAT_VERSION}：${path}`)

/**
 * 启动时认一次格式版本，不认识就抛错，由宿主停用整个插件。要在建任何存储对象之前调：库的版本对不上时会删掉重建。
 * 文件不在就是第 1 版，照常往下走。
 */
export function assertFormatSupported(memoryRoot: string): void {
  const format = readFormatVersion(memoryRoot)
  if (format.kind === 'missing') return
  const path = formatVersionPath(memoryRoot)
  if (format.kind === 'unreadable') {
    // 更新的版本写的也会落在这里（文件自己的 version 更高），所以先让用户升级，免得当成坏文件删掉
    throw new Error(`记忆库的格式版本文件读不出来，请升级本插件；升级后仍然这样，请检查这个文件的读取权限：${path}`, { cause: format.error })
  }
  if (Math.max(format.value.read, format.value.write) > SUPPORTED_FORMAT_VERSION) {
    throw new Error('这个记忆库已经被更新版本的插件升级，请升级本插件。', { cause: newerFormat(path, format.value) })
  }
}

/**
 * 每个顶层写入段开头认一次格式版本，这一版写不了就抛错、这一段不写：插件常驻时，记忆根可能在运行中被更新的版本升级。
 * 只看 write；读写都认的是启动时那次（assertFormatSupported）。文件不在就是第 1 版。
 */
export function assertFormatWritable(memoryRoot: string): void {
  const format = readFormatVersion(memoryRoot)
  if (format.kind === 'missing') return
  const path = formatVersionPath(memoryRoot)
  if (format.kind === 'unreadable') {
    throw new Error(`记忆库的格式版本文件读不出来，这次没有保存。请升级本插件；升级后仍然这样，请检查这个文件的读取权限：${path}`, { cause: format.error })
  }
  if (format.value.write > SUPPORTED_FORMAT_VERSION) {
    throw new Error('这个记忆库已经被更新版本的插件升级，这次没有保存。请重启 DeepSeek Harness 并升级本插件。', { cause: newerFormat(path, format.value) })
  }
}

export async function writeFormatVersion(memoryRoot: string, value: FormatVersion): Promise<void> {
  await writeContractFile(formatVersionPath(memoryRoot), value)
}

/**
 * 宿主自述（`.state/hosts/<宿主名>.json`）：写这个记忆根的宿主各写各的一份。文件在就算这个宿主登记过，所以除了版本都可缺。
 * - usesGlobal：DSH 以外的宿主用不用全局记忆，用户接入时写下。读不到这一项、读不到整份，都当不用，也不自动补写。DSH 不写这一项。
 */
const hostDescriptionSchema = z.looseObject({
  version: z.literal(1),
  host: z.string().optional(),
  pluginVersion: z.string().optional(),
  usesGlobal: z.boolean().optional(),
})
export type HostDescription = z.infer<typeof hostDescriptionSchema>

/** DSH 的宿主名：宿主自述的文件名、各样里「谁写的」都用它。写成别的，DSH 会被当成另一个宿主。 */
export const DSH_HOST = 'dsh'

/** 宿主自述的位置：报错文案里要给出它。 */
export const hostDescriptionPath = (memoryRoot: string, host: string) => join(memoryRoot, STATE_DIR, HOSTS_DIR, `${host}.json`)

export async function readHostDescription(memoryRoot: string, host: string): Promise<ContractRead<HostDescription>> {
  return readContractFile(hostDescriptionPath(memoryRoot, host), hostDescriptionSchema)
}

export async function writeHostDescription(memoryRoot: string, host: string, value: HostDescription): Promise<void> {
  await writeContractFile(hostDescriptionPath(memoryRoot, host), value)
}

/** 本来就没有也算删成。 */
export async function deleteHostDescription(memoryRoot: string, host: string): Promise<void> {
  await rm(hostDescriptionPath(memoryRoot, host), { force: true })
}

/** 登记过的宿主名：目录里有谁的文件就算谁，不看内容，坏了的也算。目录不在就是一个都没有。 */
export async function listHosts(memoryRoot: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(join(memoryRoot, STATE_DIR, HOSTS_DIR))
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return []
    throw err
  }
  return names.filter(name => name.endsWith('.json')).map(name => name.slice(0, -'.json'.length))
}

/**
 * 共享设置（`.state/settings/root.json`）：跟着记忆根走的设置，由管设置的那一方整份重写。
 * - writtenBy：这一份是谁写的。几个 Profile 各有各的设置时，文件里是最后写的那一份。
 * - values：键名和层级跟插件配置一样，每个键都可缺，写的是没规整过的原值。取值用 sharedSetting，不直接读。
 */
const sharedSettingsSchema = z.looseObject({
  version: z.literal(1),
  writtenBy: z.looseObject({
    host: z.string().optional(),
    instance: z.string().optional(),
    profile: z.string().optional(),
    pluginVersion: z.string().optional(),
  }).optional(),
  values: z.looseObject({}),
})
export type SharedSettings = z.infer<typeof sharedSettingsSchema>

const sharedSettingsPath = (memoryRoot: string) => join(memoryRoot, STATE_DIR, SETTINGS_DIR, ROOT_SETTINGS_FILE)

export async function readSharedSettings(memoryRoot: string): Promise<ContractRead<SharedSettings>> {
  return readContractFile(sharedSettingsPath(memoryRoot), sharedSettingsSchema)
}

export async function writeSharedSettings(memoryRoot: string, value: SharedSettings): Promise<void> {
  await writeContractFile(sharedSettingsPath(memoryRoot), value)
}

/** 只创建、不覆盖：已经有一份（哪怕坏了）就一个字节不动，返回 false。 */
export async function createSharedSettings(memoryRoot: string, value: SharedSettings): Promise<boolean> {
  return createContractFile(sharedSettingsPath(memoryRoot), value)
}

/**
 * 从共享设置里取一项，key 是配置的键名，层级用点隔开（`retention.days`）。缺了只算这一项读不到，别的照用；
 * 使用方不能拿缺省值顶上：缺的可能是别的版本没写，用户设的值不一定是缺省值。
 */
export function sharedSetting(settings: SharedSettings, key: string): Exclude<ContractRead<unknown>, { kind: 'missing' }> {
  let value: unknown = settings.values
  for (const part of key.split('.')) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, part)) {
      return { kind: 'unreadable', error: new Error(`共享设置里没有 ${key} 这一项`) }
    }
    value = (value as Record<string, unknown>)[part]
  }
  return { kind: 'valid', value }
}

/**
 * 登记清单（`.state/registries/<实例标识>.json`）：一个宿主实例登记了哪些工作区，是那台机器上的快照，能重新生成。
 * - instance：实例标识，也是文件名。
 * - home：这个实例的数据目录；localStateDir：这个记忆根在那台机器上的状态目录。都是绝对路径，用来认这份清单是不是本机的（见 registryPresence）。
 * - bindsWorkspaces：这个实例给不给工作区建对照（工作区用哪个项目键）。
 * - workspaces：一个都没登记是空数组，和没有清单是两回事；两个工作区的主文件夹可以相同。
 */
const registryFileSchema = z.looseObject({
  version: z.literal(1),
  instance: z.string(),
  host: z.string().optional(),
  pluginVersion: z.string().optional(),
  home: absolutePath,
  localStateDir: absolutePath,
  bindsWorkspaces: z.boolean(),
  workspaces: z.array(z.looseObject({ id: z.string(), mainFolder: z.string() })),
})
export type RegistryFile = z.infer<typeof registryFileSchema>

const registryFilePath = (memoryRoot: string, instance: string) => join(memoryRoot, STATE_DIR, REGISTRIES_DIR, `${instance}.json`)

export async function readRegistryFile(memoryRoot: string, instance: string): Promise<ContractRead<RegistryFile>> {
  return readContractFile(registryFilePath(memoryRoot, instance), registryFileSchema)
}

/** 这个记忆根上的全部登记清单，读不出的单列路径。在不在本机有效另问 registryPresence。 */
export async function listRegistryFiles(memoryRoot: string): Promise<{ registries: RegistryFile[]; unreadable: string[] }> {
  const { values, unreadable } = await readContractDir(join(memoryRoot, STATE_DIR, REGISTRIES_DIR), registryFileSchema)
  return { registries: values, unreadable }
}

export async function writeRegistryFile(memoryRoot: string, value: RegistryFile): Promise<void> {
  await writeContractFile(registryFilePath(memoryRoot, value.instance), value)
}

/** 实例标识：宿主数据目录的摘要，同一个数据目录重启后不变。 */
export function instanceId(dataDir: string): string {
  return pathDigest(dataDir)
}

/**
 * 一份登记清单在本机算不算有效。记忆根可能是从别的机器复制来的，里面的清单跟着过来，却再也没有人更新。
 * - valid：数据目录和本机状态目录都在；
 * - missing：数据目录真的不在了，或者它在、本机状态目录不在（这台机器上没用它打开过这个记忆根）。当作没有这份清单；
 * - unmounted：数据目录的上级也不在，可能是盘没挂载，不能当作没有。
 */
export async function registryPresence(registry: Pick<RegistryFile, 'home' | 'localStateDir'>): Promise<'valid' | 'missing' | 'unmounted'> {
  const home = await folderPresence(registry.home)
  if (home === 'unmounted') return 'unmounted'
  return home === 'present' && await folderPresence(registry.localStateDir) === 'present' ? 'valid' : 'missing'
}
