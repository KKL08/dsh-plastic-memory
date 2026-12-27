import { expect, onTestFinished } from 'vitest'
import { createHash } from 'node:crypto'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { basisOf } from '../../../../src/governance/changeset.ts'
import { RESTORE_FILE, RESTORE_PACK_FILE } from '../../../../src/governance/dream-snapshots.ts'
import { changeReceiptStep, ledgerSteps } from '../../../../src/governance/op-steps.ts'
import { scopeKey, type Scope } from '../../../../src/scope.ts'
import { FileTable } from '../../../../src/storage/file-table.ts'
import { OpJournal } from '../../../../src/storage/op-journal.ts'
import { DREAM_SNAPSHOTS_DIR, GLOBAL_DIR, SNAPSHOTS_DIR, STATE_DIR, workspaceDirName } from '../../../../src/storage/paths.ts'
import type { RecallStats } from '../../../../src/storage/schema.ts'
import { newWriteOp } from '../../../../src/storage/table.ts'
import { applyChangeset } from '../../../../src/tools/changeset.ts'
import { busySqlite } from '../../../helpers/busy-sqlite.ts'
import { env, err, ok, OTHER_WS, root } from '../../../helpers/gui-command-env.ts'
import { InMemoryKvTable } from '../../../helpers/in-memory-kv.ts'
import { breakDirectory, breakMidway, failRead, type FailingRead, type Moment } from '../../../helpers/read-faults.ts'
import { record } from '../../../helpers/record.ts'
import { FAKE_SECRET } from '../../../helpers/secrets.ts'
import type { UnreadableEntry } from './entry.ts'

// 还原、撤回记忆梦境的运行，清记忆梦境的快照，改一个类型的名字：读不出时不能当成那条记忆已经没有。

const GLOBAL: Scope = { kind: 'global' }
const OTHER: Scope = { kind: 'workspace', workspacePath: OTHER_WS }
const RUN = 'run_1'
const packDir = (scope: Scope) => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update(scopeKey(scope)).digest('hex'))
const RESTORE = { cmd: 'restore-dreams-run', scope: GLOBAL, chain: RUN } as const
const UNDO = { cmd: 'undo-dreams-restore', scope: GLOBAL } as const
/** 开始动手的那一刻：还原记录写成了。 */
const STARTED: Moment = { written: path => path === join(packDir(GLOBAL), RESTORE_FILE) }

/** 一次梦境运行改过一条记忆的摘要；isNew 时这条是拍包之后才存的，还原靠它的改前快照。 */
async function dreamed(opts: { isNew?: true; scope?: Scope } = {}) {
  const scope = opts.scope ?? GLOBAL
  const busy = busySqlite()
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log: console, loadSqlite: busy.load })
  onTestFinished(() => { journal.close() })
  const e = env({ withDreams: true, dreamSnapshots: {}, table: new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: console, journal }) })
  e.store.registerSteps(ledgerSteps(e.decisions, console))
  const save = () => e.store.create(record({
    id: 'mem_a', summary: '运行前', createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10, ...(scope.kind === 'workspace' ? { scope: 'workspace', workspacePath: scope.workspacePath } : {}),
  }))
  if (opts.isNew !== true) await save()
  await e.store.writeSection(() => e.dreamSnapshots!.begin(scope, RUN, RUN))
  await e.dreamSnapshots!.take(scope, RUN)
  e.clock.now += 100
  if (opts.isNew === true) await save()
  await e.decisions.addDreamsRun(RUN, { summary: '记忆梦境', workspace: scopeKey(scope) }, e.clock.now)
  const read = (await e.store.get('mem_a', scope))!
  await applyChangeset([{
    id: 'o1', kind: 'edit', memoryId: 'mem_a', scopeKey: scopeKey(scope), basis: [basisOf(read)], patch: { summary: '梦境改的' }, expect: { summary: read.summary },
  }], { entryId: RUN, by: 'dreams', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: console })
  await e.store.writeSection(() => e.decisions.finishChangeRun(RUN, { writes: [] }))
  return {
    e, summary: async () => (await e.store.get('mem_a', scope))?.summary, files: () => readdir(packDir(scope)),
    path: (await e.store.locate('mem_a', scope))!.filePath,
    /** 日志库从此刻起正忙。 */
    breakJournal: () => {
      journal.close()
      busy.state.isBusy = true
      return { isHit: () => busy.state.refused > 0, restore: () => { busy.state.isBusy = false } }
    },
  }
}

