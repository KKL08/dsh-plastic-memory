import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { basisOf } from '../../src/governance/changeset.ts'
import { changeReceiptStep, ledgerSteps } from '../../src/governance/op-steps.ts'
import type { Scope } from '../../src/scope.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { newWriteOp } from '../../src/storage/table.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { env, err, ok, root } from '../helpers/gui-command-env.ts'
import { busySqlite } from '../helpers/busy-sqlite.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { clearReadFaults, failRead } from '../helpers/read-faults.ts'

// 还原、撤回记忆梦境的运行之前，操作日志里这个范围的条目还有没补完的步骤要先等它补完。那条条目此刻读不出：
// 认不出步骤是哪个范围的，不能当成没有要补的。走界面命令，真实目录、真实操作日志、真拍包。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL: Scope = { kind: 'global' }
const RUN = 'run_1'
const journals: OpJournal[] = []
afterEach(async () => {
  await clearReadFaults()
  for (const journal of journals.splice(0)) journal.close()
})

/**
 * 一次梦境运行改过 mem_a 的摘要；act 是 undo 时先还原好。之后有一次写入提交了、回执还等着补记到这次运行的条目上，
 * isBroken 时那条条目读不出。这时执行 act，恢复之后看 mem_a 的摘要。
 */
async function run(act: 'restore' | 'undo', opts: { isPending: boolean; isBroken: boolean; isJournalBusy?: true; isPreview?: true }) {
  const busy = busySqlite()
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log: quiet, loadSqlite: busy.load })
  journals.push(journal)
  const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet, table: new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, journal }) })
  e.store.registerSteps(ledgerSteps(e.decisions, quiet))
  await e.store.create(record({ id: 'mem_a', summary: '运行前的摘要', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
  const snaps = e.dreamSnapshots!
  await e.store.writeSection(() => snaps.begin(GLOBAL, RUN, RUN))
  await snaps.take(GLOBAL, RUN)
  await e.decisions.addDreamsRun(RUN, { summary: '记忆梦境', workspace: 'global' }, e.clock.now)
  const read = (await e.store.get('mem_a', GLOBAL))!
  await applyChangeset([{
    id: 'o1', kind: 'edit', memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(read)], patch: { summary: '梦境改的摘要' }, expect: { summary: read.summary },
  }], { entryId: RUN, by: 'dreams', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  await e.store.writeSection(() => e.decisions.finishChangeRun(RUN, { writes: [] }))
  const preview = opts.isPreview === true ? { preview: true } as const : {}
  const restore = () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: RUN, ...preview })
  if (act === 'undo') ok(await e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: RUN }))

  const entry = opts.isBroken ? failRead(join(root, STATE_DIR, 'pending', `${RUN}.json`), Infinity) : undefined
  if (opts.isPending) {
    await e.store.create(record({ id: 'mem_late' }), newWriteOp({ steps: [changeReceiptStep({ entryId: RUN, opId: 'o2', opKind: 'edit', fields: ['summary'] })] }))
  }
  if (opts.isJournalBusy === true) {
    journal.close()
    busy.state.isBusy = true
  }
  const isPending = () => e.store.hasPendingStep(step => 'entryId' in step && step.entryId === RUN)
  const isComplete = (await e.decisions.listAllChecked()).isComplete
  const wasPending = isPending()
  const result = act === 'undo' ? await e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL, ...preview }) : await restore()
  await entry?.restore()
  busy.state.isBusy = false
  return { result, wasPending, refused: busy.state.refused, isStillPending: isPending(), isComplete, summary: (await e.store.get('mem_a', GLOBAL))!.summary }
}

describe('撤回一次还原', () => {
  it('没有要补的步骤：照常撤回', async () => {
    expect(await run('undo', { isPending: false, isBroken: false })).toMatchObject({ result: { ok: true }, wasPending: false, summary: '梦境改的摘要' })
  })

  it('有要补的步骤、条目读得出：先补完，再撤回', async () => {
    expect(await run('undo', { isPending: true, isBroken: false })).toMatchObject({ result: { ok: true }, wasPending: true, isStillPending: false, summary: '梦境改的摘要' })
  })

  it('前提：条目读不出时账本读不全，步骤到最后也没补上', async () => {
    expect(await run('undo', { isPending: true, isBroken: true })).toMatchObject({ wasPending: true, isStillPending: true, isComplete: false })
  })

  it('有要补的步骤、条目读不出：不撤回，什么都不动', async () => {
    expect((await run('undo', { isPending: true, isBroken: true })).summary).toBe('运行前的摘要')
  })

  it('有要补的步骤、条目读不出：原话说待处理和运行记录读不全', async () => {
    expect(err((await run('undo', { isPending: true, isBroken: true })).result)).toMatchObject({ code: 'failed', detail: '待处理和运行记录读不全，这次不撤回' })
  })

  it('条目读不出、没有要补的步骤：不挡，照常撤回', async () => {
    expect(await run('undo', { isPending: false, isBroken: true })).toMatchObject({ result: { ok: true }, isComplete: false, summary: '梦境改的摘要' })
  })
})

