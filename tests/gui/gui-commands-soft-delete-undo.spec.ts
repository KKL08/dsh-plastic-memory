import { describe, expect, it } from 'vitest'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { basisOf } from '../../src/governance/changeset.ts'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { libraryViewSchema, type MemoryCommand } from '../../src/gui/contract.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { locateCopy, workspaceLabel } from '../../src/tools/workspace-gate.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import { allEntries, env, err, ok, NOW, SESSION_WS, seedPair } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 普通删除（进最近删除）留下已结清的撤销记录：软删期间撤销回「在最近删除里」，恢复后又能撤；彻底删除照旧整条清。
// 真实临时目录和侧表，走界面命令。

const G = { kind: 'global' } as const
const OWN = { kind: 'workspace', workspacePath: SESSION_WS } as const
const quiet = { info() {}, warn() {}, error() {} }
type Env = ReturnType<typeof env>

const get = async (e: Env, id: string) => (await e.store.get(id, {}))!
const settledIds = async (e: Env) => (await e.decisions.listSettled()).map(d => d.id)
/** 软删期间撤销被挡住：回 stale，原文说这条在最近删除里，原因（undoBlock）是 deleted、挡在 memoryId 这条。 */
const expectDeletedBlock = (body: { code: string; detail?: string; undoBlock?: { reason: string; memoryId: string } }, memoryId: string) => {
  expect(body.code).toBe('stale')
  expect(body.detail).toContain('在最近删除里')
  expect(body.undoBlock).toMatchObject({ memoryId, reason: 'deleted' })
}

/** 整理所选改过这几条（全局）的摘要：按变更集应用，带逐操作回执，记成 entryId。 */
async function editSummaries(e: Env, entryId: string, ids: readonly string[]): Promise<string> {
  await e.decisions.addChangeRun(entryId, { kind: 'edit', summary: `${ids.length} 条`, workspaces: ids.map(() => 'global'), memoryIds: [...ids] }, 'batch-edited', e.clock.now)
  const edit = (m: MemoryRecord) => ({
    id: `o-${entryId}-${m.id}`, kind: 'edit' as const, memoryId: m.id, scopeKey: 'global', basis: [basisOf(m)], patch: { summary: `${m.id} 新摘要` }, expect: { summary: m.summary },
  })
  const ops = await Promise.all(ids.map(async id => edit(await get(e, id))))
  await applyChangeset(ops, { entryId, by: 'user', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  await e.store.writeSection(() => e.decisions.finishChangeRun(entryId, { writes: [], workspaces: ids.map(() => 'global') }))
  // 之后的删除晚一分钟：最近删除的恢复取最近一份含它的快照，同一时刻拍的两份分不出先后
  e.clock.now += 60_000
  return entryId
}

/** 整理所选改过 a、b 两条的摘要。 */
async function batchEdit(e: Env): Promise<string> {
  for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id, summary: `${id} 摘要`, content: `${id} 正文。` }))
  return editSummaries(e, 'pd_x', ['mem_a', 'mem_b'])
}

