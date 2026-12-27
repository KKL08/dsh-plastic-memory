import { lstat, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { ZodType } from 'zod'
import type { BatchKvTable, CasKvTable, CheckedGet, CheckedGetKvTable, CheckedList, CheckedListKvTable, ClaimKvTable, RefreshableClaim, RefreshableClaimKvTable } from '../kv-table.ts'
import { UnreadableEntryError } from '../errors.ts'
import type { MemoryLogger } from './table.ts'
import {
  activityEntrySchema, autoCheckupSettingSchema, checkupRecordSchema, dreamMarksSchema, dreamsRecordSchema, modelSelectionRowSchema, pendingHoldSchema, recallStatsSchema,
  type ActivityEntry, type AutoCheckupSetting, type CheckupRecord, type DreamMarks, type DreamsRecord, type ModelSelectionRow, type PendingHold, type RecallStats,
} from './schema.ts'
import { workspaceBindingSchema, type WorkspaceBinding } from '../base/shapes.ts'
import type { ClaimHolder } from '../contract-codes.ts'
import { SNAPSHOTS_DIR, STATE_DIR } from './paths.ts'
import { SAFE_KEY_RE, atomicWrite, breakStaleLock, createExclusive, describeError, errnoCode, isStaleLock, lockOwner } from './state-files.ts'
import { LegacyKvImport, type LegacyKvTables } from './legacy-kv-import.ts'
import type { RootLock, SectionLock } from '../root-lock.ts'
import { defaultRootLock } from './root-lock.ts'

/** 目录项在不在（不跟随链接，悬空链接也算在）；查不出的也当在。 */
const hasEntry = (path: string): Promise<boolean> => lstat(path).then(() => true, err => errnoCode(err) !== 'ENOENT')

/** 目录里的这个文件还在不在：目录本身是断掉的链接时，里面的文件也报不存在，这种看不到里面，当还在。 */
const hasEntryIn = async (dir: string, path: string): Promise<boolean> =>
  await hasEntry(path) || (await hasEntry(dir) && await stat(dir).then(() => false, err => errnoCode(err) === 'ENOENT'))

/**
 * 侧表文件存储：快照、待决账本、扫描缓存、
 * 召回统计住 `<memoryRoot>/.state/`，跨进程可见。
 *
 *   .state/snapshots/<id>.json      每条一文件
 *   .state/pending/<id>.json        每条一文件
 *   .state/pending/<id>.claim       裁决期间的认领（排他创建，裁决完即删）
 *   .state/pending/pair_<sha1>.claim  挂账期间按冲突身份的认领（同上，挂完即删）
 *   .state/scan-cache/<sha1(缓存键)>.json
 *   .state/advice-ignores/<sha1(身份)>.json  建议忽略表，每项一文件
 *   .state/checkups/<sha1(范围键)>.json       体检记录表，每个范围一文件
 *   .state/checkups/<sha1(范围键)>.claim      这个范围体检期间的认领（排他创建，持有者定时刷新，体检完即删）
 *   .state/auto-checkups/<sha1(范围键)>.json  自动体检设置表，每个范围一文件
 *   .state/model-selections/<sha1(选择键)>.json  后台模型的选择表，每个选择键一文件
 *   .state/dreams/<sha1(范围键)>.json         记忆梦境的开关和运行记录，每个范围一文件（另有 all、usage 两个键）
 *   .state/dream-marks/<sha1(范围键)>.json    记忆梦境的变化基线，每个范围一文件
 *   .state/dream-snapshots/<sha1(范围键)>/    记忆梦境的运行前快照包和说明（不经侧表，见 governance/dream-snapshots.ts）
 *   .state/workspace-bindings/<sha1(工作区 id)>.json  工作区用的项目记忆和对话归属
 *   .state/activity/<sha1(进程 id)>.json      各进程里哪些工作目录有会话在跑，每个进程一文件
 *   .state/pending-holds/<sha1(身份)>.json    待处理的搁置表（暂不处理的读不出的文件、确认过的密钥误报），每项一文件
 *   .state/recall-stats.json        整张表一个文件 { [id]: RecallStats }
 *
 * 写都是 tmp + rename 原子写，进程内经一条 Promise 链串行，轮到了再拿记忆根写锁（排队期间不占写锁）；读不加锁。
 * 旧 KV 导入另用锁文件跨进程串行，裁决用条目旁的认领文件跨进程互斥（同一条待决项同时只许一次裁决），
 * 体检同样按范围认领（同一个范围同时只体检一次）。认领的快速路径不进写入段：排他创建、发现被占都不拿写锁，只有清残留、刷新、释放各自进写锁。
 * 读碰到坏文件跳过并记日志，不抛；读改写碰到一时读不出的文件抛错、不覆盖（见 kv-table.ts）。快照、账本、扫描缓存、建议忽略表的条目 schema 由接线层注入（storage 不 import governance）；
 * 体检记录表、自动体检设置表、模型选择表、搁置表的 schema 是存储层自己的（storage/schema.ts），不经注入。
 *
 * 导入屏障：snapshots / pending / scan-cache 的每个读写方法先 await 一次旧 KV 导入（legacy-kv-import.ts）。
 * 召回统计不过屏障——导入不碰它，而 FileTable 加载时就要逐条读它，过屏障会把导入拖进 apply。建议忽略表、体检记录表、自动体检设置表、模型选择表是旧 KV 之后才有的，
 * 导入同样不碰它们，也不过屏障。
 * 0.3.0 删除导入：删掉 legacy-kv-import.ts，这里的 openLegacyKv、legacy 与屏障一并去掉。
 */

export { STATE_DIR }
export const RECALL_STATS_FILE = 'recall-stats.json'
const PENDING_DIR = 'pending'
const SCAN_CACHE_DIR = 'scan-cache'
const ADVICE_IGNORES_DIR = 'advice-ignores'
const CHECKUPS_DIR = 'checkups'
const AUTO_CHECKUPS_DIR = 'auto-checkups'
const MODEL_SELECTIONS_DIR = 'model-selections'
const DREAMS_DIR = 'dreams'
const DREAM_MARKS_DIR = 'dream-marks'
const WORKSPACE_BINDINGS_DIR = 'workspace-bindings'
const ACTIVITY_DIR = 'activity'
const PENDING_HOLDS_DIR = 'pending-holds'

/** 认领超过这么久没刷新按残留处理（持有进程崩溃后 pid 被复用）。待决项的认领不刷新：一次裁决远用不了这么久；
 *  体检的认领由持有者定时刷新（gui/auto-checkup.ts）。 */
const CLAIM_STALE_MS = 60_000

export interface SidecarOptions<S, P, C, I> {
  /** memoryRoot；侧表住其下 `.state/` */
  root: string
  schemas: { snapshots: ZodType<S>; pending: ZodType<P>; scanCache: ZodType<C>; adviceIgnores: ZodType<I> }
  /** 惰性读取旧宿主 KV（打开域、取两张表、关域）。只在标记缺失或旧行待清理时、持跨进程锁调用，
   *  每个实例（进程）至多一次。
   *  缺省 = 没有旧 KV 可导，写 source: none 的标记；返回 undefined = 宿主此刻没有 storageDomain（可能只是
   *  暂时没挂上），不写标记，下个实例再探；两张表都空同样写 source: none。 */
  openLegacyKv?: () => Promise<LegacyKvTables | undefined>
  log?: MemoryLogger
  now?: () => number
  /** 记忆根写锁。接线层注入插件实例的那一把；缺省用同一进程同一记忆根共用的那把（root-lock.ts）。 */
  lock?: SectionLock
}

type Locked = <R>(fn: () => Promise<R>) => Promise<R>

interface TableEnv {
  locked: Locked
  /** 记忆根写锁本身（写入段）：认领的清残留、刷新、释放直接用它，不经导入屏障 */
  lock: RootLock
  /** 导入屏障；召回统计表不用 */
  ready: () => Promise<void>
  log: MemoryLogger
  now: () => number
}

/** 读一个条目文件的结果；reason 是没读到的缘由，文件不存在也算在 read-failed 里，要不要当成「没有」由 hasEntryIn 定。 */
type EntryRead<T> = { value: T; reason?: undefined } | { value: undefined; reason: 'read-failed' | 'corrupt' }

/** 每条一个 JSON 文件的表。键从文件内容的 id 还原，所以 put 要求键等于值的 id。 */
class EntryFileTable<T extends { id: string }> implements ClaimKvTable<T>, CasKvTable<T>, RefreshableClaimKvTable<T>, CheckedGetKvTable<T> {
  private readonly dir: string
  private readonly fileNameOf: (key: string) => string | undefined
  private readonly schema: ZodType<T>
  private readonly env: TableEnv
  private readonly keepsUnreadable: boolean

  /**
   * keepsUnreadable：读改写碰到解析不了的条目时也抛错、不覆盖。给「读不出不等于没有」的表用（记忆梦境的开关和运行记录）；
   * 缺省把解析不了的当成没有、写一份新的。文件一时读不出的，不管给没给都抛错。
   */
  constructor(dir: string, fileNameOf: (key: string) => string | undefined, schema: ZodType<T>, env: TableEnv, opts: { keepsUnreadable?: boolean } = {}) {
    this.dir = dir
    this.fileNameOf = fileNameOf
    this.schema = schema
    this.env = env
    this.keepsUnreadable = opts.keepsUnreadable === true
  }

  private pathOf(key: string): string | undefined {
    const name = this.fileNameOf(key)
    return name === undefined ? undefined : join(this.dir, `${name}.json`)
  }

  private async read(path: string): Promise<EntryRead<T>> {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      if (errnoCode(err) !== 'ENOENT') this.env.log.warn(`[plastic-memory] 侧表文件不可读，跳过：${path}（${describeError(err)}）`)
      return { value: undefined, reason: 'read-failed' }
    }
    try {
      return { value: this.schema.parse(JSON.parse(text)) }
    } catch (err) {
      this.env.log.warn(`[plastic-memory] 侧表文件解析失败，跳过：${path}（${describeError(err)}）`)
      return { value: undefined, reason: 'corrupt' }
    }
  }

  async get(key: string): Promise<T | undefined> {
    await this.env.ready()
    const path = this.pathOf(key)
    return path === undefined ? undefined : (await this.read(path)).value
  }

  async getChecked(key: string): Promise<CheckedGet<T>> {
    await this.env.ready()
    const path = this.pathOf(key)
    if (path === undefined) return { value: undefined, isReadable: true } as CheckedGet<T>
    const { value, reason } = await this.read(path)
    // 读不出的：目录项还在（含指向不存在目标的链接）、表目录是断链、或连有没有都查不出（同 listChecked）；读完之后刚被删掉的算没有
    if (reason !== undefined && await hasEntryIn(this.dir, path)) return { value: undefined, isReadable: false, reason } as CheckedGet<T>
    return { value, isReadable: true } as CheckedGet<T>
  }

  /** 文件签名：写入都是换文件（原子改名），换过 inode 就变；同一文件被就地改写看大小和时间。文件不在或 stat 不了为 undefined。 */
  async revision(key: string): Promise<string | undefined> {
    await this.env.ready()
    const path = this.pathOf(key)
    if (path === undefined) return undefined
    try {
      const s = await stat(path)
      return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
    } catch {
      return undefined
    }
  }

  async list(): Promise<Array<[string, T]>> {
    return (await this.listChecked()).entries
  }

  async listChecked(): Promise<CheckedList<T>> {
    await this.env.ready()
    const entries: Array<[string, T]> = []
    const unread: string[] = []
    let names: string[]
    try {
      names = await readdir(this.dir)
    } catch (err) {
      // 目录本身是指向不存在目标的链接时，列目录同样报不存在；目录项还在就不是「没有这张表」
      if (errnoCode(err) === 'ENOENT' && !(await hasEntry(this.dir))) return { entries, isComplete: true, unread } as CheckedList<T>
      this.env.log.warn(`[plastic-memory] 侧表目录不可读，按空读：${this.dir}（${describeError(err)}）`)
      return { entries, isComplete: false, unread } as CheckedList<T>
    }
    const misnamed = new Map<T, string>()
    // 只认 .json 结尾：在途 tmp（<名>.json.tmp-<pid>-<rand>）不是条目
    for (const name of names.filter(n => n.endsWith('.json')).sort()) {
      const path = join(this.dir, name)
      const { value } = await this.read(path)
      if (value !== undefined) {
        entries.push([value.id, value])
        if (name !== `${this.fileNameOf(value.id)}.json`) misnamed.set(value, name)
      }
      // 读不出的：文件刚好被删掉的不算（列目录之后才删）；目录项还在的（含悬空链接）、连有没有都查不出的，都是读不出的条目
      else if (await hasEntryIn(this.dir, path)) unread.push(name)
    }
    return { entries, isComplete: unread.length === 0, unread, ...(misnamed.size > 0 ? { misnamed } : {}) } as CheckedList<T>
  }

  async put(key: string, value: T): Promise<void> {
    if (value.id !== key) throw new Error(`侧表键必须等于值的 id：key=${key} id=${value.id}`)
    const path = this.pathOf(key)
    if (path === undefined) throw new Error(`侧表键不能当文件名：${key}`)
    await this.env.ready()
    await this.env.locked(async () => {
      await mkdir(this.dir, { recursive: true })
      await atomicWrite(path, JSON.stringify(value))
    })
  }

  async delete(key: string): Promise<boolean> {
    const path = this.pathOf(key)
    await this.env.ready()
    if (path === undefined) return false
    return this.env.locked(async () => {
      try {
        await rm(path)
        return true
      } catch (err) {
        if (errnoCode(err) === 'ENOENT') return false
        throw err
      }
    })
  }

  /** 写锁内重读再删：与 put 同在进程内的写链上、同在记忆根写锁内，判定之后别处刚写入的新值不会被删。
   *  写锁不可用时只在本实例内成立，跨进程退回单条 LWW（重读到删除之间别的进程写入的会被删）。 */
  async deleteIf(key: string, isStill: (current: T) => boolean): Promise<boolean> {
    const path = this.pathOf(key)
    await this.env.ready()
    if (path === undefined) return false
    return this.env.locked(async () => {
      const { value: cur } = await this.read(path)
      if (cur === undefined || !isStill(cur)) return false
      try {
        await rm(path)
        return true
      } catch (err) {
        if (errnoCode(err) === 'ENOENT') return false
        throw err
      }
    })
  }

  /** 写锁内重读再写：与 put 同在进程内的写链上、同在记忆根写锁内，判定之后别处刚写入的新值不会被旧值盖掉。
   *  写锁不可用时只在本实例内成立，跨进程退回单条 LWW。 */
  async update(key: string, fn: (current: T | undefined) => T | undefined): Promise<boolean> {
    const path = this.pathOf(key)
    if (path === undefined) throw new Error(`侧表键不能当文件名：${key}`)
    await this.env.ready()
    return this.env.locked(async () => {
      const { value: current, reason } = await this.read(path)
      if ((reason === 'read-failed' || (reason === 'corrupt' && this.keepsUnreadable)) && await hasEntryIn(this.dir, path)) throw new UnreadableEntryError(path)
      const next = fn(current)
      if (next === undefined) return false
      if (next.id !== key) throw new Error(`侧表键必须等于值的 id：key=${key} id=${next.id}`)
      await mkdir(this.dir, { recursive: true })
      await atomicWrite(path, JSON.stringify(next))
      return true
    })
  }

  /** 排他创建条目旁的 `<名>.claim`（list 只认 .json，不当条目）。已被占用且持有进程已退出或超时的按残留清掉，再试一次。
   *  释放只删自己的认领：被当成残留清掉、别人又认领了时不误删。不能当文件名的键不会有条目，不用认领，直接放行。 */
  async claim(key: string): Promise<(() => Promise<void>) | undefined> {
    return (await this.claimRefreshable(key))?.release
  }

  /** 同 claim，另给刷新：把认领时间改成此刻，持有者定时刷新就不会被当成残留。认领文件已不是自己的就不写、返回 false。 */
  async claimRefreshable(key: string, by?: ClaimHolder): Promise<RefreshableClaim | undefined> {
    const path = this.claimPathOf(key)
    if (path === undefined) return { refresh: async () => true, release: async () => {} }
    await this.env.ready()
    await mkdir(this.dir, { recursive: true })
    const id = Math.random().toString(36).slice(2)
    const claimText = () => JSON.stringify({ pid: process.pid, at: this.env.now(), id, by })
    const { lock } = this.env
    const owned: RefreshableClaim = {
      refresh: () => lock.run(async () => {
        if (await lockOwner(path) !== id) return false
        await atomicWrite(path, claimText())
        return true
      }),
      release: () => lock.run(async () => { if (await lockOwner(path) === id) await rm(path, { force: true }) }),
    }
    // 快速路径不拿写锁：排他创建本身原子；被占且没超时立即返回，不等对方的裁决段
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await createExclusive(path, claimText())) return owned
      let text: string
      try {
        text = await readFile(path, 'utf8')
      } catch (err) {
        if (errnoCode(err) === 'ENOENT') continue // 刚被释放
        throw err
      }
      if (!isStaleLock(text, this.env.now(), CLAIM_STALE_MS)) return undefined
      // 残留：进写锁清掉再建，清与建之间别的进程不会再清一次。锁外读到的可能已过时（持有者等锁期间刚刷新过），
      // 锁内重读再判：刷新、释放也在锁内，判定到清理之间它不会再变
      const isCreated = await lock.run(async () => {
        let current: string
        try {
          current = await readFile(path, 'utf8')
        } catch (err) {
          if (errnoCode(err) !== 'ENOENT') throw err
          return createExclusive(path, claimText()) // 刚被释放
        }
        if (!isStaleLock(current, this.env.now(), CLAIM_STALE_MS)) return false
        this.env.log.warn(`[plastic-memory] 认领残留（持有进程已退出或超时），清理后重试：${path}`)
        await breakStaleLock(path, current)
        return createExclusive(path, claimText())
      })
      if (isCreated) return owned
    }
    return undefined
  }

  /** 认领文件在、持有进程还在、也没超时不刷新。 */
  async isClaimed(key: string): Promise<boolean> {
    return await this.readClaim(key) !== undefined
  }

  /** 占用者和「此刻有没有人占着」出自同一次读文件。 */
  async readClaim(key: string): Promise<{ by?: ClaimHolder } | undefined> {
    const path = this.claimPathOf(key)
    if (path === undefined) return undefined
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return undefined
      throw err
    }
    if (isStaleLock(text, this.env.now(), CLAIM_STALE_MS)) return undefined
    const { by } = JSON.parse(text) as { by?: ClaimHolder }
    return by === undefined ? {} : { by }
  }

  private claimPathOf(key: string): string | undefined {
    const name = this.fileNameOf(key)
    return name === undefined ? undefined : join(this.dir, `${name}.claim`)
  }
}

