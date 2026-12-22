import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { collectCheckupView, collectGlobalViews } from '../../src/gui/view-writer.ts'
import { executeScan } from '../../src/tools/scan.ts'
import { executeHealth } from '../../src/tools/health.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { fakeExec } from '../helpers/exec.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { record } from '../helpers/record.ts'

const NOW = 1_800_000_000_000
const scope = { kind: 'global' } as const
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-dreams-read-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
function world() {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, now: () => NOW })
  const e = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, now: () => NOW })
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
  const deps = { ...e, dreams, cache: sidecar.scanCache, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), memoryRoot: root, now: () => NOW }
  return { ...deps, sidecar }
}

/** 上一个版本跑过一次梦境：有完成记录，没有体检步骤的覆盖字段。 */
async function oldRun(e: ReturnType<typeof world>) {
  await e.sidecar.dreams.update('global', cur => ({ ...cur!, completed: { runId: 'run_old', startedAt: NOW - 86_400_000, endedAt: NOW - 86_400_000 } }))
}

describe('梦境覆盖持续读取', () => {
  it('体检和健康视图带职责及覆盖：刚打开没跑过是从未成功，旧记录缺字段显示未知', async () => {
    const e = world()
    await e.store.create(record())
    await e.dreams.setEnabled(scope, true)
    expect((await collectCheckupView(e)).scopes[0]).toMatchObject({ checkupDuty: 'dreams', dreamsCoverage: 'never' })
    await oldRun(e)
    const checkup = await collectCheckupView(e)
    expect(checkup.scopes[0]).toMatchObject({ checkupDuty: 'dreams', dreamsCoverage: 'unknown' })
    const views = await collectGlobalViews(e)
    expect(views.health.layers[0]).toMatchObject({ checkupDuty: 'dreams', dreamsCoverage: 'unknown' })
    const health = await executeHealth({}, { ...e, thresholds: { actionScoreThreshold: 70, pendingOverdueDays: 7, scanStaleDays: 7 }, host: { contextOf: async () => ({ workspacePath: undefined }) } }, fakeExec())
    expect(health).toMatchObject({ checkupDuty: 'dreams', dreamsCoverage: 'unknown' })
  })

  it.each(['rule', 'semantic', 'full'] as const)('工具在 %s 检查后说明梦境职责和覆盖', async layers => {
    const e = world()
    await e.store.create(record())
    await e.dreams.setEnabled(scope, true)
    const result = await executeScan({ layers }, { ...e, instructions: noInstructions, host: { contextOf: async () => ({ workspacePath: undefined }), llmOf: () => null } }, fakeExec())
    expect(result.message).toContain('开了记忆梦境：记忆之间的矛盾由记忆梦境处理，这里不生成处理建议')
    expect(result.message).toContain('梦境体检从未成功')
  })
})

it('旧梦境记录缺覆盖时健康文字不能说无需操作', async () => {
  const e = world()
  await e.store.create(record({ createdAt: NOW, updatedAt: NOW, lastConfirmedAt: NOW }))
  await e.checkups.complete([scope], { startedAt: NOW, completedAt: NOW, by: 'manual' })
  await e.dreams.setEnabled(scope, true)
  await oldRun(e)
  const result = await executeHealth({}, { ...e, thresholds: { actionScoreThreshold: 70, pendingOverdueDays: 7, scanStaleDays: 7 }, host: { contextOf: async () => ({ workspacePath: undefined }) } }, fakeExec())
  expect(result.message).toContain('梦境体检覆盖未知')
  expect(result.message).not.toContain('记忆库健康，无需操作')
})

it.each([{ scope: 'all' }, { scopes: ['/proj/a'] }])('全库和范围列表同样说明梦境归属：%j', async args => {
  const e = world()
  await e.store.create(record({ scope: 'workspace', workspacePath: '/proj/a' }))
  await e.dreams.setEnabled('all', true)
  const result = await executeScan({ ...args, layers: 'rule' }, { ...e, instructions: noInstructions, host: { contextOf: async () => ({ workspacePath: undefined }), llmOf: () => null } }, fakeExec())
  expect(result.message).toContain('/proj/a：开了记忆梦境')
  expect(result.message).toContain('global：开了记忆梦境')
})


