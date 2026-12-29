import { describe, expect, it } from 'vitest'
import { access, chmod, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commitChange } from '../../src/commit-change.ts'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { GUI_VIEW_DIR, libraryViewSchema, memoryDetailSchema, type LinkEdge, type MemoryCommand, type RecentAction } from '../../src/gui/contract.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { scanFingerprint, scopeKeyOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import { tierPlan } from '../../src/governance/dreams-tiers.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { premiseDigest } from '../../src/links.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeAt, type Scope } from '../../src/scope.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { HISTORY_DIR, workspaceDirName, GLOBAL_DIR } from '../../src/storage/paths.ts'
import { MERGED_VERSION, STATE_CHANGE_VERSION, layerOf, newVersionId } from '../../src/storage/history.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { recoveredVersion } from '../../src/tools/dreams-drill.ts'
import { allEntries, env, err, memoryTree, ok, OTHER_WS, root, SESSION_WS } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { instructionFixture, noInstructions } from '../helpers/instructions.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 记忆详情的两条只读命令：memory-detail 读这条记忆的历史版本和一层链接，read-version 读一版。
// 真实临时目录上的文件表和侧表，宿主那一侧（借来的会话）换成测试桩。

const WS = SESSION_WS
const MINUTE = 60_000
const GLOBAL: Scope = { kind: 'global' }
type Env = ReturnType<typeof env>

const ws = (partial: Partial<MemoryRecord> = {}) => record({ scope: 'workspace', workspacePath: WS, ...partial })

/** 过一分钟做一次状态变化，留一版历史。 */
async function changeState(e: Env, m: Pick<MemoryRecord, 'id' | 'workspacePath'>, content: string, reason: string) {
  e.clock.now += MINUTE
  const scope = scopeAt(m.workspacePath)
  const target = (await e.store.get(m.id, scope))!
  const r = await commitChange({ target, scope, kind: 'state-change', fields: { content }, by: 'main', reason, at: e.clock.now }, e)
  if (r.kind !== 'written') throw new Error(JSON.stringify(r))
}

const detailOf = async (e: Env, memoryId: string, layer: Scope) => ok(await e.run({ cmd: 'memory-detail', memoryId, layer })).detail!
const historyDirOf = (id: string) => join(root, workspaceDirName(WS), HISTORY_DIR, encodeURIComponent(id))
/** 项目层里这条记忆的历史版本文件名（排好序）；目录不在为空。 */
const historyFiles = async (id: string) => (await readdir(historyDirOf(id)).catch(() => [] as string[])).sort()
const edgeKey = (edge: LinkEdge) => `${edge.direction}:${edge.kind}:${edge.node.id}`

