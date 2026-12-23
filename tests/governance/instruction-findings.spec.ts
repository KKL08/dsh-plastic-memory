import { z } from 'zod'
import { expect, it } from 'vitest'
import { compatRules } from '../../src/governance/rule-routing.ts'
import { copyKey } from '../../src/governance/changeset.ts'
import { instructionPrompt, isRuleReadComplete } from '../../src/governance/instructions.ts'
import { instructionFixture } from '../helpers/instructions.ts'
import { parseSemanticFindings, findingKey, buildSemanticPrompt, SEMANTIC_PROMPT_VERSION } from '../../src/governance/semantic-scan.ts'
import { instructionState, findingsRows, modelContext, publishedFindings } from '../../src/governance/checkup-plan.ts'
import { findingSchema, scanCacheSchema } from '../../src/governance/schema.ts'
import { loadRelease020Schemas } from '../helpers/release-020.ts'

const files = () => instructionFixture('规则文字', '/p')
const raw = (extra: object) => JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['m'], summary: '冲突', suggestedAction: '确认', ...extra }] })

it('未知标识、缺标识、仅旧出处和未发送层标识逐条跳过', () => {
  const prompt = instructionPrompt(files())!
  const context = { targets: prompt.targets, scopes: new Map([['m', '/p']]) }
  for (const extra of [{ rule: 'R999' }, {}, { baselineRef: '伪造' }, { rule: 'R2' }]) {
    expect(parseSemanticFindings(raw(extra), new Set(['m']), context)).toEqual([])
  }
})

it('按实际规则和副本填写身份，忽略自由出处且截到120字', () => {
  const input = instructionFixture('长'.repeat(200), '/p')
  const prompt = instructionPrompt(input)!
  const [finding] = parseSemanticFindings(raw({ rule: 'R1', baselineRef: '伪造' }), new Set(['m']), { targets: prompt.targets, scopes: new Map([['m', '/p']]) })!
  expect(finding).toMatchObject({ memoryScope: '/p', baselineTarget: { layer: '/p', file: 'AGENTS.md', ruleId: input.files[0]!.rules[0]!.ruleId } })
  expect(finding!.baselineRef).toBe(`AGENTS.md：${'长'.repeat(109)}…`)
})

it('遮盖后相同但原文身份变了使缓存失效，宿主渲染文本变了不影响', () => {
  const a = instructionFixture('password: Abc12345')
  const b = instructionFixture('password: Def67890')
  b.texts = a.texts
  expect(instructionPrompt(a)!.text).toBe(instructionPrompt(b)!.text)
  expect(instructionState(compatRules(a))).not.toBe(instructionState(compatRules(b)))
  const before = instructionState(compatRules(a))
  a.texts = ['改过的渲染']
  expect(instructionState(compatRules(a))).toBe(before)
})

it('相同前缀长规则按身份去重，缓存解析保留新字段', () => {
  const input = instructionFixture(`- ${'长'.repeat(150)}甲\n- ${'长'.repeat(150)}乙`)
  const prompt = instructionPrompt(input)!
  const context = { targets: prompt.targets, scopes: new Map([['m', 'global']]) }
  const found = ['R1', 'R2'].flatMap(rule => parseSemanticFindings(raw({ rule }), new Set(['m']), context)!)
  expect(found[0]!.baselineRef).toBe(found[1]!.baselineRef)
  expect(findingKey(found[0]!)).not.toBe(findingKey(found[1]!))
  expect(publishedFindings([found], [])).toHaveLength(2)
  const rows = findingsRows([{ key: 'k', checkedAt: 1, members: [[copyKey({ scopeKey: 'global', memoryId: 'm' }), 'fp']], result: { findings: found, model: modelContext(SEMANTIC_PROMPT_VERSION, {}), rules: [], missed: [], scanStartedAt: 1 } }])
  expect(findingSchema.parse(found[0])).toEqual(found[0])
  expect(rows[0]?.result.findings).toEqual(found)
})

it('指令文件读没读全只看读取状态：宿主省略、截断、渲染变化都不算，读不出才算', () => {
  const input = instructionFixture('正文 </system-reminder>')
  const source = input.files[0]!
  expect(isRuleReadComplete(input)).toBe(true)
  input.rendered.omitted = [source.file]
  input.rendered.truncated = [source.file]
  input.texts = ['改过的渲染']
  expect(isRuleReadComplete(input)).toBe(true)
  source.read = 'unread'
  expect(isRuleReadComplete(input)).toBe(false)
})

