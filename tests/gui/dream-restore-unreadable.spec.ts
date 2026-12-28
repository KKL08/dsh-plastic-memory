import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, readdir, readFile, rename } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { basisOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { RESTORE_FILE, RESTORE_PACK_FILE } from '../../src/governance/dream-snapshots.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import { STATE_CHANGE_VERSION } from '../../src/storage/history.ts'
import { DREAM_SNAPSHOTS_DIR, GLOBAL_DIR, SNAPSHOTS_DIR, STATE_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { env, err, ok, OTHER_WS, root } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead, type Moment } from '../helpers/read-faults.ts'

// 还原、撤回记忆梦境的运行，开头核对范围读得全，途中有一条记忆才读不出：不能当成它已被彻底删除跳过，更不能接着删掉退路。
// 走界面命令，真实目录、真拍包。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(() => clearReadFaults())

const GLOBAL: Scope = { kind: 'global' }
const quiet = { info() {}, warn() {}, error() {} }
type Env = ReturnType<typeof env>
const dirOf = (scope: Scope = GLOBAL) => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update(scopeKey(scope)).digest('hex'))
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

  it('还原前包和还原记录还在，恢复之后能接着撤回', async () => {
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

  it('之后那一串的包还在', async () => {
    expect((await run()).files).toContain('run_2.tgz')
  })

  it('还原不记成做完', async () => {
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

  it('结果不把甲说成已经不在了', async () => {
    const { result } = await run()
    expect(result.ok ? result.dreamsRestore?.skippedItems : []).not.toContainEqual({ memoryId: 'mem_a', reason: 'gone' })
  })

  it('之后那一串的包还在', async () => {
    expect((await run()).files).toContain('run_2.tgz')
  })
})

/** 一次梦境运行（自成一串），改动照 ops 给的写。 */
async function dreamWith(e: Env, scope: Scope, opsOf: () => Promise<ChangeOp[]>, opts: { created?: string[] } = {}) {
  const snaps = e.dreamSnapshots!
  await e.store.writeSection(() => snaps.begin(scope, 'run_1', 'run_1'))
  await snaps.take(scope, 'run_1')
  e.clock.now += 1
  for (const id of opts.created ?? []) await e.store.create(record({ id, name: id, summary: '运行前的摘要', createdAt: e.clock.now, updatedAt: e.clock.now }))
  await e.decisions.addDreamsRun('run_1', { summary: '记忆梦境', workspace: scopeKey(scope) }, e.clock.now)
  await applyChangeset(await opsOf(), { entryId: 'run_1', by: 'dreams', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  await e.store.writeSection(() => e.decisions.finishChangeRun('run_1', { writes: [] }))
}
const editOf = async (e: Env, memoryId: string, scope: Scope = GLOBAL): Promise<ChangeOp> => {
  const read = (await e.store.get(memoryId, scope))!
  return { id: `edit-${memoryId}`, kind: 'edit', memoryId, scopeKey: scopeKey(scope), basis: [basisOf(read)], patch: { summary: '梦境改的摘要' }, expect: { summary: read.summary } }
}
const forgetOf = async (e: Env, memoryId: string, scope: Scope = GLOBAL): Promise<ChangeOp> =>
  ({ id: `forget-${memoryId}`, kind: 'forget', memoryId, scopeKey: scopeKey(scope), basis: [basisOf((await e.store.get(memoryId, scope))!)] })
const stateOf = async (scope: Scope = GLOBAL) => {
  const raw = await readFile(join(dirOf(scope), RESTORE_FILE), 'utf8').catch(() => undefined)
  return raw === undefined ? undefined : (JSON.parse(raw) as { state: string }).state
}

describe('中途读不出停下之后', () => {
  it('还原：原话说有记忆读不出、在哪个目录；读得出之后继续还原，做完', async () => {
    const { e, pathOfA } = await seeded()
    const r = await whileUnreadable(e, pathOfA, recordWritten(), () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
    expect(err(r.result)).toMatchObject({ code: 'failed', detail: `有记忆读不出（在 ${join(root, 'global')}），还原先停下` })
    expect(r.state).toBe('running')
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'continue' }))
    expect([await summaryOf(e), await stateOf()]).toEqual(['运行前的摘要', 'completed'])
  })

  it('还原：读得出之后也能回到还原前', async () => {
    const { e, pathOfA } = await seeded()
    await whileUnreadable(e, pathOfA, recordWritten(), () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'rollback' }))
    expect([await summaryOf(e), await stateOf()]).toEqual(['梦境改的摘要', undefined])
    expect(await readdir(dirOf())).toEqual(expect.arrayContaining(['run_1.tgz', 'run_2.tgz']))
  })

  it('撤回：原话说有记忆读不出；读得出之后继续撤回，做完', async () => {
    const { e, pathOfA } = await seeded()
    ok(await e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
    const r = await whileUnreadable(e, pathOfA, recordWritten(), () => e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL }))
    expect(err(r.result)).toMatchObject({ code: 'failed', detail: `有记忆读不出（在 ${join(root, 'global')}），撤回先停下` })
    expect(r.state).toBe('undoing')
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL }))
    expect([await summaryOf(e), await stateOf()]).toEqual(['梦境改的摘要', undefined])
  })

  it('回到还原前：途中甲读不出，还原前包和记录还在，读得出之后再做一次就回去了', async () => {
    const { e, pathOfA } = await seeded()
    await whileUnreadable(e, pathOfA, recordWritten(), () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
    const rollback = () => e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'rollback' })
    const r = await whileUnreadable(e, pathOfA, recordWritten(), rollback)
    expect(r.failed).toBeGreaterThan(0)
    expect(err(r.result)).toMatchObject({ code: 'failed', detail: `有记忆读不出（在 ${join(root, 'global')}），没有全部回到还原前，先停下` })
    expect(r.files).toEqual(expect.arrayContaining([RESTORE_FILE, RESTORE_PACK_FILE]))
    ok(await rollback())
    expect([await summaryOf(e), await stateOf()]).toEqual(['梦境改的摘要', undefined])
  })
})

