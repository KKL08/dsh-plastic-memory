import { describe, expect, it } from 'vitest'
import { conflictFingerprint } from '../src/governance/decisions.ts'
import { pendingItemScopes, pendingViewSchema, type PendingItem, type PendingView } from '../src/gui/contract.ts'
import type { BaselineTarget, PendingDecision } from '../src/governance/schema.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { record } from './helpers/record.ts'
import { instructionFixture, layeredInstructions } from './helpers/instructions.ts'
import { OTHER_WS, SESSION_WS, env, err, ok } from './helpers/gui-command-env.ts'
import { editFingerprint } from '../src/governance/snapshots.ts'
import type { SemanticLlm } from '../src/governance/semantic-scan.ts'

// 对规则条的条目在处理视图里的样子和归属范围，以及界面 resolve 按冲突裁决

type Env = ReturnType<typeof env>
const W = SESSION_WS
const GLOBAL = { kind: 'global' as const }
const ws = (workspacePath: string) => ({ kind: 'workspace' as const, workspacePath })

async function create(e: Env, id: string, partial: Partial<MemoryRecord> = {}): Promise<MemoryRecord> {
  await e.store.create(record({ id, name: `${id} 的名称`, content: `${id} 的正文`, createdAt: 1, updatedAt: 1, lastConfirmedAt: e.clock.now, ...partial }))
  return (await e.store.get(id, partial.workspacePath === undefined ? GLOBAL : ws(partial.workspacePath)))!
}

/** 指令文件里一条规则的目标：路径在层的目录下。 */
function targetOf(layer: string, text: string): BaselineTarget {
  const file = instructionFixture(text, layer).files[0]!
  return { layer, file: file.file, ruleId: file.rules[0]!.ruleId, path: file.path }
}

async function report(e: Env, memory: MemoryRecord, label: string, t: BaselineTarget, kind: 'rule-conflict' | 'rule-exception' = 'rule-conflict'): Promise<PendingDecision> {
  return (await e.decisions.upsert({
    kind, memoryIds: [memory.id], workspaces: [label], baselineRef: `${t.file}：规则`, baselineTarget: t, summary: '和规则不一致',
    fingerprint: conflictFingerprint([memory], [t.ruleId]),
  }, e.clock.now)).entry
}

async function pendingView(e: Env): Promise<PendingView> {
  ok(await e.run({ cmd: 'refresh-views' }))
  return pendingViewSchema.parse(await e.readView('pending'))
}
const itemOf = (view: PendingView, decisionId: string): PendingItem | undefined => view.items.find(i => 'decisionId' in i && i.decisionId === decisionId)

describe('处理视图：对规则条的条目', () => {
  it('矛盾显示成纵向冲突卡、例外显示成例外卡，都带归属范围；（全局记忆，W 层）的卡只属于 W', async () => {
    const e = env({ instructions: { [W]: '统一用 pnpm', global: '注释用英文' } })
    const g = await create(e, 'mem_g')
    const p = await create(e, 'mem_p', { scope: 'workspace', workspacePath: W })
    const onW = await report(e, g, 'global', targetOf(W, '统一用 pnpm'))
    const onGlobal = await report(e, g, 'global', targetOf('global', '注释用英文'))
    const exception = await report(e, p, W, targetOf('global', '注释用英文'), 'rule-exception')
    const view = await pendingView(e)
    expect(itemOf(view, onW.id)).toMatchObject({ kind: 'conflict-vertical', memory: { id: 'mem_g' }, ruleOwner: ws(W) })
    expect(itemOf(view, onGlobal.id)).toMatchObject({ kind: 'conflict-vertical', ruleOwner: GLOBAL })
    expect(itemOf(view, exception.id)).toMatchObject({ kind: 'exception', memories: [{ id: 'mem_p' }], ruleOwner: ws(W) })
    expect(pendingItemScopes(itemOf(view, onW.id)!)).toEqual([ws(W)])
    expect(pendingItemScopes(itemOf(view, onGlobal.id)!)).toEqual([GLOBAL])
    expect(pendingItemScopes(itemOf(view, exception.id)!)).toEqual([ws(W)])
  })

  it('卡片上的记忆读不到、规则在全局层：卡仍只属于归属范围（这条记忆所在的项目）', async () => {
    const e = env()
    // 记忆文件已经不在（只有条目还在）
    await create(e, 'mem_other', { scope: 'workspace', workspacePath: OTHER_WS })
    const p = record({ id: 'mem_p', scope: 'workspace', workspacePath: OTHER_WS })
    const entry = await report(e, p, OTHER_WS, targetOf('global', '注释用英文'))
    const item = itemOf(await pendingView(e), entry.id)
    expect(item).toMatchObject({ kind: 'conflict-vertical', memory: null, ruleOwner: ws(OTHER_WS) })
    expect(pendingItemScopes(item!)).toEqual([ws(OTHER_WS)])
  })

  it('没有规则目标的旧纵向卡照旧按记忆的作用域，没有归属字段', async () => {
    const e = env()
    const g = await create(e, 'mem_g')
    const legacy = (await e.decisions.upsert({ memoryIds: ['mem_g'], workspaces: ['global'], baselineRef: 'AGENTS.md：注释', summary: '旧', fingerprint: conflictFingerprint([g], ['旧整份文本']) }, 1)).entry
    const item = itemOf(await pendingView(e), legacy.id)!
    expect(item).toMatchObject({ kind: 'conflict-vertical' })
    expect(item).not.toHaveProperty('ruleOwner')
    expect(pendingItemScopes(item)).toEqual([GLOBAL])
  })
})

