import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { UNSORTED_TITLE } from '../../src/topic-index.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { applied, placement } from '../helpers/topic-placement.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'

// 改一条记忆之后要改它在主题索引里的那一行，这时刚写下的文件一时读不出：不能当它不在而把行去掉，去掉就丢了它归的主题。真实目录。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL = { kind: 'global' } as const

describe('改摘要时刚写下的文件读不出', () => {
  let root: string
  let before: Record<string, string[]>
  let after: Record<string, string[]>
  let fault: FailingRead | undefined
  let summary: string | undefined
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'pm-topic-unreadable-'))
    const dir = join(root, GLOBAL_DIR)
    const table = new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet })
    await table.create(record({ id: 'mem_a', name: '发版步骤' }))
    await table.create(record({ id: 'mem_b', name: '打标签' }))
    await table.maintain([dir])
    await applied(table, dir, { kind: 'assign', memoryIds: ['mem_a', 'mem_b'], from: UNSORTED_TITLE, to: '发版' })
    before = await placement(dir)
    const { filePath } = (await table.locate('mem_a', GLOBAL))!
    const midway = breakMidway({ written: path => path === filePath }, () => (fault = failRead(filePath, Infinity)))
    await table.update('mem_a', GLOBAL, r => ({ ...r, summary: '改过的摘要' }))
    await midway.restore()
    // 恢复之后再维护一次：缺了行的记忆会被补进「未整理」
    await table.maintain([dir])
    after = await placement(dir)
    summary = (await table.locate('mem_a', GLOBAL))?.record.summary
  })
  afterAll(async () => {
    await clearReadFaults()
    await rm(root, { recursive: true, force: true })
  })

  it('前提：原来归在主题里；改动写成了，写成之后读这个文件失败过', () => {
    expect(before).toEqual({ mem_a: ['发版'], mem_b: ['发版'] })
    expect(summary).toBe('改过的摘要')
    expect(fault?.failed).toBeGreaterThan(0)
  })

  it.fails('还归在原来的主题里', () => {
    expect(after).toEqual({ mem_a: ['发版'], mem_b: ['发版'] })
  })
})
