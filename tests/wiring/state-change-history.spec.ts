import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { HISTORY_DIR, INDEX_FILE } from '../../src/storage/paths.ts'
import { layerOf, versionReason, type HistoryVersion } from '../../src/storage/history.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { factOrder } from '../../src/governance/dreams-tiers.ts'
import { settledAt, usableDates } from '../../src/governance/memory-timeline.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import { globalConfirmCode, runSavePipeline, type PipelineResult } from '../../src/pipeline.ts'
import { renderSaveResult } from '../../src/tools/save.ts'
import { recentChangeNote } from '../../src/index-line.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { executeSnapshotTool } from '../../src/tools/snapshot.ts'
import { executeSource } from '../../src/tools/source.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { scopeAt } from '../../src/scope.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { candidate, record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { indexText, indexedIds } from '../helpers/topic-index.ts'
import { sessionLog, sourceHost, user } from '../helpers/source-host.ts'

// 更新记忆时声明改动性质，以及状态变化留历史版本：经真实的保存管线，落在真实文件表和 .state 侧表上。

const T0 = 1_700_000_000_000
const MINUTE = 60_000
const WS = '/tmp/pm-change-kinds'
const quietLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-change-kinds-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function env(config: { mergeWindowMs?: number } = {}) {
  const clock = { now: T0 }
  const now = () => clock.now
  const sidecar = new SidecarStore({ root, log: quietLog, now, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quietLog, now }), quietLog, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  const ignores = new AdviceIgnoreStore(sidecar.adviceIgnores)
  let seq = 0
  /** 走保存管线；每次调用时钟往前一分钟，事件序号加一。 */
  const save = async (partial: object, opts: { session?: string; workspacePath?: string | undefined; advanceMs?: number; startTime?: number } = {}): Promise<PipelineResult> => {
    clock.now += opts.advanceMs ?? MINUTE
    const sessionId = opts.session ?? 'sess-1'
    return runSavePipeline(candidate({ scope: 'workspace', force: true, sourceMode: 'agent-inferred', ...partial }), {
      store, registry, workspacePath: 'workspacePath' in opts ? opts.workspacePath : WS,
      session: { id: sessionId, lastSeq: ++seq, turnStartSeq: seq },
      ...(opts.startTime !== undefined ? { turn: { isUserInitiated: true, startTime: opts.startTime } } : {}),
      snapshots, decisions, callId: `call-${seq}`, now,
      ...(config.mergeWindowMs !== undefined ? { mergeWindowMs: config.mergeWindowMs } : {}),
    })
  }
  const undoDeps = { store, decisions, snapshots, ignores, now, instructions: noInstructions }
  return {
    store, decisions, snapshots, clock, save,
    undo: (decisionId: string) => executeUndo({ decisionId }, { workspacePath: WS }, undoDeps),
  }
}
type Env = ReturnType<typeof env>

async function create(e: Env, partial: object = {}): Promise<MemoryRecord> {
  const saved = await e.save({ name: '部署方式', content: '部署用 Docker Compose', summary: '怎么部署', ...partial })
  if (saved.kind !== 'saved') throw new Error(JSON.stringify(saved))
  return saved.record
}
const current = async (e: Env, id: string, workspacePath: string | undefined = WS) => (await e.store.get(id, scopeAt(workspacePath)))!
async function versionsOf(e: Env, id: string, workspacePath: string | undefined = WS): Promise<HistoryVersion[]> {
  const found = (await e.store.locate(id, scopeAt(workspacePath)))!
  return (await e.store.history.list(layerOf(found), id)).versions
}
const update = (e: Env, id: string, partial: object, opts?: Parameters<Env['save']>[1]) =>
  e.save({ action: 'update', id, name: '部署方式', summary: '怎么部署', ...partial }, opts)
function updated(r: PipelineResult) {
  expect(r.kind, JSON.stringify(r)).toBe('updated')
  return r as Extract<PipelineResult, { kind: 'updated' }>
}
const rewriteEntries = async (e: Env) => (await e.decisions.listSettled()).filter(d => d.kind === 'rewrite')

describe('补证', () => {
  it('正文参数不生效，只加出处、刷新确认时间；不拍快照、不留撤销入口', async () => {
    const e = env()
    const made = await create(e)
    const r = updated(await update(e, made.id, { change: 'corroborate', content: '想顺手改掉的正文', sourceMode: 'user-explicit' }))
    const now = await current(e, made.id)
    expect(now).toMatchObject({ content: '部署用 Docker Compose', updatedAt: made.updatedAt, lastConfirmedAt: e.clock.now })
    expect(now.lastChange).toBeUndefined()
    expect(now.sourceTrail!.map(a => [a.change, a.sourceMode, a.by])).toEqual([['corroborate', 'user-explicit', 'main'], ['create', 'agent-inferred', 'main']])
    expect(now.source).toEqual({ sessionId: 'sess-1', eventRange: [2, 2], sourceMode: 'user-explicit' })
    expect(r.warnings?.map(w => w.code)).toEqual(['corroborate-fields-ignored'])
    expect(renderSaveResult(r)).toMatch(/content.* 没有生效/)
    expect(await e.snapshots.list()).toEqual([])
    expect(await rewriteEntries(e)).toEqual([])
  })

  it('只传 id 和依据就够；别的字段一个不动', async () => {
    const e = env()
    const made = await create(e, { tags: ['上线'], validTo: '2030-01-01' })
    const r = updated(await e.save({ action: 'update', id: made.id, change: 'corroborate', name: undefined, type: undefined, scope: undefined, content: undefined, summary: undefined, tags: undefined }))
    expect(r.warnings).toBeUndefined()
    const { sourceTrail: _t, source: _s, lastConfirmedAt: _c, ...rest } = await current(e, made.id)
    const { sourceTrail: _t0, source: _s0, lastConfirmedAt: _c0, ...before } = made
    expect(rest).toEqual({ ...before, recallCount: 0, lastRecalledAt: null })
  })

  it('没给把握、这次依据的上限更高：推断来的记忆经用户亲口确认，把握升到用户明说的上限', async () => {
    const e = env()
    const made = await create(e, { sourceMode: 'agent-inferred' })
    expect(made.confidence).toBe(0.5)
    updated(await update(e, made.id, { change: 'corroborate', sourceMode: 'user-explicit' }))
    expect((await current(e, made.id)).confidence).toBe(0.9)
  })

  it('推断来的记忆经用户确认后再连续弱补证九次，重新读盘时把握仍是 0.9', async () => {
    const e = env()
    const made = await create(e, { sourceMode: 'agent-inferred' })
    expect(made.confidence).toBe(0.5)
    updated(await update(e, made.id, { change: 'corroborate', sourceMode: 'user-explicit' }))
    expect((await current(e, made.id)).confidence).toBe(0.9)
    for (let i = 0; i < 9; i++) updated(await update(e, made.id, { change: 'corroborate', sourceMode: 'agent-inferred' }))
    expect((await current(env(), made.id)).confidence).toBe(0.9)
  })

  it('给了把握就按给的算：低于这次依据的上限时只升到给的值', async () => {
    const e = env()
    const made = await create(e, { sourceMode: 'agent-inferred' })
    updated(await update(e, made.id, { change: 'corroborate', sourceMode: 'user-explicit', confidence: 0.7 }))
    expect((await current(e, made.id)).confidence).toBe(0.7)
  })

  it('原来存下时带疑似密钥的记忆照样能补证', async () => {
    const e = env()
    const made = await create(e, { allowSecret: true, content: `连接串 password=${'x'.repeat(4)}Zq9${'k'.repeat(12)}` })
    expect((await update(e, made.id, { change: 'corroborate', force: undefined })).kind).toBe('updated')
  })
})

describe.each(['refine', 'correct'] as const)('%s', (change) => {
  it('改前内容进撤销快照，不产生历史版本；记下这一次内容改动', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change, content: '部署用 Docker Compose，生产环境加 --profile prod' }))
    const now = await current(e, made.id)
    expect(now.content).toBe('部署用 Docker Compose，生产环境加 --profile prod')
    expect(now.lastChange).toEqual({ kind: change, at: e.clock.now, op: expect.stringMatching(/^op_/), by: 'main' })
    expect(now.sourceTrail!.map(a => a.change)).toEqual([change, 'create'])
    expect(now.stateSince).toBe(made.createdAt)
    expect(await versionsOf(e, made.id)).toEqual([])
    const [snapshot] = await e.snapshots.list()
    expect(snapshot!.data.map(r => r.content)).toEqual(['部署用 Docker Compose'])
    expect(await rewriteEntries(e)).toHaveLength(1)
  })

  it('确认时间只在来源是用户明说时刷新', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change, content: '第二版' }))
    expect((await current(e, made.id)).lastConfirmedAt).toBe(made.lastConfirmedAt)
    updated(await update(e, made.id, { change, content: '第三版', sourceMode: 'user-explicit' }))
    expect((await current(e, made.id)).lastConfirmedAt).toBe(e.clock.now)
  })
})