/** 只开放读和锁内更新，调用方可只传本次新增的使用记录和对话。 */
function workspaceBindings(table: EntryFileTable<WorkspaceBinding>) {
  const owners = new Map<string, { id: string; recordedAt: number }>()
  let loaded = false

  function index(row: WorkspaceBinding) {
    for (const { sessionId, recordedAt } of row.sessions) {
      const prior = owners.get(sessionId)
      if (!prior || recordedAt > prior.recordedAt) owners.set(sessionId, { id: row.id, recordedAt })
    }
  }

  async function list() {
    const entries = await table.list()
    for (const [, row] of entries) index(row)
    loaded = true
    return entries
  }

  async function update(id: string, fn: (current: WorkspaceBinding | undefined) => WorkspaceBinding | undefined) {
    let saved: WorkspaceBinding | undefined
    const changed = await table.update(id, current => {
      const next = fn(current)
      if (!next) return
      const usage = [...(current?.usage ?? [])]
      for (const pair of next.usage) {
        if (!usage.some(u => u.projectKey === pair.projectKey && u.mainFolder === pair.mainFolder)) usage.push(pair)
      }
      const sessions = new Map(current?.sessions.map(item => [item.sessionId, item]))
      for (const item of next.sessions) {
        if (!sessions.has(item.sessionId)) sessions.set(item.sessionId, item)
      }
      saved = { ...next, usage, sessions: [...sessions.values()] }
      return saved
    })
    if (saved) index(saved)
    return changed
  }

  /** 首次查询要和其他工作区比时间。之后一批里有任何未命中，只重读一次。 */
  async function ownersOf(sessionIds: readonly string[]) {
    if (!loaded || sessionIds.some(id => !owners.has(id))) await list()
    const result = new Map<string, string>()
    for (const id of sessionIds) {
      const owner = owners.get(id)
      if (owner) result.set(id, owner.id)
    }
    return result
  }

  return {
    get: (id: string) => table.get(id),
    getChecked: (id: string) => table.getChecked(id),
    listChecked: () => table.listChecked(),
    list, update, ownersOf,
    ownerOf: async (id: string) => (await ownersOf([id])).get(id),
  }
}

