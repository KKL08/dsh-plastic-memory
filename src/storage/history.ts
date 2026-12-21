import type { Dirent } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rm, rmdir, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDateMs, mergedIntoOf, type MemoryRecord, type MergedInto } from '../record-schema.ts'
import { hasSecret } from '../secrets.ts'
import { GLOBAL_SCOPE_KEY, scopeOfLedger, type Scope } from '../scope.ts'
import { linkExclusive } from './exclusive-link.ts'
import { decodeFile, encodeRecord, type FileLocation } from './frontmatter.ts'
import { HISTORY_DIR } from './paths.ts'
import { renameFile } from '../rename-file.ts'
import { TMP_SUFFIX_RE, type AbandonedTmpCheck } from './stale-tmp.ts'
import type { LocatedRecord } from './table.ts'

/** 一个历史版本由哪几次写入形成：第一项是留档的那次，后面是合并窗口里并进来的。撤销按快照 id 认是哪一次。 */
export interface VersionWrite {
  op: string
  at: number
  /** 那次写入的改前快照。 */
  snapshot?: string
  /** 那次写入给的变化原因。 */
  reason?: string
}

/** 一条记忆在一段时间里的样子：状态变化前的整条记录原样留着，id 还是状态页的 id。 */
export interface HistoryVersion {
  versionId: string
  record: MemoryRecord
  /** 原文件里这一版不认识的键，原样带着。 */
  extras: Record<string, unknown>
  /** 这一版从什么时候起是当前版、到什么时候被换掉。 */
  startedAt: number
  endedAt: number
  /** 版本种类：开放取值，取值见下面几个 *_VERSION 常量。 */
  kind: string
  /** 留档的那次写入出自哪个会话：合并窗口只对同一个会话开。后台写入没有。 */
  sessionId?: string
  writes: VersionWrite[]
  /**
   * 并进来的版本：原来那条记忆的 id 和作用域键（版本里的记录还是它）。自己的版本没有这两项。放进来时写进文件；
   * 没写的（解析不了、以前原样搬来的）读出时按记录 id 和所在目录对不上来认。
   */
  mergedFrom?: string
  mergedFromScope?: string
}

export const STATE_CHANGE_VERSION = 'state-change'
/** 并成版本时，旧状态那条记忆本身成的一版。 */
export const MERGED_VERSION = 'merged'
/** 记忆梦境按出处补回的过去状态：内容取自会话里用户的原话，不是旧记录的原样副本。 */
export const RECOVERED_VERSION = 'recovered'
/** 替换（replace）留下的版本：改前整条原样，但它当时成不成立没有核实过。 */
export const REPLACED_VERSION = 'replaced'

/** 记忆文件所在的那一层：历史版本跟着它放。 */
export interface HistoryLayer { dir: string; loc: FileLocation }

export function layerOf(found: Pick<LocatedRecord, 'dir' | 'record'>): HistoryLayer {
  const { scope, workspacePath } = found.record
  return { dir: found.dir, loc: scope === 'workspace' && workspacePath !== undefined ? { scope, workspacePath } : { scope: 'global' } }
}

/**
 * 物理删除一条并成了别的记忆的版本的记忆之前，把它自己这一版放到去向那条名下；它更早的历史不搬，随它一起删。
 * 去向是「合并」的、含密钥的什么都不放（versionToPlace，判的是调用方读到的这份当前内容）。
 * locate 给出去向那条所在的层：按记下的作用域找，确定那里没有再到全局找一次（期间被提升）；都确定没有就不放。能重复执行。
 * locate 分不出「没有」和「读不出」时要抛错：读不出不能当成没有，这条这次不清。
 */
export async function carryMergedHistory(
  history: VersionHistory, record: MemoryRecord, locate: (id: string, scope: Scope) => Promise<HistoryLayer | undefined>,
): Promise<void> {
  // 在找去向那条之前判：含密钥的不留这一版，也就不必等去向那条读得出
  const into = versionToPlace(record)
  if (into === undefined) return
  const exact = scopeOfLedger(into.scopeKey)
  const home = (await locate(into.id, exact)) ?? (exact.kind === 'global' ? undefined : await locate(into.id, { kind: 'global' }))
  if (home === undefined) return
  // 排他地放，上次放到一半留下的同一版不会多出来
  await history.place(home, into.id, versionOfMerged(record))
}

