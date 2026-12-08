import { describe, expect, it } from 'vitest'
import { chmod, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commitChange } from '../src/commit-change.ts'
import { recoveredVersion } from '../src/tools/dreams-drill.ts'
import { readTimeline } from '../src/gui/timeline.ts'
import type { Timeline } from '../src/gui/contract.ts'
import type { MemoryRecord, SourceAnchor } from '../src/record-schema.ts'
import { RETENTION_MS } from '../src/retention.ts'
import { scopeAt, type Scope } from '../src/scope.ts'
import { layerOf, newVersionId } from '../src/storage/history.ts'
import { INDEX_DIR, INDEX_TOPICS_DIR } from '../src/storage/index-store.ts'
import { GLOBAL_DIR, HISTORY_DIR, workspaceDirName } from '../src/storage/paths.ts'
import { env, ok, root, SESSION_WS } from './helpers/gui-command-env.ts'
import { record } from './helpers/record.ts'

// 记忆查看「时间线」的只读命令 timeline：按主题分泳道，每条记忆的段、空当、锚由历史版本切出来。
// 真实临时目录上的文件表和侧表，宿主那一侧（借来的会话、会话标题）换成测试桩。

const WS = SESSION_WS
const MINUTE = 60_000
const GLOBAL: Scope = { kind: 'global' }
type Env = ReturnType<typeof env>
type Ready = Extract<Timeline, { status: 'ready' }>

const ws = (partial: Partial<MemoryRecord> = {}) => record({ scope: 'workspace', workspacePath: WS, ...partial })
const g = (partial: Partial<MemoryRecord> = {}) => record({ scope: 'global', workspacePath: undefined, ...partial })

const anchorAt = (sessionId: string, at: number, patch: Partial<SourceAnchor> = {}): SourceAnchor =>
  ({ sessionId, eventRange: [0, 1], sourceMode: 'user-explicit', at, change: 'create', by: 'main', ...patch })

/** 过一分钟做一次状态变化，留一版历史。 */
async function changeState(e: Env, m: Pick<MemoryRecord, 'id' | 'scope' | 'workspacePath'>, content: string, reason: string) {
  e.clock.now += MINUTE
  const scope = m.scope === 'global' ? GLOBAL : scopeAt(m.workspacePath)
  const target = (await e.store.get(m.id, scope))!
  const r = await commitChange({ target, scope, kind: 'state-change', fields: { content }, by: 'main', reason, at: e.clock.now }, e)
  if (r.kind !== 'written') throw new Error(JSON.stringify(r))
}

async function timelineOf(e: Env, layer: Scope): Promise<Ready> {
  const timeline = ok(await e.run({ cmd: 'timeline', layer })).timeline!
  if (timeline.status !== 'ready') throw new Error(JSON.stringify(timeline))
  return timeline
}

const laneOf = (t: Ready, id: string) => t.topics.flatMap(topic => topic.lanes).find(l => l.id === id)!

async function assign(e: Env, scope: Scope, memoryIds: string[], to: string) {
  await e.store.maintain(scope)
  const r = await e.store.applyIndexOp(scope, { kind: 'assign', memoryIds, from: '未整理', to }, { maxTopics: 30 })
  expect(r.kind).toBe('applied')
}

