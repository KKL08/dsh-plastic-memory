import { describe, expect, it } from 'vitest'
import { env, err, ok, NOW, registry, SESSION_WS } from '../helpers/gui-command-env.ts'
import { candidate, record } from '../helpers/record.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import { executeSnapshotTool } from '../../src/tools/snapshot.ts'
import { isBasisCurrent } from '../../src/governance/decisions.ts'
import { libraryViewSchema } from '../../src/gui/contract.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { applyChangeset, settleOpenGroups } from '../../src/tools/changeset.ts'
import { basisOf, scanFingerprint, scopeKeyOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { mergePlan, splitPlan } from '../../src/governance/changeset-plans.ts'
import { premiseDigest } from '../../src/links.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'

// 撤销的「动过」口径：之后只改注入档位不算动过（处理本身没改档位时撤销保留当前档位），改了关联、前提、取代或上锁算动过。
// 走 /memory 命令处理器，真实临时目录和侧表。

const G = { kind: 'global' } as const
const WS = { kind: 'workspace', workspacePath: SESSION_WS } as const
type Env = ReturnType<typeof env>

/** 记忆查看里这条的卡片（直接改要带它的修改时间和摘要）。 */
async function baseOf(e: Env, id: string) {
  ok(await e.run({ cmd: 'refresh-views' }))
  const card = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items).find(m => m.id === id)!
  return { updatedAt: card.updatedAt, digest: card.digest! }
}

const quiet = { info() {}, warn() {}, error() {} }

/**
 * 记忆梦境的一次运行：按给的操作应用变更集，返回条目上的回执 op（按做的先后）。
 * 回执都标成采纳稿留下的（撤销只收采纳稿的回执，见 helpers/adopted-ops.ts），这里测的是「动过」口径；整批撤销已拿掉，按 op 撤。
 */
async function dreamsRun(e: Env, ops: ChangeOp[], entryId = 'pd_run'): Promise<string[]> {
  await e.decisions.addDreamsRun(entryId, { summary: '梦境', workspace: 'global' }, NOW)
  await applyChangeset(ops, { entryId, by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  const receiptOps = ((await e.decisions.listSettled()).find(d => d.id === entryId)?.changes ?? []).map(c => c.op)
  await markAdopted(e.decisions, entryId, receiptOps)
  return receiptOps
}

/** 按做的逆序一条一条按 op 撤（原来整批撤销一次撤完），每条都要撤成。 */
async function undoEach(e: Env, ops: readonly string[], entryId = 'pd_run') {
  for (const op of [...ops].reverse()) ok(await e.run({ cmd: 'undo', decisionId: entryId, op }))
}

/** 对一条现有记忆的改写操作（依据按它此刻的样子）。 */
function editOp(id: string, m: MemoryRecord, patch: ChangeOp['patch'], expect: ChangeOp['expect']): ChangeOp {
  return { id, kind: 'edit', memoryId: m.id, scopeKey: scopeKeyOf(m), basis: [{ memoryId: m.id, scopeKey: scopeKeyOf(m), fingerprint: scanFingerprint(m) }], patch, expect }
}

const setField = (e: Env, id: string, at: typeof G | typeof WS, patch: Partial<MemoryRecord>) =>
  e.store.update({ id }, c => ({ ...c, ...patch }), at)

describe('只改档位之后：四处撤销都能撤，档位保持当前值', () => {
  it('直接改之后只改了档位：撤销成功，内容回到改前，档位保持用户改的', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_x', name: '包管理', summary: '用 npm', content: '项目用 npm。' }))
    const r = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: G, base: await baseOf(e, 'mem_x'), content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: [] }))
    await setField(e, 'mem_x', G, { recall: 'unlisted' })

    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect(await e.store.get('mem_x', G)).toMatchObject({ content: '项目用 npm。', summary: '用 npm', recall: 'unlisted' })
  })
})

