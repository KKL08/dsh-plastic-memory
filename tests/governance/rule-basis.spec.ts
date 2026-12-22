import { describe, expect, it } from 'vitest'
import { instructionPrompt, ruleBasisFor, type InstructionFiles } from '../../src/governance/instructions.ts'
import type { BaselineTarget } from '../../src/governance/schema.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { layeredInstructions, withRenderedInstructions, type LayeredFile } from '../helpers/instructions.ts'
import { compatRules } from '../../src/governance/rule-routing.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'

// 处理建议和采纳时对照的指令文件：目标规则在最前，再装同一层里其余能核对的规则

const W = '/work/w'
const LONG = '长'.repeat(30_000)

/** 读取器：全局层和 W 层各给几份文件；读 W 时两层都在。 */
function reader(layers: Record<string, LayeredFile[] | 'unavailable'>) {
  const scopes: Scope[] = []
  const read = withRenderedInstructions(async (scope: Scope): Promise<InstructionFiles> => {
    scopes.push(scope)
    const keys = scope.kind === 'global' ? ['global'] : ['global', scopeKey(scope)]
    const picked = keys.map(k => layers[k] ?? [])
    if (picked.includes('unavailable')) return { kind: 'unavailable', reason: 'EACCES' }
    const files = picked.flat() as LayeredFile[]
    return files.length === 0 ? { kind: 'none' } : layeredInstructions(files)
  })
  return { read, scopes }
}
const target = (layer: string, text: string, file = 'AGENTS.md'): { baselineTarget: BaselineTarget } => ({ baselineTarget: { layer, file, ruleId: ruleId(text) } })

describe('依据文本', () => {
  it('全局记忆对 W 层的条目读的是 W 层：目标规则在最前，后面是同一层里其余规则，不带全局层', async () => {
    const { read, scopes } = reader({ global: [{ layer: 'global', text: '注释用英文' }], [W]: [{ layer: W, text: '提交前跑测试\n\n统一用 pnpm' }, { layer: W, file: 'CLAUDE.md', text: '缩进两格' }] })
    const basis = (await ruleBasisFor(read, target(W, '统一用 pnpm')))!
    expect(scopes).toEqual([{ kind: 'workspace', workspacePath: W }])
    expect(basis.text.indexOf('统一用 pnpm')).toBeLessThan(basis.text.indexOf('提交前跑测试'))
    expect(basis.text).toContain('缩进两格')
    expect(basis.text).not.toContain('注释用英文')
    expect(basis.basis.workspace).toBe(W)
  })

  it('依据的指纹只认层、文件和规则：同一层别的规则改了不变，规则改了字就成了另一条', async () => {
    const before = await ruleBasisFor(reader({ [W]: [{ layer: W, text: '统一用 pnpm\n\n缩进两格' }] }).read, target(W, '统一用 pnpm'))
    const after = await ruleBasisFor(reader({ [W]: [{ layer: W, text: '统一用 pnpm\n\n缩进四格' }] }).read, target(W, '统一用 pnpm'))
    expect(after!.basis).toEqual(before!.basis)
    expect(await ruleBasisFor(reader({ [W]: [{ layer: W, text: '统一用 pnpm 9\n\n缩进两格' }] }).read, target(W, '统一用 pnpm'))).toBeNull()
  })

  it('目标规则在没全部发出的文件里、但读到了：照样给依据', async () => {
    const files = layeredInstructions([{ layer: W, text: `统一用 pnpm\n\n${LONG}` }])
    expect(compatRules(files)).toMatchObject({ kind: 'found', missed: { others: [{ rule: { text: LONG } }] } })
    expect(await ruleBasisFor(reader({ [W]: [{ layer: W, text: `统一用 pnpm\n\n${LONG}` }] }).read, target(W, '统一用 pnpm'))).not.toBeNull()
  })

  it('目标规则按普通预算会被排除时，依据里仍有它的全文', async () => {
    const big = '大'.repeat(21_830)
    const text = `${big}\n\n统一用 pnpm`
    const files = layeredInstructions([{ layer: W, text }])
    expect(instructionPrompt(files)!.text).not.toContain('统一用 pnpm')
    const basis = (await ruleBasisFor(reader({ [W]: [{ layer: W, text }] }).read, target(W, '统一用 pnpm')))!
    expect(basis.text).toContain('统一用 pnpm')
  })

  it('目标规则单条就超过上限、读不出、这一层取不到：都没有依据', async () => {
    expect(await ruleBasisFor(reader({ [W]: [{ layer: W, text: LONG }] }).read, target(W, LONG))).toBeNull()
    expect(await ruleBasisFor(reader({ [W]: [{ layer: W, text: '统一用 pnpm', read: 'unread' }] }).read, target(W, '统一用 pnpm'))).toBeNull()
    expect(await ruleBasisFor(reader({ global: 'unavailable', [W]: [{ layer: W, text: '统一用 pnpm' }] }).read, target(W, '统一用 pnpm'))).toBeNull()
  })
})
