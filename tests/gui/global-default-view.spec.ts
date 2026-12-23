import { describe, expect, it } from 'vitest'
import { rm } from 'node:fs/promises'
import { copyKey, scanContentFingerprint } from '../../src/governance/changeset.ts'
import { globalDefaultFingerprint } from '../../src/governance/rule-exceptions.ts'
import { GUI_VIEW_VERSION, healthViewSchema, pendingItemScopes, pendingViewSchema, type PendingItem, type PendingView } from '../../src/gui/contract.ts'
import type { DefaultProject, PendingDecision } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { env, err, ok, registry, root } from '../helpers/gui-command-env.ts'
import { collectGlobalViews } from '../../src/gui/view-writer.ts'
import { cardBase, createMemory } from '../helpers/held.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 「几个项目另有规定」卡在处理视图里：只在全局和「全部」、不亮点、不进件数；全局记忆读不到、不在用、改过（扫描指纹变了）时不画，条目不动。
// 真实临时目录（记忆文件 + .state 账本），经 refresh-views 走一遍写视图的整条路

type Env = ReturnType<typeof env>
type Card = Extract<PendingItem, { kind: 'global-default' }>
const A = '/tmp/pm-gdv-a'
const B = '/tmp/pm-gdv-b'
const CARD = 'pd_card'

const projects = (): DefaultProject[] => [
  { workspace: A, counterparts: [{ kind: 'rule', file: 'AGENTS.md', quote: '注释一律用英文' }], moreCount: 0 },
  { workspace: B, counterparts: [{ kind: 'memory', quote: '本项目注释用英文' }], moreCount: 2 },
]
function cardOf(g: MemoryRecord, extra: Partial<PendingDecision> = {}): PendingDecision {
  const fp = scanContentFingerprint(g)
  return {
    id: CARD, kind: 'global-default', memoryIds: [g.id], summary: '另有规定', firstSeenAt: 1, workspaces: ['global'],
    fingerprint: globalDefaultFingerprint(fp, [A, B]), memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: g.id })]: fp }, defaultProjects: projects(), ...extra,
  }
}
async function setup() {
  const e = env()
  const g = await createMemory(e, 'mem_g', { content: '注释用中文', tags: ['风格'] })
  await e.sidecar.pending.put(CARD, cardOf(g))
  return { e, g }
}
async function pendingView(e: Env): Promise<PendingView> {
  ok(await e.run({ cmd: 'refresh-views' }))
  return pendingViewSchema.parse(await e.readView('pending'))
}
const cardIn = (view: PendingView) => view.items.find((i): i is Card => i.kind === 'global-default')
const entryOf = (e: Env) => e.decisions.getIncludingSettled(CARD)

describe('画卡', () => {
  it('条件都满足：卡带卡指纹、全局记忆卡、项目清单；级别是建议关注，只属于全局', async () => {
    const { e, g } = await setup()
    const view = await pendingView(e)
    const card = cardIn(view)!
    expect(card).toMatchObject({ kind: 'global-default', level: 'advice', decisionId: CARD, cardFingerprint: cardOf(g).fingerprint, memory: { id: g.id, scope: 'global' }, projects: projects() })
    expect(pendingItemScopes(card)).toEqual([{ kind: 'global' }])
  })

  it('不亮圆点，归建议关注；健康分不变', async () => {
    const e = env()
    const g = await createMemory(e, 'mem_g', { content: '注释用中文' })
    const before = await pendingView(e)
    const health = healthViewSchema.parse(await e.readView('health'))
    await e.sidecar.pending.put(CARD, cardOf(g))
    const view = await pendingView(e)
    expect(view.dot).toBe(before.dot)
    const levels = (v: typeof view) => v.items.map(i => i.level)
    expect(levels(view)).toEqual([...levels(before), 'advice'])
    const after = healthViewSchema.parse(await e.readView('health'))
    expect(after.layers.map(l => [l.layer, l.score, l.issues])).toEqual(health.layers.map(l => [l.layer, l.score, l.issues]))
  })

  it('体检关闭：不出卡', async () => {
    const { e } = await setup()
    const collect = (isOn: boolean) => collectGlobalViews({ store: e.store, decisions: e.decisions, snapshots: e.snapshots, cache: e.cache, registry, memoryRoot: root, now: () => e.clock.now, isGovernanceEnabled: () => isOn })
    expect(cardIn((await collect(true)).pending)).toBeDefined()
    expect(cardIn((await collect(false)).pending)).toBeUndefined()
  })

  it('只改不进扫描指纹的字段（标签）：照常画', async () => {
    const { e, g } = await setup()
    ok(await e.run({ cmd: 'edit-memory', memoryId: g.id, layer: { kind: 'global' }, base: cardBase(g), content: g.content, name: g.name, summary: g.summary, tags: ['另一个标签'] }))
    expect(cardIn(await pendingView(e))).toBeDefined()
  })

  it('视图版本是 27', () => {
    expect(GUI_VIEW_VERSION).toBe(27)
  })
})

