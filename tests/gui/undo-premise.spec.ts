import { describe, expect, it } from 'vitest'
import { chmod } from 'node:fs/promises'
import { env, err, ok, NOW, OTHER_WS, registry, SESSION_WS } from '../helpers/gui-command-env.ts'
import { candidate, record } from '../helpers/record.ts'
import { deletedViewSchema, libraryViewSchema } from '../../src/gui/contract.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { workspaceLabel } from '../../src/tools/workspace-gate.ts'
import { premiseDigest } from '../../src/links.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import type { Scope } from '../../src/scope.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { scanFingerprint, scopeKeyOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { mergePlan, splitPlan } from '../../src/governance/changeset-plans.ts'

// 前提挡撤销：撤销会让一条记忆现在这一版对不上（依据指纹变了、不在用了、搬到依赖方够不着的地方），
// 而有在用的记忆把这一版记成了依据，就拒绝撤销。走 /memory 命令处理器，真实临时目录和侧表。

const G = { kind: 'global' } as const
const WS = { kind: 'workspace', workspacePath: SESSION_WS } as const
type Env = ReturnType<typeof env>

/** 记忆查看里这条的卡片（直接改要带它的修改时间和摘要）。 */
async function baseOf(e: Env, id: string) {
  ok(await e.run({ cmd: 'refresh-views' }))
  const card = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items).find(m => m.id === id)!
  return { updatedAt: card.updatedAt, digest: card.digest! }
}

/** 新建一条依赖方：把 target 此刻（at 那一份）的这一版记成依据。 */
async function dependOn(e: Env, id: string, name: string, target: string, at: Scope, own: Partial<{ scope: 'workspace'; workspacePath: string }> = {}) {
  const t = (await e.store.get(target, at))!
  await e.store.create(record({ id, name, content: `${name}的正文`, premises: [{ id: target, digest: premiseDigest(t) }], ...own }))
}

const quiet = { info() {}, warn() {}, error() {} }

/**
 * 记忆梦境的一次运行：按给的操作应用变更集，返回条目上的回执 op（按做的先后）。
 * 回执都标成采纳稿留下的（撤销只收采纳稿的回执，见 helpers/adopted-ops.ts），这里测的是前提这道检查。
 * 整批撤销已拿掉：要测「按撤完后的样子算」跨几条回执的，把这几条放进同一组、按 op 撤（连同整组）。
 */
