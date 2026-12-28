import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { drillAnchorKey } from '../../../src/governance/drill-down.ts'
import { readMemoryDetail } from '../../../src/gui/memory-detail.ts'
import { runSavePipeline, type SaveInput } from '../../../src/pipeline.ts'
import { anchorsOf, type MemoryRecord, type SourceAnchor } from '../../../src/record-schema.ts'
import { scopeAt } from '../../../src/scope.ts'
import { splitFrontmatter } from '../../../src/storage/frontmatter.ts'
import { layerOf } from '../../../src/storage/history.ts'
import { drillAnchorsOf } from '../../../src/tools/dreams-drill.ts'
import { executeSource, renderSourceResult, SOURCE_AS_DATA_NOTE } from '../../../src/tools/source.ts'
import { executeUndo } from '../../../src/tools/undo.ts'
import { formatValidity } from '../../../src/validity.ts'
import { movedHome, type MovedHome } from '../../helpers/moved-root.ts'
import { candidate, record } from '../../helpers/record.ts'
import { openRelease022Storage, type StorageRelease } from '../../helpers/release-022.ts'
import { SOURCE_TIME, assistant, event, sessionLog, sourceHost, user } from '../../helpers/source-host.ts'

// 出处锚加了宿主和原文摘要两项之后，和 0.2.2 共用一个记忆根：0.2.2 写的文件没有这两项，读出来的结果和加之前逐字相同；
// 带这两项的文件，0.2.2 读写一遍也不丢。0.2.2 那一侧全是发布包自己的代码。

const WS = '/projects/demo'
const HERE = scopeAt(WS)
const ID = 'mem_anchor'
const quiet = { info() {}, warn() {}, error() {} }

let home: MovedHome
let root: string
let old: StorageRelease
beforeEach(async () => {
  home = movedHome()
  root = home.oldRoot
  old = await openRelease022Storage(root)
})
afterEach(async () => {
  old.close()
  await home.remove()
})

type Core = ReturnType<MovedHome['open']>
const anchor = (sessionId: string, range: [number, number], extra: Partial<SourceAnchor> = {}): SourceAnchor =>
  ({ sessionId, eventRange: range, sourceMode: 'user-explicit', at: SOURCE_TIME + range[0], change: 'create', by: 'main', ...extra })
const withTrail = (trail: SourceAnchor[]): MemoryRecord => record({
  id: ID, name: '部署方式', content: '部署用 Docker Compose', summary: '怎么部署', scope: 'workspace', workspacePath: WS,
  source: { sessionId: trail[0]!.sessionId, eventRange: trail[0]!.eventRange, sourceMode: 'user-explicit' }, sourceTrail: trail,
})
const pathOf = async (from: Pick<Core, 'store'>) => (await from.store.locate(ID, HERE))!.filePath!
/** 文件里写着的出处清单，不经过任何一版的读取。 */
const trailInFile = async (path: string) => splitFrontmatter(await readFile(path, 'utf8')).data.sourceTrail as Array<Record<string, unknown>>
const save = (core: Core, input: object, session: Parameters<typeof runSavePipeline>[1]['session']) => runSavePipeline(candidate({
  name: '部署方式', summary: '怎么部署', content: '部署用 Docker Compose', scope: 'workspace', force: true, ...input,
}) as SaveInput, {
  store: core.store, registry: core.registry, workspacePath: WS, session, snapshots: core.snapshots, decisions: core.decisions, callId: 'call-1', now: () => SOURCE_TIME + 60_000,
})

