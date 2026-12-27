import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { FileVersionHistory, STATE_CHANGE_VERSION } from '../../src/storage/history.ts'
import { GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { UnprocessedPlace } from '../../src/storage/table.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { breakMidway, clearReadFaults, failRead } from '../helpers/read-faults.ts'

// 项目目录是一条链接，它的标记只有取清单的那一次读取失败，紧接着又读得出：这次清单里没有这个项目，
// 后面读得出不能当成这个项目已经查过。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const WS = '/projects/demo'
const IN_WS = { scope: 'workspace', workspacePath: WS } as const
const GLOBAL = { kind: 'global' } as const
const DAY = 86_400_000

let base: string
let root: string
let table: FileTable
const history = new FileVersionHistory()
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-root-once-'))
  root = join(base, 'memories')
  table = new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, now: () => 1_000 * DAY })
})
afterEach(async () => {
  await clearReadFaults()
  await rm(base, { recursive: true, force: true })
})

const globalDir = () => join(root, GLOBAL_DIR)
/** 把项目目录挪到记忆根之外，根下只留一条叫 name 的链接；返回链接和经它读标记的路径。 */
async function behindLink(name = workspaceDirName(WS)) {
  const parked = join(base, 'parked')
  await rename(join(root, workspaceDirName(WS)), parked)
  const link = join(root, name)
  await mkdir(root, { recursive: true })
  await symlink(parked, link, 'junction')
  return { link, marker: join(link, WORKSPACE_MARKER) }
}
const saveVersion = (dir: string) => history.write({ dir, loc: { scope: 'global' } }, {
  versionId: '20231114T221320000Z', record: record({ id: 'mem_a', content: '第一版' }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [],
})

describe('项目链接的标记只读失败一次', () => {
  it('核对历史：记忆在那个项目里、历史还留在全局，历史不当成没人要的删掉', async () => {
    await table.create(record({ id: 'mem_a', ...IN_WS }))
    await table.create(record({ id: 'mem_b', name: '旁观' }))
    const { link, marker } = await behindLink()
    await saveVersion(globalDir())
    const fault = failRead(marker)
    await table.maintain([globalDir()])
    expect(fault.failed).toBe(1)
    expect([...await history.memoryIds(globalDir()), ...await history.memoryIds(link)]).toEqual(['mem_a'])
  })

  it('彻底删除：以前住过的那个项目里的历史没清到，报出来', async () => {
    await table.create(record({ id: 'mem_b', ...IN_WS }))
    await table.create(record({ id: 'mem_a' }))
    const { link, marker } = await behindLink()
    await saveVersion(link)
    const fault = failRead(marker)
    const unprocessed: UnprocessedPlace[] = []
    expect(await table.delete('mem_a', GLOBAL, undefined, undefined, { unprocessed })).toBe(true)
    expect(fault.failed).toBe(1)
    expect(await history.memoryIds(link)).toEqual(['mem_a'])
    expect(unprocessed.map(u => [u.what, u.reason, relative(root, u.dir)])).toEqual([['history', 'unlisted', workspaceDirName(WS)]])
  })

  it('清掉并成版本的记忆：它并入的那条在那个项目里，没找到就这次先不清', async () => {
    await table.create(record({ id: 'mem_keep', ...IN_WS }))
    await table.create(record({ id: 'mem_a', status: 'deleted', deletedAt: 999 * DAY, mergedInto: { id: 'mem_keep', scopeKey: WS, as: 'version' } }))
    const { marker } = await behindLink('改过的名字')
    // 找它时列两次清单：按 id 找一次，核对这个项目的目录读没读全一次
    const fault = failRead(marker, 2)
    await expect(table.delete('mem_a', GLOBAL, undefined, undefined, { isHistoryCarried: true })).rejects.toThrow('未删除')
    expect(fault.failed).toBe(2)
    expect(await table.locate('mem_a', GLOBAL)).toBeDefined()
  })

  it('列全部副本：名单快照读得出、取清单时读失败，不答读全了', async () => {
    await table.create(record({ id: 'mem_a', ...IN_WS }))
    const { marker } = await behindLink()
    let failed = () => 0
    breakMidway({ read: marker, nth: 2 }, () => {
      const fault = failRead(marker)
      failed = () => fault.failed
      return fault
    })
    const copies = await table.completeCopiesOf(['mem_a'])
    expect(failed()).toBe(1)
    expect(copies).toBeUndefined()
    expect(await table.completeCopiesOf(['mem_a'])).toEqual(new Map([['mem_a', [{ kind: 'workspace', workspacePath: WS }]]]))
  })
})
