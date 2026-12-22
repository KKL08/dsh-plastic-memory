import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { FileVersionHistory, STATE_CHANGE_VERSION, type HistoryLayer, type HistoryVersion } from '../../src/storage/history.ts'
import { TMP_STALE_MS, isAbandonedTmp } from '../../src/storage/stale-tmp.ts'
import { INDEX_DIR, INDEX_TOPICS_DIR } from '../../src/storage/index-store.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, HISTORY_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import type { RootLock } from '../../src/root-lock.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { exitedPid, livePid } from '../helpers/pids.ts'

// 维护时清原子写的临时文件：只清确认遗弃的（锁跨进程有效、写入进程已不在、放了超过 60 秒），别人还在写的不碰。
// 进程边界：文件系统。hold 设了就让下一次改名到匹配路径的 rename 先停住、跑完 during 再改名（写到改名之前停住）。

// denied 里的目录 readdir 报权限错，deniedFrom 里的目录从第 n 次列起报权限错；listed 记下每次 readdir 的路径（看有没有为找归属把全库读一遍）。
// ghosts 里的目录列出来时排在最前面多几个名字（列完之后、处理之前就被删掉的文件）；vanishOnRead 里的文件一读就先被删掉。
const hold = vi.hoisted(() => ({ when: undefined as undefined | ((to: string) => boolean), during: undefined as undefined | (() => Promise<void>) }))
const fsTrace = vi.hoisted(() => ({
  denied: new Set<string>(), deniedFrom: new Map<string, number>(), counts: new Map<string, number>(), listed: [] as string[],
  ghosts: new Map<string, string[]>(), vanishOnRead: new Set<string>(),
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const rename = async (...args: Parameters<typeof actual.rename>) => {
    if (hold.when?.(String(args[1]))) {
      hold.when = undefined
      await hold.during?.()
    }
    return actual.rename(...args)
  }
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    const path = String(args[0])
    fsTrace.listed.push(path)
    const count = (fsTrace.counts.get(path) ?? 0) + 1
    fsTrace.counts.set(path, count)
    if (fsTrace.denied.has(path) || count >= (fsTrace.deniedFrom.get(path) ?? Infinity)) throw Object.assign(new Error('EACCES: injected failure, readdir'), { code: 'EACCES' })
    const names = await (actual.readdir as (...a: unknown[]) => Promise<unknown>)(...args)
    return args[1] === undefined && fsTrace.ghosts.has(path) ? [...fsTrace.ghosts.get(path)!, ...(names as string[])] : names
  }) as typeof actual.readdir
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (fsTrace.vanishOnRead.delete(String(args[0]))) await actual.rm(String(args[0]))
    return actual.readFile(...args)
  }) as typeof actual.readFile
  return { ...actual, rename, readdir, readFile }
})

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const GLOBAL = { kind: 'global' } as const

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-stale-tmp-')) })
afterEach(async () => {
  hold.when = undefined
  hold.during = undefined
  fsTrace.denied.clear()
  fsTrace.deniedFrom.clear()
  fsTrace.counts.clear()
  fsTrace.listed.length = 0
  fsTrace.ghosts.clear()
  fsTrace.vanishOnRead.clear()
  await rm(root, { recursive: true, force: true })
})

const globalDir = () => join(root, GLOBAL_DIR)
/** 锁：isExclusive 为假是降级成只在进程内有效（这里连进程内也不排队，两个实例可以同时在段里）。 */
const lockOf = (isExclusive: boolean): RootLock => ({ run: fn => fn(), isExclusive: () => isExclusive })
function open(opts: { isExclusive: boolean; now?: () => number }) {
  return new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, lock: lockOf(opts.isExclusive), ...(opts.now !== undefined ? { now: opts.now } : {}) })
}
const tmpsIn = async (dir: string) => (await readdir(dir)).filter(n => n.includes('.tmp-')).sort()

/** 放一个临时文件，返回它的 mtime（新鲜、陈旧都相对文件系统记下的 mtime 算，不假定 Date.now() 与文件系统时钟一致）。 */
async function placeTmp(dir: string, name: string): Promise<number> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, name), '残留')
  return (await stat(join(dir, name))).mtimeMs
}

