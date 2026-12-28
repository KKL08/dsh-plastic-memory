import { describe, expect, it, vi } from 'vitest'
import { anchorHostOf, type MemoryRecord, type SourceAnchor } from '../../src/record-schema.ts'
import { layerOf } from '../../src/storage/history.ts'
import { MemoryStore } from '../../src/store.ts'
import { drillAnchorKey } from '../../src/governance/drill-down.ts'
import { drillAnchorsOf } from '../../src/tools/dreams-drill.ts'
import { executeSource, renderSourceResult, type SourceArgs, type SourceToolDeps } from '../../src/tools/source.ts'
import { formatValidity } from '../../src/validity.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { record as baseRecord } from '../helpers/record.ts'
import { SOURCE_TIME, event, sessionLog, sourceHost, user } from '../helpers/source-host.ts'

// 出处可能是另一个宿主写下的：不拿它的会话 id 去查这边的会话，说清来自哪里、为什么看不到原文，不说成对话丢了。

const ctx = { workspacePath: '/proj', session: { id: 'cur' } }
const DIGEST = 'ab'.repeat(32)
const anchor = (sessionId: string, range: [number, number], extra: Partial<SourceAnchor> = {}): SourceAnchor =>
  ({ sessionId, eventRange: range, sourceMode: 'user-explicit', change: 'create', by: 'main', at: SOURCE_TIME + range[0], ...extra })
/** 故意用一个这边也有的会话 id：认宿主只看 host，不看会话 id 的写法。 */
const foreign = (extra: Partial<SourceAnchor> = {}) => anchor('same', [0, 2], { host: 'antigravity', digest: DIGEST, ...extra })
const record = (trail: SourceAnchor[], partial: Partial<MemoryRecord> = {}) => baseRecord({
  id: 'mem_a', name: '部署方式', scope: 'workspace', workspacePath: '/proj',
  source: { sessionId: trail[0]!.sessionId, eventRange: trail[0]!.eventRange, sourceMode: 'user-explicit' }, sourceTrail: trail, ...partial,
})
async function setup(r: MemoryRecord, currentHost?: string, extra: Partial<SourceToolDeps> = {}) {
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  await store.put(r)
  const log = sessionLog([event(0, 'turn/start'), user(1, '这边同名会话里的话'), event(2, 'turn/end')])
  const host = { ...sourceHost({ same: log, s: log }, { same: '同名会话' }), listSessions: vi.fn(async () => []) }
  const noReview = { sessionIds: vi.fn(async () => new Set<string>()) }
  const deps: SourceToolDeps = { store, host, noReview, workspacesOf: async entries => entries.map(() => '/proj'), ...(currentHost !== undefined ? { currentHost } : {}), ...extra }
  const ask = async (args: Partial<SourceArgs> = {}, context: Parameters<typeof executeSource>[1] = ctx) => {
    const result = await executeSource({ memoryId: 'mem_a', ...args }, context, deps)
    return { result, text: renderSourceResult(result) }
  }
  const expectNoLookup = () => {
    for (const fn of [host.readSessionLog, host.sessionTitleOf, host.listSessions, noReview.sessionIds]) expect(fn).not.toHaveBeenCalled()
  }
  return { store, host, ask, expectNoLookup }
}
const LOST = /已不在|已删除|读不到/

describe('DeepSeek Harness 回查别的宿主的出处', () => {
  it('说来自 Antigravity，给出哪场对话、时间、来源方式；这边有同名会话也不去查', async () => {
    const { ask, expectNoLookup } = await setup(record([foreign()]))
    const { text } = await ask()
    expect(text).toBe([
      '记忆 mem_a（部署方式）的出处：',
      `来自 Antigravity，会话 same，${formatValidity(SOURCE_TIME)}，来源方式 user-explicit。`,
      '这条出处来自 Antigravity，在这里看不到原文。',
    ].join('\n'))
    expect(text).not.toMatch(LOST)
    expectNoLookup()
  })

  it.each<Partial<SourceArgs>>([{ window: 3 }, { cursor: 'after:0' }, { mode: 'find', query: '话' }])('翻页、查找也一样不去查：%j', async (args) => {
    const { ask, expectNoLookup } = await setup(record([foreign()]))
    expect((await ask(args)).text).toContain('这条出处来自 Antigravity，在这里看不到原文')
    expectNoLookup()
  })

  it('引用的过往原话出自别的宿主时，不查会话清单，也不给看原话的引用', async () => {
    const { ask, expectNoLookup } = await setup(record([foreign(), foreign({ eventRange: [5, 5], kind: 'quote' })]))
    const { text } = await ask({ anchor: 2 })
    expect(text).toContain('这条出处来自 Antigravity，在这里看不到原文')
    expect(text).not.toContain('原话出处')
    expectNoLookup()
  })

  it.each<[number, number][]>([[[0, 0]], [[4, 9]]])('没有摘要的按不可回查答，和事件范围 %j 无关', async (range) => {
    const { ask, expectNoLookup } = await setup(record([foreign({ eventRange: range, digest: undefined })]))
    const { text } = await ask()
    expect(text).toContain('这条出处来自 Antigravity，在这里看不到原文')
    expect(text).not.toMatch(LOST)
    expectNoLookup()
  })

  it('这边的和别的宿主的出处都有：清单标出哪个来自 Antigravity，选这边的照常读原文', async () => {
    const { ask, host } = await setup(record([foreign(), anchor('s', [0, 2])]))
    expect((await ask()).text.split('\n').slice(1, 3)).toEqual([
      `  1. ${formatValidity(SOURCE_TIME)} create main 来自 Antigravity 会话 same ← 这次读的`,
      `  2. ${formatValidity(SOURCE_TIME)} create main 会话 s`,
    ])
    expect(host.readSessionLog).not.toHaveBeenCalled()
    expect((await ask({ anchor: 2 })).text).toContain('- [1] user: 这边同名会话里的话')
  })

  it('不认识的宿主照它写的名字说', async () => {
    const { ask, expectNoLookup } = await setup(record([foreign({ host: 'some<later>\nhost' })]))
    expect((await ask()).text).toContain('这条出处来自 some＜later＞ host，在这里看不到原文')
    expectNoLookup()
  })

  it('追溯父会话不经过选中的出处：子 agent 在这边写的记忆，被别的宿主补证后仍能追溯', async () => {
    const { ask } = await setup(record([foreign()], { delegation: { sessionId: 'c', parentSessionId: 's', depth: 1 } }))
    expect((await ask({ hop: 'parent' })).text).toContain('- [1] user: 这边同名会话里的话')
  })
})

