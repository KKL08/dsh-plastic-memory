import { describe, expect, it } from 'vitest'
import type { SemanticLlm } from '../../src/capabilities/models.ts'
import { generateDraft } from '../../src/gui/model-draft.ts'
import { generatePlan } from '../../src/gui/model-plan.ts'
import { generatePlanDrafts } from '../../src/gui/model-draft-plan.ts'
import { scripted } from '../helpers/gui-command-edits.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

const input = { records: [record({ id: 'mem_a' })], request: '精简正文' }
const plan = { ...input, ops: [{ memoryId: 'mem_a', reason: '删去重复内容' }] }

describe.each([
  ['改写', (llm: SemanticLlm) => generateDraft(input, llm)],
  ['整理计划', (llm: SemanticLlm) => generatePlan(input, llm)],
  ['按计划出稿', (llm: SemanticLlm) => generatePlanDrafts(plan, llm)],
] as const)('%s', (_name, generate) => {
  it.each([
    ['普通报错保留原因、遮盖凭据', new Error(`upstream said ${FAKE_SECRET.sk}`), 'upstream said [已隐藏]'],
    ['鉴权报错只回显部分凭据时也只给错误码', Object.assign(new Error(`401 ${FAKE_SECRET.sk.slice(0, 9)}…`), { code: 'AUTH' }), 'AUTH'],
    ['宿主取消仍回调用失败', Object.assign(new Error('已取消'), { name: 'AbortError' }), '已取消'],
  ] as const)('%s，只调一次', async (_label, error, detail) => {
    const { llm, prompts } = scripted(error)
    expect(await generate(llm)).toEqual({ ok: false, code: 'llm-failed', detail })
    expect(prompts).toHaveLength(1)
  })
})

it('计划引用选中以外的记忆时保留原因，遮盖编号里的凭据', async () => {
  const { llm } = scripted(JSON.stringify({ understanding: '精简', ops: [{ memoryId: FAKE_SECRET.sk, action: 'rewrite', reason: '重复' }] }))
  expect(await generatePlan(input, llm)).toEqual({ ok: false, code: 'llm-invalid-output', detail: '计划里有选中以外的记忆：[已隐藏]' })
})

it('给改写项以外的记忆出稿时保留原因，遮盖编号里的凭据', async () => {
  const { llm } = scripted(JSON.stringify({ drafts: [{ memoryId: FAKE_SECRET.sk, content: '正文', summary: '摘要' }] }))
  expect(await generatePlanDrafts(plan, llm)).toEqual({ ok: false, code: 'llm-invalid-output', detail: '给改写项以外的记忆出了稿：[已隐藏]' })
})
