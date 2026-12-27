import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { basisOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { changeReceiptStep, ledgerSteps, resolvedFindingStep } from '../../src/governance/op-steps.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { ARCHIVE_DIR } from '../../src/storage/paths.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { newWriteOp } from '../../src/storage/table.ts'
import { MemoryStore } from '../../src/store.ts'
import { applyChangeset, settleOpenGroups, type ApplyOptions } from '../../src/tools/changeset.ts'
import { busySqlite } from '../helpers/busy-sqlite.ts'
import { record } from '../helpers/record.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 一组改动的「没做完」标记什么时候去掉：最后一步的回执记上的那一刻。真 node:sqlite、真文件表、临时目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const T0 = 1_800_000_000_000
const RUN = 'run_1'
const LATER = 'test-later-step'

const closing: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  await clearReadFaults()
  for (const close of closing.splice(0)) await close()
})

/** 一个「进程」：自己的日志连接和锁。 */
function open(root: string) {
  const { state: sqlite, load: loadSqlite } = busySqlite()
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log: quiet, loadSqlite })
  const lock = createRootLock({ root, log: quiet })
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, lock })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, lock, journal }), quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  store.registerSteps(ledgerSteps(decisions, quiet))
  const deps = { store, decisions, snapshots: new SnapshotStore(sidecar.snapshots), log: quiet }
  closing.push(async () => { journal.close() })
  return {
    store, journal, sqlite, decisions, deps,
    entry: async () => decisions.getIncludingSettled(RUN),
    contents: async () => Promise.all(['mem_a', 'mem_b'].map(async id => (await store.get(id))?.content)),
    snapshotCount: async () => (await deps.snapshots.list()).length,
  }
}

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'pm-group-last-step-'))
  const w = open(root)
  for (const id of ['mem_a', 'mem_b']) await w.store.create(record({ id, name: id, content: `${id} 旧`, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
  await w.decisions.addDreamsRun(RUN, { summary: '一次整理', workspace: 'global' }, T0)
  closing.push(() => rm(root, { recursive: true, force: true }))
  const pathOf = async (id: string) => (await w.store.locate(id))!.filePath
  /** 一组两步：先改 mem_a，再改 mem_b（给了 last 就把它的正文改成 last）。 */
  const pair = async (last = 'mem_b 新'): Promise<ChangeOp[]> => Promise.all((['mem_a', 'mem_b'] as const).map(async (id) => {
    const read = (await w.store.get(id))!
    return { id: `o_${id}`, memoryId: id, scopeKey: 'global', basis: [basisOf(read)], kind: 'edit' as const, group: 'g1', patch: { content: id === 'mem_b' ? last : 'mem_a 新' }, expect: { content: read.content } }
  }))
  const apply = (ops: ChangeOp[], extra: Partial<ApplyOptions> = {}) => applyChangeset(ops, { entryId: RUN, by: 'dreams', at: T0 + 1, isSecretChecked: false, ...extra }, w.deps)
  return { ...w, root, entryPath: join(root, STATE_DIR, 'pending', `${RUN}.json`), pathOf, pair, apply }
}

/** 最后一步的回执之后还有一步要补；run 是做它时跑的。 */
const laterStep = (w: Awaited<ReturnType<typeof world>>, run: () => Promise<void> | void): Partial<ApplyOptions> => {
  w.store.registerSteps({ [LATER]: async () => run() })
  return { afterCommit: op => (op.memoryId === 'mem_b' ? [{ kind: LATER }] : []) }
}

it('做成的一组：最后一步的回执写进条目的那一次，标记就不在了；前面几步写的时候还在', async () => {
  const w = await world()
  const ops = await w.pair()
  // 只看条目每次写成什么样，不造故障
  const written: Array<{ receipts: number; openGroups: string[] }> = []
  breakMidway({ written: (path) => {
    if (path !== w.entryPath) return false
    const entry = JSON.parse(readFileSync(path, 'utf8')) as PendingDecision
    written.push({ receipts: entry.changes!.length, openGroups: entry.openGroups ?? [] })
    return false
  } }, () => { throw new Error('走不到') })
  expect((await w.apply(ops)).groups).toEqual([{ group: 'g1', state: 'applied' }])
  expect(written).toEqual([{ receipts: 0, openGroups: ['g1'] }, { receipts: 1, openGroups: ['g1'] }, { receipts: 2, openGroups: [] }])
})

it('开组时读不出条目：整组不写，不留标记，要清的卡还在；读得出之后照常做', async () => {
  const w = await world()
  const ops = await w.pair()
  const { entry: card } = await w.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '用户写的说明', fingerprint: 'fp' }, T0)
  const clearing: Partial<ApplyOptions> = { afterCommit: op => (op.memoryId === 'mem_b' ? [resolvedFindingStep({ entryId: card.id })] : []) }
  let reads: FailingRead | undefined
  const checked = w.decisions.getChecked.bind(w.decisions)
  vi.spyOn(w.decisions, 'getChecked').mockImplementation(async (id) => {
    reads ??= failRead(w.entryPath, 1)
    return checked(id)
  })
  await expect(w.apply(ops, clearing)).rejects.toThrow('读不出')
  expect(reads?.failed).toBe(1)
  await reads!.restore()
  expect(await w.contents()).toEqual(['mem_a 旧', 'mem_b 旧'])
  expect(await w.entry()).toMatchObject({ changes: [] })
  expect((await w.entry())?.openGroups).toBeUndefined()
  expect(await w.decisions.get(card.id)).toMatchObject({ summary: '用户写的说明' })
  expect((await w.apply(ops, clearing)).groups).toEqual([{ group: 'g1', state: 'applied' }])
  expect(await w.decisions.get(card.id)).toBeUndefined()
})

