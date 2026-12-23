import { usableDates } from '../../src/governance/memory-timeline.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../src/store.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import { mergePlan } from '../../src/governance/changeset-plans.ts'
import { basisOf, scopeKeyOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { applyChangeset, receiptsOfEntry, revertChange, type ChangesetDeps } from '../../src/tools/changeset.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { layerOf } from '../../src/storage/history.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record } from '../helpers/record.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'

// 变更集的应用与撤销：逐个操作各占一次写入段、各记一条回执，按回执逆序还原

const T0 = 1_700_000_000_000
const ENTRY = 'pd_run'

function world() {
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
  const decisions = new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())
  const deps: ChangesetDeps = { store, snapshots, decisions }
  return { store, snapshots, decisions, deps }
}
type World = ReturnType<typeof world>

const quiet = { info() {}, warn() {}, error() {} }
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** 同 world，只是记忆落真实文件、带操作日志库：要断言「一笔都没写」（提交标记、最近改动的序号）时用。 */
async function fileWorld() {
  const root = await mkdtemp(join(tmpdir(), 'pm-changeset-root-'))
  const stateDir = await mkdtemp(join(tmpdir(), 'pm-changeset-state-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }), () => rm(stateDir, { recursive: true, force: true }))
  const journal = new OpJournal({ path: join(stateDir, 'op-journal.sqlite'), log: quiet })
  cleanups.push(() => journal.close())
  const stats = new InMemoryBatchKvTable<RecallStats>()
  const store = new MemoryStore(new FileTable({ root, stats, log: quiet, lock: createRootLock({ root, log: quiet }), journal }), quiet, stats)
  const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
  const decisions = new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())
  const deps: ChangesetDeps = { store, snapshots, decisions }
  return { store, snapshots, decisions, deps, journal }
}

async function seed(w: World, partial: Partial<MemoryRecord> = {}): Promise<MemoryRecord> {
  const rec = record({ id: 'mem_a', name: '发版流程', content: '旧正文', summary: '旧摘要', tags: ['x'], createdAt: T0, updatedAt: T0, lastConfirmedAt: T0, ...partial })
  await w.store.create(rec)
  return (await w.store.get(rec.id, { workspacePath: rec.workspacePath }))!
}
const now = async (w: World, id = 'mem_a') => (await w.store.get(id, {}))!

async function run(w: World, ops: ChangeOp[], extra: { isAllOrNothing?: boolean; isSecretChecked?: boolean } = {}) {
  await w.decisions.addChangeRun(ENTRY, { kind: 'edit', summary: '测试', workspaces: ['global'], memoryIds: [] }, 'batch-edited', T0 + 1)
  return applyChangeset(ops, { entryId: ENTRY, by: 'gui', at: T0 + 1000, isSecretChecked: extra.isSecretChecked ?? false, ...extra }, w.deps)
}

async function undoAll(w: World) {
  const results = []
  for (const receipt of [...(await receiptsOfEntry(w.decisions, ENTRY))].reverse()) results.push(await revertChange(ENTRY, receipt, { by: 'gui' }, w.deps))
  return results
}

const op = (read: MemoryRecord, id: string, extra: Partial<ChangeOp> & Pick<ChangeOp, 'kind'>): ChangeOp => ({ id, memoryId: read.id, scopeKey: scopeKeyOf(read), basis: [basisOf(read)], ...extra })
/** 召回统计、提交标记之外的内容。 */
const stable = ({ lastWriteOp: _op, recallCount: _c, lastRecalledAt: _a, ...rest }: MemoryRecord) => rest

describe('应用', () => {
  it('同一批对一条记忆连做三个操作（内容改动夹着元数据改动），再逆序整批撤销，回到原样', async () => {
    const w = world()
    const read = await seed(w)
    const r = await run(w, [
      op(read, 'o1', { kind: 'edit', patch: { content: '第二版' }, expect: { content: '旧正文' } }),
      op(read, 'o2', { kind: 'set-recall', patch: { recall: 'never' }, expect: { recall: null } }),
      op(read, 'o3', { kind: 'edit', patch: { content: '第三版', summary: '新摘要' }, expect: { content: '旧正文', summary: '旧摘要' } }),
    ])
    expect(r.outcomes.map(o => o.kind)).toEqual(['applied', 'applied', 'applied'])
    expect(await now(w)).toMatchObject({ content: '第三版', summary: '新摘要', recall: 'never' })
    expect((await receiptsOfEntry(w.decisions, ENTRY)).map(c => [c.id, c.fields])).toEqual([['o1', ['content']], ['o2', ['recall']], ['o3', ['summary', 'content']]])

    expect((await undoAll(w)).map(x => x.kind)).toEqual(['reverted', 'reverted', 'reverted'])
    expect(stable(await now(w))).toEqual(stable(read))
    expect(await receiptsOfEntry(w.decisions, ENTRY)).toEqual([])
  })

  it('元数据操作不动修改时间和最近一次内容改动；内容操作记这一次', async () => {
    const w = world()
    const read = await seed(w)
    await run(w, [op(read, 'o1', { kind: 'set-recall', patch: { recall: 'never' }, expect: { recall: null } })])
    expect(await now(w)).toMatchObject({ recall: 'never', updatedAt: T0 })
    expect((await now(w)).lastChange).toBeUndefined()
    const again = await now(w)
    await applyChangeset([op(again, 'o2', { kind: 'edit', patch: { content: '新正文' }, expect: { content: '旧正文' }, change: 'correct' })],
      { entryId: ENTRY, by: 'dreams', at: T0 + 2000, isSecretChecked: true }, w.deps)
    expect((await now(w)).lastChange).toMatchObject({ kind: 'correct', by: 'dreams' })
  })

  it.each(['gui', 'dreams'])('内容操作不写 change（%s）：按细化保存，正文照改、不写变化记录', async (by) => {
    const w = world()
    const read = await seed(w)
    await applyChangeset([op(read, 'o1', { kind: 'edit', patch: { content: '新正文' }, expect: { content: '旧正文' } })],
      { entryId: ENTRY, by, at: T0 + 1000, isSecretChecked: true }, w.deps)
    expect(await now(w)).toMatchObject({ content: '新正文', lastChange: { kind: 'refine', by } })
    expect((await now(w)).changeTrail).toBeUndefined()
  })

  it('回执算不算内容改动：改正文、改摘要算；补证、建关联、调注入档位、新建都不算', async () => {
    const w = world()
    const read = await seed(w)
    const other = await seed(w, { id: 'mem_b', name: '乙' })
    await run(w, [
      op(read, 'o1', { kind: 'edit', patch: { content: '新正文' }, expect: { content: '旧正文' } }),
      op(other, 'o2', { kind: 'edit', patch: { summary: '新摘要' }, expect: { summary: '旧摘要' } }),
      op(other, 'o3', { kind: 'corroborate' }),
      op(other, 'o4', { kind: 'link', links: { add: { related: ['mem_a'] } } }),
      op(other, 'o5', { kind: 'set-recall', patch: { recall: 'never' }, expect: { recall: null } }),
      op(other, 'o6', { kind: 'create', memoryId: 'mem_new', from: { memoryId: 'mem_b', scopeKey: 'global' }, draft: { name: '拆出的', summary: '拆出的摘要', content: '拆出的正文', tags: [] } }),
    ])
    expect((await receiptsOfEntry(w.decisions, ENTRY)).map(c => [c.id, c.isContent])).toEqual([
      ['o1', true], ['o2', true], ['o3', false], ['o4', false], ['o5', false], ['o6', false],
    ])
  })

  it('一个操作改注入档位、期间别处追加了关联，后一个建关联操作落盘后两边的关联都在', async () => {
    const w = world()
    const read = await seed(w)
    await seed(w, { id: 'mem_b', name: '乙' })
    await seed(w, { id: 'mem_c', name: '丙' })
    await run(w, [op(read, 'o1', { kind: 'set-recall', patch: { recall: 'never' }, expect: { recall: null } })])
    // 别处（另一个会话）这时追加了一条关联
    await w.store.update(read, cur => ({ ...cur, related: [...(cur.related ?? []), 'mem_b'] }))
    const r = await applyChangeset([op(read, 'o2', { kind: 'link', links: { add: { related: ['mem_c'] } } })], { entryId: ENTRY, by: 'gui', at: T0 + 2000, isSecretChecked: false }, w.deps)
    expect(r.outcomes[0]).toMatchObject({ kind: 'applied' })
    expect(await now(w)).toMatchObject({ related: ['mem_b', 'mem_c'], recall: 'never' })
    // 撤掉建关联的那一个：只去掉它加的
    const link = (await receiptsOfEntry(w.decisions, ENTRY)).find(c => c.id === 'o2')!
    expect(link.links).toEqual({ added: { related: ['mem_c'], premises: [] }, removed: { related: [], premises: [] } })
    expect((await revertChange(ENTRY, link, { by: 'gui' }, w.deps)).kind).toBe('reverted')
    expect((await now(w)).related).toEqual(['mem_b'])
  })

  it('按旧正文做的决定，期间正文被纠正了：这个操作跳过，后面的照做', async () => {
    const w = world()
    const read = await seed(w)
    const other = await seed(w, { id: 'mem_b', name: '乙' })
    await w.store.update(read, cur => ({ ...cur, content: '纠正后的正文' }))
    const r = await run(w, [
      op(read, 'o1', { kind: 'set-recall', patch: { recall: 'never' }, expect: { recall: null } }),
      op(other, 'o2', { kind: 'set-recall', patch: { recall: 'never' }, expect: { recall: null } }),
    ])
    expect(r.outcomes).toMatchObject([{ kind: 'skipped', reason: 'basis-changed', memoryId: 'mem_a' }, { kind: 'applied' }])
    expect((await now(w)).recall).toBeUndefined()
    expect((await now(w, 'mem_b')).recall).toBe('never')
    // 跳过的操作不拍快照
    expect((await w.snapshots.list()).map(s => s.memoryIds)).toEqual([['mem_b']])
  })

  it('改写带疑似密钥的记忆：原有的疑似值放行，模型新带进来的被拦', async () => {
    const w = world()
    const read = await seed(w, { content: '连接串 password=Abc12345xyz' })
    const blocked = await run(w, [op(read, 'o1', { kind: 'edit', patch: { content: '连接串 password=Zzz98765qwe' }, expect: { content: read.content } })], { isSecretChecked: true })
    expect(blocked.outcomes[0]).toMatchObject({ kind: 'skipped', reason: 'foreign-secret' })
    const kept = await run(w, [op(read, 'o2', { kind: 'edit', patch: { content: '测试库连接串 password=Abc12345xyz' }, expect: { content: read.content } })], { isSecretChecked: true })
    expect(kept.outcomes[0]).toMatchObject({ kind: 'applied' })
  })

  it('要挂的 id 不合规：跳过，原因给出来；补证刷新确认时间、可撤', async () => {
    const w = world()
    const read = await seed(w)
    const r = await run(w, [
      op(read, 'o1', { kind: 'link', links: { add: { related: ['mem_missing'] } } }),
      op(read, 'o2', { kind: 'corroborate' }),
    ])
    expect(r.outcomes[0]).toMatchObject({ kind: 'skipped', reason: 'link-invalid' })
    expect(r.outcomes[1]).toMatchObject({ kind: 'applied' })
    expect((await now(w)).lastConfirmedAt).toBe(T0 + 1000)
    expect((await undoAll(w)).map(x => x.kind)).toEqual(['reverted'])
    expect((await now(w)).lastConfirmedAt).toBe(T0)
  })

  it('删除：进最近删除；含密钥的不删；撤销放回在用，内容和修改时间都是删之前的', async () => {
    const w = world()
    const read = await seed(w)
    const secret = await seed(w, { id: 'mem_s', content: 'password=Abc12345xyz' })
    const r = await run(w, [op(read, 'o1', { kind: 'forget' }), op(secret, 'o2', { kind: 'forget' })])
    expect(r.outcomes).toMatchObject([{ kind: 'applied' }, { kind: 'skipped', reason: 'has-secret' }])
    expect((await now(w)).status).toBe('deleted')
    expect((await undoAll(w)).map(x => x.kind)).toEqual(['reverted'])
    expect(stable(await now(w))).toEqual(stable(read))
  })

  it('整批退：第二项对不上，第一项按回执撤回，记忆回到原样，回执清空', async () => {
    const w = world()
    const a = await seed(w)
    const b = await seed(w, { id: 'mem_b', name: '乙' })
    await w.store.update(b, cur => ({ ...cur, content: '别处改过' }))
    const r = await run(w, [
      op(a, 'o1', { kind: 'edit', patch: { content: '新' }, expect: { content: '旧正文' } }),
      op(b, 'o2', { kind: 'edit', patch: { content: '新' }, expect: { content: b.content } }),
    ], { isAllOrNothing: true })
    expect(r).toMatchObject({ isRolledBack: true, outcomes: [{ kind: 'applied' }, { kind: 'skipped', reason: 'basis-changed' }] })
    expect(r.kept ?? r.unrecorded).toBeUndefined()
    expect(stable(await now(w))).toEqual(stable(a))
    expect(await receiptsOfEntry(w.decisions, ENTRY)).toEqual([])
  })
})

describe('同一个 id 在全局和项目里各有一份', () => {
  it('只改项目里那份：全局那份原样留着', async () => {
    const w = world()
    const project = await seed(w, { scope: 'workspace', workspacePath: '/p', content: '项目里的正文' })
    await w.store.create(record({ ...project, scope: 'global', workspacePath: undefined, content: '全局的正文' }))
    const global = (await w.store.get('mem_a', { kind: 'global' }))!
    expect(global.content).toBe('全局的正文')
    const r = await run(w, [op(project, 'o1', { kind: 'edit', patch: { content: '项目里的新正文' }, expect: { content: '项目里的正文' } })])
    expect(r.outcomes.map(o => o.kind)).toEqual(['applied'])
    expect((await w.store.get('mem_a', { kind: 'workspace', workspacePath: '/p' }))?.content).toBe('项目里的新正文')
    expect(stable((await w.store.get('mem_a', { kind: 'global' }))!)).toEqual(stable(global))
  })
})

describe('撤销的资格', () => {
  async function edited(w: World) {
    const read = await seed(w)
    await run(w, [op(read, 'o1', { kind: 'edit', patch: { content: '新正文' }, expect: { content: '旧正文' } })])
    return { read, receipt: (await receiptsOfEntry(w.decisions, ENTRY))[0]! }
  }

  it('期间被软删的不撤', async () => {
    const w = world()
    const { receipt } = await edited(w)
    await w.store.softDelete(await now(w))
    expect(await revertChange(ENTRY, receipt, { by: 'gui' }, w.deps)).toEqual({ kind: 'blocked', block: 'deleted' })
    expect((await now(w)).content).toBe('新正文')
  })

  it('只刷新过确认时间的照常能撤', async () => {
    const w = world()
    const { receipt } = await edited(w)
    await w.store.update(await now(w), cur => ({ ...cur, lastConfirmedAt: T0 + 5000 }))
    expect((await revertChange(ENTRY, receipt, { by: 'gui' }, w.deps)).kind).toBe('reverted')
    expect(await now(w)).toMatchObject({ content: '旧正文', lastConfirmedAt: T0 + 5000 })
  })

  it('期间被补证过的不能撤', async () => {
    const w = world()
    const { receipt } = await edited(w)
    const anchor = { sessionId: 's9', eventRange: [3, 4] as [number, number], sourceMode: 'user-explicit' }
    await applyChangeset([op(await now(w), 'o9', { kind: 'corroborate' })], { entryId: 'pd_other', by: 'main', at: T0 + 3000, isSecretChecked: false, anchor }, w.deps)
    expect(await revertChange(ENTRY, receipt, { by: 'gui' }, w.deps)).toEqual({ kind: 'blocked', block: 'corroborated' })
  })

  it('期间被补证过、撤销被拒：记忆一笔都没写（正文、出处清单、确认时间、提交标记），两条回执和操作日志都原样', async () => {
    const w = await fileWorld()
    const { receipt } = await edited(w)
    const anchor = { sessionId: 's9', eventRange: [3, 4] as [number, number], sourceMode: 'user-explicit' }
    await w.decisions.addChangeRun('pd_other', { kind: 'edit', summary: '补证', workspaces: ['global'], memoryIds: [] }, 'batch-edited', T0 + 2000)
    await applyChangeset([op(await now(w), 'o9', { kind: 'corroborate' })], { entryId: 'pd_other', by: 'main', at: T0 + 3000, isSecretChecked: false, anchor }, w.deps)
    const before = await now(w)
    expect(before).toMatchObject({ content: '新正文', lastConfirmedAt: T0 + 3000 })
    expect(before.sourceTrail).toContainEqual(expect.objectContaining({ sessionId: 's9', change: 'corroborate' }))
    const receiptsBefore = [await receiptsOfEntry(w.decisions, ENTRY), await receiptsOfEntry(w.decisions, 'pd_other')]
    expect(receiptsBefore.map(r => r.map(c => c.id))).toEqual([['o1'], ['o9']])
    const seqBefore = w.journal.latestChangeSeq()
    expect(seqBefore).toBeGreaterThan(0)
    const markerBefore = (await w.store.locate('mem_a', {}))!.writeOp
    expect(markerBefore).toBeDefined()

    expect(await revertChange(ENTRY, receipt, { by: 'gui' }, w.deps)).toEqual({ kind: 'blocked', block: 'corroborated' })
    expect(await now(w)).toEqual(before)
    expect([await receiptsOfEntry(w.decisions, ENTRY), await receiptsOfEntry(w.decisions, 'pd_other')]).toEqual(receiptsBefore)
    expect((await w.store.locate('mem_a', {}))!.writeOp).toBe(markerBefore)
    expect(w.journal.latestChangeSeq()).toBe(seqBefore)
  })

  it('状态变化的撤销连它留的历史版本一起撤', async () => {
    const w = world()
    const read = await seed(w)
    await run(w, [op(read, 'o1', { kind: 'edit', patch: { content: '新状态' }, expect: { content: '旧正文' }, change: 'state-change', reason: '换了方案' })])
    const layer = layerOf((await w.store.locate('mem_a', {}))!)
    expect((await w.store.history.list(layer, 'mem_a')).versions).toHaveLength(1)
    expect((await undoAll(w)).map(x => x.kind)).toEqual(['reverted'])
    expect((await w.store.history.list(layer, 'mem_a')).versions).toEqual([])
    expect(stable(await now(w))).toEqual(stable(read))
  })
})

describe('整条撤销（统一的撤销入口）', () => {
  const undo = (w: World, workspacePath?: string) =>
    executeUndo({ decisionId: ENTRY }, { workspacePath }, { ...w.deps, ignores: { unignoreIfSame: async () => false }, now: () => T0 + 5000 })
  const finish = (w: World) => w.decisions.finishChangeRun(ENTRY, { writes: [] })

  it('连做的几个操作逆序整批撤：记忆回到原样，条目移出账本', async () => {
    const w = world()
    const read = await seed(w)
    await run(w, [
      op(read, 'o1', { kind: 'edit', patch: { content: '第二版' }, expect: { content: '旧正文' } }),
      op(read, 'o2', { kind: 'set-validity', patch: { validTo: T0 + 600_000 }, expect: { validTo: null } }),
      op(read, 'o3', { kind: 'edit', patch: { content: '第三版' }, expect: { content: '旧正文' } }),
    ])
    await finish(w)
    expect(await undo(w)).toMatchObject({ kind: 'undone', restored: ['mem_a'] })
    expect(stable(await now(w))).toEqual(stable(read))
    expect(await w.decisions.listSettled()).toEqual([])
  })

  it('期间别处只改了档位：照常能撤，别处改的档位留着', async () => {
    const w = world()
    const read = await seed(w)
    await run(w, [op(read, 'o1', { kind: 'edit', patch: { content: '新正文' }, expect: { content: '旧正文' } })])
    await finish(w)
    await w.store.update(read, cur => ({ ...cur, recall: 'never' }))
    expect(await undo(w)).toMatchObject({ kind: 'undone' })
    expect(await now(w)).toMatchObject({ content: '旧正文', recall: 'never' })
  })

  it('期间别处挂了关联：算动过，整批不动，回 stale，别处的改动留着', async () => {
    const w = world()
    const read = await seed(w)
    await seed(w, { id: 'mem_b', name: '乙' })
    await run(w, [op(read, 'o1', { kind: 'edit', patch: { content: '新正文' }, expect: { content: '旧正文' } })])
    await finish(w)
    await w.store.update(read, cur => ({ ...cur, recall: 'never', related: ['mem_b'] }))
    expect(await undo(w)).toMatchObject({ kind: 'error', code: 'stale' })
    expect(await now(w)).toMatchObject({ content: '新正文', recall: 'never', related: ['mem_b'] })
  })

  it('有一条撤不了：整批不动，回 stale，条目留着', async () => {
    const w = world()
    const a = await seed(w)
    const b = await seed(w, { id: 'mem_b', name: '乙' })
    await run(w, [
      op(a, 'o1', { kind: 'edit', patch: { content: '甲新' }, expect: { content: '旧正文' } }),
      op(b, 'o2', { kind: 'edit', patch: { content: '乙新' }, expect: { content: '旧正文' } }),
    ])
    await finish(w)
    await w.store.update(a, cur => ({ ...cur, content: '别处又改了' }))
    expect(await undo(w)).toMatchObject({ kind: 'error', code: 'stale' })
    expect((await now(w, 'mem_b')).content).toBe('乙新')
    expect(await receiptsOfEntry(w.decisions, ENTRY)).toHaveLength(2)
  })

  it('撤销一次没动变化记录的正文编辑：之后用户在文件里手改的变化原因和状态起点留着', async () => {
    const w = await fileWorld()
    const read = await seed(w, { stateSince: T0, changeTrail: [{ at: T0, kind: 'state-change', reason: '原来的原因' }] })
    await run(w, [op(read, 'o1', { kind: 'edit', patch: { content: '新正文' }, expect: { content: '旧正文' } })])
    await finish(w)
    expect((await now(w)).content).toBe('新正文')
    const { filePath } = (await w.store.locate(read.id, { kind: 'global' }))!
    const handEdited = new Date(T0 + 60_000).toISOString()
    await writeFile(filePath, (await readFile(filePath, 'utf8')).replace('原来的原因', '手工修订后的原因').replace(/^stateSince: .*$/m, `stateSince: ${handEdited}`))
    expect(await now(w)).toMatchObject({ stateSince: T0 + 60_000, changeTrail: [{ reason: '手工修订后的原因' }] })
    expect(await undo(w)).toMatchObject({ kind: 'undone', restored: ['mem_a'] })
    const after = await now(w)
    expect(after.content).toBe('旧正文')
    expect(after.changeTrail).toEqual([{ at: T0, kind: 'state-change', reason: '手工修订后的原因' }])
    expect(after.stateSince).toBe(T0 + 60_000)
  })

  it.each(['state-change', 'replace'] as const)('撤销一次 %s：变化记录和状态起点还原成改前的', async (change) => {
    const w = world()
    const trail = [{ at: T0, kind: 'state-change', reason: '原来的原因' }]
    const read = await seed(w, { stateSince: T0, changeTrail: trail })
    await run(w, [op(read, 'o1', { kind: 'edit', patch: { content: '新状态' }, expect: { content: '旧正文' }, change, reason: '换了方案' })])
    await finish(w)
    expect((await now(w)).changeTrail).toHaveLength(2)
    expect(await undo(w)).toMatchObject({ kind: 'undone' })
    expect(await now(w)).toMatchObject({ content: '旧正文', stateSince: T0, changeTrail: trail })
  })

  it('别的项目里的记忆：过跨项目门才撤', async () => {
    const w = world()
    const read = await seed(w, { scope: 'workspace', workspacePath: '/other' })
    await run(w, [op(read, 'o1', { kind: 'edit', patch: { content: '新正文' }, expect: { content: '旧正文' } })])
    await finish(w)
    expect(await undo(w, '/here')).toMatchObject({ kind: 'error', code: 'cross-workspace' })
    expect((await w.store.get('mem_a', { workspacePath: '/other' }))!.content).toBe('新正文')
  })
})

describe('快照过了保留窗口', () => {
  it('改前的值已不在：整批不动，说明过期', async () => {
    const w = world()
    const read = await seed(w)
    await run(w, [op(read, 'o1', { kind: 'edit', patch: { content: '新正文' }, expect: { content: '旧正文' } })])
    await w.decisions.finishChangeRun(ENTRY, { writes: [] })
    const late = await executeUndo({ decisionId: ENTRY }, { workspacePath: undefined }, { ...w.deps, ignores: { unignoreIfSame: async () => false }, now: () => T0 + 400 * 86_400_000 })
    expect(late).toMatchObject({ kind: 'error', code: 'not-found', reason: 'expired' })
    expect((await now(w)).content).toBe('新正文')
  })
})

it.each(['state-change', 'correct'] as const)('梦境按对话改写（%s）保留依据和事实日期，撤销还原', async change => {
  const w = await fileWorld()
  const original = await seed(w, { factTime: '2023-01', isFactTimeStale: true })
  const edit = op(original, 'edit', { kind: 'edit', change, previous: original.content, givenFactTime: '2023-02',
    expect: { content: original.content, factTime: original.factTime }, patch: { content: '新正文', factTime: '2023-02' } })
  await w.decisions.addChangeRun(ENTRY, { kind: 'edit', summary: '更新', workspaces: ['global'], memoryIds: [] }, 'batch-edited', T0)
  const anchor = { sessionId: 's2', eventRange: [1, 5] as [number, number], at: T0 + 10, saidAt: T0 + 20, sourceMode: 'user-explicit' }
  const asOf = { from: T0 + 20, to: T0 + 20 }
  await applyChangeset([edit], { entryId: ENTRY, by: 'dreams', at: T0 + 1000, isSecretChecked: true, anchor, asOf }, w.deps)
  const written = await now(w)
  expect(written).toMatchObject({ lastChange: { asOf }, isFactTimeStale: false, factTime: '2023-02' })
  expect(usableDates(written).factTime).toBe('2023-02')
  expect(written.sourceTrail![0]).toMatchObject({ ...anchor, change })
  if (change === 'state-change') expect(written.changeTrail).toMatchObject([{ previous: original.content, factTime: '2023-02' }])
  else expect(written.changeTrail).toBeUndefined()
  await undoAll(w)
  expect(stable(await now(w))).toEqual(stable(original))
})

describe('梦境沿用内容时间', () => {
  const gui = (at: number) => ({ kind: 'refine', op: 'o', at, by: 'gui' })
  const merge = async (w: World, keeper: MemoryRecord, other: MemoryRecord, content = keeper.content) => {
    const ops = mergePlan({ group: 'g', keeper, merged: [other], fused: { content } })
    await w.decisions.addChangeRun(ENTRY, { kind: 'edit', summary: '合并', workspaces: ['global'], memoryIds: [] }, 'batch-edited', T0)
    const result = await applyChangeset(ops, { entryId: ENTRY, by: 'dreams', at: T0 + 1000, isSecretChecked: true }, w.deps)
    expect(result.groups).toEqual([{ group: 'g', state: 'applied' }])
    expect((await now(w, other.id)).status).toBe('deleted')
    return (await now(w, keeper.id)).lastChange
  }

  it.each([true, false])('合并稿不变，保留较早的一方为 %s 时仍带上整个时间段，撤销后还原', async keepsEarlier => {
    const w = await fileWorld()
    const early = await seed(w, { lastChange: gui(T0) })
    const late = await seed(w, { id: 'mem_b', lastChange: gui(T0 + 100) })
    const [keeper, other] = keepsEarlier ? [early, late] : [late, early]
    expect((await merge(w, keeper, other))?.asOf).toEqual({ from: T0, to: T0 + 100, by: 'gui' })
    await undoAll(w)
    expect(stable(await now(w, keeper.id))).toEqual(stable(keeper))
  })

  it('合并稿和时间相同就不重写，只有界面来源不同时照写', async () => {
    for (const isGui of [false, true]) {
      const w = await fileWorld()
      const keeper = await seed(w, { lastChange: { ...gui(T0), by: 'dreams', asOf: { from: T0, to: T0 } } })
      const other = await seed(w, { id: 'mem_b', lastChange: isGui ? gui(T0) : keeper.lastChange })
      const change = await merge(w, keeper, other)
      if (isGui) expect(change?.asOf).toEqual({ from: T0, to: T0, by: 'gui' })
      else expect(change).toEqual(keeper.lastChange)
    }
  })

  it('改写沿用目标和依据，忽略目标自己的裁决，保留另一方的裁决', async () => {
    const w = await fileWorld()
    const a = await seed(w, { lastChange: gui(T0), ruledAt: [T0 + 500] })
    const b = await seed(w, { id: 'mem_b', ruledAt: [T0 + 200] })
    expect((await merge(w, a, b, '新稿'))?.asOf).toEqual({ from: T0, to: T0 + 200, by: 'gui' })
    expect((await now(w)).ruledAt).toEqual([T0 + 500])
  })

  it('合并时只要有一方的起点不明，改写后也不写起点', async () => {
    const w = await fileWorld()
    const a = await seed(w, { lastChange: gui(T0 + 10) })
    const b = await seed(w, { id: 'mem_b' })
    expect((await merge(w, a, b, '新稿'))?.asOf).toStrictEqual({ to: T0 + 10, by: 'gui' })
  })
})
