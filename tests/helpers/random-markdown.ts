import fc from 'fast-check'

/** 词表故意很小：随机文档里常出现归一后相同的规则。 */
const WORDS = ['Keep', 'keep', 'rule', 'pnpm', '使用', '规则', 'ABC', 'abc', 'Ｋｅｅｐ', 'x']

const word = fc.constantFrom(...WORDS)
const words = fc.array(word, { minLength: 1, maxLength: 3 }).map(ws => ws.join(' '))

/** 一行 Markdown：覆盖现有切分认得的各种行，也覆盖它认不出的（下划线标题、跨行注释、引用、缩进代码）。 */
const line = fc.oneof(
  fc.tuple(fc.integer({ min: 1, max: 4 }), words).map(([n, w]) => `${'#'.repeat(n)} ${w}`),
  words.map(w => `\t# ${w}`),
  words.map(w => `- ${w}`),
  words.map(w => `  + ${w}`),
  words.map(w => `* ${w}`),
  fc.tuple(fc.integer({ min: 1, max: 12 }), words, fc.constantFrom('.', ')')).map(([n, w, s]) => `${n}${s} ${w}`),
  words,
  words.map(w => `${w}  `),
  fc.constant(''),
  fc.constant('   '),
  fc.constantFrom('```', '```ts', '~~~', '````', '  ```'),
  words.map(w => `| ${w} | b |`),
  fc.constant('| -- | -- |'),
  words.map(w => `<!-- ${w} -->`),
  words.map(w => `<!-- ${w}`),
  fc.constant('-->'),
  fc.constantFrom('---', '***', '___', '- - -', '===', '=='),
  words.map(w => `    ${w}`),
  words.map(w => `> ${w}`),
  fc.constantFrom('- ', '+ ', '1. '),
  words.map(w => `－ ${w}`),
)

/** 随机 Markdown 全文：换行混用 \n、\r\n、\r，可带 BOM，最后一行可能没有换行。 */
export const randomMarkdown = fc.tuple(
  fc.boolean(),
  fc.array(fc.tuple(line, fc.constantFrom('\n', '\n', '\n', '\r\n', '\r')), { minLength: 0, maxLength: 14 }),
  fc.boolean(),
).map(([bom, rows, trailing]) => {
  const body = rows.map(([l, eol], i) => (i === rows.length - 1 && !trailing ? l : l + eol)).join('')
  return (bom ? '﻿' : '') + body
})

/** 固定种子生成一批文档，重放结果只取决于种子和轮数。 */
export function randomMarkdownSamples(seed: number, runs: number): string[] {
  return fc.sample(randomMarkdown, { seed, numRuns: runs })
}
