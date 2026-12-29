import { describe, expect, it, vi } from 'vitest'
import { mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, relative, resolve } from 'node:path'
import { deriveFileId, DREAM_SNAPSHOTS_DIR, GLOBAL_DIR, HISTORY_DIR, STATE_DIR, WORKSPACE_MARKER } from '../../src/storage/paths.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { basisOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { mergePlan } from '../../src/governance/changeset-plans.ts'
import { readIndex, UNSORTED_PAGE, UNSORTED_TITLE } from '../../src/topic-index.ts'
import type { IndexOp } from '../../src/topic-ops.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import { STATE_CHANGE_VERSION, type HistoryVersion } from '../../src/storage/history.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { byPosition } from '../../src/storage/table.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { env, err, ok, root } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { writeTopicIndex } from '../helpers/topic-fixture.ts'
import { INDEX_DIR, INDEX_TOPICS_DIR } from '../../src/storage/index-store.ts'
import { atomicWrite } from '../../src/storage/state-files.ts'
import { packDirs } from '../helpers/scope-pack-fixture.ts'
import { packEntries } from '../../src/storage/scope-pack.ts'
import { DreamSnapshots, type RestoreRecord } from '../../src/governance/dream-snapshots.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { checkupKey } from '../../src/gui/contract.ts'
import type { ViewWriter } from '../../src/gui/view-writer.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { RETENTION_MS } from '../../src/retention.ts'

// 记忆梦境的默认还原：走界面命令 restore-dreams-run、resume-dreams-restore，真实临时目录和侧表。
// 运行前包真拍（目录名前缀）；梦境的改动按变更集真实写下，回执记在批次条目上。

const failure = vi.hoisted(() => ({ page: '' }))
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async rm(...args: Parameters<typeof fs.rm>) {
      if (args[0] === failure.page) throw new Error('删页失败')
      return fs.rm(...args)
    },
  }
})

const G: Scope = { kind: 'global' }
/** 「移到项目」会把目标路径规范成本机写法（Windows 上带盘符），夹具要和它一致。 */
const PROJ_A = resolve('/proj/a')
const PROJ_FULL = resolve('/proj/full')
const quiet = { info() {}, warn() {}, error() {} }
type Env = ReturnType<typeof env>

const world = (opts: Parameters<typeof env>[0] = {}) => env({ withDreams: true, dreamSnapshots: {}, ...opts })
const label = (scope: Scope) => (scope.kind === 'global' ? 'global' : scope.workspacePath)
const get = async (e: Env, id: string, scope: Scope = G) => { const f = await e.store.locate(id, scope); return f && byPosition(f) }
const must = async (e: Env, id: string, scope: Scope = G) => (await get(e, id, scope))!

/**
 * 一次梦境运行（自成一串）：开串、拍包、建批次条目，act 里做梦境的改动（变更集或主题整理），最后结账。返回串 id（就是运行 id）。
 */
async function dream(e: Env, runId: string, act: (runId: string) => Promise<void>, scope: Scope = G): Promise<string> {
  const snaps = e.dreamSnapshots!
  const chain = await e.store.writeSection(() => snaps.begin(scope, runId, runId))
  await snaps.take(scope, chain!)
  await e.decisions.addDreamsRun(runId, { summary: '记忆梦境', workspace: label(scope) }, e.clock.now)
  await act(runId)
  await e.store.writeSection(() => e.decisions.finishChangeRun(runId, { writes: [] }))
  return chain!
}

/** 梦境写下一批变更集操作（自动整理，回执记在批次条目上）。 */
async function apply(e: Env, runId: string, ops: ChangeOp[]) {
  const r = await applyChangeset(ops, { entryId: runId, by: 'dreams', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  expect(r.groups?.every(g => g.state === 'applied') ?? true, JSON.stringify(r)).toBe(true)
}

/** 梦境做的一次主题整理：把这几条从「未整理」归进主题，回执记在批次条目上。 */
async function assign(e: Env, runId: string, ids: string[], topic: string, scope: Scope = G) {
  await indexOp(e, runId, { kind: 'assign', memoryIds: ids, from: UNSORTED_TITLE, to: topic, about: `${topic}。` }, scope)
}

/** 梦境做的一个主题操作（改名、合并等），回执记在批次条目上。 */
async function indexOp(e: Env, runId: string, op: IndexOp, scope: Scope = G) {
  const out = await e.store.applyIndexOp(scope, op, {
    maxTopics: 30, prepare: async (id, plan) => { await e.decisions.appendIndexReceipt(runId, { op: id, plan }); return [] },
  })
  if (out.kind !== 'applied') throw new Error('主题整理应当做成')
  await e.decisions.confirmIndexReceipt(runId, out.op)
}

/** 用户在界面上做的一个主题操作（不记回执）。 */
async function userIndexOp(e: Env, op: IndexOp, scope: Scope = G) {
  expect((await e.store.applyIndexOp(scope, op, { maxTopics: 30 })).kind).toBe('applied')
}

/** 一个范围此刻的主题：名字、说明、成员（按顺序），「未整理」另列。 */
async function topicsOf(e: Env, scope: Scope = G) {
  const index = readIndex((await e.store.readIndex(scope))!)
  return { topics: index.topics.map(t => ({ name: t.name, about: t.about, members: t.memberIds })), unsorted: index.unsorted }
}

const editOp = (r: MemoryRecord, id: string, patch: Record<string, unknown>): ChangeOp => ({
  id, kind: 'edit', memoryId: r.id, scopeKey: scopeKey(r.scope === 'global' ? G : { kind: 'workspace', workspacePath: r.workspacePath! }), basis: [basisOf(r)], patch,
  expect: Object.fromEntries(Object.keys(patch).map(k => [k, (r as unknown as Record<string, unknown>)[k] ?? null])),
})
const createOp = (from: MemoryRecord, id: string, memoryId: string, name: string): ChangeOp => ({
  id, kind: 'create', memoryId, scopeKey: from.scope === 'global' ? 'global' : scopeKey({ kind: 'workspace', workspacePath: from.workspacePath! }),
  basis: [basisOf(from)], from: { memoryId: from.id, scopeKey: from.scope === 'global' ? 'global' : scopeKey({ kind: 'workspace', workspacePath: from.workspacePath! }) },
  draft: { name, summary: `${name}的摘要`, content: `${name}的正文。`, tags: [] },
})

/** 「回到运行前」的比法：记录整条（不含提交标记）、所在主题和主题内顺序、历史版本的集合。ids 是要比的那几条。 */
async function stateOf(e: Env, ids: readonly string[], scope: Scope = G) {
  const records: Record<string, MemoryRecord | undefined> = {}
  const history: Record<string, string[]> = {}
  for (const id of ids) {
    const found = await e.store.locate(id, scope)
    records[id] = found && byPosition(found)
    history[id] = found === undefined ? [] : (await e.store.history.list({ dir: found.dir, loc: scope.kind === 'global' ? { scope: 'global' } : { scope: 'workspace', workspacePath: scope.workspacePath } }, id)).versions.map(v => v.versionId)
  }
  const files = await e.store.readIndex(scope)
  const index = files === undefined ? undefined : readIndex(files)
  // 只看这几条所在的主题：别的主题（含这几条都不在的空主题）不比
  const topics = index === undefined ? {} : Object.fromEntries([...index.topics.map(t => [t.name, t.memberIds.filter(m => ids.includes(m))] as const), [UNSORTED_TITLE, index.unsorted.filter(m => ids.includes(m))] as const]
    .filter(([, members]) => members.length > 0))
  return { records, history, topics }
}

const restore = (e: Env, chain: string, scope: Scope = G) => e.run({ cmd: 'restore-dreams-run', scope, chain })
const preview = (e: Env, chain: string, scope: Scope = G) => e.run({ cmd: 'restore-dreams-run', scope, chain, preview: true })

const versionOf = (r: MemoryRecord, versionId: string, op: string): HistoryVersion => ({ versionId, record: r, extras: {}, startedAt: r.createdAt, endedAt: r.updatedAt + 1, kind: STATE_CHANGE_VERSION, writes: [{ op, at: r.updatedAt + 1 }] })

/** 一个范围的五条（缺省全局）：甲乙在主题「发版」（甲在前），丙丁在主题「工具」，戊在「未整理」。 */
async function seed(e: Env, scope: Scope = G) {
  const at = scope.kind === 'global' ? {} : { scope: 'workspace' as const, workspacePath: scope.workspacePath }
  for (const [id, name] of [['mem_a', '甲'], ['mem_b', '乙'], ['mem_c', '丙'], ['mem_d', '丁'], ['mem_e', '戊']] as const) {
    await e.store.create(record({ id, name, summary: `${name}的摘要`, content: `${name}的正文。`, ...at, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
  }
  await writeTopicIndex(scope.kind === 'global' ? join(root, GLOBAL_DIR) : (await e.store.scopeDirs(scope))[0]!, [
    { name: '发版', about: '发版的说明', members: ['mem_a', 'mem_b'] },
    { name: '工具', about: '工具的说明', members: ['mem_c', 'mem_d'] },
  ])
  await e.store.maintain(scope)
}

/** 一次全面的梦境运行：改写甲的摘要和档位、丁并进丙、从乙新建一条、把戊归进新主题「杂项」。 */
async function fullRun(e: Env, runId = 'run_1', scope: Scope = G) {
  return dream(e, runId, async run => {
    const a = await must(e, 'mem_a', scope)
    await apply(e, run, [editOp(a, 'o-a', { summary: '梦境改的摘要' })])
    await apply(e, run, [editOp(await must(e, 'mem_a', scope), 'o-a2', { recall: 'never' })].map(o => ({ ...o, kind: 'set-recall' as const })))
    await apply(e, run, mergePlan({ group: 'g1', keeper: await must(e, 'mem_c', scope), merged: [await must(e, 'mem_d', scope)], fused: { content: '丙丁合并稿。' } }))
    await apply(e, run, [createOp(await must(e, 'mem_b', scope), 'o-new', 'mem_new', '新建')])
    await assign(e, run, ['mem_e'], '杂项', scope)
  }, scope)
}

const IDS = ['mem_a', 'mem_b', 'mem_c', 'mem_d', 'mem_e']

describe('默认还原：回到运行前', () => {
  it('改写、合并、新建、主题整理之后立刻还原：动过的回到运行前（含主题和顺序），梦境新建的在最近删除，确认框条数和实际写回一致', async () => {
    const e = world()
    await seed(e)
    const before = await stateOf(e, IDS)
    const chain = await fullRun(e)
    expect((await stateOf(e, IDS)).records.mem_d?.status).toBe('deleted')
    const counts = ok(await preview(e, chain)).dreamsRestore!
    // 甲、丙、丁回到运行前；新建的一条移进最近删除
    expect(counts).toEqual({ restored: 3, created: 1, changedAfter: 0, skipped: 0, skippedItems: [] })
    expect(ok(await restore(e, chain)).dreamsRestore).toEqual(counts)
    expect(await stateOf(e, IDS)).toEqual(before)
    expect((await get(e, 'mem_new'))?.status).toBe('deleted')
  })

  it('合并两条同主题的记忆、这次没有主题整理：被并的那条回到原主题原位置，不在「未整理」', async () => {
    const e = world()
    await seed(e)
    // 工具：丙、丁、戊（戊在丁后面）
    await e.store.applyIndexOp(G, { kind: 'assign', memoryIds: ['mem_e'], from: UNSORTED_TITLE, to: '工具' }, { maxTopics: 30 })
    await e.store.applyIndexOp(G, { kind: 'order-members', topic: '工具', order: ['mem_c', 'mem_d', 'mem_e'] }, { maxTopics: 30 })
    const before = await stateOf(e, IDS)
    const chain = await dream(e, 'run_1', async run => apply(e, run, mergePlan({ group: 'g1', keeper: await must(e, 'mem_c'), merged: [await must(e, 'mem_d')], fused: { content: '丙丁合并稿。' } })))
    ok(await restore(e, chain))
    expect((await stateOf(e, IDS)).topics).toEqual(before.topics)
    expect(before.topics['工具']).toEqual(['mem_c', 'mem_d', 'mem_e'])
  })

  it('历史版本：梦境改动留下的版本按操作 id 拿掉，补回的版本按回执拿掉，之前就有的留着', async () => {
    const e = world()
    await seed(e)
    const a = await must(e, 'mem_a')
    const layer = { dir: join(root, GLOBAL_DIR), loc: { scope: 'global' as const } }
    await e.store.history.write(layer, versionOf(a, '20260101T000000000Z', 'op_old'))
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      const op = (await e.decisions.listSettled()).find(d => d.id === run)!.changes![0]!.op
      // 梦境的改动留下一版（写入清单里是它的操作 id）；下钻补回乙的一版
      await e.store.history.write(layer, versionOf(a, '20260102T000000000Z', op))
      await e.decisions.appendRecoveredVersion(run, { op: 'op_recovered', memoryId: 'mem_b', scopeKey: 'global', versionId: '20260103T000000000Z', at: e.clock.now })
      await e.store.history.write(layer, versionOf(await must(e, 'mem_b'), '20260103T000000000Z', 'op_recovered'))
    })
    ok(await restore(e, chain))
    const after = await stateOf(e, ['mem_a', 'mem_b'])
    expect(after.history).toEqual({ mem_a: ['20260101T000000000Z'], mem_b: [] })
  })
})

describe('默认还原：之后又改过、换了位置、删了的', () => {
  it('运行后新存两条并归了类、手改一条梦境没碰过的：这三条和它们的主题不变', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    await e.store.create(record({ id: 'mem_later1', name: '之后一', createdAt: e.clock.now + 1, updatedAt: e.clock.now + 1 }))
    await e.store.create(record({ id: 'mem_later2', name: '之后二', createdAt: e.clock.now + 1, updatedAt: e.clock.now + 1 }))
    await e.store.applyIndexOp(G, { kind: 'assign', memoryIds: ['mem_later1', 'mem_later2'], from: UNSORTED_TITLE, to: '发版' }, { maxTopics: 30 })
    await e.store.update({ id: 'mem_b' }, r => ({ ...r, content: '手改的乙。' }), G)
    const kept = await stateOf(e, ['mem_later1', 'mem_later2', 'mem_b'])
    ok(await restore(e, chain))
    expect(await stateOf(e, ['mem_later1', 'mem_later2', 'mem_b'])).toEqual(kept)
  })

  it('梦境改过的之后被手改正文、上锁、改档位，被并掉的那条被单独恢复过：内容回到运行前，锁和之后改的档位保留；梦境调过档位、之后没人改的回到包里的值；条数一致', async () => {
    const e = world()
    await seed(e)
    const before = await stateOf(e, IDS)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await apply(e, run, [{ ...editOp(await must(e, 'mem_b'), 'o-b', { recall: 'never' }), kind: 'set-recall' }])
      await apply(e, run, mergePlan({ group: 'g1', keeper: await must(e, 'mem_c'), merged: [await must(e, 'mem_d')], fused: { content: '丙丁合并稿。' } }))
    })
    // 之后：甲被手改正文、上锁、改档位；丁从最近删除单独恢复
    await e.store.update({ id: 'mem_a' }, r => ({ ...r, content: '手改的甲。', locked: true, lockedUntil: e.clock.now + 1000, recall: 'always' }), G)
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_d', layer: G }))
    const counts = ok(await preview(e, chain)).dreamsRestore!
    expect(counts).toMatchObject({ restored: 4, created: 0, changedAfter: 2, skipped: 0 })
    ok(await restore(e, chain))
    const a = await must(e, 'mem_a')
    expect({ content: a.content, summary: a.summary, locked: a.locked, lockedUntil: a.lockedUntil, recall: a.recall }).toEqual({ content: '甲的正文。', summary: '甲的摘要', locked: true, lockedUntil: e.clock.now + 1000, recall: 'always' })
    expect((await must(e, 'mem_b')).recall).toBeUndefined()
    const after = await stateOf(e, ['mem_b', 'mem_c', 'mem_d'])
    expect(after.records).toEqual({ mem_b: before.records.mem_b, mem_c: before.records.mem_c, mem_d: before.records.mem_d })
  })

  for (const [field, title] of [['content', '梦境改的是正文、用户也改正文'], ['summary', '梦境改的是摘要、用户改的是正文']] as const) {
    it(`用编辑器直接改了 Markdown 正文（frontmatter 里的提交标记还是梦境的）、${title}：确认框和结果都算之后又改过，内容回到运行前`, async () => {
      const e = world()
      await seed(e)
      const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', field === 'content' ? { content: '梦境写的内容。' } : { summary: '梦境改的摘要' })]))
      const file = (await e.store.locate('mem_a', G))!.filePath
      const raw = await readFile(file, 'utf8')
      const edited = raw.replace(field === 'content' ? '梦境写的内容。' : '甲的正文。', '用户手改。')
      expect(edited).not.toBe(raw)
      await writeFile(file, edited)
      // 编辑器改文件不动提交标记：读出来的仍是梦境那次写入
      expect((await e.store.locate('mem_a', G))!.writeOp).toBe((await e.decisions.listSettled()).find(d => d.id === 'run_1')!.changes!.at(-1)!.op)
      expect((await must(e, 'mem_a')).content).toBe('用户手改。')
      const counts = ok(await preview(e, chain)).dreamsRestore!
      const result = ok(await restore(e, chain)).dreamsRestore!
      expect([counts.changedAfter, result.changedAfter]).toEqual([1, 1])
      expect((await must(e, 'mem_a')).content).toBe('甲的正文。')
    })
  }

  it('梦境对正文写了两次、用户之后用编辑器把正文改回梦境第一次写的：按最后一条回执比，确认框和结果都算之后又改过', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a1', { content: '梦境第一次写的。' })])
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a2', { content: '梦境最后写的。' })])
    })
    // 用户还没动：不算之后又改过
    expect(ok(await preview(e, chain)).dreamsRestore!.changedAfter).toBe(0)
    const file = (await e.store.locate('mem_a', G))!.filePath
    const raw = await readFile(file, 'utf8')
    const edited = raw.replace('梦境最后写的。', '梦境第一次写的。')
    expect(edited).not.toBe(raw)
    await writeFile(file, edited)
    expect((await e.store.locate('mem_a', G))!.writeOp).toBe((await e.decisions.listSettled()).find(d => d.id === 'run_1')!.changes!.at(-1)!.op)
    const counts = ok(await preview(e, chain)).dreamsRestore!
    const result = ok(await restore(e, chain)).dreamsRestore!
    expect([counts.changedAfter, result.changedAfter]).toEqual([1, 1])
    expect((await must(e, 'mem_a')).content).toBe('甲的正文。')
  })

  it('梦境改过、之后没人动过的：确认框不算之后又改过（只比内容，没改的不误报）', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a2', { content: '梦境写的内容。' })])
      await apply(e, run, [editOp(await must(e, 'mem_b'), 'o-b', { tags: ['梦境加的'] })])
    })
    expect(ok(await preview(e, chain)).dreamsRestore).toMatchObject({ restored: 2, changedAfter: 0 })
  })

  it('梦境改过、之后被用户删掉的跳过并列出；之后移到别的范围的跳过并列出；从别的范围移进来的不动', async () => {
    const e = world({ workspacePath: PROJ_A })
    const WS: Scope = { kind: 'workspace', workspacePath: PROJ_A }
    const ws = { scope: 'workspace' as const, workspacePath: PROJ_A }
    for (const id of ['mem_x', 'mem_y']) await e.store.create(record({ id, name: id, ...ws, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    await e.store.create(record({ id: 'mem_g', name: '全局的', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_x', WS), 'o-x', { summary: '梦境改的' })])
      await apply(e, run, [editOp(await must(e, 'mem_y', WS), 'o-y', { summary: '梦境改的' })])
    }, WS)
    await e.store.softDelete({ id: 'mem_x', workspacePath: PROJ_A }, { at: WS })
    ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_y', layer: WS }))
    ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_g', workspacePath: PROJ_A }))
    const moved = await get(e, 'mem_g', WS)
    const r = ok(await restore(e, chain, WS)).dreamsRestore!
    expect(r).toMatchObject({ restored: 0, skipped: 2 })
    expect(r.skippedItems).toEqual([{ memoryId: 'mem_x', reason: 'user-deleted' }, { memoryId: 'mem_y', reason: 'moved' }])
    expect((await get(e, 'mem_x', WS))?.status).toBe('deleted')
    expect((await get(e, 'mem_y', G))?.summary).toBe('梦境改的')
    expect(await get(e, 'mem_g', WS)).toEqual(moved)
  })

  it('同一条在一串里被两步动过（改摘要再调档位）、续跑之前被用户改过：还原后是包里的样子', async () => {
    const e = world()
    await seed(e)
    const before = await stateOf(e, ['mem_a'])
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-1', { summary: '梦境改的摘要' })])
      // 让路期间用户改了一次，续跑又动了档位
      await e.store.update({ id: 'mem_a' }, r => ({ ...r, content: '用户改的。' }), G)
      await apply(e, run, [{ ...editOp(await must(e, 'mem_a'), 'o-2', { recall: 'never' }), kind: 'set-recall' }])
    })
    ok(await restore(e, chain))
    expect((await stateOf(e, ['mem_a'])).records).toEqual(before.records)
  })

  it('彻底删除过的不重建：梦境改过、之后彻底删除的跳过，记忆库里没有它', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })]))
    await e.store.softDelete({ id: 'mem_a' }, { at: G })
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G }))
    const r = ok(await restore(e, chain)).dreamsRestore!
    expect(r.skippedItems).toEqual([{ memoryId: 'mem_a', reason: 'gone' }])
    expect(await e.store.copiesOf('mem_a')).toEqual([])
  })

  for (const option of ['default', 'full'] as const) {
    // 默认还原按回执列清单，它按找不到跳过、算进不会还原的条数；完整还原按包列清单，包里已经没有它，清单里也就没有它
    const gone = option === 'default' ? [{ memoryId: 'mem_a', reason: 'gone' }] : []
    it(`范围里只有一条、梦境改过之后彻底删除（运行前包里它也清掉了）：预览、还原（${option}）都不报错，确认框照常出`, async () => {
      const ws: Scope = { kind: 'workspace', workspacePath: '/proj/only' }
      const e = world()
      await e.store.create(record({ id: 'mem_a', name: '甲', summary: '甲的摘要', content: '甲的正文。', scope: 'workspace', workspacePath: ws.workspacePath, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
      const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a', ws), 'o-a', { summary: '梦境改的摘要' })]), ws)
      await e.store.softDelete({ id: 'mem_a' }, { at: ws })
      ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: ws, allowCrossWorkspace: true }))
      const shown = ok(await e.run({ cmd: 'restore-dreams-run', scope: ws, chain, preview: true, ...(option === 'full' ? { option } : {}) }))
      const counts = (option === 'full' ? shown.dreamsRestoreFull : shown.dreamsRestore)!
      expect(counts).toEqual({ restored: 0, created: 0, changedAfter: 0, skipped: gone.length, skippedItems: gone })
      const r = ok(await e.run({ cmd: 'restore-dreams-run', scope: ws, chain, ...(option === 'full' ? { option } : {}) })).dreamsRestore!
      expect(r.skippedItems).toEqual(gone)
      expect(await e.store.copiesOf('mem_a')).toEqual([])
    })
  }

  it('移进最近删除前拍了删除前快照：从最近删除单独恢复梦境新建、之后又改过的那条，拿到的是它最后的内容', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => apply(e, run, [createOp(await must(e, 'mem_b'), 'o-new', 'mem_new', '新建')]))
    // 先有一份更早的、含这条的快照：还原不拍删除前快照的话，恢复会拿到这份旧内容
    await e.snapshots.capture({ operation: 'pre-forget', description: '更早的一份', records: [await must(e, 'mem_new')] }, e.clock.now)
    e.clock.now += 1
    await e.store.update({ id: 'mem_new' }, r => ({ ...r, content: '新建之后又改的。' }), G)
    ok(await restore(e, chain))
    expect((await get(e, 'mem_new'))?.status).toBe('deleted')
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_new', layer: G }))
    expect(await get(e, 'mem_new')).toMatchObject({ status: 'active', content: '新建之后又改的。' })
  })
})

