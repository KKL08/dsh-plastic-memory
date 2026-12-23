import { describe, expect, it } from 'vitest'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { checkupRecordSchema, type CheckupRecord } from '../../src/storage/schema.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { NOW, DAY } from '../helpers/clock.ts'
import { loadRelease020Schemas } from '../helpers/release-020.ts'

const GLOBAL = { kind: 'global' as const }
const unavailable = { kind: 'no-default-model' as const }

describe('完成记录按体检开始时间清理状态', () => {
  it('较旧体检晚完成时，保留更新体检记下的模型不可用状态', async () => {
    const table = new InMemoryKvTable<CheckupRecord>()
    const records = new CheckupRecordStore(table)
    await records.recordModelUnavailable(GLOBAL, unavailable, NOW + 1)
    await records.complete([GLOBAL], { startedAt: NOW, completedAt: NOW + 2, by: 'agent' })
    expect((await table.get('global'))?.modelUnavailable).toEqual(unavailable)
  })

  it('较旧体检晚完成时，保留更新调度轮次记下的模型不可用状态', async () => {
    const table = new InMemoryKvTable<CheckupRecord>()
    const records = new CheckupRecordStore(table)
    await records.recordRoundModelUnavailable(GLOBAL, unavailable, NOW + 1)
    await records.complete([GLOBAL], { startedAt: NOW, completedAt: NOW + 2, by: 'agent' })
    expect((await table.get('global'))?.modelUnavailable).toEqual(unavailable)
  })

  it('调度轮次补记模型不可用时不改小体检记下的开始时刻，之前开始的体检完成后状态仍留着', async () => {
    const table = new InMemoryKvTable<CheckupRecord>()
    const records = new CheckupRecordStore(table)
    await records.recordModelUnavailable(GLOBAL, unavailable, NOW + 2)
    await records.recordRoundModelUnavailable(GLOBAL, unavailable, NOW)
    expect((await table.get('global'))?.modelUnavailableStartedAt).toBe(NOW + 2)
    await records.complete([GLOBAL], { startedAt: NOW + 1, completedAt: NOW + 3, by: 'agent' })
    expect((await table.get('global'))?.modelUnavailable).toEqual(unavailable)
  })

  it.each([undefined, NOW + DAY])('较旧体检晚完成时，保留更新体检约好的续查时间：%s', async continueAt => {
    const table = new InMemoryKvTable<CheckupRecord>()
    const records = new CheckupRecordStore(table)
    await records.recordContinue(GLOBAL, NOW + 2 * DAY, NOW + 1)
    await records.complete([GLOBAL], { startedAt: NOW, completedAt: NOW + 2, by: 'agent' }, continueAt)
    expect((await table.get('global'))?.continueAt).toBe(NOW + 2 * DAY)
  })

  it.each([NOW - 1, NOW])('状态所属体检不晚于本次开始时刻时，完成后清掉状态：%s', async startedAt => {
    const table = new InMemoryKvTable<CheckupRecord>()
    const records = new CheckupRecordStore(table)
    await records.recordModelUnavailable(GLOBAL, unavailable, startedAt)
    await records.recordContinue(GLOBAL, NOW + DAY, startedAt)
    await records.complete([GLOBAL], { startedAt: NOW, completedAt: NOW + 2, by: 'agent' })
    const current = await table.get('global')
    expect(current?.modelUnavailable).toBeUndefined()
    expect(current?.continueAt).toBeUndefined()
  })

  it('没有所属体检开始时刻的旧状态仍在完成时清掉', async () => {
    const table = new InMemoryKvTable<CheckupRecord>()
    const records = new CheckupRecordStore(table)
    await table.put('global', { id: 'global', modelUnavailable: unavailable, continueAt: NOW + DAY })
    await records.complete([GLOBAL], { startedAt: NOW, completedAt: NOW + 2, by: 'agent' })
    const current = await table.get('global')
    expect(current?.modelUnavailable).toBeUndefined()
    expect(current?.continueAt).toBeUndefined()
  })

  it('两个可选开始时刻能读回，旧版读写仍接受并丢掉新字段', async () => {
    const row = { id: 'global', modelUnavailable: unavailable, modelUnavailableStartedAt: NOW, continueStartedAt: NOW }
    expect(checkupRecordSchema.parse(row)).toEqual(row)
    expect((await loadRelease020Schemas()).checkupRecord.safeParse(row)).toEqual({ success: true, data: { id: 'global', modelUnavailable: unavailable } })
  })

  it.each([true, false])('两个状态按各自开始时刻决定保留：模型状态较新为 %s', async isModelNewer => {
    const table = new InMemoryKvTable<CheckupRecord>()
    const records = new CheckupRecordStore(table)
    await records.recordModelUnavailable(GLOBAL, unavailable, NOW + (isModelNewer ? 1 : -1))
    await records.recordContinue(GLOBAL, NOW + DAY, NOW + (isModelNewer ? -1 : 1))
    await records.complete([GLOBAL], { startedAt: NOW, completedAt: NOW + 2, by: 'agent' })
    const current = await table.get('global')
    expect(current?.modelUnavailable).toEqual(isModelNewer ? unavailable : undefined)
    expect(current?.modelUnavailableStartedAt).toBe(isModelNewer ? NOW + 1 : undefined)
    expect(current?.continueAt).toBe(isModelNewer ? undefined : NOW + DAY)
    expect(current?.continueStartedAt).toBe(isModelNewer ? undefined : NOW + 1)
  })

  it('完成时约的续查时间记下本次开始时刻', async () => {
    const table = new InMemoryKvTable<CheckupRecord>()
    const records = new CheckupRecordStore(table)
    await records.complete([GLOBAL], { startedAt: NOW, completedAt: NOW + 2, by: 'agent' }, NOW + DAY)
    expect(await table.get('global')).toMatchObject({ continueAt: NOW + DAY, continueStartedAt: NOW })
  })

  it('失败取代模型不可用状态时一并清掉它的开始时刻', async () => {
    const table = new InMemoryKvTable<CheckupRecord>()
    const records = new CheckupRecordStore(table)
    await records.recordModelUnavailable(GLOBAL, unavailable, NOW)
    await records.recordFailure(GLOBAL, { kind: 'error', message: '检查失败' }, NOW + 1)
    const current = await table.get('global')
    expect(current?.modelUnavailable).toBeUndefined()
    expect(current?.modelUnavailableStartedAt).toBeUndefined()
  })

  it.each(['坏值', null, -Infinity, NaN])('两个开始时刻的坏值按缺省读：%s', value => {
    const parsed = checkupRecordSchema.parse({ id: 'global', modelUnavailableStartedAt: value, continueStartedAt: value })
    expect(parsed.modelUnavailableStartedAt).toBeUndefined()
    expect(parsed.continueStartedAt).toBeUndefined()
  })
})
