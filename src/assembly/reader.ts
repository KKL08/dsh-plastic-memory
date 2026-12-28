import type { CallContext } from '../capabilities/call.ts'
import type { ContextHost } from '../capabilities/caller-identity.ts'
import type { SessionLogs } from '../capabilities/session-logs.ts'
import type { ToolResultLimit } from '../capabilities/tool-result-limit.ts'
import { adviceIgnoreSchema, memorySnapshotSchema, pendingDecisionSchema, scanCacheSchema } from '../governance/schema.ts'
import { SnapshotStore } from '../governance/snapshots.ts'
import { retentionMsReader } from '../retention.ts'
import type { RootLock } from '../root-lock.ts'
import { prereadSnapshot } from '../runtime.ts'
import { FullTextLedger } from '../search/full-text-ledger.ts'
import { FileTable } from '../storage/file-table.ts'
import { SidecarStore } from '../storage/sidecar.ts'
import type { MemoryLogger } from '../storage/table.ts'
import { MemoryStore } from '../store.ts'
import { searchDefinition } from '../tool-defs/search.ts'
import { snapshotDefinition, type SnapshotToolBindingDeps } from '../tool-defs/snapshot.ts'
import { sourceDefinition, type SourceToolBindingDeps } from '../tool-defs/source.ts'
import type { MemoryToolDefinition } from '../tool-defs/tool-definition.ts'
import type { SearchToolDeps } from '../tools/search.ts'
import type { SnapshotToolArgs, SnapshotToolResult } from '../tools/snapshot.ts'
import type { TypeRegistry } from '../type-registry.ts'
import type { CoreSettings } from './settings.ts'
import { createTypeTable } from './type-table.ts'

export interface ReaderInputs {
  memoryRoot: string
  settings: CoreSettings
  /** 这个宿主的会话用不用全局记忆，同核心装配。 */
  usesGlobal: boolean
  log: MemoryLogger
  /** toolResultPrunerOf 必须给，没有裁剪服务的宿主答 undefined：不给这个方法，检索不限输出长度。 */
  host: ContextHost<CallContext> & Pick<SessionLogs, 'readSessionLog' | 'sessionTitleOf'> & ToolResultLimit
}

/** 列和看快照。建、恢复要写，走核心装配。 */
type SnapshotReadTool = MemoryToolDefinition<ReturnType<typeof snapshotDefinition>['parameters'], Extract<SnapshotToolArgs, { action: 'list' | 'show' }>, SnapshotToolResult>

/** 只读装配给出的东西：只有读操作。存储和各执行器的依赖不给，那上面有写方法（删历史、打包），有的不经过写锁。 */
export interface Reader {
  registry: TypeRegistry
  /** 三个只读工具的定义，用的时候现取：检索的说明按当时的类型表写。 */
  tools: {
    search: () => ReturnType<typeof searchDefinition>
    source: () => ReturnType<typeof sourceDefinition>
    snapshot: () => SnapshotReadTool
  }
  /** 会话开头带入用的预读（见 prereadSnapshot）。 */
  preread: (workspacePath: string | undefined) => ReturnType<typeof prereadSnapshot>
  /** 类型设置变了时重建类型表（见 createTypeTable）。 */
  rebuildTypes: () => boolean
}

/** 只读的一套用的锁：谁要写就在这里抛错，不会悄悄写进去。 */
const NO_WRITES: RootLock = {
  run: async () => { throw new Error('这一套装配只读，不能写记忆根') },
}

/**
 * 只读装配：检索、看出处、列和看快照、快照预读。只碰记忆根，不写一个字节：不进写入段（也就不补做没写完的操作）、
 * 不带操作日志和派生索引（按 id 找记忆时扫目录）、不记召回和使用信号、不建快照缓存（也就没有维护和历史清理）。
 * 顺带的写都在这里不接，不在各执行器里逐个关。同核心装配，建的时候不碰磁盘；类型重名在这里抛错。
 */
export function assembleReader({ memoryRoot, settings, usesGlobal, log, host }: ReaderInputs): Reader {
  const typeTable = createTypeTable(settings, log)
  const { registry } = typeTable
  const sidecar = new SidecarStore({
    root: memoryRoot, lock: NO_WRITES, log,
    schemas: { snapshots: memorySnapshotSchema, pending: pendingDecisionSchema, scanCache: scanCacheSchema, adviceIgnores: adviceIgnoreSchema },
  })
  const store = new MemoryStore(new FileTable({ root: memoryRoot, lock: NO_WRITES, stats: sidecar.recallStats, log }), log, undefined)
  const snapshots = new SnapshotStore(sidecar.snapshots, { retentionMs: retentionMsReader(() => settings.retention.days.get(), message => log.warn(message)), log })

  const search: SearchToolDeps = {
    store, registry, host, fullTextLedger: new FullTextLedger(),
    searchSource: () => 'memory',
    outputBudget: () => settings.search.outputCharBudget.get(),
    tokenizer: { userDictionaryPath: () => settings.search.userDictionaryPath.get(), log },
  }
  const source: SourceToolBindingDeps = { store, host }
  const snapshot: SnapshotToolBindingDeps = { store, snapshots, host }

  return {
    registry,
    tools: { search: () => searchDefinition(search), source: () => sourceDefinition(source), snapshot: () => snapshotDefinition(snapshot) },
    preread: workspacePath => prereadSnapshot(store, workspacePath, usesGlobal),
    rebuildTypes: typeTable.rebuild,
  }
}