it.each([['两步', 0], ['只有一步', 1]])('标记记上之后第一次读条目读不出（%s的组）：要么整组没写，要么做成了、以后不再撤回', async (_what, skip) => {
  const w = await world()
  const ops = (await w.pair()).slice(skip)
  let reads: FailingRead | undefined
  breakMidway({ written: path => path === w.entryPath && (JSON.parse(readFileSync(path, 'utf8')) as PendingDecision).openGroups?.length === 1 }, () => (reads = failRead(w.entryPath, 1)))
  const failure = await w.apply(ops).then(() => undefined, (error: unknown) => error)
  expect(reads?.failed).toBe(1)
  await reads!.restore()
  const after = await w.contents()
  await settleOpenGroups(w.deps, { by: 'dreams' })
  expect(await w.contents()).toEqual(after)
  if (failure !== undefined) expect(after).toEqual(['mem_a 旧', 'mem_b 旧'])
  expect((await w.entry())?.openGroups).toBeUndefined()
})

it('最后一步没有可写的：组照常关掉，前一步的改动和回执留着', async () => {
  const w = await world()
  const r = await w.apply(await w.pair('mem_b 旧'))
  expect(r.outcomes.map(o => (o.kind === 'skipped' ? o.reason : o.kind))).toEqual(['applied', 'no-change'])
  expect(r.groups).toEqual([{ group: 'g1', state: 'applied' }])
  expect(await w.entry()).toMatchObject({ changes: [{ memoryId: 'mem_a' }] })
  expect((await w.entry())?.openGroups).toBeUndefined()
})

it('标记去掉之后后面的步骤抛错，撤回都撤干净：两条都回到原样，标记不留、回执不留', async () => {
  const w = await world()
  let markAtStep: string[] | undefined
  const later = laterStep(w, async () => {
    markAtStep ??= (await w.entry())?.openGroups ?? []
    throw new Error('后面那一步没做成')
  })
  await expect(w.apply(await w.pair(), later)).rejects.toThrow('后面那一步没做成')
  expect(markAtStep).toEqual([])
  expect(await w.contents()).toEqual(['mem_a 旧', 'mem_b 旧'])
  expect((await w.entry())?.changes).toEqual([])
  expect((await w.entry())?.openGroups).toBeUndefined()
})

it('标记去掉之后后面的步骤抛错，撤回时有一条读不出：标记加回来，读得出之后下一次收干净', async () => {
  const w = await world()
  const path = await w.pathOf('mem_a')
  let reads: FailingRead | undefined
  const later = laterStep(w, () => {
    if (reads !== undefined) return
    reads = failRead(path, Infinity)
    throw new Error('后面那一步没做成')
  })
  await expect(w.apply(await w.pair(), later)).rejects.toThrow('后面那一步没做成')
  expect(reads?.failed).toBeGreaterThan(0)
  await reads!.restore()
  expect(await w.contents()).toEqual(['mem_a 新', 'mem_b 旧'])
  expect(await w.entry()).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }] })

  await settleOpenGroups(w.deps, { by: 'dreams' })
  expect(await w.contents()).toEqual(['mem_a 旧', 'mem_b 旧'])
  expect(await w.entry()).toBeUndefined()
})

it('回执早就记过、标记是撤回时加回来的：重做记回执的那一步不去掉标记', async () => {
  const w = await world()
  await w.apply(await w.pair())
  const [first, last] = (await w.entry())!.changes!
  await w.decisions.appendChange(RUN, last!, { openGroup: 'g1' })
  await w.decisions.appendChange(RUN, last!, { closeGroup: { group: 'g1', ops: [first!.op] } })
  expect(await w.entry()).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }, { memoryId: 'mem_b' }] })
})