/**
 * 这条记忆物理删除时会不会把它自己这一版放到去向那条名下：去向是「并成版本」、内容不含密钥（疑似、高危两级都算）时给出去向，否则 undefined。
 * 物理删除（carryMergedHistory）和读历史时虚拟列出（historyWithMerged）共用这一个判定，列出来的就是会放过去的。
 */
export function versionToPlace(record: MemoryRecord): MergedInto | undefined {
  const into = mergedIntoOf(record)
  return into?.as === 'version' && !hasSecret(record) ? into : undefined
}

const scopeKeyOfRecord = (r: Pick<MemoryRecord, 'scope' | 'workspacePath'>) => (r.scope === 'global' ? GLOBAL_SCOPE_KEY : r.workspacePath ?? '')

/** 并成版本的那条记忆本身成的一版：内容是它软删之前的样子，起点是它的状态起点，终点是并入时定好的。版本 id 由调用方按占名情况给。 */
export function versionOfMerged(record: MemoryRecord): HistoryVersion {
  const { deletedAt, mergedInto: _mergedInto, ...rest } = record
  const endedAt = mergedIntoOf(record)?.endedAt ?? deletedAt ?? record.updatedAt
  return {
    versionId: newVersionId(endedAt, []), record: { ...rest, status: 'active' }, extras: {},
    startedAt: record.stateSince ?? record.createdAt, endedAt, kind: MERGED_VERSION, writes: [], mergedFrom: record.id, mergedFromScope: scopeKeyOfRecord(record),
  }
}

/**
 * 一条记忆在一层里列出的历史版本。isComplete 为假时 versions 只是读到的那几版：目录列不出（不存在以外的错误），
 * 或有版本文件读不出、解析不了。目录不存在是「没有历史」，isComplete 为真。读不全时不能据此下「没有某一版」的结论。
 */
export interface VersionListing {
  /** 按结束时间从早到晚。 */
  versions: HistoryVersion[]
  isComplete: boolean
}

/** 按版本标识读一版：found 读到了；missing 这一层没有这个文件；unreadable 文件在，但读不出或解析不了。 */
export type VersionRead =
  | { kind: 'found'; version: HistoryVersion }
  | { kind: 'missing' }
  | { kind: 'unreadable' }

/** 一条记忆的历史版本。写都在调用方的写入段里做，这里不加锁；读（list、versionIds、read、countVersions）在写入段外也能调。 */
export interface VersionHistory {
  /** 按结束时间从早到晚。读不出的版本文件跳过，isComplete 记下读没读全。 */
  list(layer: HistoryLayer, memoryId: string): Promise<VersionListing>
  /**
   * 这一层里这条记忆的版本 id：只列目录、取文件名合 VERSION_FILE_RE 的，不读不解析（读不出的版本文件也在里面）。
   * 按 id 排序就是按结束时间排序（id 由结束时刻生成，同一毫秒的带序号排在后面）。目录不存在为空；列不出（不存在以外的错误）照常抛出。
   */
  versionIds(layer: Pick<HistoryLayer, 'dir'>, memoryId: string): Promise<string[]>
  /**
   * 这一层里这条记忆的版本文件原样的字节（按版本 id 排序），不解析：只比内容同不同的调用方不为解析付开销。
   * 列目录时在、读时已经不在的跳过；别的读不出照常抛出。
   */
  versionFiles(layer: Pick<HistoryLayer, 'dir'>, memoryId: string): Promise<Array<{ versionId: string; data: Buffer }>>
  /** 读这一层里这条记忆的某一版（只看这一层的这个目录，不找并进来的）。versionId 由调用方先按 VERSION_ID_PATTERN 校验过。 */
  read(layer: HistoryLayer, memoryId: string, versionId: string): Promise<VersionRead>
  /**
   * 这一层里这条记忆有几个版本文件：只列目录、数文件名合 VERSION_FILE_RE 的，不读不解析（读不出的版本文件也算一个）。
   * 目录不存在为 0；目录列不出（不存在以外的错误）为 undefined，调用方不能把它当成 0。
   */
  countVersions(dir: string, memoryId: string): Promise<number | undefined>
  /** 按版本 id 整份写下（已有就换掉）。只用于这条记忆自己的版本。 */
  write(layer: HistoryLayer, version: HistoryVersion): Promise<void>
  /**
   * 把一版排他地放到一条记忆名下（并进来的版本用）：按实际文件名占名，不盖掉已有的文件（读不出的也算占着）。
   * 同名且内容相同是上次放过的，不再放；同名不同内容换一个版本 id。
   */
  place(layer: HistoryLayer, ownerId: string, version: HistoryVersion): Promise<void>
  remove(layer: HistoryLayer, memoryId: string, versionId: string): Promise<void>
  /** 删掉一条记忆在这一层（记忆目录）的全部历史版本。没有就什么都不做。 */
  removeAll(dir: string, memoryId: string): Promise<void>
  /**
   * 把一条记忆的历史版本从一层搬到另一层。目标层已有这条记忆的历史时逐个并进去，排他地占名、不盖掉已有的版本：
   * 同名且内容相同的去掉源头那份，同名不同内容的换一个版本 id。临时文件只删 isAbandoned 判为遗弃的，其余留在源目录；
   * 既不是版本也不是临时文件的名字搬到目标或留在源目录，不删内容不同的。源目录里还留着东西时源目录留着。
   * 能重复执行：源头已经没有就什么都不做；源目录列不出（不存在以外的错误）就抛错，不当成搬完。
   * isAbandoned 由文件表在本次写入段里构造（带着锁状态和时钟）。
   */
  move(fromDir: string, toDir: string, memoryId: string, isAbandoned: AbandonedTmpCheck): Promise<void>
  /**
   * 清一个没有版本文件的历史目录（搬历史留下的）：删掉 isAbandoned 判为遗弃的临时文件，删完是空的就删目录；判不出的、不认识的文件照留。
   * 目录不在就什么都不做；列不出（不存在以外的错误）就抛错。
   */
  dropAbandonedTmp(dir: string, memoryId: string, isAbandoned: AbandonedTmpCheck): Promise<void>
  /** 这一层里有历史版本的记忆 id。 */
  memoryIds(dir: string): Promise<string[]>
}

