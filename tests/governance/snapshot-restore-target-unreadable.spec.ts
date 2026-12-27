import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { executeSnapshotTool } from '../../src/tools/snapshot.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakDirectory, clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'

// 按快照恢复（不强制覆盖）：拍快照之后又改过的要跳过。改过的那份此刻读不出时，认得出是它的（id 行还在）不能当成没有、照快照写出第二份；
// 连内容都读不出的认不出是谁的，不挡恢复，只是不碰那个文件。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const T0 = 1_700_000_000_000
const roots: string[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** 拍快照之后把 mem_a 改成 later 那样，再按快照恢复；恢复时它按 fault 说的读不出。看它剩几份、改过的正文还在不在。 */
async function restored(later: { name: string }, fault?: 'corrupt' | 'no-content') {
  const root = await mkdtemp(join(tmpdir(), 'pm-restore-target-'))
  roots.push(root)
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => T0 })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => T0 }), quiet, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  await store.create(record({ id: 'mem_a', name: '原来的名字', content: '拍快照时的正文' }))
  const snapshot = await snapshots.capture({ operation: 'pre-update', description: '改之前', records: [(await store.get('mem_a'))!] }, T0)
  await store.update({ id: 'mem_a' }, r => ({ ...r, ...later, content: '之后改的正文' }))
  const { filePath } = (await store.locate('mem_a'))!
  const made = fault === undefined ? undefined
    : fault === 'corrupt' ? await corruptFile(filePath, s => s.replace(/^type: .*$/m, 'type: [')) : failRead(filePath, Infinity)
  const found = await store.locate('mem_a')
  // 抛错也算没写出去：只看盘上
  const outcome = await snapshots.restore(snapshot, undefined, store, { target: 'exact', overwrite: false, now: () => T0 }).catch(() => undefined)
  await made?.restore()
  const dirs = [join(root, GLOBAL_DIR), join(root, GLOBAL_DIR, ARCHIVE_DIR)]
  const files = (await Promise.all(dirs.map(async dir => (await readdir(dir).catch(() => [])).filter(n => n.endsWith('.md')).map(n => join(dir, n))))).flat()
  const copies = (await Promise.all(files.map(f => readFile(f, 'utf8')))).filter(text => /^id: mem_a$/m.test(text))
  return { found: found?.record.content, outcome, copies: copies.length, isLaterLeft: (await readFile(filePath, 'utf8')).includes('之后改的正文') }
}

it('读得出时：跳过，还是只有改过的那一份', async () => {
  expect(await restored({ name: '改过的名字' })).toMatchObject({ found: '之后改的正文', outcome: { restored: [], skipped: ['mem_a'] }, copies: 1, isLaterLeft: true })
})

describe('改过的那份换了文件名，解析不了、id 行还在', () => {
  it('前提：恢复时定位不到它，它的原文没被动过', async () => {
    expect(await restored({ name: '改过的名字' }, 'corrupt')).toMatchObject({ found: undefined, isLaterLeft: true })
  })

  it('不写出第二份', async () => {
    expect((await restored({ name: '改过的名字' }, 'corrupt')).copies).toBe(1)
  })
})

it.each(['改过的名字', '原来的名字'])('改过的那份解析不了、id 行还在（现在叫「%s」）：跳过它，单列成读不出的', async (name) => {
  expect(await restored({ name }, 'corrupt')).toMatchObject({ found: undefined, outcome: { restored: [], skipped: ['mem_a'], unreadable: ['mem_a'] }, copies: 1, isLaterLeft: true })
})

it('改过的那份连内容都读不出、认不出是谁的：照常恢复，那个文件原样留着', async () => {
  expect(await restored({ name: '改过的名字' }, 'no-content')).toMatchObject({ found: undefined, outcome: { restored: ['mem_a'] }, copies: 2, isLaterLeft: true })
})

