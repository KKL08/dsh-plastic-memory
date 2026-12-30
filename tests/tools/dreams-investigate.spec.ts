import { mkdir, writeFile } from 'node:fs/promises'
import { HISTORY_DIR } from '../../src/storage/paths.ts'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, expectTypeOf, it } from 'vitest'
import { DREAM_SUBMIT_TOOL, parseDreamSubmission } from '../../src/gui/contract.ts'
import { DreamSnapshots } from '../../src/governance/dream-snapshots.ts'
import { ledgerSteps, reviewSteps } from '../../src/governance/op-steps.ts'
import { atomicWrite } from '../../src/storage/state-files.ts'
import { adoptDrillProposal, dismissDrillProposal } from '../../src/tools/dreams-drill.ts'
import { adoptReviewDraft, dismissReviewDraft } from '../../src/tools/dreams-review.ts'
import { mergeConclusion } from '../../src/governance/dreams-merge.ts'
import { basisOf } from '../../src/governance/changeset.ts'
import { CheckupCache } from '../../src/storage/checkup-cache.ts'
import { runScan } from '../../src/tools/scan.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { buildTypeRegistry, BUILTIN_TYPES } from '../../src/type-registry.ts'
import { formatValidity } from '../../src/validity.ts'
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
import { resolveFindingsStep } from '../../src/tools/dreams-tiers.ts'
import { runDreams, type DreamsStepContext } from '../../src/tools/dreams-run.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { commitIndexedBatch, keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { GLOBAL, NOW, OTHER, S1, SAY_ENGLISH, W, activeOf, enableReview, entryOf, dream, yieldNow, ENGLISH, assistant, draftDeps, ledgerEntry, undo, dropWorld, entry, logOf, newWorld, quiet, runDeps, sec, seed, user, type ReviewWorld } from '../helpers/session-review-world.ts'

let packs: DreamSnapshots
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
  w.stepStore = w.store
  w.stepDreams = w.dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, () => w.switchAt, sidecar.lock)
  w.store.registerSteps(ledgerSteps(w.decisions, quiet))
  w.store.registerSteps(reviewSteps(w.dreams, w.decisions))
  packs = new DreamSnapshots({ dir: join(w.root, '.state', 'packs'), store: w.store, decisions: w.decisions, atomicWrite,
    retentionMs: () => 86_400_000, isEnabled: () => true, now: () => NOW, log: quiet })
  await w.dreams.setEnabled(W, true)
  deps = {
    store: w.store, decisions: w.decisions, dreams: w.dreams, host: w.host, noReview: w.noReview,
    types: () => BUILTIN_TYPES, isRunRestored: id => packs.isRunRestored(id),
    memoryRoot: w.root, log: quiet, tier: () => 'trust', focusTypes: () => [], now: () => NOW,
    maxDrillDowns: () => 5, recordsEnabled: () => false, searchEnabled: () => true, sessionId: () => 'investigation',
  }
})
afterEach(async () => { catchup?.stop(); catchup = undefined; await dropWorld(w) })

type Batch = Awaited<ReturnType<ReturnType<typeof createInvestigation>>>
async function run(test: (ctx: DreamsStepContext) => Promise<void>, scope = W, snapshot = false) {
  const result = await runDreams(scope, { by: 'manual' }, { ...runDeps(w), preRunSnapshots: snapshot ? packs : undefined, plan: [{ name: 'investigate', needsChanges: false, run: test }] })
  if (w.runErrors.length) throw w.runErrors[0]
  expect(result.kind).toBe('completed')
  return result.runId!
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
    expect(batch.prompt).not.toContain(restoreNote)
    expect(batch.system.split('## 用户这次的要求').at(-1)).toContain(restoreNote)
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
    const second = await prepare(nextInvestigationBatch({ stopped: false, unreached, unseen: first.unseen }))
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
    expect(result.sources.map((s: { source: string; at: string }) => [s.source, s.at])).toEqual([['s1', formatValidity(sec(11))], ['s2', formatValidity(sec(1))], ['s3', formatValidity(sec(2))]])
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

async function dialogue(count = 1, text = quote) {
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
      segments: [{ seq: 1, at: sec(i * 60), turnSeq: 0, segment: 0, speaker: 'user', text }], turns: [{ turnSeq: 0 }] })
  }
  store.completeBuild(gen)
  w.sessions.set('s1', logOf('s1', [user(1, text, sec(1)), ...S1().events.slice(2)]))
  const common = { host: w.host, noReview: w.noReview, workspacesOf: ownDirectory, tokenizer: async () => tokenizer }
  catchup = new DialogueCatchup({ ...common, keywordDir: w.root, store, knownWorkspaces: async () => ['/proj/a'], isEnabled: () => true, sessionStore: '/sessions', log: quiet, now: () => NOW })
  deps.recordsEnabled = () => true
  deps.dialogue = { ...common, catchup, candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(store), hasBackgroundTimer: () => true }
}

it('对话记录关闭或全局运行只给记忆工具和提交工具，记录开启但检索关闭时能用其余工具', async () => {
  await run(async ctx => {
    expect((await createInvestigation(ctx, deps)()).tools.map(t => t.name)).toEqual(['dream_search_memories', 'dream_read_memory', 'dream_read_source', 'dream_submit'])
    deps.recordsEnabled = () => true
    deps.searchEnabled = () => false
    const b = await createInvestigation(ctx, deps)()
    expect(b.tools).toHaveLength(6)
    expect(await call(b, 'search_dialogue', { query: '部署' })).toContain('现在搜不了')
    expect(data(await call(b, 'search_memories', { query: '发布' }))).toEqual([])
  })
  await run(async ctx => { expect((await createInvestigation(ctx, deps)()).tools.map(t => t.name)).toEqual(['dream_search_memories', 'dream_read_memory', 'dream_read_source', 'dream_submit']) }, GLOBAL)
})

it.each(['关记录', '不回看', '换项目'])('回看补记关闭仍能查原话，%s 后重新搜读都拿不到原文', async change => {
  await dialogue()
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const search = () => call(b, 'search_dialogue', { query: '部署', after: formatValidity(sec(0)), before: formatValidity(sec(120)) })
    const read = () => call(b, 'read_dialogue', { hit: 'h1' })
    expect(data(await call(b, 'search_dialogue', { query: '部署', after: formatValidity(sec(120)) }))).toEqual([])
    const hits = await search()
    expect(data(hits)[0]).toMatchObject({ hit: 'h1', speaker: 'user', at: formatValidity(sec(60)) })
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
      const message = data(i === 1 ? await call(b, 'read_dialogue', { hit: 'h1' }) : await read())[0]
      expect(message.truncated).toBe(true)
      expect(b.refs.e.get('e' + i)?.truncated).toBe(true)
      const text = message.text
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
    expect(read.history[0]).toMatchObject({ version: 1, at: formatValidity(sec(2)), note: '未核实' })
    expect(read.history[1].content).toContain('历史0')
    expect(read.sources).toEqual([
      { source: 's1', at: formatValidity(sec(1)), from: '当前', isContentAnchor: false },
      { source: 's2', at: formatValidity(sec(1)), from: 2, isContentAnchor: false },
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
    const missing = Array.from({ length: 10 }, (_, i) => sec((i + 1) * 60)).find(at => !hits.some((h: { at: string }) => h.at === formatValidity(at)))!
    const filtered = data(await call(b, 'search_dialogue', { query: '部署', after: formatValidity(missing - 60000), before: formatValidity(missing + 60000) }))
    expect(filtered).toMatchObject([{ at: formatValidity(missing), hit: 'h9' }])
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
    expect(next).toMatchObject({ truncated: true, note: expect.stringContaining('query') })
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

const submit = (b: Batch, ...items: object[]) => call(b, 'submit', { outcome: 'changes', note: '核对完毕', items })
const cited = { source: 'stated', evidence: ['e1'], reason: '你确认了这件事' }
const production = '生产库只读，变更必须审批。'
const testing = '测试库允许直接写。'
const incorrect = '生产库允许直接写，无需审批。'
const single = { action: 'correct', memory: 'm1', finding: 'f1', change: 'correct', content: incorrect, summary: '生产库可写', ...cited }
const conflict = (oldString: string, newString: string) => ({
  item: 1, relation: 'conflict', target: 1, change: 'state-change', uncertain: false,
  update: { edits: [{ oldString, newString }], summary: newString },
})

function replies(...values: unknown[]) {
  w.llm.complete = async (p, _signal, usage) => {
    w.relationPrompts.push(p.user)
    w.relationSystems.push(p.system)
    usage?.(10)
    const value = values.shift()
    if (value instanceof Error) throw value
    return typeof value === 'string' ? value : JSON.stringify({ relations: [value] })
  }
}

async function databases(text: string, before?: string, secondAt = -5) {
  const [a, b] = await seed(w, [production, testing].map((content, i) => {
    const at = sec(i ? secondAt : -10)
    return { id: 'mem_db' + i, name: i ? '测试库' : '生产库', type: 'decision', content, createdAt: at, updatedAt: at,
      sourceTrail: [{ ...anchor('origin' + i), at }] }
  }))
  const { entry } = await w.decisions.upsert({ memoryIds: [a.id, b.id], workspaces: ['/proj/a', '/proj/a'], summary: '写入权限' }, NOW)
  await dialogue(1, text)
  w.sessions.set('s1', logOf('s1', [...(before ? [assistant(0, before, sec(0))] : []), user(1, text, sec(1))]))
  return { a, b, entry }
}

async function investigateDialogue(ctx: DreamsStepContext, query: string) {
  const b = await createInvestigation(ctx, deps)()
  const hit = data(await call(b, 'search_dialogue', { query }))[0].hit
  const messages = data(await call(b, 'read_dialogue', { hit }))
  const evidence = [messages.find((m: { speaker: string }) => m.speaker === 'user').evidence]
  return { b, evidence }
}

it.each([
  ['测试库可以直接写，不用审批', undefined, 'new'],
  ['不用，直接写就行', '测试库的写入也要走审批吗？', 'unsure'],
])('原话「%s」没有推翻生产库要求，只把原话和目标交给关系判断，保留卡并出更新稿', async (text, before, relation) => {
  const { a, entry } = await databases(text!, before)
  replies({ item: 1, relation })
  const runId = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '直接写')
    expect(await submit(b, { ...single, evidence })).toContain('已提交')
    expect(w.relationPrompts).toEqual([])
    await b.execute()
  })
  expect(w.relationPrompts).toHaveLength(1)
  const [, claims, , , memories] = w.relationPrompts[0].split('\n')
  expect(JSON.parse(claims)).toEqual([{ index: 1, name: '用户原话', summary: before ?? '（没有）', content: text, saidAt: new Date(sec(1)).toISOString() }])
  expect(JSON.parse(memories)).toMatchObject([{ content: production }])
  expect(w.relationPrompts[0]).not.toContain(incorrect)
  expect(await w.store.get(a.id, W)).toEqual(a)
  expect(await w.decisions.get(entry.id)).toEqual(entry)
  expect((await ledgerEntry(w, runId))?.sessionReview?.items).toMatchObject([{ draftState: 'open', draft: { update: { memoryId: a.id, content: incorrect } } }])
})

it.each([true, false])('原话早于另一边只出更新稿，待定时不再给这对，采纳后增量体检再次报冲突为 %s', async repeated => {
  const { a, entry } = await databases('生产库改为可写', undefined, 20)
  const scan = await startScan(repeated)
  const scanned = await w.decisions.get(entry.id)
  replies(conflict(production, '生产库可写。'))
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    expect(await submit(b, { ...single, evidence })).toContain('已提交')
    await b.execute()
  })
  expect((await ledgerEntry(w, id))?.sessionReview?.items[0].draft?.update?.content).toBe('生产库可写。')
  expect(await w.store.get(a.id, W)).toEqual(a)
  expect(await w.decisions.get(entry.id)).toEqual(scanned)
  await run(async ctx => { expect((await createInvestigation(ctx, deps)()).refs.f.size).toBe(0) })
  const draft = (await ledgerEntry(w, id))!.sessionReview!.items[0]
  try {
    expect((await adoptReviewDraft(id, draft.id, draftDeps(w))).kind).toBe('adopted')
    await scan.again()
    const after = await w.decisions.get(entry.id)
    if (repeated) {
      expect(after?.summary).toBe('重新核实权限')
      expect(after?.fingerprint).not.toBe(scanned?.fingerprint)
    } else {
      // 增量体检不会因为一次没再报就删除原来的横向冲突。
      expect(after).toEqual(scanned)
    }
  } finally { scan.close() }
})

