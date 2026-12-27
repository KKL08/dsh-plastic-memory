import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { Scope } from '../../src/scope.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, SNAPSHOTS_DIR } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { forgetDefinition } from '../../src/tool-defs/forget.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { executeForget, type ForgetOptions } from '../../src/tools/forget.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { breakDirectory, breakMidway, clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 要删的那一条自己读不出：没有删就说没有删、原文可能还在，不说没找到、已删除、被别处改过。别的目标照常处理。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const GLOBAL: Scope = { kind: 'global' }
const WS = '/projects/demo'
const CONTEXT = { workspacePath: WS }
const NOW = 1_700_000_000_000
const quiet = { info() {}, warn() {}, error() {} }
/** id 行留着，别的字段写坏。 */
const keepId = (text: string) => text.replace(/^type: .*$/m, 'type: [')

const FILE_UNREADABLE = '记忆 mem_a 的文件读不出，这次没有删除，原文可能仍在。请检查文件后重试。'
const DIR_UNREADABLE = '记忆 mem_a 所在的目录读不出，这次没有删除，原文可能仍在。请检查目录后重试。'
const UNKNOWN = '有记忆文件读不出，无法确认 mem_a 是否还在。这次没有删除。'
const REREAD_FAILED = '删除前重新读取记忆 mem_a 失败，这次没有删除，原文可能仍在。'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-delete-target-')) })
afterEach(async () => {
  await clearReadFaults()
  await rm(root, { recursive: true, force: true })
})

/** 全局有 mem_a（partial 是它的内容）和旁边的 mem_b。 */
async function world(partial: Partial<MemoryRecord> = {}) {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => NOW })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => NOW }), quiet, sidecar.recallStats)
  const deps = { store, snapshots: new SnapshotStore(sidecar.snapshots), decisions: new PendingDecisionsStore(sidecar.pending, sidecar.lock), now: () => NOW, log: quiet, instructions: noInstructions }
  await store.create(record({ id: 'mem_a', name: '甲', ...partial }))
  await store.create(record({ id: 'mem_b', name: '乙' }))
  const pathOf = async (id: string) => (await store.locate(id, GLOBAL))!.filePath
  return {
    ...deps, pathA: await pathOf('mem_a'), pathB: await pathOf('mem_b'),
    forget: (ids: string[], options: ForgetOptions = {}) => executeForget({ ids, reason: '用户要求' }, CONTEXT, deps, options),
    /** 模型调用的那个工具：只有确认找不到的 id 才附相似 id。 */
    callTool: (ids: string[]) => forgetDefinition({ ...deps, host: { contextOf: async () => CONTEXT } } as never).execute({ ids, reason: '用户要求' }, {} as never),
  }
}

/** 快照落盘（在预读之后、动手删之前）的当口出事。 */
const beforeDeleting = (make: Parameters<typeof breakMidway>[1]) => breakMidway({ written: path => path.includes(SNAPSHOTS_DIR) }, make)

