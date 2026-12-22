import { rm, writeFile } from 'node:fs/promises'
import { storeEvidence } from '../helpers/copy-evidence.ts'
import { describe, expect, it } from 'vitest'
import { conflictFingerprint, suggestionBasis } from '../../src/governance/decisions.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeAt, type Scope } from '../../src/scope.ts'
import { locateCopy } from '../../src/tools/workspace-gate.ts'
import { pendingItemScopes, pendingViewSchema, type MemoryCard, type PendingItem } from '../../src/gui/contract.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { NOW, OTHER_WS, SESSION_WS, allEntries, env, err, ok, type EnvOpts } from '../helpers/gui-command-env.ts'

// 两个项目各有一份同 id 的一对记忆：裁决、采纳、生成方案按条目记下的副本读写，清账只清实际删掉的那一份。
// 测试切入点：/memory 命令（界面的裁决入口，内部走 memory_confirm 同一个执行器），记忆是临时目录里真的文件。

const P = OTHER_WS
const Q = SESSION_WS
const DRAFT = { content: '前端仓用 pnpm，脚本仓用 npm', summary: '按仓库选包管理器', name: '包管理器按仓库选', tags: ['包管理器'] }

type Env = ReturnType<typeof env>

/** P、Q 各有一份 mem_a、mem_b（内容带项目名）。会话在 Q。 */
async function twoProjects(opts: EnvOpts = {}): Promise<Env> {
  const e = env({ workspacePath: Q, ...opts })
  for (const ws of [P, Q]) {
    await e.store.create(record({ id: 'mem_a', name: `${ws} 甲`, content: `${ws} 用 pnpm`, scope: 'workspace', workspacePath: ws, createdAt: 1 }))
    await e.store.create(record({ id: 'mem_b', name: `${ws} 乙`, content: `${ws} 用 npm`, scope: 'workspace', workspacePath: ws, createdAt: 2 }))
  }
  return e
}

const copyIn = (e: Env, id: string, ws: string) => locateCopy(e.store, id, scopeAt(ws))
const pairIn = async (e: Env, ws: string) => Promise.all(['mem_a', 'mem_b'].map(id => copyIn(e, id, ws))) as Promise<MemoryRecord[]>

/** 按体检挂账的写法挂一条 P 的条目。 */
async function hangP(e: Env, extra: Partial<Parameters<Env['decisions']['upsert']>[0]> = {}): Promise<PendingDecision> {
  const pair = await pairIn(e, P)
  return (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: 'P 的冲突', workspaces: [P, P], fingerprint: conflictFingerprint(pair), ...extra }, 1)).entry
}

const scripted = (...answers: string[]): SemanticLlm => ({ model: 'deepseek-v4-flash', complete: async () => answers.shift() ?? '' })

