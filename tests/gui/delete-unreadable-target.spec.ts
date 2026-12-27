import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { Scope } from '../../src/scope.ts'
import { GLOBAL_DIR, SNAPSHOTS_DIR } from '../../src/storage/paths.ts'
import { NOW, OTHER_WS, env, err, root } from '../helpers/gui-command-env.ts'
import { breakDirectory, breakMidway, clearReadFaults, corruptFile, failRead, type ReadFault } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 界面上删除、彻底删除一条，它自己读不出：说读不出、没有删除，不说不存在、位置变了或刚被改过。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(clearReadFaults)

const GLOBAL: Scope = { kind: 'global' }
const keepId = (text: string) => text.replace(/^type: .*$/m, 'type: [')
type Env = ReturnType<typeof env>
type Cmd = 'forget' | 'hard-delete'

/** 全局的 mem_a（isArchived 时在最近删除里），旁边有 mem_b；breaking 之后按界面上全局那一份删。 */
async function attempted(cmd: Cmd, partial: Partial<MemoryRecord>, breaking: (path: string, e: Env, other: string) => unknown, isArchived = false) {
  const e = env()
  await e.store.create(record({ id: 'mem_a', name: '甲', ...partial }))
  await e.store.create(record({ id: 'mem_b', name: '乙' }))
  if (isArchived) await e.store.softDelete({ id: 'mem_a' }, { at: GLOBAL, now: NOW })
  const pathOf = async (id: string) => (await e.store.locate(id, GLOBAL))!.filePath
  const path = await pathOf('mem_a')
  await breaking(path, e, await pathOf('mem_b'))
  const result = err(await e.run({ cmd, memoryId: 'mem_a', layer: GLOBAL }))
  return { result, isFileLeft: existsSync(path) }
}
const FAILED = (detail: string) => ({ code: 'failed', detail })
const FILE_UNREADABLE = FAILED('记忆 mem_a 的文件读不出，这次没有删除，原文可能仍在。请检查文件后重试。')
const DIR_UNREADABLE = FAILED('记忆 mem_a 所在的目录读不出，这次没有删除，原文可能仍在。请检查目录后重试。')
const UNKNOWN = FAILED('有记忆文件读不出，无法确认 mem_a 是否还在。这次没有删除。')
const REREAD_FAILED = FAILED('删除前重新读取记忆 mem_a 失败，这次没有删除，原文可能仍在。')

describe.each<[string, Cmd, Partial<MemoryRecord>, boolean]>([
  ['删除在用的一条', 'forget', { content: '正文' }, false],
  ['彻底删除含密钥的一条', 'hard-delete', { content: FAKE_SECRET.sk }, false],
  ['彻底删除最近删除里的一条', 'hard-delete', { content: '正文' }, true],
])('%s', (_name, cmd, partial, isArchived) => {
  it('文件解析不了', async () => {
    const { result, isFileLeft } = await attempted(cmd, partial, path => corruptFile(path, keepId), isArchived)
    expect(result).toMatchObject(FILE_UNREADABLE)
    expect(isFileLeft).toBe(true)
  })

  it('全局目录是断掉的链接', async () => {
    const { result } = await attempted(cmd, partial, () => breakDirectory(join(root, GLOBAL_DIR)), isArchived)
    expect(result).toMatchObject(DIR_UNREADABLE)
  })

  it('别的层有同 id 的一份：仍先说这一层的读不出，不说位置变了', async () => {
    const { result } = await attempted(cmd, partial, async (path, e) => {
      await e.store.create(record({ id: 'mem_a', scope: 'workspace', workspacePath: OTHER_WS }))
      return corruptFile(path, keepId)
    }, isArchived)
    expect(result).toMatchObject(FILE_UNREADABLE)
  })

  it('它已不在，另有认不出是谁的文件：说无法确认还在不在', async () => {
    const { result } = await attempted(cmd, partial, async (path, _e, other) => {
      await unlink(path)
      failRead(other, Infinity)
    }, isArchived)
    expect(result).toMatchObject(UNKNOWN)
  })

  it('已搬到别的层，另有认不出是谁的文件：照旧说位置变了', async () => {
    const { result } = await attempted(cmd, partial, async (path, e, other) => {
      await e.store.create(record({ id: 'mem_a', scope: 'workspace', workspacePath: OTHER_WS }))
      await unlink(path)
      failRead(other, Infinity)
    }, isArchived)
    expect(result).toMatchObject({ code: 'stale' })
  })

  it('都读得出、确实不在了：照旧说不存在', async () => {
    const { result } = await attempted(cmd, partial, path => unlink(path), isArchived)
    expect(result).toMatchObject({ code: 'not-found' })
  })

  it('读到之后、动手删时才读不出：说重新读取失败', async () => {
    const { result, isFileLeft } = await attempted(cmd, partial, async (path, e) => {
      await e.snapshots.capture({ operation: 'manual', description: '拍过的', records: [(await e.store.get('mem_a', GLOBAL))!] }, NOW - 1)
      breakMidway({ written: p => p.includes(SNAPSHOTS_DIR) }, (): Promise<ReadFault> => corruptFile(path, keepId))
    }, isArchived)
    expect(result).toMatchObject(REREAD_FAILED)
    expect(isFileLeft).toBe(true)
  })
})