async function dreamsRun(e: Env, ops: ChangeOp[], entryId = 'pd_run'): Promise<string[]> {
  await e.decisions.addDreamsRun(entryId, { summary: '梦境', workspace: 'global' }, NOW)
  await applyChangeset(ops, { entryId, by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  const receiptOps = ((await e.decisions.listSettled()).find(d => d.id === entryId)?.changes ?? []).map(c => c.op)
  await markAdopted(e.decisions, entryId, receiptOps)
  return receiptOps
}

/** 放进同一组的操作（梦境的组按 op 撤时整组一起撤，跨几条回执按整组撤完后的样子算）。 */
const inGroup = (ops: ChangeOp[], group = 'g1'): ChangeOp[] => ops.map(op => ({ ...op, group }))

/** 对一条现有记忆的改写操作（依据按 m 的样子）。 */
function editOp(id: string, m: MemoryRecord, patch: ChangeOp['patch'], expect: ChangeOp['expect']): ChangeOp {
  return { id, kind: 'edit', memoryId: m.id, scopeKey: scopeKeyOf(m), basis: [{ memoryId: m.id, scopeKey: scopeKeyOf(m), fingerprint: scanFingerprint(m) }], patch, expect }
}

/** 梦境把 mem_x（全局）的正文从「用 tsc 构建。」改成「用 tsup 构建。」，返回回执 op。 */
async function dreamsEditX(e: Env): Promise<string> {
  await e.store.create(record({ id: 'mem_x', name: '构建', summary: '构建方式', content: '用 tsc 构建。' }))
  const x = (await e.store.get('mem_x', G))!
  const [op] = await dreamsRun(e, [editOp('o1', x, { content: '用 tsup 构建。' }, { content: x.content })])
  return op!
}

/**
 * 测试钩子：反向查询第一次查 id 之后（预检读完），插进一次保存，新建依赖方 y 把 id 此刻的版本记成依据。
 * 预检看不到 y，写入段里的复核看得到。
 */
function saveDependentAfterPrecheck(e: Env, id: string) {
  const indexed = e.store.indexedLinksTo.bind(e.store)
  let isArmed = true
  e.store.indexedLinksTo = async (target, scope) => {
    const found = await indexed(target, scope)
    if (isArmed && target === id) {
      isArmed = false
      await dependOn(e, 'mem_y', '刚记下的决定', id, G)
    }
    return found
  }
}

/** 模型用 memory_save 改写、替代（本项目会话）。 */
async function modelSave(e: Env, input: Parameters<typeof runSavePipeline>[0]) {
  return await runSavePipeline(input, { store: e.store, registry, workspacePath: SESSION_WS, session: { id: 'sess-1', lastSeq: 1 }, snapshots: e.snapshots, decisions: e.decisions, callId: 'call-1' })
}

/** 对话卡视图里这条记忆的那次改写或替代。 */
async function modelChangeOf(e: Env, memoryId: string) {
  ok(await e.run({ cmd: 'refresh-views' }))
  return (libraryViewSchema.parse(await e.readView('library')).modelChanges ?? []).find(c => c.memoryId === memoryId)!
}

/** 直接改 mem_x（全局）的正文，返回这次处理的账本条目 id。 */
async function editX(e: Env): Promise<string> {
  await e.store.create(record({ id: 'mem_x', name: '包管理', summary: '用 npm', content: '项目用 npm。' }))
  const r = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: G, base: await baseOf(e, 'mem_x'), content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: [] }))
  return r.decisionId!
}

describe('快照引擎：直接改', () => {
  it('直接改 x 之后，y 把 x 的新版记成依据：撤销被拒，原因是 premise、带 y 的名称；x 不变，y 的依据仍对得上', async () => {
    const e = env()
    const decisionId = await editX(e)
    await dependOn(e, 'mem_y', '依赖 x 的决定', 'mem_x', G)

    const body = err(await e.run({ cmd: 'undo', decisionId }))
    expect(body.code).toBe('stale')
    expect(body.undoBlock).toEqual({ memoryId: 'mem_x', reason: 'premise', dependents: [{ id: 'mem_y', name: '依赖 x 的决定' }], dependentCount: 1 })
    expect(body.detail).toContain('撤销会让它的依据对不上')
    const x = (await e.store.get('mem_x', G))!
    expect(x.content).toBe('项目用 pnpm。')
    expect((await e.store.get('mem_y', G))!.premises).toEqual([{ id: 'mem_x', digest: premiseDigest(x) }])
  })
})

describe('依赖方名称遮密钥', () => {
  it('依赖方名称里带高危密钥（手改文件写进去的）：撤销结果的依赖方名称和原话里都遮成占位，看不到明文', async () => {
    const e = env()
    const decisionId = await editX(e)
    await dependOn(e, 'mem_y', `部署 ${FAKE_SECRET.sk}`, 'mem_x', G)

    const body = err(await e.run({ cmd: 'undo', decisionId }))
    expect(body.undoBlock).toMatchObject({ reason: 'premise', dependents: [{ id: 'mem_y', name: `部署 ${SECRET_MASK}` }] })
    expect(body.detail).toContain(`部署 ${SECRET_MASK}`)
    expect(JSON.stringify(body)).not.toContain(FAKE_SECRET.sk)
  })
})