it('手改坏开关时手动检查照常且持续读取标成不可读', async () => {
  const e = world()
  await e.store.create(record())
  await e.dreams.setEnabled(scope, true)
  await writeFile(join(root, '.state', 'dreams', `${createHash('sha1').update('global').digest('hex')}.json`), JSON.stringify({ id: 'global', enabled: '坏值' }))
  const result = await executeScan({ layers: 'rule' }, { ...e, instructions: noInstructions, host: { contextOf: async () => ({ workspacePath: undefined }), llmOf: () => null } }, fakeExec())
  expect(result.kind).toBe('single')
  expect(result.message).toContain('梦境设置读不全')
  expect((await collectCheckupView(e)).scopes[0]).toMatchObject({ checkupDuty: 'unknown', dreamsCoverage: 'unreadable' })
})

it('开着梦境时 memory_scan 照常完整检查：语义层真的调用模型，查出的冲突照常挂账', async () => {
  const e = world()
  await e.store.create(record({ id: 'mem_a', content: '用 pnpm' }))
  await e.store.create(record({ id: 'mem_b', content: '用 npm' }))
  await e.dreams.setEnabled(scope, true)
  const calls: string[] = []
  const llm = { complete: async (input: { user: string }) => {
    calls.push(input.user)
    return JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: '包管理器矛盾', suggestedAction: '裁决' }] })
  } }
  const result = await executeScan({}, { ...e, instructions: noInstructions, host: { contextOf: async () => ({ workspacePath: undefined }), llmOf: () => llm } }, fakeExec())
  expect(calls).toHaveLength(1)
  expect((await e.decisions.list()).map(d => [d.memoryIds, d.workspaces])).toEqual([[['mem_a', 'mem_b'], ['global', 'global']]])
  expect(result.message).toContain('开了记忆梦境')
})

it('项目范围的 memory_scan 说明按实际覆盖的范围算：全局开着梦境、项目没开时提到全局', async () => {
  const e = world()
  await e.store.create(record({ scope: 'workspace', workspacePath: '/proj/a' }))
  await e.dreams.setEnabled(scope, true)
  const result = await executeScan({ scope: '/proj/a', layers: 'rule' }, { ...e, instructions: noInstructions, host: { contextOf: async () => ({ workspacePath: undefined }), llmOf: () => null } }, fakeExec())
  expect(result.message).toContain('global：开了记忆梦境')
  expect(result.message).not.toContain('/proj/a：开了记忆梦境')
})

it('没开梦境时工具结果不带职责和梦境覆盖，视图写普通职责、不带梦境覆盖', async () => {
  const e = world()
  await e.store.create(record())
  await e.dreams.setEnabled(scope, false)
  const thresholds = { actionScoreThreshold: 70, pendingOverdueDays: 7, scanStaleDays: 7 }
  const host = { contextOf: async () => ({ workspacePath: undefined }), llmOf: () => null }
  const health = await executeHealth({}, { ...e, thresholds, host }, fakeExec())
  const scan = await executeScan({ layers: 'rule' }, { ...e, instructions: noInstructions, host }, fakeExec())
  const checkup = await collectCheckupView(e)
  const views = await collectGlobalViews(e)
  for (const shown of [health, scan]) {
    expect(shown).toBeDefined()
    expect(shown).not.toHaveProperty('checkupDuty')
    expect(shown).not.toHaveProperty('dreamsCoverage')
  }
  for (const shown of [checkup.scopes[0], views.health.layers[0]]) {
    expect(shown).toMatchObject({ checkupDuty: 'full' })
    expect(shown).not.toHaveProperty('dreamsCoverage')
  }
  expect(JSON.stringify(scan)).not.toContain('checkupDuty')
  expect(scan.message).not.toContain('梦境')
})
