import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { commitChange } from '../../src/commit-change.ts'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeAt } from '../../src/scope.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { GLOBAL_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { CURRENT_PARTIAL_NOTE, executeSearch, OR_FALLBACK_NOTE, renderSearchResult, RETRY_HINT, type SearchArgs, type SearchToolDeps } from '../../src/tools/search.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { memoryText } from '../../src/vector/embedding.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakTopicIndex, writeTopicIndex } from '../helpers/topic-fixture.ts'
import { writeMemoryFile } from '../helpers/vector.ts'

// 带时间条件查记忆：真实临时目录上的文件表

const LOG = { info() {}, warn() {}, error() {}, debug() {} }
const at = (when: string) => new Date(when).getTime()
const NOW = at('2026-12-31T12:00')
const OLD = at('2026-12-01T10:00')
const WITHIN = at('2026-12-25T10:00')
const LAST_WEEK = { after: '2026-12-24', before: '2026-12-31' }
const HINT = '额外小提示，可酌情分析：'
let root: string
let clock: number
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-memory-conditions-')); clock = NOW })
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }) })

function env(over: Partial<SearchToolDeps> = {}) {
  const now = () => clock
  const sidecar = new SidecarStore({ root, log: LOG, now, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: LOG, now }), LOG, sidecar.recallStats)
  const deps: SearchToolDeps = { store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), host: { contextOf: async () => ({ workspacePath: undefined, session: { id: 's', lastSeq: 1 } }) }, now, ...over }
  const run = async (args: SearchArgs) => {
    clock = NOW
    const result = await executeSearch(args, fakeExec(), deps)
    return { result, text: renderSearchResult(result), ids: result.hits.map(hit => hit.id).sort() }
  }
  return { store, run, snapshots: new SnapshotStore(sidecar.snapshots), now }
}
const memory = (id: string, content: string, when = OLD, extra: Partial<MemoryRecord> = {}) => record({ id, name: id, content, createdAt: when, updatedAt: when, lastConfirmedAt: when, ...extra })
const write = (...records: MemoryRecord[]) => Promise.all(records.map(r => writeMemoryFile(root, r)))
const hintOf = (text: string) => text.split('\n').find(line => line.startsWith(HINT))?.slice(HINT.length)

it('这段时间记下、更新、再次提到的都算；召回时间和有效期不算', async () => {
  const source = { sessionId: 's', eventRange: [0, 1] as [number, number], sourceMode: 'user-explicit' as const }
  await write(
    memory('mem_made', '灰度', WITHIN), memory('mem_changed', '灰度', OLD, { updatedAt: WITHIN }),
    memory('mem_again', '灰度', OLD, { source, sourceTrail: [{ ...source, at: OLD, change: 'create' }, { ...source, at: WITHIN, change: 'affirm' }] as MemoryRecord['sourceTrail'] }),
    memory('mem_fact', '灰度', OLD, { validFrom: WITHIN, lastRecalledAt: WITHIN, lastConfirmedAt: WITHIN }), memory('mem_late', '灰度', at('2026-12-31T00:00')),
  )
  const { run } = env()
  expect((await run({ query: '灰度', ...LAST_WEEK })).ids).toEqual(['mem_again', 'mem_changed', 'mem_made'])
  expect((await run({ query: '灰度', role: 'user' })).ids).toHaveLength(5)
})

it('命中总数、翻页、逐词条数、类型缺失说明都按范围内算', async () => {
  await write(...Array.from({ length: 3 }, (_, i) => memory(`mem_in${i}`, '灰度', WITHIN)), ...Array.from({ length: 5 }, (_, i) => memory(`mem_out${i}`, '灰度', OLD, { type: 'preference' })))
  const { run } = env()
  const { text } = await run({ query: '灰度 比例', limit: 2, ...LAST_WEEK })
  expect(text).toContain('共命中 3 条，这次列出第 1–2 条。下一页用 offset: 2')
  expect(text).toContain('各关键词命中的记忆条数：灰度 3、比例 0。')
  const typed = await run({ query: '灰度', types: ['preference'], ...LAST_WEEK })
  expect(typed.result.noteCode).toBe('types-no-records')
  expect(typed.text).toMatch(/不限类型时范围内的记忆：knowledge[^、]*3 条。/)
})