describe('收尾时，要写还原标记的说明文件读不出', () => {
  const RESTORE = { cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' } as const
  const noteOf = (chain: string) => join(dirOf(), `${chain}.json`)
  const marksOf = async () => Promise.all(['run_1', 'run_2'].map(async c => (JSON.parse(await readFile(noteOf(c), 'utf8')) as { restoredAt?: number }).restoredAt !== undefined))

  it.each(['run_1', 'run_2'])('还原：%s 的说明读不出，停在进行中，哪一串都不标、包都在；读得出之后继续，做完', async (chain) => {
    const { e } = await seeded()
    const r = await whileUnreadable(e, noteOf(chain), recordWritten(), () => e.run(RESTORE))
    expect(r.failed).toBeGreaterThan(0)
    expect(err(r.result)).toMatchObject({ code: 'failed', detail: `运行前快照的说明文件读不出：${noteOf(chain)}，还原先停下` })
    expect(r.state).toBe('running')
    expect(r.files).toEqual(expect.arrayContaining([RESTORE_PACK_FILE, 'run_1.tgz', 'run_2.tgz']))
    expect(await marksOf()).toEqual([false, false])
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'continue' }))
    expect([await stateOf(), await marksOf()]).toEqual(['completed', [true, true]])
  })

  it('撤回：停在撤回中，还原记录和还原前包都在；读得出之后再撤一次，做完，那一串又能还原', async () => {
    const { e } = await seeded()
    ok(await e.run(RESTORE))
    const r = await whileUnreadable(e, noteOf('run_1'), recordWritten(), () => e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL }))
    expect(r.failed).toBeGreaterThan(0)
    expect(err(r.result)).toMatchObject({ code: 'failed', detail: `运行前快照的说明文件读不出：${noteOf('run_1')}，撤回先停下` })
    expect(r.state).toBe('undoing')
    expect(r.files).toEqual(expect.arrayContaining([RESTORE_FILE, RESTORE_PACK_FILE]))
    expect(await marksOf()).toEqual([true, true])
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL }))
    expect([await stateOf(), await marksOf(), await summaryOf(e)]).toEqual([undefined, [false, false], '梦境改的摘要'])
  })

  it('无关的那一串说明读不出：还原和撤回都不挡', async () => {
    const { e } = await seeded()
    const reads = failRead(noteOf('run_1'), Infinity)
    ok(await e.run({ ...RESTORE, chain: 'run_2' }))
    expect(await stateOf()).toBe('completed')
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL }))
    expect(reads.failed).toBeGreaterThan(0)
    expect(await stateOf()).toBeUndefined()
  })
})

