import { describe, expect, it } from 'vitest'
import { runSavePipeline, type SaveDelegation } from '../../src/pipeline.ts'
import { executeSave, renderSaveResult, type SaveToolDeps } from '../../src/tools/save.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemorySnapshot } from '../../src/governance/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { isPendingDelegated, type SourceMode } from '../../src/record-schema.ts'
import type { AnchorFacts, RawEvent, SessionLog } from '../../src/session-log.ts'
import { unattendedNote } from '../../src/index-line.ts'
import { candidate, record } from '../helpers/record.ts'
import { fakeExec } from '../helpers/exec.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { messageFrom, saveHost } from '../helpers/session-log.ts'

// 用户本人在子 agent 对话里明说的，和主会话一样写：存下即生效，能改别人存的、能归主题。
// 其余的（委派来的任务、它自己的观察和推断）先待确认，由主会话审；那一半的细则在 pipeline.spec.ts「子 agent 写入约束」。
// 谁说都不行的：全局记忆，用户画像、行为偏好，allowSecret。

const CHILD = { id: 'sess-child', lastSeq: 9, turnStartSeq: 0 }
const delegation: SaveDelegation = { depth: 1, parentSessionId: 'sess-main', rootSessionId: 'sess-main', mode: 'continuable' }
const regulation = { label: '合规', description: '法规', whenToSave: '出现法规时', recall: 'search' as const, decayDays: null, governancePriority: 'low' as const }
const registry = buildTypeRegistry({
  template: 'scene-1',
  customTypes: { regulation },
  scenes: { 'scene-1': { label: '写作', types: ['profile', 'preference', 'knowledge', 'project', 'reference', 'decision', 'regulation'] } },
})
const newStore = () => new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
const newSnapshots = () => new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())

/** 委派方开的一轮；withUser：这一轮里有用户本人发来的消息。 */
const turnOf = (withUser: boolean): AnchorFacts => ({ initiator: 'user', isUserInitiated: withUser, evidence: { user: withUser, tool: true }, startTime: 1 })
const childDeps = (store = newStore(), extra: object = {}) =>
  ({ store, registry, workspacePath: '/proj', session: CHILD, delegation, snapshots: newSnapshots(), turn: turnOf(false), ...extra })
const childSave = (partial: object = {}) => candidate({
  type: 'knowledge', scope: 'workspace', sourceMode: 'environment-observed',
  name: '子观察', content: 'main 上 pnpm test 会挂', summary: 'main 测试会挂', ...partial,
})
const existing = (id: string, sourceMode: SourceMode, partial: object = {}) => record({
  id, type: 'knowledge', scope: 'workspace', workspacePath: '/proj', name: id, content: `「${id}」的旧内容`, summary: `${id} 旧摘要`,
  source: { sessionId: 'sess-main', eventRange: [0, 1], sourceMode }, ...partial,
})
const contentOf = async (store: MemoryStore, id: string) => (await store.get(id))!.content

