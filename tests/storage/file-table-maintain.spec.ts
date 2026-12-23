import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { FileTable, DELETED_RETENTION_MS } from '../../src/storage/file-table.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { DerivedIndex } from '../../src/storage/derived-index.ts'
import { computeDigest, encodeRecord, splitFrontmatter } from '../../src/storage/frontmatter.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, INDEX_FILE, STATE_DIR, WORKSPACE_MARKER, deriveFileId, workspaceDirName } from '../../src/storage/paths.ts'
import { MemoryStore } from '../../src/store.ts'
import { SnapshotCache } from '../../src/runtime.ts'
import { executeHealth } from '../../src/tools/health.ts'
import { prereadScopes } from '../../src/tools/scope-preread.ts'
import { crossScopeConflicts } from '../../src/governance/scope-health.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { resolveHealthThresholds } from '../../src/governance/health-presets.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { isPendingDelegated, type MemoryRecord } from '../../src/record-schema.ts'
import { record as baseRecord } from '../helpers/record.ts'
import { fakeExec } from '../helpers/exec.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { writesDuring } from '../helpers/fs-writes.ts'
import { exitedPid } from '../helpers/pids.ts'
import { indexText, indexedIds, isIndexPath, projectedCount } from '../helpers/topic-index.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { INDEX_DIR } from '../../src/storage/index-store.ts'
import { PROJECTION_NOTE, UNSORTED_PAGE, memberLine } from '../../src/topic-index.ts'

// 维护点（写路径末尾与快照冻结时的目录整理）。只测 FileTable 专属的磁盘效应；
// 双后端一致的语义在 table-conformance.spec.ts。全部用真实目录，不 mock 自己的模块。
// 「零写入」看 node:fs/promises 的写调用记录（透传，见 helpers/fs-writes.ts），不比 mtime。
// renameFault：设了就让下一次改名到匹配路径的 rename 报磁盘满（维护点写盘失败；拒绝访问类的错在 Windows 上会重试），平时原样透传。
// listFault：设了就让列这个目录的下一次 readdir 失败一次（目录暂时列不出、随后恢复），平时原样透传。
const { renameFault, listFault } = vi.hoisted(() => ({
  renameFault: { when: undefined as ((to: string) => boolean) | undefined },
  listFault: { dir: undefined as string | undefined },
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const rename = async (...args: Parameters<typeof actual.rename>) => {
    if (renameFault.when?.(String(args[1]))) {
      renameFault.when = undefined
      throw Object.assign(new Error('ENOSPC: injected failure, rename'), { code: 'ENOSPC' })
    }
    return actual.rename(...args)
  }
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    if (listFault.dir !== undefined && String(args[0]) === listFault.dir) {
      listFault.dir = undefined
      throw Object.assign(new Error('EACCES: injected failure, readdir'), { code: 'EACCES' })
    }
    return (actual.readdir as (...a: unknown[]) => Promise<unknown>)(...args)
  }) as typeof actual.readdir
  return (await import('../helpers/fs-writes.ts')).recordWrites({ ...actual, rename, readdir })
})

const DAY = 86_400_000
const WS = '/home/dev/proj-m'
const OTHER = '/home/dev/proj-o'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

const record = (partial: Partial<MemoryRecord> = {}) => baseRecord({
  type: 'preference', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, lastConfirmedAt: 1_700_000_000_000, ...partial,
})
const wsRecord = (partial: Partial<MemoryRecord> = {}, ws = WS) => record({ scope: 'workspace', workspacePath: ws, ...partial })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-maint-')) })
afterEach(async () => {
  renameFault.when = undefined
  listFault.dir = undefined
  await rm(root, { recursive: true, force: true })
})

const globalDir = () => join(root, GLOBAL_DIR)
const wsDir = (p = WS) => join(root, workspaceDirName(p))
const archiveOf = (dir: string) => join(dir, ARCHIVE_DIR)

async function ensureDir(dir: string, ws?: string) {
  await mkdir(dir, { recursive: true })
  if (ws !== undefined) await writeFile(join(dir, WORKSPACE_MARKER), ws + '\n')
}
async function writeRaw(dir: string, fileName: string, text: string, ws?: string): Promise<string> {
  await ensureDir(dir, ws)
  const path = join(dir, fileName)
  await writeFile(path, text)
  return path
}
const writeMem = (dir: string, fileName: string, r: MemoryRecord, ws?: string) => writeRaw(dir, fileName, encodeRecord(r, {}), ws)
/** 把文件 mtime 拨到指定时刻（手编时间的来源），返回文件系统实际记下的 mtime（精度随文件系统）。 */
async function touch(path: string, atMs: number): Promise<number> {
  await utimes(path, atMs / 1000, atMs / 1000)
  return (await stat(path)).mtimeMs
}
/** 写出的时间戳形态：UTC 毫秒 ISO（Date 把 mtime 的小数毫秒截掉）。 */
const iso = (ms: number) => new Date(ms).toISOString()

const mds = async (dir: string) => (await readdir(dir).catch(() => [] as string[])).filter(n => n.endsWith('.md') && n !== INDEX_FILE).sort()
const frontmatter = async (path: string) => splitFrontmatter(await readFile(path, 'utf8')).data

/** 递归列出目录项（相对路径，目录与文件都计）；.state/ 不计。 */
async function treeEntries(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name
    if (rel === STATE_DIR) continue
    out.push(rel)
    if (entry.isDirectory()) out.push(...await treeEntries(join(dir, entry.name), `${rel}/`))
  }
  return out.sort()
}
/** 写调用里落在 dir 下的（含原子写的临时文件）。 */
const writesUnder = (calls: string[], dir: string) => calls.filter(c => c.includes(dir))
const callPath = (call: string) => call.replace(/^\w+\(/, '').replace(/\)$/, '')

/**
 * 插件写出的文件在稳态下维护点不回写：写入不碰索引，第一次维护只写主题索引和 MEMORY.md，别的目录项不变；
 * 再维护一次就一点不写、目录项全不变。
 */