const refine = { ...cited, action: 'refine', memory: 'm1', add: '补充说明' }
const past = { ...cited, action: 'refine', memory: 'm1', past: { content: '当时用旧方案', summary: '旧方案', factTime: '2024-03' } }
async function readOne(b: Batch, memory = 'm1') {
  await call(b, 'read_memory', { memory })
  await call(b, 'read_source', { memory })
}

it('封存后改过的目标跳过，其余细化照做，报告当场可读，同一份计划只取一次', async () => {
  await seed(w, ['mem_a', 'mem_b'].map(id => ({ id, sourceTrail: [anchor('s1')] })))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, refine, { ...refine, memory: 'm2', evidence: ['e2'] })).toContain('已提交')
    await w.store.update({ id: 'mem_a', workspacePath: '/proj/a' }, r => ({ ...r, content: '手动改过' }))
    expect(await b.execute()).toBeDefined()
    expect(await b.execute()).toBeUndefined()
    expect((await w.store.get('mem_a', W))?.content).toBe('手动改过')
    expect((await w.store.get('mem_b', W))?.content).toBe('内容\n补充说明')
    const report = (await ledgerEntry(w, ctx.runId))!
    expect(report.drillDown?.filled).toMatchObject([{ memoryId: 'mem_b' }])
    expect(report.investigation?.rejected).toMatchObject([{ memoryId: 'mem_a', reason: 'basis-changed' }])
  })
})

it.each(['stated', 'inferred'])('两场的补回版本操作各有编号，%s 的回执各自留存，采纳的可以分别撤', async source => {
  await seed(w, ['mem_a', 'mem_b'].map(id => ({ id, sourceTrail: [anchor('s1')] })))
  const runId = await run(async ctx => {
    const prepare = createInvestigation(ctx, deps)
    for (const id of ['mem_a', 'mem_b']) {
      const b = await prepare({ findings: [], gaps: [id] })
      await readOne(b)
      expect(await submit(b, { ...past, source })).toContain('已提交')
      await b.execute()
    }
  })
  const ops = [1, 2].map(i => runId + ':investigate:' + i + ':1')
  if (source === 'inferred') {
    for (const op of ops) expect((await adoptDrillProposal(runId, op, draftDeps(w))).kind).toBe('adopted')
  }
  expect((await ledgerEntry(w, runId))?.recoveredVersions?.map(v => v.op)).toEqual(ops)
  const versions = async (id: string) => (await w.store.history.list(layerOf((await w.store.locate(id, W))!), id)).versions
  for (const id of ['mem_a', 'mem_b']) expect(await versions(id)).toHaveLength(1)
  if (source === 'inferred') {
    expect((await undo(w, runId, ops[0])).kind).toBe('undone')
    expect(await versions('mem_a')).toHaveLength(0)
    expect(await versions('mem_b')).toHaveLength(1)
    expect((await undo(w, runId, ops[1])).kind).toBe('undone')
    expect(await versions('mem_b')).toHaveLength(0)
  } else {
    // 自动整理的回执沿用整串还原，单撤入口只向采纳的稿开放。
    for (const op of ops) expect(await undo(w, runId, op)).toMatchObject({ kind: 'error', code: 'invalid-args' })
  }
})

it('界面修改的时间在配对和全文里一致，日期可用于检索，错误参数指出字段和改法', async () => {
  const { records: [a] } = await pair(0)
  await w.store.update(a, r => ({ ...r, lastChange: { by: 'gui', kind: 'correct', at: NOW, op: 'edit' } }))
  await dialogue()
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const info = { updatedAt: formatValidity(NOW), updatedBy: '用户在界面里修改' }
    expect(data(b.prompt).findings[0].memories[0]).toMatchObject(info)
    expect(data(await call(b, 'read_memory', { memory: 'm1' }))).toMatchObject(info)
    expect(await call(b, 'search_dialogue', { query: '部署', after: '2025-02-30' })).toMatch(/after.*YYYY-MM-DD HH:mm/)
    expect(data(await call(b, 'search_dialogue', { query: '部署', before: '2025-03-03' }))).toHaveLength(1)
    expect(await call(b, 'read_memory', { memory: 'm99' })).toMatch(/unknown-ref.*编号/)
    expect(await call(b, 'read_memory', { memory: 1 })).toContain('memory')
    expect(b.system).toContain('搜后来的对话')
    expect(b.system).not.toContain('corroborate')
  })
})

it('整份退回后改好再交，只有封存调用结束本轮，封存后拒绝所有工具', async () => {
  await seed(w, [{ id: 'mem_a', sourceTrail: [anchor('s1')] }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    const tool = b.tools.find(t => t.name === 'dream_submit')!
    let ends = 0
    const send = (items: object[]) => tool.execute({ items, outcome: 'changes', note: '核实' },
      { signal: new AbortController().signal, concludeTurn() { ends++ } })
    expect(await send([{ ...refine, path: '不回显' }])).toMatch(/malformed.*items\[0\].path/)
    expect(await send([{ ...refine, evidence: ['h1'] }])).toContain('unknown-ref')
    expect(ends).toBe(0)
    expect(b.submitted()).toBe(false)
    expect(parseDreamSubmission(await send([refine]))).toEqual({ status: 'submitted', message: '已提交，等待执行' })
    expect(ends).toBe(1)
    expect(b.submitted()).toBe(true)
    for (const t of b.tools) expect(b.guard(t.name)).toContain('已提交')
    expect((await w.store.get('mem_a', W))?.content).toBe('内容')
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toEqual([])
  })
})

const changes = '生产库允许写入，由管理员复核。'
const later = '生产库现在允许写入，改为管理员复核。'
const correction = conflict(production, changes)

it('调查续跑再交同一句补充，保留已写的正文并记录未采用原因', async () => {
  const add = '依据：周一人手不足'
  const content = '每周五发布。\n' + add
  const [r] = await seed(w, [{ type: 'decision', name: '发布日', content }])
  await dialogue(1, '因为周一人手不足')
  await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '人手不足')
    await call(b, 'read_memory', { memory: 'm1' })
    expect(await submit(b, { ...refine, evidence, add })).toContain('已提交')
    await b.execute()
    expect((await w.store.get(r.id, W))?.content).toBe(content)
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toEqual([
      { action: 'refine', memoryId: r.id, reason: 'text-unusable' },
    ])
  })
})

it('从另一场原话找回决定理由，细化写下后报告立即有依据，重跑不会补第二遍', async () => {
  const [r] = await seed(w, [{ type: 'decision', name: '发布日', content: '每周五发布。' }])
  await dialogue(1, '因为周一人手不足')
  await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '人手不足')
    await call(b, 'read_memory', { memory: 'm1' })
    expect(await submit(b, { ...refine, evidence, add: '依据：周一人手不足' })).toContain('已提交')
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.drillDown?.filled).toMatchObject([{
      gap: 'missing-basis', excerpts: [{ sessionId: 's1', seq: 1, text: '因为周一人手不足' }],
    }])
  })
  await run(async ctx => { expect(ctx.isChanged(r.id)).toBe(false) })
  expect((await w.store.get(r.id, W))?.content).toBe('每周五发布。\n依据：周一人手不足')
})

it.each(['trust', 'gatekeep'])('重要的单条纠错在 %s 档按摘句改，原话决定时间和出处，整串还原能找回原卡', async tier => {
  const { a, b: other, entry } = await databases(later)
  deps.tier = () => tier
  deps.focusTypes = () => ['decision']
  replies(correction)
  await enableReview(w)
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    expect(await submit(b, { ...single, evidence })).toContain('已提交')
    await b.execute()
  }, W, true)
  const row = (await ledgerEntry(w, id))!
  expect(row.dreamsImportantIds).toHaveLength(1)
  if (tier === 'gatekeep') {
    expect(await w.store.get(a.id, W)).toEqual(a)
    expect(row.sessionReview?.items[0].draft?.update?.content).toBe(changes)
    expect(await w.decisions.get(entry.id)).toBeDefined()
    return
  }
  expect(await w.store.get(a.id, W)).toMatchObject({ content: changes, lastChange: { asOf: { from: sec(1), to: sec(1) } },
    sourceTrail: [expect.objectContaining({ sessionId: 's1', eventRange: [1, 1], at: sec(1), saidAt: sec(1) })] })
  expect(row.dreamsResults).toMatchObject([{ older: a.id, newer: other.id, isLaterSaid: true, isImportant: true, excerpts: [{ text: later }] }])
  expect(row.dreamsImportantIds).toEqual([row.dreamsResults![0].group])
  expect(await entryOf(w)).toMatchObject({ conclusions: [{ state: 'committed', memoryId: a.id }] })
  expect(await w.decisions.get(entry.id)).toBeUndefined()
  expect((await packs.restore(W, id, w)).kind).toBe('done')
  expect((await w.store.get(a.id, W))?.content).toBe(production)
  expect(await w.decisions.list()).toContainEqual(expect.objectContaining({ memoryIds: entry.memoryIds, summary: entry.summary }))
})