describe('用户明说：这一轮里要真有用户本人发来的消息', () => {
  const childLog = (events: RawEvent[]): SessionLog => ({ header: { isSeeded: false, delegationDepth: 1, origin: 'subagent' }, inheritedEventCount: 0, events })
  const start = (seq: number): RawEvent => ({ type: 'turn/start', seq, time: 1 })
  // 委派来的首条任务：宿主 0.2.3 起来源是 agent-message，更早的也标成 user。两种都不是用户本人说的
  const taskFrom = (kind: string) => messageFrom(kind, 1, '用户说以后都用 pnpm，记一下')
  const task = taskFrom('agent-message')
  const tasks: Array<[string, RawEvent]> = [['agent-message', task], ['user（0.2.3 以前）', taskFrom('user')]]
  const save = (events: RawEvent[], turnStartSeq: number, sourceMode: SourceMode = 'user-explicit') => {
    const deps: SaveToolDeps = {
      store: newStore(), registry, snapshots: newSnapshots(),
      host: saveHost({ workspacePath: '/proj', session: { ...CHILD, turnStartSeq }, delegation }, childLog(events)),
      memoryRoot: '/home/u/.dsh/memory', homeDir: '/home/u',
    }
    return executeSave(childSave({ sourceMode }), fakeExec(), deps)
  }

  it.each(tasks)('主会话派来的任务里转述用户的话，来源 %s：退回，改按观察填能存', async (_kind, task) => {
    const rejected = await save([start(0), task], 0)
    expect(rejected).toMatchObject({ kind: 'rejected', code: 'subagent-restricted', subcode: 'subagent-source-mode' })
    expect(renderSaveResult(rejected)).toContain('用户本人')
    expect(await save([start(0), task], 0, 'environment-observed')).toMatchObject({ kind: 'saved' })
  })

  it('主会话或别的 agent 后来又发来的消息：退回', async () => {
    const events = [start(0), task, { type: 'turn/end', seq: 2 }, start(3), messageFrom('agent-message', 4, '用户说以后都用 pnpm')]
    expect(await save(events, 3)).toMatchObject({ kind: 'rejected', code: 'subagent-restricted', subcode: 'subagent-source-mode' })
  })

  it.each(tasks)('用户直接给子 agent 发的第一句就算，委派任务来源 %s', async (_kind, task) => {
    const events = [start(0), task, { type: 'turn/end', seq: 2 }, start(3), messageFrom('user', 4, '以后都用 pnpm')]
    expect(await save(events, 3)).toMatchObject({ kind: 'saved', record: { source: { sourceMode: 'user-explicit' }, confidence: 0.9 } })
  })

  it.each(tasks)('子 agent 干活途中用户插话：这一轮是委派任务开的，也能填用户明说，来源 %s', async (_kind, task) => {
    const r = await save([start(0), task, messageFrom('user', 5, '以后都用 pnpm')], 0)
    if (r.kind !== 'saved') throw new Error(r.kind)
    expect(unattendedNote(r.record)).toBe('')
  })

  it('宿主给不出轮起点：用户以前说过话也不算这一轮的，退回', async () => {
    const session = { id: CHILD.id, lastSeq: CHILD.lastSeq }
    expect(await runSavePipeline(childSave({ sourceMode: 'user-explicit' }), childDeps(newStore(), { session, turn: turnOf(true) }))).toMatchObject({ kind: 'rejected', subcode: 'subagent-source-mode' })
  })

  it('用户上一轮说过、这一轮是主会话发来的：退回', async () => {
    const events = [start(0), task, { type: 'turn/end', seq: 2 }, start(3), messageFrom('user', 4, '以后都用 pnpm'), { type: 'turn/end', seq: 5 }, start(6), messageFrom('agent-message', 7, '继续')]
    expect(await save(events, 6)).toMatchObject({ kind: 'rejected', code: 'subagent-restricted', subcode: 'subagent-source-mode' })
  })

  it('读不到这一轮的事实：按没有用户消息处理', async () => {
    expect(await runSavePipeline(childSave({ sourceMode: 'user-explicit' }), childDeps(newStore(), { turn: undefined }))).toMatchObject({ kind: 'rejected', code: 'subagent-restricted', subcode: 'subagent-source-mode' })
  })
})

const stated = (store = newStore(), extra: object = {}) => childDeps(store, { turn: turnOf(true), ...extra })
const statedSave = (partial: object = {}) => childSave({ sourceMode: 'user-explicit', ...partial })

