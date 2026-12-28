import { expect } from 'vitest'
import { readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { conflictFingerprint } from '../../../../src/governance/decisions.ts'
import type { PendingDecision } from '../../../../src/governance/schema.ts'
import type { MemoryRecord } from '../../../../src/record-schema.ts'
import type { Scope } from '../../../../src/scope.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, STATE_DIR } from '../../../../src/storage/paths.ts'
import { executeForget } from '../../../../src/tools/forget.ts'
import { refOf } from '../../../helpers/gui-command-edits.ts'
import { NOW, SESSION_WS, env, ok, root, seedPair } from '../../../helpers/gui-command-env.ts'
import { record } from '../../../helpers/record.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../../../helpers/read-faults.ts'
import { FAKE_SECRET } from '../../../helpers/secrets.ts'
import type { UnreadableEntry } from './entry.ts'

// 删掉记忆之后，从待决账本里清掉指向它的条目：有条目读不出时，读得出的照清，读不出的留着、说出来。

const GLOBAL: Scope = { kind: 'global' }
type Env = ReturnType<typeof env>
const expectLogged = (logged: string[], text: string) => { expect(logged).toContainEqual(expect.stringContaining(text)) }
const entryPath = (id: string) => join(root, STATE_DIR, 'pending', `${id}.json`)
const verdictAt = (id: string) => (path: string) => path === entryPath(id) && (JSON.parse(readFileSync(path, 'utf8')) as PendingDecision).settled !== undefined
const left = (what: string) => `待处理账本有条目读不出，指向记忆 ${what} 的条目可能没清掉`

/** 指向 memoryId 的一条未决条目：另一方不存在，只用来看它清没清。 */
const cardOn = async (e: Env, memoryId: string) => (await e.decisions.upsert({ memoryIds: [memoryId, `${memoryId}_z`], workspaces: ['global', 'global'], summary: `${memoryId} 的另一张卡`, fingerprint: `fp-${memoryId}` }, 3)).entry.id
/** 从读它第 nth 次起，这条条目读取失败 times 次。 */
function breakAt(id: string, nth: number, times = Infinity) {
  let reads: FailingRead | undefined
  breakMidway({ read: entryPath(id), nth }, () => (reads = failRead(entryPath(id), times)))
  return () => (reads?.failed ?? 0) > 0
}
async function archived(e: Env) {
  await e.store.create(record({ id: 'mem_a' }))
  await e.store.softDelete({ id: 'mem_a' }, { at: GLOBAL })
}
const forget = (e: Env) => executeForget({ ids: ['mem_a'], reason: '用户要求' }, { workspacePath: SESSION_WS }, { store: e.store, decisions: e.decisions, snapshots: e.snapshots, now: () => NOW })

/** mem_a、mem_b 这一对挂着的一张卡。 */
async function pairCard(e: Env, kind: 'conflict' | 'missed-change') {
  await e.decisions.remove((await seedPair(e)).id)
  const pair = [await e.store.get('mem_a'), await e.store.get('mem_b')] as MemoryRecord[]
  const { entry } = await e.decisions.upsert({ kind, memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 2)
  return entry.id
}

export const LEDGER_CLEANUP_ENTRIES: UnreadableEntry[] = [
  {
    entry: '彻底删除最近删除里的一条，先清靠它的快照撤销的条目', fault: '有一条条目这时读取失败一次',
    async run(logged) {
      const e = env()
      await archived(e)
      const { entry } = await e.decisions.upsert({ kind: 'overflow', memoryIds: [], summary: '超出上限', fingerprint: '1' }, 1)
      const isHit = breakAt(entry.id, 1, 1)
      const result = await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: GLOBAL })
      return {
        isHit: isHit(),
        expectKept: async () => { expect((await e.decisions.list()).map(d => d.id)).toEqual([entry.id]) },
        expectReported: () => {
          expect(ok(result)).toMatchObject({ isPartial: true })
          expectLogged(logged(), '彻底删除有地方没处理到：待处理账本有条目读不出')
        },
        after: { rest: async () => { expect(await e.store.get('mem_a')).toBeUndefined() } },
      }
    },
  },
  {
    entry: '彻底删除最近删除里的一条，清指向它的条目', fault: '指向它的条目这时读取失败',
    async run(logged) {
      const e = env()
      await archived(e)
      const id = await cardOn(e, 'mem_a')
      const isHit = breakAt(id, 2)
      const result = await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: GLOBAL })
      const hit = isHit()
      await clearReadFaults()
      return {
        isHit: hit,
        expectKept: async () => { expect((await e.decisions.list()).map(d => d.id)).toEqual([id]) },
        expectReported: () => {
          expect(ok(result)).toMatchObject({ isPartial: true })
          expectLogged(logged(), left('mem_a'))
        },
        after: { rest: async () => { expect(await e.store.get('mem_a')).toBeUndefined() } },
      }
    },
  },
  {
    entry: '遗忘含密钥的一条，清指向它的条目', fault: '其中一条条目读取失败',
    async run(logged) {
      const e = env()
      await e.store.create(record({ id: 'mem_a', content: FAKE_SECRET.sk }))
      const id = await cardOn(e, 'mem_a')
      const { entry: other } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_y'], workspaces: ['global', 'global'], summary: '读得出的一张', fingerprint: 'fp-y' }, 4)
      const isHit = breakAt(id, 1)
      const result = await forget(e)
      const hit = isHit()
      await clearReadFaults()
      return {
        isHit: hit,
        expectKept: async () => { expect((await e.decisions.list()).map(d => d.id)).toEqual([id]) },
        expectReported: () => {
          expect(result.message).toContain('待处理账本有条目读不出，里面可能还有原文')
          expect(result.message).not.toContain('不可恢复')
          expectLogged(logged(), left('mem_a'))
        },
        after: { rest: async () => {
          expect(result).toMatchObject({ ok: true, hardDeleted: ['mem_a'], clearedDecisions: 1 })
          expect(await e.decisions.get(other.id)).toBeUndefined()
        } },
      }
    },
  },
  {
    entry: '遗忘一条，清指向它的条目', fault: '条目读取失败',
    async run(logged) {
      const e = env()
      await e.store.create(record({ id: 'mem_a' }))
      const id = await cardOn(e, 'mem_a')
      const isHit = breakAt(id, 1)
      const result = await forget(e)
      const hit = isHit()
      await clearReadFaults()
      return {
        isHit: hit,
        expectKept: async () => { expect((await e.decisions.list()).map(d => d.id)).toEqual([id]) },
        expectReported: () => expectLogged(logged(), left('mem_a')),
        // 软删可以恢复，没有「只做成一部分」：结果照旧
        after: { rest: async () => {
          expect(result).toMatchObject({ ok: true, forgotten: ['mem_a'], hardDeleted: [], leftovers: [] })
          expect(result.message).not.toContain('读不出')
        } },
      }
    },
  },
  {
    entry: '用新的替换旧的，清指向旧的那条的条目', fault: '条目读取失败',
    async run(logged) {
      const e = env()
      const cardId = await pairCard(e, 'missed-change')
      const id = await cardOn(e, 'mem_a')
      let reads: FailingRead | undefined
      breakMidway({ written: verdictAt(cardId) }, () => (reads = failRead(entryPath(id), Infinity)))
      const result = await e.run({ cmd: 'resolve', decisionId: cardId, verdict: 'as-versions', current: 'mem_b' })
      const isHit = (reads?.failed ?? 0) > 0
      await clearReadFaults()
      return {
        isHit,
        expectKept: async () => { expect((await e.decisions.list()).map(d => d.id)).toEqual([id]) },
        expectReported: () => expectLogged(logged(), left('mem_a')),
        after: { rest: async () => {
          ok(result)
          expect((await e.decisions.listSettled()).map(d => d.id)).toEqual([cardId])
        } },
      }
    },
  },
  {
    entry: '合并两条，清指向删掉那条的条目', fault: '条目读取失败',
    async run(logged) {
      const e = env()
      await e.decisions.remove((await seedPair(e)).id)
      const id = await cardOn(e, 'mem_b')
      const isHit = breakAt(id, 1)
      const result = await e.run({
        cmd: 'merge-memories', memories: [await refOf(e, 'mem_a', GLOBAL), await refOf(e, 'mem_b', GLOBAL)], content: '合并稿', name: '合并后', summary: '合并后的摘要', tags: [],
      })
      const hit = isHit()
      await clearReadFaults()
      return {
        isHit: hit,
        expectKept: async () => { expect((await e.decisions.list()).map(d => d.id)).toEqual([id]) },
        expectReported: () => expectLogged(logged(), left('mem_b')),
        after: { rest: async () => { expect(ok(result)).toMatchObject({ memoryIds: ['mem_a', 'mem_b'] }) } },
      }
    },
  },
  {
    entry: '采纳融合建议结清之后，清靠快照撤销的条目', fault: '被删的那条已被别处彻底删除，有一条条目这时读取失败一次',
    async run(logged) {
      const e = env({ llm: { complete: async () => JSON.stringify({ action: 'merge', content: '融合稿', summary: '融合后的摘要', name: '融合后', tags: [], reason: '两条各有适用范围' }) } })
      const cardId = await pairCard(e, 'conflict')
      const { entry } = await e.decisions.upsert({ kind: 'overflow', memoryIds: [], summary: '超出上限', fingerprint: '1' }, 1)
      ok(await e.run({ cmd: 'suggest', decisionId: cardId }))
      const suggestionId = (await e.decisions.get(cardId))!.suggestion!.id
      let isHit = () => false
      breakMidway({ written: verdictAt(cardId) }, () => {
        const dir = join(root, GLOBAL_DIR, ARCHIVE_DIR)
        for (const name of readdirSync(dir).filter(n => n.endsWith('.md'))) rmSync(join(dir, name))
        // 结清末尾清过期条目时先读一次
        isHit = breakAt(entry.id, 2, 1)
        return { restore: async () => {} }
      })
      const result = await e.run({ cmd: 'apply-proposal', decisionId: cardId, suggestionId })
      return {
        isHit: isHit(),
        expectKept: async () => { expect((await e.decisions.list()).map(d => d.id)).toEqual([entry.id]) },
        expectReported: () => expectLogged(logged(), left('mem_b')),
        after: { rest: async () => {
          ok(result)
          expect((await e.store.get('mem_a'))?.content).toBe('融合稿')
        } },
      }
    },
  },
]
