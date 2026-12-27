import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { ARCHIVE_DIR, GLOBAL_DIR } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'

// 按快照恢复（不强制覆盖）：拍快照之后又改过的要跳过。改过的那份此刻读不出时，认得出是它的（id 行还在）不能当成没有、照快照写出第二份；
// 连内容都读不出的认不出是谁的，不挡恢复，只是不碰那个文件。真实目录。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。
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

  it.fails('不写出第二份', async () => {
    expect((await restored({ name: '改过的名字' }, 'corrupt')).copies).toBe(1)
  })
})

// 占名时读得出 id 行：同一个 id、却不是动手前读到的那份，不覆盖也不换名（file-table.ts 的 claimAndWrite 抛 StaleReadError）
it('改过的那份文件名没变，解析不了、id 行还在：没写出第二份', async () => {
  expect(await restored({ name: '原来的名字' }, 'corrupt')).toMatchObject({ found: undefined, outcome: undefined, copies: 1, isLaterLeft: true })
})

it('改过的那份连内容都读不出、认不出是谁的：照常恢复，那个文件原样留着', async () => {
  expect(await restored({ name: '改过的名字' }, 'no-content')).toMatchObject({ found: undefined, outcome: { restored: ['mem_a'] }, copies: 2, isLaterLeft: true })
})