describe('在 Q 的会话里带 allowCrossWorkspace 裁决 P 的条目，动的都是 P 的副本', () => {
  it('keep-left：不带参数按跨项目门拒绝；带上之后删 P 的 mem_b，Q 的两份不动', async () => {
    const e = await twoProjects()
    const qBefore = await pairIn(e, Q)
    const entry = await hangP(e)
    expect(err(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left' })).code).toBe('cross-workspace')
    expect((await copyIn(e, 'mem_b', P))!.status).toBe('active')
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left', allowCrossWorkspace: true }))
    expect((await copyIn(e, 'mem_a', P))!.status).toBe('active')
    expect((await copyIn(e, 'mem_b', P))!.status).toBe('deleted')
    expect(await pairIn(e, Q)).toEqual(qBefore)
  })

  it('并成版本：旧的那条是 P 的 mem_a，Q 的两份不动', async () => {
    const e = await twoProjects()
    const qBefore = await pairIn(e, Q)
    const entry = await hangP(e, { kind: 'missed-change', plan: { kind: 'as-versions', current: 'mem_b' } })
    expect(err(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b' })).code).toBe('cross-workspace')
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b', allowCrossWorkspace: true }))
    expect((await copyIn(e, 'mem_a', P))?.status).not.toBe('active')
    expect((await copyIn(e, 'mem_b', P))!.status).toBe('active')
    expect(await pairIn(e, Q)).toEqual(qBefore)
  })

  it('采纳融合建议（建议按 P 的两份生成）：P 的 mem_a 改成融合稿、mem_b 软删，Q 的两份不动', async () => {
    const e = await twoProjects()
    const qBefore = await pairIn(e, Q)
    const entry = await hangP(e)
    const pPair = await pairIn(e, P)
    const suggestion = {
      id: 'sg_p', action: 'merge' as const, reason: '各有场景', isSourced: false, generatedAt: NOW, basis: suggestionBasis(entry, pPair),
      ops: [{ kind: 'edit' as const, memoryId: 'mem_a', ...DRAFT }, { kind: 'forget' as const, memoryId: 'mem_b' }],
    }
    expect(await e.decisions.writeSuggestion(entry.id, { suggestion }, id => copyIn(e, id, P), storeEvidence(e.store))).toBe('written')
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: 'sg_p' })).code).toBe('cross-workspace')
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: 'sg_p', allowCrossWorkspace: true }))
    expect(await copyIn(e, 'mem_a', P)).toMatchObject({ ...DRAFT, status: 'active' })
    expect((await copyIn(e, 'mem_b', P))!.status).toBe('deleted')
    expect(await pairIn(e, Q)).toEqual(qBefore)
  })

  it('按要求生成方案（读 P 的两份）再采纳：P 的两份按方案改，Q 的两份不动', async () => {
    const e = await twoProjects({ llm: scripted(JSON.stringify({ action: 'merge', ...DRAFT, reason: '照你说的合并' })) })
    const qBefore = await pairIn(e, Q)
    const entry = await hangP(e)
    const bases = (await pairIn(e, P)).map(r => ({ updatedAt: r.updatedAt, digest: editFingerprint(r) })) as [{ updatedAt: number; digest: string }, { updatedAt: number; digest: string }]
    const proposal = ok(await e.run({ cmd: 'draft-proposal', decisionId: entry.id, request: '两者融合', bases })).proposal!
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal })).code).toBe('cross-workspace')
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal, allowCrossWorkspace: true }))
    expect(await copyIn(e, 'mem_a', P)).toMatchObject({ ...DRAFT, status: 'active' })
    expect((await copyIn(e, 'mem_b', P))!.status).toBe('deleted')
    expect(await pairIn(e, Q)).toEqual(qBefore)
  })
})

describe('补上建议按条目记下的副本读，和采纳同一个口径（没有范围开着梦境）', () => {
  /** 记下模型收到的内容，回一份「保留甲」。 */
  function recording() {
    const prompts: string[] = []
    const llm: SemanticLlm = { model: 'deepseek-v4-flash', complete: async (input) => { prompts.push(input.user); return JSON.stringify({ action: 'keep-a', reason: '保留甲' }) } }
    return { llm, prompts }
  }

  /** 路径在 JSON 文本里的写法（Windows 的反斜杠双写）。 */
  const inJson = (path: string) => JSON.stringify(path).slice(1, -1)

  it('在 Q 的会话里给 P 的条目补建议：模型看到的是 P 的两份，依据记 P；带 allowCrossWorkspace 采纳，删的是 P 的 mem_b', async () => {
    const m = recording()
    const e = await twoProjects({ llm: m.llm })
    const qBefore = await pairIn(e, Q)
    const entry = await hangP(e)
    ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
    expect(m.prompts).toHaveLength(1)
    expect(m.prompts[0]).toContain(`${inJson(P)} 用 pnpm`)
    expect(m.prompts[0]).not.toContain(`${inJson(Q)} 用 pnpm`)
    const suggestion = (await e.decisions.get(entry.id))!.suggestion!
    expect(suggestion.basis.memories.map(r => r.scopeKey)).toEqual([P, P])
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: suggestion.id, allowCrossWorkspace: true }))
    expect((await copyIn(e, 'mem_a', P))!.status).toBe('active')
    expect((await copyIn(e, 'mem_b', P))!.status).toBe('deleted')
    expect(await pairIn(e, Q)).toEqual(qBefore)
  })

  const unlocated: Array<[string, Partial<PendingDecision>]> = [['缺 workspaces 的旧条目', {}], ['workspaces 带读不到时记下的标签', { workspaces: ['(未知)', P] }]]
  for (const [name, fields] of unlocated) {
    it(`${name}：补建议回 stale、提示重新体检，不读成员、不调用模型`, async () => {
      const m = recording()
      const e = await twoProjects({ llm: m.llm })
      const draft = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '旧条目', fingerprint: 'fp-old' }, 1)
      const entry = { ...draft.entry, ...fields }
      await e.sidecar.pending.put(entry.id, entry)
      const r = err(await e.run({ cmd: 'suggest', decisionId: entry.id }))
      expect(r.code).toBe('stale')
      expect(JSON.stringify(r)).toContain('重新体检')
      expect(m.prompts).toEqual([])
      expect(await e.decisions.get(entry.id)).toEqual(entry)
    })
  }
})