describe('采纳的稿不算梦境自动整理', () => {
  it('采纳稿写下的回执不在清单里；同一条既被自动整理又被采纳过的回到运行前并计入「之后又改过」', async () => {
    const e = world()
    await seed(e)
    const before = await stateOf(e, ['mem_a', 'mem_b'])
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      // 两份稿：乙只被采纳过，甲被自动整理过又被采纳过（采纳的回执记在同一批次条目上）
      await apply(e, run, [editOp(await must(e, 'mem_b'), 'draft-b', { content: '采纳的乙。' })])
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'draft-a', { content: '采纳的甲。' })])
      const entry = (await e.decisions.listSettled()).find(d => d.id === run)!
      const opOf = (id: string) => entry.changes!.find(c => c.id === id)!.op
      await e.decisions.appendReviewReport(run, {
        sessions: [{ sessionId: 's1', state: 'reviewed', throughSeq: 3, at: e.clock.now }],
        items: [
          { id: 'r1', sessionId: 's1', kind: 'inferred', action: 'handed', draftState: 'adopted', receiptOp: opOf('draft-b'), memoryId: 'mem_b', scopeKey: 'global', excerpts: [] },
          { id: 'r2', sessionId: 's1', kind: 'inferred', action: 'handed', draftState: 'adopted', receiptOp: opOf('draft-a'), memoryId: 'mem_a', scopeKey: 'global', excerpts: [] },
        ],
      })
    })
    expect(ok(await preview(e, chain)).dreamsRestore).toMatchObject({ restored: 1, changedAfter: 1 })
    ok(await restore(e, chain))
    const after = await stateOf(e, ['mem_a', 'mem_b'])
    expect(after.records.mem_a).toEqual(before.records.mem_a)
    expect(after.records.mem_b?.content).toBe('采纳的乙。')
  })
})

/** 同一个快照目录上的另一份运行前快照，存储在第 n 次调用 method 时（after 为真时是调用完之后）抛错：模拟还原做到一半进程没了。 */
/** 用给定的记忆仓（包了一层注入中断的）建一份梦境快照，别的同 e。 */
function snapshotsOver(e: Env, store: Env['store']) {
  return new DreamSnapshots({ dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store, decisions: e.decisions, atomicWrite, retentionMs: () => RETENTION_MS, isEnabled: () => true, now: () => e.clock.now, log: quiet })
}

function breakingSnapshots(e: Env, method: 'update' | 'softDelete' | 'maintain' | 'undoIndexPlan', n: number, after = false) {
  let calls = 0
  const store = new Proxy(e.store, {
    get: (target, key, receiver) => {
      const value = Reflect.get(target, key, receiver)
      if (key !== method) return value
      return async (...args: unknown[]) => {
        calls++
        if (calls === n && !after) throw new Error('还原中断')
        const out = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
        if (calls === n) throw new Error('还原中断')
        return out
      }
    },
  })
  return snapshotsOver(e, store)
}

/** 主题操作做到 kind 这一种时（做之前）停下。 */
function stoppingBeforeIndexOp(e: Env, kind: IndexOp['kind']) {
  const store = new Proxy(e.store, {
    get: (target, key, receiver) => {
      const value = Reflect.get(target, key, receiver)
      if (key !== 'applyIndexOp') return value
      return async (scope: Scope, op: IndexOp, opts: unknown) => {
        if (op.kind === kind) throw new Error('还原中断')
        return (value as (...a: unknown[]) => Promise<unknown>).call(target, scope, op, opts)
      }
    },
  })
  return snapshotsOver(e, store)
}

const restoreDir = (scope: Scope) => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update(scopeKey(scope)).digest('hex'))
const noteOf = async (chain: string) => JSON.parse(await readFile(join(restoreDir(G), `${chain}.json`), 'utf8')) as Record<string, unknown>
const reportOf = async (e: Env) => {
  const r = ok(await e.run({ cmd: 'dreams-report', scope: G })).dreamsReport!
  if (r.status !== 'ready') throw new Error('报告应当读得出')
  return r
}