describe('memory-detail：历史版本', () => {
  it('列出各版，新的在前：时段、变化原因（遮盖密钥、折成一行）、事实时间、出处会话', async () => {
    const e = env()
    const m = ws({ id: 'mem_deploy', name: '部署方式', content: '第一版', factTime: '2026-03', createdAt: e.clock.now, source: { sessionId: 'sess-first', eventRange: [0, 1], sourceMode: 'user-explicit' } })
    await e.store.create(m)
    await changeState(e, m, '第二版', `换成乙\n密钥是 ${FAKE_SECRET.sk}`)
    await changeState(e, m, '第三版', '换成丙')
    const { history, memory, status } = await detailOf(e, m.id, scopeAt(WS))
    expect(status).toBe('active')
    expect(memory.content).toBe('第三版')
    expect(history.isComplete).toBe(true)
    expect(history.versions.map(v => v.reason)).toEqual(['换成丙', `换成乙 密钥是 ${SECRET_MASK}`])
    const [second, first] = history.versions
    expect(first).toMatchObject({ startedAt: m.createdAt, endedAt: second!.startedAt, factTime: '2026-03', sourceSessionId: 'sess-first' })
    expect(first!.mergedFrom).toBeUndefined()
  })

  it('合并过别的记忆：被合并方软删期间详情和时间线只列保留方自己的版本；按被合并方那一版的号读回找不到；它的历史里有坏文件也不算没读全', async () => {
    const e = env()
    const keeper = ws({ id: 'mem_keeper', name: '留下的', content: '甲一' })
    const gone = ws({ id: 'mem_gone', name: `并进去的 ${FAKE_SECRET.github}`, content: '乙一' })
    await e.store.create(keeper)
    await e.store.create(gone)
    await changeState(e, keeper, '甲二', '甲换了')
    await changeState(e, gone, '乙二', '乙换了')
    const [goneVersion] = await historyFiles(gone.id)
    const mergedInto = { id: keeper.id, scopeKey: WS, as: 'merge' as const }
    expect(await e.store.softDeleteUnlessSecret(gone, { at: scopeAt(WS), now: e.clock.now, mergedInto, isSecret: () => false })).toBe('deleted')
    const during = (await detailOf(e, keeper.id, scopeAt(WS))).history
    expect(during.versions.map(v => [v.reason, v.mergedFrom?.id ?? null])).toEqual([['甲换了', null]])
    expect(during.isComplete).toBe(true)
    // 升级前的详情给被合并方那一版编的号就是它的文件名（不撞号时）
    expect(ok(await e.run({ cmd: 'read-version', memoryId: keeper.id, layer: scopeAt(WS), versionId: goneVersion!.replace(/\.md$/, '') })).version).toEqual({ status: 'missing', isComplete: true })
    const lane = async () => {
      const timeline = ok(await e.run({ cmd: 'timeline', layer: scopeAt(WS) })).timeline!
      if (timeline.status !== 'ready') throw new Error(JSON.stringify(timeline))
      const found = timeline.topics.flatMap(topic => topic.lanes).find(l => l.id === keeper.id)!
      return { segments: found.segments.map(seg => seg.versionId === undefined), isHistoryComplete: found.isHistoryComplete }
    }
    expect(await lane()).toEqual({ segments: [false, true], isHistoryComplete: true })
    await writeFile(join(historyDirOf(gone.id), '19990101T000000000Z.md'), '这不是一个版本文件\n')
    expect((await detailOf(e, keeper.id, scopeAt(WS))).history).toEqual(during)
    expect(await lane()).toEqual({ segments: [false, true], isHistoryComplete: true })
  })

  it('合并过别的记忆：被合并方到期清扫或在最近删除里彻底删除后，它的文件和历史都不在，保留方的历史文件和详情不变', async () => {
    for (const via of ['maintain', 'hard-delete'] as const) {
      const e = env()
      const keeper = ws({ id: `mem_keeper_${via}`, name: `留下的 ${via}`, content: '甲一' })
      const gone = ws({ id: `mem_gone_${via}`, name: `并进去的 ${via}`, content: '乙一' })
      await e.store.create(keeper)
      await e.store.create(gone)
      await changeState(e, keeper, '甲二', '甲换了')
      await changeState(e, gone, '乙二', '乙换了')
      expect(await e.store.softDeleteUnlessSecret(gone, { at: scopeAt(WS), now: e.clock.now, mergedInto: { id: keeper.id, scopeKey: WS, as: 'merge' } })).toBe('deleted')
      const before = { files: await historyFiles(keeper.id), detail: (await detailOf(e, keeper.id, scopeAt(WS))).history }
      if (via === 'maintain') {
        e.clock.now += RETENTION_MS + MINUTE
        await e.store.maintain(scopeAt(WS))
      } else ok(await e.run({ cmd: 'hard-delete', memoryId: gone.id, layer: scopeAt(WS) }))
      expect(await e.store.get(gone.id, scopeAt(WS)), via).toBeUndefined()
      expect(await historyFiles(gone.id), via).toEqual([])
      expect({ files: await historyFiles(keeper.id), detail: (await detailOf(e, keeper.id, scopeAt(WS))).history }, via).toEqual(before)
    }
  })

  it('已放过来的并入版本：「并入自」的名称遮盖过密钥', async () => {
    const e = env()
    const keeper = ws({ id: 'mem_keeper', name: '留下的', content: '甲一' })
    await e.store.create(keeper)
    const layer = layerOf((await e.store.locate(keeper.id, scopeAt(WS)))!)
    const old = ws({ id: 'mem_old', name: `旧的 ${FAKE_SECRET.github}`, content: '乙一' })
    await e.store.history.place(layer, keeper.id, { versionId: newVersionId(e.clock.now - MINUTE, []), record: old, extras: {}, startedAt: e.clock.now - 2 * MINUTE, endedAt: e.clock.now - MINUTE, kind: MERGED_VERSION, writes: [], mergedFrom: old.id, mergedFromScope: WS })
    const [placed] = (await detailOf(e, keeper.id, scopeAt(WS))).history.versions
    expect(placed!.mergedFrom).toEqual({ id: old.id, name: `旧的 ${SECRET_MASK}` })
  })

  it('并成版本：被替代方软删期间详情只多一版，并入自它、内容是它软删前的样子、结束时刻是去向记下的；它自己的历史不列', async () => {
    const e = env()
    const keeper = ws({ id: 'mem_keeper', name: '留下的', content: '甲一' })
    const old = ws({ id: 'mem_old', name: '旧状态', content: '乙一' })
    await e.store.create(keeper)
    await e.store.create(old)
    await changeState(e, keeper, '甲二', '甲换了')
    await changeState(e, old, '乙二', '乙换了')
    await changeState(e, old, '乙三', '乙又换了')
    expect(await historyFiles(old.id)).toHaveLength(2)
    const endedAt = e.clock.now - 30_000
    expect(await e.store.softDeleteUnlessSecret(old, { at: scopeAt(WS), now: e.clock.now, mergedInto: { id: keeper.id, scopeKey: WS, as: 'version', endedAt } })).toBe('deleted')
    const { versions } = (await detailOf(e, keeper.id, scopeAt(WS))).history
    expect(versions.map(v => [v.reason, v.mergedFrom?.id ?? null])).toEqual([['', old.id], ['甲换了', null]])
    expect(versions[0]!.endedAt).toBe(endedAt)
    expect(ok(await e.run({ cmd: 'read-version', memoryId: keeper.id, layer: scopeAt(WS), versionId: versions[0]!.versionId })).version).toMatchObject({ status: 'found', content: '乙三' })
  })

  it('并成版本撞号：保留方上一版和那一版结束时刻相同、被替代方自己有一版恰好占着那个号；清扫前列出的号和读回的正文与清扫后的文件一致，再维护不多出文件', async () => {
    const e = env()
    const keeper = ws({ id: 'mem_keeper', name: '留下的', content: '甲一' })
    const old = ws({ id: 'mem_old', name: '旧状态', content: '乙一' })
    await e.store.create(keeper)
    await e.store.create(old)
    await changeState(e, keeper, '甲二', '甲换了')
    const stateSince = (await e.store.get(keeper.id, scopeAt(WS)))!.stateSince!
    const baseId = newVersionId(stateSince, [])
    const oldLocated = (await e.store.locate(old.id, scopeAt(WS)))!
    await e.store.history.write(layerOf(oldLocated), { versionId: baseId, record: { ...old, content: '乙更早' }, extras: {}, startedAt: stateSince - MINUTE, endedAt: stateSince, kind: STATE_CHANGE_VERSION, writes: [] })
    expect(await historyFiles(old.id)).toEqual([`${baseId}.md`])
    expect(await e.store.softDeleteUnlessSecret(old, { at: scopeAt(WS), now: e.clock.now, mergedInto: { id: keeper.id, scopeKey: WS, as: 'version', endedAt: stateSince } })).toBe('deleted')
    const listed = async () => {
      const { versions } = (await detailOf(e, keeper.id, scopeAt(WS))).history
      return Promise.all(versions.map(async v => {
        const read = ok(await e.run({ cmd: 'read-version', memoryId: keeper.id, layer: scopeAt(WS), versionId: v.versionId })).version!
        return [v.versionId, v.mergedFrom?.id ?? null, read.status === 'found' ? read.content : read.status]
      }))
    }
    const before = await listed()
    expect(before.map(([, from, content]) => [from, content]).sort()).toEqual([[null, '甲一'], [old.id, '乙一']].sort())
    e.clock.now += RETENTION_MS + MINUTE
    await e.store.maintain(scopeAt(WS))
    expect(await e.store.get(old.id, scopeAt(WS))).toBeUndefined()
    expect(await historyFiles(keeper.id)).toEqual(before.map(([id]) => `${id}.md`).sort())
    expect(await listed()).toEqual(before)
    await e.store.maintain(scopeAt(WS))
    expect(await historyFiles(keeper.id)).toEqual(before.map(([id]) => `${id}.md`).sort())
  })

  it('并成版本：被替代方在最近删除里彻底删除，保留方的历史恰好多出它那一版，它的文件和历史都不在', async () => {
    const e = env()
    const keeper = ws({ id: 'mem_keeper', name: '留下的', content: '甲一' })
    const old = ws({ id: 'mem_old', name: '旧状态', content: '乙一' })
    await e.store.create(keeper)
    await e.store.create(old)
    await changeState(e, keeper, '甲二', '甲换了')
    await changeState(e, old, '乙二', '乙换了')
    expect(await e.store.softDeleteUnlessSecret(old, { at: scopeAt(WS), now: e.clock.now, mergedInto: { id: keeper.id, scopeKey: WS, as: 'version', endedAt: e.clock.now } })).toBe('deleted')
    const before = await historyFiles(keeper.id)
    ok(await e.run({ cmd: 'hard-delete', memoryId: old.id, layer: scopeAt(WS) }))
    expect(await e.store.get(old.id, scopeAt(WS))).toBeUndefined()
    expect(await historyFiles(old.id)).toEqual([])
    const after = await historyFiles(keeper.id)
    expect(after).toHaveLength(before.length + 1)
    const { versions } = (await detailOf(e, keeper.id, scopeAt(WS))).history
    expect(versions.filter(v => v.mergedFrom !== undefined).map(v => [`${v.versionId}.md`, v.mergedFrom!.id])).toEqual([[after.find(f => !before.includes(f)), old.id]])
  })

  it('并成版本后保留方从全局移到项目：项目里那份的详情不列那一版，到期后随被替代方删；清扫前撤销这次移动，又列出来，清扫后在全局那份名下', async () => {
    for (const isUndone of [false, true]) {
      const e = env()
      const keeper = record({ id: `mem_keeper_${isUndone}`, name: `留下的 ${isUndone}`, content: '甲一' })
      const old = record({ id: `mem_old_${isUndone}`, name: `旧状态 ${isUndone}`, content: '乙一' })
      await e.store.create(keeper)
      await e.store.create(old)
      await changeState(e, keeper, '甲二', '甲换了')
      expect(await e.store.softDeleteUnlessSecret(old, { at: GLOBAL, now: e.clock.now, mergedInto: { id: keeper.id, scopeKey: 'global', as: 'version', endedAt: e.clock.now } })).toBe('deleted')
      const moved = ok(await e.run({ cmd: 'move-memory', memoryId: keeper.id, workspacePath: WS }))
      const mergedOf = async (layer: Scope) => (await detailOf(e, keeper.id, layer)).history.versions.filter(v => v.mergedFrom !== undefined).map(v => v.mergedFrom!.id)
      expect(await mergedOf(scopeAt(WS))).toEqual([])
      if (isUndone) {
        ok(await e.run({ cmd: 'undo', decisionId: moved.decisionId! }))
        expect(await mergedOf(GLOBAL)).toEqual([old.id])
      }
      e.clock.now += RETENTION_MS + MINUTE
      await e.store.maintain({ kind: 'visible', workspacePath: WS, usesGlobal: true })
      expect(await e.store.get(old.id, GLOBAL), String(isUndone)).toBeUndefined()
      const placed = async (dir: string) => (await e.store.history.list({ dir, loc: { scope: 'global' } }, keeper.id)).versions.filter(v => v.mergedFrom !== undefined).map(v => v.mergedFrom)
      expect(await placed(join(root, GLOBAL_DIR)), String(isUndone)).toEqual(isUndone ? [old.id] : [])
      expect(await placed(join(root, workspaceDirName(WS))), String(isUndone)).toEqual([])
    }
  })

  it.each(['=', '＝'])('含疑似密钥（分隔符「%s」）的旧条目经「用新的替换旧的」并成版本后在最近删除里彻底删除：成功，不放那一版，它的文件、历史和快照里的副本都不在', async separator => {
    const e = env()
    const suspected = `api_key ${separator} TESTONLYqwertyuiop1234`
    const keeper = ws({ id: 'mem_keeper', name: '留下的', content: '甲一' })
    const old = ws({ id: 'mem_old', name: '旧状态', content: `连接用 ${suspected}` })
    await e.store.create(keeper)
    await e.store.create(old)
    await changeState(e, old, `连接用 ${suspected}（新）`, '换了')
    const [current, previous] = [(await e.store.get(keeper.id, scopeAt(WS)))!, (await e.store.get(old.id, scopeAt(WS)))!]
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: [old.id, keeper.id], summary: '体检报的', workspaces: [WS, WS], fingerprint: conflictFingerprint([previous, current]) }, e.clock.now)
    const deps = { store: e.store, decisions: e.decisions, snapshots: e.snapshots, now: () => e.clock.now, instructions: noInstructions }
    expect(await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: keeper.id }, { workspacePath: WS }, deps)).toMatchObject({ kind: 'resolved' })
    const before = await historyFiles(keeper.id)
    ok(await e.run({ cmd: 'hard-delete', memoryId: old.id, layer: scopeAt(WS) }))
    expect(await e.store.get(old.id, scopeAt(WS))).toBeUndefined()
    expect(await historyFiles(old.id)).toEqual([])
    expect(await historyFiles(keeper.id)).toEqual(before)
    expect(JSON.stringify(await e.snapshots.list())).not.toContain(suspected)
  })

  it('保留方有过状态变化后把另一条并成版本：两版的号不同，各读回各自的正文；物理删除前后列出的和读回的都一样', async () => {
    const e = env()
    const keeper = ws({ id: 'mem_keeper', name: '留下的', content: '甲一' })
    const gone = ws({ id: 'mem_gone', name: '并进去的', content: '乙一' })
    await e.store.create(keeper)
    await e.store.create(gone)
    await changeState(e, keeper, '甲二', '甲换了')
    // 并成版本的结束时刻取保留方的状态起点：和保留方最新那版的结束时刻相同
    const stateSince = (await e.store.get(keeper.id, scopeAt(WS)))!.stateSince!
    const mergedInto = { id: keeper.id, scopeKey: WS, as: 'version' as const, endedAt: stateSince }
    expect(await e.store.softDeleteUnlessSecret(gone, { at: scopeAt(WS), now: e.clock.now, mergedInto, isSecret: () => false })).toBe('deleted')
    const contents = async () => {
      const { versions } = (await detailOf(e, keeper.id, scopeAt(WS))).history
      const read = await Promise.all(versions.map(async v => ok(await e.run({ cmd: 'read-version', memoryId: keeper.id, layer: scopeAt(WS), versionId: v.versionId })).version))
      return versions.map((v, i) => [v.versionId, v.mergedFrom?.id ?? null, read[i]!.status === 'found' ? read[i]!.content : read[i]!.status])
    }
    const during = await contents()
    expect(new Set(during.map(([id]) => id)).size).toBe(2)
    expect(during.map(([, from, content]) => [from, content]).sort()).toEqual([[gone.id, '乙一'], [null, '甲一']].sort())
    e.clock.now += RETENTION_MS + MINUTE
    await e.store.maintain(scopeAt(WS))
    expect(await e.store.get(gone.id, scopeAt(WS))).toBeUndefined()
    expect(await contents()).toEqual(during)
  })

  it('出处会话 id 是手改进去的密钥：遮盖后再给', async () => {
    const e = env()
    const m = ws({ id: 'mem_src_secret', content: '第一版', source: { sessionId: `sess ${FAKE_SECRET.github}\n下一行`, eventRange: [0, 1], sourceMode: 'user-explicit' } })
    await e.store.create(m)
    await changeState(e, m, '第二版', '换了')
    const [version] = (await detailOf(e, m.id, scopeAt(WS))).history.versions
    expect(version!.sourceSessionId).toBe(`sess ${SECRET_MASK} 下一行`)
  })

  it('有版本文件读不出：标成不全，读到的照列', async () => {
    const e = env()
    const m = ws({ id: 'mem_partial' })
    await e.store.create(m)
    await changeState(e, m, '第二版', '换了')
    const dir = join(root, workspaceDirName(WS), HISTORY_DIR, encodeURIComponent(m.id))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '19990101T000000000Z.md'), '这不是一个版本文件\n')
    const { history } = await detailOf(e, m.id, scopeAt(WS))
    expect(history.isComplete).toBe(false)
    expect(history.versions.map(v => v.reason)).toEqual(['换了'])
  })

  it('还没有历史：列表为空、读全了，当前版从创建时起，没有空档', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_fresh', createdAt: 5, source: undefined }))
    expect((await detailOf(e, 'mem_fresh', scopeAt(WS))).history).toEqual({ versions: [], isComplete: true, gaps: [], currentStartedAt: 5, anchors: [], sessionTitles: {} })
  })

  it('各版带种类：替换留下的 replaced，梦境补回的 recovered，并进来的 merged，自己的普通状态版本不带；当前版的开始时刻是状态起点', async () => {
    const e = env()
    const m = ws({ id: 'mem_kinds', content: '一。', createdAt: e.clock.now, stateSince: e.clock.now })
    await e.store.create(m)
    await changeState(e, m, '二。', '状态变了')
    e.clock.now += MINUTE
    const r = await commitChange({ target: (await e.store.get(m.id, scopeAt(WS)))!, scope: scopeAt(WS), kind: 'replace', fields: { content: '三。' }, by: 'main', reason: '说不清', at: e.clock.now }, e)
    expect(r.kind).toBe('written')
    const found = (await e.store.locate(m.id, scopeAt(WS)))!
    const anchor = { sessionId: 'sess-old', eventRange: [3, 4] as [number, number], sourceMode: 'user-explicit', at: e.clock.now - 10 * MINUTE, change: 'state-change', by: 'dreams' }
    await e.store.history.write(layerOf(found), recoveredVersion(found.record, {
      draft: { kind: 'recovered', content: '以前用 npm', summary: '以前用 npm', factTime: '2024-03' }, anchor, versionId: newVersionId(anchor.at, []), op: 'op_r', at: e.clock.now,
    }))
    const old = ws({ id: 'mem_merged_in', name: '并进来的', content: '乙' })
    await e.store.history.place(layerOf(found), m.id, { versionId: newVersionId(e.clock.now - 30 * MINUTE, []), record: old, extras: {}, startedAt: e.clock.now - 40 * MINUTE, endedAt: e.clock.now - 30 * MINUTE, kind: MERGED_VERSION, writes: [], mergedFrom: old.id, mergedFromScope: WS })
    const { history } = await detailOf(e, m.id, scopeAt(WS))
    expect(history.versions.map(v => [v.reason, v.kind ?? null])).toEqual([
      ['说不清', 'replaced'], ['状态变了', null], ['', 'recovered'], ['', 'merged'],
    ])
    expect(history.currentStartedAt).toBe(e.clock.now)
  })

  it('空档：自己的状态版本之间、和当前版之间接不上的时段；补回、并入的版本不参与；历史读不全时不给', async () => {
    const e = env()
    const m = ws({ id: 'mem_gaps', content: '一', createdAt: e.clock.now, stateSince: e.clock.now })
    await e.store.create(m)
    const t0 = e.clock.now
    for (const content of ['二', '三', '四']) await changeState(e, m, content, `换成${content}`)
    const found = (await e.store.locate(m.id, scopeAt(WS)))!
    const listing = await e.store.history.list(layerOf(found), m.id)
    await e.store.history.remove(layerOf(found), m.id, listing.versions[1]!.versionId)
    expect((await detailOf(e, m.id, scopeAt(WS))).history.gaps).toEqual([{ startedAt: t0 + MINUTE, endedAt: t0 + 2 * MINUTE }])
    await writeFile(join(historyDirOf(m.id), '19990101T000000000Z.md'), '这不是一个版本文件\n')
    expect((await detailOf(e, m.id, scopeAt(WS))).history.gaps).toEqual([])
  })

  it('出处锚：当前版和各版的都列，版本的带版本标识，梦境补的标出来，改动性质照记（含替换）；原话出处锚、并进来的版本不列；宿主给得出标题的会话带标题；会话 id 和标题都遮盖密钥', async () => {
    const secretSession = `sess-${FAKE_SECRET.github}`
    const e = env({ sessionTitles: { 'sess-first': '第一次讨论', 'sess-quote': '原话那次', [secretSession]: `带密钥的会话 ${FAKE_SECRET.github}` } })
    const t0 = e.clock.now
    const first = { sessionId: 'sess-first', eventRange: [0, 1] as [number, number], sourceMode: 'user-explicit', at: t0, change: 'create', by: 'main' }
    const dreamt = { sessionId: 'sess-dream', eventRange: [5, 6] as [number, number], sourceMode: 'user-explicit', at: t0 + 1, change: 'corroborate', by: 'dreams' }
    const quote = { sessionId: 'sess-quote', eventRange: [9, 9] as [number, number], sourceMode: 'user-explicit', at: t0 - 100, kind: 'quote' }
    const m = ws({ id: 'mem_src', content: '一。', updatedAt: t0, source: { sessionId: 'sess-first', eventRange: [0, 1], sourceMode: 'user-explicit' }, sourceTrail: [first, dreamt, quote] })
    await e.store.create(m)
    e.clock.now += MINUTE
    const now = { sessionId: 'sess-now', eventRange: [7, 8] as [number, number], sourceMode: 'user-explicit', at: e.clock.now, change: 'replace', by: 'main' }
    const r = await commitChange({ target: (await e.store.get(m.id, scopeAt(WS)))!, scope: scopeAt(WS), kind: 'replace', fields: { content: '二。' }, by: 'main', reason: '换了', at: e.clock.now, anchor: now }, e)
    expect(r.kind).toBe('written')
    // 并进来的版本是别的记忆的出处，不算这条的
    const other = { sessionId: 'sess-other', eventRange: [3, 4] as [number, number], sourceMode: 'user-explicit', at: t0 - 50, change: 'create', by: 'main' }
    const old = ws({ id: 'mem_src_old', content: '旧的。', source: { sessionId: 'sess-other', eventRange: [3, 4], sourceMode: 'user-explicit' }, sourceTrail: [other] })
    const found = (await e.store.locate(m.id, scopeAt(WS)))!
    await e.store.history.place(layerOf(found), m.id, { versionId: newVersionId(t0 - 10, []), record: old, extras: {}, startedAt: t0 - 20, endedAt: t0 - 10, kind: MERGED_VERSION, writes: [], mergedFrom: old.id, mergedFromScope: WS })
    // 版本文件可以手改：会话 id 里混进密钥时，给界面的会话 id 和标题表的键都要遮盖
    const leaked = { sessionId: secretSession, eventRange: [2, 2] as [number, number], sourceMode: 'user-explicit', at: t0 - 70, change: 'create', by: 'main' }
    const leakedVersionId = newVersionId(t0 - 5, [])
    await e.store.history.write(layerOf(found), {
      versionId: leakedVersionId, extras: {}, startedAt: t0 - 60, endedAt: t0 - 5, kind: STATE_CHANGE_VERSION, writes: [],
      record: ws({ id: m.id, content: '零。', source: { sessionId: secretSession, eventRange: [2, 2], sourceMode: 'user-explicit' }, sourceTrail: [leaked] }),
    })
    const { history } = await detailOf(e, m.id, scopeAt(WS))
    expect(history.versions.map(v => v.mergedFrom?.id)).toEqual([undefined, undefined, 'mem_src_old'])
    const versionId = history.versions[0]!.versionId
    const maskedSession = history.anchors![0]!.session
    expect(maskedSession).toContain(SECRET_MASK)
    expect(maskedSession).not.toContain(FAKE_SECRET.github)
    expect(history.anchors).toEqual([
      { at: t0 - 70, session: maskedSession, change: 'create', isDreams: false, versionId: leakedVersionId },
      { at: t0, session: 'sess-first', change: 'create', isDreams: false, versionId },
      { at: t0 + 1, session: 'sess-dream', change: 'corroborate', isDreams: true, versionId },
      { at: e.clock.now, session: 'sess-now', change: 'replace', isDreams: false },
    ])
    expect(Object.keys(history.sessionTitles!).sort()).toEqual(['sess-first', maskedSession].sort())
    expect(history.sessionTitles!['sess-first']).toBe('第一次讨论')
    expect(history.sessionTitles![maskedSession]).toContain(SECRET_MASK)
    expect(JSON.stringify(history)).not.toContain(FAKE_SECRET.github)
  })

  it('出处锚去重：同一个会话、同一段事件在几版里都有时，记在最新的那一版上（当前版算最新）', async () => {
    const e = env()
    const t0 = e.clock.now
    const anchor = (sessionId: string, at: number) => ({ sessionId, eventRange: [1, 2] as [number, number], sourceMode: 'user-explicit', at, change: 'create', by: 'main' })
    const both = anchor('sess-both', t0 - 300)
    const shared = anchor('sess-shared', t0 - 200)
    const m = ws({ id: 'mem_dedupe', content: '三。', source: { sessionId: 'sess-both', eventRange: [1, 2], sourceMode: 'user-explicit' }, sourceTrail: [both] })
    await e.store.create(m)
    const found = (await e.store.locate(m.id, scopeAt(WS)))!
    const versionAt = async (endedAt: number, trail: typeof shared[]) => {
      const versionId = newVersionId(endedAt, [])
      await e.store.history.write(layerOf(found), {
        versionId, extras: {}, startedAt: endedAt - 50, endedAt, kind: STATE_CHANGE_VERSION, writes: [],
        record: ws({ id: m.id, content: '旧。', source: { sessionId: trail[0]!.sessionId, eventRange: [1, 2], sourceMode: 'user-explicit' }, sourceTrail: trail }),
      })
      return versionId
    }
    await versionAt(t0 - 100, [shared, both])
    const newer = await versionAt(t0 - 20, [shared, both])
    const { history } = await detailOf(e, m.id, scopeAt(WS))
    expect(history.anchors).toEqual([
      { at: t0 - 300, session: 'sess-both', change: 'create', isDreams: false },
      { at: t0 - 200, session: 'sess-shared', change: 'create', isDreams: false, versionId: newer },
    ])
  })

  it('别的宿主写下的出处：标出是哪个宿主，不向这边的宿主要同名会话的标题；步骤号相同、摘要不同的各列一条', async () => {
    const e = env({ sessionTitles: { 'sess-same': '这边的同名会话' } })
    const t0 = e.clock.now
    const at = (n: number, extra: object) => ({ sessionId: 'sess-same', eventRange: [1, 2] as [number, number], sourceMode: 'user-explicit', at: t0 - n, change: 'create', by: 'main', ...extra })
    const [first, second] = ['ab'.repeat(32), 'cd'.repeat(32)]
    const trail = [at(10, { host: 'antigravity', digest: first }), at(20, { host: 'antigravity', digest: second }), at(30, { host: 'antigravity', digest: second })]
    const m = ws({ id: 'mem_foreign', content: '一。', source: { sessionId: 'sess-same', eventRange: [1, 2], sourceMode: 'user-explicit' }, sourceTrail: trail })
    await e.store.create(m)
    const row = { session: 'sess-same', change: 'create', isDreams: false }
    const foreign = (await detailOf(e, m.id, scopeAt(WS))).history
    expect(foreign.anchors).toEqual([{ ...row, at: t0 - 20, fromHost: 'Antigravity' }, { ...row, at: t0 - 10, fromHost: 'Antigravity' }])
    expect(foreign.sessionTitles).toEqual({})
    // 这边的会话正好同名：标题照取，两处出处各列各的
    await e.store.update(m, r => ({ ...r, sourceTrail: [trail[0]!, at(5, {})] }))
    const mixed = (await detailOf(e, m.id, scopeAt(WS))).history
    expect(mixed.anchors).toEqual([{ ...row, at: t0 - 10, fromHost: 'Antigravity' }, { ...row, at: t0 - 5 }])
    expect(mixed.sessionTitles).toEqual({ 'sess-same': '这边的同名会话' })
  })

  it('从原话出处锚补回的版本：展开后列出它自己的原话出处；别的版本的原话出处照旧不列', async () => {
    const e = env({ sessionTitles: { 'sess-quote': '说起以前那次' } })
    const t0 = e.clock.now
    const ownQuote = { sessionId: 'sess-own-quote', eventRange: [4, 4] as [number, number], sourceMode: 'user-explicit', at: t0 - 400, kind: 'quote' }
    const m = ws({ id: 'mem_recover_src', content: '现在用 pnpm。', source: { sessionId: 'sess-own-quote', eventRange: [4, 4], sourceMode: 'user-explicit' }, sourceTrail: [ownQuote] })
    await e.store.create(m)
    const found = (await e.store.locate(m.id, scopeAt(WS)))!
    const quote = { sessionId: 'sess-quote', eventRange: [9, 9] as [number, number], sourceMode: 'user-explicit', at: t0 - 300, kind: 'quote', by: 'dreams' }
    const versionId = newVersionId(quote.at, [])
    await e.store.history.write(layerOf(found), recoveredVersion(found.record, {
      draft: { kind: 'recovered', content: '以前用 npm', summary: '以前用 npm', factTime: '2024-03' }, anchor: quote, versionId, op: 'op_r', at: t0,
    }))
    const { history } = await detailOf(e, m.id, scopeAt(WS))
    expect(history.anchors).toEqual([{ at: t0 - 300, session: 'sess-quote', isDreams: true, versionId }])
    expect(history.sessionTitles).toEqual({ 'sess-quote': '说起以前那次' })
  })

  it('按精确作用域认：同 id 在全局另有一份时只读项目那份；被取代、最近删除里的也能读', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_dup', name: '全局那份', content: '全局' }))
    await e.store.create(ws({ id: 'mem_dup', name: '项目那份', content: '项目', status: 'superseded' }))
    expect(await detailOf(e, 'mem_dup', scopeAt(WS))).toMatchObject({ status: 'superseded', memory: { name: '项目那份', scope: 'workspace' } })
    expect(await detailOf(e, 'mem_dup', GLOBAL)).toMatchObject({ status: 'active', memory: { name: '全局那份', scope: 'global' } })
  })

  it('这一条不在：not-found', async () => {
    expect(err(await env().run({ cmd: 'memory-detail', memoryId: 'mem_nowhere', layer: scopeAt(WS) })).code).toBe('not-found')
  })

  it('这个作用域没读全时找不到这一条：回读不出（failed），不说已经不在（文件头坏掉）', async () => {
    const broken = env()
    await broken.store.create(ws({ id: 'mem_other' }))
    await writeFile(join(root, workspaceDirName(WS), '坏掉的.md'), '---\nid: [没有闭合\n---\n正文\n')
    for (const command of [{ cmd: 'memory-detail', memoryId: 'mem_lost', layer: scopeAt(WS) }, { cmd: 'read-version', memoryId: 'mem_lost', layer: scopeAt(WS), versionId: '20260101T000000000Z' }] as const) {
      expect(err(await broken.run(command)).code).toBe('failed')
    }
  })

  it.skipIf(!canDenyAccess)('这个作用域的目录读不了：回读不出（failed），不说已经不在', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_other' }))
    const dir = join(root, workspaceDirName(WS))
    await chmod(dir, 0o000)
    try {
      expect(err(await e.run({ cmd: 'memory-detail', memoryId: 'mem_other', layer: scopeAt(WS) })).code).toBe('failed')
    } finally {
      await chmod(dir, 0o755)
    }
  })

  it('只读：不写视图文件，记忆文件、历史、待决账本和快照都不变；体检关着、借来的是子 agent 会话也能读', async () => {
    for (const [i, opts] of [{}, { governanceEnabled: false }, { delegationDepth: 1 }].entries()) {
      const e = env(opts)
      const m = ws({ id: `mem_ro${i}` })
      await e.store.create(m)
      await changeState(e, m, '第二版', '换了')
      const before = { tree: await memoryTree(), entries: await allEntries(e), snapshots: await e.snapshots.list() }
      const [version] = (await detailOf(e, m.id, scopeAt(WS))).history.versions
      expect(ok(await e.run({ cmd: 'read-version', memoryId: m.id, layer: scopeAt(WS), versionId: version!.versionId })).version).toMatchObject({ status: 'found', content: m.content })
      await expect(access(join(root, GUI_VIEW_DIR))).rejects.toThrow()
      expect({ tree: await memoryTree(), entries: await allEntries(e), snapshots: await e.snapshots.list() }).toEqual(before)
    }
  })
})

