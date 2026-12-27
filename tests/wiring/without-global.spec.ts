import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commitChange } from '../../src/commit-change.ts'
import { premiseDigest } from '../../src/links.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { prereadSnapshot, SnapshotCache } from '../../src/runtime.ts'
import type { Scope } from '../../src/scope.ts'
import { COLD_START_TEXT } from '../../src/snapshot.ts'
import { GLOBAL_DIR, INDEX_FILE, workspaceDirName } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { executeConfirm, type ConfirmArgs } from '../../src/tools/confirm.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { memoryBridgeCandidates } from '../../src/tools/memory-bridge.ts'
import { executePromote } from '../../src/tools/promote.ts'
import { executeSave, renderSaveResult, type SaveArgs } from '../../src/tools/save.ts'
import { executeSearch, type SearchArgs } from '../../src/tools/search.ts'
import { executeSnapshotTool } from '../../src/tools/snapshot.ts'
import { executeSource } from '../../src/tools/source.ts'
import { restoreDeleted } from '../../src/tools/undo.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { fakeExec } from '../helpers/exec.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { candidate, record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { writeTopicIndex } from '../helpers/topic-fixture.ts'

// 会话不用全局记忆（usesGlobal 为假）时，全局对它和别的项目一样：读不到、不参与判重、缺省不碰，写项目那份不动全局的同 id 副本。
// 都从工具执行器进，真实临时目录上的文件表和侧表。

const WS = '/proj'
const NOW = 1_700_000_000_000
const MINUTE = 60_000
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-without-global-')) })
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }) })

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

const PROJECT: Scope = { kind: 'workspace', workspacePath: WS }

/** 全局目录里每个文件的内容（记忆文件、历史版本、索引），键是相对路径。 */
async function globalFiles(): Promise<Record<string, string>> {
  const dir = join(root, GLOBAL_DIR)
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(f => f.isFile()).map(f => join(f.parentPath, f.name)).sort()
  return Object.fromEntries(await Promise.all(files.map(async f => [relative(dir, f).replaceAll('\\', '/'), await readFile(f, 'utf8')])))
}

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

