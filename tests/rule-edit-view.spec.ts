import { describe, expect, it } from 'vitest'
import { GUI_VIEW_VERSION, pendingViewSchema, type PendingItem } from '../src/gui/contract.ts'
import { parseView } from '../client/gateway.ts'
import type { ReadInstructions } from '../src/governance/instructions.ts'
import { env, ok } from './helpers/gui-command-env.ts'
import { RULE_LINE, ruleCard } from './helpers/rule-edit-card.ts'

const SECRET = `sk-ant-api03-${'S'.repeat(40)}`

async function itemOf(c: Awaited<ReturnType<typeof ruleCard>>): Promise<Extract<PendingItem, { kind: 'conflict-vertical' }>> {
  ok(await c.e.run({ cmd: 'refresh-views' }))
  const view = pendingViewSchema.parse(await c.e.readView('pending'))
  const item = view.items.find(i => 'decisionId' in i && i.decisionId === c.entry.id)
  expect(item?.kind).toBe('conflict-vertical')
  return item as Extract<PendingItem, { kind: 'conflict-vertical' }>
}

async function editStored(c: Awaited<ReturnType<typeof ruleCard>>, patch: { beforeLine?: string; replacement?: string; afterLine?: string }) {
  const entry = (await c.e.sidecar.pending.get(c.entry.id))!
  await c.e.sidecar.pending.put(entry.id, { ...entry, suggestion: { ...entry.suggestion!, ruleEdit: { ...entry.suggestion!.ruleEdit!, ...patch } } })
}

describe('视图里改那一句的建议', () => {
  it('带文件名、生成时的整行、改后正文、改后整行；视图版本是 23', async () => {
    const c = await ruleCard()
    const item = await itemOf(c)
    expect(item.suggestion).toMatchObject({ action: 'edit-rule', ops: [], ruleEdit: { fileName: 'AGENTS.md', beforeLine: RULE_LINE, replacement: '用 pnpm 安装依赖', afterLine: '- 用 pnpm 安装依赖' } })
    expect(GUI_VIEW_VERSION).toBe(23)
    expect((await c.e.readView('pending') as { version: number }).version).toBe(23)
  })

  it.each([
    ['改后正文手改成含密钥', { replacement: `用 ${SECRET} 安装` }],
    ['整行手改成含密钥', { beforeLine: `- 用 ${SECRET} 安装` }],
    ['改后正文手改成多行', { replacement: '用 pnpm\n安装依赖' }],
    ['整行手改成多行', { beforeLine: '- 用 npm\n- 安装依赖' }],
    ['改后正文手改得过长', { replacement: '长'.repeat(5000) }],
    ['改后正文手改成空', { replacement: '' }],
    ['改后整行手改成含密钥', { afterLine: `- 用 ${SECRET} 安装` }],
    ['改后整行手改成多行', { afterLine: '- 用 pnpm\n- 安装依赖' }],
  ])('%s：卡上不带这条建议的可应用形态', async (_, patch) => {
    const c = await ruleCard()
    await editStored(c, patch)
    const item = await itemOf(c)
    expect(item.suggestion).toBeUndefined()
    expect(JSON.stringify(item)).not.toContain(SECRET)
  })

  it('写视图时不读指令文件', async () => {
    let reads = 0
    const c = await ruleCard()
    const counting: ReadInstructions = Object.assign((scope: Parameters<ReadInstructions>[0]) => { reads++; return c.read(scope) }, {
      readRendered: (scope: Parameters<ReadInstructions>[0]) => { reads++; return c.read.readRendered(scope) },
    })
    const other = env({ readInstructions: counting })
    ok(await other.run({ cmd: 'refresh-views' }))
    expect(reads).toBe(0)
    const view = pendingViewSchema.parse(await other.readView('pending'))
    expect(view.items.some(i => 'decisionId' in i && i.decisionId === c.entry.id)).toBe(true)
  })

  it('视图版本两头对不上都按需要刷新处理', () => {
    const view = { version: GUI_VIEW_VERSION, dot: 'none', items: [], levelCounts: { 'must-fix': 0, 'your-call': 0, advice: 0 }, typeLabels: {} }
    expect(parseView('pending', JSON.stringify({ ...view, version: 20 }))).toEqual({ status: 'outdated' })
    expect(parseView('pending', JSON.stringify({ ...view, version: GUI_VIEW_VERSION + 1 }))).toEqual({ status: 'outdated' })
  })
})