describe('操作日志这一刻读不出：看不出还有没有要补的步骤', () => {
  it.each([
    ['撤回', 'undo', false, '运行前的摘要', '撤回'], ['撤回的预览', 'undo', true, '运行前的摘要', '撤回'],
    ['还原', 'restore', false, '梦境改的摘要', '还原'], ['还原的预览', 'restore', true, '梦境改的摘要', '还原'],
  ] as const)('%s：不做，什么都不动', async (_what, act, isPreview, summary, word) => {
    const r = await run(act, { isPending: false, isBroken: false, isJournalBusy: true, ...(isPreview ? { isPreview: true } : {}) })
    expect(r.refused).toBeGreaterThan(0)
    expect(err(r.result)).toMatchObject({ code: 'failed', detail: `操作日志这一刻读不出，看不出这个范围还有没有没做完的写入，这次不${word}` })
    expect(r.summary).toBe(summary)
  })
})

// 还原在界面命令的检查之后还有一道自己的：账本读不全就不做（dream-snapshots.ts）
it('还原一次运行，有要补的步骤、条目读不出：不还原，什么都不动', async () => {
  expect(await run('restore', { isPending: true, isBroken: true })).toMatchObject({ result: { ok: false }, wasPending: true, isComplete: false, summary: '梦境改的摘要' })
})

it('梦境记录读不全：动手前最后一次读的（看不出还原之后又跑过没有）、开头那次读的（看不出有没有没做完的运行），都说读不全、不做，不说成正在运行', async () => {
  let reads = 0
  let brokenAt: number | 'always' | undefined
  const read = async () => ({ records: new Map(), isComplete: ++reads !== brokenAt && brokenAt !== 'always' })
  const e = env({ dreams: { read, noteUndoneMerges: async () => {} } as unknown as NonNullable<Parameters<typeof env>[0]>['dreams'], dreamSnapshots: {}, log: quiet })
  await e.store.create(record({ id: 'mem_a', summary: '运行前的摘要', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
  const snaps = e.dreamSnapshots!
  await e.store.writeSection(() => snaps.begin(GLOBAL, RUN, RUN))
  await snaps.take(GLOBAL, RUN)
  await e.decisions.addDreamsRun(RUN, { summary: '记忆梦境', workspace: 'global' }, e.clock.now)
  const before = (await e.store.get('mem_a', GLOBAL))!
  await applyChangeset([{
    id: 'o1', kind: 'edit', memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(before)], patch: { summary: '梦境改的摘要' }, expect: { summary: before.summary },
  }], { entryId: RUN, by: 'dreams', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  await e.store.writeSection(() => e.decisions.finishChangeRun(RUN, { writes: [] }))
  ok(await e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: RUN }))
  // 先撤一次，数出动手前一共读几次；再还原，撤第二次时最后那次读不全
  const undoRestore = snaps.undoRestore.bind(snaps)
  let readsBefore = 0
  snaps.undoRestore = async (...args) => {
    readsBefore = reads
    return undoRestore(...args)
  }
  reads = 0
  ok(await e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL }))
  expect(readsBefore).toBeGreaterThanOrEqual(2)
  ok(await e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: RUN }))
  reads = 0
  brokenAt = readsBefore
  expect(err(await e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL }))).toMatchObject({ code: 'failed', detail: '记忆梦境的记录读不全，看不出还原之后有没有又运行过，这次不撤回' })
  expect((await e.store.get('mem_a', GLOBAL))?.summary).toBe('运行前的摘要')
  brokenAt = 'always'
  for (const [cmd, word] of [[{ cmd: 'undo-dreams-restore', scope: GLOBAL }, '撤回'], [{ cmd: 'undo-dreams-restore', scope: GLOBAL, preview: true }, '撤回'], [{ cmd: 'restore-dreams-run', scope: GLOBAL, chain: RUN }, '还原']] as const) {
    expect(err(await e.run(cmd))).toMatchObject({ code: 'failed', detail: `记忆梦境的记录读不全，看不出这个范围有没有没做完的运行，这次不${word}` })
  }
})
