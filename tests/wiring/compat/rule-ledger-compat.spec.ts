import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { PendingDecisionsStore, conflictFingerprint } from '../../../src/governance/decisions.ts'
import { PENDING_KINDS, type BaselineTarget, type PendingDecision } from '../../../src/governance/schema.ts'
import { SidecarStore } from '../../../src/storage/sidecar.ts'
import { record } from '../../helpers/record.ts'
import { sidecarSchemas } from '../../helpers/sidecar-schemas.ts'
import { openRelease020Decisions } from '../../helpers/release-020.ts'

// 对规则条的两个新种类和 0.2.0 共用一个账本：0.2.0 读不懂它们，跳过，不删、不改写、不收拢

const quiet = { info() {}, warn() {}, error() {} }
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-rule-compat-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const target = (ruleId: string): BaselineTarget => ({ layer: 'global', file: 'AGENTS.md', ruleId, path: '/fixture-home/.dsh/AGENTS.md' })

/** 新版写下：全局记忆 mem_g 对全局层两条规则各一条例外、对第三条一条矛盾。 */
async function seed() {
  const decisions = new PendingDecisionsStore(new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).pending)
  const g = record({ id: 'mem_g', content: '注释用中文' })
  const up = (kind: 'rule-conflict' | 'rule-exception', ruleId: string) => decisions.upsert({
    kind, memoryIds: ['mem_g'], workspaces: ['global'], baselineRef: `AGENTS.md：${ruleId}`, baselineTarget: target(ruleId), summary: '和规则不一致',
    fingerprint: conflictFingerprint([g], [ruleId]),
  }, 1)
  await up('rule-exception', 'r1')
  await up('rule-exception', 'r2')
  await up('rule-conflict', 'r3')
  const before = await decisions.list()
  expect(before.map(d => d.kind)).toEqual(['rule-exception', 'rule-exception', 'rule-conflict'])
  return { decisions, g, before }
}

describe('0.2.0 遇到对规则条的条目', () => {
  it('读账本时跳过；它的全局体检（清遗留垂直条目、挂同一条记忆的旧形状纵向冲突）和删除记忆时的清理都不动它们', async () => {
    const { decisions, g, before } = await seed()
    const warnings: string[] = []
    const old = await openRelease020Decisions({ root, warnings })
    expect(await old.list()).toEqual([])
    expect(warnings).toHaveLength(3)

    // 它的全局体检：按它的整份全局基线清遗留条目，再挂一条同一条记忆的旧形状纵向冲突（同一对的多余条目会被它收拢）
    await old.dropStaleGlobalVertical(['Instructions from: AGENTS.md\n\n别的规则'], id => (id === 'mem_g' ? g : undefined))
    const legacy = await old.upsert({ memoryIds: ['mem_g'], baselineRef: 'AGENTS.md：注释', summary: '旧形状', workspaces: ['global'], fingerprint: 'fp-old' }, 2)
    expect(legacy.created).toBe(true)
    // 删掉另一条记忆时的悬空引用清理
    await old.removeByMemoryIds(['mem_other'])

    const after = await decisions.list()
    expect(after.filter(d => d.kind === 'rule-conflict' || d.kind === 'rule-exception')).toEqual(before)
    expect(after.filter(d => d.baselineTarget === undefined).map(d => d.id)).toEqual([legacy.entry.id])
  })
})

describe('不认识新种类的读取器', () => {
  it('种类表里没有这两个新种类、也不认规则目标的读取器：解析时跳过它们，旧形状的照读', async () => {
    const { before } = await seed()
    const legacyKinds = PENDING_KINDS.filter(k => k !== 'rule-conflict' && k !== 'rule-exception') as [string, ...string[]]
    const legacySchema = z.object({ id: z.string(), kind: z.enum(legacyKinds).optional(), memoryIds: z.array(z.string()), baselineRef: z.string().optional(), summary: z.string(), firstSeenAt: z.number() })
    const legacyStore = new PendingDecisionsStore(new SidecarStore({ root, schemas: { ...sidecarSchemas, pending: legacySchema as unknown as typeof sidecarSchemas.pending }, log: quiet }).pending)
    expect(await legacyStore.list()).toEqual([])
    const plain = (await legacyStore.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '两条说法相反', fingerprint: 'fp' }, 3)).entry
    expect((await legacyStore.list()).map(d => d.id)).toEqual([plain.id])
    const fresh = new PendingDecisionsStore(new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).pending)
    expect((await fresh.list()).filter((d: PendingDecision) => d.baselineTarget !== undefined)).toEqual(before)
  })
})

describe('0.2.0 和新版同时挂同一条记忆的纵向冲突', () => {
  it('一边占着这条记忆的配对认领时另一边挂账跳过，放开后补挂上；两个方向都是', async () => {
    const decisions = new PendingDecisionsStore(new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).pending)
    const old = await openRelease020Decisions({ root, warnings: [] })
    const g = record({ id: 'mem_g', content: '注释用中文' })
    const fresh = {
      kind: 'rule-conflict' as const, memoryIds: ['mem_g'], workspaces: ['global'], baselineRef: 'AGENTS.md：r1', baselineTarget: target('r1'), summary: '和规则不一致',
      fingerprint: conflictFingerprint([g], ['r1']),
    }
    const legacy = { memoryIds: ['mem_g'], baselineRef: 'AGENTS.md：注释', summary: '旧形状', workspaces: ['global'], fingerprint: 'fp-old' }

    // 0.2.0 正在挂这条记忆的纵向冲突：新版这一次跳过，放开后补挂
    expect(await old.withPairClaim(legacy, () => decisions.upsert(fresh, 1))).toMatchObject({ isClaimed: true, value: { created: false, isSkipped: true } })
    expect(await decisions.list()).toEqual([])
    expect((await decisions.upsert(fresh, 2)).created).toBe(true)

    // 新版正在挂：0.2.0 这一次跳过，放开后补挂
    expect(await decisions.withPairClaim(fresh, () => old.upsert(legacy, 3))).toMatchObject({ isClaimed: true, value: { created: false } })
    expect((await decisions.list()).filter(d => d.baselineTarget === undefined)).toEqual([])
    expect((await old.upsert(legacy, 4)).created).toBe(true)
    expect((await decisions.list()).map(d => d.kind ?? 'conflict').sort()).toEqual(['conflict', 'rule-conflict'])
  })
})
