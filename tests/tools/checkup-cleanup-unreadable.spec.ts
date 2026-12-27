import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CROSS_WS_ROUND } from '../../src/governance/checkup-plan.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeCacheKey, type Scope } from '../../src/scope.ts'
import { checkupEnv, stubModel, type CheckupEnv } from '../helpers/checkup-env.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'

// 体检收尾的清理：读不到的项目、解析不了的单个文件不等于没有了，查过的结论和还没处理的卡不能据此删。真实记忆目录、真实体检结果库，模型是桩。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const envs: CheckupEnv[] = []
afterEach(async () => {
  await clearReadFaults()
  for (const e of envs.splice(0)) await e.close()
})
async function env(): Promise<CheckupEnv> {
  const e = await checkupEnv()
  envs.push(e)
  return e
}
const GLOBAL: Scope = { kind: 'global' }
const projectOf = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })
const inProject = (workspacePath: string, partial: Partial<MemoryRecord> & { id: string }) => record({ ...partial, scope: 'workspace', workspacePath })
const keysOf = (e: CheckupEnv, round: string) => (e.db.readRound(round)?.rows ?? []).map(row => row.key)
/** 只弄坏类型那一行：id 行还在，解析不了。 */
const corrupt = async (e: CheckupEnv, id: string, scope: Scope) => corruptFile((await e.store.locate(id, scope))!.filePath, s => s.replace(/^type: .*$/m, 'type: ['))

describe.each([
  ['沿用插件起的目录名', undefined],
  ['自己起的名字', 'my-project'],
])('全库体检清不在了的项目：项目文件夹已删、记忆目录是链接，%s', (_what, linkName) => {
  /** 体检过一次之后按 state 动那个链接，再体检一次。 */
  async function rescanned(state: 'linked' | 'broken' | 'removed') {
    const e = await env()
    await mkdir(join(e.root, 'projects'))
    const project = join(e.root, 'projects', 'gone')
    await e.store.put(record({ id: 'mem_g' }))
    await e.store.put(inProject(project, { id: 'mem_p' }))
    const link = await linkProjectOutside(e.memoryRoot, join(e.root, 'volume'), project, linkName)
    const m = stubModel()
    await e.scan({ llm: m, target: { kind: 'checkup' } })
    const before = { rows: keysOf(e, project).length, hasView: await e.view(projectOf(project)) !== undefined }
    if (state === 'broken') await breakDirectory(link)
    if (state === 'removed') await rm(link)
    const listing = await e.store.listWorkspaceDirs()
    e.clock.now += 1000
    await e.scan({ llm: m, target: { kind: 'checkup' } })
    return {
      before, listed: listing.entries.length, notes: listing.directoryNotes.length, unverified: (await e.store.census())!.unverified.length,
      after: { rows: keysOf(e, project).length, hasView: await e.views.get(scopeCacheKey(projectOf(project))) !== undefined },
    }
  }

  it('链接好着时结论和视图都留着，链接删掉了就都清掉', async () => {
    expect(await rescanned('linked')).toMatchObject({ before: { rows: 1, hasView: true }, after: { rows: 1, hasView: true } })
    expect(await rescanned('removed')).toMatchObject({ before: { rows: 1, hasView: true }, unverified: 0, after: { rows: 0, hasView: false } })
  })

  it('前提：链接断了时清单里没有它、也没有说明，名单快照记着有一处核实不了', async () => {
    expect(await rescanned('broken')).toMatchObject({ before: { rows: 1, hasView: true }, listed: 0, notes: 0, unverified: 1 })
  })

  it.fails('链接断了：它查过的结论留着', async () => {
    expect((await rescanned('broken')).after.rows).toBe(1)
  })

  it.fails('链接断了：它的体检视图留着', async () => {
    expect((await rescanned('broken')).after.hasView).toBe(true)
  })
})

describe('一个范围里有一条记忆解析不了时体检这个范围', () => {
  async function rescanned() {
    const e = await env()
    await e.store.put(record({ id: 'mem_a', name: '甲' }))
    await e.store.put(record({ id: 'mem_b', name: '乙' }))
    const m = stubModel()
    await e.scan({ llm: m })
    const before = keysOf(e, 'global')
    await corrupt(e, 'mem_a', GLOBAL)
    e.clock.now += 1000
    await e.scan({ llm: m })
    const read = await e.store.readRaw(GLOBAL)
    return { before, unparsed: read.quarantined.length, calls: m.calls, after: keysOf(e, 'global') }
  }

  it('前提：两条一起查过；第二次只读得到一条，照样查完了', async () => {
    const r = await rescanned()
    expect(r.before).toHaveLength(1)
    expect(r.unparsed).toBe(1)
    expect(r.calls.map(ids => [...ids].sort())).toEqual([['mem_a', 'mem_b'], ['mem_b']])
  })

  it.fails('两条一起查过的结论留着', async () => {
    const r = await rescanned()
    expect(r.after).toEqual(expect.arrayContaining(r.before))
  })
})

