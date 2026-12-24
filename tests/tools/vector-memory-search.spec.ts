import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { executeSearch, renderSearchResult } from '../../src/tools/search.ts'
import type { SearchArgs } from '../../src/tools/search.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { memoryText, QUERY_TIMEOUT_MS } from '../../src/vector/embedding.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { fakeExec } from '../helpers/exec.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { useVectorClock, writeMemoryFile } from '../helpers/vector.ts'
import { writeTopicIndex } from '../helpers/topic-fixture.ts'

const now = 1_700_000_000_000
const workspacePath = '/project'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const fetcher = vi.fn<typeof fetch>()
const source = { enabled: true, model: 'test', baseUrl: 'https://embed.test' }
let root: string
let store: MemoryStore
let vectors: VectorLayer

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-vector-search-'))
  useVectorClock(now)
  const stats = new InMemoryBatchKvTable<RecallStats>()
  store = new MemoryStore(new FileTable({ root, stats, now: () => now }), undefined, stats)
  vectors = new VectorLayer(join(root, '.state'), async () => undefined)
  vi.stubGlobal('fetch', fetcher)
})

afterEach(async () => {
  vectors.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  fetcher.mockReset()
  await rm(root, { recursive: true, force: true })
})

const memory = (id: string, content: string, extra: Partial<MemoryRecord> = {}) =>
  record({ id, name: id, content, summary: '摘要', createdAt: now, updatedAt: now, lastConfirmedAt: now, ...extra })

const write = (r: MemoryRecord) => writeMemoryFile(root, r)

function search(args: SearchArgs, outputBudget = 8000) {
  const deps = {
    store, registry, vectors, now: () => now,
    outputBudget: () => outputBudget,
    host: { toolResultPrunerOf: () => undefined, contextOf: async () => ({ workspacePath, session: { id: 's', lastSeq: 1 } }) },
  }
  return executeSearch(args, fakeExec(), deps)
}

it('语义关闭时关键词输出与接入前逐字一致', async () => {
  await write(memory('mem_one', 'release guide'))
  await write(memory('mem_two', '发布手册'))
  const result = await search({ query: 'release checklist' })
  expect(renderSearchResult(result)).toBe([
    '没有记忆同时含全部关键词，以下按相关性排序。',
    '各关键词命中的记忆条数：release 1、checklist 0。范围内一条都没命中的：checklist。',
    '',
    `[mem_one] knowledge｜摘要 · 匹配：release · ${join(root, GLOBAL_DIR, 'mem_one.md')}`,
    'release guide',
  ].join('\n'))
  expect(fetcher).not.toHaveBeenCalled()
})

function response(embeddings: number[][]) {
  return Response.json({ data: embeddings.map((embedding, index) => ({ index, embedding })) })
}

async function seed(rows: Array<[MemoryRecord, number[]]>) {
  vectors.configure(source)
  for (const [r] of rows) await write(r)
  fetcher.mockResolvedValueOnce(response(rows.map(([, vector]) => vector)))
  await vectors.embed(rows.map(([r]) => ({ kind: 'memory', copyKey: memberCopyKey(r), text: memoryText(r) })))
  fetcher.mockClear()
  fetcher.mockImplementation(async () => response([[1, 0]]))
}

it('关键词预筛之外的记忆按意思相近补入，标出依据，不报子串退回', async () => {
  await seed([[memory('mem_one', '发布核对清单'), [1, 0]]])
  const result = await search({ query: 'release' })
  expect(result.hits).toMatchObject([{ id: 'mem_one', basis: 'semantic', content: '发布核对清单' }])
  expect(result.noteCode).toBeUndefined()
  expect(renderSearchResult(result)).toBe([
    `[mem_one] knowledge｜摘要 · 按意思相近（向量近似）找到，没有命中查询词 · ${join(root, GLOBAL_DIR, 'mem_one.md')}`,
    '发布核对清单',
  ].join('\n'))
  expect(renderSearchResult(result)).not.toMatch(/子串|放宽|没有匹配的记忆|各关键词命中/)
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(fetcher.mock.calls[0][1]!.body)).input).toEqual(['release'])
})

it('改了正文立即检索就排除旧向量，仍返回新的关键词结果', async () => {
  const r = memory('mem_change', '发布核对清单')
  await seed([[r, [1, 0]]])
  expect((await search({ query: 'release' })).hits.map(h => h.id)).toEqual([r.id])
  await write({ ...r, content: '完全不同的新内容' })
  expect((await search({ query: 'release' })).hits).toEqual([])
  await write({ ...r, content: 'release 已改写' })
  expect((await search({ query: 'release' })).hits.map(h => h.content)).toEqual(['release 已改写'])
})

it.each([
  { query: 'release', match: 'all' as const }, { query: '' }, { types: ['knowledge'] },
  { id: 'mem_exact', history: true }, { query: 'mem_exact' },
])('全中筛选、零词、历史和 id 直达都不外发查询（%j）', async args => {
  await seed([[memory('mem_exact', 'release'), [1, 0]], [memory('mem_extra', '发布清单'), [0, 1]]])
  const result = await search(args)
  expect(fetcher).not.toHaveBeenCalled()
  if ('query' in args && args.query === 'mem_exact') expect(result.hits[0].id).toBe('mem_exact')
})

