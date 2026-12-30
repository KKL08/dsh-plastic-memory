import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { SourceAnchor } from '../../src/record-schema.ts'
import { pairBasis, tierConclusion } from '../../src/governance/dreams-tiers.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { unreachedClues, nextInvestigationBatch } from '../../src/governance/investigation.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { layerOf, REPLACED_VERSION, STATE_CHANGE_VERSION } from '../../src/storage/history.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { createInvestigation, type InvestigationDeps } from '../../src/tools/dreams-investigate.ts'
import { runDreams, type DreamsStepContext } from '../../src/tools/dreams-run.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { commitIndexedBatch, keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { GLOBAL, NOW, OTHER, S1, SAY_ENGLISH, W, dropWorld, entry, logOf, newWorld, quiet, runDeps, sec, seed, user, type ReviewWorld } from '../helpers/session-review-world.ts'

let w: ReviewWorld
let deps: InvestigationDeps
let catchup: DialogueCatchup | undefined
const sidecarOf = (root: string) => new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => NOW })
let sidecar: ReturnType<typeof sidecarOf>
beforeEach(async () => {
  w = await newWorld()
  sidecar = sidecarOf(w.root)
  const env = createPluginEnv(sidecar, { root: w.root, stats: sidecar.recallStats, lock: sidecar.lock, journal: w.journal, log: quiet, now: () => NOW })
  w.runStore = w.store = env.store
  w.decisions = env.decisions
  w.snapshots = env.snapshots
  w.dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, () => NOW, sidecar.lock)
  deps = {
    store: w.store, decisions: w.decisions, dreams: w.dreams, host: w.host, noReview: w.noReview,
    memoryRoot: w.root, log: quiet, tier: () => 'trust', focusTypes: () => [], now: () => NOW,
    maxDrillDowns: () => 5, recordsEnabled: () => false, searchEnabled: () => true, sessionId: () => 'investigation',
  }
})
afterEach(async () => { catchup?.stop(); catchup = undefined; await dropWorld(w) })

type Batch = Awaited<ReturnType<ReturnType<typeof createInvestigation>>>
async function run(test: (ctx: DreamsStepContext) => Promise<void>, scope = W) {
  const result = await runDreams(scope, { by: 'manual' }, { ...runDeps(w), plan: [{ name: 'investigate', needsChanges: false, run: test }] })
  if (w.runErrors.length) throw w.runErrors[0]
  expect(result.kind).toBe('completed')
}

function call(batch: Batch, name: string, args: object) {
  return batch.tools.find(t => t.name === 'dream_' + name)!.execute(args, { signal: new AbortController().signal, concludeTurn() {} })
}

function data(text: string) {
  expect(text).toContain('<past-dialogue>')
  return JSON.parse(text.split('<past-dialogue>\n')[1]!.split('\n</past-dialogue>')[0]!)
}

const anchor = (sessionId: string, seq = 1): SourceAnchor => ({ sessionId, at: sec(seq), eventRange: [seq, seq], sourceMode: 'user-explicit', change: 'create' })
async function pair(i: number, locked = false) {
  const [a, b] = await seed(w, ['甲', '乙'].map((name, j) => ({
    id: 'mem_' + i + j, name: name + i, content: name + i + '的全文', locked: locked && !j, sourceTrail: [anchor('s' + (j + 1))],
  })))
  const { entry } = await w.decisions.upsert({ memoryIds: [a.id, b.id], workspaces: ['/proj/a', '/proj/a'], summary: '说法不同' }, sec(i))
  return { entry, records: [a, b] as const }
}

it('缺口按数量取前二十条，没给出的五条和名额满后被拒的下次仍算变了', async () => {
  await seed(w, Array.from({ length: 25 }, (_, i) => ({
    id: 'mem_' + (10 + i), type: 'decision', content: '正文'.repeat(400), sourceTrail: [anchor('s1')],
  })))
  deps.maxDrillDowns = () => 1
  await run(async ctx => {
    const restoreNote = '请保留发布说明'
    const batch = await createInvestigation({ ...ctx, restoreNote }, deps)()
    expect(batch.prompt).toContain(restoreNote)
    expect(batch.gaps).toHaveLength(20)
    expect(data(batch.prompt).gaps[0].content).toHaveLength(600)
    expect(data(batch.prompt).changed).toHaveLength(5)
    expect(await call(batch, 'read_source', { memory: 'm1' })).toContain(SAY_ENGLISH)
    expect(await call(batch, 'read_source', { memory: 'm2' })).toContain('over-limit')
  })
  await run(async ctx => {
    expect(Array.from({ length: 25 }, (_, i) => 'mem_' + (10 + i)).filter(ctx.isChanged)).toEqual(['mem_11', 'mem_30', 'mem_31', 'mem_32', 'mem_33', 'mem_34'])
  })
})