async function expectOnlyIndexWritten(maintain: () => Promise<unknown>) {
  const outside = async () => (await treeEntries(root)).filter(e => !isIndexPath(`/${e}`))
  const before = await outside()
  expect((await writesDuring(maintain)).filter(c => !isIndexPath(callPath(c)))).toEqual([])
  expect(await outside()).toEqual(before)
  const settled = await treeEntries(root)
  expect(await writesDuring(maintain)).toEqual([])
  expect(await treeEntries(root)).toEqual(settled)
}

function open(opts: Partial<ConstructorParameters<typeof FileTable>[0]> = {}) {
  const stats = new InMemoryKvTable<RecallStats>()
  return { table: new FileTable({ root, stats, ...opts }), stats }
}

describe('维护点动作 ①：核对主题索引、再生 MEMORY.md', () => {
  it('顶层在用的记录每条一行（过期的也有），归档的没有；「未整理」按 name 再 id 排序；内容不变不写', async () => {
    const now = Date.now()
    await writeMem(globalDir(), 'b.md', record({ id: 'mem_b', name: 'beta' }))
    await writeMem(globalDir(), 'a2.md', record({ id: 'mem_a2', name: 'alpha' }))
    await writeMem(globalDir(), 'a1.md', record({ id: 'mem_a1', name: 'alpha' }))
    await writeMem(globalDir(), 'exp.md', record({ id: 'mem_exp', name: '过期', validTo: now - DAY }))
    await writeMem(archiveOf(globalDir()), 'arch.md', record({ id: 'mem_arch', name: '归档', status: 'deleted', deletedAt: now }))
    const { table } = open()
    // 第一次写出索引：写调用确实记得到
    const first = await writesDuring(() => table.maintain([globalDir()]))
    expect(writesUnder(first, join(globalDir(), INDEX_FILE))).not.toEqual([])
    expect(writesUnder(first, join(globalDir(), INDEX_DIR))).not.toEqual([])
    expect(await indexedIds(globalDir())).toEqual(['mem_a1', 'mem_a2', 'mem_b', 'mem_exp'])
    expect(await projectedCount(globalDir())).toBe(4)
    expect(await writesDuring(() => table.maintain([globalDir()]))).toEqual([])
  })
})

describe('索引成员行链到磁盘上的实际文件名', () => {
  it('成员行按记忆 id 链到磁盘上的实际文件名；超过衰退期也不带陈旧度', async () => {
    // project 衰减 30 天，lastConfirmedAt 远在过去；手起的文件名与 slug(name) 不同，索引照实写磁盘文件名
    const r = record({ id: 'mem_gw', name: '网关路由表', type: 'project', summary: '路由表', tags: ['gateway'] })
    await writeMem(globalDir(), '网关路由表-手写.md', r)
    const { table } = open()
    await table.maintain([globalDir()])
    const page = await readFile(join(globalDir(), INDEX_DIR, 'topics', UNSORTED_PAGE), 'utf8')
    const line = page.split('\n').find(l => l.includes('"mem_gw"'))!
    expect(line).toBe(memberLine({ id: 'mem_gw', name: '网关路由表', summary: '路由表', fileName: '网关路由表-手写.md' }))
    expect(line).toBe('- [网关路由表](../../%E7%BD%91%E5%85%B3%E8%B7%AF%E7%94%B1%E8%A1%A8-%E6%89%8B%E5%86%99.md "mem_gw") — 路由表')
    expect(await indexText(globalDir())).not.toContain('未确认')
  })
})

describe('维护点动作 ②：顶层非 active 文件搬 .archive/', () => {
  it('手改成 deleted 的文件搬进 .archive/，缺 deletedAt 用文件 mtime 补；superseded 同样搬但不补 deletedAt', async () => {
    const del = await writeMem(globalDir(), 'del.md', record({ id: 'mem_del', name: 'del', status: 'deleted' }))
    const edited = await touch(del, Date.now() - 2 * DAY)
    await writeMem(globalDir(), 'sup.md', record({ id: 'mem_sup', name: 'sup', status: 'superseded' }))
    await writeMem(globalDir(), 'live.md', record({ id: 'mem_live', name: 'live' }))
    const { table } = open()
    await table.maintain([globalDir()])
    expect(await mds(globalDir())).toEqual(['live.md'])
    expect(await mds(archiveOf(globalDir()))).toEqual(['del.md', 'sup.md'])
    const delFm = await frontmatter(join(archiveOf(globalDir()), 'del.md'))
    expect(delFm.deletedAt).toBe(iso(edited))
    expect(await frontmatter(join(archiveOf(globalDir()), 'sup.md'))).not.toHaveProperty('deletedAt')
    expect((await table.locate('mem_del', {}))!.record.deletedAt).toBe(Date.parse(iso(edited)))
  })

  it('.archive/ 里已有同名异 id 文件：追加 id 片段，两份都保留', async () => {
    const now = Date.now()
    await writeMem(archiveOf(globalDir()), '同名.md', record({ id: 'mem_old', name: '同名', content: '早先归档的', status: 'deleted', deletedAt: now }))
    await writeMem(globalDir(), '同名.md', record({ id: 'mem_new', name: '同名', content: '后来手改的', status: 'superseded' }))
    const { table } = open()
    await table.maintain([globalDir()])
    expect(await mds(globalDir())).toEqual([])
    expect(await mds(archiveOf(globalDir()))).toEqual([`同名-${'mem_new'.slice(-6)}.md`, '同名.md'].sort())
    expect(await readFile(join(archiveOf(globalDir()), '同名.md'), 'utf8')).toContain('早先归档的')
    expect((await table.locate('mem_new', {}))!.record.content).toBe('后来手改的')
  })

  it('.archive/ 里三个候选名都被别的 id 占着：这条留在顶层、本轮跳过，别的文件照常维护', async () => {
    const now = Date.now()
    const archive = archiveOf(globalDir())
    await writeMem(archive, '同名.md', record({ id: 'mem_o1', name: '同名', status: 'deleted', deletedAt: now }))
    await writeMem(archive, `同名-${'mem_new'.slice(-6)}.md`, record({ id: 'mem_o2', name: '同名', status: 'deleted', deletedAt: now }))
    await writeMem(archive, '同名-mem_new.md', record({ id: 'mem_o3', name: '同名', status: 'deleted', deletedAt: now }))
    const taken = await readFile(join(archive, '同名-mem_new.md'), 'utf8')
    await writeMem(globalDir(), '同名.md', record({ id: 'mem_new', name: '同名', status: 'deleted' }))
    await writeMem(globalDir(), '别的.md', record({ id: 'mem_other', name: '别的', status: 'deleted' }))
    const { table } = open()
    await table.maintain([globalDir()])
    expect(await mds(globalDir())).toEqual(['同名.md'])
    expect(await readFile(join(archive, '同名-mem_new.md'), 'utf8')).toBe(taken)
    expect(await mds(archive)).toContain('别的.md')
  })
})