describe('没声明改动性质', () => {
  it('不落盘，回当前内容和判断问题；同一会话对同一条再缺一次，仍然拒绝、文件没变', async () => {
    const e = env()
    const made = await create(e)
    const fileOf = async () => readFile((await e.store.locate(made.id, scopeAt(WS)))!.filePath, 'utf8')
    const before = await fileOf()
    const first = await update(e, made.id, { content: '改成 Kubernetes' })
    expect(first).toMatchObject({ kind: 'rejected', code: 'change-kind-missing' })
    const guide = renderSaveResult(first)
    expect(guide).toContain('部署用 Docker Compose')
    for (const kind of ['corroborate', 'refine', 'state-change', 'correct']) expect(guide).toMatch(new RegExp(`${kind}，`))
    expect(await fileOf()).toBe(before)

    const second = await update(e, made.id, { content: '改成 Kubernetes' })
    expect(second).toMatchObject({ kind: 'rejected', code: 'change-kind-missing' })
    expect(await fileOf()).toBe(before)
    expect(await versionsOf(e, made.id)).toEqual([])
    // 带上 change 就照常保存
    updated(await update(e, made.id, { content: '改成 Kubernetes', change: 'state-change' }))
    expect((await versionsOf(e, made.id)).map(v => v.record.content)).toEqual(['部署用 Docker Compose'])
  })

  it('只改关联、只改主题不用声明改动性质，照常保存', async () => {
    const e = env()
    const [a, b] = [await create(e), await create(e, { name: '端口', content: '服务端口 3000', summary: '端口' })]
    const linked = updated(await e.save({ action: 'update', id: a.id, related: [b.id], name: undefined, type: undefined, scope: undefined, content: undefined, summary: undefined, tags: undefined }))
    expect(linked.record.related).toEqual([b.id])
    const moved = updated(await e.save({ action: 'update', id: a.id, topic: '部署', name: undefined, type: undefined, scope: undefined, content: undefined, summary: undefined, tags: undefined }))
    expect(moved.warnings?.map(w => w.code) ?? []).not.toContain('change-kind-missing')
    expect((await current(e, a.id)).content).toBe('部署用 Docker Compose')
  })

  it('取值不认识同样回引导，并列出可用的取值', async () => {
    const e = env()
    const made = await create(e)
    const r = await update(e, made.id, { change: 'rewrite', content: '甲' })
    expect(r).toMatchObject({ code: 'change-kind-missing' })
    expect(renderSaveResult(r)).toContain('change="rewrite" 不是可用的取值')
  })

  it('引导里的当前内容先整条遮密钥、再限长', async () => {
    const e = env()
    // 含密钥的记忆过不了保存管线，只会是手写进来的：直接放进存储
    const at = { scope: 'workspace' as const, workspacePath: WS }
    // 密钥正好跨在限长的位置上：先截断的话会剩下半截密钥，规则认不出来
    await e.store.create(record({ id: 'mem_long', name: '部署步骤', content: `${'步'.repeat(1990)}${FAKE_SECRET.github}${'骤'.repeat(3000)}`, ...at }))
    const guide = renderSaveResult(await update(e, 'mem_long', { name: '部署步骤', content: '甲' }))
    expect(guide).not.toContain('ghp_')
    expect(guide).toContain(SECRET_MASK)
    expect(guide).toContain('正文共')
    expect(guide.length).toBeLessThan(2600)
    await e.store.create(record({ id: 'mem_short', name: '令牌', content: `令牌 ${FAKE_SECRET.github}`, ...at }))
    const shortGuide = renderSaveResult(await update(e, 'mem_short', { name: '令牌', content: '甲' }))
    expect(shortGuide).toContain(SECRET_MASK)
    expect(shortGuide).not.toContain(FAKE_SECRET.github)
  })

  it('全局记忆：先过确认码，再查改动性质，两道都过才写', async () => {
    const e = env()
    const made = record({ id: 'mem_g', name: '回复语言', content: '回复用中文', summary: '语言' })
    await e.store.create(made)
    const globalNow = async () => (await e.store.get('mem_g', { kind: 'global' }))!
    const code = async () => globalConfirmCode('sess-1', await globalNow())
    const args = { action: 'update', id: 'mem_g', name: '回复语言', scope: 'global', content: '回复用中文，代码注释也用中文', summary: '语言' }
    // 两样都缺：先回确认码这一道，这时还不算引导过改动性质
    expect(await e.save(args)).toMatchObject({ kind: 'rejected', code: 'global-update-unconfirmed' })
    expect(await e.save({ ...args, confirmGlobal: await code() })).toMatchObject({ kind: 'rejected', code: 'change-kind-missing' })
    // 性质有了、码不对：照样拦在确认码
    expect(await e.save({ ...args, change: 'refine', confirmGlobal: '0000' === await code() ? '0001' : '0000' })).toMatchObject({ code: 'global-update-unconfirmed' })
    expect((await globalNow()).content).toBe('回复用中文')
    updated(await e.save({ ...args, change: 'refine', confirmGlobal: await code() }))
    expect((await globalNow()).content).toBe('回复用中文，代码注释也用中文')
  })
})

describe('只改元数据的写入', () => {
  it('软删再恢复、读改写别的字段都不动最近一次内容改动', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'correct', content: '部署用 Kubernetes' }))
    const { lastChange } = await current(e, made.id)
    expect(lastChange?.kind).toBe('correct')
    await e.store.update(made, r => ({ ...r, globalCandidate: true }))
    expect(await e.store.softDelete(made, { now: e.clock.now })).toBe(true)
    expect(await e.store.restoreArchived(made, { now: e.clock.now })).toBe(true)
    updated(await update(e, made.id, { change: 'corroborate' }))
    expect((await current(e, made.id)).lastChange).toEqual(lastChange)
  })
})