describe('0.2.2 写的出处没有宿主和摘要', () => {
  /** 0.2.2 建一条、状态变化一次、补证一次：当前版两个锚，历史版本一个锚，其中 s1 的同一段在两处都有。 */
  async function written022() {
    await old.store.create(withTrail([anchor('s1', [0, 2])]))
    const change = async (kind: 'state-change' | 'corroborate', from: SourceAnchor, at: number, fields: object = {}) => old.commitChange(
      { target: (await old.store.get(ID, HERE))!, scope: HERE, kind, fields, by: 'main', reason: '换了', at, anchor: { sessionId: from.sessionId, eventRange: from.eventRange, sourceMode: from.sourceMode, at: from.at } },
      { store: old.store, snapshots: old.snapshots, mergeWindowMs: 0 },
    )
    await change('state-change', anchor('s2', [4, 6]), SOURCE_TIME + 10_000, { content: '部署用 Helm', summary: '改用 Helm' })
    await change('corroborate', anchor('s1', [0, 2]), SOURCE_TIME + 20_000)
  }
  const host = () => sourceHost({ s1: sessionLog([event(0, 'turn/start'), user(1, '部署用 Docker Compose'), assistant(2, '记下了')]) }, { s1: '聊部署' })

  it('读到的记录和 0.2.2 读到的一样；只读不改写文件', async () => {
    await written022()
    const before = await readFile(await pathOf(old), 'utf8')
    const core = home.open(root)
    expect(await core.store.get(ID, HERE)).toEqual(await old.store.get(ID, HERE))
    expect(await readFile(await pathOf(core), 'utf8')).toBe(before)
    for (const a of await trailInFile(await pathOf(core))) expect(Object.keys(a)).toEqual(['sessionId', 'eventRange', 'sourceMode', 'at', 'change', 'by'])
  })

  it('看出处：清单照旧去重，文字逐字不变', async () => {
    await written022()
    const core = home.open(root)
    const text = renderSourceResult(await executeSource({ memoryId: ID }, { workspacePath: WS }, { store: core.store, host: host() }))
    const at = (ms: number) => formatValidity(ms)
    expect(text).toBe([
      `记忆 ${ID}（部署方式）的出处：`,
      `  1. ${at(SOURCE_TIME)} corroborate main 会话 s1 ← 这次读的`,
      `  2. ${at(SOURCE_TIME + 4)} state-change main 会话 s2`,
      `会话「聊部署」（s1，${at(SOURCE_TIME)}）：这一段共 3 个事件，给了 2 条，略过 1 个。`,
      SOURCE_AS_DATA_NOTE,
      '<past-dialogue>', '- [1] user: 部署用 Docker Compose', '- [2] assistant: 记下了', '</past-dialogue>',
    ].join('\n'))
    const gone = renderSourceResult(await executeSource({ memoryId: ID, anchor: 2 }, { workspacePath: WS }, { store: core.store, host: host() }))
    expect(gone).toBe('原始出处这次读不到（原始会话读不到（可能已删除）），这条记忆现在没法回到原对话核对。')
  })

  it('梦境回查用的锚和它们的键不变，详情页的出处清单不变', async () => {
    await written022()
    const core = home.open(root)
    const found = (await core.store.locate(ID, HERE))!
    const drills = drillAnchorsOf(found.record, (await core.store.history.list(layerOf(found), ID)).versions)
    expect(drills).toEqual([
      { sessionId: 's1', eventRange: [0, 2], at: SOURCE_TIME, change: 'corroborate' },
      { sessionId: 's2', eventRange: [4, 6], at: SOURCE_TIME + 4, change: 'state-change' },
    ])
    expect(drills.map(drillAnchorKey)).toEqual([`s1\u00000-2\u0000${SOURCE_TIME}`, `s2\u00004-6\u0000${SOURCE_TIME + 4}`])
    const detail = await readMemoryDetail(core.store, HERE, ID, { decisions: core.decisions, snapshots: core.snapshots, now: () => SOURCE_TIME + 60_000 } as never, async id => (id === 's1' ? '聊部署' : undefined))
    if (typeof detail === 'string') throw new Error(detail)
    expect(detail.history.anchors).toEqual([
      { at: SOURCE_TIME, session: 's1', change: 'corroborate', isDreams: false },
      { at: SOURCE_TIME + 4, session: 's2', change: 'state-change', isDreams: false },
    ])
    expect(detail.history.sessionTitles).toEqual({ s1: '聊部署' })
  })

  it('这一版改写再撤销：新写的锚也没有这两项，撤完出处和改之前一样', async () => {
    await written022()
    const core = home.open(root)
    const before = (await core.store.get(ID, HERE))!
    const updated = await save(core, { action: 'update', id: ID, change: 'refine', content: '部署用 Helm，镜像走私有仓库' }, { id: 's3', lastSeq: 9, turnStartSeq: 7 })
    expect(updated.kind).toBe('updated')
    expect((await trailInFile(await pathOf(core)))[0]).toEqual({ sessionId: 's3', eventRange: [7, 9], sourceMode: 'user-explicit', at: expect.anything(), change: 'refine', by: 'main' })
    const [entry] = await core.decisions.listSettled()
    const undone = await executeUndo({ decisionId: entry!.id }, { workspacePath: WS }, { store: core.store, decisions: core.decisions, snapshots: core.snapshots, log: quiet, now: () => SOURCE_TIME + 70_000, ignores: core.ignores } as never)
    expect(undone.kind).toBe('undone')
    const after = (await core.store.get(ID, HERE))!
    expect([after.content, after.source, after.sourceTrail]).toEqual([before.content, before.source, before.sourceTrail])
  })
})