describe('整理所选改过 x 之后把 x 软删', () => {
  it('已结清的整理条目还在；撤销回「在最近删除里」，什么都没改', async () => {
    const e = env()
    const id = await batchEdit(e)
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_b', layer: G }))
    expect(await settledIds(e)).toEqual([id])
    expectDeletedBlock(err(await e.run({ cmd: 'undo', decisionId: id })), 'mem_b')
    expect([(await get(e, 'mem_a')).summary, (await get(e, 'mem_b')).summary, (await get(e, 'mem_b')).status]).toEqual(['mem_a 新摘要', 'mem_b 新摘要', 'deleted'])
  })

  it('再把 x 从最近删除恢复：撤销成功，整批退回', async () => {
    const e = env()
    const id = await batchEdit(e)
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_b', layer: G }))
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_b', layer: G }))
    ok(await e.run({ cmd: 'undo', decisionId: id }))
    expect([(await get(e, 'mem_a')).summary, (await get(e, 'mem_b')).summary]).toEqual(['mem_a 摘要', 'mem_b 摘要'])
  })

  it('再从最近删除彻底删除 x：整理条目没了', async () => {
    const e = env()
    await batchEdit(e)
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_b', layer: G }))
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    expect(await allEntries(e)).toEqual([])
  })

  it('x 挂着一张未决的冲突卡：软删 x，这张卡照旧消失，整理条目留着', async () => {
    const e = env()
    const id = await batchEdit(e)
    await e.store.create(record({ id: 'mem_c', name: 'mem_c', summary: 'mem_c 摘要', content: 'mem_c 正文。' }))
    const pair = [await get(e, 'mem_b'), await get(e, 'mem_c')]
    const card = (await e.decisions.upsert({ memoryIds: ['mem_b', 'mem_c'], workspaces: pair.map(workspaceLabel), summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 2)).entry
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_b', layer: G }))
    expect(await e.decisions.get(card.id)).toBeUndefined()
    expect((await allEntries(e)).map(d => d.id)).toEqual([id])
  })
})

describe('一次 memory_forget 里一条软删、一条含密钥走硬删', () => {
  it('硬删那条涉及的已结清条目整条清，软删那条的留着', async () => {
    const e = env()
    for (const [id, content] of [['mem_p', 'p 正文。'], ['mem_s', `token ${FAKE_SECRET.sk}`]] as const) {
      await e.store.create(record({ id, name: id, summary: `${id} 摘要`, content }))
    }
    for (const id of ['mem_p', 'mem_s']) {
      const m = await get(e, id)
      await e.decisions.addChangeRun(`pd_${id}`, { kind: 'edit', summary: id, workspaces: ['global'], memoryIds: [id] }, 'batch-edited', NOW)
      const op = { id: `o-${id}`, kind: 'edit' as const, memoryId: id, scopeKey: 'global', basis: [basisOf(m)], patch: { summary: `${id} 新摘要` }, expect: { summary: m.summary } }
      await applyChangeset([op], { entryId: `pd_${id}`, by: 'user', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
      await e.store.writeSection(() => e.decisions.finishChangeRun(`pd_${id}`, { writes: [], workspaces: ['global'] }))
    }
    const r = await executeForget({ ids: ['mem_p', 'mem_s'], reason: '模型遗忘' }, { workspacePath: SESSION_WS }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions })
    expect(r).toMatchObject({ ok: true, hardDeleted: ['mem_s'] })
    expect(await settledIds(e)).toEqual(['pd_mem_p'])
  })
})

describe('软删挡住、恢复后能撤：其余种类', () => {
  const answering = (...answers: string[]): SemanticLlm => ({ model: 'deepseek-v4-flash', complete: async () => answers.shift() ?? '' })

  it('冲突融合：保留方软删时撤销回「在最近删除里」，恢复后撤销把两条退回', async () => {
    const draft = { content: '前端仓用 pnpm，脚本仓用 npm', summary: '按仓库选包管理器', name: '包管理器按仓库选', tags: ['包管理器'] }
    const e = env({ llm: answering(JSON.stringify({ action: 'merge', ...draft, reason: '两条各有适用范围' })) })
    await seedPair(e)
    const pair = await Promise.all(['mem_a', 'mem_b'].map(id => e.store.get(id, { workspacePath: SESSION_WS })))
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: (pair as MemoryRecord[]).map(workspaceLabel), summary: '包管理器矛盾', fingerprint: conflictFingerprint(pair as MemoryRecord[]) }, 2)
    ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
    const suggestion = (await e.decisions.get(entry.id))!.suggestion!
    e.clock.now = NOW + 1000
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: suggestion.id }))
    e.clock.now = NOW + 2000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_a', layer: G }))
    expectDeletedBlock(err(await e.run({ cmd: 'undo', decisionId: entry.id })), 'mem_a')
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_a', layer: G }))
    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect([(await get(e, 'mem_a')).content, (await get(e, 'mem_b')).status]).toEqual(['用 pnpm', 'active'])
  })

  it('修改：软删时撤销回「在最近删除里」，恢复后撤销回到改前', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', name: '发版流程', content: '旧正文', summary: '旧摘要' }))
    ok(await e.run({ cmd: 'refresh-views' }))
    const card = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items).find(m => m.id === 'mem_e')!
    e.clock.now = NOW + 1000
    const edited = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_e', layer: G, base: { updatedAt: card.updatedAt, digest: card.digest! }, content: '新正文', name: '发版流程', summary: '新摘要', tags: [] } as MemoryCommand))
    e.clock.now = NOW + 2000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_e', layer: G }))
    const body = err(await e.run({ cmd: 'undo', decisionId: edited.decisionId! }))
    expectDeletedBlock(body, 'mem_e')
    // 修改按快照恢复，没有逐操作回执：原因照带，不带 op
    expect(body.undoBlock).toEqual({ memoryId: 'mem_e', reason: 'deleted' })
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_e', layer: G }))
    ok(await e.run({ cmd: 'undo', decisionId: edited.decisionId! }))
    expect((await get(e, 'mem_e')).content).toBe('旧正文')
  })

  it('提升：全局那份软删时撤销回「在最近删除里」，恢复后撤销搬回项目', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_m', name: '己', scope: 'workspace', workspacePath: SESSION_WS }))
    e.clock.now = NOW + 1000
    const promoted = ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_m', layer: OWN }))
    e.clock.now = NOW + 2000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_m', layer: G }))
    expectDeletedBlock(err(await e.run({ cmd: 'undo', decisionId: promoted.decisionId! })), 'mem_m')
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_m', layer: G }))
    ok(await e.run({ cmd: 'undo', decisionId: promoted.decisionId! }))
    expect((await e.store.get('mem_m', { workspacePath: SESSION_WS }))).toMatchObject({ scope: 'workspace', status: 'active' })
  })

  it('移到项目：项目那份软删时撤销回「在最近删除里」，恢复后撤销搬回全局', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_v', name: '庚' }))
    e.clock.now = NOW + 1000
    const moved = ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_v', workspacePath: SESSION_WS }))
    e.clock.now = NOW + 2000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_v', layer: OWN }))
    expectDeletedBlock(err(await e.run({ cmd: 'undo', decisionId: moved.decisionId! })), 'mem_v')
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_v', layer: OWN }))
    ok(await e.run({ cmd: 'undo', decisionId: moved.decisionId! }))
    expect(await get(e, 'mem_v')).toMatchObject({ scope: 'global', status: 'active' })
  })
})