describe('只改档位之后（其余入口）', () => {
  it('移到项目之后只改了档位：撤销成功，搬回全局，档位保持用户改的', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_g', name: '本仓用 pnpm', content: '装依赖用 pnpm' }))
    const r = ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_g', workspacePath: SESSION_WS }))
    await setField(e, 'mem_g', WS, { recall: 'unlisted' })

    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect(await e.store.get('mem_g', G)).toMatchObject({ scope: 'global', recall: 'unlisted' })
    expect(await e.store.locate('mem_g', WS)).toBeUndefined()
  })

  it('提升为全局之后只改了档位：撤销成功，回到原项目，档位保持用户改的', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_m', name: '己', scope: 'workspace', workspacePath: SESSION_WS }))
    const r = ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_m', layer: WS }))
    await setField(e, 'mem_m', G, { recall: 'unlisted' })

    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect(await e.store.get('mem_m', WS)).toMatchObject({ scope: 'workspace', workspacePath: SESSION_WS, recall: 'unlisted' })
    expect(await e.store.locate('mem_m', G)).toBeUndefined()
  })

  it('梦境改写之后只改了档位：回执引擎撤销成功，内容回到改前，档位保持用户改的', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_z', name: '构建', summary: '用 tsc', content: '用 tsc 构建。' }))
    const z = (await e.store.get('mem_z', G))!
    const [op] = await dreamsRun(e, [editOp('o1', z, { content: '用 tsup 构建。' }, { content: z.content })])
    await setField(e, 'mem_z', G, { recall: 'unlisted' })

    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: op! }))
    expect(await e.store.get('mem_z', G)).toMatchObject({ content: '用 tsc 构建。', recall: 'unlisted' })
  })
})

describe('对话卡视图跟着换成撤销专用的比较', () => {
  it('模型改写之后只改了档位：视图显示能撤，撤销后内容回到改前、档位保持用户改的', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_r', name: '名-mem_r', content: '改前的内容', scope: 'workspace', workspacePath: SESSION_WS }))
    await runSavePipeline(
      candidate({ scope: 'workspace', force: true, action: 'update', change: 'correct', id: 'mem_r', name: '名-mem_r', content: '模型改写后的' }),
      { store: e.store, registry, workspacePath: SESSION_WS, session: { id: 'sess-1', lastSeq: 1 }, snapshots: e.snapshots, decisions: e.decisions, callId: 'call-1' },
    )
    await setField(e, 'mem_r', WS, { recall: 'unlisted' })
    ok(await e.run({ cmd: 'refresh-views' }))
    const [change] = libraryViewSchema.parse(await e.readView('library')).modelChanges ?? []
    expect(change).toMatchObject({ memoryId: 'mem_r', state: 'undoable' })

    ok(await e.run({ cmd: 'undo', decisionId: change!.decisionId }))
    expect(await e.store.get('mem_r', WS)).toMatchObject({ content: '改前的内容', recall: 'unlisted' })
  })
})

describe('版本共存：共用的指纹算法不变', () => {
  // 下面两个指纹是改动之前的算法对同一条记录算出的值，账本和处理建议里存的就是这种值。算法一变，升级前存的全对不上
  const STORED_EDIT_FINGERPRINT = 'f4b890f7f5a41d83878c3e6d616dfb551a92b9c2'
  const STORED_BASIS_FINGERPRINT = 'a4310ed706f782e07b32d4c4b888435e595d6db9'

  it('升级前存下的直接改条目，指纹里含档位：升级后照样能撤，撤完档位不变', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_p', name: '包管理', summary: '用 npm', content: '项目用 npm。', tags: ['构建'], recall: 'unlisted' }))
    const r = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_p', layer: G, base: await baseOf(e, 'mem_p'), content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: ['构建'] }))
    expect((await e.decisions.listSettled()).find(d => d.id === r.decisionId)?.fingerprint).toBe(STORED_EDIT_FINGERPRINT)

    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect(await e.store.get('mem_p', G)).toMatchObject({ content: '项目用 npm。', recall: 'unlisted' })
  })

  it('处理建议的依据记在带档位的记录上：升级后依据仍然对得上', () => {
    const rec = record({ id: 'mem_q', name: '构建', summary: '用 tsc', content: '用 tsc 构建。', tags: ['构建'], recall: 'unlisted' })
    const basis = { memories: [{ memoryId: 'mem_q', fingerprint: STORED_BASIS_FINGERPRINT, scopeKey: 'global' }] }
    expect(isBasisCurrent({ memoryIds: ['mem_q'] }, basis, [rec])).toBe(true)
  })
})

