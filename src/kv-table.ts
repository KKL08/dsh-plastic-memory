import type { ClaimHolder } from './contract-codes.ts'

/** 最小 KV 接口，供存储侧车表与治理各表共用。与 storage/table.ts 的 MemoryTable 同构，但泛型化以承载不同记录类型。
 *  读写全部异步；`list()` 返回 [key, value] 快照。文件实现见 storage/sidecar.ts（`.state/`）。 */
export interface KvTable<T> {
  get(key: string): Promise<T | undefined>
  list(): Promise<Array<[string, T]>>
  put(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
}

/** 带排他认领的 KV：待决账本用，同一条目同时只许一次裁决改它。文件实现跨进程有效（见 storage/sidecar.ts）。 */
export interface ClaimKvTable<T> extends CheckedListKvTable<T> {
  /** 认领 key：拿到返回释放函数；已被别人持有返回 undefined，不等待。认领与条目是否存在无关。 */
  claim(key: string): Promise<(() => Promise<void>) | undefined>
}

/** 一次带心跳的认领：持有者定时 refresh，把认领时间刷新成此刻；认领已不是自己的（被当成残留清掉、别人接手了）
 *  就什么都不写、返回 false。release 只删自己的认领。 */
export interface RefreshableClaim {
  refresh(): Promise<boolean>
  release(): Promise<void>
}

/** 带心跳认领的 KV：体检记录表用，同一个范围同时只体检一次。一次体检可能跑几分钟，持有者要刷新，久不刷新算残留。 */
export interface RefreshableClaimKvTable<T> extends CheckedListKvTable<T> {
  /** 认领 key：拿到返回认领；已被别人持有返回 undefined，不等待。by 写进认领，刷新时一直带着。 */
  claimRefreshable(key: string, by?: ClaimHolder): Promise<RefreshableClaim | undefined>
  /** key 此刻是否被认领着（持有者还在、也没超时不刷新）。 */
  isClaimed(key: string): Promise<boolean>
  /** key 此刻的认领，判定同 isClaimed，没有为 undefined。by 是认领时写的占用者，没写就没有；别的版本写的取值原样给出。 */
  readClaim(key: string): Promise<{ by?: ClaimHolder } | undefined>
}

/** 带条件写删的 KV：建议忽略表的清理、扫描缓存与体检记录的「不回退」写入用。在表的写锁内重读，按当前值决定写不写、删不删——
 *  判定之后本进程别处刚写入的新值不会被盖掉或删掉。 */
export interface CasKvTable<T> extends CheckedListKvTable<T> {
  /** 删掉 key，前提是此刻它还在、且 isStill(当前值) 为真；删了返回 true。 */
  deleteIf(key: string, isStill: (current: T) => boolean): Promise<boolean>
  /**
   * 读改写：对此刻的值（没有为 undefined）求 fn，返回值写回（其 id 须等于 key）；fn 返回 undefined 就不写。写了返回 true。
   * 条目在、这一次没读出来（getChecked 的 read-failed）时不求 fn、不写，抛 UnreadableEntryError；解析不了的按没有算，写回就换成新的一份
   * （梦境记录、工作区对照这两张文件表例外，解析不了的也抛）。
   */
  update(key: string, fn: (current: T | undefined) => T | undefined): Promise<boolean>
  /**
   * key 此刻的版本标记：值被改写过就变（文件表是文件签名），没有这一键为 undefined。比整份读便宜，
   * 给「读过一次，之后只在变了才重读」的调用方用；不支持的实现不给，调用方每次都重读。
   */
  revision?(key: string): Promise<string | undefined>
}

/**
 * 带完整性的读取结果的标记：只有读取的一方造得出，随手拼的 { isComplete: true } 传不进只收这类结果的函数。
 * 每种结果用自己的一个不导出的符号，展开一种结果拼不成另一种；同一种结果展开后改写字段，类型拦不住。
 */
export type CheckedReadMark<Mark extends symbol> = { readonly [K in Mark]: true }

declare const checkedList: unique symbol
declare const checkedGet: unique symbol
declare const checkedSnapshots: unique symbol

/** 带完整性的一次列举（见 CheckedListKvTable）。 */
export interface CheckedList<T> extends CheckedReadMark<typeof checkedList> {
  readonly entries: Array<[string, T]>
  readonly isComplete: boolean
  /** 读不出或解析不了的条目的文件名（不按文件存的表由键拼成）。整个目录列不出时说不出是哪些，为空、isComplete 为假。 */
  readonly unread: string[]
  readonly misnamed?: ReadonlyMap<T, string>
}

/** 带读全与否的全部快照（见 governance/snapshots.ts SnapshotStore.listChecked）。unread 是读不出、解析不了的快照文件名（`<快照 id>.json`），整个目录列不出时为空。 */
export interface CheckedSnapshotList<S> extends CheckedReadMark<typeof checkedSnapshots> {
  readonly snapshots: S[]
  readonly isComplete: boolean
  readonly unread: string[]
  /** 文件名不是它的 id 该用的快照（同步冲突留下的副本、改过名的），值是文件名：按 id 改不到这样的文件。一份都没有时不给。 */
  readonly misnamed?: ReadonlyMap<S, string>
}

/**
 * 带完整性的列举：目录列不出、有条目读不出或解析不了时 isComplete 为假。给「读不全就不下结论」的调用方用
 * （list 把这些都当成没有）；坏条目不在 entries 里，也不删。
 * misnamed：按文件存的表里文件名不是它的 id 该用的名字的条目（同一键另有一份副本、改过名的文件），值是文件名；这样的条目照样在 entries 里，
 * 不影响 isComplete。一条都没有、不按文件存的表不给。
 */
export interface CheckedListKvTable<T> extends KvTable<T> {
  listChecked(): Promise<CheckedList<T>>
}

/**
 * 带可读性的一次单条读取（见 CheckedGetKvTable）。reason：read-failed 是文件没读出来（含指向不存在目标的链接、连在不在都查不出），
 * 里面的内容可能是好的；corrupt 是读出来了但解析不了、形状不对，内容已经坏了。
 */
export type CheckedGet<T> = CheckedReadMark<typeof checkedGet> & (
  | { readonly value: T | undefined; readonly isReadable: true }
  | { readonly value: undefined; readonly isReadable: false; readonly reason: 'read-failed' | 'corrupt' }
)

/**
 * 带可读性的单条读取：文件在（或连在不在都查不出）却读不了、解析不了时 isReadable 为假、value 为 undefined；
 * 没有这一键是读得出的「没有」。给「读不出不等于没设置」的调用方用（get 把两种都当成没有）。
 */
export interface CheckedGetKvTable<T> extends KvTable<T> {
  getChecked(key: string): Promise<CheckedGet<T>>
}

/**
 * 带批量写的 KV：只给召回统计用（单文件表，一次 markRecalled 只该换一次文件）。KvTable 本身不加批量。
 * 整张表的文件在、这一次没读出来时，写入（put、putMany、mergeMany）抛 UnreadableEntryError，不拿空表盖掉原来的行；内容解析不了的按空表重建。
 */
export interface BatchKvTable<T> extends KvTable<T> {
  /** 一次写入多条，与已有条目合并（同键覆盖）。 */
  putMany(entries: ReadonlyArray<[string, T]>): Promise<void>
  /** 批量读改写：在表的写锁内读当前整表，按 ids 的顺序对每个 key 求 fn(此刻的行，没有为 undefined)，结果写回（同一个 key 出现几次就依次算几次），
   *  整份只写一次。ids 为空不写。 */
  mergeMany(ids: readonly string[], fn: (current: T | undefined, key: string) => T): Promise<void>
}
