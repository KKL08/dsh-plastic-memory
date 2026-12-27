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
import { EXCERPT_ABOVE_CHARS, executeSearch, renderSearchResult, type SearchArgs, type SearchToolDeps } from '../../src/tools/search.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { assembleSnapshot, estimateTokens } from '../../src/snapshot.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import { scopeAt } from '../../src/scope.ts'
import { record } from '../helpers/record.ts'
import { fakeExec } from '../helpers/exec.ts'

// 最近一次变化：检索命中的头行带一句「之前是什么、哪天变的」。
// 走工具执行器 executeSearch 和渲染 renderSearchResult；真实临时目录上的文件表，变化经落盘原语 commitChange 写下。

const T0 = 1_700_000_000_000
const MINUTE = 60_000
/**
 * T0 那一天（本机时区，固定东八区）：T0 是 UTC 2023-11-14 22:13，东八区已是 2023-11-15 06:13。
 * 日期按本机时区取时写 11-15，按 UTC 取会写成 11-14；测试里往后推的几分钟不跨日，变化的日期都写成这一天。
 */
const DAY_OF_T0 = '2023-11-15'
const WS = '/tmp/pm-recent-change'
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const session = { id: 's1', lastSeq: 1 }

const savedTz = process.env.TZ
beforeAll(() => { process.env.TZ = 'Asia/Singapore' })
afterAll(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-recent-change-')) })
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

async function headOf(e: Env, id: string, args: SearchArgs = { query: '部署' }): Promise<string> {
  const text = renderSearchResult(await executeSearch(args, fakeExec(), e.deps))
  const head = text.split('\n').find(l => l.startsWith(`[${id}]`))
  if (head === undefined) throw new Error(`没有 ${id} 的头行：\n${text}`)
  return head
}

/** 按运行时的口径预读可见记录后组装注入。 */
async function injected(e: Env) {
  const records = await e.store.query({ scope: { kind: 'visible', workspacePath: undefined, usesGlobal: true } })
  return assembleSnapshot({ records, registry, workspacePath: undefined, budget: 4000, now: e.now() })
}

function lineOf(text: string, id: string): string {
  const line = text.split('\n').find(l => l.includes(`[${id}]`))
  if (line === undefined) throw new Error(`没有 ${id} 那一行：\n${text}`)
  return line
}

describe('检索命中头行带最近一次变化', () => {
  it('状态变化带之前是什么和原因：头行写「某日更新，之前是「…」（原因）」', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    expect(await headOf(e, m.id)).toContain(` · ${DAY_OF_T0} 更新，之前是「部署用 Docker Compose」（迁到了 k8s）`)
  })

  it('变化记录有三条：只展示最前一条', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 Swarm', previous: '部署用 Docker Compose', reason: '第一次' })
    await change(e, m, 'replace', { content: '部署用 Nomad', reason: '第二次' })
    const last = await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Nomad', reason: '第三次' })
    expect(last.changeTrail).toHaveLength(3)
    const head = await headOf(e, m.id)
    expect(head).toContain(`${DAY_OF_T0} 更新，之前是「部署用 Nomad」（第三次）`)
    expect(head).not.toContain('第一次')
    expect(head).not.toContain('第二次')
    expect(head).not.toContain('Swarm')
  })

  it.each<ChangeKind>(['refine', 'correct', 'corroborate'])('状态变化之后再做一次 %s：仍然展示', async (kind) => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    await change(e, m, kind, kind === 'corroborate' ? {} : { content: '部署用 k8s，集群在新加坡' })
    expect(await headOf(e, m.id)).toContain(`${DAY_OF_T0} 更新，之前是「部署用 Docker Compose」（迁到了 k8s）`)
  })

  it('带事实时间的状态变化：开头写「自……起」，照用户说的粒度', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s', givenFactTime: '2023-10', fields: { factTime: '2023-10' } })
    const head = await headOf(e, m.id)
    expect(head).toContain(' · 自 2023-10 起，之前是「部署用 Docker Compose」（迁到了 k8s）')
    expect(head).not.toContain('更新')
  })

  it('纠错改了事实时间：「自……起」跟着写改后的时间', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s', givenFactTime: '2023-10', fields: { factTime: '2023-10' } })
    await change(e, m, 'correct', { fields: { factTime: '2023-09' } })
    const head = await headOf(e, m.id)
    expect(head).toContain(' · 自 2023-09 起，之前是「部署用 Docker Compose」（迁到了 k8s）')
    expect(head).not.toContain('2023-10')
  })

  it('纠错清掉了事实时间：改写成记下的那天更新', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s', givenFactTime: '2023-10', fields: { factTime: '2023-10' } })
    await change(e, m, 'correct', { fields: { factTime: undefined } })
    const head = await headOf(e, m.id)
    expect(head).toContain(` · ${DAY_OF_T0} 更新，之前是「部署用 Docker Compose」（迁到了 k8s）`)
    expect(head).not.toContain('2023-10')
  })

  it('状态变化没带事实时间、记录表头有事实时间：照旧写记下的那天，不拿表头的顶上', async () => {
    const e = env()
    const m = await made(e, { factTime: '2023-01' })
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    const head = await headOf(e, m.id)
    expect(head).toContain(` · ${DAY_OF_T0} 更新，之前是「部署用 Docker Compose」（迁到了 k8s）`)
    expect(head).not.toContain('自 2023-01 起')
  })

  it('状态变化不带之前是什么：只写日期和原因', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', reason: '迁到了 k8s' })
    expect(await headOf(e, m.id)).toContain(` · ${DAY_OF_T0} 更新（迁到了 k8s）`)
  })

  it('替换：写旧内容当时是否成立未核实，带原因', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'replace', { content: '部署用 k8s', reason: '用户说现在统一用 k8s' })
    expect(await headOf(e, m.id)).toContain(` · ${DAY_OF_T0} 更新，被替换的旧内容当时是否成立未核实（用户说现在统一用 k8s）`)
  })

  it('没有原因：不带括号', async () => {
    const e = env()
    const a = await made(e, { name: '部署方式甲' })
    const b = await made(e, { name: '部署方式乙' })
    await change(e, a, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose' })
    await change(e, b, 'replace', { content: '部署用 Nomad' })
    expect(await headOf(e, a.id)).toContain(`${DAY_OF_T0} 更新，之前是「部署用 Docker Compose」 · `)
    expect(await headOf(e, b.id)).toContain(`${DAY_OF_T0} 更新，被替换的旧内容当时是否成立未核实 · `)
  })

  it('之前是什么和原因带换行、尖括号：头行仍是一行，换行折成空格，尖括号换成全角', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用\nDocker <Compose>', reason: '迁到了\nk8s <b>' })
    expect(await headOf(e, m.id)).toContain(` · ${DAY_OF_T0} 更新，之前是「部署用 Docker ＜Compose＞」（迁到了 k8s ＜b＞）`)
  })

  it('只做过细化、没有变化记录的记忆：头行不带变化说明', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'refine', { content: '部署用 Docker Compose，跑在一台机器上' })
    expect(await headOf(e, m.id)).not.toContain('更新')
  })
})

