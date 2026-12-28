import { expect, onTestFinished } from 'vitest'
import { join } from 'node:path'
import { basisOf } from '../../../../src/governance/changeset.ts'
import { PendingDecisionsStore } from '../../../../src/governance/decisions.ts'
import { DREAMS_DEFAULTS } from '../../../../src/governance/dreams-gate.ts'
import { DreamsStore } from '../../../../src/governance/dreams-records.ts'
import { ledgerSteps, recordIndexReceipt } from '../../../../src/governance/op-steps.ts'
import { SnapshotStore } from '../../../../src/governance/snapshots.ts'
import { FileTable } from '../../../../src/storage/file-table.ts'
import { OpJournal } from '../../../../src/storage/op-journal.ts'
import { SNAPSHOTS_DIR, STATE_DIR } from '../../../../src/storage/paths.ts'
import { createRootLock } from '../../../../src/storage/root-lock.ts'
import { SidecarStore } from '../../../../src/storage/sidecar.ts'
import { MemoryStore } from '../../../../src/store.ts'
import { applyChangeset, settleOpenGroups } from '../../../../src/tools/changeset.ts'
import { dropEmptyRun } from '../../../../src/gui/commands-shared.ts'
import { executeUndo } from '../../../../src/tools/undo.ts'
import { runDreams, type DreamsRunDeps } from '../../../../src/tools/dreams-run.ts'
import { UNSORTED_TITLE } from '../../../../src/topic-index.ts'
import { busySqlite } from '../../../helpers/busy-sqlite.ts'
import { NOW, root } from '../../../helpers/gui-command-env.ts'
import { record } from '../../../helpers/record.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../../../helpers/read-faults.ts'
import { sidecarSchemas } from '../../../helpers/sidecar-schemas.ts'
import type { UnreadableEntry } from './entry.ts'

// 收没做完的组、给一次运行收尾：靠账本条目、记忆文件、改前快照和操作日志一起判断「还有没有要撤的、要补的」。

const GLOBAL = { kind: 'global' } as const
const entryPath = (id: string) => join(root, STATE_DIR, 'pending', `${id}.json`)

/** 带操作日志的记忆库，日志库随时可以变成正忙。 */
function world() {
  const busy = busySqlite()
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log: console, loadSqlite: busy.load })
  onTestFinished(() => { journal.close() })
  const lock = createRootLock({ root, log: console })
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, lock, now: () => NOW })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, lock, journal, now: () => NOW }), console, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  store.registerSteps(ledgerSteps(decisions))
  const deps = { store, decisions, snapshots: new SnapshotStore(sidecar.snapshots), log: console }
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, undefined, sidecar.lock)
  return {
    ...deps, deps, dreams,
    /** 日志库从此刻起正忙；返回的 restore 让它不忙。 */
    breakJournal: () => {
      journal.close()
      busy.state.isBusy = true
      return { isHit: () => busy.state.refused > 0, restore: () => { busy.state.isBusy = false } }
    },
    entryOf: async (id: string) => {
      await clearReadFaults()
      return decisions.getIncludingSettled(id)
    },
    contentOf: async (id: string) => {
      await clearReadFaults()
      return (await store.get(id))?.content
    },
    /** 在一次运行的条目上用一组（只有一步）把这条记忆的正文改成「新正文」。 */
    async rewrite(runId: string, memoryId: string) {
      await store.create(record({ id: memoryId, name: memoryId, content: '旧正文' }))
      await decisions.addDreamsRun(runId, { summary: '上次的', workspace: 'global' }, NOW)
      const read = (await store.get(memoryId))!
      return applyChangeset([{ id: 'o1', memoryId, scopeKey: 'global', basis: [basisOf(read)], kind: 'edit', group: 'g1', patch: { content: '新正文' }, expect: { content: read.content } }],
        { entryId: runId, by: 'dreams', at: NOW, isSecretChecked: false }, deps)
    },
    /** 界面上一批修改的整理记录；给了 memoryId 就把这条记忆的正文改成「新正文」。 */
    async batch(runId: string, memoryId?: string) {
      await decisions.addChangeRun(runId, { kind: 'edit', summary: '整理所选', memoryIds: memoryId === undefined ? [] : [memoryId], workspaces: memoryId === undefined ? [] : ['global'] }, 'batch-edited', NOW)
      if (memoryId === undefined) return
      await store.create(record({ id: memoryId, name: memoryId, content: '旧正文' }))
      const read = (await store.get(memoryId))!
      await applyChangeset([{ id: 'o1', memoryId, scopeKey: 'global', basis: [basisOf(read)], kind: 'edit', patch: { content: '新正文' }, expect: { content: read.content } }],
        { entryId: runId, by: 'gui', at: NOW, isSecretChecked: false }, deps)
    },
    undoDeps: { ...deps, now: () => NOW, ignores: { unignoreIfSame: async () => false } },
    dream: (runId: string, plan: DreamsRunDeps['plan']) => runDreams(GLOBAL, { by: 'manual' }, {
      ...deps, dreams, claimScope: async () => ({ release: async () => {} }), activity: async () => ({ isComplete: true, workspaces: new Map() }),
      resolveLlm: async () => ({ llm: null, isSelected: false, fellBack: false }), config: () => ({ ...DREAMS_DEFAULTS, minChanges: 0, maxChangeRatio: 1 }),
      changeFloor: 1, isGovernanceEnabled: () => true, interval: () => () => {}, now: () => NOW, newRunId: () => runId, plan,
    }),
  }
}