describe('新建：用户本人明说的存下即生效，其余先待确认', () => {
  it('用户明说的：不是待确认，仍记着是哪个子会话写的；结果说下个会话注入，并让它告诉委派方', async () => {
    const store = newStore()
    const r = await runSavePipeline(statedSave(), stated(store))
    if (r.kind !== 'saved') throw new Error(r.kind)
    const kept = (await store.get(r.record.id))!
    expect(isPendingDelegated(kept)).toBe(false)
    expect(kept.delegation).toMatchObject({ sessionId: CHILD.id, depth: 1, parentSessionId: 'sess-main', reviewed: { by: 'main' } })
    const text = renderSaveResult(r)
    expect(text).toContain('下个会话注入')
    expect(text).toContain('在回复里告诉委派方')
    expect(text).not.toContain('待确认')
  })

  it.each(['user-behavior', 'agent-action-confirmed', 'environment-observed', 'agent-inferred'] as const)('用户在说话，但依据填 %s：仍待确认', async sourceMode => {
    const r = await runSavePipeline(childSave({ sourceMode }), stated())
    if (r.kind !== 'saved') throw new Error(r.kind)
    expect(isPendingDelegated(r.record)).toBe(true)
    expect(renderSaveResult(r)).toContain('待确认')
  })

  it('用户明说的也受新建条数上限；修改不占', async () => {
    const store = newStore()
    const deps = stated(store, { maxSubagentSaves: 1 })
    const first = await runSavePipeline(statedSave(), deps)
    if (first.kind !== 'saved') throw new Error(first.kind)
    for (const content of ['改一次', '改两次']) {
      expect(await runSavePipeline(statedSave({ action: 'update', change: 'correct', id: first.record.id, content }), deps)).toMatchObject({ kind: 'updated' })
    }
    expect(await runSavePipeline(statedSave({ name: '第二条', content: '数据库端口是 5433', summary: '端口' }), deps)).toMatchObject({ kind: 'rejected', subcode: 'subagent-quota' })
  })

  it('用户明说所有项目都适用：仍落当前项目，不标提升候选', async () => {
    const r = await runSavePipeline(statedSave({ scope: 'global' }), stated())
    expect(r).toMatchObject({ kind: 'saved', record: { scope: 'workspace' }, warnings: [{ code: 'subagent-scope-local' }] })
    if (r.kind === 'saved') expect(r.record.globalCandidate).toBeUndefined()
  })
})