describe('之后改了关系或上了锁：两套引擎都判动过', () => {
  /** 处理之后别处对这条做的改动（处理本身都没动这些字段）。mem_o 是另一条在用的记忆。 */
  const laterChanges: Array<[string, (e: Env, id: string) => Promise<unknown>]> = [
    ['挂了关联', (e, id) => setField(e, id, G, { related: ['mem_o'] })],
    ['记了前提', async (e, id) => setField(e, id, G, { premises: [{ id: 'mem_o', digest: premiseDigest((await e.store.get('mem_o', G))!) }] })],
    ['原有前提的 id 不变、只换了摘要', (e, id) => setField(e, id, G, { premises: [{ id: 'mem_p', digest: '换过的摘要' }] })],
    ['记了取代', (e, id) => setField(e, id, G, { supersedes: ['mem_o'] })],
    ['上了锁', (e, id) => setField(e, id, G, { locked: true })],
  ]
  const seedOther = async (e: Env) => {
    await e.store.create(record({ id: 'mem_o', name: '另一条', content: '另一条的正文' }))
    await e.store.create(record({ id: 'mem_p', name: '原有的依据', content: '原有依据的正文' }))
  }
  /** 处理之前就记下的一条前提（指向 mem_p）。 */
  const ORIGINAL_PREMISE = { id: 'mem_p', digest: '处理前记下的摘要' }

  it.each(laterChanges)('快照引擎：直接改之后%s，撤销被拒，内容不变', async (_label, change) => {
    const e = env()
    await seedOther(e)
    await e.store.create(record({ id: 'mem_x', name: '包管理', summary: '用 npm', content: '项目用 npm。', premises: [ORIGINAL_PREMISE] }))
    const r = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: G, base: await baseOf(e, 'mem_x'), content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: [] }))
    await change(e, 'mem_x')

    expect(err(await e.run({ cmd: 'undo', decisionId: r.decisionId! })).code).toBe('stale')
    expect((await e.store.get('mem_x', G))!.content).toBe('项目用 pnpm。')
  })

  it.each(laterChanges)('回执引擎：梦境改写之后%s，按项撤销被拒（整批请求回参数不合法），内容不变', async (_label, change) => {
    const e = env({ withDreams: true })
    await seedOther(e)
    await e.store.create(record({ id: 'mem_z', name: '构建', summary: '用 tsc', content: '用 tsc 构建。', premises: [ORIGINAL_PREMISE] }))
    const z = (await e.store.get('mem_z', G))!
    const [op] = await dreamsRun(e, [editOp('o1', z, { content: '用 tsup 构建。' }, { content: z.content })])
    await change(e, 'mem_z')

    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' })).code).toBe('invalid-args')
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: op! })).code).toBe('stale')
    expect((await e.store.get('mem_z', G))!.content).toBe('用 tsup 构建。')
  })

  it('回执引擎：同一次运行里先改内容、再去掉一条关联、再改内容，逆序逐条撤都成功，关联回来，不因撤回后的顺序变了误挡', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_a', name: '甲', content: '甲的正文' }))
    await e.store.create(record({ id: 'mem_b', name: '乙', content: '乙的正文' }))
    await e.store.create(record({ id: 'mem_z', name: '构建', summary: '用 tsc', content: '用 tsc 构建。', related: ['mem_a', 'mem_b'] }))
    const z = (await e.store.get('mem_z', G))!
    const ops = await dreamsRun(e, [
      editOp('o1', z, { content: '用 tsup 构建。' }, { content: z.content }),
      { id: 'o2', kind: 'link', memoryId: 'mem_z', scopeKey: scopeKeyOf(z), basis: [basisOf(z)], links: { remove: { related: ['mem_a'] } } },
      editOp('o3', z, { summary: '用 tsup' }, { summary: z.summary }),
    ])
    expect((await e.store.get('mem_z', G))!.related).toEqual(['mem_b'])

    await undoEach(e, ops)
    const back = (await e.store.get('mem_z', G))!
    expect(back).toMatchObject({ content: '用 tsc 构建。', summary: '用 tsc' })
    expect([...back.related!].sort()).toEqual(['mem_a', 'mem_b'])
  })

  it('回执引擎：同一次运行里先挂关联、后改内容，逆序逐条撤都成功，挂上的关联去掉、原有的留着', async () => {
    const e = env({ withDreams: true })
    await seedOther(e)
    await e.store.create(record({ id: 'mem_a', name: '甲', content: '甲的正文' }))
    await e.store.create(record({ id: 'mem_z', name: '构建', summary: '用 tsc', content: '用 tsc 构建。', related: ['mem_a'] }))
    const z = (await e.store.get('mem_z', G))!
    const ops = await dreamsRun(e, [
      { id: 'o1', kind: 'link', memoryId: 'mem_z', scopeKey: scopeKeyOf(z), basis: [basisOf(z)], links: { add: { related: ['mem_o'] } } },
      editOp('o2', z, { content: '用 tsup 构建。' }, { content: z.content }),
    ])

    await undoEach(e, ops)
    expect(await e.store.get('mem_z', G)).toMatchObject({ content: '用 tsc 构建。', related: ['mem_a'] })
  })

  it('回执引擎：同一次运行里先挂一条前提（回执只记了 id）、再改内容，逆序逐条撤都成功，前提去掉', async () => {
    const e = env({ withDreams: true })
    await seedOther(e)
    await e.store.create(record({ id: 'mem_z', name: '构建', summary: '用 tsc', content: '用 tsc 构建。' }))
    const z = (await e.store.get('mem_z', G))!
    const ops = await dreamsRun(e, [
      { id: 'o1', kind: 'link', memoryId: 'mem_z', scopeKey: scopeKeyOf(z), basis: [basisOf(z)], links: { add: { premises: ['mem_o'] } } },
      editOp('o2', z, { content: '用 tsup 构建。' }, { content: z.content }),
    ])
    expect((await e.store.get('mem_z', G))!.premises?.map(p => p.id)).toEqual(['mem_o'])

    await undoEach(e, ops)
    const back = (await e.store.get('mem_z', G))!
    expect(back.content).toBe('用 tsc 构建。')
    expect(back.premises).toBeUndefined()
  })

  it('回执引擎：梦境拆出来的一条之后被上锁，撤这一组被拒，拆出来的还在用', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_x', name: '构建和发布', content: '用 tsc 构建，用 npm 发布。' }))
    const x = (await e.store.get('mem_x', G))!
    let n = 0
    const [op] = await dreamsRun(e, splitPlan({ group: 'g1', original: x, drafts: [{ name: '构建', summary: '用 tsc', content: '用 tsc 构建。', tags: [] }, { name: '发布', summary: '用 npm', content: '用 npm 发布。', tags: [] }], newId: () => `mem_n${++n}` }))
    await setField(e, 'mem_n1', G, { locked: true })

    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: op! })).code).toBe('stale')
    expect(await e.store.get('mem_n1', G)).toMatchObject({ status: 'active', locked: true })
    expect((await e.store.get('mem_x', G))!.status).toBe('deleted')
  })
})