describe('状态变化', () => {
  it('改前整条原样存成历史版本：id 不变，带起止时间、变化原因、版本种类', async () => {
    const e = env()
    const made = await create(e, { tags: ['上线'] })
    updated(await update(e, made.id, { change: 'state-change', content: '部署改用 Kubernetes', changeReason: '单机撑不住了' }))
    const now = await current(e, made.id)
    expect(now).toMatchObject({ id: made.id, content: '部署改用 Kubernetes', stateSince: e.clock.now, lastConfirmedAt: e.clock.now })
    const [version, ...rest] = await versionsOf(e, made.id)
    expect(rest).toEqual([])
    expect(version).toMatchObject({ startedAt: made.createdAt, endedAt: e.clock.now, kind: 'state-change', sessionId: 'sess-1' })
    expect(versionReason(version!)).toBe('单机撑不住了')
    expect(version!.record).toEqual({ ...made, recallCount: 0, lastRecalledAt: null })
  })

  it('历史版本落在这条记忆所在目录的 .history 下，文件就是改前的记忆文件加几个版本键', async () => {
    const e = env()
    const made = await create(e)
    const before = await e.store.locate(made.id, scopeAt(WS))
    const beforeRaw = await readFile(before!.filePath, 'utf8')
    updated(await update(e, made.id, { change: 'state-change', content: '部署改用 Kubernetes', changeReason: '单机撑不住了' }))
    const dir = join(before!.dir, HISTORY_DIR, made.id)
    const [name] = await readdir(dir)
    expect(name).toMatch(/^\d{8}T\d{9}Z\.md$/)
    const raw = await readFile(join(dir, name!), 'utf8')
    for (const key of ['versionOf', 'versionStartedAt', 'versionEndedAt', 'versionKind', 'versionReason']) expect(raw).toContain(`\n${key}: `)
    // 去掉版本自己的键（排在记录的键后面）和原文件的提交标记，剩下的逐字节相同
    expect(raw.replace(/^versionOf: [\s\S]*?(?=^---$)/m, '')).toBe(beforeRaw.replace(/^lastWriteOp: .*\n/m, ''))
  })

  it('旧锚随历史版本走：新建加两次补证有三个锚，状态变化后当前只剩这次的一个', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'corroborate' }))
    updated(await update(e, made.id, { change: 'corroborate', sourceMode: 'user-explicit' }))
    const trail = (await current(e, made.id)).sourceTrail!
    expect(trail.map(a => a.change)).toEqual(['corroborate', 'corroborate', 'create'])
    for (const a of trail) expect(a).toMatchObject({ at: expect.any(Number), sourceMode: expect.any(String), by: 'main' })
    updated(await update(e, made.id, { change: 'state-change', content: '部署改用 Kubernetes' }))
    expect((await current(e, made.id)).sourceTrail!.map(a => a.change)).toEqual(['state-change'])
    expect((await versionsOf(e, made.id))[0]!.record.sourceTrail).toEqual(trail)
  })

  it('默认配置（合并窗口 0）：同一会话一分钟内连做两次整段改写，留两个历史版本', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '部署改用 Kubernetes', changeReason: '原因一' }))
    updated(await update(e, made.id, { change: 'state-change', content: '部署改用 Nomad', changeReason: '原因二' }, { advanceMs: 30_000 }))
    expect((await versionsOf(e, made.id)).map(v => [v.record.content, versionReason(v)])).toEqual([['部署用 Docker Compose', '原因一'], ['部署改用 Kubernetes', '原因二']])
  })

  it('同一毫秒连做两次状态变化（时钟不动）：两个历史版本都在，第二个的 id 带避让后缀，第一版的旧正文没被盖掉', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '部署改用 Kubernetes' }))
    updated(await update(e, made.id, { change: 'state-change', content: '部署改用 Nomad' }, { advanceMs: 0 }))
    const versions = await versionsOf(e, made.id)
    expect(versions.map(v => [v.versionId, v.record.content])).toEqual([
      [expect.stringMatching(/^\d{8}T\d{9}Z$/), '部署用 Docker Compose'],
      [`${versions[0]!.versionId}-02`, '部署改用 Kubernetes'],
    ])
  })

  it('合并窗口配成 60 分钟，同一会话在窗口里接着改：只留一次档，后一次的原因追加上去；过了窗口另留一版', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版', changeReason: '原因一' }))
    const firstAt = e.clock.now
    updated(await update(e, made.id, { change: 'state-change', content: '第三版', changeReason: '原因二' }, { advanceMs: 59 * MINUTE }))
    let versions = await versionsOf(e, made.id)
    expect(versions.map(v => [v.record.content, v.endedAt, versionReason(v)])).toEqual([['部署用 Docker Compose', firstAt, '原因一\n原因二']])
    // 并进去的那次没有新留档：它换掉的那一版（第二版）的锚没有历史版本可跟，留在当前清单里
    expect((await current(e, made.id)).sourceTrail!.map(a => a.change)).toEqual(['state-change', 'state-change'])
    // 窗口从上一次留档算起，不随追加往后延
    updated(await update(e, made.id, { change: 'state-change', content: '第四版', changeReason: '原因三' }, { advanceMs: 2 * MINUTE }))
    versions = await versionsOf(e, made.id)
    expect(versions.map(v => v.record.content)).toEqual(['部署用 Docker Compose', '第三版'])
  })

  it('合并窗口里连做两次之后，下一版的起点是第二次变化的时刻', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版' }))
    updated(await update(e, made.id, { change: 'state-change', content: '第三版' }))
    const secondAt = e.clock.now
    expect((await current(e, made.id)).stateSince).toBe(secondAt)
    updated(await update(e, made.id, { change: 'state-change', content: '第四版' }, { advanceMs: 61 * MINUTE }))
    const versions = await versionsOf(e, made.id)
    expect(versions.map(v => [v.record.content, v.startedAt, v.endedAt])).toEqual([
      ['部署用 Docker Compose', made.createdAt, secondAt - MINUTE],
      ['第三版', secondAt, e.clock.now],
    ])
  })

  it('合并窗口里第二次状态变化把事实时间清掉：最近变化那句写记下的那天，不再说自旧日期起', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '部署用 Swarm', factTime: '2026-11' }))
    updated(await update(e, made.id, { change: 'state-change', content: '部署用 k8s', factTime: '' }))
    expect(await versionsOf(e, made.id)).toHaveLength(1)
    const r = await current(e, made.id)
    expect(r.factTime).toBeUndefined()
    // 落盘的那条变化记录照旧留着第一次给的事实时间，展示按表头现值
    expect(r.changeTrail).toHaveLength(1)
    expect(r.changeTrail![0]!.factTime).toBe('2026-11')
    expect(recentChangeNote(r)).toMatch(/^\d{4}-\d{2}-\d{2} 更新/)
    expect(recentChangeNote(r)).not.toContain('2026-11')
  })

  it('合并窗口里别的会话来改一律留档', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版' }))
    updated(await update(e, made.id, { change: 'state-change', content: '第三版' }, { session: 'sess-2' }))
    expect((await versionsOf(e, made.id)).map(v => [v.record.content, v.sessionId])).toEqual([['部署用 Docker Compose', 'sess-1'], ['第二版', 'sess-2']])
  })

  it('窗口里中间被别的会话改过正文：不并，中间那一版另留一档', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版' }))
    updated(await update(e, made.id, { change: 'correct', content: '第二版（纠正过）' }, { session: 'sess-2' }))
    updated(await update(e, made.id, { change: 'state-change', content: '第三版' }))
    expect((await versionsOf(e, made.id)).map(v => v.record.content)).toEqual(['部署用 Docker Compose', '第二版（纠正过）'])
  })

  it('变化原因记在当前这一版的最近一次内容改动里，下一次改动换掉它', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版', changeReason: '  迁到新集群  ' }))
    expect((await current(e, made.id)).lastChange).toMatchObject({ kind: 'state-change', reason: '迁到新集群' })
    updated(await update(e, made.id, { change: 'refine', content: '第二版，补一句' }))
    expect((await current(e, made.id)).lastChange).not.toHaveProperty('reason')
  })

  it('id 整段是点的记忆：历史版本仍落在 .history 下，不落进记忆目录', async () => {
    const e = env()
    await e.store.create(record({ id: '..', name: '怪 id', content: '第一版', scope: 'workspace', workspacePath: WS }))
    updated(await update(e, '..', { name: '怪 id', change: 'state-change', content: '第二版' }))
    const found = (await e.store.locate('..', scopeAt(WS)))!
    expect(await readdir(join(found.dir, HISTORY_DIR))).toEqual(['%2E%2E'])
    expect((await readdir(found.dir)).filter(n => n.endsWith('.md') && n !== INDEX_FILE)).toHaveLength(1)
    expect((await versionsOf(e, '..')).map(v => v.record.content)).toEqual(['第一版'])
  })

  it('较弱的来源来补证：把握不降，重新读文件也不降', async () => {
    const e = env()
    const made = await create(e, { sourceMode: 'user-explicit' })
    updated(await update(e, made.id, { change: 'corroborate', sourceMode: 'agent-inferred' }))
    const now = await current(e, made.id)
    expect(now.source!.sourceMode).toBe('agent-inferred')
    expect(now.confidence).toBe(made.confidence)
  })

  it('旧文件没有状态起点：第一版的起点取创建时间，以后各版取上一版的结束时间', async () => {
    const e = env()
    const old = record({ id: 'mem_old', name: '旧记忆', content: '第一版', createdAt: T0 - 5 * MINUTE, updatedAt: T0 - MINUTE, scope: 'workspace', workspacePath: WS })
    await e.store.create(old)
    expect((await current(e, old.id)).stateSince).toBeUndefined()
    updated(await update(e, old.id, { name: '旧记忆', change: 'state-change', content: '第二版' }))
    const firstEnd = e.clock.now
    // 状态页上的起点被手工删掉：下一版的起点按上一版的结束时间推
    const found = (await e.store.locate(old.id, scopeAt(WS)))!
    await writeFile(found.filePath, (await readFile(found.filePath, 'utf8')).replace(/^stateSince: .*\n/m, ''))
    updated(await update(e, old.id, { name: '旧记忆', change: 'state-change', content: '第三版' }, { session: 'sess-2' }))
    expect((await versionsOf(e, old.id)).map(v => [v.startedAt, v.endedAt])).toEqual([[T0 - 5 * MINUTE, firstEnd], [firstEnd, e.clock.now]])
  })

  it('历史版本不进记忆表、索引和查询', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '部署改用 Kubernetes', changeReason: '单机撑不住了' }))
    const all = await e.store.readRaw({ kind: 'workspace', workspacePath: WS }, { includeArchive: true })
    expect(all.records.map(r => r.record.content)).toEqual(['部署改用 Kubernetes'])
    expect(all.listedCount).toBe(1)
    expect(all.quarantined).toEqual([])
    expect(all.directoryNotes).toEqual([])
    expect(await e.store.query({ keyword: 'Compose', status: ['active', 'superseded', 'deleted'] })).toEqual([])
    expect((await e.store.copiesOf(made.id))).toEqual([{ kind: 'workspace', workspacePath: WS }])
    const found = (await e.store.locate(made.id, scopeAt(WS)))!
    await e.store.maintain({ kind: 'workspace', workspacePath: WS })
    expect(await indexedIds(dirname(found.filePath))).toEqual([made.id])
    expect(await indexText(dirname(found.filePath))).not.toContain('Compose')
    expect(await versionsOf(e, made.id)).toHaveLength(1)
  })
})