describe('还原中断', () => {
  const POINTS = [
    ['第一条写完后', 'update', 2, false],
    ['软删做完后', 'softDelete', 1, true],
    ['状态更新前', 'maintain', 1, false],
  ] as const

  for (const [where, method, n, after] of POINTS) {
    it(`${where}中断：重开后显示「上次还原没做完」，处理完之前不能再还原、梦境不运行、还原前包不被替换；继续还原的结果同一次做完的`, async () => {
      const e = world()
      await seed(e)
      const before = await stateOf(e, IDS)
      const chain = await fullRun(e)
      await expect(breakingSnapshots(e, method, n, after).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
      const report = await reportOf(e)
      expect(report.interruptedRestores).toEqual([{ scope: G, startedAt: e.clock.now }])
      const pack = await readFile(join(restoreDir(G), 'restore.tgz'))
      expect(err(await restore(e, chain)).code).toBe('busy')
      expect(await e.dreamSnapshots!.isRestoring(G)).toBe(true)
      expect(await readFile(join(restoreDir(G), 'restore.tgz'))).toEqual(pack)
      ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' }))
      expect(await stateOf(e, IDS)).toEqual(before)
      expect((await get(e, 'mem_new'))?.status).toBe('deleted')
      expect((await reportOf(e)).interruptedRestores).toBeUndefined()
      expect(typeof (await noteOf(chain)).restoredAt).toBe('number')
    })

    it(`${where}中断后「回到还原前」：清单里的记忆、主题回到还原前，没有 restoredAt，这一串又能还原`, async () => {
      const e = world()
      await seed(e)
      const chain = await fullRun(e)
      const mid = await stateOf(e, [...IDS, 'mem_new'])
      await expect(breakingSnapshots(e, method, n, after).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
      ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'rollback' }))
      expect(await stateOf(e, [...IDS, 'mem_new'])).toEqual(mid)
      expect((await noteOf(chain)).restoredAt).toBeUndefined()
      expect(await e.dreamSnapshots!.isRestoring(G)).toBe(false)
      expect((await reportOf(e)).runs.find(r => r.entryId === 'run_1')).toMatchObject({ isRestorable: true })
    })
  }

  it('默认还原在撤第一笔主题整理之前中断、中断期间运行前包坏了：「继续还原」报错，主题也不动（先读包再撤主题整理）', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    await expect(breakingSnapshots(e, 'undoIndexPlan', 1).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    expect(await e.dreamSnapshots!.isRestoring(G)).toBe(true)
    const halfway = await stateOf(e, [...IDS, 'mem_new'])
    expect(halfway.topics['杂项']).toEqual(['mem_e'])
    const path = join(restoreDir(G), `${chain}.tgz`)
    await writeFile(path, (await readFile(path)).subarray(0, -4))
    await expect(e.dreamSnapshots!.continueRestore(G, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow()
    expect(await stateOf(e, [...IDS, 'mem_new'])).toEqual(halfway)
  })

  it('没有做到一半的还原时两个按钮回 stale', async () => {
    const e = world()
    expect(err(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' })).code).toBe('stale')
    expect(err(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'rollback' })).code).toBe('stale')
  })
})

describe('还原入口和拒绝的情形', () => {
  const runOf = async (e: Env, id = 'run_1') => (await reportOf(e)).runs.find(r => r.entryId === id)!

  for (const action of ['继续还原', '撤回还原'] as const) {
    it(`还原记录的格式版本更高时拒绝${action}，提示升级并原样保留记录和记忆`, async () => {
      const e = world()
      await seed(e)
      const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的' })]))
      if (action === '继续还原') {
        await expect(breakingSnapshots(e, 'update', 1).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
      } else {
        ok(await restore(e, chain))
      }
      const path = join(restoreDir(G), 'restore.json')
      const text = JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), formatVersion: 2 }, null, 2)
      await writeFile(path, text)
      const before = await must(e, 'mem_a')
      const result = action === '继续还原' ? await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' }) : await undoRestore(e)
      expect(err(result)).toMatchObject({ code: 'failed', detail: expect.stringMatching(/还原记录.*更新的版本.*升级插件/) })
      expect(await readFile(path, 'utf8')).toBe(text)
      expect(await must(e, 'mem_a')).toEqual(before)
    })
  }

  it('新版还原记录的字段有变化时，仍提示升级插件', async () => {
    const e = world()
    await mkdir(restoreDir(G), { recursive: true })
    const path = join(restoreDir(G), 'restore.json')
    const text = JSON.stringify({ formatVersion: 2, state: 'paused' })
    await writeFile(path, text)
    expect(err(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' })).detail).toContain('升级插件')
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  for (const changed of [false, true]) {
    it(`新版快照不出还原入口且提示升级，较早的一串不能连带还原它，之后的一串仍可还原（${changed ? '说明字段也变了' : '只升版本号'}）`, async () => {
      const warnings: string[] = []
      const e = world({ log: { ...quiet, warn: message => warnings.push(message) } })
      await seed(e)
      for (const id of ['a', 'b', 'c']) {
        await dream(e, `run_${id}`, async run => apply(e, run, [editOp(await must(e, `mem_${id}`), `o-${id}`, { summary: '梦境改的' })]))
        e.clock.now += 1
      }
      const path = join(restoreDir(G), 'run_b.json')
      const note = changed ? {} : await noteOf('run_b')
      const text = JSON.stringify({ ...note, formatVersion: 2 })
      await writeFile(path, text)
      const { runs } = await reportOf(e)
      expect(runs.filter(r => r.isRestorable).map(r => r.entryId)).toEqual(['run_c'])
      expect(warnings).toContainEqual(expect.stringMatching(/快照.*更新的版本.*升级插件/))
      expect(err(await restore(e, 'run_a')).code).toBe('stale')
      ok(await restore(e, 'run_c'))
      expect(await readFile(path, 'utf8')).toBe(text)
      expect(await readdir(restoreDir(G))).toContain('run_b.tgz')
    })
  }

  it('做完的一串有入口；还原后写「已还原」和时刻、不再有入口，再还原回 stale', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    expect(await runOf(e)).toMatchObject({ chain, isRestorable: true })
    ok(await restore(e, chain))
    const run = await runOf(e)
    expect(run).toMatchObject({ state: 'restored', restoredAt: e.clock.now })
    expect(run.isRestorable).toBeUndefined()
    expect(err(await restore(e, chain)).code).toBe('stale')
  })

  it('升级前的运行（没有运行前包的说明）没有入口，命令回 stale', async () => {
    const e = world()
    await seed(e)
    await e.decisions.addDreamsRun('run_old', { summary: '记忆梦境', workspace: 'global' }, e.clock.now)
    await apply(e, 'run_old', [editOp(await must(e, 'mem_a'), 'o-a', { summary: '旧版梦境改的' })])
    await e.store.writeSection(() => e.decisions.finishChangeRun('run_old', { writes: [] }))
    const run = await runOf(e, 'run_old')
    expect(run.chain).toBeUndefined()
    expect(run.isRestorable).toBeUndefined()
    expect(err(await restore(e, 'run_old')).code).toBe('stale')
  })

  it('开关关着：已有的包不出入口、命令回 stale；重新打开后恢复；关着时「上次还原没做完」照常能处理', async () => {
    const switchOn = { value: true }
    const e = world({ dreamSnapshots: { isEnabled: () => switchOn.value } })
    await seed(e)
    const chain = await fullRun(e)
    switchOn.value = false
    expect((await runOf(e)).isRestorable).toBeUndefined()
    expect(err(await restore(e, chain)).code).toBe('stale')
    switchOn.value = true
    expect((await runOf(e)).isRestorable).toBe(true)
    await expect(breakingSnapshots(e, 'maintain', 1).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    switchOn.value = false
    expect((await reportOf(e)).interruptedRestores).toHaveLength(1)
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' }))
  })

  const EXPIRED = [
    ['包过了有效期（文件还在）', async (e: Env) => { e.clock.now += RETENTION_MS + 1 }],
    ['批次条目已不在', async (e: Env) => { await e.decisions.remove('run_1') }],
    ['说明的格式版本更高', async () => { const path = join(restoreDir(G), 'run_1.json'); await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), formatVersion: 2 })) }],
  ] as const
  for (const [what, make] of EXPIRED) {
    it(`${what}：没有入口，命令回 stale`, async () => {
      const e = world()
      await seed(e)
      const chain = await fullRun(e)
      await make(e)
      expect(await stat(join(restoreDir(G), `${chain}.tgz`)).then(() => true)).toBe(true)
      expect((await reportOf(e)).runs.find(r => r.entryId === 'run_1')?.isRestorable).toBeUndefined()
      expect(err(await restore(e, chain)).code).toBe('stale')
    })
  }

  it('包读不出：还原失败，什么都没写回', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const mid = await stateOf(e, IDS)
    await writeFile(join(restoreDir(G), `${chain}.tgz`), '不是包')
    expect(err(await restore(e, chain)).code).toBe('failed')
    expect(await stateOf(e, IDS)).toEqual(mid)
  })

  it('之后又有一串留下了回执：前一串也有入口；还原前一串时后一串一并还原，确认框写一并还原 1 次，两串都写「已还原」，后一串的包删掉、所选那串的包留着', async () => {
    const e = world()
    await seed(e)
    const before = await stateOf(e, IDS)
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    e.clock.now += 1
    const second = await dream(e, 'run_2', async run => apply(e, run, [editOp(await must(e, 'mem_b'), 'o-b', { summary: '第二串改的' })]))
    expect([(await runOf(e, 'run_1')).isRestorable, (await runOf(e, 'run_2')).isRestorable]).toEqual([true, true])
    expect(ok(await preview(e, first)).dreamsRestore).toMatchObject({ restored: 2, laterRuns: 1 })
    expect(ok(await preview(e, second)).dreamsRestore?.laterRuns).toBeUndefined()
    expect(ok(await restore(e, first)).dreamsRestore).toMatchObject({ restored: 2, laterRuns: 1 })
    expect(await stateOf(e, IDS)).toEqual(before)
    expect([(await runOf(e, 'run_1')).state, (await runOf(e, 'run_2')).state]).toEqual(['restored', 'restored'])
    const files = await readdir(restoreDir(G))
    expect([files.includes(`${first}.tgz`), files.includes(`${second}.tgz`)]).toEqual([true, false])
    // 撤回：两串都回到没还原过；后一串的包已删，只显示记录、不能单独还原
    ok(await undoRestore(e))
    expect([(await noteOf(first)).restoredAt, (await noteOf(second)).restoredAt]).toEqual([undefined, undefined])
    expect([(await runOf(e, 'run_1')).isRestorable, (await runOf(e, 'run_2')).isRestorable]).toEqual([true, undefined])
  })

  it('之后那一串没拍包（开串时开关关着）：不挡前一串的入口，还原前一串时它的改动一并还原', async () => {
    const switchOn = { value: true }
    const e = world({ dreamSnapshots: { isEnabled: () => switchOn.value } })
    await seed(e)
    const before = await stateOf(e, IDS)
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    e.clock.now += 1
    switchOn.value = false
    await e.decisions.addDreamsRun('run_2', { summary: '记忆梦境', workspace: 'global' }, e.clock.now)
    await apply(e, 'run_2', [editOp(await must(e, 'mem_b'), 'o-b', { summary: '没拍包的一串改的' })])
    await e.store.writeSection(() => e.decisions.finishChangeRun('run_2', { writes: [] }))
    switchOn.value = true
    expect((await runOf(e, 'run_1')).isRestorable).toBe(true)
    expect(ok(await restore(e, first)).dreamsRestore).toMatchObject({ restored: 2, laterRuns: 1 })
    expect(await stateOf(e, IDS)).toEqual(before)
  })

  it('之后那一串已经单独还原过：还原前一串时不再算进去，它的「已还原」留着', async () => {
    const e = world()
    await seed(e)
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    e.clock.now += 1
    const second = await dream(e, 'run_2', async run => apply(e, run, [editOp(await must(e, 'mem_b'), 'o-b', { summary: '第二串改的' })]))
    ok(await restore(e, second))
    const restoredAt = (await noteOf(second)).restoredAt
    e.clock.now += 1
    expect(ok(await restore(e, first)).dreamsRestore).toMatchObject({ restored: 1 })
    expect((await noteOf(second)).restoredAt).toBe(restoredAt)
    ok(await undoRestore(e))
    expect([(await noteOf(first)).restoredAt, (await noteOf(second)).restoredAt]).toEqual([undefined, restoredAt])
  })

  for (const option of ['default', 'full'] as const) {
    it(`两串之间用户新存、被后一串动过的记忆：默认选项回到被动之前、仍在用，完整还原移进最近删除（${option}）`, async () => {
      const WS: Scope = { kind: 'workspace', workspacePath: '/proj/two' }
      const e = world({ workspacePath: '/proj/two' })
      const ws = { scope: 'workspace' as const, workspacePath: '/proj/two' }
      await e.store.create(record({ id: 'mem_a', name: '甲', summary: '甲的摘要', content: '甲的正文。', ...ws, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
      const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a', WS), 'o-a', { summary: '第一串改的' })]), WS)
      e.clock.now += 1
      await e.store.create(record({ id: 'mem_mid', name: '中间', summary: '中间存的摘要', content: '中间存的。', ...ws, createdAt: e.clock.now, updatedAt: e.clock.now }))
      const mid = await must(e, 'mem_mid', WS)
      e.clock.now += 1
      await dream(e, 'run_2', async run => apply(e, run, [editOp(await must(e, 'mem_mid', WS), 'o-m', { summary: '第二串改的' })]), WS)
      ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain: first, ...(option === 'full' ? { option } : {}) }))
      const after = await must(e, 'mem_mid', WS)
      if (option === 'default') expect(after).toEqual(mid)
      else expect(after.status).toBe('deleted')
    })
  }

  it('范围正忙（别处认领着）、有没做完的运行、操作日志里这一串还有没补完的步骤：回 busy，什么都没动', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const mid = await stateOf(e, IDS)
    const claimed = await e.checkups.claim([G])
    if ('busy' in claimed) throw new Error('应当认领得到')
    expect(err(await restore(e, chain)).code).toBe('busy')
    await Promise.all(claimed.claims.map(c => c.release()))

    // 操作日志里有这一串的步骤没补完（文件提交了、记账没做成）
    const pending = e.store.hasPendingStepChecked.bind(e.store)
    e.store.hasPendingStepChecked = match => match({ kind: 'ledger-change-receipt', entryId: 'run_1' }) ? 'pending' : pending(match)
    expect(err(await restore(e, chain)).code).toBe('busy')
    e.store.hasPendingStepChecked = pending

    await e.dreams!.begin(G, 'run_next', e.clock.now)
    expect((await runOf(e)).isRestorable).toBeUndefined()
    expect(err(await restore(e, chain)).code).toBe('busy')
    expect(await stateOf(e, IDS)).toEqual(mid)
  })

  it('这个范围读不全（有读不出的文件）：拒绝，提示先修好读不出的文件，什么都没动', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const mid = await stateOf(e, IDS)
    await writeFile(join(root, GLOBAL_DIR, '坏文件.md'), '---\nid: [坏的\n---\n正文')
    const r = err(await restore(e, chain))
    expect(r).toMatchObject({ code: 'failed' })
    expect(r.detail).toContain('先修好读不出的文件')
    expect(await stateOf(e, IDS)).toEqual(mid)
  })
})

describe('已还原的运行留下的稿', () => {
  it('还原前稿能采纳；还原后报告里不能采纳，采纳命令回 stale、什么都不写', async () => {
    const e = world()
    await seed(e)
    const draft = { type: 'user', name: '新稿', summary: '新稿的摘要', content: '新稿的正文。', tags: [], evidence: [], range: [1, 2] as [number, number], adopt: { kind: 'create' as const } }
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await e.decisions.appendReviewReport(run, {
        sessions: [{ sessionId: 's1', state: 'reviewed', throughSeq: 3, at: e.clock.now }],
        items: [{ id: 'r1', sessionId: 's1', kind: 'inferred', action: 'handed', draft, draftState: 'open', excerpts: [] }],
      })
    })
    const itemOf = async () => (await reportOf(e)).runs.find(r => r.entryId === 'run_1')!.review!.items.find(i => i.id === 'r1')!
    expect(await itemOf()).toMatchObject({ isAdoptable: true })
    ok(await restore(e, chain))
    expect((await itemOf()).isAdoptable).toBe(false)
    const files = await readdir(join(root, GLOBAL_DIR))
    const r = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'run_1', itemId: 'r1' }] }))
    expect(r.reviewDrafts).toEqual([{ decisionId: 'run_1', itemId: 'r1', outcome: 'stale' }])
    expect(await readdir(join(root, GLOBAL_DIR))).toEqual(files)
    expect(await e.dreamSnapshots!.isRunRestored('run_1')).toBe(true)
  })
})

describe('项目范围有多个目录', () => {
  it('标准目录不在、两个改名目录标着同一项目，梦境改了第二个目录里的一条：默认还原后它回到运行前，确认框条数和实际写回一致', async () => {
    const WS: Scope = { kind: 'workspace', workspacePath: '/proj/multi' }
    const e = world({ workspacePath: '/proj/multi' })
    const ws = { scope: 'workspace' as const, workspacePath: '/proj/multi' }
    for (const [dir, id] of [['multi-one', 'mem_one'], ['multi-two', 'mem_two']] as const) {
      await mkdir(join(root, dir), { recursive: true })
      await writeFile(join(root, dir, WORKSPACE_MARKER), '/proj/multi\n')
      const r = record({ id, name: id, summary: `${id}的摘要`, content: `${id}的正文。`, ...ws, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 })
      await writeFile(join(root, dir, `${id}.md`), encodeRecord(r, {}))
    }
    await e.store.maintain(WS)
    const before = await stateOf(e, ['mem_one', 'mem_two'], WS)
    expect((await e.store.locate('mem_two', WS))?.dir).toBe(join(root, 'multi-two'))
    const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_two', WS), 'o-two', { summary: '梦境改的' })]), WS)
    expect((await e.store.locate('mem_two', WS))?.dir).toBe(join(root, 'multi-two'))
    expect(ok(await preview(e, chain, WS)).dreamsRestore).toMatchObject({ restored: 1, skipped: 0 })
    expect(ok(await restore(e, chain, WS)).dreamsRestore).toMatchObject({ restored: 1, skipped: 0 })
    expect((await stateOf(e, ['mem_one', 'mem_two'], WS)).records).toEqual(before.records)
    expect((await e.store.locate('mem_two', WS))?.dir).toBe(join(root, 'multi-two'))
    expect(await readdir(join(root, 'multi-one'))).not.toContain('mem_two.md')
  })

  it('第二个目录里那条的历史版本：完整还原按目录写回包里的、拿掉多出来的，撤回按目录换回还原前的；第一个目录里不多出版本', async () => {
    const WS: Scope = { kind: 'workspace', workspacePath: '/proj/multi' }
    const e = world({ workspacePath: '/proj/multi' })
    const ws = { scope: 'workspace' as const, workspacePath: '/proj/multi' }
    for (const [dir, id] of [['multi-one', 'mem_one'], ['multi-two', 'mem_two']] as const) {
      await mkdir(join(root, dir), { recursive: true })
      await writeFile(join(root, dir, WORKSPACE_MARKER), '/proj/multi\n')
      const r = record({ id, name: id, summary: `${id}的摘要`, content: `${id}的正文。`, ...ws, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 })
      await writeFile(join(root, dir, `${id}.md`), encodeRecord(r, {}))
    }
    await e.store.maintain(WS)
    const layer = (dir: string) => ({ dir: join(root, dir), loc: ws })
    const versions = async () => Object.fromEntries(await Promise.all(['multi-one', 'multi-two'].map(async dir =>
      [dir, (await e.store.history.list(layer(dir), 'mem_two')).versions.map(v => v.versionId)] as const)))
    await e.store.history.write(layer('multi-two'), versionOf(await must(e, 'mem_two', WS), '20260101T000000000Z', 'op_old'))
    const pre = await must(e, 'mem_two', WS)
    const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_two', WS), 'o-two', { summary: '梦境改的' })]), WS)
    e.clock.now += 1
    // 运行之后：运行前就有的那一版被清掉，又留下一版
    await e.store.history.remove(layer('multi-two'), 'mem_two', '20260101T000000000Z')
    await e.store.history.write(layer('multi-two'), versionOf(await must(e, 'mem_two', WS), '20260105T000000000Z', 'op_after'))
    const mid = { record: await must(e, 'mem_two', WS), versions: await versions() }
    ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain, option: 'full' }))
    expect(await must(e, 'mem_two', WS)).toEqual(pre)
    expect(await versions()).toEqual({ 'multi-one': [], 'multi-two': ['20260101T000000000Z'] })
    ok(await undoRestore(e, WS))
    expect({ record: await must(e, 'mem_two', WS), versions: await versions() }).toEqual(mid)
    expect(mid.versions).toEqual({ 'multi-one': [], 'multi-two': ['20260105T000000000Z'] })
  })
})