/** 最后一步的文件写成了、回执还没记上进程就退出。返回写下的那个文件。 */
async function exitedBeforeReceipt() {
  const w = await world()
  const [first, last] = await w.pair()
  await w.apply([first!])
  await w.decisions.openGroup(RUN, 'g1')
  const groupOps = (await w.entry())!.changes!.map(c => c.op)
  const path = await w.pathOf('mem_b')
  await w.store.update({ id: 'mem_b', workspacePath: undefined }, cur => ({ ...cur, content: 'mem_b 新' }), undefined, newWriteOp({
    steps: [changeReceiptStep({ entryId: RUN, opId: last!.id, opKind: 'edit', fields: ['content'], group: 'g1', groupOps })],
  }))
  w.journal.close()
  return { w, path }
}

it('最后一步写成、回执还没记上进程就退出：下次补记回执时这一组算做成，不撤回', async () => {
  const { w } = await exitedBeforeReceipt()
  const next = open(w.root)
  await settleOpenGroups(next.deps, { by: 'dreams' })
  expect(await next.contents()).toEqual(['mem_a 新', 'mem_b 新'])
  expect((await next.entry())?.changes?.map(c => c.memoryId)).toEqual(['mem_a', 'mem_b'])
  expect((await next.entry())?.openGroups).toBeUndefined()
})

it('最后一步写成之后文件又被手改过，回执补不上：标记不去掉，前一步撤回，手改的留着', async () => {
  const { w, path } = await exitedBeforeReceipt()
  await writeFile(path, (await readFile(path, 'utf8')).replace('mem_b 新', '用户手改的'))
  const next = open(w.root)
  const marked = await next.store.writeSection(async () => (await next.entry())?.openGroups)
  expect(marked).toEqual(['g1'])
  await settleOpenGroups(next.deps, { by: 'dreams' })
  expect(await next.contents()).toEqual(['mem_a 旧', '用户手改的'])
})

it('最后一步的文件写下就报错、这一刻又读不出：不当成没写，改前快照和标记都留着，读得出之后整组撤回', async () => {
  const w = await world()
  const path = await w.pathOf('mem_b')
  let reads: FailingRead | undefined
  breakMidway({ written: p => p === path }, () => {
    reads = failRead(path, Infinity)
    throw new Error('写完报错')
  })
  await expect(w.apply(await w.pair())).rejects.toThrow('写完报错')
  expect(reads?.failed).toBeGreaterThan(0)
  await reads!.restore()
  expect(await w.contents()).toEqual(['mem_a 旧', 'mem_b 新'])
  expect((await w.entry())?.openGroups).toEqual(['g1'])
  expect(await w.snapshotCount()).toBe(1)

  // 换一个进程：这个进程里那一步补做失败到上限就不再试
  w.journal.close()
  const next = open(w.root)
  await settleOpenGroups(next.deps, { by: 'dreams' })
  expect(await next.contents()).toEqual(['mem_a 旧', 'mem_b 旧'])
  expect(await next.entry()).toBeUndefined()
})

it('两条条目各有没做完的一组，其中一条列出来之后读不出：那一组留着，另一条照常撤回', async () => {
  const w = await world()
  await w.decisions.addDreamsRun('run_2', { summary: '另一次整理', workspace: 'global' }, T0)
  const [a, b] = await w.pair()
  await w.apply([a!])
  await w.apply([b!], { entryId: 'run_2' })
  for (const id of [RUN, 'run_2']) await w.decisions.openGroup(id, 'g1')
  let reads: FailingRead | undefined
  // 第一次读是列出带着没做完的组的条目，第二次是取这一组的回执
  breakMidway({ read: w.entryPath, nth: 2 }, () => (reads = failRead(w.entryPath, Infinity)))
  await settleOpenGroups(w.deps, { by: 'dreams' })
  expect(reads?.failed).toBeGreaterThan(0)
  await reads!.restore()
  expect(await w.contents()).toEqual(['mem_a 新', 'mem_b 旧'])
  expect(await w.entry()).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }] })
  expect(await w.decisions.getIncludingSettled('run_2')).toBeUndefined()

  await settleOpenGroups(w.deps, { by: 'dreams' })
  expect(await w.contents()).toEqual(['mem_a 旧', 'mem_b 旧'])
})

/** mem_a 改过、组还开着；之后收组。 */
async function openEdit() {
  const w = await world()
  await w.apply([(await w.pair())[0]!])
  await w.decisions.openGroup(RUN, 'g1')
  return { w, path: await w.pathOf('mem_a') }
}
const settle = (w: Awaited<ReturnType<typeof world>>) => settleOpenGroups(w.deps, { by: 'dreams' })

