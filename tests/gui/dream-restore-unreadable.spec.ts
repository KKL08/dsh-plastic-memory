import { afterEach, describe, expect, it, vi } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { basisOf } from '../../src/governance/changeset.ts'
import { RESTORE_FILE, RESTORE_PACK_FILE } from '../../src/governance/dream-snapshots.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import { DREAM_SNAPSHOTS_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { env, ok, root } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead, type Moment } from '../helpers/read-faults.ts'

// 还原、撤回记忆梦境的运行，开头核对范围读得全，途中有一条记忆才读不出：不能当成它已被彻底删除跳过，更不能接着删掉退路。
// 走界面命令，真实目录、真拍包。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(() => clearReadFaults())

const GLOBAL: Scope = { kind: 'global' }
const quiet = { info() {}, warn() {}, error() {} }
type Env = ReturnType<typeof env>
const dirOf = () => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update(scopeKey(GLOBAL)).digest('hex'))
const summaryOf = async (e: Env) => (await e.store.get('mem_a', GLOBAL))?.summary

/** 一次梦境运行（自成一串）：拍包，改写一条的摘要，结账。 */
async function dream(e: Env, runId: string, memoryId: string, summary: string) {
  const snaps = e.dreamSnapshots!
  await e.store.writeSection(() => snaps.begin(GLOBAL, runId, runId))
  await snaps.take(GLOBAL, runId)
  await e.decisions.addDreamsRun(runId, { summary: '记忆梦境', workspace: 'global' }, e.clock.now)
  const read = (await e.store.get(memoryId, GLOBAL))!
  await applyChangeset([{
    id: `${runId}-o1`, kind: 'edit', memoryId, scopeKey: 'global', basis: [basisOf(read)], patch: { summary }, expect: { summary: read.summary },
  }], { entryId: runId, by: 'dreams', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  await e.store.writeSection(() => e.decisions.finishChangeRun(runId, { writes: [] }))
}

/** 甲、乙先后被两串梦境改过摘要。 */
async function seeded(): Promise<{ e: Env; pathOfA: string }> {
  const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
  for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id, summary: '运行前的摘要', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
  await dream(e, 'run_1', 'mem_a', '梦境改的摘要')
  e.clock.now += 1
  await dream(e, 'run_2', 'mem_b', '梦境改的摘要')
  return { e, pathOfA: (await e.store.locate('mem_a', GLOBAL))!.filePath }
}

/** 到了 when 那一刻甲的文件开始读不出，跑完 act 再恢复；看甲的摘要、快照目录里剩下的文件和还原记录的状态。 */
async function whileUnreadable<T>(e: Env, pathOfA: string, when: Moment, act: () => Promise<T>) {
  let reads: FailingRead | undefined
  const midway = breakMidway(when, () => (reads = failRead(pathOfA, Infinity)))
  const result = await act()
  const isBroken = midway.isBroken()
  await midway.restore()
  const files = await readdir(dirOf())
  const state = files.includes(RESTORE_FILE) ? (JSON.parse(await readFile(join(dirOf(), RESTORE_FILE), 'utf8')) as { state: string }).state : undefined
  return { result, isBroken, failed: reads?.failed ?? 0, summary: await summaryOf(e), files, state }
}
const recordWritten = (): Moment => ({ written: path => path === join(dirOf(), RESTORE_FILE) })

describe('撤回一次还原，标成撤回中之后甲读不出', () => {
  const run = async () => {
    const { e, pathOfA } = await seeded()
    ok(await e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
    const restored = await summaryOf(e)
    return { restored, ...await whileUnreadable(e, pathOfA, recordWritten(), () => e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL })) }
  }

  it('前提：还原做成过；撤回途中甲才读不出，它没退回去', async () => {
    const r = await run()
    expect(r.restored).toBe('运行前的摘要')
    expect(r.isBroken).toBe(true)
    expect(r.failed).toBeGreaterThan(0)
    expect(r.summary).toBe('运行前的摘要')
  })

  it.fails('还原前包和还原记录还在，恢复之后能接着撤回', async () => {
    expect((await run()).files).toEqual(expect.arrayContaining([RESTORE_FILE, RESTORE_PACK_FILE]))
  })
})

describe('还原一串，记下进行中之后甲读不出', () => {
  const run = async () => {
    const { e, pathOfA } = await seeded()
    return whileUnreadable(e, pathOfA, recordWritten(), () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
  }

  it('前提：还原途中甲才读不出，它没还原', async () => {
    const r = await run()
    expect(r.isBroken).toBe(true)
    expect(r.failed).toBeGreaterThan(0)
    expect(r.summary).toBe('梦境改的摘要')
  })

  it.fails('之后那一串的包还在', async () => {
    expect((await run()).files).toContain('run_2.tgz')
  })

  it.fails('还原不记成做完', async () => {
    expect((await run()).state).not.toBe('completed')
  })
})

describe('还原一串，核对范围读得全之后、列清单之前甲读不出', () => {
  const run = async () => {
    const { e, pathOfA } = await seeded()
    // 核对完范围才读这一串的说明，接着列清单
    return whileUnreadable(e, pathOfA, { read: join(dirOf(), 'run_1.json'), nth: 1 }, () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
  }

  it('前提：列清单时甲读不出，它没还原', async () => {
    const r = await run()
    expect(r.isBroken).toBe(true)
    expect(r.failed).toBeGreaterThan(0)
    expect(r.summary).toBe('梦境改的摘要')
  })

  it.fails('结果不把甲说成已经不在了', async () => {
    const { result } = await run()
    expect(result.ok ? result.dreamsRestore?.skippedItems : []).not.toContainEqual({ memoryId: 'mem_a', reason: 'gone' })
  })

  it.fails('之后那一串的包还在', async () => {
    expect((await run()).files).toContain('run_2.tgz')
  })
})