describe('清单的边界、拒绝和中断后的收尾', () => {
  it('只补回了历史版本、没有改动回执的记忆：不进写回清单，运行之后的手改留着，只拿掉补回的那一版', async () => {
    const e = world()
    await seed(e)
    const layer = { dir: join(root, GLOBAL_DIR), loc: { scope: 'global' as const } }
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await e.decisions.appendRecoveredVersion(run, { op: 'op_recovered', memoryId: 'mem_b', scopeKey: 'global', versionId: '20260103T000000000Z', at: e.clock.now })
      await e.store.history.write(layer, versionOf(await must(e, 'mem_b'), '20260103T000000000Z', 'op_recovered'))
      // 甲又改过又补过历史：算在动过的里，不重复算
      await e.decisions.appendRecoveredVersion(run, { op: 'op_recovered_a', memoryId: 'mem_a', scopeKey: 'global', versionId: '20260104T000000000Z', at: e.clock.now })
      await e.store.history.write(layer, versionOf(await must(e, 'mem_a'), '20260104T000000000Z', 'op_recovered_a'))
    })
    await e.store.update({ id: 'mem_b' }, r => ({ ...r, content: '运行之后手改的乙。' }), G)
    expect(ok(await preview(e, chain)).dreamsRestore).toMatchObject({ restored: 1, skipped: 0, historyOnly: 1 })
    ok(await restore(e, chain))
    const b = await must(e, 'mem_b')
    expect(b.content).toBe('运行之后手改的乙。')
    expect((await stateOf(e, ['mem_b'])).history).toEqual({ mem_b: [] })
  })

  it('预览走和还原一样的拒绝：读不全回 failed，有没做完的运行回 busy，有做到一半的还原回 busy', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    await writeFile(join(root, GLOBAL_DIR, '坏文件.md'), '---\nid: [坏的\n---\n正文')
    expect(err(await preview(e, chain))).toMatchObject({ code: 'failed' })
    await rm(join(root, GLOBAL_DIR, '坏文件.md'))
    await expect(breakingSnapshots(e, 'maintain', 1).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    expect(err(await preview(e, chain)).code).toBe('busy')
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'rollback' }))
    await e.dreams!.begin(G, 'run_next', e.clock.now)
    expect(err(await preview(e, chain)).code).toBe('busy')
  })

  it('项目范围的还原只写这个项目里的那份：全局有同 id 的另一份，它不动', async () => {
    const WS: Scope = { kind: 'workspace', workspacePath: '/proj/same' }
    const e = world({ workspacePath: '/proj/same' })
    await e.store.create(record({ id: 'mem_s', name: '全局那份', summary: '全局的摘要', content: '全局的正文。', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    await e.store.create(record({ id: 'mem_s', name: '项目那份', summary: '项目的摘要', content: '项目的正文。', scope: 'workspace', workspacePath: '/proj/same', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    const globalBefore = await get(e, 'mem_s', G)
    const before = await stateOf(e, ['mem_s'], WS)
    const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_s', WS), 'o-s', { summary: '梦境改的' })]), WS)
    ok(await restore(e, chain, WS))
    expect((await stateOf(e, ['mem_s'], WS)).records).toEqual(before.records)
    expect(await get(e, 'mem_s', G)).toEqual(globalBefore)
  })

  it('运行之后新存、被梦境改过的：之后被用户删掉的跳过（user-deleted）；改前快照不在的跳过（no-snapshot），都不写', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      for (const id of ['mem_late1', 'mem_late2']) {
        await e.store.create(record({ id, name: id, summary: `${id}的摘要`, content: `${id}的正文。`, createdAt: e.clock.now + 1, updatedAt: e.clock.now + 1 }))
        await apply(e, run, [editOp(await must(e, id), `o-${id}`, { summary: '梦境改的' })])
      }
    })
    const entry = (await e.decisions.listSettled()).find(d => d.id === 'run_1')!
    await e.snapshots.discard(entry.changes!.find(c => c.memoryId === 'mem_late2')!.snapshotId!)
    await e.store.softDelete((await must(e, 'mem_late1')), { at: G, now: e.clock.now })
    const r = ok(await restore(e, chain)).dreamsRestore!
    expect(r.skippedItems).toEqual(expect.arrayContaining([{ memoryId: 'mem_late1', reason: 'user-deleted' }, { memoryId: 'mem_late2', reason: 'no-snapshot' }]))
    expect((await get(e, 'mem_late1'))?.status).toBe('deleted')
    expect((await get(e, 'mem_late2'))?.summary).toBe('梦境改的')
  })

  it('账本读不全：没有还原入口，还原和预览回 failed', async () => {
    const isBroken = { value: false }
    const e = world({
      wrapPending: t => new Proxy(t, {
        get: (target, key, receiver) => (key === 'listChecked' && isBroken.value
          ? async () => ({ ...(await target.listChecked!()), isComplete: false })
          : Reflect.get(target, key, receiver)),
      }),
    })
    await seed(e)
    const chain = await fullRun(e)
    isBroken.value = true
    expect((await reportOf(e)).runs.find(r => r.entryId === 'run_1')?.isRestorable).toBeUndefined()
    expect(err(await restore(e, chain)).code).toBe('failed')
    expect(err(await preview(e, chain)).code).toBe('failed')
  })

  it('下钻稿：所在的串还原过就不能采纳（报告里同样）', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      const c = await must(e, 'mem_c')
      await e.decisions.recordDrillReport(run, {
        drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [],
        proposals: [{ id: 'dp_1', state: 'open', memoryId: 'mem_c', gap: '缺出处', kind: 'refine', content: '细化的丙。', excerpts: [], basis: basisOf(c), expect: { content: c.content } }],
      })
    })
    const adoptable = async () => (await reportOf(e)).runs.find(r => r.entryId === 'run_1')!.drill!.proposals[0]!.isAdoptable
    expect(await adoptable()).toBe(true)
    ok(await restore(e, chain))
    expect(await adoptable()).toBe(false)
    const r = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'run_1', itemId: 'dp_1', source: 'drill' }] }))
    expect(r.reviewDrafts).toEqual([{ decisionId: 'run_1', itemId: 'dp_1', outcome: 'stale' }])
  })

  it('还原做到一半时冻结清扫：过了保留期也不删这次还原引用的串包，「继续还原」照常做完', async () => {
    const e = world()
    await seed(e)
    const before = await stateOf(e, IDS)
    const chain = await fullRun(e)
    await expect(breakingSnapshots(e, 'update', 2).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    e.clock.now += RETENTION_MS + 1
    await e.dreamSnapshots!.sweep(e.clock.now)
    expect(await readdir(restoreDir(G))).toContain(`${chain}.tgz`)
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' }))
    expect(await stateOf(e, IDS)).toEqual(before)
  })

  it('运行前包里一条清单里的记忆都认不出（格式不对）：还原失败并报错，什么都不写（新建的不移走、不标已还原、不留还原记录）', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const mid = await stateOf(e, [...IDS, 'mem_new'])
    // 换成不带目录名前缀的旧格式包
    await packDirs([join(root, GLOBAL_DIR)], join(restoreDir(G), `${chain}.tgz`), { isPrefixed: false })
    const r = err(await restore(e, chain))
    expect(r.code).toBe('failed')
    expect(err(await preview(e, chain)).code).toBe('failed')
    expect(await stateOf(e, [...IDS, 'mem_new'])).toEqual(mid)
    expect((await noteOf(chain)).restoredAt).toBeUndefined()
    expect(await readdir(restoreDir(G))).not.toContain('restore.json')
  })

  it('还原被接手（认领丢了）：下一笔写之前停下，记录留在进行中', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const controller = new AbortController()
    let updates = 0
    const store = new Proxy(e.store, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver)
        if (key !== 'update') return value
        return async (...args: unknown[]) => {
          const out = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
          if (++updates === 1) controller.abort(new Error('认领被接手'))
          return out
        }
      },
    })
    const snaps = new DreamSnapshots({ dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store, decisions: e.decisions, atomicWrite, retentionMs: () => RETENTION_MS, isEnabled: () => true, now: () => e.clock.now, log: quiet })
    await expect(snaps.restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots }, controller.signal)).rejects.toThrow('认领被接手')
    expect(updates).toBe(1)
    expect(await e.dreamSnapshots!.isRestoring(G)).toBe(true)
  })

  it('中断后「回到还原前」：其间新存并归了类的记忆留在原主题；原主题在还原前的索引里没有的落进「未整理」，不为它新建主题', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    await expect(breakingSnapshots(e, 'maintain', 1).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    // 中断之后新存两条：一条归进还原前就有的「工具」，一条归进新主题「新主题」
    for (const [id, topic] of [['mem_t1', '工具'], ['mem_t2', '新主题']] as const) {
      await e.store.create(record({ id, name: id, summary: `${id}的摘要`, content: `${id}的正文。`, createdAt: e.clock.now, updatedAt: e.clock.now }))
      await e.store.maintain(G)
      const out = await e.store.applyIndexOp(G, { kind: 'assign', memoryIds: [id], from: UNSORTED_TITLE, to: topic, about: `${topic}。` }, { maxTopics: 30 })
      expect(out.kind).toBe('applied')
    }
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'rollback' }))
    const index = readIndex((await e.store.readIndex(G))!)
    expect(index.topics.find(t => t.name === '工具')?.memberIds).toContain('mem_t1')
    expect(index.unsorted).toContain('mem_t2')
    expect(index.topics.some(t => t.name === '新主题')).toBe(false)
  })

  it('中断后账本读不全时「继续还原」：回 failed，不当成没有回执接着做完，记录留在进行中、不写 restoredAt', async () => {
    const isBroken = { value: false }
    const e = world({
      wrapPending: t => new Proxy(t, {
        get: (target, key, receiver) => (key === 'listChecked' && isBroken.value
          ? async () => ({ ...(await target.listChecked!()), isComplete: false })
          : Reflect.get(target, key, receiver)),
      }),
    })
    await seed(e)
    const chain = await fullRun(e)
    await expect(breakingSnapshots(e, 'update', 1).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    isBroken.value = true
    expect(err(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' })).code).toBe('failed')
    expect(await e.dreamSnapshots!.isRestoring(G)).toBe(true)
    expect((await noteOf(chain)).restoredAt).toBeUndefined()
  })

  it('一个范围的还原记录读不出：冻结清扫跳过这个范围的包并告警，别的范围过期的包照清', async () => {
    const WS: Scope = { kind: 'workspace', workspacePath: '/proj/other' }
    const e = world({ workspacePath: '/proj/other' })
    await seed(e)
    await e.store.create(record({ id: 'mem_w', name: '项目的', summary: '项目的摘要', content: '项目的正文。', scope: 'workspace', workspacePath: '/proj/other', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    const chain = await fullRun(e)
    const other = await dream(e, 'run_w', async run => apply(e, run, [editOp(await must(e, 'mem_w', WS), 'o-w', { summary: '梦境改的' })]), WS)
    await writeFile(join(restoreDir(G), 'restore.json'), '{坏的')
    e.clock.now += RETENTION_MS + 1
    await e.dreamSnapshots!.sweep(e.clock.now)
    expect(await readdir(restoreDir(G))).toContain(`${chain}.tgz`)
    expect(await readdir(restoreDir(WS))).not.toContain(`${other}.tgz`)
  })
})

describe('没写 id 的手建记忆', () => {
  const WS: Scope = { kind: 'workspace', workspacePath: '/proj/hand' }
  for (const option of ['default', 'full'] as const) {
    it(`拍包时还没补上 id、梦境改过它：还原后回到运行前，确认框把它算进写回的条数（${option}）`, async () => {
      const e = world({ workspacePath: '/proj/hand' })
      await seed(e, WS)
      const file = join((await e.store.scopeDirs(WS))[0]!, '手建.md')
      await writeFile(file, '---\nname: 手建\ntype: preference\nsummary: 手建的摘要\n---\n\n手建的正文。\n')
      // 没写时间的手建文件按修改时刻算创建时间：在拍包之前
      const made = new Date(e.clock.now - 1000)
      await utimes(file, made, made)
      const id = deriveFileId(relative(root, file))
      const before = await must(e, id, WS)
      const chain = await dream(e, 'run_1', async run => {
        await apply(e, run, [editOp(await must(e, id, WS), 'o-h', { summary: '梦境改的摘要' })])
      }, WS)
      expect((await must(e, id, WS)).summary).toBe('梦境改的摘要')
      const r = ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain, ...(option === 'full' ? { option } : {}) }))
      expect(r.dreamsRestore).toMatchObject({ restored: 1, skipped: 0 })
      const after = await must(e, id, WS)
      expect([after.summary, after.content, after.status]).toEqual([before.summary, before.content, 'active'])
    })
  }
})

describe('梦境单独软删、处理矛盾并成版本', () => {
  it('单独软删的一条和并成版本的那条：默认还原后都回到在用，回到原主题原位置', async () => {
    const e = world()
    await seed(e)
    const before = await stateOf(e, IDS)
    const chain = await dream(e, 'run_1', async run => {
      const b = await must(e, 'mem_b')
      await apply(e, run, [{ id: 'o-f', kind: 'forget', memoryId: 'mem_b', scopeKey: 'global', basis: [basisOf(b)] }])
      const c = await must(e, 'mem_c')
      const d = await must(e, 'mem_d')
      await apply(e, run, [{ group: 'h', id: 'o-v', kind: 'forget', memoryId: 'mem_d', scopeKey: 'global', basis: [basisOf(d), basisOf(c)], into: { memoryId: 'mem_c', scopeKey: 'global', as: 'version' } }])
    })
    const mid = await stateOf(e, IDS)
    expect([mid.records.mem_b?.status, mid.records.mem_d?.status]).toEqual(['deleted', 'deleted'])
    expect(ok(await restore(e, chain)).dreamsRestore).toMatchObject({ restored: 2, skipped: 0 })
    expect(await stateOf(e, IDS)).toEqual(before)
  })

  it('项目范围完整还原：单独软删的、并成版本的、留下版本的那条都回到运行前（含历史版本），回到原主题原位置', async () => {
    const WS: Scope = { kind: 'workspace', workspacePath: '/proj/v' }
    const e = world({ workspacePath: '/proj/v' })
    await seed(e, WS)
    const before = await stateOf(e, IDS, WS)
    const key = scopeKey(WS)
    const chain = await dream(e, 'run_1', async run => {
      const b = await must(e, 'mem_b', WS)
      await apply(e, run, [{ id: 'o-f', kind: 'forget', memoryId: 'mem_b', scopeKey: key, basis: [basisOf(b)] }])
      const c = await must(e, 'mem_c', WS)
      const d = await must(e, 'mem_d', WS)
      await apply(e, run, [{ group: 'h', id: 'o-v', kind: 'forget', memoryId: 'mem_d', scopeKey: key, basis: [basisOf(d), basisOf(c)], into: { memoryId: 'mem_c', scopeKey: key, as: 'version' } }])
    }, WS)
    const mid = await stateOf(e, IDS, WS)
    expect([mid.records.mem_b?.status, mid.records.mem_d?.status]).toEqual(['deleted', 'deleted'])
    expect(ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain, option: 'full' })).dreamsRestore).toMatchObject({ skipped: 0, created: 0 })
    expect(await stateOf(e, IDS, WS)).toEqual(before)
  })
})