describe('待处理卡片按条目记下的副本显示（没有范围开着梦境）', () => {
  /** Q 的两份更新得更晚：按 id 只留一份时留下的是 Q 的。 */
  async function newerQ(e: Env) {
    for (const id of ['mem_a', 'mem_b']) await e.store.update({ id, workspacePath: Q }, r => ({ ...r, updatedAt: NOW }), scopeAt(Q))
  }
  const cardOf = async (e: Env, decisionId: string) => {
    ok(await e.run({ cmd: 'refresh-views' }))
    const item = pendingViewSchema.parse(await e.readView('pending')).items.find(i => 'decisionId' in i && i.decisionId === decisionId)
    if (item?.kind !== 'conflict-horizontal') throw new Error(`没有横向冲突项 ${decisionId}`)
    return item
  }

  it('P、Q 各挂一条同 id 的冲突：P 的卡片显示 P 的两份（名称、正文、路径），Q 的卡片显示 Q 的', async () => {
    const e = await twoProjects()
    await newerQ(e)
    const pEntry = await hangP(e)
    const qPair = await pairIn(e, Q)
    const qEntry = (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: 'Q 的冲突', workspaces: [Q, Q], fingerprint: conflictFingerprint(qPair) }, 1)).entry
    for (const [entry, ws] of [[pEntry, P], [qEntry, Q]] as const) {
      const card = await cardOf(e, entry.id)
      const copies = await pairIn(e, ws)
      for (const [side, r] of [[card.left, copies[0]!], [card.right, copies[1]!]] as const) {
        expect(side).toMatchObject({ id: r.id, name: r.name, content: r.content, workspacePath: ws })
        expect(side!.filePath).toBe((await e.store.locate(r.id, scopeAt(ws)))!.filePath)
      }
      expect(card.isMemberUnlocated).toBeUndefined()
    }
  })

  it('P 的一份已不在、Q 的在：P 的卡片这一方不拿 Q 的顶替，标出成员不在记录的范围', async () => {
    const e = await twoProjects()
    await newerQ(e)
    const pEntry = await hangP(e)
    await rm((await e.store.locate('mem_b', scopeAt(P)))!.filePath)
    const card = await cardOf(e, pEntry.id)
    expect(card.left).toMatchObject({ id: 'mem_a', workspacePath: P })
    expect(card.right).toBeNull()
    expect(card.isMemberUnlocated).toBe(true)
  })
})

describe('漏记的变化、依据已变、例外提示的卡片同样按条目记下的副本显示', () => {
  /** 三种卡各自的成员（按条目顺序）和不在时的标记。 */
  const membersOf = (item: PendingItem): { members: Array<MemoryCard | null>; isMemberUnlocated: true | undefined } => {
    switch (item.kind) {
      case 'missed-change': return { members: [item.left, item.right], isMemberUnlocated: item.isMemberUnlocated }
      case 'premise-changed': return { members: [item.decision, item.premise], isMemberUnlocated: item.isMemberUnlocated }
      case 'exception': return { members: item.memories, isMemberUnlocated: item.isMemberUnlocated }
      default: throw new Error(`不是这三种卡：${item.kind}`)
    }
  }
  const itemOf = async (e: Env, decisionId: string) => {
    ok(await e.run({ cmd: 'refresh-views' }))
    const item = pendingViewSchema.parse(await e.readView('pending')).items.find(i => 'decisionId' in i && i.decisionId === decisionId)
    if (item === undefined) throw new Error(`没有待处理项 ${decisionId}`)
    return membersOf(item)
  }
  const KINDS: Array<[string, Partial<Parameters<Env['decisions']['upsert']>[0]>]> = [
    ['漏记的变化', { kind: 'missed-change', plan: { kind: 'as-versions', current: 'mem_b' } }],
    ['依据已变', { kind: 'premise-changed' }],
    ['例外提示', { kind: 'exception' }],
  ]

  for (const [name, extra] of KINDS) {
    it(`${name}：Q 的同 id 两份更新得更晚，P 的卡片仍显示 P 的两份（名称、正文、路径）`, async () => {
      const e = await twoProjects()
      for (const id of ['mem_a', 'mem_b']) await e.store.update({ id, workspacePath: Q }, r => ({ ...r, updatedAt: NOW }), scopeAt(Q))
      const entry = await hangP(e, extra)
      const { members, isMemberUnlocated } = await itemOf(e, entry.id)
      const copies = await pairIn(e, P)
      for (const [i, r] of copies.entries()) {
        expect(members[i]).toMatchObject({ id: r.id, name: r.name, content: r.content, workspacePath: P })
        expect(members[i]!.filePath).toBe((await e.store.locate(r.id, scopeAt(P)))!.filePath)
      }
      expect(isMemberUnlocated).toBeUndefined()
    })

    it(`${name}：P 的 mem_b 已不在、Q 的在：这一方不拿 Q 的顶替，标出成员不在记录的范围`, async () => {
      const e = await twoProjects()
      const entry = await hangP(e, extra)
      await rm((await e.store.locate('mem_b', scopeAt(P)))!.filePath)
      const { members, isMemberUnlocated } = await itemOf(e, entry.id)
      expect(members[0]).toMatchObject({ id: 'mem_a', workspacePath: P })
      expect(members[1]).toBeNull()
      expect(isMemberUnlocated).toBe(true)
    })
  }
})

