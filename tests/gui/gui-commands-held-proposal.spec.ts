import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { PendingTable } from '../../src/governance/decisions.ts'
import { deletedViewSchema, pendingViewSchema, type PendingItem, type RequestedProposal } from '../../src/gui/contract.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { NOW, env, err, ok, memoryTree, root, type EnvOpts } from '../helpers/gui-command-env.ts'
import { cardBase, heldPair, putHeld } from '../helpers/held.ts'
import { withoutWriteStamp } from '../helpers/memory-text.ts'

// 「补充要求」对「重要、等你定」放开：draft-proposal、带方案的 apply-proposal 按条目原来那种发现的模型动作集合生成和应用；
// 融合后最近删除认得被并入的那条、两条恢复路径；suggest 和带建议 id 的采纳照旧拒绝。真实临时目录 + 账本，模型在进程边界用桩。

type Env = ReturnType<typeof env>
type Held = Extract<PendingItem, { kind: 'important-pending' }>
const FROM_KINDS = ['conflict', 'missed-change'] as const
const LATER = NOW + 1000
const DRAFT = { content: '服务监听 8200，旧的 8100 已停用', summary: '端口换成 8200', name: '服务端口' }

/** 模型桩：按顺序给出这几份回答，记下每次的提示词。 */
function scripted(...answers: Array<string | (() => Promise<string>)>) {
  const prompts: Array<{ system: string; user: string }> = []
  const llm: SemanticLlm = {
    model: 'deepseek-v4-flash',
    complete: async (prompt) => {
      prompts.push(prompt)
      const next = answers.shift() ?? ''
      return typeof next === 'function' ? next() : next
    },
  }
  return { llm, prompts }
}
const said = (action: string, extra: object = {}) => JSON.stringify({ action, reason: `照你说的 ${action}`, ...extra })
const MERGED = said('merge', DRAFT)

async function heldEnv(fromKind: (typeof FROM_KINDS)[number], opts: EnvOpts = {}) {
  const e = env(opts)
  const [older, newer] = await heldPair(e)
  const entry = await putHeld(e, older, newer, { fromKind, withProposal: true })
  return { e, entry }
}
const bases = async (e: Env) => [cardBase((await e.store.get('mem_old'))!), cardBase((await e.store.get('mem_new'))!)] as [ReturnType<typeof cardBase>, ReturnType<typeof cardBase>]
const draft = async (e: Env, decisionId: string, request = '两者融合') => e.run({ cmd: 'draft-proposal', decisionId, request, bases: await bases(e) })
const statuses = async (e: Env) => [(await e.store.get('mem_old'))!.status, (await e.store.get('mem_new'))!.status]
const pendingItems = async (e: Env) => {
  ok(await e.run({ cmd: 'refresh-views' }))
  return pendingViewSchema.parse(await e.readView('pending')).items
}
const heldOf = async (e: Env, id = 'dec_held') => (await pendingItems(e)).find((i): i is Held => i.kind === 'important-pending' && i.decisionId === id)
const deletedItems = async (e: Env) => deletedViewSchema.parse(await e.readView('deleted')).items
/** 记忆文件（不含每次写入都换的提交标记）：比较「撤销、退回之后和原来一字不差」用。 */
const texts = async () => Object.fromEntries(Object.entries(await memoryTree()).map(([path, text]) => [path, withoutWriteStamp(text)]))
const ledgerBytes = (id: string) => readFile(join(root, STATE_DIR, 'pending', `${id}.json`))

