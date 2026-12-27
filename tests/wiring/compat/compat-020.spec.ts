import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { anchorsOf, type MemoryRecord } from '../../../src/record-schema.ts'
import { FileTable } from '../../../src/storage/file-table.ts'
import { splitFrontmatter } from '../../../src/storage/frontmatter.ts'
import { STATE_CHANGE_VERSION, type HistoryVersion } from '../../../src/storage/history.ts'
import { DREAM_SNAPSHOTS_DIR, GLOBAL_DIR, HISTORY_DIR, STATE_DIR, workspaceDirName } from '../../../src/storage/paths.ts'
import { atomicWrite } from '../../../src/storage/state-files.ts'
import { DreamSnapshots, RESTORE_FILE, RESTORE_PACK_FILE, restoreRecordSchema, type RestoreRecord } from '../../../src/governance/dream-snapshots.ts'
import { INDEX_DIR } from '../../../src/storage/index-store.ts'
import type { RecallStats } from '../../../src/storage/schema.ts'
import { InMemoryKvTable } from '../../helpers/in-memory-kv.ts'
import { record } from '../../helpers/record.ts'
import { openRelease020Config, openRelease020Pending, openRelease020Runtime, openRelease020Table } from '../../helpers/release-020.ts'
import { Config } from '../../../src/index.ts'
import { SidecarStore } from '../../../src/storage/sidecar.ts'
import { PendingDecisionsStore } from '../../../src/governance/decisions.ts'
import { sidecarSchemas } from '../../helpers/sidecar-schemas.ts'
import { memberLines, readIndex } from '../../../src/topic-index.ts'
import { SnapshotStore } from '../../../src/governance/snapshots.ts'
import { MemoryStore } from '../../../src/store.ts'
import { AdviceIgnoreStore } from '../../../src/governance/advice-ignores.ts'
import { runSavePipeline } from '../../../src/pipeline.ts'
import { executeUndo } from '../../../src/tools/undo.ts'
import { buildTypeRegistry } from '../../../src/type-registry.ts'
import { candidate } from '../../helpers/record.ts'
import { noInstructions } from '../../helpers/instructions.ts'

// 新旧版本共用一个记忆根：用 0.2.0 发布包对同一个临时记忆根读写，再由新版本读，核对两个版本共用时的兼容行为。
// 这里覆盖写入、整条更新、删除、提升或移动、拍快照几行，以及降回 0.2.0 之后新版本留下的文件。

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const global = { kind: 'global' } as const
const NEW_KEYS = ['sourceTrail', 'stateSince', 'factTime', 'lastChange', 'related', 'premises', 'recall', 'locked', 'lockedUntil'] as const

let root: string
let stats: InMemoryKvTable<RecallStats>
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-compat-020-'))
  stats = new InMemoryKvTable<RecallStats>()
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const current = () => new FileTable({ root, stats, log: quiet })
const withNewKeys = (): MemoryRecord => record({
  name: '发版步骤', type: 'project', createdAt: Date.UTC(2026, 10, 1), updatedAt: Date.UTC(2026, 10, 2), lastConfirmedAt: Date.UTC(2026, 10, 2),
  source: { sessionId: 's2', eventRange: [5, 9], sourceMode: 'user-explicit' },
  sourceTrail: [{ sessionId: 's2', eventRange: [5, 9], sourceMode: 'user-explicit', at: Date.UTC(2026, 10, 2), initiator: 'user', evidence: { user: true, tool: false }, change: 'refine', by: 'main' }],
  stateSince: Date.UTC(2026, 10, 1), factTime: '2026-11', lastChange: { kind: 'refine', at: Date.UTC(2026, 10, 2), op: 'op_1', by: 'main' },
  related: ['mem_rel'], premises: [{ id: 'mem_pre', digest: 'd1:0123456789abcdef' }], recall: 'unlisted',
  locked: true, lockedUntil: Date.UTC(2027, 0, 1),
})
/** 一条记忆状态变化前的样子：直接放进它那一层的历史目录。 */
const versionOf = (r: MemoryRecord): HistoryVersion => ({ versionId: '20261101T000000000Z', record: r, extras: {}, startedAt: r.createdAt, endedAt: r.updatedAt + 1, kind: STATE_CHANGE_VERSION, writes: [] })
const exists = (path: string) => stat(path).then(() => true, () => false)
const pick = (r: MemoryRecord) => Object.fromEntries(NEW_KEYS.map(k => [k, r[k]]))
/** 文件上的提交标记：不在记录里，随定位结果带出来。 */
const stampOf = async (id: string) => (await current().locate(id, global))?.writeOp
const globalFile = async () => {
  const dir = join(root, 'global')
  const name = (await readdir(dir)).find(f => f.endsWith('.md') && f !== 'MEMORY.md')!
  return join(dir, name)
}