it('配 topic 时只收范围内的成员，范围外只看这个主题', async () => {
  await write(memory('mem_a', '灰度', WITHIN), memory('mem_b', '灰度'), memory('mem_c', '灰度比例'), memory('mem_d', '别的'))
  await writeTopicIndex(join(root, GLOBAL_DIR), [{ name: '发布', members: ['mem_a', 'mem_b'] }, { name: '其他', members: ['mem_c', 'mem_d'] }])
  const { run } = env()
  const { ids, text } = await run({ query: '灰度 比例', topic: '发布', ...LAST_WEEK })
  expect(ids).toEqual(['mem_a'])
  expect(hintOf(text)).toBeUndefined()
  expect(hintOf((await run({ query: '灰度 比例', topic: '其他', ...LAST_WEEK })).text)).toContain('2026-12-01')
})

it('纯语义命中在取前几名之前按时间筛', async () => {
  const vectors = new VectorLayer(join(root, '.state'), async () => undefined)
  try {
    vectors.configure({ enabled: true, model: 'test', baseUrl: 'https://embed.test' })
    const records = [...Array.from({ length: 20 }, (_, i) => memory(`mem_far${i}`, '上线手册')), memory('mem_near', '核对清单', WITHIN)]
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => Response.json({ data: (JSON.parse(String(init.body)).input as string[]).map((text, index) => ({ index, embedding: text.includes('核对') ? [0.6, 0.8] : [1, 0] })) }))
    await write(...records)
    await vectors.embed(records.map(r => ({ kind: 'memory' as const, copyKey: memberCopyKey(r), text: memoryText(r) })))
    const { run } = env({ vectors })
    const { result } = await run({ query: 'release', ...LAST_WEEK })
    expect(result.hits).toMatchObject([{ id: 'mem_near', basis: 'semantic' }])
  } finally { vectors.close() }
})

it.each<[string, MemoryRecord[], Partial<SearchArgs>, string, string | undefined]>([
  ['范围外有全中，范围内一条都没有', [memory('mem_a', '灰度比例', at('2026-12-18T10:00')), memory('mem_b', '灰度比例')], {}, '这个范围内没有找到。', '范围外有同时含全部关键词的记忆，离得最近的一条在 2026-12-18。关键词、时间都可以调整。'],
  ['两边都没有', [memory('mem_a', '灰度')], {}, '这个范围内没有找到。', '范围外也没有同时含全部关键词的记忆。关键词、时间都可以调整。'],
  ['两边都只有部分命中', [memory('mem_a', '灰度'), memory('mem_b', '灰度', WITHIN)], {}, OR_FALLBACK_NOTE, undefined],
  ['范围外的全中只在别的类型里', [memory('mem_a', '灰度比例'), memory('mem_b', '灰度', WITHIN, { type: 'preference' })], { types: ['preference'] }, OR_FALLBACK_NOTE, undefined],
  ['填的是范围外那条的 id', [memory('mem_abc', '灰度', OLD, { name: '发布' })], { query: 'mem_abc' }, '这个范围内没有找到。', '范围外有同时含全部关键词的记忆，离得最近的一条在 2026-12-01。关键词、时间都可以调整。'],
  ['填的是范围内那条的 id', [memory('mem_abc', '灰度', WITHIN), memory('mem_b', 'mem_abc')], { query: 'mem_abc' }, '灰度', undefined],
  ['只有数字，记忆没有可打分的词', [memory('mem_a', '端口 8080')], { query: '8080' }, '这个范围内没有找到。', undefined],
])('小提示：%s', async (_name, records, args, said, hint) => {
  await write(...records)
  const { text } = await env().run({ query: '灰度 比例', ...LAST_WEEK, ...args })
  expect(text).toContain(said)
  expect(hintOf(text)).toBe(hint)
  expect(text).not.toContain('没有匹配的记忆')
})

it('只给 role 时记忆结果不变，没找到的说法也不变', async () => {
  await write(memory('mem_a', '灰度'))
  const { run } = env()
  const plain = await run({ query: '灰度 比例' })
  expect((await run({ query: '灰度 比例', role: 'user' })).text).toBe(`这次只查了记忆，role 只管原话，没有生效。\n${plain.text}`)
  expect((await run({ query: '回滚', role: 'user' })).text).toContain('没有匹配的记忆。')
})

