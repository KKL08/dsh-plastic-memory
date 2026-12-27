import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { commitChange } from '../../src/commit-change.ts'
import type { ChangeFields } from '../../src/change.ts'
import type { ChangeKind, MemoryRecord } from '../../src/record-schema.ts'
import { executeSearch, renderSearchResult, SUBSTRING_FALLBACK_NOTE, type SearchArgs, type SearchToolDeps } from '../../src/tools/search.ts'
import { findMemoryCandidates } from '../../src/search/memory-candidates.ts'
import { FullTextLedger } from '../../src/search/full-text-ledger.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { scopeAt } from '../../src/scope.ts'
import { record } from '../helpers/record.ts'
import { fakeExec } from '../helpers/exec.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import { EVAL_QUERIES, EVAL_RECORDS } from '../fixtures/search-eval.ts'

// 旧状态的词也能搜到：当前内容没命中、某一条变化记录的「之前是什么」覆盖了查询的全部有效词项时，补进这条记忆，
// 排在所有当前内容命中之后，头行标明命中的是旧状态摘录。
// 走工具执行器 executeSearch 和渲染 renderSearchResult；真实临时目录上的文件表，变化经落盘原语 commitChange 写下。

const T0 = 1_700_000_000_000
const MINUTE = 60_000
/** T0 那一天（本机时区，固定东八区）：T0 是 UTC 2023-11-14 22:13，东八区已是 2023-11-15。按 UTC 取会写成 11-14。 */
const DAY_OF_T0 = '2023-11-15'
const WS = '/tmp/pm-prior-state'
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const session = { id: 's1', lastSeq: 1 }
/** migrated 那条的头行：命中的旧状态就是最近一次变化，两句合成一句。 */
const PRIOR = (previous: string) => `命中的是旧状态摘录「${previous}」，${DAY_OF_T0} 更新成现在的内容（迁到了 k8s）`
/** 旧状态命中那一句和最近变化那一句不是同一条时，旧状态这一句的写法。 */
const OLDER = (previous: string, until: string) => `命中的是旧状态摘录「${previous}」（${until} 之前），这条记忆现在已更新`

const savedTz = process.env.TZ
beforeAll(() => { process.env.TZ = 'Asia/Singapore' })
afterAll(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-prior-state-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function env() {
  const clock = { now: T0 }
  const now = () => clock.now
  const sidecar = new SidecarStore({ root, log: quiet, now, schemas: sidecarSchemas })
  const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet, now })
  const store = new MemoryStore(table, quiet, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  const deps: SearchToolDeps = { store, registry, host: { contextOf: async () => ({ workspacePath: WS, session }) }, now }
  return { clock, now, store, snapshots, deps }
}
type Env = ReturnType<typeof env>

async function made(e: Env, partial: Partial<MemoryRecord> = {}): Promise<MemoryRecord> {
  const r = record({ name: '部署方式', summary: '怎么部署', content: '部署用 Docker Compose', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0, ...partial })
  await e.store.create(r)
  return r
}

/** 过一分钟按给定性质改一次。 */
async function change(e: Env, m: MemoryRecord, kind: ChangeKind, opts: { content?: string; reason?: string; previous?: string; givenFactTime?: string; fields?: ChangeFields } = {}): Promise<MemoryRecord> {
  e.clock.now += MINUTE
  const scope = scopeAt(m.workspacePath)
  const target = (await e.store.get(m.id, scope))!
  const { content, fields, ...rest } = opts
  const r = await commitChange({ target, scope, kind, fields: { ...fields, ...(content === undefined ? {} : { content }) }, by: 'main', at: e.clock.now, ...rest }, e)
  if (r.kind !== 'written') throw new Error(JSON.stringify(r))
  return r.record
}

/** 旧状态是「部署用 Docker Compose」、现在是 k8s 的那条记忆。 */
async function migrated(e: Env, partial: Partial<MemoryRecord> = {}): Promise<MemoryRecord> {
  const m = await made(e, partial)
  return change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
}

