import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { matchWindow, matchWindows } from '../../src/search/window.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { executeSearch, renderSearchResult } from '../../src/tools/search.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { record } from '../helpers/record.ts'
import { fakeExec } from '../helpers/exec.ts'

const gap = '空'.repeat(400)
const windows = (content: string, terms: string[]) => matchWindows(content, terms, 200, 300)

describe('多个命中窗口', () => {
  it('一段命中、相邻命中和无法定位时与单窗口逐字相同', () => {
    for (const [content, terms] of [
      [`${gap}\nneedle\n${gap}`, ['needle']],
      [`${gap}\nneedle\nother needle\n${gap}`, ['needle']],
      [`${gap}\nneedle\n${gap}`, []],
      [`${gap}\nneedle\n${gap}`, ['absent']],
      ['短正文', ['短']],
    ] as const) expect(windows(content, [...terms])).toEqual([matchWindow(content, terms, 200, 300)])
  })

  it.each([2, 3])('%i 段不相邻的命中各用一份配额，按正文先后输出', k => {
    const centers = Array.from({ length: k }, (_, i) => `${'甲'.repeat(160)}needle${i}${'乙'.repeat(160)}`)
    const result = windows([gap, ...centers.flatMap(c => [c, gap])].join('\n'), ['needle'])
    expect(result).toHaveLength(k)
    result.forEach((w, i) => {
      expect(w.text).toContain(`needle${i}`)
      expect(w.text.length).toBe(Math.floor(300 / k))
      expect(w.hasBefore).toBe(true)
      expect(w.hasAfter).toBe(true)
    })
  })

  it('五段按不同词数、稀有度、位置选前三段，不按正文先后选', () => {
    const centers = ['common first', 'common second', 'rare third', 'common rare fourth', 'unique fifth']
    const result = windows([gap, ...centers.flatMap(c => [c, gap])].join('\n'), ['common', 'rare', 'unique'])
    expect(result.map(w => w.text)).toEqual(['rare third', 'common rare fourth', 'unique fifth'])
  })

  it('每段用最好的单元作代表，覆盖和稀有度相同取最靠前的段', () => {
    const centers = ['common\ncommon rare', 'common rare', 'common rare', 'common rare']
    expect(windows([gap, ...centers.flatMap(c => [c, gap])].join('\n'), ['common', 'rare']).map(w => w.text))
      .toEqual(['common\ncommon rare', 'common rare', 'common rare'])
  })

  it('展开后重叠或相接的窗口合并，不补新的命中段', () => {
    for (const middle of ['间隔', '间'.repeat(60), `${'间'.repeat(60)}\n${'隔'.repeat(60)}`]) {
      const content = `${gap}\nneedle first\n${middle}\nneedle second\n${gap}`
      expect(windows(content, ['needle'])).toEqual([{ text: `needle first\n${middle}\nneedle second`, hasBefore: true, hasAfter: true }])
    }
  })

  it('同一行窗口之间的长空白不并入正文，仍保留两个窗口', () => {
    const content = `needle first。${' '.repeat(400)}间隔。needle second。${'末尾'.repeat(200)}`
    const result = windows(content, ['needle'])
    expect(result.map(w => w.text)).toEqual(['needle first。', '间隔。needle second。'])
    expect(result.reduce((n, w) => n + w.text.length, 0)).toBeLessThanOrEqual(300)
  })

  it('跨行的硬切窗口不补回已经省掉的行首缩进', () => {
    const content = `${'needle'.repeat(13)}${' '.repeat(400)}\r\n${'needle'.repeat(2)}\r\n${SECRET_MASK}\r\n${' '.repeat(400)}${'needle'.repeat(9)}`
    const result = windows(content, ['needle'])
    expect(result).toHaveLength(2)
    expect(result.reduce((n, w) => n + w.text.length, 0)).toBe(247)
  })

  it('随机正文的总窗口不超过 300 个 UTF-16 单元，代理对和遮盖占位保持完整（种子 5202，120 轮）', () => {
    fc.assert(fc.property(fc.array(fc.constantFrom('needle', 'other', '。', '\r\n', '\n', '😀', SECRET_MASK, '甲'.repeat(80), ' '.repeat(400)), { minLength: 30, maxLength: 150 }), parts => {
      const result = windows(parts.join(''), ['needle', 'other'])
      expect(result.length).toBeLessThanOrEqual(3)
      expect(result.reduce((n, w) => n + w.text.length, 0)).toBeLessThanOrEqual(300)
      for (const w of result) {
        expect(w.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
        expect([...w.text.split(SECRET_MASK).join('')].filter(c => SECRET_MASK.includes(c))).toEqual([])
      }
    }), { seed: 5202, numRuns: 120 })
  })

  it('检索节选在窗口之间加中间省略标记，首尾保留原标记', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_windows', content: [gap.repeat(2), 'needle first', gap.repeat(2), 'needle second', gap.repeat(2)].join('\n') }))
    const result = await executeSearch({ query: 'needle' }, fakeExec(), {
      store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
      host: { contextOf: async () => ({ workspacePath: undefined, session: { id: 's', lastSeq: 0 } }) },
    })
    expect(result.hits[0]!.content).toBe('[前文省略]\nneedle first\n[中间省略]\nneedle second\n[后文省略]')
    expect(result.hits[0]!.isExcerpt).toBe(true)
    expect(renderSearchResult(result)).toContain('[中间省略]')
  })
})
