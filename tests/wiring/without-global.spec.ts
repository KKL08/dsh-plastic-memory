import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { GLOBAL_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { executeConfirm, type ConfirmArgs } from '../../src/tools/confirm.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { memoryBridgeCandidates } from '../../src/tools/memory-bridge.ts'
import { executeSave, renderSaveResult, type SaveArgs } from '../../src/tools/save.ts'
import { executeSearch, type SearchArgs } from '../../src/tools/search.ts'
import { executeSource } from '../../src/tools/source.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { fakeExec } from '../helpers/exec.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { candidate, record } from '../helpers/record.ts'
import { writeTopicIndex } from '../helpers/topic-fixture.ts'

// 会话不用全局记忆（usesGlobal 为假）时，全局对它和别的项目一样：读不到、不参与判重、缺省不碰。
// 都从工具执行器进，真实临时目录上的文件表和侧表。

const WS = '/proj'
const NOW = 1_700_000_000_000
const MINUTE = 60_000
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-without-global-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function world(session: { workspacePath?: string | undefined; usesGlobal?: boolean } = {}) {
  const clock = { now: NOW }
  const now = () => clock.now
  const sidecar = new SidecarStore({ root, log: quiet, now, schemas: sidecarSchemas })
  const env = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, log: quiet, now }, { log: quiet })
  const context = {
    workspacePath: 'workspacePath' in session ? session.workspacePath : WS, usesGlobal: session.usesGlobal ?? false,
    delegationDepth: 0, session: { id: 's1', lastSeq: 42, turnStartSeq: undefined },
  }
  const host = { contextOf: async () => context, saveContextOf: async () => context, readSessionLog: async () => null }
  const deps = { ...env, registry, instructions: noInstructions, now, log: quiet, host }
  return {
    ...env, clock, context, deps,
    search: (args: SearchArgs) => executeSearch(args, fakeExec(), { ...deps, searchSource: () => 'memory' as const }),
    save: (args: object) => executeSave(args as SaveArgs, fakeExec(), deps),
  }
}

const times = (at: number) => ({ createdAt: at, updatedAt: at, lastConfirmedAt: at })
const inGlobal = (partial: Partial<MemoryRecord>) => record({ scope: 'global', ...times(NOW - 10 * MINUTE), ...partial })
const inProject = (partial: Partial<MemoryRecord>) => record({ scope: 'workspace', workspacePath: WS, ...times(NOW - 5 * MINUTE), ...partial })

describe('一批读里没有全局', () => {
  it('只在全局有的记忆检索不到，命中主题里也没有全局主题', async () => {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global', name: '部署流程', summary: '部署流程', content: '部署前先跑测试' }))
    await w.store.create(inProject({ id: 'mem_own', name: '部署端口', summary: '部署端口', content: '部署用的端口是 3000' }))
    await writeTopicIndex(join(root, GLOBAL_DIR), [{ name: '全局部署', members: ['mem_global'] }])
    await writeTopicIndex(join(root, workspaceDirName(WS)), [{ name: '项目部署', members: ['mem_own'] }])

    const found = await w.search({ query: '部署' })
    expect(found.hits.map(h => h.id)).toEqual(['mem_own'])
    expect(found.matchedTopics?.map(t => t.name)).toEqual(['项目部署'])
    const catalog = await w.search({ topic: '*' })
    expect(catalog.catalog?.map(t => `${t.scope}：${t.name}`)).toEqual(['workspace：项目部署', 'workspace：未整理'])
  })

  it('没认出项目时什么都检索不到', async () => {
    const w = world({ workspacePath: undefined })
    await w.store.create(inGlobal({ id: 'mem_global', name: '部署流程', content: '部署前先跑测试' }))
    await writeTopicIndex(join(root, GLOBAL_DIR), [{ name: '全局部署', members: ['mem_global'] }])
    expect((await w.search({ query: '部署' })).hits).toEqual([])
    expect((await w.search({ topic: '*' })).catalog).toBeUndefined()
  })

  it('新建和全局那条几乎一样的内容，不当成重复', async () => {
    const same = candidate({ scope: 'workspace', sourceMode: 'agent-inferred' })
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global', name: same.name, type: same.type, summary: same.summary, content: same.content }))
    // 用全局的会话会被拦下
    expect((await world({ usesGlobal: true }).save(same)).kind).toBe('duplicate-suspected')
    const saved = await w.save(same)
    expect(saved).toMatchObject({ kind: 'saved' })
    expect(saved).not.toHaveProperty('similar')
  })

  it('id 抄错时，提示里不给全局那条', async () => {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_abcdefgh', name: '全局那条' }))
    const args = { ...candidate({ sourceMode: 'agent-inferred' }), action: 'update', change: 'correct', id: 'mem_abcdefgx' }
    expect(JSON.stringify(await world({ usesGlobal: true }).save(args))).toContain('mem_abcdefgh')
    expect(JSON.stringify(await w.save(args))).not.toContain('mem_abcdefgh')
  })
})

