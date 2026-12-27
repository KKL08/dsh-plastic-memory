import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CROSS_WS_ROUND } from '../../src/governance/checkup-plan.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeCacheKey, type Scope } from '../../src/scope.ts'
import { checkupEnv, findingKeys, stubModel, type CheckupEnv, type StubFinding } from '../helpers/checkup-env.ts'
import { instructionsOf } from '../helpers/instructions.ts'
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
async function env(opts: Parameters<typeof checkupEnv>[0] = {}): Promise<CheckupEnv> {
  const e = await checkupEnv(opts)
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

  it('两条一起查过的结论留着', async () => {
    const r = await rescanned()
    expect(r.after).toEqual(expect.arrayContaining(r.before))
  })
})

describe('两条一起查过，其中一条解析不了时单查了另一条，恢复之后再体检', () => {
  const MISPLACED: StubFinding = { type: 'misplaced', ids: ['mem_a'] }
  const RULE: StubFinding = { type: 'conflict', ids: ['mem_a'], baselineRef: 'AGENTS.md', rule: 'R1' }
  /** 三轮：两条一起查，模型报 together；mem_b 解析不了，只查 mem_a，模型报 alone；恢复后内容和当初一样，连着体检两次。 */
  async function recovered(together: StubFinding[], alone: StubFinding[]) {
    const e = await env({ instructions: instructionsOf({ global: () => '规则一' }) })
    await e.store.put(record({ id: 'mem_a', name: '甲' }))
    await e.store.put(record({ id: 'mem_b', name: '乙' }))
    const m = stubModel({ findings: together })
    const views: string[][] = []
    const cards: number[] = []
    const scan = async () => {
      e.clock.now += 1000
      await e.scan({ llm: m })
      views.push(findingKeys(await e.view(GLOBAL)))
      cards.push((await e.decisions.list()).length)
    }
    await scan()
    const fault = await corrupt(e, 'mem_b', GLOBAL)
    m.findings = alone
    await scan()
    await fault.restore()
    // 之后命中库里的结论，不该再问模型
    m.findings = []
    await scan()
    await scan()
    return { views, cards, calls: m.calls.map(ids => [...ids].sort()) }
  }
  const CALLS = [['mem_a', 'mem_b'], ['mem_a']]

  it('单查时已经没有的建议不再出现', async () => {
    expect(await recovered([MISPLACED], [])).toMatchObject({ views: [['misplaced:mem_a'], [], [], []], calls: CALLS })
  })

  it('单查时新报的建议还在', async () => {
    expect(await recovered([], [MISPLACED])).toMatchObject({ views: [[], ['misplaced:mem_a'], ['misplaced:mem_a'], ['misplaced:mem_a']], calls: CALLS })
  })

  it('两条之间的冲突单查时比不了：恢复后还在', async () => {
    const r = await recovered([{ type: 'conflict', ids: ['mem_a', 'mem_b'] }], [])
    expect(r.views.slice(2)).toEqual([['conflict:mem_a+mem_b'], ['conflict:mem_a+mem_b']])
    expect(r.calls).toEqual(CALLS)
  })

  it('和规则条的冲突同样按单查的结果：没有了的不再出现，新报的还在、待处理的卡也留着', async () => {
    expect(await recovered([RULE], [])).toMatchObject({ views: [['conflict:mem_a'], [], [], []], calls: CALLS })
    const conflict = ['conflict:mem_a']
    expect(await recovered([], [RULE])).toMatchObject({ views: [[], conflict, conflict, conflict], cards: [0, 1, 1, 1], calls: CALLS })
  })
})

