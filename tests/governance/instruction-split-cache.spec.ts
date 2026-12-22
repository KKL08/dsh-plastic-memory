import { describe, expect, it } from 'vitest'
import { createSplitCache, SPLIT_CACHE_MAX } from '../../src/governance/instructions.ts'
import { splitRules, type InstructionRule } from '../../src/governance/instruction-rules.ts'

/** 数切分次数的切分函数：真实切法，每调一次记一次。 */
function counting() {
  const calls: string[] = []
  const split = (text: string): InstructionRule[] => {
    calls.push(text)
    return splitRules(text)
  }
  return { calls, split }
}

describe('指令文件的切分缓存', () => {
  it('同一份原文只切一次，第二次拿到同一份结果；规则和实义词下标对应', () => {
    const { calls, split } = counting()
    const cache = createSplitCache(split)
    const first = cache('# 构建\n\n统一用 pnpm\n\n提交前跑测试')
    const second = cache('# 构建\n\n统一用 pnpm\n\n提交前跑测试')
    expect(calls).toHaveLength(1)
    expect(second).toBe(first)
    expect(first.rules.map(r => r.text)).toEqual(['统一用 pnpm', '提交前跑测试'])
    expect(first.terms).toHaveLength(2)
    expect(first.terms[0]).toContain('pnpm')
    // 标题路径也算规则一侧的文字
    expect(first.terms[0]).toContain('构建')
  })

  it('改一个字就重切；只差换行风格或 BOM 的原文也各切各的', () => {
    const { calls, split } = counting()
    const cache = createSplitCache(split)
    cache('统一用 pnpm')
    cache('统一用 pnpm9')
    cache('统一用 pnpm\r\n')
    cache('﻿统一用 pnpm')
    expect(calls).toHaveLength(4)
  })

  it('超过上限丢最早放进去的那份；命中不改变先后', () => {
    const { calls, split } = counting()
    const cache = createSplitCache(split)
    for (let i = 0; i < SPLIT_CACHE_MAX; i++) cache(`规则 ${i}`)
    expect(calls).toHaveLength(SPLIT_CACHE_MAX)
    // 命中最早那份，不把它挪到最后
    cache('规则 0')
    expect(calls).toHaveLength(SPLIT_CACHE_MAX)
    cache('规则 新来的')
    expect(calls).toHaveLength(SPLIT_CACHE_MAX + 1)
    cache('规则 1')
    expect(calls).toHaveLength(SPLIT_CACHE_MAX + 1)
    cache('规则 0')
    expect(calls).toHaveLength(SPLIT_CACHE_MAX + 2)
  })

  it('缓存里的结果改不动：规则文字、标题数组、实义词数组、结果数组都冻结，下次命中拿到的仍是原样', () => {
    const cache = createSplitCache(splitRules)
    const hit = cache('# 构建\n\n统一用 pnpm')
    const rule = hit.rules[0]!
    expect(() => { (rule as { text: string }).text = '改过' }).toThrow(TypeError)
    expect(() => { (rule.headings as string[]).push('多一层') }).toThrow(TypeError)
    expect(() => { (hit.terms[0] as string[]).push('多一个词') }).toThrow(TypeError)
    expect(() => { (hit.rules as InstructionRule[]).pop() }).toThrow(TypeError)
    const again = cache('# 构建\n\n统一用 pnpm')
    expect(again.rules).toEqual([{ ruleId: rule.ruleId, text: '统一用 pnpm', headings: ['构建'] }])
    expect(again.terms[0]).not.toContain('多一个词')
  })
})