describe('维护点动作 ③：.archive/ 里 deletedAt 超 14 天的物理删除', () => {
  it('判据是 deletedAt 不是 updatedAt：deletedAt 超期删并清召回统计行；updatedAt 很旧但 deletedAt 新的保留；superseded 不清', async () => {
    const now = Date.now()
    const old = now - DELETED_RETENTION_MS - DAY
    await writeMem(archiveOf(globalDir()), 'gone.md', record({ id: 'mem_gone', status: 'deleted', updatedAt: now, deletedAt: old }))
    await writeMem(archiveOf(globalDir()), 'fresh.md', record({ id: 'mem_fresh', status: 'deleted', updatedAt: old - 100 * DAY, deletedAt: now - DAY }))
    await writeMem(archiveOf(globalDir()), 'sup.md', record({ id: 'mem_sup', status: 'superseded', updatedAt: old - 100 * DAY }))
    const { table, stats } = open()
    await stats.put('mem_gone', { id: 'mem_gone', recallCount: 3, lastRecalledAt: now })
    await stats.put('mem_fresh', { id: 'mem_fresh', recallCount: 1, lastRecalledAt: now })
    await table.maintain([globalDir()])
    expect(await mds(archiveOf(globalDir()))).toEqual(['fresh.md', 'sup.md'])
    expect(await stats.get('mem_gone')).toBeUndefined()
    expect(await stats.get('mem_fresh')).toMatchObject({ recallCount: 1 })
  })

  it('过期清除时别层还有同 id 的在用副本：只删过期文件，召回统计行按 id 一行，留给在用那份', async () => {
    const now = Date.now()
    await writeMem(globalDir(), 'live.md', record({ id: 'mem_dup', name: '全局那份' }))
    await ensureDir(wsDir(), WS)
    await writeMem(archiveOf(wsDir()), 'old.md', wsRecord({ id: 'mem_dup', name: '项目那份', status: 'deleted', deletedAt: now - DELETED_RETENTION_MS - DAY }))
    const { table, stats } = open()
    await stats.put('mem_dup', { id: 'mem_dup', recallCount: 3, lastRecalledAt: now })
    await table.maintain([wsDir()])
    expect(await mds(archiveOf(wsDir()))).toEqual([])
    expect(await mds(globalDir())).toEqual(['live.md'])
    expect(await stats.get('mem_dup')).toMatchObject({ recallCount: 3 })
  })

  it('顶层的 deleted 文件不直接清：先搬进 .archive/（deletedAt 取 mtime），下次维护才按 deletedAt 计窗口', async () => {
    const now = Date.now()
    const path = await writeMem(globalDir(), 'top.md', record({ id: 'mem_top', status: 'deleted', updatedAt: now - 100 * DAY }))
    await touch(path, now - DELETED_RETENTION_MS - DAY)
    const { table } = open()
    await table.maintain([globalDir()])
    expect(await mds(globalDir())).toEqual([])
    expect(await mds(archiveOf(globalDir()))).toEqual(['top.md'])   // 本轮只搬家
    await table.maintain([globalDir()])
    expect(await mds(archiveOf(globalDir()))).toEqual([])            // mtime 补的 deletedAt 已超窗
  })
})