/** 工作区对照表的读写入口。 */
export type WorkspaceBindingTable = ReturnType<typeof workspaceBindings>

/** 整张表一个 JSON 文件（召回统计）。写在锁内读改写；读按 inode/mtime/size 签名缓存解析结果——
 *  FileTable 加载时逐条 get，不缓存就是每条记录重读、重校验整个文件。rename 换文件必换 inode，
 *  别的进程写入后签名必变。 */
class MapFileTable<T> implements BatchKvTable<T> {
  private readonly path: string
  private readonly schema: ZodType<T>
  private readonly env: TableEnv
  private cache: { sig: string; entries: Map<string, T> } | undefined

  constructor(path: string, schema: ZodType<T>, env: TableEnv) {
    this.path = path
    this.schema = schema
    this.env = env
  }

  /** 只读的一侧：没读出来的按空表读。 */
  private async readAll(): Promise<ReadonlyMap<string, T>> {
    return await this.load() ?? new Map()
  }

  /** 读改写用：没读出来就抛错，不能拿空表去盖。 */
  private async readForWrite(): Promise<ReadonlyMap<string, T>> {
    const entries = await this.load()
    if (entries === undefined) throw new UnreadableEntryError(this.path)
    return entries
  }

  /** 读整张表：文件不存在为空表，内容解析不了也按空表（记日志）；文件在却没读出来为 undefined，不进缓存，下次重新读。 */
  private async load(): Promise<ReadonlyMap<string, T> | undefined> {
    let sig: string
    let text: string
    try {
      const s = await stat(this.path)
      sig = `${s.ino}:${s.mtimeMs}:${s.size}`
      if (this.cache?.sig === sig) return this.cache.entries
      text = await readFile(this.path, 'utf8')
    } catch (err) {
      if (errnoCode(err) === 'ENOENT' && !(await hasEntry(this.path))) return new Map()
      this.env.log.warn(`[plastic-memory] 侧表文件不可读，按空表读：${this.path}（${describeError(err)}）`)
      return undefined
    }
    const entries = new Map<string, T>()
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (err) {
      this.env.log.warn(`[plastic-memory] 侧表文件解析失败，按空表读：${this.path}（${describeError(err)}）`)
      raw = {}
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      this.env.log.warn(`[plastic-memory] 侧表文件不是对象，按空表读：${this.path}`)
      raw = {}
    }
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const parsed = this.schema.safeParse(value)
      if (parsed.success) entries.set(key, parsed.data)
      else this.env.log.warn(`[plastic-memory] 侧表条目不合 schema，跳过：${this.path} 的 ${key}`)
    }
    this.cache = { sig, entries }
    return entries
  }

  private async writeAll(entries: Map<string, T>): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    await atomicWrite(this.path, JSON.stringify(Object.fromEntries(entries)))
    this.cache = undefined
  }

  async get(key: string): Promise<T | undefined> {
    return (await this.readAll()).get(key)
  }

  async list(): Promise<Array<[string, T]>> {
    return [...(await this.readAll()).entries()]
  }

  async put(key: string, value: T): Promise<void> {
    await this.putMany([[key, value]])
  }

  /** 锁内一次读改写：多条合并后只换一次文件。 */
  async putMany(entries: ReadonlyArray<[string, T]>): Promise<void> {
    if (entries.length === 0) return
    await this.env.locked(async () => {
      const next = new Map(await this.readForWrite())
      for (const [key, value] of entries) next.set(key, value)
      await this.writeAll(next)
    })
  }

  /** 锁内读当前整表，逐个 id 算新行，只换一次文件。召回计数靠它不少计：同一进程、跨进程都靠写入段（锁库用不了时只保证同一进程）。 */
  async mergeMany(ids: readonly string[], fn: (current: T | undefined, key: string) => T): Promise<void> {
    if (ids.length === 0) return
    await this.env.locked(async () => {
      const next = new Map(await this.readForWrite())
      for (const id of ids) next.set(id, fn(next.get(id), id))
      await this.writeAll(next)
    })
  }

  async delete(key: string): Promise<boolean> {
    // 不存在不写盘、也不拿写锁：加载期的清扫不该建出 .state/。锁外读到没有，就当删在别处写入之前
    if (!(await this.readAll()).has(key)) return false
    return this.env.locked(async () => {
      const current = await this.readAll()
      if (!current.has(key)) return false
      const next = new Map(current)
      next.delete(key)
      await this.writeAll(next)
      return true
    })
  }
}