describe('read-version', () => {
  async function seeded() {
    const e = env()
    const m = ws({ id: 'mem_v', name: '部署方式', content: `第一版 ${FAKE_SECRET.sk}` })
    await e.store.create(m)
    await changeState(e, m, '第二版', '换了')
    const [version] = (await detailOf(e, m.id, scopeAt(WS))).history.versions
    return { e, m, versionId: version!.versionId }
  }

  it('读到一版：四个面遮盖过密钥', async () => {
    const { e, m, versionId } = await seeded()
    expect(ok(await e.run({ cmd: 'read-version', memoryId: m.id, layer: scopeAt(WS), versionId })).version)
      .toEqual({ status: 'found', versionId, name: '部署方式', summary: m.summary, content: `第一版 ${SECRET_MASK}`, tags: [] })
    // 名称、摘要、标签各自带一个密钥：读回的一版里都遮盖过
    const each = env()
    const n = ws({ id: 'mem_faces', name: `名称 ${FAKE_SECRET.github}`, summary: `摘要 ${FAKE_SECRET.aws}`, tags: [`标签 ${FAKE_SECRET.slack}`], content: '正文' })
    await each.store.create(n)
    await changeState(each, n, '第二版', '换了')
    const [old] = (await detailOf(each, n.id, scopeAt(WS))).history.versions
    expect(ok(await each.run({ cmd: 'read-version', memoryId: n.id, layer: scopeAt(WS), versionId: old!.versionId })).version)
      .toEqual({ status: 'found', versionId: old!.versionId, name: `名称 ${SECRET_MASK}`, summary: `摘要 ${SECRET_MASK}`, content: '正文', tags: [`标签 ${SECRET_MASK}`] })
  })

  it('读不出：unreadable；没有这一版、历史读全了：missing', async () => {
    const { e, m } = await seeded()
    const dir = join(root, workspaceDirName(WS), HISTORY_DIR, encodeURIComponent(m.id))
    await writeFile(join(dir, '19990101T000000000Z.md'), '这不是一个版本文件\n')
    expect(ok(await e.run({ cmd: 'read-version', memoryId: m.id, layer: scopeAt(WS), versionId: '19990101T000000000Z' })).version).toEqual({ status: 'unreadable' })
    const fresh = env()
    await fresh.store.create(ws({ id: 'mem_none' }))
    expect(ok(await fresh.run({ cmd: 'read-version', memoryId: 'mem_none', layer: scopeAt(WS), versionId: '20260101T000000000Z' })).version).toEqual({ status: 'missing', isComplete: true })
  })

  it('读并进来的一版：被替代方软删期间读得到它软删前的样子', async () => {
    const e = env()
    const keeper = ws({ id: 'mem_keeper' })
    const gone = ws({ id: 'mem_gone', content: '乙一' })
    await e.store.create(keeper)
    await e.store.create(gone)
    await changeState(e, gone, '乙二', '乙换了')
    await e.store.softDeleteUnlessSecret(gone, { at: scopeAt(WS), now: e.clock.now, mergedInto: { id: keeper.id, scopeKey: WS, as: 'version', endedAt: e.clock.now } })
    const [merged] = (await detailOf(e, keeper.id, scopeAt(WS))).history.versions
    expect(ok(await e.run({ cmd: 'read-version', memoryId: keeper.id, layer: scopeAt(WS), versionId: merged!.versionId })).version).toMatchObject({ status: 'found', content: '乙二' })
  })

  it('版本标识不合写法：invalid-args；这一条不在：not-found', async () => {
    const { e, m } = await seeded()
    expect(err(await e.run({ cmd: 'read-version', memoryId: m.id, layer: scopeAt(WS), versionId: '../x' })).code).toBe('invalid-args')
    expect(err(await e.run({ cmd: 'read-version', memoryId: 'mem_nowhere', layer: scopeAt(WS), versionId: '20260101T000000000Z' })).code).toBe('not-found')
  })
})

