import { describe, expect, it } from 'vitest'
import { conflictModelActions, VERTICAL_PROPOSAL_ACTIONS } from '../../src/contract-codes.ts'
import { locateRuleLine, type RuleLine } from '../../src/governance/rule-edit.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { buildVerticalProposalPrompt, buildVerticalSuggestionPrompt, generateVerticalProposal, generateVerticalSuggestion } from '../../src/gui/model-suggestion.ts'
import { record } from '../helpers/record.ts'
import { projectFile } from '../helpers/rule-edit-world.ts'

const memory = record({ id: 'mem_v', name: '包管理器', content: '改用 pnpm 了', tags: ['pnpm'], scope: 'workspace', workspacePath: '/w/app' })
const base = { summary: '记忆说改用 pnpm，AGENTS.md 还写 npm', baselineRef: 'AGENTS.md：包管理', record: memory, baseline: ['层：/w/app\n文件：AGENTS.md\n- rule=R1 用 npm 安装依赖\n'], isRuleText: true }

async function ruleLine(): Promise<RuleLine> {
  const w = await projectFile('# 包管理\n\n- 用 npm 安装依赖\n')
  const got = await locateRuleLine(w.read, w.target('- 用 npm 安装依赖'))
  if ('ok' in got) throw new Error(got.reason)
  return got
}

function answering(answer: string): { llm: SemanticLlm; prompts: Array<{ system: string; user: string }> } {
  const prompts: Array<{ system: string; user: string }> = []
  return { prompts, llm: { complete: async (prompt) => { prompts.push(prompt); return answer } } }
}

describe('垂直卡能交给模型的结论', () => {
  it('这一句能改时多一个改指令文件里的这一句，不能改时和原来逐字一致', () => {
    expect(conflictModelActions('vertical', undefined, true)).toEqual([...VERTICAL_PROPOSAL_ACTIONS, 'edit-rule'])
    expect(conflictModelActions('vertical')).toBe(VERTICAL_PROPOSAL_ACTIONS)
    expect(conflictModelActions('vertical', undefined, false)).toBe(VERTICAL_PROPOSAL_ACTIONS)
    expect(conflictModelActions('horizontal', undefined, true)).not.toContain('edit-rule')
  })
})

describe('提示词里的结论清单', () => {
  /** 「## 任务」一段里以「- 结论：」开头的各行的结论。 */
  const listed = (system: string) => [...system.split('## 输入说明')[0]!.matchAll(/^- ([a-z-]+)：/gm)].map(m => m[1])

  it.each([false, true])('能不能改那一句（%s）：建议和方案的清单都按交给模型的结论集合列，各加兜底的一种', async isEditable => {
    const line = isEditable ? { ruleLine: await ruleLine() } : {}
    const actions = conflictModelActions('vertical', undefined, isEditable)
    expect(listed(buildVerticalSuggestionPrompt({ ...base, ...line }).system)).toEqual([...actions, 'unsure'])
    expect(listed(buildVerticalProposalPrompt({ ...base, ...line, request: { text: 't', prior: [] } }).system)).toEqual([...actions, 'infeasible'])
  })
})

describe('改指令文件里的这一句：处理建议', () => {
  it('能改时提示词多一个结论，那一句的正文按 JSON 字符串原样给模型', async () => {
    const { system, user } = buildVerticalSuggestionPrompt({ ...base, ruleLine: await ruleLine() })
    expect(system).toContain('edit-rule')
    expect(system).toContain('{"action":"edit-rule","reason":"一句理由","replacement":"改后的这一句"}')
    expect(user).toContain(`## 指令文件里要改的那一句\n${JSON.stringify('用 npm 安装依赖')}`)
    expect(system).not.toContain('指令文件由用户自己维护')
  })

  it('不能改时提示词没有这个结论，也不说插件不改指令文件', () => {
    const { system, user } = buildVerticalSuggestionPrompt(base)
    expect(system).not.toContain('edit-rule')
    expect(user).not.toContain('要改的那一句')
    expect(system).toContain('这次的处理只针对这条记忆')
  })

  it('模型选了改这一句：带改前整行、改后正文、改后整行、标题路径，没有记忆操作', async () => {
    const line = await ruleLine()
    const got = await generateVerticalSuggestion({ ...base, ruleLine: line }, answering(JSON.stringify({ action: 'edit-rule', reason: '记忆更新', replacement: '用 pnpm 安装依赖' })).llm)
    expect(got).toEqual({ ok: true, action: 'edit-rule', reason: '记忆更新', ops: [], isSourced: false, ruleEdit: { beforeLine: '- 用 npm 安装依赖', replacement: '用 pnpm 安装依赖', afterLine: '- 用 pnpm 安装依赖', headings: ['包管理'] } })
  })

  it('改这一句时多带了名称、标签（没有正文、摘要）：照常得到改法', async () => {
    const got = await generateVerticalSuggestion({ ...base, ruleLine: await ruleLine() }, answering(JSON.stringify({ action: 'edit-rule', name: '新名称', tags: ['新标签'], reason: '记忆更新', replacement: '用 pnpm 安装依赖' })).llm)
    expect(got).toEqual({ ok: true, action: 'edit-rule', reason: '记忆更新', ops: [], isSourced: false, ruleEdit: { beforeLine: '- 用 npm 安装依赖', replacement: '用 pnpm 安装依赖', afterLine: '- 用 pnpm 安装依赖', headings: ['包管理'] } })
  })

  it.each([
    ['不能改时选了改这一句', undefined, { action: 'edit-rule', reason: 'r', replacement: '用 pnpm 安装依赖' }],
    ['改这一句却没给改后的正文', 'line', { action: 'edit-rule', reason: 'r' }],
    ['改这一句又带了改写稿的正文', 'line', { action: 'edit-rule', content: 'c', reason: 'r', replacement: '用 pnpm 安装依赖' }],
    ['改这一句又带了改写稿的摘要', 'line', { action: 'edit-rule', summary: 's', reason: 'r', replacement: '用 pnpm 安装依赖' }],
    ['改写记忆又带了改后的这一句', 'line', { action: 'rewrite', content: 'c', summary: 's', reason: 'r', replacement: '用 pnpm 安装依赖' }],
    ['改后的这一句不合格（改成标题）', 'line', { action: 'edit-rule', reason: 'r', replacement: '# 用 pnpm' }],
    ['改这一句又带了记忆操作', 'line', { action: 'edit-rule', reason: 'r', replacement: '用 pnpm 安装依赖', ops: [{ kind: 'delete', memoryId: 'mem_v' }] }],
  ])('%s：按读不出处理', async (_, editable, reply) => {
    const got = await generateVerticalSuggestion({ ...base, ...(editable !== undefined ? { ruleLine: await ruleLine() } : {}) }, answering(JSON.stringify(reply)).llm)
    expect(got).toMatchObject({ ok: false, cause: { kind: 'unparseable' } })
  })
})