/** 到了 when 那一刻 path 开始读取失败，跑完 act 恢复可读。 */
async function during<T>(when: Moment, path: string, act: () => Promise<T>) {
  let reads: FailingRead | undefined
  const fault = breakMidway(when, () => (reads = failRead(path, Infinity)))
  const result = await act()
  const isHit = (reads?.failed ?? 0) > 0
  await fault.restore()
  return { result, isHit }
}

export const DREAM_RESTORE_ENTRIES: UnreadableEntry[] = [
  ...([['默认', GLOBAL, GLOBAL_DIR, {}], ['完整', OTHER, workspaceDirName(OTHER_WS), { option: 'full' }]] as const).map(([what, scope, dirName, option]): UnreadableEntry => ({
    entry: `还原记忆梦境的一次运行，列${what}清单`, fault: '核对完范围之后，要还原的记忆文件读取失败',
    async run() {
      const { e, path, summary, files } = await dreamed({ scope })
      const { result, isHit } = await during({ read: join(packDir(scope), `${RUN}.json`), nth: 1 }, path, () => e.run({ ...RESTORE, scope, ...option }))
      return {
        isHit,
        expectKept: async () => { expect([await summary(), (await files()).includes(RESTORE_FILE)]).toEqual(['梦境改的', false]) },
        expectReported: () => { expect(err(result).detail).toBe(`有记忆读不出（在 ${join(root, dirName)}），这次不还原`) },
        after: { redone: async () => {
          ok(await e.run({ ...RESTORE, scope, ...option }))
          expect(await summary()).toBe('运行前')
        } },
      }
    },
  })),
  {
    entry: '还原记忆梦境的一次运行，写回之后删掉退路、记成做完', fault: '动手之后要还原的记忆文件读取失败',
    async run() {
      const { e, path, summary, files } = await dreamed()
      const { result, isHit } = await during(STARTED, path, () => e.run(RESTORE))
      return {
        isHit,
        expectKept: async () => {
          expect(await summary()).toBe('梦境改的')
          expect(await files()).toEqual(expect.arrayContaining([RESTORE_FILE, RESTORE_PACK_FILE, `${RUN}.tgz`]))
          expect(await e.dreamSnapshots!.isRestoring(GLOBAL)).toBe(true)
        },
        expectReported: () => { expect(err(result).detail).toContain('还原先停下') },
        after: { redone: async () => {
          ok(await e.run({ cmd: 'resume-dreams-restore', scope: GLOBAL, choice: 'continue' }))
          expect([await summary(), await e.dreamSnapshots!.isRestoring(GLOBAL)]).toEqual(['运行前', false])
        } },
      }
    },
  },
  {
    entry: '还原记忆梦境的一次运行，照改前快照写回', fault: '改前快照读取失败',
    async run() {
      const { e, summary, files } = await dreamed({ isNew: true })
      const { snapshotId } = (await e.decisions.getIncludingSettled(RUN))!.changes![0]!
      const fault = failRead(join(root, STATE_DIR, SNAPSHOTS_DIR, `${snapshotId}.json`), Infinity)
      const result = await e.run(RESTORE)
      const isHit = fault.failed > 0
      await fault.restore()
      return {
        isHit,
        expectKept: async () => { expect([await summary(), (await files()).includes(RESTORE_FILE)]).toEqual(['梦境改的', false]) },
        expectReported: () => { expect(err(result).detail).toBe(`改前快照 ${snapshotId} 读不出，这次不还原`) },
        after: { redone: async () => {
          ok(await e.run(RESTORE))
          expect(await summary()).toBe('运行前')
        } },
      }
    },
  },
  {
    entry: '撤回一次还原，放回之后删掉还原前包和还原记录', fault: '动手之后要放回的记忆文件读取失败',
    async run() {
      const { e, path, summary, files } = await dreamed()
      ok(await e.run(RESTORE))
      const { result, isHit } = await during(STARTED, path, () => e.run(UNDO))
      return {
        isHit,
        expectKept: async () => {
          expect(await summary()).toBe('运行前')
          expect(await files()).toEqual(expect.arrayContaining([RESTORE_FILE, RESTORE_PACK_FILE]))
        },
        expectReported: () => { expect(err(result).detail).toContain('撤回先停下') },
        after: { redone: async () => {
          ok(await e.run(UNDO))
          expect([await summary(), (await files()).includes(RESTORE_FILE)]).toEqual(['梦境改的', false])
        } },
      }
    },
  },
  {
    entry: '撤回一次还原之前，查这个范围还有没有没补完的写入', fault: '操作日志正忙',
    async run() {
      const { e, summary, breakJournal } = await dreamed()
      ok(await e.run(RESTORE))
      const fault = breakJournal()
      const result = await e.run(UNDO)
      const isHit = fault.isHit()
      fault.restore()
      return {
        isHit,
        expectKept: async () => { expect(await summary()).toBe('运行前') },
        expectReported: () => { expect(err(result).detail).toContain('操作日志这一刻读不出') },
        after: { redone: async () => {
          ok(await e.run(UNDO))
          expect(await summary()).toBe('梦境改的')
        } },
      }
    },
  },
  {
    entry: '撤回一次还原之前，查这个范围还有没有没补完的写入', fault: '步骤所属的条目读取失败',
    async run() {
      const { e, summary, files } = await dreamed()
      ok(await e.run(RESTORE))
      const fault = failRead(join(root, STATE_DIR, 'pending', `${RUN}.json`), Infinity)
      await e.store.create(record({ id: 'mem_late' }), newWriteOp({ steps: [changeReceiptStep({ entryId: RUN, opId: 'o2', opKind: 'edit', fields: ['summary'] })] }))
      const result = await e.run(UNDO)
      const isHit = fault.failed > 0
      await fault.restore()
      return {
        isHit,
        expectKept: async () => { expect(await summary()).toBe('运行前') },
        expectReported: () => { expect(err(result).detail).toBe('待处理和运行记录读不全，这次不撤回') },
        // 补做连着失败几次后这个进程不再试，重启后补完才能撤回：还原前包和还原记录要留着
        after: { rest: async () => { expect(await files()).toEqual(expect.arrayContaining([RESTORE_FILE, RESTORE_PACK_FILE])) } },
      }
    },
  },
  {
    entry: '彻底删除之后，从记忆梦境的快照包里清掉它', fault: '包里另有一份同 id 的解析不了',
    async run(logged) {
      const e = env({ withDreams: true, dreamSnapshots: {}, log: console })
      await e.store.create(record({ id: 'mem_s', content: FAKE_SECRET.sk }))
      const companion = join(root, GLOBAL_DIR, '._副本.md')
      const broken = `---\nid: mem_s\ntype: [\n---\n\n${FAKE_SECRET.sk}\n`
      await writeFile(companion, broken)
      await e.store.writeSection(() => e.dreamSnapshots!.begin(GLOBAL, RUN, RUN))
      await e.dreamSnapshots!.take(GLOBAL, RUN)
      await rm(companion)
      await e.store.softDelete({ id: 'mem_s' }, { at: GLOBAL })
      const body = ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_s', layer: GLOBAL }))
      const pack = join(packDir(GLOBAL), `${RUN}.tgz`)
      const isKept = await e.store.packHolds(GLOBAL, pack, new Set(['mem_s']))
      return {
        isHit: isKept,
        expectKept: async () => { expect(isKept).toBe(true) },
        expectReported: () => {
          expect(body.isPartial).toBe(true)
          expect(logged()).toContainEqual(expect.stringContaining('这份快照包里有解析不了的文件'))
        },
        after: { rest: async () => { expect((await e.store.readScopePack(GLOBAL, pack, new Set(['mem_s']))).records.size).toBe(0) } },
      }
    },
  },
  {
    entry: '彻底删除之后，清记忆梦境的还原记录', fault: '另一个项目的目录是断掉的链接，分不清那里的同 id 还在不在用',
    async run() {
      const e = env({ withDreams: true, dreamSnapshots: {} })
      await e.store.create(record({ id: 'mem_s', content: '原文' }))
      await e.store.create(record({ id: 'mem_s', content: '原文', scope: 'workspace', workspacePath: OTHER_WS }))
      await e.store.writeSection(() => e.dreamSnapshots!.begin(OTHER, RUN, RUN))
      const path = join(packDir(OTHER), RESTORE_FILE)
      const kept = JSON.stringify({
        formatVersion: 1, scopeKey: scopeKey(OTHER), option: 'default', chains: [RUN], startedAt: 1, state: 'completed', completedAt: 1,
        items: [], dreamOps: [], indexUndo: [], recovered: [], findings: [{ kind: 'conflict', summary: '说法矛盾', memoryIds: ['mem_s', 'mem_t'] }],
      })
      await writeFile(path, kept)
      await e.store.softDelete({ id: 'mem_s' }, { at: GLOBAL })
      const fault = await breakDirectory(join(root, workspaceDirName(OTHER_WS)))
      const isHit = await readdir(join(root, workspaceDirName(OTHER_WS))).then(() => false, () => true)
      const body = ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_s', layer: GLOBAL }))
      return {
        isHit,
        expectKept: async () => { expect(await readFile(path, 'utf8')).toBe(kept) },
        expectReported: () => { expect(body.isPartial).toBe(true) },
        after: { rest: async () => {
          await fault.restore()
          expect((await e.store.get('mem_s', GLOBAL))).toBeUndefined()
          expect((await e.store.get('mem_s', OTHER))?.content).toBe('原文')
        } },
      }
    },
  },
  ...([['retype', '改名'], ['forget', '删除']] as const).map(([action, what]): UnreadableEntry => ({
    entry: `${what}一个类型，处理这一类的全部记忆`, fault: '其中一条的文件读取失败',
    async run() {
      const e = env()
      for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id, type: 'client' }))
      const { filePath } = (await e.store.locate('mem_b', GLOBAL))!
      const command = action === 'retype' ? { cmd: 'migrate-type', from: 'client', action, to: 'customer' } as const : { cmd: 'migrate-type', from: 'client', action } as const
      const fault = failRead(filePath, Infinity)
      const result = await e.run(command)
      const isHit = fault.failed > 0
      await fault.restore()
      const now = async (id: string) => { const r = await e.store.get(id, GLOBAL); return [r?.type, r?.status] }
      const DONE = action === 'retype' ? ['customer', 'active'] : ['client', 'deleted']
      return {
        isHit,
        expectKept: async () => { expect(await now('mem_b')).toEqual(['client', 'active']) },
        expectReported: () => { expect(err(result).detail).toBe(`1 处没处理成功，可以重试：${join(root, GLOBAL_DIR)} 里有 1 个文件读不出`) },
        after: { redone: async () => {
          expect(await now('mem_a')).toEqual(DONE)
          ok(await e.run(command))
          expect(await now('mem_b')).toEqual(DONE)
        } },
      }
    },
  })),
]