describe('完整还原，核对范围读得全之后、列清单之前有一条读不出', () => {
  const WS: Scope = { kind: 'workspace', workspacePath: OTHER_WS }
  const run = async (isPreview: boolean) => {
    const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
    for (const id of ['mem_a', 'mem_b']) {
      await e.store.create(record({ id, name: id, summary: '运行前的摘要', scope: 'workspace', workspacePath: OTHER_WS, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    }
    await dreamWith(e, WS, async () => [await editOf(e, 'mem_b', WS)])
    const path = (await e.store.locate('mem_a', WS))!.filePath
    let reads: FailingRead | undefined
    const midway = breakMidway({ read: join(dirOf(WS), 'run_1.json'), nth: 1 }, () => (reads = failRead(path, Infinity)))
    const result = await e.run({ cmd: 'restore-dreams-run', scope: WS, chain: 'run_1', option: 'full', ...(isPreview ? { preview: true } : {}) })
    await midway.restore()
    return { e, result, failed: reads?.failed ?? 0 }
  }

  it.each([['预览', true], ['真做', false]])('%s：不记成已经不在，这次不还原，什么都没动', async (_what, isPreview) => {
    const { e, result, failed } = await run(isPreview)
    expect(failed).toBeGreaterThan(0)
    expect(err(result)).toMatchObject({ code: 'failed', detail: `有记忆读不出（在 ${join(root, workspaceDirName(OTHER_WS))}），这次不还原` })
    expect(await stateOf(WS)).toBeUndefined()
    expect((await e.store.get('mem_b', WS))?.summary).toBe('梦境改的摘要')
  })
})

describe('运行之后新存、被梦境改过的那条，改前快照读不出', () => {
  /** 拍包之后新存的 mem_new 被梦境改过：还原靠它的改前快照。 */
  const world = async () => {
    const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
    await dreamWith(e, GLOBAL, async () => [await editOf(e, 'mem_new')], { created: ['mem_new'] })
    const id = (await e.decisions.getIncludingSettled('run_1'))!.changes![0]!.snapshotId!
    const restore = () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' })
    return { e, id, path: join(root, STATE_DIR, SNAPSHOTS_DIR, `${id}.json`), restore, summary: async () => (await e.store.get('mem_new', GLOBAL))?.summary }
  }

  it('列清单时读不出：不说成找不到改动前的样子，这次不还原；读得出之后还原', async () => {
    const w = await world()
    const reads = failRead(w.path, Infinity)
    expect(err(await w.restore())).toMatchObject({ code: 'failed', detail: `改前快照 ${w.id} 读不出，这次不还原` })
    expect(reads.failed).toBeGreaterThan(0)
    expect(await stateOf()).toBeUndefined()
    await reads.restore()
    ok(await w.restore())
    expect(await w.summary()).toBe('运行前的摘要')
  })

  it('写回时读不出：停下，记录留在进行中；读得出之后继续还原，做完', async () => {
    const w = await world()
    let reads: FailingRead | undefined
    const midway = breakMidway(recordWritten(), () => (reads = failRead(w.path, Infinity)))
    expect(err(await w.restore())).toMatchObject({ code: 'failed', detail: `改前快照 ${w.id} 读不出，还原先停下` })
    expect(reads!.failed).toBeGreaterThan(0)
    expect([await stateOf(), await w.summary()]).toEqual(['running', '梦境改的摘要'])
    await midway.restore()
    ok(await w.e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'continue' }))
    expect([await stateOf(), await w.summary()]).toEqual(['completed', '运行前的摘要'])
  })
})

describe('还原写回之后，做完之前', () => {
  it('梦境新建的那条读不出：不当成已经移走，停下；读得出之后继续，移进最近删除', async () => {
    const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
    await e.store.create(record({ id: 'mem_a', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    await dreamWith(e, GLOBAL, async () => [{
      id: 'create-c', kind: 'create', memoryId: 'mem_c', scopeKey: 'global', basis: [basisOf((await e.store.get('mem_a', GLOBAL))!)],
      from: { memoryId: 'mem_a', scopeKey: 'global' }, draft: { name: 'mem_c', summary: '梦境新建的', content: '正文', tags: [] },
    }])
    const path = (await e.store.locate('mem_c', GLOBAL))!.filePath
    const r = await whileUnreadable(e, path, recordWritten(), () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
    expect(r.failed).toBeGreaterThan(0)
    expect(r.state).toBe('running')
    expect((await e.store.get('mem_c', GLOBAL))?.status).toBe('active')
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'continue' }))
    expect([await stateOf(), (await e.store.get('mem_c', GLOBAL))?.status]).toEqual(['completed', 'deleted'])
  })

  // 移走那一步自己要定位、再读一遍写回，每次读文件都可能碰上
  it.each([1, 2, 3, 4])('把梦境新建的那条移进最近删除，途中从第 %i 次读它起读不出：没移走就不记成做完；读得出之后继续，移走', async (nth) => {
    const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
    await e.store.create(record({ id: 'mem_a', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    await dreamWith(e, GLOBAL, async () => [{
      id: 'create-c', kind: 'create', memoryId: 'mem_c', scopeKey: 'global', basis: [basisOf((await e.store.get('mem_a', GLOBAL))!)],
      from: { memoryId: 'mem_a', scopeKey: 'global' }, draft: { name: 'mem_c', summary: '梦境新建的', content: '正文', tags: [] },
    }])
    const path = (await e.store.locate('mem_c', GLOBAL))!.filePath
    const softDelete = e.store.softDelete.bind(e.store)
    let isMoved: boolean | undefined
    e.store.softDelete = async (...args) => {
      e.store.softDelete = softDelete   // 只坏这一回，继续还原时照常
      const midway = breakMidway({ read: path, nth }, () => failRead(path, Infinity))
      isMoved = await softDelete(...args)
      await midway.restore()
      return isMoved
    }
    const result = await e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' })
    expect(isMoved).toBeDefined()
    if (nth === 1) expect(isMoved).toBe(false)
    expect([result.ok, await stateOf(), (await e.store.get('mem_c', GLOBAL))?.status]).toEqual(isMoved ? [true, 'completed', 'deleted'] : [false, 'running', 'active'])
    if (!isMoved) ok(await e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'continue' }))
    expect([await stateOf(), (await e.store.get('mem_c', GLOBAL))?.status]).toEqual(['completed', 'deleted'])
  })

  it('刚写回的那条读不出：不记成做完（撤回要靠这一刻的样子判之后有没有改过）', async () => {
    const { e, pathOfA } = await seeded()
    // 写回之后文件名不变；第一次写成它就是写回
    const r = await whileUnreadable(e, pathOfA, { written: path => path === pathOfA }, () => e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
    expect(r.failed).toBeGreaterThan(0)
    expect([r.summary, r.state]).toEqual(['运行前的摘要', 'running'])
    expect(r.files).toContain('run_2.tgz')
  })
})

describe('不用写回、只是跟着处理的那条，记下进行中之后读不出', () => {
  /** 梦境改过甲；另外 settle 在这次运行的条目上记下和乙有关的事。 */
  const world = async (settle: (e: Env) => Promise<void>) => {
    const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
    for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id, summary: '运行前的摘要', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    await dreamWith(e, GLOBAL, async () => [await editOf(e, 'mem_a')])
    await settle(e)
    const pathOfB = (await e.store.locate('mem_b', GLOBAL))!.filePath
    return { e, during: (cmd: Parameters<Env['run']>[0]) => whileUnreadable(e, pathOfB, recordWritten(), () => e.run(cmd)) }
  }
  const RESTORE = { cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' } as const
  const layer = () => ({ dir: join(root, GLOBAL_DIR), loc: { scope: 'global' as const } })
  const versionsOfB = async (e: Env) => (await e.store.history.list(layer(), 'mem_b')).versions.map(v => v.versionId)
  /** 梦境给乙补回了一版历史，没改它的内容。 */
  const recovered = async (e: Env) => {
    const VERSION = '20260103T000000000Z'
    const b = (await e.store.get('mem_b', GLOBAL))!
    await e.decisions.appendRecoveredVersion('run_1', { op: 'op_recovered', memoryId: 'mem_b', scopeKey: 'global', versionId: VERSION, at: e.clock.now })
    await e.store.history.write(layer(), {
      versionId: VERSION, record: b, extras: {}, startedAt: b.createdAt, endedAt: b.updatedAt + 1, kind: STATE_CHANGE_VERSION, writes: [{ op: 'op_recovered', at: b.updatedAt + 1 }],
    })
  }

  it('还原要拿掉补回的历史版本：停下；读得出之后继续，拿掉了', async () => {
    const { e, during } = await world(recovered)
    const r = await during(RESTORE)
    expect(r.failed).toBeGreaterThan(0)
    expect([r.result.ok, r.state, await versionsOfB(e)]).toEqual([false, 'running', ['20260103T000000000Z']])
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'continue' }))
    expect([await stateOf(), await versionsOfB(e)]).toEqual(['completed', []])
  })

  it('撤回要放回补回的历史版本：停下，还原前包还在；读得出之后继续，放回了', async () => {
    const { e, during } = await world(recovered)
    ok(await e.run(RESTORE))
    const r = await during({ cmd: 'undo-dreams-restore', scope: GLOBAL })
    expect(r.failed).toBeGreaterThan(0)
    expect([r.result.ok, r.state, await versionsOfB(e)]).toEqual([false, 'undoing', []])
    expect(r.files).toContain(RESTORE_PACK_FILE)
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: GLOBAL }))
    expect([await stateOf(), await versionsOfB(e)]).toEqual([undefined, ['20260103T000000000Z']])
  })

  it('还原要把处理掉的矛盾重新挂回，其中一条读不出：停下，不当成它已经不在用；读得出之后继续，挂回了', async () => {
    const { e, during } = await world(async (e) => {
      await e.decisions.appendDreamsResult('run_1', {
        group: 'g1', fromKind: 'conflict', change: 'correct', newer: 'mem_b', older: 'mem_a', reason: '改了说法', excerpts: [], at: e.clock.now, summary: '说法对不上', memoryIds: ['mem_b', 'mem_a'],
      })
    })
    const cards = async () => (await e.decisions.list()).filter(d => d.settled === undefined).map(d => d.summary)
    const r = await during(RESTORE)
    expect(r.failed).toBeGreaterThan(0)
    expect([r.result.ok, r.state, await cards()]).toEqual([false, 'running', []])
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'continue' }))
    expect([await stateOf(), await cards()]).toEqual(['completed', ['说法对不上']])
  })
})