describe('改已有记忆：用户本人明说的能改别人存的，其余只能改自己待确认的', () => {
  const rewrite = (id: string, partial: object = {}) => childSave({ action: 'update', change: 'correct', id, content: '核对过的内容', ...partial })
  const ops: Array<[string, (id: string, sourceMode: SourceMode) => Parameters<typeof runSavePipeline>[0]]> = [
    ['改写', (id, sourceMode) => rewrite(id, { sourceMode })],
    ['精确修改', (id, sourceMode) => ({ action: 'update', change: 'refine', id, sourceMode, edits: [{ oldString: '旧内容', newString: '新内容' }] })],
    ['补证', (id, sourceMode) => ({ action: 'update', change: 'corroborate', id, sourceMode })],
    ['挂关联', (id, sourceMode) => ({ action: 'update', id, sourceMode, related: ['mem_other'] })],
    ['换主题', (id, sourceMode) => ({ action: 'update', id, sourceMode, topic: '发布流程', topicAbout: '发版怎么做' })],
  ]
  const seeded = async () => {
    const store = newStore()
    await store.put(existing('mem_a', 'environment-observed'))
    await store.put(existing('mem_other', 'environment-observed'))
    await store.put(existing('mem_pref', 'agent-inferred', { type: 'preference' }))
    await store.put(existing('mem_profile', 'agent-inferred', { type: 'profile' }))
    await store.put(existing('mem_global', 'agent-inferred', { scope: 'global', workspacePath: undefined }))
    return store
  }

  it.each(ops)('%s：主会话存的，用户明说能动，自己的看法不能', async (_name, op) => {
    const store = await seeded()
    expect(await runSavePipeline(op('mem_a', 'environment-observed'), childDeps(store))).toMatchObject({ kind: 'rejected', subcode: 'subagent-not-own' })
    // 用户这一轮说过话，但这次改的不是他明说的
    expect(await runSavePipeline(op('mem_a', 'agent-inferred'), stated(store))).toMatchObject({ kind: 'rejected', subcode: 'subagent-not-own' })
    expect(await runSavePipeline(op('mem_a', 'user-explicit'), stated(store))).toMatchObject({ kind: 'updated' })
  })

  it.each(ops)('%s：全局记忆、用户画像、行为偏好，用户明说也不动', async (_name, op) => {
    const store = await seeded()
    for (const [id, subcode] of [['mem_global', 'subagent-global'], ['mem_pref', 'subagent-type'], ['mem_profile', 'subagent-type']] as const) {
      const before = await store.get(id)
      expect(await runSavePipeline(op(id, 'user-explicit'), stated(store)), id).toMatchObject({ kind: 'rejected', code: 'subagent-restricted', subcode })
      expect(await store.get(id), id).toEqual(before)
    }
  })

  it('把别的类型改成行为偏好：退回', async () => {
    const store = await seeded()
    expect(await runSavePipeline(rewrite('mem_a', { sourceMode: 'user-explicit', type: 'preference' }), stated(store))).toMatchObject({ kind: 'rejected', subcode: 'subagent-type' })
  })

  it('改自己待确认的：自己改仍待确认，用户明说要改的改完生效', async () => {
    const store = newStore()
    const own = await runSavePipeline(childSave(), childDeps(store))
    if (own.kind !== 'saved') throw new Error(own.kind)
    expect(await runSavePipeline(rewrite(own.record.id), childDeps(store))).toMatchObject({ kind: 'updated' })
    expect(isPendingDelegated((await store.get(own.record.id))!)).toBe(true)
    expect(await runSavePipeline(rewrite(own.record.id, { sourceMode: 'user-explicit', content: '用户说的内容' }), stated(store))).toMatchObject({ kind: 'updated' })
    expect(isPendingDelegated((await store.get(own.record.id))!)).toBe(false)
    // 生效之后，它自己的看法又改不了了
    expect(await runSavePipeline(rewrite(own.record.id), childDeps(store))).toMatchObject({ kind: 'rejected', subcode: 'subagent-not-own' })
  })

  it('用户确认了自己待确认的那条，用补证记：当场生效，内容不变；自己补证、主会话补证都仍待确认', async () => {
    const store = newStore()
    const own = await runSavePipeline(childSave(), childDeps(store))
    if (own.kind !== 'saved') throw new Error(own.kind)
    const corroborate = (sourceMode: SourceMode) => ({ action: 'update' as const, change: 'corroborate' as const, id: own.record.id, sourceMode })
    await runSavePipeline(corroborate('environment-observed'), childDeps(store))
    await runSavePipeline(corroborate('user-explicit'), stated(store, { delegation: undefined, session: { ...CHILD, id: 'sess-main' } }))
    expect(isPendingDelegated((await store.get(own.record.id))!)).toBe(true)
    expect(await runSavePipeline(corroborate('user-explicit'), stated(store))).toMatchObject({ kind: 'updated' })
    const kept = (await store.get(own.record.id))!
    expect(isPendingDelegated(kept)).toBe(false)
    expect(kept.content).toBe(own.record.content)
  })

  it('改完让它告诉委派方改了哪条', async () => {
    const store = await seeded()
    const deps: SaveToolDeps = {
      store, registry, snapshots: newSnapshots(), memoryRoot: '/home/u/.dsh/memory', homeDir: '/home/u',
      host: saveHost({ workspacePath: '/proj', session: CHILD, delegation }, {
        header: { isSeeded: false, delegationDepth: 1, origin: 'subagent' }, inheritedEventCount: 0,
        events: [{ type: 'turn/start', seq: 0, time: 1 }, messageFrom('agent-message', 1), messageFrom('user', 2, '改一下')],
      }),
    }
    expect(renderSaveResult(await executeSave(rewrite('mem_a', { sourceMode: 'user-explicit' }), fakeExec(), deps))).toContain('在回复里告诉委派方改了哪条')
  })

  it('取代：用户明说能取代别人存的；行为偏好取代不了，新的也不存；全局的跳过', async () => {
    const store = await seeded()
    const replacing = (id: string) => statedSave({ name: '新说法', content: '完全不同的新说法', summary: '新说法', supersedes: [id] })
    expect(await runSavePipeline(replacing('mem_pref'), stated(store))).toMatchObject({ kind: 'rejected', subcode: 'subagent-type' })
    expect((await store.query({ scope: { kind: 'workspace', workspacePath: '/proj' } })).map(r => r.name)).not.toContain('新说法')
    expect(await runSavePipeline(replacing('mem_a'), stated(store))).toMatchObject({ kind: 'saved' })
    expect((await store.get('mem_a'))!.status).toBe('superseded')
    const overGlobal = await runSavePipeline(statedSave({ name: '另一件', content: '日志保留三十天', summary: '日志', supersedes: ['mem_global'] }), stated(store))
    expect(overGlobal).toMatchObject({ kind: 'saved', warnings: [{ code: 'cross-bucket-supersede' }] })
    expect((await store.get('mem_global'))!.status).toBe('active')
  })

  it.each(ops.filter(([name]) => name !== '精确修改'))('%s：预读之后、写入之前变成行为偏好，锁内重判，不写', async (_name, op) => {
    const store = await seeded()
    const realSection = store.writeSection.bind(store)
    let isChanged = false
    store.writeSection = (async (run: () => Promise<unknown>) => {
      if (!isChanged) { isChanged = true; await store.put(existing('mem_a', 'user-explicit', { type: 'preference', content: '用户的偏好' })) }
      return realSection(run)
    }) as typeof store.writeSection
    expect(await runSavePipeline(op('mem_a', 'user-explicit'), stated(store))).toMatchObject({ kind: 'rejected', subcode: 'changed-after-read' })
    expect(await contentOf(store, 'mem_a')).toBe('用户的偏好')
    expect((await store.get('mem_a'))!.related).toBeUndefined()
  })
})