const search = (e: Env, args: SearchArgs) => executeSearch(args, fakeExec(), e.deps)

function lineOf(text: string, id: string): string {
  const line = text.split('\n').find(l => l.startsWith(`[${id}]`))
  if (line === undefined) throw new Error(`没有 ${id} 的头行：\n${text}`)
  return line
}

describe('查询的全部词项都在某一条旧状态里', () => {
  it('这条记忆补在所有当前内容命中之后，头行标明命中的旧状态摘录；当前内容命中的结果和顺序与不启用时相同', async () => {
    const e = env()
    const full = await made(e, { name: '编排工具', summary: '本地编排', content: '本地起服务用 Docker Compose' })
    const partial = await made(e, { name: '镜像', summary: '镜像构建', content: '镜像用 Docker 构建' })
    const old = await migrated(e)
    const off = await findMemoryCandidates({ query: 'Docker Compose', scope: { kind: 'visible', workspacePath: WS, usesGlobal: true } }, { store: e.store, now: e.now })
    expect(off.candidates.map(c => c.record.id)).toEqual([full.id, partial.id])

    const r = await search(e, { query: 'Docker Compose' })
    expect(r.hits.map(h => h.id)).toEqual([full.id, partial.id, old.id])
    const text = renderSearchResult(r)
    expect(lineOf(text, old.id)).toContain(` · ${PRIOR('部署用 Docker Compose')}`)
    // 返回的是当前这条记忆：正文是现在的内容
    expect(r.hits[2]!.content).toBe('部署用 k8s')
    // 补进来的条目不出逐条命中说明，当前内容命中的头行不带那一句
    expect(r.hits[2]!.matchNote).toBe('')
    expect(lineOf(text, full.id)).not.toContain('旧状态')
    expect(lineOf(text, partial.id)).not.toContain('旧状态')
  })

  it('算进总条数和翻页：第二页从当前内容命中之后接着列旧状态命中', async () => {
    const e = env()
    const full = await made(e, { name: '编排工具', summary: '本地编排', content: '本地起服务用 Docker Compose' })
    const old = await migrated(e)
    const first = await search(e, { query: 'Docker Compose', limit: 1 })
    expect(first.hits.map(h => h.id)).toEqual([full.id])
    expect(first.moreNote).toContain('共命中 2 条')
    expect(first.moreNote).toContain('offset: 1')
    const second = await search(e, { query: 'Docker Compose', limit: 1, offset: 1 })
    expect(second.hits.map(h => h.id)).toEqual([old.id])
    expect(lineOf(renderSearchResult(second), old.id)).toContain(PRIOR('部署用 Docker Compose'))
  })

  it('match: all 下它仍在结果里', async () => {
    const e = env()
    const full = await made(e, { name: '编排工具', summary: '本地编排', content: '本地起服务用 Docker Compose' })
    const partial = await made(e, { name: '镜像', summary: '镜像构建', content: '镜像用 Docker 构建' })
    const old = await migrated(e)
    const r = await search(e, { query: 'Docker Compose', match: 'all' })
    expect(r.hits.map(h => h.id)).toEqual([full.id, old.id])
    expect(r.hits.map(h => h.id)).not.toContain(partial.id)
  })

  it('逐词命中统计把这些词标成命中在旧状态，不说成一条都没命中', async () => {
    const e = env()
    // 当前内容只有一条命中了 Docker：说明码按它判，逐词统计里两个词都带旧状态的条数
    await made(e, { name: '镜像', summary: '镜像构建', content: '镜像用 Docker 构建' })
    await migrated(e)
    const r = await search(e, { query: 'Docker Compose' })
    expect(r.noteCode).toBe('or-fallback')
    expect(r.note).toContain('Docker 1（命中在旧状态 1）')
    expect(r.note).toContain('Compose 0（命中在旧状态 1）')
    expect(r.note).not.toContain('一条都没命中')
  })

  it('命中的是较早的一条：两句照旧，旧状态这一句在前、末尾不带句号，日期取那一条的时刻', async () => {
    const e = env()
    const m = await made(e, { content: '部署用 Docker Compose' })
    await change(e, m, 'state-change', { content: '部署用 Swarm', previous: '部署用 Docker Compose', reason: '第一次' })
    e.clock.now += 3 * 24 * 60 * MINUTE
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Swarm', reason: '第二次' })
    const head = lineOf(renderSearchResult(await search(e, { query: 'Docker Compose' })), m.id)
    expect(head).toContain(` · ${OLDER('部署用 Docker Compose', DAY_OF_T0)} · 2023-11-18 更新，之前是「部署用 Swarm」（第二次） · `)
  })

  it('命中的是较早的一条、它带事实时间：括号里的日期用事实时间', async () => {
    const e = env()
    const m = await made(e, { content: '部署用 Docker Compose' })
    await change(e, m, 'state-change', { content: '部署用 Swarm', previous: '部署用 Docker Compose', reason: '第一次', givenFactTime: '2023-10' })
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Swarm', reason: '第二次' })
    const head = lineOf(renderSearchResult(await search(e, { query: 'Docker Compose' })), m.id)
    expect(head).toContain(` · ${OLDER('部署用 Docker Compose', '2023-10')} · `)
  })

  it('命中的就是最近一次变化：合成一句，不再单出最近变化那一句', async () => {
    const e = env()
    const old = await migrated(e)
    const r = await search(e, { query: 'Docker Compose' })
    const head = lineOf(renderSearchResult(r), old.id)
    expect(head).toContain(` · 命中的是旧状态摘录「部署用 Docker Compose」，${DAY_OF_T0} 更新成现在的内容（迁到了 k8s） · `)
    expect(head).not.toContain('之前是')
    expect(r.hits[0]!.recentChange).toBeUndefined()
  })

  it('命中的就是最近一次变化、它带事实时间：写「自……起换成现在的内容」', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s', givenFactTime: '2023-10', fields: { factTime: '2023-10' } })
    const head = lineOf(renderSearchResult(await search(e, { query: 'Docker Compose' })), m.id)
    expect(head).toContain(' · 命中的是旧状态摘录「部署用 Docker Compose」，自 2023-10 起换成现在的内容（迁到了 k8s） · ')
    expect(head).not.toContain('之前是')
  })

  it('命中的就是最近一次变化、之后纠错改了事实时间：「自……起」写改后的时间', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s', givenFactTime: '2023-10', fields: { factTime: '2023-10' } })
    await change(e, m, 'correct', { fields: { factTime: '2023-09' } })
    const head = lineOf(renderSearchResult(await search(e, { query: 'Docker Compose' })), m.id)
    expect(head).toContain(' · 命中的是旧状态摘录「部署用 Docker Compose」，自 2023-09 起换成现在的内容（迁到了 k8s） · ')
  })

  it('命中的就是最近一次变化、之后纠错清掉了事实时间：写记下的那天', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s', givenFactTime: '2023-10', fields: { factTime: '2023-10' } })
    await change(e, m, 'correct', { fields: { factTime: undefined } })
    const head = lineOf(renderSearchResult(await search(e, { query: 'Docker Compose' })), m.id)
    expect(head).toContain(` · 命中的是旧状态摘录「部署用 Docker Compose」，${DAY_OF_T0} 更新成现在的内容（迁到了 k8s） · `)
    expect(head).not.toContain('2023-10')
  })

  it('命中的就是最近一次变化、没有原因：不带括号', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose' })
    const head = lineOf(renderSearchResult(await search(e, { query: 'Docker Compose' })), m.id)
    expect(head).toContain(` · 命中的是旧状态摘录「部署用 Docker Compose」，${DAY_OF_T0} 更新成现在的内容 · `)
    expect(head).not.toContain('之前是')
  })
})