describe('新旧版本共用一个记忆根（0.2.0 发布包）', () => {
  it('0.2.0 整条更新一条记忆：顶层的新键原样保留', async () => {
    const rec = withNewKeys()
    await current().create(rec)
    const stamp = await stampOf(rec.id)
    expect(stamp).toMatch(/^op_/)
    const old = await openRelease020Table({ root, stats })
    await old.update(rec.id, global, r => ({ ...r, content: '旧版本改过的正文', updatedAt: r.updatedAt + 1000 }))
    const after = await current().locate(rec.id, global)
    expect(after?.record.content).toBe('旧版本改过的正文')
    expect(pick(after!.record)).toEqual(pick(rec))
    expect(after?.writeOp).toBe(stamp)
  })

  it('0.2.0 整条替换一条记忆并换了出处：新键照旧保留，换上的出处补成出处清单最前一个没有发起方的锚', async () => {
    const rec = withNewKeys()
    await current().create(rec)
    const stamp = await stampOf(rec.id)
    const old = await openRelease020Table({ root, stats })
    const seen = (await old.locate(rec.id, global))!.record
    expect(seen).not.toHaveProperty('sourceTrail')
    const replaced = { sessionId: 's9', eventRange: [20, 22] as [number, number], sourceMode: 'agent-inferred' as const }
    await old.put({ ...seen, content: '旧版本整条替换的正文', source: replaced, updatedAt: Date.UTC(2026, 10, 3) }, global)
    const after = (await current().locate(rec.id, global))!.record
    expect(after.content).toBe('旧版本整条替换的正文')
    expect(pick(after)).toEqual(pick(rec))
    expect(await stampOf(rec.id)).toBe(stamp)
    const anchors = anchorsOf(after)
    expect(anchors[0]).toEqual({ ...replaced, at: Date.UTC(2026, 10, 3) })
    expect(anchors.slice(1)).toEqual(rec.sourceTrail)
  })

  it('0.2.0 整条更新一条带原话出处的记忆：新版本再读，原话出处锚还在清单里', async () => {
    const quote = { sessionId: 's7', eventRange: [40, 47] as [number, number], sourceMode: 'user-explicit', at: Date.UTC(2026, 9, 20), initiator: 'user', evidence: { user: true, tool: false }, change: 'create', by: 'main', kind: 'quote' }
    const rec = { ...withNewKeys(), sourceTrail: [withNewKeys().sourceTrail![0]!, quote] }
    await current().create(rec)
    const old = await openRelease020Table({ root, stats })
    const seen = (await old.locate(rec.id, global))!.record
    const replaced = { sessionId: 's9', eventRange: [20, 22] as [number, number], sourceMode: 'agent-inferred' as const }
    await old.put({ ...seen, content: '旧版本整条替换的正文', source: replaced, updatedAt: Date.UTC(2026, 10, 3) }, global)
    const after = (await current().locate(rec.id, global))!.record
    expect(after.content).toBe('旧版本整条替换的正文')
    expect(anchorsOf(after)).toEqual([{ ...replaced, at: Date.UTC(2026, 10, 3) }, ...rec.sourceTrail])
  })

  it('0.2.0 写入一条记忆：新版本照读，不带新键', async () => {
    const old = await openRelease020Table({ root, stats })
    const rec = record({ name: '旧版本写的', createdAt: 5, updatedAt: 5, lastConfirmedAt: 5 })
    await old.create(rec)
    const after = await current().locate(rec.id, global)
    expect(after?.record.name).toBe('旧版本写的')
    expect(pick(after!.record)).toEqual(Object.fromEntries(NEW_KEYS.map(k => [k, undefined])))
  })

  it('两边同时改同一条（各 10 次，交错发起）：一次都不丢，跨版本共用同一把写锁', async () => {
    const rec = record({ name: '交替写入', tags: [] })
    const table = current()
    await table.create(rec)
    const old = await openRelease020Table({ root, stats })
    const addTag = (tag: string) => (r: MemoryRecord): MemoryRecord => ({ ...r, tags: [...r.tags, tag] })
    const writes = Array.from({ length: 10 }, (_, i) => [
      old.update(rec.id, global, addTag(`old-${i}`)),
      table.update(rec.id, global, addTag(`new-${i}`)),
    ]).flat()
    await Promise.all(writes)
    const tags = (await table.locate(rec.id, global))!.record.tags
    expect([...tags].sort()).toEqual([...Array.from({ length: 10 }, (_, i) => [`new-${i}`, `old-${i}`]).flat()].sort())
  })

  it('两边轮流写同一条：键的顺序一致，只改正文时文件里只有正文、digest 和提交标记三行变', async () => {
    const rec = withNewKeys()
    await current().create(rec)
    const old = await openRelease020Table({ root, stats })
    await old.update(rec.id, global, r => ({ ...r, content: '旧版本改过的正文' }))
    const byOld = await readFile(await globalFile(), 'utf8')
    await current().update(rec.id, global, r => ({ ...r, content: '新版本改过的正文' }))
    const byNew = await readFile(await globalFile(), 'utf8')
    expect(Object.keys(splitFrontmatter(byNew).data)).toEqual(Object.keys(splitFrontmatter(byOld).data))
    const oldLines = byOld.split('\n')
    const changed = byNew.split('\n').flatMap((line, i) => line === oldLines[i] ? [] : [line.split(':')[0]])
    expect(changed).toEqual(['digest', 'lastWriteOp', '新版本改过的正文'])
  })

  it('0.2.0 整条更新一条带变化记录的记忆：变化记录原样留在表头最末；新版本照读，维护不回写这个文件', async () => {
    const changeTrail = [
      { at: Date.UTC(2026, 10, 1, 8), kind: 'state-change', previous: '部署用 Docker Compose', reason: '迁到了 k8s' },
      { at: Date.UTC(2026, 9, 2), kind: 'replace' },
    ]
    // 状态起点比最前一条晚：两个版本之间别处又改过这条的状态
    const rec = { ...withNewKeys(), stateSince: Date.UTC(2026, 10, 2), changeTrail }
    await current().create(rec)
    const old = await openRelease020Table({ root, stats })
    await old.update(rec.id, global, r => ({ ...r, content: '旧版本改过的正文' }))
    const file = await globalFile()
    const byOld = await readFile(file, 'utf8')
    expect(Object.keys(splitFrontmatter(byOld).data).at(-1)).toBe('changeTrail')
    const after = await current().locate(rec.id, global)
    expect(after?.record).toMatchObject({ content: '旧版本改过的正文', stateSince: Date.UTC(2026, 10, 2), changeTrail })
    await current().maintain([join(root, 'global')])
    expect(await readFile(file, 'utf8')).toBe(byOld)
  })

  it('0.2.0 写入一条记忆：索引里先没有它的行，新版本整份核对之后它进了「未整理」，行上是它的名称和摘要', async () => {
    const table = current()
    const dir = join(root, GLOBAL_DIR)
    await table.create(record({ name: '新版本写的' }))
    await table.maintain([dir])
    const old = await openRelease020Table({ root, stats })
    const rec = record({ name: '旧版本写的', summary: '旧版本写的摘要' })
    await old.create(rec)
    expect(memberLines((await table.readIndex(dir))!).has(rec.id)).toBe(false)
    await table.maintain([dir])
    const files = (await table.readIndex(dir))!
    expect(readIndex(files).unsorted).toContain(rec.id)
    expect(memberLines(files).get(rec.id)).toMatch(/旧版本写的.*旧版本写的摘要/)
  })

  it('0.2.0 彻底删除一条记忆：索引行留着，下次整份核对清掉', async () => {
    const table = current()
    const dir = join(root, GLOBAL_DIR)
    const kept = record({ name: '留着的' })
    const rec = record({ name: '发版步骤' })
    await table.create(kept)
    await table.create(rec)
    await table.maintain([dir])
    expect([...memberLines((await table.readIndex(dir))!).keys()].sort()).toEqual([kept.id, rec.id].sort())
    const old = await openRelease020Table({ root, stats })
    expect(await old.delete(rec.id, global)).toBe(true)
    expect(memberLines((await table.readIndex(dir))!).has(rec.id)).toBe(true)
    await table.maintain([dir])
    expect([...memberLines((await table.readIndex(dir))!).keys()]).toEqual([kept.id])
  })

  it('0.2.0 彻底删除一条记忆：历史版本留着，下次整份核对清掉', async () => {
    const rec = record({ name: '发版步骤' })
    const table = current()
    await table.create(rec)
    const dir = join(root, GLOBAL_DIR)
    await table.history.write({ dir, loc: { scope: 'global' } }, versionOf(rec))
    const old = await openRelease020Table({ root, stats })
    expect(await old.delete(rec.id, global)).toBe(true)
    expect(await exists(join(dir, HISTORY_DIR, rec.id))).toBe(true)
    await current().maintain([dir])
    expect(await exists(join(dir, HISTORY_DIR, rec.id))).toBe(false)
  })

  it('0.2.0 提升一条记忆：只搬记忆文件，历史版本留在项目里；下次整份核对按 id 找到全局那份，把历史目录迁过去', async () => {
    const WS = '/tmp/pm-compat-020-ws'
    const rec = record({ name: '发版步骤', scope: 'workspace', workspacePath: WS })
    const table = current()
    await table.create(rec)
    const wsDir = join(root, workspaceDirName(WS))
    const globalDir = join(root, GLOBAL_DIR)
    await table.history.write({ dir: wsDir, loc: { scope: 'workspace', workspacePath: WS } }, versionOf(rec))
    const old = await openRelease020Table({ root, stats })
    await old.update(rec.id, { kind: 'workspace', workspacePath: WS }, ({ workspacePath: _w, ...r }) => ({ ...r, scope: 'global' }))
    expect((await current().locate(rec.id, global))?.record.scope).toBe('global')
    expect(await exists(join(wsDir, HISTORY_DIR, rec.id))).toBe(true)
    await current().maintain([wsDir])
    expect(await exists(join(wsDir, HISTORY_DIR, rec.id))).toBe(false)
    expect((await current().history.list({ dir: globalDir, loc: { scope: 'global' } }, rec.id)).versions.map(v => v.record.content)).toEqual([rec.content])
  })

  it('0.2.0 拍的快照没有新键、现状这条带着：新版本恢复时默认按「快照之后被改过」跳过；强制覆盖后新键去掉，出处清单是快照里的那一个出处', async () => {
    const rec = withNewKeys()
    const table = current()
    await table.create(rec)
    const old = await openRelease020Runtime({ root, now: () => Date.UTC(2026, 10, 4) })
    const seen = (await old.table.locate(rec.id, global))!.record
    const { id: snapshotId } = await old.snapshots.capture({ operation: 'pre-update', description: '旧版本改前', records: [seen] }, Date.UTC(2026, 10, 4))
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
    const snapshots = new SnapshotStore(sidecar.snapshots)
    const snapshot = (await snapshots.get(snapshotId))!
    expect(snapshot.data[0]).not.toHaveProperty('sourceTrail')
    const store = new MemoryStore(table, quiet, sidecar.recallStats)
    const at = Date.UTC(2026, 10, 5)
    expect(await snapshots.restore(snapshot, undefined, store, { target: 'exact', overwrite: false, now: () => at })).toEqual({ restored: [], skipped: [rec.id], redacted: [] })
    expect(pick((await table.locate(rec.id, global))!.record)).toEqual(pick(rec))

    expect((await snapshots.restore(snapshot, undefined, store, { target: 'exact', overwrite: true, now: () => at })).restored).toEqual([rec.id])
    const after = (await table.locate(rec.id, global))!.record
    for (const key of ['factTime', 'related', 'premises', 'recall', 'locked', 'lockedUntil'] as const) expect(after[key], key).toBeUndefined()
    expect(after.sourceTrail).toBeUndefined()
    expect(anchorsOf(after)).toEqual([{ ...rec.source, at }])
    expect(after.lastChange).toMatchObject({ kind: 'correct', at, by: 'snapshot-restore' })
  })

  it('0.2.0 丢掉 source 里它不认识的子字段，所以锚的新字段放在出处清单里', async () => {
    const rec = withNewKeys()
    await current().create(rec)
    const file = await globalFile()
    const raw = await readFile(file, 'utf8')
    await writeFile(file, raw.replace('sourceMode: user-explicit\n', 'sourceMode: user-explicit\n  initiator: user\n'))
    expect(splitFrontmatter(await readFile(file, 'utf8')).data.source).toHaveProperty('initiator', 'user')
    const old = await openRelease020Table({ root, stats })
    await old.update(rec.id, global, r => ({ ...r, summary: '旧版本改过的摘要' }))
    const fm = splitFrontmatter(await readFile(await globalFile(), 'utf8')).data
    expect(fm.source).not.toHaveProperty('initiator')
    expect((fm.sourceTrail as Array<Record<string, unknown>>)[0]).toMatchObject({ initiator: 'user', by: 'main' })
  })

  it('0.2.0 读待决账本：整理索引留的记录它解析不了，跳过并记日志；它认得的条目照读，那条记录原样留在盘上', async () => {
    const decisions = new PendingDecisionsStore(new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).pending)
    const { entry: conflict } = await decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '两条说法相反', fingerprint: 'fp' }, 1)
    await decisions.addIndexRun('pd_organize', { summary: '整理了一次主题索引', workspace: 'global' }, 2)
    await decisions.appendIndexReceipt('pd_organize', { op: 'op_1', plan: { kind: 'describe', page: '发版.md', about: '新说明。', before: '旧说明。' } })
    await decisions.confirmIndexReceipt('pd_organize', 'op_1')
    const warnings: string[] = []
    const old = await openRelease020Pending({ root, warnings })
    expect((await old.list()).map(([, e]) => e.id)).toEqual([conflict.id])
    expect(warnings).toHaveLength(1)
    expect((await decisions.listSettled()).map(e => [e.id, e.indexRun?.receipts.length])).toEqual([['pd_organize', 1]])
  })
})

