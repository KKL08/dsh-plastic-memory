import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { FileVersionHistory, STATE_CHANGE_VERSION } from '../../src/storage/history.ts'
import { GLOBAL_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, clearReadFaults, type ReadFault } from '../helpers/read-faults.ts'

// 整份核对历史版本：记忆已搬到项目目录、历史还留在全局那层，而项目目录是一条此刻断着的链接。找不到这条记忆不等于它没了。真实目录。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。

const quiet = { info() {}, warn() {}, error() {} }
const WS = '/projects/demo'

const roots: string[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** 核对全局那层，之后恢复链接，看历史版本在哪几层。 */
async function reconciled(isHealthy = false) {
  const root = await mkdtemp(join(tmpdir(), 'pm-history-orphan-'))
  roots.push(root)
  const globalDir = join(root, GLOBAL_DIR)
  const wsDir = join(root, workspaceDirName(WS))
  const table = new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet })
  const history = new FileVersionHistory()
  const moved = record({ id: 'mem_a', scope: 'workspace', workspacePath: WS, content: '第二版' })
  await table.create(moved)
  await table.create(record({ id: 'mem_b', name: '旁观' }))
  await history.write({ dir: globalDir, loc: { scope: 'global' } }, {
    versionId: '20231114T221320000Z', record: record({ id: 'mem_a', content: '第一版' }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [],
  })
  const fault: ReadFault | undefined = isHealthy ? undefined : await breakDirectory(wsDir)
  const unverified = (await table.census()).unverified.length
  await table.maintain([globalDir])
  await fault?.restore()
  const isMemoryLeft = (await table.locate('mem_a', { kind: 'workspace', workspacePath: WS })) !== undefined
  return { unverified, isMemoryLeft, inGlobal: await history.memoryIds(globalDir), inProject: await history.memoryIds(wsDir) }
}

describe('记忆所在的项目目录是断掉的链接时，核对全局那层的历史', () => {
  let outcome: Awaited<ReturnType<typeof reconciled>>
  beforeAll(async () => { outcome = await reconciled() })

  it('前提：核对时那个目录核实不了，链接恢复后记忆还在', () => {
    expect(outcome).toMatchObject({ unverified: 1, isMemoryLeft: true })
  })

  it('链接好着时，历史跟到记忆所在的那层', async () => {
    expect(await reconciled(true)).toEqual({ unverified: 0, isMemoryLeft: true, inGlobal: [], inProject: ['mem_a'] })
  })

  it.fails('历史版本还留着', () => {
    expect([...outcome.inGlobal, ...outcome.inProject]).toEqual(['mem_a'])
  })
})