// 真实目录权限：顶层只留写和进入（0o311），列不出目录；.archive/、_index/ 和 MEMORY.md 照样能按路径读
describe.each([
  ['没有派生库', false],
  ['有派生库', true],
])('目录列不出时维护不清归档、不删召回统计、不重写索引（%s）', (_label, hasIndex) => {
  const indexes: DerivedIndex[] = []
  const locked: string[] = []
  afterEach(async () => {
    for (const dir of locked.splice(0)) await chmod(dir, 0o755)
    for (const index of indexes.splice(0)) index.close()
  })
  const openTable = (opts: Partial<ConstructorParameters<typeof FileTable>[0]> = {}) => {
    const index = hasIndex ? new DerivedIndex({ path: join(root, 'derived.sqlite'), log: { info() {}, warn() {}, error() {} } }) : undefined
    if (index !== undefined) indexes.push(index)
    return open({ ...(index === undefined ? {} : { index }), ...opts })
  }
  const lock = async (dir: string) => {
    await chmod(dir, 0o311)
    locked.push(dir)
  }
  const unlock = async (dir: string) => {
    await chmod(dir, 0o755)
    locked.splice(locked.indexOf(dir), 1)
  }

  it.skipIf(!canDenyAccess)('顶层列不出、归档可读：同 id 到期的归档副本不清，在用那份的召回统计留着；目录恢复后照常清', async () => {
    const now = Date.now()
    await writeMem(globalDir(), 'live.md', record({ id: 'mem_a', name: '在用那份' }))
    await writeMem(archiveOf(globalDir()), 'old.md', record({ id: 'mem_a', name: '归档那份', status: 'deleted', deletedAt: now - DELETED_RETENTION_MS - DAY }))
    const { table, stats } = openTable()
    await stats.put('mem_a', { id: 'mem_a', recallCount: 7, lastRecalledAt: now })
    await lock(globalDir())
    await table.maintain([globalDir()])
    expect(await mds(archiveOf(globalDir()))).toEqual(['old.md'])
    expect(await stats.get('mem_a')).toMatchObject({ recallCount: 7 })
    await unlock(globalDir())
    await table.maintain([globalDir()])
    expect(await mds(archiveOf(globalDir()))).toEqual([])
    expect(await stats.get('mem_a')).toMatchObject({ recallCount: 7 })
  })

  it('顶层列不出、索引可读：主题索引和 MEMORY.md 原样不动，很久未确认的计数不丢', async () => {
    await writeMem(globalDir(), 'old.md', record({ id: 'mem_a', name: '旧记忆' }))
    const { table } = openTable({ isStale: () => true })
    await table.maintain([globalDir()])
    const projection = await readFile(join(globalDir(), INDEX_FILE), 'utf8')
    const index = await indexText(globalDir())
    expect(projection).toContain('很久未确认')
    await lock(globalDir())
    expect(await writesDuring(() => table.maintain([globalDir()]))).toEqual([])
    expect(await readFile(join(globalDir(), INDEX_FILE), 'utf8')).toBe(projection)
    expect(await indexText(globalDir())).toBe(index)
  })

  it('按 id 找副本时别的作用域列不出、随后恢复：删召回统计只认找副本那一轮的结论，在用那份的统计留着', async () => {
    const now = Date.now()
    await writeMem(globalDir(), 'live.md', record({ id: 'mem_a', name: '全局在用那份' }))
    await ensureDir(wsDir(), WS)
    await writeMem(archiveOf(wsDir()), 'old.md', wsRecord({ id: 'mem_a', name: '项目归档那份', status: 'deleted', deletedAt: now - DELETED_RETENTION_MS - DAY }))
    const { table, stats } = openTable()
    await stats.put('mem_a', { id: 'mem_a', recallCount: 7, lastRecalledAt: now })
    // 只有第一次列 global 失败：按 id 找副本时列不出，之后再列就恢复了
    listFault.dir = globalDir()
    await table.maintain([wsDir()])
    expect(listFault.dir).toBeUndefined()
    expect(await mds(archiveOf(wsDir()))).toEqual([])
    expect(await stats.get('mem_a')).toMatchObject({ recallCount: 7 })
  })

  it('别的作用域列不出：这一层到期的归档照常清，召回统计留着（列不出的那一层里可能就有在用的同 id）', async () => {
    const now = Date.now()
    await writeMem(globalDir(), 'live.md', record({ id: 'mem_a', name: '全局在用那份' }))
    await ensureDir(wsDir(), WS)
    await writeMem(archiveOf(wsDir()), 'old.md', wsRecord({ id: 'mem_a', name: '项目归档那份', status: 'deleted', deletedAt: now - DELETED_RETENTION_MS - DAY }))
    const { table, stats } = openTable()
    await stats.put('mem_a', { id: 'mem_a', recallCount: 7, lastRecalledAt: now })
    await lock(globalDir())
    await table.maintain([wsDir()])
    expect(await mds(archiveOf(wsDir()))).toEqual([])
    expect(await stats.get('mem_a')).toMatchObject({ recallCount: 7 })
  })
})

describe('维护点动作 ④：手建 / 手编文件回写', () => {
  it('缺 id 补派生 id、缺 digest 只补基线不标手编、时间戳归一、缺省字段补齐；第二次维护零写入', async () => {
    const path = await writeRaw(wsDir(), 'hand.md', '---\nname: 手建\ntype: preference\ncreatedAt: 2026-07-01\n---\n\n手写正文\n', WS)
    const derived = deriveFileId(relative(root, path))
    const { table } = open()
    await table.maintain([wsDir()])
    const fm = await frontmatter(path)
    expect(fm.id).toBe(derived)
    expect(fm.digest).toBe(computeDigest('手建', '', '手写正文'))
    expect(fm).not.toHaveProperty('handEdited')
    expect(fm.createdAt).toBe('2026-07-01T00:00:00.000Z')
    expect(fm).toMatchObject({ tags: [], summary: '', status: 'active', confidence: 0.9 })
    expect(typeof fm.updatedAt).toBe('string')
    expect(typeof fm.lastConfirmedAt).toBe('string')
    const before = await treeEntries(root)
    expect(await writesDuring(() => table.maintain([wsDir()]))).toEqual([])
    expect(await treeEntries(root)).toEqual(before)
  })

  it('digest 存在且不匹配（正文被手改）→ 重算 digest、updatedAt 与 lastConfirmedAt 取 mtime、不写手改标记；再维护不再动', async () => {
    const original = record({ id: 'mem_e', name: '手编', content: '原文', summary: '摘要', ruledAt: [Date.parse('2026-06-01T00:00:00.000Z')] })
    const path = await writeMem(globalDir(), 'e.md', original)
    await writeFile(path, (await readFile(path, 'utf8')).replace('原文', '用户改过的正文'))
    const edited = await touch(path, Date.now() - 3 * DAY)
    const { table } = open()
    await table.maintain([globalDir()])
    const fm = await frontmatter(path)
    expect(fm).not.toHaveProperty('handEdited')
    expect(fm.digest).toBe(computeDigest('手编', '摘要', '用户改过的正文'))
    expect(fm.updatedAt).toBe(iso(edited))
    expect(fm.lastConfirmedAt).toBe(iso(edited))
    expect(fm.ruledAt).toEqual(['2026-06-01T00:00:00.000Z', iso(edited)])
    expect(fm.createdAt).toBe(iso(original.createdAt))   // createdAt 不动
    const hit = (await table.locate('mem_e', {}))!.record
    expect(hit.updatedAt).toBe(Date.parse(iso(edited)))
    const before = await treeEntries(root)
    expect(await writesDuring(() => table.maintain([globalDir()]))).toEqual([])
    expect(await treeEntries(root)).toEqual(before)
  })

  it('编辑器手改正文时在开头加了 BOM：按手改处理，维护后内容和字段都在、文件不再带 BOM；再维护不再动', async () => {
    const original = record({ id: 'mem_bom', name: '记事本改的', content: '原文', summary: '摘要', tags: ['甲'] })
    const path = await writeMem(globalDir(), 'bom.md', original)
    await writeFile(path, `\uFEFF${(await readFile(path, 'utf8')).replace('原文', '改过的正文')}`)
    const { table } = open()
    await table.maintain([globalDir()])
    expect(await mds(globalDir())).toEqual(['bom.md'])
    expect((await table.locate('mem_bom', {}))!.record).toMatchObject({ name: '记事本改的', content: '改过的正文', summary: '摘要', tags: ['甲'], createdAt: original.createdAt })
    expect((await readFile(path, 'utf8')).startsWith('---\n')).toBe(true)
    expect(await writesDuring(() => table.maintain([globalDir()]))).toEqual([])
  })

  it('frontmatter 含保留键的手写文件不回写：键和值原样留着，读取照常报保留键说明', async () => {
    // content 键的值只在 frontmatter 里，回写会把这段文字丢掉；scope 键留着，用户才看得到「已忽略」的提醒
    const raw = '---\nname: 手写\ntype: preference\nscope: global\ncontent: 只写在键里的一句\n---\n\n正文\n'
    const path = await writeRaw(wsDir(), 'hand.md', raw, WS)
    const { table } = open()
    await table.create(wsRecord({ id: 'mem_n', name: '无关的' }))
    await table.update('mem_n', {}, r => ({ ...r, status: 'deleted', deletedAt: Date.now() }))
    await table.maintain([wsDir()])
    expect(await readFile(path, 'utf8')).toBe(raw)
    const { records, directoryNotes } = await table.readScope([wsDir()])
    expect(records.map(r => r.record.name)).toEqual(['手写'])
    expect(directoryNotes.map(n => [n.code, n.path])).toEqual([['reserved-keys', path]])
    expect(await indexText(wsDir())).toContain('手写')
  })

  it('.archive/ 里含保留键的文件照常回写：保留键去掉，active 归一成 deleted', async () => {
    const path = await writeRaw(archiveOf(wsDir()), 'hand.md', '---\nname: 归档的手写\ntype: preference\nscope: global\n---\n\n正文\n')
    // 没有 deletedAt 的归档文件按 mtime 算保留期：mtime 跟测试时钟走，平移时钟下也不会被当成过期清掉
    await utimes(path, new Date(), new Date())
    await ensureDir(wsDir(), WS)
    const { table } = open()
    await table.maintain([wsDir()])
    const fm = await frontmatter(path)
    expect(fm).not.toHaveProperty('scope')
    expect(fm.status).toBe('deleted')
  })

  it('插件自己写出的文件在稳态下零写入：维护点没有写调用、目录项不变', async () => {
    const { table } = open()
    await table.create(wsRecord({ id: 'mem_w1', name: '一', tags: ['a', 'b'], summary: '摘要', content: '多行\n正文' }))
    await table.create(record({ id: 'mem_g1', name: '二', validTo: Date.now() + DAY, supersedes: ['mem_x'], globalCandidate: true }))
    await table.update('mem_w1', {}, r => ({ ...r, status: 'deleted', updatedAt: Date.now() }))
    await expectOnlyIndexWritten(() => table.maintain([globalDir(), wsDir()]))
  })
})