export class SidecarStore<S extends { id: string }, P extends { id: string }, C extends { id: string }, I extends { id: string }> {
  readonly snapshots: CasKvTable<S> & CheckedGetKvTable<S>
  readonly pending: ClaimKvTable<P> & CasKvTable<P> & CheckedGetKvTable<P>
  readonly scanCache: CasKvTable<C> & CheckedGetKvTable<C>
  readonly recallStats: BatchKvTable<RecallStats>
  readonly adviceIgnores: CasKvTable<I> & CheckedGetKvTable<I>
  readonly checkups: CasKvTable<CheckupRecord> & RefreshableClaimKvTable<CheckupRecord> & CheckedGetKvTable<CheckupRecord>
  readonly autoCheckups: CheckedListKvTable<AutoCheckupSetting> & CheckedGetKvTable<AutoCheckupSetting>
  readonly modelSelections: CheckedListKvTable<ModelSelectionRow> & CheckedGetKvTable<ModelSelectionRow>
  readonly dreams: CasKvTable<DreamsRecord> & CheckedGetKvTable<DreamsRecord>
  readonly dreamMarks: CasKvTable<DreamMarks> & CheckedGetKvTable<DreamMarks>
  readonly workspaceBindings: WorkspaceBindingTable
  readonly activity: CasKvTable<ActivityEntry> & CheckedGetKvTable<ActivityEntry>
  readonly pendingHolds: CasKvTable<PendingHold> & CheckedGetKvTable<PendingHold>

