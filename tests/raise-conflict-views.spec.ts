import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { DreamsStore } from '../src/governance/dreams-records.ts'
import { conflictFingerprint } from '../src/governance/decisions.ts'
import type { PendingDecision } from '../src/governance/schema.ts'
import { collectGlobalViews } from '../src/gui/view-writer.ts'
import { GUI_VIEW_VERSION, pendingViewSchema, RETENTION_MS, type PendingItem } from '../src/gui/contract.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { createPluginEnv, sidecarSchemas } from './helpers/plugin-env.ts'
import { record } from './helpers/record.ts'

// 处理视图里手动指出的那一对：标记、原因（建卡时存下的，不现算），以及和记忆梦境说明的关系。真实临时目录。

const NOW = 1_800_000_000_000
const GLOBAL = { kind: 'global' } as const
const WS = '/proj/a'
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-raise-views-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function world() {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, now: () => NOW })
  const e = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, now: () => NOW })
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
  return { ...e, dreams, sidecar, cache: sidecar.scanCache, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), memoryRoot: root, now: () => NOW }
}
type World = ReturnType<typeof world>

async function seed(e: World, entry: Partial<PendingDecision>, partial: Partial<MemoryRecord> = {}, workspaces = ['global', 'global']) {
  const left = record({ id: 'mem_a', name: '甲', content: '用 pnpm', ...partial })
  const right = record({ id: 'mem_b', name: '乙', content: '用 npm', ...partial })
  await e.store.create(left)
  await e.store.create(right)
  const full: PendingDecision = { id: 'pd_user', memoryIds: ['mem_a', 'mem_b'], workspaces, summary: '', firstSeenAt: NOW, fingerprint: conflictFingerprint([left, right]), ...entry }
  await e.sidecar.pending.put(full.id, full)
}

async function horizontal(e: World): Promise<Extract<PendingItem, { kind: 'conflict-horizontal' }>> {
  const found = (await collectGlobalViews(e)).pending.items.find(i => i.kind === 'conflict-horizontal')
  if (found?.kind !== 'conflict-horizontal') throw new Error('没有横向冲突卡')
  return found
}

describe('手动指出的那一对在处理视图里', () => {
  it('视图版本是 24', () => {
    expect(GUI_VIEW_VERSION).toBe(24)
  })

  it.each([
    [{ kind: 'ruled-out' }, { kind: 'ruled-out' }],
    [{ kind: 'not-flagged' }, { kind: 'not-flagged' }],
    [{ kind: 'expired', memoryId: 'mem_b' }, { kind: 'expired', name: '乙' }],
  ] as const)('带标记和原因（%o）', async (stored, shown) => {
    const e = world()
    await seed(e, { via: 'user', missReason: stored })
    const item = await horizontal(e)
    expect(item.isUserRaised).toBe(true)
    expect(item.missReason).toEqual(shown)
  })

  it('没带标记的卡两个字段都没有', async () => {
    const e = world()
    await seed(e, { missReason: { kind: 'not-flagged' } })
    const item = await horizontal(e)
    expect(item).not.toHaveProperty('isUserRaised')
    expect(item).not.toHaveProperty('missReason')
  })

  it('expired 的名字取条目记下的那一份（同 id 在全局另有一份不同名字的）；记忆改名后显示新名字', async () => {
    const e = world()
    await e.store.create(record({ id: 'mem_b', name: '全局那份', content: '用 yarn' }))
    await seed(e, { via: 'user', missReason: { kind: 'expired', memoryId: 'mem_b' } }, { scope: 'workspace', workspacePath: WS }, [WS, WS])
    expect((await horizontal(e)).missReason).toEqual({ kind: 'expired', name: '乙' })
    await e.store.update({ id: 'mem_b', workspacePath: WS }, r => ({ ...r, name: '乙（改名）' }))
    expect((await horizontal(e)).missReason).toEqual({ kind: 'expired', name: '乙（改名）' })
  })

  it('expired 指向的不是成员：有标记，没有原因', async () => {
    const e = world()
    await seed(e, { via: 'user', missReason: { kind: 'expired', memoryId: 'mem_x' } })
    const item = await horizontal(e)
    expect(item.isUserRaised).toBe(true)
    expect(item).not.toHaveProperty('missReason')
  })

  it('expired 指向的那一份读不到：有标记，没有原因', async () => {
    const e = world()
    await seed(e, { via: 'user', missReason: { kind: 'expired', memoryId: 'mem_b' } })
    await e.store.hardDelete({ id: 'mem_b' })
    const item = await horizontal(e)
    expect(item.isUserRaised).toBe(true)
    expect(item).not.toHaveProperty('missReason')
  })

  it('同在开了梦境的范围：带标记的不说梦境下一轮会处理，不带标记的照旧说', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    await seed(e, { via: 'user', missReason: { kind: 'not-flagged' } })
    expect((await horizontal(e)).dreamsNote).toBeUndefined()
    const entry = (await e.decisions.get('pd_user'))!
    const { via: _via, ...plain } = entry
    await e.sidecar.pending.put(entry.id, plain)
    expect((await horizontal(e)).dreamsNote).toBe('pending')
  })

  it('原因取值认不出：卡片照常读出，这个字段为空', () => {
    const view = pendingViewSchema.parse({
      version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'amber', levelCounts: { 'must-fix': 0, 'your-call': 1, advice: 0 }, typeLabels: {}, items: [{
        kind: 'conflict-horizontal', level: 'your-call', decisionId: 'd', firstSeenAt: 1, summary: 's', left: null, right: null,
        isUserRaised: true, missReason: { kind: 'from-the-future' },
      }],
    })
    const item = view.items[0]!
    expect(item.kind === 'conflict-horizontal' && item.isUserRaised).toBe(true)
    expect(item.kind === 'conflict-horizontal' ? item.missReason : 'other').toBeUndefined()
  })
})
