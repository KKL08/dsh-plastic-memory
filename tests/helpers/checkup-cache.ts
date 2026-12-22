import { afterEach, beforeEach } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CheckupCache } from '../../src/storage/checkup-cache.ts'
import { CHECKUP_CACHE_FILE } from '../../src/storage/paths.ts'
import type { SqliteModule } from '../../src/storage/root-lock.ts'
import { removeTree } from './remove-tree.ts'

/** 每条用例单独建目录。同一用例里多次打开的是同一个库，收尾时 removeTree 先关掉没关的连接再删目录。 */
export function useCheckupCache() {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-checkup-cache-')) })
  afterEach(() => removeTree(dir))

  const path = () => join(dir, CHECKUP_CACHE_FILE)
  function open(loadSqlite?: () => SqliteModule | undefined) {
    const warnings: string[] = []
    const errors: string[] = []
    const log = { info() {}, warn: (m: string) => { warnings.push(m) }, error: (m: string) => { errors.push(m) } }
    const cache = new CheckupCache({ path: path(), log, ...(loadSqlite !== undefined ? { loadSqlite } : {}) })
    return { cache, warnings, errors }
  }
  const raw = () => new DatabaseSync(path())
  return { dir: () => dir, path, open, raw }
}