describe('draft-proposal：「重要、等你定」按原来那种发现给模型', () => {
  it('原是冲突：提示词给横向四种结论，回融合方案（依据版本按两条此刻的内容）', async () => {
    const { llm, prompts } = scripted(MERGED)
    const { e, entry } = await heldEnv('conflict', { llm })
    const body = ok(await draft(e, entry.id))
    expect(body.proposal).toMatchObject({ action: 'merge', ops: [{ kind: 'edit', memoryId: 'mem_old', ...DRAFT }, { kind: 'forget', memoryId: 'mem_new' }] })
    for (const action of ['keep-a', 'keep-b', 'keep-both', 'merge']) expect(prompts[0]!.system).toContain(`- ${action}：`)
    expect(prompts[0]!.system).toContain('互相矛盾')
  })

  it('原是漏记的变化：提示词把两条称作可能是同一件事的新旧状态，只给融合和做不到两种', async () => {
    const { llm, prompts } = scripted(MERGED)
    const { e, entry } = await heldEnv('missed-change', { llm })
    ok(await draft(e, entry.id))
    const { system, user } = prompts[0]!
    expect(system).toContain('可能是同一件事的新旧状态')
    expect(system).toContain('- merge：')
    expect(system).toContain('- infeasible：')
    for (const action of ['keep-a', 'keep-b', 'keep-both', 'unsure']) expect(system).not.toContain(action)
    expect(system).not.toContain('互相矛盾')
    expect(system).not.toContain('核实')
    // 漏记来源的卡上没有保留一方：做不到时只说这里能做的是融合成一条，不指向卡片上的其余处理
    expect(system).toContain('reason 说明这里能做的只有融合成一条。')
    expect(system).not.toContain('常用处理')
    expect(user).toContain('## 用户的要求\n两者融合')
  })

  it('原是漏记的变化、模型回做不到：回 infeasible 带一句说明，不产生方案', async () => {
    const { e, entry } = await heldEnv('missed-change', { llm: scripted(JSON.stringify({ action: 'infeasible', reason: '两条里没有新端口的出处' })).llm })
    expect(ok(await draft(e, entry.id))).toEqual({ ok: true, cmd: 'draft-proposal', model: 'deepseek-v4-flash', infeasible: { reason: '两条里没有新端口的出处' } })
  })

  it.each(['keep-a', 'keep-b', 'keep-both', 'rewrite', 'delete'])('原是漏记的变化、模型回 %s：按输出不合格式（llm-invalid-output），账本和记忆不动', async (action) => {
    const { e, entry } = await heldEnv('missed-change', { llm: scripted(said(action)).llm })
    const [tree, ledger] = [await memoryTree(), await ledgerBytes(entry.id)]
    expect(err(await draft(e, entry.id)).code).toBe('llm-invalid-output')
    expect(await memoryTree()).toEqual(tree)
    expect((await ledgerBytes(entry.id)).equals(ledger)).toBe(true)
  })

  it('拿不到模型：llm-unavailable，账本不动', async () => {
    const { e, entry } = await heldEnv('conflict', { llm: null })
    expect(err(await draft(e, entry.id)).code).toBe('llm-unavailable')
    expect(await e.decisions.get(entry.id)).toEqual(entry)
  })

  it('生成期间成员被改：这一份丢弃，回 stale', async () => {
    let e!: Env
    const { llm } = scripted(async () => {
      await e.store.update({ id: 'mem_new' }, r => ({ ...r, summary: '别处刚改的' }))
      return MERGED
    })
    const made = await heldEnv('conflict', { llm })
    e = made.e
    expect(err(await draft(e, made.entry.id))).toMatchObject({ code: 'stale', memoryIds: ['mem_old', 'mem_new'] })
  })
})

/** 生成一份融合方案（不应用）。 */
async function mergedDraft(fromKind: (typeof FROM_KINDS)[number]) {
  const made = await heldEnv(fromKind, { llm: scripted(MERGED).llm })
  return { ...made, drafted: ok(await draft(made.e, made.entry.id)).proposal! }
}