describe('遗忘一条，它在预读时就读不出', () => {
  it('文件解析不了：说读不出、没有删除，不算没找到，不附相似 id', async () => {
    const w = await world()
    const fault = await corruptFile(w.pathA, keepId)
    const result = await w.forget(['mem_a'])
    expect(result).toMatchObject({ ok: false, forgotten: [], missing: [], unlocated: [], skipped: [], unreadable: [{ id: 'mem_a', reason: 'same-id' }], message: FILE_UNREADABLE })
    expect((await w.callTool(['mem_a'])).message).toBe(FILE_UNREADABLE)
    await fault.restore()
    expect((await w.store.get('mem_a', GLOBAL))?.status).toBe('active')
  })

  it('指明了全局那一份、全局目录列不出：说目录读不出', async () => {
    const w = await world()
    const fault = await breakDirectory(join(root, GLOBAL_DIR))
    expect(await w.forget(['mem_a'], { target: GLOBAL })).toMatchObject({ ok: false, missing: [], message: DIR_UNREADABLE })
    await fault.restore()
    expect((await w.store.get('mem_a', GLOBAL))?.status).toBe('active')
  })

  it('没指明哪一份、有目录列不出：说不准它在不在那个目录里，不说成它所在的目录', async () => {
    const w = await world()
    await w.store.softDelete({ id: 'mem_b' }, { at: GLOBAL, now: NOW })
    await breakDirectory(join(root, GLOBAL_DIR, ARCHIVE_DIR))
    const { message, missing } = await w.forget(['mem_typo'])
    expect(missing).toEqual([])
    expect(message).toBe('有记忆目录读不出，无法确认 mem_typo 是否还在。这次没有删除。请检查目录后重试。')
  })

  it('没找到它，另有一个认不出是谁的文件：说无法确认还在不在，不说它的文件坏了，不附相似 id', async () => {
    const w = await world()
    failRead(w.pathA, Infinity)
    expect(await w.forget(['mem_a'])).toMatchObject({ ok: false, missing: [], unlocated: [], unreadable: [{ id: 'mem_a', reason: 'unidentified' }], message: UNKNOWN })
    expect((await w.callTool(['mem_a'])).message).toBe(UNKNOWN)
  })

  it('认不出是谁的文件不挡别的：找得到的那条照删，结果不提它', async () => {
    const w = await world()
    failRead(w.pathB, Infinity)
    const result = await w.forget(['mem_a'])
    expect(result).toMatchObject({ ok: true, forgotten: ['mem_a'], unreadable: [] })
    expect(result.message).not.toContain('读不出')
  })

  it('一次遗忘两条，一条读不出：另一条照删，读不出的单独说', async () => {
    const w = await world()
    await corruptFile(w.pathA, keepId)
    const result = await w.forget(['mem_a', 'mem_b', 'mem_none'])
    expect(result).toMatchObject({ ok: true, forgotten: ['mem_b'], missing: ['mem_none'], unreadable: [{ id: 'mem_a' }] })
    expect(result.message).toContain(FILE_UNREADABLE)
    expect(result.message).toContain('未找到：mem_none')
  })

  it('最近删除里有它，在用的那份解析不了：不说已删除', async () => {
    const w = await world()
    await w.store.create(record({ id: 'mem_a', name: '删掉的', status: 'deleted', deletedAt: NOW }))
    await corruptFile(w.pathA, keepId)
    expect(await w.forget(['mem_a'])).toMatchObject({ ok: false, missing: [], message: FILE_UNREADABLE })
  })

  it('已在最近删除里，旁边有认不出是谁的文件：照旧说没找到或已删除', async () => {
    const w = await world()
    await w.store.softDelete({ id: 'mem_a' }, { at: GLOBAL, now: NOW })
    failRead(w.pathB, Infinity)
    expect(await w.forget(['mem_a'])).toMatchObject({ ok: false, missing: ['mem_a'], unreadable: [] })
  })

  it('都读得出、确实没有：照旧说没找到，附相似 id', async () => {
    const w = await world()
    expect(await w.forget(['mem_none'])).toMatchObject({ ok: false, missing: ['mem_none'], unlocated: ['mem_none'], unreadable: [] })
    expect((await w.callTool(['mem_none'])).message).toMatch(/没有找到可遗忘的记忆.*mem_none：/)
  })
})

describe.each<[string, Partial<MemoryRecord>]>([['不含密钥的', { content: '正文' }], ['含密钥的', { content: FAKE_SECRET.sk }]])('遗忘一条%s，预读成功、动手删时读不出', (_name, partial) => {
  it.each<[string, (path: string) => ReturnType<typeof corruptFile> | ReturnType<typeof failRead>]>([
    ['文件解析不了', path => corruptFile(path, keepId)],
    ['文件读取失败', path => failRead(path, Infinity)],
  ])('%s：说重新读取失败、没有删除，不说被别处改过、已物理删除', async (_fault, make) => {
    const w = await world(partial)
    const midway = beforeDeleting(() => make(w.pathA))
    const result = await w.forget(['mem_a'])
    expect(midway.isBroken()).toBe(true)
    expect(result).toMatchObject({ forgotten: [], hardDeleted: [], skipped: [], unreadable: [{ id: 'mem_a' }] })
    expect(result.message).toContain(REREAD_FAILED)
    expect(result.message).not.toMatch(/被别处改过|其中 /)
    await midway.restore()
    expect((await w.store.get('mem_a', GLOBAL))?.status).toBe('active')
  })

  it('这时它真的没了，旁边另有认不出是谁的文件：只说无法确认还在不在', async () => {
    const w = await world(partial)
    beforeDeleting(async () => {
      await unlink(w.pathA)
      return failRead(w.pathB, Infinity)
    })
    const result = await w.forget(['mem_a'])
    expect(result.message).toContain(UNKNOWN)
    expect(result.message).not.toContain('重新读取')
  })

  it('这时它真的没了，都读得出：照旧说被别处改过、搬走或删掉', async () => {
    const w = await world(partial)
    beforeDeleting(async () => {
      await unlink(w.pathA)
      return { restore: async () => {} }
    })
    expect(await w.forget(['mem_a'])).toMatchObject({ skipped: ['mem_a'], unreadable: [], message: expect.stringContaining('被别处改过、搬走或删掉（mem_a）') })
  })
})