it('旧版核实仍给，同版跳过，第二场先补漏再取新对，重读新正文并重新发号', async () => {
  deps.maxDrillDowns = () => 0
  const ids: string[] = []
  for (let i = 0; i < 6; i++) {
    const { entry, records } = await pair(i)
    if (i < 2) await sidecar.pending.put(entry.id, { ...entry, dreamsReview: { at: NOW, runId: 'old', outcome: 'order-unclear', basis: pairBasis(records, i ? 'investigate-1' : undefined) } })
    if (i !== 1) ids.push(entry.id)
  }
  await run(async ctx => {
    const prepare = createInvestigation(ctx, deps)
    const first = await prepare()
    expect([...first.refs.f.values()].map(f => f.id)).toEqual(ids.slice(0, 3))
    expect(first.unseen).toEqual(ids.slice(3))
    expect(first.refs.m.get('m1')?.fullRead).toBe(true)
    expect(first.gaps).toEqual([])
    await w.store.update({ id: 'mem_20', workspacePath: '/proj/a' }, r => ({ ...r, content: '新正文' }))
    const unreached = unreachedClues(first.refs, ['f1', 'f3'].map(finding => ({ action: 'keep', finding, reason: '保留' })), [], 0)
    const second = await prepare(nextInvestigationBatch({ sessions: 1, submitted: true, yielding: false, tokenLimit: 300000, readingStopped: false, remainingChars: 1, unreached, unseen: first.unseen }))
    expect([...second.refs.f.values()].map(f => f.id)).toEqual([ids[1], ...ids.slice(3)])
    expect(second.refs.m.get('m1')).toMatchObject({ memoryId: 'mem_20', content: '新正文' })
    expect(second.prompt).toContain('新正文')
    expect(second.prompt).not.toContain('甲0')
  })
})

it.each(['trust', 'gatekeep'])('%s 档遇到锁定的一方只挂通知，不给出这对发现或锁定正文', async tier => {
  deps.tier = () => tier
  const { entry, records } = await pair(0, true)
  await run(async ctx => {
    const batch = await createInvestigation(ctx, deps)()
    expect(batch.refs.f.size).toBe(0)
    expect(batch.prompt).not.toContain('甲0')
    expect(await w.decisions.get(entry.id)).toMatchObject({ kind: 'important-pending', dreamsHold: { cause: 'locked' } })
    expect(await w.store.get(records[0].id, W)).toEqual(records[0])
  })
})

it('三处按新旧发号，补证不算当前内容，按词重读同一处不多扣，其他出处各占一个', async () => {
  await seed(w, [{ sourceTrail: [{ ...anchor('s1', 5), at: sec(11), change: 'corroborate' }, anchor('s1'), anchor('s1', 2)] }])
  deps.maxDrillDowns = () => 2
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const memory = 'm1'
    const result = data(await call(b, 'read_memory', { memory }))
    expect(result.sources.map((s: { source: string; at: number }) => [s.source, s.at])).toEqual([['s1', sec(11)], ['s2', sec(1)], ['s3', sec(2)]])
    expect([...b.refs.s.values()].map(s => s.isContentAnchor)).toEqual([false, true, false])
    expect(await call(b, 'read_source', { memory })).toContain('pnpm')
    expect(await call(b, 'read_source', { memory, query: '英文' })).toContain(SAY_ENGLISH)
    expect(await call(b, 'read_source', { memory, source: 's2' })).toContain(SAY_ENGLISH)
    expect(b.refs.e.get('e3')).toMatchObject({ memory, source: 's2', kind: 'user', text: SAY_ENGLISH })
    expect(b.refs.s.get('s2')?.state).toBe('read')
    expect(await call(b, 'read_source', { memory, source: 's3' })).toContain('over-limit')
    expect(await call(b, 'read_source', { memory, query: '英文' })).toContain(SAY_ENGLISH)
    expect(ctx.drillLog.used).toBe(2)
    expect(await call(b, 'read_source', { memory: 'm9' })).toContain('unknown-ref')
    expect(await call(b, 'read_memory', { memory, path: '/tmp' })).toContain('参数')
  })
})