describe('apply-proposal：「重要、等你定」的融合方案', () => {
  /** 生成一份融合方案后应用，返回应用前两条的文件内容。 */
  async function mergedHeld(fromKind: (typeof FROM_KINDS)[number]) {
    const made = await heldEnv(fromKind, { llm: scripted(MERGED).llm })
    const proposal = ok(await draft(made.e, made.entry.id)).proposal!
    const before = await texts()
    made.e.clock.now = LATER
    const body = ok(await made.e.run({ cmd: 'apply-proposal', decisionId: made.entry.id, proposal }))
    return { ...made, proposal, before, body }
  }

  it.each(FROM_KINDS)('原是 %s：结清为 plan-applied、种类仍是「重要、等你定」，梦境留的东西还在；最近删除里被并入那条带这次融合的来源', async (fromKind) => {
    const { e, entry, body } = await mergedHeld(fromKind)
    expect(body).toMatchObject({ ok: true, decisionId: entry.id, memoryIds: ['mem_old', 'mem_new'] })
    expect(await e.store.get('mem_old')).toMatchObject({ ...DRAFT, status: 'active' })
    expect((await e.store.get('mem_new'))!.status).toBe('deleted')
    const [settled] = await e.decisions.listSettled()
    expect(settled).toMatchObject({ id: entry.id, kind: 'important-pending', dreamsHold: entry.dreamsHold, settled: { verdict: 'plan-applied', proposal: { source: 'request', action: 'merge' } } })
    expect((await deletedItems(e)).map(i => [i.memory.id, i.cause?.decisionId, i.cause?.counterpartId])).toEqual([['mem_new', entry.id, 'mem_old']])
    expect(await heldOf(e)).toBeUndefined()
  })

  it.each(FROM_KINDS)('原是 %s、不单独恢复直接整体撤销：两条回到融合前，条目回到「重要、等你定」，原来的梦境方案还在', async (fromKind) => {
    const { e, entry, before } = await mergedHeld(fromKind)
    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect(await texts()).toEqual(before)
    expect(await e.decisions.listSettled()).toEqual([])
    expect(await e.decisions.get(entry.id)).toMatchObject({ kind: 'important-pending', dreamsHold: entry.dreamsHold })
    expect((await heldOf(e))?.proposal).toMatchObject({ change: 'state-change', newerId: 'mem_new' })
  })

  it.each(FROM_KINDS)('原是 %s、从最近删除单独恢复被并入那条：只恢复它，融合稿留着，融合的结清条目清掉，之后整体撤销回 not-found', async (fromKind) => {
    const { e, entry } = await mergedHeld(fromKind)
    const restored = ok(await e.run({ cmd: 'restore', memoryId: 'mem_new' }))
    expect(restored.memoryIds).toEqual(['mem_new'])
    expect(await e.store.get('mem_new')).toMatchObject({ status: 'active', content: '服务监听 8200' })
    expect(await e.store.get('mem_old')).toMatchObject({ status: 'active', content: DRAFT.content })
    expect(await e.decisions.listSettled()).toEqual([])
    expect(await deletedItems(e)).toEqual([])
    expect(err(await e.run({ cmd: 'undo', decisionId: entry.id })).code).toBe('not-found')
  })

  it.each(FROM_KINDS)('原是 %s、应用前成员又被改过（依据失效）：回 stale，不写记忆、条目不结清', async (fromKind) => {
    const { e, entry } = await heldEnv(fromKind, { llm: scripted(MERGED).llm })
    const proposal = ok(await draft(e, entry.id)).proposal!
    await e.store.update({ id: 'mem_new' }, r => ({ ...r, tags: ['别处加的'] }))
    const tree = await memoryTree()
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal })).code).toBe('stale')
    expect(await memoryTree()).toEqual(tree)
    expect(await e.decisions.get(entry.id)).toMatchObject({ kind: 'important-pending' })
    expect(await e.decisions.listSettled()).toEqual([])
  })

  it.each(FROM_KINDS)('原是 %s、核对之后、删除被并入那条之前它被别处改过：锁内挡下，融合稿退回，回 stale，条目仍是「重要、等你定」', async (fromKind) => {
    const { e, entry } = await heldEnv(fromKind, { llm: scripted(MERGED).llm })
    const proposal = ok(await draft(e, entry.id)).proposal!
    const oldFile = (await memoryTree())
    const update = e.store.update.bind(e.store)
    const softDelete = e.store.softDeleteUnlessSecret.bind(e.store)
    e.store.softDeleteUnlessSecret = (async (r: { id: string }, ...rest: unknown[]) => {
      if (r.id === 'mem_new') await update({ id: 'mem_new' }, cur => ({ ...cur, summary: '别处刚改的' }))
      return (softDelete as (...args: unknown[]) => Promise<unknown>)(r, ...rest)
    }) as never
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal }))).toMatchObject({ code: 'stale', memoryIds: ['mem_new'] })
    expect(await e.store.get('mem_old')).toMatchObject({ content: '服务监听 8100' })
    expect(Object.entries(await memoryTree()).find(([path]) => path.includes('mem_old'))).toEqual(Object.entries(oldFile).find(([path]) => path.includes('mem_old')))
    expect(await e.decisions.get(entry.id)).toMatchObject({ kind: 'important-pending' })
    expect(await e.decisions.listSettled()).toEqual([])
  })

  it.each(FROM_KINDS)('原是 %s、退回融合稿时写盘报错：回 isPartial，另记一笔可撤销的账，原条目不结清、仍是「重要、等你定」', async (fromKind) => {
    const { e, entry } = await heldEnv(fromKind, { llm: scripted(MERGED).llm })
    const proposal = ok(await draft(e, entry.id)).proposal!
    const update = e.store.update.bind(e.store)
    const softDelete = e.store.softDeleteUnlessSecret.bind(e.store)
    e.store.softDeleteUnlessSecret = (async (r: { id: string }, ...rest: unknown[]) => {
      if (r.id === 'mem_new') await update({ id: 'mem_new' }, cur => ({ ...cur, summary: '别处刚改的' }))
      return (softDelete as (...args: unknown[]) => Promise<unknown>)(r, ...rest)
    }) as never
    const put = e.store.put.bind(e.store)
    let puts = 0
    e.store.put = (async (r: { id: string }, ...rest: unknown[]) => {
      if (r.id === 'mem_old' && ++puts === 2) throw new Error('磁盘满了')
      return (put as (...args: unknown[]) => Promise<unknown>)(r, ...rest)
    }) as never
    const body = ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal }))
    expect(body).toMatchObject({ isPartial: true, memoryIds: ['mem_old'] })
    expect(body.decisionId).not.toBe(entry.id)
    expect(await e.decisions.get(entry.id)).toMatchObject({ kind: 'important-pending', dreamsHold: entry.dreamsHold })
    expect((await e.decisions.listSettled()).map(d => d.id)).not.toContain(entry.id)
  })

  it.each(FROM_KINDS)('原是 %s、结账写不进去：两条按快照退回，错误照常报出，原条目不结清', async (fromKind) => {
    const failing = (table: PendingTable): PendingTable => ({
      get: k => table.get(k), list: () => table.list(), listChecked: () => table.listChecked(), getChecked: k => table.getChecked(k), delete: k => table.delete(k), deleteIf: (k, isStill) => table.deleteIf(k, isStill), claim: k => table.claim(k),
      put: async (k, v) => {
        if (v.settled?.verdict === 'plan-applied') throw new Error('账本写不进去')
        await table.put(k, v)
      },
    })
    const { e, entry } = await heldEnv(fromKind, { llm: scripted(MERGED).llm, wrapPending: failing })
    const proposal = ok(await draft(e, entry.id)).proposal!
    const before = await texts()
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal }))).toMatchObject({ code: 'failed', detail: '账本写不进去' })
    expect(await texts()).toEqual(before)
    expect(await e.decisions.get(entry.id)).toEqual(entry)
  })

  it.each(FROM_KINDS)('原是 %s、生成之后记忆梦境只换了一份方案、成员没变：用户的方案照常应用', async (fromKind) => {
    const { e, entry, drafted } = await mergedDraft(fromKind)
    const current = (await e.decisions.get(entry.id))!
    const proposal = current.dreamsHold!.proposal!
    await e.sidecar.pending.put(entry.id, { ...current, dreamsHold: { ...current.dreamsHold!, runId: 'run_2', proposal: { ...proposal, reason: '梦境第二次运行换的理由' } } })
    const body = ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal: drafted }))
    expect(body).toMatchObject({ decisionId: entry.id, memoryIds: ['mem_old', 'mem_new'] })
    expect((await e.decisions.listSettled()).map(d => [d.id, d.settled?.verdict])).toEqual([[entry.id, 'plan-applied']])
  })
})

