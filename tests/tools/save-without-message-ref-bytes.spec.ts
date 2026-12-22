import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { executeSave, type SaveArgs, type SaveToolDeps } from '../../src/tools/save.ts'
import { fakeExec } from '../helpers/exec.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { posixPath } from '../helpers/posix-path.ts'

// 不带 messageRef 的保存和加这个参数之前逐字节相同：同一组输入、同一时钟、同一串随机数，把落盘的记忆文件和历史版本整理成文本，
// 和加参数之前那一版代码跑同一流程写下的文本（tests/fixtures/save-without-message-ref.txt）比对。

const T0 = Date.UTC(2026, 9, 1, 8)
const MINUTE = 60_000
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-save-bytes-'))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  // 记忆 id、操作 id、临时文件名都取随机数：换成固定的一串，两版代码调用次数相同时取到的值相同
  let n = 0
  vi.spyOn(Math, 'random').mockImplementation(() => ((++n * 0.6180339887498949) % 1))
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

/** 记忆根下的全部 .md 文件（记忆文件、历史版本、主题索引），按路径排序拼成一段文本。 */
async function writtenFiles(): Promise<string> {
  const files: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.name.endsWith('.md')) files.push(path)
    }
  }
  await walk(root)
  const parts = await Promise.all(files.sort().map(async f => `== ${posixPath(relative(root, f))} ==\n${await readFile(f, 'utf8')}`))
  return parts.join('\n')
}

it('不带 messageRef 的新建、整条更新、精确修改、补证、状态变化，落盘文件和加参数之前逐字节相同', async () => {
  const now = () => Date.now()
  const sidecar = new SidecarStore({ root, log: quiet, now, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now }), quiet, sidecar.recallStats)
  let lastSeq = 1
  const deps: SaveToolDeps = {
    store,
    registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
    snapshots: new SnapshotStore(sidecar.snapshots),
    decisions: new PendingDecisionsStore(sidecar.pending, sidecar.lock),
    host: {
      saveContextOf: async () => ({ workspacePath: '/proj', session: { id: 'A', lastSeq, turnStartSeq: lastSeq - 1 } }),
      readSessionLog: async () => ({
        header: { id: 'A', isSeeded: false }, inheritedEventCount: 0,
        events: Array.from({ length: lastSeq + 1 }, (_, seq) => seq % 2 === 0
          ? { seq, type: 'turn/start', time: T0 + seq }
          : messageFrom('user', seq, '记一下', T0 + seq)),
      }),
    },
    memoryRoot: '/mem',
  }
  const save = async (args: SaveArgs) => {
    vi.setSystemTime(Date.now() + MINUTE)
    lastSeq += 2
    const result = await executeSave(args, fakeExec(), deps)
    if (result.kind !== 'saved' && result.kind !== 'updated') throw new Error(JSON.stringify(result))
    return result.record
  }
  const created = await save({
    action: 'create', type: 'project', scope: 'workspace', sourceMode: 'user-explicit',
    name: '端口', content: '项目定了端口用 3000。', summary: '端口用 3000', tags: ['port'],
  })
  const { id } = created
  await save({ action: 'update', id, change: 'refine', sourceMode: 'user-explicit', name: '端口', type: 'project', scope: 'workspace', content: '项目定了端口用 3000，原因：和网关一致。', summary: '端口用 3000', tags: ['port'] })
  await save({ action: 'update', id, change: 'correct', sourceMode: 'user-explicit', edits: [{ oldString: '网关', newString: '反向代理' }] })
  await save({ action: 'update', id, change: 'corroborate', sourceMode: 'user-explicit' })
  await save({ action: 'update', id, change: 'state-change', changeReason: '换了部署方式', sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '8080' }] })
  await expect(await writtenFiles()).toMatchFileSnapshot('../fixtures/save-without-message-ref.txt')
})
