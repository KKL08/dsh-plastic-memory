import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { WORKSPACE_MARKER } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { readCopyEvidenceForDeletion } from '../../src/tools/workspace-gate.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { breakMidway, clearReadFaults } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'

// 据以删除的副本证据：项目的记忆目录是自己起名的链接，目标闪了一下——读标记和紧接着看目录时都够不着，再看一眼时又回来了。
// 这次没读到里面的记忆，不能说成「确实没有」。真实目录。
const hooks = vi.hoisted(() => ({ afterStatFails: undefined as (() => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal<typeof import('node:fs/promises')>())
  const stat = async (...args: Parameters<typeof fs.stat>) => {
    try {
      return await fs.stat(...args)
    } catch (err) {
      const hook = hooks.afterStatFails
      hooks.afterStatFails = undefined
      await hook?.()
      throw err
    }
  }
  return { ...fs, stat }
})

const quiet = { info() {}, warn() {}, error() {} }
const WS = '/work/linked'
const IN_WS = { kind: 'workspace', workspacePath: WS } as const
let base: string
let root: string
let marker: string
const open = () => {
  const stats = new InMemoryBatchKvTable<RecallStats>()
  return new MemoryStore(new FileTable({ root, stats, log: quiet }), quiet, stats)
}
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-copy-evidence-flicker-'))
  root = join(base, 'memory')
  await open().create(record({ id: 'mem_p', scope: 'workspace', workspacePath: WS }))
  marker = join(await linkProjectOutside(root, join(base, 'volume'), WS, 'my-project'), WORKSPACE_MARKER)
})
afterEach(async () => {
  hooks.afterStatFails = undefined
  await clearReadFaults()
  await rm(base, { recursive: true, force: true })
})

it('清单认出了项目，链接的目标不见了、看完目录之后又回来：说不准', async () => {
  const [target, away] = [join(base, 'volume', 'memories'), join(base, 'volume', 'away')]
  let isBack = false
  // 第 3 次读标记在列完清单之后：这时把目标挪走；看目录那一次报不存在之后马上挪回来
  const midway = breakMidway({ read: marker, nth: 3 }, async () => {
    await rename(target, away)
    hooks.afterStatFails = async () => {
      await rename(away, target)
      isBack = true
    }
    return { restore: async () => {} }
  })
  const store = open()
  expect(await readCopyEvidenceForDeletion(store, IN_WS, 'mem_p')).toEqual({ kind: 'unknown' })
  expect(midway.isBroken()).toBe(true)
  expect(isBack).toBe(true)
  expect(await readCopyEvidenceForDeletion(store, IN_WS, 'mem_p')).toMatchObject({ kind: 'found' })
})
