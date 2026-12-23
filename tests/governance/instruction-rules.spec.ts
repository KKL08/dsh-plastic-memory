import { describe, expect, it } from 'vitest'
import * as rules from '../../src/governance/instruction-rules.ts'

describe('规则条切分', () => {
  it.each([
    ['围栏', '```ts\n# 代码\n- x\n```', ['```ts\n# 代码\n- x\n```']],
    ['闭合围栏必须同字符且不短于开头', '````ts\na\n```\n~~~\nb\n````', ['````ts\na\n```\n~~~\nb\n````']],
    ['波浪围栏和未闭合', '~~~\na\n~~~~\n\n```\nb', ['~~~\na\n~~~~', '```\nb']],
    ['表格', '| a | b |\n | -- | -- |\n| x | y |', ['| a | b |\n | -- | -- |\n| x | y |']],
    ['嵌套列表和续行', '- 外层\n  续行\n  + 内层\n2) 下一条', ['- 外层\n  续行', '  + 内层', '2) 下一条']],
    ['段落与边界', '# 标题\n段一\n续行\n\n---\n<!-- 注释 -->\n段二', ['段一\n续行', '段二']],
    ['空文件', '', []], ['只有标题', '# a\n\n## b', []],
    ['重复规则', '- ABC\n+ abc', ['- ABC']],
  ])('%s按块切分', (_, text, expected) => {
    expect(rules.splitRules(text).map(r => r.text)).toEqual(expected)
  })

  it('标题路径随层级更新，代码块里的标题不改变路径', () => {
    expect(rules.splitRules('# A\n## B\n- 一\n## C\n```\n# D\n```').map(r => r.headings)).toEqual([['A', 'B'], ['A', 'C']])
  })

  it('固定种子20261115的60轮插删和格式变化保持未改规则身份', () => {
    let seed = 20261115
    const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
    const id = rules.ruleId('- Keep This Rule')
    for (let i = 0; i < 60; i++) {
      const extra = Array.from({ length: random() % 12 }, (_, j) => `- extra ${i} ${j}`)
      const at = random() % (extra.length + 1)
      extra.splice(at, 0, ['+ KEEP   THIS RULE', '1) keep this rule', '* Ｋｅｅｐ This Rule'][random() % 3]!)
      const text = `# heading ${random()}\n\n${extra.join('\n')}`
      expect(rules.splitRules(text).filter(r => r.ruleId === id)).toHaveLength(1)
      expect(rules.splitRules(text).find(r => r.ruleId === id)?.ruleId).toBe(id)
      expect(rules.splitRules('- Keep This Rule')[0]!.ruleId).toBe(id)
    }
    expect(rules.ruleId('Keep That Rule')).not.toBe(id)
  })
})

it('归一后为空的列表符号不产生规则，制表缩进的标题更新路径', () => {
  expect(rules.splitRules('- \n\n+ ')).toEqual([])
  expect(rules.splitRules('\t# 标题\n正文')[0]!.headings).toEqual(['标题'])
})