describe('快照引擎：不该挡的不挡', () => {
  it('直接改 x 之后，y 记的是 x 的旧版：撤销成功', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '包管理', summary: '用 npm', content: '项目用 npm。' }))
    await dependOn(e, 'mem_y', '依赖 x 旧版的决定', 'mem_x', G)
    const r = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: G, base: await baseOf(e, 'mem_x'), content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: [] }))

    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect((await e.store.get('mem_x', G))!.content).toBe('项目用 npm。')
  })

  it('只改了 x 的标签，y 在处理之前就记了 x 的依据：撤销成功', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '包管理', summary: '用 npm', content: '项目用 npm。', tags: ['旧'] }))
    await dependOn(e, 'mem_y', '依赖 x 的决定', 'mem_x', G)
    const r = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: G, base: await baseOf(e, 'mem_x'), content: '项目用 npm。', name: '包管理', summary: '用 npm', tags: ['新'] }))

    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect((await e.store.get('mem_x', G))!.tags).toEqual(['旧'])
  })

  it('移到项目之前，y 已把 x 记成依据：撤销移到项目成功，x 回到全局', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '本仓用 pnpm', content: '装依赖用 pnpm' }))
    await dependOn(e, 'mem_y', '依赖 x 的决定', 'mem_x', G, { scope: 'workspace', workspacePath: SESSION_WS })
    const r = ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_x', workspacePath: SESSION_WS }))

    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect(await e.store.get('mem_x', G)).toMatchObject({ scope: 'global', status: 'active' })
  })

  it('y 已软删：不挡撤销', async () => {
    const e = env()
    const decisionId = await editX(e)
    await dependOn(e, 'mem_y', '依赖 x 的决定', 'mem_x', G)
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_y', layer: G }))

    ok(await e.run({ cmd: 'undo', decisionId }))
    expect((await e.store.get('mem_x', G))!.content).toBe('项目用 npm。')
  })

  it('y 被取代、只存在于归档里：不挡撤销', async () => {
    const e = env()
    const decisionId = await editX(e)
    await dependOn(e, 'mem_y', '依赖 x 的决定', 'mem_x', G)
    await e.store.update({ id: 'mem_y' }, c => ({ ...c, status: 'superseded' }), G)
    await e.store.maintain(G)
    expect((await e.store.locate('mem_y', G))!.filePath).toContain('.archive')

    ok(await e.run({ cmd: 'undo', decisionId }))
    expect((await e.store.get('mem_x', G))!.content).toBe('项目用 npm。')
  })
})

describe('快照引擎：提升为全局', () => {
  it('提升 x 后，另一个项目的 y 把全局 x 记成依据：撤销提升被拒，原因是 premise，x 留在全局', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '己', content: '项目约定', scope: 'workspace', workspacePath: SESSION_WS }))
    const r = ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_x', layer: WS }))
    await dependOn(e, 'mem_y', '别的项目的决定', 'mem_x', G, { scope: 'workspace', workspacePath: OTHER_WS })

    const body = err(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect(body.undoBlock).toMatchObject({ memoryId: 'mem_x', reason: 'premise', dependents: [{ id: 'mem_y', name: '别的项目的决定' }], dependentCount: 1 })
    expect(await e.store.get('mem_x', G)).toMatchObject({ scope: 'global', status: 'active' })
  })

  it('项目 A 的 y 把 x 记成依据，然后提升 x：撤销提升成功，x 回到 A', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '己', content: '项目约定', scope: 'workspace', workspacePath: SESSION_WS }))
    await dependOn(e, 'mem_y', '本项目的决定', 'mem_x', WS, { scope: 'workspace', workspacePath: SESSION_WS })
    const r = ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_x', layer: WS }))

    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect(await e.store.get('mem_x', WS)).toMatchObject({ scope: 'workspace', workspacePath: SESSION_WS, status: 'active' })
  })

  it('提升 x 后，全局的 y 把全局 x 记成依据：撤销提升被拒', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '己', content: '项目约定', scope: 'workspace', workspacePath: SESSION_WS }))
    const r = ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_x', layer: WS }))
    await dependOn(e, 'mem_y', '全局的决定', 'mem_x', G)

    expect(err(await e.run({ cmd: 'undo', decisionId: r.decisionId! })).undoBlock).toMatchObject({ reason: 'premise', dependentCount: 1 })
  })
})