describe('维护清临时文件', () => {
  it('同进程两个实例都降级：A 写到改名之前停住，B 跑维护，A 的临时文件还在，A 写成新正文', async () => {
    const a = open({ isExclusive: false })
    const b = open({ isExclusive: false })
    await a.create(record({ id: 'mem_a', name: 'alpha', content: '旧正文' }))
    const path = (await a.locate('mem_a', GLOBAL))!.filePath
    let during: string[] = []
    hold.when = to => to === path
    hold.during = async () => {
      await b.maintain([globalDir()])
      during = await tmpsIn(globalDir())
    }
    await a.update('mem_a', GLOBAL, r => ({ ...r, content: '新正文' }))
    expect(during).toHaveLength(1)
    expect(await readFile(path, 'utf8')).toContain('新正文')
  })

  it('同进程两个实例、只有写入方 A 降级、清理方 B 锁正常：A 停住超过 60 秒，B 跑维护，A 的写入照样成功', async () => {
    const a = open({ isExclusive: false })
    await a.create(record({ id: 'mem_a', name: 'alpha', content: '旧正文' }))
    const path = (await a.locate('mem_a', GLOBAL))!.filePath
    let during: string[] = []
    hold.when = to => to === path
    hold.during = async () => {
      const [tmp] = await tmpsIn(globalDir())
      const mtime = (await stat(join(globalDir(), tmp!))).mtimeMs
      await open({ isExclusive: true, now: () => mtime + 61_000 }).maintain([globalDir()])
      during = await tmpsIn(globalDir())
    }
    await a.update('mem_a', GLOBAL, r => ({ ...r, content: '新正文' }))
    expect(during).toHaveLength(1)
    expect(await readFile(path, 'utf8')).toContain('新正文')
  })

  it.each([
    ['顶层', () => globalDir()],
    ['.archive/', () => join(globalDir(), ARCHIVE_DIR)],
    ['索引目录', () => join(globalDir(), INDEX_DIR)],
    ['topics/', () => join(globalDir(), INDEX_DIR, INDEX_TOPICS_DIR)],
  ])('%s：别的 pid 活着、放了超过 60 秒不删；pid 已不在、超过 60 秒、锁正常就删', async (_level, dirOf) => {
    const table = open({ isExclusive: true })
    await table.create(record({ id: 'mem_a', name: 'alpha' }))
    await table.maintain([globalDir()])
    const dir = dirOf()
    const alive = `x.md.tmp-${livePid()}-alive1`
    const gone = `y.md.tmp-${exitedPid()}-gone1`
    const mtime = await placeTmp(dir, alive)
    await placeTmp(dir, gone)
    await utimes(join(dir, gone), new Date(mtime), new Date(mtime))
    await open({ isExclusive: true, now: () => mtime + 61_000 }).maintain([globalDir()])
    expect(await tmpsIn(dir)).toEqual([alive])
  })

  it('名字像临时文件的符号链接（指向旧文件）和目录：写入进程已不在、放了超过 60 秒，维护后都还在', async () => {
    const gone = exitedPid()
    const mtime = await placeTmp(join(root, 'outside'), 'old.txt')
    await mkdir(globalDir(), { recursive: true })
    const link = `z.md.tmp-${gone}-link1`
    const dir = `w.md.tmp-${gone}-dir1`
    await symlink(join(root, 'outside', 'old.txt'), join(globalDir(), link))
    await mkdir(join(globalDir(), dir))
    await utimes(join(globalDir(), dir), new Date(mtime), new Date(mtime))
    await open({ isExclusive: true, now: () => mtime + 61_000 }).maintain([globalDir()])
    expect(await tmpsIn(globalDir())).toEqual([dir, link].sort())
    expect(await readlink(join(globalDir(), link))).toBe(join(root, 'outside', 'old.txt'))
  })

  it('降级的实例这一轮不清写入进程已不在的陈旧残留，换成锁正常的实例后清掉', async () => {
    const name = `y.md.tmp-${exitedPid()}-gone1`
    const mtime = await placeTmp(globalDir(), name)
    await open({ isExclusive: false, now: () => mtime + 61_000 }).maintain([globalDir()])
    expect(await tmpsIn(globalDir())).toEqual([name])
    await open({ isExclusive: true, now: () => mtime + 61_000 }).maintain([globalDir()])
    expect(await tmpsIn(globalDir())).toEqual([])
  })
})

