import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { WORKSPACE_MARKER } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { readCopyEvidenceForDeletion } from '../../src/tools/workspace-gate.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'

// 据以删除的副本证据：项目的记忆目录是自己起名的链接，取证途中有一次读不出它的标记，不能说成「确实没有」。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const WS = '/work/linked'
const IN_WS = { kind: 'workspace', workspacePath: WS } as const
let base: string
let root: string
let marker: string
/** 刚起来的进程：还没认出过任何项目目录。 */
const open = () => {
  const stats = new InMemoryBatchKvTable<RecallStats>()
  return new MemoryStore(new FileTable({ root, stats, log: quiet }), quiet, stats)
}
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-copy-evidence-'))
  root = join(base, 'memory')
  await open().create(record({ id: 'mem_p', scope: 'workspace', workspacePath: WS }))
  marker = join(await linkProjectOutside(root, join(base, 'volume'), WS, 'my-project'), WORKSPACE_MARKER)
})
afterEach(async () => {
  await clearReadFaults()
  await rm(base, { recursive: true, force: true })
})

it('读得出时：在的说找到，没有的说确实没有', async () => {
  const store = open()
  expect(await readCopyEvidenceForDeletion(store, IN_WS, 'mem_p')).toMatchObject({ kind: 'found', record: { id: 'mem_p' } })
  expect(await readCopyEvidenceForDeletion(store, IN_WS, 'mem_none')).toEqual({ kind: 'absent' })
})

it.each([1, 2, 3])('只有第 %i 次读标记失败：说不准', async (nth) => {
  let fault: FailingRead | undefined
  breakMidway({ read: marker, nth }, () => (fault = failRead(marker)))
  expect(await readCopyEvidenceForDeletion(open(), IN_WS, 'mem_p')).toEqual({ kind: 'unknown' })
  expect(fault?.failed).toBe(1)
})

it('清单认出了项目，随后链接的目标不见了：说不准', async () => {
  const target = join(base, 'volume', 'memories')
  const away = join(base, 'volume', 'away')
  // 第 3 次读标记在列完清单之后：这时把目标挪走，链接本身留着
  const midway = breakMidway({ read: marker, nth: 3 }, async () => {
    await rename(target, away)
    return { restore: () => rename(away, target) }
  })
  const store = open()
  expect(await readCopyEvidenceForDeletion(store, IN_WS, 'mem_p')).toEqual({ kind: 'unknown' })
  expect(midway.isBroken()).toBe(true)
  await midway.restore()
  expect(await readCopyEvidenceForDeletion(store, IN_WS, 'mem_p')).toMatchObject({ kind: 'found' })
})