describe('共享配置里的新键', () => {
  const written = { userDictionaryPath: '/dict/user.txt', source: 'both', memoryQuotes: true, dialogueTokenBudget: 1800, queryExpansion: false, dialogueToolResults: true }

  it('0.2.0 读到检索来源、带原话、原话上限等新键时照常加载、不报错，自己认得的键照旧', async () => {
    const Release020Config = await openRelease020Config()
    const value = new Release020Config({ search: written })
    expect((value.search.userDictionaryPath as { get(): unknown }).get()).toBe('/dict/user.txt')
    // 新键原样留着、不校验，0.2.0 的代码不读它们：写成它不认识的值也照常加载
    expect(() => new Release020Config({ search: { ...written, source: 42, memoryQuotes: 'yes' } })).not.toThrow()
  })

  it('新版读到这几个键写过的值照旧，没写的用新的默认值', () => {
    const value = new Config({ search: { source: 'memory', memoryQuotes: false, dialogueTokenBudget: 1800 } } as never)
    expect(value.search.dialogueTokenBudget.get()).toBe(1800)
    expect(value.search.source.get()).toBe('memory'); expect(value.search.memoryQuotes.get()).toBe(false)
    const defaults = new Config({} as never)
    expect(defaults.search.source.get()).toBe('both'); expect(defaults.search.memoryQuotes.get()).toBe(true)
    expect(defaults.search.dialogueTokenBudget.get()).toBeUndefined()
  })
})