/** 两层历史：a 是源头，b 是目标（目标里这条记忆的历史目录已经在，搬移走逐个处理的路子）。 */
const V1 = '20261124T000000000Z'
const V2 = '20261125T000000000Z'
const layerAt = (name: string): HistoryLayer => ({ dir: join(root, name), loc: { scope: 'global' } })
const historyDir = (layer: HistoryLayer, id = 'mem_x') => join(layer.dir, HISTORY_DIR, id)
const version = (versionId: string, content: string, id = 'mem_x'): HistoryVersion =>
  ({ versionId, record: record({ id, content }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [] })
/** 临时文件统一拨到这个 mtime；判定的时钟在它之后 61 秒。 */
const TMP_AT = 1_700_000_000_000
const judge = (isExclusive = true) => (name: string, mtimeMs: number) => isAbandonedTmp(name, mtimeMs, isExclusive, TMP_AT + TMP_STALE_MS + 1_000)
async function placeAged(dir: string, name: string, text = '写到一半'): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, name), text)
  await utimes(join(dir, name), new Date(TMP_AT), new Date(TMP_AT))
}
const exists = (path: string) => lstat(path).then(() => true, () => false)
const contents = async (layer: HistoryLayer, history: FileVersionHistory) => (await history.list(layer, 'mem_x')).versions.map(v => v.record.content).sort()

