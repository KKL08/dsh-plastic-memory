import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { tierPlan } from '../../src/governance/dreams-tiers.ts'
import type { DreamsHold, PendingDecision } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import { record } from './record.ts'
import type { env } from './gui-command-env.ts'

type Env = ReturnType<typeof env>

/** 建一条全局记忆（或带 workspacePath 的项目记忆），返回存下的那份。 */
export async function createMemory(e: Env, id: string, partial: Partial<MemoryRecord> = {}): Promise<MemoryRecord> {
  await e.store.create(record({ id, name: `${id} 的名称`, content: `${id} 的正文`, createdAt: 1, updatedAt: 1, lastConfirmedAt: e.clock.now, ...partial }))
  const scope = partial.workspacePath === undefined ? { kind: 'global' as const } : { kind: 'workspace' as const, workspacePath: partial.workspacePath }
  return (await e.store.get(id, scope))!
}

/** 一对全局记忆：旧的 8100、新的 8200。 */
export async function heldPair(e: Env, partial: Partial<MemoryRecord> = {}) {
  return [
    await createMemory(e, 'mem_old', { name: '旧端口', content: '服务监听 8100', createdAt: 1, ...partial }),
    await createMemory(e, 'mem_new', { name: '新端口', content: '服务监听 8200', createdAt: 2, ...partial }),
  ] as const
}

const labelOf = (r: MemoryRecord) => (r.scope === 'global' ? 'global' : r.workspacePath!)

/**
 * 直接预置一条「重要、等你定」（同记忆梦境写下的样子）：older 是旧的一方，newer 是较新的一方。
 * withProposal 时带一份并成版本的梦境方案（cause important），否则是锁定通知（没有方案）。
 */
export async function putHeld(e: Env, older: MemoryRecord, newer: MemoryRecord, opts: { id?: string; fromKind?: DreamsHold['fromKind']; withProposal?: boolean } = {}): Promise<PendingDecision> {
  const id = opts.id ?? 'dec_held'
  const ops = opts.withProposal === true ? tierPlan({ runId: 'run_1', conclusion: 'c1', change: 'state-change', newer, older, draft: { content: older.content } }) : undefined
  const entry: PendingDecision = {
    id, kind: 'important-pending', memoryIds: [older.id, newer.id], summary: '端口前后说法不同', firstSeenAt: 5,
    workspaces: [labelOf(older), labelOf(newer)],
    fingerprint: conflictFingerprint([older, newer]),
    ...(ops !== undefined ? { change: 'state-change' as const } : {}),
    dreamsHold: {
      runId: 'run_1', at: 1, cause: ops === undefined ? 'locked' : 'important', fromKind: opts.fromKind ?? 'conflict', conclusion: 'c1',
      ...(ops === undefined ? {} : {
        proposal: { ops, newer: newer.id, reason: '后一条是在改端口之后记下的', excerpts: [{ sessionId: 'sess-a', seq: 3, speaker: 'user', text: '端口改成 8200 了' }] },
      }),
    },
  }
  await e.sidecar.pending.put(id, entry)
  return entry
}

/** 卡片上那一份的版本（同 MemoryCard 的 updatedAt、digest）。 */
export const cardBase = (r: MemoryRecord) => ({ updatedAt: r.updatedAt, digest: editFingerprint(r) })