describe('界面 resolve', () => {
  it('对规则条的矛盾裁 keep-right 删掉记忆；例外只能忽略', async () => {
    const e = env({ instructions: { [W]: '统一用 pnpm' } })
    const p = await create(e, 'mem_p', { scope: 'workspace', workspacePath: W })
    const entry = await report(e, p, W, targetOf(W, '统一用 pnpm'))
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-right' }))
    expect((await e.store.get('mem_p', ws(W)))!.status).toBe('deleted')

    const q = await create(e, 'mem_q', { scope: 'workspace', workspacePath: W })
    const exception = await report(e, q, W, targetOf(W, '统一用 pnpm'), 'rule-exception')
    expect(await e.run({ cmd: 'resolve', decisionId: exception.id, verdict: 'keep-right' })).toMatchObject({ ok: false })
    ok(await e.run({ cmd: 'resolve', decisionId: exception.id, verdict: 'dismiss' }))
    expect((await e.store.get('mem_q', ws(W)))!.status).toBe('active')
  })
})

/** 按顺序回答的模型桩，记下每次的提示词。 */
function scripted(...answers: string[]) {
  const prompts: Array<{ system: string; user: string }> = []
  const llm: SemanticLlm = { model: 'model-a', complete: async prompt => { prompts.push(prompt); return answers.shift() ?? '' } }
  return { llm, prompts }
}
const said = (action: string, extra: object = {}) => JSON.stringify({ action, reason: `模型说 ${action}`, ...extra })
const baseOf = (r: MemoryRecord) => ({ updatedAt: r.updatedAt, digest: editFingerprint(r) })

describe('界面命令：全局记忆和项目指令文件里规则的矛盾', () => {
  it('补上建议、按要求起草、采纳改写都按项目那一层：别处加规则不影响，那条规则改了字拒绝采纳，结清的指纹按规则号', async () => {
    const DRAFT = { content: '脚本仓用 pnpm；其余按项目指令文件用 npm', summary: '脚本仓的包管理器' }
    const { llm, prompts } = scripted(said('rewrite', { draft: DRAFT }), said('rewrite', { draft: DRAFT }))
    let rules = '统一用 npm\n\n提交前跑测试'
    const e = env({ llm, workspacePath: OTHER_WS, instructions: { [OTHER_WS]: () => rules, global: '注释用英文' } })
    const g = await create(e, 'mem_g', { content: '包管理用 pnpm' })
    const t = targetOf(OTHER_WS, '统一用 npm')
    const entry = await report(e, g, 'global', t)

    ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
    expect(prompts[0]!.user).toContain('统一用 npm')
    expect(prompts[0]!.user).toContain('提交前跑测试')
    expect(prompts[0]!.user).not.toContain('注释用英文')
    const suggestion = (await e.decisions.get(entry.id))!.suggestion!
    expect(suggestion).toMatchObject({ action: 'rewrite', basis: { baseline: { workspace: OTHER_WS } } })
    const proposal = ok(await e.run({ cmd: 'draft-proposal', decisionId: entry.id, request: '按脚本仓和其余目录分开写', bases: [baseOf(g)] })).proposal!
    expect(proposal).toMatchObject({ action: 'rewrite', basis: { baseline: { workspace: OTHER_WS } } })
    expect(prompts[1]!.user).toContain('统一用 npm')

    rules = '统一用 npm 10\n\n提交前跑测试'
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: suggestion.id })).code).toBe('stale')
    expect((await e.store.get('mem_g', GLOBAL))!.content).toBe('包管理用 pnpm')

    rules = '统一用 npm\n\n提交前跑测试\n\n缩进两格'
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: suggestion.id }))
    const after = (await e.store.get('mem_g', GLOBAL))!
    expect(after.content).toBe(DRAFT.content)
    expect((await e.decisions.listSettled()).find(d => d.id === entry.id)).toMatchObject({ fingerprint: conflictFingerprint([after], [t.ruleId]) })
  })
})