describe('搬历史（目标层已有这条记忆的历史）', () => {
  let history: FileVersionHistory
  let a: HistoryLayer
  let b: HistoryLayer
  beforeEach(async () => {
    history = new FileVersionHistory()
    a = layerAt('a')
    b = layerAt('b')
    await history.write(a, version(V1, '源头那版'))
    await history.write(b, version(V2, '目标原有的'))
  })

  it('别的进程正在写的历史临时文件不删不搬，源目录留着；那个进程随后改名成功，写成的版本留在源目录', async () => {
    const tmp = `${V2}.md.tmp-${livePid()}-alive1`
    await placeAged(historyDir(a), tmp)
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
    expect(await readdir(historyDir(a))).toEqual([tmp])
    expect(await readdir(historyDir(b))).not.toContain(tmp)
    await rename(join(historyDir(a), tmp), join(historyDir(a), `${V2}.md`))
    expect(await readdir(historyDir(a))).toEqual([`${V2}.md`])
  })

  it('写入进程已不在、放了超过 60 秒、锁正常的临时文件删掉，源目录随之删掉', async () => {
    await placeAged(historyDir(a), `${V2}.md.tmp-${exitedPid()}-gone1`)
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
    expect(await exists(historyDir(a))).toBe(false)
  })

  it('锁降级时，写入进程已不在的陈旧临时文件也留着', async () => {
    const tmp = `${V2}.md.tmp-${exitedPid()}-gone1`
    await placeAged(historyDir(a), tmp)
    await history.move(a.dir, b.dir, 'mem_x', judge(false))
    expect(await readdir(historyDir(a))).toEqual([tmp])
  })

  it('不认识的文件、目标里没有同名：搬到目标，内容不变，源里没有了', async () => {
    await writeFile(join(historyDir(a), 'notes.txt'), '用户放的笔记')
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await readFile(join(historyDir(b), 'notes.txt'), 'utf8')).toBe('用户放的笔记')
    expect(await exists(historyDir(a))).toBe(false)
  })

  it('不认识的文件、目标里同名且内容相同：删掉源那份，目标那份不变', async () => {
    await writeFile(join(historyDir(a), 'notes.txt'), '同一份')
    await writeFile(join(historyDir(b), 'notes.txt'), '同一份')
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await readFile(join(historyDir(b), 'notes.txt'), 'utf8')).toBe('同一份')
    expect(await exists(historyDir(a))).toBe(false)
  })

  it('不认识的文件、目标里同名但内容不同：两份都在，目标那份不变，源那份留在源目录', async () => {
    await writeFile(join(historyDir(a), 'notes.txt'), '源头的')
    await writeFile(join(historyDir(b), 'notes.txt'), '目标的')
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await readFile(join(historyDir(b), 'notes.txt'), 'utf8')).toBe('目标的')
    expect(await readFile(join(historyDir(a), 'notes.txt'), 'utf8')).toBe('源头的')
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
  })

  it('子目录、目标里没有同名：整个子目录搬到目标，内容不变，源里没有了', async () => {
    await mkdir(join(historyDir(a), 'attachments'))
    await writeFile(join(historyDir(a), 'attachments', 'pic.txt'), '附件')
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await readFile(join(historyDir(b), 'attachments', 'pic.txt'), 'utf8')).toBe('附件')
    expect(await exists(historyDir(a))).toBe(false)
  })

  it('子目录、目标里已有同名的非空目录：留在源目录，不报错、不删，目标那份不变', async () => {
    await mkdir(join(historyDir(a), 'attachments'))
    await writeFile(join(historyDir(a), 'attachments', 'pic.txt'), '源头的附件')
    await mkdir(join(historyDir(b), 'attachments'))
    await writeFile(join(historyDir(b), 'attachments', 'other.txt'), '目标的附件')
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await readFile(join(historyDir(a), 'attachments', 'pic.txt'), 'utf8')).toBe('源头的附件')
    expect(await readdir(join(historyDir(b), 'attachments'))).toEqual(['other.txt'])
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
  })

  it('子目录、目标里同名处是普通文件：两份都留，目标那个文件不变', async () => {
    await mkdir(join(historyDir(a), 'attachments'))
    await writeFile(join(historyDir(a), 'attachments', 'pic.txt'), '源头的附件')
    await writeFile(join(historyDir(b), 'attachments'), '目标的同名文件')
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await readFile(join(historyDir(b), 'attachments'), 'utf8')).toBe('目标的同名文件')
    expect(await readFile(join(historyDir(a), 'attachments', 'pic.txt'), 'utf8')).toBe('源头的附件')
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
  })

  it('子目录、目标里是同名的空目录：子目录替换掉它，源里没有了；Windows 不许替换，留在源。内容都不变', async () => {
    await mkdir(join(historyDir(a), 'attachments'))
    await writeFile(join(historyDir(a), 'attachments', 'pic.txt'), '附件')
    await mkdir(join(historyDir(b), 'attachments'))
    await history.move(a.dir, b.dir, 'mem_x', judge())
    const [kept, other] = process.platform === 'win32' ? [a, b] : [b, a]
    expect(await readFile(join(historyDir(kept), 'attachments', 'pic.txt'), 'utf8')).toBe('附件')
    expect(await exists(join(historyDir(other), 'attachments', 'pic.txt'))).toBe(false)
    expect(await exists(historyDir(a))).toBe(kept === a)
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
  })

  it('符号链接留在源目录，链接不变，目标里没有它', async () => {
    await symlink(join(root, 'elsewhere'), join(historyDir(a), 'link'))
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await readlink(join(historyDir(a), 'link'))).toBe(join(root, 'elsewhere'))
    expect(await exists(join(historyDir(b), 'link'))).toBe(false)
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
  })

  it('列出来的不认识的名字处理前就没了：搬移不报错，后面的版本照常搬走', async () => {
    fsTrace.ghosts.set(historyDir(a), ['aaa-ghost.txt'])
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
    expect(await exists(historyDir(a))).toBe(false)
  })

  it('不认识的文件和目标同名、比内容时源那份没了：搬移不报错，目标那份不变，版本照常搬走', async () => {
    await writeFile(join(historyDir(a), 'notes.txt'), '源头的')
    await writeFile(join(historyDir(b), 'notes.txt'), '目标的')
    fsTrace.vanishOnRead.add(join(historyDir(a), 'notes.txt'))
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await readFile(join(historyDir(b), 'notes.txt'), 'utf8')).toBe('目标的')
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
    expect(await exists(historyDir(a))).toBe(false)
  })

  it('名字像临时文件的子目录（写入进程已不在、放了超过 60 秒）：搬移不报错，版本照常搬走，子目录留着', async () => {
    const name = `${V2}.md.tmp-${exitedPid()}-dir1`
    await mkdir(join(historyDir(a), name))
    await utimes(join(historyDir(a), name), new Date(TMP_AT), new Date(TMP_AT))
    await history.move(a.dir, b.dir, 'mem_x', judge())
    expect(await contents(b, history)).toEqual(['源头那版', '目标原有的'])
    expect(await readdir(historyDir(a))).toEqual([name])
  })

  it('源历史目录列不出（EACCES）：搬移抛错，不当成搬完', async () => {
    fsTrace.denied.add(historyDir(a))
    await expect(history.move(a.dir, b.dir, 'mem_x', judge())).rejects.toThrow(/EACCES/)
    fsTrace.denied.clear()
    expect(await readdir(historyDir(a))).toEqual([`${V1}.md`])
  })
})

