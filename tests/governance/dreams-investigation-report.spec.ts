import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { basisOf } from '../../src/governance/changeset.ts'
import { investigationChainUsage } from '../../src/governance/investigation.ts'
import { pendingDecisionSchema } from '../../src/governance/schema.ts'
import { readDreamsReport } from '../../src/gui/dreams-report.ts'
import { dreamsReportSchema } from '../../src/gui/contract.ts'
import { STATE_DIR, PENDING_DIR } from '../../src/storage/paths.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { env, ok, root, NOW } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

const OLD_TAG = 'v0.2.3'
/** 本地克隆有这个 tag 才从它取旧版源码；CI 的浅克隆没有。只有 tag 不存在（退出码 1）算没有，其余 git 出错照常抛。 */
function hasTag(tag: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`])
    return true
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false
    throw error
  }
}

const scope = { kind: 'global' } as const
const setup = () => env({ withDreams: true, dreamSnapshots: {} })
type World = ReturnType<typeof setup>
const start = (e: World, id: string) => e.decisions.addDreamsRun(id, { summary: '梦境', workspace: 'global' }, NOW)
const session = { sessionId: 's1', state: 'executed', steps: 4, usageTokens: 123, note: '结论不变', at: NOW }
const investigation = {
  chainId: 'run_1', sessions: [session], kept: [{ memoryId: 'mem_a', reason: '原意不变' }],
  rejected: [{ action: 'refine', memoryId: 'mem_b', reason: 'not-read' }],
}
const suggestion = { kind: 'merge', memoryIds: ['mem_c', 'mem_d'], cause: 'lost-content', missing: ['只读'], reason: '合并会漏掉条件' }
const proposal = { id: 'draft', memoryId: 'mem_a', gap: 'investigate', kind: 'refine', content: '稿件正文', state: 'open', excerpts: [] }
const drill = { drills: 1, archivedSessionsRead: 0, filled: [], unreadable: [], proposals: [proposal] }
const pathOf = (id: string) => join(root, STATE_DIR, PENDING_DIR, id + '.json')
const get = (e: World, id: string) => e.decisions.getIncludingSettled(id)

async function report(e: World) {
  const result = ok(await e.run({ cmd: 'dreams-report', scope })).dreamsReport!
  if (result.status !== 'ready') throw new Error('报告读不到')
  expect(result.isComplete).toBe(true)
  return result.runs
}

async function edit(e: World, id: string) {
  const r = (await e.store.get('mem_a', scope))!
  const change = { id: 'edit-a', kind: 'edit' as const, memoryId: r.id, scopeKey: 'global',
    basis: [basisOf(r)], patch: { summary: '已改摘要' }, expect: { summary: r.summary } }
  const result = await applyChangeset([change], { entryId: id, by: 'dreams', at: NOW, isSecretChecked: false },
    { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: { info() {}, warn() {}, error() {} } })
  expect(result.outcomes[0].kind).toBe('applied')
}

describe('梦境批次的调查和建议', () => {
  it.skipIf(!hasTag(OLD_TAG))('旧版忽略一份稿再写回，只丢该条目的三个新字段，回执仍能还原', async () => {
    const e = setup()
    await e.store.create(record({ id: 'mem_a', summary: '原摘要' }))
    await e.store.maintain(scope)
    const snaps = e.dreamSnapshots!
    const chain = await e.store.writeSection(() => snaps.begin(scope, 'run_1', 'run_1'))
    await snaps.take(scope, chain!)
    for (const id of ['run_1', 'run_2']) {
      await start(e, id)
      if (id === 'run_1') await edit(e, id)
      await e.decisions.recordDrillReport(id, drill)
      await e.decisions.recordInvestigation(id, investigation)
      await e.decisions.appendDreamsSuggestion(id, suggestion)
      await e.decisions.appendDreamsImportantIds(id, ['edit-a', 'draft'])
      await e.decisions.finishChangeRun(id, { writes: [] })
    }
    const before = (await get(e, 'run_1'))!
    expect(before).toMatchObject({ investigation, dreamsSuggestions: [suggestion], dreamsImportantIds: ['edit-a', 'draft'] })
    expect(before.changes).toHaveLength(1)
    const untouched = await readFile(pathOf('run_2'), 'utf8')
    const dir = await mkdtemp(join(tmpdir(), 'pm-old-ledger-'))
    try {
      const tar = join(dir, 'src.tar')
      execFileSync('git', ['archive', '--format=tar', '-o', tar, OLD_TAG, 'src'])
      execFileSync('tar', ['-xf', tar, '-C', dir])
      await symlink(resolve('node_modules'), join(dir, 'node_modules'))
      const old = await import(join(dir, 'src/governance/schema.ts'))
      const { SidecarStore } = await import(join(dir, 'src/storage/sidecar.ts'))
      const { PendingDecisionsStore } = await import(join(dir, 'src/governance/decisions.ts'))
      const sidecar = new SidecarStore({ root, schemas: { ...sidecarSchemas, pending: old.pendingDecisionSchema } })
      const ledger = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
      expect((await ledger.listSettledChecked()).entries).toHaveLength(2)
      expect(await ledger.dismissDrillProposal('run_1', 'draft')).toBe('dismissed')
    } finally { await rm(dir, { recursive: true, force: true }) }

    const { investigation: _investigation, dreamsSuggestions: _suggestions, dreamsImportantIds: _ids, ...kept } = before
    expect(await get(e, 'run_1')).toStrictEqual({ ...kept, drillDown: { ...drill, proposals: [{ ...proposal, state: 'dismissed' }] } })
    expect(await readFile(pathOf('run_2'), 'utf8')).toEqual(untouched)
    expect(await get(e, 'run_2')).toMatchObject({ investigation, dreamsSuggestions: [suggestion], dreamsImportantIds: ['edit-a', 'draft'] })
    expect((await report(e)).find(run => run.entryId === 'run_1')).not.toHaveProperty('investigation')
    expect((await e.store.get('mem_a', scope))!.summary).toBe('已改摘要')
    expect(ok(await e.run({ cmd: 'restore-dreams-run', scope, chain: chain! })).dreamsRestore!.restored).toBe(1)
    expect((await e.store.get('mem_a', scope))!.summary).toBe('原摘要')
  })

  it.each(['调查', '建议'])('只有%s时两种收尾都保留条目，报告能读到', async kind => {
    const e = setup()
    await start(e, 'run_1')
    const more = { kind: 'promote', cause: 'agent', memoryIds: ['mem_a'] }
    if (kind === '调查') await e.decisions.recordInvestigation('run_1', investigation)
    else {
      await e.decisions.appendDreamsSuggestion('run_1', suggestion)
      await e.decisions.appendDreamsSuggestion('run_1', more)
    }
    await e.decisions.removeEmptyRun('run_1')
    expect(await get(e, 'run_1')).toBeDefined()
    const dreamsEnd = { state: 'finished', at: NOW + 1 }
    expect(await e.decisions.finishChangeRun('run_1', { writes: [], dreamsEnd })).toMatchObject({ dreamsEnd, receipts: [] })
    const runs = await report(e)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject(kind === '调查' ? { investigation } : { suggestions: [suggestion, more] })
    if (kind === '建议') expect(runs[0]).not.toHaveProperty('investigation')
    await e.decisions.removeEmptyRun('run_1')
    expect(await get(e, 'run_1')).toBeDefined()
  })

  it('只有重要标记不能留下空批次', async () => {
    const e = setup()
    await start(e, 'run_1')
    await e.decisions.appendDreamsImportantIds('run_1', ['a'])
    expect(await e.decisions.finishChangeRun('run_1', { writes: [] })).toBeUndefined()
    expect(await get(e, 'run_1')).toBeUndefined()
  })

  it.each([
    ['investigation', { ...investigation, sessions: [{ ...session, usageTokens: '错' }] }],
    ['dreamsSuggestions', [{ ...suggestion, cause: 1 }]],
    ['dreamsImportantIds', [2]],
  ] as const)('%s 写坏只丢这一项，账本仍然读全', async (field, bad) => {
    const e = setup()
    await start(e, 'run_1')
    const good = { ...await get(e, 'run_1'), investigation, dreamsSuggestions: [suggestion], dreamsImportantIds: ['a'], drillDown: drill }
    await writeFile(pathOf('run_1'), JSON.stringify({ ...good, [field]: bad }))
    const listing = await e.decisions.listSettledChecked()
    expect(listing.isComplete).toBe(true)
    expect(listing.entries).toEqual([{ ...good, [field]: undefined }])
  })

  it('整串跨三条已收尾记录，取消按实计，中断按上限计，别的串不计，没有串号无法计算', async () => {
    const e = setup()
    for (const [i, usageTokens] of [123, 456, undefined, 789].entries()) {
      const id = 'run_' + i
      await start(e, id)
      await e.decisions.recordInvestigation(id, { ...investigation, chainId: i === 3 ? 'other' : 'chain',
        sessions: [
          { ...session, sessionId: 's' + i, state: ['executed', 'stopped', 'running', 'executed'][i], usageTokens },
          ...(i === 0 ? [{ ...session, sessionId: 'second', usageTokens: 321 }] : []),
        ] })
      await e.decisions.finishChangeRun(id, { writes: [] })
    }
    expect(await e.decisions.investigationUsage('chain', investigationChainUsage)).toBe(400_900)
    expect(await e.decisions.investigationUsage('other', investigationChainUsage)).toBe(789)
    expect(await e.decisions.investigationUsage('new', investigationChainUsage)).toBe(0)
    expect(await e.decisions.investigationUsage(undefined, investigationChainUsage)).toBeUndefined()
  })

  it('有条目读不出时不把其他场的用量当整串用量', async () => {
    const e = setup()
    await start(e, 'run_1')
    await e.decisions.recordInvestigation('run_1', investigation)
    await writeFile(pathOf('run_2'), '{')
    await expect(e.decisions.investigationUsage('run_1', investigationChainUsage)).rejects.toThrow('账本读不全')
  })

  it('报告带两场的状态和名称，未知状态不当成会话已删，回退时允许没有会话', async () => {
    const e = setup()
    for (const id of ['mem_a', 'mem_b', 'mem_c', 'mem_d']) await e.store.create(record({ id, name: id + '名称' }))
    await start(e, 'run_1')
    await e.decisions.recordInvestigation('run_1', investigation)
    const other = { ...session, sessionId: 's2', state: 'stopped', reason: 'yielded', usageTokens: 50 }
    const both = { ...investigation, sessions: [session, other] }
    await e.decisions.recordInvestigation('run_1', both)
    await e.decisions.appendDreamsSuggestion('run_1', suggestion)
    const r = dreamsReportSchema.parse(await readDreamsReport(scope, { ...e,
      investigationSessionStatus: async id => id === 's1' ? { isArchived: true } : { isGone: true },
    }))
    if (r.status !== 'ready') throw new Error('报告读不到')
    expect(r.runs[0].investigation).toEqual({ ...both, sessions: [{ ...session, isArchived: true }, { ...other, isGone: true }] })
    expect(r.runs[0].names).toEqual({ mem_a: 'mem_a名称', mem_b: 'mem_b名称', mem_c: 'mem_c名称', mem_d: 'mem_d名称' })
    expect((await report(e))[0].investigation).toEqual(both)
    const fallback = { ...investigation, sessions: [], fallback: 'unsupported' }
    await e.decisions.recordInvestigation('run_1', fallback)
    expect((await report(e))[0].investigation).toEqual(fallback)
  })

  it('报告命令按会话编号取当前状态，宿主查不到时保留原记录', async () => {
    const e = env({ withDreams: true, investigationSessionStatus: async id => id === 's1' ? { isArchived: true } : id === 's2' ? { isGone: true } : {} })
    await start(e, 'run_1')
    const sessions = ['s1', 's2', 's3'].map(sessionId => ({ ...session, sessionId }))
    await e.decisions.recordInvestigation('run_1', { ...investigation, sessions })
    expect((await report(e))[0].investigation?.sessions).toEqual([
      { ...sessions[0], isArchived: true }, { ...sessions[1], isGone: true }, sessions[2],
    ])
  })

  it('运行停下后，没收尾的会话按中途停下给出；还在跑的照旧', async () => {
    const e = setup()
    await start(e, 'run_1')
    const sessions = ['executed', 'submitted', 'running', 'stopped'].map(state => ({ ...session, sessionId: state, state, ...(state === 'stopped' ? { reason: 'limit' } : {}) }))
    await e.decisions.recordInvestigation('run_1', { ...investigation, sessions })
    const states = async () => (await report(e)).flatMap(r => [r.state, ...r.investigation!.sessions.map(s => [s.state, s.reason])])
    expect(await states()).toEqual(['finished', ['executed', undefined], ['stopped', 'submitted'], ['stopped', undefined], ['stopped', 'limit']])
    await e.dreams!.begin(scope, 'run_1', NOW)
    const held = await e.checkups.claim([scope])
    expect(await states()).toEqual(['running', ['executed', undefined], ['submitted', undefined], ['running', undefined], ['stopped', 'limit']])
    if ('claims' in held) for (const c of held.claims) await c.release()
  })

  it('按后来的话改掉的矛盾带着标记进报告，没标的不带', async () => {
    const e = setup()
    await start(e, 'run_1')
    const result = { fromKind: 'conflict' as const, change: 'correct' as const, newer: 'mem_b', older: 'mem_a', reason: '用户改了主意', excerpts: [], at: NOW }
    await e.decisions.appendDreamsResult('run_1', { ...result, group: 'later', isLaterSaid: true })
    await e.decisions.appendDreamsResult('run_1', { ...result, group: 'plain' })
    expect((await report(e))[0].results.map(r => [r.group, r.isLaterSaid])).toEqual([['later', true], ['plain', undefined]])
  })

  it('看过不用改的一对矛盾：两条记忆的 id 和名称都进报告', async () => {
    const e = setup()
    for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id + '名称' }))
    await start(e, 'run_1')
    const kept = [{ findingId: 'f1', memoryIds: ['mem_a', 'mem_b'], reason: '说的是不同环境' }]
    await e.decisions.recordInvestigation('run_1', { ...investigation, kept, rejected: [] })
    const [run] = await report(e)
    expect(run.investigation!.kept).toEqual(kept)
    expect(run.names).toEqual({ mem_a: 'mem_a名称', mem_b: 'mem_b名称' })
  })

  it('改动由回看条目或矛盾结果展示时，把回执上的重要标记传给对应行', async () => {
    const e = setup()
    await start(e, 'run_1')
    for (const id of ['update', 'resolve']) {
      await e.decisions.appendChange('run_1', {
        id, op: 'write-' + id, memoryId: 'mem_' + id, kind: 'edit', fields: ['name'], after: { name: '新名' }, status: 'active',
        scopeKey: 'global', isContent: false, trail: 't', confirmedAt: NOW, ...(id === 'resolve' ? { group: 'pair' } : {}),
      })
    }
    await e.decisions.appendReviewReport('run_1', { sessions: [], items: [
      { id: 'conclusion', sessionId: 's', kind: 'stated', action: 'updated', receiptOp: 'write-update', excerpts: [] },
    ] })
    await e.decisions.appendDreamsResult('run_1', {
      group: 'pair', fromKind: 'conflict', change: 'correct', newer: 'mem_b', older: 'mem_resolve', reason: '旧说法已变', excerpts: [], at: NOW,
    })
    await e.decisions.appendDreamsImportantIds('run_1', ['update', 'resolve'])
    const [run] = await report(e)
    expect(run.review!.items[0].isImportant).toBe(true)
    expect(run.results[0].isImportant).toBe(true)
  })

  it('只标组内第二张回执时整组仍排在前面，组内次序不变', async () => {
    const e = setup()
    await start(e, 'run_1')
    for (const id of ['plain', 'first', 'second']) {
      await e.decisions.appendChange('run_1', {
        id, op: 'op-' + id, memoryId: 'mem_' + id, kind: 'edit', fields: ['name'], after: { name: '新名' }, status: 'active',
        scopeKey: 'global', isContent: false, trail: 't', confirmedAt: NOW, ...(id === 'plain' ? {} : { group: 'merge' }),
      })
    }
    await e.decisions.appendDreamsImportantIds('run_1', ['second'])
    const [run] = await report(e)
    expect(run.changes.map(c => [c.ops, c.isImportant])).toEqual([[['op-first', 'op-second'], true], [['op-plain'], undefined]])
  })

  it('回执、组、补回和稿各自在小节内重要的在前，同档保序，稿的内容和编号仍对应', async () => {
    const e = setup()
    await start(e, 'run_1')
    const changes = ['normal', 'merge-a', 'merge-b', 'edit', 'normal-2'].map(id => ({
      id, op: 'op-' + id, memoryId: 'mem_' + id, kind: 'edit', fields: ['name'], after: { name: '新名' }, status: 'active',
      scopeKey: 'global', isContent: false, trail: 't', confirmedAt: NOW, ...(id.startsWith('merge') ? { group: 'group' } : {}),
    }))
    const filled = ['normal', 'edit', 'recovered'].map(opId => ({ memoryId: 'mem_' + opId, opId, kind: opId === 'recovered' ? 'recovered' : 'refine', gap: 'investigate', excerpts: [] }))
    const proposals = [proposal, { ...proposal, id: 'draft2', content: '第二稿' }, { ...proposal, id: 'adopted', state: 'adopted', receiptOp: 'op-edit' }]
    const items = ['plain', 'review', 'marked'].map(id => ({ id, kind: 'stated', action: 'skipped', sessionId: 's', excerpts: [], ...(id === 'marked' ? { isImportant: true } : {}) }))
    const dreamsResults = ['first', 'second'].map(group => ({ group, fromKind: 'conflict', change: 'correct', newer: 'a', older: 'b', reason: '不同', excerpts: [], at: NOW }))
    await e.sidecar.pending.put('run_1', pendingDecisionSchema.parse({ ...await get(e, 'run_1'), changes, dreamsResults,
      drillDown: { ...drill, filled, proposals }, sessionReview: { sessions: [], items },
      recoveredVersions: [{ op: 'recovered', memoryId: 'mem_recovered', scopeKey: 'global', versionId: 'v1', at: NOW }] }))
    await e.decisions.appendDreamsImportantIds('run_1', ['group', 'edit', 'recovered'])
    await e.decisions.appendDreamsImportantIds('run_1', ['draft2', 'review', 'second'])
    const [run] = await report(e)
    expect(run.changes.map(x => [x.op, x.isImportant])).toEqual([['op-merge-a', true], ['op-edit', true], ['op-normal', undefined], ['op-normal-2', undefined]])
    expect(run.changes[0].ops).toEqual(['op-merge-a', 'op-merge-b'])
    expect(run.drill!.filled.map(x => [x.opId, x.isImportant])).toEqual([['edit', true], ['recovered', true], ['normal', undefined]])
    expect(run.drill!.proposals.map(x => [x.id, x.content, x.isImportant])).toEqual([['draft2', '第二稿', true], ['adopted', '稿件正文', true], ['draft', '稿件正文', undefined]])
    expect(run.review!.items.map(x => [x.id, x.isImportant])).toEqual([['review', true], ['marked', true], ['plain', undefined]])
    expect(run.results.map(x => [x.group, x.isImportant])).toEqual([['second', true], ['first', undefined]])
    expect((await get(e, 'run_1'))!.changes!.map(c => c.id)).toEqual(changes.map(c => c.id))
  })
})