/** 上次中断留下的半个组：一条改写做了，标记还在。 */
async function interrupted(w: ReturnType<typeof world>) {
  await w.rewrite('run_1', 'mem_a')
  await w.decisions.openGroup('run_1', 'g1')
}
const settle = (w: ReturnType<typeof world>) => settleOpenGroups(w.deps, { by: 'dreams' })
const expectLogged = (logged: string[], text: string) => { expect(logged).toContainEqual(expect.stringContaining(text)) }

const revertRows: UnreadableEntry[] = ([
  ['那条记忆读取失败', async w => (await w.store.locate('mem_a'))!.filePath],
  ['改前快照读取失败', async w => join(root, STATE_DIR, SNAPSHOTS_DIR, `${(await w.entryOf('run_1'))!.changes![0]!.snapshotId}.json`)],
] as Array<[string, (w: ReturnType<typeof world>) => Promise<string>]>).map(([fault, pathOf]) => ({
  entry: '收没做完的组，撤回改动、拿掉回执', fault,
  async run(logged) {
    const w = world()
    await interrupted(w)
    const reads = failRead(await pathOf(w), Infinity)
    await settle(w)
    return {
      isHit: reads.failed > 0,
      expectKept: async () => {
        expect(await w.contentOf('mem_a')).toBe('新正文')
        expect(await w.entryOf('run_1')).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }] })
      },
      expectReported: () => expectLogged(logged(), '的改动没撤回，回执留着'),
      after: { redone: async () => {
        await settle(w)
        expect(await w.contentOf('mem_a')).toBe('旧正文')
        expect(await w.entryOf('run_1')).toBeUndefined()
      } },
    }
  },
}))