describe('apply-proposal：原是冲突的「重要、等你定」保留一方、都保留', () => {
  it.each([
    ['keep-a', 'keep-left', ['active', 'deleted']],
    ['keep-b', 'keep-right', ['deleted', 'active']],
    ['keep-both', 'keep-both', ['active', 'active']],
  ] as const)('%s：记现有裁决（来源是要求）；撤销后两条回来、条目回到「重要、等你定」', async (action, verdict, after) => {
    const { e, entry } = await heldEnv('conflict', { llm: scripted(said(action)).llm })
    const proposal = ok(await draft(e, entry.id, '照这个处理')).proposal!
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal }))
    expect(await statuses(e)).toEqual(after)
    expect((await e.decisions.listSettled()).map(d => [d.id, d.settled?.verdict, d.settled?.proposal])).toEqual([[entry.id, verdict, { source: 'request', action }]])
    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect(await statuses(e)).toEqual(['active', 'active'])
    expect(await e.decisions.get(entry.id)).toMatchObject({ kind: 'important-pending', dreamsHold: entry.dreamsHold })
  })

  it('依据变了：回 stale，不删、不结清', async () => {
    const { e, entry } = await heldEnv('conflict', { llm: scripted(said('keep-a')).llm })
    const proposal = ok(await draft(e, entry.id)).proposal!
    await e.store.update({ id: 'mem_new' }, r => ({ ...r, summary: '别处刚改的' }))
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal })).code).toBe('stale')
    expect(await statuses(e)).toEqual(['active', 'active'])
    expect(await e.decisions.get(entry.id)).toEqual(entry)
  })

  it('条目正被别处处理：回 claimed，不删、不结清', async () => {
    const { e, entry } = await heldEnv('conflict', { llm: scripted(said('keep-a')).llm })
    const proposal = ok(await draft(e, entry.id)).proposal!
    const busy = await e.decisions.withClaim(entry.id, () => e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal }))
    expect(busy.isClaimed).toBe(true)
    expect(err((busy as { value: Awaited<ReturnType<Env['run']>> }).value).code).toBe('claimed')
    expect(await statuses(e)).toEqual(['active', 'active'])
    expect(await e.decisions.get(entry.id)).toEqual(entry)
  })
})

