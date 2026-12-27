import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { WORKSPACE_MARKER } from '../../src/storage/paths.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { VectorBackfill } from '../../src/vector/backfill.ts'
import { memoryFingerprint } from '../../src/vector/embedding.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'
import { equalEmbeddings, useVectorClock, writeMemoryFile } from '../helpers/vector.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

// 向量对账时，项目的记忆目录是断掉的链接：读不到它的记忆不等于记忆没了，已经算好的向量不能删。真实目录、真实向量库，只替换网络和时钟。

const START = 1_700_000_000_000
const RECONCILE_MS = 300_000
const PROJECT = '/work/linked'
const quiet = { info() {}, warn() {}, error() {} }

let base: string
let vectors: VectorLayer
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-vector-unverified-'))
  useVectorClock(START)
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(equalEmbeddings))
})
afterEach(async () => {
  vectors.close()
  await clearReadFaults()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  await rm(base, { recursive: true, force: true })
})

/** 项目的记忆目录是链接，对过一次账、算好了向量。 */
async function linked(linkName?: string) {
  const root = join(base, 'memory')
  const warnings: string[] = []
  const stats = new InMemoryBatchKvTable<RecallStats>()
  const store = new MemoryStore(new FileTable({ root, stats, log: quiet }), quiet, stats)
  vectors = new VectorLayer(join(root, '.state'), async () => undefined, quiet)
  vectors.configure({ enabled: true, model: 'test', baseUrl: 'https://embed.test' })
  const backfill = new VectorBackfill(store, vectors, {
    store: new DialogueRecordStore({ path: join(base, 'records'), log: quiet }), noReview: new NoReviewList(root), isEnabled: () => false,
  }, { warn: message => { warnings.push(message) } })
  const own = record({ id: 'mem_p', scope: 'workspace', workspacePath: PROJECT })
  await writeMemoryFile(root, own)
  const link = await linkProjectOutside(root, join(base, 'volume'), PROJECT, linkName)
  const missing = async () => (await vectors.neighbors([{ copyKey: memberCopyKey(own), fingerprint: memoryFingerprint(own) }], 1))?.missing.length
  await backfill.advance()
  return { store, link, missing, warnings, reconcile: async () => {
    vi.setSystemTime(Date.now() + RECONCILE_MS)
    await backfill.advance()
  } }
}

/** 链接好着时对一次账、算好向量，再按 state 动过链接之后对一次。返回还缺向量的条数。 */
async function reconciled(state: 'broken' | 'removed', linkName?: string) {
  const { store, link, missing, reconcile } = await linked(linkName)
  const before = await missing()
  if (state === 'broken') await breakDirectory(link)
  else await rm(link)
  const listing = await store.listWorkspaceDirs()
  const read = await store.readRaw({ kind: 'workspace', workspacePath: PROJECT })
  await reconcile()
  return { before, listed: listing.entries.length, listingNotes: listing.directoryNotes.length, readNotes: read.directoryNotes.map(n => n.code), unverified: (await store.census())!.unverified.length, after: await missing() }
}

it('链接删掉了：向量清掉', async () => {
  expect(await reconciled('removed')).toMatchObject({ before: 0, unverified: 0, after: 1 })
})

// 按项目读时会另外探测插件起的那个目录名，断链报成目录读不出，对账就不删
it('链接沿用插件起的目录名，断了：读取说明目录读不出，向量留着', async () => {
  expect(await reconciled('broken')).toEqual({ before: 0, listed: 0, listingNotes: 0, readNotes: ['dir-unreadable'], unverified: 1, after: 0 })
})

describe('链接是自己起的名字，断了', () => {
  it('前提：向量算好过；清单没有说明，按项目读时说目录读不出（之前认出过它），名单快照记着有一处核实不了', async () => {
    expect(await reconciled('broken', 'my-project')).toMatchObject({ before: 0, listed: 0, listingNotes: 0, readNotes: ['dir-unreadable'], unverified: 1 })
  })

  it('向量留着', async () => {
    expect((await reconciled('broken', 'my-project')).after).toBe(0)
  })
})

describe('链接是自己起的名字，对账途中读它的标记只失败一次', () => {
  // 对账先取一次清单，再按项目读一次，两次各自认一遍目录
  it.each([
    ['取清单时', 1, '清单里没有的 1 个项目的向量先留着'],
    ['按项目读时', 2, `${PROJECT} 列得出有记忆、这次却一条都没读到，它的向量先留着`],
  ])('%s：向量留着，记一条日志', async (_when, nth, text) => {
    const { link, missing, warnings, reconcile } = await linked('my-project')
    let fault: FailingRead | undefined
    const marker = join(link, WORKSPACE_MARKER)
    breakMidway({ read: marker, nth }, () => (fault = failRead(marker)))
    await reconcile()
    expect(fault?.failed).toBe(1)
    expect(await missing()).toBe(0)
    expect(warnings).toEqual([expect.stringContaining(text)])
  })

  it('连着几次都在按项目读时失败：日志只记一条；读得出之后又失败再记', async () => {
    const { link, missing, warnings, reconcile } = await linked('my-project')
    const marker = join(link, WORKSPACE_MARKER)
    const failSecondRead = async () => {
      let fault: FailingRead | undefined
      breakMidway({ read: marker, nth: 2 }, () => (fault = failRead(marker)))
      await reconcile()
      expect(fault?.failed).toBe(1)
    }
    await failSecondRead()
    await failSecondRead()
    expect(warnings).toHaveLength(1)
    await reconcile()
    await failSecondRead()
    expect(warnings).toHaveLength(2)
    expect(await missing()).toBe(0)
  })
})

it('链接一直断着：每次对账都留着向量，日志只记一条；接好又断了再记', async () => {
  const { link, missing, warnings, reconcile } = await linked('my-project')
  const fault = await breakDirectory(link)
  await reconcile()
  await reconcile()
  expect(await missing()).toBe(0)
  expect(warnings).toEqual([expect.stringContaining('清单里没有的 1 个项目的向量先留着')])
  await fault.restore()
  await reconcile()
  await breakDirectory(link)
  await reconcile()
  expect(warnings).toHaveLength(2)
  expect(await missing()).toBe(0)
})

it('项目目录改成点开头的名字、标记被清空：向量留着，记一条日志；写回标记之后照常', async () => {
  const { store, link, missing, warnings, reconcile } = await linked()
  await rm(link)
  const dir = join(base, 'memory', '.moved')
  await rename(join(base, 'volume', 'memories'), dir)
  const marker = join(dir, WORKSPACE_MARKER)
  await writeFile(marker, '')
  expect((await store.listWorkspaceDirs()).entries).toEqual([])
  await reconcile()
  expect(await missing()).toBe(0)
  expect(warnings).toEqual([expect.stringContaining('清单里没有的 1 个项目的向量先留着')])
  await writeFile(marker, `${PROJECT}\n`)
  await reconcile()
  expect(await missing()).toBe(0)
  await rm(dir, { recursive: true })
  await reconcile()
  expect(await missing()).toBe(1)
})