// 看现状、写之前再核对一遍，各读好几次：哪一次开始读不出都一样
it.each([1, 2, 3, 4, 5, 6])('撤回时那条记忆从第 %i 次读起读不出：不当成被别处改过，回执和标记留着，下一次撤回去', async (nth) => {
  const { w, path } = await openEdit()
  let reads: FailingRead | undefined
  breakMidway({ read: path, nth }, () => (reads = failRead(path, Infinity)))
  await settle(w)
  expect(reads?.failed).toBeGreaterThan(0)
  await reads!.restore()
  expect(await w.entry()).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }] })
  await settle(w)
  expect(await w.contents()).toEqual(['mem_a 旧', 'mem_b 旧'])
})

it('改动已被手改盖掉、回执该拿掉时条目读不出：标记留着，下一次再拿掉', async () => {
  const { w, path } = await openEdit()
  await writeFile(path, (await readFile(path, 'utf8')).replace('mem_a 新', '用户手改的'))
  let reads: FailingRead | undefined
  // 前两次读是列出条目、取回执，第三次是拿掉回执
  breakMidway({ read: w.entryPath, nth: 3 }, () => (reads = failRead(w.entryPath)))
  await settle(w)
  expect(reads?.failed).toBe(1)
  expect(await w.entry()).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }] })
  await settle(w)
  expect(await w.entry()).toBeUndefined()
  expect(await w.contents()).toEqual(['用户手改的', 'mem_b 旧'])
})

it('撤回一次删除时，在用的位置有一份同 id、解析不了的文件：不写回去，回执和标记留着', async () => {
  const w = await world()
  const path = await w.pathOf('mem_a')
  const original = await readFile(path, 'utf8')
  const read = (await w.store.get('mem_a'))!
  await w.apply([{ id: 'o1', memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(read)], kind: 'forget', group: 'g1' }])
  await w.decisions.openGroup(RUN, 'g1')
  expect((await w.entry())?.changes).toMatchObject([{ kind: 'forget' }])
  const broken = original.replace(/^type: .*$/m, 'type: [')
  await writeFile(path, broken)
  const logged: string[] = []
  await settleOpenGroups({ ...w.deps, log: { ...quiet, warn: (...args: unknown[]) => { logged.push(args.map(String).join(' ')) } } }, { by: 'dreams' })
  expect(logged).toEqual([expect.stringContaining('记忆 mem_a 这一刻读不出，没有撤回')])
  expect(await readFile(path, 'utf8')).toBe(broken)
  expect(await w.entry()).toMatchObject({ openGroups: ['g1'], changes: [{ kind: 'forget' }] })

  await rm(path)
  await settle(w)
  expect((await w.store.get('mem_a'))?.status).toBe('active')
  expect(await w.entry()).toBeUndefined()
})

it('在用的那份读不出、归档里另有一份同 id 的旧副本：不按旧副本断定撤不了，下一次撤回去', async () => {
  const { w, path } = await openEdit()
  const archived = join(dirname(path), ARCHIVE_DIR, basename(path))
  await mkdir(dirname(archived), { recursive: true })
  await copyFile(path, archived)
  const reads = failRead(path, Infinity)
  await settle(w)
  expect(reads.failed).toBeGreaterThan(0)
  await reads.restore()
  expect(await w.entry()).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a' }] })
  await settle(w)
  expect(await w.contents()).toEqual(['mem_a 旧', 'mem_b 旧'])
  expect(await w.entry()).toBeUndefined()
})

it('最后一步写下就报错、随后又读得出：撤回时补记的回执把标记去掉了也要加回来，下一次整组撤回', async () => {
  const w = await world()
  const path = await w.pathOf('mem_b')
  let reads: FailingRead | undefined
  breakMidway({ written: p => p === path }, () => {
    // 只在查这一步写成了没有的那几次读不出
    reads = failRead(path, 1)
    throw new Error('写完报错')
  })
  await expect(w.apply(await w.pair())).rejects.toThrow('写完报错')
  expect(reads?.failed).toBe(1)
  expect(await w.entry()).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_b' }] })
  await settle(w)
  expect(await w.contents()).toEqual(['mem_a 旧', 'mem_b 旧'])
})

it('一组撤干净、标记拿掉之后操作日志读不出：条目先不删，也不抛给调用方', async () => {
  const { w } = await openEdit()
  let writes = 0
  // 条目写两次：拿掉回执、拿掉标记
  breakMidway({ written: p => p === w.entryPath && ++writes === 2 }, () => {
    w.journal.close()
    w.sqlite.isBusy = true
    return { restore: async () => { w.sqlite.isBusy = false } }
  })
  await settle(w)
  expect(w.sqlite.refused).toBeGreaterThan(0)
  expect(await w.contents()).toEqual(['mem_a 旧', 'mem_b 旧'])
  expect(await w.entry()).toMatchObject({ changes: [] })
  expect((await w.entry())?.openGroups).toBeUndefined()
})