describe('还原命令和视图、认领', () => {
  /** 记下视图重写的请求次数（request 和 rewriteAll）。 */
  const counting = () => {
    const count = { value: 0 }
    const wrapViews = (writer: ViewWriter) => ({
      request: (...a: Parameters<ViewWriter['request']>) => { count.value++; return writer.request(...a) },
      rewriteAll: () => { count.value++; return writer.rewriteAll() },
      collectViews: () => writer.collectViews(),
      requestCheckups: () => writer.requestCheckups(),
    })
    return { count, wrapViews }
  }

  it('预览只读：成功、失败都不重写视图；还原做成重写一次', async () => {
    const { count, wrapViews } = counting()
    const e = world({ wrapViews })
    await seed(e)
    const chain = await fullRun(e)
    count.value = 0
    ok(await preview(e, chain))
    await writeFile(join(root, GLOBAL_DIR, '坏文件.md'), '---\nid: [坏的\n---\n正文')
    expect(err(await preview(e, chain)).code).toBe('failed')
    expect(count.value).toBe(0)
    await rm(join(root, GLOBAL_DIR, '坏文件.md'))
    ok(await restore(e, chain))
    expect(count.value).toBeGreaterThan(0)
  })

  it('还原、继续还原、回到还原前中途回 failed：都重写视图', async () => {
    const { count, wrapViews } = counting()
    const isBroken = { value: false }
    const e = world({
      wrapViews,
      wrapPending: t => new Proxy(t, {
        get: (target, key, receiver) => (key === 'listChecked' && isBroken.value
          ? async () => ({ ...(await target.listChecked!()), isComplete: false })
          : Reflect.get(target, key, receiver)),
      }),
    })
    await seed(e)
    const chain = await fullRun(e)
    // 还原：运行前包读不出，拍完还原前包、写好记录之后停下
    await expect(breakingSnapshots(e, 'update', 1).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    // 继续还原：账本读不全，停下
    isBroken.value = true
    count.value = 0
    expect(err(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' })).code).toBe('failed')
    expect(count.value).toBe(1)
    isBroken.value = false
    // 回到还原前：还原前包不见了，停下
    const pack = join(restoreDir(G), 'restore.tgz')
    const saved = await readFile(pack)
    await rm(pack)
    count.value = 0
    expect(err(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'rollback' })).code).toBe('failed')
    expect(count.value).toBe(1)
    await writeFile(pack, saved)
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'rollback' }))
    // 还原命令本身中途停下：写回时那一串的包被换成了读不出记忆的
    await writeFile(join(restoreDir(G), `${chain}.tgz`), 'not a pack')
    count.value = 0
    expect(err(await restore(e, chain)).code).toBe('failed')
    expect(count.value).toBe(1)
  })

  it('还原、撤回、继续还原、回到还原前占着范围时，体检视图写占用者是还原；做完收起', async () => {
    const seen: unknown[] = []
    const e: Env = world({
      wrapViews: writer => ({
        request: (...a: Parameters<ViewWriter['request']>) => writer.request(...a),
        rewriteAll: () => writer.rewriteAll(),
        collectViews: () => writer.collectViews(),
        // 认领到、放掉之后各重写一次体检视图
        requestCheckups: async () => {
          await writer.requestCheckups()
          const { isInProgress, claimedBy } = (await e.readCheckupView()).scopes[0]!
          seen.push([isInProgress, claimedBy])
        },
      }),
    })
    const seenDuring = async (command: () => Promise<unknown>) => { seen.length = 0; await command(); return [...seen] }
    const heldThenFreed = [[true, 'restore'], [false, undefined]]
    const interrupted = () => expect(breakingSnapshots(e, 'update', 2).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    await seed(e)
    const chain = await fullRun(e)
    expect(await seenDuring(async () => { ok(await restore(e, chain)) })).toEqual(heldThenFreed)
    expect(await seenDuring(async () => { ok(await undoRestore(e)) })).toEqual(heldThenFreed)
    await interrupted()
    expect(await seenDuring(async () => { ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'rollback' })) })).toEqual(heldThenFreed)
    await interrupted()
    expect(await seenDuring(async () => { ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' })) })).toEqual(heldThenFreed)
  })

  it('还原途中认领被别的进程接手：命令回 failed，下一笔写之前停下，还原记录停在进行中', async () => {
    const beats: Array<() => void> = []
    const heartbeat = (callback: () => void) => { beats.push(callback); return () => {} }
    const infos: string[] = []
    let open!: () => void
    const gate = new Promise<void>(resolve => { open = resolve })
    let paused!: () => void
    const isPaused = new Promise<void>(resolve => { paused = resolve })
    const isRecordWritten = async () => (await readFile(join(restoreDir(G), 'restore.json'), 'utf8').catch(() => '')).includes('"running"')
    let isGated = false
    const e = world({
      heartbeat, log: { info: (m: string) => { infos.push(m) }, warn() {}, error() {} },
      // 还原记录写好之后第一次读账本（开始按清单写之前）停在这里
      wrapPending: t => new Proxy(t, {
        get: (target, key, receiver) => (key === 'listChecked'
          ? async () => {
            if (!isGated && await isRecordWritten()) { isGated = true; paused(); await gate }
            return target.listChecked!()
          }
          : Reflect.get(target, key, receiver)),
      }),
    })
    await seed(e)
    const chain = await fullRun(e)
    const mid = await stateOf(e, [...IDS, 'mem_new'])
    const running = restore(e, chain)
    await isPaused
    // 别的进程把认领当残留清掉、接手了；心跳刷新时发现
    const claimFile = join(root, STATE_DIR, 'checkups', `${createHash('sha1').update(checkupKey(G)).digest('hex')}.claim`)
    await rm(claimFile)
    const taker = await new SidecarStore({ root, schemas: sidecarSchemas, now: () => e.clock.now }).checkups.claimRefreshable(checkupKey(G))
    expect(taker).toBeDefined()
    beats.at(-1)!()
    await vi.waitFor(() => { expect(infos.some(m => m.includes('被别的进程接手'))).toBe(true) })
    open()
    expect(err(await running).code).toBe('failed')
    expect(await e.dreamSnapshots!.isRestoring(G)).toBe(true)
    expect(await stateOf(e, [...IDS, 'mem_new'])).toEqual(mid)
    await taker!.release()
  })
})

const undoRestore = (e: Env, scope: Scope = G) => e.run({ cmd: 'undo-dreams-restore', scope })
const undoPreview = (e: Env, scope: Scope = G) => e.run({ cmd: 'undo-dreams-restore', scope, preview: true })

describe('撤回这次还原', () => {
  it('默认还原后撤回：清单里的记忆回到还原前；还原之后新存的、改过的清单外记忆不动；已还原清掉，还原记录和还原前包删掉，稿又能采纳', async () => {
    const e = world()
    await seed(e)
    const draft = { type: 'user', name: '新稿', summary: '新稿的摘要', content: '新稿的正文。', tags: [], evidence: [], range: [1, 2] as [number, number], adopt: { kind: 'create' as const } }
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await apply(e, run, mergePlan({ group: 'g1', keeper: await must(e, 'mem_c'), merged: [await must(e, 'mem_d')], fused: { content: '丙丁合并稿。' } }))
      await apply(e, run, [createOp(await must(e, 'mem_b'), 'o-new', 'mem_new', '新建')])
      await assign(e, run, ['mem_e'], '杂项')
      await e.decisions.appendReviewReport(run, {
        sessions: [{ sessionId: 's1', state: 'reviewed', throughSeq: 3, at: e.clock.now }],
        items: [{ id: 'r1', sessionId: 's1', kind: 'inferred', action: 'handed', draft, draftState: 'open', excerpts: [] }],
      })
    })
    const mid = await stateOf(e, [...IDS, 'mem_new'])
    ok(await restore(e, chain))
    expect((await reportOf(e)).restoreUndos).toEqual([{ scope: G, chain, restoredAt: e.clock.now }])
    e.clock.now += 10
    // 还原之后：新存一条、手改一条清单外的
    await e.store.create(record({ id: 'mem_later', name: '之后', createdAt: e.clock.now, updatedAt: e.clock.now }))
    await e.store.update({ id: 'mem_b' }, r => ({ ...r, content: '还原之后手改的乙。', updatedAt: e.clock.now }), G)
    const outside = await stateOf(e, ['mem_later', 'mem_b'])
    expect(ok(await undoPreview(e)).dreamsRestoreUndo).toEqual({ restored: 4, changedAfter: 0 })
    expect(ok(await undoRestore(e)).dreamsRestoreUndo).toEqual({ restored: 4, changedAfter: 0 })
    // 记录、历史版本、所在主题和主题内顺序都回到还原前（戊回到梦境归进的「杂项」）；清单外手改的乙留着手改的样子
    expect(await stateOf(e, [...IDS, 'mem_new'])).toEqual({ ...mid, records: { ...mid.records, mem_b: outside.records.mem_b } })
    // 清单外的两条：记录、历史版本、主题都不变
    expect(await stateOf(e, ['mem_later', 'mem_b'])).toEqual(outside)
    expect((await noteOf(chain)).restoredAt).toBeUndefined()
    expect(await readdir(restoreDir(G))).not.toContain('restore.json')
    expect(await readdir(restoreDir(G))).not.toContain('restore.tgz')
    const report = await reportOf(e)
    expect(report.restoreUndos).toBeUndefined()
    expect(report.runs.find(r => r.entryId === 'run_1')!.review!.items.find(i => i.id === 'r1')).toMatchObject({ isAdoptable: true })
    expect(err(await undoRestore(e)).code).toBe('stale')
  })

  it('确认框报还原之后又改过的条数：清单里那条也回到还原前（锁留着）', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })]))
    ok(await restore(e, chain))
    e.clock.now += 10
    await e.store.update({ id: 'mem_a' }, r => ({ ...r, content: '还原之后手改的甲。', locked: true, updatedAt: e.clock.now }), G)
    expect(ok(await undoPreview(e)).dreamsRestoreUndo).toEqual({ restored: 1, changedAfter: 1 })
    ok(await undoRestore(e))
    const a = await must(e, 'mem_a')
    expect([a.summary, a.content, a.locked]).toEqual(['梦境改的摘要', '甲的正文。', true])
  })

  it('确认框的「又改过」只算撤回会改回的：只上了锁、只调了注入档位的不算，改了内容、被删掉的、只改了置信度的算', async () => {
    const e = world()
    await seed(e)
    const ids = ['mem_a', 'mem_b', 'mem_c', 'mem_d', 'mem_e']
    const chain = await dream(e, 'run_1', async run => apply(e, run, await Promise.all(ids.map(async id => editOp(await must(e, id), `o-${id}`, { summary: `梦境改的${id}` })))))
    ok(await restore(e, chain))
    e.clock.now += 10
    await e.store.update({ id: 'mem_a' }, r => ({ ...r, locked: true, lockedUntil: e.clock.now + 1000, updatedAt: e.clock.now }), G)
    await e.store.update({ id: 'mem_b' }, r => ({ ...r, recall: 'always', updatedAt: e.clock.now }), G)
    expect(ok(await undoPreview(e)).dreamsRestoreUndo).toEqual({ restored: 5, changedAfter: 0 })
    await e.store.update({ id: 'mem_c' }, r => ({ ...r, content: '还原之后手改的丙。', updatedAt: e.clock.now }), G)
    await e.store.softDelete(await must(e, 'mem_e'), { at: G, now: e.clock.now })
    // 置信度不在可编辑的内容字段里，撤回也会把它换回还原前
    await e.store.update({ id: 'mem_d' }, r => ({ ...r, confidence: 0.5, updatedAt: e.clock.now }), G)
    expect(ok(await undoPreview(e)).dreamsRestoreUndo).toEqual({ restored: 5, changedAfter: 3 })
  })

  it('还原之后这个范围的梦境又开始过新的一串：报告标出撤回不可用，命令回 stale，什么都不动', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    ok(await restore(e, chain))
    const after = await stateOf(e, [...IDS, 'mem_new'])
    e.clock.now += 10
    await e.dreams!.begin(G, 'run_next', e.clock.now)
    await e.dreams!.complete(G, { runId: 'run_next', startedAt: e.clock.now, endedAt: e.clock.now + 1 }, {}, { runId: 'run_next', kind: 'completed', by: 'auto', endedAt: e.clock.now + 1, steps: [], usageTokens: 0 })
    expect((await reportOf(e)).restoreUndos).toEqual([{ scope: G, chain, restoredAt: e.clock.now - 10, isSuperseded: true }])
    expect(err(await undoPreview(e)).code).toBe('stale')
    expect(err(await undoRestore(e)).code).toBe('stale')
    expect(await stateOf(e, [...IDS, 'mem_new'])).toEqual(after)
  })

  it('批次条目到期清掉后撤回入口还在，撤回照常做；开关关着也照常可用，撤回清掉说明文件里的意见原文', async () => {
    const switchOn = { value: true }
    const e = world({ dreamSnapshots: { isEnabled: () => switchOn.value } })
    await seed(e)
    const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })]))
    ok(await restore(e, chain))
    // 还原时写下的意见原文（写的那一步不在这里）记在所选那一串的说明上
    const path = join(restoreDir(G), `${chain}.json`)
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), restoreNote: '合并得太多' }))
    await e.decisions.remove('run_1')
    switchOn.value = false
    expect((await reportOf(e)).restoreUndos).toEqual([{ scope: G, chain, restoredAt: e.clock.now }])
    ok(await undoRestore(e))
    expect((await must(e, 'mem_a')).summary).toBe('梦境改的摘要')
    const note = await noteOf(chain)
    expect([note.restoredAt, note.restoreNote]).toEqual([undefined, undefined])
  })

  it('还原前包过了保留期：没有撤回入口，命令回 stale；冻结清扫删掉还原前包和还原记录', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    ok(await restore(e, chain))
    e.clock.now += RETENTION_MS + 1
    expect((await reportOf(e)).restoreUndos).toBeUndefined()
    expect(err(await undoRestore(e)).code).toBe('stale')
    await e.dreamSnapshots!.sweep(e.clock.now)
    expect(await readdir(restoreDir(G))).not.toContain('restore.json')
    expect(await readdir(restoreDir(G))).not.toContain('restore.tgz')
  })

  it('第二次还原替换还原前包：撤回回到第二次还原之前', async () => {
    const e = world()
    await seed(e)
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    ok(await restore(e, first))
    e.clock.now += 10
    const second = await dream(e, 'run_2', async run => apply(e, run, [editOp(await must(e, 'mem_b'), 'o-b', { summary: '第二串改的' })]))
    const mid = await stateOf(e, IDS)
    ok(await restore(e, second))
    ok(await undoRestore(e))
    expect(await stateOf(e, IDS)).toEqual(mid)
    expect((await noteOf(first)).restoredAt).toBe(e.clock.now - 10)
    expect((await noteOf(second)).restoredAt).toBeUndefined()
  })

  it('两个标签页：甲页打开撤回确认框之后乙页又还原了一串，甲页确认时带着它看到的那次还原的时刻，回 stale、什么都不动；带乙页那次的照常撤回', async () => {
    const e = world()
    await seed(e)
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    e.clock.now += 10
    const second = await dream(e, 'run_2', async run => apply(e, run, [editOp(await must(e, 'mem_b'), 'o-b', { summary: '第二串改的' })]))
    ok(await restore(e, second))
    // 甲页：报告里的撤回入口和确认框的条数
    const seen = (await reportOf(e)).restoreUndos![0]!.restoredAt
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: G, preview: true }))
    // 乙页：还原更早的一串，替换了还原记录
    e.clock.now += 10
    ok(await restore(e, first))
    const mid = await stateOf(e, IDS)
    const latest = (await reportOf(e)).restoreUndos![0]!.restoredAt
    expect(latest).not.toBe(seen)
    expect(err(await e.run({ cmd: 'undo-dreams-restore', scope: G, restoredAt: seen })).code).toBe('stale')
    expect(await stateOf(e, IDS)).toEqual(mid)
    expect((await noteOf(first)).restoredAt).toBe(latest)
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: G, restoredAt: latest }))
    expect((await noteOf(first)).restoredAt).toBeUndefined()
  })

  const sentCases = { other: '带着另一次还原的时刻：回 stale、不接着撤', same: '带着这一次的：接着做完', none: '不带（「继续撤回」）：接着做完' } as const
  for (const [sent, title] of Object.entries(sentCases) as Array<[keyof typeof sentCases, string]>) it(`撤回中途停下、记录停在撤回中，再发撤回${title}`, async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const mid = await stateOf(e, [...IDS, 'mem_new'])
    ok(await restore(e, chain))
    const restoredAt = (await reportOf(e)).restoreUndos![0]!.restoredAt
    e.clock.now += 10
    const dreams = (await e.dreams!.read()).records.get(scopeKey(G))
    await expect(breakingSnapshots(e, 'update', 1, true).undoRestore(G, dreams)).rejects.toThrow('还原中断')
    const halfway = await stateOf(e, [...IDS, 'mem_new'])
    const command = { cmd: 'undo-dreams-restore' as const, scope: G, ...(sent === 'none' ? {} : { restoredAt: sent === 'same' ? restoredAt : restoredAt - 1 }) }
    if (sent === 'other') {
      expect(err(await e.run(command)).code).toBe('stale')
      expect(await stateOf(e, [...IDS, 'mem_new'])).toEqual(halfway)
      expect(await e.dreamSnapshots!.isRestoring(G)).toBe(true)
    } else {
      ok(await e.run(command))
      expect(await stateOf(e, [...IDS, 'mem_new'])).toEqual(mid)
    }
  })

  it('上一次还原做完后再还原一串、拍还原前包失败：上一次的还原记录和包原样留着，撤回入口还在，撤回的结果同上一次还原之前', async () => {
    const e = world()
    await seed(e)
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    e.clock.now += 10
    const second = await dream(e, 'run_2', async run => apply(e, run, [editOp(await must(e, 'mem_b'), 'o-b', { summary: '第二串改的' })]))
    const mid = await stateOf(e, IDS)
    ok(await restore(e, second))
    const undo = (await reportOf(e)).restoreUndos
    expect(undo).toBeDefined()
    // 还原前包拍不成：范围里有一份解析不了的记忆文件（直接调还原，绕过界面先读一遍范围的拒绝）
    const broken = join(root, GLOBAL_DIR, '坏.md')
    await writeFile(broken, '没有 frontmatter')
    await expect(e.dreamSnapshots!.restore(G, first, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('读不全')
    await rm(broken)
    expect((await reportOf(e)).restoreUndos).toEqual(undo)
    ok(await undoRestore(e))
    expect(await stateOf(e, IDS)).toEqual(mid)
  })

  it('新的还原在拍完还原前包、写还原记录之前停下：上一次还原不再能撤回（不会拿这次的包去撤上一次）', async () => {
    const e = world()
    await seed(e)
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    ok(await restore(e, first))
    e.clock.now += 10
    const second = await dream(e, 'run_2', async run => apply(e, run, [editOp(await must(e, 'mem_b'), 'o-b', { summary: '第二串改的' })]))
    const breaking = new DreamSnapshots({
      dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store: e.store, decisions: e.decisions, retentionMs: () => RETENTION_MS, isEnabled: () => true, now: () => e.clock.now, log: quiet,
      atomicWrite: async (path, text) => { if (path.endsWith('restore.json')) throw new Error('还原中断'); await atomicWrite(path, text) },
    })
    await expect(breaking.restore(G, second, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    expect((await reportOf(e)).restoreUndos).toBeUndefined()
    expect(err(await undoRestore(e)).code).toBe('stale')
  })

  /** 上一次还原做完、再还原一串时认领被接手：when 是在拍还原前包期间（改名到位之前），还是拍完、写进行中的记录之前。 */
  async function takenOverWhilePacking(when: 'packing' | 'packed') {
    const e = world()
    await seed(e)
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    e.clock.now += 10
    const second = await dream(e, 'run_2', async run => apply(e, run, [editOp(await must(e, 'mem_b'), 'o-b', { summary: '第二串改的' })]))
    ok(await restore(e, second))
    const files = async () => Object.fromEntries(await Promise.all(['restore.json', 'restore.tgz'].map(async n => [n, (await readFile(join(restoreDir(G), n))).toString('base64')] as const)))
    const kept = await files()
    const controller = new AbortController()
    const store = new Proxy(e.store, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver)
        if (key !== 'packScope') return value
        return async (...args: unknown[]) => {
          if (when === 'packing') controller.abort(new Error('认领被接手'))
          const out = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
          if (when === 'packed') controller.abort(new Error('认领被接手'))
          return out
        }
      },
    })
    await expect(snapshotsOver(e, store).restore(G, first, { decisions: e.decisions, snapshots: e.snapshots }, controller.signal)).rejects.toThrow('认领被接手')
    return { e, kept, files }
  }

  it('再还原一串时认领在拍还原前包期间被接手：不换包、不删上一次的还原记录，两样原样留着，撤回入口还在', async () => {
    const { e, kept, files } = await takenOverWhilePacking('packing')
    expect(await files()).toEqual(kept)
    expect((await reportOf(e)).restoreUndos).toBeDefined()
  })

  it('再还原一串时认领在拍完还原前包、写进行中的记录之前被接手：不写进行中的记录（不留做到一半的还原）', async () => {
    const { e } = await takenOverWhilePacking('packed')
    expect(await e.dreamSnapshots!.isRestoring(G)).toBe(false)
    expect(await readdir(restoreDir(G))).not.toContain('restore.json')
  })
})