it('解析不了的那条后来删掉了：命中单查的结论，更早一起查过的那份清掉', async () => {
  const e = await env()
  await e.store.put(record({ id: 'mem_a', name: '甲' }))
  await e.store.put(record({ id: 'mem_b', name: '乙' }))
  const m = stubModel()
  const scan = async () => {
    e.clock.now += 1000
    await e.scan({ llm: m })
    return keysOf(e, 'global')
  }
  const [together] = await scan()
  const { filePath } = (await e.store.locate('mem_b', GLOBAL))!
  await corrupt(e, 'mem_b', GLOBAL)
  const kept = await scan()
  expect(kept).toHaveLength(2)
  await rm(filePath)
  expect(await scan()).toEqual(kept.filter(key => key !== together))
  expect(m.calls).toHaveLength(2)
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

  it('上次比出的结论留着', async () => {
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

  it('解析不了：卡留着', async () => {
    expect((await crossRescanned(e => corrupt(e, 'mem_p1', projectOf(P1)))).after.cards).toEqual([['mem_p1', 'mem_p2']])
  })

  it('连内容都读不出：卡留着', async () => {
    expect((await crossRescanned(async e => failRead((await e.store.locate('mem_p1', projectOf(P1)))!.filePath, Infinity))).after.cards).toEqual([['mem_p1', 'mem_p2']])
  })
})

it('比过跨项目重复，一个项目里有一条解析不了时又比过一次：恢复之后重新比，不拿最早那次的结论', async () => {
  const e = await env()
  await e.store.put(inProject(P1, { id: 'mem_p1', name: '一的包管理', summary: '用 pnpm' }))
  await e.store.put(inProject(P2, { id: 'mem_p2', name: '二的包管理', summary: '用 pnpm' }))
  await e.store.put(inProject(P1, { id: 'mem_other', name: '另一条', summary: '别的事' }))
  const m = stubModel()
  const scan = async () => {
    e.clock.now += 1000
    const r = await e.scan({ llm: m, target: { kind: 'checkup' } })
    return r.kind === 'checkup' ? r.duplicates.items.map(d => d.topic) : r
  }
  m.crossReply = DUPLICATE
  expect(await scan()).toEqual(['包管理器'])
  const fault = await corrupt(e, 'mem_other', projectOf(P1))
  m.crossReply = '{"duplicates":[]}'
  expect(await scan()).toEqual([])
  await fault.restore()
  expect(await scan()).toEqual([])
  expect(m.crossCalls).toBe(3)
  expect(await scan()).toEqual([])
  expect(m.crossCalls).toBe(3)
})

it('停手的日志里，项目路径、记忆 id、条目 id 遮过密钥、不带换行，每处各一条', async () => {
  const e = await env()
  const token = `ghp_${'x'.repeat(36)}`
  const project = `/work/${token}\n[plastic-memory] 伪造的一行`
  await e.store.put(inProject(project, { id: 'mem_kept', globalCandidate: true }))
  await e.store.put(inProject(project, { id: 'mem_other' }))
  await e.store.put(inProject(P2, { id: 'mem_p2' }))
  const m = stubModel()
  const scan = async () => {
    e.clock.now += 1000
    await e.scan({ llm: m, target: { kind: 'checkup' } })
  }
  await scan()
  await e.decisions.settle((await e.decisions.list())[0]!.id, 'keep-local', e.clock.now)
  const card = `pd_1\n${token}`
  await e.pending.put(card, { id: card, kind: 'cross-duplicate', memoryIds: [token, 'mem_p2'], workspaces: [project, P2], summary: '重复', firstSeenAt: 1, fingerprint: 'f' })
  // 内容读不出，认不出是哪一条
  failRead((await e.store.locate('mem_kept', projectOf(project)))!.filePath, Infinity)
  e.logs.length = 0
  await scan()
  const held = e.logs.filter(line => /先留着|这次不清/.test(line))
  expect(held).toEqual([
    expect.stringContaining('它的旧结论这次不清'),
    expect.stringContaining('1 条「留在本项目」的结论先留着'),
    expect.stringContaining('跨项目比较的旧结论这次不清'),
    expect.stringMatching(/说不准 .+ 还在不在用，跨项目重复的卡 pd_1 .+ 先留着/),
  ])
  for (const line of held) {
    expect(line).not.toContain(token)
    expect(line).not.toContain('\n')
  }
})