describe('裁决冲突，成员读不出', () => {
  /** mem_a、mem_b 有一条待处理冲突；按 verdict 裁决，mem_a 在左。 */
  async function resolved(verdict: 'keep-left' | 'keep-right', breaking: (w: Awaited<ReturnType<typeof world>>) => unknown) {
    const w = await world()
    const { entry } = await w.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '矛盾', workspaces: ['global', 'global'], fingerprint: 'fp' }, 1)
    await breaking(w)
    const result = await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict }, CONTEXT, w)
    const isOpen = (await w.decisions.list()).some(d => d.id === entry.id)
    return { w, result, isOpen }
  }

  it('要删的那条解析不了：没有删除，条目留着，不叫人用 dismiss', async () => {
    const { w, result, isOpen } = await resolved('keep-right', w => corruptFile(w.pathA, keepId))
    expect(result).toMatchObject({ kind: 'error', message: expect.stringContaining(FILE_UNREADABLE) })
    expect(result.message).not.toContain('dismiss')
    expect(isOpen).toBe(true)
    expect((await w.store.get('mem_b', GLOBAL))?.status).toBe('active')
  })

  it('要删的那条在最近删除里有一份、在用的解析不了：不当成已删除结清', async () => {
    const { result, isOpen } = await resolved('keep-right', async (w) => {
      await w.store.create(record({ id: 'mem_a', name: '删掉的', status: 'deleted', deletedAt: NOW }))
      await corruptFile(w.pathA, keepId)
    })
    expect(result).toMatchObject({ kind: 'error', message: expect.stringContaining(FILE_UNREADABLE) })
    expect(isOpen).toBe(true)
  })

  it('要保留的那条解析不了：两条都不删，条目留着，说读不出，不说已不在用、不叫人用 dismiss', async () => {
    const { w, result, isOpen } = await resolved('keep-left', w => corruptFile(w.pathA, keepId))
    expect(result).toMatchObject({ kind: 'error', message: expect.stringContaining('保留方记忆 mem_a 的文件或所在目录读不出') })
    expect(result.message).toContain('没有删除')
    expect(result.message).not.toMatch(/dismiss|已不在用/)
    expect(isOpen).toBe(true)
    expect((await w.store.get('mem_b', GLOBAL))?.status).toBe('active')
  })

  it('动手删时才读不出：说重新读取失败，条目留着', async () => {
    const { w, result, isOpen } = await resolved('keep-right', w => { beforeDeleting(() => corruptFile(w.pathA, keepId)) })
    expect(result).toMatchObject({ kind: 'error', message: expect.stringContaining(REREAD_FAILED) })
    expect(result.message).not.toContain('已遗忘 0 条')
    expect(isOpen).toBe(true)
    await clearReadFaults()
    expect(await readFile(w.pathA, 'utf8')).toContain('mem_a')
  })

  it('要删的那条确实不在了：照旧说定位不到、可以用 dismiss', async () => {
    const { result, isOpen } = await resolved('keep-right', w => unlink(w.pathA))
    expect(result).toMatchObject({ kind: 'error', message: expect.stringMatching(/定位不到败方记忆 mem_a.*dismiss/) })
    expect(isOpen).toBe(true)
  })
})
