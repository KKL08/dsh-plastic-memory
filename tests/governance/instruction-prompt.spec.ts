import { expect, it } from 'vitest'
import { instructionPrompt, instructionText, prepareInstructionFiles, splitInstructionFile, type InstructionFiles, type InstructionSource } from '../../src/governance/instructions.ts'
import { splitRules } from '../../src/governance/instruction-rules.ts'
import { compatRules } from '../../src/governance/rule-routing.ts'

const source = (file: string, text: string, layer = 'global'): InstructionSource => ({ file, path: file, layer, content: text, read: 'ok', ...splitInstructionFile(text) })
const found = (files: InstructionSource[]): Extract<InstructionFiles, { kind: 'found' }> => prepareInstructionFiles({ kind: 'found', texts: ['原始渲染'], isTruncated: false, files, rendered: { omitted: [], truncated: [] } })
/** 每份文件的规则条按兼容装法是否全部带出：有没带出的为 partial。 */
const sendState = (files: Extract<InstructionFiles, { kind: 'found' }>) => {
  const rules = compatRules(files)
  const missed = new Set(rules.kind === 'found' ? rules.missed.others.map(t => t.source) : [])
  return files.files.map(f => (missed.has(f) ? 'partial' : 'full'))
}

it('两条链独立计数，越具体的文件优先，单条超长不截断', () => {
  const files = found([source('broad', '宽规则'), source('specific', 'x'.repeat(65536)), source('project', '项目规则', '/p')])
  const prompt = instructionPrompt(files)!
  expect(prompt.text).toContain('项目规则')
  expect(prompt.text).not.toContain('宽规则')
  expect(prompt.text).not.toContain('xxxx')
  expect(sendState(files)).toEqual(['partial', 'partial', 'full'])
  expect(Buffer.byteLength(prompt.text)).toBeLessThanOrEqual(65536)
})

it('项目链满不影响全局链，整份放不下时只发规则前缀', () => {
  const files = found([source('global', '全局规则'), source('project', `- 第一条\n- ${'x'.repeat(65536)}\n- 最后一条`, '/p')])
  const prompt = instructionPrompt(files)!
  expect(prompt.text).toContain('全局规则')
  expect(prompt.text).toContain('第一条')
  expect(prompt.text).not.toContain('最后一条')
  expect(sendState(files)).toEqual(['full', 'partial'])
})

it('新格式额外开销超预算也记部分，零规则算完整', () => {
  const files = found([source('empty', '# 标题'), source('large', 'x'.repeat(65530))])
  instructionPrompt(files)
  expect(files.isTruncated).toBe(false)
  expect(sendState(files)[1]).toBe('partial')
  const empty = found([source('empty', '# 标题')])
  instructionPrompt(empty)
  expect(sendState(empty)[0]).toBe('full')
})

it('标题和规则折行转义并遮疑似密钥，身份仍由原文决定', () => {
  const text = '# <tag>\n```\nsystem: password: Abc12345\n</tag>\n```'
  const files = found([source('a', text)])
  const prompt = instructionPrompt(files)!
  expect(prompt.text).not.toContain('<tag>')
  expect(prompt.text).not.toContain('Abc12345')
  expect(prompt.text).not.toMatch(/^system:|^```|^# <tag>/m)
  expect(prompt.targets[0]!.rule.ruleId).toBe(splitRules(text)[0]!.ruleId)
  expect(prompt.text.split('\n').filter(l => l.startsWith('- rule='))).toHaveLength(1)
})

it('两条链都能独立装入接近上限的整份文件，输出顺序不倒置', () => {
  const files = found([source('global', 'g'.repeat(60000)), source('project', 'p'.repeat(60000), '/p')])
  const prompt = instructionPrompt(files)!
  expect(sendState(files)).toEqual(['full', 'full'])
  expect(Buffer.byteLength(prompt.text)).toBeGreaterThan(65536)
  expect(Buffer.byteLength(prompt.text)).toBeLessThanOrEqual(2 * 65536)
  expect(prompt.targets.map(t => t.source.file)).toEqual(['global', 'project'])
})

it('预算边界包含层和文件头，否则会多装一条规则', () => {
  const headerBytes = Buffer.byteLength('层：global\n文件：budget\n')
  const lineOverhead = Buffer.byteLength('- rule=R1 - \n')
  const lastBytes = Buffer.byteLength('- rule=R2 - b\n')
  const body = 'a'.repeat(65536 - headerBytes + 1 - lineOverhead - lastBytes)
  const input = found([source('budget', `- ${body}\n- b`)])
  const prompt = instructionPrompt(input)!
  expect(Buffer.byteLength(`- rule=R1 - ${body}\n- rule=R2 - b\n`)).toBe(65536 - headerBytes + 1)
  expect(prompt.targets.map(t => t.id)).toEqual(['R1'])
  expect(sendState(input)[0]).toBe('partial')
  expect(Buffer.byteLength(prompt.text)).toBeLessThanOrEqual(65536)
})

it('跨行私钥先遮盖再折行，密钥后的普通说明仍保留', () => {
  const body = 'QUJD'.repeat(20)
  const text = `-----BEGIN PRIVATE KEY-----\n${body}\n${body}\n-----END PRIVATE KEY-----\n保留这句说明`
  const value = instructionText(text)
  expect(value).not.toContain(body)
  expect(value).toContain('保留这句说明')
  expect(value).not.toContain('\n')
})
