import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { Scope } from '../../src/scope.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { executeUndo, restoreDeleted } from '../../src/tools/undo.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { breakMidway, clearReadFaults, corruptFile } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 撤销、恢复按快照写回时，盘上那一份或它旁边的文件读不出：不写出第二份，错误里说清是读不出。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const GLOBAL: Scope = { kind: 'global' }
const CONTEXT = { workspacePath: undefined }
const NOW = 1_700_000_000_000
let root: string
let warnings: string[]
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-undo-withdraw-'))
  warnings = []
})
afterEach(async () => {
  await clearReadFaults()
  await rm(root, { recursive: true, force: true })
})

function open() {
  const log = { info() {}, error() {}, warn: (message: string) => { warnings.push(message) } }
  const sidecar = new SidecarStore({ root, log, now: () => NOW, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log, now: () => NOW }), log, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  const deps = { store, decisions, snapshots: new SnapshotStore(sidecar.snapshots), ignores: new AdviceIgnoreStore(sidecar.adviceIgnores), now: () => NOW, log, instructions: noInstructions }
  return { ...deps, undo: (decisionId: string) => executeUndo({ decisionId }, CONTEXT, deps), restore: (memoryId: string) => restoreDeleted({ memoryId }, CONTEXT, deps), resolve: (decisionId: string) => executeConfirm({ action: 'resolve', decisionId, verdict: 'keep-left' }, CONTEXT, deps) }
}

/** 一次合并：删掉的那条盘上已经没有了。撤销时先写回它，再写回保留的那条；后一条写不回去，刚写回的要退回，也就是彻底删掉。 */
async function merged() {
  const { store, decisions, snapshots, undo } = open()
  for (const id of ['mem_k', 'mem_r', 'mem_x']) await store.create(record({ id, name: id, content: `${id} 的正文` }))
  const [kept, removed] = [(await store.get('mem_k'))!, (await store.get('mem_r'))!]
  const snap = await snapshots.capture({ operation: 'pre-update', description: '合并前', records: [kept, removed] }, NOW)
  const committed = await store.update(kept, cur => ({ ...cur, content: '合并后的正文', updatedAt: NOW }), GLOBAL)
  await store.hardDelete(removed, { at: GLOBAL })
  const { id } = await decisions.addEdit(committed, { memoryIds: ['mem_k', 'mem_r'], summary: '合并后', workspaces: ['global', 'global'] }, 'merged', snap.id, NOW)
  return { store, undo: () => undo(id) }
}
it('保留的那条现在的文件解析不了：说读不出、不说后来改过，刚写回的退回', async () => {
  const w = await merged()
  const { filePath } = (await w.store.locate('mem_k'))!
  const fault = breakMidway({ written: path => path.startsWith(join(root, GLOBAL_DIR)) && path.endsWith('.md') && path !== filePath },
    () => corruptFile(filePath, s => s.replace(/^type: .*$/m, 'type: [')))
  const r = await w.undo()
  expect(fault.isBroken()).toBe(true)
  expect(r).toMatchObject({ kind: 'error', code: 'stale' })
  expect(await w.store.copiesOf('mem_r')).toEqual([])
  await fault.restore()
  expect((await w.store.get('mem_k'))?.content).toBe('合并后的正文')
  expect(await filesOf()).toHaveLength(2)
  expect(r).toMatchObject({ undoBlock: { reason: 'unreadable' } })
})

const filesOf = async () => (await readdir(join(root, GLOBAL_DIR), { recursive: true })).filter(n => n.endsWith('.md'))

describe('在最近删除里的一条，归档文件解析不了', () => {
  const corruptArchived = async (e: ReturnType<typeof open>) =>
    corruptFile((await e.store.locate('mem_b', GLOBAL))!.filePath, text => text.replace(/^type: .*$/m, 'type: ['))

  it('撤销删掉它的那次裁决：不照快照写出第二份，说读不出', async () => {
    const e = open()
    for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id }))
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '矛盾', workspaces: ['global', 'global'], fingerprint: 'fp' }, 1)
    expect((await e.resolve(entry.id)).kind).toBe('resolved')
    const before = await filesOf()
    const fault = await corruptArchived(e)
    expect(await e.undo(entry.id)).toMatchObject({ kind: 'error', code: 'stale', undoBlock: { memoryId: 'mem_b', reason: 'unreadable' }, message: expect.stringContaining('读不出') })
    expect(await filesOf()).toEqual(before)
    await fault.restore()
  })
})

it('从最近删除恢复一条，在用目录里还有它解析不了的一份：不写回，说读不出，不说快照后被修改过', async () => {
  const e = open()
  await e.store.create(record({ id: 'mem_b', name: 'mem_b' }))
  const { record: current, filePath } = (await e.store.locate('mem_b'))!
  const original = await readFile(filePath, 'utf8')
  await e.snapshots.capture({ operation: 'pre-forget', description: '遗忘前', records: [current] }, NOW)
  await e.store.softDelete(current, { at: GLOBAL, now: NOW })
  await writeFile(filePath, original.replace(/^type: .*$/m, 'type: ['))
  const before = await filesOf()
  expect(await e.restore('mem_b')).toMatchObject({ kind: 'error', code: 'failed', message: '记忆 mem_b 现在的文件或所在目录读不出，没有恢复' })
  expect(await filesOf()).toEqual(before)
})
