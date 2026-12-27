import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { env, ok, root, seedPair } from '../helpers/gui-command-env.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'

// 采纳融合建议：两条记忆已经改好，结账途中账本条目或刚写下的记忆才读不出。不能当成没有回执、记忆不在了，把撤销入口清掉。
// 走界面命令，真实目录。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(() => clearReadFaults())

const quiet = { info() {}, warn() {}, error() {} }
const PENDING = () => join(root, STATE_DIR, 'pending')
interface EntryFile { changes?: unknown[]; settled?: { verdict: string } }
const entryAt = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as EntryFile
const contentOf = (e: ReturnType<typeof env>, id: string) => e.store.get(id).then(r => [r?.content, r?.status])

/** 一对全局记忆挂着冲突卡和融合建议；mem_a、mem_b 另外各有一条以前处理留下的撤销记录。 */
async function suggested() {
  const llm: SemanticLlm = { model: 'stub', complete: async () => JSON.stringify({ action: 'merge', content: '融合稿', summary: '融合后的摘要', name: '融合后', tags: [], reason: '两条各有适用范围' }) }
  const e = env({ llm, log: quiet })
  await seedPair(e)
  const pair = [await e.store.get('mem_a'), await e.store.get('mem_b')] as MemoryRecord[]
  for (const r of pair) await e.decisions.addLinkChange(r, { added: { related: ['mem_c'], premises: [] }, workspace: 'global', origin: { sessionId: 's1', callId: 'c1' } }, e.clock.now, `pd_before_${r.id}`)
  const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 2)
  ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
  return { e, cardId: entry.id, suggestionId: (await e.decisions.get(entry.id))!.suggestion!.id }
}
type Seeded = Awaited<ReturnType<typeof suggested>>
const adopt = ({ e, cardId, suggestionId }: Seeded) => e.run({ cmd: 'apply-proposal', decisionId: cardId, suggestionId })

it('都读得出时：采纳之后这次的撤销记录和以前的两条都在', async () => {
  const s = await suggested()
  ok(await adopt(s))
  const settled = await s.e.decisions.listSettled()
  expect(settled.map(d => d.id).sort()).toEqual([s.cardId, 'pd_before_mem_a', 'pd_before_mem_b'].sort())
  expect(settled.find(d => d.id === s.cardId)?.changes?.map(c => c.memoryId)).toEqual(['mem_a', 'mem_b'])
})

describe('两条都写下、两份回执都记进整理记录之后，这条整理记录读不出', () => {
  /** isCardBroken：冲突卡从同一刻起也读不出，结不了账。 */
  async function run(isCardBroken: boolean) {
    const s = await suggested()
    const cardPath = join(PENDING(), `${s.cardId}.json`)
    const reads: FailingRead[] = []
    let runPath = ''
    const isRunComplete = (path: string) => {
      if (!path.startsWith(PENDING()) || !path.endsWith('.json') || path === cardPath || entryAt(path).changes?.length !== 2) return false
      runPath = path
      return true
    }
    const midway = breakMidway({ written: isRunComplete }, () => {
      reads.push(failRead(runPath, Infinity), ...(isCardBroken ? [failRead(cardPath, Infinity)] : []))
      return reads[0]!
    })
    const result = await adopt(s)
    const failed = reads.map(r => r.failed)
    await clearReadFaults()
    const receipts = (await s.e.decisions.listSettled()).map(d => d.changes?.map(c => c.memoryId) ?? [])
    return { result, isBroken: midway.isBroken(), failed, receipts, a: await contentOf(s.e, 'mem_a'), b: await contentOf(s.e, 'mem_b') }
  }

  it('前提：两条都写成了，之后读整理记录失败过；冲突卡读得出时命令报成功', async () => {
    const r = await run(false)
    expect(r.isBroken).toBe(true)
    expect(r.failed[0]).toBeGreaterThan(0)
    expect(r.result.ok).toBe(true)
    expect([r.a, r.b]).toEqual([['融合稿', 'active'], ['用 npm', 'deleted']])
  })

  it.fails('账上还有一条带着这两处改动的回执', async () => {
    expect((await run(false)).receipts).toContainEqual(['mem_a', 'mem_b'])
  })

  it('前提：冲突卡也读不出、结不了账时，两处改动都没退回去', async () => {
    const r = await run(true)
    expect(r.isBroken).toBe(true)
    expect(r.failed).toHaveLength(2)
    expect(r.failed.every(n => n > 0)).toBe(true)
    expect([r.a, r.b]).toEqual([['融合稿', 'active'], ['用 npm', 'deleted']])
  })

  it.fails('结不了账又没退回去：结果说只做成一部分，不报成什么都没做的失败', async () => {
    expect((await run(true)).result).toMatchObject({ ok: true, isPartial: true })
  })
})

describe.each([
  ['改成融合稿的那条', 'mem_a', () => join(root, GLOBAL_DIR)],
  ['软删的那条', 'mem_b', () => join(root, GLOBAL_DIR, ARCHIVE_DIR)],
] as const)('冲突卡结清之后，%s读不出', (_what, id, dirOf) => {
  async function run() {
    const s = await suggested()
    const cardPath = join(PENDING(), `${s.cardId}.json`)
    let reads: FailingRead | undefined
    const midway = breakMidway({ written: path => path === cardPath && entryAt(path).settled?.verdict === 'plan-applied' }, async () => {
      for (const name of (await readdir(dirOf())).filter(n => n.endsWith('.md'))) {
        const path = join(dirOf(), name)
        if ((await readFile(path, 'utf8')).includes(`id: ${id}`)) reads = failRead(path, Infinity)
      }
      return reads!
    })
    const result = await adopt(s)
    const failed = reads?.failed ?? 0
    await midway.restore()
    return { s, result, isBroken: midway.isBroken(), failed, ids: (await s.e.decisions.listSettled()).map(d => d.id), left: await contentOf(s.e, id) }
  }

  it('前提：结清之后读它失败过；命令报成功，这条记忆其实还在', async () => {
    const r = await run()
    expect(r.isBroken).toBe(true)
    expect(r.failed).toBeGreaterThan(0)
    expect(r.result.ok).toBe(true)
    expect(r.left).toEqual(id === 'mem_a' ? ['融合稿', 'active'] : ['用 npm', 'deleted'])
  })

  it.fails('这次采纳的撤销记录还在', async () => {
    const r = await run()
    expect(r.ids).toContain(r.s.cardId)
  })

  // 软删的那条按软删清账，本来就只清未决条目：以前的撤销记录现在就留得住
  const check = id === 'mem_a' ? it.fails : it
  check('以前处理留下的撤销记录也还在', async () => {
    expect((await run()).ids).toContain(`pd_before_${id}`)
  })
})