describe('带宿主和摘要的出处', () => {
  const DIGEST = 'a1b2c3d4'.repeat(8)
  const FOREIGN = 'antigravity:conv-1'
  /** 别的宿主存的：会话位置用它自己的步骤号。 */
  const saveForeign = (core: Core, extra: { digest?: string } = { digest: DIGEST }) =>
    save(core, {}, { id: FOREIGN, lastSeq: 17, turnStartSeq: 12, host: 'antigravity', ...extra })
  const idOf = async (result: ReturnType<typeof save>) => {
    const r = await result
    if (r.kind !== 'saved') throw new Error(JSON.stringify(r))
    return r.record.id
  }
  const fileOf = async (from: Pick<Core, 'store'>, id: string) => splitFrontmatter(await readFile((await from.store.locate(id, HERE))!.filePath!, 'utf8')).data

  it('存一条：两项写在出处清单的锚上，事件范围是宿主的步骤号，读回来原样；顶层出处是旧格式', async () => {
    const core = home.open(root)
    const id = await idOf(saveForeign(core))
    const file = await fileOf(core, id)
    expect(file.source).toEqual({ sessionId: FOREIGN, eventRange: [12, 17], sourceMode: 'user-explicit' })
    expect(file.sourceTrail).toEqual([{ sessionId: FOREIGN, eventRange: [12, 17], sourceMode: 'user-explicit', at: expect.anything(), change: 'create', by: 'main', host: 'antigravity', digest: DIGEST }])
    expect((await core.store.get(id, HERE))!.sourceTrail![0]).toMatchObject({ sessionId: FOREIGN, eventRange: [12, 17], host: 'antigravity', digest: DIGEST })
    expect(anchorsOf((await core.store.get(id, HERE))!)).toHaveLength(1)
  })

  it('当时读不到对话记录：写宿主，不写摘要，事件范围是 [0, 0]', async () => {
    const core = home.open(root)
    const id = await idOf(save(core, {}, { id: FOREIGN, lastSeq: 0, host: 'antigravity' }))
    const [written] = (await fileOf(core, id)).sourceTrail as Array<Record<string, unknown>>
    expect(written).toMatchObject({ host: 'antigravity', eventRange: [0, 0] })
    expect(written).not.toHaveProperty('digest')
  })

  it('DeepSeek Harness 新存的不写这两项，键和先后同 0.2.2', async () => {
    const core = home.open(root)
    const id = await idOf(save(core, {}, { id: 's1', lastSeq: 5, turnStartSeq: 2 }))
    const [written] = (await fileOf(core, id)).sourceTrail as Array<Record<string, unknown>>
    expect(Object.keys(written!)).toEqual(['sessionId', 'eventRange', 'sourceMode', 'at', 'change', 'by'])
  })

  // 全是数字、或长得像科学计数法的摘要，在 YAML 里不加引号会被读成数
  it.each([DIGEST, '1234567890'.repeat(6) + '1234', '1'.repeat(30) + 'e' + '2'.repeat(33)])('0.2.2 补证、细化、状态变化各写一遍，两项都还在：%s', async (digest) => {
    const core = home.open(root)
    const id = await idOf(saveForeign(core, { digest }))
    const keys = { sessionId: FOREIGN, eventRange: [12, 17], host: 'antigravity', digest }
    const write022 = async (kind: 'corroborate' | 'refine' | 'state-change', at: number, fields: object = {}) => old.commitChange(
      { target: (await old.store.get(id, HERE))!, scope: HERE, kind, fields, by: 'main', reason: '换了', at, anchor: { sessionId: 's9', eventRange: [at, at], sourceMode: 'user-explicit' } },
      { store: old.store, snapshots: old.snapshots, mergeWindowMs: 0 },
    )
    await write022('corroborate', 1)
    await write022('refine', 2, { content: '部署用 Docker Compose，先构建镜像' })
    expect((await core.store.get(id, HERE))!.sourceTrail).toEqual([expect.objectContaining({ sessionId: 's9' }), expect.objectContaining({ sessionId: 's9' }), expect.objectContaining(keys)])
    // 状态变化后旧锚随历史版本走
    await write022('state-change', 3, { content: '部署用 Helm' })
    const found = (await core.store.locate(id, HERE))!
    const { versions } = await core.store.history.list(layerOf(found), id)
    expect(versions[0]!.record.sourceTrail).toContainEqual(expect.objectContaining(keys))
  })

  it('这一版编辑之后两项还在；不认识的宿主取值和不认识的键原样留着', async () => {
    const core = home.open(root)
    const later = { ...anchor('later:x', [3, 3]), host: 'some-later-host', digest: DIGEST, laterKey: 't1' }
    await old.store.create(withTrail([later]))
    expect((await save(core, { action: 'update', id: ID, change: 'refine', content: '部署用 Docker Compose，先构建镜像' }, { id: 's3', lastSeq: 9, turnStartSeq: 7 })).kind).toBe('updated')
    const trail = (await fileOf(core, ID)).sourceTrail as Array<Record<string, unknown>>
    expect(trail).toHaveLength(2)
    expect(trail[0]).not.toHaveProperty('host')
    expect(trail[1]).toMatchObject({ sessionId: 'later:x', host: 'some-later-host', digest: DIGEST, laterKey: 't1' })
  })

  it('0.2.2 只改别的字段时，写回的文件除了操作 id 逐字节不变', async () => {
    const core = home.open(root)
    await core.store.create(withTrail([{ ...anchor(FOREIGN, [12, 17]), kind: 'quote', saidAt: SOURCE_TIME + 13, host: 'antigravity', digest: DIGEST }]))
    const path = await pathOf(core)
    const text = async () => (await readFile(path, 'utf8')).replace(/^lastWriteOp: .*$/m, '')
    const before = await text()
    const r = await old.commitChange({ target: (await old.store.get(ID, HERE))!, scope: HERE, kind: 'meta', fields: {}, by: 'main', at: SOURCE_TIME + 1 }, { store: old.store, snapshots: old.snapshots })
    expect(r.kind).toBe('written')
    expect(await text()).toBe(before)
  })
})