describe('维护点回写带着委派块', () => {
  it('手写的委派块（缺 digest 触发回写）：回写后文件里仍在，读回仍是待确认；第二次维护零写入', async () => {
    const path = await writeRaw(globalDir(), 'sub.md',
      '---\nname: 子级写的\ntype: preference\ndelegation:\n  sessionId: child\n  depth: 1\n  parentSessionId: main\n---\n\n正文\n')
    const { table } = open()
    await table.maintain([globalDir()])
    const fm = await frontmatter(path)
    expect(fm.digest).toBe(computeDigest('子级写的', '', '正文'))
    expect(fm.delegation).toEqual({ sessionId: 'child', depth: 1, parentSessionId: 'main' })
    const hit = (await table.locate(fm.id as string, {}))!.record
    expect(isPendingDelegated(hit)).toBe(true)
    const before = await treeEntries(root)
    expect(await writesDuring(() => table.maintain([globalDir()]))).toEqual([])
    expect(await treeEntries(root)).toEqual(before)
  })

  it('插件写出的带 reviewed 的记录：update 保留整块，稳态零写入', async () => {
    const delegation = { sessionId: 'child', depth: 2, parentSessionId: 'mid', rootSessionId: 'main', reviewed: { by: 'main' as const, at: 1_700_000_100_000 } }
    const { table } = open()
    await table.create(record({ id: 'mem_d', delegation }))
    await table.update('mem_d', {}, r => ({ ...r, content: '改写', updatedAt: Date.now() }))
    expect((await table.locate('mem_d', {}))!.record.delegation).toEqual(delegation)
    await expectOnlyIndexWritten(() => table.maintain([globalDir()]))
  })
})

