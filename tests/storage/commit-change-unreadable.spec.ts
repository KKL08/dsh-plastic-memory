import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { commitChange, historySteps } from '../../src/commit-change.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { layerOf } from '../../src/storage/history.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { HISTORY_DIR, SNAPSHOTS_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'

// 状态变化要把改前的正文留成历史版本。留档途中记忆文件或改前快照一时读不出：不能当成没有而跳过留档，改动却照样算做完。
// 真实目录、真操作日志、真写锁。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const T0 = 1_700_000_000_000
const quiet = { info() {}, warn() {}, error() {} }

const roots: string[] = []
const journals: OpJournal[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const journal of journals) journal.close()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** 一个「进程」：自己的锁、自己的日志连接，历史版本的步骤已登记。 */
function open(root: string) {
  const journal = new OpJournal({ path: join(root, 'journal', 'op-journal.sqlite'), log: quiet })
  journals.push(journal)
  const memories = join(root, 'memories')
  const lock = createRootLock({ root: memories, log: quiet })
  const sidecar = new SidecarStore({ root: memories, schemas: sidecarSchemas, log: quiet, lock })
  const store = new MemoryStore(new FileTable({ root: memories, stats: sidecar.recallStats, log: quiet, lock, journal }), quiet, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  store.registerSteps(historySteps(store, snapshots, quiet))
  return { store, snapshots, journal, snapshotsDir: join(memories, STATE_DIR, SNAPSHOTS_DIR) }
}
type World = ReturnType<typeof open>

async function seeded() {
  const root = await mkdtemp(join(tmpdir(), 'pm-commit-unreadable-'))
  roots.push(root)
  const w = open(root)
  await w.store.create(record({ id: 'mem_a', name: '部署方式', content: '第一版', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
  return { root, w, path: (await w.store.locate('mem_a'))!.filePath }
}
async function change(w: World) {
  const target = (await w.store.get('mem_a'))!
  return commitChange({ target, kind: 'state-change', fields: { content: '第二版' }, by: 'main', reason: '换了', at: T0 + 1000 }, { store: w.store, snapshots: w.snapshots, log: quiet })
}
async function stateOf(w: World) {
  const found = (await w.store.locate('mem_a'))!
  return { content: found.record.content, versions: (await w.store.history.list(layerOf(found), 'mem_a')).versions.map(v => v.record.content) }
}

describe('拍完改前快照、排留档步骤时，记忆文件读不出', () => {
  let read: FailingRead | undefined
  let state: Awaited<ReturnType<typeof stateOf>>
  let snapshotCount: number
  beforeAll(async () => {
    const { w, path } = await seeded()
    // 只有排步骤的那次定位读不出，之后落盘时读得出
    const midway = breakMidway({ written: p => p.startsWith(w.snapshotsDir + sep) && p.endsWith('.json') }, () => (read = failRead(path, 1)))
    await change(w).catch(() => undefined)
    await midway.restore()
    snapshotCount = (await w.snapshots.list()).length
    state = await stateOf(w)
  })

  it('前提：快照拍下了，之后记忆文件读取失败了一次', () => {
    expect(snapshotCount).toBe(1)
    expect(read?.failed).toBe(1)
  })

  // 这次不写、或写了并留下历史版本，都算没丢
  it.fails('改前的正文要么还是当前版，要么在历史版本里', () => {
    expect([state.content, ...state.versions]).toContain('第一版')
  })
})

/** 上一个进程写成了正文、留档写到一半退出；下一个进程进两次写入段：第一次带着 breaking 造的故障，第二次已经恢复。 */
async function recovered(breaking?: (path: string, snapshotPath: string) => { failed: () => number; restore: () => Promise<void> }) {
  const { root, w, path } = await seeded()
  const exit = breakMidway({ written: p => p.includes(`${sep}${HISTORY_DIR}${sep}`) }, () => { throw new Error('进程退出') })
  await change(w).catch(() => undefined)
  const isInterrupted = await exit.restore().then(() => w.journal.pending().length === 1)
  const interrupted = await stateOf(w)
  w.journal.close()

  const next = open(root)
  const snapshotPath = join(next.snapshotsDir, `${(await next.snapshots.list())[0]!.id}.json`)
  const fault = breaking?.(path, snapshotPath)
  await next.store.create(record({ id: 'mem_b', name: '第一次' }))
  await fault?.restore()
  await next.store.create(record({ id: 'mem_c', name: '第二次' }))
  return { isInterrupted, interrupted, failed: fault?.failed() ?? 0, versions: (await stateOf(next)).versions }
}

describe('写成之后、留档之前进程退出，下一个进程补做', () => {
  it('都读得出时，改前的正文补成历史版本', async () => {
    expect((await recovered()).versions).toEqual(['第一版'])
  })

  describe.each([
    // 第一次读是认这次写入提交了没有，第二次起才是留档时的定位
    ['定位那条记忆时文件读不出', (path: string) => {
      let read: FailingRead | undefined
      const midway = breakMidway({ read: path, nth: 2 }, () => (read = failRead(path, Infinity)))
      return { failed: () => read?.failed ?? 0, restore: () => midway.restore() }
    }],
    ['改前快照读不出', (_path: string, snapshotPath: string) => {
      const read = failRead(snapshotPath, Infinity)
      return { failed: () => read.failed, restore: () => read.restore() }
    }],
  ] as const)('%s', (_name, breaking) => {
    let outcome: Awaited<ReturnType<typeof recovered>>
    beforeAll(async () => { outcome = await recovered(breaking) })

    it('前提：正文已写成、历史还没留、日志里有一行待补，补做时读取失败过', () => {
      expect(outcome.isInterrupted).toBe(true)
      expect(outcome.interrupted).toEqual({ content: '第二版', versions: [] })
      expect(outcome.failed).toBeGreaterThan(0)
    })

    it.fails('恢复可读后，改前的正文补成了历史版本', () => {
      expect(outcome.versions).toEqual(['第一版'])
    })
  })
})