describe('预检通过之后、写回之前记下的依据：写入段里复核拦下', () => {
  it('快照引擎：撤销回 premise，x 不变', async () => {
    const e = env()
    const decisionId = await editX(e)
    saveDependentAfterPrecheck(e, 'mem_x')

    expect(err(await e.run({ cmd: 'undo', decisionId })).undoBlock).toMatchObject({ memoryId: 'mem_x', reason: 'premise', dependents: [{ id: 'mem_y' }] })
    expect((await e.store.get('mem_x', G))!.content).toBe('项目用 pnpm。')
  })

  it('快照引擎的撤销提升：撤销回 premise，x 留在全局', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '己', content: '项目约定', scope: 'workspace', workspacePath: SESSION_WS }))
    const r = ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_x', layer: WS }))
    saveDependentAfterPrecheck(e, 'mem_x')

    expect(err(await e.run({ cmd: 'undo', decisionId: r.decisionId! })).undoBlock).toMatchObject({ memoryId: 'mem_x', reason: 'premise', dependents: [{ id: 'mem_y' }] })
    expect(await e.store.get('mem_x', G)).toMatchObject({ scope: 'global', status: 'active' })
  })

  it('回执引擎：按 op 撤，第一条就复核不过，回 premise，x 不变', async () => {
    const e = env({ withDreams: true })
    const op = await dreamsEditX(e)
    saveDependentAfterPrecheck(e, 'mem_x')

    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op })).undoBlock).toEqual({ op, memoryId: 'mem_x', reason: 'premise', dependents: [{ id: 'mem_y', name: '刚记下的决定' }], dependentCount: 1 })
    expect((await e.store.get('mem_x', G))!.content).toBe('用 tsup 构建。')
  })

  it('回执引擎：同一组里前面已撤过一条时停在 kept-third-party，已撤的那条保持已撤，x 不变', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_x', name: '构建', summary: '构建方式', content: '用 tsc 构建。' }))
    await e.store.create(record({ id: 'mem_a', name: '发布', summary: '发布方式', content: '用 npm 发布。' }))
    const [x, a] = [(await e.store.get('mem_x', G))!, (await e.store.get('mem_a', G))!]
    // 同一组按 op 撤时逆序撤：先撤 a，再撤 x
    const [op] = await dreamsRun(e, inGroup([editOp('o1', x, { content: '用 tsup 构建。' }, { content: x.content }), editOp('o2', a, { content: '用 pnpm 发布。' }, { content: a.content })]))
    saveDependentAfterPrecheck(e, 'mem_x')

    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op })).undoBlock).toMatchObject({ memoryId: 'mem_x', reason: 'kept-third-party' })
    expect((await e.store.get('mem_a', G))!.content).toBe('用 npm 发布。')
    expect((await e.store.get('mem_x', G))!.content).toBe('用 tsup 构建。')
  })
})