describe('撤销状态变化', () => {
  it('这次留的历史版本一并撤掉，记忆回到改前', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '部署改用 Kubernetes' }))
    const [entry] = await rewriteEntries(e)
    expect((await e.undo(entry!.id)).kind).toBe('undone')
    expect(await current(e, made.id)).toMatchObject({ content: '部署用 Docker Compose', stateSince: made.createdAt })
    expect((await current(e, made.id)).lastChange).toBeUndefined()
    expect(await versionsOf(e, made.id)).toEqual([])
  })

  it('撤销并进去的那一次：版本留着，只撤回它追加的原因', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版', changeReason: '原因一' }))
    updated(await update(e, made.id, { change: 'state-change', content: '第三版', changeReason: '原因二' }))
    const entries = await rewriteEntries(e)
    const second = entries.find(d => d.settled!.at === e.clock.now)!
    expect((await e.undo(second.id)).kind).toBe('undone')
    expect((await current(e, made.id)).content).toBe('第二版')
    expect((await versionsOf(e, made.id)).map(v => [v.record.content, versionReason(v)])).toEqual([['部署用 Docker Compose', '原因一']])
  })

  it('按改前快照恢复回去：那次留下的历史版本和恢复回来的内容是同一份，一并撤掉', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版' }))
    const [snapshot] = await e.snapshots.list()
    const r = await executeSnapshotTool({ action: 'restore', snapshotId: snapshot!.id, overwriteChanged: true }, { workspacePath: WS }, { store: e.store, snapshots: e.snapshots, now: () => e.clock.now })
    expect(r.kind).toBe('restored')
    expect((await current(e, made.id)).content).toBe('部署用 Docker Compose')
    expect(await versionsOf(e, made.id)).toEqual([])
  })

  it('之后又被改过、撤不了时，历史版本原样留着', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版', changeReason: '原因一' }))
    const [entry] = await rewriteEntries(e)
    const found = (await e.store.locate(made.id, scopeAt(WS)))!
    await writeFile(found.filePath, (await readFile(found.filePath, 'utf8')).replace('第二版', '用户手改的第二版'))
    expect((await e.undo(entry!.id)).kind).toBe('error')
    expect((await versionsOf(e, made.id)).map(v => versionReason(v))).toEqual(['原因一'])
  })
})

/** 疑似级（保存闸带 allowSecret 放行的那一级）的密钥样本。 */
const SUSPECTED = `password=${'x'.repeat(4)}Zq9${'k'.repeat(12)}`

