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
import { breakMidway, clearReadFaults, corruptFile, failRead, type FailingRead } from '../helpers/read-faults.ts'

// 状态变化要把改前的正文留成历史版本。留档途中记忆文件或改前快照一时读不出：不能当成没有而跳过留档，改动却照样算做完。
// 真实目录、真操作日志、真写锁。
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
async function change(w: World, content = '第二版') {
  const target = (await w.store.get('mem_a'))!
  return commitChange({ target, kind: 'state-change', fields: { content }, by: 'main', reason: '换了', at: T0 + 1000 }, { store: w.store, snapshots: w.snapshots, log: quiet })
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
  it('改前的正文要么还是当前版，要么在历史版本里', () => {
    expect([state.content, ...state.versions]).toContain('第一版')
  })

  it('报错说这次没有改动；恢复可读后再改一次，照常写下并留版本', async () => {
    const { w, path } = await seeded()
    const midway = breakMidway({ written: p => p.startsWith(w.snapshotsDir + sep) && p.endsWith('.json') }, () => failRead(path, Infinity))
    await expect(change(w)).rejects.toThrow('这次没有改动它')
    await midway.restore()
    expect(await stateOf(w)).toEqual({ content: '第一版', versions: [] })
    expect(w.journal.pending()).toEqual([])

    expect((await change(w)).kind).toBe('written')
    expect(await stateOf(w)).toEqual({ content: '第二版', versions: ['第一版'] })
  })

  it('读不出的是同一个目录里别的文件时，照常写下并留版本', async () => {
    const { w, path } = await seeded()
    await w.store.create(record({ id: 'mem_other', name: '旁观' }))
    const other = (await w.store.locate('mem_other'))!.filePath
    expect(other).not.toBe(path)
    const fault = failRead(other, Infinity)
    expect((await change(w)).kind).toBe('written')
    expect(fault.failed).toBeGreaterThan(0)
    await fault.restore()
    expect(await stateOf(w)).toEqual({ content: '第二版', versions: ['第一版'] })
  })
})

describe('正文写成之后、留档时，记忆文件读不出', () => {
  it('报错说已经写下、版本还没留；恢复可读后，下一次写入补上历史版本', async () => {
    const { w, path } = await seeded()
    let read: FailingRead | undefined
    const midway = breakMidway({ written: p => p === path }, () => (read = failRead(path, Infinity)))
    await expect(change(w)).rejects.toThrow('的修改已经保存，不要重复提交')
    expect(read?.failed).toBeGreaterThan(0)
    await midway.restore()
    expect(await stateOf(w)).toEqual({ content: '第二版', versions: [] })
    expect(w.journal.pending()).toHaveLength(1)

    await w.store.create(record({ id: 'mem_b', name: '下一次' }))
    expect(await stateOf(w)).toEqual({ content: '第二版', versions: ['第一版'] })
    expect(w.journal.pending()).toEqual([])
  })
})

/** 上一个进程写成了正文、留档写到一半退出；下一个进程带着 breaking 造的故障进一次写入段。 */
async function interruptedThenRetried<F>(breaking: (path: string, snapshotPath: string) => F | Promise<F>) {
  const { root, w, path } = await seeded()
  const exit = breakMidway({ written: p => p.includes(`${sep}${HISTORY_DIR}${sep}`) }, () => { throw new Error('进程退出') })
  await change(w).catch(() => undefined)
  const isInterrupted = await exit.restore().then(() => w.journal.pending().length === 1)
  const interrupted = await stateOf(w)
  w.journal.close()

  const next = open(root)
  const snapshotPath = join(next.snapshotsDir, `${(await next.snapshots.list())[0]!.id}.json`)
  const fault = await breaking(path, snapshotPath)
  await next.store.create(record({ id: 'mem_b', name: '第一次' }))
  return { root, next, fault, isInterrupted, interrupted }
}

/** 接着恢复可读，下一个进程再进一次写入段。 */
async function recovered(breaking?: (path: string, snapshotPath: string) => { failed: () => number; restore: () => Promise<void> }) {
  const { next, fault, isInterrupted, interrupted } = await interruptedThenRetried((path, snapshotPath) => breaking?.(path, snapshotPath))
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

    it('恢复可读后，改前的正文补成了历史版本', () => {
      expect(outcome.versions).toEqual(['第一版'])
    })
  })

  it('改前快照的内容坏了：再等也回不来，这一步按留不了档做完，不一直挂在日志里', async () => {
    const { next, isInterrupted } = await interruptedThenRetried((_path, snapshotPath) => corruptFile(snapshotPath))
    expect(isInterrupted).toBe(true)
    expect(next.journal.pending()).toEqual([])
    expect(await stateOf(next)).toEqual({ content: '第二版', versions: [] })
  })

  describe('补做之前又改了一次，两次改动的生效时间相同', () => {
    /** 第一次的留档一直补不上，第二次把自己改前的那版写进了同一个版本号；之后恢复可读。 */
    async function changedAgain() {
      const { root, next, fault } = await interruptedThenRetried((_path, snapshotPath) => failRead(snapshotPath, Infinity))
      const [first] = next.journal.pending()
      expect((await change(next, '第三版')).kind).toBe('written')
      expect(fault.failed).toBeGreaterThan(0)
      expect(next.journal.pending().map(row => row.op)).toEqual([first!.op])
      const found = (await next.store.locate('mem_a'))!
      const { versions } = await next.store.history.list(layerOf(found), 'mem_a')
      expect(versions.map(v => [v.versionId, v.record.content])).toEqual([[(first!.steps[0] as unknown as { versionId: string }).versionId, '第二版']])
      await fault.restore()
      return { root, next }
    }
    async function expectBothKept(w: World) {
      const { content, versions } = await stateOf(w)
      expect(content).toBe('第三版')
      expect(versions.sort()).toEqual(['第一版', '第二版'])
      expect(w.journal.pending()).toEqual([])
    }

    it('补留的那版另取一个版本号，两次改前的正文都在', async () => {
      const { next } = await changedAgain()
      await next.store.create(record({ id: 'mem_c', name: '第二次' }))
      await expectBothKept(next)
    })

    it('另取的号写下之后又中断，再补做时认得出已经留过，不多留一版', async () => {
      const { root, next } = await changedAgain()
      const exit = breakMidway({ written: p => p.includes(`${sep}${HISTORY_DIR}${sep}`) && p.endsWith('.md') }, () => { throw new Error('进程退出') })
      await next.store.create(record({ id: 'mem_c', name: '第二次' }))
      await exit.restore()
      expect(next.journal.pending()).toHaveLength(1)
      expect((await stateOf(next)).versions).toHaveLength(2)
      next.journal.close()

      const last = open(root)
      await last.store.create(record({ id: 'mem_d', name: '第三次' }))
      await expectBothKept(last)
    })
  })
})
