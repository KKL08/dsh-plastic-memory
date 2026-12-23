import { describe, expect, it } from 'vitest'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DREAM_SNAPSHOTS_DIR, GLOBAL_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { basisOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { kindOf, type DreamsResult } from '../../src/governance/schema.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { byPosition } from '../../src/storage/table.ts'
import { atomicWrite } from '../../src/storage/state-files.ts'
import { DreamSnapshots, NEXT_RUN_NOTE_FILE } from '../../src/governance/dream-snapshots.ts'
import { DREAMS_RESTORE_NOTE_MAX } from '../../src/gui/contract.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { countDreamChanges, readDreamMarks, withRestoreNote } from '../../src/tools/dreams-run.ts'
import { restoreNoteSection } from '../helpers/restore-note.ts'
import { env, err, ok, root } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { writeTopicIndex } from '../helpers/topic-fixture.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 还原时写下不满意的地方（下次运行的注意事项）和梦境处理掉的矛盾在还原后重新挂卡：走界面命令，真实临时目录和侧表。

const G: Scope = { kind: 'global' }
const quiet = { info() {}, warn() {}, error() {} }
type Env = ReturnType<typeof env>

const world = (opts: Parameters<typeof env>[0] = {}) => env({ withDreams: true, dreamSnapshots: {}, ...opts })
const label = (scope: Scope) => (scope.kind === 'global' ? 'global' : scope.workspacePath)
const must = async (e: Env, id: string, scope: Scope = G) => { const f = await e.store.locate(id, scope); return byPosition(f!) }
const restoreDir = (scope: Scope) => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update(scopeKey(scope)).digest('hex'))
const chainNote = async (chain: string, scope: Scope = G) => JSON.parse(await readFile(join(restoreDir(scope), `${chain}.json`), 'utf8')) as Record<string, unknown>

/** 一次梦境运行（自成一串）：开串、拍包、建批次条目，act 里做梦境的改动，最后结账。返回串 id。 */
async function dream(e: Env, runId: string, act: (runId: string) => Promise<void>, scope: Scope = G): Promise<string> {
  const snaps = e.dreamSnapshots!
  const chain = await e.store.writeSection(() => snaps.begin(scope, runId, runId))
  await snaps.take(scope, chain!)
  await e.decisions.addDreamsRun(runId, { summary: '记忆梦境', workspace: label(scope) }, e.clock.now)
  await act(runId)
  await e.store.writeSection(() => e.decisions.finishChangeRun(runId, { writes: [] }))
  return chain!
}