describe('同一个 id 全局和项目各有一份：写项目那份，全局那份的文件和历史版本字节不变', () => {
  /** 两份各经过一次状态变化，各带一个历史版本；项目那份的更新时间更晚。 */
  async function withBoth(partial: Partial<MemoryRecord> = {}) {
    const w = world()
    const both = { id: 'mem_both', name: '部署端口', summary: '部署端口' }
    await w.store.create(inGlobal({ ...both, content: '全局第一版', ...times(NOW - 60 * MINUTE) }))
    await change(w, { kind: 'global' }, '全局第二版', NOW - 50 * MINUTE)
    await w.store.create(inProject({ ...both, content: '项目第一版', ...times(NOW - 40 * MINUTE), ...partial }))
    await change(w, PROJECT, '项目第二版', NOW - 30 * MINUTE)
    const before = await globalFiles()
    expect(Object.keys(before).filter(f => f.startsWith('.history/'))).toHaveLength(1)
    return { ...w, before, own: () => w.store.get('mem_both', PROJECT) }
  }
  async function change(w: ReturnType<typeof world>, scope: Scope, content: string, at: number) {
    const target = (await w.store.get('mem_both', scope))!
    expect(await commitChange({ target, scope, kind: 'state-change', fields: { content }, by: 'main', reason: '换了', at }, w.deps)).toMatchObject({ kind: 'written' })
  }

  it('保存更新', async () => {
    const w = await withBoth()
    const result = await w.save({ ...candidate({ content: '项目第三版', sourceMode: 'agent-inferred' }), action: 'update', change: 'correct', id: 'mem_both' })
    expect(result).toMatchObject({ kind: 'updated', record: { scope: 'workspace', workspacePath: WS } })
    expect(await w.own()).toMatchObject({ content: '项目第三版' })
    expect(await globalFiles()).toEqual(w.before)
  })

  it('普通遗忘', async () => {
    const w = await withBoth()
    expect(await executeForget({ ids: ['mem_both'], reason: '不再适用' }, w.context, w.deps)).toMatchObject({ forgotten: ['mem_both'], rejected: [] })
    expect(await w.own()).toMatchObject({ status: 'deleted' })
    expect(await globalFiles()).toEqual(w.before)
  })

  it('含密钥的遗忘：物理删掉项目那份，快照里只脱敏项目那份的历史', async () => {
    const w = await withBoth({ tags: [FAKE_SECRET.sk] })
    const copies = [(await w.store.get('mem_both', { kind: 'global' }))!, (await w.own())!]
    const { id } = await w.snapshots.capture({ operation: 'pre-update', description: '两份都拍', records: copies }, NOW - MINUTE)
    expect(await executeForget({ ids: ['mem_both'], reason: '含密钥' }, w.context, w.deps)).toMatchObject({
      hardDeleted: ['mem_both'], hardDeletedCopies: [{ id: 'mem_both', scope: PROJECT }], rejected: [],
    })
    expect(await w.own()).toBeUndefined()
    expect(await globalFiles()).toEqual(w.before)
    const kept = (await w.snapshots.get(id))!.data
    expect(kept.find(r => r.scope === 'global')).toEqual(copies[0])
    expect(kept.find(r => r.scope === 'workspace')).toMatchObject({ redacted: true })
    expect(JSON.stringify(await w.snapshots.list())).not.toContain(FAKE_SECRET.sk)
  })

  it('遗忘读过之后项目那份才写进密钥：改走物理删除，全局那份的快照历史照样留着', async () => {
    const w = await withBoth()
    const copy = (await w.store.get('mem_both', { kind: 'global' }))!
    const { id } = await w.snapshots.capture({ operation: 'pre-update', description: '拍全局那份', records: [copy] }, NOW - MINUTE)
    const capture = w.snapshots.capture.bind(w.snapshots)
    vi.spyOn(w.snapshots, 'capture').mockImplementation(async (...args) => {
      const snapshot = await capture(...args)
      await w.store.update((await w.own())!, r => ({ ...r, tags: [FAKE_SECRET.sk] }), PROJECT)
      return snapshot
    })
    expect(await executeForget({ ids: ['mem_both'], reason: '不再适用' }, w.context, w.deps)).toMatchObject({ hardDeleted: ['mem_both'] })
    expect(await w.own()).toBeUndefined()
    expect(await globalFiles()).toEqual(w.before)
    expect((await w.snapshots.get(id))!.data).toEqual([copy])
  })

  it('确认还准确', async () => {
    const w = await withBoth()
    expect(await executeConfirm({ action: 'refresh', memoryId: 'mem_both' }, w.context, w.deps)).toMatchObject({ kind: 'refreshed' })
    expect(await w.own()).toMatchObject({ lastConfirmedAt: NOW })
    expect(await globalFiles()).toEqual(w.before)
  })

  it('清掉候选标记', async () => {
    const w = await withBoth({ globalCandidate: true })
    await executePromote({ confirmedIds: ['mem_both'], target: 'global', dismiss: true }, w.context, { ...w.deps, agentsMd: { append: async () => {} } })
    expect((await w.own())?.globalCandidate).not.toBe(true)
    expect(await globalFiles()).toEqual(w.before)
  })

  it('提升到指令文件', async () => {
    const w = await withBoth({ globalCandidate: true })
    const written: string[] = []
    await executePromote({ confirmedIds: ['mem_both'], target: 'agents-md' }, w.context, { ...w.deps, agentsMd: { append: async (...args: unknown[]) => { written.push(JSON.stringify(args)) } } })
    expect(written.join()).toContain('项目第二版')
    expect(await w.own()).toMatchObject({ status: 'deleted' })
    expect(await globalFiles()).toEqual(w.before)
  })

  it('提升到指令文件时写不进：项目那份放回原样', async () => {
    const w = await withBoth({ globalCandidate: true })
    await executePromote({ confirmedIds: ['mem_both'], target: 'agents-md' }, w.context, { ...w.deps, agentsMd: { append: async () => { throw new Error('写不进') } } })
    expect(await w.own()).toMatchObject({ status: 'active', content: '项目第二版' })
    expect(await globalFiles()).toEqual(w.before)
  })

  it('按快照恢复', async () => {
    const w = await withBoth()
    const { snapshotId } = await executeForget({ ids: ['mem_both'], reason: '不再适用' }, w.context, w.deps)
    expect(await executeSnapshotTool({ action: 'restore', snapshotId: snapshotId! }, w.context, w.deps)).toMatchObject({ restored: ['mem_both'] })
    expect(await w.own()).toMatchObject({ status: 'active', content: '项目第二版' })
    expect(await globalFiles()).toEqual(w.before)
  })

  it('快照里的项目记忆缺项目路径：现状当作不存在，不拿全局那份来比', async () => {
    const w = await withBoth()
    const { workspacePath: _path, ...unplaced } = (await w.own())!
    const { id } = await w.snapshots.capture({ operation: 'pre-update', description: '缺项目路径', records: [unplaced] }, NOW)
    const shown = await executeSnapshotTool({ action: 'show', snapshotId: id, allowCrossWorkspace: true }, w.context, w.deps)
    if (shown.kind !== 'shown') throw new Error(JSON.stringify(shown))
    expect(shown.entries.map(e => [e.id, e.current])).toEqual([['mem_both', undefined]])
  })

  it('从最近删除恢复', async () => {
    const w = await withBoth()
    await executeForget({ ids: ['mem_both'], reason: '不再适用' }, w.context, w.deps)
    expect(await restoreDeleted({ memoryId: 'mem_both', scope: PROJECT }, w.context, w.deps as never)).toMatchObject({ kind: 'restored' })
    expect(await w.own()).toMatchObject({ status: 'active', content: '项目第二版' })
    expect(await globalFiles()).toEqual(w.before)
  })

  it('两份都在最近删除里、没有快照：不指明哪一份也只恢复项目那份', async () => {
    const w = await withBoth()
    await w.store.softDelete({ id: 'mem_both' }, { at: { kind: 'global' }, now: NOW - 2 * MINUTE })
    await w.store.softDelete({ id: 'mem_both', workspacePath: WS }, { at: PROJECT, now: NOW - MINUTE })
    await w.snapshots.sweep(NOW + 2 * w.snapshots.retentionMs())
    expect(await w.snapshots.list()).toEqual([])
    const before = await globalFiles()
    expect(await w.store.get('mem_both', { kind: 'global' })).toMatchObject({ status: 'deleted', content: '全局第二版' })
    expect(await restoreDeleted({ memoryId: 'mem_both' }, w.context, w.deps as never)).toEqual({ kind: 'restored', restored: ['mem_both'] })
    expect(await w.own()).toMatchObject({ status: 'active', content: '项目第二版' })
    expect(await globalFiles()).toEqual(before)
  })

  it('全局那份更新时间更晚：按 id 保存更新定位到它，被拒', async () => {
    const w = await withBoth()
    await change(w, { kind: 'global' }, '全局第三版', NOW - 10 * MINUTE)
    const before = await globalFiles()
    const result = await w.save({ ...candidate({ content: '项目第三版', sourceMode: 'agent-inferred' }), action: 'update', change: 'correct', id: 'mem_both' })
    expect(result).toMatchObject({ kind: 'rejected', code: 'cross-workspace' })
    expect(await w.own()).toMatchObject({ content: '项目第二版' })
    expect(await globalFiles()).toEqual(before)
  })
})