const WS = '/home/dev/proj-tmp'
const wsDir = () => join(root, workspaceDirName(WS))
const globalLayer = (): HistoryLayer => ({ dir: globalDir(), loc: { scope: 'global' } })
const wsLayer = (): HistoryLayer => ({ dir: wsDir(), loc: { scope: 'workspace', workspacePath: WS } })
const NOW = TMP_AT + TMP_STALE_MS + 1_000
const versionsOf = async (table: FileTable, layer: HistoryLayer) => (await table.history.list(layer, 'mem_x')).versions.map(v => v.record.content).sort()
/** 维护期间有没有为找归属去读别的作用域（全库读）：项目目录被列过就算。 */
const readWorkspace = () => fsTrace.listed.some(path => path.startsWith(wsDir()))

/**
 * 记忆 mem_x 住在项目里，项目那层已有它的历史（目标历史目录已存在）；全局那层留着它的历史目录，
 * 里面有一个别的进程正在写的临时文件（pid 活着）和一个不认识的文件，withVersion 时再加一个版本。
 */
async function strandedHistory(table: FileTable, opts: { inGlobal?: boolean; withVersion?: boolean } = {}) {
  await table.create(record({ id: 'mem_g', name: '全局另一条' }))
  await table.create(record({ id: 'mem_w', name: '项目另一条', scope: 'workspace', workspacePath: WS }))
  await table.create(record({ id: 'mem_x', name: '部署方式', ...(opts.inGlobal === true ? {} : { scope: 'workspace', workspacePath: WS }) }))
  await table.history.write(wsLayer(), version(V2, '目标原有的'))
  if (opts.withVersion === true) await table.history.write(globalLayer(), version(V1, '源头那版'))
  const tmp = `${V1}.md.tmp-${livePid()}-alive1`
  await placeAged(historyDir(globalLayer()), tmp)
  await writeFile(join(historyDir(globalLayer()), 'notes.txt'), '用户放的笔记')
  return tmp
}

/** 三个入口共同的结果：版本到了项目那层，不认识的文件搬过去，临时文件留在全局那层。 */
async function expectCarried(table: FileTable, tmp: string) {
  expect(await versionsOf(table, wsLayer())).toEqual(['源头那版', '目标原有的'])
  expect(await readFile(join(historyDir(wsLayer()), 'notes.txt'), 'utf8')).toBe('用户放的笔记')
  expect(await readdir(historyDir(globalLayer()))).toEqual([tmp])
}

