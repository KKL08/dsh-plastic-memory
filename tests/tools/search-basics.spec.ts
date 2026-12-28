import { describe, expect, it } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import { executeSearch, renderSearchResult, truncationNote, type SearchToolDeps } from '../../src/tools/search.ts'
import { countSearchHits } from '../../client/hosts/dsh/chat/tool-summary.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemorySnapshot } from '../../src/governance/schema.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { record } from '../helpers/record.ts'
import { STALENESS_NOTE } from '../../src/record-freshness.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'

const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const session = { id: 's1', lastSeq: 1 }

async function seed(store: MemoryStore, content: string, confidence = 0.9) {
  const r = await runSavePipeline({
    action: 'create', name: content.slice(0, 6), type: 'knowledge', scope: 'workspace',
    content, summary: content.slice(0, 10),
    tags: [], sourceMode: 'user-explicit', confidence, force: true,
  }, { store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), workspacePath: '/proj', session })
  if (r.kind !== 'saved') throw new Error(r.kind)
  return r.record
}

function makeSearchDeps(store: MemoryStore): SearchToolDeps {
  return {
    store,
    registry,
    host: { contextOf: async () => ({ workspacePath: '/proj', session }) },
  }
}

describe('executeSearch', () => {
  it('按 confidence 降序排序并截断 limit', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await seed(store, '低置信条目', 0.5)
    const high = await seed(store, '高置信条目', 0.9)
    const result = await executeSearch({ query: '条目', limit: 1 }, fakeExec(), makeSearchDeps(store))
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0].id).toBe(high.id)
  })

  it('命中后更新召回统计', async () => {
    const stats = new InMemoryBatchKvTable<RecallStats>()
    const store = new MemoryStore(new InMemoryTable(), undefined, stats)
    const r = await seed(store, '某个知识')
    await executeSearch({ query: '知识' }, fakeExec(), makeSearchDeps(store))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect((await stats.get(r.id))!.recallCount).toBe(1)
  })

  it('与注入同口径：明确密钥遮成占位，疑似密钥照原文（用户确认过），name 不含密钥时文件路径照给', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await store.put(record({ id: 'mem_key', name: '网关', summary: `网关 key ${FAKE_SECRET.sk}`, content: `部署用 ${FAKE_SECRET.github}，预发库密码: Abc12345` }))
    const result = await executeSearch({ query: '网关' }, fakeExec(), makeSearchDeps(store))
    expect(result.hits[0]).toMatchObject({
      id: 'mem_key', summary: `网关 key ${SECRET_MASK}`, content: `部署用 ${SECRET_MASK}，预发库密码: Abc12345`,
    })
    expect(result.hits[0].path!.length).toBeGreaterThan(0)
    const text = renderSearchResult(result)
    expect(text).not.toContain(FAKE_SECRET.sk)
    expect(text).not.toContain(FAKE_SECRET.github)
  })

  it('超过衰退期未确认的命中带陈旧度标注', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const r = await seed(store, '老知识')
    await store.put({ ...(await store.get(r.id))!, lastConfirmedAt: Date.now() - 100 * 86_400_000 }) // knowledge 衰减 90 天
    const result = await executeSearch({ query: '老知识' }, fakeExec(), makeSearchDeps(store))
    expect(result.hits[0].stalenessNote).toBe(STALENESS_NOTE(100))
  })
})

describe('executeSearch：命中多于返回条数时说明总数', () => {
  const seedMany = async (store: MemoryStore, n: number) => {
    for (let i = 0; i < n; i++) await seed(store, `发版条目第${i}号`)
  }

  it('截断时说明共命中几条、列了第几条，给出下一页的 offset 与换更具体关键词两条路', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await seedMany(store, 3)
    const r = await executeSearch({ query: '发版条目', limit: 1 }, fakeExec(), makeSearchDeps(store))
    expect(r.hits).toHaveLength(1)
    expect(r.moreNote).toBe('共命中 3 条，这次列出第 1 条。下一页用 offset: 1，想缩小范围可以换更具体的关键词。')
    expect(r.moreNote).toBe(truncationNote(3, 0, 1))
    expect(r.moreNote).not.toContain('limit')
    const text = renderSearchResult(r)
    expect(text.startsWith(r.moreNote!)).toBe(true)
    expect(countSearchHits(text)).toBe(1)
  })

  it('没有截断时不附说明', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await seedMany(store, 2)
    const r = await executeSearch({ query: '发版条目' }, fakeExec(), makeSearchDeps(store))
    expect(r.hits).toHaveLength(2)
    expect(r.moreNote).toBeUndefined()
  })

  it('limit 已到上限 50（含传入更大的值）时，给下一页的 offset 和换更具体的关键词，不再建议调大 limit', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await seedMany(store, 52)
    for (const limit of [50, 80]) {
      const r = await executeSearch({ query: '发版条目', limit }, fakeExec(), makeSearchDeps(store))
      expect(r.hits).toHaveLength(50)
      expect(r.moreNote).toBe('共命中 52 条，这次列出第 1–50 条。下一页用 offset: 50，想缩小范围可以换更具体的关键词。')
      expect(r.moreNote).not.toContain('调大 limit')
    }
  })

  it('部分命中的说明与截断说明同时出现：两句都在命中列表之前', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    await seedMany(store, 3)
    const r = await executeSearch({ query: '发版条目 周报', limit: 1 }, fakeExec(), makeSearchDeps(store))
    expect(r.noteCode).toBe('or-fallback')
    // 结果全是部分命中、没有全命中：all 只会搜空，截断说明不提它
    expect(r.moreNote).toBe(truncationNote(3, 0, 1))
    const head = renderSearchResult(r).split('\n\n')[0]!
    expect(head).toContain(r.note!)
    expect(head).toContain(r.moreNote!)
  })
})