describe('收拾中断的半个组不受「动过」口径影响', () => {
  it.each([
    ['挂了关联', (e: Env) => setField(e, 'mem_k', G, { related: ['mem_o'] })],
    ['被记成前提', async (e: Env) => e.store.create(record({ id: 'mem_y', name: '依赖保留方', content: '因为保留方', premises: [{ id: 'mem_k', digest: premiseDigest((await e.store.get('mem_k', G))!) }] }))],
  ] as const)('合并做到一半断了，收拾之前保留方%s：收拾照常把半个组撤回去，保留方回到合并前', async (_label, change) => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_o', name: '另一条', content: '另一条的正文' }))
    await e.store.create(record({ id: 'mem_k', name: '保留的', summary: '保留的摘要', content: '保留的正文', tags: [] }))
    await e.store.create(record({ id: 'mem_l', name: '并进来的', summary: '并进来的摘要', content: '并进来的正文', tags: [] }))
    const [k, l] = [(await e.store.get('mem_k', G))!, (await e.store.get('mem_l', G))!]
    const [keeperEdit] = mergePlan({ group: 'g1', keeper: k, merged: [l], fused: { name: '合起来的', summary: '合起来的摘要', content: '合起来的正文', tags: [] } })
    // 做完保留方那一步就断了：组的标记和这一步的回执留在条目上
    const closeGroup = e.decisions.closeGroup.bind(e.decisions)
    e.decisions.closeGroup = async () => {}
    await dreamsRun(e, [keeperEdit!])
    e.decisions.closeGroup = closeGroup
    expect((await e.store.get('mem_k', G))!.content).toBe('合起来的正文')
    await change(e)

    await settleOpenGroups({ store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet }, { by: 'gui' })
    expect((await e.store.get('mem_k', G))!.content).toBe('保留的正文')
    expect(await e.decisions.withOpenGroups()).toEqual([])
  })
})