/** 版本带的变化原因：各次写入给的原因按先后连起来。 */
export function versionReason(version: Pick<HistoryVersion, 'writes'>): string {
  return version.writes.map(w => w.reason?.trim() ?? '').filter(r => r !== '').join('\n')
}

/** 版本 id：结束时刻的 UTC 紧凑写法（到毫秒）；同一毫秒已有版本时加两位序号。 */
export function newVersionId(endedAt: number, taken: readonly string[]): string {
  return freeVersionId(new Date(endedAt).toISOString().replace(/[-:.]/g, ''), taken)
}

/** 版本 id 被占了就在基础写法后面加两位序号；已带序号的按基础写法重新数。 */
export function freeVersionId(versionId: string, taken: readonly string[]): string {
  if (!taken.includes(versionId)) return versionId
  const base = versionId.replace(/-\d{2}$/, '')
  for (let n = 2; ; n++) {
    const id = `${base}-${String(n).padStart(2, '0')}`
    if (!taken.includes(id)) return id
  }
}

export const byVersionEnd = (a: HistoryVersion, b: HistoryVersion) => a.endedAt - b.endedAt || (a.versionId < b.versionId ? -1 : 1)

/** 版本自己的键：写在记录的键后面。读回时从不认识的键里取出来，其余的仍是原文件的。 */
const VERSION_KEYS = ['versionOf', 'versionStartedAt', 'versionEndedAt', 'versionKind', 'versionReason', 'versionSessionId', 'versionWrites', 'versionMergedFrom'] as const

const iso = (ms: number) => new Date(ms).toISOString()
const ms = (value: unknown): number | undefined => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : value instanceof Date ? value.getTime() : NaN
  return isDateMs(parsed) ? parsed : undefined
}
const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined

function readWrites(value: unknown): VersionWrite[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((w: unknown) => {
    if (typeof w !== 'object' || w === null) return []
    const { op, at, snapshot, reason } = w as Record<string, unknown>
    const time = ms(at)
    if (typeof op !== 'string' || time === undefined) return []
    return [{ op, at: time, ...(text(snapshot) !== undefined ? { snapshot: text(snapshot) } : {}), ...(text(reason) !== undefined ? { reason: text(reason) } : {}) }]
  })
}

function encodeVersion(v: HistoryVersion): string {
  const reason = versionReason(v)
  return encodeRecord(v.record, {
    ...v.extras,
    versionOf: v.record.id,
    versionStartedAt: iso(v.startedAt),
    versionEndedAt: iso(v.endedAt),
    versionKind: v.kind,
    ...(reason !== '' ? { versionReason: reason } : {}),
    ...(v.sessionId !== undefined ? { versionSessionId: v.sessionId } : {}),
    versionWrites: v.writes.map(w => ({ ...w, at: iso(w.at) })),
    ...(v.mergedFrom !== undefined && v.mergedFromScope !== undefined ? { versionMergedFrom: { id: v.mergedFrom, scopeKey: v.mergedFromScope } } : {}),
  })
}