describe('回执引擎：记忆梦境', () => {
  it('梦境改了 x，y 把 x 的新版记成依据：按 op 撤被拒，原因是 premise；整批请求回参数不合法；x 不变', async () => {
    const e = env({ withDreams: true })
    const op = await dreamsEditX(e)
    await dependOn(e, 'mem_y', '依赖 x 的决定', 'mem_x', G)

    const block = { op, memoryId: 'mem_x', reason: 'premise', dependents: [{ id: 'mem_y', name: '依赖 x 的决定' }], dependentCount: 1 }
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op })).undoBlock).toEqual(block)
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' })).code).toBe('invalid-args')
    expect((await e.store.get('mem_x', G))!.content).toBe('用 tsup 构建。')
  })

  it('梦境新建的 n 被 y 记成依据：撤这一组被拒（撤销会让 n 不在用），n 还在用', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_x', name: '构建和发布', content: '用 tsc 构建，用 npm 发布。' }))
    const x = (await e.store.get('mem_x', G))!
    let n = 0
    const [op] = await dreamsRun(e, splitPlan({ group: 'g1', original: x, drafts: [{ name: '构建', summary: '用 tsc', content: '用 tsc 构建。', tags: [] }, { name: '发布', summary: '用 npm', content: '用 npm 发布。', tags: [] }], newId: () => `mem_n${++n}` }))
    await dependOn(e, 'mem_y', '依赖构建的决定', 'mem_n1', G)

    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op })).undoBlock).toMatchObject({ memoryId: 'mem_n1', reason: 'premise', dependentCount: 1 })
    expect((await e.store.get('mem_n1', G))!.status).toBe('active')
  })

  it('同一组里同一条记忆先改正文、后只改标签，y 记的是现在这一版：撤这一组被拒（按整组撤完后的样子算，不只看最后一条）', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_x', name: '构建', summary: '构建方式', content: '用 tsc 构建。', tags: ['a'] }))
    const x = (await e.store.get('mem_x', G))!
    const mid = { ...x, content: '用 tsup 构建。' }
    const [op] = await dreamsRun(e, inGroup([editOp('o1', x, { content: mid.content }, { content: x.content }), editOp('o2', mid, { tags: ['b'] }, { tags: ['a'] })]))
    await dependOn(e, 'mem_y', '依赖现在的', 'mem_x', G)

    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op })).undoBlock).toMatchObject({ memoryId: 'mem_x', reason: 'premise' })
    expect((await e.store.get('mem_x', G))!.content).toBe('用 tsup 构建。')
  })

  it('同一组里同一条记忆先改正文、后只改标签，预检之后 y 才记下现在这一版：写入段里的复核同样按整组撤完后的样子算，撤这一组被拒', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_x', name: '构建', summary: '构建方式', content: '用 tsc 构建。', tags: ['a'] }))
    const x = (await e.store.get('mem_x', G))!
    const mid = { ...x, content: '用 tsup 构建。' }
    const [op] = await dreamsRun(e, inGroup([editOp('o1', x, { content: mid.content }, { content: x.content }), editOp('o2', mid, { tags: ['b'] }, { tags: ['a'] })]))
    saveDependentAfterPrecheck(e, 'mem_x')

    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op })).undoBlock).toMatchObject({ memoryId: 'mem_x', reason: 'premise' })
    expect((await e.store.get('mem_x', G))!).toMatchObject({ content: '用 tsup 构建。', tags: ['b'] })
  })

  it('x 在同一组里先被改、后被并，y 记的是改过之后、并之前的中间版本：撤这一组不被挡，按整组撤完后的样子算', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_x', name: '构建', summary: '构建方式', content: '用 tsc 构建。', tags: [] }))
    await e.store.create(record({ id: 'mem_l', name: '打包', summary: '打包方式', content: '用 rollup 打包。', tags: [] }))
    const [x, l] = [(await e.store.get('mem_x', G))!, (await e.store.get('mem_l', G))!]
    const middle = { ...x, content: '用 tsup 构建。' }
    // 同一组的两步分两次应用，并的那一步按改过之后现读的 x 出操作；两次的回执都记在 g1 里，按 op 撤时整组一起撤
    const [op] = await dreamsRun(e, inGroup([editOp('o1', x, { content: middle.content }, { content: x.content })]))
    await applyChangeset(mergePlan({ group: 'g1', keeper: (await e.store.get('mem_x', G))!, merged: [l], fused: { name: '构建和打包', summary: '构建打包方式', content: '用 tsup 构建和打包。', tags: [] } }),
      { entryId: 'pd_run', by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
    expect((await e.decisions.listSettled()).find(d => d.id === 'pd_run')!.changes!.map(c => c.group)).toEqual(['g1', 'g1', 'g1'])
    expect((await e.store.get('mem_x', G))!.content).toBe('用 tsup 构建和打包。')
    await e.store.create(record({ id: 'mem_y', name: '依赖中间版本的决定', content: '因为 tsup', premises: [{ id: 'mem_x', digest: premiseDigest(middle) }] }))

    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: op! }))
    expect((await e.store.get('mem_x', G))!.content).toBe('用 tsc 构建。')
    expect((await e.store.get('mem_l', G))!.status).toBe('active')
  })
})