describe('删一方之后软删胜方', () => {
  it('撤销这次裁决回「在最近删除里」，不重开冲突卡、什么都不改；把胜方恢复后能撤', async () => {
    const e = env()
    const card = await seedPair(e)
    e.clock.now = NOW + 1000
    ok(await e.run({ cmd: 'resolve', decisionId: card.id, verdict: 'keep-left' }))
    e.clock.now = NOW + 2000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_a', layer: G }))
    const body = err(await e.run({ cmd: 'undo', decisionId: card.id }))
    expectDeletedBlock(body, 'mem_a')
    expect([(await get(e, 'mem_b')).status, await e.decisions.get(card.id)]).toEqual(['deleted', undefined])
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_a', layer: G }))
    ok(await e.run({ cmd: 'undo', decisionId: card.id }))
    expect((await get(e, 'mem_b')).status).toBe('active')
    expect(await e.decisions.get(card.id)).toBeDefined()
  })

  it('并成版本之后软删留作当前的那条：撤销回「在最近删除里」，冲突卡不重开、旧的那条仍在最近删除里', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: '端口', content: '服务监听 8100' }))
    await e.store.create(record({ id: 'mem_b', name: '端口', content: '服务监听 8200' }))
    const pair = [await get(e, 'mem_a'), await get(e, 'mem_b')]
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '端口变了', fingerprint: conflictFingerprint(pair) }, 1)
    e.clock.now = NOW + 1000
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b' }))
    e.clock.now = NOW + 2000
    // 这次结清只有旧那条的删除回执，留作当前的 mem_b 不在回执里：靠撤销前对其余成员的那道检查挡住
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_b', layer: G }))
    expectDeletedBlock(err(await e.run({ cmd: 'undo', decisionId: entry.id })), 'mem_b')
    expect([(await get(e, 'mem_a')).status, await e.decisions.get(entry.id)]).toEqual(['deleted', undefined])
  })

  it('胜方还在最近删除里时从最近删除恢复败方：只恢复败方，冲突卡不重开', async () => {
    const e = env()
    const card = await seedPair(e)
    e.clock.now = NOW + 1000
    ok(await e.run({ cmd: 'resolve', decisionId: card.id, verdict: 'keep-left' }))
    e.clock.now = NOW + 2000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_a', layer: G }))
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_b', layer: G }))
    expect([(await get(e, 'mem_a')).status, (await get(e, 'mem_b')).status]).toEqual(['deleted', 'active'])
    expect(await e.decisions.get(card.id)).toBeUndefined()
  })
})

