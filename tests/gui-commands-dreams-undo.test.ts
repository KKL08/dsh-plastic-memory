import { describe, expect, it } from 'vitest'
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ARCHIVE_DIR, GLOBAL_DIR, WORKSPACE_MARKER } from '../src/storage/paths.ts'
import { encodeRecord } from '../src/storage/frontmatter.ts'
import { applyChangeset, rollBackEntry, settleOpenGroups } from '../src/tools/changeset.ts'
import { basisOf } from '../src/governance/changeset.ts'
import { mergePlan, splitPlan } from '../src/governance/changeset-plans.ts'
import type { PendingDecision } from '../src/governance/schema.ts'
import type { PendingTable } from '../src/governance/decisions.ts'
import { premiseDigest } from '../src/links.ts'
import { readIndex, UNSORTED_TITLE } from '../src/topic-index.ts'
import { allEntries, env, err, ok, NOW, root, SESSION_WS } from './helpers/gui-command-env.ts'
import { record } from './helpers/record.ts'
import { FAKE_SECRET } from './helpers/secrets.ts'

// 记忆梦境运行的撤销：删除不碰运行记录、有成员已彻底删除的组撤不了、主题整理不随撤销还原、报告预先算能不能撤。
// 真实临时目录和侧表，走界面命令。

const G = { kind: 'global' } as const
const quiet = { info() {}, warn() {}, error() {} }
type Env = ReturnType<typeof env>

/**
 * 一次梦境运行（全局）：两组合并 a←b（g1）、c←d（g2）；index 为真时再把 e 归进主题「杂项」（一条索引回执）；
 * review 为真时带一份回看补记报告，其中一项写下的回执是 g1 保留方那条。
 */
