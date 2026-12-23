import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore, editFingerprint } from '../../src/governance/snapshots.ts'
import { runRuleScan } from '../../src/governance/rule-scan.ts'
import { layerOf } from '../../src/storage/history.ts'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import { globalConfirmCode, runSavePipeline, type PipelineResult } from '../../src/pipeline.ts'
import { renderSaveResult } from '../../src/tools/save.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { scopeAt } from '../../src/scope.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { candidate, record } from '../helpers/record.ts'
import { noInstructions } from '../helpers/instructions.ts'

// supersedes 落盘只记这次真正接替上的、回执逐条写每一项的结果：经真实的保存管线，落在真实文件表和 .state 侧表上。

const T0 = 1_700_000_000_000
const MINUTE = 60_000
const WS = '/tmp/pm-supersede-outcomes'
const quietLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-supersede-outcomes-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function env() {
  const clock = { now: T0 }
  const now = () => clock.now
  const sidecar = new SidecarStore({ root, log: quietLog, now, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quietLog, now }), quietLog, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  const ignores = new AdviceIgnoreStore(sidecar.adviceIgnores)
  let seq = 0
  /** 走保存管线；每次调用时钟往前一分钟。 */
  const save = async (partial: object): Promise<PipelineResult> => {
    clock.now += MINUTE
    return runSavePipeline(candidate({ scope: 'workspace', force: true, sourceMode: 'agent-inferred', ...partial }), {
      store, registry, workspacePath: WS, session: { id: 'sess-1', lastSeq: ++seq, turnStartSeq: seq },
      snapshots, decisions, callId: `call-${seq}`, now,
    })
  }
  const undoDeps = { store, decisions, snapshots, ignores, now, instructions: noInstructions }
  return { store, decisions, snapshots, clock, save, undo: (decisionId: string) => executeUndo({ decisionId }, { workspacePath: WS }, undoDeps) }
}
type Env = ReturnType<typeof env>

function saved(r: PipelineResult) {
  expect(r.kind, JSON.stringify(r)).toBe('saved')
  return r as Extract<PipelineResult, { kind: 'saved' }>
}
async function create(e: Env, name: string, partial: object = {}): Promise<MemoryRecord> {
  return saved(await e.save({ name, content: `${name}的内容`, summary: `${name}的摘要`, ...partial })).record
}
function updated(r: PipelineResult) {
  expect(r.kind, JSON.stringify(r)).toBe('updated')
  return r as Extract<PipelineResult, { kind: 'updated' }>
}
const current = async (e: Env, id: string) => (await e.store.get(id, scopeAt(WS)))!
/** 整条更新：带齐 name、type、content、summary、tags，声明改动性质。 */
const update = (e: Env, id: string, name: string, partial: object) =>
  e.save({ action: 'update', change: 'correct', id, name, content: `${name}改过的内容`, summary: `${name}的摘要`, ...partial })
/** 一项在回执里出现几次。 */
const count = (text: string, id: string) => text.split(id).length - 1

describe('新建带接替', () => {
  it('接替在用的 A 和已被别的记录取代的 B：保存成功，落盘只含 A，回执逐条写 A 已接替、B 已被取代', async () => {
    const e = env()
    const a = await create(e, '旧方案甲')
    const b = await create(e, '旧方案乙')
    await create(e, '乙的接替者', { supersedes: [b.id] })
    const r = saved(await e.save({ name: '新方案', content: '新方案的内容', supersedes: [a.id, b.id] }))
    expect((await current(e, r.record.id)).supersedes).toEqual([a.id])
    expect((await current(e, a.id)).status).toBe('superseded')
    const text = renderSaveResult(r)
    expect(text).toContain(`已接替 ${a.id}（旧方案甲），旧条目不再带入`)
    expect(text).toContain(`${b.id} 已被别的记录取代，没有接替`)
  })

  it('一条都没接替上（已删除、跨作用域、已被取代）：不写这个字段，回执逐条写原因，跨作用域警告照旧', async () => {
    const e = env()
    const gone = await create(e, '删掉的')
    await e.store.softDelete(gone, { now: e.clock.now })
    const other = await create(e, '别的')
    await create(e, '别的接替者', { supersedes: [other.id] })
    await e.store.create(record({ id: 'mem_global', name: '全局的', scope: 'global' }))
    const r = saved(await e.save({ name: '新方案', supersedes: [gone.id, 'mem_global', other.id] }))
    expect(Object.keys(await current(e, r.record.id))).not.toContain('supersedes')
    expect(r.warnings?.map(w => w.code)).toEqual(['cross-bucket-supersede'])
    const lines = renderSaveResult(r).split('\n')
    expect(lines.slice(1, 4)).toEqual([
      `${gone.id} 已删除，没有接替。`,
      'mem_global 跨作用域，没有接替。',
      `${other.id} 已被别的记录取代，没有接替。`,
    ])
    expect((await e.store.get('mem_global'))!.status).toBe('active')
  })

  it('旧格式 id（mem_m 开头、时间在前）的记录照常被接替', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_mk3x9a2bqz7f4c', name: '老记录', scope: 'workspace', workspacePath: WS }))
    const r = saved(await e.save({ name: '新方案', supersedes: ['mem_mk3x9a2bqz7f4c'] }))
    expect((await current(e, 'mem_mk3x9a2bqz7f4c')).status).toBe('superseded')
    expect((await current(e, r.record.id)).supersedes).toEqual(['mem_mk3x9a2bqz7f4c'])
    expect(renderSaveResult(r)).toContain('已接替 mem_mk3x9a2bqz7f4c（老记录）')
  })
})

