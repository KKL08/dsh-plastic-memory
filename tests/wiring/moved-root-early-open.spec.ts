import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { commitChange } from '../../src/commit-change.ts'
import { locateRoots } from '../../src/hosts/dsh/relocation.ts'
import { premiseDigest } from '../../src/links.ts'
import type { Scope } from '../../src/scope.ts'
import { layerOf } from '../../src/storage/history.ts'
import { premiseBlockOf } from '../../src/tools/undo-premise.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { movedHome, type MovedHome } from '../helpers/moved-root.ts'
import { record } from '../helpers/record.ts'

// 配置里明写新位置的进程，在新位置还不存在时就装配好了；之后另一个进程把老位置的记忆库搬了过来。
// 先装配的那个要认得搬过来的派生索引（不重扫文件），和从老位置打开的进程记下的链接互相看得到。真实装配出来的存储，真实的搬家。

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))

const GLOBAL: Scope = { kind: 'global' }
const T0 = 1_700_000_000_000
const quiet = { info() {}, warn() {}, error() {} }

let home: MovedHome
beforeEach(() => {
  home = movedHome()
  vi.stubEnv('DSH_HOME', dirname(home.oldRoot))
})
afterEach(async () => {
  fsTrace.on = false
  fsTrace.calls.length = 0
  await home.remove()
})

/** 这段时间里读过新位置全局层的文件调用。 */
async function readsOfGlobalLayer(work: () => Promise<unknown>): Promise<string[]> {
  fsTrace.calls.length = 0
  fsTrace.on = true
  try {
    await work()
  } finally { fsTrace.on = false }
  return fsTrace.calls.filter(call => call.includes(join(home.newRoot, 'global')) && /\.(readdir|stat|readFile)\(/.test(call))
}

it('先装配、后搬来：第一次按目标查链接不重扫文件；两边记的链接互相看得到，撤销被挡住，该留的历史版本都留了', async () => {
  const before = home.open(home.oldRoot)
  const early = home.open(home.newRoot)
  expect(existsSync(home.newRoot)).toBe(false)
  expect(existsSync(home.stateOf(home.newRoot))).toBe(false)
  await before.store.create(record({ id: 'mem_x', name: '包管理', content: '用 npm。' }))
  const original = (await before.store.get('mem_x', GLOBAL))!
  await before.store.indexedLinksTo('mem_x', GLOBAL)
  await before.close()
  expect((await locateRoots('', quiet)).memoryRoot).toBe(home.newRoot)

  expect(await readsOfGlobalLayer(async () => {
    expect(await early.store.indexedLinksTo('mem_x', GLOBAL)).toEqual({ refs: [], isComplete: true })
  })).toEqual([])
  // 对照：不走索引的查法确实会读这一层，上面的空清单不是因为没记到
  expect(await readsOfGlobalLayer(() => early.store.linksTo('mem_x', GLOBAL))).not.toEqual([])

  const change = async (content: string, at: number) => {
    const result = await commitChange(
      { target: (await early.store.get('mem_x', GLOBAL))!, scope: GLOBAL, kind: 'state-change', fields: { content }, by: 'main', sessionId: 's1', at },
      { store: early.store, snapshots: early.snapshots, mergeWindowMs: 3_600_000 },
    )
    expect(result.kind).toBe('written')
  }
  await change('用 yarn。', T0)
  const changed = (await early.store.get('mem_x', GLOBAL))!
  const viaOldLink = home.open(home.oldRoot)
  await viaOldLink.store.create(record({ id: 'mem_y', name: '依赖', premises: [{ id: 'mem_x', digest: premiseDigest(changed) }] }))
  expect(await early.store.indexedLinksTo('mem_x', GLOBAL)).toMatchObject({ refs: [{ sourceId: 'mem_y', sourceDir: join(home.newRoot, 'global') }], isComplete: true })
  expect(await premiseBlockOf(early.store, changed, original)).toMatchObject({ reason: 'premise' })
  await change('用 pnpm。', T0 + 60_000)
  const layer = layerOf((await early.store.locate('mem_x', GLOBAL))!)
  expect((await early.store.history.list(layer, 'mem_x')).versions.map(v => v.record.content)).toEqual(['用 npm。', '用 yarn。'])
})