describe('项目记忆新挂的关联和前提够不着全局', () => {
  async function withTargets() {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global', name: '全局那条' }))
    await w.store.create(inProject({ id: 'mem_own', name: '项目那条', content: '端口 3000' }))
    return w
  }

  it.each(['related', 'premises'])('更新时挂 %s 指向全局记忆：被拒，按属于别的项目说', async (key) => {
    const w = await withTargets()
    const args = { action: 'update', id: 'mem_own', sourceMode: 'agent-inferred', [key]: ['mem_global'] }
    expect(await w.save(args)).toMatchObject({ kind: 'rejected', code: 'link-invalid', reason: expect.stringContaining('mem_global 属于别的项目') })
    expect(await w.store.get('mem_own', PROJECT)).not.toHaveProperty(key)
    expect(await world({ usesGlobal: true }).save(args)).toMatchObject({ kind: 'updated' })
  })

  it('新建时一起挂也被拒，什么都不写', async () => {
    const w = await withTargets()
    const result = await w.save({ ...candidate({ sourceMode: 'agent-inferred' }), related: ['mem_global'] })
    expect(result).toMatchObject({ kind: 'rejected', reason: expect.stringContaining('mem_global 属于别的项目') })
    expect((await w.store.query({ scope: PROJECT })).map(r => r.id)).toEqual(['mem_own'])
  })

  it('同一个 id 项目里也有一份：挂得上，前提记的是项目那份的内容', async () => {
    const w = await withTargets()
    await w.store.create(inGlobal({ id: 'mem_both', content: '全局的说法', ...times(NOW - MINUTE) }))
    await w.store.create(inProject({ id: 'mem_both', content: '项目的说法' }))
    expect(await w.save({ action: 'update', id: 'mem_own', sourceMode: 'agent-inferred', premises: ['mem_both'] })).toMatchObject({ kind: 'updated' })
    const own = (await w.store.get('mem_both', PROJECT))!
    expect((await w.store.get('mem_own', PROJECT))?.premises).toEqual([{ id: 'mem_both', digest: premiseDigest(own) }])
  })
})

