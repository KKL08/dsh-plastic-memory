import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renameSync, symlinkSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable, type FileTableOptions } from '../../src/storage/file-table.ts'
import { encodeRecord, type DecodeOutcome } from '../../src/storage/frontmatter.ts'
import { ParseCache } from '../../src/storage/parse-cache.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { FileVersionHistory, MERGED_VERSION, STATE_CHANGE_VERSION, carryMergedHistory, layerOf, versionOfMerged, type HistoryVersion } from '../../src/storage/history.ts'
import { historyWithMerged } from '../../src/merged-history.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, HISTORY_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { MemoryStore, type MemoryLogger } from '../../src/store.ts'
import { PendingDecisionsStore, conflictFingerprint } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import { commitChange } from '../../src/commit-change.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { executePromote } from '../../src/tools/promote.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { executeUndo, restoreDeleted } from '../../src/tools/undo.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { createAgentsMdWriter } from '../../src/storage/agents-md.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { scopeAt } from '../../src/scope.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { candidate, record } from '../helpers/record.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { canDenyAccess, canRenameDirInUse } from '../helpers/platform.ts'

// 历史版本跟着记忆走：软删、恢复、取代不动；彻底删除、到期清扫、密钥硬删连目录一起删；提升、移到项目、撤销搬家随迁；
// 整份核对时，记忆已不在这一层的历史目录先按 id 到各处找，找到就迁过去，找不到才清。真实临时目录上的文件表和侧表。

const T0 = 1_700_000_000_000
const MINUTE = 60_000
const WS = '/tmp/pm-history-lifecycle'
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const GLOBAL = { kind: 'global' } as const

let root: string
/** 记忆根之外另建的临时目录（链接目标挪去的地方），用完一并删。 */
let outside: string[] = []
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-history-lifecycle-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
  for (const dir of outside) await rm(dir, { recursive: true, force: true })
  outside = []
})

/** log：给了就把文件表的日志交给它（要看清扫有没有记一笔时用）。stats：包一层召回统计表（要在读取中途插一步时用）。 */
function env(opts: { log?: MemoryLogger; wrapStats?: (stats: FileTableOptions['stats']) => FileTableOptions['stats']; parseCache?: FileTableOptions['parseCache'] } = {}) {
  const clock = { now: T0 }
  const now = () => clock.now
  const sidecar = new SidecarStore({ root, log: quiet, now, schemas: sidecarSchemas })
  const stats = opts.wrapStats?.(sidecar.recallStats) ?? sidecar.recallStats
  const table = new FileTable({ root, stats, log: opts.log ?? quiet, now, ...(opts.parseCache !== undefined ? { parseCache: opts.parseCache } : {}) })
  const store = new MemoryStore(table, quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  const ignores = new AdviceIgnoreStore(sidecar.adviceIgnores)
  return { clock, now, table, store, decisions, snapshots, ignores }
}
type Env = ReturnType<typeof env>

const globalDir = () => join(root, GLOBAL_DIR)
const wsDir = () => join(root, workspaceDirName(WS))
const historyDir = (dir: string, id: string) => join(dir, HISTORY_DIR, encodeURIComponent(id))
const exists = (path: string) => stat(path).then(() => true, () => false)
/** 这一层里这条记忆的历史版本，按改前正文列出。 */
const versionsIn = async (e: Env, dir: string, id: string) => (await e.store.history.list({ dir, loc: { scope: 'global' } }, id)).versions.map(v => v.record.content)

/** 建一条记忆，再做一次状态变化：它的历史里有一版（改前正文「第一版」）。 */
async function withVersion(e: Env, partial: Partial<MemoryRecord> = {}): Promise<MemoryRecord> {
  const made = record({ name: '部署方式', content: '第一版', createdAt: T0, updatedAt: T0, ...partial })
  await e.store.create(made)
  e.clock.now += MINUTE
  const target = (await e.store.get(made.id, scopeAt(made.workspacePath)))!
  // 新正文在前面加标记：整段改写才留档，接在旧正文后面的算追加、不另存
  const r = await commitChange({ target, kind: 'state-change', fields: { content: partial.content === undefined ? '第二版' : `（新）${partial.content}` }, by: 'main', sessionId: 's1', reason: '换了', at: e.clock.now }, e)
  if (r.kind !== 'written') throw new Error(JSON.stringify(r))
  return r.record
}

const inWs = { scope: 'workspace', workspacePath: WS } as const
/** 直接调搬移时给的临时文件判定：这些用例里没有临时文件，一律不删。 */
const noTmp = () => false

/** 模拟旧版本搬家只搬记忆文件：把已经跟过去的历史目录挪回原来那一层。 */
async function leaveBehind(fromDir: string, toDir: string, id: string) {
  await mkdir(join(toDir, HISTORY_DIR), { recursive: true })
  await rename(historyDir(fromDir, id), historyDir(toDir, id))
}

/** 把一条记忆从项目移到全局，再把历史目录挪回项目：记忆在全局，它以前那一层还留着历史。 */
async function movedToGlobalLeavingHistory(e: Env, m: MemoryRecord): Promise<MemoryRecord> {
  const moved = await e.store.update(m, ({ workspacePath: _w, ...cur }) => ({ ...cur, scope: 'global' }), scopeAt(WS))
  await leaveBehind(globalDir(), wsDir(), m.id)
  return moved
}

/** 让一个历史目录删不掉：里面放一个不可读的子目录。返回恢复权限的函数。 */
async function unremovable(dir: string): Promise<() => Promise<void>> {
  const locked = join(dir, 'locked')
  await mkdir(locked, { recursive: true })
  await writeFile(join(locked, 'x'), '')
  await chmod(locked, 0)
  return () => chmod(locked, 0o700)
}

describe('留在原处的几种', () => {
  it('软删进最近删除、再从最近删除恢复：历史目录都留在原处不动', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    expect(await e.store.softDelete(m, { now: e.now() })).toBe(true)
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
    expect(await e.store.restoreArchived(m, { now: e.now() })).toBe(true)
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it('被别的记忆取代：历史目录跟着被取代的那条留在原处', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await e.store.update(m, r => ({ ...r, status: 'superseded' }))
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })
})

describe('物理删除连目录一起删', () => {
  it('最近删除里的彻底删除：这条记忆的整个历史目录删掉，别的记忆的历史不动', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const other = await withVersion(e, { ...inWs, name: '别的', content: '旁边那条' })
    await e.store.softDelete(m, { now: e.now() })
    expect(await e.store.hardDelete(m, { at: scopeAt(WS) })).toBe(true)
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
    expect(await versionsIn(e, wsDir(), other.id)).toEqual(['旁边那条'])
  })

  it('最近删除过了保留期被清扫：历史目录一起删', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await e.store.softDelete(m, { now: e.now() })
    e.clock.now += RETENTION_MS + MINUTE
    await e.store.maintain(scopeAt(WS))
    expect(await e.store.get(m.id, scopeAt(WS))).toBeUndefined()
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
  })

  it('还没到期的最近删除，清扫时历史目录留着', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await e.store.softDelete(m, { now: e.now() })
    e.clock.now += RETENTION_MS - MINUTE
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it('含密钥的记忆被遗忘：先把快照里的明文换成脱敏副本，再删它在各层的历史目录（含以前住过的那层），最后删记忆文件', async () => {
    const e = env()
    const m = await withVersion(e, { ...inWs, content: `连接串 ${FAKE_SECRET.sk}` })
    expect((await versionsIn(e, wsDir(), m.id))[0]).toContain(FAKE_SECRET.sk)
    // 旧版本把它搬到全局时历史留在了项目；到了全局又改过一次，全局那层也有一版
    const moved = await movedToGlobalLeavingHistory(e, m)
    e.clock.now += MINUTE
    const r2 = await commitChange({ target: (await e.store.get(m.id, GLOBAL))!, kind: 'state-change', fields: { content: `连接串 ${FAKE_SECRET.sk}（第三版）` }, by: 'main', sessionId: 's1', reason: '又换了', at: e.clock.now }, e)
    expect(r2.kind).toBe('written')
    expect((await versionsIn(e, globalDir(), m.id))[0]).toContain(FAKE_SECRET.sk)
    expect(moved.scope).toBe('global')
    const filePath = (await e.store.locate(m.id, GLOBAL))!.filePath
    const order: string[] = []
    const redact = e.snapshots.redact.bind(e.snapshots)
    vi.spyOn(e.snapshots, 'redact').mockImplementation(async (ids, isCopy) => {
      const skipped = await redact(ids, isCopy)
      order.push('快照脱敏')
      return skipped
    })
    const removeAll = e.table.history.removeAll.bind(e.table.history)
    vi.spyOn(e.table.history, 'removeAll').mockImplementation(async (dir, id) => {
      order.push(`删历史时记忆文件${(await exists(filePath)) ? '还在' : '已删'}`)
      await removeAll(dir, id)
    })
    const r = await executeForget({ ids: [m.id], reason: '含密钥' }, { workspacePath: WS }, e)
    expect(r.hardDeleted).toEqual([m.id])
    // 全局和以前住过的项目各删一次，都在记忆文件删掉之前
    expect(order.slice(0, 3)).toEqual(['快照脱敏', '删历史时记忆文件还在', '删历史时记忆文件还在'])
    for (const dir of [globalDir(), wsDir()]) expect(await readdir(join(dir, HISTORY_DIR)), dir).toEqual([])
    expect(await exists(filePath)).toBe(false)
    expect(JSON.stringify(await e.snapshots.list())).not.toContain(FAKE_SECRET.sk)
  })

  it('以前住过的那层里有同 id 的另一条记忆：那层的历史是那一条的，不动', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const moved = await movedToGlobalLeavingHistory(e, m)
    await e.store.create(record({ id: m.id, name: '项目里同 id 的另一条', ...inWs }))
    await e.store.softDelete(moved, { at: GLOBAL, now: e.now() })
    expect(await e.store.hardDelete(moved, { at: GLOBAL })).toBe(true)
    expect(await e.store.get(m.id, GLOBAL)).toBeUndefined()
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it.skipIf(!canDenyAccess)('有历史目录删不掉：彻底删除报错，记忆文件还在', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const moved = await movedToGlobalLeavingHistory(e, m)
    await e.store.softDelete(moved, { at: GLOBAL, now: e.now() })
    const filePath = (await e.store.locate(m.id, GLOBAL))!.filePath
    const restore = await unremovable(historyDir(wsDir(), m.id))
    try {
      await expect(e.store.hardDelete(moved, { at: GLOBAL })).rejects.toThrow()
      expect(await exists(filePath)).toBe(true)
    } finally {
      await restore()
    }
  })

  it.skipIf(!canDenyAccess)('记忆根目录列不出来、分不出它以前住过哪些层：彻底删除报错，记忆文件还在', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const moved = await movedToGlobalLeavingHistory(e, m)
    await e.store.softDelete(moved, { at: GLOBAL, now: e.now() })
    const filePath = (await e.store.locate(m.id, GLOBAL))!.filePath
    await chmod(root, 0o100)
    try {
      await expect(e.store.hardDelete(moved, { at: GLOBAL })).rejects.toThrow()
    } finally {
      await chmod(root, 0o700)
    }
    expect(await exists(filePath)).toBe(true)
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it('到期清扫也清它以前住过的那层留下的历史', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const moved = await movedToGlobalLeavingHistory(e, m)
    await e.store.softDelete(moved, { at: GLOBAL, now: e.now() })
    e.clock.now += RETENTION_MS + MINUTE
    await e.store.maintain(GLOBAL)
    expect(await e.store.get(m.id, GLOBAL)).toBeUndefined()
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
  })

  it.skipIf(!canDenyAccess)('到期清扫时以前住过的那层历史删不掉：不报错，这条记忆这次先不清；能删了再维护一次，记忆和历史一起清掉', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const moved = await movedToGlobalLeavingHistory(e, m)
    await e.store.softDelete(moved, { at: GLOBAL, now: e.now() })
    const filePath = (await e.store.locate(m.id, GLOBAL))!.filePath
    e.clock.now += RETENTION_MS + MINUTE
    await chmod(historyDir(wsDir(), m.id), 0o500)
    try {
      await e.store.maintain(GLOBAL)
    } finally {
      await chmod(historyDir(wsDir(), m.id), 0o700)
    }
    expect(await exists(filePath)).toBe(true)
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
    await e.store.maintain(GLOBAL)
    expect(await exists(filePath)).toBe(false)
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
  })

  describe('同一层里在用的那份读不出时，到期的同 id 副本被清扫：历史不当成没人要的删掉', () => {
    /** 全局有一条在用、带历史的记忆，最近删除里还有一份同 id、早已过了保留期的副本。 */
    async function liveWithExpiredDuplicate(e: Env, extra: Partial<MemoryRecord> = {}) {
      const m = await withVersion(e)
      await mkdir(join(globalDir(), ARCHIVE_DIR), { recursive: true })
      await writeFile(join(globalDir(), ARCHIVE_DIR, '早已删掉的副本.md'), encodeRecord({ ...m, status: 'deleted', deletedAt: e.now() - RETENTION_MS - MINUTE, ...extra }, {}))
      return { m, filePath: (await e.store.locate(m.id, GLOBAL))!.filePath }
    }

    it('在用的那份读不了（没有读权限）', async () => {
      const e = env()
      const { m, filePath } = await liveWithExpiredDuplicate(e)
      await chmod(filePath, 0)
      try {
        await e.table.maintain([globalDir()])
      } finally {
        await chmod(filePath, 0o600)
      }
      expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版'])
    })

    it('在用的那份解析不了（frontmatter 写坏了）', async () => {
      const e = env()
      const { m, filePath } = await liveWithExpiredDuplicate(e)
      await writeFile(filePath, `---\nid: ${m.id}\nname: [坏掉\n---\n第二版\n`)
      await e.table.maintain([globalDir()])
      expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版'])
    })

    it.each(['merge', 'version'] as const)('到期的那份副本还并进了另一条（%s）：历史不搬过去，也不放并成的那一版', async as => {
      const e = env()
      const keeper = await withVersion(e, { name: '留下的' })
      const into = { id: keeper.id, scopeKey: 'global', as, ...(as === 'version' ? { endedAt: e.now() } : {}) }
      const { m, filePath } = await liveWithExpiredDuplicate(e, { mergedInto: into })
      await writeFile(filePath, `---\nid: ${m.id}\nname: [坏掉\n---\n第二版\n`)
      await e.table.maintain([globalDir()])
      expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版'])
      expect((await e.store.history.list({ dir: globalDir(), loc: { scope: 'global' } }, keeper.id)).versions.filter(v => v.mergedFrom !== undefined)).toEqual([])
    })
  })
})