it('查询耗时到达上限或接口失败时，保留逐字相同的关键词结果', async () => {
  const r = memory('mem_release', 'release guide')
  await write(r)
  const args = { query: 'release checklist' }
  const baseline = renderSearchResult(await search(args))
  await seed([[r, [0, 1]], [memory('mem_extra', '发布核对清单'), [1, 0]]])
  const timeout = vi.mocked(AbortSignal.timeout).mockClear()
  fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }))
  expect(renderSearchResult(await search(args))).toBe(baseline)
  fetcher.mockImplementationOnce(async () => {
    vi.setSystemTime(now + QUERY_TIMEOUT_MS)
    return response([[1, 0]])
  })
  const late = await search(args)
  expect(renderSearchResult(late)).toBe(baseline)
  expect(late.hits.map(hit => hit.id)).toEqual([r.id])
  expect(timeout.mock.calls).toEqual([[QUERY_TIMEOUT_MS], [QUERY_TIMEOUT_MS]])
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('纯语义只保留前三条，关键词和向量同时命中只计一次，翻页总数固定', async () => {
  await seed([
    [memory('mem_key', 'release'), [1, 0]],
    ...[1, 2, 3, 4, 5].map((i): [MemoryRecord, number[]] => [memory('mem_' + i, '核对单'), [1, i]]),
  ])
  const page = (offset: number) => search({ query: 'release', limit: 2, offset })
  const first = await page(0)
  expect(first.hits.map(h => h.id)).toEqual(['mem_key', 'mem_1'])
  expect(first.hits[0].basis).not.toBe('semantic')
  expect(first.moreNote).toContain('共命中 4 条，这次列出第 1–2 条。下一页用 offset: 2')
  const next = await page(2)
  expect(next.hits.map(h => h.id)).toEqual(['mem_2', 'mem_3'])
  expect(next.moreNote).toBe('共命中 4 条，这次列出第 3–4 条。')
  expect((await page(4)).hits).toEqual([])
})

it('两路按名次融合，全中也按融合分数排序，向量只取前二十份副本', async () => {
  const rows = Array.from({ length: 25 }, (_, i): [MemoryRecord, number[]] => [
    memory('mem_' + i, 'release', { lastConfirmedAt: now - i }), [1, 25 - i],
  ])
  await seed(rows)
  const result = await search({ query: 'release', limit: 30 })
  const ids = result.hits.map(h => h.id)
  expect(ids.slice(0, 20)).toEqual([24, 23, 22, 21, 20, 5, 19, 6, 18, 7, 17, 8, 16, 9, 15, 10, 14, 11, 13, 12].map(i => 'mem_' + i))
  expect(ids).toHaveLength(25)
  expect(ids.slice(20)).toEqual(rows.slice(0, 5).map(([r]) => r.id))
})

it('没有连续全中时不固定头部，只有关键词命中的第一条被双路命中超过', async () => {
  const first = memory('mem_first', 'release release release')
  const second = memory('mem_second', 'release')
  await seed([[second, [1, 0]]])
  await write(first)
  const result = await search({ query: 'release checklist' })
  expect(result.hits.map(h => h.id)).toEqual(['mem_second', 'mem_first'])
  expect(result.note).toContain('release 2、checklist 0')
})

it('主题外高分副本不占向量名额，主题内仍按类型和有效期过滤', async () => {
  const outside = Array.from({ length: 20 }, (_, i) => memory('outside_' + i, '无关记录'))
  const inside = [
    memory('mem_ok', '核对单'), memory('mem_future', '预告', { validFrom: now + 86_400_000 }),
    memory('mem_past', '过期', { validTo: now - 86_400_000 }), memory('mem_wrong', '偏好', { type: 'preference' }),
  ]
  await seed([...outside, ...inside].map(r => [r, r.id === 'mem_ok' ? [0, 1] : [1, 0]]))
  await writeTopicIndex(join(root, GLOBAL_DIR), [
    { name: '发布', members: inside.map(r => r.id) },
    { name: '其他', members: outside.map(r => r.id) },
  ])
  const result = await search({ query: 'release', topic: '发布', types: ['knowledge'] })
  expect(result.hits).toMatchObject([{ id: 'mem_ok', basis: 'semantic', topic: { name: '发布' } }])
})

it('同 id 的纯语义命中按范围取舍，筛选类型先于取舍', async () => {
  const global = memory('mem_dup', '全局')
  const project = memory(global.id, '项目', { scope: 'workspace', workspacePath, type: 'project' })
  await seed([[global, [1, 0]], [project, [0, 1]]])
  const contents = async (args: SearchArgs) => (await search({ query: 'release', ...args })).hits.map(h => h.content)
  expect(await contents({})).toEqual(['项目'])
  expect(await contents({ types: ['knowledge'] })).toEqual(['全局'])
  expect(await contents({ scope: 'global' })).toEqual(['全局'])
  expect(await contents({ scope: 'workspace' })).toEqual(['项目'])
})