describe('memory-detail：一层链接', () => {
  /**
   * 状态页 page（本项目）：依据全局的 g、相关 peer、取代 old（已被取代）、还挂着一个找不到的 id；
   * fact 相关到它、decision（已删除）依据它、子 agent 待确认的 sub 相关到它。
   */
  async function seeded() {
    const e = env()
    const g = record({ id: 'mem_g', name: '全局约定' })
    await e.store.create(g)
    await e.store.create(ws({ id: 'mem_peer', name: '相关的事' }))
    await e.store.create(ws({ id: 'mem_old', name: '旧状态', status: 'superseded' }))
    const page = ws({ id: 'mem_page', name: '状态页', related: ['mem_peer', 'mem_gone_forever'], premises: [{ id: g.id, digest: premiseDigest(g) }], supersedes: ['mem_old'] })
    await e.store.create(page)
    await e.store.create(ws({ id: 'mem_fact', name: `事实 ${FAKE_SECRET.github}`, related: ['mem_page'] }))
    await e.store.create(ws({ id: 'mem_decision', name: '决定', status: 'deleted', deletedAt: e.clock.now, premises: [{ id: 'mem_page', digest: premiseDigest(page) }] }))
    await e.store.create(ws({ id: 'mem_sub', name: '子任务观察', related: ['mem_page'], delegation: { sessionId: 'sub-1', depth: 1, parentSessionId: 'sess-1' } }))
    return e
  }

  it('出去的依据、相关、取代和进来的相关、依据都列出，邻居带作用域、状态和遮盖过的名称；待确认记录挂的不列', async () => {
    const e = await seeded()
    const { links } = await detailOf(e, 'mem_page', scopeAt(WS))
    expect(links.isComplete).toBe(true)
    expect(links.edges).toEqual([
      { kind: 'premise', direction: 'out', node: { id: 'mem_g', scope: GLOBAL, state: 'active', name: '全局约定' } },
      { kind: 'related', direction: 'out', node: { id: 'mem_peer', scope: scopeAt(WS), state: 'active', name: '相关的事' } },
      { kind: 'related', direction: 'out', node: { id: 'mem_gone_forever', state: 'missing' } },
      { kind: 'supersedes', direction: 'out', node: { id: 'mem_old', scope: scopeAt(WS), state: 'superseded', name: '旧状态' } },
      { kind: 'premise', direction: 'in', node: { id: 'mem_decision', scope: scopeAt(WS), state: 'deleted', name: '决定' } },
      { kind: 'related', direction: 'in', node: { id: 'mem_fact', scope: scopeAt(WS), state: 'active', name: `事实 ${SECRET_MASK}` } },
    ])
  })

  it('进来的取代：被取代的那条看得到取代它的；全局记忆看得到项目里指向它的', async () => {
    const e = await seeded()
    expect((await detailOf(e, 'mem_old', scopeAt(WS))).links.edges.map(edgeKey)).toEqual(['in:supersedes:mem_page'])
    expect((await detailOf(e, 'mem_g', GLOBAL)).links.edges).toEqual([
      { kind: 'premise', direction: 'in', node: { id: 'mem_page', scope: scopeAt(WS), state: 'active', name: '状态页' } },
    ])
  })

  it('中心是子 agent 的待确认记录：它挂出去的不列，指向它的照列', async () => {
    const e = await seeded()
    await e.store.create(ws({ id: 'mem_ask', name: '问它', related: ['mem_sub'] }))
    expect((await detailOf(e, 'mem_sub', scopeAt(WS))).links.edges.map(edgeKey)).toEqual(['in:related:mem_ask'])
  })

  it('同 id 在全局和项目各有一份时，出去的按够得着的作用域里先认在用的那份', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_twin', name: '项目那份', status: 'superseded' }))
    await e.store.create(record({ id: 'mem_twin', name: '全局那份' }))
    await e.store.create(ws({ id: 'mem_center', related: ['mem_twin'] }))
    expect((await detailOf(e, 'mem_center', scopeAt(WS))).links.edges).toEqual([
      { kind: 'related', direction: 'out', node: { id: 'mem_twin', scope: GLOBAL, state: 'active', name: '全局那份' } },
    ])
  })

  it('同 id 在全局和项目各有一份、项目里的来源指向项目那份：只有项目那份画这条进来的线，全局那份不画', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_shared', name: '全局那份' }))
    await e.store.create(ws({ id: 'mem_shared', name: '项目那份' }))
    await e.store.create(ws({ id: 'mem_src', name: '来源', related: ['mem_shared'] }))
    expect((await detailOf(e, 'mem_src', scopeAt(WS))).links.edges).toEqual([
      { kind: 'related', direction: 'out', node: { id: 'mem_shared', scope: scopeAt(WS), state: 'active', name: '项目那份' } },
    ])
    expect((await detailOf(e, 'mem_shared', GLOBAL)).links.edges).toEqual([])
    expect((await detailOf(e, 'mem_shared', scopeAt(WS))).links.edges.map(edgeKey)).toEqual(['in:related:mem_src'])
  })

  it('目录里有文件读不出：链接标成可能不全；指过去找不到的算读不到，不算已不在', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_center', related: ['mem_lost'] }))
    await writeFile(join(root, workspaceDirName(WS), '坏掉的.md'), '---\nid: [没有闭合\n---\n正文\n')
    const { links } = await detailOf(e, 'mem_center', scopeAt(WS))
    expect(links.isComplete).toBe(false)
    expect(links.edges).toEqual([{ kind: 'related', direction: 'out', node: { id: 'mem_lost', state: 'unreadable' } }])
  })

  it('指过去的 id 是手改进去的密钥、找不到：节点给遮盖后的 id', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_center', related: [`mem ${FAKE_SECRET.github}`] }))
    expect((await detailOf(e, 'mem_center', scopeAt(WS))).links.edges).toEqual([
      { kind: 'related', direction: 'out', node: { id: `mem ${SECRET_MASK}`, state: 'missing' } },
    ])
  })

  it('全局记忆的反向查询：有个项目目录缺标记（里面的记忆没读）时标成可能不全', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_g' }))
    await mkdir(join(root, 'stray-dir'), { recursive: true })
    await writeFile(join(root, 'stray-dir', 'x.md'), '---\nid: mem_x\n---\n正文\n')
    expect((await detailOf(e, 'mem_g', GLOBAL)).links.isComplete).toBe(false)
  })

  it('全局目录里有文件读不出：项目记忆指向的 id 找不到时也算读不到', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_center', related: ['mem_lost'] }))
    await mkdir(join(root, GLOBAL_DIR), { recursive: true })
    await writeFile(join(root, GLOBAL_DIR, '坏掉的.md'), '---\nid: [没有闭合\n---\n正文\n')
    expect((await detailOf(e, 'mem_center', scopeAt(WS))).links.edges).toEqual([{ kind: 'related', direction: 'out', node: { id: 'mem_lost', state: 'unreadable' } }])
  })
})