it('只找到归档里的那份、旁边有文件读不出：它在用的那份可能就在那里，列清单时停下', async () => {
  const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
  for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
  await dreamWith(e, GLOBAL, async () => [await forgetOf(e, 'mem_a')])
  const other = (await e.store.locate('mem_b', GLOBAL))!.filePath
  const midway = breakMidway({ read: join(dirOf(), 'run_1.json'), nth: 1 }, () => failRead(other, Infinity))
  expect(err(await e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' })).detail).toContain('这次不还原')
  await midway.restore()
  ok(await e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
  expect((await e.store.get('mem_a', GLOBAL))?.status).toBe('active')
})

it('根下有一个缺标记的无关目录：项目目录改过名、要拿回来的在归档里，照常还原和撤回', async () => {
  const WS: Scope = { kind: 'workspace', workspacePath: OTHER_WS }
  const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
  await e.store.create(record({ id: 'mem_a', scope: 'workspace', workspacePath: OTHER_WS, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
  await rename(join(root, workspaceDirName(OTHER_WS)), join(root, '改过名的项目'))
  await mkdir(join(root, '无关的目录'))
  await dreamWith(e, WS, async () => [await forgetOf(e, 'mem_a', WS)])
  const statusOf = async () => (await e.store.get('mem_a', WS))?.status
  expect(await statusOf()).toBe('deleted')
  ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain: 'run_1' }))
  expect(await statusOf()).toBe('active')
  ok(await e.run({ cmd: 'undo-dreams-restore', scope: WS }))
  expect(await statusOf()).toBe('deleted')
})

describe.each([
  ['实体目录', undefined, 2],
  ['链接，名字是插件起的', workspaceDirName(OTHER_WS), 2],
  ['链接，名字是自己起的', '我的项目', 1],
] as const)('项目目录（%s）的标记有一会儿读不出：不当成这个项目没有目录', (_what, linkName, misses) => {
  const WS: Scope = { kind: 'workspace', workspacePath: OTHER_WS }
  const seededWs = async () => {
    const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
    await e.store.create(record({ id: 'mem_a', summary: '运行前的摘要', scope: 'workspace', workspacePath: OTHER_WS, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    if (linkName !== undefined) await linkProjectOutside(root, join(root, STATE_DIR, '项目实际在这里'), OTHER_WS, linkName)
    await dreamWith(e, WS, async () => [await editOf(e, 'mem_a', WS)])
    return e
  }
  /** 从这个方法被调用起，标记读不出 misses 次：按目录名认一次（自己起的名字没有这一次）、按清单找一次。 */
  const breakAt = (e: Env, method: 'packScope' | 'scopeDirs') => {
    const original = e.store[method].bind(e.store) as (...args: unknown[]) => Promise<unknown>
    let reads: FailingRead | undefined
    Object.assign(e.store, { [method]: (...args: unknown[]) => {
      reads ??= failRead(join(root, linkName ?? workspaceDirName(OTHER_WS), WORKSPACE_MARKER), misses)
      return original(...args)
    } })
    return () => reads?.failed
  }
  const summaryIn = async (e: Env) => (await e.store.get('mem_a', WS))?.summary

  it('给现状拍还原前包时：不拍成空包，这次不还原', async () => {
    const e = await seededWs()
    const failed = breakAt(e, 'packScope')
    expect(err(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain: 'run_1' })).code).toBe('failed')
    expect(failed()).toBe(misses)
    expect([await summaryIn(e), await stateOf(WS)]).toEqual(['梦境改的摘要', undefined])
  })

  it('撤回对历史版本的目录时：停下，还原前包和还原记录还在，再撤一次做完', async () => {
    const e = await seededWs()
    ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain: 'run_1' }))
    const failed = breakAt(e, 'scopeDirs')
    expect(err(await e.run({ cmd: 'undo-dreams-restore', scope: WS })).code).toBe('failed')
    expect(failed()).toBe(misses)
    expect(await readdir(dirOf(WS))).toEqual(expect.arrayContaining([RESTORE_FILE, RESTORE_PACK_FILE]))
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: WS }))
    expect([await summaryIn(e), await stateOf(WS)]).toEqual(['梦境改的摘要', undefined])
  })
})

