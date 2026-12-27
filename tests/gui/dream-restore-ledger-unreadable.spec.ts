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
import { env, ok, root } from '../helpers/gui-command-env.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { clearReadFaults, failRead } from '../helpers/read-faults.ts'

// 还原、撤回记忆梦境的运行之前，操作日志里这个范围的条目还有没补完的步骤要先等它补完。那条条目此刻读不出：
// 认不出步骤是哪个范围的，不能当成没有要补的。走界面命令，真实目录、真实操作日志、真拍包。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。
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
async function run(act: 'restore' | 'undo', opts: { isPending: boolean; isBroken: boolean }) {
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log: quiet })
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
  const restore = () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: RUN })
  if (act === 'undo') ok(await restore())

  const entry = opts.isBroken ? failRead(join(root, STATE_DIR, 'pending', `${RUN}.json`), Infinity) : undefined
  if (opts.isPending) {
    await e.store.create(record({ id: 'mem_late' }), newWriteOp({ steps: [changeReceiptStep({ entryId: RUN, opId: 'o2', opKind: 'edit', fields: ['summary'] })] }))
  }
  const isPending = () => e.store.hasPendingStep(step => 'entryId' in step && step.entryId === RUN)
  const isComplete = (await e.decisions.listAllChecked()).isComplete
  const wasPending = isPending()
  const result = act === 'undo' ? await e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL }) : await restore()
  await entry?.restore()
  return { result, wasPending, isStillPending: isPending(), isComplete, summary: (await e.store.get('mem_a', GLOBAL))!.summary }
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

  it.fails('有要补的步骤、条目读不出：不撤回，什么都不动', async () => {
    expect((await run('undo', { isPending: true, isBroken: true })).summary).toBe('运行前的摘要')
  })
})

// 还原在界面命令的检查之后还有一道自己的：账本读不全就不做（dream-snapshots.ts）
it('还原一次运行，有要补的步骤、条目读不出：不还原，什么都不动', async () => {
  expect(await run('restore', { isPending: true, isBroken: true })).toMatchObject({ result: { ok: false }, wasPending: true, isComplete: false, summary: '梦境改的摘要' })
})