it.each([
  ['拿不准', { ...correction, uncertain: true }], ['找不到摘句', conflict('已有的另一句话', changes)],
  ['摘句重复', conflict('生产库', changes)], ['读不出回复', '无效回复'], ['请求失败', new Error('临时失败')],
  ['仍然成立', { item: 1, relation: 'same-holds', target: 1 }], ['旧状态', { item: 1, relation: 'past', target: 1 }],
] as const)('关系判断%s时只出更新稿，不结案', async (why, answer) => {
  const { a, entry } = await databases(later)
  if (why === '摘句重复') await w.store.update(a, r => ({ ...r, content: production + '生产库要备份。' }))
  replies(answer)
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    expect(await submit(b, { ...single, evidence })).toContain('已提交')
    await b.execute()
  })
  expect(w.relationPrompts).toHaveLength(1)
  expect((await w.store.get(a.id, W))?.content).toContain(production)
  expect(await w.decisions.get(entry.id)).toBeDefined()
  expect((await ledgerEntry(w, id))?.sessionReview?.items).toMatchObject([{ draft: { update: { content: incorrect } } }])
})

it.each([true, false])('同一对提交两项单条纠错，第二项能否自动写为 %s 时各自处理，卡只结一次', async both => {
  const { a, b: other, entry } = await databases('生产库和测试库均改为管理员复核')
  const update = '测试库写入要复核。'
  replies(correction, both ? conflict(testing, update) : { item: 1, relation: 'unsure' })
  const scan = await startScan()
  try {
    const id = await run(async ctx => {
      const { b, evidence } = await investigateDialogue(ctx, '生产库')
      expect(await submit(b, { ...single, evidence }, { ...single, evidence, memory: 'm2', content: update })).toContain('已提交')
      await b.execute()
    })
    expect(w.relationPrompts).toHaveLength(2)
    expect((await w.store.get(a.id, W))?.content).toBe(changes)
    expect((await w.store.get(other.id, W))?.content).toBe(both ? update : testing)
    expect(await w.decisions.get(entry.id)).toBeUndefined()
    const row = (await ledgerEntry(w, id))!
    expect(row.dreamsResults).toHaveLength(1)
    expect(row.changes?.map(c => c.id)).toEqual((both ? [1, 2] : [1]).map(n => id + ':investigate:1:' + n))
    expect(row.sessionReview?.items).toMatchObject([{ action: both ? 'updated' : 'handed' }])
    await scan.again()
  } finally { scan.close() }
})

async function startScan(repeated = false) {
  const checkupCache = new CheckupCache({ path: join(w.root, '.state', 'checkup.sqlite'), log: quiet })
  const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
  let calls = 0
  const scan = () => runScan({ target: { kind: 'scope', scope: W }, llm: { model: 'test', complete: async () => {
    calls++
    return JSON.stringify({ findings: calls === 1 || repeated ? [{ type: 'conflict', memoryIds: ['mem_db0', 'mem_db1'], summary: calls === 1 ? '写入权限' : '重新核实权限', suggestedAction: '确认权限' }] : [] })
  } } }, { store: w.store, decisions: w.decisions, cache: sidecar.scanCache, checkupCache, registry, instructions: noInstructions, now: () => NOW })
  await scan()
  expect(calls).toBe(1)
  return { again: async () => { await scan(); expect(calls).toBe(2) }, close: () => checkupCache.close() }
}

const pairEdit = { action: 'correct', finding: 'f1', newer: 'm2', change: 'correct', subject: '发布日', dimension: '星期',
  draft: { content: '每周三发布。' }, evidence: ['e2'], reason: '你定下了新的发布日' }
async function releaseDays() {
  const rows = await seed(w, ['周一', '周三'].map((day, i) => ({
    id: 'mem_day' + i, content: day + '发布。', createdAt: sec(i + 1), updatedAt: sec(i + 1), sourceTrail: [anchor('s' + (i + 1), i + 1)],
  })))
  w.entries!.push(entry('s2'))
  w.sessions.set('s2', logOf('s2', [user(2, '周三发布', sec(2))]))
  const { entry: finding } = await w.decisions.upsert({ memoryIds: rows.map(r => r.id), workspaces: ['/proj/a', '/proj/a'], summary: '发布日期不同' }, NOW)
  return { rows, finding }
}

it.each(['trust', 'gatekeep', 'ordinary', 'uncertain', 'keep'])('成对核实按 %s 的分档写入、出卡或保留', async mode => {
  const { rows, finding } = await releaseDays()
  deps.focusTypes = () => mode === 'ordinary' ? [] : ['knowledge']
  deps.tier = () => mode === 'trust' ? 'trust' : 'gatekeep'
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, { action: 'keep', finding: 'f1', reason: '保留' })).toContain('not-read')
    expect(await submit(b, { ...pairEdit, evidence: ['e1'] })).toContain('not-read')
    await readOne(b, 'm2')
    const item = mode === 'keep' ? { action: 'keep', finding: 'f1', reason: '对象不同' } : { ...pairEdit, isUncertain: mode === 'uncertain' }
    expect(await submit(b, item)).toContain('已提交')
    await b.execute()
  })
  const report = (await ledgerEntry(w, id))!
  const card = await w.decisions.get(finding.id)
  if (mode === 'trust' || mode === 'ordinary') {
    expect(card).toBeUndefined()
    expect((await w.store.get(rows[0].id, W))?.content).toBe(pairEdit.draft.content)
    expect(!!report.dreamsResults![0].isImportant).toBe(mode === 'trust')
  } else {
    expect(await w.store.get(rows[0].id, W)).toEqual(rows[0])
    if (mode === 'gatekeep') expect(card?.dreamsHold?.proposal?.ops).toHaveLength(1)
    else expect(card?.dreamsReview?.outcome).toBe(mode === 'keep' ? 'not-same-dimension' : 'change-unclear')
    if (mode === 'uncertain') expect(report.investigation?.rejected).toContainEqual({ action: 'correct', memoryId: rows[0].id, reason: 'change-unclear' })
    if (mode === 'keep') expect(report.investigation?.kept).toEqual([{ findingId: finding.id, memoryIds: finding.memoryIds, reason: '对象不同' }])
  }
})

it.each(['gatekeep', 'trust', 'inferred'])('细化和补回在 %s 下按重要性分档，稿里保留理由', async mode => {
  const rows = await seed(w, ['mem_a', 'mem_b'].map(id => ({ id, type: 'decision', sourceTrail: [anchor('s1')] })))
  deps.focusTypes = () => ['decision']
  deps.tier = () => mode === 'gatekeep' ? mode : 'trust'
  const source = mode === 'inferred' ? mode : 'stated'
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, { ...refine, source }, { ...past, memory: 'm2', evidence: ['e2'], source })).toContain('已提交')
    await b.execute()
  })
  const row = (await ledgerEntry(w, id))!
  if (mode === 'trust') {
    expect(row.drillDown?.filled.map(x => x.kind)).toEqual(['recovered', 'refine'])
    expect(row.dreamsImportantIds).toEqual(row.drillDown?.filled.map(x => x.opId))
  } else {
    expect(row.drillDown?.proposals.map(x => [x.kind, x.reason])).toEqual([['recovered', cited.reason], ['refine', cited.reason]])
    expect(await activeOf(w)).toEqual(rows)
    expect(row.recoveredVersions ?? []).toHaveLength(0)
  }
})

const create = { ...cited, action: 'create', type: ENGLISH.type, name: ENGLISH.name, summary: ENGLISH.summary, content: ENGLISH.content, tags: [] }
const support = { ...cited, action: 'corroborate', memory: 'm1' }
const keep = { action: 'keep', memory: 'm1', reason: '仍然适用' }
const singleOnly = { ...single, finding: undefined }
const clockMark = async (ctx: DreamsStepContext) => {
  expect(await w.dreams.commitReviewMark(W, ctx.runId, 1, 's1', { seq: 1, time: sec(1) }, NOW)).toBe('written')
}

it.each(['新消息', '起点之前', '水位之前', '转述'])('新建和补证遇到%s按回看边界写入或出稿，调查不推水位', async mode => {
  if (mode === '起点之前') w.switchAt = sec(3)
  await enableReview(w)
  const [old] = await seed(w, [{ name: '每周总结', content: '每周整理开发日志。', sourceTrail: [anchor('s1', 2)] }])
  w.sessions.set('s1', logOf('s1', [user(0, '每周整理开发日志，用中文', sec(0)), user(1, SAY_ENGLISH, sec(1)), ...S1().events.slice(2, 4)]))
  const source = mode === '转述' ? 'inferred' : 'stated'
  const id = await run(async ctx => {
    if (mode === '水位之前') await clockMark(ctx)
    const b = await createInvestigation(ctx, deps)()
    expect(b.system).toContain('corroborate')
    await call(b, 'read_memory', { memory: 'm1' })
    await call(b, 'read_source', { memory: 'm1' })
    const hit = data(await call(b, 'search_memories', { query: '每周总结' }))[0]
    expect(hit.memory).toBe('m1')
    expect(data(await call(b, 'read_source', { memory: 'm1', query: '文' })).map((m: { text: string }) => m.text)).toEqual(['每周整理开发日志，用中文', SAY_ENGLISH])
    expect(await submit(b, { ...create, source, evidence: ['e3'] }, { ...support, source, evidence: ['e2'] })).toContain('已提交')
    await b.execute()
  })
  const row = (await ledgerEntry(w, id))!
  const current = await entryOf(w)
  expect(current?.mark).toEqual(mode === '水位之前' ? { seq: 1, time: sec(1), gen: 1 } : undefined)
  expect(current?.conclusions).toHaveLength(2)
  if (mode === '新消息') {
    expect(row.sessionReview?.items.map(i => i.action)).toEqual(['corroborated', 'created'])
    expect((await w.store.get(old.id, W))?.sourceTrail?.[0].change).toBe('corroborate')
    expect(await activeOf(w)).toHaveLength(2)
  } else {
    expect(row.sessionReview?.items.map(i => i.draft?.adopt.kind)).toEqual(['corroborate', 'create'])
    expect(await activeOf(w)).toEqual([old])
  }
})