async function seedRun(e: Env, opts: { index?: boolean; review?: boolean } = {}): Promise<PendingDecision> {
  for (const [id, name] of [['mem_a', '甲'], ['mem_b', '乙'], ['mem_c', '丙'], ['mem_d', '丁'], ['mem_e', '戊']] as const) {
    await e.store.create(record({ id, name, summary: `${name}的摘要`, content: `${name}的正文。` }))
  }
  await e.store.maintain(G)
  const get = async (id: string) => (await e.store.get(id, {}))!
  await e.decisions.addDreamsRun('pd_run', { summary: '记忆梦境', workspace: 'global' }, NOW)
  const ops = [
    ...mergePlan({ group: 'g1', keeper: await get('mem_a'), merged: [await get('mem_b')], fused: { content: '甲乙合并稿。' } }),
    ...mergePlan({ group: 'g2', keeper: await get('mem_c'), merged: [await get('mem_d')], fused: { content: '丙丁合并稿。' } }),
  ]
  const r = await applyChangeset(ops, { entryId: 'pd_run', by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  expect(r.groups?.map(g => g.state)).toEqual(['applied', 'applied'])
  if (opts.index === true) await assignTopic(e, ['mem_e'], '杂项')
  await e.store.writeSection(() => e.decisions.finishChangeRun('pd_run', { writes: [] }))
  const entry = (await entryOf(e))!
  if (opts.review === true) {
    const op = opOf(entry, 'g1')
    await e.decisions.appendReviewReport('pd_run', {
      sessions: [{ sessionId: 's1', state: 'reviewed', throughSeq: 3, at: NOW }],
      items: [{ id: 'r1', sessionId: 's1', kind: 'inferred', action: 'wrote', receiptOp: op, memoryId: 'mem_a', scopeKey: 'global', excerpts: [] }],
    })
  }
  return (await entryOf(e))!
}

/** 这次运行做的一次主题整理：把这几条归进主题，回执记在批次条目上并确认。 */
async function assignTopic(e: Env, memoryIds: string[], topic: string) {
  const out = await e.store.applyIndexOp(G, { kind: 'assign', memoryIds, from: UNSORTED_TITLE, to: topic, about: `${topic}。` }, {
    maxTopics: 30, prepare: async (op, plan) => { await e.decisions.appendIndexReceipt('pd_run', { op, plan }); return [] },
  })
  if (out.kind !== 'applied') throw new Error('主题整理应当做成')
  await e.decisions.confirmIndexReceipt('pd_run', out.op)
}

const entryOf = async (e: Env) => (await e.decisions.listSettled()).find(d => d.id === 'pd_run')
const opOf = (entry: PendingDecision, group: string) => entry.changes!.find(c => c.group === group)!.op
const content = async (e: Env, id: string) => (await e.store.get(id, {}))?.content
const statusOf = async (e: Env, id: string) => (await e.store.get(id, {}))?.status
const topicOf = async (e: Env, id: string) => {
  const { topics } = readIndex((await e.store.readIndex(G))!)
  return topics.find(t => t.memberIds.includes(id))?.name ?? UNSORTED_TITLE
}
const report = async (e: Env) => {
  const r = ok(await e.run({ cmd: 'dreams-report', scope: G })).dreamsReport!
  if (r.status !== 'ready') throw new Error('报告应当读得出')
  return r
}
const runOf = async (e: Env) => (await report(e)).runs.find(r => r.entryId === 'pd_run')
const resultOf = async (e: Env, group: string) => (await runOf(e))!.changes.find(c => c.group === group)

describe('删除梦境动过的记忆之后的运行记录', () => {
  it('彻底删除 g1 里被并掉的 b：运行还在，g1 标有成员已彻底删除，g2 能单撤；撤销全部跳过 g1、撤完其余组；回看稿还在且不显示已撤销', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e, { review: true })
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    expect(await entryOf(e)).toBeDefined()
    const run = (await runOf(e))!
    expect(await resultOf(e, 'g1')).toMatchObject({ isUndoable: false, blockReason: 'member-deleted' })
    expect(await resultOf(e, 'g2')).toMatchObject({ isUndoable: true })
    expect(run.review?.items[0]).toMatchObject({ id: 'r1', blockReason: 'member-deleted' })
    expect(run.review?.items[0]?.isUndone).toBeUndefined()

    const all = ok(await e.run({ cmd: 'undo', decisionId: 'pd_run' }))
    expect(all.undoSkipped).toBeUndefined()
    expect([await content(e, 'mem_c'), await statusOf(e, 'mem_d')]).toEqual(['丙的正文。', 'active'])
    expect(await content(e, 'mem_a')).toBe('甲乙合并稿。')
    // g1 的回执留着：运行记录靠它列出这一组
    expect((await entryOf(e))?.changes?.map(c => c.op)).toEqual(entry.changes!.filter(c => c.group === 'g1').map(c => c.op))
    const after = (await runOf(e))!
    expect(after.state).toBe('undone')
    expect(after.changes.find(c => c.group === 'g1')).toMatchObject({ blockReason: 'member-deleted' })
    expect(after.review?.items[0]?.isUndone).toBeUndefined()
  })

  it('彻底删除 g1 的成员之后 g2 能单撤；再撤销全部时剩下的每一组都有成员已彻底删除：回 stale，不报成功', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g2') }))
    expect([await content(e, 'mem_c'), await statusOf(e, 'mem_d')]).toEqual(['丙的正文。', 'active'])
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' })).code).toBe('stale')
    expect(await content(e, 'mem_a')).toBe('甲乙合并稿。')
    expect((await runOf(e))?.state).not.toBe('undone')
  })

  it('有成员已彻底删除的组按 op 撤：回 stale，什么都不动', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g1') }))).toMatchObject({ code: 'stale', undoBlock: { memoryId: 'mem_b', reason: 'member-deleted' } })
    expect(await content(e, 'mem_a')).toBe('甲乙合并稿。')
    expect((await entryOf(e))?.changes).toHaveLength(entry.changes!.length)
  })

  it('每一组都有成员被彻底删除：撤销全部回 stale，不报成功，也不标已撤销', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_d', layer: G }))
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' }))).toMatchObject({ code: 'stale', undoBlock: { reason: 'member-deleted' } })
    const run = (await runOf(e))!
    expect(run.undoneAt).toBeUndefined()
    expect(run.changes.map(c => c.blockReason)).toEqual(['member-deleted', 'member-deleted'])
  })

  it('记忆库有文件读不出时不推「已彻底删除」：g1 不标 member-deleted，撤销全部照常被挡在 g1（原因与报告一致，快照里那条已抹掉按过期）、什么都不动', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    // 读不出的那个文件可能就是 mem_b 的一份：报告和撤销都不知道它是不是真的不在了
    await writeFile(join(root, GLOBAL_DIR, '坏文件.md'), '---\nid: [坏的\n---\n正文')
    const g1 = (await runOf(e))!.changes.find(c => c.group === 'g1')!
    expect(g1.blockReason).not.toBe('member-deleted')
    const failure = err(await e.run({ cmd: 'undo', decisionId: 'pd_run' }))
    expect(failure.code).toBe('not-found')
    expect(failure.undoBlock?.reason).toBe(g1.blockReason)
    expect(g1.blockReason).toBe('expired')
    expect(entry.changes!.filter(c => c.group === 'g1').map(c => c.op)).toContain(failure.undoBlock?.op)
    expect([await content(e, 'mem_a'), await content(e, 'mem_c')]).toEqual(['甲乙合并稿。', '丙丁合并稿。'])
  })

  it('取报告不进写锁：成员已彻底删除时照样标 member-deleted，不走锁内的副本清单', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    // completeCopiesOf 在根写锁里整读记忆库；报告每次刷新都调它会和正在跑的梦境抢锁
    e.store.completeCopiesOf = async () => { throw new Error('报告不该进写锁') }
    expect((await resultOf(e, 'g1'))?.blockReason).toBe('member-deleted')
  })

  it('有一个项目的记忆读不出：报告不推 member-deleted（成员可能就在那个项目里）', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    await e.store.create(record({ id: 'mem_w', name: '项目里的', scope: 'workspace', workspacePath: SESSION_WS }))
    const dir = dirname((await e.store.locate('mem_w', { kind: 'workspace', workspacePath: SESSION_WS }))!.filePath)
    await writeFile(join(dir, '坏文件.md'), '---\nid: [坏的\n---\n正文')
    expect((await resultOf(e, 'g1'))?.blockReason).not.toBe('member-deleted')
  })

  it('同一个项目还有一个手工改名的目录，被删的那条在里面还有一份：报告不标 member-deleted，和撤销时的判定一致', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    // 标准目录在（定位只看它），改名目录标着同一个项目、放着 mem_b 的一份：读全的副本清单两个目录都读
    await e.store.create(record({ id: 'mem_w', name: '项目里的', scope: 'workspace', workspacePath: SESSION_WS }))
    const renamed = join(root, 'renamed-project')
    await mkdir(renamed, { recursive: true })
    await writeFile(join(renamed, WORKSPACE_MARKER), `${SESSION_WS}\n`)
    await writeFile(join(renamed, 'mem_b.md'), encodeRecord(record({ id: 'mem_b', name: '乙', scope: 'workspace', workspacePath: SESSION_WS }), {}))
    expect((await resultOf(e, 'g1'))?.blockReason).not.toBe('member-deleted')
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' })).undoBlock?.reason).not.toBe('member-deleted')
  })

  it('记忆根下有一个断链：报告不标 member-deleted（认领里的副本清单同样读不全）', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    await symlink(join(root, 'nowhere'), join(root, 'dangling'))
    expect((await resultOf(e, 'g1'))?.blockReason).not.toBe('member-deleted')
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' })).undoBlock?.reason).not.toBe('member-deleted')
  })

  it('一个项目目录的标记被删了（项目清单读不全）：报告不标 member-deleted', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    await e.store.create(record({ id: 'mem_w', name: '项目里的', scope: 'workspace', workspacePath: SESSION_WS }))
    const dir = dirname((await e.store.locate('mem_w', { kind: 'workspace', workspacePath: SESSION_WS }))!.filePath)
    await rm(join(dir, WORKSPACE_MARKER))
    expect((await resultOf(e, 'g1'))?.blockReason).not.toBe('member-deleted')
  })

  it('全局的最近删除目录读不了（目录说明）：报告不标 member-deleted', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    const archive = join(root, GLOBAL_DIR, ARCHIVE_DIR)
    await chmod(archive, 0o000)
    try {
      expect((await resultOf(e, 'g1'))?.blockReason).not.toBe('member-deleted')
    } finally {
      await chmod(archive, 0o755)
    }
  })

  it('g1 的保留方被移到项目（不是删除）：g1 不算有成员已删除，按 op 撤和撤销全部照旧被挡', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e)
    ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_a', workspacePath: SESSION_WS }))
    expect((await resultOf(e, 'g1'))?.blockReason).toBe('changed')
    const one = err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g1') }))
    expect([one.code, one.detail]).toEqual(['stale', expect.not.stringContaining('彻底删除')])
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' })).undoBlock).toMatchObject({ memoryId: 'mem_a', reason: 'changed' })
    expect(await content(e, 'mem_c')).toBe('丙丁合并稿。')
  })

  it('软删 g2 的保留方 c：运行还在，g2 标在最近删除里，撤 g2 回 deleted、g1 能撤；从最近删除恢复 c 之后 g2 又能撤', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e)
    e.clock.now += 60_000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_c', layer: G }))
    expect(await entryOf(e)).toBeDefined()
    expect((await resultOf(e, 'g2'))?.blockReason).toBe('deleted')
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g2') }))).toMatchObject({ code: 'stale', undoBlock: { memoryId: 'mem_c', reason: 'deleted' } })
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g1') }))
    expect(await content(e, 'mem_a')).toBe('甲的正文。')
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_c', layer: G }))
    expect((await resultOf(e, 'g2'))?.isUndoable).toBe(true)
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g2') }))
    expect([await content(e, 'mem_c'), await statusOf(e, 'mem_d')]).toEqual(['丙的正文。', 'active'])
  })

  it('梦境新建的一条后来被彻底删除：它所在的组标有成员已彻底删除，撤销全部跳过它、撤完其余组', async () => {
    const e = env({ withDreams: true })
    for (const [id, name] of [['mem_o', '原件'], ['mem_c', '丙'], ['mem_d', '丁']] as const) {
      await e.store.create(record({ id, name, summary: `${name}的摘要`, content: `${name}的正文。` }))
    }
    const get = async (id: string) => (await e.store.get(id, {}))!
    await e.decisions.addDreamsRun('pd_run', { summary: '记忆梦境', workspace: 'global' }, NOW)
    let n = 0
    const ops = [
      ...splitPlan({ group: 'gs', original: await get('mem_o'), drafts: [{ name: '新一', summary: 's1', content: '新一。', tags: [] }, { name: '新二', summary: 's2', content: '新二。', tags: [] }], newId: () => `mem_n${++n}` }),
      ...mergePlan({ group: 'g2', keeper: await get('mem_c'), merged: [await get('mem_d')], fused: { content: '丙丁合并稿。' } }),
    ]
    await applyChangeset(ops, { entryId: 'pd_run', by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
    await e.store.writeSection(() => e.decisions.finishChangeRun('pd_run', { writes: [] }))
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_n1', layer: G }))
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_n1', layer: G }))
    expect((await resultOf(e, 'gs'))?.blockReason).toBe('member-deleted')
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run' }))
    expect(await content(e, 'mem_c')).toBe('丙的正文。')
    expect([await statusOf(e, 'mem_o'), await statusOf(e, 'mem_n2')]).toEqual(['deleted', 'active'])
    expect((await runOf(e))?.state).toBe('undone')
  })

  it('含密钥的记忆走硬删：它所在的组标有成员已彻底删除，运行还在，其余组能撤', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e)
    const c = (await e.store.get('mem_c', {}))!
    await e.store.update(c, r => ({ ...r, content: `token ${FAKE_SECRET.sk}` }), G)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_c', layer: G }))
    expect(await e.store.get('mem_c', {})).toBeUndefined()
    expect((await resultOf(e, 'g2'))?.blockReason).toBe('member-deleted')
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g1') }))
    expect(await content(e, 'mem_a')).toBe('甲的正文。')
  })

  it('用户手删记忆文件：它所在的组标有成员已彻底删除，撤销全部跳过它、撤完其余组', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    await rm((await e.store.locate('mem_b', G))!.filePath)
    expect((await resultOf(e, 'g1'))?.blockReason).toBe('member-deleted')
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run' }))
    expect([await content(e, 'mem_a'), await content(e, 'mem_c')]).toEqual(['甲乙合并稿。', '丙的正文。'])
  })

  it.each([
    ['整理所选', 'edit', 'batch-edited'],
    ['冲突按方案', 'conflict', 'plan-applied'],
  ] as const)('%s的条目里有一条被彻底删除：条目照旧整条删', async (_label, kind, verdict) => {
    const e = env()
    for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id, summary: `${id} 摘要`, content: `${id} 正文。` }))
    const get = async (id: string) => (await e.store.get(id, {}))!
    await e.decisions.addChangeRun('pd_x', { kind, summary: '两条', workspaces: ['global', 'global'], memoryIds: ['mem_a', 'mem_b'] }, verdict, NOW)
    const edit = (m: Awaited<ReturnType<typeof get>>) => ({
      id: `o-${m.id}`, kind: 'edit' as const, memoryId: m.id, scopeKey: 'global', basis: [basisOf(m)], patch: { summary: `${m.id} 新摘要` }, expect: { summary: m.summary },
    })
    await applyChangeset([edit(await get('mem_a')), edit(await get('mem_b'))], { entryId: 'pd_x', by: 'user', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
    await e.store.writeSection(() => e.decisions.finishChangeRun('pd_x', { writes: [], workspaces: ['global', 'global'] }))
    expect((await allEntries(e)).map(d => d.id)).toEqual(['pd_x'])
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_b', layer: G }))
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    expect(await allEntries(e)).toEqual([])
  })
})