describe('替换（replace）', () => {
  it('正文换新；改前整条存成 replaced 版本；出处清单只剩这次的锚；状态起点、确认时间是这一刻；变化记录最前一条是 replace、不带旧内容', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'corroborate' }))
    const before = await current(e, made.id)
    updated(await update(e, made.id, { change: 'replace', content: '部署用 Kubernetes' }))
    const now = await current(e, made.id)
    expect(now).toMatchObject({ content: '部署用 Kubernetes', stateSince: e.clock.now, lastConfirmedAt: e.clock.now })
    expect(now.lastChange).toMatchObject({ kind: 'replace', at: e.clock.now })
    expect(now.sourceTrail!.map(a => a.change)).toEqual(['replace'])
    expect(now.changeTrail).toEqual([{ at: e.clock.now, kind: 'replace' }])
    const versions = await versionsOf(e, made.id)
    expect(versions.map(v => [v.kind, v.endedAt])).toEqual([['replaced', e.clock.now]])
    expect(versions[0]!.record).toEqual(before)
  })

  it('带变化原因：最近一次内容改动和变化记录里都有', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'replace', content: '部署用 Kubernetes', changeReason: '用户说现在统一用 k8s' }))
    const now = await current(e, made.id)
    expect(now.lastChange).toMatchObject({ kind: 'replace', reason: '用户说现在统一用 k8s' })
    expect(now.changeTrail).toEqual([{ at: e.clock.now, kind: 'replace', reason: '用户说现在统一用 k8s' }])
    expect(versionReason((await versionsOf(e, made.id))[0]!)).toBe('用户说现在统一用 k8s')
  })

  it('原因超过 80 个码点：变化记录里截到 80 个加省略号，最近一次内容改动里不截', async () => {
    const e = env()
    const made = await create(e)
    const reason = `${'迁'.repeat(79)}😀😀${'移'.repeat(19)}`
    updated(await update(e, made.id, { change: 'replace', content: '部署用 Kubernetes', changeReason: reason }))
    const now = await current(e, made.id)
    expect(now.lastChange?.reason).toBe(reason)
    expect(now.changeTrail![0]!.reason).toBe(`${'迁'.repeat(79)}😀…`)
  })

  it('原因里有疑似级密钥（带 allowSecret 放行）：变化记录里存遮盖后的文字', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'replace', content: '部署用 Kubernetes', changeReason: `换了连接串 ${SUSPECTED}`, allowSecret: true }))
    const entry = (await current(e, made.id)).changeTrail![0]!
    expect(entry.reason).toContain(SECRET_MASK)
    expect(entry.reason).not.toContain('Zq9')
    const found = (await e.store.locate(made.id, scopeAt(WS)))!
    expect((await readFile(found.filePath, 'utf8')).match(/changeTrail:[\s\S]*$/)![0]).not.toContain('Zq9')
  })

  it('state-change 的原因同样遮盖、限长', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '部署用 Kubernetes', changeReason: `${SUSPECTED} ${'因'.repeat(100)}`, allowSecret: true }))
    const entry = (await current(e, made.id)).changeTrail![0]!
    expect(entry).toMatchObject({ kind: 'state-change', at: e.clock.now })
    expect(entry.reason!.startsWith(SECRET_MASK)).toBe(true)
    expect([...entry.reason!]).toHaveLength(81)
    expect(entry.reason!.endsWith('…')).toBe(true)
  })
})

describe('之前是什么（previous）', () => {
  const OLD_LONG = '部署用 Docker Compose，三台机器各跑一份，\n配置文件放在   运维仓库里，每周五手动发版。'
  const headOf = async (e: Env, id: string) => (await current(e, id)).changeTrail![0]!
  /** 这次关于 previous 的说明码（正文改动另有丢事实之类的提醒，不在这里比）。 */
  const codes = (r: PipelineResult) => (updated(r).warnings?.map(w => w.code) ?? []).filter(c => c.startsWith('previous') || c.endsWith('-ignored'))

  it('state-change 带逐字摘录：变化记录最前一条带这段文字，不带提醒', async () => {
    const e = env()
    const made = await create(e)
    const r = await update(e, made.id, { change: 'state-change', content: '部署用 Kubernetes', previous: 'Docker Compose', changeReason: '迁到了 k8s' })
    expect(codes(r)).toEqual([])
    expect(await headOf(e, made.id)).toEqual({ at: e.clock.now, kind: 'state-change', previous: 'Docker Compose', reason: '迁到了 k8s' })
  })

  it('和改前正文只差空白（换行、连续空格、首尾空白）：算找到，存下的是并好空白的文字', async () => {
    const e = env()
    const made = await create(e, { content: OLD_LONG })
    const r = await update(e, made.id, { change: 'state-change', content: '部署用 Kubernetes', previous: '  三台机器各跑一份，  配置文件放在\n运维仓库里 ' })
    expect(codes(r)).toEqual([])
    expect((await headOf(e, made.id)).previous).toBe('三台机器各跑一份， 配置文件放在 运维仓库里')
  })

  it('不在改前正文里：照常保存，正文和历史版本正常，变化记录没有 previous，结果带 previous-not-found', async () => {
    const e = env()
    const made = await create(e)
    const r = await update(e, made.id, { change: 'state-change', content: '部署用 Kubernetes', previous: '部署用 Docker Swarm', changeReason: '迁到了 k8s' })
    expect(codes(r)).toEqual(['previous-not-found'])
    expect(renderSaveResult(r)).toContain('previous 要逐字摘自改前的正文。这次的变化记录只记了日期和原因。')
    expect((await current(e, made.id)).content).toBe('部署用 Kubernetes')
    expect((await versionsOf(e, made.id)).map(v => v.record.content)).toEqual(['部署用 Docker Compose'])
    expect(await headOf(e, made.id)).toEqual({ at: e.clock.now, kind: 'state-change', reason: '迁到了 k8s' })
  })

  it('空字符串和只有空白：不算摘录，带 previous-not-found', async () => {
    const e = env()
    const made = await create(e)
    for (const previous of ['', ' \n ']) {
      const r = await update(e, made.id, { change: 'state-change', content: `部署换了一次 ${previous.length}`, previous })
      expect(codes(r)).toEqual(['previous-not-found'])
      expect(await headOf(e, made.id)).not.toHaveProperty('previous')
    }
  })

  it.each([
    ['摘自别处新改的正文：找到并记下', '三台机器', ['三台机器', []]],
    ['摘自预读时的旧正文、新正文里已经没有：找不到，带 previous-not-found', 'Docker Compose', [undefined, ['previous-not-found']]],
  ] as const)('预读之后、进写入段之前正文被别处改了，%s', async (_, previous, [kept, expected]) => {
    const e = env()
    const made = await create(e)
    // 管线预读完目标才进写入段：第一次进段之前别处把正文改掉
    const section = e.store.writeSection.bind(e.store)
    let isArmed = true
    e.store.writeSection = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (isArmed) {
        isArmed = false
        await e.store.updateIfLive({ id: made.id, workspacePath: WS }, cur => ({ ...cur, content: '部署用 Docker Swarm，三台机器' }), scopeAt(WS))
      }
      return section(fn)
    }
    const r = await update(e, made.id, { change: 'state-change', content: '部署用 Kubernetes', previous })
    e.store.writeSection = section
    expect(codes(r)).toEqual(expected)
    expect((await current(e, made.id)).content).toBe('部署用 Kubernetes')
    expect((await headOf(e, made.id)).previous).toBe(kept)
  })

  it('超过 80 个码点：存下前 80 个码点加省略号，不提醒', async () => {
    const e = env()
    const old = `${'旧'.repeat(79)}😀😀${'状'.repeat(19)}。`
    const made = await create(e, { content: old })
    const r = await update(e, made.id, { change: 'state-change', content: '新状态', previous: old })
    expect(codes(r)).toEqual([])
    expect((await headOf(e, made.id)).previous).toBe(`${'旧'.repeat(79)}😀…`)
  })

  it.each([false, true])('摘到改前正文里被遮盖的片段（allowSecret=%s）：不写进去，带 previous-not-found', async (allowSecret) => {
    const e = env()
    const made = await create(e, { content: `连接串 ${SUSPECTED} 在旧机器上`, allowSecret: true })
    const r = await update(e, made.id, { change: 'state-change', content: '连接串改由密钥服务下发', previous: `连接串 ${SUSPECTED}`, ...(allowSecret ? { allowSecret } : {}) })
    expect(codes(r)).toEqual(['previous-not-found'])
    expect(await headOf(e, made.id)).not.toHaveProperty('previous')
    expect((await current(e, made.id)).content).toBe('连接串改由密钥服务下发')
  })

  it('摘到被遮盖片段之外的部分：照常找到', async () => {
    const e = env()
    const made = await create(e, { content: `连接串 ${SUSPECTED} 在旧机器上`, allowSecret: true })
    const r = await update(e, made.id, { change: 'state-change', content: '连接串改由密钥服务下发', previous: '在旧机器上' })
    expect(codes(r)).toEqual([])
    expect((await headOf(e, made.id)).previous).toBe('在旧机器上')
  })

  it('changeReason 里有高危密钥：照旧拒绝保存，文件不变', async () => {
    const e = env()
    const made = await create(e)
    const r = await update(e, made.id, { change: 'state-change', content: '部署用 Kubernetes', previous: 'Docker Compose', changeReason: `换了令牌 ${FAKE_SECRET.github}`, allowSecret: true })
    expect(r).toMatchObject({ kind: 'rejected', code: 'secret-critical' })
    expect(await current(e, made.id)).toEqual(made)
  })

  it.each(['replace', 'refine', 'correct'] as const)('%s 带 previous：保存成功，previous 不写进去，结果说明被忽略', async (change) => {
    const e = env()
    const made = await create(e)
    const r = await update(e, made.id, { change, content: '部署用 Docker Compose 和 Kubernetes', previous: 'Docker Compose' })
    expect(codes(r)).toEqual(['previous-ignored'])
    expect(renderSaveResult(r)).toContain('previous')
    expect((await current(e, made.id)).content).toBe('部署用 Docker Compose 和 Kubernetes')
    const trail = (await current(e, made.id)).changeTrail ?? []
    expect(trail.every(t => t.previous === undefined)).toBe(true)
    if (change === 'replace') expect(trail).toEqual([{ at: e.clock.now, kind: 'replace' }])
  })

  it('补证带 previous：列进补证没生效的参数', async () => {
    const e = env()
    const made = await create(e)
    const r = await update(e, made.id, { change: 'corroborate', previous: 'Docker Compose' })
    expect(codes(r)).toEqual(['corroborate-fields-ignored'])
    expect(renderSaveResult(r)).toMatch(/previous 没有生效/)
  })

  it('只挂关联时带 previous：列进没生效的参数', async () => {
    const e = env()
    const [a, b] = [await create(e), await create(e, { name: '端口', content: '服务端口 3000', summary: '端口' })]
    const r = await e.save({ action: 'update', id: a.id, related: [b.id], previous: 'Docker Compose', name: undefined, type: undefined, scope: undefined, content: undefined, summary: undefined, tags: undefined })
    expect(codes(r)).toEqual(['link-only-params-ignored'])
    expect(renderSaveResult(r)).toContain('previous')
  })

  it('state-change 显式给了事实时间：记进变化记录；空字符串（清除）不算给了', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '部署用 Kubernetes', factTime: '2026-11' }))
    expect(await headOf(e, made.id)).toMatchObject({ factTime: '2026-11' })
    updated(await update(e, made.id, { change: 'state-change', content: '部署用 Nomad', factTime: '' }))
    expect(await headOf(e, made.id)).not.toHaveProperty('factTime')
    expect((await current(e, made.id)).factTime).toBeUndefined()
    updated(await update(e, made.id, { change: 'state-change', content: '部署用 Fly' }))
    expect(await headOf(e, made.id)).not.toHaveProperty('factTime')
  })
})

