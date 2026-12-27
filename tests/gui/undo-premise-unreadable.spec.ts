import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { libraryViewSchema } from '../../src/gui/contract.ts'
import { premiseDigest } from '../../src/links.ts'
import { DerivedIndex } from '../../src/storage/derived-index.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { env, ok, root } from '../helpers/gui-command-env.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'

// 有记忆把现在这一版记成了依据，撤销要挡住。派生库说有这么一条依赖方，它的文件此刻读不出：不能当成不再依赖而放行。
// 走界面命令，真实目录、真实派生库。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const G = { kind: 'global' } as const
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await clearReadFaults()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** mem_x 改过一次，之后 mem_y 把新版记成依据；撤销那次修改时 mem_y 按 state 说的坏掉或删掉。 */
async function undone(state: 'readable' | 'corrupt' | 'no-content' | 'removed') {
  const dir = await mkdtemp(join(tmpdir(), 'pm-undo-premise-'))
  const index = new DerivedIndex({ path: join(dir, 'derived-index.sqlite'), log: quiet })
  cleanups.push(async () => {
    index.close()
    await rm(dir, { recursive: true, force: true })
  })
  const e = env({ table: new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, index }) })
  await e.store.create(record({ id: 'mem_x', name: '包管理', content: '项目用 npm。' }))
  ok(await e.run({ cmd: 'refresh-views' }))
  const card = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items).find(m => m.id === 'mem_x')!
  const { decisionId } = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: G, base: { updatedAt: card.updatedAt, digest: card.digest! }, content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: [] }))
  const digest = premiseDigest((await e.store.get('mem_x', G))!)
  await e.store.create(record({ id: 'mem_y', name: '依赖它的决定', premises: [{ id: 'mem_x', digest }] }))
  await e.store.indexedLinksTo('mem_x', G)   // 这一层核对过一遍，以后只查索引
  const path = (await e.store.locate('mem_y', G))!.filePath
  const fault = state === 'corrupt' ? await corruptFile(path, s => s.replace(/^type: .*$/m, 'type: [')) : state === 'no-content' ? failRead(path, Infinity) : undefined
  if (state === 'removed') await rm(path)
  const { refs, isComplete } = await e.store.indexedLinksTo('mem_x', G)
  const isLocated = (await e.store.locate('mem_y', G)) !== undefined
  const result = await e.run({ cmd: 'undo', decisionId: decisionId! })
  await fault?.restore()
  return { result, isComplete, sources: refs.map(r => r.sourceId), isLocated, content: (await e.store.get('mem_x', G))!.content }
}

it('依赖方读得出时挡住', async () => {
  expect(await undone('readable')).toMatchObject({ result: { ok: false, undoBlock: { reason: 'premise' } }, content: '项目用 pnpm。' })
})

it('依赖方的文件确实删掉了：索引里还列着它，照样放行', async () => {
  expect(await undone('removed')).toMatchObject({ result: { ok: true }, sources: ['mem_y'], content: '项目用 npm。' })
})

describe.each([
  ['解析不了', 'corrupt'],
  ['连内容都读不出', 'no-content'],
] as const)('依赖方的文件%s', (_what, state) => {
  it('前提：反向查询读得全、列着这个依赖方，按 id 定位不到它', async () => {
    expect(await undone(state)).toMatchObject({ isComplete: true, sources: ['mem_y'], isLocated: false })
  })

  it.fails('撤销没做，内容还是改过的那一版', async () => {
    expect((await undone(state)).content).toBe('项目用 pnpm。')
  })
})