async function apply(e: Env, runId: string, ops: ChangeOp[]) {
  const r = await applyChangeset(ops, { entryId: runId, by: 'dreams', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  expect(r.groups?.every(g => g.state === 'applied') ?? true, JSON.stringify(r)).toBe(true)
}

const editOp = (r: MemoryRecord, id: string, patch: Record<string, unknown>): ChangeOp => ({
  id, kind: 'edit', memoryId: r.id, scopeKey: r.scope === 'global' ? 'global' : scopeKey({ kind: 'workspace', workspacePath: r.workspacePath! }), basis: [basisOf(r)], patch,
  expect: Object.fromEntries(Object.keys(patch).map(k => [k, (r as unknown as Record<string, unknown>)[k] ?? null])),
})

/** 一个范围的三条（缺省全局）：甲乙在主题「发版」，丙在「未整理」。 */
async function seed(e: Env, scope: Scope = G) {
  const at = scope.kind === 'global' ? {} : { scope: 'workspace' as const, workspacePath: scope.workspacePath }
  for (const [id, name] of [['mem_a', '甲'], ['mem_b', '乙'], ['mem_c', '丙']] as const) {
    await e.store.create(record({ id, name, summary: `${name}的摘要`, content: `${name}的正文。`, ...at, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
  }
  await writeTopicIndex(scope.kind === 'global' ? join(root, GLOBAL_DIR) : (await e.store.scopeDirs(scope))[0]!, [{ name: '发版', about: '发版的说明', members: ['mem_a', 'mem_b'] }])
  await e.store.maintain(scope)
}

/** 梦境改一条的摘要（自成一串）。 */
const editRun = (e: Env, runId: string, id: string, summary: string) => dream(e, runId, async run => apply(e, run, [editOp(await must(e, id), `o-${runId}`, { summary })]))

const restore = (e: Env, chain: string, note?: string, scope: Scope = G) => e.run({ cmd: 'restore-dreams-run', scope, chain, ...(note !== undefined ? { note } : {}) })
const undoRestore = (e: Env, scope: Scope = G) => e.run({ cmd: 'undo-dreams-restore', scope })
const runOf = async (e: Env, entryId: string) => {
  const r = ok(await e.run({ cmd: 'dreams-report', scope: G })).dreamsReport!
  if (r.status !== 'ready') throw new Error('报告应当读得出')
  return r.runs.find(run => run.entryId === entryId)!
}
/** 一份快照，写还原记录、下次运行的注意事项时按 isBroken 判断要不要在这一笔停下（模拟还原做到一半进程没了）。 */
const breakingWrites = (e: Env, isBroken: (path: string, text: string) => boolean) => new DreamSnapshots({
  dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store: e.store, decisions: e.decisions, retentionMs: () => RETENTION_MS, isEnabled: () => true, now: () => e.clock.now, log: quiet,
  atomicWrite: async (path, text) => {
    if (isBroken(path, text)) throw new Error('还原中断')
    await atomicWrite(path, text)
  },
})

const NOTE = '合并得太多，说的不是一回事的不要并'

describe('还原时写下不满意的地方', () => {
  it('写了：原文存成这个范围下一次运行的注意事项，也记在所选那一串的说明上；运行记录里这一串带着它', async () => {
    const e = world()
    await seed(e)
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    ok(await restore(e, chain, NOTE))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe(NOTE)
    expect((await chainNote(chain)).restoreNote).toBe(NOTE)
    expect(await runOf(e, 'run_1')).toMatchObject({ state: 'restored', restoreNote: NOTE })
  })

  it.each([['没写', undefined], ['只写了空白', '  \n ']])('%s：什么都不存，运行记录里没有说明', async (_case, note) => {
    const e = world()
    await seed(e)
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    ok(await restore(e, chain, note))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBeUndefined()
    expect(await readdir(restoreDir(G))).not.toContain('next-run-note.json')
    expect((await chainNote(chain)).restoreNote).toBeUndefined()
    expect(await runOf(e, 'run_1')).not.toHaveProperty('restoreNote')
  })

  it('意见前后的空白去掉再存', async () => {
    const e = world()
    await seed(e)
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    ok(await restore(e, chain, `  ${NOTE}\n`))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe(NOTE)
  })

  it(`超过 ${DREAMS_RESTORE_NOTE_MAX} 字：命令不收，什么都不还原；正好 ${DREAMS_RESTORE_NOTE_MAX} 字照常收`, async () => {
    const e = world()
    await seed(e)
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    expect(err(await restore(e, chain, '多'.repeat(DREAMS_RESTORE_NOTE_MAX + 1))).code).toBe('invalid-args')
    expect((await must(e, 'mem_a')).summary).toBe('梦境改的摘要')
    ok(await restore(e, chain, '够'.repeat(DREAMS_RESTORE_NOTE_MAX)))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe('够'.repeat(DREAMS_RESTORE_NOTE_MAX))
  })

  it('意见原文末尾带句末标点（可能连着好几个）：接进提示词那一节时去掉，引号后面只有一个句号；中间的标点和没带标点的原样', () => {
    const base = { system: '系统', user: '用户' }
    for (const text of [`${NOTE}。`, `${NOTE}。。`, `${NOTE}！？`, `${NOTE}...`, `${NOTE}…`, `${NOTE}．`, `${NOTE}!?`, NOTE]) {
      expect(withRestoreNote(base, text)).toEqual({ system: `系统\n\n${restoreNoteSection(NOTE)}`, user: '用户' })
    }
    expect(withRestoreNote(base, '先别并。说的不是一回事')).toEqual({ system: `系统\n\n${restoreNoteSection('先别并。说的不是一回事')}`, user: '用户' })
    expect(withRestoreNote(base, undefined)).toBe(base)
  })

  it('下一串开始前又还原了一串并写了新的：新的替换旧的；撤回这次还原删掉它写下的注意事项，先前那串的说明不动', async () => {
    const e = world()
    await seed(e)
    const first = await editRun(e, 'run_1', 'mem_a', '第一次改的摘要')
    e.clock.now += 10
    const second = await editRun(e, 'run_2', 'mem_b', '第二次改的摘要')
    ok(await restore(e, second, '旧的意见'))
    e.clock.now += 10
    ok(await restore(e, first, NOTE))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe(NOTE)
    ok(await undoRestore(e))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBeUndefined()
    expect((await chainNote(first)).restoreNote).toBeUndefined()
    expect((await chainNote(second)).restoreNote).toBe('旧的意见')
  })

  it('撤回的那次还原没写意见：先前那次还原写下、还没用掉的注意事项留着', async () => {
    const e = world()
    await seed(e)
    const first = await editRun(e, 'run_1', 'mem_a', '第一次改的摘要')
    e.clock.now += 10
    const second = await editRun(e, 'run_2', 'mem_b', '第二次改的摘要')
    ok(await restore(e, second, NOTE))
    e.clock.now += 10
    ok(await restore(e, first))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe(NOTE)
    ok(await undoRestore(e))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe(NOTE)
  })

  it('还原写完注意事项、标成已完成之前中断：「回到还原前」删掉这次写下的注意事项，这一串回到没还原过（没有 restoredAt、没有意见原文）', async () => {
    const e = world()
    await seed(e)
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    // 还原记录改成已完成的那一笔写不进去：之前的写回、说明、注意事项都已写下
    const breaking = breakingWrites(e, (path, text) => path.endsWith('restore.json') && (JSON.parse(text) as { state: string }).state === 'completed')
    await expect(breaking.restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots }, undefined, 'default', NOTE)).rejects.toThrow('还原中断')
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe(NOTE)
    expect((await chainNote(chain)).restoreNote).toBe(NOTE)
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'rollback' }))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBeUndefined()
    const note = await chainNote(chain)
    expect([note.restoredAt, note.restoreNote]).toEqual([undefined, undefined])
  })

  it('先前那次还原写下的注意事项还没用掉，这次还原没写意见、中断后「回到还原前」：只删这次写下的，先前那份留着', async () => {
    const e = world()
    await seed(e)
    const first = await editRun(e, 'run_1', 'mem_a', '第一次改的摘要')
    e.clock.now += 10
    const second = await editRun(e, 'run_2', 'mem_b', '第二次改的摘要')
    ok(await restore(e, second, NOTE))
    e.clock.now += 10
    const breaking = breakingWrites(e, (path, text) => path.endsWith('restore.json') && (JSON.parse(text) as { state: string }).state === 'completed')
    await expect(breaking.restore(G, first, { decisions: e.decisions, snapshots: e.snapshots }, undefined, 'default')).rejects.toThrow('还原中断')
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'rollback' }))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe(NOTE)
    expect((await chainNote(second)).restoreNote).toBe(NOTE)
  })

  it('注意事项文件读不出时撤回这次还原：照现有错误路径报错，报错里带着这个文件的路径', async () => {
    const e = world()
    await seed(e)
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    ok(await restore(e, chain, NOTE))
    const path = join(restoreDir(G), NEXT_RUN_NOTE_FILE)
    await writeFile(path, '{坏的')
    expect(JSON.stringify(err(await undoRestore(e)))).toContain(`下次运行的注意事项读不出：${JSON.stringify(path).slice(1, -1)}`)
  })

  it('还原中断后「继续还原」：照还原记录里的原文写下注意事项', async () => {
    const e = world()
    await seed(e)
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    const breaking = breakingWrites(e, path => path.endsWith('next-run-note.json'))
    await expect(breaking.restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots }, undefined, 'default', NOTE)).rejects.toThrow('还原中断')
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBeUndefined()
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' }))
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe(NOTE)
    expect(await runOf(e, 'run_1')).toMatchObject({ state: 'restored', restoreNote: NOTE })
  })

  it('还原之后下一次运行的变化数：被还原的那条算变过，运行之后新存的照样算', async () => {
    const e = world()
    await seed(e)
    const dreams = e.dreams!
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    // 这次运行做完时记下的基线：梦境自己改的那条按改后的样子记
    await dreams.begin(G, 'run_1', e.clock.now - 5)
    const marks = (await readDreamMarks(e.store, G))!
    await dreams.complete(G, { runId: 'run_1', startedAt: e.clock.now - 5, endedAt: e.clock.now - 4 }, marks, { runId: 'run_1', kind: 'completed', by: 'manual', endedAt: e.clock.now - 4, steps: [], usageTokens: 0 })
    await e.store.create(record({ id: 'mem_new', name: '之后新存的', summary: '之后新存的摘要', content: '之后新存的正文。', createdAt: e.clock.now, updatedAt: e.clock.now }))
    expect(await countDreamChanges({ store: e.store, dreams }, G, 'run_1')).toBe(1)
    ok(await restore(e, chain, NOTE))
    expect(await countDreamChanges({ store: e.store, dreams }, G, 'run_1')).toBe(2)
  })

  it('过了保留期的清扫不把注意事项当包或说明清掉：还没用掉就一直留着', async () => {
    const e = world()
    await seed(e)
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    ok(await restore(e, chain, NOTE))
    await e.dreamSnapshots!.sweep(e.clock.now + 2 * RETENTION_MS)
    expect(await readdir(restoreDir(G))).not.toContain('restore.json')
    expect(await e.dreamSnapshots!.nextRunNote(G)).toBe(NOTE)
  })

  it('还原不改梦境基线、被否结论和回看水位：梦境记录和基线在还原前后一样', async () => {
    const e = world()
    await seed(e)
    const dreams = e.dreams!
    await dreams.begin(G, 'run_0', e.clock.now - 5)
    const marks = { mem_a: 'a-print', mem_b: 'b-print' }
    await dreams.complete(G, { runId: 'run_0', startedAt: e.clock.now - 5, endedAt: e.clock.now - 4 }, marks, { runId: 'run_0', kind: 'completed', by: 'manual', endedAt: e.clock.now - 4, steps: [], usageTokens: 0 })
    await dreams.noteUndoneMerges(G, ['merge:mem_a+mem_b'], e.clock.now - 3)
    const chain = await editRun(e, 'run_1', 'mem_a', '梦境改的摘要')
    const before = { state: await dreams.read(), baseline: await dreams.baseline(G, 'run_0') }
    ok(await restore(e, chain, NOTE))
    expect({ state: await dreams.read(), baseline: await dreams.baseline(G, 'run_0') }).toEqual(before)
    expect(before.baseline).toEqual({ kind: 'ok', marks })
  })
})