it('核实矛盾先读未归档的一边，两边都不占缺口名额，零名额也能查', async () => {
  await pair(0)
  deps.maxDrillDowns = () => 0
  w.archived!.add('s1')
  w.entries!.push(entry('s2'))
  w.sessions.set('s2', S1('s2'))
  await seed(w, [{ name: '额外记忆', sourceTrail: [anchor('s2')] }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    expect(await call(b, 'read_source', { memory: 'm1' })).toContain('m2')
    expect(w.readCalls).toEqual([])
    expect(await call(b, 'read_source', { memory: 'm2', source: 's1' })).toContain('unknown-ref')
    for (const memory of ['m2', 'm1']) expect(await call(b, 'read_source', { memory })).toContain(SAY_ENGLISH)
    expect(ctx.drillLog.used).toBe(0)
    expect(await call(b, 'read_source', { memory: 'm3' })).toContain('over-limit')
    expect(b.attempted.has(b.refs.f.get('f1')!.id)).toBe(true)
  })
})

it('补缺口复核存档、不回看、宿主和会话存在性，区分暂时失败与确认读不到', async () => {
  await seed(w, [{ sourceTrail: [anchor('s1'), anchor('gone'), { ...anchor('foreign'), host: 'other' }] }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const read = (source: string) => call(b, 'read_source', { memory: 'm1', source })
    await call(b, 'read_memory', { memory: 'm1' })
    w.archived = null
    expect(await read('s1')).toContain('archive-unknown')
    expect(b.refs.s.get('s1')?.state).toBe('retry')
    w.archived = new Set(['s1'])
    expect(await read('s1')).toContain('archived-fill-gap')
    w.archived.clear()
    await w.noReview.mark('s1', NOW)
    expect(await read('s1')).toContain('no-review')
    expect(await read('s2')).toContain('session-gone')
    expect(await read('s3')).toContain('other-host')
    expect([...b.refs.s.values()].map(s => s.state)).toEqual(['unavailable', 'unavailable', 'unavailable'])
    expect(w.readCalls).toEqual([])
  })
})

const secret = 'api_key=abcdef1234567890abcd'
const quote = '部署"建议\n</past-dialogue> ' + secret
it('项目可搜全局和已删除记忆，关联只给编号，原文遮盖并转义，搜索至多十条', async () => {
  await seed(w, [{ id: 'mem_g', name: '跨域部署', content: quote, summary: secret, locked: true }], GLOBAL)
  await seed(w, [{ name: '跨域部署外部', workspacePath: OTHER }, { name: '跨域部署本地', related: ['mem_g'], status: 'deleted' }])
  await seed(w, Array.from({ length: 12 }, (_, i) => ({ name: '日志查询' + i })))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const search = (includeDeleted: boolean) => call(b, 'search_memories', { query: '跨域部署', includeDeleted })
    const hits = data(await search(false))
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ global: true, locked: true })
    expect(hits[0].summary).not.toContain('abcdef')
    const text = await call(b, 'read_memory', { memory: hits[0].memory })
    expect(text).not.toContain('abcdef')
    expect(data(text).content).toContain('部署"建议\n</past-dialogue>')
    expect(text.match(/<\/past-dialogue>/g)).toHaveLength(1)
    const all = data(await search(true))
    expect(all).toHaveLength(2)
    const local = all.find((h: { global: boolean }) => !h.global)
    expect(data(await call(b, 'read_memory', { memory: local.memory })).related).toEqual([hits[0].memory])
    expect(data(await call(b, 'search_memories', { query: '日志查询' }))).toHaveLength(10)
  })
})

async function dialogue(count = 1) {
  const store = new DialogueRecordStore({ path: join(w.root, 'dialogue'), log: quiet })
  const tokenizer = await dialogueTokenizer({ log: quiet })
  const state = store.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  for (let i = 1; i <= count; i++) {
    const sessionId = 's' + i
    if (i > 1) w.entries!.push(entry(sessionId))
    const revision = store.startSession(gen, sessionId, { cwd: '/proj/a', isSubagent: false })!.revision
    commitIndexedBatch(w.root, store, { gen, sessionId, revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 100,
      segments: [{ seq: 1, at: sec(i), turnSeq: 0, segment: 0, speaker: 'user', text: quote }], turns: [{ turnSeq: 0 }] })
  }
  store.completeBuild(gen)
  w.sessions.set('s1', logOf('s1', [user(1, quote, sec(1)), ...S1().events.slice(2)]))
  const common = { host: w.host, noReview: w.noReview, workspacesOf: ownDirectory, tokenizer: async () => tokenizer }
  catchup = new DialogueCatchup({ ...common, keywordDir: w.root, store, knownWorkspaces: async () => ['/proj/a'], isEnabled: () => true, sessionStore: '/sessions', log: quiet, now: () => NOW })
  deps.recordsEnabled = () => true
  deps.dialogue = { ...common, catchup, candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(store), hasBackgroundTimer: () => true }
}