const P1 = '/work/one'
const P2 = '/work/two'
const DUPLICATE = JSON.stringify({ duplicates: [{ topic: '包管理器', workspaces: [P1, P2], suggestion: '提一条全局', memoryIds: ['mem_p1', 'mem_p2'], promote: 'mem_p1' }] })

/** 两个项目各记了同一件事，体检报过跨项目重复、挂了卡；act 之后再体检一次，模型这次不再报。 */
async function crossRescanned(act: (e: CheckupEnv) => Promise<unknown>) {
  const e = await env()
  await e.store.put(inProject(P1, { id: 'mem_p1', name: '一的包管理', summary: '用 pnpm' }))
  await e.store.put(inProject(P2, { id: 'mem_p2', name: '二的包管理', summary: '用 pnpm' }))
  await e.store.put(inProject(P1, { id: 'mem_other', name: '另一条', summary: '别的事' }))
  const m = stubModel()
  m.crossReply = DUPLICATE
  await e.scan({ llm: m, target: { kind: 'checkup' } })
  const cards = async () => (await e.decisions.list()).filter(d => d.kind === 'cross-duplicate').map(d => d.memoryIds)
  const before = { cards: await cards(), rows: keysOf(e, CROSS_WS_ROUND) }
  const acted = await act(e)
  m.crossReply = '{"duplicates":[]}'
  e.clock.now += 1000
  const callsBefore = m.crossCalls
  await e.scan({ llm: m, target: { kind: 'checkup' } })
  return { before, acted, crossCalls: m.crossCalls - callsBefore, unparsed: (await e.store.readRaw(projectOf(P1), { includeArchive: true })).quarantined.length, after: { cards: await cards(), rows: keysOf(e, CROSS_WS_ROUND) } }
}

describe('比过跨项目重复之后，其中一个项目里有一条记忆解析不了', () => {
  const run = () => crossRescanned(e => corrupt(e, 'mem_other', projectOf(P1)))

  it('前提：上次比过、有结论；这次有一个文件读不出，照样重新比了一次', async () => {
    const r = await run()
    expect(r.before.rows).toHaveLength(1)
    expect(r).toMatchObject({ unparsed: 1, crossCalls: 1 })
  })

  it.fails('上次比出的结论留着', async () => {
    const r = await run()
    expect(r.after.rows).toEqual(expect.arrayContaining(r.before.rows))
  })
})

describe('跨项目重复的卡还没处理，成员的文件读不出', () => {
  it('成员在归档里、确实不在用了：卡收掉', async () => {
    const r = await crossRescanned(async e => e.store.softDelete((await e.store.get('mem_p1', projectOf(P1)))!))
    expect(r.before.cards).toEqual([['mem_p1', 'mem_p2']])
    expect(r.after.cards).toEqual([])
  })

  it('前提：解析不了、连内容都读不出，两种都定位不到那条成员，文件还在', async () => {
    const isLocated = async (e: CheckupEnv) => await e.store.locate('mem_p1', projectOf(P1)) !== undefined
    const corrupted = await crossRescanned(async (e) => { await corrupt(e, 'mem_p1', projectOf(P1)); return isLocated(e) })
    expect(corrupted).toMatchObject({ before: { cards: [['mem_p1', 'mem_p2']] }, acted: false, unparsed: 1 })
    const unreadable = await crossRescanned(async (e) => { failRead((await e.store.locate('mem_p1', projectOf(P1)))!.filePath, Infinity); return isLocated(e) })
    expect(unreadable).toMatchObject({ before: { cards: [['mem_p1', 'mem_p2']] }, acted: false, unparsed: 1 })
  })

  it.fails('解析不了：卡留着', async () => {
    expect((await crossRescanned(e => corrupt(e, 'mem_p1', projectOf(P1)))).after.cards).toEqual([['mem_p1', 'mem_p2']])
  })

  it.fails('连内容都读不出：卡留着', async () => {
    expect((await crossRescanned(async e => failRead((await e.store.locate('mem_p1', projectOf(P1)))!.filePath, Infinity))).after.cards).toEqual([['mem_p1', 'mem_p2']])
  })
})
