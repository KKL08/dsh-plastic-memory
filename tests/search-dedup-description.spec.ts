import { readFile } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { createSearchTool } from '../src/tools/search-tool.ts'
import { MemoryStore } from '../src/store.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import { InMemoryBatchKvTable } from './helpers/in-memory-kv.ts'
import { InMemoryTable } from './helpers/in-memory-table.ts'

it('指南交代会话去重、多窗口节选及按 id 取全文；工具说明交代按 id 取全文，去重和节选由结果标出', async () => {
  const tool = createSearchTool({
    store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
    host: { contextOf: async () => ({ workspacePath: undefined, session: { id: 's', lastSeq: 0 } }) },
  })
  const guide = await readFile(new URL('../guide/how-it-works.md', import.meta.url), 'utf8')
  expect(guide).toContain('本会话已给过且内容未变')
  expect(guide).toContain('最多三个命中片段')
  expect(guide).toContain('query 填 id')
  expect(tool.description).toContain('query 填它的 id')
})