describe('撤回中断、撤回的保留规则和其他收尾', () => {
  it('撤回写回第一条后中断：报告给「上次撤回没做完」，梦境不运行、不能再还原；「继续撤回」做完，结果同一次撤完的', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const mid = await stateOf(e, [...IDS, 'mem_new'])
    ok(await restore(e, chain))
    e.clock.now += 10
    const dreams = (await e.dreams!.read()).records.get(scopeKey(G))
    await expect(breakingSnapshots(e, 'update', 1, true).undoRestore(G, dreams)).rejects.toThrow('还原中断')
    const report = await reportOf(e)
    expect(report.interruptedUndos).toEqual([{ scope: G, startedAt: e.clock.now }])
    expect([report.interruptedRestores, report.restoreUndos]).toEqual([undefined, undefined])
    expect(await e.dreamSnapshots!.isRestoring(G)).toBe(true)
    expect(err(await restore(e, chain)).code).toBe('busy')
    expect(err(await undoPreview(e)).code).toBe('busy')
    ok(await undoRestore(e))
    expect(await stateOf(e, [...IDS, 'mem_new'])).toEqual(mid)
    expect((await reportOf(e)).interruptedUndos).toBeUndefined()
    expect(await e.dreamSnapshots!.isRestoring(G)).toBe(false)
    expect(await readdir(restoreDir(G))).not.toContain('restore.json')
    expect((await noteOf(chain)).restoredAt).toBeUndefined()
  })

  it('还原、回到还原前、撤回在做（范围被认领）：报告写正在做哪一样，不给中断块；认领放掉后才给中断块', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const whileClaimed = async () => {
      const claimed = await e.checkups.claim([G])
      if ('busy' in claimed) throw new Error('应当认领得到')
      const report = await reportOf(e)
      await Promise.all(claimed.claims.map(c => c.release()))
      return [report.runningRestores, report.interruptedRestores, report.interruptedUndos]
    }
    await expect(breakingSnapshots(e, 'update', 2).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    expect(await whileClaimed()).toEqual([[{ scope: G, doing: 'restore' }], undefined, undefined])
    expect((await reportOf(e)).interruptedRestores).toEqual([{ scope: G, startedAt: e.clock.now }])
    // 回到还原前做到一半：认领着时写正在回到还原前；之后选「继续还原」又做到一半，写正在还原
    await expect(breakingSnapshots(e, 'update', 1).rollbackRestore(G)).rejects.toThrow('还原中断')
    expect(await whileClaimed()).toEqual([[{ scope: G, doing: 'rollback' }], undefined, undefined])
    await expect(breakingSnapshots(e, 'update', 1).continueRestore(G, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    expect(await whileClaimed()).toEqual([[{ scope: G, doing: 'restore' }], undefined, undefined])
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' }))
    const dreams = (await e.dreams!.read()).records.get(scopeKey(G))
    await expect(breakingSnapshots(e, 'update', 1, true).undoRestore(G, dreams)).rejects.toThrow('还原中断')
    expect(await whileClaimed()).toEqual([[{ scope: G, doing: 'undo' }], undefined, undefined])
    const report = await reportOf(e)
    expect([report.runningRestores, report.interruptedUndos]).toEqual([undefined, [{ scope: G, startedAt: e.clock.now }]])
  })

  it('「继续撤回」做完报的条数同开始撤回时确认框给的：已经撤回去的几条不算成之后又改过', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    ok(await restore(e, chain))
    e.clock.now += 10
    await e.store.update({ id: 'mem_a' }, r => ({ ...r, content: '还原之后手改的甲。', updatedAt: e.clock.now }), G)
    const asked = ok(await undoPreview(e)).dreamsRestoreUndo!
    expect(asked.changedAfter).toBe(1)
    const dreams = (await e.dreams!.read()).records.get(scopeKey(G))
    await expect(breakingSnapshots(e, 'update', 2, true).undoRestore(G, dreams)).rejects.toThrow('还原中断')
    expect(ok(await undoRestore(e)).dreamsRestoreUndo).toEqual(asked)
  })

  it('撤回中断后过了保留期：冻结清扫不删撤回中的还原记录和还原前包，「继续撤回」照常做完', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    // 最近删除里的那条过了保留期读不到，比的是别的几条
    const ids = ['mem_a', 'mem_b', 'mem_c', 'mem_e', 'mem_new']
    const mid = await stateOf(e, ids)
    ok(await restore(e, chain))
    const dreams = (await e.dreams!.read()).records.get(scopeKey(G))
    await expect(breakingSnapshots(e, 'update', 1, true).undoRestore(G, dreams)).rejects.toThrow('还原中断')
    e.clock.now += RETENTION_MS + 1
    await e.dreamSnapshots!.sweep(e.clock.now)
    expect(await readdir(restoreDir(G))).toEqual(expect.arrayContaining(['restore.json', 'restore.tgz']))
    ok(await undoRestore(e))
    expect(await stateOf(e, ids)).toEqual(mid)
    expect(await readdir(restoreDir(G))).not.toContain('restore.json')
  })

  it('撤回的注入档位：还原之后又改过的留现值，没人动过的回到还原前；锁留现在的', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [{ ...editOp(await must(e, 'mem_a'), 'o-a', { recall: 'never' }), kind: 'set-recall' }])
      await apply(e, run, [{ ...editOp(await must(e, 'mem_b'), 'o-b', { recall: 'never' }), kind: 'set-recall' }])
    })
    ok(await restore(e, chain))
    expect([(await must(e, 'mem_a')).recall, (await must(e, 'mem_b')).recall]).toEqual([undefined, undefined])
    e.clock.now += 10
    await e.store.update({ id: 'mem_b' }, r => ({ ...r, recall: 'always', locked: true, updatedAt: e.clock.now }), G)
    ok(await undoRestore(e))
    const [a, b] = [await must(e, 'mem_a'), await must(e, 'mem_b')]
    expect([a.recall, b.recall, b.locked]).toEqual(['never', 'always', true])
  })

  it('连带还原到的、没有说明的运行：说明里记下，按已还原显示、稿不能采纳；撤回一并清掉，稿又能采纳', async () => {
    const switchOn = { value: true }
    const e = world({ dreamSnapshots: { isEnabled: () => switchOn.value } })
    await seed(e)
    const draft = { type: 'user', name: '新稿', summary: '新稿的摘要', content: '新稿的正文。', tags: [], evidence: [], range: [1, 2] as [number, number], adopt: { kind: 'create' as const } }
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    e.clock.now += 1
    switchOn.value = false
    await e.decisions.addDreamsRun('run_2', { summary: '记忆梦境', workspace: 'global' }, e.clock.now)
    await apply(e, 'run_2', [editOp(await must(e, 'mem_b'), 'o-b', { summary: '没拍包的一串改的' })])
    await e.decisions.appendReviewReport('run_2', {
      sessions: [{ sessionId: 's1', state: 'reviewed', throughSeq: 3, at: e.clock.now }],
      items: [{ id: 'r1', sessionId: 's1', kind: 'inferred', action: 'handed', draft, draftState: 'open', excerpts: [] }],
    })
    await e.store.writeSection(() => e.decisions.finishChangeRun('run_2', { writes: [] }))
    switchOn.value = true
    const runTwo = async () => (await reportOf(e)).runs.find(r => r.entryId === 'run_2')!
    expect((await runTwo()).review!.items[0]).toMatchObject({ isAdoptable: true })
    ok(await restore(e, first))
    expect((await noteOf(first)).cascadedRunIds).toEqual(['run_2'])
    expect(await runTwo()).toMatchObject({ state: 'restored' })
    expect((await runTwo()).review!.items[0]!.isAdoptable).toBe(false)
    expect(await e.dreamSnapshots!.isRunRestored('run_2')).toBe(true)
    ok(await undoRestore(e))
    expect((await noteOf(first)).cascadedRunIds).toBeUndefined()
    expect((await runTwo()).state).not.toBe('restored')
    expect((await runTwo()).review!.items[0]).toMatchObject({ isAdoptable: true })
  })

  it('连带还原到的运行条目还在：所选那一串的包和条目都清掉了，冻结清扫也留着它的说明，那次运行仍按已还原显示；连带的条目也清掉后说明才删', async () => {
    const switchOn = { value: true }
    const e = world({ dreamSnapshots: { isEnabled: () => switchOn.value } })
    await seed(e)
    const first = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '第一串改的' })]))
    e.clock.now += 1
    switchOn.value = false
    await e.decisions.addDreamsRun('run_2', { summary: '记忆梦境', workspace: 'global' }, e.clock.now)
    await apply(e, 'run_2', [editOp(await must(e, 'mem_b'), 'o-b', { summary: '没拍包的一串改的' })])
    await e.store.writeSection(() => e.decisions.finishChangeRun('run_2', { writes: [] }))
    switchOn.value = true
    ok(await restore(e, first))
    await rm(join(restoreDir(G), `${first}.tgz`))
    await e.decisions.remove('run_1')
    await e.dreamSnapshots!.sweep(e.clock.now)
    expect((await noteOf(first)).cascadedRunIds).toEqual(['run_2'])
    expect(await e.dreamSnapshots!.isRunRestored('run_2')).toBe(true)
    await e.decisions.remove('run_2')
    await e.dreamSnapshots!.sweep(e.clock.now)
    expect(await readdir(restoreDir(G))).not.toContain(`${first}.json`)
  })

  it('没有还原记录的还原前包：修改时刻过了保留期，冻结清扫删掉；没过的留着', async () => {
    const e = world()
    await seed(e)
    await fullRun(e)
    const pack = join(restoreDir(G), 'restore.tgz')
    await writeFile(pack, 'pack')
    const at = new Date(e.clock.now)
    await utimes(pack, at, at)
    await e.dreamSnapshots!.sweep(e.clock.now + RETENTION_MS)
    expect(await readdir(restoreDir(G))).toContain('restore.tgz')
    await e.dreamSnapshots!.sweep(e.clock.now + RETENTION_MS + 1)
    expect(await readdir(restoreDir(G))).not.toContain('restore.tgz')
  })

  for (const option of ['default', 'full'] as const) {
    it(`「继续还原」时清单里的一条此刻哪里都找不到（中断后被彻底删除）：跳过，不重建，别的照常做完（${option}）`, async () => {
      const WS: Scope = { kind: 'workspace', workspacePath: '/proj/gone' }
      const e = world({ workspacePath: '/proj/gone' })
      await seed(e, WS)
      const chain = await fullRun(e, 'run_1', WS)
      const broken = breakingSnapshots(e, 'update', 1)
      await expect(broken.restore(WS, chain, { decisions: e.decisions, snapshots: e.snapshots }, undefined, option)).rejects.toThrow('还原中断')
      const items = (JSON.parse(await readFile(join(restoreDir(WS), 'restore.json'), 'utf8')) as RestoreRecord).items
      expect(items.find(i => i.memoryId === 'mem_c')?.action).toBe('pack')
      const gone = await e.store.locate('mem_c', WS)
      await rm(gone!.filePath)
      await e.store.maintain(WS)
      ok(await e.run({ cmd: 'resume-dreams-restore', scope: WS, choice: 'continue' }))
      expect(await e.store.locate('mem_c', WS)).toBeUndefined()
      expect((await must(e, 'mem_a', WS)).summary).toBe('甲的摘要')
      expect(await e.dreamSnapshots!.isRestoring(WS)).toBe(false)
    })
  }
})

describe('中断后清单里的条目被彻底删除、包里已被清掉', () => {
  const REST = ['mem_b', 'mem_d', 'mem_e', 'mem_new']
  const WS: Scope = { kind: 'workspace', workspacePath: '/proj/purged' }
  /**
   * 中断期间：用户彻底删除清单里的丙（包随之清掉）；甲的原文和历史版本也被清出了包，但甲此刻还在
   * （同 id 的另一份被彻底删除时清掉的）。返回甲此刻的记录和历史版本。
   */
  async function deleteAndPurge(e: Env, scope: Scope) {
    await e.store.softDelete({ id: 'mem_c' }, { at: scope })
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_c', layer: scope }))
    await e.dreamSnapshots!.purge(scope, new Set(['mem_a']))
    const { records, history } = await stateOf(e, ['mem_a'], scope)
    return { records, history }
  }
  /** 跳过的两条：丙不重建，甲的记录和历史版本都是 deleteAndPurge 之后的样子。 */
  async function expectSkipped(e: Env, scope: Scope, kept: Awaited<ReturnType<typeof deleteAndPurge>>) {
    expect(await e.dreamSnapshots!.isRestoring(scope)).toBe(false)
    expect(await e.store.locate('mem_c', scope)).toBeUndefined()
    const { records, history } = await stateOf(e, ['mem_a'], scope)
    expect({ records, history }).toEqual(kept)
  }

  it('「继续还原」：两条都跳过，不报错；别的回到运行前', async () => {
    const e = world()
    await seed(e)
    const before = await stateOf(e, REST)
    const chain = await fullRun(e)
    // 梦境改甲留下的一版（写入清单里是它的操作 id）：甲跳过，这一版也留着
    const op = (await e.decisions.listSettled()).find(d => d.id === 'run_1')!.changes![0]!.op
    await e.store.history.write({ dir: join(root, GLOBAL_DIR), loc: { scope: 'global' } }, versionOf(await must(e, 'mem_a'), '20260102T000000000Z', op))
    await expect(breakingSnapshots(e, 'update', 1).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    const kept = await deleteAndPurge(e, G)
    expect(kept.history.mem_a).toEqual(['20260102T000000000Z'])
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' }))
    await expectSkipped(e, G, kept)
    expect((await stateOf(e, REST)).records).toEqual({ ...before.records, mem_new: expect.objectContaining({ status: 'deleted' }) })
  })

  it('完整还原中断后「回到还原前」：两条都跳过，甲的历史版本也不动，不报错；别的回到还原前', async () => {
    const e = world({ workspacePath: '/proj/purged' })
    await seed(e, WS)
    const layer = { dir: (await e.store.scopeDirs(WS))[0]!, loc: { scope: 'workspace' as const, workspacePath: '/proj/purged' } }
    await e.store.history.write(layer, versionOf(await must(e, 'mem_a', WS), '20260101T000000000Z', 'op_old'))
    const chain = await fullRun(e, 'run_1', WS)
    const mid = await stateOf(e, REST, WS)
    await expect(breakingSnapshots(e, 'update', 2).restore(WS, chain, { decisions: e.decisions, snapshots: e.snapshots }, undefined, 'full')).rejects.toThrow('还原中断')
    const kept = await deleteAndPurge(e, WS)
    expect(kept.history.mem_a!.length).toBeGreaterThan(0)
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: WS, choice: 'rollback' }))
    await expectSkipped(e, WS, kept)
    expect((await stateOf(e, REST, WS)).records).toEqual(mid.records)
  })

  it('「继续撤回」：两条都跳过，不报错；别的回到还原前', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const mid = await stateOf(e, REST)
    ok(await restore(e, chain))
    e.clock.now += 10
    const dreams = (await e.dreams!.read()).records.get(scopeKey(G))
    await expect(breakingSnapshots(e, 'update', 1, true).undoRestore(G, dreams)).rejects.toThrow('还原中断')
    const kept = await deleteAndPurge(e, G)
    ok(await undoRestore(e))
    await expectSkipped(e, G, kept)
    expect((await stateOf(e, REST)).records).toEqual(mid.records)
  })
})