describe('带入会话的快照', () => {
  const memoryRoot = '/memories'
  async function assemble(w: ReturnType<typeof world>, workspacePath: string | undefined) {
    const cache = new SnapshotCache({ store: w.store, registry, budget: 4000, now: w.deps.now, usesGlobal: false, memoryRoot })
    const session = {}
    cache.setWorkspacePath(session, workspacePath)
    return (await cache.assemble(session))!
  }
  async function withBothScopes() {
    const w = world()
    await w.store.create(inGlobal({ id: 'mem_global', name: '全局事实', summary: '全局的摘要' }))
    await w.store.create(inProject({ id: 'mem_own', name: '项目事实', summary: '项目的摘要' }))
    await writeTopicIndex(join(root, GLOBAL_DIR), [{ name: '全局主题', members: ['mem_global'] }])
    return w
  }

  it('预读里没有全局索引，也没有全局记忆', async () => {
    const w = await withBothScopes()
    const read = await prereadSnapshot(w.store, WS, false)
    expect(Object.keys(read.indexes)).toEqual(['workspace'])
    expect(read.records.map(r => r.id)).toEqual(['mem_own'])
    expect((await prereadSnapshot(w.store, undefined, false))).toMatchObject({ records: [], indexes: {} })
  })

  it('正文里没有全局那一段和全局索引路径，本项目记忆后面是项目索引的路径', async () => {
    const text = await assemble(await withBothScopes(), WS)
    expect(text).toContain('[mem_own]')
    expect(text).toContain(`- 本项目记忆：${memoryRoot}/${workspaceDirName(WS)}/${INDEX_FILE}\n`)
    for (const absent of ['全局记忆', '全局主题', 'mem_global', `${memoryRoot}/${GLOBAL_DIR}/`]) expect(text).not.toContain(absent)
  })

  it('没认出项目时按还没有记忆处理', async () => {
    const text = await assemble(await withBothScopes(), undefined)
    expect(text).toContain(COLD_START_TEXT)
    expect(text).not.toContain('mem_global')
  })

  it('冻结时照常维护全局目录：手改过的文件回写摘要', async () => {
    const w = await withBothScopes()
    const { filePath } = (await w.store.locate('mem_global', { kind: 'global' }))!
    const edited = (await readFile(filePath, 'utf8')).replace('内容', '手改过的内容')
    await writeFile(filePath, edited)
    await assemble(w, WS)
    const written = await readFile(filePath, 'utf8')
    expect(written).toContain('手改过的内容')
    expect(written).not.toBe(edited)
  })
})