describe('主题整理不随撤销还原', () => {
  it('撤销全部：记忆还原，主题整理不还原；之后运行显示已撤销，运行记录留着主题整理', async () => {
    const e = env({ withDreams: true })
    await seedRun(e, { index: true })
    expect(await topicOf(e, 'mem_e')).toBe('杂项')
    const all = ok(await e.run({ cmd: 'undo', decisionId: 'pd_run' }))
    expect(all.undoSkipped).toBeUndefined()
    expect([await content(e, 'mem_a'), await content(e, 'mem_c'), await statusOf(e, 'mem_b')]).toEqual(['甲的正文。', '丙的正文。', 'active'])
    expect(await topicOf(e, 'mem_e')).toBe('杂项')
    expect(await runOf(e)).toMatchObject({ state: 'undone', indexOps: 1, indexTopics: ['杂项'] })
    expect((await runOf(e))?.isUndoIncomplete).toBeUndefined()
  })

  it('按 op 指向主题整理的回执：拒绝，主题不动', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e, { index: true })
    const r = err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: entry.indexRun!.receipts[0]!.op }))
    expect([r.code, r.detail]).toEqual(['invalid-args', expect.stringContaining('主题整理不随撤销还原')])
    expect(await topicOf(e, 'mem_e')).toBe('杂项')
    expect(await content(e, 'mem_a')).toBe('甲乙合并稿。')
  })

  it('只做了主题整理的运行：撤销全部回不存在，主题不动', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_e', name: '戊', summary: '戊的摘要', content: '戊的正文。' }))
    await e.store.maintain(G)
    await e.decisions.addDreamsRun('pd_run', { summary: '记忆梦境', workspace: 'global' }, NOW)
    await assignTopic(e, ['mem_e'], '杂项')
    await e.store.writeSection(() => e.decisions.finishChangeRun('pd_run', { writes: [] }))
    expect(await runOf(e)).toMatchObject({ changes: [], results: [], indexOps: 1 })
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' })).code).toBe('not-found')
    expect(await topicOf(e, 'mem_e')).toBe('杂项')
  })
})

