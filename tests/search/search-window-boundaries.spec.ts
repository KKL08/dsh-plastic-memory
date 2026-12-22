import { describe, expect, it } from 'vitest'
import { matchWindows } from '../../src/search/window.ts'
import { executeSearch } from '../../src/tools/search.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { record } from '../helpers/record.ts'
import { fakeExec } from '../helpers/exec.ts'

describe('多窗口的长度边界', () => {
  it.each([247, 300])('正文 %i 字且首尾分别命中时原样返回整段', length => {
    const content = `needle\n${'甲'.repeat(length - 15)}\nneedle\n`
    expect(content.length).toBe(length)
    expect(matchWindows(content, ['needle'], 200, 300))
      .toEqual([{ text: content, hasBefore: false, hasAfter: false }])
  })

  it('短正文的节选不比全文短，预算不足时直接降成头行', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_short', summary: '摘'.repeat(2700), content: `needle\n${'甲'.repeat(233)}\nneedle` }))
    const result = await executeSearch({ query: 'needle' }, fakeExec(), {
      store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
      host: {
        contextOf: async () => ({ workspacePath: undefined, session: { id: 's', lastSeq: 0 } }),
        toolResultPrunerOf: () => ({ config: { thresholdChars: 3000 } }),
      },
    })
    expect(result.hits[0]!.isHeadOnly).toBe(true)
    expect(result.hits[0]!.isExcerpt).toBeUndefined()
    expect(result.hits[0]!.content).toBe('')
  })

  it.each([80, 212])('同一行相邻单元间有 %i 个空白且合并不超上限时保留原文', spaces => {
    const text = `needle first。${'间'.repeat(60)}。${' '.repeat(spaces)}needle second。`
    expect(matchWindows(`${text}${'尾'.repeat(400)}`, ['needle'], 200, 300))
      .toEqual([{ text, hasBefore: false, hasAfter: true }])
  })

  it('同一行相邻单元合并超过上限时保留两个窗口和中间省略标记', async () => {
    const content = `needle first。${'间'.repeat(60)}。${' '.repeat(213)}needle second。${'尾'.repeat(2200)}`
    expect(matchWindows(content, ['needle'], 200, 300).map(w => w.text))
      .toEqual([`needle first。${'间'.repeat(60)}。`, 'needle second。'])
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_spaces', content }))
    const result = await executeSearch({ query: 'needle' }, fakeExec(), {
      store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
      host: { contextOf: async () => ({ workspacePath: undefined, session: { id: 's', lastSeq: 0 } }) },
    })
    expect(result.hits[0]!.content).toBe(`needle first。${'间'.repeat(60)}。\n[中间省略]\nneedle second。\n[后文省略]`)
  })
})