describe('变化记录', () => {
  it('连续四次状态变化（合并窗口 0）：变化记录只留最近三条、新的在前；四个历史版本都在', async () => {
    const e = env({ mergeWindowMs: 0 })
    const made = await create(e)
    const ats: number[] = []
    for (const n of [2, 3, 4, 5]) {
      updated(await update(e, made.id, { change: 'state-change', content: `第${n}版`, changeReason: `原因${n}` }))
      ats.push(e.clock.now)
    }
    expect((await current(e, made.id)).changeTrail).toEqual([
      { at: ats[3], kind: 'state-change', reason: '原因5' },
      { at: ats[2], kind: 'state-change', reason: '原因4' },
      { at: ats[1], kind: 'state-change', reason: '原因3' },
    ])
    expect((await versionsOf(e, made.id)).map(v => v.record.content)).toEqual(['部署用 Docker Compose', '第2版', '第3版', '第4版'])
  })

  it.each(['refine', 'correct', 'corroborate'] as const)('%s 不改变化记录', async (kind) => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '部署用 Kubernetes', changeReason: '迁了' }))
    const trail = (await current(e, made.id)).changeTrail
    expect(trail).toHaveLength(1)
    updated(await update(e, made.id, { change: kind, content: '部署用 Kubernetes，生产加 HPA' }, { session: 'sess-2' }))
    expect((await current(e, made.id)).changeTrail).toEqual(trail)
  })

  it('合并窗口 60 分钟、同一会话两次 state-change：一个历史版本，变化记录一条，时间和原因是第二次的', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版', changeReason: '原因一' }))
    updated(await update(e, made.id, { change: 'state-change', content: '第三版', changeReason: '原因二' }))
    expect(await versionsOf(e, made.id)).toHaveLength(1)
    expect((await current(e, made.id)).changeTrail).toEqual([{ at: e.clock.now, kind: 'state-change', reason: '原因二' }])
  })

  it('合并窗口 60 分钟、上一版是 replaced：接着做 state-change 另留一版，变化记录新增一条', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await create(e)
    updated(await update(e, made.id, { change: 'replace', content: '第二版' }))
    const replacedAt = e.clock.now
    updated(await update(e, made.id, { change: 'state-change', content: '第三版' }))
    expect((await versionsOf(e, made.id)).map(v => [v.kind, v.record.content])).toEqual([['replaced', '部署用 Docker Compose'], ['state-change', '第二版']])
    expect((await current(e, made.id)).changeTrail).toEqual([{ at: e.clock.now, kind: 'state-change' }, { at: replacedAt, kind: 'replace' }])
  })

  it('合并窗口 60 分钟、replace 接在 state-change 后面：另留一版', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版' }))
    updated(await update(e, made.id, { change: 'replace', content: '第三版' }))
    expect((await versionsOf(e, made.id)).map(v => [v.kind, v.record.content])).toEqual([['state-change', '部署用 Docker Compose'], ['replaced', '第二版']])
    expect((await current(e, made.id)).changeTrail!.map(c => c.kind)).toEqual(['replace', 'state-change'])
  })

  it('新写出的文件里变化记录排在表头最末', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '部署用 Kubernetes', changeReason: '迁了' }))
    const found = (await e.store.locate(made.id, scopeAt(WS)))!
    const header = (await readFile(found.filePath, 'utf8')).split('\n---\n')[0]!
    const topKeys = header.split('\n').filter(l => /^[A-Za-z]+:/.test(l)).map(l => l.slice(0, l.indexOf(':')))
    expect(topKeys.at(-1)).toBe('changeTrail')
    expect(header).toMatch(/changeTrail:\n {2}- at: \d{4}-\d{2}-\d{2}T[\d:.]+Z\n/)
  })
})