describe('入口对照：其余撤销入口同样过这道检查', () => {
  /** 冲突卡（全局 mem_a、mem_b）按融合方案处理：mem_a 改成融合稿，mem_b 软删。返回卡的 id。 */
  async function mergeByProposal(e: Env): Promise<string> {
    await e.store.create(record({ id: 'mem_a', name: '甲', content: '用 pnpm', summary: '甲摘要' }))
    await e.store.create(record({ id: 'mem_b', name: '乙', content: '用 npm', summary: '乙摘要' }))
    const pair = [(await e.store.get('mem_a', G))!, (await e.store.get('mem_b', G))!]
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: pair.map(workspaceLabel), summary: '包管理器矛盾', fingerprint: conflictFingerprint(pair) }, 2)
    ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: (await e.decisions.get(entry.id))!.suggestion!.id }))
    expect((await e.store.get('mem_a', G))!.content).toBe(FUSED.content)
    return entry.id
  }
  const FUSED = { content: '前端仓用 pnpm，脚本仓用 npm', summary: '按仓库选包管理器', name: '包管理器按仓库选', tags: ['包管理器'] }
  const fusing = () => env({ llm: { model: 'deepseek-v4-flash', complete: async () => JSON.stringify({ action: 'merge', ...FUSED, reason: '两条各有适用范围' }) } })
  const premiseOn = (memoryId: string, name: string) => ({ memoryId, reason: 'premise', dependents: [{ id: 'mem_y', name }], dependentCount: 1 })

  it('整理所选：改写过 x 之后 y 把 x 的新版记成依据，撤销被拒，原因是 premise，x 不变', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '包管理', summary: '用 npm', content: '项目用 npm。' }))
    const r = ok(await e.run({ cmd: 'apply-edits', ops: [{ kind: 'edit', memoryId: 'mem_x', layer: G, base: await baseOf(e, 'mem_x'), name: '包管理', summary: '用 pnpm', content: '项目用 pnpm。', tags: [] }], keep: [] }))
    await dependOn(e, 'mem_y', '依赖 x 的决定', 'mem_x', G)

    expect(err(await e.run({ cmd: 'undo', decisionId: r.decisionId! })).undoBlock).toMatchObject(premiseOn('mem_x', '依赖 x 的决定'))
    expect((await e.store.get('mem_x', G))!.content).toBe('项目用 pnpm。')
  })

  it('冲突按方案：融合之后 y 把保留方的融合稿记成依据，撤销被拒，原因是 premise，融合稿不变', async () => {
    const e = fusing()
    const decisionId = await mergeByProposal(e)
    await dependOn(e, 'mem_y', '依赖融合稿的决定', 'mem_a', G)

    expect(err(await e.run({ cmd: 'undo', decisionId })).undoBlock).toMatchObject(premiseOn('mem_a', '依赖融合稿的决定'))
    expect([(await e.store.get('mem_a', G))!.content, (await e.store.get('mem_b', G))!.status]).toEqual([FUSED.content, 'deleted'])
  })

  it('最近删除的「撤销本次融合」：被并入的那条在最近删除里，y 把保留方的融合稿记成依据，撤销被拒，原因是 premise', async () => {
    const e = fusing()
    const decisionId = await mergeByProposal(e)
    await dependOn(e, 'mem_y', '依赖融合稿的决定', 'mem_a', G)
    ok(await e.run({ cmd: 'refresh-views' }))
    const { cause } = deletedViewSchema.parse(await e.readView('deleted')).items.find(i => i.memory.id === 'mem_b')!
    expect(cause?.decisionId).toBe(decisionId)

    expect(err(await e.run({ cmd: 'undo', decisionId: cause!.decisionId, snapshotId: cause!.snapshotId })).undoBlock).toMatchObject(premiseOn('mem_a', '依赖融合稿的决定'))
    expect((await e.store.get('mem_b', G))!.status).toBe('deleted')
  })

  it('并成版本：撤销只让旧的那条回到在用、内容不变，y 在处理之前就把旧的那条记成依据，撤销照常成功', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: '端口', content: '服务监听 8100' }))
    await e.store.create(record({ id: 'mem_b', name: '端口', content: '服务监听 8200' }))
    await dependOn(e, 'mem_y', '依赖旧端口的决定', 'mem_a', G)
    const pair = [(await e.store.get('mem_a', G))!, (await e.store.get('mem_b', G))!]
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '端口变了', fingerprint: conflictFingerprint(pair) }, 1)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b' }))
    expect((await e.store.get('mem_a', G))!.status).not.toBe('active')

    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect([(await e.store.get('mem_a', G))!.status, (await e.store.get('mem_b', G))!.content]).toEqual(['active', '服务监听 8200'])
  })

  it('对话卡的改写：模型改写 x 之后 y 把新版记成依据，撤销被拒，原因是 premise，x 不变', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_r', name: '名-mem_r', content: '改前的内容', scope: 'workspace', workspacePath: SESSION_WS }))
    await modelSave(e, candidate({ scope: 'workspace', force: true, action: 'update', change: 'correct', id: 'mem_r', name: '名-mem_r', content: '模型改写后的' }))
    await dependOn(e, 'mem_y', '依赖改写的决定', 'mem_r', WS, { scope: 'workspace', workspacePath: SESSION_WS })
    const change = await modelChangeOf(e, 'mem_r')

    expect(err(await e.run({ cmd: 'undo', decisionId: change.decisionId })).undoBlock).toMatchObject(premiseOn('mem_r', '依赖改写的决定'))
    expect((await e.store.get('mem_r', WS))!.content).toBe('模型改写后的')
  })

  it('对话卡的替代：撤销只让旧的那条回到在用、内容不变，y 在替代之前就把旧的那条记成依据，撤销照常成功', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_o', name: '旧说法', content: '旧说法', scope: 'workspace', workspacePath: SESSION_WS }))
    await dependOn(e, 'mem_y', '依赖旧说法的决定', 'mem_o', WS, { scope: 'workspace', workspacePath: SESSION_WS })
    const saved = await modelSave(e, candidate({ scope: 'workspace', name: '新说法', content: '完全不同的新说法', supersedes: ['mem_o'] }))
    if (saved.kind !== 'saved') throw new Error(saved.kind)
    expect((await e.store.get('mem_o', WS))!.status).toBe('superseded')
    const change = await modelChangeOf(e, 'mem_o')

    ok(await e.run({ cmd: 'undo', decisionId: change.decisionId }))
    expect([(await e.store.get('mem_o', WS))!.status, (await e.store.get(saved.record.id, WS))!.status]).toEqual(['active', 'active'])
  })
})