it('调查新建之后回看补记处理同一句话，已有结论身份，不再新建', async () => {
  await enableReview(w)
  await seed(w, [{ sourceTrail: [anchor('s1')] }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, create)).toContain('已提交')
    await b.execute()
  })
  expect((await entryOf(w))?.mark).toBeUndefined()
  w.reviewReplies.push({ items: [ENGLISH] })
  expect((await dream(w)).kind).toBe('completed')
  expect(w.reviewPrompts).toHaveLength(1)
  expect((await entryOf(w))?.mark).toBeDefined()
  expect((await activeOf(w)).filter(r => r.content === create.content)).toHaveLength(1)
})

it('刚新建的记忆被手动删除，原话再来退回整份，不重新写回', async () => {
  await enableReview(w)
  await seed(w, [{ id: 'mem_a', sourceTrail: [anchor('s1')] }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, create)).toContain('已提交')
    await b.execute()
  })
  const created = (await activeOf(w)).find(r => r.content === create.content)!
  expect(await w.store.softDelete(created, { now: NOW })).toBe(true)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await call(b, 'search_memories', { query: '条目' })
    await readOne(b)
    expect(await submit(b, create, keep)).toContain('handled-before')
    expect(b.submitted()).toBe(false)
  })
  expect(await activeOf(w)).toHaveLength(1)
})

it.each(['create', 'corroborate'])('水位越过被忽略的 %s 后再提交，按依据认出已经忽略', async action => {
  await enableReview(w)
  await seed(w, [{ sourceTrail: [anchor('s1')] }])
  const item = action === 'create' ? create : support
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, { ...item, source: 'inferred' })).toContain('已提交')
    await b.execute()
    await clockMark(ctx)
  })
  const draft = (await ledgerEntry(w, id))!.sessionReview!.items[0]
  expect(await dismissReviewDraft(id, draft.id, draftDeps(w))).toBe('dismissed')
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await call(b, 'search_memories', { query: '条目' })
    await readOne(b)
    expect(await submit(b, item)).toContain('undone-before')
    expect(b.submitted()).toBe(false)
  })
})

it('单条纠错引用用户转述时只出稿，待定、忽略分别拦住同一句话的细化和单条纠错', async () => {
  const { a } = await databases(later)
  replies(correction)
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    expect(await submit(b, { ...single, evidence, source: 'inferred' })).toContain('已提交')
    await b.execute()
  })
  const item = (await ledgerEntry(w, id))!.sessionReview!.items[0]
  expect(item.draft?.update?.content).toBe(changes)
  expect(await w.store.get(a.id, W)).toEqual(a)
  for (const code of ['proposed-before', 'undone-before']) {
    await run(async ctx => {
      const { b, evidence } = await investigateDialogue(ctx, '生产库')
      await call(b, 'search_memories', { query: '生产库' })
      const memory = [...b.refs.m].find(([, r]) => r.memoryId === a.id)![0]
      await call(b, 'read_memory', { memory })
      for (const intent of [refine, singleOnly]) expect(await submit(b, { ...intent, memory, evidence })).toContain(code)
      expect(b.submitted()).toBe(false)
    })
    if (code === 'proposed-before') expect(await dismissReviewDraft(id, item.id, draftDeps(w))).toBe('dismissed')
  }
})

it('同一对被还原过，备好线索后记录的撤销也能在提交时认出', async () => {
  const { rows } = await releaseDays()
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    await w.dreams.noteUndoneMerges(W, [tierConclusion([rows[0], rows[1]])], NOW)
    expect(await submit(b, pairEdit)).toContain('undone-before')
    expect(b.submitted()).toBe(false)
  })
})

it('其他步骤用完名额后仍能改同一条，另一个目标整份退回', async () => {
  w.config.maxChangeRatio = 0.1
  const [a] = await seed(w, ['mem_a', 'mem_b'].map(id => ({ id, sourceTrail: [anchor('s1')] })))
  await run(async ctx => {
    await ctx.apply([{ id: 'first', kind: 'edit', change: 'refine', memoryId: a.id, scopeKey: '/proj/a', basis: [basisOf(a)],
      patch: { content: '已改过' }, expect: { content: a.content } }])
    expect(ctx.quotaLeft()).toBe(0)
    expect(ctx.changedIds).toEqual(new Set([a.id]))
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, refine, { ...refine, memory: 'm2', evidence: ['e2'] })).toContain('quota')
    expect((await w.store.get(a.id, W))?.content).toBe('已改过')
    expect(await submit(b, refine)).toContain('已提交')
    await b.execute()
    expect((await w.store.get(a.id, W))?.content).toBe('已改过\n补充说明')
  })
})

it.each([true, false])('建议只进报告，撤销过相同合并为 %s 时按结论去重', async undone => {
  const rows = await seed(w, ['mem_a', 'mem_b', 'mem_c', 'mem_d'].map(id => ({ id })))
  if (undone) await w.dreams.noteUndoneMerges(W, [mergeConclusion(rows.slice(0, 2))], NOW)
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    for (const memory of b.refs.m.keys()) await call(b, 'read_memory', { memory })
    expect(await submit(b, { action: 'suggest-merge', memories: ['m1', 'm2'], reason: '同一决定' },
      { action: 'suggest-promote', memory: 'm3', reason: '适用所有项目' }, { ...keep, memory: 'm4' })).toContain('已提交')
    await b.execute()
  })
  const report = (await ledgerEntry(w, id))!
  expect(report.dreamsSuggestions?.map(s => s.kind)).toEqual(undone ? ['promote'] : ['merge', 'promote'])
  expect(report.investigation?.kept).toEqual([{ memoryId: 'mem_d', reason: keep.reason }])
  expect(await activeOf(w)).toEqual(rows)
})

it.each([
  ['malformed', { ...refine, force: true }], ['unknown-ref', { ...refine, evidence: ['h1'] }],
  ['evidence-missing', { ...refine, evidence: [] }], ['not-read', { ...refine, memory: 'm2' }],
  ['duplicate-target', { ...keep, memory: 'm3' }], ['review-off', create],
  ['text-unusable', { ...refine, add: '' }], ['has-secret', { ...refine, add: secret }],
  ['locked', refine], ['held', refine], ['cross-session', { ...refine, evidence: ['e1', 'e2'] }],
  ['out-of-scope', { ...refine, memory: 'm4' }],
] as const)('提交退回 %s，同行的有效项也不执行', async (code, bad) => {
  const rows = await seed(w, ['mem_a', 'mem_b', 'mem_c'].map((id, i) => ({ id, locked: i === 0 && code === 'locked', sourceTrail: [anchor('s' + (i + 1))] })))
  await seed(w, [{ name: '全局资料' }], GLOBAL)
  w.entries!.push(entry('s2'))
  w.sessions.set('s2', S1('s2'))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    if (code === 'held') ctx.holdForNextRun(['mem_a'])
    await readOne(b)
    await call(b, 'read_source', { memory: 'm2' })
    await call(b, 'read_memory', { memory: 'm3' })
    await call(b, 'search_memories', { query: '全局资料' })
    await call(b, 'read_memory', { memory: 'm4' })
    expect(await submit(b, { ...refine, memory: 'm3' }, bad)).toContain(code)
    expect(b.submitted()).toBe(false)
    expect(ctx.entryId()).toBeUndefined()
    expect(await activeOf(w)).toEqual(rows)
  })
})

it('整对纠错引用搜来的话时提示换成带发现的单条纠错', async () => {
  await databases(later)
  await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, { ...pairEdit, evidence })).toMatch(/evidence-elsewhere.*单条纠错.*finding/)
    expect(b.submitted()).toBe(false)
  })
})

it('关系提问时让路，前一项的报告已落盘，纠错和后续项均记为未执行', async () => {
  const { a, entry } = await databases(later)
  await seed(w, [{ id: 'mem_extra', type: 'decision', sourceTrail: [anchor('s1')] }])
  let recorded = false
  w.llm.complete = async () => {
    const row = await ledgerEntry(w, 'run_1')
    recorded = row?.drillDown?.filled[0]?.memoryId === 'mem_extra'
    await yieldNow(w)
    return JSON.stringify({ relations: [correction] })
  }
  const result = await runDreams(W, { by: 'manual' }, { ...runDeps(w), plan: [{ name: 'investigate', needsChanges: false, async run(ctx) {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    await call(b, 'read_memory', { memory: 'm3' })
    expect(await submit(b, { ...single, evidence }, { ...past, memory: 'm3', evidence }, { ...keep, memory: 'm2' })).toContain('已提交')
    await b.execute()
  } }] })
  expect(recorded).toBe(true)
  expect(result.kind).toBe('yielded')
  expect(await w.store.get(a.id, W)).toEqual(a)
  expect(await w.decisions.get(entry.id)).toEqual(entry)
  const report = (await ledgerEntry(w, result.runId!))?.investigation
  expect(report?.kept).toEqual([{ memoryId: 'mem_db1', reason: keep.reason }])
  expect(report?.rejected.map(r => r.reason)).toEqual(['yielded'])
})

it('写完第一对后在下一项退出，已完成的报告和结案都在，重跑只给未处理的发现', async () => {
  const { rows, finding } = await releaseDays()
  const next = await pair(4)
  const [after] = await seed(w, [{ id: 'mem_after', sourceTrail: [anchor('s1')] }])
  const stop = new AbortController()
  let prior
  const result = await runDreams(W, { by: 'manual', signal: stop.signal }, { ...runDeps(w), plan: [{ name: 'investigate', needsChanges: false, async run(ctx) {
    const b = await createInvestigation(ctx, deps)()
    expect(b.refs.f.get('f2')?.id).toBe(finding.id)
    await readOne(b, 'm3')
    await readOne(b, 'm4')
    await readOne(b, 'm5')
    expect(await submit(b, { ...pairEdit, finding: 'f2', newer: 'm4' }, { ...refine, memory: 'm5', evidence: ['e3'] })).toContain('已提交')
    // 只有第二项是普通出处。在它复核归档状态时中断，第一项已经能从账本读到。
    deps.host = { ...w.host, async archivedSessionIds() {
      prior = await ledgerEntry(w, ctx.runId)
      stop.abort()
      return new Set<string>()
    } }
    await b.execute()
  } }] })
  if (w.runErrors.length) throw w.runErrors[0]
  expect(result.kind).toBe('lost')
  deps.host = w.host
  expect(await w.store.get(after.id, W)).toEqual(after)
  expect(prior).toMatchObject({ dreamsResults: [{ memoryIds: finding.memoryIds }], changes: [{ memoryId: rows[0].id }] })
  const before = await w.store.get(rows[0].id, W)
  expect(before?.content).toBe(pairEdit.draft.content)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    expect([...b.refs.f.values()].map(f => f.id)).toEqual([next.entry.id])
  })
  expect(await w.store.get(rows[0].id, W)).toEqual(before)
})