describe('最近变化那一句的适用范围和降级', () => {
  it('全文已在本会话带入的长期记忆里（给说明句）：头行不带变化说明', async () => {
    const e = env()
    const m = await made(e)
    const changed = await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    const handle = {}
    e.deps.host = { contextOf: async () => ({ workspacePath: WS, session: { ...session, handle } }) }
    e.deps.sessionRecall = { injectedCore: s => (s === handle ? new Map([[m.id, changed.content]]) : undefined), markRecalled: async () => {} }
    const head = await headOf(e, m.id)
    expect(head).not.toContain('之前是')
    expect(head).not.toContain('迁到了 k8s')
  })

  it('正文超过节选门槛、给节选的命中：头行同样带变化说明', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: `部署用 k8s。${'集群说明'.repeat(EXCERPT_ABOVE_CHARS / 4 + 1)}`, previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    const head = await headOf(e, m.id)
    expect(head).toContain(' · 节选，正文共 ')
    expect(head).toContain(` · ${DAY_OF_T0} 更新，之前是「部署用 Docker Compose」（迁到了 k8s）`)
  })

  it('输出超上限、命中被降成只剩头行：变化说明和历史版本数都留在头行', async () => {
    const e = env()
    // 三条各约 1500 字正文，上限 3000 字：从最后一条往前降，最后一条降到只剩头行、前一条降到节选才放得下，不走缩短头行
    const nameOf = new Map<string, string>()
    for (const name of ['甲', '乙', '丙']) {
      const m = await made(e, { name: `部署方式${name}`, content: `部署用 Docker Compose。${name.repeat(1500)}` })
      await change(e, m, 'state-change', { content: `部署用 k8s。${name.repeat(1500)}`, previous: '部署用 Docker Compose', reason: `${name}迁到了 k8s` })
      nameOf.set(m.id, name)
    }
    e.deps.host = { contextOf: async () => ({ workspacePath: WS, session }), toolResultPrunerOf: () => ({ config: { thresholdChars: 3000 } }) }
    const r = await executeSearch({ query: '部署' }, fakeExec(), e.deps)
    expect(r.hits).toHaveLength(3)
    const headOnly = r.hits.filter(h => h.isHeadOnly === true)
    expect(headOnly).toHaveLength(1)
    const text = renderSearchResult(r)
    const id = headOnly[0]!.id
    expect(lineOf(text, id)).toContain(` · ${DAY_OF_T0} 更新，之前是「部署用 Docker Compose」（${nameOf.get(id)}迁到了 k8s） · 有 1 个历史版本`)
    expect(text).not.toContain('头行已缩短')
  })

  it('输出超上限、只剩一条还要缩短头行：变化说明和历史版本数一起拿掉', async () => {
    const e = env()
    // 摘要 3000 字：前三级缩短不够，摘要截短之后才放得下
    const m = await made(e, { summary: '摘'.repeat(3000) })
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    e.deps.host = { contextOf: async () => ({ workspacePath: WS, session }), toolResultPrunerOf: () => ({ config: { thresholdChars: 3200 } }) }
    const r = await executeSearch({ query: '部署' }, fakeExec(), e.deps)
    expect(r.hits).toHaveLength(1)
    expect(r.hits[0]!.summary).toBe(`${'摘'.repeat(60)}…`)
    expect(r.hits[0]!.versionCount).toBeUndefined()
    expect(r.hits[0]!.recentChange).toBeUndefined()
    const text = renderSearchResult(r)
    expect(text).toContain('1 条头行已缩短')
    expect(text).not.toContain('之前是')
  })

  it('输出没超上限：变化说明和历史版本数都在', async () => {
    const e = env()
    const m = await made(e)
    await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    e.deps.host = { contextOf: async () => ({ workspacePath: WS, session }), toolResultPrunerOf: () => ({ config: { thresholdChars: 3200 } }) }
    const head = await headOf(e, m.id)
    expect(head).toContain(`${DAY_OF_T0} 更新，之前是「部署用 Docker Compose」（迁到了 k8s） · 有 1 个历史版本`)
  })
})