describe('项目目录是链接', () => {
  const WS: Scope = { kind: 'workspace', workspacePath: OTHER_WS }
  const linked = async () => {
    const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
    await e.store.create(record({ id: 'mem_a', summary: '运行前的摘要', scope: 'workspace', workspacePath: OTHER_WS, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    return { e, link: await linkProjectOutside(root, join(root, STATE_DIR, '项目实际在这里'), OTHER_WS) }
  }

  it('重新启动后第一次找它，标记就读不出：按插件起的名字认得出是它，不当成没有目录', async () => {
    const { link } = await linked()
    const restarted = env({ log: quiet })
    const marker = failRead(join(link, WORKSPACE_MARKER), 2)
    await expect(restarted.store.scopeDirs(WS)).rejects.toThrow(`记忆目录读不出：${link}`)
    expect(marker.failed).toBe(2)
    expect(await restarted.store.scopeDirs(WS)).toEqual([link])
  })

  it('改过名的链接标记读不出时按 id 找：说读不出，不说没有这条', async () => {
    const { e, link } = await linked()
    const renamed = join(root, '我的项目')
    await rename(link, renamed)
    expect((await e.store.locateChecked('mem_a', WS)).value?.record.id).toBe('mem_a')
    const marker = failRead(join(renamed, WORKSPACE_MARKER))
    expect(await e.store.locateChecked('mem_a', WS)).toEqual({ value: undefined, isReadable: false, unread: [{ reason: 'unlisted', path: renamed, dir: renamed }] })
    expect(marker.failed).toBe(1)
  })

  it('读不出的是另一个项目的链接：不挡这个项目的还原和撤回', async () => {
    const { e, link } = await linked()
    await rename(link, join(root, '我的项目'))
    const other = record({ id: 'mem_o', scope: 'workspace', workspacePath: '/proj/third', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 })
    await e.store.create(other)
    const otherLink = await linkProjectOutside(root, join(root, STATE_DIR, '另一个项目'), '/proj/third', '另一个')
    expect((await e.store.listWorkspaceDirs()).entries).toHaveLength(2)   // 两个都认出过
    await dreamWith(e, WS, async () => [await editOf(e, 'mem_a', WS)])
    const marker = failRead(join(otherLink, WORKSPACE_MARKER), Infinity)
    ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain: 'run_1' }))
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: WS }))
    expect(marker.failed).toBeGreaterThan(0)
    expect((await e.store.get('mem_a', WS))?.summary).toBe('梦境改的摘要')
  })
})

