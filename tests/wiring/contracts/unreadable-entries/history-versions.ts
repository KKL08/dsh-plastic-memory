import { expect, onTestFinished } from 'vitest'
import { rename, symlink } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { commitChange, historySteps } from '../../../../src/commit-change.ts'
import { SnapshotStore } from '../../../../src/governance/snapshots.ts'
import { thinHistory } from '../../../../src/history-thinning.ts'
import { premiseDigest } from '../../../../src/links.ts'
import { DAY_MS } from '../../../../src/retention.ts'
import { FileTable } from '../../../../src/storage/file-table.ts'
import { STATE_CHANGE_VERSION, layerOf, newVersionId } from '../../../../src/storage/history.ts'
import { OpJournal } from '../../../../src/storage/op-journal.ts'
import { HISTORY_DIR, SNAPSHOTS_DIR, STATE_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../../../src/storage/paths.ts'
import { createRootLock } from '../../../../src/storage/root-lock.ts'
import { SidecarStore } from '../../../../src/storage/sidecar.ts'
import { MemoryStore } from '../../../../src/store.ts'
import { NOW, SESSION_WS, root } from '../../../helpers/gui-command-env.ts'
import { record } from '../../../helpers/record.ts'
import { breakMidway, failRead, type FailingRead, type MidwayFault } from '../../../helpers/read-faults.ts'
import { sidecarSchemas } from '../../../helpers/sidecar-schemas.ts'
import type { UnreadableEntry } from './entry.ts'

// 会丢掉历史版本的入口：改写正文之前要把旧的那版留成历史版本，记忆文件、改前快照读不出时留不成；清理过期版本时漏读了引用它们的记忆。

const memories = () => join(root, 'memories')
const snapshotsDir = () => join(memories(), STATE_DIR, SNAPSHOTS_DIR)

/** 一个「进程」：自己的锁、日志连接和侧表，留历史版本的步骤已登记。 */
function open() {
  const journal = new OpJournal({ path: join(root, 'journal', 'op-journal.sqlite'), log: console })
  onTestFinished(() => journal.close())
  const lock = createRootLock({ root: memories(), log: console })
  const sidecar = new SidecarStore({ root: memories(), schemas: sidecarSchemas, log: console, lock })
  const store = new MemoryStore(new FileTable({ root: memories(), stats: sidecar.recallStats, log: console, lock, journal }), console, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  store.registerSteps(historySteps(store, snapshots))
  return { store, snapshots, journal }
}
type World = ReturnType<typeof open>

async function seeded() {
  const w = open()
  await w.store.create(record({ id: 'mem_a', name: '部署方式', content: '第一版' }))
  return { w, path: (await w.store.locate('mem_a'))!.filePath }
}
const change = async (w: World) => commitChange(
  { target: (await w.store.get('mem_a'))!, kind: 'state-change', fields: { content: '第二版' }, by: 'main', at: NOW }, { store: w.store, snapshots: w.snapshots },
)
const errorOf = (done: Promise<unknown>) => done.then(() => undefined, (error: unknown) => String(error))
async function expectState(w: World, content: string, versions: string[]) {
  const found = (await w.store.locate('mem_a'))!
  expect(found.record.content).toBe(content)
  expect((await w.store.history.list(layerOf(found), 'mem_a')).versions.map(v => v.record.content)).toEqual(versions)
}

/** 上一个进程写成了正文、还没留档就退出，这个进程带着 breaking 造的故障补做。 */
function recovers(fault: string, breaking: (path: string, snapshotPath: string, hit: (read: FailingRead) => FailingRead) => MidwayFault | FailingRead): UnreadableEntry {
  return {
    entry: '补做被打断的改写，留历史版本后销掉日志里的那一行', fault,
    async run(logged) {
      const { w: previous, path } = await seeded()
      const exit = breakMidway({ written: p => p.includes(`${sep}${HISTORY_DIR}${sep}`) }, () => { throw new Error('进程退出') })
      await change(previous).catch(() => undefined)
      await exit.restore()
      const [op] = previous.journal.pending()
      const next = open()
      const [snapshot] = await next.snapshots.list()
      let read: FailingRead | undefined
      const broken = breaking(path, join(snapshotsDir(), `${snapshot!.id}.json`), made => (read = made))
      await next.store.create(record({ id: 'mem_b', name: '第一次' }))
      return {
        isHit: read !== undefined && read.failed > 0,
        expectKept: async () => {
          await broken.restore()
          expect(next.journal.pending().map(row => row.op)).toEqual([op!.op])
          expect((await next.snapshots.get(snapshot!.id))?.data.map(r => r.content)).toEqual(['第一版'])
        },
        expectReported: () => { expect(logged()).toContainEqual(expect.stringContaining(`补做被打断的操作 ${op!.op} 失败`)) },
        after: { redone: async () => {
          await next.store.create(record({ id: 'mem_c', name: '第二次' }))
          await expectState(next, '第二版', ['第一版'])
          expect(next.journal.pending()).toEqual([])
        } },
      }
    },
  }
}

/** 清理过期历史版本的途中，根下一个改名链接的项目有一次认不出来：nth 是标记第几次读。那个项目里的决定引用着全局记忆的一个过期版本。 */
function thins(fault: string, nth: number): UnreadableEntry {
  return {
    entry: '清理过期的历史版本，删掉没有引用的', fault,
    async run(logged) {
      const w = open()
      const inProject = { scope: 'workspace', workspacePath: SESSION_WS } as const
      await w.store.create(record({ id: 'mem_a', content: '现在' }))
      const layer = layerOf((await w.store.locate('mem_a'))!)
      const versionOf = (content: string, endedAt: number) =>
        ({ versionId: newVersionId(endedAt, []), record: record({ id: 'mem_a', content }), extras: {}, startedAt: endedAt - 1, endedAt, kind: STATE_CHANGE_VERSION, writes: [] })
      const cited = versionOf('被引用的', NOW - 60 * DAY_MS)
      await w.store.history.write(layer, cited)
      await w.store.history.write(layer, versionOf('没有引用的', NOW - 50 * DAY_MS))
      const decision = record({ id: 'mem_d', type: 'decision', premises: [{ id: 'mem_a', digest: premiseDigest(cited.record) }], ...inProject })
      await w.store.create({ ...decision, premises: [] })
      const project = join(memories(), workspaceDirName(SESSION_WS))
      // 列项目目录漏了它，漏算的是它历史版本里的引用；读全部记忆漏了它，漏算的是它记忆里的引用
      await (nth === 2
        ? w.store.history.write({ dir: project, loc: inProject }, { ...versionOf('', NOW - DAY_MS), record: decision })
        : w.store.put(decision, { kind: 'workspace', workspacePath: SESSION_WS }))
      await rename(project, join(root, 'moved-project'))
      const link = join(memories(), 'renamed-project')
      await symlink(join(root, 'moved-project'), link, 'junction')
      const thin = () => thinHistory({ store: w.store, snapshots: w.snapshots }, { kind: 'global' }, { mode: 'cleanup', keepAllDays: 14 }, NOW, console)
      const left = async () => (await w.store.history.list(layer, 'mem_a')).versions.map(v => v.record.content)
      let read: FailingRead | undefined
      const marker = join(link, WORKSPACE_MARKER)
      const midway = breakMidway({ read: marker, nth }, () => (read = failRead(marker)))
      await thin()
      return {
        isHit: read !== undefined && read.failed > 0,
        expectKept: async () => {
          await midway.restore()
          expect(await left()).toEqual(['被引用的', '没有引用的'])
        },
        expectReported: () => { expect(logged()).toContainEqual(expect.stringContaining('有历史版本这次没疏化')) },
        after: { redone: async () => {
          await thin()
          expect(await left()).toEqual(['被引用的'])
        } },
      }
    },
  }
}

export const HISTORY_VERSION_ENTRIES: UnreadableEntry[] = [
  {
    entry: '改写记忆的正文，旧的那版留成历史版本', fault: '拍完改前快照之后记忆文件读取失败',
    async run() {
      const { w, path } = await seeded()
      let read: FailingRead | undefined
      const midway = breakMidway({ written: p => p.startsWith(snapshotsDir() + sep) && p.endsWith('.json') }, () => (read = failRead(path, 1)))
      const error = await errorOf(change(w))
      return {
        isHit: read !== undefined && read.failed > 0,
        expectKept: async () => {
          await midway.restore()
          await expectState(w, '第一版', [])
        },
        expectReported: () => { expect(error).toContain('这次没有改动它') },
        after: { redone: async () => {
          expect((await change(w)).kind).toBe('written')
          await expectState(w, '第二版', ['第一版'])
        } },
      }
    },
  },
  // 第一次读是认上次写成了没有，第二次起才是留档时的定位
  recovers('定位那条记忆时文件读取失败', (path, _snapshot, hit) => breakMidway({ read: path, nth: 2 }, () => hit(failRead(path, Infinity)))),
  recovers('改前快照读取失败', (_path, snapshotPath, hit) => hit(failRead(snapshotPath, Infinity))),
  // 第一次读在名单快照里
  thins('列项目目录时一个改名链接的项目没认出来', 2),
  thins('读全部记忆时一个改名链接的项目没认出来', 3),
]