/** 解析一个版本文件的原文；解析不了（记录不合法、版本自己的键写坏了）返回 undefined。 */
export function decodeVersion(raw: string, path: string, versionId: string, loc: FileLocation): HistoryVersion | undefined {
  const decoded = decodeFile(raw, { path, loc })
  if (!decoded.ok) return undefined
  const extras = { ...decoded.extras }
  const own: Record<string, unknown> = {}
  for (const key of VERSION_KEYS) {
    own[key] = extras[key]
    delete extras[key]
  }
  const endedAt = ms(own.versionEndedAt)
  const startedAt = ms(own.versionStartedAt)
  if (endedAt === undefined || (own.versionStartedAt !== undefined && startedAt === undefined)) return undefined
  const writes = readWrites(own.versionWrites)
  const sessionId = text(own.versionSessionId)
  // 并入来源写着却解析不了：认不出这一版是不是并进来的，按读不出算，不当成自己的版本
  const from = typeof own.versionMergedFrom === 'object' && own.versionMergedFrom !== null ? own.versionMergedFrom as Record<string, unknown> : {}
  const hasMergedFrom = text(from.id) !== undefined && typeof from.scopeKey === 'string'
  if (own.versionMergedFrom !== undefined && !hasMergedFrom) return undefined
  const mergedFrom = hasMergedFrom ? { mergedFrom: text(from.id)!, mergedFromScope: from.scopeKey as string } : {}
  return {
    ...mergedFrom,
    versionId,
    record: decoded.record,
    extras,
    startedAt: startedAt ?? decoded.record.createdAt,
    endedAt,
    kind: text(own.versionKind) ?? STATE_CHANGE_VERSION,
    ...(sessionId !== undefined ? { sessionId } : {}),
    // 手工放进来的版本没有写入清单：原因按整段留着
    writes: writes.length > 0 || text(own.versionReason) === undefined ? writes : [{ op: '', at: endedAt, reason: text(own.versionReason) }],
  }
}

/**
 * 版本标识的写法：版本文件名去掉 `.md` 的部分。插件写下的是结束时刻的 UTC 紧凑写法加可选的两位序号，
 * 手放进来的文件只要合这个写法也认。检索按版本标识读一版时，入参先按它整段校验，不合的退回，不拼进路径。
 */
export const VERSION_ID_PATTERN = '[0-9A-Za-z-]+'

const VERSION_FILE_RE = new RegExp(`^(${VERSION_ID_PATTERN})\\.md$`)

/** 是不是版本文件的名字（`<版本 id>.md`）：列历史只认这种名字。 */
export function isVersionFileName(name: string): boolean {
  return VERSION_FILE_RE.test(name)
}

/**
 * 目录改名没成，是不是因为目标已经在了。Windows 上目标目录已在时报 EPERM，和真的没有权限是同一个码：目标确实在才算。
 */
async function isTargetTaken(err: unknown, target: string): Promise<boolean> {
  const { code } = err as NodeJS.ErrnoException
  return code === 'ENOTEMPTY' || code === 'EEXIST' || (code === 'EPERM' && await lstat(target).then(() => true, () => false))
}

/** 文件已经不在了（ENOENT）就得到 undefined，别的错误照旧抛出。 */
function ignoreMissing(err: NodeJS.ErrnoException): undefined {
  if (err.code !== 'ENOENT') throw err
  return undefined
}

/** 历史版本落在磁盘上：`<层目录>/.history/<记忆 id>/<版本 id>.md`，内容是改前的整个记忆文件加版本自己的几个键。 */
export class FileVersionHistory implements VersionHistory {
  private dirOf(layer: Pick<HistoryLayer, 'dir'>, memoryId: string): string {
    // 空 id 会落到 `.history/` 本身，删它就删了这一层所有记忆的历史：不收
    if (memoryId === '') throw new Error('历史版本要有记忆 id，空 id 不收')
    // 整段是点的 id（`.`、`..`）编码后还是点，会指回上层目录：点也转掉
    const name = encodeURIComponent(memoryId)
    const dir = join(layer.dir, HISTORY_DIR, /^\.+$/.test(name) ? name.replaceAll('.', '%2E') : name)
    // 删除和搬移只动 `.history/` 下面直接的那一层
    if (dirname(dir) !== join(layer.dir, HISTORY_DIR) || basename(dir) === '') throw new Error(`历史目录不在 ${HISTORY_DIR}/ 下面：${dir}`)
    return dir
  }

