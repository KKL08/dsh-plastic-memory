import { expect, onTestFinished } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdviceIgnoreStore } from '../../../../src/governance/advice-ignores.ts'
import { SnapshotStore } from '../../../../src/governance/snapshots.ts'
import type { SemanticLlm } from '../../../../src/governance/semantic-scan.ts'
import { checkupKey } from '../../../../src/gui/contract.ts'
import { DerivedIndex } from '../../../../src/storage/derived-index.ts'
import { FileTable } from '../../../../src/storage/file-table.ts'
import type { CheckupRecord, RecallStats } from '../../../../src/storage/schema.ts'
import { DREAM_SNAPSHOTS_DIR, GLOBAL_DIR, SNAPSHOTS_DIR, STATE_DIR, WORKSPACE_MARKER } from '../../../../src/storage/paths.ts'
import { RECALL_STATS_FILE } from '../../../../src/storage/sidecar.ts'
import { UNSORTED_TITLE, readIndex } from '../../../../src/topic-index.ts'
import { NOW, OTHER_WS, SESSION_WS, env, ok, root } from '../../../helpers/gui-command-env.ts'
import { InMemoryKvTable } from '../../../helpers/in-memory-kv.ts'
import { linkProjectOutside } from '../../../helpers/linked-project.ts'
import { record } from '../../../helpers/record.ts'
import { FAKE_SECRET } from '../../../helpers/secrets.ts'
import { breakDirectory, breakMidway, failRead } from '../../../helpers/read-faults.ts'
import type { UnreadableEntry } from './entry.ts'

// 侧表（.state/ 下的召回统计、体检记录、忽略表、快照）和记忆梦境快照包的文件读取失败时，会改写它们的入口。

const GLOBAL = { kind: 'global' } as const
const hashed = (key: string) => createHash('sha1').update(key).digest('hex')
const expectLogged = (logged: string[], text: string) => { expect(logged).toContainEqual(expect.stringContaining(text)) }

/** 两条召回过一次的记忆，统计文件从此刻起读取失败。 */
async function recalled() {
  const e = env()
  for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id }))
  await e.store.markRecalled(['mem_a', 'mem_b'], 100)
  const path = join(root, STATE_DIR, RECALL_STATS_FILE)
  const rows = async () => JSON.parse(await readFile(path, 'utf8')) as Record<string, { recallCount: number }>
  const before = await rows()
  const fault = failRead(path, Infinity)
  const expectKept = async () => {
    await fault.restore()
    expect(await rows()).toEqual(before)
  }
  return { e, rows, fault, expectKept }
}

/** 三份含同一条记忆的快照；按列举顺序的第一份列举时读得出，第 nth 次读之前开始读取失败。 */
async function snapshotted(content: string, nth: number) {
  const e = env()
  const memory = record({ id: 'mem_s', content })
  await e.store.create(memory)
  const ids: string[] = []
  for (const description of ['甲', '乙', '丙']) ids.push((await e.snapshots.capture({ operation: 'manual', description, records: [memory] }, NOW - 1)).id)
  const [failing, ...others] = ids.sort()
  const path = join(root, STATE_DIR, SNAPSHOTS_DIR, `${failing}.json`)
  const breakLater = () => breakMidway({ read: path, nth }, () => failRead(path, Infinity))
  const contents = async (of: readonly string[]) => (await Promise.all(of.map(async id => (await e.snapshots.get(id))?.data.map(r => r.content) ?? []))).flat()
  return { e, failing: failing!, others, breakLater, contents }
}

const PRIOR: CheckupRecord = { id: 'global', completed: { startedAt: 1, completedAt: 2, by: 'manual' }, organizedAt: 3 }
/** 全局的体检记录已有内容，从此刻起读取失败。 */
async function checkedUp(llm: SemanticLlm) {
  const e = env({ llm })
  await e.store.create(record({ id: 'mem_a', name: '发版步骤' }))
  await e.sidecar.checkups.put('global', PRIOR)
  const breakRecord = () => failRead(join(root, STATE_DIR, 'checkups', `${hashed('global')}.json`), Infinity)
  return { e, breakRecord, recordNow: () => e.sidecar.checkups.get('global') }
}