it('预筛选中的全局副本不被同 id 的项目向量替换或加分', async () => {
  const global = memory('mem_dup', 'release')
  const project = memory(global.id, '项目另一个版本', { scope: 'workspace', workspacePath })
  await seed([[project, [1, 0]], [memory('mem_extra', '语义补入'), [0, 1]]])
  await write(global)
  await write(memory('mem_first', 'release release release'))
  const result = await search({ query: 'release checklist' })
  expect(result.hits.map(h => h.content)).toEqual(['release release release', '语义补入', 'release'])
})

it('待确认副本按深度后置，旧状态在最后，向量加分不跨段', async () => {
  const delegation = (depth: number) => ({ depth, sessionId: 'child', parentSessionId: 'parent' })
  const old = memory('mem_old', '变更后的内容', { changeTrail: [{ kind: 'state-change', at: now, previous: 'release checklist' }] })
  const pending = memory('mem_pending', 'release checklist', { delegation: delegation(2) })
  const shallow = memory('mem_shallow', '核对清单', { delegation: delegation(1) })
  await seed([[old, [1, 0]], [pending, [1, 0]], [shallow, [1, 1]], [memory('mem_extra', '发布流程'), [0, 1]]])
  await write(memory('mem_first', 'release'))
  const result = await search({ query: 'release checklist' })
  expect(result.hits.map(h => h.id)).toEqual(['mem_first', 'mem_extra', 'mem_shallow', 'mem_pending', 'mem_old'])
  expect(result.hits.at(-1)?.priorState).toContain('release checklist')
  expect(result.hits[2].basis).toBe('semantic')
})

it('向量一路抛错时沿用原来的关键词结果', async () => {
  const r = memory('mem_native', 'release')
  await write(r)
  const args = { query: 'release' }
  const baseline = await search(args)
  await seed([[r, [1, 0]]])
  fetcher.mockImplementationOnce(() => { throw new Error('网络错误') })
  expect(await search(args)).toEqual(baseline)
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('只剩一行仍需裁短摘要时，保留按意思相近找到的说明', async () => {
  await seed([[memory('mem_long', '核对单', { summary: '摘要'.repeat(1800) }), [1, 0]]])
  const result = await search({ query: 'release' }, 3000)
  expect(renderSearchResult(result)).toContain(' · 按意思相近（向量近似）找到，没有命中查询词')
  expect(renderSearchResult(result).length).toBeLessThanOrEqual(3000)
})

it('未限定主题时也只从生效中的在用记忆补入', async () => {
  await seed([
    [memory('mem_future', '尚未生效', { validFrom: now + 86_400_000 }), [1, 0]],
    [memory('mem_past', '过期', { validTo: now - 86_400_000 }), [1, 0]],
    [memory('mem_gone', '已删', { status: 'deleted' }), [1, 0]],
    [memory('mem_ok', '有效'), [0, 1]],
  ])
  expect((await search({ query: 'release' })).hits.map(h => h.id)).toEqual(['mem_ok'])
})

it('子串和纯语义混排时，页头只把标为仅子串命中的条目说成字面对上', async () => {
  await seed([[memory('mem_extra', '发布清单', { name: '清单' }), [1, 0]]])
  await write(memory('mem_substring', '文档', { name: '手册' }))
  const result = await search({ query: 'mem_sub' })
  expect(result.noteCode).toBe('substring-fallback')
  expect(result.hits.map(hit => hit.id)).toEqual(['mem_substring', 'mem_extra'])
  expect(result.note).toContain('标有「仅子串命中」的记忆')
  expect(result.note).not.toContain('以下只是')
})

it('旧状态和纯语义混排时，页头只把带旧状态摘录的记忆归为旧状态命中', async () => {
  await seed([[memory('mem_extra', '发布清单'), [1, 0]]])
  await write(memory('mem_old', '新内容', { changeTrail: [{ kind: 'state-change', at: now, previous: 'release' }] }))
  const result = await search({ query: 'release' })
  expect(result.noteCode).toBe('prior-state-only')
  expect(result.hits.map(hit => hit.id)).toEqual(['mem_extra', 'mem_old'])
  expect(result.note).toContain('带旧状态摘录的记忆')
  expect(result.note).not.toContain('以下记忆')
})

it('记忆关键词和向量等权，同名次关键词在前，纯向量第一超过关键词第二', async () => {
  await seed([[memory('mem_x', '发布指南'), [1, 0]]])
  await write(memory('mem_z', 'release release release'))
  await write(memory('mem_y', 'release'))
  const result = await search({ query: 'release checklist' })
  expect(result.hits.map(h => h.id)).toEqual(['mem_z', 'mem_x', 'mem_y'])
})

it('记忆关键词第一全中，第二同时是向量第一时排到最前', async () => {
  const second = memory('mem_second', 'release')
  await write(memory('mem_first', 'release release release'))
  await write(second)
  const ids = async () => (await search({ query: 'release' })).hits.map(h => h.id)
  expect(await ids()).toEqual(['mem_first', 'mem_second'])
  await seed([[second, [1, 0]]])
  expect(await ids()).toEqual(['mem_second', 'mem_first'])
})