describe('不该算旧状态命中的情形', () => {
  it('只有一个词项碰上：查「部署脚本」，旧摘录是「人事部署调整」', async () => {
    const e = env()
    const m = await made(e, { name: '团队', summary: '团队安排', content: '团队调整完毕' })
    await change(e, m, 'state-change', { content: '团队现在稳定', previous: '人事部署调整', reason: '调整完了' })
    const text = renderSearchResult(await search(e, { query: '部署脚本' }))
    expect(text).not.toContain(`[${m.id}]`)
  })

  it('只有一个词项碰上：查「Docker Compose」，旧摘录是「学习 Docker 入门」', async () => {
    const e = env()
    const m = await made(e, { name: '学习', summary: '学习计划', content: '学习 Docker 入门' })
    await change(e, m, 'state-change', { content: '学习 k8s 入门', previous: '学习 Docker 入门', reason: '换了方向' })
    const text = renderSearchResult(await search(e, { query: 'Docker Compose' }))
    expect(text).not.toContain(`[${m.id}]`)
  })

  it('两个词分在两条旧状态里', async () => {
    const e = env()
    const m = await made(e, { name: '工具', summary: '工具选择', content: '用 Docker 跑' })
    await change(e, m, 'state-change', { content: '用 Compose 跑', previous: '用 Docker 跑', reason: '第一次' })
    await change(e, m, 'state-change', { content: '用 k8s 跑', previous: '用 Compose 跑', reason: '第二次' })
    const text = renderSearchResult(await search(e, { query: 'Docker Compose' }))
    expect(text).not.toContain(`[${m.id}]`)
  })

  it('当前正文部分命中、旧状态覆盖全部词项：只按当前内容列一次，不再补成旧状态命中', async () => {
    const e = env()
    const m = await made(e, { content: '部署用 Docker Compose' })
    await change(e, m, 'state-change', { content: '部署用 Docker Swarm', previous: '部署用 Docker Compose', reason: '换了' })
    const r = await search(e, { query: 'Docker Compose' })
    expect(r.hits.map(h => h.id)).toEqual([m.id])
    expect(r.hits[0]!.matchNote).toBe(' · 匹配：Docker')
    expect(lineOf(renderSearchResult(r), m.id)).not.toContain('命中的是旧状态摘录')
  })

  it('一个词只在当前正文、一个只在旧状态里：照当前内容的部分命中列出，不标旧状态', async () => {
    const e = env()
    const m = await made(e, { name: '工具', summary: '工具选择', content: '用 Docker 跑' })
    await change(e, m, 'state-change', { content: '用 Compose 跑', previous: '用 Docker 跑', reason: '换了' })
    const r = await search(e, { query: 'Docker Compose' })
    expect(r.hits.map(h => h.id)).toEqual([m.id])
    expect(r.hits[0]!.matchNote).toBe(' · 匹配：Compose')
    expect(renderSearchResult(r)).not.toContain('旧状态')
  })

  it('查询只有噪声词：不算旧状态命中', async () => {
    const e = env()
    const m = await made(e, { name: '端口', summary: '端口号', content: '端口 8080' })
    await change(e, m, 'state-change', { content: '端口 9090', previous: '端口 1 b', reason: '换了' })
    const text = renderSearchResult(await search(e, { query: '1 b' }))
    expect(text).not.toContain('旧状态')
  })
})