describe('维护点动作 ④：旧版本写的有效期改写成本机时间', () => {
  // 旧版本把 validFrom / validTo 写成 UTC 毫秒 ISO，毫秒可以不在整分钟上；现在写本机时间 YYYY-MM-DD HH:mm。
  // 迁移就是维护点的重新 encode 回写：validTo 进到下一分钟、validFrom 退到本分钟（有效期只会变长）。
  const minute = new Date(2099, 10, 5, 18, 0).getTime()
  const legacy = (r: MemoryRecord) => encodeRecord(r, {})
    .replace(/^validFrom: .*$/m, `validFrom: ${iso(r.validFrom!)}`)
    .replace(/^validTo: .*$/m, `validTo: ${iso(r.validTo!)}`)
  const converted = (r: MemoryRecord) => encodeRecord(r, {})
    .replace(/^validFrom: .*$/m, 'validFrom: 2099-11-01 09:30')
    .replace(/^validTo: .*$/m, 'validTo: 2099-11-05 18:01')
  const old = (partial: Partial<MemoryRecord>) => record({
    validFrom: new Date(2099, 10, 1, 9, 30).getTime() + 45_000, validTo: minute + 123, ...partial,
  })

  it('顶层与 .archive/ 的旧文件：只改这两行，其余逐字节不动（时间戳、digest、正文）、不标手编；第二次维护零写入', async () => {
    const top = old({ id: 'mem_top', name: '冻结期', content: '冻结期内不发版\n第二行' })
    const archived = old({ id: 'mem_arc', name: '旧冻结期', status: 'deleted', deletedAt: Date.now() - DAY })
    const topPath = await writeRaw(wsDir(), '冻结期.md', legacy(top), WS)
    const arcPath = await writeRaw(archiveOf(wsDir()), '旧冻结期.md', legacy(archived))
    const { table } = open()
    await table.maintain([wsDir()])
    expect(await readFile(topPath, 'utf8')).toBe(converted(top))
    expect(await readFile(arcPath, 'utf8')).toBe(converted(archived))
    const fm = await frontmatter(topPath)
    expect(fm).not.toHaveProperty('handEdited')
    expect(fm.updatedAt).toBe(iso(top.updatedAt))
    expect(fm.lastConfirmedAt).toBe(iso(top.lastConfirmedAt))
    expect(fm.digest).toBe(computeDigest(top.name, top.summary, top.content))
    const before = await treeEntries(root)
    expect(await writesDuring(() => table.maintain([wsDir()]))).toEqual([])
    expect(await treeEntries(root)).toEqual(before)
  })

  it('转换前后读到的值相同：旧文件读出来就按同样规则取整，转换不改变任何读方看到的有效期', async () => {
    const path = await writeRaw(wsDir(), '冻结期.md', legacy(old({ id: 'mem_top', name: '冻结期' })), WS)
    const { table } = open()
    const before = (await table.locate('mem_top', {}))!.record
    expect(before).toMatchObject({ validFrom: new Date(2099, 10, 1, 9, 30).getTime(), validTo: minute + 60_000 })
    await table.maintain([wsDir()])
    expect(await readFile(path, 'utf8')).toContain('\nvalidTo: 2099-11-05 18:01\n')
    expect((await table.locate('mem_top', {}))!.record).toEqual(before)
  })

  it('转换本身不算手改（updatedAt 不动）；转换之后手改正文，维护点照样把 updatedAt 取 mtime', async () => {
    const path = await writeRaw(wsDir(), '冻结期.md', legacy(old({ id: 'mem_top', name: '冻结期', content: '原文' })), WS)
    const { table } = open()
    const converted = (await table.locate('mem_top', {}))!.record.updatedAt
    await table.maintain([wsDir()])
    expect((await table.locate('mem_top', {}))!.record.updatedAt).toBe(converted)
    await writeFile(path, (await readFile(path, 'utf8')).replace('原文', '用户改过的正文'))
    const edited = await touch(path, Date.now() - DAY)
    await table.maintain([wsDir()])
    expect((await frontmatter(path)).updatedAt).toBe(iso(edited))
    expect(await readFile(path, 'utf8')).not.toContain('handEdited')
  })
})

// 本机写法 YYYY-MM-DD HH:mm 读回来不等于原值时（9999 年末向上取整越界、0001 年、夏令时回拨那一小时、
// 历史上偏移不是整分钟的时区），改写 UTC ISO：文件始终读得回来，validTo 不提前、validFrom 不推后，再维护零写入。
describe.each(['Asia/Shanghai', 'UTC', 'America/New_York', 'Africa/Monrovia'])('维护点转换有效期的边界（时区 %s）', (zone) => {
  const saved = process.env.TZ
  beforeEach(() => { process.env.TZ = zone })
  afterEach(() => { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved })

  const cases: Array<[string, 'validFrom' | 'validTo', string]> = [
    ['9999 年末 ISO', 'validTo', '9999-12-31T23:59:59.999Z'],
    ['9999 年末数字毫秒', 'validTo', '253402300799999'],
    ['0001 年', 'validFrom', '0001-01-01T00:00:00Z'],
    ['纽约夏令时回拨的那一小时', 'validTo', '2026-11-01T06:30:00Z'],
    ['上海 1901 年前（地方平时）', 'validFrom', '1850-06-01T00:00:00Z'],
    ['蒙罗维亚 1972 年前（偏移不是整分钟）', 'validFrom', '1960-06-01T00:00:00Z'],
    ['蒙罗维亚 1972 年前的截止', 'validTo', '1960-06-01T00:00:30Z'],
    ['平常的值', 'validTo', '2099-11-05T10:00:00.123Z'],
  ]

  it.each(cases)('%s（%s）：维护后读得回来、不提前过期，再维护零写入', async (_label, key, value) => {
    const raw = /^\d+$/.test(value) ? Number(value) : Date.parse(value)
    const path = await writeRaw(globalDir(), 'edge.md', `---\nid: mem_edge\nname: 边界\ntype: knowledge\ncreatedAt: 2026-01-01T00:00:00.000Z\nupdatedAt: 2026-01-01T00:00:00.000Z\nlastConfirmedAt: 2026-01-01T00:00:00.000Z\n${key}: ${value}\n---\n\n正文\n`)
    const { table } = open()
    const read = async () => {
      const r = await table.readScope([globalDir()])
      expect(r.quarantined).toEqual([])
      return r.records[0]!.record[key]!
    }
    const before = await read()
    if (key === 'validTo') expect(before).toBeGreaterThanOrEqual(raw)
    else expect(before).toBeLessThanOrEqual(raw)
    await table.maintain([globalDir()])
    expect(await read()).toBe(before)
    const text = await readFile(path, 'utf8')
    await table.maintain([globalDir()])
    expect(await readFile(path, 'utf8')).toBe(text)
  })

  it('当代的本机时间照旧写成 YYYY-MM-DD HH:mm', async () => {
    const path = await writeMem(globalDir(), 'now.md', record({ id: 'mem_now', validFrom: new Date(2026, 9, 29, 9, 30).getTime(), validTo: new Date(2026, 11, 31, 18, 0).getTime() }))
    const { table } = open()
    await table.maintain([globalDir()])
    const text = await readFile(path, 'utf8')
    expect(text).toContain('\nvalidFrom: 2026-10-29 09:30\n')
    expect(text).toContain('\nvalidTo: 2026-12-31 18:00\n')
  })
})