export const OPEN_GROUP_ENTRIES: UnreadableEntry[] = [
  ...revertRows,
  {
    entry: '收没做完的组，关组、删条目', fault: '其中一条条目列出来之后读取失败',
    async run(logged) {
      const w = world()
      // 应用改动之前会先收没做完的组，所以两组都做完再标成没做完
      await w.rewrite('run_1', 'mem_a')
      await w.rewrite('run_2', 'mem_b')
      for (const id of ['run_1', 'run_2']) await w.decisions.openGroup(id, 'g1')
      let reads: FailingRead | undefined
      breakMidway({ read: entryPath('run_1'), nth: 2 }, () => (reads = failRead(entryPath('run_1'), Infinity)))
      await settle(w)
      return {
        isHit: (reads?.failed ?? 0) > 0,
        expectKept: async () => { expect(await w.entryOf('run_1')).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }] }) },
        expectReported: () => expectLogged(logged(), '条目 run_1 上次没做完的一组改动这次没收掉'),
        after: { rest: async () => {
          expect(await w.contentOf('mem_b')).toBe('旧正文')
          expect(await w.entryOf('run_2')).toBeUndefined()
        } },
      }
    },
  },
  {
    entry: '收没做完的组，关组、删条目', fault: '操作日志正忙',
    async run(logged) {
      const w = world()
      await interrupted(w)
      const journal = w.breakJournal()
      await settle(w)
      return {
        isHit: journal.isHit(),
        expectKept: async () => { expect(await w.entryOf('run_1')).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }] }) },
        expectReported: () => expectLogged(logged(), '操作日志这一刻读不出'),
        after: { redone: async () => {
          journal.restore()
          await settle(w)
          expect(await w.contentOf('mem_a')).toBe('旧正文')
          expect(await w.entryOf('run_1')).toBeUndefined()
        } },
      }
    },
  },
  {
    entry: '一组做成之后去掉「没做完」的标记', fault: '条目读取失败一次',
    async run(logged) {
      const w = world()
      let reads: FailingRead | undefined
      let writes = 0
      // 条目写三次：建条目、开组、记回执；再读它就是去掉标记
      breakMidway({ written: path => path === entryPath('run_1') && ++writes === 3 }, () => (reads = failRead(entryPath('run_1'))))
      const applied = await w.rewrite('run_1', 'mem_a')
      return {
        isHit: reads?.failed === 1,
        expectKept: async () => { expect(await w.entryOf('run_1')).toMatchObject({ changes: [{ memoryId: 'mem_a' }] }) },
        expectReported: () => expectLogged(logged(), '标记有没有改成没能确认'),
        after: { rest: async () => {
          expect(applied.groups).toEqual([{ group: 'g1', state: 'applied' }])
          await settle(w)
          expect(await w.contentOf('mem_a')).toBe('新正文')
        } },
      }
    },
  },
  {
    entry: '撤销一次整理，按回执撤完后移走条目', fault: '操作日志正忙，看不出回执齐不齐',
    async run() {
      const w = world()
      await w.batch('pd_1', 'mem_a')
      const journal = w.breakJournal()
      const undo = () => executeUndo({ decisionId: 'pd_1' }, { workspacePath: undefined }, w.undoDeps)
      const failure = await undo().then(() => undefined, (error: unknown) => String(error))
      return {
        isHit: journal.isHit(),
        expectKept: async () => {
          expect(await w.contentOf('mem_a')).toBe('新正文')
          expect((await w.entryOf('pd_1'))?.changes).toHaveLength(1)
        },
        expectReported: () => { expect(failure).toContain('操作日志这一刻读不出') },
        after: { redone: async () => {
          journal.restore()
          expect(await undo()).toMatchObject({ kind: 'undone' })
          expect(await w.contentOf('mem_a')).toBe('旧正文')
          expect(await w.entryOf('pd_1')).toBeUndefined()
        } },
      }
    },
  },
  {
    entry: '一批修改都退回之后，把空的整理记录移出账本', fault: '操作日志正忙，看不出回执齐不齐',
    async run(logged) {
      const w = world()
      await w.batch('pd_1')
      const journal = w.breakJournal()
      await dropEmptyRun('pd_1', w.deps)
      return {
        isHit: journal.isHit(),
        expectKept: async () => { expect(await w.entryOf('pd_1')).toMatchObject({ id: 'pd_1', changes: [] }) },
        expectReported: () => expectLogged(logged(), '整理记录 pd_1 没有移出账本'),
        after: { redone: async () => {
          journal.restore()
          await dropEmptyRun('pd_1', w.deps)
          expect(await w.entryOf('pd_1')).toBeUndefined()
        } },
      }
    },
  },
  {
    entry: '记忆梦境开跑，往下整理', fault: '账本里有一条读取失败，看不出它带没带着没做完的组',
    async run() {
      const w = world()
      await interrupted(w)
      let steps = 0
      const plan: DreamsRunDeps['plan'] = [{ name: 'probe', needsChanges: false, run: async () => { steps++ } }]
      const reads = failRead(entryPath('run_1'), Infinity)
      const result = await w.dream('run_2', plan)
      return {
        isHit: reads.failed > 0,
        expectKept: async () => {
          expect(steps).toBe(0)
          expect(await w.entryOf('run_1')).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }] })
        },
        expectReported: async () => {
          expect(result.kind).toBe('failed')
          expect((await w.dreams.read()).records.get('global')?.lastResult?.cause).toMatchObject({ message: expect.stringContaining('待处理账本读不全') })
        },
        after: { redone: async () => {
          expect(await w.dream('run_3', plan)).toMatchObject({ kind: 'completed' })
          expect(steps).toBe(1)
          expect(await w.contentOf('mem_a')).toBe('旧正文')
        } },
      }
    },
  },
  {
    entry: '记忆梦境收尾、替上次收尾，清回执、把运行记成做完', fault: '操作日志正忙',
    async run(logged) {
      const w = world()
      await w.store.create(record({ id: 'mem_a', content: '旧正文' }))
      let journal: ReturnType<typeof w.breakJournal> | undefined
      const result = await w.dream('run_1', [{ name: 'rewrite', needsChanges: false, run: async (ctx) => {
        const read = (await w.store.get('mem_a'))!
        await ctx.apply([{ id: 'o1', memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(read)], kind: 'edit', patch: { content: '新正文' }, expect: { content: read.content } }])
        journal = w.breakJournal()
      } }])
      const firstCause = (await w.dreams.read()).records.get('global')?.lastResult?.cause
      // 下一次运行开头先替它收尾，日志还是读不出
      const next = await w.dream('run_2', [])
      const unfinished = async () => (await w.dreams.read()).records.get('global')?.unfinished?.entryIds
      return {
        isHit: journal?.isHit() === true,
        expectKept: async () => {
          expect((await w.entryOf('run_1'))?.changes).toHaveLength(1)
          expect(await unfinished()).toEqual(['run_1'])
        },
        expectReported: () => {
          expect([result.kind, next.kind]).toEqual(['failed', 'failed'])
          expect(firstCause?.message).toContain('操作日志这一刻读不出')
          expectLogged(logged(), '操作日志这一刻读不出')
        },
        after: { redone: async () => {
          journal!.restore()
          expect(await w.dream('run_3', [])).toMatchObject({ kind: 'completed' })
          expect((await w.entryOf('run_1'))?.dreamsEnd).toMatchObject({ state: 'partial' })
          expect(await unfinished()).toBeUndefined()
        } },
      }
    },
  },
  {
    entry: '整理主题索引收尾，清没确认的回执', fault: '操作日志正忙',
    async run(logged) {
      const w = world()
      await w.store.create(record({ id: 'mem_a', name: '发版步骤' }))
      await w.store.maintain(GLOBAL)
      await w.decisions.addIndexRun('run_1', { summary: '整理', workspace: 'global' }, NOW)
      // 主题改动写成了，确认回执时条目读取失败一次：确认那一步留在操作日志里
      let reads: FailingRead | undefined
      breakMidway({ written: path => path === entryPath('run_1') }, () => (reads = failRead(entryPath('run_1'))))
      await w.store.applyIndexOp(GLOBAL, { kind: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版', about: '发版的步骤。' }, {
        maxTopics: 30, prepare: (op, plan) => recordIndexReceipt(w.decisions, 'run_1', { op, plan }),
      })
      const journal = w.breakJournal()
      const finish = () => w.store.writeSection(() => w.decisions.finishIndexRun('run_1', op => w.store.isOpPending(op)))
      await finish()
      const receipts = async () => (await w.entryOf('run_1'))?.indexRun?.receipts
      return {
        isHit: reads?.failed === 1 && journal.isHit(),
        expectKept: async () => { expect(await receipts()).toHaveLength(1) },
        expectReported: () => expectLogged(logged(), '操作日志这一刻读不出'),
        after: { redone: async () => {
          journal.restore()
          await finish()
          expect(await receipts()).toMatchObject([{ isConfirmed: true }])
        } },
      }
    },
  },
]