// —— 「最近的处理」：保留期内你点过的处理和每一行此刻能不能撤（只读，和点下撤销同一套判定） ——

const G = GLOBAL
const DAY = 24 * 60 * MINUTE
const MERGE_DRAFT = { content: '前端仓用 pnpm，脚本仓用 npm', summary: '按仓库选包管理器', name: '包管理器按仓库选', tags: ['包管理器'] }
const mergeLlm = (): SemanticLlm => ({ model: 'deepseek-v4-flash', complete: async () => JSON.stringify({ action: 'merge', ...MERGE_DRAFT, reason: '两条各有适用范围' }) })

/** 这条（全局那份，或给的作用域那份）详情里的「最近的处理」；没有这一项时为空。 */
const recentOf = async (e: Env, memoryId: string, layer: Scope = G) => (await detailOf(e, memoryId, layer)).recentActions ?? []

/** 记忆查看里这条的卡片版本（直接改要带）。 */
async function baseOf(e: Env, id: string, layer: Scope = G) {
  ok(await e.run({ cmd: 'refresh-views' }))
  const items = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items)
  const card = items.find(m => m.id === id && (layer.kind === 'global' ? m.scope === 'global' : m.workspacePath === layer.workspacePath))!
  return { updatedAt: card.updatedAt, digest: card.digest! }
}

/** 在记忆查看里改这条（全局）的正文，返回账本条目 id。 */
async function editInGui(e: Env, id: string, content: string): Promise<string> {
  const current = (await e.store.get(id, G))!
  return ok(await e.run({ cmd: 'edit-memory', memoryId: id, layer: G, base: await baseOf(e, id), content, name: current.name, summary: current.summary, tags: current.tags } as MemoryCommand)).decisionId!
}

/** 一对全局记忆 mem_a（甲）、mem_b（乙），按建议融合：留下 mem_a、mem_b 进最近删除。返回冲突条目 id。 */
async function fuseAB(e: Env): Promise<string> {
  await e.store.create(record({ id: 'mem_a', name: '甲', content: '用 pnpm' }))
  await e.store.create(record({ id: 'mem_b', name: '乙', content: '用 npm' }))
  const pair = [(await e.store.get('mem_a', G))!, (await e.store.get('mem_b', G))!]
  const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '包管理器矛盾', fingerprint: conflictFingerprint(pair) }, 1)
  ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
  ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: (await e.decisions.get(entry.id))!.suggestion!.id }))
  return entry.id
}

describe('memory-detail：最近的处理（列哪些）', () => {
  it('融合 a、b，a 留下：a 的详情列一行融合，能撤，带上被并进来的 b 和快照号；b（在最近删除里）的详情不列', async () => {
    const e = env({ llm: mergeLlm() })
    const id = await fuseAB(e)
    const settled = (await e.decisions.listSettled()).find(d => d.id === id)!
    expect(await recentOf(e, 'mem_a')).toEqual([{
      decisionId: id, snapshotId: settled.settled!.snapshotId, kind: 'plan-merge', at: settled.settled!.at, proposalSource: 'suggestion',
      others: [{ id: 'mem_b', scope: G, name: '乙' }], isUndoable: true,
    }])
    expect((await detailOf(e, 'mem_b', G)).recentActions).toBeUndefined()
  })
})

const OWN: Scope = { kind: 'workspace', workspacePath: WS }
const quiet = { info() {}, warn() {}, error() {} }
/** 只取一行里判能不能撤的几项（种类、能不能撤、原因、挡住的那条、之后的改动）。 */
const stateOf = (row: RecentAction) => ({
  kind: row.kind, isUndoable: row.isUndoable,
  ...(row.blockReason !== undefined ? { blockReason: row.blockReason } : {}),
  ...(row.blockedBy !== undefined ? { blockedBy: row.blockedBy } : {}),
  ...(row.laterChange !== undefined ? { laterChange: row.laterChange } : {}),
})

/** 整理所选改过这几条（全局）的正文：走 apply-edits，返回整理记录的 id。 */
async function batchEditInGui(e: Env, ids: readonly string[]): Promise<string> {
  const ops = []
  for (const id of ids) {
    const current = (await e.store.get(id, G))!
    ops.push({ kind: 'edit' as const, memoryId: id, layer: G, base: await baseOf(e, id), content: `${current.content}（整理后）`, name: current.name, summary: current.summary, tags: current.tags })
  }
  return ok(await e.run({ cmd: 'apply-edits', ops, keep: [] } as MemoryCommand)).decisionId!
}

/** 在记忆查看里把 a、b（全局）合成一条：留下 a、b 进最近删除，返回账本条目 id。 */
async function mergeInGui(e: Env): Promise<string> {
  await e.store.create(record({ id: 'mem_a', name: '甲', content: '甲的正文', createdAt: 100 }))
  await e.store.create(record({ id: 'mem_b', name: '乙', content: '乙的正文', createdAt: 200 }))
  const ref = async (id: string) => ({ memoryId: id, layer: G, base: await baseOf(e, id) })
  return ok(await e.run({ cmd: 'merge-memories', memories: [await ref('mem_a'), await ref('mem_b')], content: '合并后的正文', name: '合并后', summary: '合并摘要', tags: [] } as MemoryCommand)).decisionId!
}

