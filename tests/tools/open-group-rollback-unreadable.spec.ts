import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { basisOf } from '../../src/governance/changeset.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { SNAPSHOTS_DIR } from '../../src/storage/paths.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { applyChangeset, settleOpenGroups } from '../../src/tools/changeset.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { clearReadFaults, failRead } from '../helpers/read-faults.ts'

// 收掉上次中断留下的半个组时，组里那条记忆或它的改前快照读不出：没撤回去的改动还在，它的回执不能丢，不然再也撤不了。真实目录。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const T0 = 1_800_000_000_000
const ENTRY = 'run_old'
const roots: string[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** 留下半个组（改写了一条的正文，标记还在），收拾时 broken 那个文件读不出；都读得出时不给。恢复之后看条目和正文。 */
async function settled(broken?: 'memory' | 'snapshot') {
  const root = await mkdtemp(join(tmpdir(), 'pm-open-group-rollback-'))
  roots.push(root)
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, lock: sidecar.lock }), quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  const deps = { store, decisions, snapshots: new SnapshotStore(sidecar.snapshots), log: quiet }
  await store.create(record({ id: 'mem_a', content: '旧正文', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
  await decisions.addDreamsRun(ENTRY, { summary: '上次的', workspace: 'global' }, T0)
  const read = (await store.get('mem_a'))!
  await applyChangeset([{
    id: 'o1', memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(read)], kind: 'edit', group: 'g1', patch: { content: '新正文' }, expect: { content: read.content },
  }], { entryId: ENTRY, by: 'dreams', at: T0 + 1, isSecretChecked: false }, deps)
  await decisions.openGroup(ENTRY, 'g1')
  const entryOf = async (): Promise<PendingDecision | undefined> => {
    const checked = await decisions.getChecked(ENTRY)
    return checked.kind === 'found' ? checked.entry : undefined
  }
  const before = await entryOf()
  const paths = {
    memory: (await store.locate('mem_a'))!.filePath,
    snapshot: join(root, STATE_DIR, SNAPSHOTS_DIR, `${before!.changes![0]!.snapshotId}.json`),
  }
  const fault = broken === undefined ? undefined : failRead(paths[broken], Infinity)
  await settleOpenGroups(deps, { by: 'dreams' }).catch(() => {})
  const failed = fault?.failed ?? 0
  await fault?.restore()
  return { before, failed, after: await entryOf(), content: (await store.get('mem_a'))?.content, isSnapshotLeft: (await deps.snapshots.get(before!.changes![0]!.snapshotId!)) !== undefined }
}

it('都读得出时：改动撤回去，条目移出账本', async () => {
  const { before, after, content } = await settled()
  expect(before).toMatchObject({ openGroups: ['g1'], changes: [{ memoryId: 'mem_a', group: 'g1' }] })
  expect(content).toBe('旧正文')
  expect(after).toBeUndefined()
})

describe.each([
  ['那条记忆的文件', 'memory'],
  ['改前快照', 'snapshot'],
] as const)('收拾时%s读不出', (_what, broken) => {
  let outcome: Awaited<ReturnType<typeof settled>>
  beforeAll(async () => { outcome = await settled(broken) })

  it('前提：回执原来在条目上；收拾时读失败过；改动没撤回去，改前快照还在', () => {
    expect(outcome.before?.changes).toHaveLength(1)
    expect(outcome.failed).toBeGreaterThan(0)
    expect(outcome.content).toBe('新正文')
    expect(outcome.isSnapshotLeft).toBe(true)
  })

  it.fails('这处改动的回执还在条目上', () => {
    expect(outcome.after?.changes).toEqual(outcome.before?.changes)
  })
})
