import type { OpJournalOptions } from '../../src/storage/op-journal.ts'
import { loadSqliteQuietly } from '../../src/storage/root-lock.ts'

/** 可以随时让操作日志库「正忙」：别的连接占着，打开就报忙。refused 是到现在挡下了几次，证明走到过。已经打开着的连接不受影响，要先关掉。 */
export function busySqlite(isBusy = false): { state: { isBusy: boolean; refused: number }; load: NonNullable<OpJournalOptions['loadSqlite']> } {
  const sqlite = loadSqliteQuietly()!
  const state = { isBusy, refused: 0 }
  class DatabaseSync extends sqlite.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof sqlite.DatabaseSync>) {
      if (state.isBusy) {
        state.refused++
        throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
      }
      super(...args)
    }
  }
  return { state, load: () => ({ DatabaseSync }) }
}