describe('梦境处理掉的矛盾：还原后重新挂卡', () => {
  /**
   * 体检挂了一张冲突卡（乙在前、甲在后），梦境处理掉它：改写甲、删卡、在批次条目上记处理的结果。
   * isLegacy：升级前的运行，结果里没有发现描述和成员顺序。
   */
  async function resolveRun(e: Env, opts: { isLegacy?: boolean; scope?: Scope } = {}) {
    const scope = opts.scope ?? G
    const pair = [await must(e, 'mem_b', scope), await must(e, 'mem_a', scope)]
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_b', 'mem_a'], summary: '发版流程的说法对不上', workspaces: [label(scope), label(scope)], fingerprint: conflictFingerprint(pair) }, e.clock.now)
    const chain = await dream(e, 'run_1', async (run) => {
      await apply(e, run, [editOp(await must(e, 'mem_a', scope), 'o-fix', { content: '梦境改正的甲。' })])
      await e.decisions.dropResolvedFinding(entry.id)
      const result: DreamsResult = {
        group: 'g-resolve', fromKind: 'conflict', change: 'correct', newer: 'mem_b', older: 'mem_a', reason: '用户后来改了说法', excerpts: [], at: e.clock.now,
        ...(opts.isLegacy === true ? {} : { summary: entry.summary, memoryIds: [...entry.memoryIds] }),
      }
      expect(await e.decisions.appendDreamsResult(run, result)).toBe(true)
    }, scope)
    expect(await e.decisions.get(entry.id)).toBeUndefined()
    return chain
  }
  const openCards = async (e: Env) => (await e.decisions.list()).filter(d => d.settled === undefined)

  it('默认还原：待处理里重新出现这张卡（原种类、原描述、原成员顺序，没有处理建议）；确认框报会重新出现的矛盾数', async () => {
    const e = world()
    await seed(e)
    const chain = await resolveRun(e)
    expect(ok(await e.run({ cmd: 'restore-dreams-run', scope: G, chain, preview: true })).dreamsRestore).toMatchObject({ findings: 1 })
    expect(ok(await restore(e, chain)).dreamsRestore).toMatchObject({ findings: 1 })
    const cards = await openCards(e)
    expect(cards).toHaveLength(1)
    const [card] = cards
    expect([kindOf(card!), card!.summary, card!.memoryIds, card!.workspaces]).toEqual(['conflict', '发版流程的说法对不上', ['mem_b', 'mem_a'], ['global', 'global']])
    expect(card!.fingerprint).toBe(conflictFingerprint([await must(e, 'mem_b'), await must(e, 'mem_a')]))
    expect(card!.plan).toBeUndefined()
    expect(card!.suggestion).toBeUndefined()
  })

  it('完整还原（项目范围）同样挂回', async () => {
    const WS: Scope = { kind: 'workspace', workspacePath: '/proj/findings' }
    const e = world({ workspacePath: '/proj/findings' })
    await seed(e, WS)
    const chain = await resolveRun(e, { scope: WS })
    expect(ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain, preview: true, option: 'full' })).dreamsRestoreFull).toMatchObject({ findings: 1 })
    ok(await e.run({ cmd: 'restore-dreams-run', scope: WS, chain, option: 'full' }))
    expect((await openCards(e)).map(c => [c.memoryIds, c.workspaces])).toEqual([[['mem_b', 'mem_a'], ['/proj/findings', '/proj/findings']]])
  })

  it('撤回这次还原：还原时重新挂出的卡一起收掉，别的卡留着', async () => {
    const e = world()
    await seed(e)
    const chain = await resolveRun(e)
    ok(await restore(e, chain))
    const { entry: other } = await e.decisions.upsert({ memoryIds: ['mem_c', 'mem_d'], summary: '另一对说法对不上', workspaces: ['global', 'global'] }, e.clock.now + 1)
    ok(await undoRestore(e))
    expect((await must(e, 'mem_a')).content).toBe('梦境改正的甲。')
    expect((await openCards(e)).map(c => c.id)).toEqual([other.id])
  })

  it('还原之前就挂着的同一对：撤回还原不收', async () => {
    const e = world()
    await seed(e)
    const chain = await resolveRun(e)
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_b', 'mem_a'], summary: '改正之后又发现对不上', workspaces: ['global', 'global'] }, e.clock.now)
    e.clock.now += 10
    ok(await restore(e, chain))
    ok(await undoRestore(e))
    expect((await openCards(e)).map(c => c.id)).toEqual([entry.id])
  })

  it('升级前的运行（结果里没有发现描述和成员顺序）：还原照常做，不挂卡，确认框不报', async () => {
    const e = world()
    await seed(e)
    const chain = await resolveRun(e, { isLegacy: true })
    expect(ok(await e.run({ cmd: 'restore-dreams-run', scope: G, chain, preview: true })).dreamsRestore).not.toHaveProperty('findings')
    ok(await restore(e, chain))
    expect((await must(e, 'mem_a')).content).toBe('甲的正文。')
    expect(await openCards(e)).toEqual([])
  })

  /** 甲换成一个在别处不会出现的名称和摘要（还原记录里搜得到搜不到它，按这两样认），正文带密钥（在用的也能彻底删除）。 */
  const NAME = '只此一条的名称'
  const SUMMARY = '只此一条的摘要'
  const rename = async (e: Env) => { await e.store.update({ id: 'mem_a' }, r => ({ ...r, name: NAME, summary: SUMMARY, content: `甲的正文 ${FAKE_SECRET.sk}` }), G) }
  const findingsOf = async () => (JSON.parse(await recordText()) as { findings?: Array<{ memoryIds: string[] }> }).findings
  const recordText = () => readFile(join(restoreDir(G), 'restore.json'), 'utf8')

  it('还原做完之后彻底删除矛盾里的一条：还原记录里搜不到它的名称和摘要（主题页的成员行去掉、含它的那张卡去掉）；撤回不报错，确认框和结果的条数对得上', async () => {
    const e = world()
    await seed(e)
    await rename(e)
    const chain = await resolveRun(e)
    ok(await restore(e, chain))
    const before = await recordText()
    expect(before).toContain(NAME)
    expect(before).toContain(SUMMARY)
    expect((JSON.parse(before) as { findings?: unknown[] }).findings).toHaveLength(1)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G }))
    const after = await recordText()
    expect(after).not.toContain(NAME)
    expect(after).not.toContain(SUMMARY)
    expect(JSON.parse(after)).not.toHaveProperty('findings')
    // 别的成员行还在
    expect(after).toContain('乙的摘要')
    const counts = ok(await e.run({ cmd: 'undo-dreams-restore', scope: G, preview: true })).dreamsRestoreUndo
    expect(counts).toEqual({ restored: 0, changedAfter: 0 })
    expect(ok(await undoRestore(e)).dreamsRestoreUndo).toEqual(counts)
  })

  it('还原挂卡之前中断、中断期间彻底删除矛盾里的一条：还原记录里含它的那张卡去掉，「继续还原」不报错，少挂回这一张卡', async () => {
    const e = world()
    await seed(e)
    await rename(e)
    const chain = await resolveRun(e)
    // 维护（挂卡之前的那一步）做不下去：写回已经做完，卡还没挂
    const store = new Proxy(e.store, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver)
        return key === 'maintain' ? async () => { throw new Error('还原中断') } : value
      },
    })
    const breaking = new DreamSnapshots({ dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store, decisions: e.decisions, atomicWrite, retentionMs: () => RETENTION_MS, isEnabled: () => true, now: () => e.clock.now, log: quiet })
    await expect(breaking.restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })).rejects.toThrow('还原中断')
    expect(await findingsOf()).toMatchObject([{ memoryIds: ['mem_b', 'mem_a'] }])
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G }))
    const text = await recordText()
    expect(text).not.toContain(NAME)
    expect(text).not.toContain(SUMMARY)
    expect(await findingsOf()).toBeUndefined()
    ok(await e.run({ cmd: 'resume-dreams-restore', scope: G, choice: 'continue' }))
    expect(await openCards(e)).toEqual([])
  })

  /** 一份快照：store 的 key 方法第一次被调用时先彻底删除甲（另一处在这时动手），写下的还原记录原文按先后收在 written 里。 */
  const deletingMidway = (e: Env, key: 'maintain' | 'get') => {
    let isFired = false
    const written: string[] = []
    const store = new Proxy(e.store, {
      get: (target, k, receiver) => {
        const value = Reflect.get(target, k, receiver)
        if (k !== key) return value
        return async (...args: unknown[]) => {
          if (!isFired) { isFired = true; ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G })) }
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
        }
      },
    })
    const snaps = new DreamSnapshots({
      dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store, decisions: e.decisions, retentionMs: () => RETENTION_MS, isEnabled: () => true, now: () => e.clock.now, log: quiet,
      atomicWrite: async (path, text) => { if (path.endsWith('restore.json')) written.push(text); await atomicWrite(path, text) },
    })
    return { snaps, written }
  }

  it('还原进行中（写回之后的维护时）另一处彻底删除矛盾里的一条：做完后还原记录里没有含它的卡，也搜不到它的名称和摘要，不挂回这张卡', async () => {
    const e = world()
    await seed(e)
    await rename(e)
    const chain = await resolveRun(e)
    const { snaps } = deletingMidway(e, 'maintain')
    await snaps.restore(G, chain, { decisions: e.decisions, snapshots: e.snapshots })
    const text = await recordText()
    expect(JSON.parse(text)).toMatchObject({ state: 'completed' })
    expect(await findingsOf()).toBeUndefined()
    expect(text).not.toContain(NAME)
    expect(text).not.toContain(SUMMARY)
    expect(await openCards(e)).toEqual([])
  })

  it('开始撤回、标成撤回中之前另一处彻底删除矛盾里的一条：写下的撤回中记录里没有含它的卡，也搜不到它的名称和摘要', async () => {
    const e = world()
    await seed(e)
    await rename(e)
    const chain = await resolveRun(e)
    ok(await restore(e, chain))
    expect(await findingsOf()).toHaveLength(1)
    const { snaps, written } = deletingMidway(e, 'get')
    await snaps.undoRestore(G, (await e.dreams!.read()).records.get(scopeKey(G)))
    const undoing = written.find(text => (JSON.parse(text) as { state: string }).state === 'undoing')!
    expect(undoing).toBeDefined()
    expect(JSON.parse(undoing)).not.toHaveProperty('findings')
    expect(undoing).not.toContain(NAME)
    expect(undoing).not.toContain(SUMMARY)
  })

  it('其中一条在还原时已彻底删除：不挂这张卡', async () => {
    const e = world()
    await seed(e)
    const chain = await resolveRun(e)
    await e.store.hardDelete(await must(e, 'mem_b'), { at: G })
    ok(await restore(e, chain))
    expect(await openCards(e)).toEqual([])
  })
})
