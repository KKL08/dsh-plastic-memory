import { expect } from 'vitest'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { conflictFingerprint } from '../../../../src/governance/decisions.ts'
import type { MemoryCommand } from '../../../../src/gui/contract.ts'
import type { MemoryRecord } from '../../../../src/record-schema.ts'
import type { Scope } from '../../../../src/scope.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, STATE_DIR } from '../../../../src/storage/paths.ts'
import { executeConfirm } from '../../../../src/tools/confirm.ts'
import { NOW, SESSION_WS, env, err, ok, root, seedPair } from '../../../helpers/gui-command-env.ts'
import { instructionsOf } from '../../../helpers/instructions.ts'
import { record } from '../../../helpers/record.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../../../helpers/read-faults.ts'
import type { UnreadableEntry } from './entry.ts'

// 给待处理条目记裁决的入口：条目开头读得出，记的那一刻读不出。记忆还没动的整条命令失败；记忆已经改完的照常报成功，另外说清裁决没记上。

const GLOBAL: Scope = { kind: 'global' }
const IN_WS: Scope = { kind: 'workspace', workspacePath: SESSION_WS }
type Env = ReturnType<typeof env>
const expectLogged = (logged: string[], text: string) => { expect(logged).toContainEqual(expect.stringContaining(text)) }
const entryPath = (id: string) => join(root, STATE_DIR, 'pending', `${id}.json`)
const isUnder = (...dir: string[]) => (path: string) => path.startsWith(join(root, ...dir) + sep) && path.endsWith('.md')
const verdictOf = async (e: Env, id: string) => (await e.decisions.listSettled()).find(d => d.id === id)?.settled?.verdict
const statusOf = async (e: Env, id: string) => (await e.store.get(id))?.status
const resolveWith = (e: Env, decisionId: string, verdict: 'keep-left' | 'keep-both' | 'dismiss') => executeConfirm(
  { action: 'resolve', decisionId, verdict }, { workspacePath: SESSION_WS }, { store: e.store, decisions: e.decisions, snapshots: e.snapshots, instructions: instructionsOf(), now: () => NOW },
)

/** 一对全局记忆挂着的冲突条目。 */
async function conflict(e: Env) {
  await e.decisions.remove((await seedPair(e)).id)
  const pair = [await e.store.get('mem_a'), await e.store.get('mem_b')] as MemoryRecord[]
  return (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '包管理器矛盾', fingerprint: conflictFingerprint(pair) }, 2)).entry.id
}
/** 会话所在项目里一条标成候选的记忆，和它的提升候选条目。 */
async function candidate(e: Env) {
  await e.store.create(record({ id: 'mem_c', name: '候选', scope: 'workspace', workspacePath: SESSION_WS, globalCandidate: true }))
  return (await e.decisions.upsert({ kind: 'promote-candidate', memoryIds: ['mem_c'], summary: '候选', workspaces: [SESSION_WS], fingerprint: 'fp-c' }, 1)).entry.id
}