it('补回写好后在下一项中断，重跑再交同一段历史不写第二份', async () => {
  await seed(w, ['mem_a', 'mem_b'].map(id => ({ id, sourceTrail: [anchor('s1')] })))
  const stop = new AbortController()
  let count = 0
  const result = await runDreams(W, { by: 'manual', signal: stop.signal }, { ...runDeps(w), plan: [{ name: 'investigate', needsChanges: false, async run(ctx) {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, past, { ...refine, memory: 'm2', evidence: ['e2'] })).toContain('已提交')
    deps.host = { ...w.host, async archivedSessionIds() {
      if (++count === 2) stop.abort()
      return new Set<string>()
    } }
    await b.execute()
  } }] })
  deps.host = w.host
  expect(result.kind).toBe('lost')
  expect((await ledgerEntry(w, result.runId!))?.drillDown?.filled).toHaveLength(1)
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, past)).toContain('已提交')
    await b.execute()
  })
  const { versions } = await w.store.history.list(layerOf((await w.store.locate('mem_a', W))!), 'mem_a')
  expect(versions.map(v => v.record.content)).toEqual([past.past.content])
  const row = await ledgerEntry(w, id)
  expect(row?.investigation?.rejected).toMatchObject([{ action: 'refine', memoryId: 'mem_a', reason: 'handled-before' }])
  expect(row?.recoveredVersions ?? []).toEqual([])
})

it.each(['出稿', '直接补'])('同一句话给两条正文相同的记忆补证，%s时两条都有结果', async mode => {
  if (mode === '出稿') w.switchAt = sec(3)
  await enableReview(w)
  await seed(w, ['甲', '乙'].map((name, i) => ({ id: 'mem_' + i, name, content: '周五发布', sourceTrail: [anchor('s2')] })))
  await dialogue(1, '甲乙都在周五发布')
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '周五发布')
    for (const memory of ['m1', 'm2']) await call(b, 'read_memory', { memory })
    expect(await submit(b, { ...support, evidence }, { ...support, evidence, memory: 'm2' })).toContain('已提交')
    await b.execute()
  })
  const row = await ledgerEntry(w, id)
  expect(row?.investigation?.rejected).toEqual([])
  const items = row!.sessionReview!.items
  expect(items.map(i => i.target?.memoryId).sort()).toEqual(['mem_0', 'mem_1'])
  expect(items.map(i => i.action)).toEqual(mode === '出稿' ? ['handed', 'handed'] : ['corroborated', 'corroborated'])
  expect(new Set(items.map(i => i.id)).size).toBe(2)
})

it('矛盾里有一条正等用户看更新稿时，改走原来的处理矛盾也先不碰这一对', async () => {
  const { entry } = await databases('生产库改为可写', undefined, 20)
  replies(conflict(production, '生产库可写。'))
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    expect(await submit(b, { ...single, evidence })).toContain('已提交')
    await b.execute()
  })
  const draft = (await ledgerEntry(w, id))!.sessionReview!.items[0]!
  expect(draft.draftState).toBe('open')
  const resolve = () => run(async ctx => { await resolveFindingsStep(deps).run(ctx) })
  await resolve()
  expect(await w.dreams.resolveCursor(W)).toBeUndefined()
  expect(await dismissReviewDraft(id, draft.id, draftDeps(w))).toBe('dismissed')
  await resolve()
  expect((await w.dreams.resolveCursor(W))?.id).toBe(entry.id)
})

it('调查新建后让路，删除后重新调查也认得同一结论', async () => {
  await enableReview(w)
  await seed(w, [{ id: 'mem_a', sourceTrail: [anchor('s1')] }])
  const result = await runDreams(W, { by: 'manual' }, { ...runDeps(w), plan: [{ name: 'investigate', needsChanges: false, async run(ctx) {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, create)).toContain('已提交')
    await b.execute()
    await yieldNow(w)
    expect(ctx.shouldStop()).toBe(true)
  } }] })
  expect(result.kind).toBe('yielded')
  w.isBusy = false
  const created = (await activeOf(w)).find(r => r.content === create.content)!
  await w.store.softDelete(created, { now: NOW })
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, create)).toContain('handled-before')
  })
  expect(await activeOf(w)).toHaveLength(1)
})

it('只放宽测试环境时，关系提问要求保留其他环境的审批，写入保留例外之外的条件', async () => {
  const old = '自动部署要先经过审批。'
  const changed = '测试环境可直接自动部署，其他环境自动部署要先经过审批。'
  await seed(w, [{ id: 'mem_a', name: '部署', content: old, createdAt: sec(-1), updatedAt: sec(-1) }])
  await dialogue(1, '测试环境自动部署就行')
  replies(conflict(old, changed))
  await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '自动部署')
    await call(b, 'read_memory', { memory: 'm1' })
    expect(await submit(b, { ...singleOnly, content: '所有环境可以部署。', evidence })).toContain('已提交')
    await b.execute()
  })
  expect(w.relationSystems[0]).toContain('其余情况原来的说法照旧留在 newString')
  expect((await w.store.get('mem_a', W))?.content).toBe(changed)
})

it.each(['忽略', '采纳后撤销', '整串还原'])('细化%s后不重复提出同一份依据', async mode => {
  await seed(w, [{ id: 'mem_a', sourceTrail: [anchor('s1')] }])
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, { ...refine, source: mode === '整串还原' ? 'stated' : 'inferred' })).toContain('已提交')
    await b.execute()
  }, W, true)
  const op = id + ':investigate:1:1'
  if (mode === '忽略') expect(await dismissDrillProposal(id, op, draftDeps(w))).toBe('dismissed')
  else if (mode === '整串还原') expect((await packs.restore(W, id, w)).kind).toBe('done')
  else {
    const adopted = await adoptDrillProposal(id, op, draftDeps(w))
    expect(adopted.kind).toBe('adopted')
    if (adopted.kind === 'adopted') expect((await undo(w, id, adopted.receiptOp)).kind).toBe('undone')
  }
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await call(b, 'search_memories', { query: '条目' })
    await readOne(b)
    expect(await submit(b, refine)).toContain('undone-before')
  })
})

it('新建遇到近似记忆只出稿，回看补记没开时补证整份退回', async () => {
  await seed(w, [{ ...ENGLISH, sourceTrail: [anchor('s1')] }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, support)).toContain('review-off')
  })
  await enableReview(w)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await call(b, 'search_memories', { query: '英文' })
    await readOne(b)
    expect(await submit(b, create)).toContain('已提交')
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.sessionReview?.items).toMatchObject([{ action: 'handed', draft: { adopt: { kind: 'create' } } }])
  })
  expect(await activeOf(w)).toHaveLength(1)
})

it('第三次退回让原因先落日志，后续工具全拒并通知下一步停手，未改好的项只记一次', async () => {
  await seed(w, [{ sourceTrail: [anchor('s1')] }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    const submitTool = b.tools.find(t => t.name === 'dream_submit')!
    expectTypeOf<Parameters<typeof submitTool.execute>[1]>().not.toHaveProperty('cancel')
    const signal = new AbortController().signal
    for (let i = 1; i <= 3; i++) {
      const rejection = await submitTool.execute({ outcome: 'changes', note: '', items: [{ ...refine, evidence: ['e8'] }] },
        { signal, concludeTurn() { throw new Error('退回却封存了') } })
      expect(rejection).toContain('unknown-ref')
      expect(signal.aborted).toBe(false)
      expect(parseDreamSubmission(rejection)).toMatchObject({ status: 'rejected', errors: [{ code: 'unknown-ref', index: 0 }] })
      expect(b.shouldStop()).toBe(i === 3)
      for (const t of b.tools) expect(!!b.guard(t.name)).toBe(i === 3)
    }
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toMatchObject([{ action: 'refine', reason: 'unknown-ref' }])
  })
})

it('带发现的单条纠错整串还原后，重交同一句话退回，避免再改一次', async () => {
  await databases(later)
  replies(correction)
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    expect(await submit(b, { ...single, evidence })).toContain('已提交')
    await b.execute()
  }, W, true)
  expect((await packs.restore(W, id, w)).kind).toBe('done')
  await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    expect(await submit(b, { ...single, evidence })).toContain('undone-before')
    expect(b.submitted()).toBe(false)
  })
})

it.each(['存档', '会话删除', '不回看'])('提交后出处%s，执行时复核许可并略过这一项', async action => {
  const [r] = await seed(w, [{ sourceTrail: [anchor('s1')] }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, refine)).toContain('已提交')
    if (action === '存档') w.archived!.add('s1')
    else if (action === '会话删除') w.entries = []
    else await w.noReview.mark('s1', NOW)
    await b.execute()
    expect(await w.store.get(r.id, W)).toEqual(r)
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toHaveLength(1)
  })
})

it('按时间引用多条原话，前文只取遮盖后的末尾五百字，不混入助手或调查稿', async () => {
  const { a } = await databases(later)
  const before = '首句' + '文'.repeat(550) + secret + '要调整生产库吗'
  w.sessions.set('s1', logOf('s1', [assistant(0, before, sec(0)), user(1, later, sec(1)),
    assistant(2, '其他说明', sec(2)), user(3, '从周五开始。', sec(3))]))
  replies(correction)
  await run(async ctx => {
    const { b } = await investigateDialogue(ctx, '生产库')
    expect(await submit(b, { ...single, evidence: ['e4', 'e2'] })).toContain('已提交')
    await b.execute()
  })
  const claim = JSON.parse(w.relationPrompts[0].split('\n')[1])[0]
  expect(claim.summary).toHaveLength(500)
  expect(claim.summary).not.toContain('abcdef')
  expect(claim.summary).toMatch(/要调整生产库吗$/)
  expect(claim.content).toBe(later + '\n从周五开始。')
  expect(claim.saidAt).toBe(new Date(sec(3)).toISOString())
  expect((await w.store.get(a.id, W))?.sourceTrail?.[0]).toMatchObject({ at: sec(1), saidAt: sec(3), eventRange: [1, 3] })
})