describe('P 的副本已不在、Q 的在', () => {
  for (const [verdict, gone] of [['keep-left', 'mem_b'], ['keep-right', 'mem_b']] as const) {
    it(`${verdict}：报定位不到，不删 Q 的，条目留着`, async () => {
      const e = await twoProjects()
      const entry = await hangP(e)
      await rm((await e.store.locate(gone, scopeAt(P)))!.filePath)
      const qBefore = await pairIn(e, Q)
      const r = err(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict, allowCrossWorkspace: true }))
      expect(JSON.stringify(r)).toContain(gone)
      expect(await pairIn(e, Q)).toEqual(qBefore)
      expect((await copyIn(e, 'mem_a', P))!.status).toBe('active')
      expect(await e.decisions.get(entry.id)).toBeDefined()
    })
  }
})

describe('裁决入口：缺作用域或作用域坏了的条目只能忽略', () => {
  const variants: Array<[string, Partial<PendingDecision>]> = [
    ['缺 workspaces 的旧条目', {}],
    ['workspaces 带读不到时记下的标签', { workspaces: ['(未知)', P] }],
    ['workspaces 和成员对不齐', { workspaces: [P] }],
  ]
  for (const [name, fields] of variants) {
    it(`${name}：删一方、两边都留、并成版本、生成方案都回 stale 并提示重新体检，记忆不动；dismiss 照常移出`, async () => {
      const e = await twoProjects({ llm: scripted(JSON.stringify({ action: 'merge', ...DRAFT, reason: 'r' })) })
      const before = [...await pairIn(e, P), ...await pairIn(e, Q)]
      const draft = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '旧条目', fingerprint: 'fp-old' }, 1)
      const entry = { ...draft.entry, ...fields }
      await e.sidecar.pending.put(entry.id, entry)
      for (const r of [
        await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left', allowCrossWorkspace: true }),
        await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-both', allowCrossWorkspace: true }),
        await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b', allowCrossWorkspace: true }),
        await e.run({ cmd: 'draft-proposal', decisionId: entry.id, request: '融合', bases: [{ updatedAt: 1, digest: 'x' }, { updatedAt: 1, digest: 'x' }] }),
      ]) {
        expect(err(r)).toMatchObject({ code: 'stale' })
        expect(JSON.stringify(r)).toContain('重新体检')
      }
      expect([...await pairIn(e, P), ...await pairIn(e, Q)]).toEqual(before)
      expect(await e.decisions.get(entry.id)).toEqual(entry)
      ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'dismiss' }))
      expect(await e.decisions.get(entry.id)).toBeUndefined()
      expect([...await pairIn(e, P), ...await pairIn(e, Q)]).toEqual(before)
    })
  }
})

describe('最近删除里彻底删除：P 那份已在最近删除、Q 的副本还在用', () => {
  it('彻底删除 P 那份：P 的条目清掉，不等全库都找不到这个 id；Q 的条目都在', async () => {
    const e = await twoProjects()
    const pEntry = await hangP(e)
    const qPair = await pairIn(e, Q)
    const qOpen = (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: 'Q 的冲突', workspaces: [Q, Q], fingerprint: conflictFingerprint(qPair) }, 1)).entry
    expect(await e.store.softDelete({ id: 'mem_a', workspacePath: P }, { at: scopeAt(P), now: NOW })).toBe(true)

    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: scopeAt(P), allowCrossWorkspace: true }))

    expect(await copyIn(e, 'mem_a', P)).toBeUndefined()
    expect((await copyIn(e, 'mem_a', Q))!.status).toBe('active')
    expect(await e.decisions.get(pEntry.id)).toBeUndefined()
    expect((await e.decisions.list()).map(d => d.id)).toEqual([qOpen.id])
  })
})