/** 记忆梦境改一条记忆的正文（按 by 记发起方），留一次运行的批次条目。 */
async function dreamsEdit(e: Env, id: string, at: Scope, content: string, entryId = 'pd_dreams') {
  const m = (await e.store.get(id, at))!
  await e.decisions.addDreamsRun(entryId, { summary: '梦境', workspace: scopeKeyOf(m) }, e.clock.now)
  const op: ChangeOp = { id: 'o1', kind: 'edit', memoryId: id, scopeKey: scopeKeyOf(m), basis: [{ memoryId: id, scopeKey: scopeKeyOf(m), fingerprint: scanFingerprint(m) }], patch: { content }, expect: { content: m.content } }
  await applyChangeset([op], { entryId, by: 'dreams', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
}

/** 梦境把 mem_old（旧端口）、mem_new（新端口）的纠错方案挂成待你定的，你采纳：方案只改 mem_old。条目 id 是 dec_held。 */
async function adoptCorrection(e: Env) {
  await e.store.create(record({ id: 'mem_old', name: '旧端口', content: '服务监听 8100', createdAt: 1 }))
  await e.store.create(record({ id: 'mem_new', name: '新端口', content: '服务监听 8200', createdAt: 2 }))
  const [older, newer] = [(await e.store.get('mem_old', G))!, (await e.store.get('mem_new', G))!]
  const ops = tierPlan({ runId: 'run_1', conclusion: 'c1', change: 'correct', newer, older, draft: { content: '服务监听 8200（改正）' } })!
  await e.sidecar.pending.put('dec_held', {
    id: 'dec_held', kind: 'important-pending', memoryIds: ['mem_old', 'mem_new'], summary: '端口', firstSeenAt: 5, workspaces: ['global', 'global'],
    fingerprint: conflictFingerprint([older, newer]), change: 'correct',
    dreamsHold: { runId: 'run_1', at: 1, cause: 'important', fromKind: 'conflict', conclusion: 'c1', proposal: { ops, newer: 'mem_new', reason: '改正', excerpts: [{ sessionId: 's', seq: 1, speaker: 'user', text: '8200' }] } },
  })
  ok(await e.run({ cmd: 'resolve', decisionId: 'dec_held', verdict: 'adopt' }))
}

/** 把账本条目改成没记作用域的旧条目（去掉 workspaces）。 */
const asLegacyEntry = (e: Env, id: string) =>
  e.sidecar.pending.update(id, (cur) => {
    const { workspaces: _workspaces, ...rest } = cur!
    return rest
  })

describe('memory-detail：最近的处理（各种类列在哪条）', () => {
  it('修改：列在这条上，能撤', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', name: '发版', content: '旧正文' }))
    const id = await editInGui(e, 'mem_e', '新正文')
    expect(await recentOf(e, 'mem_e')).toMatchObject([{ decisionId: id, kind: 'edit', others: [], isUndoable: true }])
  })

  it('合并两条：列在留下的那条上，带上被合并掉的那条；被合并掉的那条不列', async () => {
    const e = env()
    const id = await mergeInGui(e)
    expect(await recentOf(e, 'mem_a')).toMatchObject([{ decisionId: id, kind: 'merge', others: [{ id: 'mem_b', scope: G, name: '乙' }], isUndoable: true }])
    expect(await recentOf(e, 'mem_b')).toEqual([])
  })

  it('整理所选：列在改过的每一条上，各带上一起退回的另几条', async () => {
    const e = env()
    for (const [id, name] of [['mem_x', '戊'], ['mem_y', '己']]) await e.store.create(record({ id, name, content: `${name}的正文` }))
    const id = await batchEditInGui(e, ['mem_x', 'mem_y'])
    expect(await recentOf(e, 'mem_x')).toMatchObject([{ decisionId: id, kind: 'batch-edit', others: [{ id: 'mem_y', name: '己' }], isUndoable: true }])
    expect(await recentOf(e, 'mem_y')).toMatchObject([{ decisionId: id, kind: 'batch-edit', others: [{ id: 'mem_x', name: '戊' }], isUndoable: true }])
  })

  it('提升为全局：列在全局那一份上，带搬回后的位置；项目里不列', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_p', name: '庚' }))
    const id = ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_p', layer: OWN })).decisionId!
    expect(await recentOf(e, 'mem_p', G)).toMatchObject([{ decisionId: id, kind: 'promote', returnScope: OWN, isUndoable: true }])
  })

  it('移到项目：列在项目那一份上，带搬回后的位置（全局）', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_v', name: '辛' }))
    const id = ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_v', workspacePath: WS })).decisionId!
    expect(await recentOf(e, 'mem_v', OWN)).toMatchObject([{ decisionId: id, kind: 'move', returnScope: G, isUndoable: true }])
  })

  it('按方案改写（全局记忆对项目规则）：列在改写的那条上，带按建议还是按要求', async () => {
    const DRAFT = { content: '脚本仓用 pnpm；其余按项目指令文件用 npm', summary: '脚本仓的包管理器' }
    const llm: SemanticLlm = { model: 'model-a', complete: async () => JSON.stringify({ action: 'rewrite', reason: '改写', ...DRAFT }) }
    const e = env({ llm, workspacePath: OTHER_WS, instructions: { [OTHER_WS]: '统一用 npm' } })
    await e.store.create(record({ id: 'mem_g', name: '包管理', content: '包管理用 pnpm' }))
    const g = (await e.store.get('mem_g', G))!
    const file = instructionFixture('统一用 npm', OTHER_WS).files[0]!
    const target = { layer: OTHER_WS, file: file.file, ruleId: file.rules[0]!.ruleId, path: file.path }
    const { entry } = await e.decisions.upsert({ kind: 'rule-conflict', memoryIds: ['mem_g'], workspaces: ['global'], baselineRef: `${target.file}：规则`, baselineTarget: target, summary: '和规则不一致', fingerprint: conflictFingerprint([g], [target.ruleId]) }, e.clock.now)
    const proposal = ok(await e.run({ cmd: 'draft-proposal', decisionId: entry.id, request: '分开写', bases: [{ updatedAt: g.updatedAt, digest: editFingerprint(g) }] })).proposal!
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, proposal }))
    expect(await recentOf(e, 'mem_g')).toMatchObject([{ decisionId: entry.id, kind: 'plan-rewrite', proposalSource: 'request', others: [], isUndoable: true }])
  })

  it('采纳梦境方案（纠错）：列在方案改过的那条上；没改的那条不列', async () => {
    const e = env()
    await adoptCorrection(e)
    const changed = (await e.decisions.listSettled()).find(d => d.id === 'dec_held')!.changes!.map(c => c.memoryId)
    for (const id of ['mem_old', 'mem_new']) {
      expect(await recentOf(e, id)).toMatchObject(changed.includes(id) ? [{ decisionId: 'dec_held', kind: 'adopt', isUndoable: true }] : [])
    }
    expect(changed).toHaveLength(1)
  })
})

describe('memory-detail：最近的处理（撤销在最近删除里的两种）', () => {
  it('冲突里保留一方：列在留下的那条上，不能在这里撤，带去最近删除的目标；删掉的那条不列', async () => {
    const e = env()
    for (const [id, name] of [['mem_a', '甲'], ['mem_b', '乙']]) await e.store.create(record({ id, name }))
    const pair = [(await e.store.get('mem_a', G))!, (await e.store.get('mem_b', G))!]
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 1)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left' }))
    expect(await recentOf(e, 'mem_a')).toMatchObject([{ decisionId: entry.id, kind: 'keep-one', isUndoable: false, restoreTarget: { memoryId: 'mem_b', scope: G }, others: [{ id: 'mem_b', name: '乙' }] }])
    expect((await recentOf(e, 'mem_a'))[0]).not.toHaveProperty('blockReason')
    expect(await recentOf(e, 'mem_b')).toEqual([])
  })

  it('新的替换旧的：列在新的那条上，带去最近删除的目标（旧的那条）；旧的那条不列', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: '端口', content: '服务监听 8100' }))
    await e.store.create(record({ id: 'mem_b', name: '端口', content: '服务监听 8200' }))
    const pair = [(await e.store.get('mem_a', G))!, (await e.store.get('mem_b', G))!]
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '端口变了', fingerprint: conflictFingerprint(pair) }, 1)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b' }))
    expect(await recentOf(e, 'mem_b')).toMatchObject([{ decisionId: entry.id, kind: 'as-versions', isUndoable: false, restoreTarget: { memoryId: 'mem_a', scope: G } }])
    expect(await recentOf(e, 'mem_a')).toEqual([])
  })
})

/** 只改这条（at 那一份）的元数据：给的字段换上，修改时间、最近一次改动不动（同 change.ts 只改元数据的写法）。 */
const setMeta = (e: Env, id: string, at: Scope, fields: Partial<MemoryRecord>) => e.store.update({ id }, r => ({ ...r, ...fields }), at)

describe('memory-detail：最近的处理（哪些不列、保留期、顺序）', () => {
  it.each(['keep-both', 'not-conflict', 'exception', 'dismiss'] as const)('冲突裁成 %s：两条都不列', async (verdict) => {
    const e = env()
    for (const id of ['mem_a', 'mem_b']) await e.store.create(record({ id }))
    const pair = [(await e.store.get('mem_a', G))!, (await e.store.get('mem_b', G))!]
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 1)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict }))
    expect((await detailOf(e, 'mem_a', G)).recentActions).toBeUndefined()
    expect((await detailOf(e, 'mem_b', G)).recentActions).toBeUndefined()
  })

  it('留在本项目、梦境改动、模型改写、只挂关联：都不列，整块不出现', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_c', name: '候选', globalCandidate: true }))
    ok(await e.run({ cmd: 'keep-local-memory', memoryId: 'mem_c', layer: OWN }))
    await e.store.create(record({ id: 'mem_d', content: '梦境前' }))
    e.clock.now += MINUTE
    await dreamsEdit(e, 'mem_d', G, '梦境后')
    const d = (await e.store.get('mem_d', G))!
    await e.decisions.addSettled({ kind: 'rewrite', memoryIds: ['mem_d'], summary: '模型改写', workspaces: ['global'], fingerprint: editFingerprint(d) }, 'rewritten', e.clock.now)
    await e.decisions.addSettled({ kind: 'link', memoryIds: ['mem_d'], summary: '挂关联', workspaces: ['global'], links: { related: ['mem_c'], premises: [] } }, 'linked', e.clock.now)
    expect((await e.decisions.listSettled()).length).toBeGreaterThanOrEqual(4)
    expect((await detailOf(e, 'mem_c', OWN)).recentActions).toBeUndefined()
    expect((await detailOf(e, 'mem_d', G)).recentActions).toBeUndefined()
  })

  it('结清超过保留期的不列，账本还没清扫时也不列；打开详情不清扫账本', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', name: '发版', content: '旧正文' }))
    const id = await editInGui(e, 'mem_e', '新正文')
    e.clock.now += RETENTION_MS - MINUTE
    expect(await recentOf(e, 'mem_e')).toHaveLength(1)
    e.clock.now += 2 * MINUTE
    expect((await detailOf(e, 'mem_e', G)).recentActions).toBeUndefined()
    expect((await e.decisions.listSettled()).map(d => d.id)).toContain(id)
  })

  it('同一条处理过两次：列两行，新的在上；上面那行能撤，下面那行之后被你改过', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', name: '发版', content: '第一版' }))
    const first = await editInGui(e, 'mem_e', '第二版')
    e.clock.now += DAY
    const second = await editInGui(e, 'mem_e', '第三版')
    const rows = await recentOf(e, 'mem_e')
    expect(rows.map(r => r.decisionId)).toEqual([second, first])
    expect(rows.map(stateOf)).toEqual([
      { kind: 'edit', isUndoable: true },
      { kind: 'edit', isUndoable: false, blockReason: 'changed', laterChange: { at: e.clock.now, by: 'gui' } },
    ])
    // 撤掉上面那次后重新打开：只剩下面那行，能撤了
    ok(await e.run({ cmd: 'undo', decisionId: second }))
    expect((await recentOf(e, 'mem_e')).map(r => [r.decisionId, r.isUndoable])).toEqual([[first, true]])
  })
})

it('裁决撤销之后再撤销期间的界面修改：撤掉的裁决时间不回来', async () => {
  const e = env()
  await e.store.create(record({ id: 'mem_a', content: '保留 15 天' }))
  await e.store.create(record({ id: 'mem_b', content: '保留 14 天' }))
  const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: 'fp' }, 1)
  ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left' }))
  const ruledAt = async () => (await e.store.get('mem_a', G))!.ruledAt
  expect(await ruledAt()).toEqual([e.clock.now])
  e.clock.now += DAY
  const edited = await editInGui(e, 'mem_a', '保留 15 天，磁盘不够')
  ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
  expect(await ruledAt()).toBeUndefined()
  ok(await e.run({ cmd: 'undo', decisionId: edited }))
  expect((await e.store.get('mem_a', G))!.content).toBe('保留 15 天')
  expect(await ruledAt()).toBeUndefined()
})