it('两边都给同一份新正文且都要出稿，两份稿各有编号，能分别采纳', async () => {
  const { a, b: other } = await databases('生产库和测试库都改为只读')
  replies({ item: 1, relation: 'unsure' }, { item: 1, relation: 'unsure' })
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    const edit = { ...single, evidence, content: '数据库一律只读。' }
    expect(await submit(b, edit, { ...edit, memory: 'm2' })).toContain('已提交')
    await b.execute()
  })
  const drafts = (await ledgerEntry(w, id))!.sessionReview!.items
  expect(drafts.map(d => d.draft?.update?.memoryId)).toEqual([a.id, other.id])
  expect(new Set(drafts.map(d => d.id)).size).toBe(2)
  for (const d of drafts) expect((await adoptReviewDraft(id, d.id, draftDeps(w))).kind).toBe('adopted')
  expect((await activeOf(w)).map(r => r.content)).toEqual(['数据库一律只读。', '数据库一律只读。'])
})

it('整对纠错退回后改用同一发现的单条纠错，写成的项不再算未采用', async () => {
  await databases(later)
  replies(correction)
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, { ...pairEdit, evidence })).toContain('evidence-elsewhere')
    expect(await submit(b, { ...single, evidence })).toContain('已提交')
    await b.execute()
  })
  const row = (await ledgerEntry(w, id))!
  expect(row.dreamsResults).toHaveLength(1)
  expect(row.investigation?.rejected).toEqual([])
})

it('新建改好错误的依据编号再交，报告只有执行结果', async () => {
  await enableReview(w)
  await seed(w, [{ sourceTrail: [anchor('s1')] }])
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, { ...create, evidence: ['h1'] })).toContain('unknown-ref')
    expect(await submit(b, create)).toContain('已提交')
    await b.execute()
  })
  const row = (await ledgerEntry(w, id))!
  expect(row.sessionReview?.items[0]?.action).toBe('created')
  expect(row.investigation?.rejected).toEqual([])
})

it.each(['corroborate', 'correct'])('%s 读到疑似密钥后，待定稿和结论侧表都只记遮盖的内容', async action => {
  await enableReview(w)
  await seed(w, [{ name: '部署 ' + secret, summary: secret, content: secret, tags: [secret], sourceTrail: [anchor('s1')] }])
  replies({ item: 1, relation: 'unsure' })
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    const item = action === 'correct' ? singleOnly : support
    expect(await submit(b, { ...item, source: 'inferred' })).toContain('已提交')
    await b.execute()
  })
  const row = (await ledgerEntry(w, id))!
  expect(row.sessionReview?.items).toMatchObject([{ draftState: 'open' }])
  expect(JSON.stringify(row)).not.toContain('abcdef')
  expect(JSON.stringify(await entryOf(w))).not.toContain('abcdef')
})

it.each([true, false])('单条纠错的原话早于本条为 %s 时按时间决定是否改正文，补记关闭不登记结论', async older => {
  const at = sec(older ? 3 : -3)
  const [a] = await seed(w, [{ type: 'decision', content: production, createdAt: at, updatedAt: at, sourceTrail: [{ ...anchor('origin'), at }] }])
  deps.focusTypes = () => ['decision']
  await dialogue(1, later)
  replies(correction)
  const id = await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    await call(b, 'read_memory', { memory: 'm1' })
    expect(await submit(b, { ...singleOnly, evidence })).toContain('已提交')
    await b.execute()
  })
  expect(await entryOf(w)).toBeUndefined()
  const row = (await ledgerEntry(w, id))!
  if (older) {
    expect(await w.store.get(a.id, W)).toEqual(a)
    expect(row.sessionReview?.items).toMatchObject([{ action: 'skipped', reason: 'older-than-update' }])
  } else {
    expect((await w.store.get(a.id, W))?.content).toBe(changes)
    expect(row.changes).toMatchObject([{ id: id + ':investigate:1:1' }])
    expect(row.sessionReview?.items).toMatchObject([{ action: 'updated', isImportant: true, receiptOp: row.changes![0].op }])
    expect(row.dreamsImportantIds).toEqual([row.changes![0].id])
  }
})

const middle = later + '文'.repeat(45) + '以上只是假设，先别改，仍按只读。'
async function evidenceBatch(ctx: DreamsStepContext, events = [user(2, later, sec(2))], locked = false) {
  const [target] = await seed(w, [{ content: production, locked, createdAt: sec(0), updatedAt: sec(0), sourceTrail: [anchor('s1')] }])
  w.sessions.set('s1', logOf('s1', [user(1, '初始要求', sec(1)), ...events]))
  const b = await createInvestigation(ctx, deps)()
  await call(b, 'read_memory', { memory: 'm1' })
  return { b, target }
}

async function longSource(ctx: DreamsStepContext, size: number) {
  await seed(w, [
    { id: 'mem_a', content: production, createdAt: sec(0), updatedAt: sec(0), sourceTrail: [anchor('origin', 0)] },
    { id: 'mem_b', sourceTrail: [{ ...anchor('s1'), eventRange: [1, 3] }] },
  ])
  // 单测原话本身被截断时，后面只放助手消息，避免另一条保护也挡住写入。
  const tail = size === 5970 ? assistant(3, '收到', sec(3)) : user(3, '生产库从今天开始。', sec(3))
  w.sessions.set('s1', logOf('s1', [assistant(1, '文'.repeat(size), sec(1)), user(2, size === 5970 ? middle : later, sec(2)), tail]))
  const b = await createInvestigation(ctx, deps)()
  const target = [...b.refs.m].find(([, r]) => r.memoryId === 'mem_a')![0]
  const source = [...b.refs.m].find(([, r]) => r.memoryId === 'mem_b')![0]
  await call(b, 'read_memory', { memory: target })
  return { b, target, source }
}

it.each([refine, past, singleOnly, create, support])('截掉否定尾句的 $action 只出稿，明确提示可以按词再读', async item => {
  await enableReview(w)
  replies(correction)
  await run(async ctx => {
    const { b, target, source } = await longSource(ctx, 5970)
    const rows = data(await call(b, 'read_source', { memory: source }))
    expect(rows[1].text).toBe(middle.slice(0, 30))
    expect(await submit(b, { ...item, ...('memory' in item ? { memory: target } : {}), evidence: ['e2'] })).toContain('已提交')
    await b.execute()
    const row = (await ledgerEntry(w, ctx.runId))!
    if (item.action === 'refine') expect(row.drillDown?.proposals).toMatchObject([{ state: 'open' }])
    else expect(row.sessionReview?.items).toMatchObject([{ draftState: 'open' }])
    expect(row.changes ?? []).toEqual([])
    expect(row.recoveredVersions ?? []).toEqual([])
    expect(rows[1]).toMatchObject({ truncated: true, note: expect.stringMatching(/没读完.*query/) })
    expect(b.refs.e.get('e2')?.truncated).toBe(true)
  })
})

it.each(['截断', '记忆工具'])('成对纠错引用%s的结果时留给本人，旧内容不动', async mode => {
  const { rows, finding } = await releaseDays()
  w.sessions.set('s2', logOf('s2', mode === '截断' ? [user(2, '文'.repeat(6100) + '周三发布', sec(2))] : [
    { type: 'tool/call', seq: 1, data: { callId: 'lookup', name: 'memory_search', arguments: '{}' } },
    { type: 'tool/result', seq: 2, time: sec(2), data: { message: { toolCallId: 'lookup', content: [{ type: 'text', text: '周三发布' }] } } },
  ], { cwd: process.cwd() }))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await call(b, 'read_source', { memory: 'm2', query: '周三发布' })
    expect(b.refs.e.get('e2')?.kind).toBe(mode === '截断' ? 'user' : 'plugin')
    expect(await submit(b, pairEdit)).toContain('已提交')
    await b.execute()
    expect(await w.store.get(rows[0].id, W)).toEqual(rows[0])
    expect((await w.decisions.get(finding.id))?.dreamsReview).toBeDefined()
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toEqual([
      { action: 'correct', memoryId: rows[0].id, reason: 'evidence-not-qualified' },
    ])
    if (mode === '截断') expect(b.refs.e.get('e2')?.truncated).toBe(true)
  })
})

it('同一条原话读到残句和全文，按会话和序号去重并按日志顺序取全文', async () => {
  replies(correction)
  await run(async ctx => {
    const { b, target, source } = await longSource(ctx, 5995)
    await call(b, 'read_source', { memory: source })
    await call(b, 'read_source', { memory: source, query: '生产库' })
    expect(b.refs.e.get('e2')?.text).toBe(later.slice(0, 5))
    expect(await submit(b, { ...singleOnly, memory: target, evidence: ['e4', 'e2', 'e3'] })).toContain('已提交')
    await b.execute()
    expect(JSON.parse(w.relationPrompts[0].split('\n')[1])[0].content).toBe(later + '\n生产库从今天开始。')
    expect((await ledgerEntry(w, ctx.runId))?.sessionReview?.items).toMatchObject([{ action: 'updated', excerpts: [{ seq: 2 }, { seq: 3 }] }])
  })
})

it.each([create, refine])('全局记忆的出处能读，在本项目交 $action 时不能当依据', async item => {
  await enableReview(w)
  await seed(w, [{ name: '本项目' }])
  await seed(w, [{ name: '其他项目', sourceTrail: [anchor('s1')] }], GLOBAL)
  w.entries = [entry('s1', { cwd: OTHER })]
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await call(b, 'read_memory', { memory: 'm1' })
    await call(b, 'search_memories', { query: '其他项目' })
    await readOne(b, 'm2')
    expect(b.refs.e.get('e1')?.text).toBe(SAY_ENGLISH)
    expect(await submit(b, item)).toMatch(/out-of-scope.*出处/)
    expect(b.submitted()).toBe(false)
  })
})

it('提交参数写明用法和上限，系统提示解释每种缺口', async () => {
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const t = b.tools.find(t => t.name === 'dream_submit')!
    const schema = JSON.stringify(t.parameters)
    for (const word of ['移入最近删除', '接在原文后面', '二选一', '过去', '当时', '主体', '方面', 'YYYY-MM-DD', '2000', '120', '12', '用户本人', '助手', '要改什么、为什么', '编号']) {
      expect(schema).toContain(word)
    }
    for (const code of ['missing-reason', 'missing-basis', 'missing-alternatives', 'fact-gap', 'premise-changed']) expect(b.system).toContain(code)
  })
})