describe('界面彻底删除：P 删 mem_a、Q 的副本还在', () => {
  it('P 那份含密钥、彻底删除：P 的条目清掉，Q 的未决条目和已结清记录都在', async () => {
    const e = await twoProjects()
    await e.store.update({ id: 'mem_a', workspacePath: P }, r => ({ ...r, content: `token ${FAKE_SECRET.sk}` }))
    const pEntry = await hangP(e)
    const qPair = await pairIn(e, Q)
    const qOpen = (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: 'Q 的冲突', workspaces: [Q, Q], fingerprint: conflictFingerprint(qPair) }, 1)).entry
    await e.store.create(record({ id: 'mem_c', scope: 'workspace', workspacePath: Q }))
    const qSettled = (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_c'], summary: 'Q 的另一对', workspaces: [Q, Q], fingerprint: 'fp-ac' }, 1)).entry
    expect(await e.decisions.settle(qSettled.id, 'keep-both', NOW)).toBe(true)
    const settledBefore = await e.decisions.listSettled()
    const layer: Scope = scopeAt(P)

    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer, allowCrossWorkspace: true }))

    expect(await copyIn(e, 'mem_a', P)).toBeUndefined()
    expect((await copyIn(e, 'mem_a', Q))!.status).toBe('active')
    expect(await e.decisions.get(pEntry.id)).toBeUndefined()
    expect((await e.decisions.list()).map(d => d.id)).toEqual([qOpen.id])
    expect(await e.decisions.listSettled()).toEqual(settledBefore)
    expect((await allEntries(e)).map(d => d.id).sort()).toEqual([qOpen.id, qSettled.id].sort())
  })
})

describe('四种卡在 Q 的会话里看 P 的条目：只归 P 页，P 的范围没读全时那一方不拿 Q 的顶替', () => {
  const KINDS: Array<[string, Partial<Parameters<Env['decisions']['upsert']>[0]>]> = [
    ['冲突', {}],
    ['漏记的变化', { kind: 'missed-change', plan: { kind: 'as-versions', current: 'mem_b' } }],
    ['依据已变', { kind: 'premise-changed' }],
    ['例外提示', { kind: 'exception' }],
  ]
  /** 卡片上的成员（按条目顺序）和整项。 */
  const itemOf = async (e: Env, decisionId: string): Promise<{ item: PendingItem; members: Array<MemoryCard | null> }> => {
    ok(await e.run({ cmd: 'refresh-views' }))
    const item = pendingViewSchema.parse(await e.readView('pending')).items.find(i => 'decisionId' in i && i.decisionId === decisionId)
    switch (item?.kind) {
      case 'conflict-horizontal':
      case 'missed-change': return { item, members: [item.left, item.right] }
      case 'premise-changed': return { item, members: [item.decision, item.premise] }
      case 'exception': return { item, members: item.memories }
      default: throw new Error(`没有这四种卡的待处理项 ${decisionId}`)
    }
  }

  for (const [name, extra] of KINDS) {
    it(`${name}：Q 的同 id 两份更新得更晚，这张卡只属于 P 一个范围`, async () => {
      const e = await twoProjects()
      for (const id of ['mem_a', 'mem_b']) await e.store.update({ id, workspacePath: Q }, r => ({ ...r, updatedAt: NOW }), scopeAt(Q))
      const entry = await hangP(e, extra)
      const { item } = await itemOf(e, entry.id)
      expect(pendingItemScopes(item)).toEqual([scopeAt(P)])
    })

    it(`${name}：P 的 mem_b 文件读不出（P 这次没读全）、Q 的在：这一方为 null 并标出，不显示 Q 的内容`, async () => {
      const e = await twoProjects()
      const entry = await hangP(e, extra)
      await writeFile((await e.store.locate('mem_b', scopeAt(P)))!.filePath, '不是记忆文件')
      const { item, members } = await itemOf(e, entry.id)
      expect(members[0]).toMatchObject({ id: 'mem_a', workspacePath: P })
      expect(members[1]).toBeNull()
      expect(item).toMatchObject({ isMemberUnlocated: true })
      expect(JSON.stringify(item)).not.toContain(`${Q} 用 npm`)
    })
  }
})
