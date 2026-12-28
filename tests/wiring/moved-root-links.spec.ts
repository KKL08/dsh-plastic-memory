import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { commitChange } from '../../src/commit-change.ts'
import { premiseDigest } from '../../src/links.ts'
import type { Scope } from '../../src/scope.ts'
import { layerOf } from '../../src/storage/history.ts'
import { DERIVED_INDEX_FILE, workspaceDirName } from '../../src/storage/paths.ts'
import { premiseBlockOf } from '../../src/tools/undo-premise.ts'
import { movedHome, type MovedHome } from '../helpers/moved-root.ts'
import { record } from '../helpers/record.ts'

// 两个进程打开同一份记忆，一个从新位置、一个从老位置（指过来的链接），共用一个派生索引库：
// 一边记下的链接另一边要按目标查得到，不然撤销放行、该另存的历史版本没存。真实装配出来的存储。

const GLOBAL: Scope = { kind: 'global' }
const WS = '/projects/demo'
const T0 = 1_700_000_000_000
type Core = ReturnType<MovedHome['open']>

let home: MovedHome
beforeEach(() => {
  home = movedHome()
  home.linkOld()
})
afterEach(async () => { await home.remove() })

const get = async (core: Core) => (await core.store.get('mem_x', GLOBAL))!
/** 同一场会话里接连做的状态变化，正常只留第一次改前的那一版。 */
const change = async (core: Core, content: string, at: number) => {
  const result = await commitChange({ target: await get(core), scope: GLOBAL, kind: 'state-change', fields: { content }, by: 'main', sessionId: 's1', at }, { store: core.store, snapshots: core.snapshots, mergeWindowMs: 60 * 60_000 })
  expect(result.kind).toBe('written')
}
const versionsOf = async (core: Core) => (await core.store.history.list(layerOf((await core.store.locate('mem_x', GLOBAL))!), 'mem_x')).versions.map(v => v.record.content)

function storedLevels(): string[] {
  const db = new DatabaseSync(join(home.stateOf(home.newRoot), DERIVED_INDEX_FILE))
  try {
    const tables = ['level_scans', 'id_hints', 'topic_pages', 'topic_members', 'link_files', 'links', 'link_levels']
    return [...new Set(tables.flatMap(table => (db.prepare(`SELECT DISTINCT level FROM ${table}`).all() as Array<{ level: string }>).map(r => r.level)))]
  } finally { db.close() }
}

describe.each([
  ['新位置先核对完，老位置新增', 'newRoot', 'oldRoot'],
  ['老位置先核对完，新位置新增', 'oldRoot', 'newRoot'],
] as const)('%s', (_label, first, second) => {
  it.each([['全局', GLOBAL], ['项目', { kind: 'workspace', workspacePath: WS }]] as const)('%s里新增的一条前提：先核对过的那边立即查得到，撤销被挡住，再改一次时另存一版', async (_scope, scope) => {
    const a = home.open(home[first])
    const b = home.open(home[second])
    await a.store.create(record({ id: 'mem_x', name: '包管理', content: '用 npm。' }))
    if (scope.kind === 'workspace') await a.store.create(record({ id: 'mem_z', name: '旁观', scope: 'workspace', workspacePath: WS }))
    const original = await get(a)
    await change(a, '用 yarn。', T0)
    const beforeSecond = await get(a)
    expect(await a.store.indexedLinksTo('mem_x', GLOBAL)).toEqual({ refs: [], isComplete: true })
    expect(await premiseBlockOf(a.store, beforeSecond, original)).toBeUndefined()

    await b.store.create(record({ id: 'mem_y', name: '依赖它的决定', premises: [{ id: 'mem_x', digest: premiseDigest(await get(b)) }], ...(scope.kind === 'workspace' ? { scope: 'workspace', workspacePath: WS } : {}) }))

    const sourceDir = scope.kind === 'global' ? join(home[first], 'global') : join(home[first], workspaceDirName(WS))
    expect(await a.store.indexedLinksTo('mem_x', GLOBAL)).toMatchObject({ refs: [{ sourceId: 'mem_y', kind: 'premise', sourceDir }], isComplete: true })
    expect(await premiseBlockOf(a.store, beforeSecond, original)).toMatchObject({ reason: 'premise', dependents: [{ id: 'mem_y' }] })
    await change(a, '用 pnpm。', T0 + 60_000)
    expect(await versionsOf(a)).toEqual(['用 npm。', '用 yarn。'])
  })

  it('没有前提时：接着改的并进上一版', async () => {
    const a = home.open(home[first])
    await a.store.create(record({ id: 'mem_x', name: '包管理', content: '用 npm。' }))
    await change(a, '用 yarn。', T0)
    await change(a, '用 pnpm。', T0 + 60_000)
    expect(await versionsOf(a)).toEqual(['用 npm。'])
  })
})

it('两边的维护、查找、写入都用同一套层：库里没有新位置的路径', async () => {
  for (const root of [home.newRoot, home.oldRoot, `${relative(process.cwd(), home.newRoot)}/`]) {
    const core = home.open(root)
    const id = `mem_${home.newRoot === root ? 'n' : 'o'}${root.length}`
    await core.store.create(record({ id, name: id }))
    await core.store.create(record({ id: `${id}w`, name: id, scope: 'workspace', workspacePath: WS }))
    await core.store.maintain(GLOBAL)
    await core.store.maintain({ kind: 'workspace', workspacePath: WS })
    expect((await core.store.locate(id, GLOBAL))?.record.id).toBe(id)
  }
  const levels = storedLevels()
  expect(levels).toEqual(expect.arrayContaining([join(home.oldRoot, 'global'), join(home.oldRoot, workspaceDirName(WS))]))
  expect(levels.filter(level => !level.startsWith(home.oldRoot))).toEqual([])
})
