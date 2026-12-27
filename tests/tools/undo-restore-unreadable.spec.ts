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
import { breakMidway, clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'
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
type World = Awaited<ReturnType<typeof merged>>

/** 删掉的那条写回之后，另一条 mem_x 的文件连内容都读不出，保留的那条再出 trouble。 */
async function breakAfterRestored(w: World, trouble: () => Promise<unknown>) {
  const filePath = (await w.store.locate('mem_x'))!.filePath
  const put = w.store.put.bind(w.store)
  w.store.put = async (...args) => {
    const written = await put(...args)
    if (args[0].id === 'mem_r') {
      await trouble()
      failRead(filePath, Infinity)
    }
    return written
  }
}
const changeKept = (w: World) => () => w.store.update({ id: 'mem_k' }, r => ({ ...r, content: '别处改的' }), GLOBAL)

it('退回时都读得到：错误里不多说', async () => {
  const w = await merged()
  const put = w.store.put.bind(w.store)
  w.store.put = async (...args) => {
    const written = await put(...args)
    if (args[0].id === 'mem_r') await changeKept(w)()
    return written
  }
  const r = await w.undo()
  expect(r).toMatchObject({ kind: 'error', code: 'stale' })
  expect(await w.store.copiesOf('mem_r')).toEqual([])
  expect('message' in r && r.message).toMatch(/未做任何改动$/)
})

it('退回时有一个文件读不出：错误里说有 1 处没处理、在哪个目录', async () => {
  const w = await merged()
  await breakAfterRestored(w, changeKept(w))
  const r = await w.undo()
  if (r.kind !== 'error') throw new Error('该撤不成')
  expect(await w.store.copiesOf('mem_r')).toEqual([])
  expect(r.message.split('。')).toContainEqual(`有 1 处读不出，可能还有同 id 的副本未删除，在 ${join(root, GLOBAL_DIR)}`)
})

it('写保留的那条时出错、退回时又有一个文件读不出：错误照抛，日志里说哪里没处理', async () => {
  const w = await merged()
  // 前提核对要全读一遍：那个文件到写保留的那条时才坏
  const { filePath } = (await w.store.locate('mem_x'))!
  const put = w.store.put.bind(w.store)
  w.store.put = async (...args) => {
    if (args[0].id !== 'mem_k') return put(...args)
    failRead(filePath, Infinity)
    throw new Error('磁盘满了')
  }
  await expect(w.undo()).rejects.toThrow('磁盘满了')
  expect(await w.store.copiesOf('mem_r')).toEqual([])
  expect(warnings).toContainEqual(expect.stringContaining(`有 1 处读不出，可能还有同 id 的副本未删除，在 ${join(root, GLOBAL_DIR)}`))
})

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
    expect(await e.undo(entry.id)).toMatchObject({ kind: 'error', code: 'stale', undoBlock: { memoryId: 'mem_b', reason: 'unreadable' }, message: '记忆 mem_b 现在的文件或所在目录读不出，恢复可读后再撤销，未做任何改动' })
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
  expect(await e.restore('mem_b')).toMatchObject({ kind: 'error', code: 'failed', message: '记忆 mem_b 的文件或所在目录读不出，这次没有恢复。' })
  expect(await filesOf()).toEqual(before)
})

describe('从最近删除恢复一条，没有快照覆盖它', () => {
  /** mem_b 在最近删除里；breaking 之后恢复。 */
  async function restored(breaking: (path: string, e: ReturnType<typeof open>) => unknown) {
    const e = open()
    for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id, name: id }))
    await e.store.softDelete({ id: 'mem_b' }, { at: GLOBAL, now: NOW })
    await breaking((await e.store.locate('mem_b', GLOBAL))!.filePath, e)
    const before = await filesOf()
    const result = await e.restore('mem_b')
    expect(await filesOf()).toEqual(before)
    return result
  }
  const UNREADABLE = { kind: 'error', code: 'failed', message: '记忆 mem_b 的文件或所在目录读不出，这次没有恢复。' }

  it('归档文件解析不了：说读不出，不说不存在或已处理', async () => {
    expect(await restored(path => corruptFile(path, text => text.replace(/^type: .*$/m, 'type: [')))).toEqual(UNREADABLE)
  })

  it('归档文件连内容都读不出：说无法确认它还在不在', async () => {
    expect(await restored(path => failRead(path, Infinity))).toMatchObject({ kind: 'error', code: 'failed', message: '有记忆文件读不出，无法确认 mem_b 是否还在。这次没有恢复。' })
  })

  it('在用目录里另有它解析不了的一份：不写出第二份', async () => {
    expect(await restored(path => writeFile(join(root, GLOBAL_DIR, 'twin.md'), '').then(async () =>
      writeFile(join(root, GLOBAL_DIR, 'twin.md'), (await readFile(path, 'utf8')).replace(/^type: .*$/m, 'type: ['))))).toEqual(UNREADABLE)
  })

  it('找到之后、写回之前归档文件读不出：说读不出', async () => {
    expect(await restored((path, e) => {
      const sweep = e.snapshots.sweep.bind(e.snapshots)
      e.snapshots.sweep = async (...args) => {
        await corruptFile(path, text => text.replace(/^type: .*$/m, 'type: ['))
        return sweep(...args)
      }
    })).toEqual(UNREADABLE)
  })

  it('确实没有这条：照旧说不存在或已处理', async () => {
    const e = open()
    expect(await e.restore('mem_none')).toMatchObject({ kind: 'error', code: 'not-found' })
  })
})