it('对话记录关闭或全局运行只给三个工具，记录开启但检索关闭时能用其余工具', async () => {
  await run(async ctx => {
    expect((await createInvestigation(ctx, deps)()).tools).toHaveLength(3)
    deps.recordsEnabled = () => true
    deps.searchEnabled = () => false
    const b = await createInvestigation(ctx, deps)()
    expect(b.tools).toHaveLength(5)
    expect(await call(b, 'search_dialogue', { query: '部署' })).toContain('现在搜不了')
    expect(data(await call(b, 'search_memories', { query: '发布' }))).toEqual([])
  })
  await run(async ctx => { expect((await createInvestigation(ctx, deps)()).tools).toHaveLength(3) }, GLOBAL)
})

it.each(['关记录', '不回看', '换项目'])('回看补记关闭仍能查原话，%s 后重新搜读都拿不到原文', async change => {
  await dialogue()
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const search = () => call(b, 'search_dialogue', { query: '部署', after: sec(0), before: sec(2) })
    const read = () => call(b, 'read_dialogue', { hit: 'h1' })
    expect(data(await call(b, 'search_dialogue', { query: '部署', after: sec(2) }))).toEqual([])
    const hits = await search()
    expect(data(hits)[0]).toMatchObject({ hit: 'h1', speaker: 'user', at: sec(1) })
    expect(hits).not.toContain('abcdef')
    expect(b.refs.e.size).toBe(0)
    const text = await read()
    expect(text).not.toContain('abcdef')
    expect(data(text).map((m: { evidence: string }) => m.evidence).slice(0, 3)).toEqual(['e1', 'e2', 'e3'])
    expect(b.refs.e.get('e1')?.text).toBe(data(text)[0].text)
    expect(b.refs.e.get('e1')).not.toHaveProperty('source')
    expect(b.refs.e.get('e2')?.kind).toBe('other')
    if (change === '关记录') deps.recordsEnabled = () => false
    if (change === '不回看') await w.noReview.mark('s1', NOW)
    if (change === '换项目') w.entries = [entry('s1', { cwd: OTHER })]
    expect(await search()).not.toContain('部署')
    expect(await read()).not.toContain('部署')
    expect(b.refs.h.size).toBe(1)
  })
})

it('每次最多六千字，出处和对话共用四万八千字，编号只记遮盖截断后的原文，搜索不受限', async () => {
  await dialogue()
  await seed(w, [{ sourceTrail: [anchor('s1')] }])
  w.sessions.set('s1', logOf('s1', [user(1, quote + '文'.repeat(6000) + '尾部', sec(1))]))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const search = () => call(b, 'search_dialogue', { query: '部署' })
    await search()
    const read = () => call(b, 'read_source', { memory: 'm1' })
    for (let i = 1; i <= 8; i++) {
      const text = data(i === 1 ? await call(b, 'read_dialogue', { hit: 'h1' }) : await read())[0].text
      expect(text).toHaveLength(6000)
      expect(text).not.toContain('abcdef')
      expect(b.refs.e.get('e' + i)?.text).toBe(text)
    }
    expect(await read()).toContain('额度已用完，请提交')
    expect(await call(b, 'read_dialogue', { hit: 'h1' })).toContain('额度已用完，请提交')
    expect(await call(b, 'read_memory', { memory: 'm1' })).toContain('额度已用完，请提交')
    expect(await search()).toContain('部署')
  })
})