describe('维护点动作 ⑤：陈旧 tmp 清理', () => {
  it('写入进程已退出、超 60 秒的残留被删；本进程的残留与写入进程已退出的新鲜残留不动', async () => {
    const gone = exitedPid()
    await writeMem(globalDir(), 'a.md', record({ id: 'mem_a' }))
    const own = await writeRaw(globalDir(), `a.md.tmp-${process.pid}-mine`, '自家残留')
    const fresh = await writeRaw(archiveOf(globalDir()), `b.md.tmp-${gone}-fresh`, '他人刚写')
    // 新鲜、陈旧都相对文件系统记下的 mtime 算，不假定 Date.now() 与文件系统时钟一致
    const at = (await stat(fresh)).mtimeMs
    const stale = await writeRaw(globalDir(), `c.md.tmp-${gone}-stale`, '他人陈旧')
    await touch(stale, at - 120_000)
    // 本进程的残留也放旧：本进程活着，放多久都不删
    await touch(own, at - 120_000)
    const { table } = open({ now: () => at })
    await table.maintain([globalDir()])
    expect((await readdir(globalDir())).filter(n => n.includes('.tmp-'))).toEqual([`a.md.tmp-${process.pid}-mine`])
    expect((await readdir(archiveOf(globalDir()))).filter(n => n.includes('.tmp-'))).toEqual([`b.md.tmp-${gone}-fresh`])
  })
})

describe('维护点的边界', () => {
  it('过期（validTo 已过）的 active 文件不搬家：留在顶层、不重写，索引里照样有一行', async () => {
    const path = await writeMem(globalDir(), 'exp.md', record({ id: 'mem_exp', name: '过期', validTo: Date.now() - DAY }))
    await writeMem(globalDir(), 'live.md', record({ id: 'mem_live', name: '有效' }))
    const { table } = open()
    expect(writesUnder(await writesDuring(() => table.maintain([globalDir()])), path)).toEqual([])
    expect(await mds(globalDir())).toEqual(['exp.md', 'live.md'])
    expect(await indexedIds(globalDir())).toEqual(['mem_live', 'mem_exp'])
  })

  it('只动给定目录：维护 global 时 workspace 目录一字不动', async () => {
    await writeMem(globalDir(), 'd.md', record({ id: 'mem_d', status: 'deleted' }))
    await writeMem(wsDir(), 'wd.md', wsRecord({ id: 'mem_wd', status: 'deleted' }), WS)
    await writeRaw(wsDir(), INDEX_FILE, '# 手改\n')
    const before = await treeEntries(wsDir())
    const { table } = open()
    expect(writesUnder(await writesDuring(() => table.maintain([globalDir()])), wsDir())).toEqual([])
    expect(await mds(archiveOf(globalDir()))).toEqual(['d.md'])
    expect(await treeEntries(wsDir())).toEqual(before)
  })

  it('.archive/ 里 status 仍为 active 的文件按位置归一成 deleted（deletedAt 取 mtime），不搬回顶层', async () => {
    const path = await writeMem(archiveOf(globalDir()), 'x.md', record({ id: 'mem_x', name: 'x' }))
    const moved = await touch(path, Date.now() - DAY)
    const { table } = open()
    await table.maintain([globalDir()])
    expect(await mds(globalDir())).toEqual([])
    expect(await mds(archiveOf(globalDir()))).toEqual(['x.md'])
    expect(await frontmatter(path)).toMatchObject({ status: 'deleted', deletedAt: iso(moved) })
    expect(await indexedIds(globalDir())).toEqual([])
  })

  it('维护点本身不删同 id 副本：两份都在，索引里只有一行', async () => {
    await writeMem(globalDir(), 'dup-a.md', record({ id: 'mem_dup', name: '重复', updatedAt: 100 }))
    await writeMem(globalDir(), 'dup-b.md', record({ id: 'mem_dup', name: '重复', updatedAt: 200 }))
    const { table } = open()
    await table.maintain([globalDir()])
    expect(await mds(globalDir())).toEqual(['dup-a.md', 'dup-b.md'])
    expect(await indexedIds(globalDir())).toEqual(['mem_dup'])
    expect(await projectedCount(globalDir())).toBe(1)
  })
})

describe('同 id 重复副本只在写该 id 时清理', () => {
  it('put 后可见集合（global + 该记录的 workspace 目录，含 .archive/）内的其余副本被删，其他项目的副本不动', async () => {
    const now = Date.now()
    await writeMem(wsDir(), 'cur.md', wsRecord({ id: 'mem_c', content: '当前', updatedAt: now - 1 }), WS)
    await writeMem(globalDir(), 'cur-g.md', record({ id: 'mem_c', content: 'global 副本', updatedAt: now - 2 }))
    await writeMem(archiveOf(wsDir()), 'cur-old.md', wsRecord({ id: 'mem_c', content: '归档副本', status: 'deleted', updatedAt: now - 3, deletedAt: now }))
    const other = await writeMem(wsDir(OTHER), 'cur.md', wsRecord({ id: 'mem_c', content: '别的项目', updatedAt: now - 4 }, OTHER), OTHER)
    await writeMem(globalDir(), 'bystander.md', record({ id: 'mem_by', updatedAt: 100 }))
    await writeMem(globalDir(), 'bystander-2.md', record({ id: 'mem_by', updatedAt: 200 }))
    const { table } = open()
    // put 带 workspacePath：一级定位 global + 本项目目录，取舍到 updatedAt 最新的本项目那份
    await table.put(wsRecord({ id: 'mem_c', content: '改过', updatedAt: now }), { workspacePath: WS })
    expect(await mds(wsDir())).toEqual(['cur.md'])
    expect(await mds(archiveOf(wsDir()))).toEqual([])
    expect(await mds(globalDir())).toEqual(['bystander-2.md', 'bystander.md'])   // 别的 id 的副本不动
    expect(await readFile(other, 'utf8')).toContain('别的项目')
    expect((await table.locate('mem_c', { workspacePath: WS }))!.record.content).toBe('改过')
  })
})