describe('追溯子会话', () => {
  const child = { delegation: { sessionId: 'same', parentSessionId: 's', depth: 1 } }

  it('选中的出处是别的宿主写下的、会话 id 恰好和子会话同名：照样读到这边的子会话', async () => {
    const { ask } = await setup(record([foreign()], child))
    expect((await ask({ hop: 'child' })).text).toContain('- [1] user: 这边同名会话里的话')
  })

  it('选中的出处就在这边的子会话里：说直接读即可', async () => {
    const { ask } = await setup(record([anchor('same', [0, 2])], child))
    expect((await ask({ hop: 'child' })).result).toMatchObject({ kind: 'rejected', reason: '这个出处就在子会话里，直接读即可' })
  })
})

describe('在 Antigravity 上看出处', () => {
  it('DeepSeek Harness 的出处：给元数据和来自哪里', async () => {
    const { ask, expectNoLookup } = await setup(record([anchor('s', [0, 2])]), 'antigravity')
    const { text } = await ask()
    expect(text).toBe([
      '记忆 mem_a（部署方式）的出处：',
      `来自 DeepSeek Harness，会话 s，${formatValidity(SOURCE_TIME)}，来源方式 user-explicit。`,
      '这条出处来自 DeepSeek Harness，在这里看不到原文。',
    ].join('\n'))
    expectNoLookup()
  })

  it.each([DIGEST, undefined])('自己的出处：给元数据，说这个版本还不支持回查原文（摘要 %s）', async (digest) => {
    const { ask, expectNoLookup } = await setup(record([foreign({ digest }), foreign({ digest, eventRange: [9, 9], kind: 'quote' })]), 'antigravity')
    for (const n of [1, 2]) {
      const { text } = await ask({ anchor: n })
      expect(text).toContain('来自 Antigravity，会话 same')
      expect(text.split('\n').at(-1)).toBe('这个版本还不支持回查原文。')
      expect(text).not.toMatch(LOST)
    }
    expectNoLookup()
  })

  it.each<Partial<SourceArgs>>([{}, { offset: 10 }, { window: 5 }, { mode: 'find', query: '话' }])('按消息引用读也说还不支持，不查会话、不读原话库：%j', async (args) => {
    const open = vi.fn(() => ({ status: 'none' as const }))
    const dialogue = { isDialogueEnabled: () => true, dialogueEvidence: { open } as unknown as SourceToolDeps['dialogueEvidence'] }
    const byRef = { memoryId: undefined, messageRef: 's#1', ...args } as Partial<SourceArgs>
    const { ask, expectNoLookup } = await setup(record([foreign()]), 'antigravity', dialogue)
    expect((await ask(byRef)).text).toBe('原话不可用（这个版本还不支持回查原文）。')
    expect(open).not.toHaveBeenCalled()
    expectNoLookup()
    // 同样的依赖在 DeepSeek Harness 上照常去开原话库
    await (await setup(record([foreign()]), undefined, dialogue)).ask(byRef)
    expect(open).toHaveBeenCalled()
  })

  it('没有出处的记忆照旧说没有', async () => {
    const { ask } = await setup(baseRecord({ id: 'mem_a', scope: 'workspace', workspacePath: '/proj', source: undefined }), 'antigravity')
    expect((await ask()).result.kind).toBe('no-source')
  })
})

describe('出处去重带上宿主和摘要', () => {
  const others: Array<[string, SourceAnchor[], number]> = [
    ['会话和步骤号相同、摘要不同', [foreign(), foreign({ digest: 'cd'.repeat(32) })], 2],
    ['完全相同', [foreign(), foreign()], 1],
    ['会话和步骤号相同、宿主不同', [foreign({ digest: undefined }), anchor('same', [0, 2])], 2],
    ['写明是 DeepSeek Harness 的和没写宿主的是同一个', [anchor('same', [0, 2], { host: 'dsh' }), anchor('same', [0, 2])], 1],
  ]
  it.each(others)('memory_source：%s', async (_name, trail, count) => {
    const { store, ask } = await setup(record([trail[0]!]))
    const found = (await store.locate('mem_a', ctx))!
    await store.history.write(layerOf(found), { versionId: 'v', endedAt: 10, startedAt: 0, kind: 'state-change', extras: {}, writes: [], record: record([trail[1]!]) })
    const { result } = await ask({ anchor: 9 })
    expect(result).toMatchObject({ kind: 'rejected', reason: `这条记忆只有 ${count} 个出处，anchor 取 1–${count}` })
  })

  it.each(others)('梦境回查：%s', (_name, trail, count) => {
    const drills = drillAnchorsOf(record(trail), [])
    expect(drills).toHaveLength(count)
    expect(new Set(drills.map(drillAnchorKey)).size).toBe(count)
    expect(drills.map(anchorHostOf)).toEqual(trail.slice(0, count).map(anchorHostOf))
  })
})