export const SIDE_TABLE_ENTRIES: UnreadableEntry[] = [
  {
    entry: '记召回，改写召回统计', fault: '统计文件读取失败',
    async run(logged) {
      const { e, rows, fault, expectKept } = await recalled()
      await e.store.markRecalled(['mem_a'], 200)
      return {
        isHit: fault.failed > 0, expectKept,
        expectReported: () => expectLogged(logged(), '召回统计更新失败'),
        after: { redone: async () => {
          await e.store.markRecalled(['mem_a'], 200)
          expect((await rows()).mem_a?.recallCount).toBe(2)
          expect((await rows()).mem_b?.recallCount).toBe(1)
        } },
      }
    },
  },
  {
    entry: '新建记忆，往召回统计里加一行', fault: '统计文件读取失败',
    async run(logged) {
      const { e, fault, expectKept } = await recalled()
      await e.store.create(record({ id: 'mem_new', content: '新建的' }))
      return {
        isHit: fault.failed > 0, expectKept,
        expectReported: () => expectLogged(logged(), '召回统计这次没记上'),
        after: { rest: async () => { expect((await e.store.get('mem_new'))?.content).toBe('新建的') } },
      }
    },
  },
  {
    entry: '彻底删除含密钥的记忆，给快照脱敏', fault: '一份快照改之前读取失败',
    async run(logged) {
      const { e, failing, others, breakLater, contents } = await snapshotted(FAKE_SECRET.sk, 2)
      const fault = breakLater()
      const body = ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_s' }))
      const isHit = fault.isBroken()
      await fault.restore()
      return {
        isHit,
        expectKept: async () => { expect(await contents([failing])).toEqual([FAKE_SECRET.sk]) },
        expectReported: () => {
          expect(body.isPartial).toBe(true)
          expectLogged(logged(), `快照 ${failing} 读不出`)
        },
        after: { rest: async () => {
          expect(body.memoryIds).toEqual(['mem_s'])
          expect(await e.store.copiesOf('mem_s')).toEqual([])
          expect(await contents(others)).not.toContain(FAKE_SECRET.sk)
        } },
      }
    },
  },
  {
    entry: '彻底删除最近删除里的一条，从快照里清掉它', fault: '一份快照改之前读取失败',
    async run(logged) {
      // 命令列一遍快照，之后逐份重读
      const { e, failing, breakLater, contents } = await snapshotted('原文', 2)
      await e.store.softDelete({ id: 'mem_s' }, { at: GLOBAL })
      const fault = breakLater()
      const body = ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_s', layer: GLOBAL }))
      const isHit = fault.isBroken()
      await fault.restore()
      return {
        isHit,
        expectKept: async () => { expect(await contents([failing])).toEqual(['原文']) },
        expectReported: () => {
          expect(body.isPartial).toBe(true)
          expectLogged(logged(), `快照 ${failing} 读不出`)
        },
        after: { rest: async () => {
          expect(body.memoryIds).toEqual(['mem_s'])
          expect(await e.store.copiesOf('mem_s')).toEqual([])
          expect((await e.snapshots.list()).map(s => s.id)).toEqual([failing])
        } },
      }
    },
  },
  {
    entry: '彻底删除之后，从记忆梦境的快照包里清掉它', fault: '放这个范围快照包的目录是断掉的链接',
    async run() {
      const e = env({ withDreams: true, dreamSnapshots: {} })
      await e.store.create(record({ id: 'mem_s', content: '原文' }))
      await e.store.writeSection(() => e.dreamSnapshots!.begin(GLOBAL, 'run_1', 'run_1'))
      await e.dreamSnapshots!.take(GLOBAL, 'run_1')
      await e.store.softDelete({ id: 'mem_s' }, { at: GLOBAL })
      const dir = join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, hashed('global'))
      const before = await readFile(join(dir, 'run_1.tgz'))
      const fault = await breakDirectory(dir)
      const body = ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_s', layer: GLOBAL }))
      return {
        isHit: await readFile(join(dir, 'run_1.tgz')).then(() => false, () => true),
        expectKept: async () => {
          await fault.restore()
          expect(await readFile(join(dir, 'run_1.tgz'))).toEqual(before)
        },
        expectReported: () => { expect(body.isPartial).toBe(true) },
        after: { rest: async () => { expect(await e.store.copiesOf('mem_s')).toEqual([]) } },
      }
    },
  },
  {
    entry: '按快照恢复收尾，撤回途中被彻底删除的', fault: '记忆写回之后快照读取失败',
    async run(logged) {
      const e = env()
      const memory = record({ id: 'mem_s', content: '拍快照时的正文' })
      await e.store.create(memory)
      const snapshot = await e.snapshots.capture({ operation: 'manual', description: '甲', records: [memory] }, NOW - 1)
      await e.store.softDelete({ id: 'mem_s' }, { at: GLOBAL })
      const path = join(root, STATE_DIR, SNAPSHOTS_DIR, `${snapshot.id}.json`)
      const fault = breakMidway({ written: p => p.startsWith(join(root, GLOBAL_DIR)) && p.endsWith('.md') }, () => failRead(path, Infinity))
      const outcome = await new SnapshotStore(e.sidecar.snapshots).restore(snapshot, undefined, e.store, { target: 'exact', overwrite: false, now: () => NOW })
      const isHit = fault.isBroken()
      await fault.restore()
      const expectKept = async () => { expect(await e.store.get('mem_s')).toMatchObject({ status: 'active', content: '拍快照时的正文' }) }
      return {
        isHit, expectKept,
        expectReported: () => expectLogged(logged(), '分不清恢复途中有没有记忆被彻底删除，这次不撤回刚写入的记忆'),
        after: { rest: async () => { expect(outcome).toEqual({ restored: ['mem_s'], skipped: [], redacted: [], isSettled: false }) } },
      }
    },
  },
  {
    entry: '整理主题索引，在体检记录里记下整理时间', fault: '体检记录读取失败',
    async run(logged) {
      const assign = { op: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版', about: '发版的步骤。' }
      const replies = [JSON.stringify({ operations: [assign] })]
      const { e, breakRecord, recordNow } = await checkedUp({ complete: async () => replies.shift() ?? '{"operations":[]}' })
      const fault = breakRecord()
      const body = ok(await e.run({ cmd: 'organize-index', scope: GLOBAL }))
      const isHit = fault.failed > 0
      await fault.restore()
      return {
        isHit,
        expectKept: async () => { expect(await recordNow()).toEqual(PRIOR) },
        expectReported: () => expectLogged(logged(), '记不下整理主题索引的时间'),
        after: { redone: async () => {
          // 索引第一次就整理好了，只有时间没记下
          expect(body).toMatchObject({ organized: { applied: 1, skipped: 0 } })
          expect(readIndex((await e.store.readIndex(GLOBAL))!).topics.map(t => t.name)).toEqual(['发版'])
          ok(await e.run({ cmd: 'organize-index', scope: GLOBAL }))
          expect(await recordNow()).toEqual({ ...PRIOR, organizedAt: NOW })
        } },
      }
    },
  },
  {
    entry: '体检做完，写完成记录和最近一次结果', fault: '其中一个范围的体检记录读取失败',
    async run(logged) {
      const { e, breakRecord, recordNow } = await checkedUp({ complete: async () => '{"findings":[]}' })
      await e.store.create(record({ id: 'mem_w', scope: 'workspace', workspacePath: OTHER_WS }))
      const fault = breakRecord()
      ok(await e.run({ cmd: 'scan' }))
      const isHit = fault.failed > 0
      await fault.restore()
      return {
        isHit,
        expectKept: async () => { expect(await recordNow()).toEqual(PRIOR) },
        expectReported: () => expectLogged(logged(), '记不下体检的结果'),
        after: { redone: async () => {
          // 另一个范围第一次就记下了
          const other = await e.sidecar.checkups.get(checkupKey({ kind: 'workspace', workspacePath: OTHER_WS }))
          expect(other).toMatchObject({ completed: { completedAt: NOW }, lastResult: { completedAt: NOW } })
          ok(await e.run({ cmd: 'scan' }))
          expect(await recordNow()).toMatchObject({ organizedAt: PRIOR.organizedAt, completed: { completedAt: NOW }, lastResult: { completedAt: NOW } })
        } },
      }
    },
  },
  {
    entry: '体检之后生成处理建议，把用量补记到最近一次结果上', fault: '体检记录在生成时开始读取失败',
    async run(logged) {
      let fault: ReturnType<typeof failRead> | undefined
      const e = env({ withSuggestions: true, log: console, llm: { complete: async (input, _signal, onUsage) => {
        if (!input.system.includes('两条互相矛盾的记忆')) {
          onUsage?.(100)
          return JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: '说法矛盾', suggestedAction: '请裁决' }] })
        }
        fault = failRead(join(root, STATE_DIR, 'checkups', `${hashed('all')}.json`), Infinity)
        onUsage?.(30)
        return JSON.stringify({ action: 'keep-a', reason: '以 A 为准' })
      } } })
      for (const [id, content] of [['mem_a', '用 pnpm'], ['mem_b', '用 npm']] as const) await e.store.create(record({ id, name: id, content }))
      ok(await e.run({ cmd: 'scan' }))
      await e.suggestions!.whenIdle()
      const isHit = fault !== undefined && fault.failed > 0
      await fault?.restore()
      return {
        isHit,
        expectKept: async () => { expect((await e.sidecar.checkups.get('all'))?.lastResult?.usageTokens).toBe(100) },
        expectReported: () => expectLogged(logged(), '处理建议的用量没补记到体检结果上'),
        after: { rest: async () => { expect((await e.decisions.list()).map(d => d.suggestion?.action)).toEqual(['keep-a']) } },
      }
    },
  },
  {
    entry: '改记忆梦境的默认开关，逐个项目推进开关代次', fault: '查过开关表读全之后，一个项目的记录读取失败',
    async run(logged) {
      const e = env({ withDreams: true, log: console })
      const project = { kind: 'workspace', workspacePath: OTHER_WS } as const
      const setDefault = (enabled: boolean) => e.run({ cmd: 'set-dreams', scope: { kind: 'all' }, enabled })
      ok(await setDefault(true))
      ok(await e.run({ cmd: 'set-session-review', scope: project, enabled: true }))
      const before = await e.sidecar.dreams.get(OTHER_WS)
      const path = join(root, STATE_DIR, 'dreams', `${hashed(OTHER_WS)}.json`)
      const fault = breakMidway({ read: path, nth: 2 }, () => failRead(path))
      const outcome = await setDefault(false)
      return {
        isHit: fault.isBroken(),
        expectKept: async () => {
          await fault.restore()
          expect(await e.sidecar.dreams.get(OTHER_WS)).toEqual(before)
        },
        expectReported: () => {
          expect(ok(outcome).isPartial).toBe(true)
          expectLogged(logged(), '默认设置已经生效')
        },
        after: { redone: async () => {
          expect(ok(await setDefault(false)).isPartial).toBeUndefined()
          expect((await e.sidecar.dreams.get(OTHER_WS))?.reviewEpoch).toMatchObject({ isOn: false, allRev: 2 })
        } },
      }
    },
  },
  {
    entry: '彻底删除最近删除里的一条，从快照里清掉它换作用域之前的记录', fault: '记着同 id 的另一个项目是自己起名的链接，刚启动时标记连着三次读取失败',
    async run() {
      const e = env()
      for (const workspacePath of [SESSION_WS, OTHER_WS]) await e.store.create(record({ id: 'mem_s', scope: 'workspace', workspacePath }))
      const layer = { kind: 'workspace', workspacePath: SESSION_WS } as const
      const copies = await Promise.all([SESSION_WS, OTHER_WS].map(async workspacePath => (await e.store.locate('mem_s', { workspacePath }))!.record))
      const shot = await e.snapshots.capture({ operation: 'manual', description: '两个项目的', records: copies }, NOW)
      await e.store.softDelete({ id: 'mem_s' }, { at: layer })
      const outside = await mkdtemp(join(tmpdir(), 'pm-linked-'))
      onTestFinished(() => rm(outside, { recursive: true, force: true }))
      const marker = join(await linkProjectOutside(root, outside, OTHER_WS, 'my-project'), WORKSPACE_MARKER)
      const index = new DerivedIndex({ path: join(outside, 'derived-index.sqlite'), log: console })
      onTestFinished(() => { index.close() })
      const restarted = env({ table: new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: console, index }) })
      const fault = failRead(marker, 3)
      const body = ok(await restarted.run({ cmd: 'hard-delete', memoryId: 'mem_s', layer }))
      const isHit = fault.failed === 3
      await fault.restore()
      const left = async () => (await e.snapshots.get(shot.id))?.data ?? []
      return {
        isHit,
        expectKept: async () => { expect(await left()).toContainEqual(copies[1]) },
        expectReported: () => { expect(body.isPartial).toBe(true) },
        after: { rest: async () => {
          expect(await left()).toHaveLength(1)
          expect(await restarted.store.locate('mem_s', layer)).toBeUndefined()
        } },
      }
    },
  },
  {
    entry: '把提升候选留在本项目，顺带忽略放错层的提醒', fault: '忽略记录读取失败',
    async run(logged) {
      const e = env()
      const memory = record({ id: 'mem_m', scope: 'workspace', workspacePath: SESSION_WS, globalCandidate: true })
      await e.store.create(memory)
      const { entry } = await e.decisions.upsert({ kind: 'promote-candidate', memoryIds: ['mem_m'], summary: '候选', workspaces: [SESSION_WS], fingerprint: 'fp' }, 1)
      // 按旧内容忽略过：指纹已经对不上，留下时本该按此刻的内容重写一条
      const old = await new AdviceIgnoreStore(e.sidecar.adviceIgnores).ignore('misplaced', [{ ...memory, content: '改之前的内容' }], 1)
      const fault = failRead(join(root, STATE_DIR, 'advice-ignores', `${hashed(old.id)}.json`), Infinity)
      ok(await e.run({ cmd: 'keep-local', decisionId: entry.id }))
      const isHit = fault.failed > 0
      await fault.restore()
      return {
        isHit,
        expectKept: async () => { expect(await e.sidecar.adviceIgnores.get(old.id)).toEqual(old) },
        expectReported: () => expectLogged(logged(), '没能忽略放错层的提醒'),
        after: { rest: async () => {
          const [settled] = await e.decisions.listSettled()
          expect(settled).toMatchObject({ id: entry.id, settled: { verdict: 'keep-local' } })
          expect(settled?.settled).not.toHaveProperty('misplacedIgnore')
          expect((await e.store.get('mem_m', { workspacePath: SESSION_WS }))?.globalCandidate).not.toBe(true)
        } },
      }
    },
  },
]