describe('报告预先算能不能撤', () => {
  it('之后又改过的那一组标 changed、不能撤，别的组照样能撤', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    const a = (await e.store.get('mem_a', {}))!
    await e.store.update(a, r => ({ ...r, content: '用户又改的。' }), G)
    expect(await resultOf(e, 'g1')).toMatchObject({ isUndoable: false, blockReason: 'changed' })
    expect(await resultOf(e, 'g2')).toMatchObject({ isUndoable: true })
    expect((await resultOf(e, 'g2'))?.blockReason).toBeUndefined()
  })

  it.each<[string, { related?: string[]; locked?: boolean }]>([
    ['挂上关联', { related: ['mem_e'] }],
    ['上了锁', { locked: true }],
  ])('梦境之后保留方被%s（内容没动）：这一组标 changed、不能撤，单撤同样回之后改过，别的组照样能撤', async (_label, patch) => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e)
    const a = (await e.store.get('mem_a', {}))!
    await e.store.update(a, r => ({ ...r, ...patch }), G)
    expect(await resultOf(e, 'g1')).toMatchObject({ isUndoable: false, blockReason: 'changed' })
    expect(await resultOf(e, 'g2')).toMatchObject({ isUndoable: true })
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g1') }))).toMatchObject({ code: 'stale', undoBlock: { memoryId: 'mem_a', reason: 'changed' } })
  })

  it('彻底删除抹掉了快照里那一条：这一组标 member-deleted，不标 expired', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    expect((await resultOf(e, 'g1'))?.blockReason).toBe('member-deleted')
  })

  it('同一组里一条的改前快照过期、另一条在最近删除里：报告标 expired，单撤这一组和撤销全部也都回过期，不让用户先去恢复', async () => {
    const e = env({ withDreams: true })
    for (const [id, name] of [['mem_a', '甲'], ['mem_c', '丙']] as const) await e.store.create(record({ id, name, summary: `${name}的摘要`, content: `${name}的正文。` }))
    const get = async (id: string) => (await e.store.get(id, {}))!
    await e.decisions.addDreamsRun('pd_run', { summary: '记忆梦境', workspace: 'global' }, NOW)
    const edit = (m: Awaited<ReturnType<typeof get>>) => ({
      id: `g1-${m.id}`, kind: 'edit' as const, memoryId: m.id, scopeKey: 'global', basis: [basisOf(m)], patch: { content: `${m.name}改过。` }, expect: { content: m.content }, group: 'g1',
    })
    await applyChangeset([edit(await get('mem_a')), edit(await get('mem_c'))], { entryId: 'pd_run', by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
    await e.store.writeSection(() => e.decisions.finishChangeRun('pd_run', { writes: [] }))
    const entry = (await entryOf(e))!
    // 甲的改前快照过了保留期（清扫拿掉），丙在最近删除里；按逆序推演先碰到丙
    await e.snapshots.discard(entry.changes!.find(c => c.memoryId === 'mem_a')!.snapshotId!)
    e.clock.now += 60_000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_c', layer: G }))

    expect((await resultOf(e, 'g1'))?.blockReason).toBe('expired')
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g1') }))).toMatchObject({ code: 'not-found', undoBlock: { memoryId: 'mem_a', reason: 'expired' } })
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' }))).toMatchObject({ code: 'not-found', undoBlock: { memoryId: 'mem_a', reason: 'expired' } })
    expect(await statusOf(e, 'mem_c')).toBe('deleted')
  })

  it('前提不预先算：之后有记忆把保留方记成前提，报告照样说能撤', async () => {
    const e = env({ withDreams: true })
    await seedRun(e)
    const a = (await e.store.get('mem_a', {}))!
    await e.store.create(record({ id: 'mem_y', name: '依赖甲', content: '因为甲……', premises: [{ id: 'mem_a', digest: premiseDigest(a) }] }))
    expect(await resultOf(e, 'g1')).toMatchObject({ isUndoable: true })
  })
})

