import { sidecarSchemas } from './helpers/sidecar-schemas.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { FileTable } from '../src/storage/file-table.ts'
import { encodeRecord } from '../src/storage/frontmatter.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { STATE_CHANGE_VERSION, type HistoryLayer, type HistoryVersion } from '../src/storage/history.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, HISTORY_DIR, workspaceDirName } from '../src/storage/paths.ts'
import { MemoryStore } from '../src/store.ts'
import { SnapshotStore } from '../src/governance/snapshots.ts'
import { commitChange } from '../src/commit-change.ts'
import { executePromote } from '../src/tools/promote.ts'
import { goneCopies } from '../src/tools/workspace-gate.ts'
import { activeMembers } from '../src/tools/dreams-tidy.ts'
import { drillDownStep, type DrillDownStepDeps } from '../src/tools/dreams-drill.ts'
import type { DreamsStepContext } from '../src/tools/dreams-run.ts'
import { createAgentsMdWriter } from '../src/storage/agents-md.ts'
import { historyWithMerged } from '../src/merged-history.ts'
import { scopeAt } from '../src/scope.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { record } from './helpers/record.ts'
import { FAKE_SECRET } from './helpers/secrets.ts'
import {
  ENGLISH, GLOBAL as REVIEW_GLOBAL, W, activeOf, dream, dropWorld, enableReview, markOf, newWorld, reportOf, seed, type ReviewWorld,
} from './helpers/session-review-world.ts'

// 记忆文件是断掉的符号链接（列得出、读不到内容）：维护、搬家、快照复核都按「读不全」收，不删历史、不当它不在；
// 修好链接后照常。对照：文件真被删掉、名字像记忆文件的目录，照旧按「没有」判。真实临时目录。

const T0 = 1_700_000_000_000
const MINUTE = 60_000
const WS = '/tmp/pm-broken-link'
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const GLOBAL = { kind: 'global' } as const
const WS_A = '/proj/a'

let root: string
let outside: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-broken-link-'))
  outside = await mkdtemp(join(tmpdir(), 'pm-broken-link-outside-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

function env() {
  const clock = { now: T0 }
  const now = () => clock.now
  const sidecar = new SidecarStore({ root, log: quiet, now, schemas: sidecarSchemas })
  const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet, now })
  const store = new MemoryStore(table, quiet, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store) })
  return { clock, now, store, snapshots }
}
type Env = ReturnType<typeof env>

const globalDir = () => join(root, GLOBAL_DIR)
const wsDir = () => join(root, workspaceDirName(WS))
const historyDir = (dir: string, id: string) => join(dir, HISTORY_DIR, encodeURIComponent(id))
const exists = (path: string) => stat(path).then(() => true, () => false)
const layerAt = (dir: string): HistoryLayer => ({ dir, loc: dir === globalDir() ? { scope: 'global' } : { scope: 'workspace', workspacePath: WS } })
const versionsIn = async (e: Env, dir: string, id: string) => (await e.store.history.list(layerAt(dir), id)).versions.map(v => v.record.content)

/** 建一条记忆，再做一次状态变化：它的历史里有一版（改前正文「第一版」）。 */
async function withVersion(e: Env, partial: Partial<MemoryRecord> = {}): Promise<MemoryRecord> {
  const made = record({ name: '部署方式', content: '第一版', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0, ...partial })
  await e.store.create(made)
  e.clock.now += MINUTE
  const target = (await e.store.get(made.id, scopeAt(made.workspacePath)))!
  const r = await commitChange({ target, kind: 'state-change', fields: { content: '第二版' }, by: 'main', reason: '换了', at: e.clock.now }, e)
  if (r.kind !== 'written') throw new Error(JSON.stringify(r))
  return r.record
}

/** 一版历史：不经记忆文件，直接写进某一层的历史目录。 */
function versionOf(id: string, content: string): HistoryVersion {
  return {
    versionId: '20231114T221400000Z', record: record({ id, content, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }), extras: {},
    startedAt: T0, endedAt: T0 + MINUTE, kind: STATE_CHANGE_VERSION, writes: [],
  }
}

/** 挪到根目录外的文件编号：同一个测试里挪几次不撞名。 */
let parked = 0

/** 把一个文件挪到根目录外，原处换成指向它的符号链接；返回断开、恢复两个动作（挪走、挪回链接目标）。 */
async function linkOut(path: string) {
  const target = join(outside, `${++parked}-${basename(path)}`)
  await rename(path, target)
  await symlink(target, path)
  return { cut: () => rename(target, `${target}.away`), mend: () => rename(`${target}.away`, target) }
}

/** 一个指向不存在目标的符号链接，放在 dir 下；返回链接目标路径（往那里写文件就是修好）。 */
async function danglingIn(dir: string, name = 'dangling.md') {
  await mkdir(dir, { recursive: true })
  const target = join(outside, `${++parked}-${name}-target`)
  await symlink(target, join(dir, name))
  return target
}