describe('记忆 id 的边界', () => {
  it('id 为空的记录到期清扫：这一层别的记忆的历史不动', async () => {
    const e = env()
    const other = await withVersion(e, inWs)
    await e.table.create(record({ id: '', name: '空 id', ...inWs, status: 'deleted', deletedAt: T0 - RETENTION_MS }))
    e.clock.now += MINUTE
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, wsDir(), other.id)).toEqual(['第一版'])
  })

  it('历史版本不收 id 为空的记忆：读写和删除、搬移都拒绝', async () => {
    const history = new FileVersionHistory()
    const dir = join(root, 'a')
    await expect(history.removeAll(dir, '')).rejects.toThrow()
    await expect(history.move(dir, join(root, 'b'), '', noTmp)).rejects.toThrow()
    await expect(new InMemoryTable('/in-memory', () => T0).history.removeAll(dir, '')).rejects.toThrow()
  })

  it('id 里带换行的记忆搬走了：按解析出的 id 找到它，历史迁过去，不清掉', async () => {
    const e = env()
    const id = 'mem_多行\n第二行'
    // 记忆已在全局，历史还留在它以前住的项目里
    await e.store.create(record({ name: '项目里的另一条', ...inWs }))
    await e.store.create(record({ id, name: '多行 id', content: '第一版' }))
    const version: HistoryVersion = { versionId: '20261124T000000000Z', record: record({ id, content: '第一版' }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [] }
    await e.store.history.write({ dir: globalDir(), loc: { scope: 'global' } }, version)
    await leaveBehind(globalDir(), wsDir(), id)
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, globalDir(), id)).toEqual(['第一版'])
  })
})

describe('换作用域时历史目录随迁', () => {
  const promoteDeps = (e: Env) => ({ store: e.store, snapshots: e.snapshots, now: e.now, agentsMd: createAgentsMdWriter(join(root, 'AGENTS.md')) })

  it('提升到全局：历史版本搬到全局目录下，项目目录下不再有', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const r = await executePromote({ confirmedIds: [m.id], target: 'global' }, { workspacePath: WS }, promoteDeps(e))
    expect(r.promoted).toEqual([{ id: m.id, target: 'global' }])
    expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版'])
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
  })

  it('全局记忆移到项目，再撤销这次搬家：历史版本先跟到项目，再跟回全局', async () => {
    const e = env()
    const m = await withVersion(e)
    const written = await e.store.update(m, cur => ({ ...cur, scope: 'workspace', workspacePath: WS }), GLOBAL)
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
    expect(await exists(historyDir(globalDir(), m.id))).toBe(false)
    const snapshot = await e.snapshots.capture({ operation: 'pre-update', description: '移到项目前', records: [m] }, e.now())
    const entry = await e.decisions.addMove(written, { summary: m.summary, workspace: WS }, snapshot.id, e.now())
    const undone = await executeUndo({ decisionId: entry.id }, { workspacePath: WS }, e)
    expect(undone.kind, JSON.stringify(undone)).not.toBe('error')
    expect((await e.store.get(m.id, GLOBAL))?.scope).toBe('global')
    expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版'])
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
  })

  it('撤销提升（按改前快照搬回项目）：历史版本跟回项目', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const r = await executePromote({ confirmedIds: [m.id], target: 'global' }, { workspacePath: WS }, promoteDeps(e))
    const snapshot = (await e.snapshots.get(r.snapshotId!))!
    const restored = await e.snapshots.restore(snapshot, [m.id], e.store, { target: 'hint', overwrite: true, now: e.now })
    expect(restored.restored).toEqual([m.id])
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
    expect(await exists(historyDir(globalDir(), m.id))).toBe(false)
  })
})