describe('撤过的项留在运行记录里', () => {
  /**
   * 一次梦境运行（全局）：把甲改名（不成组，o_rename），再把丙丁合并（g1）。
   * openGroup 为真时再做半个合并组 g2（戊←己，做完第一步就断了，组的标记留在条目上）。
   */
  async function seedRename(e: Env, opts: { openGroup?: boolean } = {}): Promise<PendingDecision> {
    for (const [id, name] of [['mem_a', '甲'], ['mem_c', '丙'], ['mem_d', '丁'], ['mem_e', '戊'], ['mem_f', '己']] as const) {
      await e.store.create(record({ id, name, summary: `${name}的摘要`, content: `${name}的正文。` }))
    }
    const get = async (id: string) => (await e.store.get(id, {}))!
    await e.decisions.addDreamsRun('pd_run', { summary: '记忆梦境', workspace: 'global' }, NOW)
    const a = await get('mem_a')
    const ops = [
      { id: 'o_rename', kind: 'edit' as const, memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(a)], patch: { name: '甲（梦境改名）' }, expect: { name: '甲' } },
      ...mergePlan({ group: 'g1', keeper: await get('mem_c'), merged: [await get('mem_d')], fused: { content: '丙丁合并稿。' } }),
    ]
    const deps = { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet }
    await applyChangeset(ops, { entryId: 'pd_run', by: 'dreams', at: NOW, isSecretChecked: false }, deps)
    if (opts.openGroup === true) {
      const [first] = mergePlan({ group: 'g2', keeper: await get('mem_e'), merged: [await get('mem_f')], fused: { content: '戊己合并稿。' } })
      const closeGroup = e.decisions.closeGroup.bind(e.decisions)
      e.decisions.closeGroup = async () => {}
      await applyChangeset([first!], { entryId: 'pd_run', by: 'dreams', at: NOW, isSecretChecked: false }, deps)
      e.decisions.closeGroup = closeGroup
      expect((await e.decisions.withOpenGroups()).find(d => d.id === 'pd_run')?.openGroups).toEqual(['g2'])
    } else {
      await e.store.writeSection(() => e.decisions.finishChangeRun('pd_run', { writes: [] }))
    }
    return (await entryOf(e))!
  }
  const renameOp = (entry: PendingDecision) => entry.changes!.find(c => c.id === 'o_rename')!.op
  const name = async (e: Env, id: string) => (await e.store.get(id, {}))?.name

  it('单撤一条改了名称的回执后重取报告：这一项列在撤过的项里、名字是撤后的名字，不再列在直接做了的里；账本条目上这一笔读回来字段都在', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRename(e)
    const op = renameOp(entry)
    expect((await runOf(e))!.names.mem_a).toBe('甲（梦境改名）')
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op }))
    const run = (await runOf(e))!
    expect(run.changes.map(c => c.memoryId)).toEqual(['mem_c'])
    expect(run.undoneChanges).toEqual([{ op, ops: [op], memoryId: 'mem_a', kind: 'edit' }])
    expect(run.names.mem_a).toBe('甲')
    expect((await entryOf(e))!.undoneChanges).toEqual([{ id: 'o_rename', op, memoryId: 'mem_a', scopeKey: 'global', kind: 'edit', at: NOW }])
  })

  it('合并组单撤：撤过的项合成一项，ops 是整组；账本上按回执各记一笔', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRename(e)
    const group = entry.changes!.filter(c => c.group === 'g1')
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: group[0]!.op }))
    expect((await runOf(e))!.undoneChanges).toEqual([{ op: group[0]!.op, ops: group.map(c => c.op), memoryId: 'mem_c', kind: group[0]!.kind, group: 'g1' }])
    expect((await entryOf(e))!.undoneChanges?.map(u => [u.op, u.group])).toEqual(group.map(c => [c.op, 'g1']))
  })

  it('条目还留着（有回看补记报告）时整批撤销：撤过的项都列出来，回看补记写下的那一组不重复列；运行标已整批撤销', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e, { review: true })
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run' }))
    const run = (await runOf(e))!
    expect(run.state).toBe('undone')
    expect(run.changes).toEqual([])
    const g2 = entry.changes!.filter(c => c.group === 'g2')
    expect(run.undoneChanges).toEqual([{ op: g2[0]!.op, ops: g2.map(c => c.op), memoryId: 'mem_c', kind: g2[0]!.kind, group: 'g2' }])
    // 回看补记写下的那一行自己写已撤销
    expect(run.review?.items[0]).toMatchObject({ id: 'r1', isUndone: true })
  })

  it('自动回滚不记：整批写入失败退回、下次运行开头撤掉半个组，条目上都没有撤过的项', async () => {
    const e = env({ withDreams: true })
    await seedRename(e, { openGroup: true })
    await settleOpenGroups({ store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet }, { by: 'dreams' })
    expect(await content(e, 'mem_e')).toBe('戊的正文。')
    await rollBackEntry('pd_run', { by: 'dreams' }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
    expect([await name(e, 'mem_a'), await content(e, 'mem_c')]).toEqual(['甲', '丙的正文。'])
    expect((await entryOf(e))?.undoneChanges).toBeUndefined()
  })

  it('条目带着没做完的组时用户单撤另一项：开头顺手撤掉的半个组不记，只记用户撤的那一项', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRename(e, { openGroup: true })
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: renameOp(entry) }))
    expect(await content(e, 'mem_e')).toBe('戊的正文。')
    expect((await entryOf(e))!.undoneChanges?.map(u => u.id)).toEqual(['o_rename'])
    expect((await runOf(e))!.undoneChanges?.map(u => u.memoryId)).toEqual(['mem_a'])
  })

  it('处理矛盾的组单撤后：不进撤过的项，计进这一组的 targets，改动只算旧条', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRename(e)
    const group = entry.changes!.filter(c => c.group === 'g1')
    await e.decisions.appendDreamsResult('pd_run', { group: 'g1', fromKind: 'conflict', change: 'state-change', newer: 'mem_c', older: 'mem_d', reason: '丙更晚', excerpts: [], at: NOW })
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: group[0]!.op }))
    const run = (await runOf(e))!
    expect(run.undoneChanges ?? []).toEqual([])
    expect(run.results[0]).not.toHaveProperty('op')
    expect(run.results[0]!.targets).toEqual([...new Set(group.map(c => c.memoryId))])
  })

  it('记撤过的那一笔写不进去：撤销照样成功，重取后这一项不再列出，日志有一条 warn', async () => {
    const warns: unknown[][] = []
    const log = { info() {}, warn: (...args: unknown[]) => { warns.push(args) }, error() {} }
    const e = env({ withDreams: true, log, wrapPending: failingUndoneNotes(() => true) })
    const entry = await seedRename(e)
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: renameOp(entry) }))
    expect(await name(e, 'mem_a')).toBe('甲')
    const run = (await runOf(e))!
    expect(run.changes.map(c => c.memoryId)).toEqual(['mem_c'])
    expect(run.undoneChanges ?? []).toEqual([])
    expect(warns.filter(w => String(w[0]).includes('撤过'))).toHaveLength(1)
  })

  it('整批撤销时第一笔就写不进去：其余回执照样全部撤完', async () => {
    let failures = 1
    const e = env({ withDreams: true, log: quiet, wrapPending: failingUndoneNotes(() => failures-- > 0) })
    await seedRename(e)
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run' }))
    expect([await name(e, 'mem_a'), await content(e, 'mem_c'), await statusOf(e, 'mem_d')]).toEqual(['甲', '丙的正文。', 'active'])
    expect(failures).toBeLessThan(1)
  })

  it('撤过的那条记忆后来被彻底删除：这一项照列，名字表里没有它', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRename(e)
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: renameOp(entry) }))
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_a', layer: G }))
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G }))
    const run = (await runOf(e))!
    expect(run.undoneChanges?.map(u => u.memoryId)).toEqual(['mem_a'])
    expect(run.names).not.toHaveProperty('mem_a')
  })

  it('下钻补写的一条单撤后重取：只由下钻那一行写已撤销，不进撤过的项', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRename(e)
    await e.decisions.recordDrillReport('pd_run', {
      drills: 1, archivedSessionsRead: 0, unreadable: [], proposals: [],
      filled: [{ memoryId: 'mem_a', gap: 'missing-basis', kind: 'refine', opId: 'o_rename', excerpts: [] }],
    })
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: renameOp(entry) }))
    const run = (await runOf(e))!
    expect(run.drill?.filled[0]).toMatchObject({ opId: 'o_rename', isUndone: true })
    expect(run.undoneChanges ?? []).toEqual([])
    expect(run.changes.map(c => c.memoryId)).toEqual(['mem_c'])
  })

  it('回看补记写下的一条单撤后重取：只由补记那一行写已撤销，不进撤过的项', async () => {
    const e = env({ withDreams: true })
    const entry = await seedRun(e, { review: true })
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: opOf(entry, 'g1') }))
    const run = (await runOf(e))!
    expect(run.review?.items[0]).toMatchObject({ id: 'r1', isUndone: true })
    expect(run.undoneChanges ?? []).toEqual([])
  })

  it('采纳过的下钻稿单撤后重取：只由稿那一行写已撤销，不进撤过的项', async () => {
    const e = env({ withDreams: true })
    await seedRename(e)
    const a = (await e.store.get('mem_a', {}))!
    await e.decisions.recordDrillReport('pd_run', {
      drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [],
      proposals: [{
        id: 'pd_run:drill:1', state: 'open', memoryId: 'mem_a', gap: 'missing-basis', kind: 'refine', content: '甲的正文。依据：对话里说过。', reason: '对话里说过',
        excerpts: [], basis: basisOf(a), expect: { content: a.content },
      }],
    })
    const [out] = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_run', itemId: 'pd_run:drill:1', source: 'drill' }] })).reviewDrafts!
    expect(out?.outcome).toBe('adopted')
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: out!.receiptOp! }))
    const run = (await runOf(e))!
    expect(run.drill?.proposals[0]).toMatchObject({ receiptOp: out!.receiptOp, isUndone: true })
    expect(run.undoneChanges ?? []).toEqual([])
  })
})

/** 账本表：往条目上多记撤过的项的那次写入，shouldFail 为真时抛错（模拟写入段里写不进去）。 */
function failingUndoneNotes(shouldFail: () => boolean): (table: PendingTable) => PendingTable {
  return failingPuts((prev, next) => (next.undoneChanges?.length ?? 0) > (prev?.undoneChanges?.length ?? 0) && shouldFail())
}

/** 账本表的其余方法原样转给真表，只拦 isFailing 为真的那几次 put。 */
function failingPuts(isFailing: (prev: PendingDecision | undefined, next: PendingDecision) => boolean): (table: PendingTable) => PendingTable {
  return table => new Proxy(table, {
    get(target, key, receiver) {
      if (key !== 'put') {
        const value: unknown = Reflect.get(target, key, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
      return async (id: string, value: PendingDecision) => {
        if (isFailing(await target.get(id), value)) throw new Error('账本写不进去')
        return target.put(id, value)
      }
    },
  })
}