const fileOf = async (e: Env, id: string, scope: ReturnType<typeof scopeAt> = GLOBAL) => (await e.store.locate(id, scope))!.filePath

describe('维护时这一层有断链：历史不当孤儿删', () => {
  it('全局记忆换成链接、断开后维护两次，再修好：历史目录在、版本数 1', async () => {
    const e = env()
    const m = await withVersion(e)
    const link = await linkOut(await fileOf(e, m.id))
    await e.store.maintain(GLOBAL)
    await link.cut()
    await e.store.maintain(GLOBAL)
    await e.store.maintain(GLOBAL)
    await link.mend()
    expect(await exists(historyDir(globalDir(), m.id))).toBe(true)
    expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版'])
  })

  it('断链那层有一条同 id、已过保留期的已删副本且有历史：这一轮不清它', async () => {
    const e = env()
    const m = await withVersion(e)
    const expired = { ...m, status: 'deleted' as const, deletedAt: 1 }
    await mkdir(join(globalDir(), ARCHIVE_DIR), { recursive: true })
    const archived = join(globalDir(), ARCHIVE_DIR, 'old.md')
    await writeFile(archived, encodeRecord(expired, {}))
    const link = await linkOut(await fileOf(e, m.id))
    await link.cut()
    await e.store.maintain(GLOBAL)
    expect(await exists(archived)).toBe(true)
    expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版'])
  })

  it('记忆根下任何一层有断链：别的层里真成了孤儿的历史目录这一轮也不清；修好后下一个进程清掉', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_ws', name: '项目里的', scope: 'workspace', workspacePath: WS }))
    await e.store.create(record({ id: 'mem_g', name: '全局的' }))
    await e.store.history.write(layerAt(globalDir()), versionOf('mem_orphan', '没人要的'))
    const target = await danglingIn(wsDir())
    await e.store.maintain(GLOBAL)
    expect(await versionsIn(e, globalDir(), 'mem_orphan')).toEqual(['没人要的'])
    await writeFile(target, encodeRecord(record({ id: 'mem_other', name: '链接那头的' }), {}))
    await env().store.maintain(GLOBAL)
    expect(await exists(historyDir(globalDir(), 'mem_orphan'))).toBe(false)
  })
})

describe('对照：真删掉的、名字像记忆文件的目录', () => {
  it('记忆文件真被删掉（不在目录清单里）：它的历史照旧当孤儿清掉', async () => {
    const e = env()
    const m = await withVersion(e)
    await rm(await fileOf(e, m.id))
    await e.store.maintain(GLOBAL)
    expect(await exists(historyDir(globalDir(), m.id))).toBe(false)
  })

  it('记忆目录下有名字像记忆文件的目录：不算读不全，孤儿历史照清，详情读全', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留着的' })
    const m = await withVersion(e)
    await mkdir(join(globalDir(), 'looks-like.md'))
    await rm(await fileOf(e, m.id))
    await e.store.maintain(GLOBAL)
    expect(await exists(historyDir(globalDir(), m.id))).toBe(false)
    expect((await historyWithMerged(e.store, (await e.store.locate(keeper.id, GLOBAL))!)).isComplete).toBe(true)
  })
})

describe('换作用域时源头那层有断链', () => {
  it('项目里带历史的记忆提升到全局，项目里另有一个断链文件：历史目录不搬；修好后（链接那头是同 id 的一份）历史留在项目', async () => {
    const e = env()
    const m = await withVersion(e, { scope: 'workspace', workspacePath: WS })
    const target = await danglingIn(wsDir())
    const r = await executePromote({ confirmedIds: [m.id], target: 'global' }, { workspacePath: WS },
      { store: e.store, snapshots: e.snapshots, now: e.now, agentsMd: createAgentsMdWriter(join(root, 'AGENTS.md')) })
    expect(r.promoted).toEqual([{ id: m.id, target: 'global' }])
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
    expect(await exists(historyDir(globalDir(), m.id))).toBe(false)
    await writeFile(target, encodeRecord({ ...m, name: '同 id 的另一份' }, {}))
    await e.store.maintain(scopeAt(WS))
    await e.store.maintain(GLOBAL)
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
    expect(await exists(historyDir(globalDir(), m.id))).toBe(false)
  })
})

