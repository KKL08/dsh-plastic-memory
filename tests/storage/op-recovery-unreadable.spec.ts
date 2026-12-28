import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal, type PendingOp } from '../../src/storage/op-journal.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { newWriteOp } from '../../src/storage/table.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { breakMidway, clearReadFaults, corruptFile, failRead, type ReadFault } from '../helpers/read-faults.ts'

// 写入提交之后进程退出，下一个进程补做时项目目录的标记文件一时读不出：不能当成没提交而作废，也不能拿着空记录把步骤做掉。
// 真实目录、真操作日志、真写锁。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL = { kind: 'global' } as const
const WS = '/projects/demo'
const IN_WS = { kind: 'workspace', workspacePath: WS } as const
const STEP = 'test-step'

const roots: string[] = []
const journals: OpJournal[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const journal of journals) journal.close()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** 一个「进程」：自己的锁、自己的日志连接；ran 是提交后的步骤各拿到哪条记忆。 */
function open(root: string) {
  const journal = new OpJournal({ path: join(root, 'journal', 'op-journal.sqlite'), log: quiet })
  journals.push(journal)
  const memories = join(root, 'memories')
  const table = new FileTable({ root: memories, stats: new InMemoryKvTable<RecallStats>(), log: quiet, lock: createRootLock({ root: memories, log: quiet }), journal })
  const ran: Array<string | undefined> = []
  table.registerStep(STEP, async (_step, ctx) => { ran.push(ctx.record?.content) })
  return { table, journal, ran, marker: join(memories, workspaceDirName(WS), WORKSPACE_MARKER) }
}

const touch = (table: FileTable, summary: string) => table.update('mem_other', GLOBAL, r => ({ ...r, summary }))

type Breaking = (at: { marker: string; filePath: string }) => ReadFault & { failed?: number } | Promise<ReadFault>
const markerUnreadable: Breaking = ({ marker }) => failRead(marker, Infinity)
const markerGone: Breaking = async ({ marker }) => {
  const text = await readFile(marker, 'utf8')
  await rm(marker)
  return { restore: () => writeFile(marker, text) }
}
const fileCorrupted: Breaking = ({ filePath }) => corruptFile(filePath, s => s.replace(/^type: .*$/m, 'type: ['))

/** 上一个进程改完正文就退出，下一个进程进两次写入段：第一次按 breaking 读不出（不给时读得出），第二次已经恢复。 */
async function recovered(isMarked: boolean, breaking?: Breaking) {
  const root = await mkdtemp(join(tmpdir(), 'pm-recovery-unreadable-'))
  roots.push(root)
  const previous = open(root)
  await previous.table.create(record({ id: 'mem_other', name: '旁观' }))
  await previous.table.create(record({ id: 'mem_a', scope: 'workspace', workspacePath: WS, content: '第一版' }))
  const { filePath } = (await previous.table.locate('mem_a', IN_WS))!
  const op = newWriteOp({ steps: [{ kind: STEP }] })
  // 文件换上去、日志行上还没记「已提交」时退出：在换名之后抛错，后面的都不跑
  const exit = isMarked ? undefined : breakMidway({ written: path => path === filePath }, () => { throw new Error('进程退出') })
  await previous.table.update('mem_a', IN_WS, r => ({ ...r, content: '第二版' }), op).catch((err: unknown) => { if (isMarked) throw err })
  await exit?.restore()
  const left: PendingOp[] = previous.journal.pending()
  const content = (await previous.table.locate('mem_a', IN_WS))?.record.content
  previous.journal.close()

  const next = open(root)
  const fault = await breaking?.({ marker: next.marker, filePath })
  await touch(next.table, '第一次')
  const whileBroken = { ran: [...next.ran], pending: next.journal.pending().map(row => row.op) }
  await fault?.restore()
  await touch(next.table, '第二次')
  return { left, op: op.id, content, failed: fault !== undefined && 'failed' in fault ? fault.failed ?? 0 : 0, whileBroken, ran: next.ran, pending: next.journal.pending() }
}

describe.each([
  ['日志行上还没记已提交', false],
  ['日志行上记着已提交', true],
])('补做时项目目录的标记读不出，%s', (_name, isMarked) => {
  let outcome: Awaited<ReturnType<typeof recovered>>
  beforeAll(async () => { outcome = await recovered(isMarked, markerUnreadable) })

  it('前提：文件已经写成、日志里留着这一行，补做时标记读取失败过', () => {
    expect(outcome.content).toBe('第二版')
    expect(outcome.left.map(row => [row.op, row.isCommitted === true])).toEqual([[outcome.op, isMarked]])
    expect(outcome.failed).toBeGreaterThan(0)
  })

  it('标记读得出时，补做拿着写成的那条记忆做提交后的步骤', async () => {
    expect((await recovered(isMarked)).ran).toEqual(['第二版'])
  })

  it('标记恢复后，提交后的步骤拿着写成的那条记忆做过', () => {
    expect(outcome.ran).toContain('第二版')
  })

  it.each([
    ['项目目录的标记没了', markerGone],
    ['写成的那个文件解析不了', fileCorrupted],
  ])('%s：这一行留着、步骤不做，恢复后补上', async (_what, breaking) => {
    const { op, whileBroken, ran, pending } = await recovered(isMarked, breaking)
    expect(whileBroken).toEqual({ ran: [], pending: [op] })
    expect(ran).toEqual(['第二版'])
    expect(pending).toEqual([])
  })
})