describe('有做到一半的还原或撤回时体检、整理主题不运行', () => {
  /** 记下调用次数的模型：体检回没有发现，整理回没有操作。 */
  function counting() {
    const calls = { value: 0 }
    const llm: SemanticLlm = { model: 'stub', complete: async () => { calls.value++; return JSON.stringify({ findings: [], operations: [] }) } }
    return { llm, calls }
  }
  /** 一次做到一半的还原（第一条写之前停下）或撤回（写回第一条之后停下）。 */
  async function unfinished(e: Env, kind: 'restore' | 'undo') {
    await seed(e)
    const chain = await fullRun(e)
    if (kind === 'restore') {
      await expect(breakingSnapshots(e, 'update', 1).restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
      return
    }
    ok(await restore(e, chain))
    e.clock.now += 10
    const dreams = (await e.dreams!.read()).records.get(scopeKey(G))
    await expect(breakingSnapshots(e, 'update', 1, true).undoRestore(G, dreams)).rejects.toThrow('还原中断')
  }
  const resume = (e: Env, kind: 'restore' | 'undo') => kind === 'restore' ? e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' }) : undoRestore(e)

  for (const kind of ['restore', 'undo'] as const) {
    const what = kind === 'restore' ? '还原' : '撤回'
    it(`立即体检：有做到一半的${what}时回正忙（带还原没做完的原因）、不调模型，认领放掉（接着能继续${what}）；处理完后照常体检`, async () => {
      const m = counting()
      const e = world({ llm: m.llm })
      await unfinished(e, kind)
      expect(err(await e.run({ cmd: 'scan', layer: G }))).toMatchObject({ code: 'busy', busyReason: 'restore-unfinished' })
      expect(m.calls.value).toBe(0)
      ok(await resume(e, kind))
      ok(await e.run({ cmd: 'scan', layer: G }))
      expect(m.calls.value).toBeGreaterThan(0)
    })

    it(`整理一次索引：有做到一半的${what}时回正忙（带还原没做完的原因）、不调模型、索引不动，认领放掉（接着能继续${what}）；处理完后照常整理`, async () => {
      const m = counting()
      const e = world({ llm: m.llm })
      await unfinished(e, kind)
      const index = await e.store.readIndex(G)
      expect(err(await e.run({ cmd: 'organize-index', scope: G }))).toMatchObject({ code: 'busy', busyReason: 'restore-unfinished' })
      expect(m.calls.value).toBe(0)
      expect(await e.store.readIndex(G)).toEqual(index)
      ok(await resume(e, kind))
      ok(await e.run({ cmd: 'organize-index', scope: G }))
      expect(m.calls.value).toBeGreaterThan(0)
    })
  }

  it('还原记录读不出：立即体检、整理一次索引都没做成，不调模型，原因里写出是哪个文件', async () => {
    const m = counting()
    const e = world({ llm: m.llm })
    await seed(e)
    const path = join(restoreDir(G), 'restore.json')
    await mkdir(restoreDir(G), { recursive: true })
    await writeFile(path, '{ 不是 JSON')
    expect(err(await e.run({ cmd: 'scan', layer: G })).detail).toBe(`还原记录读不出：${path}`)
    expect(err(await e.run({ cmd: 'organize-index', scope: G })).detail).toBe(`还原记录读不出：${path}`)
    expect(m.calls.value).toBe(0)
  })
})

describe('撤回时的主题：只改回还原之后没人动过的', () => {
  it('撤回默认还原后，主题先后回到还原前', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', run => indexOp(e, run, { kind: 'order-topics', order: ['工具', '发版'] }))
    const before = await topicsOf(e)
    ok(await restore(e, chain))
    expect((await topicsOf(e)).topics.map(t => t.name)).toEqual(['发版', '工具'])
    ok(await undoRestore(e))
    expect(await topicsOf(e)).toEqual(before)
  })

  it('全局：还原之后挪了主题、改了主题名、新建主题放进新存的记忆，撤回后这三样都在；被还原改过、之后没人动的回到还原前', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await assign(e, run, ['mem_e'], '杂项')
      await indexOp(e, run, { kind: 'rename', topic: '发版', name: '发布' })
      await indexOp(e, run, { kind: 'describe', topic: '发布', about: '梦境写的说明' })
    })
    const mid = await topicsOf(e)
    ok(await restore(e, chain))
    expect((await topicsOf(e)).topics.map(t => t.name)).toEqual(['发版', '工具'])
    e.clock.now += 10
    // 还原之后：丙挪进「发版」、「工具」改名「工具箱」、新存一条放进新建的「新主题」
    await userIndexOp(e, { kind: 'assign', memoryIds: ['mem_c'], from: '工具', to: '发版' })
    await userIndexOp(e, { kind: 'rename', topic: '工具', name: '工具箱' })
    await e.store.create(record({ id: 'mem_later', name: '之后', createdAt: e.clock.now, updatedAt: e.clock.now }))
    await e.store.maintain(G)
    await userIndexOp(e, { kind: 'assign', memoryIds: ['mem_later'], from: UNSORTED_TITLE, to: '新主题', about: '用户建的主题' })
    ok(await undoRestore(e))
    const released = mid.topics.find(t => t.name === '发布')!
    expect(await topicsOf(e)).toEqual({
      topics: [
        // 梦境的改名、说明回来了（之后没人动过）；丙留在用户挪进的这一页、用户放的位置
        { ...released, members: ['mem_c', 'mem_a', 'mem_b'] },
        { name: '工具箱', about: '工具的说明（曾用名：工具）', members: ['mem_d'] },
        { name: '新主题', about: '用户建的主题', members: ['mem_later'] },
        mid.topics.find(t => t.name === '杂项'),
      ],
      unsorted: [],
    })
    expect(released.members).toEqual(['mem_a', 'mem_b'])
  })

  it('梦境把两个主题并成一个：撤回后成员回到并成的那一页、顺序同还原前，还原拆出来的空页不留', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await indexOp(e, run, { kind: 'merge', from: ['工具'], into: '发版' })
      await indexOp(e, run, { kind: 'order-members', topic: '发版', order: ['mem_c', 'mem_a', 'mem_d', 'mem_b'] })
    })
    const mid = await topicsOf(e)
    ok(await restore(e, chain))
    expect((await topicsOf(e)).topics.map(t => t.name)).toEqual(['发版', '工具'])
    ok(await undoRestore(e))
    expect(await topicsOf(e)).toEqual(mid)
  })

  for (const [mode, title] of [['about', '用编辑器改了入口里这一页的说明'], ['note', '往这一页里加了一行备注']] as const) {
    it(`梦境把两个主题并成一个，还原拆出来之后${title}：撤回后这一页、手写的文字和它的成员都在，并成的那一页没有这些成员`, async () => {
      const e = world()
      await seed(e)
      const chain = await dream(e, 'run_1', async run => {
        await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
        await indexOp(e, run, { kind: 'merge', from: ['工具'], into: '发版' })
      })
      ok(await restore(e, chain))
      const page = readIndex((await e.store.readIndex(G))!).topics.find(t => t.name === '工具')!
      const path = join(root, GLOBAL_DIR, '_index', ...(mode === 'about' ? ['index.md'] : ['topics', page.fileName]))
      const text = '生产发布必须保留这一行'
      const raw = await readFile(path, 'utf8')
      expect(mode === 'note' || raw.includes('工具的说明')).toBe(true)
      await writeFile(path, mode === 'about' ? raw.replace('工具的说明', text) : `${raw}\n${text}\n`)
      expect(JSON.stringify(await e.store.readIndex(G))).toContain(text)
      ok(await undoRestore(e))
      expect(JSON.stringify(await e.store.readIndex(G))).toContain(text)
      const topics = await topicsOf(e)
      expect(topics.topics.find(t => t.name === '发版')?.members).toEqual(['mem_a', 'mem_b'])
      expect(topics.topics.find(t => t.name === '工具')).toMatchObject({ members: ['mem_c', 'mem_d'], ...(mode === 'about' ? { about: text } : {}) })
      // 每条记忆只在一处：没有两页都列着的；戊还在它原来的「未整理」
      expect([...topics.topics.flatMap(t => t.members), ...topics.unsorted].toSorted()).toEqual(['mem_a', 'mem_b', 'mem_c', 'mem_d', 'mem_e'])
      expect(topics.unsorted).toEqual(['mem_e'])
    })
  }

  it('梦境把三个主题并成一个，还原拆出来之后只往其中一页里加了备注：撤回后这一页连成员留着，没动的那一页照常并回', async () => {
    const e = world()
    await seed(e)
    await userIndexOp(e, { kind: 'assign', memoryIds: ['mem_e'], from: UNSORTED_TITLE, to: '杂项', about: '杂项的说明' })
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await indexOp(e, run, { kind: 'merge', from: ['工具'], into: '发版' })
      await indexOp(e, run, { kind: 'merge', from: ['杂项'], into: '发版' })
    })
    ok(await restore(e, chain))
    expect((await topicsOf(e)).topics.map(t => t.name)).toEqual(['发版', '工具', '杂项'])
    const page = readIndex((await e.store.readIndex(G))!).topics.find(t => t.name === '工具')!
    const path = join(root, GLOBAL_DIR, '_index', 'topics', page.fileName)
    await writeFile(path, `${await readFile(path, 'utf8')}\n生产发布必须保留这一行\n`)
    ok(await undoRestore(e))
    const topics = await topicsOf(e)
    expect(topics.topics.map(t => t.name)).toEqual(['发版', '工具'])
    expect(topics.topics[0]!.members).toEqual(['mem_a', 'mem_b', 'mem_e'])
    expect(topics.topics[1]!.members).toEqual(['mem_c', 'mem_d'])
    expect(topics.unsorted).toEqual([])
  })

  it('梦境把三个主题并成一个（成员接在后面、没调顺序），还原再撤回、期间没人动：成员顺序同还原前', async () => {
    const e = world()
    await seed(e)
    await userIndexOp(e, { kind: 'assign', memoryIds: ['mem_e'], from: UNSORTED_TITLE, to: '杂项', about: '杂项的说明' })
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await indexOp(e, run, { kind: 'merge', from: ['工具'], into: '发版' })
      await indexOp(e, run, { kind: 'merge', from: ['杂项'], into: '发版' })
    })
    const mid = await topicsOf(e)
    expect(mid.topics.map(t => t.members)).toEqual([['mem_a', 'mem_b', 'mem_c', 'mem_d', 'mem_e']])
    ok(await restore(e, chain))
    ok(await undoRestore(e))
    expect(await topicsOf(e)).toEqual(mid)
  })

  it('还原拆出来之后，在入口里这一页的说明下面空一行另写一段：撤回后这一段、这一页和它的成员都在', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await indexOp(e, run, { kind: 'merge', from: ['工具'], into: '发版' })
    })
    ok(await restore(e, chain))
    const path = join(root, GLOBAL_DIR, '_index', 'index.md')
    const raw = await readFile(path, 'utf8')
    const text = '入口里手写的第二段'
    const next = raw.replace('工具的说明', `工具的说明\n\n${text}`)
    expect(next).not.toBe(raw)
    await writeFile(path, next)
    // 另起的一段不算说明：说明还是原来的
    expect((await topicsOf(e)).topics.find(t => t.name === '工具')?.about).toBe('工具的说明')
    ok(await undoRestore(e))
    expect(JSON.stringify(await e.store.readIndex(G))).toContain(text)
    const topics = await topicsOf(e)
    expect(topics.topics.map(t => [t.name, t.members])).toEqual([['发版', ['mem_a', 'mem_b']], ['工具', ['mem_c', 'mem_d']]])
    expect(topics.unsorted).toEqual(['mem_e'])
  })

  it('撤回停在把成员挪回去之后、并掉空页之前：「继续撤回」把已经空了的那一页并掉，结果同一次撤完的', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await indexOp(e, run, { kind: 'merge', from: ['工具'], into: '发版' })
      await indexOp(e, run, { kind: 'order-members', topic: '发版', order: ['mem_c', 'mem_a', 'mem_d', 'mem_b'] })
    })
    const mid = await topicsOf(e)
    ok(await restore(e, chain))
    const dreams = (await e.dreams!.read()).records.get(scopeKey(G))
    await expect(stoppingBeforeIndexOp(e, 'merge').undoRestore(G, dreams)).rejects.toThrow('还原中断')
    const stopped = (await topicsOf(e)).topics
    expect(stopped.map(t => [t.name, t.members])).toEqual([['发版', ['mem_c', 'mem_d', 'mem_a', 'mem_b']], ['工具', []]])
    ok(await undoRestore(e))
    expect(await topicsOf(e)).toEqual(mid)
  })

  it('还原之后用户调过的主题内顺序和说明留着，只改回没人动过的那一页', async () => {
    const e = world()
    await seed(e)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a'), 'o-a', { summary: '梦境改的摘要' })])
      await indexOp(e, run, { kind: 'order-members', topic: '发版', order: ['mem_b', 'mem_a'] })
      await indexOp(e, run, { kind: 'describe', topic: '工具', about: '梦境写的工具说明' })
    })
    ok(await restore(e, chain))
    e.clock.now += 10
    await userIndexOp(e, { kind: 'order-members', topic: '工具', order: ['mem_d', 'mem_c'] })
    await userIndexOp(e, { kind: 'describe', topic: '工具', about: '用户写的工具说明' })
    // 用户调过一次又调回原样：此刻和还原后一样，照样改回
    await userIndexOp(e, { kind: 'order-members', topic: '发版', order: ['mem_b', 'mem_a'] })
    await userIndexOp(e, { kind: 'order-members', topic: '发版', order: ['mem_a', 'mem_b'] })
    ok(await undoRestore(e))
    expect((await topicsOf(e)).topics).toEqual([
      { name: '发版', about: '发版的说明', members: ['mem_b', 'mem_a'] },
      { name: '工具', about: '用户写的工具说明', members: ['mem_d', 'mem_c'] },
    ])
  })
})