describe('按快照恢复一条已经不在的项目记忆，有一个项目的目录读不到', () => {
  const WS = '/projects/demo'
  const OTHER = '/projects/other'
  /** 在 WS 的会话里用快照工具恢复 mem_a，broken 那个项目的目录此刻是断掉的链接（或只是标记文件读不出）。 */
  async function restoredBy(broken: string, args: { overwriteChanged?: boolean } = {}, isMarkerOnly = false) {
    const root = await mkdtemp(join(tmpdir(), 'pm-restore-unlisted-'))
    roots.push(root)
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => T0 })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => T0 }), quiet, sidecar.recallStats)
    const snapshots = new SnapshotStore(sidecar.snapshots)
    for (const [id, workspacePath] of [['mem_a', WS], ['mem_b', WS], ['mem_c', OTHER]] as const) await store.create(record({ id, name: id, scope: 'workspace', workspacePath }))
    const at = { kind: 'workspace', workspacePath: WS } as const
    const { id: snapshotId } = await snapshots.capture({ operation: 'manual', description: '拍过的', records: [(await store.get('mem_a', at))!] }, T0)
    await store.hardDelete({ id: 'mem_a' }, { at })
    const dir = join(root, workspaceDirName(broken))
    const fault = isMarkerOnly ? failRead(join(dir, WORKSPACE_MARKER), Infinity) : await breakDirectory(dir)
    const result = await executeSnapshotTool({ action: 'restore', snapshotId, ...args }, { workspacePath: WS }, { store, snapshots, now: () => T0 })
    await fault.restore()
    return { result, isBack: (await store.get('mem_a', at)) !== undefined }
  }

  it.each([{}, { overwriteChanged: true }])('是它自己的项目：不写，说清读不出，不叫人带 overwriteChanged（参数 %j）', async (args) => {
    const { result, isBack } = await restoredBy(WS, args)
    expect(isBack).toBe(false)
    expect(result).toMatchObject({ kind: 'restored', restored: [], skipped: ['mem_a'] })
    expect(result.message).toContain('1 条现在的文件或所在目录读不出（mem_a），没有恢复')
    expect(result.message).not.toContain('overwriteChanged')
  })

  it.each([['目录是断掉的链接', false], ['标记文件读不出', true]])('是不相干的项目，%s：照常恢复', async (_name, isMarkerOnly) => {
    const { result, isBack } = await restoredBy(OTHER, {}, isMarkerOnly)
    expect(result).toMatchObject({ kind: 'restored', restored: ['mem_a'], skipped: [] })
    expect(isBack).toBe(true)
  })
})

it('项目里那份解析不了，全局另有一份同 id、读得出的：不写进项目，两份原文件都不动', async () => {
  const WS = '/projects/demo'
  const root = await mkdtemp(join(tmpdir(), 'pm-restore-twin-'))
  roots.push(root)
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => T0 })
  const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => T0 })
  const store = new MemoryStore(table, quiet, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  const at = { kind: 'workspace', workspacePath: WS } as const
  await table.create(record({ id: 'mem_a', name: '原来的名字', content: '拍快照时的正文' }))
  await table.create(record({ id: 'mem_a', name: '原来的名字', content: '拍快照时的正文', scope: 'workspace', workspacePath: WS }))
  const { id: snapshotId } = await snapshots.capture({ operation: 'manual', description: '改之前', records: [(await store.get('mem_a', at))!] }, T0)
  await store.update({ id: 'mem_a' }, r => ({ ...r, name: '改过的名字', content: '之后改的正文' }), at)
  const own = (await store.locate('mem_a', at))!.filePath
  const twin = (await store.locate('mem_a', { kind: 'global' }))!.filePath
  await corruptFile(own, s => s.replace(/^type: .*$/m, 'type: ['))
  const before = await Promise.all([own, twin].map(f => readFile(f, 'utf8')))

  const result = await executeSnapshotTool({ action: 'restore', snapshotId }, { workspacePath: WS }, { store, snapshots, now: () => T0 })

  expect(result).toMatchObject({ kind: 'restored', restored: [], skipped: ['mem_a'], message: expect.stringContaining('读不出（mem_a），没有恢复') })
  expect((await readdir(dirname(own))).filter(n => n.endsWith('.md'))).toEqual([basename(own)])
  expect(await Promise.all([own, twin].map(f => readFile(f, 'utf8')))).toEqual(before)
})

it('项目记忆提升到全局之后，全局那份解析不了：在项目会话里恢复提升前的快照，不写回项目', async () => {
  const WS = '/projects/demo'
  const root = await mkdtemp(join(tmpdir(), 'pm-restore-moved-'))
  roots.push(root)
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => T0 })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => T0 }), quiet, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  const at = { kind: 'workspace', workspacePath: WS } as const
  for (const id of ['mem_a', 'mem_b']) await store.create(record({ id, name: id, scope: 'workspace', workspacePath: WS }))
  const { id: snapshotId } = await snapshots.capture({ operation: 'manual', description: '提升之前', records: [(await store.get('mem_a', at))!] }, T0)
  await store.update({ id: 'mem_a' }, ({ workspacePath: _workspacePath, ...r }) => ({ ...r, scope: 'global' }), at)
  await corruptFile((await store.locate('mem_a', { kind: 'global' }))!.filePath, s => s.replace(/^type: .*$/m, 'type: ['))
  expect(await executeSnapshotTool({ action: 'restore', snapshotId, overwriteChanged: true }, { workspacePath: WS }, { store, snapshots, now: () => T0 })).toMatchObject({ restored: [], skipped: ['mem_a'] })
  expect(await store.get('mem_a', at)).toBeUndefined()
})