describe('结清时软删败方或被并方：已结清的撤销记录留着', () => {
  /** 先有一条整理所选改过 x（pd_x），之后这条路径把 x 软删：pd_x 还在；恢复 x 后撤得了 pd_x。 */
  const expectKept = async (e: Env, x: string) => {
    expect(await settledIds(e)).toContain('pd_x')
    expect((await get(e, x)).status).toBe('deleted')
    ok(await e.run({ cmd: 'restore', memoryId: x, layer: G }))
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_x' }))
    expect((await get(e, x)).summary).toBe(`${x} 摘要`)
  }
  const refOf = async (e: Env, id: string) => {
    const r = (await locateCopy(e.store, id, G))!
    return { memoryId: id, layer: G, base: { updatedAt: r.updatedAt, digest: editFingerprint(r) } }
  }

  it('整理所选的应用删掉 x', async () => {
    const e = env()
    await batchEdit(e)
    ok(await e.run({ cmd: 'apply-edits', ops: [{ kind: 'forget', ...await refOf(e, 'mem_b') }], keep: [] }))
    await expectKept(e, 'mem_b')
  })

  it('冲突按方案融合删掉 x', async () => {
    const draft = { content: '前端仓用 pnpm，脚本仓用 npm', summary: '按仓库选包管理器', name: '包管理器按仓库选', tags: ['包管理器'] }
    const e = env({ llm: { model: 'deepseek-v4-flash', complete: async () => JSON.stringify({ action: 'merge', ...draft, reason: '两条各有适用范围' }) } })
    await e.store.create(record({ id: 'mem_a', name: '甲', content: '用 pnpm', summary: 'mem_a 摘要' }))
    await e.store.create(record({ id: 'mem_b', name: '乙', content: '用 npm', summary: 'mem_b 摘要' }))
    await editSummaries(e, 'pd_x', ['mem_b'])
    const pair = [await get(e, 'mem_a'), await get(e, 'mem_b')]
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: pair.map(workspaceLabel), summary: '包管理器矛盾', fingerprint: conflictFingerprint(pair) }, 2)
    ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: (await e.decisions.get(entry.id))!.suggestion!.id }))
    await expectKept(e, 'mem_b')
  })

  it('修改里把两条合成一条，删掉另一条 x', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: '甲', content: '甲的正文', summary: 'mem_a 摘要', createdAt: 100 }))
    await e.store.create(record({ id: 'mem_b', name: '乙', content: '乙的正文', summary: 'mem_b 摘要', createdAt: 200 }))
    await editSummaries(e, 'pd_x', ['mem_b'])
    ok(await e.run({ cmd: 'refresh-views' }))
    const cards = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items)
    const ref = (id: string) => { const c = cards.find(m => m.id === id)!; return { memoryId: id, layer: G, base: { updatedAt: c.updatedAt, digest: c.digest! } } }
    ok(await e.run({ cmd: 'merge-memories', memories: [ref('mem_a'), ref('mem_b')], content: '合并后的正文', name: '合并后', summary: '合并摘要', tags: [] } as MemoryCommand))
    await expectKept(e, 'mem_b')
  })

  it('并成版本删掉旧的那条 x', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: '端口', content: '服务监听 8100', summary: 'mem_a 摘要' }))
    await e.store.create(record({ id: 'mem_b', name: '端口', content: '服务监听 8200', summary: 'mem_b 摘要' }))
    await editSummaries(e, 'pd_x', ['mem_a'])
    const pair = [await get(e, 'mem_a'), await get(e, 'mem_b')]
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '端口变了', fingerprint: conflictFingerprint(pair) }, 1)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b' }))
    expect(await settledIds(e)).toContain('pd_x')
    expectDeletedBlock(err(await e.run({ cmd: 'undo', decisionId: 'pd_x' })), 'mem_a')
  })
})