describe('成功回执的回显', () => {
  it.each([
    ['疑似凭据在一项里', ['password=hunter2hunter2'], ['hunter2']],
    ['疑似凭据拆在两项里（单看不命中、拼起来命中）', ['api_key:', 'testOnlyExample1234567890'], ['api_key:', 'testOnlyExample1234567890']],
  ])('%s、带 allowSecret 保存成功：回执逐条只报第几项，同批干净的 id 也不回显', async (_label, secretIds, leaks) => {
    const e = env()
    for (const [i, id] of secretIds.entries()) await e.store.create(record({ id, name: `手建的${i + 1}`, scope: 'workspace', workspacePath: WS }))
    const clean = await create(e, '旧方案甲')
    const r = saved(await e.save({ name: '新方案', content: '新方案的内容', supersedes: [...secretIds, clean.id], allowSecret: true }))
    const text = renderSaveResult(r)
    for (const leak of leaks) expect(text).not.toContain(leak)
    expect(text).not.toContain(clean.id)
    for (const [i] of [...secretIds, clean.id].entries()) expect(text).toContain(`已接替 第 ${i + 1} 项`)
  })
})

describe('更新带接替', () => {
  it('以前接替过 A 的记录再传 A 和在用的 B：落盘 A、B，回执按输入顺序各一次，A 原有关系保留、B 已接替', async () => {
    const e = env()
    const a = await create(e, '旧甲')
    const b = await create(e, '旧乙')
    const c = await create(e, '方案丙', { supersedes: [a.id] })
    const r = updated(await update(e, c.id, '方案丙', { supersedes: [a.id, b.id] }))
    expect((await current(e, c.id)).supersedes).toEqual([a.id, b.id])
    expect((await current(e, b.id)).status).toBe('superseded')
    const text = renderSaveResult(r)
    expect([count(text, a.id), count(text, b.id)]).toEqual([1, 1])
    expect(text.indexOf(a.id)).toBeLessThan(text.indexOf(b.id))
    expect(text).toContain(`${a.id} 已失效，原有关系保留。`)
    expect(text).toContain(`已接替 ${b.id}（旧乙），旧条目不再带入。`)
  })

  it('原记录里记着 A、A 其实是别的记录取代的（旧版本写下的）：按现状保留', async () => {
    const e = env()
    const a = await create(e, '旧甲')
    await create(e, '真正的接替者', { supersedes: [a.id] })
    const c = await create(e, '方案丙')
    await e.store.update(await current(e, c.id), r => ({ ...r, supersedes: [a.id] }))
    const r = updated(await update(e, c.id, '方案丙', { supersedes: [a.id] }))
    expect((await current(e, c.id)).supersedes).toEqual([a.id])
    expect(renderSaveResult(r)).toContain(`${a.id} 已失效，原有关系保留。`)
  })

  it('传一条原记录里没有、已被别的记录取代的 C：不落盘，回执写它已被别的记录取代；传更新目标自己：写是目标自己', async () => {
    const e = env()
    const x = await create(e, '旧丙')
    await create(e, '丙的接替者', { supersedes: [x.id] })
    const target = await create(e, '方案丁')
    const r = updated(await update(e, target.id, '方案丁', { supersedes: [x.id, target.id] }))
    expect(Object.keys(await current(e, target.id))).not.toContain('supersedes')
    const text = renderSaveResult(r)
    expect(text).toContain(`${x.id} 已被别的记录取代，没有接替。`)
    expect(text).toContain(`${target.id} 是本次更新的目标自己，没有接替。`)
  })

  it('不传 supersedes：沿用原值，回执没有接替结果；传空列表：清空', async () => {
    const e = env()
    const a = await create(e, '旧甲')
    const c = await create(e, '方案丙', { supersedes: [a.id] })
    const kept = updated(await update(e, c.id, '方案丙', {}))
    expect((await current(e, c.id)).supersedes).toEqual([a.id])
    expect(kept.supersedeOutcomes).toBeUndefined()
    updated(await update(e, c.id, '方案丙', { supersedes: [] }))
    expect(Object.keys(await current(e, c.id))).not.toContain('supersedes')
  })
})