describe('处理本身改了档位的', () => {
  /** 梦境把 mem_z 的档位改成 never，返回回执 op。 */
  async function setRecallRun(e: Env): Promise<string> {
    await e.store.create(record({ id: 'mem_z', name: '构建', summary: '用 tsc', content: '用 tsc 构建。', recall: 'always' }))
    const z = (await e.store.get('mem_z', G))!
    const [op] = await dreamsRun(e, [{ id: 'o1', kind: 'set-recall', memoryId: 'mem_z', scopeKey: scopeKeyOf(z), basis: [basisOf(z)], patch: { recall: 'never' }, expect: { recall: 'always' } }])
    expect((await e.store.get('mem_z', G))!.recall).toBe('never')
    return op!
  }

  it('梦境改档位那一项撤销后，档位回到原值', async () => {
    const e = env({ withDreams: true })
    const op = await setRecallRun(e)
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op }))
    expect((await e.store.get('mem_z', G))!.recall).toBe('always')
  })

  it('梦境改档位之后档位又被改过：算动过，撤销被拒，档位不变', async () => {
    const e = env({ withDreams: true })
    const op = await setRecallRun(e)
    await setField(e, 'mem_z', G, { recall: 'unlisted' })
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op })).code).toBe('stale')
    expect((await e.store.get('mem_z', G))!.recall).toBe('unlisted')
  })
})

describe('memory_snapshot restore 不在这条口径里', () => {
  it('拍快照之后只改了档位：按快照恢复照旧跳过这条，内容和档位都不动', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_s', name: '包管理', summary: '用 npm', content: '项目用 npm。' }))
    const deps = { store: e.store, snapshots: e.snapshots, now: () => NOW }
    const created = await executeSnapshotTool({ action: 'create', memoryIds: ['mem_s'] }, { workspacePath: undefined }, deps)
    if (created.kind !== 'created') throw new Error(created.kind)
    await setField(e, 'mem_s', G, { recall: 'unlisted' })

    const r = await executeSnapshotTool({ action: 'restore', snapshotId: created.snapshotId }, { workspacePath: undefined }, deps)
    expect(r).toMatchObject({ kind: 'restored', restored: [], skipped: ['mem_s'] })
    expect((await e.store.get('mem_s', G))!.recall).toBe('unlisted')
  })
})

describe('回执引擎：只撤一项、写入段里复核', () => {
  it('只撤前面那条改写：同一次运行后面给同一条挂的关联是这次处理自己写的，不算动过，撤销成功、关联还在', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_o', name: '另一条', content: '另一条的正文' }))
    await e.store.create(record({ id: 'mem_z', name: '构建', summary: '用 tsc', content: '用 tsc 构建。' }))
    const z = (await e.store.get('mem_z', G))!
    const [o1] = await dreamsRun(e, [
      editOp('o1', z, { content: '用 tsup 构建。' }, { content: z.content }),
      { id: 'o2', kind: 'link', memoryId: 'mem_z', scopeKey: scopeKeyOf(z), basis: [basisOf(z)], links: { add: { related: ['mem_o'] } } },
    ])

    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: o1! }))
    expect(await e.store.get('mem_z', G)).toMatchObject({ content: '用 tsc 构建。', related: ['mem_o'] })
  })

  it('预检读完之后、写入段之前别处挂了关联：写入段里复核拦下，撤销被拒，记录保持别处写下的样子，不出现内容是改前、关联是之后加的混合记录', async () => {
    const e = env({ withDreams: true })
    await e.store.create(record({ id: 'mem_o', name: '另一条', content: '另一条的正文' }))
    await e.store.create(record({ id: 'mem_z', name: '构建', summary: '用 tsc', content: '用 tsc 构建。' }))
    const z = (await e.store.get('mem_z', G))!
    const [op] = await dreamsRun(e, [editOp('o1', z, { content: '用 tsup 构建。' }, { content: z.content })])
    // 预检先读现状、再读改前快照：在第一次读快照时插进别处的一次写入，预检看到的还是挂关联之前的样子
    const get = e.snapshots.get.bind(e.snapshots)
    let isArmed = true
    e.snapshots.get = async (id: string) => {
      if (isArmed) {
        isArmed = false
        await setField(e, 'mem_z', G, { related: ['mem_o'] })
      }
      return get(id)
    }

    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: op! })).code).toBe('stale')
    expect(await e.store.get('mem_z', G)).toMatchObject({ content: '用 tsup 构建。', related: ['mem_o'] })
  })
})
