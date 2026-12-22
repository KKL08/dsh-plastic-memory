import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PendingDecisionsStore, conflictFingerprint, suggestionBasis } from '../../../src/governance/decisions.ts'
import { pendingDecisionSchema, type BaselineTarget, type PendingDecision } from '../../../src/governance/schema.ts'
import { SidecarStore } from '../../../src/storage/sidecar.ts'
import { record } from '../../helpers/record.ts'
import { sidecarSchemas } from '../../helpers/sidecar-schemas.ts'
import { openRelease020Decisions } from '../../helpers/release-020.ts'

// 改指令文件里一句的条目（带这种建议的未决条目、已改过的结清条目）和 0.2.0 共用一个账本：0.2.0 跳过它们，不删、不改写

const quiet = { info() {}, warn() {}, error() {} }
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-rule-edit-compat-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const target = (ruleId: string): BaselineTarget => ({ layer: 'global', file: 'AGENTS.md', ruleId, path: '/fixture-home/.dsh/AGENTS.md' })
const open = () => new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).pending

describe('0.2.0 遇到改指令文件里一句的条目', () => {
  it('读账本时跳过；它的清扫、全局体检清遗留、删除记忆时的清理、写别的条目都不动它们，本版重读原样', async () => {
    const pending = open()
    const decisions = new PendingDecisionsStore(pending)
    const g = record({ id: 'mem_g', content: '改用 pnpm 了' })
    const up = (ruleId: string) => decisions.upsert({
      kind: 'rule-conflict', memoryIds: ['mem_g'], workspaces: ['global'], baselineRef: `AGENTS.md：${ruleId}`, baselineTarget: target(ruleId), summary: '和规则不一致',
      fingerprint: conflictFingerprint([g], [ruleId]),
    }, 1)
    const suggested = (await up('r1')).entry
    const withSuggestion: PendingDecision = {
      ...suggested,
      suggestion: {
        id: 'sg_1', action: 'edit-rule', reason: '记忆写明改了', ops: [], basis: suggestionBasis(suggested, [g]), isSourced: false, generatedAt: 2,
        ruleEdit: { beforeLine: '- 用 npm 安装依赖', replacement: '用 pnpm 安装依赖', afterLine: '- 用 pnpm 安装依赖', headings: ['包管理'] },
      },
    }
    const edited = (await up('r2')).entry
    const settled: PendingDecision = {
      ...edited,
      settled: {
        verdict: 'rule-edited', at: 3, proposal: { source: 'suggestion', action: 'edit-rule' },
        ruleEdit: { operationId: 're_1', layer: 'global', file: 'AGENTS.md', discoveredPath: '/fixture-home/.dsh/AGENTS.md', realPath: '/fixture-home/.dsh/AGENTS.md', beforeLine: '- 先跑 lint', afterLine: '- 先跑测试' },
      },
    }
    for (const entry of [withSuggestion, settled]) await pending.put(entry.id, pendingDecisionSchema.parse(entry))
    const raw = async () => Promise.all([withSuggestion.id, settled.id].map(async id => [await open().get(id), await open().revision!(id)]))
    const before = await raw()

    const warnings: string[] = []
    const old = await openRelease020Decisions({ root, warnings })
    expect(await old.list()).toEqual([])
    // 它的清扫按它的保留期判过期，时刻放到很久以后
    await (old as unknown as { sweep(now: number): Promise<void> }).sweep(10 * 365 * 86_400_000)
    await old.dropStaleGlobalVertical(['Instructions from: AGENTS.md\n\n别的规则'], id => (id === 'mem_g' ? g : undefined))
    await old.removeByMemoryIds(['mem_other'])
    const other = await old.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '两条说法相反', workspaces: ['global', 'global'], fingerprint: 'fp' }, 4)
    expect(other.created).toBe(true)

    expect(await raw()).toEqual(before)
    expect((await open().get(withSuggestion.id))).toEqual(withSuggestion)
    expect((await open().get(settled.id))).toEqual(settled)
  })
})