describe('完整还原', () => {
  const WS: Scope = { kind: 'workspace', workspacePath: PROJ_FULL }
  const ws = { scope: 'workspace' as const, workspacePath: PROJ_FULL }
  const full = (e: Env, chain: string) => e.run({ cmd: 'restore-dreams-run', scope: WS, chain, option: 'full' })
  const layerOf = async (e: Env) => ({ dir: (await e.store.scopeDirs(WS))[0]!, loc: ws })
  const fullWorld = () => world({ workspacePath: PROJ_FULL })

  /** 运行前「杂项」里有戊，还原前戊在「未整理」。「留空」两次都在。 */
  async function restoredTopics() {
    const e = fullWorld()
    await seed(e, WS)
    const { dir } = await layerOf(e)
    const pages = [
      { name: '发版', members: ['mem_a', 'mem_b'] },
      { name: '工具', members: ['mem_c', 'mem_d'] },
      { name: '留空', about: '说明', members: [] },
    ]
    await writeTopicIndex(dir, [...pages, { name: '杂项', members: ['mem_e'] }])
    // 运行前每条记忆都有主题，索引里可以还没有「未整理」页。
    await rm(join(dir, INDEX_DIR, INDEX_TOPICS_DIR, UNSORTED_PAGE))
    const chain = await dream(e, 'run_1', async run => {
      await writeTopicIndex(dir, pages, ['mem_e'])
      await indexOp(e, run, { kind: 'order-topics', order: ['工具', '发版', '留空'] }, WS)
    }, WS)
    const before = await topicsOf(e, WS)
    ok(await full(e, chain))
    expect((await topicsOf(e, WS)).topics.map(t => t.name)).toEqual(['发版', '工具', '留空', '杂项'])
    return { e, before, dir }
  }

  it('撤回完整还原后成员归回「未整理」、重建页消失、主题先后复原，原有空页保留', async () => {
    const { e, before } = await restoredTopics()
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: WS }))
    expect(await topicsOf(e, WS)).toEqual(before)
  })

  it('重建页删除失败时停在撤回中，继续撤回能删掉已经空了的页', async () => {
    const { e, before, dir } = await restoredTopics()
    const dreams = (await e.dreams!.read()).records.get(scopeKey(WS))
    failure.page = join(dir, INDEX_DIR, INDEX_TOPICS_DIR, 't3.md')
    try {
      await expect(e.dreamSnapshots!.undoRestore(WS, dreams)).rejects.toThrow('删页失败')
    } finally {
      failure.page = ''
    }
    expect(JSON.parse(await readFile(join(restoreDir(WS), 'restore.json'), 'utf8')).state).toBe('undoing')
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: WS }))
    expect(await topicsOf(e, WS)).toEqual(before)
  })

  it('不带目录名前缀的旧格式包：预览、还原都报格式对不上，什么都不写', async () => {
    const e = fullWorld()
    await seed(e, WS)
    const chain = await fullRun(e, 'run_1', WS)
    const mid = await stateOf(e, [...IDS, 'mem_new'], WS)
    await packDirs([(await layerOf(e)).dir], join(restoreDir(WS), `${chain}.tgz`), { isPrefixed: false })
    for (const preview of [true, false]) {
      const r = err(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain, option: 'full', ...(preview ? { preview } : {}) }))
      expect([r.code, r.detail]).toEqual(['failed', expect.stringContaining('运行前包里认不出记忆，格式对不上')])
    }
    expect(await stateOf(e, [...IDS, 'mem_new'], WS)).toEqual(mid)
    expect(await readdir(restoreDir(WS))).not.toContain('restore.json')
  })

  it('跑一次梦境（改写、调档、合并、新建、主题整理、补回历史版本）后立刻完整还原：记录、历史版本、主题都回到运行前，梦境新建的在最近删除', async () => {
    const e = fullWorld()
    await seed(e, WS)
    const layer = await layerOf(e)
    await e.store.history.write(layer, versionOf(await must(e, 'mem_a', WS), '20260101T000000000Z', 'op_old'))
    const before = await stateOf(e, IDS, WS)
    const chain = await fullRun(e, 'run_1', WS)
    await e.store.history.write(layer, versionOf(await must(e, 'mem_b', WS), '20260103T000000000Z', 'op_recovered'))
    // 预览按选项各算一种：缺省只给默认选项的，带 full 只给完整还原的
    const keep = ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain, preview: true }))
    expect([keep.dreamsRestore !== undefined, keep.dreamsRestoreFull]).toEqual([true, undefined])
    const fullPreview = ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain, preview: true, option: 'full' }))
    expect(fullPreview.dreamsRestore).toBeUndefined()
    const counts = fullPreview.dreamsRestoreFull!
    // 甲、乙（只多了一个历史版本）、丙、丁回到运行前；梦境新建的一条移进最近删除
    expect(counts).toEqual({ restored: 4, created: 1, changedAfter: 0, skipped: 0, skippedItems: [] })
    expect(ok(await full(e, chain)).dreamsRestore).toEqual(counts)
    expect(await stateOf(e, IDS, WS)).toEqual(before)
    expect((await get(e, 'mem_new', WS))?.status).toBe('deleted')
    expect(JSON.parse(await readFile(join(restoreDir(WS), 'restore.json'), 'utf8'))).toMatchObject({ option: 'full', state: 'completed' })
  })

  it('运行后新存两条并归了类、手改一条梦境没碰过的：新存的移进最近删除，手改的回到运行前；从最近删除单独恢复新存的那条，拿到的是它最后的内容', async () => {
    const e = fullWorld()
    await seed(e, WS)
    const before = await stateOf(e, ['mem_b'], WS)
    const chain = await fullRun(e, 'run_1', WS)
    e.clock.now += 1
    for (const id of ['mem_later1', 'mem_later2']) await e.store.create(record({ id, name: id, ...ws, createdAt: e.clock.now, updatedAt: e.clock.now }))
    await e.store.applyIndexOp(WS, { kind: 'assign', memoryIds: ['mem_later1', 'mem_later2'], from: UNSORTED_TITLE, to: '发版' }, { maxTopics: 30 })
    await e.store.update({ id: 'mem_later1', workspacePath: PROJ_FULL }, r => ({ ...r, content: '新存之后又改的。' }), WS)
    await e.store.update({ id: 'mem_b', workspacePath: PROJ_FULL }, r => ({ ...r, content: '手改的乙。' }), WS)
    expect(ok(await full(e, chain)).dreamsRestore).toMatchObject({ restored: 4, created: 3, skipped: 0 })
    expect((await stateOf(e, ['mem_b'], WS)).records).toEqual(before.records)
    expect([(await get(e, 'mem_later1', WS))?.status, (await get(e, 'mem_later2', WS))?.status]).toEqual(['deleted', 'deleted'])
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_later1', layer: WS }))
    expect(await get(e, 'mem_later1', WS)).toMatchObject({ status: 'active', content: '新存之后又改的。' })
  })

  it('梦境改过、之后被用户删掉的回到在用；之后提升到全局的跳过并列出；运行后从全局移进来的不动并列出；锁留着', async () => {
    const e = fullWorld()
    for (const id of ['mem_x', 'mem_y']) await e.store.create(record({ id, name: id, ...ws, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    await e.store.create(record({ id: 'mem_g', name: '全局的', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    const xBefore = await must(e, 'mem_x', WS)
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_x', WS), 'o-x', { summary: '梦境改的' })])
      await apply(e, run, [editOp(await must(e, 'mem_y', WS), 'o-y', { summary: '梦境改的' })])
    }, WS)
    await e.store.update({ id: 'mem_x', workspacePath: PROJ_FULL }, r => ({ ...r, locked: true }), WS)
    await e.store.softDelete({ id: 'mem_x', workspacePath: PROJ_FULL }, { at: WS })
    ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_y', layer: WS }))
    ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_g', workspacePath: PROJ_FULL }))
    const moved = await get(e, 'mem_g', WS)
    const r = ok(await full(e, chain)).dreamsRestore!
    expect(r).toMatchObject({ restored: 1, created: 0, skipped: 1 })
    expect(r.skippedItems).toEqual([{ memoryId: 'mem_y', reason: 'moved' }, { memoryId: 'mem_g', reason: 'moved-in' }])
    expect(await get(e, 'mem_x', WS)).toEqual({ ...xBefore, locked: true })
    expect((await get(e, 'mem_y', G))?.summary).toBe('梦境改的')
    expect(await get(e, 'mem_g', WS)).toEqual(moved)
  })

  it('历史版本：写回了的记忆整个换成包里的（运行之后留下的拿掉，运行前就有的回来）；跳过的不动；包外多出来的主题页删掉', async () => {
    const e = fullWorld()
    await seed(e, WS)
    const layer = await layerOf(e)
    await e.store.history.write(layer, versionOf(await must(e, 'mem_a', WS), '20260101T000000000Z', 'op_old'))
    const chain = await dream(e, 'run_1', async run => {
      await apply(e, run, [editOp(await must(e, 'mem_a', WS), 'o-a', { summary: '梦境改的' })])
      await apply(e, run, [editOp(await must(e, 'mem_b', WS), 'o-b', { summary: '梦境改的乙' })])
      await assign(e, run, ['mem_e'], '杂项', WS)
    }, WS)
    // 运行之后：甲的旧版本被清掉、多了一版；乙被提升到全局（跳过）
    await e.store.history.remove(layer, 'mem_a', '20260101T000000000Z')
    await e.store.history.write(layer, versionOf(await must(e, 'mem_a', WS), '20260105T000000000Z', 'op_after'))
    ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_b', layer: WS }))
    const promoted = await stateOf(e, ['mem_b'], G)
    ok(await full(e, chain))
    expect((await stateOf(e, ['mem_a'], WS)).history).toEqual({ mem_a: ['20260101T000000000Z'] })
    expect(await stateOf(e, ['mem_b'], G)).toEqual(promoted)
    const pages = Object.keys((await e.store.readIndex(WS))!.pages)
    expect(pages.some(p => p.includes('杂项'))).toBe(false)
    expect(readIndex((await e.store.readIndex(WS))!).topics.map(t => t.name).sort()).toEqual(['发版', '工具'])
  })

  it('运行之后一条记忆的某一版被换了内容（版本 id 不变）：完整还原把它列进清单，换回包里那一版', async () => {
    const e = fullWorld()
    await seed(e, WS)
    const layer = await layerOf(e)
    const c = await must(e, 'mem_c', WS)
    await e.store.history.write(layer, versionOf(c, '20260101T000000000Z', 'op_old'))
    const before = await e.store.history.list(layer, 'mem_c')
    const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a', WS), 'o-a', { summary: '梦境改的' })]), WS)
    await e.store.history.write(layer, versionOf({ ...c, summary: '换过的那一版' }, '20260101T000000000Z', 'op_old'))
    ok(await full(e, chain))
    expect(JSON.parse(await readFile(join(restoreDir(WS), 'restore.json'), 'utf8')).items).toContainEqual(expect.objectContaining({ memoryId: 'mem_c', action: 'pack' }))
    expect(await e.store.history.list(layer, 'mem_c')).toEqual(before)
  })

  it('运行之后一条记忆的某一版文件字节变了、解析出来一样：完整还原不把它列进清单，还原和撤回的结果都对，还原之后对它的编辑撤回后还在', async () => {
    const e = fullWorld()
    await seed(e, WS)
    const layer = await layerOf(e)
    await e.store.history.write(layer, versionOf(await must(e, 'mem_c', WS), '20260101T000000000Z', 'op_old'))
    const preRun = await stateOf(e, ['mem_a', 'mem_c'], WS)
    const chain = await dream(e, 'run_1', async run => apply(e, run, [editOp(await must(e, 'mem_a', WS), 'o-a', { summary: '梦境改的' })]), WS)
    const mid = await stateOf(e, ['mem_a'], WS)
    const parsed = await e.store.history.list(layer, 'mem_c')
    // 版本文件头部加一行注释：字节不同，解析出来的版本一样
    const path = join(layer.dir, HISTORY_DIR, 'mem_c', '20260101T000000000Z.md')
    const raw = await readFile(path, 'utf8')
    await writeFile(path, raw.replace(/^---\n/, '---\n# 手动加的注释\n'))
    expect(await readFile(path, 'utf8')).not.toBe(raw)
    expect(await e.store.history.list(layer, 'mem_c')).toEqual(parsed)
    ok(await full(e, chain))
    const items = JSON.parse(await readFile(join(restoreDir(WS), 'restore.json'), 'utf8')).items as Array<{ memoryId: string }>
    expect(items.map(i => i.memoryId)).not.toContain('mem_c')
    expect(await stateOf(e, ['mem_a', 'mem_c'], WS)).toEqual(preRun)
    e.clock.now += 10
    await e.store.update({ id: 'mem_c', workspacePath: PROJ_FULL }, r => ({ ...r, content: '还原之后改的丙。', updatedAt: e.clock.now }), WS)
    const edited = await must(e, 'mem_c', WS)
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: WS }))
    expect(await stateOf(e, ['mem_a'], WS)).toEqual(mid)
    expect(await must(e, 'mem_c', WS)).toEqual(edited)
  })

  it('撤回完整还原：清单里的记忆、它们的历史版本和主题回到还原之前（运行之后留下的版本回来，完整还原写回的旧版本拿掉），还原之后新存的不动', async () => {
    const e = fullWorld()
    await seed(e, WS)
    const layer = await layerOf(e)
    await e.store.history.write(layer, versionOf(await must(e, 'mem_a', WS), '20260101T000000000Z', 'op_old'))
    const chain = await fullRun(e, 'run_1', WS)
    e.clock.now += 1
    // 运行之后：运行前就有的那一版被清掉，又留下一版
    await e.store.history.remove(layer, 'mem_a', '20260101T000000000Z')
    await e.store.history.write(layer, versionOf(await must(e, 'mem_a', WS), '20260105T000000000Z', 'op_after'))
    await e.store.create(record({ id: 'mem_later', name: '之后', ...ws, createdAt: e.clock.now, updatedAt: e.clock.now }))
    const mid = await stateOf(e, [...IDS, 'mem_new', 'mem_later'], WS)
    ok(await full(e, chain))
    expect((await stateOf(e, ['mem_a'], WS)).history).toEqual({ mem_a: ['20260101T000000000Z'] })
    e.clock.now += 1
    await e.store.create(record({ id: 'mem_after', name: '还原之后', ...ws, createdAt: e.clock.now, updatedAt: e.clock.now }))
    const after = await must(e, 'mem_after', WS)
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: WS }))
    expect(await stateOf(e, [...IDS, 'mem_new', 'mem_later'], WS)).toEqual(mid)
    expect(await must(e, 'mem_after', WS)).toEqual(after)
  })

  for (const choice of ['continue', 'rollback'] as const) {
    it(`完整还原第一条写完后中断：「${choice === 'continue' ? '继续还原' : '回到还原前'}」的结果同${choice === 'continue' ? '一次做完的' : '还原前'}`, async () => {
      const e = fullWorld()
      await seed(e, WS)
      const before = await stateOf(e, IDS, WS)
      const chain = await fullRun(e, 'run_1', WS)
      const mid = await stateOf(e, [...IDS, 'mem_new'], WS)
      await expect(breakingSnapshots(e, 'update', 2).restore(WS, chain, { decisions: e.decisions, snapshots: e.snapshots }, undefined, 'full')).rejects.toThrow('还原中断')
      ok(await e.run({ cmd: 'resume-dreams-restore', scope: WS, choice }))
      if (choice === 'continue') {
        expect(await stateOf(e, IDS, WS)).toEqual(before)
        expect((await get(e, 'mem_new', WS))?.status).toBe('deleted')
      } else {
        expect(await stateOf(e, [...IDS, 'mem_new'], WS)).toEqual(mid)
      }
    })
  }

  it('完整还原中断后运行前包中段坏了：「继续还原」报错，什么都不写（坏包里先读出的、内容被改过的那条不写进记忆）', async () => {
    const e = fullWorld()
    await seed(e, WS)
    // 正文长一些、不好压缩：翻转的比特更多落在正文里，读出来的记录照样解析得了、只是内容变了
    for (const id of IDS) {
      let text = id
      const body = Array.from({ length: 24 }, () => (text = createHash('sha256').update(text).digest('hex'))).join('')
      await e.store.update({ id }, r => ({ ...r, content: body }), WS)
    }
    const chain = await fullRun(e, 'run_1', WS)
    await expect(breakingSnapshots(e, 'update', 2).restore(WS, chain, { decisions: e.decisions, snapshots: e.snapshots }, undefined, 'full')).rejects.toThrow('还原中断')
    const mid = await stateOf(e, [...IDS, 'mem_new'], WS)
    const restoreRecord = JSON.parse(await readFile(join(restoreDir(WS), 'restore.json'), 'utf8')) as RestoreRecord
    const pending = restoreRecord.items.filter(i => i.action === 'pack').map(i => i.memoryId)
    // 中断之后包坏了：按位置顺序找第一个翻转一个比特的位置，读包时先读出一条内容被改过、还在清单里的记忆，读到后面才报错
    const packPath = join(restoreDir(WS), `${chain}.tgz`)
    const good = await readFile(packPath)
    const readAll = async () => {
      const records: MemoryRecord[] = []
      try {
        for await (const entry of packEntries(packPath, ws, undefined)) if (entry.kind === 'record') records.push(entry.record)
      } catch {
        return { records, isFailed: true }
      }
      return { records, isFailed: false }
    }
    const before = new Map((await readAll()).records.map(r => [r.id, JSON.stringify(r)]))
    let altered: MemoryRecord | undefined
    search: for (const mask of [1, 128, 255]) {
      for (let at = 10; at < good.length - 8; at++) {
        const bad = Buffer.from(good)
        bad[at] = bad[at]! ^ mask
        await writeFile(packPath, bad)
        const read = await readAll()
        altered = read.isFailed ? read.records.find(r => pending.includes(r.id) && before.has(r.id) && before.get(r.id) !== JSON.stringify(r)) : undefined
        if (altered !== undefined) break search
      }
    }
    expect(altered, '找不到合适的翻转位置：夹具失效').toBeDefined()
    expect(err(await e.run({ cmd: 'resume-dreams-restore', scope: WS, choice: 'continue' })).code).toBe('failed')
    expect(JSON.stringify(await get(e, altered!.id, WS))).not.toBe(JSON.stringify(altered))
    expect(await stateOf(e, [...IDS, 'mem_new'], WS)).toEqual(mid)
  })

  it('全局范围没有完整还原：预览不给完整还原的条数，命令回 invalid-args、什么都不动', async () => {
    const e = world()
    await seed(e)
    const chain = await fullRun(e)
    const mid = await stateOf(e, IDS)
    const p = ok(await preview(e, chain))
    expect(p.dreamsRestore).toBeDefined()
    expect(p.dreamsRestoreFull).toBeUndefined()
    expect(err(await e.run({ cmd: 'restore-dreams-run', scope: G, chain, option: 'full' })).code).toBe('invalid-args')
    expect(err(await e.run({ cmd: 'restore-dreams-run', scope: G, chain, option: 'full', preview: true })).code).toBe('invalid-args')
    expect(await stateOf(e, IDS)).toEqual(mid)
  })
})