describe('apply-proposal：结论不在这条目的模型动作集合里', () => {
  /** 漏记来源的条目上，从一份融合方案的依据出发拼出别的结论（界面带回什么都行，服务端要自己核对）。 */
  const forged = (merge: RequestedProposal, action: RequestedProposal['action']): RequestedProposal => {
    const ops: RequestedProposal['ops'] = action === 'keep-a' ? [{ kind: 'keep', memoryId: 'mem_old' }, { kind: 'forget', memoryId: 'mem_new' }]
      : action === 'keep-b' ? [{ kind: 'forget', memoryId: 'mem_old' }, { kind: 'keep', memoryId: 'mem_new' }]
        : action === 'keep-both' ? [{ kind: 'keep', memoryId: 'mem_old' }, { kind: 'keep', memoryId: 'mem_new' }]
          : action === 'delete' ? [{ kind: 'forget', memoryId: 'mem_old' }, { kind: 'keep', memoryId: 'mem_new' }]
            : merge.ops
    return { ...merge, action, ops }
  }

  it.each(['keep-a', 'keep-b', 'keep-both', 'rewrite', 'delete'] as const)('原是漏记的变化、方案结论是 %s：invalid-args，账本和记忆文件逐字节不变', async (action) => {
    const { e, entry } = await heldEnv('missed-change', { llm: scripted(MERGED).llm })
    const merge = ok(await draft(e, entry.id)).proposal!
    const [tree, ledger] = [await memoryTree(), await ledgerBytes(entry.id)]
    const r = err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal: forged(merge, action) }))
    expect(r.code).toBe('invalid-args')
    expect(await memoryTree()).toEqual(tree)
    expect((await ledgerBytes(entry.id)).equals(ledger)).toBe(true)
    expect(await e.snapshots.list()).toEqual([])
  })

  it('原是漏记的变化、方案保留一方：说明写的是这条待处理项不能按这个结论处理', async () => {
    const { e, entry } = await heldEnv('missed-change', { llm: scripted(MERGED).llm })
    const merge = ok(await draft(e, entry.id)).proposal!
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal: forged(merge, 'keep-a') })).detail).toBe(`待处理发现 ${entry.id} 不能按这个结论处理（keep-a），未做任何改动`)
  })

  it.each(['keep-a', 'keep-b', 'keep-both'] as const)('原是漏记的变化、条目正被别处认领时方案结论是 %s：仍先回 invalid-args，不回 claimed', async (action) => {
    const { e, entry } = await heldEnv('missed-change', { llm: scripted(MERGED).llm })
    const merge = ok(await draft(e, entry.id)).proposal!
    const busy = await e.decisions.withClaim(entry.id, () => e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal: forged(merge, action) }))
    expect(busy.isClaimed).toBe(true)
    expect(err((busy as { value: Awaited<ReturnType<Env['run']>> }).value).code).toBe('invalid-args')
    expect(await statuses(e)).toEqual(['active', 'active'])
  })

  it('原是漏记的变化、合法的融合方案照常落盘', async () => {
    const { e, entry } = await heldEnv('missed-change', { llm: scripted(MERGED).llm })
    const proposal = ok(await draft(e, entry.id)).proposal!
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal }))
    expect(await statuses(e)).toEqual(['active', 'deleted'])
  })
})

describe('其余入口对「重要、等你定」不变', () => {
  it('补上建议（suggest）照旧拒绝：invalid-args，原来那句话，不调模型、账本不写', async () => {
    const { llm, prompts } = scripted(said('keep-a'))
    const { e, entry } = await heldEnv('conflict', { llm })
    const ledger = await ledgerBytes(entry.id)
    expect(err(await e.run({ cmd: 'suggest', decisionId: entry.id }))).toMatchObject({ code: 'invalid-args', detail: `待处理发现 ${entry.id} 不是冲突，补不了建议` })
    expect(prompts).toEqual([])
    expect((await ledgerBytes(entry.id)).equals(ledger)).toBe(true)
  })

  it('带建议 id 的采纳：invalid-args，什么都不动', async () => {
    const { e, entry } = await heldEnv('conflict')
    const tree = await memoryTree()
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: 'sg_x' })).code).toBe('invalid-args')
    expect(await memoryTree()).toEqual(tree)
    expect(await e.decisions.get(entry.id)).toEqual(entry)
  })
})

