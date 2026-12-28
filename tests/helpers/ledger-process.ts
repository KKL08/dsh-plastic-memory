import { join } from 'node:path'
import { vi } from 'vitest'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { ledgerSteps } from '../../src/governance/op-steps.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { busySqlite } from './busy-sqlite.ts'
import { noInstructions } from './instructions.ts'
import { sidecarSchemas } from './sidecar-schemas.ts'

export const T0 = 1_800_000_000_000

/**
 * 记忆根 root 上的一个「进程」：自己的锁和操作日志连接，真文件表、真账本。logged 收告警。用完调 close。
 * sqlite.isBusy 置真、再 journal.close()，操作日志从此读不出。
 */
export function ledgerProcess(root: string) {
  const logged: string[] = []
  const log = { info() {}, error() {}, debug() {}, warn: (...args: unknown[]) => { logged.push(args.map(String).join(' ')) } }
  const { state: sqlite, load: loadSqlite } = busySqlite()
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log, loadSqlite })
  const lock = createRootLock({ root, log })
  const now = () => T0 + 10
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log, lock, now })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log, lock, journal, now }), log, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, lock)
  store.registerSteps(ledgerSteps(decisions, log))
  const deps = {
    store, decisions, snapshots: new SnapshotStore(sidecar.snapshots), log, now, instructions: noInstructions,
    ignores: { unignoreIfSame: async () => false },
  }
  return {
    store, decisions, journal, sqlite, deps, logged, close: () => journal.close(),
    /** 直接种一条账本条目。 */
    putEntry: (entry: PendingDecision) => sidecar.pending.put(entry.id, entry),
    entryPath: (id: string) => join(root, STATE_DIR, 'pending', `${id}.json`),
    content: async (id: string) => store.get(id).then(r => [r?.content, r?.status]),
    /** 从此操作日志读不出（别的连接占着）。 */
    lockJournal: () => {
      journal.close()
      sqlite.isBusy = true
    },
    /** 从此进不了写入段：这个进程算是退出了，之后收拾残局的代码也都没跑。 */
    exit: () => {
      vi.spyOn(store, 'writeSection').mockRejectedValue(new Error('进程退出'))
      return new Error('进程退出')
    },
  }
}
