import { expect, onTestFinished, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CROSS_WS_ROUND, memberCopyKey } from '../../../../src/governance/checkup-plan.ts'
import { checkupKey } from '../../../../src/gui/contract.ts'
import type { MemoryRecord } from '../../../../src/record-schema.ts'
import type { Scope } from '../../../../src/scope.ts'
import { DialogueRecordStore } from '../../../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../../../src/storage/no-review.ts'
import { STATE_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../../../src/storage/paths.ts'
import { VectorBackfill } from '../../../../src/vector/backfill.ts'
import { memoryFingerprint } from '../../../../src/vector/embedding.ts'
import { VectorLayer } from '../../../../src/vector/lifecycle.ts'
import { checkupEnv, stubModel, type CheckupEnv } from '../../../helpers/checkup-env.ts'
import { NOW, SESSION_WS, env, root } from '../../../helpers/gui-command-env.ts'
import { linkProjectOutside } from '../../../helpers/linked-project.ts'
import { record } from '../../../helpers/record.ts'
import { breakDirectory, corruptFile, failRead } from '../../../helpers/read-faults.ts'
import { equalEmbeddings, writeMemoryFile } from '../../../helpers/vector.ts'
import type { UnreadableEntry } from './entry.ts'

// 体检收尾的清理、向量对账和自动体检判到期：记忆文件、项目目录、设置和体检记录读不出时，不能当成没有。

const GLOBAL: Scope = { kind: 'global' }
const P1 = '/work/one'
const P2 = '/work/two'
const projectOf = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })
const inProject = (workspacePath: string, partial: Partial<MemoryRecord> & { id: string }) => record({ ...partial, scope: 'workspace', workspacePath })
const expectLogged = (logged: readonly string[], text: string) => { expect(logged).toContainEqual(expect.stringContaining(text)) }

async function world(): Promise<CheckupEnv> {
  const e = await checkupEnv()
  onTestFinished(() => e.close())
  return e
}
/** 只弄坏类型那一行：id 行还在，解析不了。 */
const corrupt = async (e: CheckupEnv, id: string, scope: Scope) => corruptFile((await e.store.locate(id, scope))!.filePath, s => s.replace(/^type: .*$/m, 'type: ['))
const isBrokenIn = async (e: CheckupEnv, scope: Scope) => (await e.store.readRaw(scope)).quarantined.length === 1
const keysOf = (e: CheckupEnv, round: string) => (e.db.readRound(round)?.rows ?? []).map(row => row.key)

/** 两个项目各记了同一件事，全库体检挂了跨项目重复的卡；模型之后不再报。 */
async function duplicated() {
  const e = await world()
  await e.store.put(inProject(P1, { id: 'mem_p1', name: '一的包管理' }))
  await e.store.put(inProject(P2, { id: 'mem_p2', name: '二的包管理' }))
  await e.store.put(inProject(P1, { id: 'mem_other', name: '另一条' }))
  const llm = stubModel()
  llm.crossReply = JSON.stringify({ duplicates: [{ topic: '包管理器', workspaces: [P1, P2], suggestion: '提一条全局', memoryIds: ['mem_p1', 'mem_p2'], promote: 'mem_p1' }] })
  await e.scan({ llm, target: { kind: 'checkup' } })
  llm.crossReply = '{"duplicates":[]}'
  const rescan = async () => {
    e.clock.now += 1000
    await e.scan({ llm, target: { kind: 'checkup' } })
  }
  return { e, rescan }
}

/** 一个项目的一条记忆算好了向量；给了 linkName 时项目的记忆目录是叫这个名字的链接。 */
async function embedded(linkName?: string) {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(equalEmbeddings))
  onTestFinished(() => { vi.unstubAllGlobals() })
  const e = await world()
  const logs: string[] = []
  const own = inProject(P1, { id: 'mem_p' })
  await writeMemoryFile(e.memoryRoot, own)
  if (linkName !== undefined) await linkProjectOutside(e.memoryRoot, join(e.root, 'volume'), P1, linkName)
  const vectors = new VectorLayer(join(e.root, 'vectors'), async () => undefined)
  onTestFinished(() => { vectors.close() })
  vectors.configure({ enabled: true, model: 'test', baseUrl: 'https://embed.test' })
  const dialogue = { store: new DialogueRecordStore({ path: join(e.root, 'records'), log: e.deps.log! }), noReview: new NoReviewList(e.memoryRoot), isEnabled: () => false }
  // 每次新建一个：第一拍就对账，不等五分钟
  const reconcile = () => new VectorBackfill(e.store, vectors, dialogue, { warn: message => { logs.push(message) } }).advance()
  const missing = async () => (await vectors.neighbors([{ copyKey: memberCopyKey(own), fingerprint: memoryFingerprint(own) }], 1))?.missing.length
  await reconcile()
  return { e, own, logs, missing, reconcile }
}