describe('正文形态和说明', () => {
  it('正文已在本次会话给过全文：头行那一句照出，正文给「已经给过」的说明', async () => {
    const e = env()
    const handle = {}
    e.deps = { ...e.deps, fullTextLedger: new FullTextLedger(), host: { contextOf: async () => ({ workspacePath: WS, session: { ...session, handle } }) } }
    const old = await migrated(e)
    expect((await search(e, { query: 'k8s' })).hits[0]!.content).toBe('部署用 k8s')
    const r = await search(e, { query: 'Docker Compose' })
    expect(r.hits.map(h => h.id)).toEqual([old.id])
    expect(r.hits[0]!.content).toBe('本会话前面已给过全文，内容未变；要再看，query 填这条的 id、source 传 memory。')
    expect(lineOf(renderSearchResult(r), old.id)).toContain(PRIOR('部署用 Docker Compose'))
  })

  it('正文超过节选门槛：照现有规则给节选，头行那一句照出', async () => {
    const e = env()
    const m = await made(e, { content: `部署用 Docker Compose。${'甲'.repeat(2500)}` })
    await change(e, m, 'state-change', { content: `部署用 k8s。${'甲'.repeat(2500)}`, previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    const r = await search(e, { query: 'Docker Compose' })
    expect(r.hits.map(h => h.id)).toEqual([m.id])
    expect(r.hits[0]!.isExcerpt).toBe(true)
    expect(r.hits[0]!.content.startsWith('部署用 k8s。')).toBe(true)
    expect(lineOf(renderSearchResult(r), m.id)).toContain(PRIOR('部署用 Docker Compose'))
  })

  it('结果里只有旧状态命中：不出「没有记忆命中关键词」，说明这些结果命中的是旧状态', async () => {
    const e = env()
    await migrated(e)
    const r = await search(e, { query: 'Docker Compose' })
    const text = renderSearchResult(r)
    expect(text).not.toContain('没有记忆命中关键词')
    expect(text).not.toContain(SUBSTRING_FALLBACK_NOTE)
    expect(r.noteCode).toBe('prior-state-only')
    expect(r.note!.split('\n')[0]).toBe('查询的关键词只出现在以下记忆以前的状态里，各条头行写了命中的旧状态摘录；正文是现在的内容。')
  })

  it('输出超上限、只剩一条还要缩短头行：旧状态那一句不参与降级', async () => {
    const e = env()
    const old = await migrated(e, { summary: '摘'.repeat(3000) })
    e.deps.host = { contextOf: async () => ({ workspacePath: WS, session }), toolResultPrunerOf: () => ({ config: { thresholdChars: 3200 } }) }
    const r = await search(e, { query: 'Docker Compose' })
    expect(r.hits.map(h => h.id)).toEqual([old.id])
    const text = renderSearchResult(r)
    expect(text).toContain('1 条头行已缩短')
    expect(r.hits[0]!.recentChange).toBeUndefined()
    expect(lineOf(text, old.id)).toContain(PRIOR('部署用 Docker Compose'))
  })
})

describe('候选函数的选项', () => {
  it('默认不看旧状态，传了选项才补进来，标成单独一类', async () => {
    const e = env()
    const old = await migrated(e)
    const query = { query: 'Docker Compose', scope: { kind: 'visible' as const, workspacePath: WS, usesGlobal: true } }
    expect((await findMemoryCandidates(query, { store: e.store, now: e.now })).candidates).toEqual([])
    const on = await findMemoryCandidates({ ...query, includesPriorState: true }, { store: e.store, now: e.now })
    expect(on.candidates.map(c => [c.record.id, c.tier, c.priorState?.previous])).toEqual([[old.id, 'prior-state', '部署用 Docker Compose']])
  })
})

describe('没有变化记录时不改变检索', () => {
  it('评估集的 120 个查询：打开旧状态补召回的候选和说明用的逐词条数，与不打开时逐项相同', async () => {
    expect(EVAL_QUERIES).toHaveLength(120)
    expect(EVAL_RECORDS.every(r => r.changeTrail === undefined)).toBe(true)
    await mkdir(join(root, GLOBAL_DIR))
    await Promise.all(EVAL_RECORDS.map(r => writeFile(join(root, GLOBAL_DIR, `${r.id}.md`), encodeRecord(r, {}), 'utf8')))
    const { store, now } = env()
    for (const { query } of EVAL_QUERIES) {
      const q = { query, scope: { kind: 'global' as const } }
      const off = await findMemoryCandidates(q, { store, now, tokenizer: { log: quiet } })
      const on = await findMemoryCandidates({ ...q, includesPriorState: true }, { store, now, tokenizer: { log: quiet } })
      expect(on).toEqual(off)
    }
  }, 60_000)
})