describe('项目和全局有同 id 副本', () => {
  it('全局 A 已接替全局 X，项目里另有手建的在用 X：项目会话里更新 A 传 [X]，落盘仍是 [X]，回执写原有关系保留', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_dupx', name: '全局旧方案', scope: 'global', status: 'superseded' }))
    await e.store.create(record({ id: 'mem_glba', name: '全局方案', scope: 'global', supersedes: ['mem_dupx'] }))
    await e.store.create(record({ id: 'mem_dupx', name: '项目手建的', scope: 'workspace', workspacePath: WS }))
    const a = (await e.store.get('mem_glba', { kind: 'global' }))!
    const r = updated(await update(e, a.id, '全局方案', { supersedes: ['mem_dupx'], confirmGlobal: globalConfirmCode('sess-1', a) }))
    expect((await e.store.get('mem_glba', { kind: 'global' }))!.supersedes).toEqual(['mem_dupx'])
    expect(r.warnings?.map(w => w.code) ?? []).not.toContain('cross-bucket-supersede')
    expect(renderSaveResult(r)).toContain('mem_dupx 已失效，原有关系保留。')
    expect((await current(e, 'mem_dupx')).status).toBe('active')
  })

  it('项目和全局各有在用的 X（全局那份更新得晚）：在项目里新建接替 X，接替的是项目那份，全局那份不动', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_dupx', name: '项目旧方案', scope: 'workspace', workspacePath: WS, updatedAt: T0 }))
    await e.store.create(record({ id: 'mem_dupx', name: '全局旧方案', scope: 'global', updatedAt: T0 + MINUTE }))
    const r = saved(await e.save({ name: '新方案', content: '新方案的内容', supersedes: ['mem_dupx'] }))
    expect((await current(e, r.record.id)).supersedes).toEqual(['mem_dupx'])
    expect((await current(e, 'mem_dupx')).status).toBe('superseded')
    expect((await e.store.get('mem_dupx', { kind: 'global' }))!.status).toBe('active')
    expect(r.warnings?.map(w => w.code) ?? []).not.toContain('cross-bucket-supersede')
    expect(renderSaveResult(r)).toContain('已接替 mem_dupx（项目旧方案），旧条目不再带入。')
  })
})

describe('更新带接替之后的撤销', () => {
  const entries = async (e: Env, kind: 'rewrite' | 'supersede') => (await e.decisions.listSettled()).filter(d => d.kind === kind)

  it.each([
    ['全部接替上', false],
    ['部分跳过', true],
  ])('%s：改写和每条接替各自能立即撤销，撤完主记录和接替的旧条目回到原样、只多记撤销的时间，跳过的目标没有账目、撤销不动它', async (_label, hasSkipped) => {
    const e = env()
    const b1 = await create(e, '旧一')
    const b2 = await create(e, '旧二')
    const skipped = await create(e, '早被取代的')
    await create(e, '它的接替者', { supersedes: [skipped.id] })
    const target = await create(e, '方案')
    const before = await current(e, target.id)
    const skippedBefore = await current(e, skipped.id)
    const earlier = new Set((await e.decisions.listSettled()).map(d => d.id))
    const supersedes = hasSkipped ? [b1.id, skipped.id, b2.id] : [b1.id, b2.id]
    updated(await update(e, target.id, '方案', { supersedes }))
    expect((await current(e, target.id)).supersedes).toEqual([b1.id, b2.id])
    const [rewrite] = (await entries(e, 'rewrite')).filter(d => !earlier.has(d.id))
    const supersedeEntries = (await entries(e, 'supersede')).filter(d => !earlier.has(d.id))
    expect(supersedeEntries.map(d => d.memoryIds).sort()).toEqual([[b1.id], [b2.id]].sort())
    expect((await e.undo(rewrite!.id)).kind).toBe('undone')
    for (const entry of supersedeEntries) expect((await e.undo(entry.id)).kind).toBe('undone')
    expect(await current(e, target.id)).toEqual({ ...before, ruledAt: [e.clock.now] })
    expect([(await current(e, b1.id)).status, (await current(e, b2.id)).status]).toEqual(['active', 'active'])
    expect(await current(e, skipped.id)).toEqual(skippedBefore)
  })
})