describe('变化记录最前一条对不上状态起点：不展示', () => {
  it('最前一条的时刻和状态起点不等：头行不带变化说明', async () => {
    const e = env()
    await made(e, {
      id: 'mem_moved', stateSince: T0 + 10 * MINUTE,
      changeTrail: [{ at: T0 + MINUTE, kind: 'state-change', previous: '部署用 Docker Compose', reason: '迁到了 k8s' }],
    })
    const head = await headOf(e, 'mem_moved')
    expect(head).not.toContain('之前是')
    expect(head).not.toContain('迁到了 k8s')
  })
})

describe('会话开头的注入', () => {

  it('全文带入的核心记忆在那一行末尾带最近变化，算进这一行的用量；索引区的行不带', async () => {
    const e = env()
    const core = await made(e, { type: 'preference', name: '部署偏好' })
    const listed = await made(e, { type: 'knowledge', name: '部署现状' })
    await change(e, core, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    await change(e, listed, 'state-change', { content: '部署用 Nomad', previous: '部署用 Docker Compose', reason: '换了调度' })
    const snap = await injected(e)
    const coreLine = lineOf(snap.text, core.id)
    expect(snap.coreIds).toEqual([core.id])
    expect(coreLine.endsWith(` · ${DAY_OF_T0} 更新，之前是「部署用 Docker Compose」（迁到了 k8s）`)).toBe(true)
    // 两条都是全局记忆：全局一段的用量 = 必读全文那一行 + 成员行
    const memberLine = lineOf(snap.text, listed.id)
    expect(memberLine).not.toContain('之前是')
    expect(memberLine).not.toContain('换了调度')
    expect(snap.tokens.global).toBe(estimateTokens(coreLine) + estimateTokens(memberLine))
  })

  it('最前一条的时刻和状态起点不等：注入不带变化说明', async () => {
    const e = env()
    await made(e, {
      id: 'mem_moved', type: 'preference', stateSince: T0 + 10 * MINUTE,
      changeTrail: [{ at: T0 + MINUTE, kind: 'state-change', previous: '部署用 Docker Compose', reason: '迁到了 k8s' }],
    })
    const line = lineOf((await injected(e)).text, 'mem_moved')
    expect(line).not.toContain('之前是')
    expect(line).not.toContain('迁到了 k8s')
  })

  it('没有变化记录的核心记忆：那一行和改动前一样', async () => {
    const e = env()
    const m = await made(e, { type: 'preference' })
    expect(lineOf((await injected(e)).text, m.id)).toBe(`- [${m.id}]【记忆·行为偏好】部署用 Docker Compose`)
  })
})

describe('强制覆盖恢复和旧版本写过的文件', () => {
  it('强制覆盖恢复到一个带变化记录的快照：变化记录留着，检索和注入都不展示最近变化', async () => {
    const e = env()
    const m = await made(e, { type: 'preference' })
    const changed = await change(e, m, 'state-change', { content: '部署用 k8s', previous: '部署用 Docker Compose', reason: '迁到了 k8s' })
    const snapshot = await e.snapshots.capture({ operation: 'manual', description: '恢复点', records: [changed] }, e.now())
    await change(e, m, 'refine', { content: '部署用 k8s，后来又改过' })
    e.clock.now += MINUTE
    const restored = await e.snapshots.restore(snapshot, undefined, e.store, { target: 'exact', overwrite: true, now: e.now })
    expect(restored.restored).toEqual([m.id])
    const after = (await e.store.get(m.id, scopeAt(undefined)))!
    expect(after.changeTrail).toEqual(changed.changeTrail)
    expect(after.stateSince).toBe(e.now())
    expect(await headOf(e, m.id)).not.toContain('之前是')
    expect(lineOf((await injected(e)).text, m.id)).not.toContain('之前是')
  })

  it('旧版本写过的文件（变化记录在表头最末、状态起点比最前一条晚）：检索和注入都不展示最近变化', async () => {
    const e = env()
    const raw = [
      '---', 'id: mem_old', 'name: 部署方式', 'type: preference', 'tags: []', 'status: active', 'confidence: 0.9',
      'createdAt: 2023-11-01T00:00:00.000Z', 'updatedAt: 2023-11-12T00:00:00.000Z', 'lastConfirmedAt: 2023-11-12T00:00:00.000Z',
      'summary: 怎么部署', 'stateSince: 2023-11-12T00:00:00.000Z',
      'lastChange:', '  kind: state-change', '  at: 2023-11-12T00:00:00.000Z', '  op: op_2', '  by: main',
      'changeTrail:', '  - at: 2023-11-10T08:00:00.000Z', '    kind: state-change', '    previous: 部署用 Docker Compose', '    reason: 迁到了 k8s',
      '---', '', '部署用 Kubernetes', '',
    ].join('\n')
    await mkdir(join(root, GLOBAL_DIR), { recursive: true })
    await writeFile(join(root, GLOBAL_DIR, '部署方式.md'), raw)
    const read = (await e.store.get('mem_old', scopeAt(undefined)))!
    expect(read.changeTrail?.[0]?.previous).toBe('部署用 Docker Compose')
    expect(await headOf(e, 'mem_old')).not.toContain('之前是')
    expect(lineOf((await injected(e)).text, 'mem_old')).not.toContain('之前是')
  })
})