describe('界面命令：按要求起草的方案拿去采纳', () => {
  it('全局记忆对项目规则：别处加规则后能采纳，那条规则改了字拒绝，结清的指纹按规则号', async () => {
    const DRAFT = { content: '脚本仓用 pnpm；其余按项目指令文件用 npm', summary: '脚本仓的包管理器' }
    const { llm } = scripted(said('rewrite', { draft: DRAFT }))
    let rules = '统一用 npm\n\n提交前跑测试'
    const e = env({ llm, workspacePath: OTHER_WS, instructions: { [OTHER_WS]: () => rules } })
    const g = await create(e, 'mem_g', { content: '包管理用 pnpm' })
    const t = targetOf(OTHER_WS, '统一用 npm')
    const entry = await report(e, g, 'global', t)
    const proposal = ok(await e.run({ cmd: 'draft-proposal', decisionId: entry.id, request: '按脚本仓和其余目录分开写', bases: [baseOf(g)] })).proposal!
    expect(proposal).toMatchObject({ action: 'rewrite', basis: { baseline: { workspace: OTHER_WS } } })

    rules = '统一用 npm 10\n\n提交前跑测试'
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal })).code).toBe('stale')
    expect((await e.store.get('mem_g', GLOBAL))!.content).toBe('包管理用 pnpm')

    rules = '统一用 npm\n\n提交前跑测试\n\n缩进两格'
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal }))
    const after = (await e.store.get('mem_g', GLOBAL))!
    expect(after.content).toBe(DRAFT.content)
    expect((await e.decisions.listSettled()).find(d => d.id === entry.id)).toMatchObject({ fingerprint: conflictFingerprint([after], [t.ruleId]) })
  })
})

describe('同一条全局规则，同 id 的全局副本和项目副本各有一条', () => {
  it('项目副本那一条的建议读的是项目副本；规则删掉后查这个项目，只清项目副本那一条，全局副本那一条留着', async () => {
    let globalRules = '注释用英文\n\n提交前跑测试'
    const prompts: string[] = []
    const llm: SemanticLlm = {
      model: 'model-a',
      complete: async prompt => {
        if (prompt.system.includes('多个项目（workspace）')) return '{"duplicates":[]}'
        if (/^- id=/m.test(prompt.user)) return '{"findings":[]}'
        prompts.push(prompt.user)
        return said('delete')
      },
    }
    const layered = () => layeredInstructions([{ layer: 'global', text: globalRules }])
    const e = env({ llm, instructions: { global: layered, [W]: () => layeredInstructions([{ layer: 'global', text: globalRules }, { layer: W, text: '统一用 pnpm' }]) } })
    const g = await create(e, 'mem_s', { content: '注释写中文' })
    const p = await create(e, 'mem_s', { scope: 'workspace', workspacePath: W, content: '本项目注释一律写拼音', updatedAt: 2 })
    const t = targetOf('global', '注释用英文')
    const onGlobal = await report(e, g, 'global', t)
    const onProject = await report(e, p, W, t)

    ok(await e.run({ cmd: 'suggest', decisionId: onProject.id }))
    expect(prompts[0]).toContain('拼音')
    expect(prompts[0]).not.toContain('注释写中文')

    globalRules = '提交前跑测试'
    ok(await e.run({ cmd: 'scan', workspacePath: W }))
    const open = (await e.decisions.list()).map(d => d.id)
    expect(open).toContain(onGlobal.id)
    expect(open).not.toContain(onProject.id)
  })
})

describe('同 id 的全局副本和项目副本各有一条', () => {
  it('给项目副本那一条补建议、采纳删除：提示里是项目副本，删的是项目副本，全局副本和它的条目不动', async () => {
    const { llm, prompts } = scripted(said('delete'))
    const e = env({ llm, instructions: { global: '注释用英文' } })
    const g = await create(e, 'mem_s', { content: '注释写中文' })
    const p = await create(e, 'mem_s', { scope: 'workspace', workspacePath: W, content: '本项目注释一律写拼音' })
    const t = targetOf('global', '注释用英文')
    const onGlobal = await report(e, g, 'global', t)
    const onProject = await report(e, p, W, t)
    expect(onGlobal.id).not.toBe(onProject.id)

    ok(await e.run({ cmd: 'suggest', decisionId: onProject.id }))
    expect(prompts[0]!.user).toContain('拼音')
    expect(prompts[0]!.user).not.toContain('注释写中文')
    const suggestion = (await e.decisions.get(onProject.id))!.suggestion!
    ok(await e.run({ cmd: 'apply-proposal', decisionId: onProject.id, suggestionId: suggestion.id }))
    expect((await e.store.get('mem_s', ws(W)))!.status).toBe('deleted')
    expect((await e.store.get('mem_s', GLOBAL))!.status).toBe('active')
    expect((await e.decisions.get(onGlobal.id))?.settled).toBeUndefined()
    expect((await e.decisions.list()).map(d => d.id)).toContain(onGlobal.id)
  })
})