describe('体检孤儿的修复', () => {
  const orphansOf = async (e: Env) => {
    const all = await e.store.query({ status: ['active', 'superseded', 'deleted'], scope: { kind: 'workspace', workspacePath: WS } })
    const byId = new Map(all.map(r => [r.id, r]))
    return runRuleScan(all, id => byId.get(id), e.clock.now).filter(f => f.type === 'orphan')
  }

  it('supersedes 含不存在的 id 和一个有效的已接替 id：整条更新传只含有效的那条，字段只剩它、孤儿不再报；传空列表清空', async () => {
    const e = env()
    const a = await create(e, '旧甲')
    const c = await create(e, '方案丙', { supersedes: [a.id] })
    await e.store.update(await current(e, c.id), r => ({ ...r, supersedes: ['mem_ghost', a.id] }))
    const [orphan] = await orphansOf(e)
    expect(orphan?.memoryIds).toEqual([c.id])
    expect(orphan?.suggestedAction).toContain('已恢复在用的不要重传')
    updated(await e.save({ action: 'update', change: 'correct', id: c.id, name: '方案丙', type: 'preference', content: '方案丙的内容', summary: '方案丙的摘要', tags: [], supersedes: [a.id] }))
    expect((await current(e, c.id)).supersedes).toEqual([a.id])
    expect(await orphansOf(e)).toEqual([])
    updated(await e.save({ action: 'update', change: 'correct', id: c.id, name: '方案丙', type: 'preference', content: '方案丙的内容', summary: '方案丙的摘要', tags: [], supersedes: [] }))
    expect(Object.keys(await current(e, c.id))).not.toContain('supersedes')
  })
})

describe('和状态变化一起', () => {
  const versionsOf = async (e: Env, id: string) => {
    const found = (await e.store.locate(id, scopeAt(WS)))!
    return (await e.store.history.list(layerOf(found), id)).versions
  }
  const stateChange = (e: Env, id: string, content: string, supersedes: string[]) =>
    update(e, id, '部署方式', { change: 'state-change', content, changeReason: '换了做法', supersedes })

  it('状态变化带有效接替：一个历史版本、一条变化记录，接替关系对，撤销账目的指纹就是落盘那一版，撤销可用', async () => {
    const e = env()
    const made = await create(e, '部署方式', { content: '部署用 Docker Compose' })
    const old = await create(e, '旧部署说明')
    const before = await current(e, made.id)
    updated(await stateChange(e, made.id, '部署改用 Kubernetes', [old.id]))
    const now = await current(e, made.id)
    expect(await versionsOf(e, made.id)).toHaveLength(1)
    expect(now.changeTrail).toHaveLength(1)
    expect(now.supersedes).toEqual([old.id])
    expect((await current(e, old.id)).status).toBe('superseded')
    const rewrite = (await e.decisions.listSettled()).find(d => d.kind === 'rewrite')!
    expect(rewrite.fingerprint).toBe(editFingerprint(now))
    expect((await e.undo(rewrite.id)).kind).toBe('undone')
    expect(await current(e, made.id)).toEqual({ ...before, ruledAt: [e.clock.now] })
    expect(await versionsOf(e, made.id)).toEqual([])
  })

  it('同样的状态变化换成不存在的接替 id：整条拒绝，历史版本、变化记录、快照、撤销账目都没写', async () => {
    const e = env()
    const made = await create(e, '部署方式', { content: '部署用 Docker Compose' })
    const before = await current(e, made.id)
    const snapshots = (await e.snapshots.list()).length
    const settled = (await e.decisions.listSettled()).length
    const r = await stateChange(e, made.id, '部署改用 Kubernetes', ['mem_ghost'])
    expect(r).toMatchObject({ kind: 'rejected', code: 'target-missing', subcode: 'supersede-target-missing' })
    expect(await current(e, made.id)).toEqual(before)
    expect(await versionsOf(e, made.id)).toEqual([])
    expect((await e.snapshots.list()).length).toBe(snapshots)
    expect((await e.decisions.listSettled()).length).toBe(settled)
  })

  it('追加式状态变化带有效接替：回执第一行不变，追加说明和逐条结果都在', async () => {
    const e = env()
    const made = await create(e, '部署方式', { content: '部署用 Docker Compose。' })
    const old = await create(e, '旧部署说明')
    const lines = renderSaveResult(updated(await stateChange(e, made.id, '部署用 Docker Compose。下个月起改用 Kubernetes。', [old.id]))).split('\n')
    expect(lines[0]).toMatch(new RegExp(`^已更新记忆 ${made.id}（部署方式）。`))
    expect(lines.slice(1, 3)).toEqual(['旧内容都还在正文里，没有另存历史版本。', `已接替 ${old.id}（旧部署说明），旧条目不再带入。`])
  })
})
