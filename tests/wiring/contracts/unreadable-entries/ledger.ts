import { expect, onTestFinished } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { basisOf } from '../../../../src/governance/changeset.ts'
import { CheckupRecordStore } from '../../../../src/governance/checkup-records.ts'
import { PendingDecisionsStore, conflictFingerprint } from '../../../../src/governance/decisions.ts'
import { DREAMS_DEFAULTS } from '../../../../src/governance/dreams-gate.ts'
import type { PendingDecision } from '../../../../src/governance/schema.ts'
import type { SemanticLlm } from '../../../../src/governance/semantic-scan.ts'
import { runOrganize } from '../../../../src/gui/organize-run.ts'
import { runSavePipeline } from '../../../../src/pipeline.ts'
import type { MemoryRecord } from '../../../../src/record-schema.ts'
import { FileTable } from '../../../../src/storage/file-table.ts'
import { OpJournal } from '../../../../src/storage/op-journal.ts'
import { STATE_DIR } from '../../../../src/storage/paths.ts'
import { createRootLock } from '../../../../src/storage/root-lock.ts'
import { SidecarStore } from '../../../../src/storage/sidecar.ts'
import { MemoryStore } from '../../../../src/store.ts'
import { runDreams } from '../../../../src/tools/dreams-run.ts'
import { UNSORTED_TITLE, readIndex } from '../../../../src/topic-index.ts'
import { refOf } from '../../../helpers/gui-command-edits.ts'
import { NOW, env, err, ok, registry, root, seedPair } from '../../../helpers/gui-command-env.ts'
import { candidate, record } from '../../../helpers/record.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../../../helpers/read-faults.ts'
import { sidecarSchemas } from '../../../helpers/sidecar-schemas.ts'
import type { UnreadableEntry } from './entry.ts'

// 待决账本（.state/pending 下每条一个文件）的条目读不出时，往它上面记回执、给它收尾、按它结账的入口。

const GLOBAL = { kind: 'global' } as const
const ASSIGN = { op: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版', about: '发版的步骤。' }
const expectLogged = (logged: string[], text: string) => { expect(logged).toContainEqual(expect.stringContaining(text)) }
const pendingDir = () => join(root, STATE_DIR, 'pending')
const entryPath = (id: string) => join(pendingDir(), `${id}.json`)

/** 账本里第一条写成 isIt 认得的样子的条目，从那一刻起读取失败 times 次。 */
function breakEntry(isIt: (entry: PendingDecision) => boolean, times = Infinity) {
  let id = ''
  let reads: FailingRead | undefined
  breakMidway({ written: (path) => {
    if (dirname(path) !== pendingDir() || !path.endsWith('.json')) return false
    const entry = JSON.parse(readFileSync(path, 'utf8')) as PendingDecision
    if (!isIt(entry)) return false
    id = entry.id
    return true
  } }, () => (reads = failRead(entryPath(id), times)))
  return { id: () => id, isHit: () => (reads?.failed ?? 0) > 0 }
}

const settledIn = async (decisions: PendingDecisionsStore, id: string) => {
  await clearReadFaults()
  return (await decisions.listSettled()).find(d => d.id === id)
}
const topicsIn = async (store: MemoryStore) => readIndex((await store.readIndex(GLOBAL))!).topics.map(t => [t.name, t.memberIds])

/** 带操作日志的记忆库：提交后没做成的步骤留在日志里，下次进写入段补做。 */
function journaled() {
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log: console })
  onTestFinished(() => { journal.close() })
  const lock = createRootLock({ root, log: console })
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, lock, now: () => NOW })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, lock, journal, now: () => NOW }), console, sidecar.recallStats)
  return { store, decisions: new PendingDecisionsStore(sidecar.pending, sidecar.lock), checkups: new CheckupRecordStore(sidecar.checkups) }
}