describe('只在全局有的记忆按别的项目处理', () => {
  const session = [['有项目', WS], ['没项目', undefined]] as const

  it.each(session)('保存更新被拒，回执里没有确认码：%s的会话', async (_name, workspacePath) => {
    const w = world({ workspacePath })
    await w.store.create(inGlobal({ id: 'mem_global', name: '部署流程', content: '部署前先跑测试' }))
    const before = await w.store.get('mem_global', { kind: 'global' })
    const args = { ...candidate({ content: '部署前先跑测试和检查', sourceMode: 'agent-inferred' }), action: 'update', change: 'correct', id: 'mem_global' }
    // 用全局的项目会话回的是带确认码的引导
    expect(await world({ usesGlobal: true }).save(args)).toMatchObject({ code: 'global-update-unconfirmed', reason: expect.stringMatching(/confirm/i) })
    const result = await w.save(args)
    expect(result).toMatchObject({ kind: 'rejected', code: 'cross-workspace' })
    expect(JSON.stringify(result) + renderSaveResult(result)).not.toMatch(/confirm/i)
    expect(await w.store.get('mem_global', { kind: 'global' })).toEqual(before)
  })

  it('补证、只挂关联也被拒', async () => {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global' }))
    await w.store.create(inProject({ id: 'mem_own' }))
    for (const args of [{ change: 'corroborate' }, { related: ['mem_own'] }]) {
      expect(await w.save({ action: 'update', id: 'mem_global', sourceMode: 'agent-inferred', ...args })).toMatchObject({ kind: 'rejected', code: 'cross-workspace' })
    }
  })

  it('遗忘缺省被拒，带放行才动', async () => {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global' }))
    const refused = await executeForget({ ids: ['mem_global'], reason: '不再适用' }, w.context, w.deps)
    expect(refused).toMatchObject({ ok: false, forgotten: [], rejected: [{ id: 'mem_global', code: 'cross-workspace', workspacePath: 'global' }] })
    expect((await w.store.get('mem_global', { kind: 'global' }))?.status).toBe('active')
    const forced = await executeForget({ ids: ['mem_global'], reason: '不再适用', allowCrossWorkspace: true }, w.context, w.deps)
    expect(forced).toMatchObject({ ok: true, forgotten: ['mem_global'], otherWorkspaces: [{ id: 'mem_global', workspacePath: 'global' }] })
    expect((await w.store.get('mem_global', { kind: 'global' }))?.status).toBe('deleted')
  })

  it('确认还准确缺省被拒', async () => {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global' }))
    const args: ConfirmArgs = { action: 'refresh', memoryId: 'mem_global' }
    expect(await executeConfirm(args, w.context, w.deps)).toMatchObject({ kind: 'error', code: 'cross-workspace' })
  })

  it('看出处被拒', async () => {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global' }))
    const host = { readSessionLog: async () => null, sessionTitleOf: async () => undefined }
    expect((await executeSource({ memoryId: 'mem_global' }, w.context, { store: w.store, host })).kind).toBe('forbidden')
    // 子 agent 追溯父会话也先按看不见拒，和别的项目的记忆一样
    expect((await executeSource({ memoryId: 'mem_global', hop: 'parent' }, { ...w.context, delegation: {} }, { store: w.store, host })).kind).toBe('forbidden')
    expect((await executeSource({ memoryId: 'mem_global' }, { ...w.context, usesGlobal: true }, { store: w.store, host })).kind).not.toBe('forbidden')
  })

  it('按 id 查历史当作没有这条', async () => {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global' }))
    expect(await w.search({ id: 'mem_global', history: true })).toMatchObject({ hits: [], noteCode: 'memory-not-found' })
  })
})

describe('检索显式要全局范围：空结果加说明', () => {
  async function withGlobal() {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global', name: '部署流程', content: '部署前先跑测试' }))
    return w
  }

  it.each([
    ['按关键词查', { query: '部署' }],
    ['列主题目录', { topic: '*' }],
    ['按 id 查历史', { id: 'mem_global', history: true }],
  ])('%s', async (_name, args) => {
    const w = await withGlobal()
    const result = await w.search({ ...args, scope: 'global' })
    expect(result).toMatchObject({ hits: [], noteCode: 'no-workspace', note: expect.stringContaining('不使用全局记忆') })
    expect(result).not.toHaveProperty('catalog')
    expect(result).not.toHaveProperty('history')
  })

  it('只查原话时取的记忆候选', async () => {
    const w = await withGlobal()
    expect((await memoryBridgeCandidates({ query: '部署', scope: 'global' }, WS, w.deps, true)).map(c => c.record.id)).toEqual(['mem_global'])
    expect(await memoryBridgeCandidates({ query: '部署', scope: 'global' }, WS, w.deps, false)).toEqual([])
  })
})