describe('搬历史留下东西之后的维护', () => {
  it('源历史目录只剩活着的写入方的临时文件和不认识的文件、没有版本：维护不为它读全库，源目录不动', async () => {
    const table = open({ isExclusive: true, now: () => NOW })
    const tmp = await strandedHistory(table)
    fsTrace.listed.length = 0
    await table.maintain([globalDir()])
    expect(readWorkspace()).toBe(false)
    expect((await readdir(historyDir(globalLayer()))).sort()).toEqual([tmp, 'notes.txt'].sort())
  })

  it('接上一条：写入方随后在源目录写成一个版本，同一个进程的下一次维护把它搬到目标', async () => {
    const table = open({ isExclusive: true, now: () => NOW })
    const tmp = await strandedHistory(table)
    await table.maintain([globalDir()])
    // 写入方在源目录里写成一个版本（先写临时文件再改名）
    await table.history.write(globalLayer(), version(V1, '源头写成的'))
    await table.maintain([globalDir()])
    expect(await versionsOf(table, wsLayer())).toEqual(['源头写成的', '目标原有的'])
    expect(await readFile(join(historyDir(wsLayer()), 'notes.txt'), 'utf8')).toBe('用户放的笔记')
    expect(await readdir(historyDir(globalLayer()))).toEqual([tmp])
  })

  it('没有版本的历史目录只有一个临时文件：写入进程已不在、超过 60 秒、锁正常时连目录一起清掉，不读全库', async () => {
    const table = open({ isExclusive: true, now: () => NOW })
    await table.create(record({ id: 'mem_w', name: '项目另一条', scope: 'workspace', workspacePath: WS }))
    await placeAged(historyDir(globalLayer(), 'mem_gone'), `${V1}.md.tmp-${exitedPid()}-gone1`)
    fsTrace.listed.length = 0
    await table.maintain([globalDir()])
    expect(readWorkspace()).toBe(false)
    expect(await exists(historyDir(globalLayer(), 'mem_gone'))).toBe(false)
  })

  it('一个没有版本的历史目录清临时文件时列不出：只跳过它，同一层别的孤儿历史照常搬', async () => {
    const table = open({ isExclusive: true, now: () => NOW })
    const tmp = await strandedHistory(table, { withVersion: true })
    const blocked = historyDir(globalLayer(), 'mem_gone')
    await placeAged(blocked, `${V1}.md.tmp-${livePid()}-alive1`)
    // 数版本时列得出（第 1 次），清临时文件时列不出（第 2 次起）
    fsTrace.deniedFrom.set(blocked, 2)
    await table.maintain([globalDir()])
    fsTrace.deniedFrom.clear()
    await expectCarried(table, tmp)
    expect(await readdir(blocked)).toEqual([`${V1}.md.tmp-${livePid()}-alive1`])
  })

  it('没有版本的历史目录只有一个临时文件、写入进程活着：原样留着', async () => {
    const table = open({ isExclusive: true, now: () => NOW })
    const tmp = `${V1}.md.tmp-${livePid()}-alive1`
    await placeAged(historyDir(globalLayer(), 'mem_gone'), tmp)
    await table.maintain([globalDir()])
    expect(await readdir(historyDir(globalLayer(), 'mem_gone'))).toEqual([tmp])
  })
})

describe('搬历史的三个入口：临时文件留在源，不认识的文件搬过去，版本到目标', () => {
  it('当场换作用域', async () => {
    const table = open({ isExclusive: true, now: () => NOW })
    const tmp = await strandedHistory(table, { inGlobal: true, withVersion: true })
    await table.update('mem_x', GLOBAL, r => ({ ...r, scope: 'workspace', workspacePath: WS }))
    await expectCarried(table, tmp)
  })

  it('操作日志补做：当场搬时源历史目录列不出，这一步记成未完成，下次进写入段补做', async () => {
    const journal = new OpJournal({ path: join(root, 'op-journal.sqlite'), log: quiet })
    try {
      const table = new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, now: () => NOW, journal, lock: createRootLock({ root, log: quiet }) })
      const tmp = await strandedHistory(table, { inGlobal: true, withVersion: true })
      fsTrace.denied.add(historyDir(globalLayer()))
      await table.update('mem_x', GLOBAL, r => ({ ...r, scope: 'workspace', workspacePath: WS }))
      expect(journal.pending().flatMap(row => row.steps.map(step => step.kind))).toContain('history-move')
      expect(await versionsOf(table, wsLayer())).toEqual(['目标原有的'])
      fsTrace.denied.clear()
      await table.maintain([])
      expect(journal.pending()).toEqual([])
      await expectCarried(table, tmp)
    } finally {
      journal.close()
    }
  })

  it('维护中的孤儿核对（锁正常）', async () => {
    const table = open({ isExclusive: true, now: () => NOW })
    const tmp = await strandedHistory(table, { withVersion: true })
    await table.maintain([globalDir()])
    await expectCarried(table, tmp)
  })
})