/** 记忆还没动的几处：nth 是记裁决时第几次读这条条目。 */
const BEFORE_WRITES: Array<{ entry: string; verdict: string; nth: number; seed: (e: Env) => Promise<string>; act: (e: Env, id: string) => Promise<unknown>; expectFailed: (result: unknown) => void }> = [
  {
    entry: '忽略超限提醒，记裁决', verdict: 'dismiss', nth: 2,
    seed: async e => (await e.decisions.upsert({ kind: 'overflow', memoryIds: [], summary: '超出上限', fingerprint: '1' }, 1)).entry.id,
    act: (e, id) => e.run({ cmd: 'dismiss-overflow', decisionId: id }),
    expectFailed: (result) => { expect(err(result as Parameters<typeof err>[0])).toMatchObject({ code: 'failed' }) },
  },
  {
    entry: '忽略成员定位不了的发现，记裁决', verdict: 'dismiss', nth: 2,
    seed: async (e) => {
      await seedPair(e)
      return (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_c'], summary: '没有作用域的旧条目', fingerprint: 'fp-old' }, 1)).entry.id
    },
    act: (e, id) => resolveWith(e, id, 'dismiss').catch((error: unknown) => error),
    expectFailed: (result) => { expect(result).toBeInstanceOf(Error) },
  },
  {
    entry: '裁决两边都留，记裁决', verdict: 'keep-both', nth: 2, seed: conflict,
    act: (e, id) => resolveWith(e, id, 'keep-both').catch((error: unknown) => error),
    expectFailed: (result) => { expect(result).toBeInstanceOf(Error) },
  },
]
const beforeRows = BEFORE_WRITES.map(({ entry, verdict, nth, seed, act, expectFailed }): UnreadableEntry => ({
  entry, fault: '条目读取失败，记忆还没动',
  async run() {
    const e = env()
    const id = await seed(e)
    const memories = async () => Promise.all(['mem_a', 'mem_b'].map(memoryId => e.store.get(memoryId)))
    const before = [await memories(), await e.decisions.get(id)]
    let reads: FailingRead | undefined
    breakMidway({ read: entryPath(id), nth }, () => (reads = failRead(entryPath(id), Infinity)))
    const result = await act(e, id)
    const isHit = (reads?.failed ?? 0) > 0
    await clearReadFaults()
    return {
      isHit,
      expectKept: async () => { expect([await memories(), await e.decisions.get(id)]).toEqual(before) },
      expectReported: () => expectFailed(result),
      after: { redone: async () => {
        await act(e, id)
        expect(await verdictOf(e, id)).toBe(verdict)
      } },
    }
  },
}))

/** 记忆已经改完的几处（界面命令）：written 认得出改动落盘的那次写入。 */
const AFTER_WRITES: Array<{ entry: string; verdict: string; command: (id: string) => MemoryCommand; written: () => (path: string) => boolean; expectWritten: (e: Env) => Promise<void> }> = [
  {
    entry: '提升一条候选为全局，记裁决', verdict: 'promoted',
    command: id => ({ cmd: 'promote', decisionId: id, target: 'global' }), written: () => isUnder(GLOBAL_DIR),
    expectWritten: async (e) => { expect(await e.store.copiesOf('mem_c')).toEqual([GLOBAL]) },
  },
  {
    entry: '按记忆提升，结清已有的候选条目', verdict: 'promoted',
    command: () => ({ cmd: 'promote-memory', memoryId: 'mem_c', layer: IN_WS }), written: () => isUnder(GLOBAL_DIR),
    expectWritten: async (e) => { expect(await e.store.copiesOf('mem_c')).toEqual([GLOBAL]) },
  },
  {
    entry: '把一条候选留在本项目，记裁决', verdict: 'keep-local',
    command: id => ({ cmd: 'keep-local', decisionId: id }), written: () => path => path.endsWith('.md') && readFileSync(path, 'utf8').includes('mem_c'),
    expectWritten: async (e) => { expect((await e.store.get('mem_c', IN_WS))?.globalCandidate).not.toBe(true) },
  },
]
const afterRows = AFTER_WRITES.map(({ entry, verdict, command, written, expectWritten }): UnreadableEntry => ({
  entry, fault: '记忆改完之后条目读取失败',
  async run(logged) {
    const e = env()
    const id = await candidate(e)
    let reads: FailingRead | undefined
    breakMidway({ written: written() }, () => (reads = failRead(entryPath(id), Infinity)))
    const result = await e.run(command(id))
    const isHit = (reads?.failed ?? 0) > 0
    await clearReadFaults()
    return {
      isHit,
      expectKept: async () => { expect((await e.decisions.get(id))?.memoryIds).toEqual(['mem_c']) },
      expectReported: () => expectLogged(logged(), `待处理发现 ${id} 读不出，裁决（${verdict}）没有记上`),
      after: { rest: async () => {
        expect(ok(result)).toMatchObject({ decisionId: id, memoryIds: ['mem_c'] })
        await expectWritten(e)
      } },
    }
  },
}))

export const SETTLING_ENTRIES: UnreadableEntry[] = [
  ...beforeRows,
  ...afterRows,
  {
    entry: '按记忆提升，结清途中刚挂上的候选条目', fault: '列出它之后读取失败',
    async run(logged) {
      const e = env()
      const id = await candidate(e)
      const raced = readFileSync(entryPath(id), 'utf8')
      rmSync(entryPath(id))
      let reads: FailingRead | undefined
      // 提升写下全局那份之后，别处的体检才挂上这条候选；列账本读它一次，结清时再读
      breakMidway({ written: isUnder(GLOBAL_DIR) }, () => {
        writeFileSync(entryPath(id), raced)
        return breakMidway({ read: entryPath(id), nth: 2 }, () => (reads = failRead(entryPath(id), Infinity)))
      })
      const result = await e.run({ cmd: 'promote-memory', memoryId: 'mem_c', layer: IN_WS })
      const isHit = (reads?.failed ?? 0) > 0
      await clearReadFaults()
      return {
        isHit,
        expectKept: async () => { expect((await e.decisions.get(id))?.memoryIds).toEqual(['mem_c']) },
        expectReported: () => expectLogged(logged(), `待处理发现 ${id} 读不出，裁决（promoted）没有记上`),
        // 另记一条已结清的，这次提升照样能撤销
        after: { rest: async () => {
          const { decisionId } = ok(result)
          expect(decisionId).not.toBe(id)
          expect(await verdictOf(e, decisionId!)).toBe('promoted')
          expect(await e.store.copiesOf('mem_c')).toEqual([GLOBAL])
        } },
      }
    },
  },
  {
    entry: '裁决删掉一方，记裁决', fault: '败方删掉之后条目读取失败',
    async run(logged) {
      const e = env()
      const id = await conflict(e)
      let reads: FailingRead | undefined
      breakMidway({ written: isUnder(GLOBAL_DIR, ARCHIVE_DIR) }, () => (reads = failRead(entryPath(id), Infinity)))
      const result = await resolveWith(e, id, 'keep-left')
      const isHit = (reads?.failed ?? 0) > 0
      await clearReadFaults()
      return {
        isHit,
        expectKept: async () => { expect((await e.decisions.get(id))?.memoryIds).toEqual(['mem_a', 'mem_b']) },
        expectReported: () => {
          expect(result).toMatchObject({ kind: 'resolved', message: expect.stringContaining('这次裁决没有记上') })
          expect(result.message).toContain(id)
          expectLogged(logged(), `待处理发现 ${id} 读不出，裁决（keep-left）没有记上`)
        },
        after: { rest: async () => {
          expect(result.message).toContain('已删除败方记忆 mem_b')
          expect([await statusOf(e, 'mem_a'), await statusOf(e, 'mem_b')]).toEqual(['active', 'deleted'])
          // 条目还在，读得出之后再裁一次就记上
          expect(await resolveWith(e, id, 'keep-left')).toMatchObject({ kind: 'resolved' })
          expect(await verdictOf(e, id)).toBe('keep-left')
        } },
      }
    },
  },
]