describe('撤销后变化记录一起回去', () => {
  it('按撤销记录撤一次状态变化：变化记录和状态起点回到改前', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版', changeReason: '原因一' }))
    const mid = await current(e, made.id)
    updated(await update(e, made.id, { change: 'state-change', content: '第三版', changeReason: '原因二' }, { session: 'sess-2' }))
    expect((await current(e, made.id)).changeTrail).toHaveLength(2)
    const second = (await rewriteEntries(e)).find(d => d.settled!.at === e.clock.now)!
    expect((await e.undo(second.id)).kind).toBe('undone')
    const back = await current(e, made.id)
    expect(back.changeTrail).toEqual(mid.changeTrail)
    expect(back.stateSince).toBe(mid.stateSince)
  })

  it('强制覆盖恢复到带变化记录的快照：变化记录取快照里的那份保留下来', async () => {
    const e = env()
    const made = await create(e)
    updated(await update(e, made.id, { change: 'state-change', content: '第二版', changeReason: '原因一' }))
    const mid = await current(e, made.id)
    updated(await update(e, made.id, { change: 'state-change', content: '第三版', changeReason: '原因二' }, { session: 'sess-2' }))
    const snapshot = (await e.snapshots.list()).find(s => s.data[0]!.content === '第二版')!
    e.clock.now += MINUTE
    const r = await executeSnapshotTool({ action: 'restore', snapshotId: snapshot.id, overwriteChanged: true }, { workspacePath: WS }, { store: e.store, snapshots: e.snapshots, now: () => e.clock.now })
    expect(r.kind).toBe('restored')
    const back = await current(e, made.id)
    expect(back.content).toBe('第二版')
    expect(back.changeTrail).toEqual(mid.changeTrail)
    expect(back.stateSince).toBe(e.clock.now)
  })
})

describe('追加式状态变化（旧正文原样在新正文开头）', () => {
  const OLD = '在 A 公司做后端。'
  const APPENDED = '在 A 公司做后端。2025 年 3 月已离职。'
  const NOTE = '旧内容都还在正文里，没有另存历史版本。'
  const job = (e: Env, content = OLD) => create(e, { name: '工作', summary: '在哪工作', content })
  const change = (e: Env, id: string, content: string, partial: object = {}, opts?: Parameters<Env['save']>[1]) =>
    update(e, id, { name: '工作', summary: '在哪工作', change: 'state-change', content, ...partial }, opts)

  it('后面加一句：不另存历史版本，状态起点、变化记录、最近一次内容改动照写', async () => {
    const e = env()
    const made = await job(e)
    updated(await change(e, made.id, APPENDED, { changeReason: '离职了' }))
    expect(await versionsOf(e, made.id)).toEqual([])
    const now = await current(e, made.id)
    expect(now).toMatchObject({ content: APPENDED, stateSince: e.clock.now, lastChange: { kind: 'state-change', at: e.clock.now, reason: '离职了' } })
    expect(now.changeTrail).toEqual([{ at: e.clock.now, kind: 'state-change', reason: '离职了' }])
  })

  it('已有变化记录时后面加一句：变化记录新增一条，不并进上一条', async () => {
    const e = env()
    const made = await job(e)
    updated(await change(e, made.id, '在 B 公司做后端。', { changeReason: '跳槽' }))
    const rewrittenAt = e.clock.now
    updated(await change(e, made.id, '在 B 公司做后端。2025 年 3 月已离职。', { changeReason: '离职' }))
    expect((await versionsOf(e, made.id)).map(v => v.record.content)).toEqual([OLD])
    expect((await current(e, made.id)).changeTrail).toEqual([
      { at: e.clock.now, kind: 'state-change', reason: '离职' },
      { at: rewrittenAt, kind: 'state-change', reason: '跳槽' },
    ])
  })

  it('后面加一句：旧锚和这次的锚都留在出处清单里，memory_source 列得出两个', async () => {
    const e = env()
    const made = await job(e)
    updated(await change(e, made.id, APPENDED))
    expect((await current(e, made.id)).sourceTrail!.map(a => a.change)).toEqual(['state-change', 'create'])
    const host = sourceHost({ 'sess-1': sessionLog([user(1, '我在 A 公司做后端'), user(2, '我三月离职了')]) })
    const source = await executeSource({ memoryId: made.id }, { workspacePath: WS, session: { id: 'sess-1' } }, { store: e.store, host })
    expect(source.kind === 'ok' && source.anchors.map(a => [a.change, a.isFromHistory])).toEqual([['state-change', false], ['create', false]])
  })

  it('后面加一句：回执第一行不变，第二行说明没有另存', async () => {
    const e = env()
    const made = await job(e)
    const lines = renderSaveResult(updated(await change(e, made.id, APPENDED))).split('\n')
    expect(lines[0]).toMatch(new RegExp(`^已更新记忆 ${made.id}（工作）。`))
    expect(lines[1]).toBe(NOTE)
  })

  it('后面加一句之后按回执撤销：正文、状态起点、变化记录、最近一次内容改动都回到改前', async () => {
    const e = env()
    const made = await job(e)
    updated(await change(e, made.id, APPENDED, { changeReason: '离职了' }))
    const [entry] = await rewriteEntries(e)
    expect((await e.undo(entry!.id)).kind).toBe('undone')
    const back = await current(e, made.id)
    expect(back).toMatchObject({ content: OLD, stateSince: made.stateSince })
    expect(back.changeTrail).toBeUndefined()
    expect(back.lastChange).toBeUndefined()
  })

  it.each([
    ['中文句号后直接接一句', OLD, APPENDED],
    ['句号后换行接一段', OLD, `${OLD}\n2025 年 3 月已离职。`],
    ['Markdown 列表换行加一项', '- 用 Postgres\n- 用 Redis', '- 用 Postgres\n- 用 Redis\n- 用 Kafka'],
    ['英文句号加空格接一句', 'Works at Acme.', 'Works at Acme. Left in 2025.'],
  ])('算追加、不另存：%s', async (_label, before, after) => {
    const e = env()
    const made = await job(e, before)
    const r = updated(await change(e, made.id, after))
    expect(await versionsOf(e, made.id)).toEqual([])
    expect(renderSaveResult(r).split('\n')[1]).toBe(NOTE)
  })

  it('说明行排在警告行前面，不带警示符号', async () => {
    const e = env()
    const made = await job(e)
    const r = updated(await change(e, made.id, `${APPENDED}连接串 password=${'x'.repeat(4)}Zq9${'k'.repeat(12)}`, { allowSecret: true }))
    expect(r.warnings?.length).toBeGreaterThan(0)
    const lines = renderSaveResult(r).split('\n')
    expect(lines[1]).toBe(NOTE)
    expect(lines[2]).toMatch(/^⚠️ /)
  })

  it.each([
    ['改了一个字', OLD, '在 A 公司做前端。2025 年 3 月已离职。'],
    ['中间插一句把原文断开', '在 A 公司做后端。负责支付。', '在 A 公司做后端。2025 年 3 月已离职。负责支付。'],
    ['句首加「已不」', OLD, '已不在 A 公司做后端。'],
    ['改前正文没有结尾标点、后面直接接了字', '在 A 公司做后端', '在 A 公司做后端的工作已经结束'],
    ['数字后面接小数点续写', '版本 3', '版本 3.5'],
    ['数字后面接千分位续写', '1', '1,000'],
    ['英文旧正文没有句号、空格接着写', 'Uses Docker', 'Uses Docker Compose'],
    ['旧正文以闭括号收尾、后面接着写', '负责（后端）', '负责（后端）以外的部分'],
    ['标识符后面接符号续写', 'C', 'C#'],
    ['英文句号后面不隔空白接着写', 'Uses Python 3.', 'Uses Python 3.12'],
  ])('照常另存一版：%s', async (_label, before, after) => {
    const e = env()
    const made = await job(e, before)
    const r = updated(await change(e, made.id, after))
    expect((await versionsOf(e, made.id)).map(v => v.record.content)).toEqual([before])
    expect((await current(e, made.id)).sourceTrail!.map(a => a.change)).toEqual(['state-change'])
    expect(renderSaveResult(r)).not.toContain(NOTE)
  })

  it('照常另存一版：正文没变、只改了表头', async () => {
    const e = env()
    const made = await job(e)
    const r = updated(await change(e, made.id, OLD, { summary: '以前在哪工作' }))
    expect((await versionsOf(e, made.id)).map(v => [v.record.content, v.record.summary])).toEqual([[OLD, '在哪工作']])
    expect(renderSaveResult(r)).not.toContain(NOTE)
  })

  it('照常另存一版：当前这一版被某条决定引为前提', async () => {
    const e = env()
    const made = await job(e)
    await create(e, { type: 'project', name: '招聘安排', summary: '招人', content: '按他在 A 公司的经验安排', premises: [made.id] })
    const r = updated(await change(e, made.id, APPENDED))
    expect((await versionsOf(e, made.id)).map(v => v.record.content)).toEqual([OLD])
    expect(renderSaveResult(r)).not.toContain(NOTE)
  })

  it('replace 的改后正文包含改前正文：照常另存，版本种类是 replaced', async () => {
    const e = env()
    const made = await job(e)
    const r = updated(await change(e, made.id, APPENDED, { change: 'replace' }))
    expect((await versionsOf(e, made.id)).map(v => [v.kind, v.record.content])).toEqual([['replaced', OLD]])
    expect(renderSaveResult(r)).not.toContain(NOTE)
  })

  it('先追加一次（不存）、再整段改写一次（存）：只有一个历史版本，正文是带追加句的旧文，起点是追加那次的时间', async () => {
    const e = env()
    const made = await job(e)
    updated(await change(e, made.id, APPENDED))
    const appendedAt = e.clock.now
    updated(await change(e, made.id, '在 B 公司做前端。'))
    expect((await versionsOf(e, made.id)).map(v => [v.record.content, v.startedAt, v.endedAt])).toEqual([[APPENDED, appendedAt, e.clock.now]])
  })

  it('合并窗口配成 60 分钟：追加这次不存也不并，下一次整段改写另留一版', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const made = await job(e)
    updated(await change(e, made.id, '在 B 公司做后端。', { changeReason: '跳槽' }))
    updated(await change(e, made.id, '在 B 公司做后端。2025 年 3 月已离职。', { changeReason: '离职' }))
    expect((await versionsOf(e, made.id)).map(v => [v.record.content, versionReason(v)])).toEqual([[OLD, '跳槽']])
    updated(await change(e, made.id, '在 C 公司做前端。'))
    expect((await versionsOf(e, made.id)).map(v => v.record.content)).toEqual([OLD, '在 B 公司做后端。2025 年 3 月已离职。'])
  })
})