describe('动手之后每查、每写一次记忆，那一次读不出、之后又好了：不漏过，更不记成做完', () => {
  const VERSION = '20260103T000000000Z'
  /** 梦境改了甲的摘要、新建了丙，给乙补回一版历史。 */
  const world = async () => {
    const e = env({ withDreams: true, dreamSnapshots: {}, log: quiet })
    for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id, summary: '运行前的摘要', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    await dreamWith(e, GLOBAL, async () => [await editOf(e, 'mem_a'), {
      id: 'create-c', kind: 'create', memoryId: 'mem_c', scopeKey: 'global', basis: [basisOf((await e.store.get('mem_a', GLOBAL))!)],
      from: { memoryId: 'mem_a', scopeKey: 'global' }, draft: { name: 'mem_c', summary: '梦境新建的', content: '正文', tags: [] },
    }])
    const b = (await e.store.get('mem_b', GLOBAL))!
    await e.decisions.appendRecoveredVersion('run_1', { op: 'op_recovered', memoryId: 'mem_b', scopeKey: 'global', versionId: VERSION, at: e.clock.now })
    await e.store.history.write({ dir: join(root, GLOBAL_DIR), loc: { scope: 'global' } }, {
      versionId: VERSION, record: b, extras: {}, startedAt: b.createdAt, endedAt: b.updatedAt + 1, kind: STATE_CHANGE_VERSION, writes: [{ op: 'op_recovered', at: b.updatedAt + 1 }],
    })
    return e
  }
  /** 还原记录写成之后，第 nth 次查、写回或移走一条记忆时它的文件读不出，只坏这一次；给出一共有几次。 */
  const breakLookup = (e: Env, nth: number) => {
    let isStarted = false
    let lookups = 0
    let failed = 0
    breakMidway(recordWritten(), async () => { isStarted = true; return { restore: async () => {} } })
    const { locate } = e.store
    for (const method of ['locateChecked', 'get', 'update', 'softDelete'] as const) {
      const original = e.store[method].bind(e.store) as (...args: unknown[]) => Promise<unknown>
      Object.assign(e.store, { [method]: async (target: string | { id: string }, ...rest: unknown[]) => {
        if (!isStarted || ++lookups !== nth) return original(target, ...rest)
        const reads = failRead((await locate.call(e.store, typeof target === 'string' ? target : target.id, GLOBAL))!.filePath, Infinity)
        try { return await original(target, ...rest) } finally {
          failed += reads.failed
          await reads.restore()
        }
      } })
    }
    /** 之后不再坏，给出一共查了几次、坏的那次让多少次读取失败了。 */
    return () => {
      isStarted = false
      return { lookups, failed }
    }
  }
  const lookAt = async (e: Env) => [
    (await e.store.get('mem_a', GLOBAL))?.summary, (await e.store.get('mem_c', GLOBAL))?.status,
    (await e.store.history.list({ dir: join(root, GLOBAL_DIR), loc: { scope: 'global' } }, 'mem_b')).versions.length, await stateOf(),
  ]
  const RESTORED = ['运行前的摘要', 'deleted', 0, 'completed']
  const BEFORE = ['梦境改的摘要', 'active', 1, undefined]

  describe.each([
    ['还原', { cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }, { cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'continue' }, RESTORED],
    ['撤回', { cmd: 'undo-dreams-restore', scope: GLOBAL }, { cmd: 'undo-dreams-restore', scope: GLOBAL }, BEFORE],
  ] as const)('%s', (what, command, again, done) => {
    const MOST = 20
    const run = async (nth: number) => {
      const e = await world()
      if (what === '撤回') ok(await e.run({ cmd: 'restore-dreams-run', scope: GLOBAL, chain: 'run_1' }))
      const stop = breakLookup(e, nth)
      const result = await e.run(command)
      return { e, result, ...stop() }
    }

    it('前提：每条记忆都查过、写过，下面的次数够用', async () => {
      const { e, result, lookups } = await run(Infinity)
      ok(result)
      expect(lookups).toBeGreaterThan(3)
      expect(lookups).toBeLessThanOrEqual(MOST)
      expect(await lookAt(e)).toEqual(done)
    })

    it.each(Array.from({ length: MOST }, (_, i) => i + 1))('第 %i 次：停下，之后接着做就做完；没有这么多次的照常做完', async (nth) => {
      const { e, result, lookups, failed } = await run(nth)
      if (lookups >= nth) {
        expect(failed).toBeGreaterThan(0)
        expect(err(result).detail).toMatch(/^有记忆读不出（在 .+），(还原|撤回)先停下$/)
        expect(['running', 'undoing']).toContain(await stateOf())
        ok(await e.run(again))
      } else ok(result)
      expect(await lookAt(e)).toEqual(done)
    })
  })
})