describe('生成之后条目不在了', () => {
  it('条目被记忆梦境处理掉（移出账本）：应用回 not-found，什么都不动', async () => {
    const { e, entry } = await heldEnv('conflict', { llm: scripted(MERGED).llm })
    const proposal = ok(await draft(e, entry.id)).proposal!
    await e.decisions.remove(entry.id)
    const tree = await memoryTree()
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal })).code).toBe('not-found')
    expect(await memoryTree()).toEqual(tree)
  })

  it('条目已结清（在别处忽略了）：应用回 not-found，记忆不动', async () => {
    const { e, entry } = await heldEnv('conflict', { llm: scripted(MERGED).llm })
    const proposal = ok(await draft(e, entry.id)).proposal!
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'dismiss' }))
    const tree = await memoryTree()
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal })).code).toBe('not-found')
    expect(await memoryTree()).toEqual(tree)
  })
})

describe('融合结清之后同一对被体检再次报出', () => {
  /** 融合一条「重要、等你定」，返回 env 和结清的条目。 */
  async function settledHeld(fromKind: (typeof FROM_KINDS)[number]) {
    const { e, entry } = await heldEnv(fromKind, { llm: scripted(MERGED).llm })
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal: ok(await draft(e, entry.id)).proposal! }))
    return { e, entry }
  }
  const report = (e: Env, kind: 'conflict' | 'missed-change', at: number) =>
    e.decisions.upsert({ ...(kind === 'missed-change' ? { kind } : {}), memoryIds: ['mem_old', 'mem_new'], workspaces: ['global', 'global'], summary: `再报成 ${kind}`, fingerprint: `fp-${kind}` }, at)

  for (const fromKind of FROM_KINDS) {
    for (const kind of ['conflict', 'missed-change'] as const) {
      it(`原是 ${fromKind}、再报成 ${kind}：另挂一条新发现，不复用旧的结清条目，旧结清留着`, async () => {
        const { e, entry } = await settledHeld(fromKind)
        const r = await report(e, kind, LATER)
        expect(r.created).toBe(true)
        expect(r.entry.id).not.toBe(entry.id)
        expect(r.entry).not.toHaveProperty('dreamsHold')
        expect((await e.decisions.listSettled()).map(d => [d.id, d.settled?.verdict])).toEqual([[entry.id, 'plan-applied']])
        expect((await e.decisions.list()).map(d => d.id)).toEqual([r.entry.id])
      })
    }
  }

  it('连续两次报同一对（换了种类）：第二次原地改判第一条未决项，不再新建', async () => {
    const { e, entry } = await settledHeld('conflict')
    const first = await report(e, 'conflict', LATER)
    const second = await report(e, 'missed-change', LATER + 1)
    expect(second.created).toBe(false)
    expect(second.entry.id).toBe(first.entry.id)
    expect((await e.decisions.list()).map(d => [d.id, d.kind ?? 'conflict'])).toEqual([[first.entry.id, 'missed-change']])
    expect((await e.decisions.listSettled()).map(d => d.id)).toEqual([entry.id])
  })

  it('整体撤销旧的融合：两条回到融合前，条目回到「重要、等你定」，同一对的未决重复项清掉', async () => {
    const { e, entry } = await settledHeld('missed-change')
    await report(e, 'conflict', LATER)
    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect(await statuses(e)).toEqual(['active', 'active'])
    expect((await e.decisions.list()).map(d => [d.id, d.kind])).toEqual([[entry.id, 'important-pending']])
  })

  it('撤销时重复项正被别处认领：拿不到认领的那条留着', async () => {
    const { e, entry } = await settledHeld('conflict')
    const dup = (await report(e, 'conflict', LATER)).entry
    const undone = await e.decisions.withClaim(dup.id, () => e.run({ cmd: 'undo', decisionId: entry.id }))
    expect(undone.isClaimed).toBe(true)
    ok((undone as { value: Awaited<ReturnType<Env['run']>> }).value)
    expect((await e.decisions.list()).map(d => d.id).sort()).toEqual([dup.id, entry.id].sort())
  })
})