describe('memory-detail：最近的处理（之后被动过）', () => {
  it('之后被记忆梦境改过内容：原因带日期，发起方是 dreams', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', content: '旧正文' }))
    await editInGui(e, 'mem_e', '新正文')
    e.clock.now += DAY
    await dreamsEdit(e, 'mem_e', G, '梦境改的')
    expect((await recentOf(e, 'mem_e')).map(stateOf)).toEqual([{ kind: 'edit', isUndoable: false, blockReason: 'changed', laterChange: { at: e.clock.now, by: 'dreams' } }])
  })

  it('之后在对话里被模型改过内容（main）：原因只带日期，不带发起方', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', content: '旧正文' }))
    await editInGui(e, 'mem_e', '新正文')
    e.clock.now += DAY
    const target = (await e.store.get('mem_e', G))!
    const r = await commitChange({ target, scope: G, kind: 'state-change', fields: { content: '对话里改的' }, by: 'main', reason: '改了', at: e.clock.now }, e)
    expect(r.kind).toBe('written')
    expect((await recentOf(e, 'mem_e')).map(stateOf)).toEqual([{ kind: 'edit', isUndoable: false, blockReason: 'changed', laterChange: { at: e.clock.now } }])
  })

  it('之后只改了档位：修改、合并两条、提升、移到项目都仍能撤，撤完档位保持现状', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', content: '旧正文' }))
    const edit = await editInGui(e, 'mem_e', '新正文')
    const merge = await mergeInGui(e)
    await e.store.create(ws({ id: 'mem_p' }))
    const promote = ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_p', layer: OWN })).decisionId!
    await e.store.create(record({ id: 'mem_v' }))
    const move = ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_v', workspacePath: WS })).decisionId!
    const cases = [[edit, 'mem_e', G], [merge, 'mem_a', G], [promote, 'mem_p', G], [move, 'mem_v', OWN]] as const
    for (const [, id, at] of cases) await setMeta(e, id, at, { recall: 'core' })
    for (const [decisionId, id, at] of cases) {
      expect((await recentOf(e, id, at)).map(r => [r.decisionId, r.isUndoable])).toEqual([[decisionId, true]])
    }
    for (const [decisionId] of cases) ok(await e.run({ cmd: 'undo', decisionId }))
    expect([(await e.store.get('mem_e', G))!.recall, (await e.store.get('mem_a', G))!.recall, (await e.store.get('mem_p', OWN))!.recall, (await e.store.get('mem_v', G))!.recall]).toEqual(['core', 'core', 'core', 'core'])
  })

  it('按回执撤的融合、整理所选，之后改了关联或上了锁：打开时就是关联或锁改过，不带日期', async () => {
    const e = env({ llm: mergeLlm() })
    const fuse = await fuseAB(e)
    for (const [id, name] of [['mem_x', '戊'], ['mem_y', '己']]) await e.store.create(record({ id, name, content: `${name}的正文` }))
    const batch = await batchEditInGui(e, ['mem_x', 'mem_y'])
    e.clock.now += DAY
    await setMeta(e, 'mem_a', G, { related: ['mem_x'] })
    await setMeta(e, 'mem_y', G, { locked: true })
    expect((await recentOf(e, 'mem_a')).map(r => [r.decisionId, stateOf(r)])).toEqual([[fuse, { kind: 'plan-merge', isUndoable: false, blockReason: 'relation-changed' }]])
    // 挡住的是 y：打开 x 的详情时点名 y
    expect((await recentOf(e, 'mem_x')).map(r => [r.decisionId, stateOf(r)])).toEqual([[batch, { kind: 'batch-edit', isUndoable: false, blockReason: 'relation-changed', blockedBy: { id: 'mem_y', name: '己' } }]])
  })

  it('修改之后只改了关联：算之后被动过，不带日期（这次修改本身就是最后一次改内容）', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', content: '旧正文' }))
    await editInGui(e, 'mem_e', '新正文')
    e.clock.now += DAY
    await setMeta(e, 'mem_e', G, { related: ['mem_zz'] })
    expect((await recentOf(e, 'mem_e')).map(stateOf)).toEqual([{ kind: 'edit', isUndoable: false, blockReason: 'changed' }])
  })

  it('提升之后梦境改了全局那一份：提升那一行撤不了，发起方是 dreams', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_p', content: '项目里的' }))
    ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_p', layer: OWN }))
    e.clock.now += DAY
    await dreamsEdit(e, 'mem_p', G, '梦境改的')
    expect((await recentOf(e, 'mem_p')).map(stateOf)).toEqual([{ kind: 'promote', isUndoable: false, blockReason: 'changed', laterChange: { at: e.clock.now, by: 'dreams' } }])
  })
})

describe('memory-detail：最近的处理（成员在最近删除里）', () => {
  it('融合后把留下的那条软删：打开它的详情说在最近删除里；恢复后重新打开能撤', async () => {
    const e = env({ llm: mergeLlm() })
    await fuseAB(e)
    e.clock.now += MINUTE
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_a', layer: G }))
    expect((await recentOf(e, 'mem_a')).map(stateOf)).toEqual([{ kind: 'plan-merge', isUndoable: false, blockReason: 'deleted' }])
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_a', layer: G }))
    expect((await recentOf(e, 'mem_a')).map(stateOf)).toEqual([{ kind: 'plan-merge', isUndoable: true }])
  })

  it('整理所选了 x、y，y 在最近删除里：打开 x 的详情点名 y；恢复 y 后能撤', async () => {
    const e = env()
    for (const [id, name] of [['mem_x', '戊'], ['mem_y', '己']]) await e.store.create(record({ id, name, content: `${name}的正文` }))
    await batchEditInGui(e, ['mem_x', 'mem_y'])
    e.clock.now += MINUTE
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_y', layer: G }))
    expect((await recentOf(e, 'mem_x')).map(stateOf)).toEqual([{ kind: 'batch-edit', isUndoable: false, blockReason: 'deleted', blockedBy: { id: 'mem_y', name: '己' } }])
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_y', layer: G }))
    expect((await recentOf(e, 'mem_x')).map(stateOf)).toEqual([{ kind: 'batch-edit', isUndoable: true }])
  })

  it('修改后把这条软删：说在最近删除里', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', content: '旧正文' }))
    await editInGui(e, 'mem_e', '新正文')
    e.clock.now += MINUTE
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_e', layer: G }))
    expect((await recentOf(e, 'mem_e')).map(stateOf)).toEqual([{ kind: 'edit', isUndoable: false, blockReason: 'deleted' }])
  })

  it('合并两条的败方单独从最近删除恢复、没再改过：仍能撤，撤后两条都退回合并前', async () => {
    const e = env()
    const id = await mergeInGui(e)
    e.clock.now += MINUTE
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_b', layer: G }))
    expect((await recentOf(e, 'mem_a')).map(stateOf)).toEqual([{ kind: 'merge', isUndoable: true }])
    ok(await e.run({ cmd: 'undo', decisionId: id }))
    expect([(await e.store.get('mem_a', G))!.content, (await e.store.get('mem_b', G))!].map(x => (typeof x === 'string' ? x : [x.status, x.content]))).toEqual(['甲的正文', ['active', '乙的正文']])
  })

  it('合并两条的败方恢复后又被改过：打开留下那条的详情就撤不了，点名败方', async () => {
    const e = env()
    await mergeInGui(e)
    e.clock.now += MINUTE
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_b', layer: G }))
    e.clock.now += MINUTE
    await editInGui(e, 'mem_b', '乙改过')
    expect((await recentOf(e, 'mem_a')).map(stateOf)).toEqual([{ kind: 'merge', isUndoable: false, blockReason: 'changed', blockedBy: { id: 'mem_b', name: '乙' }, laterChange: { at: e.clock.now, by: 'gui' } }])
  })
})

describe('memory-detail：最近的处理（新旧前后端）', () => {
  it('旧页面（契约里没有这一项）照常读新后端的详情；新页面读旧后端的详情没有这一项', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', content: '旧正文' }))
    await editInGui(e, 'mem_e', '新正文')
    const detail = await detailOf(e, 'mem_e', G)
    expect(detail.recentActions).toHaveLength(1)
    const old = memoryDetailSchema.omit({ recentActions: true }).parse(detail)
    expect(old).not.toHaveProperty('recentActions')
    expect(memoryDetailSchema.parse(old).recentActions).toBeUndefined()
  })
})

describe('memory-detail：最近的处理（提升、移到项目之后被动过）', () => {
  it('移到项目之后梦境改了项目那一份：撤不了，之后被动过', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_v', name: '辛', content: '移过去的' }))
    ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_v', workspacePath: WS }))
    e.clock.now += DAY
    await dreamsEdit(e, 'mem_v', OWN, '梦境改的')
    expect((await recentOf(e, 'mem_v', OWN)).map(stateOf)).toEqual([{ kind: 'move', isUndoable: false, blockReason: 'changed', laterChange: { at: e.clock.now, by: 'dreams' } }])
  })

  it('移到项目之后把项目那一份软删：撤不了，在最近删除里', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_v', name: '辛' }))
    ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_v', workspacePath: WS }))
    e.clock.now += MINUTE
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_v', layer: OWN }))
    expect((await recentOf(e, 'mem_v', OWN)).map(stateOf)).toEqual([{ kind: 'move', isUndoable: false, blockReason: 'deleted' }])
  })

  it('提升之后改了全局那一份的关联：撤不了，之后被动过，不带日期', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_p', name: '庚' }))
    ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_p', layer: OWN }))
    e.clock.now += DAY
    await setMeta(e, 'mem_p', G, { related: ['mem_zz'] })
    expect((await recentOf(e, 'mem_p')).map(stateOf)).toEqual([{ kind: 'promote', isUndoable: false, blockReason: 'changed' }])
  })

  it('提升之后把全局那一份软删：撤不了，在最近删除里', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_p', name: '庚' }))
    ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_p', layer: OWN }))
    e.clock.now += MINUTE
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_p', layer: G }))
    expect((await recentOf(e, 'mem_p')).map(stateOf)).toEqual([{ kind: 'promote', isUndoable: false, blockReason: 'deleted' }])
  })

  it('采纳梦境方案后，方案没改的那条进了最近删除：打开改过那条的详情说在最近删除里，点名没改的那条', async () => {
    const e = env()
    await adoptCorrection(e)
    e.clock.now += MINUTE
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_new', layer: G }))
    expect((await recentOf(e, 'mem_old')).map(stateOf)).toEqual([{ kind: 'adopt', isUndoable: false, blockReason: 'deleted', blockedBy: { id: 'mem_new', name: '新端口' } }])
  })
})

describe('memory-detail：最近的处理（按作用域认、只读）', () => {
  it('同 id 在全局和项目各有一份，只改了全局那份：项目那份的详情不列', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', name: '全局那份', content: '旧正文' }))
    await e.store.create(ws({ id: 'mem_e', name: '项目那份' }))
    const id = await editInGui(e, 'mem_e', '新正文')
    expect((await recentOf(e, 'mem_e', G)).map(r => r.decisionId)).toEqual([id])
    expect((await detailOf(e, 'mem_e', OWN)).recentActions).toBeUndefined()
  })

  it('改前快照已过保留期：打开详情不清扫，快照还在', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_e', content: '旧正文' }))
    const id = await editInGui(e, 'mem_e', '新正文')
    const snapshotId = (await e.decisions.listSettled()).find(d => d.id === id)!.settled!.snapshotId!
    e.clock.now += RETENTION_MS + MINUTE
    expect((await detailOf(e, 'mem_e', G)).recentActions).toBeUndefined()
    expect(await e.snapshots.get(snapshotId)).toBeDefined()
  })
})