/** 「全部」每 7 天、全局和一个项目都没体检过；dueNow 重新生成体检视图，给出到期的范围。 */
async function scheduled() {
  const e = env()
  const project = projectOf(SESSION_WS)
  await e.store.create(record({ id: 'mem_g' }))
  await e.store.create(inProject(SESSION_WS, { id: 'mem_p' }))
  await e.autoCheckups.set({ kind: 'all' }, 7)
  const file = (dir: string) => join(root, STATE_DIR, dir, `${createHash('sha1').update(checkupKey(project)).digest('hex')}.json`)
  const dueNow = async () => {
    await e.run({ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 7 })
    return (await e.readCheckupView()).scopes.filter(s => s.isDue).map(s => checkupKey(s.scope))
  }
  return { e, project, file, dueNow }
}

export const CHECKUP_ENTRIES: UnreadableEntry[] = [
  {
    entry: '体检同步提升候选，去掉不在用的记忆「留在本项目」的结论', fault: '那条记忆的文件解析不了',
    async run() {
      const e = await world()
      const scope = projectOf(P1)
      await e.store.create(inProject(P1, { id: 'mem_kept', globalCandidate: true }))
      await e.store.create(inProject(P1, { id: 'mem_other' }))
      const rescan = async () => {
        e.clock.now += 1000
        await e.scan({ llm: stubModel(), target: { kind: 'scope', scope } })
      }
      await rescan()
      await e.decisions.settle((await e.decisions.list())[0]!.id, 'keep-local', e.clock.now)
      const fault = await corrupt(e, 'mem_kept', scope)
      const isHit = await isBrokenIn(e, scope)
      await rescan()
      const verdicts = async () => (await e.decisions.listSettled()).map(d => d.settled?.verdict)
      return {
        isHit,
        expectKept: async () => {
          await fault.restore()
          expect(await verdicts()).toEqual(['keep-local'])
        },
        expectReported: () => expectLogged(e.logs, '1 条「留在本项目」的结论先留着'),
        after: { redone: async () => {
          await e.store.softDelete((await e.store.get('mem_kept', scope))!)
          await rescan()
          expect(await verdicts()).toEqual([])
        } },
      }
    },
  },
  {
    entry: '体检同步提升候选，去掉不在用的记忆「留在本项目」的结论', fault: '进程刚启动，项目的记忆目录是自己起名的链接，断了',
    async run() {
      const before = await world()
      const scope = projectOf(P1)
      await before.store.create(inProject(P1, { id: 'mem_kept', globalCandidate: true }))
      const link = await linkProjectOutside(before.memoryRoot, join(before.root, 'volume'), P1, 'my-project')
      const scan = (e: CheckupEnv) => e.scan({ llm: stubModel(), target: { kind: 'scope', scope }, currentWorkspace: P1 })
      await scan(before)
      const [open] = await before.decisions.list()
      await before.decisions.settle(open!.id, 'keep-local', before.clock.now)
      // 另开一个进程：同一个记忆根，还没认出过这条链接；账本接着用
      const e = await checkupEnv({ root: before.root })
      onTestFinished(() => e.close())
      for (const [id, entry] of await before.pending.list()) await e.pending.put(id, entry)
      const fault = await breakDirectory(link)
      await scan(e)
      const verdicts = async () => (await e.decisions.listSettled()).map(d => d.settled?.verdict)
      return {
        isHit: (await e.store.census())!.unverified.length === 1,
        expectKept: async () => { expect(await verdicts()).toEqual(['keep-local']) },
        expectReported: () => expectLogged(e.logs, '的记忆目录核实不了，1 条「留在本项目」的结论先留着'),
        after: { redone: async () => {
          await fault.restore()
          await e.store.softDelete((await e.store.get('mem_kept', scope))!)
          await scan(e)
          expect(await verdicts()).toEqual([])
        } },
      }
    },
  },
  {
    entry: '体检同步提升候选，去掉不再是候选的卡', fault: '项目的记忆目录断了',
    async run() {
      const e = await world()
      const scope = projectOf(P1)
      await e.store.create(inProject(P1, { id: 'mem_kept', globalCandidate: true }))
      const rescan = async () => {
        e.clock.now += 1000
        await e.scan({ llm: stubModel(), target: { kind: 'scope', scope }, currentWorkspace: P1 })
      }
      await rescan()
      const fault = await breakDirectory(join(e.memoryRoot, workspaceDirName(P1)))
      const isHit = (await e.store.readRaw(scope)).directoryNotes.some(n => n.code === 'dir-unreadable')
      await rescan()
      const cards = async () => (await e.decisions.list()).map(d => [d.kind, d.memoryIds])
      return {
        isHit,
        expectKept: async () => { expect(await cards()).toEqual([['promote-candidate', ['mem_kept']]]) },
        expectReported: () => expectLogged(e.logs, '的记忆目录读不全，这次不同步它的提升候选'),
        after: { redone: async () => {
          await fault.restore()
          await e.store.softDelete((await e.store.get('mem_kept', scope))!)
          await rescan()
          expect(await cards()).toEqual([])
        } },
      }
    },
  },
  {
    entry: '体检清掉一个范围里没用了的旧结论', fault: '这个范围有一条记忆解析不了',
    async run() {
      const e = await world()
      await e.store.put(record({ id: 'mem_a', name: '甲' }))
      await e.store.put(record({ id: 'mem_b', name: '乙' }))
      const llm = stubModel()
      await e.scan({ llm })
      const [before] = keysOf(e, 'global')
      const fault = await corrupt(e, 'mem_a', GLOBAL)
      const isHit = await isBrokenIn(e, GLOBAL)
      e.clock.now += 1000
      await e.scan({ llm })
      return {
        isHit,
        expectKept: async () => {
          await fault.restore()
          expect(keysOf(e, 'global')).toContain(before)
        },
        expectReported: () => expectLogged(e.logs, 'global 有读不出的记忆文件'),
        after: { redone: async () => {
          await e.store.put(record({ id: 'mem_a', name: '甲', content: '改过的正文' }))
          e.clock.now += 1000
          await e.scan({ llm })
          expect(keysOf(e, 'global')).toHaveLength(1)
          expect(keysOf(e, 'global')).not.toContain(before)
        } },
      }
    },
  },
  {
    entry: '体检清掉跨项目比较的旧结论', fault: '其中一个项目有一条记忆解析不了',
    async run() {
      const { e, rescan } = await duplicated()
      const [before] = keysOf(e, CROSS_WS_ROUND)
      const fault = await corrupt(e, 'mem_other', projectOf(P1))
      const isHit = await isBrokenIn(e, projectOf(P1))
      await rescan()
      return {
        isHit,
        expectKept: async () => {
          await fault.restore()
          expect(keysOf(e, CROSS_WS_ROUND)).toContain(before)
        },
        expectReported: () => expectLogged(e.logs, '跨项目比较的旧结论这次不清'),
        after: { redone: async () => {
          await e.store.put(inProject(P1, { id: 'mem_other', name: '另一条', summary: '改过的摘要' }))
          await rescan()
          expect(keysOf(e, CROSS_WS_ROUND)).toHaveLength(1)
          expect(keysOf(e, CROSS_WS_ROUND)).not.toContain(before)
        } },
      }
    },
  },
  {
    entry: '体检收掉成员不在用了的跨项目重复卡', fault: '一个成员的文件读取失败',
    async run() {
      const { e, rescan } = await duplicated()
      const fault = failRead((await e.store.locate('mem_p1', projectOf(P1)))!.filePath, Infinity)
      await rescan()
      const cards = async () => (await e.decisions.list()).filter(d => d.kind === 'cross-duplicate').map(d => d.memoryIds)
      return {
        isHit: fault.failed > 0,
        expectKept: async () => {
          await fault.restore()
          expect(await cards()).toEqual([['mem_p1', 'mem_p2']])
        },
        expectReported: () => expectLogged(e.logs, '说不准 mem_p1 还在不在用'),
        after: { redone: async () => {
          await e.store.softDelete((await e.store.get('mem_p1', projectOf(P1)))!)
          await rescan()
          expect(await cards()).toEqual([])
        } },
      }
    },
  },
  {
    entry: '向量对账，删掉不在了的项目的向量', fault: '项目的记忆目录是自己起名的链接，断了',
    async run() {
      const { e, own, logs, missing, reconcile } = await embedded('my-project')
      const link = join(e.memoryRoot, 'my-project')
      const before = await missing()
      const fault = await breakDirectory(link)
      await reconcile()
      return {
        isHit: before === 0 && (await e.store.census())!.unverified.length === 1,
        expectKept: async () => {
          await fault.restore()
          expect(await missing()).toBe(0)
        },
        expectReported: () => expectLogged(logs, '清单里没有的 1 个项目的向量先留着'),
        after: { redone: async () => {
          await e.store.hardDelete(own)
          await reconcile()
          expect(await missing()).toBe(1)
        } },
      }
    },
  },
  {
    entry: '判断到不到期、自动体检', fault: '这个项目仅手动的设置读取失败',
    async run(logged) {
      const { e, project, file, dueNow } = await scheduled()
      await e.autoCheckups.set(project, 'manual')
      const fault = failRead(file('auto-checkups'), Infinity)
      const due = await dueNow()
      return {
        isHit: fault.failed > 0,
        expectKept: async () => {
          await fault.restore()
          expect(due).toEqual(['global'])
          expect((await e.autoCheckups.read()).get(checkupKey(project))).toBe('manual')
        },
        expectReported: () => expectLogged(logged(), '侧表文件不可读'),
        after: { redone: async () => {
          await e.autoCheckups.set(project, 1)
          expect(await dueNow()).toEqual(['global', checkupKey(project)])
        } },
      }
    },
  },
  {
    entry: '判断到不到期、自动体检', fault: '这个项目的体检记录读取失败',
    async run(logged) {
      const { e, project, file, dueNow } = await scheduled()
      await e.checkups.complete([project], { startedAt: NOW - 1, completedAt: NOW - 1, by: 'manual' })
      const fault = failRead(file('checkups'), Infinity)
      const due = await dueNow()
      return {
        isHit: fault.failed > 0,
        expectKept: async () => {
          await fault.restore()
          expect(due).toEqual(['global'])
          expect((await e.checkups.list()).map(r => r.completed?.completedAt)).toEqual([NOW - 1])
        },
        expectReported: () => expectLogged(logged(), '侧表文件不可读'),
        after: { redone: async () => {
          e.clock.now += 7 * 86_400_000
          expect(await dueNow()).toEqual(['global', checkupKey(project)])
        } },
      }
    },
  },
  {
    entry: '向量对账，删掉不在了的项目的向量', fault: '项目的记忆目录名字以点开头，标记是空的',
    async run() {
      const { e, logs, missing, reconcile } = await embedded()
      const before = await missing()
      const dir = join(e.memoryRoot, '.moved')
      await rename(join(e.memoryRoot, workspaceDirName(P1)), dir)
      await writeFile(join(dir, WORKSPACE_MARKER), '')
      await reconcile()
      return {
        isHit: before === 0 && (await e.store.listWorkspaceDirs()).entries.length === 0,
        expectKept: async () => { expect(await missing()).toBe(0) },
        expectReported: () => expectLogged(logs, '清单里没有的 1 个项目的向量先留着'),
        after: { redone: async () => {
          await rm(dir, { recursive: true })
          await reconcile()
          expect(await missing()).toBe(1)
        } },
      }
    },
  },
  {
    entry: '全库体检收掉不在了的项目的规则条冲突', fault: '项目的记忆目录是自己起名的链接，断了',
    async run() {
      const e = await world()
      await mkdir(join(e.root, 'projects'))
      const project = join(e.root, 'projects', 'gone')
      await e.store.put(inProject(project, { id: 'mem_p' }))
      const link = await linkProjectOutside(e.memoryRoot, join(e.root, 'volume'), project, 'my-project')
      const target = { layer: 'global', file: 'AGENTS.md', ruleId: 'r1' }
      const { entry } = await e.decisions.upsert({ kind: 'rule-conflict', memoryIds: ['mem_p'], workspaces: [project], baselineRef: '注释用英文', baselineTarget: target, summary: '和规则不一致', fingerprint: 'fp' }, 1)
      const rescan = async () => {
        e.clock.now += 1000
        await e.scan({ llm: stubModel(), target: { kind: 'checkup' } })
      }
      await e.store.listWorkspaceDirs()
      const fault = await breakDirectory(link)
      await rescan()
      return {
        isHit: (await e.store.listWorkspaceDirs()).entries.length === 0,
        expectKept: async () => { expect((await e.decisions.get(entry.id))?.memoryIds).toEqual(['mem_p']) },
        expectReported: () => expectLogged(e.logs, '清单里没有的项目还有 1 条规则条冲突没处理，先留着'),
        after: { redone: async () => {
          await fault.restore()
          await rm(link)
          await rescan()
          expect(await e.decisions.get(entry.id)).toBeUndefined()
        } },
      }
    },
  },
]