describe('timeline', () => {
  it('按主题分泳道：主题按索引的先后、「未整理」在最后，泳道按主题页里的先后；软删中的记忆不进时间线', async () => {
    const e = env()
    await e.store.create(g({ id: 'mem_tag', name: '打标签' }))
    await e.store.create(g({ id: 'mem_steps', name: '发版步骤' }))
    await e.store.create(g({ id: 'mem_lang', name: '回复语言' }))
    await e.store.create(g({ id: 'mem_gone', name: '删掉的' }))
    await assign(e, GLOBAL, ['mem_steps', 'mem_tag', 'mem_gone'], '发版')
    await e.store.softDeleteUnlessSecret((await e.store.get('mem_gone', GLOBAL))!, { at: GLOBAL, now: e.clock.now, isSecret: () => false })
    const t = await timelineOf(e, GLOBAL)
    expect(t.isComplete).toBe(true)
    expect(t.topics.map(topic => [topic.name, topic.isUnsorted, topic.lanes.map(l => l.id), topic.unreadable])).toEqual([
      ['发版', false, ['mem_steps', 'mem_tag'], 0],
      ['未整理', true, ['mem_lang'], 0],
    ])
  })

  it('状态变化切段：每段的起止是那一版实际成为当前版和被换掉的时刻，变化原因记在被换掉的那一版上', async () => {
    const e = env()
    const m = ws({ id: 'mem_deploy', name: '部署方式', content: '第一版', createdAt: e.clock.now, stateSince: e.clock.now })
    await e.store.create(m)
    await changeState(e, m, '第二版', '换成乙')
    await changeState(e, m, '第三版', '换成丙')
    const lane = laneOf(await timelineOf(e, scopeAt(WS)), m.id)
    expect(lane.segments.map(s => [s.startedAt, s.endedAt ?? null, s.reason ?? null])).toEqual([
      [m.createdAt, m.createdAt + MINUTE, '换成乙'],
      [m.createdAt + MINUTE, m.createdAt + 2 * MINUTE, '换成丙'],
      [m.createdAt + 2 * MINUTE, null, null],
    ])
    expect(lane.gaps).toEqual([])
    expect(lane.changedAt).toEqual([m.createdAt + MINUTE, m.createdAt + 2 * MINUTE])
  })

  it('中间版本疏化掉之后：剩下每一段的起点仍是它实际成为当前版的时刻，清掉的那段留成疏化空当', async () => {
    const e = env()
    const m = ws({ id: 'mem_deploy', content: '一', createdAt: e.clock.now, stateSince: e.clock.now })
    await e.store.create(m)
    for (const content of ['二', '三', '四']) await changeState(e, m, content, `换成${content}`)
    const found = (await e.store.locate(m.id, scopeAt(WS)))!
    const listing = await e.store.history.list(layerOf(found), m.id)
    // 清掉中间那一版（疏化只删版本文件，不改留下的版本）
    await e.store.history.remove(layerOf(found), m.id, listing.versions[1]!.versionId)
    const lane = laneOf(await timelineOf(e, scopeAt(WS)), m.id)
    const t0 = m.createdAt
    expect(lane.segments.map(s => [s.startedAt, s.endedAt ?? null])).toEqual([
      [t0, t0 + MINUTE], [t0 + 2 * MINUTE, t0 + 3 * MINUTE], [t0 + 3 * MINUTE, null],
    ])
    expect(lane.gaps).toEqual([{ startedAt: t0 + MINUTE, endedAt: t0 + 2 * MINUTE, cause: 'thinned' }])
  })

  it('合并过别的记忆：被合并方软删期间和物理删除之后读出的泳道一样，并进来的版本不画成这条的段', async () => {
    const e = env()
    const keeper = ws({ id: 'mem_keeper', name: '留下的', content: '甲一', createdAt: e.clock.now, stateSince: e.clock.now })
    const gone = ws({ id: 'mem_gone', name: '并进去的', content: '乙一' })
    await e.store.create(keeper)
    await e.store.create(gone)
    await changeState(e, keeper, '甲二', '甲换了')
    await changeState(e, gone, '乙二', '乙换了')
    const mergedInto = { id: keeper.id, scopeKey: WS, as: 'merge' as const }
    expect(await e.store.softDeleteUnlessSecret((await e.store.get(gone.id, scopeAt(WS)))!, { at: scopeAt(WS), now: e.clock.now, mergedInto, isSecret: () => false })).toBe('deleted')
    const during = laneOf(await timelineOf(e, scopeAt(WS)), keeper.id)
    expect(during.segments.map(s => s.reason ?? null)).toEqual(['甲换了', null])
    expect(during.changedAt).toHaveLength(1)
    e.clock.now += RETENTION_MS + MINUTE
    await e.store.maintain(scopeAt(WS))
    expect(await e.store.get(gone.id, scopeAt(WS))).toBeUndefined()
    expect(laneOf(await timelineOf(e, scopeAt(WS)), keeper.id)).toEqual(during)
  })

  it('一条记忆的历史目录读不出：那条泳道标部分历史读不到、不画空当，别的泳道照常', async () => {
    const e = env()
    const m = ws({ id: 'mem_a', content: '一' })
    const other = ws({ id: 'mem_b', content: '甲' })
    await e.store.create(m)
    await e.store.create(other)
    await changeState(e, m, '二', '换了')
    const historyDir = join(root, workspaceDirName(WS), HISTORY_DIR, encodeURIComponent(m.id))
    await chmod(historyDir, 0o000)
    try {
      const t = await timelineOf(e, scopeAt(WS))
      expect(laneOf(t, m.id)).toMatchObject({ isHistoryComplete: false, gaps: [] })
      expect(laneOf(t, other.id).isHistoryComplete).toBe(true)
    } finally {
      await chmod(historyDir, 0o755)
    }
  })

  it('原话出处锚不上时间线：泳道上的点、时间范围、会话标题都只按写入处锚算，当前版和历史版本都一样', async () => {
    const e = env({ sessionTitles: { 'sess-write': '写入那次', 'sess-quote': '原话那次' } })
    const t0 = e.clock.now
    const trail = [anchorAt('sess-write', t0), anchorAt('sess-quote', t0 - 30 * MINUTE, { kind: 'quote', eventRange: [40, 47] })]
    await e.store.create(ws({ id: 'mem_q', updatedAt: t0, source: { sessionId: 'sess-write', eventRange: [0, 1], sourceMode: 'user-explicit' }, sourceTrail: trail }))
    await changeState(e, { id: 'mem_q', scope: 'workspace', workspacePath: WS }, '换了', '换了部署方式')
    const t = await timelineOf(e, scopeAt(WS))
    expect(t.sessionTitles).toEqual({ 'sess-write': '写入那次' })
    expect(laneOf(t, 'mem_q').anchors).toEqual([{ at: t0, session: 'sess-write', change: 'create', isDreams: false }])
  })

  it('从原话出处锚补回的版本：详情里那一版的出处会话带标题，泳道上的点仍只有写入处', async () => {
    const e = env({ sessionTitles: { 'sess-write': '写入那次', 'sess-quote': '原话那次' } })
    const t0 = e.clock.now
    await e.store.create(ws({ id: 'mem_r', updatedAt: t0, source: { sessionId: 'sess-write', eventRange: [0, 1], sourceMode: 'user-explicit' }, sourceTrail: [anchorAt('sess-write', t0)] }))
    const found = (await e.store.locate('mem_r', scopeAt(WS)))!
    const versionId = newVersionId(t0 - 30 * MINUTE, [])
    const quote = anchorAt('sess-quote', t0 - 30 * MINUTE, { kind: 'quote', eventRange: [40, 41], change: 'state-change', by: 'dreams' })
    await e.store.history.write(layerOf(found), recoveredVersion(found.record, {
      draft: { kind: 'recovered', content: '以前用 npm', summary: '以前用 npm', factTime: '2024-03' }, anchor: quote, versionId, op: 'op_r', at: t0,
    }))
    const t = await timelineOf(e, scopeAt(WS))
    expect(laneOf(t, 'mem_r').recovered).toEqual([expect.objectContaining({ versionId, source: { session: 'sess-quote', at: t0 - 30 * MINUTE } })])
    expect(t.sessionTitles).toEqual({ 'sess-write': '写入那次', 'sess-quote': '原话那次' })
    expect(laneOf(t, 'mem_r').anchors).toEqual([{ at: t0, session: 'sess-write', change: 'create', isDreams: false }])
  })

  it('出处锚：宿主给得出标题的会话带标题，给不出的不带（界面只写日期）；记忆梦境补的锚标出来', async () => {
    const e = env({ sessionTitles: { 'sess-titled': '讨论部署' } })
    const t0 = e.clock.now
    await e.store.create(ws({
      id: 'mem_a', updatedAt: t0, source: { sessionId: 'sess-titled', eventRange: [0, 1], sourceMode: 'user-explicit' },
      sourceTrail: [anchorAt('sess-titled', t0), anchorAt('sess-bare', t0 - MINUTE, { by: 'dreams', change: 'corroborate', eventRange: [4, 5] })],
    }))
    const t = await timelineOf(e, scopeAt(WS))
    expect(t.sessionTitles).toEqual({ 'sess-titled': '讨论部署' })
    expect(laneOf(t, 'mem_a').anchors).toEqual([
      { at: t0 - MINUTE, session: 'sess-bare', change: 'corroborate', isDreams: true },
      { at: t0, session: 'sess-titled', change: 'create', isDreams: false },
    ])
  })

  it('主题索引读不出：回 unreadable，不画成没有主题', async () => {
    const e = env()
    await e.store.create(g({ id: 'mem_a' }))
    await assign(e, GLOBAL, ['mem_a'], '发版')
    const topicsDir = join(root, GLOBAL_DIR, INDEX_DIR, INDEX_TOPICS_DIR)
    await chmod(topicsDir, 0o000)
    try {
      expect(ok(await e.run({ cmd: 'timeline', layer: GLOBAL })).timeline).toEqual({ status: 'unreadable' })
    } finally {
      await chmod(topicsDir, 0o755)
    }
  })

  it('有一条记忆文件读不出：所在主题记下读不到几条，整份标没读全', async () => {
    const e = env()
    await e.store.create(g({ id: 'mem_a', name: '甲' }))
    await e.store.create(g({ id: 'mem_b', name: '乙' }))
    await assign(e, GLOBAL, ['mem_a', 'mem_b'], '发版')
    await writeFile(join(root, GLOBAL_DIR, '乙.md'), '---\nid: [坏的\n---\n正文')
    const t = await timelineOf(e, GLOBAL)
    expect(t.isComplete).toBe(false)
    expect(t.topics[0]).toMatchObject({ name: '发版', unreadable: 1 })
    expect(t.topics[0]!.lanes.map(l => l.id)).toEqual(['mem_a'])
  })

  it('一次读取里全库只扫一遍：泳道从 2 条加到 6 条，全库读取的次数不变', async () => {
    const e = env()
    const store = e.store
    let reads = 0
    const counted = {
      readIndex: store.readIndex.bind(store), history: store.history, get: store.get.bind(store),
      readRaw: ((scope, opts) => {
        if (scope === undefined) reads++
        return store.readRaw(scope, opts)
      }) as typeof store.readRaw,
    }
    /** 再建几条各有一版历史的记忆，数一次时间线读取里按全库（不带作用域）读了几次。 */
    async function wholeRootReads(from: number, to: number): Promise<number> {
      for (let i = from; i < to; i++) {
        const m = ws({ id: `mem_${i}`, name: `第${i}条`, content: '一' })
        await store.create(m)
        await changeState(e, m, '二', '换了')
      }
      reads = 0
      const t = await readTimeline(counted, scopeAt(WS), undefined)
      expect(t.status === 'ready' && t.topics.flatMap(topic => topic.lanes)).toHaveLength(to)
      return reads
    }
    const few = await wholeRootReads(0, 2)
    expect(few).toBeLessThanOrEqual(1)
    expect(await wholeRootReads(2, 6)).toBe(few)
  })

  it('只读：前后目录下的文件名和内容一样；子 agent 会话也能读', async () => {
    const e = env({ delegationDepth: 1 })
    const m = ws({ id: 'mem_a', content: '一' })
    await e.store.create(m)
    await changeState(e, m, '二', '换了')
    await e.store.create(ws({ id: 'mem_new', content: '还没进索引' }))
    const before = await tree(root)
    await timelineOf(e, scopeAt(WS))
    expect(await tree(root)).toEqual(before)
  })
})

/** 目录下全部文件（含索引、侧表、派生文件）的相对路径和内容。 */
async function tree(dir: string, prefix = ''): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = []
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name)
    if ((await stat(path)).isDirectory()) out.push([`${prefix}${name}/`, ''], ...await tree(path, `${prefix}${name}/`))
    else out.push([`${prefix}${name}`, (await readFile(path)).toString('base64')])
  }
  return out
}