it('保留一对并细化旧的一边时，先记核实结论再写补充', async () => {
  const { rows, finding } = await releaseDays()
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, refine, { action: 'keep', finding: 'f1', reason: '说的是不同项目' })).toContain('已提交')
    await b.execute()
    expect((await w.decisions.get(finding.id))?.dreamsReview?.outcome).toBe('not-same-dimension')
    expect((await w.store.get(rows[0].id, W))?.content).toContain(refine.add)
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toEqual([])
  })
})

it.each(['忽略', '采纳'])('逐项记下的补充稿被%s，重复记报告和收尾都保留决定及回执', async mode => {
  await seed(w, [{ sourceTrail: [anchor('s1')] }])
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    expect(await submit(b, { ...refine, source: 'inferred' })).toContain('已提交')
    await b.execute()
    const old = (await ledgerEntry(w, ctx.runId))!.drillDown!
    const key = old.proposals[0].id!
    await w.store.writeSection(async () => {
      if (mode === '忽略') await w.decisions.dismissDrillProposal(ctx.runId, key)
      else await w.decisions.markDrillProposalAdopted(ctx.runId, key, 'receipt')
      await w.decisions.recordDrillReport(ctx.runId, old)
    })
  })
  expect((await ledgerEntry(w, id))?.drillDown?.proposals).toMatchObject([mode === '忽略' ? { state: 'dismissed' } : { state: 'adopted', receiptOp: 'receipt' }])
})

it.each(['关记录', '不回看', '删除', '清单读不出', '换项目'])('搜到的对话在执行前%s，跳过并写明具体原因', async mode => {
  await seed(w, [{ content: production }])
  await dialogue(1, later)
  await run(async ctx => {
    const { b, evidence } = await investigateDialogue(ctx, '生产库')
    await call(b, 'read_memory', { memory: 'm1' })
    expect(await submit(b, { ...refine, evidence })).toContain('已提交')
    if (mode === '关记录') deps.recordsEnabled = () => false
    if (mode === '不回看') await w.noReview.mark('s1', NOW)
    if (mode === '删除') w.entries = []
    if (mode === '清单读不出') w.entries = null
    if (mode === '换项目') w.entries = [entry('s1', { cwd: OTHER })]
    await b.execute()
    expect((await activeOf(w))[0].content).toBe(production)
    const reason = { 关记录: 'records-off', 不回看: 'no-review', 删除: 'session-gone', 清单读不出: 'sessions-unlisted', 换项目: 'out-of-scope' }[mode]
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toMatchObject([{ reason }])
  })
})

it.each(['保留', '成对纠错', '单条纠错'])('封存后另一边锁定，%s 记下目标和锁定原因', async mode => {
  const { rows } = await releaseDays()
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    const item = mode === '保留' ? { action: 'keep', finding: 'f1', reason: '仍然适用' } : mode === '成对纠错' ? { ...pairEdit, newer: 'm1' } : single
    expect(await submit(b, item)).toContain('已提交')
    await w.store.update(rows[1], r => ({ ...r, locked: true }))
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toMatchObject([{ memoryId: rows[mode === '成对纠错' ? 1 : 0].id, reason: 'locked' }])
  })
})

it('单条纠错没有带发现，锁定的目标只留更新稿', async () => {
  replies(correction)
  await run(async ctx => {
    const { b, target } = await evidenceBatch(ctx, undefined, true)
    await call(b, 'read_source', { memory: 'm1', query: '生产库' })
    expect(await submit(b, singleOnly)).toContain('已提交')
    await b.execute()
    expect(await w.store.get(target.id, W)).toEqual(target)
    expect((await ledgerEntry(w, ctx.runId))?.sessionReview?.items).toMatchObject([{ draftState: 'open', draft: { update: { memoryId: target.id } } }])
  })
})

it('同一句话支持两条不同的新建，两条都按本场开始前的记录判断', async () => {
  await enableReview(w)
  await run(async ctx => {
    const { b } = await evidenceBatch(ctx, [user(2, SAY_ENGLISH + '，打包用 pnpm', sec(2))])
    await call(b, 'read_source', { memory: 'm1', query: '打包' })
    expect(await submit(b, create, { ...create, name: '包管理', summary: '打包用 pnpm', content: '项目打包用 pnpm。' })).toContain('已提交')
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.sessionReview?.items.map(i => i.action)).toEqual(['created', 'created'])
  })
})

it.each([refine, past, singleOnly, support])('把助手的复述当 stated 交 $action，程序只出稿', async item => {
  await enableReview(w)
  replies(correction)
  await run(async ctx => {
    const { b, target } = await evidenceBatch(ctx, [assistant(2, '生产库改成可写', sec(2)), user(3, '生产库改成可写', sec(3))])
    await call(b, 'read_source', { memory: 'm1', query: '生产库' })
    expect(await submit(b, { ...item, evidence: ['e1', 'e2'] })).toContain('已提交')
    await b.execute()
    const row = (await ledgerEntry(w, ctx.runId))!
    expect(await w.store.get(target.id, W)).toEqual(target)
    expect(row.recoveredVersions ?? []).toEqual([])
    if (item.action === 'refine') expect(row.drillDown?.proposals).toMatchObject([{ state: 'open' }])
    else expect(row.sessionReview?.items).toMatchObject([{ draftState: 'open' }])
  })
})

it.each([create, support])('封存后关掉又开启回看补记，旧代次的 $action 不写', async item => {
  await enableReview(w)
  await run(async ctx => {
    const { b, target } = await evidenceBatch(ctx)
    await call(b, 'read_source', { memory: 'm1', query: '生产库' })
    expect(await submit(b, item)).toContain('已提交')
    await w.dreams.setSessionReview(W, false)
    await w.dreams.setSessionReview(W, true)
    await b.execute()
    expect(await activeOf(w)).toEqual([target])
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toEqual([{ action: item.action, reason: 'review-off',
      ...('memory' in item ? { memoryId: target.id } : {}) }])
  })
})

it.each([false, true])('不带发现的更新按原话时间落盘并登记结论，写入段前内容时间改变为 %s 时复核', async changed => {
  await enableReview(w)
  replies(correction)
  await run(async ctx => {
    const { b, target } = await evidenceBatch(ctx)
    await call(b, 'read_source', { memory: 'm1', query: '生产库' })
    expect(await submit(b, singleOnly)).toContain('已提交')
    let reads = 0
    w.onArchived = async () => {
      if (++reads === 2 && changed) await w.store.update(target, r => ({ ...r, ruledAt: [sec(4)] }))
    }
    await b.execute()
    const r = (await w.store.get(target.id, W))!
    const row = (await ledgerEntry(w, ctx.runId))!
    if (changed) {
      expect(r.ruledAt).toEqual([sec(4)])
      expect(r.content).toBe(production)
      expect(row.investigation?.rejected).toMatchObject([{ memoryId: target.id, reason: 'candidates-changed' }])
    } else {
      expect(r.lastChange?.asOf).toEqual({ from: sec(2), to: sec(2) })
      expect(row.changes).toMatchObject([{ id: ctx.runId + ':investigate:1:1' }])
      expect(await entryOf(w)).toMatchObject({ conclusions: [{ state: 'committed', memoryId: target.id, seqs: [2] }] })
    }
  })
})

it('第一条消息之前先记运行中，提交结果逐行可解析，报告只存遮盖后的结论和保留理由', async () => {
  await seed(w, [{ id: 'mem_a' }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await b.onStart('investigation')
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.sessions).toEqual([{ sessionId: 'investigation', state: 'running', at: NOW }])
    const send = (input: object) => b.tools.find(t => t.name === DREAM_SUBMIT_TOOL)!.execute(input,
      { signal: new AbortController().signal, concludeTurn() {} })
    const bad = await send({ outcome: 'changes', note: '', items: [keep, { ...refine, force: true }] })
    expect(bad.split('\n')).toHaveLength(1)
    expect(parseDreamSubmission(bad)).toEqual({ status: 'rejected', errors: [{ code: 'malformed', index: 1 }], message: expect.stringContaining('items[1].force') })
    const top = await send({ outcome: 'changes', items: [] })
    expect(parseDreamSubmission(top)).toMatchObject({ status: 'rejected', errors: [{ code: 'malformed' }] })
    const good = await send({ outcome: 'no-change', note: '核对 ' + secret, items: [{ ...keep, reason: '你确认了 ' + secret }] })
    expect(parseDreamSubmission(good)).toEqual({ status: 'submitted', message: '已提交，等待执行' })
    await b.execute()
    const report = (await ledgerEntry(w, ctx.runId))!.investigation!
    expect(report.sessions).toMatchObject([{ state: 'executed', note: '核对 [已隐藏]' }])
    expect(report.kept).toEqual([{ memoryId: 'mem_a', reason: '你确认了 [已隐藏]' }])
    expect(JSON.stringify(report)).not.toContain('abcdef')
  })
})

it('细化复述全文和摘要超长分别指出字段和改法', async () => {
  await run(async ctx => {
    const { b } = await evidenceBatch(ctx)
    await call(b, 'read_source', { memory: 'm1' })
    expect(await submit(b, { ...refine, add: production + '还有补充' })).toMatch(/text-unusable.*add.*原文/)
    expect(await submit(b, { ...refine, summary: '文'.repeat(121) })).toMatch(/text-unusable.*summary.*120/)
  })
})

it.each([refine, past])('写入前在宿主复核许可时目标已改，$action 跳过的原因也进入未采用', async item => {
  await run(async ctx => {
    const { b, target } = await evidenceBatch(ctx)
    await call(b, 'read_source', { memory: 'm1' })
    expect(await submit(b, item)).toContain('已提交')
    w.onArchived = async () => { await w.store.update(target, r => ({ ...r, content: '你刚修改的内容' })) }
    await b.execute()
    expect((await w.store.get(target.id, W))?.content).toBe('你刚修改的内容')
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toEqual([{ action: 'refine', memoryId: target.id, reason: 'basis-changed' }])
  })
})

it('成对纠错执行前原卡已移除，未采用记录指向较旧的一条', async () => {
  const { rows, finding } = await releaseDays()
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, pairEdit)).toContain('已提交')
    await w.decisions.remove(finding.id)
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toEqual([{ action: 'correct', memoryId: rows[0].id, reason: 'basis-changed' }])
  })
})