describe('期望状态本来就是已删的不算「在最近删除里」', () => {
  it('按逐项回执撤的整理所选（上一个版本记的）删掉 x，之后 x 被恢复、改过、又删：撤销回「之后又被改过」，不回「在最近删除里」', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_c', name: 'mem_c', summary: 'mem_c 摘要', content: 'mem_c 正文。' }))
    await e.store.create(record({ id: 'mem_p', name: 'mem_p', summary: 'mem_p 摘要', content: 'mem_p 正文。' }))
    const [c, p] = [await get(e, 'mem_c'), await get(e, 'mem_p')]
    const snapshot = await e.snapshots.capture({ operation: 'pre-update', description: '整理所选 2 条前', records: [c, p] }, NOW)
    const edited = await e.store.update(c, r => ({ ...r, content: '改写的', updatedAt: NOW + 1 }), G)
    await e.store.softDelete(p, { at: G, now: NOW + 1 })
    const entry = await e.decisions.addSettled({
      kind: 'edit', memoryIds: ['mem_c', 'mem_p'], summary: '整理所选 2 条', workspaces: ['global', 'global'],
      receipts: [
        { memoryId: 'mem_c', op: 'edit', fingerprint: editFingerprint(edited), expectedStatus: 'active' },
        { memoryId: 'mem_p', op: 'forget', fingerprint: editFingerprint(await get(e, 'mem_p')), expectedStatus: 'deleted' },
      ],
    }, 'batch-edited', NOW + 1, { snapshotId: snapshot.id })
    // mem_p 恢复、改过、又删：它照旧在最近删除里（本来就该是已删的），但已不是那次删下的样子
    await e.store.restoreArchived({ id: 'mem_p' }, { at: G, now: NOW + 2 })
    await e.store.update({ id: 'mem_p' }, r => ({ ...r, content: '之后改过的正文。' }), G)
    await e.store.softDelete({ id: 'mem_p' }, { at: G, now: NOW + 3 })
    e.clock.now = NOW + 4
    const body = err(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect([body.code, body.undoBlock]).toEqual(['stale', { memoryId: 'mem_p', reason: 'changed' }])
    expect(body.detail).not.toContain('在最近删除里')
  })
})

describe('软删挡住：放回标记、去掉关联这两种也回「在最近删除里」', () => {
  it('留在本项目：那条被别的路径软删时撤销回「在最近删除里」，恢复后能撤', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_k', name: '辛', scope: 'workspace', workspacePath: SESSION_WS, globalCandidate: true }))
    const rec = (await locateCopy(e.store, 'mem_k', OWN))!
    const { entry } = await e.decisions.upsert({ kind: 'promote-candidate', memoryIds: ['mem_k'], workspaces: [SESSION_WS], summary: '辛', fingerprint: editFingerprint(rec) }, 1)
    e.clock.now = NOW + 1000
    ok(await e.run({ cmd: 'keep-local', decisionId: entry.id }))
    e.clock.now = NOW + 2000
    // 界面上的删除会把留在本项目这条一并清掉（它不算留作撤销的）；不经账本清理的软删（变更集里的删除这类）会留下它
    expect(await e.store.softDeleteUnlessSecret(rec, { at: OWN, now: e.clock.now })).toBe('deleted')
    expectDeletedBlock(err(await e.run({ cmd: 'undo', decisionId: entry.id })), 'mem_k')
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_k', layer: OWN }))
    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect((await locateCopy(e.store, 'mem_k', OWN))?.globalCandidate).toBe(true)
  })

  it('只挂关联的保存：那条软删时撤销回「在最近删除里」，恢复后能撤', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_r', name: '壬' }))
    await e.store.create(record({ id: 'mem_l', name: '癸', related: ['mem_r'] }))
    const entry = await e.decisions.addLinkChange(await get(e, 'mem_l'), { added: { related: ['mem_r'], premises: [] }, workspace: 'global', origin: { sessionId: 's1', callId: 'c1' } }, NOW)
    e.clock.now = NOW + 1000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_l', layer: G }))
    expectDeletedBlock(err(await e.run({ cmd: 'undo', decisionId: entry.id })), 'mem_l')
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_l', layer: G }))
    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect((await get(e, 'mem_l')).related ?? []).toEqual([])
  })
})