describe('快照拍完后的复核', () => {
  it('不含密钥的记忆文件是断链：快照里这一条不脱敏；含密钥的照旧脱敏', async () => {
    const e = env()
    const plain = record({ id: 'mem_plain', name: '普通的', scope: 'workspace', workspacePath: WS })
    const secret = record({ id: 'mem_secret', name: '带密钥的', scope: 'workspace', workspacePath: WS, content: `token ${FAKE_SECRET.sk}` })
    await e.store.create(plain)
    await e.store.create(secret)
    for (const id of [plain.id, secret.id]) await (await linkOut(await fileOf(e, id, scopeAt(WS)))).cut()
    const snap = await e.snapshots.capture({ operation: 'manual', description: '断链时拍的', records: [plain, secret] }, e.now())
    const saved = (await e.snapshots.get(snap.id))!
    expect(saved.data.map(r => [r.id, r.redacted === true])).toEqual([[plain.id, false], [secret.id, true]])
    expect(saved.data.find(r => r.id === plain.id)?.content).toBe(plain.content)
  })
})

describe('梦境步骤再读时读不全', () => {
  it('整理、合并这些步骤取在用记忆时碰到断链：抛错，错误信息带断链路径', async () => {
    const e = env()
    const m = await withVersion(e)
    const path = await fileOf(e, m.id)
    await (await linkOut(path)).cut()
    await expect(activeMembers(e.store, { scope: GLOBAL } as DreamsStepContext)).rejects.toThrow(path)
  })

  it('断链的文件名里带疑似密钥（取自记忆名）：错误信息里的路径遮过，看不到密钥原文', async () => {
    const e = env()
    const m = await withVersion(e, { name: `部署 ${FAKE_SECRET.sk}` })
    const path = await fileOf(e, m.id)
    expect(path).toContain(FAKE_SECRET.sk)
    await (await linkOut(path)).cut()
    const err = await activeMembers(e.store, { scope: GLOBAL } as DreamsStepContext).then(() => undefined, (error: unknown) => error as Error)
    expect(err?.message).toContain('读不到：')
    expect(err?.message).not.toContain(FAKE_SECRET.sk)
  })

  it('下钻取在用记忆时碰到断链：抛错，错误信息带断链路径', async () => {
    const e = env()
    const m = await withVersion(e)
    const path = await fileOf(e, m.id)
    await (await linkOut(path)).cut()
    const step = drillDownStep({ store: e.store, maxDrillDowns: () => undefined, now: e.now } as unknown as DrillDownStepDeps)
    await expect(step.run({ scope: GLOBAL } as DreamsStepContext)).rejects.toThrow(path)
  })
})

describe('记忆梦境碰到断链', () => {
  let w: ReviewWorld
  beforeEach(async () => {
    w = await newWorld()
    await enableReview(w)
  })
  afterEach(async () => { await dropWorld(w) })

  const fileIn = async (id: string, scope: Parameters<MemoryStore['locate']>[1]) => (await w.store.locate(id, scope))!.filePath
  const drafts = async (entryId: string | undefined) => ((await reportOf(w, entryId!))?.items ?? []).filter(i => i.draft !== undefined)

  it('全局记忆断链、跑项目的梦境：回看不新建重复的，这条结论延后、水位不越过；修好后判为对它补证', async () => {
    const [global] = await seed(w, [{ type: 'preference', name: '提交信息语言', summary: ENGLISH.summary, content: ENGLISH.content }], REVIEW_GLOBAL)
    const link = await linkOut(await fileIn(global!.id, REVIEW_GLOBAL))
    await link.cut()
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect(await activeOf(w)).toEqual([])
    expect((await markOf(w))?.seq ?? -1).toBeLessThan(1)
    await link.mend()
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'same-holds', target: 1 }] })
    const r = await dream(w)
    expect(await activeOf(w)).toEqual([])
    expect((await drafts(r.entryId))[0]!.draft!.adopt).toMatchObject({ kind: 'corroborate', memoryId: global!.id, scopeKey: 'global' })
  })

  it('断链在这个范围的顶层：整次出错、不写记忆，出错信息带断链路径，出错次数加一；修好后照常做完', async () => {
    const [own] = await seed(w, [{ type: 'knowledge', name: '项目里的', summary: '项目里的一条', content: '项目里的一条记忆。' }])
    const path = await fileIn(own!.id, W)
    const link = await linkOut(path)
    await link.cut()
    w.reviewReplies.push({ items: [ENGLISH] })
    const r = await dream(w)
    expect(r.kind).toBe('failed')
    expect(r.steps.map(s => s.state)).toEqual(r.steps.map(() => 'not-run'))
    expect(await activeOf(w)).toEqual([])
    expect(w.runErrors.map(e => (e instanceof Error ? e.message : String(e))).join('\n')).toContain(path)
    expect((await w.dreams.read()).records.get(WS_A)?.failure?.count).toBe(1)
    await link.mend()
    expect((await dream(w)).kind).toBe('completed')
  })

  it('断链在 .archive/ 里：梦境照常做完', async () => {
    await seed(w, [{ type: 'knowledge', name: '项目里的', summary: '项目里的一条', content: '项目里的一条记忆。' }])
    await danglingIn(join(w.root, workspaceDirName(WS_A), ARCHIVE_DIR))
    expect((await dream(w)).kind).toBe('completed')
  })
})
