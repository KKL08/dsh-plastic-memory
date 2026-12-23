import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ruleId, splitRuleBlocks, splitRules, type InstructionRule } from '../../src/governance/instruction-rules.ts'
import { randomMarkdownSamples } from '../helpers/random-markdown.ts'

/** 改动切分前用当时的 splitRules 生成的结果：手写样本加固定种子的随机文档。 */
const frozen = JSON.parse(readFileSync(new URL('../fixtures/split-rules-before.json', import.meta.url), 'utf8')) as {
  seed: number
  runs: number
  cases: Array<{ text: string; rules: InstructionRule[] }>
}

/** 测试自己写的去重投影：同一身份只留第一次出现的块。 */
function dedup(text: string): InstructionRule[] {
  const seen = new Set<string>()
  return splitRuleBlocks(text).filter(b => !seen.has(b.ruleId) && seen.add(b.ruleId)).map(b => ({ ruleId: b.ruleId, text: b.text, headings: b.headings }))
}

describe('带位置的规则块切分', () => {
  it('去重投影和切分改动前固定下来的结果逐项相同', () => {
    expect(frozen.cases.length).toBeGreaterThan(500)
    for (const c of frozen.cases) {
      expect(dedup(c.text), JSON.stringify(c.text)).toEqual(c.rules)
      expect(splitRules(c.text), JSON.stringify(c.text)).toEqual(c.rules)
    }
  })

  it('保留归一后重复的块，各自记下行范围和种类', () => {
    expect(splitRuleBlocks('# A\n- ABC\n\n段落\n续行\n+ abc\n| a |\n```\nx\n```').map(b => [b.kind, b.start, b.end, b.text, b.headings])).toEqual([
      ['list', 1, 2, '- ABC', ['A']],
      ['paragraph', 3, 5, '段落\n续行', ['A']],
      ['list', 5, 6, '+ abc', ['A']],
      ['table', 6, 7, '| a |', ['A']],
      ['fence', 7, 10, '```\nx\n```', ['A']],
    ])
  })

  it('行号按 \\r\\n、\\n、\\r 三种换行切出的行计，开头的 BOM 不占行', () => {
    expect(splitRuleBlocks('﻿- a\r\n- b\r- c\n\n- d').map(b => [b.start, b.text])).toEqual([[0, '- a'], [1, '- b'], [2, '- c'], [4, '- d']])
  })

  it(`固定种子${frozen.seed}的${frozen.runs}轮随机文档：块按行有序不重叠，原文和身份都取自所在的行`, () => {
    const samples = randomMarkdownSamples(20261201, 500)
    expect(samples).toEqual(frozen.cases.slice(-500).map(c => c.text))
    for (const text of samples) {
      const lines = text.replace(/^﻿/, '').split(/\r\n|\n|\r/)
      let last = 0
      for (const b of splitRuleBlocks(text)) {
        expect(b.start).toBeGreaterThanOrEqual(last)
        expect(b.end).toBeGreaterThan(b.start)
        expect(b.text).toBe(lines.slice(b.start, b.end).join('\n'))
        expect(b.ruleId).toBe(ruleId(b.text))
        last = b.end
      }
    }
  })
})