describe('快照冻结是维护点', () => {
  function harness() {
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
    const table = new FileTable({ root, stats: sidecar.recallStats })
    const store = new MemoryStore(table, undefined, sidecar.recallStats)
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const cache = new SnapshotCache({ store, registry, budget: 4000, memoryRoot: root, log })
    const assemble = async (ws: string | undefined) => {
      const s = {}
      cache.setWorkspacePath(s, ws)
      return cache.assemble(s)
    }
    return { table, store, cache, log, assemble }
  }

  it('手改 status 为 deleted 的文件在冻结后进 .archive/ 且带 deletedAt；索引跟上，手改的 MEMORY.md 按索引重新生成', async () => {
    await writeMem(wsDir(), 'gone.md', wsRecord({ id: 'mem_gone', name: '手删', status: 'deleted' }), WS)
    await writeMem(wsDir(), 'live.md', wsRecord({ id: 'mem_live', name: '有效', content: '有效 正文' }))
    await writeRaw(wsDir(), INDEX_FILE, '# 我手动改过的索引，别动\n私货\n')
    await writeRaw(globalDir(), INDEX_FILE, '# 另一个手改索引\n')
    const h = harness()
    const text = await h.assemble(WS)
    expect(text).toContain('有效 正文')
    expect(await mds(wsDir())).toEqual(['live.md'])
    expect(await mds(archiveOf(wsDir()))).toEqual(['gone.md'])
    expect(await frontmatter(join(archiveOf(wsDir()), 'gone.md'))).toHaveProperty('deletedAt')
    expect(await readFile(join(wsDir(), INDEX_FILE), 'utf8')).not.toContain('私货')
    expect(await indexedIds(wsDir())).toEqual(['mem_live'])
    expect(await projectedCount(wsDir())).toBe(1)
    const globalProjection = await readFile(join(globalDir(), INDEX_FILE), 'utf8')
    expect(globalProjection.startsWith(PROJECTION_NOTE)).toBe(true)
    expect(globalProjection).not.toContain('另一个手改索引')
    expect(await indexedIds(globalDir())).toEqual([])
  })

  it('会话没有 workspace（解析为 undefined）时只维护 global，workspace 目录不动', async () => {
    await writeMem(globalDir(), 'gd.md', record({ id: 'mem_gd', status: 'deleted' }))
    await writeMem(wsDir(), 'wd.md', wsRecord({ id: 'mem_wd', status: 'deleted' }), WS)
    const before = await treeEntries(wsDir())
    const h = harness()
    expect(writesUnder(await writesDuring(() => h.assemble(undefined)), wsDir())).toEqual([])
    expect(await mds(archiveOf(globalDir()))).toEqual(['gd.md'])
    expect(await treeEntries(wsDir())).toEqual(before)
  })

  it('维护失败只记日志，注入文本照常返回并冻结', async () => {
    await writeMem(wsDir(), 'live.md', wsRecord({ id: 'mem_live', name: '有效', content: '有效 正文' }), WS)
    // 手建文件缺 digest，维护点要回写它；回写的 rename 失败让这次维护失败
    const hand = await writeRaw(wsDir(), 'hand.md', '---\nname: 手建\ntype: preference\n---\n\n手写\n')
    renameFault.when = to => to === hand
    const h = harness()
    const s = {}
    h.cache.setWorkspacePath(s, WS)
    const text = await h.cache.assemble(s)
    expect(text).toContain('有效 正文')
    expect(renameFault.when).toBeUndefined()   // 故障确实在维护点回写时触发
    expect(h.cache.injectedCore(s)).toBeDefined()
    expect(h.log.error).toHaveBeenCalledTimes(1)
    expect(h.log.error.mock.calls[0]![1]).toMatchObject({ code: 'ENOSPC' })   // 记下的就是注入的那次失败
  })
})

describe('memory_health 纯读', () => {
  it('真实目录里有待搬家的 deleted、手改的 MEMORY.md、手建文件：单层与全库体检不写记忆目录（.state/ 除外）、目录项不变', async () => {
    await writeMem(wsDir(), 'gone.md', wsRecord({ id: 'mem_gone', status: 'deleted' }), WS)
    await writeRaw(wsDir(), 'hand.md', '---\nname: 手建\ntype: preference\n---\n\n手写\n')
    await writeRaw(wsDir(), INDEX_FILE, '# 手改\n')
    await writeMem(globalDir(), 'g.md', record({ id: 'mem_g' }))
    await writeRaw(globalDir(), INDEX_FILE, '# 手改\n')
    const before = await treeEntries(root)
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats }), undefined, sidecar.recallStats)
    const deps = {
      store, registry, decisions: new PendingDecisionsStore(sidecar.pending, sidecar.lock), cache: sidecar.scanCache,
      thresholds: resolveHealthThresholds('normal'), host: { contextOf: async () => ({ workspacePath: WS }) },
    }
    const writes = await writesDuring(async () => {
      expect((await executeHealth({}, deps, fakeExec())).kind).toBe('single')
      expect((await executeHealth({ scope: 'all' }, deps, fakeExec())).kind).toBe('checkup')
    })
    expect(writes.filter(c => !c.includes(join(root, STATE_DIR)))).toEqual([])
    expect(await treeEntries(root)).toEqual(before)
  })
})

describe('待决账本成员只在仅剩归档的目录里', () => {
  it('prereadScopes 对 pending 的成员按 id 定位，crossScopeConflicts 不漏', async () => {
    const now = Date.now()
    await writeMem(globalDir(), 'g1.md', record({ id: 'mem_g1' }))
    await writeMem(wsDir(WS), 'a.md', wsRecord({ id: 'mem_a' }), WS)
    // proj-o 只剩归档：不进体检清单，但它的记录仍是待决条目的一方
    await writeMem(archiveOf(wsDir(OTHER)), 'b.md', wsRecord({ id: 'mem_b', status: 'deleted', deletedAt: now }, OTHER), OTHER)
    await writeFile(join(wsDir(OTHER), WORKSPACE_MARKER), OTHER + '\n')
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats }), undefined, sidecar.recallStats)
    const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
    await decisions.upsert({ memoryIds: ['mem_g1', 'mem_a'], summary: '' }, now)
    await decisions.upsert({ memoryIds: ['mem_g1', 'mem_b'], summary: '' }, now)
    const data = await prereadScopes({ store, decisions, cache: sidecar.scanCache }, [{ kind: 'global' }, { kind: 'workspace', workspacePath: WS }])
    expect(data.byId.get('mem_b')?.status).toBe('deleted')
    const conflicts = crossScopeConflicts(data)
    expect(conflicts.map(c => [c.globalId, c.workspaces])).toEqual([['mem_g1', [WS, OTHER]]])
  })
})
