import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, clearReadFaults, failRead, type ReadFault } from '../helpers/read-faults.ts'

// 用户给项目的记忆目录改过名，靠里面的标记认。存新记忆时这个目录一时认不出，新记忆存进另建的标准名字的目录；
// 恢复之后按项目读两个目录都看，改名目录里原有的记忆照样看得见。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const WS = '/projects/demo'
const IN_WS = { kind: 'workspace', workspacePath: WS } as const

const roots: string[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** 改名目录里有一条旧记忆；带着 breaking 造的故障存一条新的，恢复之后按项目读。 */
async function saved(breaking?: (dir: string) => ReadFault | Promise<ReadFault>) {
  const root = await mkdtemp(join(tmpdir(), 'pm-renamed-dir-'))
  roots.push(root)
  const renamed = join(root, '我的项目')
  const open = () => new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet })
  const visible = async () => {
    const table = open()
    const { dirs } = await table.workspaceDirs(WS)
    return (await table.readScope(dirs)).records.map(r => r.record.id).sort()
  }
  await open().create(record({ id: 'mem_old', name: '旧的', scope: 'workspace', workspacePath: WS }))
  await rename(join(root, workspaceDirName(WS)), renamed)
  const before = await visible()
  const fault = await breaking?.(renamed)
  const during = await visible()
  await open().create(record({ id: 'mem_new', name: '新的', scope: 'workspace', workspacePath: WS }))
  await fault?.restore()
  return { before, during, after: await visible(), isOldLocated: (await open().locate('mem_old', IN_WS)) !== undefined }
}

it('改名目录认得出时，新记忆存进去，新旧都看得到', async () => {
  expect(await saved()).toEqual({ before: ['mem_old'], during: ['mem_old'], after: ['mem_new', 'mem_old'], isOldLocated: true })
})

describe.each([
  ['标记文件读不出', (dir: string) => failRead(join(dir, WORKSPACE_MARKER), Infinity)],
  ['是断掉的链接', (dir: string) => breakDirectory(dir)],
] as const)('存新记忆时改名目录%s', (_name, breaking) => {
  let outcome: Awaited<ReturnType<typeof saved>>
  beforeAll(async () => { outcome = await saved(breaking) })

  it('前提：故障之前旧记忆看得到，故障期间看不到', () => {
    expect(outcome).toMatchObject({ before: ['mem_old'], during: [] })
  })

  it('恢复之后，按项目读还看得到旧记忆', () => {
    expect(outcome.after).toContain('mem_old')
  })

  it('新存的也看得到，按 id 都找得到', () => {
    expect(outcome).toMatchObject({ after: ['mem_new', 'mem_old'], isOldLocated: true })
  })
})