describe('0.2.0 整条更新一条有历史版本的记忆', () => {
  const DAY = 86_400_000
  const T0 = Date.UTC(2026, 10, 1)
  const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
  const WS = '/tmp/pm-compat-020-hand-edit'
  const at = { kind: 'workspace', workspacePath: WS } as const

  function env() {
    const clock = { now: T0 }
    const now = () => clock.now
    const sidecar = new SidecarStore({ root, log: quiet, now, schemas: sidecarSchemas })
    const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet, now })
    const store = new MemoryStore(table, quiet, sidecar.recallStats)
    const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
    const snapshots = new SnapshotStore(sidecar.snapshots)
    const ignores = new AdviceIgnoreStore(sidecar.adviceIgnores)
    let seq = 0
    /** 走保存管线；每次调用时钟往前一天，不落进上一次状态变化的合并窗口。 */
    const save = async (partial: object) => {
      clock.now += DAY
      return runSavePipeline(candidate({ scope: 'workspace', force: true, sourceMode: 'user-explicit', ...partial }), {
        store, registry, workspacePath: WS, session: { id: 'sess-1', lastSeq: ++seq, turnStartSeq: seq },
        snapshots, decisions, callId: `call-${seq}`, now,
      })
    }
    const versions = async (id: string) => (await table.history.list({ dir: join(root, workspaceDirName(WS)), loc: { scope: 'workspace', workspacePath: WS } }, id)).versions
    const undo = (decisionId: string) => executeUndo({ decisionId }, { workspacePath: WS }, { store, decisions, snapshots, ignores, now, instructions: noInstructions })
    return { clock, table, decisions, save, versions, undo }
  }

  /** 两种改法：0.2.0 照它 memory_save 改写的路子整条替换；用户不经插件直接改文件里的正文。 */
  const edits = {
    '0.2.0 整条替换': async (e: ReturnType<typeof env>, id: string, content: string) => {
      e.clock.now += DAY
      const old = await openRelease020Table({ root, stats: new InMemoryKvTable<RecallStats>(), now: () => e.clock.now })
      const seen = (await old.locate(id, at))!.record
      await old.put({ ...seen, content, updatedAt: e.clock.now }, at)
    },
    '手改文件': async (e: ReturnType<typeof env>, id: string, content: string) => {
      e.clock.now += DAY
      const file = (await e.table.locate(id, at))!.filePath
      const raw = await readFile(file, 'utf8')
      await writeFile(file, raw.replace('部署改用 Kubernetes', content))
    },
  }

  it.each(Object.keys(edits) as Array<keyof typeof edits>)('%s：不多出历史版本，最近一次内容改动和提交标记不动，前一次状态变化的撤销按「之后被改过」拒绝；之后的状态变化把改过的正文存成历史版本', async (how) => {
    const e = env()
    const made = await e.save({ name: '部署方式', content: '部署用 Docker Compose', summary: '怎么部署' })
    if (made.kind !== 'saved') throw new Error(JSON.stringify(made))
    const id = made.record.id
    const changed = await e.save({ action: 'update', id, name: '部署方式', summary: '怎么部署', change: 'state-change', content: '部署改用 Kubernetes', changeReason: '单机撑不住了' })
    expect(changed.kind, JSON.stringify(changed)).toBe('updated')
    const before = (await e.table.locate(id, at))!
    expect((await e.versions(id)).map(v => v.record.content)).toEqual(['部署用 Docker Compose'])
    const rewrite = (await e.decisions.listSettled()).find(d => d.kind === 'rewrite')!

    await edits[how](e, id, '部署改用 Nomad')

    const after = (await e.table.locate(id, at))!
    expect(after.record.content).toBe('部署改用 Nomad')
    expect((await e.versions(id)).map(v => v.record.content)).toEqual(['部署用 Docker Compose'])
    expect(after.record.lastChange).toEqual(before.record.lastChange)
    expect(after.writeOp).toBe(before.writeOp)
    expect(await e.undo(rewrite.id)).toMatchObject({ kind: 'error', code: 'stale', reason: 'changed' })
    expect((await e.table.locate(id, at))!.record.content).toBe('部署改用 Nomad')

    const next = await e.save({ action: 'update', id, name: '部署方式', summary: '怎么部署', change: 'state-change', content: '部署改用 Fly.io', changeReason: '换了托管' })
    expect(next.kind, JSON.stringify(next)).toBe('updated')
    expect((await e.versions(id)).map(v => v.record.content)).toEqual(['部署用 Docker Compose', '部署改用 Nomad'])
  })
})