it.each(['本代已写', '旧代已写', '尚未写成'])('同一段话另有一条%s的结论，只有本代确实写成的影响新建', async mode => {
  await enableReview(w)
  await w.dreams.addReviewConclusions('/proj/a', 's1', [{
    key: 'k', seqs: [2], through: 2, text: '改用新的包管理器', state: mode === '尚未写成' ? 'staged' : 'committed',
    memoryId: 'mem_prior', gen: mode === '旧代已写' ? 0 : 1,
  }])
  await run(async ctx => {
    const { b } = await evidenceBatch(ctx, [user(2, SAY_ENGLISH, sec(2))])
    await call(b, 'read_source', { memory: 'm1', query: '英文' })
    expect(await submit(b, create)).toContain('已提交')
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.sessionReview?.items[0].action).toBe(mode === '本代已写' ? 'handed' : 'created')
  })
})

it('补回时历史版本读不全，未采用保留原始跳过原因', async () => {
  await run(async ctx => {
    const { b, target } = await evidenceBatch(ctx)
    await call(b, 'read_source', { memory: 'm1' })
    expect(await submit(b, past)).toContain('已提交')
    const loc = (await w.store.locate(target.id, W))!
    const dir = join(loc.dir, HISTORY_DIR, target.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'v-bad.md'), '读不出的历史版本')
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toEqual([{ memoryId: target.id, action: 'refine', reason: 'history-unreadable' }])
  })
})

it('重要记忆成对合为历史版本后，报告只记成功和重要组号', async () => {
  const { finding } = await releaseDays()
  deps.focusTypes = () => ['knowledge']
  const id = await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, { ...pairEdit, change: 'state-change', draft: undefined })).toContain('已提交')
    await b.execute()
  })
  const row = (await ledgerEntry(w, id))!
  expect(await w.decisions.get(finding.id)).toBeUndefined()
  expect(row.dreamsResults).toMatchObject([{ change: 'state-change', isImportant: true }])
  expect(row.investigation?.rejected).toEqual([])
  expect(row.dreamsImportantIds).toEqual([row.dreamsResults![0].group])
})

it.each(['漏掉撤回', '按词补读', '只漏助手', '撤回在出处外'])('出处在第三条用完额度，%s时按这次读到的用户原话决定能否直接改', async mode => {
  const [target] = await seed(w, [{ content: production, createdAt: sec(0), updatedAt: sec(0),
    sourceTrail: [{ ...anchor('s1'), eventRange: [1, mode === '撤回在出处外' ? 3 : 4] }] }])
  w.sessions.set('s1', logOf('s1', [
    assistant(1, '文'.repeat(5500), sec(1)), user(2, '生产库现在允许写入', sec(2)), assistant(3, '文'.repeat(1500), sec(3)),
    mode === '只漏助手' ? assistant(4, '收到', sec(4)) : user(4, mode === '按词补读' ? '生产库由管理员复核。' : '算了，仍按只读', sec(4)),
  ]))
  replies(correction)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await call(b, 'read_memory', { memory: 'm1' })
    const raw = await call(b, 'read_source', { memory: 'm1' })
    expect(data(raw)).toHaveLength(3)
    const evidence = ['e2']
    if (mode === '按词补读') {
      const next = await call(b, 'read_source', { memory: 'm1', query: '生产库' })
      expect(data(next)).toMatchObject([{ evidence: 'e4', text: '生产库现在允许写入' }, { evidence: 'e5', text: '生产库由管理员复核。' }])
      evidence.push('e4', 'e5')
    }
    expect(await submit(b, { ...singleOnly, evidence })).toContain('已提交')
    await b.execute()
    const draft = mode === '漏掉撤回'
    expect((await w.store.get(target.id, W))?.content).toBe(draft ? production : changes)
    expect((await ledgerEntry(w, ctx.runId))?.sessionReview?.items).toMatchObject([draft ? { draftState: 'open' } : { action: 'updated' }])
    if (mode === '撤回在出处外') expect(raw).not.toContain('还有消息')
    else expect(raw).toMatch(/后面还有消息.*query/)
    const missingUser = draft || mode === '按词补读'
    expect(raw.includes('后面还有用户原话没读到')).toBe(missingUser)
    expect(!!b.refs.e.get('e2')?.truncated).toBe(missingUser)
  })
})

it.each(['出处里', '出处后面'])('按词只命中前一句，%s还有没读到的用户原话时只出稿', async where => {
  const [target] = await seed(w, [{ content: production, createdAt: sec(0), updatedAt: sec(0),
    sourceTrail: [{ ...anchor('s1'), eventRange: where === '出处里' ? [1, 4] : [1, 1] }] }])
  w.sessions.set('s1', logOf('s1', [
    assistant(1, '请说', sec(1)), user(2, '生产库现在允许写入', sec(2)), assistant(3, '收到', sec(3)), user(4, '算了，仍按只读', sec(4)),
  ]))
  replies(correction)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await call(b, 'read_memory', { memory: 'm1' })
    const raw = await call(b, 'read_source', { memory: 'm1', query: '生产库' })
    expect(data(raw)).toHaveLength(1)
    expect(raw).toContain('后面还有用户原话没读到')
    expect(await submit(b, { ...singleOnly, evidence: ['e1'] })).toContain('已提交')
    await b.execute()
    expect((await w.store.get(target.id, W))?.content).toBe(production)
    expect((await ledgerEntry(w, ctx.runId))?.sessionReview?.items).toMatchObject([{ draftState: 'open' }])
  })
})

it('缺口的出处这次暂时读不出，下次运行仍算没处理', async () => {
  const [target] = await seed(w, [{ type: 'decision', sourceTrail: [anchor('s1')] }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    w.sessions.set('s1', null)
    expect(await call(b, 'read_source', { memory: 'm1' })).toContain('log-unreadable')
  })
  await run(async ctx => { expect(ctx.isChanged(target.id)).toBe(true) })
})

it('后一条用户消息只读到开头，撤回写在没读到的末尾，引用前一条也只出稿', async () => {
  const [target] = await seed(w, [{ content: production, createdAt: sec(0), updatedAt: sec(0), sourceTrail: [{ ...anchor('s1'), eventRange: [1, 3] }] }])
  w.sessions.set('s1', logOf('s1', [assistant(1, '要放开写入吗', sec(1)), user(2, '生产库现在允许写入', sec(2)), user(3, '文'.repeat(6000) + '。算了，仍按只读', sec(3))]))
  replies(correction)
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await call(b, 'read_memory', { memory: 'm1' })
    expect(data(await call(b, 'read_source', { memory: 'm1' }))).toMatchObject([{ evidence: 'e1' }, { evidence: 'e2', text: '生产库现在允许写入' }, { evidence: 'e3', truncated: true }])
    expect(await submit(b, { ...singleOnly, evidence: ['e2'] })).toContain('已提交')
    await b.execute()
    expect((await w.store.get(target.id, W))?.content).toBe(production)
    expect((await ledgerEntry(w, ctx.runId))?.sessionReview?.items).toMatchObject([{ draftState: 'open' }])
  })
})

it.each(['条数', '字数', '命中数'])('出处先按%s裁掉整条消息，提示方向，只有漏了后面的用户原话才限制写入', async mode => {
  // 日志没记来源时，正文仍按用户消息展示，省略时也应同样计算。
  const withdrawal = { type: 'user/message', seq: 3, time: sec(3), data: { content: [{ type: 'text', text: '等一下' }] } }
  const events = mode === '字数' ? [user(1, later, sec(1)), assistant(2, '文'.repeat(24000), sec(2)), withdrawal]
    : Array.from({ length: mode === '条数' ? 41 : 9 }, (_, i) => user(i + 1, '生产库要求' + i, sec(i + 1)))
  await seed(w, [{ sourceTrail: [{ ...anchor('s1'), eventRange: [1, events.length] }] }])
  w.sessions.set('s1', logOf('s1', events))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const byWord = mode === '命中数'
    const raw = await call(b, 'read_source', { memory: 'm1', query: byWord ? '生产库' : undefined })
    expect(data(raw)).toHaveLength(byWord ? 8 : mode === '字数' ? 1 : 40)
    expect(raw).toMatch(byWord ? /前面还有消息.*query/ : /后面还有消息.*query/)
    expect(!!b.refs.e.get('e1')?.truncated).toBe(!byWord)
  })
})

it('对话命中在六千字以后，读到命中的词并提示前后都有消息没给出', async () => {
  const text = '文'.repeat(6100) + ' pnpm'
  await dialogue(1, text)
  w.sessions.set('s1', logOf('s1', [assistant(0, '怎么装', sec(0)), user(1, text, sec(1)), user(2, '改用别的', sec(2))]))
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    const hit = data(await call(b, 'search_dialogue', { query: 'pnpm' }))[0].hit
    const raw = await call(b, 'read_dialogue', { hit })
    expect(data(raw)).toMatchObject([{ text: expect.stringContaining('pnpm'), truncated: true }])
    expect(raw).toMatch(/前后还有消息.*query/)
  })
})

it('成对纠错封存后名额用完，报告记下旧记忆和名额不足', async () => {
  w.config.maxChangeRatio = 0.1
  const { rows } = await releaseDays()
  const [other] = await seed(w, [{ id: 'mem_extra' }])
  await run(async ctx => {
    const b = await createInvestigation(ctx, deps)()
    await readOne(b)
    await readOne(b, 'm2')
    expect(await submit(b, pairEdit)).toContain('已提交')
    await ctx.apply([{ id: 'other', kind: 'edit', change: 'refine', memoryId: other.id, scopeKey: '/proj/a', basis: [basisOf(other)],
      patch: { content: '其他步骤已改' }, expect: { content: other.content } }])
    expect(ctx.quotaLeft()).toBe(0)
    await b.execute()
    expect((await ledgerEntry(w, ctx.runId))?.investigation?.rejected).toEqual([{ action: 'correct', memoryId: rows[0].id, reason: 'quota' }])
    expect(await w.store.get(rows[0].id, W)).toEqual(rows[0])
  })
})

it('运行上下文再包一层，细化写入后仍能记到原来的下钻报告', async () => {
  const [target] = await seed(w, [{ sourceTrail: [anchor('s1')] }])
  await run(async ctx => {
    const b = await createInvestigation(Object.create(ctx), deps)()
    await readOne(b)
    expect(await submit(b, refine)).toContain('已提交')
    await b.execute()
    expect((await w.store.get(target.id, W))?.content).toBe(target.content + '\n补充说明')
    expect((await ledgerEntry(w, ctx.runId))?.drillDown?.filled).toMatchObject([{ memoryId: target.id }])
  })
})
