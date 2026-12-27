import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { libraryViewSchema } from '../../src/gui/contract.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { env, err, ok, seedPair } from '../helpers/gui-command-env.ts'
import { breakMidway, clearReadFaults } from '../helpers/read-faults.ts'

// 采纳融合建议、应用一批修改：看不出回执补记齐了没有时，不把整理记录当成空的移走，撤销入口留着。走界面命令，真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(async () => {
  vi.restoreAllMocks()
  await clearReadFaults()
})

const G = { kind: 'global' } as const
type Env = ReturnType<typeof env>
const contents = async (e: Env) => Promise.all(['mem_a', 'mem_b'].map(async id => e.store.get(id).then(r => [r?.content, r?.status])))
const SEEDED = [['用 pnpm', 'active'], ['用 npm', 'active']]
const quiet = { info() {}, warn() {}, error() {} }
/** 测试环境不带操作日志：日志读不出时存储答的就是 unreadable。 */
const breakJournal = (e: Env) => vi.spyOn(e.store, 'hasPendingStepChecked').mockReturnValue('unreadable')

/** 挂着冲突卡和融合建议的一对，返回采纳的那一下。 */
async function adopting() {
  const llm: SemanticLlm = { model: 'stub', complete: async () => JSON.stringify({ action: 'merge', content: '融合稿', summary: '融合后的摘要', name: '融合后', tags: [], reason: '两条各有适用范围' }) }
  const e = env({ llm, log: quiet })
  await seedPair(e)
  const pair = [await e.store.get('mem_a'), await e.store.get('mem_b')] as MemoryRecord[]
  const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 2)
  ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
  const suggestionId = (await e.decisions.get(entry.id))!.suggestion!.id
  return { e, cardId: entry.id, act: () => e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId }) }
}

/** 改 mem_a、删 mem_b 的一批，返回应用的那一下。 */
async function applying() {
  const e = env({ log: quiet })
  await seedPair(e)
  ok(await e.run({ cmd: 'refresh-views' }))
  const items = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items)
  const refOf = (id: string) => {
    const { updatedAt, digest } = items.find(m => m.id === id)!
    return { memoryId: id, layer: G, base: { updatedAt, digest: digest! } }
  }
  return { e, act: () => e.run({ cmd: 'apply-edits', ops: [
    { kind: 'edit', ...refOf('mem_a'), content: '融合稿', name: '融合后', summary: '融合后的摘要', tags: [] }, { kind: 'forget', ...refOf('mem_b') },
  ] }) }
}

describe('采纳融合建议，两条都写下之后看不出回执齐没齐', () => {
  it('不结清冲突卡，说只做成一部分，这次的改动能撤销', async () => {
    const { e, cardId, act } = await adopting()
    const journal = breakJournal(e)
    const result = ok(await act())
    expect(journal).toHaveBeenCalled()
    expect(result).toMatchObject({ isPartial: true, decisionId: expect.any(String), memoryIds: ['mem_a', 'mem_b'] })
    expect((await e.decisions.get(cardId))?.settled).toBeUndefined()
    expect(await contents(e)).toEqual([['融合稿', 'active'], ['用 npm', 'deleted']])
    journal.mockRestore()
    ok(await e.run({ cmd: 'undo', decisionId: result.decisionId! }))
    expect(await contents(e)).toEqual(SEEDED)
  })
})

describe.each([['采纳融合建议', adopting], ['应用一批修改', applying]] as const)('%s，第一条写下之后第二条被手改，已写的退回', (_what, seed) => {
  async function rolledBack(isJournalBroken: boolean) {
    const { e, act } = await seed()
    const [first, second] = [(await e.store.locate('mem_a'))!.filePath, (await e.store.locate('mem_b'))!.filePath]
    const original = await readFile(second, 'utf8')
    const midway = breakMidway({ written: path => path !== second && path.endsWith('.md') && !path.includes('/.') }, async () => {
      await writeFile(second, original.replace('用 npm', '用户手改的'))
      return { restore: async () => {} }
    })
    const journal = isJournalBroken ? breakJournal(e) : undefined
    const result = err(await act())
    expect(midway.isBroken()).toBe(true)
    expect(first).not.toBe(second)
    expect(await contents(e)).toEqual([['用 pnpm', 'active'], ['用户手改的', 'active']])
    journal?.mockRestore()
    return { result, runs: await e.decisions.listSettled() }
  }

  it('回执都齐：空的整理记录移出账本', async () => {
    const { result, runs } = await rolledBack(false)
    expect(result.code).toBe('stale')
    expect(runs).toEqual([])
  })

  it('看不出还有没有回执等着补记：结果照样说没做成，整理记录留着', async () => {
    const { result, runs } = await rolledBack(true)
    expect(result.code).toBe('stale')
    expect(runs).toMatchObject([{ kind: 'edit', changes: [] }])
  })
})