export const LEDGER_ENTRIES: UnreadableEntry[] = [
  {
    entry: '整理主题索引，改索引', fault: '这次整理的记录读取失败，回执记不上',
    async run(logged) {
      const e = env({ llm: { complete: async () => JSON.stringify({ operations: [ASSIGN] }) } })
      await e.store.create(record({ id: 'mem_a', name: '发版步骤' }))
      const fault = breakEntry(entry => entry.indexRun !== undefined)
      const result = await e.run({ cmd: 'organize-index', scope: GLOBAL })
      return {
        isHit: fault.isHit(),
        expectKept: async () => {
          await clearReadFaults()
          expect(await topicsIn(e.store)).toEqual([])
        },
        expectReported: () => {
          expect(err(result)).toMatchObject({ code: 'failed' })
          expectLogged(logged(), '这一步的回执没记上')
        },
        after: { redone: async () => {
          expect(ok(await e.run({ cmd: 'organize-index', scope: GLOBAL }))).toMatchObject({ organized: { applied: 1 } })
          expect(await topicsIn(e.store)).toEqual([['发版', ['mem_a']]])
        } },
      }
    },
  },
  {
    entry: '整理主题索引收尾，清掉没确认的回执', fault: '索引改好之后确认回执时，这次整理的记录读取失败一次',
    async run(logged) {
      const w = journaled()
      await w.store.create(record({ id: 'mem_a', name: '发版步骤' }))
      const fault = breakEntry(entry => entry.indexRun?.receipts.length === 1, 1)
      const replies = [JSON.stringify({ operations: [ASSIGN] })]
      const llm: SemanticLlm = { complete: async () => replies.shift() ?? '{"operations":[]}' }
      const outcome = await runOrganize({ scope: GLOBAL, llm }, { ...w, interval: () => () => {}, maxTopics: 30, now: () => NOW, log: console })
      return {
        isHit: fault.isHit(),
        expectKept: async () => { expect((await settledIn(w.decisions, fault.id()))?.indexRun?.receipts).toMatchObject([{ isConfirmed: true }]) },
        expectReported: () => expectLogged(logged(), '提交后有一步没做成，留在日志里下次补做'),
        after: { rest: async () => {
          expect(outcome).toMatchObject({ kind: 'done', applied: 1, decisionId: fault.id() })
          expect(await topicsIn(w.store)).toEqual([['发版', ['mem_a']]])
        } },
      }
    },
  },
  {
    entry: '保存时只换主题，改索引', fault: '换主题的记录读取失败，回执记不上',
    async run(logged) {
      const e = env()
      await e.store.create(record({ id: 'mem_a', name: '发版步骤' }))
      await e.store.maintain(GLOBAL)
      const save = () => runSavePipeline(candidate({
        action: 'update', id: 'mem_a', topic: '发版', name: undefined, type: undefined, scope: undefined, content: undefined, summary: undefined, tags: undefined, force: undefined,
      }), { store: e.store, decisions: e.decisions, snapshots: e.snapshots, registry, workspacePath: undefined, session: { id: 'sess-1', lastSeq: 1 }, now: () => NOW })
      const fault = breakEntry(entry => entry.indexRun !== undefined)
      const result = await save()
      return {
        isHit: fault.isHit(),
        expectKept: async () => {
          await clearReadFaults()
          expect(await topicsIn(e.store)).toEqual([])
        },
        expectReported: () => {
          expect(result).toMatchObject({ kind: 'updated', warnings: [{ code: 'topic-skipped' }] })
          expectLogged(logged(), '这一步的回执没记上')
        },
        after: { redone: async () => {
          expect(await save()).toMatchObject({ kind: 'updated', warnings: [{ code: 'topic-created' }] })
          expect(await topicsIn(e.store)).toEqual([['发版', ['mem_a']]])
        } },
      }
    },
  },
  {
    entry: '补记一条定好 id 的撤销记录', fault: '这个 id 已有的那条读取失败',
    async run() {
      const e = env()
      const link = (at: number) => e.decisions.addLinkChange(record({ id: 'mem_a' }), { added: { related: ['mem_b'], premises: [] }, workspace: 'global', origin: { sessionId: 's1', callId: 'c1' } }, at, 'pd_link')
      const first = await link(1)
      const fault = failRead(entryPath('pd_link'))
      const second = await link(2).catch((error: unknown) => error)
      return {
        isHit: fault.failed > 0,
        expectKept: async () => { expect(await settledIn(e.decisions, 'pd_link')).toEqual(first) },
        // 补记是提交后的一步：抛错就留在操作日志里，下次再补
        expectReported: () => { expect(second).toMatchObject({ message: expect.stringContaining('pd_link') }) },
        after: { redone: async () => { expect(await link(3)).toEqual(first) } },
      }
    },
  },
  {
    entry: '记忆梦境收尾，把这次运行记成做完', fault: '这次运行的条目读取失败',
    async run(logged) {
      const e = env({ withDreams: true })
      await e.store.create(record({ id: 'mem_a', content: '旧正文' }))
      let fault: FailingRead | undefined
      const dream = (runId: string, onWritten: () => void) => runDreams(GLOBAL, { by: 'manual' }, {
        store: e.store, decisions: e.decisions, dreams: e.dreams!, snapshots: e.snapshots, log: console,
        claimScope: async () => ({ release: async () => {} }), activity: async () => ({ isComplete: true, workspaces: new Map() }),
        resolveLlm: async () => ({ llm: null, isSelected: false, fellBack: false }), config: () => ({ ...DREAMS_DEFAULTS, minChanges: 0, maxChangeRatio: 1 }),
        changeFloor: 1, isGovernanceEnabled: () => true, interval: () => () => {}, now: () => NOW, newRunId: () => runId,
        plan: [{ name: 'rewrite', needsChanges: false, run: async (ctx) => {
          const read = (await e.store.get('mem_a'))!
          await ctx.apply([{ id: 'o1', memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(read)], kind: 'edit', patch: { content: `${runId} 写的` }, expect: { content: read.content } }])
          onWritten()
        } }],
      })
      const result = await dream('run_1', () => { fault = failRead(entryPath('run_1'), Infinity) })
      const unfinished = async () => (await e.dreams!.read()).records.get('global')?.unfinished
      return {
        isHit: fault !== undefined && fault.failed > 0,
        expectKept: async () => {
          expect((await settledIn(e.decisions, 'run_1'))?.changes?.map(c => c.memoryId)).toEqual(['mem_a'])
          expect((await unfinished())?.entryIds).toEqual(['run_1'])
        },
        expectReported: () => {
          expect(result.kind).toBe('failed')
          expectLogged(logged(), '批次条目没收尾')
        },
        after: { redone: async () => {
          expect(await dream('run_2', () => {})).toMatchObject({ kind: 'completed' })
          expect((await settledIn(e.decisions, 'run_1'))?.dreamsEnd).toMatchObject({ state: 'partial' })
          expect(await unfinished()).toBeUndefined()
        } },
      }
    },
  },
  {
    entry: '采纳融合建议后结账，把回执挪到冲突卡上、去掉临时的整理记录', fault: '两条都写下之后整理记录读取失败',
    async run() {
      const e = env({ llm: { complete: async () => JSON.stringify({ action: 'merge', content: '融合稿', summary: '融合后的摘要', name: '融合后', tags: [], reason: '两条各有适用范围' }) } })
      await seedPair(e)
      const pair = [await e.store.get('mem_a'), await e.store.get('mem_b')] as MemoryRecord[]
      const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 2)
      ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
      const suggestionId = (await e.decisions.get(entry.id))!.suggestion!.id
      const fault = breakEntry(written => written.id !== entry.id && written.changes?.length === 2)
      const result = await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId })
      const contents = async () => Promise.all(['mem_a', 'mem_b'].map(async id => { const r = await e.store.get(id); return [r?.content, r?.status] }))
      return {
        isHit: fault.isHit(),
        expectKept: async () => { expect((await settledIn(e.decisions, fault.id()))?.changes?.map(c => c.memoryId)).toEqual(['mem_a', 'mem_b']) },
        expectReported: () => { expect(ok(result)).toMatchObject({ isPartial: true, unrecordedIds: ['mem_a', 'mem_b'] }) },
        after: { rest: async () => {
          await clearReadFaults()
          expect(await contents()).toEqual([['融合稿', 'active'], ['用 npm', 'deleted']])
          ok(await e.run({ cmd: 'undo', decisionId: fault.id() }))
          expect(await contents()).toEqual([['用 pnpm', 'active'], ['用 npm', 'active']])
        } },
      }
    },
  },
  {
    entry: '整理所选写完之后给整理记录收尾', fault: '整理记录读取失败',
    async run(logged) {
      const e = env()
      await e.store.create(record({ id: 'mem_a', content: '原文' }))
      const op = { kind: 'edit' as const, ...await refOf(e, 'mem_a', GLOBAL), content: '改写后', name: '新名', summary: '新摘要', tags: [] }
      const fault = breakEntry(written => written.changes?.length === 1)
      const result = await e.run({ cmd: 'apply-edits', ops: [op], keep: [] })
      return {
        isHit: fault.isHit(),
        expectKept: async () => { expect((await settledIn(e.decisions, fault.id()))?.changes?.map(c => c.memoryId)).toEqual(['mem_a']) },
        expectReported: () => expectLogged(logged(), '没有收尾'),
        after: { rest: async () => {
          // 改动已经写下：不报成失败，只是这次给不出撤销入口
          expect(ok(result)).toMatchObject({ memoryIds: ['mem_a'] })
          expect(result).not.toHaveProperty('decisionId')
          await clearReadFaults()
          expect((await e.store.get('mem_a'))?.content).toBe('改写后')
        } },
      }
    },
  },
  {
    entry: '记忆梦境记下补全报告，报告里有交给用户的稿', fault: '这次运行的条目读取失败',
    async run(logged) {
      const e = env({ withDreams: true })
      await e.store.create(record({ id: 'mem_a', content: '旧正文' }))
      const proposal = { memoryId: 'mem_a', gap: '缺原因', kind: 'refine', content: '补全的正文', excerpts: [], id: 'p1', state: 'open' }
      const dream = (runId: string, onNoted: () => void) => runDreams(GLOBAL, { by: 'manual' }, {
        store: e.store, decisions: e.decisions, dreams: e.dreams!, snapshots: e.snapshots, log: console,
        claimScope: async () => ({ release: async () => {} }), activity: async () => ({ isComplete: true, workspaces: new Map() }),
        resolveLlm: async () => ({ llm: null, isSelected: false, fellBack: false }), config: () => ({ ...DREAMS_DEFAULTS, minChanges: 0, maxChangeRatio: 1 }),
        changeFloor: 1, isGovernanceEnabled: () => true, interval: () => () => {}, now: () => NOW, newRunId: () => runId,
        plan: [{ name: 'drill', needsChanges: false, run: async (ctx) => {
          await ctx.recordReview({ sessions: [], items: [] })
          ctx.drillLog.proposals.push(proposal)
          onNoted()
        } }],
      })
      let fault: FailingRead | undefined
      // 条目这时已经在了：接着先列一遍账本确认它还在，第二次读它就是往上记报告
      const result = await dream('run_1', () => { breakMidway({ read: entryPath('run_1'), nth: 2 }, () => (fault = failRead(entryPath('run_1')))) })
      return {
        isHit: (fault?.failed ?? 0) > 0,
        expectKept: async () => { expect(await settledIn(e.decisions, 'run_1')).toMatchObject({ kind: 'brewing-dreams-run', sessionReview: { sessions: [], items: [] } }) },
        expectReported: () => {
          expect(result.kind).toBe('failed')
          expectLogged(logged(), '下钻报告没记上')
        },
        after: { redone: async () => {
          expect(await dream('run_2', () => {})).toMatchObject({ kind: 'completed' })
          expect((await settledIn(e.decisions, 'run_2'))?.drillDown?.proposals).toEqual([proposal])
        } },
      }
    },
  },
  {
    entry: '采纳回看补记的一份稿之后，把稿标成已采纳', fault: '稿所在的条目读取失败',
    async run() {
      const e = env()
      await e.decisions.addDreamsRun('run_1', { summary: '梦境', workspace: 'global' }, 1)
      await e.decisions.appendReviewReport('run_1', { sessions: [], items: [{ id: 'i1', sessionId: 's1', kind: 'inferred', action: 'handed', draftState: 'open', excerpts: [] }] })
      const fault = failRead(entryPath('run_1'))
      const adopt = () => e.decisions.markReviewDraftAdopted('run_1', 'i1', 'op_1', 'mem_a')
      const failure = await adopt().catch((error: unknown) => error)
      const item = async () => (await settledIn(e.decisions, 'run_1'))?.sessionReview?.items[0]
      return {
        isHit: fault.failed > 0,
        expectKept: async () => { expect(await item()).toMatchObject({ draftState: 'open' }) },
        // 提交后的一步：抛错就留在操作日志里，下次再标
        expectReported: () => { expect(failure).toMatchObject({ message: expect.stringContaining('run_1') }) },
        after: { redone: async () => {
          await adopt()
          expect(await item()).toMatchObject({ draftState: 'adopted', receiptOp: 'op_1', memoryId: 'mem_a' })
        } },
      }
    },
  },
  {
    entry: '撤掉一步主题整理之后，拿掉它的回执', fault: '整理记录读取失败',
    async run() {
      const e = env()
      await e.decisions.addIndexRun('pd_index', { summary: '整理', workspace: 'global' }, 1)
      await e.decisions.appendIndexReceipt('pd_index', { op: 'op_1', plan: { kind: 'order-topics', order: ['甲', '乙'], before: ['乙', '甲'] } })
      const fault = failRead(entryPath('pd_index'))
      const drop = () => e.decisions.dropIndexReceipt('pd_index', 'op_1')
      const failure = await drop().catch((error: unknown) => error)
      const receipts = async () => (await settledIn(e.decisions, 'pd_index'))?.indexRun?.receipts.map(r => r.op)
      return {
        isHit: fault.failed > 0,
        expectKept: async () => { expect(await receipts()).toEqual(['op_1']) },
        // 提交后的一步：抛错就留在操作日志里，下次再拿掉
        expectReported: () => { expect(failure).toMatchObject({ message: expect.stringContaining('pd_index') }) },
        after: { redone: async () => {
          await drop()
          expect(await receipts()).toEqual([])
        } },
      }
    },
  },
]