describe('反向查询读不全', () => {
  it.skipIf(!canDenyAccess)('x 是全局记忆，某个项目目录读不出：撤销被拒，原因是 unreadable 不是 premise，文案点名那个目录；x 不变', async () => {
    const e = env()
    const decisionId = await editX(e)
    await e.store.create(record({ id: 'mem_o', name: '别的项目的记忆', scope: 'workspace', workspacePath: OTHER_WS }))
    const dir = (await e.store.listWorkspaceDirs()).entries.find(d => d.workspacePath === OTHER_WS)!.dir
    await chmod(dir, 0o000)
    try {
      const body = err(await e.run({ cmd: 'undo', decisionId }))
      expect(body.undoBlock).toEqual({ memoryId: 'mem_x', reason: 'unreadable', path: dir })
      expect(body.detail).toContain(dir)
    } finally {
      await chmod(dir, 0o755)
    }
    expect((await e.store.get('mem_x', G))!.content).toBe('项目用 pnpm。')
  })

  it('x 是本项目的记忆，不相干的项目目录读不出：指向它的只可能在本项目里，撤销照常成功', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '包管理', summary: '用 npm', content: '项目用 npm。', scope: 'workspace', workspacePath: SESSION_WS }))
    const r = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: WS, base: await baseOf(e, 'mem_x'), content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: [] }))
    await e.store.create(record({ id: 'mem_o', name: '别的项目的记忆', scope: 'workspace', workspacePath: OTHER_WS }))
    const dir = (await e.store.listWorkspaceDirs()).entries.find(d => d.workspacePath === OTHER_WS)!.dir
    await chmod(dir, 0o000)
    try {
      ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    } finally {
      await chmod(dir, 0o755)
    }
    expect((await e.store.get('mem_x', WS))!.content).toBe('项目用 npm。')
  })
})