describe('降回 0.2.0', () => {
  const NOW = Date.UTC(2026, 10, 10)
  const WS = '/tmp/pm-compat-020-downgrade'
  const wsScope = { kind: 'workspace', workspacePath: WS } as const

  /** 新版本留在盘上、0.2.0 不认识的东西：两层的主题索引目录和历史版本目录，四张新侧表。按相对路径记每个文件的 sha256。 */
  async function newOnlyFiles(): Promise<Map<string, string>> {
    const roots = [GLOBAL_DIR, workspaceDirName(WS)].flatMap(d => [join(d, INDEX_DIR), join(d, HISTORY_DIR)])
      .concat(['dreams', 'dream-marks', 'activity', 'model-selections', DREAM_SNAPSHOTS_DIR].map(t => join(STATE_DIR, t)))
    const out = new Map<string, string>()
    for (const rel of roots) {
      for (const entry of await readdir(join(root, rel), { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue
        const path = join(entry.parentPath, entry.name)
        out.set(relative(root, path), createHash('sha256').update(await readFile(path)).digest('hex'))
      }
    }
    return out
  }

  it('新版本用过之后 0.2.0 启动、写一条、维护一次、全局体检一次：主题索引、历史版本、新侧表一个文件不少、逐字节不变；换回新版本照常读', async () => {
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => NOW })
    const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => NOW })
    const dirs = [join(root, GLOBAL_DIR), join(root, workspaceDirName(WS))]
    const g = record({ name: '全局的一条' })
    const w = record({ name: '项目的一条', scope: 'workspace', workspacePath: WS })
    await table.create(g)
    await table.create(w)
    await table.history.write({ dir: dirs[0]!, loc: { scope: 'global' } }, versionOf(g))
    await table.history.write({ dir: dirs[1]!, loc: { scope: 'workspace', workspacePath: WS } }, versionOf(w))
    await table.maintain(dirs)
    await sidecar.dreams.put('global', { id: 'global', enabled: true, completed: { runId: 'run_1', startedAt: NOW - 2, endedAt: NOW - 1 } })
    await sidecar.dreamMarks.put('global', { id: 'global', runId: 'run_1', takenAt: NOW - 2, marks: { [g.id]: 'fp' } })
    await sidecar.activity.put('proc_1', { id: 'proc_1', at: NOW, workspaces: { [WS]: { isRunning: false, lastActiveAt: NOW } } })
    await sidecar.modelSelections.put('checkup', { id: 'checkup', provider: 'p', model: 'm' })
    // 记忆梦境的运行前快照：一份包加它的说明
    const store = new MemoryStore(table, quiet, sidecar.recallStats)
    const dreamSnapshots = new DreamSnapshots({
      dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store, decisions: new PendingDecisionsStore(sidecar.pending), atomicWrite,
      retentionMs: () => 14 * 86_400_000, isEnabled: () => true, now: () => NOW, log: quiet,
    })
    await store.writeSection(() => dreamSnapshots.begin({ kind: 'global' }, 'run_2', 'run_2'))
    await dreamSnapshots.take({ kind: 'global' }, 'run_2')
    const before = await newOnlyFiles()
    expect([...before.keys()].filter(p => p.includes(INDEX_DIR)).length).toBeGreaterThanOrEqual(2)
    expect([...before.keys()].filter(p => p.includes(HISTORY_DIR))).toHaveLength(2)
    expect([...before.keys()].filter(p => p.startsWith(STATE_DIR))).toHaveLength(6)
    expect([...before.keys()].filter(p => p.includes(DREAM_SNAPSHOTS_DIR)).map(p => basename(p)).sort()).toEqual(['run_2.json', 'run_2.tgz'])

    const old = await openRelease020Runtime({ root, now: () => NOW + 1 })
    const fromOld = record({ name: '降级后写的' })
    await old.table.create(fromOld)
    await old.table.maintain(dirs)
    expect((await old.checkupGlobal()).kind).toBe('single')
    // 体检确实做完了：完成记录是它刚写的
    const [checkup] = await readdir(join(root, STATE_DIR, 'checkups'))
    expect(JSON.parse(await readFile(join(root, STATE_DIR, 'checkups', checkup!), 'utf8'))).toMatchObject({ id: 'global', completed: { by: 'manual', startedAt: NOW + 1 } })
    expect(await newOnlyFiles()).toEqual(before)

    const back = new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => NOW + 2 })
    await back.maintain(dirs)
    const files = (await back.readIndex(dirs[0]!))!
    expect(readIndex(files).unsorted.sort()).toEqual([g.id, fromOld.id].sort())
    expect((await back.history.list({ dir: dirs[0]!, loc: { scope: 'global' } }, g.id)).versions.map(v => v.record.content)).toEqual([g.content])
    expect((await back.history.list({ dir: dirs[1]!, loc: { scope: 'workspace', workspacePath: WS } }, w.id)).versions).toHaveLength(1)
    expect((await back.locate(w.id, wsScope))?.record.name).toBe('项目的一条')
    expect(await new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).dreams.get('global')).toMatchObject({ enabled: true, completed: { runId: 'run_1' } })
  })

  it('0.2.0 写一条、维护两层、全局体检一次：快照目录里两个范围的运行前包和说明、还原记录、还原前包一个文件不少、逐字节不变', async () => {
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => NOW })
    const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => NOW })
    const dirs = [join(root, GLOBAL_DIR), join(root, workspaceDirName(WS))]
    await table.create(record({ name: '全局的一条' }))
    await table.create(record({ name: '项目的一条', scope: 'workspace', workspacePath: WS }))
    const store = new MemoryStore(table, quiet, sidecar.recallStats)
    const snapDir = join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR)
    const dreamSnapshots = new DreamSnapshots({
      dir: snapDir, store, decisions: new PendingDecisionsStore(sidecar.pending), atomicWrite,
      retentionMs: () => 14 * 86_400_000, isEnabled: () => true, now: () => NOW, log: quiet,
    })
    for (const [scope, runId] of [[global, 'run_1'], [wsScope, 'run_2']] as const) {
      await store.writeSection(() => dreamSnapshots.begin(scope, runId, runId))
      await dreamSnapshots.take(scope, runId)
    }
    // 项目范围做过一次还原：还原记录和还原前包
    const wsDir = join(snapDir, createHash('sha1').update(WS).digest('hex'))
    await store.packScope(wsScope, join(wsDir, RESTORE_PACK_FILE))
    const restoreRecord: RestoreRecord = {
      formatVersion: 1, scopeKey: WS, option: 'default', chains: ['run_2'], startedAt: NOW, state: 'completed', completedAt: NOW,
      items: [], dreamOps: [], indexUndo: [], recovered: [],
    }
    await atomicWrite(join(wsDir, RESTORE_FILE), JSON.stringify(restoreRecordSchema.parse(restoreRecord)))
    const snapshotFiles = async () => {
      const out = new Map<string, string>()
      for (const entry of await readdir(snapDir, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) out.set(relative(snapDir, join(entry.parentPath, entry.name)), createHash('sha256').update(await readFile(join(entry.parentPath, entry.name))).digest('hex'))
      }
      return out
    }
    const before = await snapshotFiles()
    expect([...before.keys()].map(p => basename(p)).sort()).toEqual([RESTORE_FILE, RESTORE_PACK_FILE, 'run_1.json', 'run_1.tgz', 'run_2.json', 'run_2.tgz'])

    const old = await openRelease020Runtime({ root, now: () => NOW + 1 })
    await old.table.create(record({ name: '降级后写的' }))
    await old.table.maintain(dirs)
    expect((await old.checkupGlobal()).kind).toBe('single')
    expect(await snapshotFiles()).toEqual(before)
  })
})