describe('保存后判断事实时间', () => {
  it('锚比保存早六秒，十二月先说的九月变化仍晚于后说的三月变化', async () => {
    const e = env()
    const x = await create(e)
    const y = await create(e, { content: '部署用容器' })
    const saveAt = async (id: string, day: number, factTime: string) => {
      const startTime = Date.UTC(2025, 11, day)
      e.clock.now = startTime
      updated(await update(e, id, { change: 'state-change', content: '部署从' + factTime + '起用新方案', factTime }, { startTime, advanceMs: 6000 }))
      const r = await current(e, id)
      expect(settledAt(r)).toEqual({ from: startTime, to: startTime + 6000, isGui: false })
      expect(usableDates(r).factTime).toBe(factTime)
      return r
    }
    const newer = await saveAt(y.id, 10, '2025-09')
    const older = await saveAt(x.id, 21, '2025-03')
    expect(factOrder({ newer, older })).toEqual({ kind: 'clear' })
    expect(factOrder({ newer: older, older: newer })).toEqual({ kind: 'unclear', reason: 'not-later' })
  })

  it('状态变化沿用的一月日期在补证后仍失效，纠错补的二月日期生效', async () => {
    const e = env()
    const { id } = await create(e, { factTime: '2023-01' })
    const first = await current(e, id)
    expect(usableDates(first).factTime).toBe('2023-01')
    e.clock.now = Date.UTC(2024, 2, 1)
    updated(await update(e, id, { change: 'state-change', content: '部署用 Swarm' }))
    updated(await update(e, id, { change: 'corroborate', sourceMode: 'user-explicit' }))
    const before = await current(e, id)
    expect(before.factTime).toBe('2023-01')
    expect(usableDates(before).factTime).toBeUndefined()
    expect(usableDates({ ...before, isFactTimeStale: undefined }).factTime).toBeUndefined()
    updated(await update(e, id, { change: 'correct', content: undefined, name: undefined, summary: undefined, type: undefined, factTime: '2024-02' }))
    const corrected = await current(e, id)
    expect(corrected.content).toBe(before.content)
    expect(usableDates(corrected).factTime).toBe('2024-02')
    expect(corrected.changeTrail).toEqual(before.changeTrail)
  })

  it.each([
    ['界面', { by: 'gui' }],
    ['没有内容时间的旧梦境', { by: 'dreams' }],
    ['梦境整理过的界面', { by: 'dreams', asOf: { to: T0, by: 'gui' as const } }],
  ])('%s修改让日期作废后，对话里没给日期的细化、纠错都不让它恢复，重新给了才恢复', async (_who, author) => {
    const e = env()
    const { id } = await create(e, { factTime: '2023-01' })
    await e.store.update({ id }, r => ({ ...r, content: '部署用 Swarm', lastChange: { kind: 'refine', at: e.clock.now, op: 'other', ...author } }), scopeAt(WS))
    for (const change of ['refine', 'correct'] as const) {
      updated(await update(e, id, { change, content: `部署用 Swarm，${change}` }))
      const r = await current(e, id)
      expect(r).toMatchObject({ factTime: '2023-01', lastChange: { kind: change, by: 'main' } })
      expect(usableDates(r).factTime).toBeUndefined()
    }
    updated(await update(e, id, { change: 'correct', factTime: '2024-02' }))
    updated(await update(e, id, { change: 'refine', content: '部署用 Swarm，三台机器' }))
    expect(usableDates(await current(e, id)).factTime).toBe('2024-02')
  })

  it('同会话合并留档时，第二次状态变化没给日期，第一次的日期失效', async () => {
    const e = env({ mergeWindowMs: 60 * MINUTE })
    const { id } = await create(e)
    updated(await update(e, id, { change: 'state-change', content: '部署用 Swarm', factTime: '2023-01' }))
    updated(await update(e, id, { change: 'state-change', content: '部署用 k8s' }))
    const r = await current(e, id)
    expect(r.changeTrail).toMatchObject([{ factTime: '2023-01' }])
    expect(usableDates(r).factTime).toBeUndefined()
  })
})