describe('改指令文件里的这一句：按要求生成', () => {
  const request = { text: '把 AGENTS.md 那句改成 pnpm', prior: [] }

  it('能改时用户要改指令文件就选这个结论；不能改时仍是做不到', async () => {
    const editable = buildVerticalProposalPrompt({ ...base, ruleLine: await ruleLine(), request })
    expect(editable.system).toContain('edit-rule')
    expect(editable.user).toContain(`## 指令文件里要改的那一句\n${JSON.stringify('用 npm 安装依赖')}`)
    const fixed = buildVerticalProposalPrompt({ ...base, request })
    expect(fixed.system).not.toContain('edit-rule')
    expect(fixed.system).toContain('用户要改指令文件：选 infeasible')
  })

  it('改要求：上一份方案的改后正文写进提示词，模型在它上面接着改', async () => {
    const previous = { action: 'edit-rule' as const, reason: '会把那一句改成 pnpm', ops: [], ruleEdit: { beforeLine: '- 用 npm 安装依赖', replacement: '所有依赖统一用 pnpm 安装', headings: ['包管理'], fileName: 'AGENTS.md' } }
    const prompt = buildVerticalProposalPrompt({ ...base, ruleLine: await ruleLine(), request: { text: '把「所有」去掉', prior: ['把 AGENTS.md 那句改成 pnpm'], previous } })
    expect(prompt.user).toContain(`## 上一份方案\n${JSON.stringify({ action: 'edit-rule', reason: '会把那一句改成 pnpm', replacement: '所有依赖统一用 pnpm 安装' }, null, 2)}`)
  })

  it('生成的方案带同样的改法，没有记忆操作；不能改时选了它按读不出', async () => {
    const reply = JSON.stringify({ action: 'edit-rule', reason: '会把那一句改成 pnpm', replacement: '用 pnpm 安装依赖' })
    expect(await generateVerticalProposal({ ...base, ruleLine: await ruleLine(), request }, answering(reply).llm))
      .toEqual({ ok: true, action: 'edit-rule', reason: '会把那一句改成 pnpm', ops: [], ruleEdit: { beforeLine: '- 用 npm 安装依赖', replacement: '用 pnpm 安装依赖', afterLine: '- 用 pnpm 安装依赖', headings: ['包管理'] } })
    expect(await generateVerticalProposal({ ...base, request }, answering(reply).llm)).toMatchObject({ ok: false, cause: { kind: 'unparseable' } })
  })

  it.each([
    ['正文', { content: 'c' }],
    ['摘要', { summary: 's' }],
  ])('方案选了改这一句又带了改写稿的%s：整份按读不出', async (_, stray) => {
    const reply = JSON.stringify({ action: 'edit-rule', ...stray, reason: '会把那一句改成 pnpm', replacement: '用 pnpm 安装依赖' })
    expect(await generateVerticalProposal({ ...base, ruleLine: await ruleLine(), request }, answering(reply).llm)).toMatchObject({ ok: false, cause: { kind: 'unparseable', stage: 'shape' } })
  })

  it('方案选了改这一句又带了记忆操作：整份按读不出', async () => {
    const reply = JSON.stringify({ action: 'edit-rule', reason: '会把那一句改成 pnpm', replacement: '用 pnpm 安装依赖', ops: [{ kind: 'delete', memoryId: 'mem_v' }] })
    expect(await generateVerticalProposal({ ...base, ruleLine: await ruleLine(), request }, answering(reply).llm)).toMatchObject({ ok: false, cause: { kind: 'unparseable' } })
  })
})
