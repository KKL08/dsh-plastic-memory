import { describe, expect, it } from 'vitest'
import { baselineBasisOf, conflictFingerprint, suggestionBasis } from '../../src/governance/decisions.ts'
import { libraryViewSchema, type MemoryCommand } from '../../src/gui/contract.ts'
import { RELATED_RECHECK_VIA } from '../../src/tools/related-recheck.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record } from '../helpers/record.ts'
import { env, ok } from '../helpers/gui-command-env.ts'
import { instructionFixture } from '../helpers/instructions.ts'

// 界面命令上的沿关联复查信号（实验）：裁决并成版本发；改写、融合、整理所选、直接编辑、直接合并这些多半是润色，不发。
// 记忆是临时目录里的真文件，命令走真实的 /memory 处理器，钩子按接线层的写法接上、开关开着。

const BASELINE = '约定：包管理器统一用 pnpm'
/** 宿主交给体检的那份指令文本：生成建议和采纳时核对的基线都按它算。 */
const BASELINE_TEXTS = instructionFixture(BASELINE).texts
const draft = { name: '卡片名称', summary: '卡片摘要', content: '卡片正文', tags: ['卡片标签'] }

/** 两条全局状态页甲、乙，全局决定丁同时挂在两条上；开关开着。 */
async function seeded() {
  const e = env({ isRelatedRecheckOn: () => true, instructions: { global: BASELINE } })
  await e.store.create(record({ id: 'mem_a', type: 'project', name: '甲', content: '用 npm', createdAt: 1 }))
  await e.store.create(record({ id: 'mem_b', type: 'project', name: '乙', content: '用 pnpm', createdAt: 2 }))
  await e.store.create(record({ id: 'mem_d', type: 'decision', name: '丁', content: '先不迁移', related: ['mem_a', 'mem_b'] }))
  const signals = async () => (await e.decisions.list()).filter(d => d.kind === 'premise-changed' && d.via === RELATED_RECHECK_VIA)
  const get = async (id: string) => (await e.store.get(id))!
  return { e, signals, get }
}
type Seeded = Awaited<ReturnType<typeof seeded>>

/** 按卡片上的版本拼引用（界面命令用它核对）。 */
async function refOf(e: Seeded['e']) {
  ok(await e.run({ cmd: 'refresh-views' }))
  const cards = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items)
  return (id: string) => {
    const card = cards.find(c => c.id === id)!
    return { memoryId: id, layer: { kind: 'global' as const }, base: { updatedAt: card.updatedAt, digest: card.digest! } }
  }
}

describe('界面裁决', () => {
  it('并成版本：挂在旧状态那条上的决定收到一条，指向留作当前的那条', async () => {
    const { e, signals, get } = await seeded()
    const [a, b] = [await get('mem_a'), await get('mem_b')]
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: ['mem_a', 'mem_b'], summary: '换了包管理器', workspaces: ['global', 'global'], fingerprint: conflictFingerprint([a, b]) }, 1)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b' }))
    expect((await get('mem_a')).status).toBe('deleted')
    expect((await signals()).map(d => [d.memoryIds, d.workspaces])).toEqual([[['mem_d', 'mem_b'], ['global', 'global']]])
  })

  it('开关关着：并成版本照常完成，不发', async () => {
    const e = env({ isRelatedRecheckOn: () => false })
    await e.store.create(record({ id: 'mem_a', type: 'project', name: '甲', content: '用 npm', createdAt: 1 }))
    await e.store.create(record({ id: 'mem_b', type: 'project', name: '乙', content: '用 pnpm', createdAt: 2 }))
    await e.store.create(record({ id: 'mem_d', type: 'decision', name: '丁', content: '先不迁移', related: ['mem_a'] }))
    const pair = [(await e.store.get('mem_a'))!, (await e.store.get('mem_b'))!]
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: ['mem_a', 'mem_b'], summary: '换了包管理器', workspaces: ['global', 'global'], fingerprint: conflictFingerprint(pair) }, 1)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b' }))
    expect((await e.store.get('mem_a'))!.status).toBe('deleted')
    expect((await e.decisions.list()).filter(d => d.via === RELATED_RECHECK_VIA)).toEqual([])
  })
})

/** 改动正文或删掉挂着决定的状态页、但不声明改动性质的界面命令。 */
const polishing: Array<[string, (s: Seeded) => Promise<MemoryCommand>]> = [
  ['冲突改写（垂直冲突的改写方案）', async ({ e, get }) => {
    const a = await get('mem_a')
    const fingerprint = conflictFingerprint([a], BASELINE_TEXTS)
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a'], baselineRef: '约定文件', summary: '和约定矛盾', workspaces: ['global'], fingerprint }, 1)
    return { cmd: 'apply-proposal', decisionId: entry.id, proposal: {
      action: 'rewrite', reason: '按约定改', ops: [{ kind: 'edit', memoryId: 'mem_a', ...draft }],
      basis: suggestionBasis(entry, [a], baselineBasisOf(a, BASELINE_TEXTS, fingerprint)),
    } }
  }],
  ['冲突融合（保留甲改成融合稿、乙并进来）', async ({ e, get }) => {
    const pair: MemoryRecord[] = [await get('mem_a'), await get('mem_b')]
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '包管理器矛盾', workspaces: ['global', 'global'], fingerprint: conflictFingerprint(pair) }, 1)
    return { cmd: 'apply-proposal', decisionId: entry.id, proposal: {
      action: 'merge', reason: '两条各有适用范围', ops: [{ kind: 'edit', memoryId: 'mem_a', ...draft }, { kind: 'forget', memoryId: 'mem_b' }],
      basis: suggestionBasis(entry, pair),
    } }
  }],
  ['整理所选：改写一条、另一条并进来', async ({ e }) => {
    const ref = await refOf(e)
    return { cmd: 'apply-edits', ops: [{ kind: 'edit', ...ref('mem_a'), ...draft }, { kind: 'forget', ...ref('mem_b'), into: 'mem_a' }] }
  }],
  ['直接编辑', async ({ e }) => ({ cmd: 'edit-memory', ...(await refOf(e))('mem_a'), ...draft })],
  ['直接合并', async ({ e }) => {
    const ref = await refOf(e)
    return { cmd: 'merge-memories', memories: [ref('mem_a'), ref('mem_b')], ...draft }
  }],
]

describe('界面上的润色类操作不发（开关开着）', () => {
  it.each(polishing)('%s：照常写成，账本里没有沿关联的复查信号', async (_label, commandOf) => {
    const s = await seeded()
    const before = await s.get('mem_a')
    ok(await s.e.run(await commandOf(s)))
    expect(await s.get('mem_a')).not.toEqual(before)
    expect(await s.signals()).toEqual([])
  })
})