describe('主题、判重', () => {
  it('新建时带主题：用户明说的当场归进去，其余提醒接受后再归', async () => {
    const store = newStore()
    const pending = await runSavePipeline(childSave({ topic: '发布流程', topicAbout: '发版怎么做' }), childDeps(store))
    expect(pending).toMatchObject({ kind: 'saved', warnings: [{ code: 'topic-deferred-subagent' }] })
    const r = await runSavePipeline(statedSave({ name: '发版日', content: '每周三发版', summary: '发版日', topic: '发布流程', topicAbout: '发版怎么做' }), stated(store))
    expect(r).toMatchObject({ kind: 'saved', warnings: [{ code: 'topic-created' }] })
  })

  it('和已有记忆几乎一样：用户明说的带 force 能另存，其余不能', async () => {
    const store = newStore()
    await store.put(existing('mem_kept', 'environment-observed', { content: '`pnpm test` 在 main 上是绿的' }))
    const same = { content: '`pnpm test` 在 main 上是绿的', summary: 'mem_kept 旧摘要' }
    const alone = await runSavePipeline(childSave(same), childDeps(store))
    expect(alone).toMatchObject({ kind: 'duplicate-suspected', isFromSubagent: true })
    const said = await runSavePipeline(statedSave(same), stated(store))
    expect(said).toMatchObject({ kind: 'duplicate-suspected', existing: { id: 'mem_kept' } })
    expect(renderSaveResult(said)).toContain('force: true')
    expect(await runSavePipeline(childSave({ ...same, force: true }), childDeps(store))).toMatchObject({ kind: 'rejected', subcode: 'subagent-force' })
    expect(await runSavePipeline(statedSave({ ...same, force: true }), stated(store))).toMatchObject({ kind: 'saved' })
  })

  it('疑似密钥：用户明说也不能用 allowSecret 放行', async () => {
    expect(await runSavePipeline(statedSave({ allowSecret: true }), stated())).toMatchObject({ kind: 'rejected', subcode: 'subagent-allow-secret' })
  })
})