  async list(layer: HistoryLayer, memoryId: string): Promise<VersionListing> {
    const dir = this.dirOf(layer, memoryId)
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (err) {
      return { versions: [], isComplete: (err as NodeJS.ErrnoException).code === 'ENOENT' }
    }
    const versions: HistoryVersion[] = []
    let isComplete = true
    for (const name of names) {
      const versionId = VERSION_FILE_RE.exec(name)?.[1]
      if (versionId === undefined) continue
      const read = await this.read(layer, memoryId, versionId)
      if (read.kind === 'found') versions.push(read.version)
      else isComplete = false
    }
    return { versions: versions.sort(byVersionEnd), isComplete }
  }

  async read(layer: HistoryLayer, memoryId: string, versionId: string): Promise<VersionRead> {
    const path = join(this.dirOf(layer, memoryId), `${versionId}.md`)
    let raw: string
    try {
      raw = await readFile(path, 'utf8')
    } catch (err) {
      return { kind: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' }
    }
    const version = decodeVersion(raw, path, versionId, layer.loc)
    if (version === undefined) return { kind: 'unreadable' }
    // 原样搬来的版本可能没写来源，按记录 id 补认。
    return { kind: 'found', version: version.mergedFrom !== undefined || version.record.id === memoryId ? version : { ...version, mergedFrom: version.record.id } }
  }

  async versionIds(layer: Pick<HistoryLayer, 'dir'>, memoryId: string): Promise<string[]> {
    const names = await readdir(this.dirOf(layer, memoryId)).catch(ignoreMissing) ?? []
    return names.flatMap(name => VERSION_FILE_RE.exec(name)?.[1] ?? []).sort()
  }

  async versionFiles(layer: Pick<HistoryLayer, 'dir'>, memoryId: string): Promise<Array<{ versionId: string; data: Buffer }>> {
    const dir = this.dirOf(layer, memoryId)
    const ids = await this.versionIds(layer, memoryId)
    const read = await Promise.all(ids.map(versionId => readFile(join(dir, `${versionId}.md`)).catch(ignoreMissing)))
    return ids.flatMap((versionId, i) => (read[i] === undefined ? [] : [{ versionId, data: read[i] }]))
  }

  async countVersions(dir: string, memoryId: string): Promise<number | undefined> {
    try {
      return (await readdir(this.dirOf({ dir }, memoryId))).filter(name => VERSION_FILE_RE.test(name)).length
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : undefined
    }
  }

  async write(layer: HistoryLayer, version: HistoryVersion): Promise<void> {
    const dir = this.dirOf(layer, version.record.id)
    await mkdir(dir, { recursive: true })
    const path = join(dir, `${version.versionId}.md`)
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    await writeFile(tmp, encodeVersion(version), 'utf8')
    await renameFile(tmp, path)
  }

  async remove(layer: HistoryLayer, memoryId: string, versionId: string): Promise<void> {
    await rm(join(this.dirOf(layer, memoryId), `${versionId}.md`), { force: true })
  }

  async removeAll(dir: string, memoryId: string): Promise<void> {
    await rm(this.dirOf({ dir }, memoryId), { recursive: true, force: true })
  }

  async move(fromDir: string, toDir: string, memoryId: string, isAbandoned: AbandonedTmpCheck): Promise<void> {
    const from = this.dirOf({ dir: fromDir }, memoryId)
    const to = this.dirOf({ dir: toDir }, memoryId)
    if (from === to) return
    let names: string[]
    try {
      names = await readdir(from)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    await mkdir(dirname(to), { recursive: true })
    try {
      // 目标层还没有这条记忆的历史：整个目录一次搬过去（rename 只会换掉空目录，Windows 上空的也不换）
      await rename(from, to)
      return
    } catch (err) {
      if (!(await isTargetTaken(err, to))) throw err
    }
    for (const name of names) {
      const versionId = VERSION_FILE_RE.exec(name)?.[1]
      if (versionId !== undefined) await this.transfer(join(from, name), to, versionId)
      // 临时文件可能是别的进程正写到改名之前的那份：搬走、删掉都会让它的改名落空
      else if (TMP_SUFFIX_RE.test(name)) await this.dropIfAbandoned(join(from, name), name, isAbandoned)
      else await this.carryUnknown(join(from, name), join(to, name))
    }
    // 只删这时已经空了的源目录：列目录之后才写进来的版本、留下的临时文件和不认识的文件都留着，下次再搬
    await rmdir(from).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT' && err.code !== 'ENOTEMPTY') throw err })
  }

  async dropAbandonedTmp(dir: string, memoryId: string, isAbandoned: AbandonedTmpCheck): Promise<void> {
    const at = this.dirOf({ dir }, memoryId)
    let names: string[]
    try {
      names = await readdir(at)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    for (const name of names) if (TMP_SUFFIX_RE.test(name)) await this.dropIfAbandoned(join(at, name), name, isAbandoned)
    await rmdir(at).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT' && err.code !== 'ENOTEMPTY') throw err })
  }

  /** 临时文件判为遗弃才删。已经不在了（写入方刚改名走）不算错；不是普通文件的不按临时文件删。 */
  private async dropIfAbandoned(path: string, name: string, isAbandoned: AbandonedTmpCheck): Promise<void> {
    const info = await lstat(path).catch(ignoreMissing)
    if (info?.isFile() === true && isAbandoned(name, info.mtimeMs)) await rm(path, { force: true })
  }

  /**
   * 历史目录里不认识的名字（用户或别的工具放的）：内容不知道是什么，不删。普通文件排他地放到目标同名处，放成了再删源；
   * 目标已有同名的，逐字节相同才删源，不同就两份都留。子目录整个改名过去，目标同名处有东西就留在源；
   * 目标同名处是空目录时会被替换（Windows 上留在源），没有内容损失。其余种类（符号链接等）一律留在源。文件不先查再搬：查和搬之间有窗口。
   * 列出来之后、处理之前源那份没了（用户删了、系统删了 .DS_Store 之类）就当它已经不在，不挡后面的版本。
   */
  private async carryUnknown(source: string, target: string): Promise<void> {
    const info = await lstat(source).catch(ignoreMissing)
    if (info === undefined) return
    if (info.isDirectory()) {
      // Windows 上目录能改名盖掉同名的普通文件（别的平台报 ENOTDIR）：先看一眼，不是目录就留在源
      const there = await lstat(target).catch(ignoreMissing)
      if (there !== undefined && !there.isDirectory()) return
      await rename(source, target).catch(async (err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOTDIR' && !(await isTargetTaken(err, target))) throw err
      })
      return
    }
    if (!info.isFile()) return
    try {
      await linkExclusive(source, target)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      // 目标同名处读不出（是目录、没权限）就认不出是同一份：两份都留
      const [mine, theirs] = await Promise.all([readFile(source).catch(ignoreMissing), readFile(target).catch(() => undefined)])
      if (mine === undefined || theirs === undefined || !mine.equals(theirs)) return
    }
    await rm(source, { force: true })
  }

  async place(layer: HistoryLayer, ownerId: string, version: HistoryVersion): Promise<void> {
    const dir = this.dirOf(layer, ownerId)
    await mkdir(dir, { recursive: true })
    // 先写成临时文件再排他地放过去：目标要么没有、要么是完整的一份
    const tmp = join(dir, `${version.versionId}.md.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`)
    await writeFile(tmp, encodeVersion(version), 'utf8')
    await this.transfer(tmp, dir, version.versionId)
  }

  /**
   * 把一个版本文件放进目标目录：排他地占名（不盖掉别人刚写下的版本），占到了才删源头那份。
   * 同名的已在：内容相同是上次搬到一半留下的同一份，删掉源头；不同就换一个版本 id 再占。
   */
  private async transfer(source: string, to: string, versionId: string): Promise<void> {
    const tried: string[] = []
    for (let candidate = versionId; ; candidate = freeVersionId(versionId, tried)) {
      const target = join(to, `${candidate}.md`)
      try {
        await linkExclusive(source, target)
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
      const [mine, theirs] = await Promise.all([readFile(source, 'utf8'), readFile(target, 'utf8').catch(() => undefined)])
      if (mine === theirs) break
      tried.push(candidate)
    }
    await rm(source, { force: true })
  }

  async memoryIds(dir: string): Promise<string[]> {
    let entries: Dirent[]
    try {
      entries = await readdir(join(dir, HISTORY_DIR), { withFileTypes: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    return entries.filter(e => e.isDirectory()).flatMap(e => {
      try {
        return [decodeURIComponent(e.name)]
      } catch {
        return []   // 不是插件写下的目录名
      }
    })
  }
}
