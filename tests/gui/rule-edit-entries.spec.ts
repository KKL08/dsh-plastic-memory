import { describe, expect, it } from 'vitest'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { RESOLVE_VERDICTS } from '../../src/gui/contract.ts'
import { err, ok } from '../helpers/gui-command-env.ts'
import { RULE_FILE, editRuleReply, replies, ruleCard } from '../helpers/rule-edit-card.ts'

describe('改指令文件里的一句：只有确认之后的应用会写文件', () => {
  it('裁决工具（memory_confirm）带这种建议采纳：回参数不合格，不写文件、不调模型', async () => {
    const llm = replies(editRuleReply())
    const c = await ruleCard({ llm })
    const calls = llm.calls
    const s = (await c.suggestion())!
    const deps = { store: c.e.store, decisions: c.e.decisions, snapshots: c.e.snapshots, instructions: c.read }
    const context = { workspacePath: c.project }
    const bySuggestion = await executeConfirm({ action: 'resolve', decisionId: c.entry.id, verdict: 'keep-both' }, context, deps, { adopt: { suggestionId: s.id } })
    expect(bySuggestion).toMatchObject({ kind: 'error', code: 'invalid-args' })
    const byRequest = await executeConfirm({ action: 'resolve', decisionId: c.entry.id, verdict: 'keep-both' }, context, deps, { adopt: { request: { action: 'edit-rule', basis: s.basis } } })
    expect(byRequest).toMatchObject({ kind: 'error', code: 'invalid-args' })
    expect(await c.text()).toBe(RULE_FILE)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
    expect(llm.calls).toBe(calls)
  })

  it.each(RESOLVE_VERDICTS.filter(v => v === 'keep-left' || v === 'keep-right' || v === 'keep-both' || v === 'dismiss'))('直接裁决 %s 不改指令文件', async verdict => {
    const c = await ruleCard()
    const r = await c.e.run({ cmd: 'resolve', decisionId: c.entry.id, verdict, allowCrossWorkspace: true })
    expect(r.ok || ('code' in r && r.code === 'invalid-args')).toBe(true)
    expect(await c.text()).toBe(RULE_FILE)
  })

  it('直接裁决带上这种建议的 id：回参数不合格，文件、记忆、账本都不变，不调模型；不带建议 id 照常裁决', async () => {
    const llm = replies(editRuleReply())
    const c = await ruleCard({ llm })
    const calls = llm.calls
    const s = (await c.suggestion())!
    const before = await c.e.decisions.get(c.entry.id)
    const r = err(await c.e.run({ cmd: 'resolve', decisionId: c.entry.id, suggestionId: s.id, verdict: 'keep-right', allowCrossWorkspace: true }))
    expect(r.code).toBe('invalid-args')
    expect(await c.text()).toBe(RULE_FILE)
    expect((await c.e.store.get('mem_r', { workspacePath: c.project }))?.status).toBe('active')
    expect(await c.e.decisions.get(c.entry.id)).toEqual(before)
    expect(llm.calls).toBe(calls)
    ok(await c.e.run({ cmd: 'resolve', decisionId: c.entry.id, verdict: 'keep-both', allowCrossWorkspace: true }))
    expect((await c.e.decisions.getIncludingSettled(c.entry.id))!.settled!.verdict).toBe('keep-both')
    expect(await c.text()).toBe(RULE_FILE)
  })

  it('手上已有一张有效凭据时带编造的凭据：照样回凭据失效，不拿那张有效的去写', async () => {
    const c = await ruleCard()
    const valid = await c.prepare()
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: 'made-up' }))).toMatchObject({ code: 'stale', isCredentialLost: true })
    expect(await c.text()).toBe(RULE_FILE)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
    expect(ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: valid })).ruleEdit?.outcome).toBe('applied')
  })

  it('不带凭据、带编造的凭据都不执行，不写文件、不调模型', async () => {
    const llm = replies(editRuleReply())
    const c = await ruleCard({ llm })
    const calls = llm.calls
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: 'made-up' }))).toMatchObject({ code: 'stale', isCredentialLost: true })
    expect(err(await c.e.runRaw('apply-rule-edit {}')).code).toBe('invalid-args')
    expect(await c.text()).toBe(RULE_FILE)
    expect(llm.calls).toBe(calls)
  })

  it('体检之后的补建议能生成这种建议，不写文件', async () => {
    const llm = replies(editRuleReply())
    const c = await ruleCard({ suggest: false, llm, env: { withSuggestions: true } })
    await c.e.suggestions!.run({ target: { kind: 'workspace', workspacePath: c.project }, by: 'auto', llm, outcome: { kind: 'done', notes: [] } })
    expect(await c.suggestion()).toMatchObject({ action: 'edit-rule', ruleEdit: { replacement: '用 pnpm 安装依赖' } })
    expect(await c.text()).toBe(RULE_FILE)
    ok(await c.e.run({ cmd: 'refresh-views' }))
    expect(await c.text()).toBe(RULE_FILE)
  })
})