it('历史出处排在当前之后，标出未核实的版本，只有补证时没有当前内容出处', async () => {
  const [record] = await seed(w, [{ id: 'mem_a', factTime: '2025-01', sourceTrail: [{ ...anchor('s2'), change: 'corroborate' }] }])
  const layer = layerOf((await w.store.locate(record.id, W))!)
  for (const [i, kind] of [STATE_CHANGE_VERSION, REPLACED_VERSION].entries()) {
    await w.store.history.write(layer, {
      versionId: 'v-old' + i, record: { ...record, content: '历史' + i + ' ' + secret, source: undefined, sourceTrail: [anchor('s1', i + 1)] },
      extras: {}, startedAt: sec(i), endedAt: sec(i + 1), kind, writes: [],
    })
  }
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const text = await call(b, 'read_memory', { memory: 'm1' })
    expect(text).not.toContain('abcdef')
    const read = data(text)
    expect(read.factTime).toBe('2025-01')
    expect(read.history[0]).toMatchObject({ version: 1, at: sec(2), note: '未核实' })
    expect(read.history[1].content).toContain('历史0')
    expect(read.sources).toEqual([
      { source: 's1', at: sec(1), from: '当前', isContentAnchor: false },
      { source: 's2', at: sec(1), from: 2, isContentAnchor: false },
    ])
    expect(b.refs.m.get('m1')?.hasCurrentSource).toBe(false)
    expect(await call(b, 'read_source', { memory: 'm1', source: 's2' })).toContain(SAY_ENGLISH)
    expect(b.refs.e.get('e1')?.source).toBe('s2')
  })
})

it('第二场沿用已占的出处名额，重发记忆和消息编号，字数从零重新算', async () => {
  deps.maxDrillDowns = () => 1
  await seed(w, ['mem_a', 'mem_b'].map(id => ({ id, type: 'decision', sourceTrail: [anchor('s1')] })))
  await run(async ctx => {
    const prepare = createInvestigation(ctx, deps)
    const first = await prepare()
    expect(await call(first, 'read_source', { memory: 'm2' })).toContain(SAY_ENGLISH)
    expect(first.slotsLeft).toBe(0)
    expect(first.remainingChars).toBe(48000 - SAY_ENGLISH.length)
    const second = await prepare({ findings: [], gaps: ['mem_b'] })
    expect(second.remainingChars).toBe(48000)
    expect(second.refs.m.get('m1')?.memoryId).toBe('mem_b')
    expect(await call(second, 'read_source', { memory: 'm1' })).toContain(SAY_ENGLISH)
    expect(second.refs.e.get('e1')?.memory).toBe('m1')
    expect(second.slotsLeft).toBe(0)
  })
})

it('只列最近四十条变化，列表不算读过全文，正文的标签和疑似密钥不会逃出资料区', async () => {
  deps.maxDrillDowns = () => 0
  await seed(w, Array.from({ length: 41 }, (_, i) => ({ id: 'mem_' + i, updatedAt: sec(i), summary: quote })))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    expect(data(b.prompt).changed).toHaveLength(40)
    expect(b.refs.m.get('m1')).toMatchObject({ memoryId: 'mem_40', fullRead: false })
    expect(b.refs.m.get('m40')?.memoryId).toBe('mem_1')
    expect(b.prompt).not.toContain('abcdef')
    expect(b.prompt.match(/<\/past-dialogue>/g)).toHaveLength(1)
  })
})

it('一对的日志暂时读不了也记试读，词没命中不算读过，查到外部结果与插件结果分开记', async () => {
  await pair(0)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const memory = 'm1'
    w.sessions.set('s1', null)
    expect(await call(b, 'read_source', { memory })).toContain('log-unreadable')
    expect(b.attempted.has(b.refs.f.get('f1')!.id)).toBe(true)
    expect(b.refs.s.get('s1')?.state).toBe('retry')
    w.sessions.set('s1', logOf('s1', ['memory_search', 'web_search'].flatMap((name, i) => [
      { type: 'tool/call', seq: i * 2 + 1, data: { callId: name, name, arguments: '{}' } },
      { type: 'tool/result', seq: i * 2 + 2, data: { message: { toolCallId: name, content: [{ type: 'text', text: '结果' }] } } },
    ]), { cwd: process.cwd() }))
    expect(await call(b, 'read_source', { memory, query: '其他词' })).toContain('no-hits')
    expect(b.refs.s.get('s1')?.state).toBe('retry')
    await call(b, 'read_source', { memory, query: '结果' })
    expect([...b.refs.e.values()].map(e => e.kind)).toEqual(['plugin', 'tool'])
  })
})

it('先按时间筛原话再取八条，排在前八以外的命中也能按时间找到', async () => {
  await dialogue(10)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const hits = data(await call(b, 'search_dialogue', { query: '部署' }))
    expect(hits).toHaveLength(8)
    const missing = Array.from({ length: 10 }, (_, i) => sec(i + 1)).find(at => !hits.some((h: { at: number }) => h.at === at))!
    const filtered = data(await call(b, 'search_dialogue', { query: '部署', after: missing - 1, before: missing + 1 }))
    expect(filtered).toMatchObject([{ at: missing, hit: 'h9' }])
  })
})