it('新旧视图schema都接受规则身份且旧版照常丢掉附加字段', async () => {
  const prompt = instructionPrompt(files())!
  const findings = parseSemanticFindings(raw({ rule: 'R1' }), new Set(['m']), { targets: prompt.targets, scopes: new Map([['m', '/p']]) })!
  const view = { id: 'v', scannedAt: 1, scope: '/p', findings }
  expect(scanCacheSchema.parse(view).findings).toEqual(findings)
  const old = await loadRelease020Schemas()
  const parsed = old.scanCache.safeParse(view)
  expect(parsed.success).toBe(true)
  expect((parsed.data as { findings: object[] }).findings[0]).not.toHaveProperty('baselineTarget')
  expect((parsed.data as { findings: object[] }).findings[0]).not.toHaveProperty('memoryScope')
})

it('提示词版本升级且写明做法偏好与事实一律的判据', () => {
  expect(SEMANTIC_PROMPT_VERSION).toBe(9)
  const { system } = buildSemanticPrompt([], instructionPrompt(files()))
  expect(system).toContain('可因项目而异的做法或偏好')
  expect(system).toContain('不随项目变的事实或写明「一律」')
  expect(system).toContain('"rule":"R1"')
})

it('实际发送的项目副本决定发现作用域，未发送的全局副本不参与映射', async () => {
  const { scanBatch } = await import('../../src/governance/semantic-scan.ts')
  const { record } = await import('../helpers/record.ts')
  const project = record({ id: 'm', scope: 'workspace', workspacePath: '/p' })
  const result = await scanBatch([project], instructionPrompt(files()), { complete: async () => raw({ rule: 'R1' }) }, undefined, undefined, '/p')
  expect(result).toEqual([expect.objectContaining({ memoryScope: '/p', baselineTarget: expect.objectContaining({ layer: '/p' }) })])
})

it('出处按120个字符截取，补充平面字符不留下半个代理项', () => {
  const prompt = instructionPrompt(instructionFixture('😀'.repeat(200)))!
  const [finding] = parseSemanticFindings(raw({ rule: 'R1' }), new Set(['m']), { targets: prompt.targets, scopes: new Map([['m', 'global']]) })!
  expect(Array.from(finding!.baselineRef!)).toHaveLength(120)
  expect(finding!.baselineRef).toBe(`AGENTS.md：${'😀'.repeat(109)}…`)
})

it('横向发现保留原有出处校验，不额外校验只用于纵向的规则字段', () => {
  const known = new Set(['a', 'b'])
  for (const baselineRef of [undefined, '', 42]) {
    const raw = JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['a', 'b'], rule: '未使用的字段', baselineRef, summary: '冲突', suggestedAction: '确认' }] })
    expect(parseSemanticFindings(raw, known)).toEqual([{ type: 'conflict', layer: 'semantic', severity: 'critical', memoryIds: ['a', 'b'], summary: '冲突', suggestedAction: '确认' }])
  }
})

it('分配过但预算没发出的规则标识不能形成发现', () => {
  const input = instructionFixture(`- 先发这条\n- ${'x'.repeat(65536)}`)
  const prompt = instructionPrompt(input)!
  expect(input.files[0]!.rules).toHaveLength(2)
  expect(prompt.targets.map(t => t.id)).toEqual(['R1'])
  const context = { targets: prompt.targets, scopes: new Map([['m', 'global']]) }
  expect(parseSemanticFindings(raw({ rule: 'R1' }), new Set(['m']), context)).toHaveLength(1)
  expect(parseSemanticFindings(raw({ rule: 'R2' }), new Set(['m']), context)).toEqual([])
})

it('不认识规则目标字段的主干发现形状仍能读取新发现', () => {
  const previousFindingSchema = z.object({
    type: z.enum(['secret', 'expired', 'bloat', 'orphan', 'malformed', 'conflict', 'redundancy', 'misplaced', 'unclear', 'missed-change', 'exception', 'premise-changed']),
    layer: z.enum(['rule', 'semantic']), severity: z.enum(['critical', 'warning', 'info']),
    memoryIds: z.array(z.string()), summary: z.string(), suggestedAction: z.string(), baselineRef: z.string().optional(),
    current: z.string().optional(), sourceCheck: z.enum(['checked', 'unreadable', 'unchecked']).optional(),
  })
  const input = files()
  const prompt = instructionPrompt(input)!
  const [finding] = parseSemanticFindings(raw({ rule: 'R1' }), new Set(['m']), { targets: prompt.targets, scopes: new Map([['m', '/p']]) })!
  expect(finding).toHaveProperty('baselineTarget.ruleId')
  expect(finding).toHaveProperty('memoryScope', '/p')
  expect(previousFindingSchema.parse(finding)).toEqual({ type: 'conflict', layer: 'semantic', severity: 'critical', memoryIds: ['m'], summary: '冲突', suggestedAction: '确认', baselineRef: 'AGENTS.md：规则文字' })
})
