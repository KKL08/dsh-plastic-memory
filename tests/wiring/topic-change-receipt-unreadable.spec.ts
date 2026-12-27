import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import { scopeAt } from '../../src/scope.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { STATE_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { UNSORTED_TITLE, readIndex } from '../../src/topic-index.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { candidate, record } from '../helpers/record.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { applied } from '../helpers/topic-placement.ts'

// 用 update 只改一条记忆的主题时，刚建的整理记录读不出、回执记不上：索引改了就再也撤不回来，所以不能动索引。
// 走真实的保存管线，真实目录、操作日志和侧表。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const NOW = 1_700_000_000_000
const WS = '/work/topics'

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
  await clearReadFaults()
  await cleanup?.()
})

/** 项目里 mem_a 原来在「发版」，把它改到「上线」。isBroken：整理记录一建好就读不出，改完再恢复。 */
async function moved(isBroken: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'pm-topic-receipt-'))
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log: quiet })
  cleanup = async () => {
    journal.close()
    await rm(root, { recursive: true, force: true })
  }
  const lock = createRootLock({ root, log: quiet })
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, lock, now: () => NOW })
  const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet, lock, journal, now: () => NOW })
  const store = new MemoryStore(table, quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  const dir = join(root, workspaceDirName(WS))
  await store.create(record({ id: 'mem_a', scope: 'workspace', workspacePath: WS }))
  await table.maintain([dir])
  await applied(table, dir, { kind: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版' })
  let reads: FailingRead | undefined
  if (isBroken) {
    let entryPath = ''
    breakMidway({ written: (path) => {
      if (!path.startsWith(join(root, STATE_DIR, 'pending') + sep) || !path.endsWith('.json')) return false
      entryPath = path
      return true
    } }, () => (reads = failRead(entryPath, Infinity)))
  }
  const result = await runSavePipeline(candidate({
    action: 'update', id: 'mem_a', topic: '上线', name: undefined, type: undefined, scope: undefined, content: undefined, summary: undefined, tags: undefined, force: undefined,
  }), {
    store, decisions, snapshots: new SnapshotStore(sidecar.snapshots), registry: buildTypeRegistry({ template: 'office', customTypes: {} }), workspacePath: WS,
    session: { id: 'sess-1', lastSeq: 1, turnStartSeq: 1 }, callId: 'call-1', now: () => NOW,
  }).catch((error: unknown) => ({ kind: 'thrown' as const, error }))
  const failed = reads?.failed ?? 0
  await clearReadFaults()
  return {
    result, failed, topic: readIndex((await store.readIndex(scopeAt(WS)))!).topics.find(t => t.memberIds.includes('mem_a'))?.name,
    receipts: (await decisions.listSettled()).map(d => d.indexRun?.receipts.length),
  }
}

it('读得出时：换到新主题，整理记录上有一份回执', async () => {
  expect(await moved(false)).toMatchObject({ result: { kind: 'updated' }, topic: '上线', receipts: [1] })
})

describe('整理记录建好之后读不出', () => {
  it('前提：记回执时读失败过，整理记录上没有回执', async () => {
    const r = await moved(true)
    expect(r.failed).toBeGreaterThan(0)
    expect(r.receipts).toEqual([0])
  })

  it.fails('还在原来的主题里', async () => {
    expect((await moved(true)).topic).toBe('发版')
  })
})
