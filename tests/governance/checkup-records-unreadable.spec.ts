import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import type { CheckupResult } from '../../src/base/shapes.ts'
import type { Scope } from '../../src/scope.ts'
import type { CheckupRecord } from '../../src/storage/schema.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { DAY, NOW } from '../helpers/clock.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { clearReadFaults, failRead } from '../helpers/read-faults.ts'

// 体检记录已有内容，写新状态之前读它的那一次读不出：不能当成没有记录，写回一份只剩这次字段的。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL: Scope = { kind: 'global' }
const resultOf = (checkupId: string): CheckupResult => ({ checkupId, by: 'manual', completedAt: NOW - DAY, added: { keys: [], pending: 0, advice: 0 }, notes: [] })
const PRIOR: CheckupRecord = {
  id: 'global', completed: { startedAt: NOW - DAY - 1, completedAt: NOW - DAY, by: 'manual' }, organizedAt: NOW - 2 * DAY, lastResult: resultOf('旧的一次'),
}

/** 各种写入，和它不该动的那几个字段。 */
const WRITES: Array<{ what: string; write: (records: CheckupRecordStore) => Promise<void>; kept: Array<keyof CheckupRecord> }> = [
  { what: '记体检做完', write: r => r.complete([GLOBAL], { startedAt: NOW, completedAt: NOW + 1, by: 'auto' }), kept: ['organizedAt', 'lastResult'] },
  { what: '记体检没做完', write: r => r.recordFailure(GLOBAL, { kind: 'error' }, NOW), kept: ['completed', 'organizedAt', 'lastResult'] },
  { what: '调度器补记失败', write: r => r.recordRoundFailure(GLOBAL, { kind: 'error' }, NOW, NOW), kept: ['completed', 'organizedAt', 'lastResult'] },
  { what: '记最近一次结果', write: r => r.recordResults([{ key: 'global', result: resultOf('新的一次') }]), kept: ['completed', 'organizedAt'] },
  { what: '记整理过主题', write: r => r.recordOrganized(GLOBAL, NOW), kept: ['completed', 'lastResult'] },
]

describe.each(WRITES)('$what，写之前读原记录失败一次', ({ write, kept }) => {
  let root: string
  let before: CheckupRecord | undefined
  let after: CheckupRecord | undefined
  let failed: number
  const pick = (r: CheckupRecord | undefined) => Object.fromEntries(kept.map(k => [k, r?.[k]]))
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'pm-checkup-record-unreadable-'))
    const table = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).checkups
    await table.put('global', PRIOR)
    before = await table.get('global')
    const fault = failRead(join(root, STATE_DIR, 'checkups', `${createHash('sha1').update('global').digest('hex')}.json`))
    // 写不写、抛不抛错都行，只看原来的内容
    await write(new CheckupRecordStore(table)).catch(() => {})
    failed = fault.failed
    await fault.restore()
    after = await table.get('global')
  })
  afterAll(async () => {
    await clearReadFaults()
    await rm(root, { recursive: true, force: true })
  })

  it('前提：原记录写好了，写之前那次读失败了，之后又读得出', () => {
    expect(before).toEqual(PRIOR)
    expect(failed).toBe(1)
    expect(after).toBeDefined()
  })

  it('原来那条记录的内容还在', () => {
    expect(pick(after)).toEqual(pick(PRIOR))
  })
})

it('一次记几个范围的结果，中间那个读不出：前后两个照记，那个原样不动，最后抛错', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-checkup-results-unreadable-'))
  try {
    const table = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).checkups
    await table.put('global', PRIOR)
    const fault = failRead(join(root, STATE_DIR, 'checkups', `${createHash('sha1').update('global').digest('hex')}.json`))
    const written = new CheckupRecordStore(table).recordResults(['/proj/a', 'global', '/proj/b'].map(key => ({ key, result: resultOf('新的一次') })))
    await expect(written).rejects.toThrow('读不出，不覆盖')
    expect(fault.failed).toBe(1)
    expect(await table.get('global')).toEqual(PRIOR)
    expect([(await table.get('/proj/a'))?.lastResult?.checkupId, (await table.get('/proj/b'))?.lastResult?.checkupId]).toEqual(['新的一次', '新的一次'])
  } finally {
    await clearReadFaults()
    await rm(root, { recursive: true, force: true })
  }
})
