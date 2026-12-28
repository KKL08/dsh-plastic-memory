import { dirname, join } from 'node:path'
import { snapshotFileStem, type CheckedSnapshots, type SnapshotLeftovers } from '../governance/snapshots.ts'
import type { SnapshotRecord } from '../governance/schema.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { logLine } from '../secrets.ts'
import { DREAM_SNAPSHOTS_DIR, PENDING_DIR, SNAPSHOTS_DIR, STATE_DIR } from '../storage/paths.ts'
import type { MemoryLogger, MemoryStore } from '../store.ts'

/**
 * 彻底删除没处理到的一处，里面可能还有原文。snapshot、copy、history、dream-pack 各是一个文件或目录；
 * snapshot-dir、dream-dir 是整个快照目录没查成，说不出里面有几份；ledger 是待决账本有条目读不出，认不出有没有指向它的。copy、history 就是存储层给的 UnprocessedPlace。
 */
export interface Leftover {
  readonly what: 'snapshot' | 'snapshot-dir' | 'copy' | 'history' | 'dream-pack' | 'dream-dir' | 'ledger'
  /** 记忆文件名由记忆名生成、可能带密钥，给人看的文字只用 dir。 */
  readonly path: string
  readonly dir: string
}

const TEXT: Record<Leftover['what'], (count: number, dirs: string) => string> = {
  snapshot: (count, dirs) => `有 ${count} 份快照未能确认脱敏，里面可能还有原文，在 ${dirs}`,
  'snapshot-dir': (_count, dirs) => `快照目录列不出，里面的快照没能确认脱敏，在 ${dirs}`,
  copy: (count, dirs) => `有 ${count} 处读不出，可能还有同 id 的副本未删除，在 ${dirs}`,
  history: (count, dirs) => `有 ${count} 个位置的历史版本未能核实或清理，在 ${dirs}`,
  'dream-pack': (count, dirs) => `记忆梦境有 ${count} 份快照或还原记录未能清理，里面可能还有原文，在 ${dirs}`,
  'dream-dir': (_count, dirs) => `记忆梦境的快照没有查全，里面可能还有原文，在 ${dirs}`,
  ledger: (_count, dirs) => `待处理账本有条目读不出，里面可能还有原文，在 ${dirs}`,
}

/** 每类一句，句末不带标点；同一处只算一次。都处理到了为空。目录名可能带密钥、带换行：按原始路径数完，写出来时再遮、折成一行（也有调用方拿去写日志）。 */
export function leftoverSentences(leftovers: readonly Leftover[]): string[] {
  return (Object.keys(TEXT) as Array<Leftover['what']>).flatMap((what) => {
    const places = new Map(leftovers.filter(l => l.what === what).map(l => [l.path, l.dir]))
    return places.size === 0 ? [] : [TEXT[what](places.size, [...new Set(places.values())].map(logLine).join('、'))]
  })
}

const stateDirOf = (store: Pick<MemoryStore, 'globalDir'>) => join(dirname(store.globalDir), STATE_DIR)

/** 快照脱敏、清除没处理到的。kept 是分不清同 id 的记录是不是这条记忆的、原样留着的快照文件（见 undecidedSnapshots）。 */
export function snapshotLeftovers(store: Pick<MemoryStore, 'globalDir'>, left: SnapshotLeftovers, kept: readonly string[]): Leftover[] {
  const dir = join(stateDirOf(store), SNAPSHOTS_DIR)
  return [
    ...[...left.ids, ...kept].map(stem => ({ what: 'snapshot', path: join(dir, `${stem}.json`), dir }) as const),
    ...(left.isUnlisted ? [{ what: 'snapshot-dir', path: dir, dir } as const] : []),
  ]
}

/** 这几份快照里还有原文、又分不清是谁的（unsure 见 copyHistory）的快照文件名（见 snapshotFileStem）。 */
export function undecidedSnapshots(
  listing: Pick<CheckedSnapshots, 'snapshots' | 'misnamed'>, unsure: ReadonlyArray<Pick<MemoryRecord, 'id' | 'scope' | 'workspacePath'>>,
): string[] {
  const isUnsure = (r: SnapshotRecord) => r.redacted !== true && unsure.some(u => u.id === r.id && u.scope === r.scope && u.workspacePath === r.workspacePath)
  return listing.snapshots.filter(s => s.data.some(isUnsure)).map(s => snapshotFileStem(listing, s))
}

/** 记忆梦境的快照里没清成的那几个文件。 */
export const packLeftovers = (paths: readonly string[]): Leftover[] => paths.map(path => ({ what: 'dream-pack', path, dir: dirname(path) }))

/** 记忆梦境的快照目录没查成；不给 dir 时是放各个范围的那一级。 */
export function packDirLeftover(store: Pick<MemoryStore, 'globalDir'>, dir = join(stateDirOf(store), DREAM_SNAPSHOTS_DIR)): Leftover {
  return { what: 'dream-dir', path: dir, dir }
}

/** 彻底删除后清待决账本时有条目读不出、没清。 */
export function ledgerLeftover(store: Pick<MemoryStore, 'globalDir'>): Leftover {
  const dir = join(stateDirOf(store), PENDING_DIR)
  return { what: 'ledger', path: dir, dir }
}

/** 删掉这几条记忆之后清待决账本，有条目读不出、没清：记一条日志。 */
export function warnLedgerUnread(memoryIds: readonly string[], log: Pick<MemoryLogger, 'warn'> = console): void {
  log.warn(`[plastic-memory] 待处理账本有条目读不出，指向记忆 ${[...new Set(memoryIds)].map(logLine).join('、')} 的条目可能没清掉`)
}