describe('不画的情形：条目不动', () => {
  it.each([
    ['全局记忆读不到（文件被手工删掉）', async (e: Env, g: MemoryRecord) => { await rm((await e.store.locate(g.id, { kind: 'global' }))!.filePath) }],
    ['全局记忆不在用（进了最近删除）', async (e: Env, g: MemoryRecord) => { await e.store.softDelete(g, { at: { kind: 'global' } }) }],
    ['全局记忆改写过（扫描指纹变了）', async (e: Env, g: MemoryRecord) => {
      ok(await e.run({ cmd: 'edit-memory', memoryId: g.id, layer: { kind: 'global' }, base: cardBase(g), content: '改写后的正文', name: g.name, summary: g.summary, tags: g.tags }))
    }],
  ])('%s', async (_name, act) => {
    const { e, g } = await setup()
    const before = await entryOf(e)
    await act(e, g)
    expect(cardIn(await pendingView(e))).toBeUndefined()
    expect(await entryOf(e)).toEqual(before)
  })

  it('同 id 只有项目副本：不画', async () => {
    const e = env()
    const project = await createMemory(e, 'mem_g', { content: '注释用中文', scope: 'workspace', workspacePath: A })
    await e.sidecar.pending.put(CARD, cardOf({ ...project, scope: 'global', workspacePath: undefined } as MemoryRecord))
    expect(cardIn(await pendingView(e))).toBeUndefined()
  })
})

describe('快照出视图前再净化', () => {
  it('手改账本，原话、文件名里写进高危密钥、换行：视图里已遮盖、折成一行', async () => {
    const { e, g } = await setup()
    const dirty: DefaultProject[] = [
      { workspace: A, counterparts: [{ kind: 'rule', file: `密钥 ${FAKE_SECRET.sk}.md`, quote: `第一行\n${FAKE_SECRET.github}` }], moreCount: 0 },
      { workspace: B, counterparts: [{ kind: 'memory', quote: FAKE_SECRET.aws }], moreCount: 0 },
    ]
    await e.sidecar.pending.put(CARD, cardOf(g, { defaultProjects: dirty }))
    const card = cardIn(await pendingView(e))!
    const text = JSON.stringify(card.projects)
    for (const secret of [FAKE_SECRET.sk, FAKE_SECRET.github, FAKE_SECRET.aws]) expect(text).not.toContain(secret)
    expect(text).toContain(SECRET_MASK)
    expect(card.projects[0]!.counterparts[0]).toMatchObject({ quote: expect.stringMatching(/^第一行 /) })
  })
})

describe('保留、撤销和删除之后', () => {
  it('保留后卡不在；带对的身份撤销后卡回来；全局记忆改写过时撤销后仍不画', async () => {
    const { e, g } = await setup()
    const card = cardIn(await pendingView(e))!
    const { keepId } = ok(await e.run({ cmd: 'resolve', decisionId: CARD, verdict: 'dismiss', keep: { cardFingerprint: card.cardFingerprint, base: cardBase(g) } }))
    expect(cardIn(await pendingView(e))).toBeUndefined()
    ok(await e.run({ cmd: 'undo', decisionId: CARD, keepId }))
    expect(cardIn(await pendingView(e))).toBeDefined()
    const again = ok(await e.run({ cmd: 'resolve', decisionId: CARD, verdict: 'dismiss', keep: { cardFingerprint: card.cardFingerprint, base: cardBase(g) } }))
    ok(await e.run({ cmd: 'edit-memory', memoryId: g.id, layer: { kind: 'global' }, base: cardBase(g), content: '改写后的正文', name: g.name, summary: g.summary, tags: g.tags }))
    ok(await e.run({ cmd: 'undo', decisionId: CARD, keepId: again.keepId }))
    expect((await entryOf(e))!.settled).toBeUndefined()
    expect(cardIn(await pendingView(e))).toBeUndefined()
  })

  it('改写全局记忆后、下一次体检前撤销这次改写：刷新视图卡就回来，条目一直没动', async () => {
    const { e, g } = await setup()
    const before = await entryOf(e)
    const edit = ok(await e.run({ cmd: 'edit-memory', memoryId: g.id, layer: { kind: 'global' }, base: cardBase(g), content: '改写后的正文', name: g.name, summary: g.summary, tags: g.tags }))
    expect(cardIn(await pendingView(e))).toBeUndefined()
    ok(await e.run({ cmd: 'undo', decisionId: edit.decisionId! }))
    const card = cardIn(await pendingView(e))
    expect(card).toMatchObject({ decisionId: CARD, cardFingerprint: before!.fingerprint })
    expect(await entryOf(e)).toEqual(before)
  })

  it('在记忆查看删掉全局记忆：卡条目和保留记录都清掉，视图里没有卡', async () => {
    const { e, g } = await setup()
    const kept: PendingDecision = { ...cardOf(g), id: 'pd_kept', settled: { verdict: 'dismiss', at: 2, kept: { workspaces: [A, B], fingerprint: 'fp-old', keepId: 'k' } } }
    await e.sidecar.pending.put(kept.id, kept)
    ok(await e.run({ cmd: 'forget', memoryId: g.id, layer: { kind: 'global' } }))
    expect(await entryOf(e)).toBeUndefined()
    expect(await e.decisions.getIncludingSettled(kept.id)).toBeUndefined()
    expect(cardIn(await pendingView(e))).toBeUndefined()
  })

  it('卡指纹对不上的保留请求：回 stale，卡还在', async () => {
    const { e, g } = await setup()
    expect(err(await e.run({ cmd: 'resolve', decisionId: CARD, verdict: 'dismiss', keep: { cardFingerprint: 'old', base: cardBase(g) } })).code).toBe('stale')
    expect(cardIn(await pendingView(e))).toBeDefined()
  })
})