it('范围内命中弱、范围外有全中：不劝换词', async () => {
  await write(memory('mem_a', '灰度比例回滚口令'), memory('mem_b', '灰度', WITHIN))
  const { result, text } = await env().run({ query: '灰度 比例 回滚 口令', ...LAST_WEEK })
  expect(result.noteCode).toBe('low-coverage')
  expect(text).not.toContain(RETRY_HINT)
  expect(hintOf(text)).toBe('范围外有同时含全部关键词的记忆，离得最近的一条在 2026-12-01。')
  expect(text).not.toContain('回滚口令')
})

it('有记忆文件没读到时，不说范围外也没有', async () => {
  await write(memory('mem_a', '灰度'))
  const { run, store } = env()
  const read = store.readRaw.bind(store)
  vi.spyOn(store, 'readRaw').mockImplementation(async (...args) => ({ ...await read(...args), listedUnread: ['/x'] }))
  const { text } = await run({ query: '灰度 比例', ...LAST_WEEK })
  expect(text).toContain('这个范围内没有找到。')
  expect(text).not.toContain(HINT)
})

it('有一层的主题索引读不到时，不说范围外也没有', async () => {
  const { run } = env({ host: { contextOf: async () => ({ workspacePath: '/proj', session: { id: 's', lastSeq: 1 } }) } })
  await write(memory('mem_a', '灰度比例'), memory('mem_b', '别的话题', WITHIN, { scope: 'workspace', workspacePath: '/proj' }))
  await writeTopicIndex(join(root, GLOBAL_DIR), [{ name: '发布', members: ['mem_a'] }])
  await writeTopicIndex(join(root, workspaceDirName('/proj')), [{ name: '发布', members: ['mem_b'] }])
  const args = { query: '灰度 比例', topic: '发布', ...LAST_WEEK }
  expect(hintOf((await run(args)).text)).toContain('2026-12-01')
  await breakTopicIndex(join(root, GLOBAL_DIR))
  const { text } = await run(args)
  expect(text).toContain('这次读不到全局的主题索引')
  expect(text).not.toContain(HINT)
})

it('带时间不为范围外的反馈多读一次盘', async () => {
  await write(memory('mem_a', '灰度比例'), memory('mem_b', '灰度', WITHIN))
  const { run, store } = env()
  const read = vi.spyOn(store, 'readRaw')
  await run({ query: '灰度 比例' })
  const plain = read.mock.calls.length
  read.mockClear()
  expect(hintOf((await run({ query: '灰度 比例', ...LAST_WEEK })).text)).toBeDefined()
  expect(read).toHaveBeenCalledTimes(plain)
})

/** 部署方式从 Docker Compose 改成 k8s，记下旧状态。 */
async function moved(e: ReturnType<typeof env>, from: number, until: number) {
  clock = from
  await e.store.create(memory('mem_moved', '部署用 Docker Compose', from))
  clock = until
  const target = (await e.store.get('mem_moved', scopeAt(undefined)))!
  const written = await commitChange({ target, scope: scopeAt(undefined), kind: 'state-change', fields: { content: '部署用 k8s' }, previous: '用 Docker Compose 部署', reason: '迁到了 k8s', by: 'main', at: until }, e)
  if (written.kind !== 'written') throw new Error(JSON.stringify(written))
}

it('全中的旧状态排在第二页：两页都不说没有全中，也不出小提示', async () => {
  const e = env()
  await moved(e, WITHIN, WITHIN + 60_000)
  await write(memory('mem_docker', 'Docker 镜像源', WITHIN))
  for (const offset of [0, 1]) {
    const { ids, text } = await e.run({ query: 'Docker Compose', limit: 1, offset, ...LAST_WEEK })
    expect(ids).toEqual([offset === 0 ? 'mem_docker' : 'mem_moved'])
    expect(text).toContain(CURRENT_PARTIAL_NOTE)
    expect(text).not.toMatch(/没有记忆同时含|额外小提示/)
  }
  expect((await e.run({ query: 'Docker Compose', limit: 1 })).text).toContain('没有记忆同时含全部关键词')
})

it('唯一的全中是范围外的旧状态：说有，不带出那条', async () => {
  const e = env()
  await moved(e, OLD, OLD + 60_000)
  const { ids, text } = await e.run({ query: 'Docker Compose', ...LAST_WEEK })
  expect(ids).toEqual([])
  expect(hintOf(text)).toContain('范围外有同时含全部关键词的记忆，离得最近的一条在 2026-12-01。')
  expect(text).not.toContain('k8s')
})