describe('整份核对：记忆已不在这一层的历史目录', () => {
  it('记忆已搬到别的作用域：目录迁过去，不清掉', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await e.store.update(m, ({ workspacePath: _w, ...cur }) => ({ ...cur, scope: 'global' }), scopeAt(WS))
    await leaveBehind(globalDir(), wsDir(), m.id)
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版'])
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
  })

  it('记忆在别的作用域的最近删除里：也算找到，迁过去', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const moved = await e.store.update(m, ({ workspacePath: _w, ...cur }) => ({ ...cur, scope: 'global' }), scopeAt(WS))
    await e.store.softDelete(moved, { at: GLOBAL, now: e.now() })
    await leaveBehind(globalDir(), wsDir(), m.id)
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版'])
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
  })

  it('哪个作用域都找不到这条记忆：清掉', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await rm((await e.store.locate(m.id, scopeAt(WS)))!.filePath)
    await e.store.maintain(scopeAt(WS))
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
  })

  it('这一层有解析不了的记忆文件时不清：坏掉的可能就是这条记忆', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const { filePath } = (await e.store.locate(m.id, scopeAt(WS)))!
    await writeFile(filePath, `---\nid: ${m.id}\nname: [坏掉\n---\n正文\n`)
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it('最近删除读不了：不清，删掉的那份可能就是这条记忆', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await e.store.softDelete(m, { now: e.now() })
    const archive = join(wsDir(), ARCHIVE_DIR)
    await chmod(archive, 0)
    try {
      await e.store.maintain(scopeAt(WS))
    } finally {
      await chmod(archive, 0o700)
    }
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it.skipIf(!canDenyAccess)('全局目录读不了：不清，记忆可能搬到了那里', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await movedToGlobalLeavingHistory(e, m)
    await chmod(globalDir(), 0)
    try {
      await e.store.maintain(scopeAt(WS))
    } finally {
      await chmod(globalDir(), 0o700)
    }
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it('记忆搬去的那层里它的文件解析不了：不清也不搬', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await movedToGlobalLeavingHistory(e, m)
    await writeFile((await e.store.locate(m.id, GLOBAL))!.filePath, `---\nid: ${m.id}\nname: [坏掉\n---\n正文\n`)
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it('这一层的记忆文件坏了、全局恰好有同 id 的另一条：历史不搬给全局那条', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    const { filePath } = (await e.store.locate(m.id, scopeAt(WS)))!
    await writeFile(filePath, `---\nid: ${m.id}\nname: [坏掉\n---\n正文\n`)
    await e.store.create(record({ id: m.id, name: '全局同 id 的另一条' }))
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
    expect(await versionsIn(e, globalDir(), m.id)).toEqual([])
  })

  it('写锁不跨进程互斥时不动：另一个进程可能正把这条记忆搬进搬出', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await rm((await e.store.locate(m.id, scopeAt(WS)))!.filePath)
    const lock = createRootLock({ root, log: quiet, loadSqlite: () => undefined })
    const table = new FileTable({ root, stats: new SidecarStore({ root, log: quiet, now: e.now, schemas: sidecarSchemas }).recallStats, log: quiet, now: e.now, lock })
    await table.maintain([wsDir()])
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it.skipIf(!canDenyAccess)('一个历史目录处理出错不挡别的：维护照常走完，别的孤儿照常清掉', async () => {
    const e = env()
    const stuck = await withVersion(e, inWs)
    const gone = await withVersion(e, { ...inWs, name: '另一条' })
    for (const m of [stuck, gone]) await rm((await e.store.locate(m.id, scopeAt(WS)))!.filePath)
    const restore = await unremovable(historyDir(wsDir(), stuck.id))
    try {
      await e.store.maintain(scopeAt(WS))
    } finally {
      await restore()
    }
    expect(await exists(historyDir(wsDir(), gone.id))).toBe(false)
  })

  it('拿不准的孤儿在这个进程里只查一次：之后的维护不再为它扫各个作用域', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await movedToGlobalLeavingHistory(e, m)
    await writeFile((await e.store.locate(m.id, GLOBAL))!.filePath, `---\nid: ${m.id}\nname: [坏掉\n---\n正文\n`)
    await e.table.maintain([wsDir()])
    const listings = vi.spyOn(e.table, 'listWorkspaceDirs')
    await e.table.maintain([wsDir()])
    expect(listings).not.toHaveBeenCalled()
    expect(await versionsIn(e, wsDir(), m.id)).toEqual(['第一版'])
  })

  it('目标层已有这条记忆的历史：并进去，同名不同内容的换一个版本 id，两版都留着', async () => {
    const e = env()
    const m = await withVersion(e, inWs)
    await e.store.update(m, ({ workspacePath: _w, ...cur }) => ({ ...cur, scope: 'global' }), scopeAt(WS))
    // 旧版本在项目这层另留了一个同名、内容不同的版本，记忆随后被搬走
    const [moved] = (await e.store.history.list({ dir: globalDir(), loc: { scope: 'global' } }, m.id)).versions
    await e.store.history.write({ dir: wsDir(), loc: inWs }, { ...moved!, record: { ...moved!.record, content: '另一台机器上的第一版' } })
    await e.store.maintain(scopeAt(WS))
    expect(await versionsIn(e, globalDir(), m.id)).toEqual(['第一版', '另一台机器上的第一版'])
    expect(await exists(historyDir(wsDir(), m.id))).toBe(false)
  })
})

describe('历史目录的搬移', () => {
  it('能重复执行：源头已经没有就什么都不做；同名同内容去掉源头，同名不同内容换版本 id', async () => {
    const history = new FileVersionHistory()
    const a = { dir: join(root, 'a'), loc: { scope: 'global' } as const }
    const b = { dir: join(root, 'b'), loc: { scope: 'global' } as const }
    const base = record({ id: 'mem_x', content: '一' })
    const version = (content: string): HistoryVersion => ({ versionId: '20261124T000000000Z', record: { ...base, content }, extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [] })
    await history.write(a, version('一'))
    await history.write(b, version('一'))
    await history.move(a.dir, b.dir, 'mem_x', noTmp)
    expect((await history.list(b, 'mem_x')).versions.map(v => v.record.content)).toEqual(['一'])
    await history.write(a, version('二'))
    await history.move(a.dir, b.dir, 'mem_x', noTmp)
    await history.move(a.dir, b.dir, 'mem_x', noTmp)
    expect((await history.list(b, 'mem_x')).versions.map(v => [v.versionId, v.record.content])).toEqual([['20261124T000000000Z', '一'], ['20261124T000000000Z-02', '二']])
    expect(await exists(historyDir(a.dir, 'mem_x'))).toBe(false)
    expect(await history.memoryIds(b.dir)).toEqual(['mem_x'])
    expect(await history.memoryIds(a.dir)).toEqual([])
  })

  it('id 整段是点的记忆：按编码后的目录名找回 id', async () => {
    const history = new FileVersionHistory()
    const layer = { dir: join(root, 'a'), loc: { scope: 'global' } as const }
    await history.write(layer, { versionId: '20261124T000000000Z', record: record({ id: '..' }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [] })
    expect(await readdir(join(layer.dir, HISTORY_DIR))).toEqual(['%2E%2E'])
    expect(await history.memoryIds(layer.dir)).toEqual(['..'])
  })
})

describe('内存表（测试用的参考实现）', () => {
  it('同样跟着记忆走：换作用域随迁、到期清扫和彻底删除连目录删、记忆不在这一层的迁到它所在的那一层', async () => {
    const clock = { now: T0 }
    const table = new InMemoryTable('/in-memory', () => clock.now)
    const g = table.globalDir
    const ws = join('/in-memory', workspaceDirName(WS))
    const version = (r: MemoryRecord): HistoryVersion => ({ versionId: '20261124T000000000Z', record: r, extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [] })
    const listed = async (dir: string, id: string) => (await table.history.list({ dir, loc: { scope: 'global' } }, id)).versions.length
    const a = record({ id: 'mem_a' })
    const b = record({ id: 'mem_b' })
    const c = record({ id: 'mem_c' })
    for (const r of [a, b, c]) {
      await table.create(r)
      await table.history.write({ dir: g, loc: { scope: 'global' } }, version(r))
    }
    await table.update(a.id, GLOBAL, r => ({ ...r, scope: 'workspace', workspacePath: WS }))
    expect([await listed(g, a.id), await listed(ws, a.id)]).toEqual([0, 1])
    expect(await table.delete(b.id, GLOBAL)).toBe(true)
    expect(await listed(g, b.id)).toBe(0)
    await table.update(c.id, GLOBAL, r => ({ ...r, status: 'deleted', deletedAt: clock.now }))
    await table.history.write({ dir: ws, loc: { scope: 'global' } }, version(record({ id: 'mem_gone' })))
    await table.history.move(ws, g, a.id)
    clock.now += RETENTION_MS + MINUTE
    await table.maintain([g, ws])
    expect([await listed(g, c.id), await listed(ws, 'mem_gone'), await listed(g, a.id), await listed(ws, a.id)]).toEqual([0, 0, 0, 1])
  })
})

describe('合并、并成版本：被并方物理删除时只留并成的那一版', () => {
  /** 一条疑似（非高危）密钥。 */
  const SUSPECTED = 'api_key = TESTONLYqwertyuiop1234'
  /** 被并方软删并记下去向（合并、并成版本的那次删除写下的样子）。 */
  async function mergedAway(e: Env, from: MemoryRecord, into: Pick<MemoryRecord, 'id' | 'workspacePath'>, as: 'merge' | 'version' = 'merge') {
    const mergedInto = { id: into.id, scopeKey: into.workspacePath ?? 'global', as, ...(as === 'version' ? { endedAt: e.now() } : {}) }
    expect(await e.store.softDeleteUnlessSecret(from, { at: scopeAt(from.workspacePath), now: e.now(), mergedInto, isSecret: () => false })).toBe('deleted')
  }
  const merged = async (e: Env, dir: string, id: string) => (await e.store.history.list({ dir, loc: { scope: 'global' } }, id)).versions.map(v => [v.record.content, v.mergedFrom ?? null, v.kind])
  /** 这一层里这条记忆名下并进来的版本：来源 id 和正文。 */
  const mergedIn = async (dir: string, id: string) => (await new FileVersionHistory().list({ dir, loc: { scope: 'global' } }, id)).versions.filter(v => v.mergedFrom !== undefined).map(v => [v.mergedFrom, v.record.content])
  const versionFiles = async (dir: string, id: string) => (await readdir(historyDir(dir, id)).catch(() => [] as string[])).sort()
  const expire = (e: Env) => { e.clock.now += RETENTION_MS + MINUTE }
  /** 换一个会话再做一次状态变化：不并进上一版，历史里多一版。 */
  async function changeAgain(e: Env, m: MemoryRecord, content: string): Promise<MemoryRecord> {
    e.clock.now += MINUTE
    const r = await commitChange({ target: (await e.store.get(m.id, scopeAt(m.workspacePath)))!, kind: 'state-change', fields: { content }, by: 'main', sessionId: 's2', reason: '又换了', at: e.clock.now }, e)
    if (r.kind !== 'written') throw new Error(JSON.stringify(r))
    return r.record
  }
  /** 记忆根之外的一个临时目录。 */
  async function outsideDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'pm-history-lifecycle-out-'))
    outside.push(dir)
    return dir
  }

  it('合并：软删期间历史留在原处；到期清扫时随被并方删，保留方名下只有自己的版本', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { ...inWs, name: '并进去的', content: '乙一' })
    await mergedAway(e, gone, keeper)
    expect(await versionsIn(e, wsDir(), gone.id)).toEqual(['乙一'])
    expire(e)
    await e.store.maintain(scopeAt(WS))
    expect(await e.store.get(gone.id, scopeAt(WS))).toBeUndefined()
    expect(await exists(historyDir(wsDir(), gone.id))).toBe(false)
    expect(await merged(e, globalDir(), keeper.id)).toEqual([['甲一', null, STATE_CHANGE_VERSION]])
  })

  it('并成版本、最近删除里的彻底删除：保留方名下只多出被替代方那一版，被替代方自己的历史随它删', async () => {
    const e = env()
    const current = await withVersion(e, { name: '当前页', content: '甲一' })
    const old = await withVersion(e, { name: '旧状态', content: '乙一' })
    await mergedAway(e, old, current, 'version')
    expect(await e.store.hardDelete(old, { at: GLOBAL, isHistoryCarried: true })).toBe(true)
    expect(await merged(e, globalDir(), current.id)).toEqual([['甲一', null, STATE_CHANGE_VERSION], ['（新）乙一', old.id, MERGED_VERSION]])
    expect(await exists(historyDir(globalDir(), old.id))).toBe(false)
  })

  it('密钥硬删不搬：历史照旧全删', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { name: '并进去的', content: '乙一' })
    // 只有并成版本的删除才会把历史搬给留下的那条，合并本来就不搬
    await mergedAway(e, gone, keeper, 'version')
    expect(await e.store.hardDelete(gone, { at: GLOBAL })).toBe(true)
    expect(await merged(e, globalDir(), keeper.id)).toEqual([['甲一', null, STATE_CHANGE_VERSION]])
    expect(await exists(historyDir(globalDir(), gone.id))).toBe(false)
  })

  it('并成版本后保留方被提升到全局：清扫前全局那份的历史列出那一版，清扫后它在全局那份名下', async () => {
    const e = env()
    const keeper = await withVersion(e, { ...inWs, name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { ...inWs, name: '被替代的', content: '乙一' })
    await mergedAway(e, gone, keeper, 'version')
    await e.store.update(keeper, ({ workspacePath: _w, ...cur }) => ({ ...cur, scope: 'global' }), scopeAt(WS))
    const listed = async () => (await historyWithMerged(e.store, (await e.store.locate(keeper.id, GLOBAL))!)).versions.map(v => [v.versionId, v.record.content, v.mergedFrom ?? null])
    const before = await listed()
    expect(before.map(([, content, from]) => [content, from])).toEqual([['甲一', null], ['（新）乙一', gone.id]])
    expire(e)
    await e.store.maintain(scopeAt(WS))
    expect(await e.store.get(gone.id, scopeAt(WS))).toBeUndefined()
    expect(await listed()).toEqual(before)
    expect(await merged(e, globalDir(), keeper.id)).toEqual([['甲一', null, STATE_CHANGE_VERSION], ['（新）乙一', gone.id, MERGED_VERSION]])
  })

  it.each(['merge', 'version'] as const)('保留方先被彻底删除（%s）：被并方到期时历史随它删，保留方的历史目录也不在', async as => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { name: '并进去的', content: '乙一' })
    await mergedAway(e, gone, keeper, as)
    await e.store.hardDelete(keeper, { at: GLOBAL })
    expire(e)
    await e.store.maintain(GLOBAL)
    expect(await e.store.get(gone.id, GLOBAL)).toBeUndefined()
    expect(await exists(historyDir(globalDir(), gone.id))).toBe(false)
    expect(await exists(historyDir(globalDir(), keeper.id))).toBe(false)
  })

  it('保留方被遗忘、被替代方先到期：那一版放进最近删除里的保留方名下；保留方随后到期，连同那一版一起删', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { ...inWs, name: '被替代的', content: '乙一' })
    await mergedAway(e, gone, keeper, 'version')
    const goneAt = e.now()
    e.clock.now += 2 * MINUTE
    expect(await e.store.softDelete(keeper, { at: GLOBAL, now: e.now() })).toBe(true)
    e.clock.now = goneAt + RETENTION_MS + MINUTE
    await e.table.maintain([wsDir()])
    expect(await e.store.get(gone.id, scopeAt(WS))).toBeUndefined()
    expect(await merged(e, globalDir(), keeper.id)).toEqual([['甲一', null, STATE_CHANGE_VERSION], ['（新）乙一', gone.id, MERGED_VERSION]])
    e.clock.now += 2 * MINUTE
    await e.table.maintain([globalDir()])
    expect(await e.store.get(keeper.id, GLOBAL)).toBeUndefined()
    expect(await exists(historyDir(globalDir(), keeper.id))).toBe(false)
  })

  it('保留方在最近删除里、它那一层的 .archive 是断链：被替代方到期不清、保留方名下没有那一版；修好后清掉、那一版放进保留方名下', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { ...inWs, name: '被替代的', content: '乙一' })
    await mergedAway(e, gone, keeper, 'version')
    const goneAt = e.now()
    e.clock.now += 2 * MINUTE
    expect(await e.store.softDelete(keeper, { at: GLOBAL, now: e.now() })).toBe(true)
    const archive = join(globalDir(), ARCHIVE_DIR)
    const parked = join(await outsideDir(), ARCHIVE_DIR)
    await rename(archive, parked)
    await symlink(parked, archive)
    await rename(parked, `${parked}.away`)
    e.clock.now = goneAt + RETENTION_MS + MINUTE
    await e.table.maintain([wsDir()])
    expect((await e.store.get(gone.id, scopeAt(WS)))?.status).toBe('deleted')
    expect(await merged(e, globalDir(), keeper.id)).toEqual([['甲一', null, STATE_CHANGE_VERSION]])
    await rename(`${parked}.away`, parked)
    await e.table.maintain([wsDir()])
    expect(await e.store.get(gone.id, scopeAt(WS))).toBeUndefined()
    expect(await merged(e, globalDir(), keeper.id)).toEqual([['甲一', null, STATE_CHANGE_VERSION], ['（新）乙一', gone.id, MERGED_VERSION]])
  })

  it('保留方被取代：那一版放进它名下，之后多次维护都还在', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { ...inWs, name: '被替代的', content: '乙一' })
    await mergedAway(e, gone, keeper, 'version')
    await e.store.update(keeper, r => ({ ...r, status: 'superseded' }))
    expire(e)
    await e.table.maintain([wsDir()])
    const expected = [['甲一', null, STATE_CHANGE_VERSION], ['（新）乙一', gone.id, MERGED_VERSION]]
    expect(await merged(e, globalDir(), keeper.id)).toEqual(expected)
    for (let i = 0; i < 2; i++) {
      expire(e)
      await e.table.maintain([globalDir(), wsDir()])
    }
    expect(await merged(e, globalDir(), keeper.id)).toEqual(expected)
  })

  it('从最近删除恢复：去向去掉', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { name: '并进去的', content: '乙一' })
    await mergedAway(e, gone, keeper)
    expect((await e.store.get(gone.id, GLOBAL))!.mergedInto).toMatchObject({ id: keeper.id })
    expect(await e.store.restoreArchived(gone, { at: GLOBAL, now: e.now() })).toBe(true)
    expect((await e.store.get(gone.id, GLOBAL))!.mergedInto).toBeUndefined()
  })

  it('保留方的文件读不出、并成版本的被替代方彻底删除：报失败，被替代方和它的历史都留着', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { name: '并进去的', content: '乙一' })
    await mergedAway(e, gone, keeper, 'version')
    await writeFile((await e.store.locate(keeper.id, GLOBAL))!.filePath, '写坏了的文件')
    await expect(e.store.hardDelete(gone, { at: GLOBAL, isHistoryCarried: true })).rejects.toThrow()
    expect(await versionsIn(e, globalDir(), gone.id)).toEqual(['乙一'])
    expect((await e.store.get(gone.id, GLOBAL))!.status).toBe('deleted')
  })

  it('合并的被并方到期、保留方的文件读不出：照常清扫，保留方的坏文件和它的历史原样', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { ...inWs, name: '并进去的', content: '乙一' })
    await mergedAway(e, gone, keeper)
    const keeperPath = (await e.store.locate(keeper.id, GLOBAL))!.filePath
    await writeFile(keeperPath, '写坏了的文件')
    const keeperFiles = await versionFiles(globalDir(), keeper.id)
    expire(e)
    await e.table.maintain([wsDir()])
    expect(await e.store.get(gone.id, scopeAt(WS))).toBeUndefined()
    expect(await exists(historyDir(wsDir(), gone.id))).toBe(false)
    expect(await readFile(keeperPath, 'utf8')).toBe('写坏了的文件')
    expect(await versionFiles(globalDir(), keeper.id)).toEqual(keeperFiles)
  })

  it('并成版本的保留方文件读不出：被替代方这次不清；修好后下一轮清掉，那一版放进保留方名下', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { ...inWs, name: '被替代的', content: '乙一' })
    await mergedAway(e, gone, keeper, 'version')
    const keeperPath = (await e.store.locate(keeper.id, GLOBAL))!.filePath
    const raw = await readFile(keeperPath, 'utf8')
    await writeFile(keeperPath, '写坏了的文件')
    expire(e)
    await e.table.maintain([wsDir()])
    expect((await e.store.get(gone.id, scopeAt(WS)))!.status).toBe('deleted')
    expect(await versionsIn(e, wsDir(), gone.id)).toEqual(['乙一'])
    expect(await mergedIn(globalDir(), keeper.id)).toEqual([])
    await writeFile(keeperPath, raw)
    await e.table.maintain([wsDir()])
    expect(await e.store.get(gone.id, scopeAt(WS))).toBeUndefined()
    expect(await merged(e, globalDir(), keeper.id)).toEqual([['甲一', null, STATE_CHANGE_VERSION], ['（新）乙一', gone.id, MERGED_VERSION]])
  })

  it('并成版本、到期清扫：保留方的历史目录恰好多出一个 merged 版本文件，被替代方的文件和历史都不在', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await changeAgain(e, await withVersion(e, { name: '被替代的', content: '乙一' }), '乙三')
    expect(await versionsIn(e, globalDir(), gone.id)).toEqual(['乙一', '（新）乙一'])
    await mergedAway(e, gone, keeper, 'version')
    const before = await versionFiles(globalDir(), keeper.id)
    expire(e)
    await e.table.maintain([globalDir()])
    const after = await versionFiles(globalDir(), keeper.id)
    expect(after).toHaveLength(before.length + 1)
    const added = (await e.store.history.list({ dir: globalDir(), loc: { scope: 'global' } }, keeper.id)).versions.filter(v => !before.includes(`${v.versionId}.md`))
    expect(added.map(v => [v.kind, v.mergedFrom, v.record.content])).toEqual([[MERGED_VERSION, gone.id, '乙三']])
    expect(await e.store.get(gone.id, GLOBAL)).toBeUndefined()
    expect(await exists(historyDir(globalDir(), gone.id))).toBe(false)
  })

  it('合并链 Z→B→A 同一轮到期：不论谁先清扫，A 名下都只多出 B 那一版，没有 Z 那一版', async () => {
    const e = env()
    // 两条链，文件名让一条先清 Z、另一条先清 B（同一层按文件名的先后逐条清扫）
    const chains = [{ z: 'a1-丙', b: 'z1-乙', a: '甲之一' }, { z: 'z2-丙', b: 'a2-乙', a: '甲之二' }]
    const made = []
    for (const names of chains) {
      const a = await withVersion(e, { name: names.a, content: '甲一' })
      const b = record({ name: names.b, content: '乙', createdAt: T0, updatedAt: T0 })
      const z = record({ name: names.z, content: '丙', createdAt: T0, updatedAt: T0 })
      await e.store.create(b)
      await e.store.create(z)
      made.push({ a, b, z })
    }
    e.clock.now += MINUTE
    for (const { b, z } of made) await mergedAway(e, z, b, 'version')
    e.clock.now += MINUTE
    for (const { a, b } of made) await mergedAway(e, b, a, 'version')
    expire(e)
    await e.table.maintain([globalDir()])
    const results = []
    for (const { a, b, z } of made) {
      expect(await e.store.get(b.id, GLOBAL)).toBeUndefined()
      expect(await e.store.get(z.id, GLOBAL)).toBeUndefined()
      const versions = (await e.store.history.list({ dir: globalDir(), loc: { scope: 'global' } }, a.id)).versions
      results.push(versions.map(v => [v.record.content, v.mergedFrom === undefined ? null : v.mergedFrom === b.id ? 'B' : v.mergedFrom]))
    }
    expect(results[0]).toEqual([['甲一', null], ['乙', 'B']])
    expect(results[1]).toEqual(results[0])
  })

  it('被替代方名下以前收进来的版本随它删：并成版本只放它自己那一版；合并的什么都不放', async () => {
    const e = env()
    const pairs = []
    for (const as of ['version', 'merge'] as const) {
      const keeper = await withVersion(e, { name: `留下的 ${as}`, content: '甲一' })
      const gone = await withVersion(e, { name: `被并的 ${as}`, content: '乙一' })
      const layer = (await e.store.locate(gone.id, GLOBAL))!
      const own = { dir: layer.dir, loc: { scope: 'global' } as const }
      const z = record({ id: `mem_z_${as}`, content: '丙', status: 'deleted', deletedAt: T0, stateSince: T0 - MINUTE, mergedInto: { id: gone.id, scopeKey: 'global', as: 'version', endedAt: T0 - 2 * MINUTE } })
      // 旧版本从 Z 整段搬来的一版、Z 并成它的版本时放进来的一版
      const carried: HistoryVersion = { versionId: '20231101T000000000Z', record: record({ id: z.id, content: '丙的旧版' }), extras: {}, startedAt: T0 - 9 * MINUTE, endedAt: T0 - 8 * MINUTE, kind: STATE_CHANGE_VERSION, writes: [], mergedFrom: z.id, mergedFromScope: 'global' }
      await e.store.history.place(own, gone.id, carried)
      await e.store.history.place(own, gone.id, versionOfMerged(z))
      expect(await versionsIn(e, globalDir(), gone.id)).toHaveLength(3)
      await mergedAway(e, gone, keeper, as)
      pairs.push({ as, keeper, gone })
    }
    expire(e)
    await e.table.maintain([globalDir()])
    for (const { as, keeper, gone } of pairs) {
      expect(await exists(historyDir(globalDir(), gone.id)), as).toBe(false)
      expect(await mergedIn(globalDir(), keeper.id), as).toEqual(as === 'version' ? [[gone.id, '（新）乙一']] : [])
    }
  })

  it('上次放到一半：那一版已在保留方名下、被替代方还在最近删除，详情列出两份；清扫后只剩物理那一份', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { name: '被替代的', content: '乙一' })
    await mergedAway(e, gone, keeper, 'version')
    const home = layerOf((await e.store.locate(keeper.id, GLOBAL))!)
    await carryMergedHistory(e.store.history, (await e.store.get(gone.id, GLOBAL))!, async () => home)
    const physical = (await e.store.history.list(home, keeper.id)).versions.filter(v => v.mergedFrom === gone.id).map(v => v.versionId)
    expect(physical).toHaveLength(1)
    const listed = (await historyWithMerged(e.store, (await e.store.locate(keeper.id, GLOBAL))!)).versions.filter(v => v.mergedFrom === gone.id)
    expect(listed.map(v => v.record.content)).toEqual(['（新）乙一', '（新）乙一'])
    expire(e)
    await e.table.maintain([globalDir()])
    expect((await e.store.history.list(home, keeper.id)).versions.filter(v => v.mergedFrom === gone.id).map(v => v.versionId)).toEqual(physical)
    expect(await exists(historyDir(globalDir(), gone.id))).toBe(false)
  })

  it('几条并成同一条、结束时刻相同：清扫后各占一个号，文件名集合同清扫前列出的号，内容各一份；再维护不多出文件', async () => {
    const e = env()
    const keeper1 = await withVersion(e, { name: '留下的一', content: '甲一' })
    const keeper2 = await withVersion(e, { name: '留下的二', content: '甲一' })
    // 第一组让「乙」的文件名排在前，第二组让「丙」排在前
    const groups = [
      { keeper: keeper1, olds: [await withVersion(e, { name: 'a1-乙', content: '乙' }), await withVersion(e, { name: 'z1-丙', content: '丙' })] },
      { keeper: keeper2, olds: [await withVersion(e, { name: 'z2-乙', content: '乙' }), await withVersion(e, { name: 'a2-丙', content: '丙' })] },
    ]
    e.clock.now += MINUTE
    for (const { keeper, olds } of groups) for (const old of olds) await mergedAway(e, old, keeper, 'version')
    const listedIds = async (keeper: MemoryRecord) => (await historyWithMerged(e.store, (await e.store.locate(keeper.id, GLOBAL))!)).versions.filter(v => v.mergedFrom !== undefined).map(v => `${v.versionId}.md`).sort()
    const before = await Promise.all(groups.map(g => listedIds(g.keeper)))
    for (const ids of before) expect(new Set(ids).size).toBe(2)
    expire(e)
    await e.table.maintain([globalDir()])
    for (const [i, { keeper }] of groups.entries()) {
      const versions = (await e.store.history.list({ dir: globalDir(), loc: { scope: 'global' } }, keeper.id)).versions.filter(v => v.mergedFrom !== undefined)
      expect(versions.map(v => `${v.versionId}.md`).sort()).toEqual(before[i])
      expect(versions.map(v => v.record.content).sort()).toEqual(['（新）丙', '（新）乙'])
    }
    const files = await Promise.all(groups.map(g => versionFiles(globalDir(), g.keeper.id)))
    await e.table.maintain([globalDir()])
    expect(await Promise.all(groups.map(g => versionFiles(globalDir(), g.keeper.id)))).toEqual(files)
  })

  it('合并窗口：保留方名下放好的那一版结束最晚，同一会话接着做一次状态变化，新留一版，那一版原样', async () => {
    const e = env()
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { name: '被替代的', content: '乙一' })
    e.clock.now += MINUTE
    await mergedAway(e, gone, keeper, 'version')
    expire(e)
    await e.table.maintain([globalDir()])
    const layer = { dir: globalDir(), loc: { scope: 'global' } as const }
    const placed = (await e.store.history.list(layer, keeper.id)).versions.at(-1)!
    expect(placed.mergedFrom).toBe(gone.id)
    const placedRaw = await readFile(join(historyDir(globalDir(), keeper.id), `${placed.versionId}.md`), 'utf8')
    const before = (await e.store.history.list(layer, keeper.id)).versions.length
    e.clock.now += MINUTE
    const r = await commitChange({ target: (await e.store.get(keeper.id, GLOBAL))!, kind: 'state-change', fields: { content: '甲三' }, by: 'main', sessionId: 's1', reason: '再换', at: e.clock.now }, e)
    expect(r.kind).toBe('written')
    const after = (await e.store.history.list(layer, keeper.id)).versions
    expect(after).toHaveLength(before + 1)
    expect(after.find(v => v.versionId === placed.versionId)!.writes).toEqual([])
    expect(await readFile(join(historyDir(globalDir(), keeper.id), `${placed.versionId}.md`), 'utf8')).toBe(placedRaw)
  })

  it('手改去向：as 改成合并的不放；指向自己的随它删、不动别人；两条互相指向的都清掉、不循环', async () => {
    const e = env()
    const rewrite = async (m: MemoryRecord, mergedInto: object) => {
      const found = (await e.store.locate(m.id, GLOBAL))!
      await writeFile(found.filePath, encodeRecord({ ...found.record, mergedInto } as MemoryRecord, found.extras))
    }
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const bystander = await withVersion(e, { name: '旁边的', content: '丁一' })
    const toMerge = await withVersion(e, { name: '改成合并的', content: '乙一' })
    await mergedAway(e, toMerge, keeper, 'version')
    await rewrite(toMerge, { id: keeper.id, scopeKey: 'global', as: 'merge' })
    const self = await withVersion(e, { name: '指向自己的', content: '戊一' })
    await mergedAway(e, self, keeper, 'version')
    await rewrite(self, { id: self.id, scopeKey: 'global', as: 'version', endedAt: e.now() })
    const b = await withVersion(e, { name: '互指之一', content: '己一' })
    const c = await withVersion(e, { name: '互指之二', content: '庚一' })
    await mergedAway(e, b, c, 'version')
    await mergedAway(e, c, b, 'version')
    const others = await Promise.all([keeper, bystander].map(m => versionFiles(globalDir(), m.id)))
    expire(e)
    await e.table.maintain([globalDir()])
    for (const m of [toMerge, self, b, c]) {
      expect(await e.store.get(m.id, GLOBAL), m.name).toBeUndefined()
      expect(await exists(historyDir(globalDir(), m.id)), m.name).toBe(false)
    }
    expect(await Promise.all([keeper, bystander].map(m => versionFiles(globalDir(), m.id)))).toEqual(others)
  })

  describe('含密钥的被替代方：详情不列，清扫、彻底删除都不放', () => {
    const confirmDeps = (e: Env) => ({ store: e.store, decisions: e.decisions, snapshots: e.snapshots, now: e.now, instructions: noInstructions })
    /** 经「用新的替换旧的」把 old 并成 current 的版本。 */
    async function replaced(e: Env, old: MemoryRecord, current: MemoryRecord) {
      const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: [old.id, current.id], summary: '体检报的', workspaces: ['global', 'global'], fingerprint: conflictFingerprint([old, current]) }, e.now())
      const r = await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: current.id }, { workspacePath: undefined }, confirmDeps(e))
      expect(r).toMatchObject({ kind: 'resolved', verdict: 'as-versions' })
      return entry
    }
    const listedFrom = async (e: Env, keeper: MemoryRecord) => (await historyWithMerged(e.store, (await e.store.locate(keeper.id, GLOBAL))!)).versions.filter(v => v.mergedFrom !== undefined).map(v => v.mergedFrom)

    it('正文含疑似密钥、经确认工具并成版本：详情不列；从最近删除恢复后内容原样', async () => {
      const e = env()
      const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
      const old = record({ name: '旧状态', content: `连接用 ${SUSPECTED}`, createdAt: T0, updatedAt: T0 })
      await e.store.create(old)
      await replaced(e, old, (await e.store.get(keeper.id, GLOBAL))!)
      expect((await e.store.get(old.id, GLOBAL))!.mergedInto).toMatchObject({ as: 'version' })
      expect(await listedFrom(e, keeper)).toEqual([])
      expect(await e.store.restoreArchived(old, { at: GLOBAL, now: e.now() })).toBe(true)
      expect(await e.store.get(old.id, GLOBAL)).toMatchObject({ status: 'active', content: `连接用 ${SUSPECTED}` })
    })

    it('到期清扫：不放进保留方名下，被替代方的文件和历史都不在；软删后手改加进密钥的同样处理；不含密钥的对照照放', async () => {
      const e = env()
      const keepers = await Promise.all(['一', '二', '三'].map(n => withVersion(e, { name: `留下的${n}`, content: '甲一' })))
      const secret = record({ name: '含密钥的', content: `连接用 ${SUSPECTED}`, createdAt: T0, updatedAt: T0 })
      const later = await withVersion(e, { name: '后来加进密钥的', content: '乙一' })
      const plain = await withVersion(e, { name: '不含密钥的', content: '丙一' })
      await e.store.create(secret)
      await replaced(e, secret, (await e.store.get(keepers[0]!.id, GLOBAL))!)
      await replaced(e, (await e.store.get(later.id, GLOBAL))!, (await e.store.get(keepers[1]!.id, GLOBAL))!)
      await replaced(e, (await e.store.get(plain.id, GLOBAL))!, (await e.store.get(keepers[2]!.id, GLOBAL))!)
      // 软删之后手改归档文件，加进一条疑似密钥
      const archived = (await e.store.locate(later.id, GLOBAL))!
      await writeFile(archived.filePath, encodeRecord({ ...archived.record, content: `（新）乙一 ${SUSPECTED}` }, archived.extras))
      expect(await listedFrom(e, keepers[1]!)).toEqual([])
      expect(await listedFrom(e, keepers[2]!)).toEqual([plain.id])
      expire(e)
      await e.table.maintain([globalDir()])
      for (const [i, m] of [secret, later, plain].entries()) {
        expect(await e.store.get(m.id, GLOBAL), m.name).toBeUndefined()
        expect(await exists(historyDir(globalDir(), m.id)), m.name).toBe(false)
        expect(await mergedIn(globalDir(), keepers[i]!.id), m.name).toEqual(m === plain ? [[plain.id, '（新）丙一']] : [])
      }
    })
  })

  it('从最近删除恢复被并方、撤销那次并成版本：被并方回到在用、去向去掉、历史原样，保留方不再列它', async () => {
    const e = env()
    const undoDeps = { store: e.store, decisions: e.decisions, snapshots: e.snapshots, ignores: e.ignores, now: e.now, instructions: noInstructions }
    const keeper = await withVersion(e, { name: '留下的', content: '甲一' })
    const listedFrom = async () => (await historyWithMerged(e.store, (await e.store.locate(keeper.id, GLOBAL))!)).versions.filter(v => v.mergedFrom !== undefined)
    for (const as of ['merge', 'version'] as const) {
      const gone = await withVersion(e, { name: `从最近删除恢复的 ${as}`, content: '乙一' })
      const files = await versionFiles(globalDir(), gone.id)
      await mergedAway(e, gone, keeper, as)
      expect(await restoreDeleted({ memoryId: gone.id, scope: GLOBAL }, { workspacePath: undefined }, undoDeps)).toMatchObject({ kind: 'restored' })
      const back = (await e.store.get(gone.id, GLOBAL))!
      expect([back.status, back.mergedInto], as).toEqual(['active', undefined])
      expect(await versionFiles(globalDir(), gone.id)).toEqual(files)
    }
    expect(await listedFrom()).toEqual([])
    const old = await withVersion(e, { name: '撤销回来的', content: '丙一' })
    const files = await versionFiles(globalDir(), old.id)
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: [old.id, keeper.id], summary: '体检报的', workspaces: ['global', 'global'], fingerprint: conflictFingerprint([(await e.store.get(old.id, GLOBAL))!, (await e.store.get(keeper.id, GLOBAL))!]) }, e.now())
    const confirmDeps = { store: e.store, decisions: e.decisions, snapshots: e.snapshots, now: e.now, instructions: noInstructions }
    expect(await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: keeper.id }, { workspacePath: undefined }, confirmDeps)).toMatchObject({ kind: 'resolved' })
    expect((await listedFrom()).map(v => v.mergedFrom)).toEqual([old.id])
    e.clock.now += MINUTE
    expect(await executeUndo({ decisionId: entry.id }, { workspacePath: undefined }, undoDeps)).toMatchObject({ kind: 'undone' })
    const back = (await e.store.get(old.id, GLOBAL))!
    expect([back.status, back.mergedInto]).toEqual(['active', undefined])
    expect(await versionFiles(globalDir(), old.id)).toEqual(files)
    expect(await listedFrom()).toEqual([])
  })

  it('那一版放好之后撤销：撤销那次并成版本因改前快照已过保留期什么都不动、那一版留着；撤销保留方之后的一次状态变化只撤回它自己那一版', async () => {
    const e = env()
    const ctx = { workspacePath: WS }
    const undoDeps = { store: e.store, decisions: e.decisions, snapshots: e.snapshots, ignores: e.ignores, now: e.now, instructions: noInstructions }
    const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
    const keeper = await withVersion(e, { ...inWs, name: '留下的', content: '甲一' })
    const old = await withVersion(e, { ...inWs, name: '旧状态', content: '乙一' })
    const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: [old.id, keeper.id], summary: '体检报的', workspaces: [WS, WS], fingerprint: conflictFingerprint([old, keeper]) }, e.now())
    const confirmDeps = { store: e.store, decisions: e.decisions, snapshots: e.snapshots, now: e.now, instructions: noInstructions }
    expect(await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: keeper.id }, ctx, confirmDeps)).toMatchObject({ kind: 'resolved' })
    expire(e)
    await e.table.maintain([wsDir()])
    const layer = { dir: wsDir(), loc: inWs }
    const placed = async () => (await e.store.history.list(layer, keeper.id)).versions.filter(v => v.mergedFrom === old.id).map(v => v.versionId)
    expect(await placed()).toHaveLength(1)
    const undone = await executeUndo({ decisionId: entry.id }, ctx, undoDeps)
    // 过了保留期：被替代方已物理删除，它的改前快照也清掉了。过期优先（同运行报告），什么都不动，点名被替代方
    expect(undone).toMatchObject({ kind: 'error', code: 'not-found', undoBlock: { memoryId: old.id, reason: 'expired' } })
    expect(await e.store.get(old.id, scopeAt(WS))).toBeUndefined()
    const kept = await placed()
    expect(kept).toHaveLength(1)
    // 保留方之后经保存管线做一次状态变化，再撤销它
    e.clock.now += MINUTE
    const saved = await runSavePipeline(candidate({ action: 'update', id: keeper.id, name: keeper.name, summary: keeper.summary, scope: 'workspace', change: 'state-change', content: '甲三', force: true, sourceMode: 'agent-inferred' }), {
      store: e.store, registry, workspacePath: WS, session: { id: 'sess-later', lastSeq: 1, turnStartSeq: 1 }, snapshots: e.snapshots, decisions: e.decisions, callId: 'call-1', now: e.now,
    })
    expect(saved.kind, JSON.stringify(saved)).toBe('updated')
    const rewrite = (await e.decisions.listSettled()).find(d => d.kind === 'rewrite')!
    const ownBefore = (await e.store.history.list(layer, keeper.id)).versions.filter(v => v.mergedFrom === undefined).length
    e.clock.now += MINUTE
    expect(await executeUndo({ decisionId: rewrite.id }, ctx, undoDeps)).toMatchObject({ kind: 'undone' })
    expect((await e.store.history.list(layer, keeper.id)).versions.filter(v => v.mergedFrom === undefined)).toHaveLength(ownBefore - 1)
    expect(await placed()).toEqual(kept)
  })

  describe('保留方所在的项目目录拿不准：这次不清，修好后清掉', () => {
    /** 一种拿不准的情形：弄坏它，返回修好它的办法和修好之后保留方的历史所在的那一层。 */
    interface Broken { home: string; fix: () => Promise<void> }
    interface Fixture {
      name: string
      /** 保留方在哪个项目；缺省 WS。keeperGlobal：保留方在全局、被替代方在 WS（全局目录那一例）。 */
      ws?: string
      keeperGlobal?: true
      /** 靠改权限弄坏：权限拦不住读写的地方跳过。 */
      isChmod?: true
      breakIt: (at: { dir: string; keeperFile: string }) => Promise<Broken>
    }
    const marker = (dir: string) => join(dir, WORKSPACE_MARKER)
    const DOT_WS = '/tmp/pm-history-lifecycle-x/.proj'
    /** 把目录挪到记忆根之外，原处换成一个指向 target 的符号链接（target 给出链接指向哪里）。 */
    async function replaceWithLink(dir: string, target: (out: string) => Promise<string> | string): Promise<Broken> {
      const out = await outsideDir()
      const parked = join(out, 'parked')
      await rename(dir, parked)
      await symlink(await target(out), dir)
      return { home: dir, fix: async () => { await unlink(dir); await rename(parked, dir) } }
    }
    const fixtures: Fixture[] = [
      {
        name: '标准目录缺标记', breakIt: async ({ dir }) => {
          await rm(marker(dir))
          return { home: dir, fix: () => writeFile(marker(dir), WS) }
        },
      },
      {
        name: '标准目录的标记改成别的路径', breakIt: async ({ dir }) => {
          await writeFile(marker(dir), '/tmp/pm-history-lifecycle-elsewhere')
          return { home: dir, fix: () => writeFile(marker(dir), WS) }
        },
      },
      {
        name: '标准目录的标记读不了', isChmod: true, breakIt: async ({ dir }) => {
          await chmod(marker(dir), 0)
          return { home: dir, fix: () => chmod(marker(dir), 0o600) }
        },
      },
      {
        name: '标准目录是断掉的符号链接', breakIt: async ({ dir }) => replaceWithLink(dir, out => join(out, 'target')),
      },
      {
        name: '项目路径点开头、它的标准目录丢了标记', ws: DOT_WS, breakIt: async ({ dir }) => {
          await rm(marker(dir))
          return { home: dir, fix: () => writeFile(marker(dir), DOT_WS) }
        },
      },
      {
        name: '没有标准目录、两个改名目录里后一个的保留方写坏', breakIt: async ({ dir, keeperFile }) => {
          const later = join(root, 'zz-renamed')
          await rename(dir, later)
          await mkdir(join(root, 'aa-renamed'))
          await writeFile(marker(join(root, 'aa-renamed')), WS)
          const file = join(later, keeperFile.slice(dir.length + 1))
          const raw = await readFile(file, 'utf8')
          await writeFile(file, '写坏了的文件')
          return { home: later, fix: () => writeFile(file, raw) }
        },
      },
      {
        name: '没有标准目录、两个改名目录里后一个列不出（标记读得到）', isChmod: true, breakIt: async ({ dir }) => {
          const later = join(root, 'zz-renamed')
          await rename(dir, later)
          await mkdir(join(root, 'aa-renamed'))
          await writeFile(marker(join(root, 'aa-renamed')), WS)
          await chmod(later, 0o100)
          return { home: later, fix: () => chmod(later, 0o700) }
        },
      },
      {
        name: '没有标准目录、记忆根列不出', isChmod: true, breakIt: async ({ dir }) => {
          const renamed = join(root, 'renamed')
          await rename(dir, renamed)
          await chmod(root, 0o300)
          return { home: renamed, fix: () => chmod(root, 0o700) }
        },
      },
      {
        name: '全局目录是断掉的符号链接', keeperGlobal: true, breakIt: async ({ dir }) => replaceWithLink(dir, out => join(out, 'global')),
      },
      {
        name: '标准目录名是指向自己的符号链接', breakIt: async ({ dir }) => replaceWithLink(dir, () => dir),
      },
      {
        name: '标准目录名指向一个普通文件下面', breakIt: async ({ dir }) => replaceWithLink(dir, async out => {
          await writeFile(join(out, 'file'), '')
          return join(out, 'file', 'x')
        }),
      },
      {
        name: '保留方的项目只在一个改名的链接里，链接断开', breakIt: async ({ dir }) => {
          const { link, parked } = await behindRenamedLink(dir)
          await rename(parked, `${parked}-away`)
          return { home: link, fix: () => rename(`${parked}-away`, parked) }
        },
      },
      {
        name: '保留方的项目只在一个改名的链接里，链接里的标记读不了', isChmod: true, breakIt: async ({ dir }) => {
          const { link, parked } = await behindRenamedLink(dir)
          await chmod(marker(parked), 0)
          return { home: link, fix: () => chmod(marker(parked), 0o600) }
        },
      },
    ]

    /** 把项目目录挪到记忆根之外，记忆根下只留一个改了名、指向它的链接。 */
    async function behindRenamedLink(dir: string): Promise<{ link: string; parked: string }> {
      const parked = join(await outsideDir(), 'parked')
      await rename(dir, parked)
      const link = join(root, 'renamed-link')
      await symlink(parked, link)
      return { link, parked }
    }

    /** 被替代方 B 在保留方 A 所在的范围之外，B 并成 A 的版本后到期。 */
    async function crossVersioned(e: Env, fx: Pick<Fixture, 'ws' | 'keeperGlobal'>) {
      const ws = fx.ws ?? WS
      const keeper = await withVersion(e, fx.keeperGlobal === true ? { name: '留下的', content: '甲一' } : { scope: 'workspace', workspacePath: ws, name: '留下的', content: '甲一' })
      const gone = await withVersion(e, fx.keeperGlobal === true ? { ...inWs, name: '被替代的', content: '乙一' } : { name: '被替代的', content: '乙一' })
      await mergedAway(e, gone, keeper, 'version')
      expire(e)
      const keeperFile = (await e.store.locate(keeper.id, scopeAt(keeper.workspacePath)))!.filePath
      const keeperDir = fx.keeperGlobal === true ? globalDir() : join(root, workspaceDirName(ws))
      const goneDir = fx.keeperGlobal === true ? wsDir() : globalDir()
      return { keeper, gone, keeperFile, keeperDir, goneDir }
    }

    async function stillThere(fx: Fixture) {
      const warns: string[] = []
      const e = env({ log: { ...quiet, warn: (message: string) => { warns.push(message) } } })
      const { keeper, gone, keeperFile, keeperDir, goneDir } = await crossVersioned(e, fx)
      const goneLayer = goneDir === globalDir() ? GLOBAL : scopeAt(WS)
      const broken = await fx.breakIt({ dir: keeperDir, keeperFile })
      try {
        await e.table.maintain([goneDir])
      } finally {
        await broken.fix()
      }
      expect((await e.store.get(gone.id, goneLayer))!.status).toBe('deleted')
      expect(await versionsIn(e, goneDir, gone.id)).toEqual(['乙一'])
      expect(await mergedIn(broken.home, keeper.id)).toEqual([])
      expect(warns.some(w => w.includes('这条这次先不清'))).toBe(true)
      await e.table.maintain([goneDir])
      expect(await e.store.get(gone.id, goneLayer)).toBeUndefined()
      expect(await exists(historyDir(goneDir, gone.id))).toBe(false)
      expect(await mergedIn(broken.home, keeper.id)).toEqual([[gone.id, '（新）乙一']])
    }
    it.each(fixtures.filter(fx => fx.isChmod !== true))('$name', stillThere)
    it.skipIf(!canDenyAccess).each(fixtures.filter(fx => fx.isChmod === true))('$name', stillThere)

    // 同一项目另有一个标着它、读得全、里面没有保留方的改名目录：经清单找到了它，标准目录名那里照样要确实什么都没有
    const withCleanRenamed = ['标准目录的标记改成别的路径', '标准目录是断掉的符号链接', '项目路径点开头、它的标准目录丢了标记', '标准目录名是指向自己的符号链接', '标准目录名指向一个普通文件下面']
      .map(name => fixtures.find(fx => fx.name === name)!)
      .map((fx): Fixture => ({
        ...fx, name: `${fx.name}，另有一个读得全的改名目录`, breakIt: async at => {
          const renamed = join(root, 'aa-renamed')
          await mkdir(renamed)
          await writeFile(marker(renamed), fx.ws ?? WS)
          return fx.breakIt(at)
        },
      }))
    it.each(withCleanRenamed)('$name', stillThere)

    it('对照：保留方的项目只在一个改名的链接里、链接健康：被替代方照常清掉，那一版放进保留方名下', async () => {
      const e = env()
      const { keeper, gone, keeperDir } = await crossVersioned(e, {})
      const { link } = await behindRenamedLink(keeperDir)
      await e.table.maintain([globalDir()])
      expect(await e.store.get(gone.id, GLOBAL)).toBeUndefined()
      expect(await mergedIn(link, keeper.id)).toEqual([[gone.id, '（新）乙一']])
    })

    it('分不出属于哪个项目的目录照旧挡：保留方的项目只剩一个改名目录、保留方已彻底删除，记忆根下另有一个缺标记的目录时这次不清；删掉它之后清掉', async () => {
      const warns: string[] = []
      const e = env({ log: { ...quiet, warn: (message: string) => { warns.push(message) } } })
      const { keeper, gone } = await crossVersioned(e, {})
      await e.store.hardDelete(keeper, { at: scopeAt(WS) })
      await rename(wsDir(), join(root, 'renamed'))
      const stray = join(root, 'stray')
      await mkdir(stray)
      await e.table.maintain([globalDir()])
      expect((await e.store.get(gone.id, GLOBAL))!.status).toBe('deleted')
      expect(await versionsIn(e, globalDir(), gone.id)).toEqual(['乙一'])
      expect(warns.some(w => w.includes('这条这次先不清'))).toBe(true)
      await rm(stray, { recursive: true })
      await e.table.maintain([globalDir()])
      expect(await e.store.get(gone.id, GLOBAL)).toBeUndefined()
      expect(await mergedIn(join(root, 'renamed'), keeper.id)).toEqual([])
    })

    it.skipIf(!canDenyAccess)('别的项目的目录列不出（标记读得到）不挡：保留方的项目只剩一个改名目录、保留方已彻底删除时被替代方照常清，什么都不放', async () => {
      const e = env()
      const { keeper, gone } = await crossVersioned(e, {})
      await e.store.hardDelete(keeper, { at: scopeAt(WS) })
      await rename(wsDir(), join(root, 'renamed'))
      const other = join(root, workspaceDirName('/tmp/pm-history-lifecycle-other'))
      await mkdir(other)
      await writeFile(marker(other), '/tmp/pm-history-lifecycle-other')
      await chmod(other, 0o100)
      try {
        await e.table.maintain([globalDir()])
      } finally {
        await chmod(other, 0o700)
      }
      expect(await e.store.get(gone.id, GLOBAL)).toBeUndefined()
      expect(await exists(historyDir(globalDir(), gone.id))).toBe(false)
      expect(await mergedIn(join(root, 'renamed'), keeper.id)).toEqual([])
    })

    it('含密钥的被替代方不找保留方：保留方的项目目录缺标记也照常清，什么都不放', async () => {
      const e = env()
      const { keeper, gone, keeperFile, keeperDir } = await crossVersioned(e, {})
      const archived = (await e.store.locate(gone.id, GLOBAL))!
      await writeFile(archived.filePath, encodeRecord({ ...archived.record, content: `（新）乙一 ${SUSPECTED}` }, archived.extras))
      const broken = await fixtures[0]!.breakIt({ dir: keeperDir, keeperFile })
      try {
        await e.table.maintain([globalDir()])
      } finally {
        await broken.fix()
      }
      expect(await e.store.get(gone.id, GLOBAL)).toBeUndefined()
      expect(await exists(historyDir(globalDir(), gone.id))).toBe(false)
      expect(await mergedIn(keeperDir, keeper.id)).toEqual([])
    })

    it('标准目录缺标记时彻底删除被替代方：报失败，它的文件和历史都在', async () => {
      const e = env()
      const { gone, keeperFile, keeperDir } = await crossVersioned(e, {})
      await fixtures[0]!.breakIt({ dir: keeperDir, keeperFile })
      await expect(e.store.hardDelete(gone, { at: GLOBAL, isHistoryCarried: true })).rejects.toThrow()
      expect((await e.store.get(gone.id, GLOBAL))!.status).toBe('deleted')
      expect(await versionsIn(e, globalDir(), gone.id)).toEqual(['乙一'])
    })

    it('对照：项目目录整个不在、清单读得全：保留方已提升到全局时放到全局那份名下；全局也没有时随被替代方删', async () => {
      const e = env()
      const promoted = await crossVersioned(e, {})
      await e.store.update(promoted.keeper, ({ workspacePath: _w, ...cur }) => ({ ...cur, scope: 'global' }), scopeAt(WS))
      await rm(wsDir(), { recursive: true })
      await e.table.maintain([globalDir()])
      expect(await e.store.get(promoted.gone.id, GLOBAL)).toBeUndefined()
      expect(await mergedIn(globalDir(), promoted.keeper.id)).toEqual([[promoted.gone.id, '（新）乙一']])

      const f = env()
      const vanished = await crossVersioned(f, {})
      await rm(wsDir(), { recursive: true })
      await f.table.maintain([globalDir()])
      expect(await f.store.get(vanished.gone.id, GLOBAL)).toBeUndefined()
      expect(await exists(historyDir(globalDir(), vanished.gone.id))).toBe(false)
    })

    it.skipIf(!canRenameDirInUse).each(['maintain', 'hard-delete'] as const)('读到被替代方之后记忆根被换成断链（%s）：这条这次不清；恢复后清掉，那一版放进保留方名下', async via => {
      const warns: string[] = []
      let lists = 0
      let armed = false
      const away = `${root}-away`
      let swapped = false
      const swapRoot = async () => {
        await rename(root, away)
        await symlink(`${root}-missing`, root)
        swapped = true
      }
      // 第一次读召回统计是读到被替代方的那次读取，第二次是按作用域找保留方：在第二次读完之后把记忆根换成断链
      const e = env({
        log: { ...quiet, warn: (message: string) => { warns.push(message) } },
        wrapStats: stats => ({ ...stats, get: k => stats.get(k), put: (k, v) => stats.put(k, v), delete: k => stats.delete(k), list: async () => {
          const rows = await stats.list()
          if (armed && ++lists === 2) await swapRoot()
          return rows
        } }),
      })
      const { keeper, gone, keeperDir } = await crossVersioned(e, {})
      armed = true
      try {
        if (via === 'maintain') await e.table.maintain([globalDir()])
        else await expect(e.store.hardDelete(gone, { at: GLOBAL, isHistoryCarried: true })).rejects.toThrow()
      } finally {
        armed = false
        if (swapped) {
          await unlink(root)
          await rename(away, root)
        }
      }
      expect(swapped).toBe(true)
      expect((await e.store.get(gone.id, GLOBAL))!.status).toBe('deleted')
      expect(await versionsIn(e, globalDir(), gone.id)).toEqual(['乙一'])
      expect(await mergedIn(keeperDir, keeper.id)).toEqual([])
      expect(warns.some(w => w.includes('这条这次先不清'))).toBe(true)
      await e.table.maintain([globalDir()])
      expect(await e.store.get(gone.id, GLOBAL)).toBeUndefined()
      expect(await mergedIn(keeperDir, keeper.id)).toEqual([[gone.id, '（新）乙一']])
    })

    it.skipIf(!canRenameDirInUse)('保留方在全局、已彻底删除，读完全局目录之后记忆根被换成断链：这条这次不清；恢复后清掉，什么都不放', async () => {
      const warns: string[] = []
      const away = `${root}-away`
      let armed = false
      let swapped = false
      // 找保留方时读全局目录，最后一步是整理 .archive 那一层的解析缓存：在这时把记忆根换成断链，全局目录已经读完、判成没有保留方。
      // 维护别处也会读全局目录，只认找保留方那一次（调用栈里有 carryHistory）
      class SwapAfterGlobalRead extends ParseCache<DecodeOutcome> {
        override retain(dir: string, names: ReadonlySet<string>): void {
          super.retain(dir, names)
          if (armed && !swapped && dir === join(globalDir(), ARCHIVE_DIR) && new Error().stack!.includes('carryHistory')) {
            renameSync(root, away)
            symlinkSync(`${root}-missing`, root)
            swapped = true
          }
        }
      }
      const e = env({ log: { ...quiet, warn: (message: string) => { warns.push(message) } }, parseCache: new SwapAfterGlobalRead() })
      const { keeper, gone } = await crossVersioned(e, { keeperGlobal: true })
      await e.store.hardDelete(keeper, { at: GLOBAL })
      armed = true
      try {
        await e.table.maintain([wsDir()])
      } finally {
        armed = false
        if (swapped) {
          await unlink(root)
          await rename(away, root)
        }
      }
      expect(swapped).toBe(true)
      expect((await e.store.get(gone.id, scopeAt(WS)))!.status).toBe('deleted')
      expect(await versionsIn(e, wsDir(), gone.id)).toEqual(['乙一'])
      expect(warns.some(w => w.includes('这条这次先不清'))).toBe(true)
      await e.table.maintain([wsDir()])
      expect(await e.store.get(gone.id, scopeAt(WS))).toBeUndefined()
      expect(await exists(historyDir(wsDir(), gone.id))).toBe(false)
      expect(await mergedIn(globalDir(), keeper.id)).toEqual([])
    })
  })

  it('存活那条名下同名的版本文件解不开：不盖掉它，并进来的那版换一个版本 id', async () => {
    const history = new FileVersionHistory()
    const home = { dir: globalDir(), loc: { scope: 'global' } as const }
    const gone = record({ id: 'mem_old', status: 'deleted', deletedAt: T0, stateSince: T0 - MINUTE, mergedInto: { id: 'mem_target', scopeKey: 'global', as: 'version', endedAt: T0 } })
    const taken = join(historyDir(globalDir(), 'mem_target'), `${versionOfMerged(gone).versionId}.md`)
    await mkdir(historyDir(globalDir(), 'mem_target'), { recursive: true })
    await writeFile(taken, '以后的格式，现在解不开')
    await carryMergedHistory(history, gone, async () => home)
    expect(await readFile(taken, 'utf8')).toBe('以后的格式，现在解不开')
    expect((await history.list(home, 'mem_target')).versions.map(v => v.mergedFrom)).toEqual(['mem_old'])
  })

  it('同一个 id 的另一份副本并进来：认得出是并进来的，放两遍不多出来；不同项目的同 id 副本各算各的', async () => {
    const history = new FileVersionHistory()
    const home = { dir: globalDir(), loc: { scope: 'global' } as const }
    const copy = (workspacePath: string, content: string, intoId: string) => record({
      id: 'mem_same', scope: 'workspace', workspacePath, content, status: 'deleted', deletedAt: T0, stateSince: T0 - MINUTE,
      mergedInto: { id: intoId, scopeKey: 'global', as: 'version', endedAt: T0 },
    })
    const own = copy('/p0', '项目里的那份', 'mem_same')
    await carryMergedHistory(history, own, async () => home)
    await carryMergedHistory(history, own, async () => home)
    expect((await history.list(home, 'mem_same')).versions.map(v => [v.record.content, v.mergedFrom, v.mergedFromScope])).toEqual([['项目里的那份', 'mem_same', '/p0']])

    for (const [ws, content] of [['/p1', '第一个项目的'], ['/p2', '第二个项目的']] as const) {
      await carryMergedHistory(history, copy(ws, content, 'mem_target'), async () => home)
    }
    expect((await history.list(home, 'mem_target')).versions.map(v => [v.record.content, v.mergedFromScope]).sort()).toEqual([['第一个项目的', '/p1'], ['第二个项目的', '/p2']])
  })

  it('并进去之后存活那条被提升到全局：清之前照样读得到并进来的历史', async () => {
    const e = env()
    const keeper = await withVersion(e, { ...inWs, name: '留下的', content: '甲一' })
    const gone = await withVersion(e, { name: '并进去的', content: '乙一' })
    await mergedAway(e, gone, keeper, 'version')
    const read = async (at: typeof GLOBAL | ReturnType<typeof scopeAt>) => (await historyWithMerged(e.store, (await e.store.locate(keeper.id, at))!)).versions.filter(v => v.mergedFrom !== undefined).length
    const before = await read(scopeAt(WS))
    expect(before).toBeGreaterThan(0)
    await e.store.update(keeper, ({ workspacePath: _ws, ...r }) => ({ ...r, scope: 'global' }), scopeAt(WS))
    expect(await read(GLOBAL)).toBe(before)
  })
})