  private readonly stateDir: string
  private readonly opts: SidecarOptions<S, P, C, I>
  private readonly log: MemoryLogger
  /** 记忆根写锁：侧表写、导入都在锁内；接线层把同一把也注入文件表与待决账本 */
  readonly lock: SectionLock
  private readonly legacy: LegacyKvImport<S, P>

  /** 构造不做 I/O：目录按需在首次写入时建。 */
  constructor(opts: SidecarOptions<S, P, C, I>) {
    this.opts = opts
    this.log = opts.log ?? console
    this.stateDir = join(opts.root, STATE_DIR)
    this.lock = opts.lock ?? defaultRootLock(opts.root, this.log)
    const lock = this.lock
    // 写入段：进程内一段一段来，轮到了再拿写锁
    const locked: Locked = fn => lock.run(fn)
    // 导入是侧表读写前的屏障，会在写入段里被等：排进写入段的队就和等它的段互相等，所以只拿跨进程那一层
    const unqueued: Locked = fn => lock.runUnqueued(fn)
    const now = () => this.now()
    this.legacy = new LegacyKvImport({
      stateDir: this.stateDir, dirs: { snapshots: SNAPSHOTS_DIR, pending: PENDING_DIR },
      schemas: { snapshots: opts.schemas.snapshots, pending: opts.schemas.pending }, openLegacyKv: opts.openLegacyKv, locked: unqueued, log: this.log, now,
    })
    const gated: TableEnv = { locked, lock, ready: () => this.legacy.ensureImported(), log: this.log, now }
    const ungated: TableEnv = { locked, lock, ready: async () => {}, log: this.log, now }
    const safeKey = (key: string) => (SAFE_KEY_RE.test(key) ? key : undefined)
    const sha1 = (key: string) => createHash('sha1').update(key).digest('hex')
    this.snapshots = new EntryFileTable(join(this.stateDir, SNAPSHOTS_DIR), safeKey, opts.schemas.snapshots, gated)
    this.pending = new EntryFileTable(join(this.stateDir, PENDING_DIR), safeKey, opts.schemas.pending, gated)
    this.scanCache = new EntryFileTable(join(this.stateDir, SCAN_CACHE_DIR), sha1, opts.schemas.scanCache, gated)
    this.recallStats = new MapFileTable(join(this.stateDir, RECALL_STATS_FILE), recallStatsSchema, ungated)
    this.adviceIgnores = new EntryFileTable(join(this.stateDir, ADVICE_IGNORES_DIR), sha1, opts.schemas.adviceIgnores, ungated)
    this.checkups = new EntryFileTable(join(this.stateDir, CHECKUPS_DIR), sha1, checkupRecordSchema, ungated)
    this.autoCheckups = new EntryFileTable(join(this.stateDir, AUTO_CHECKUPS_DIR), sha1, autoCheckupSettingSchema, ungated)
    this.modelSelections = new EntryFileTable(join(this.stateDir, MODEL_SELECTIONS_DIR), sha1, modelSelectionRowSchema, ungated)
    this.dreams = new EntryFileTable(join(this.stateDir, DREAMS_DIR), sha1, dreamsRecordSchema, ungated, { keepsUnreadable: true })
    this.dreamMarks = new EntryFileTable(join(this.stateDir, DREAM_MARKS_DIR), sha1, dreamMarksSchema, ungated)
    this.workspaceBindings = workspaceBindings(new EntryFileTable(join(this.stateDir, WORKSPACE_BINDINGS_DIR), sha1, workspaceBindingSchema, ungated, { keepsUnreadable: true }))
    this.activity = new EntryFileTable(join(this.stateDir, ACTIVITY_DIR), sha1, activityEntrySchema, ungated)
    this.pendingHolds = new EntryFileTable(join(this.stateDir, PENDING_HOLDS_DIR), sha1, pendingHoldSchema, ungated)
  }

  /** 旧 KV 导入是否已结清（导完且旧行已删）；彻底删除据此拦（续传会把旧快照里的明文放回来）。 */
  isLegacyImportSettled(): Promise<boolean> {
    return this.legacy.isImportSettled()
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now()
  }
}
