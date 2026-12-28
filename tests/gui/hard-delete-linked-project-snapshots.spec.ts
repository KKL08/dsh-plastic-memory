import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DerivedIndex } from '../../src/storage/derived-index.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { WORKSPACE_MARKER } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { NOW, OTHER_WS, SESSION_WS, env, ok, root } from '../helpers/gui-command-env.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { breakMidway, clearReadFaults, failRead } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 刚启动就在本项目里彻底删除一条记忆：另一个项目的记忆目录是自己起名的链接，也有同 id 的一份，标记连着几次读不出又恢复。
// 那个项目的快照是它自己的历史，不能抹掉、不能脱敏。真实目录、真实命令处理器。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const own = { kind: 'workspace', workspacePath: SESSION_WS } as const
const other = { kind: 'workspace', workspacePath: OTHER_WS } as const
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  await clearReadFaults()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe.each([
  ['最近删除里的一条', '普通内容', true],
  ['在用、含密钥的一条', `token ${FAKE_SECRET.sk}`, false],
] as const)('%s', (_what, content, isDeleted) => {
  it.each(Array.from({ length: 10 }, (_, i) => i + 1))('另一个项目的标记前 %i 次读不出：那个项目的快照原样留着', async (times) => {
    const dir = await mkdtemp(join(tmpdir(), 'pm-hard-delete-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const before = env()
    await before.store.create(record({ id: 'mem_a', name: '本项目那份', content, scope: 'workspace', workspacePath: SESSION_WS }))
    await before.store.create(record({ id: 'mem_a', name: '另一个项目那份', content: 'password: TESTONLY99', scope: 'workspace', workspacePath: OTHER_WS }))
    if (isDeleted) ok(await before.run({ cmd: 'forget', memoryId: 'mem_a', layer: own }))
    const theirs = (await before.store.locate('mem_a', other))!.record
    const shot = await before.snapshots.capture({ operation: 'manual', description: '另一个项目的', records: [theirs] }, NOW)
    const marker = join(await linkProjectOutside(root, dir, OTHER_WS, 'my-project'), WORKSPACE_MARKER)
    const index = new DerivedIndex({ path: join(dir, 'derived-index.sqlite'), log: quiet })
    cleanups.push(() => index.close())
    const restarted = env({ table: new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, index }) })

    const fault = failRead(marker, times)
    ok(await restarted.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: own }))
    expect(fault.failed).toBeGreaterThan(0)
    await fault.restore()

    expect((await before.snapshots.get(shot.id))?.data).toEqual([theirs])
    expect(await restarted.store.locate('mem_a', own)).toBeUndefined()
    expect((await restarted.store.locate('mem_a', other))?.record.id).toBe('mem_a')
  })

  it('另一个项目的标记先两次读不出，认出它之后链接的目标又不见了：那个项目的快照原样留着', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pm-hard-delete-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const before = env()
    await before.store.create(record({ id: 'mem_a', name: '本项目那份', content, scope: 'workspace', workspacePath: SESSION_WS }))
    await before.store.create(record({ id: 'mem_a', name: '另一个项目那份', content: 'password: TESTONLY99', scope: 'workspace', workspacePath: OTHER_WS }))
    if (isDeleted) ok(await before.run({ cmd: 'forget', memoryId: 'mem_a', layer: own }))
    const theirs = (await before.store.locate('mem_a', other))!.record
    const shot = await before.snapshots.capture({ operation: 'manual', description: '另一个项目的', records: [theirs] }, NOW)
    const marker = join(await linkProjectOutside(root, dir, OTHER_WS, 'my-project'), WORKSPACE_MARKER)
    const index = new DerivedIndex({ path: join(dir, 'derived-index.sqlite'), log: quiet })
    cleanups.push(() => index.close())
    const restarted = env({ table: new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, index }) })

    const fault = failRead(marker, 2)
    // 第 5 次读标记之前把链接的目标挪走，链接本身留着
    const [target, away] = [join(dir, 'memories'), join(dir, 'away')]
    const midway = breakMidway({ read: marker, nth: 5 }, async () => {
      await rename(target, away)
      return { restore: () => rename(away, target) }
    })
    ok(await restarted.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: own }))
    expect(fault.failed).toBe(2)
    expect(midway.isBroken()).toBe(true)
    await midway.restore()

    expect((await before.snapshots.get(shot.id))?.data).toEqual([theirs])
    expect((await restarted.store.locate('mem_a', other))?.record.id).toBe('mem_a')
  })
})