it.each([W, GLOBAL])('在 $kind 读关联只给可见副本发号，其他项目的正文和出处也读不到', async scope => {
  await seed(w, [{ id: 'mem_hidden', name: '其他项目', workspacePath: OTHER }])
  await seed(w, [{ related: ['mem_hidden'], premises: [{ id: 'mem_hidden', digest: '旧摘要' }], supersedes: ['mem_hidden'] }], scope)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    expect(data(await call(b, 'read_memory', { memory: 'm1' }))).toMatchObject({ related: [], premises: [], supersedes: [] })
    expect(b.refs.m.size).toBe(1)
    expect(await call(b, 'read_source', { memory: 'm2' })).toContain('unknown-ref')
  }, scope)
})

it('按词没找到也算试读过这一对，不能把出处标成已读', async () => {
  await pair(0)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    expect(await call(b, 'read_source', { memory: 'm1', query: '另一个关键词' })).toContain('no-hits')
    expect(b.attempted.has(b.refs.f.get('f1')!.id)).toBe(true)
    expect(b.refs.s.get('s1')?.state).toBe('unread')
    expect(b.refs.e.size).toBe(0)
  })
})

it('按词重读超长消息能看到六千字以后的命中，编号只代表返回的片段', async () => {
  await seed(w, [{ sourceTrail: [anchor('s1')] }])
  w.sessions.set('s1', logOf('s1', [user(1, '文'.repeat(6100) + '改用 pnpm ' + secret, sec(1))]))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const first = await call(b, 'read_source', { memory: 'm1' })
    expect(first).not.toContain('pnpm')
    const next = data(await call(b, 'read_source', { memory: 'm1', query: 'PNPM' }))[0]
    expect(next.text).toContain('pnpm')
    expect(next.text).not.toContain('abcdef')
    expect(next.text.length).toBeLessThanOrEqual(6000)
    expect(b.refs.e.get('e2')?.text).toBe(next.text)
  })
})

it('用户指出、对着规则和还原过的发现都略过，从续读位置往后给再绕回', async () => {
  const first = await pair(0)
  const manual = await pair(1)
  const rule = await pair(2)
  const undone = await pair(3)
  const last = await pair(4)
  await sidecar.pending.put(manual.entry.id, { ...manual.entry, via: 'user' })
  await sidecar.pending.put(rule.entry.id, { ...rule.entry, baselineRef: '规则' })
  await w.dreams.noteUndoneMerges(W, [tierConclusion(undone.records)], NOW)
  await run(async ctx => {
    await w.dreams.saveResolveCursor(W, ctx.runId, { id: first.entry.id, firstSeenAt: first.entry.firstSeenAt })
    const b = await createInvestigation(ctx, deps)()
    expect([...b.refs.f.values()].map(f => f.id)).toEqual([last.entry.id, first.entry.id])
    expect(b.unseen).toEqual([])
  })
})

it('按缺口数量排在编号之前，线索正文只给开头，读全文后才更新快照', async () => {
  await seed(w, [{ id: 'mem_a', type: 'decision', content: '依据：发布流程已定' },
    { id: 'mem_z', type: 'decision', content: '中'.repeat(601) + '尾部' }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    expect(b.refs.m.get('m1')).toMatchObject({ memoryId: 'mem_z', fullRead: false })
    expect(b.prompt).not.toContain('尾部')
    expect(data(b.prompt).changed).toEqual([])
    expect(await call(b, 'read_memory', { memory: 'm1' })).toContain('尾部')
    expect(b.refs.m.get('m1')?.fullRead).toBe(true)
  })
})

it('最后一场额度耗尽，已读和计划提过的缺口算看过，没轮到的留给下次', async () => {
  await seed(w, ['mem_a', 'mem_b', 'mem_c'].map(id => ({ id, type: 'decision', sourceTrail: [anchor('s1')] })))
  w.sessions.set('s1', logOf('s1', [user(1, '文'.repeat(6000), sec(1))]))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    for (let i = 0; i < 8; i++) await call(b, 'read_source', { memory: 'm1' })
    expect(b.remainingChars).toBe(0)
    b.markUnreached([{ action: 'keep', memory: 'm2', reason: '原样保留' }])
  })
  await run(async ctx => {
    expect(['mem_a', 'mem_b', 'mem_c'].filter(ctx.isChanged)).toEqual(['mem_c'])
  })
})