describe('memory-detail：最近的处理（没记作用域的旧条目）', () => {
  it('冲突里保留一方（项目里）：去最近删除的目标按快照里败方的作用域给', async () => {
    const e = env()
    for (const [id, name] of [['mem_a', '甲'], ['mem_b', '乙']]) await e.store.create(ws({ id, name }))
    const pair = [(await e.store.get('mem_a', OWN))!, (await e.store.get('mem_b', OWN))!]
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 1)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left' }))
    await asLegacyEntry(e, entry.id)
    expect(await recentOf(e, 'mem_a', OWN)).toMatchObject([{ decisionId: entry.id, kind: 'keep-one', restoreTarget: { memoryId: 'mem_b', scope: OWN } }])
  })

  it('新的替换旧的（项目里）：去最近删除的目标按删除回执的作用域给', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_a', name: '端口', content: '服务监听 8100' }))
    await e.store.create(ws({ id: 'mem_b', name: '端口', content: '服务监听 8200' }))
    const pair = [(await e.store.get('mem_a', OWN))!, (await e.store.get('mem_b', OWN))!]
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '端口变了', fingerprint: conflictFingerprint(pair) }, 1)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_b' }))
    await asLegacyEntry(e, entry.id)
    expect(await recentOf(e, 'mem_b', OWN)).toMatchObject([{ decisionId: entry.id, kind: 'as-versions', restoreTarget: { memoryId: 'mem_a', scope: OWN } }])
  })

  it('提升为全局：搬回的位置按快照记录的项目给', async () => {
    const e = env()
    await e.store.create(ws({ id: 'mem_p', name: '庚' }))
    const id = ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_p', layer: OWN })).decisionId!
    await asLegacyEntry(e, id)
    expect(await recentOf(e, 'mem_p', G)).toMatchObject([{ decisionId: id, kind: 'promote', returnScope: OWN, isUndoable: true }])
  })
})

/** 一种情形：搭好后返回要看的那一行（条目、打开哪条的详情、哪一份）。 */
type Fixture = (e: Env) => Promise<{ decisionId: string; memoryId: string; layer: Scope }>
const promoteP = async (e: Env) => {
  await e.store.create(ws({ id: 'mem_p', name: '庚', content: '项目里的' }))
  return { decisionId: ok(await e.run({ cmd: 'promote-memory', memoryId: 'mem_p', layer: OWN })).decisionId!, memoryId: 'mem_p', layer: G }
}
const moveV = async (e: Env) => {
  await e.store.create(record({ id: 'mem_v', name: '辛', content: '移过去的' }))
  return { decisionId: ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_v', workspacePath: WS })).decisionId!, memoryId: 'mem_v', layer: OWN }
}
const editE = async (e: Env) => {
  await e.store.create(record({ id: 'mem_e', name: '发版', content: '旧正文' }))
  return { decisionId: await editInGui(e, 'mem_e', '新正文'), memoryId: 'mem_e', layer: G }
}
const fuse = async (e: Env) => ({ decisionId: await fuseAB(e), memoryId: 'mem_a', layer: G })
/** 搭好之后再做一步（推进时钟后），返回同一行。 */
const then = (fixture: Fixture, step: (e: Env) => Promise<unknown>): Fixture => async (e) => {
  const row = await fixture(e)
  e.clock.now += DAY
  await step(e)
  return row
}
const discardSnapshots = async (e: Env) => {
  for (const s of await e.snapshots.list()) await e.snapshots.discard(s.id)
}
/** 整理所选改过 x、y；之后 x 在改前快照里的那份不在了（同过期），y 又被梦境改过。返回 x 那一行。 */
const batchXExpiredYChanged: Fixture = async (e) => {
  for (const [id, name] of [['mem_x', '戊'], ['mem_y', '己']]) await e.store.create(record({ id, name, content: `${name}的正文` }))
  const decisionId = await batchEditInGui(e, ['mem_x', 'mem_y'])
  for (const snap of await e.snapshots.list()) await e.sidecar.snapshots.put(snap.id, { ...snap, data: snap.data.filter(r => r.id !== 'mem_x') })
  e.clock.now += DAY
  await dreamsEdit(e, 'mem_y', G, '梦境改的')
  return { decisionId, memoryId: 'mem_x', layer: G }
}

/**
 * 整理所选改过 x、y，之后 y 又被梦境改过；y 那一步留在中断没收尾的半个组里（梦境改动走变更集时会先收掉半组，所以在它之后才挂上）。
 * 半组先撤掉，按剩下的回执算。返回 x 那一行。
 */
const batchYInOpenGroupThenChanged: Fixture = async (e) => {
  for (const [id, name] of [['mem_x', '戊'], ['mem_y', '己']]) await e.store.create(record({ id, name, content: `${name}的正文` }))
  const decisionId = await batchEditInGui(e, ['mem_x', 'mem_y'])
  e.clock.now += DAY
  await dreamsEdit(e, 'mem_y', G, '梦境改的')
  await e.sidecar.pending.update(decisionId, cur => ({
    ...cur!, openGroups: ['g_half'], changes: cur!.changes!.map(c => (c.memoryId === 'mem_y' ? { ...c, group: 'g_half' } : c)),
  }))
  return { decisionId, memoryId: 'mem_x', layer: G }
}

describe('memory-detail：最近的处理（和点下撤销一致）', () => {
  const cases: Array<[string, RecentAction['blockReason'] | 'undoable', Fixture]> = [
    ['修改', 'undoable', editE],
    ['修改后梦境改过', 'changed', then(editE, e => dreamsEdit(e, 'mem_e', G, '梦境改的'))],
    ['修改后软删', 'deleted', then(editE, e => e.run({ cmd: 'forget', memoryId: 'mem_e', layer: G }))],
    ['合并两条的败方恢复后又被改过', 'changed', async (e) => {
      const decisionId = await mergeInGui(e)
      ok(await e.run({ cmd: 'restore', memoryId: 'mem_b', layer: G }))
      e.clock.now += DAY
      await editInGui(e, 'mem_b', '乙改过')
      return { decisionId, memoryId: 'mem_a', layer: G }
    }],
    ['融合', 'undoable', fuse],
    ['融合后改了关联', 'relation-changed', then(fuse, e => setMeta(e, 'mem_a', G, { related: ['mem_zz'] }))],
    ['融合后留下的那条软删', 'deleted', then(fuse, e => e.run({ cmd: 'forget', memoryId: 'mem_a', layer: G }))],
    ['整理所选后另一条软删', 'deleted', async (e) => {
      for (const [id, name] of [['mem_x', '戊'], ['mem_y', '己']]) await e.store.create(record({ id, name, content: `${name}的正文` }))
      const decisionId = await batchEditInGui(e, ['mem_x', 'mem_y'])
      ok(await e.run({ cmd: 'forget', memoryId: 'mem_y', layer: G }))
      return { decisionId, memoryId: 'mem_x', layer: G }
    }],
    ['采纳梦境方案后没改的那条软删', 'deleted', async (e) => {
      await adoptCorrection(e)
      ok(await e.run({ cmd: 'forget', memoryId: 'mem_new', layer: G }))
      return { decisionId: 'dec_held', memoryId: 'mem_old', layer: G }
    }],
    ['提升', 'undoable', promoteP],
    ['提升后梦境改过全局那份', 'changed', then(promoteP, e => dreamsEdit(e, 'mem_p', G, '梦境改的'))],
    ['提升后软删全局那份', 'deleted', then(promoteP, e => e.run({ cmd: 'forget', memoryId: 'mem_p', layer: G }))],
    ['移到项目', 'undoable', moveV],
    ['移到项目后梦境改过项目那份', 'changed', then(moveV, e => dreamsEdit(e, 'mem_v', OWN, '梦境改的'))],
    ['移到项目后软删项目那份', 'deleted', then(moveV, e => e.run({ cmd: 'forget', memoryId: 'mem_v', layer: OWN }))],
    ['修改后快照不在', 'expired', then(editE, discardSnapshots)],
    ['融合后快照不在', 'expired', then(fuse, discardSnapshots)],
    ['提升后快照不在', 'expired', then(promoteP, discardSnapshots)],
    ['整理所选后一条的快照不在、另一条被改过', 'expired', batchXExpiredYChanged],
    ['整理所选里半组碰过的那条之后又被改过', 'undoable', batchYInOpenGroupThenChanged],
  ]

  it.each(cases)('%s：详情说 %s，点下撤销的结果对得上', async (_name, expected, fixture) => {
    const e = env({ llm: mergeLlm() })
    const { decisionId, memoryId, layer } = await fixture(e)
    const row = (await recentOf(e, memoryId, layer)).find(r => r.decisionId === decisionId)!
    expect(row.isUndoable ? 'undoable' : row.blockReason).toBe(expected)
    const r = await e.run({ cmd: 'undo', decisionId }) as { ok: boolean; code?: string; undoBlock?: { memoryId: string; reason: string } }
    const outcome = r.ok ? 'undoable' : r.code === 'not-found' ? 'expired' : `${r.undoBlock?.reason}:${r.undoBlock?.memoryId}`
    const blocker = row.blockedBy?.id ?? memoryId
    expect(outcome).toBe(row.isUndoable ? 'undoable' : row.blockReason === 'expired' ? 'expired' : `${row.blockReason === 'deleted' ? 'deleted' : 'changed'}:${blocker}`)
  })
})

describe('memory-detail：最近的处理（改前快照不在了，各撤销机制）', () => {
  it('按回执撤的（融合）：过期', async () => {
    const e = env({ llm: mergeLlm() })
    await fuseAB(e)
    await discardSnapshots(e)
    expect(await recentOf(e, 'mem_a')).toMatchObject([{ kind: 'plan-merge', isUndoable: false, blockReason: 'expired' }])
  })

  it('按回执撤的（整理所选）：一条的快照不在、另一条之后被改过，按整批判成过期，不说被改过', async () => {
    const e = env()
    await batchXExpiredYChanged(e)
    expect(await recentOf(e, 'mem_x')).toMatchObject([{ kind: 'batch-edit', isUndoable: false, blockReason: 'expired' }])
  })

  it('按指纹判的（修改）：过期', async () => {
    const e = env()
    await editE(e)
    await discardSnapshots(e)
    expect((await recentOf(e, 'mem_e')).map(stateOf)).toEqual([{ kind: 'edit', isUndoable: false, blockReason: 'expired' }])
  })

  it('撤销提升：过期', async () => {
    const e = env()
    await promoteP(e)
    await discardSnapshots(e)
    expect((await recentOf(e, 'mem_p')).map(stateOf)).toEqual([{ kind: 'promote', isUndoable: false, blockReason: 'expired' }])
  })
})
