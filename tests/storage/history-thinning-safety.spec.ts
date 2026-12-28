import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { thinHistory, type ThinDeps, type ThinOutcome } from '../../src/history-thinning.ts'
import { premiseDigest } from '../../src/links.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { DAY_MS, type HistoryRetention } from '../../src/retention.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { STATE_CHANGE_VERSION, newVersionId, type HistoryLayer } from '../../src/storage/history.ts'
import { GLOBAL_DIR, HISTORY_DIR, STATE_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { spawnWorker } from '../helpers/spawn-worker.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 疏化删除前的核对：读不全、认不出、扫描途中有变化、跨进程锁退化，一律这次不疏化（整条记忆或整层推迟），记 warn。
// 进程边界：文件系统。reads / lists 里的路径读、列的时候报权限错；readOnce 里的路径只在第 n 次读时报一次权限错（偶发）；
// afterList、afterRead、beforeRemove 在真实调用前后插入外部写入。
const fault = vi.hoisted(() => ({
  reads: new Set<string>(),
  readOnce: new Map<string, number>(),
  readCounts: new Map<string, number>(),
  denied: [] as string[],
  lists: new Set<string>(),
  afterList: undefined as undefined | ((path: string) => Promise<void>),
  afterRead: undefined as undefined | ((path: string) => Promise<void>),
  beforeRemove: undefined as undefined | ((path: string) => Promise<void>),
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const denied = () => Object.assign(new Error('注入的权限错误'), { code: 'EACCES' })
  return {
    ...actual,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      const path = String(args[0])
      const count = (fault.readCounts.get(path) ?? 0) + 1
      fault.readCounts.set(path, count)
      if (fault.reads.has(path) || fault.readOnce.get(path) === count) {
        fault.denied.push(path)
        throw denied()
      }
      const result = await actual.readFile(...args)
      await fault.afterRead?.(String(args[0]))
      return result
    }) as typeof actual.readFile,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      if (fault.lists.has(String(args[0]))) throw denied()
      const result = await actual.readdir(...args)
      await fault.afterList?.(String(args[0]))
      return result
    }) as typeof actual.readdir,
    rm: (async (...args: Parameters<typeof actual.rm>) => {
      await fault.beforeRemove?.(String(args[0]))
      return actual.rm(...args)
    }) as typeof actual.rm,
  }
})

const HOUR = 3_600_000
const at = (day: number, hour = 0) => day * DAY_MS + hour * HOUR
const NOW = at(1001)
const CLEANUP: HistoryRetention = { mode: 'cleanup', keepAllDays: 14 }
const WS = '/tmp/pm-thinning-safety-ws'
const WS2 = '/tmp/pm-thinning-safety-ws2'
const GLOBAL = { kind: 'global' } as const
const IN_WS = { kind: 'workspace', workspacePath: WS } as const
/** 版本链：只有第 2 版（第 946 天）在 14 天的保留期之外，其余三版都在期内。不看前提时清理删第 2 版。 */
const CHAIN: ReadonlyArray<[n: number, endedAt: number]> = [[1, at(988, 1)], [2, at(946, 12)], [3, at(990)], [4, at(1000)]]
/** 一版没删时按结束时间列出：第 2 版最早。 */
const UNTOUCHED = ['第 2 版', '第 1 版', '第 3 版', '第 4 版']
const CLEANED_LEFT = ['第 1 版', '第 3 版', '第 4 版']

let root: string
let outside: string
let warns: string[]
const log = { info() {}, error() {}, warn: (message: string) => { warns.push(message) } }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-thinning-safety-'))
  outside = await mkdtemp(join(tmpdir(), 'pm-thinning-safety-outside-'))
  warns = []
})
afterEach(async () => {
  fault.reads.clear()
  fault.readOnce.clear()
  fault.readCounts.clear()
  fault.denied.length = 0
  fault.lists.clear()
  fault.afterList = undefined
  fault.afterRead = undefined
  fault.beforeRemove = undefined
  await rm(root, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

const globalDir = () => join(root, GLOBAL_DIR)
const wsDir = (ws = WS) => join(root, workspaceDirName(ws))
const globalLayer = (): HistoryLayer => ({ dir: globalDir(), loc: { scope: 'global' } })
const wsLayer = (): HistoryLayer => ({ dir: wsDir(), loc: { scope: 'workspace', workspacePath: WS } })

function env(lock?: ReturnType<typeof createRootLock>) {
  const now = () => NOW
  const sidecar = new SidecarStore({ root, log, now, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log, now, ...(lock !== undefined ? { lock } : {}) }), log, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  const deps: ThinDeps = { store, snapshots }
  return { store, snapshots, deps }
}
type Env = ReturnType<typeof env>

const pageAt = (id: string, n: number | string, partial: Partial<MemoryRecord> = {}) =>
  record({ id, name: `状态页 ${id}`, content: `第 ${n} 版`, createdAt: at(900), updatedAt: at(900), lastConfirmedAt: at(900), ...partial })

async function withChain(e: Env, id: string, layer = globalLayer(), partial: Partial<MemoryRecord> = {}) {
  await e.store.create(pageAt(id, '现在', { updatedAt: NOW, lastConfirmedAt: NOW, ...partial }))
  for (const [n, endedAt] of CHAIN) {
    await e.store.history.write(layer, { versionId: newVersionId(endedAt, []), record: pageAt(id, n, partial), extras: {}, startedAt: endedAt - HOUR, endedAt, kind: STATE_CHANGE_VERSION, writes: [] })
  }
}
const left = async (e: Env, id: string, layer = globalLayer()) => (await e.store.history.list(layer, id)).versions.map(v => v.record.content)
/** 被引用的那一版：第 2 版（不看前提时会被删）。 */
const citedPremise = (id = 'mem_s', partial: Partial<MemoryRecord> = {}) => ({ id, digest: premiseDigest(pageAt(id, 2, partial)) })
const decisionOf = (premise: { id: string; digest: string }, partial: Partial<MemoryRecord> = {}) =>
  record({ id: 'mem_dec', name: '决定', type: 'decision', premises: [premise], ...partial })

/** 不经插件、直接放进目录的决定文件（同步过来的、手建的）。 */
async function placeDecision(dir: string, name = 'decision.md', premise = citedPremise(), partial: Partial<MemoryRecord> = {}) {
  await mkdir(dir, { recursive: true })
  const path = join(dir, name)
  await writeFile(path, encodeRecord(decisionOf(premise, partial), {}), 'utf8')
  return path
}

/** 一个项目：先建一条项目记忆，让项目目录（带标记）在。 */
async function withProject(e: Env, ws = WS) {
  await e.store.create(record({ id: `mem_in_${workspaceDirName(ws)}`, name: '项目里的记忆', scope: 'workspace', workspacePath: ws }))
}

const deferredReasons = (outcome: ThinOutcome) => outcome.deferred.map(d => d.reason)
/** 疏化自己记的 warn（存储层读到坏文件、写锁退化时各自另有 warn）。 */
const thinWarns = () => warns.filter(w => w.includes('历史版本'))

describe('读不全：认不出是不是记忆的条目', () => {
  it.skipIf(!canDenyAccess).each(['._decision.md', '.#decision.md'])('文件名像伴生文件的决定读不出（%s）：这次不疏化，被引用的版本留着，记 warn', async name => {
    const e = env()
    await withChain(e, 'mem_s')
    const path = await placeDecision(globalDir(), name)
    expect((await e.store.linksTo('mem_s', GLOBAL)).refs).toHaveLength(1)
    await chmod(path, 0o000)
    try {
      const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
      expect(outcome.removed).toEqual([])
      expect(outcome.deferred.length).toBeGreaterThan(0)
      expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
      expect(thinWarns()).toHaveLength(1)
    } finally {
      await chmod(path, 0o644)
    }
  })

  it('伴生文件读得出、确实不是记忆（二进制）：照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await writeFile(join(globalDir(), '._状态页.md'), Buffer.from([0, 5, 22, 7, 0, 2, 0, 0]))
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(await left(e, 'mem_s')).toEqual(CLEANED_LEFT)
    expect(warns).toEqual([])
  })
})

describe('读不全：认不出是不是项目目录的条目', () => {
  it('项目目录换成标准名的有效符号链接（链接里的决定引用旧版）：照常核对、不推迟，沿链接认出引用，被引用的版本留着', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    await placeDecision(wsDir())
    const moved = join(outside, 'project')
    await rename(wsDir(), moved)
    await symlink(moved, wsDir(), 'dir')
    expect((await e.store.get('mem_dec', IN_WS))?.premises).toEqual([citedPremise()])
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.removed).toEqual([])
    expect(deferredReasons(outcome)).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    expect(thinWarns()).toEqual([])
  })

  it('项目目录换成标准名的断链：全局记忆这次不疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    await placeDecision(wsDir())
    const moved = join(outside, 'project')
    await rename(wsDir(), moved)
    await symlink(join(outside, 'project-away'), wsDir(), 'dir')
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.removed).toEqual([])
    expect(deferredReasons(outcome)).toEqual(['links-incomplete'])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    expect(thinWarns()).toHaveLength(1)
  })

  it.each([
    ['同一层', () => globalDir(), 'layer-incomplete'],
    ['项目里', () => wsDir(), 'links-incomplete'],
  ] as const)('引用旧版的决定文件变成断掉的符号链接（%s）：这次不疏化，被引用的版本留着', async (_label, dirOf, reason) => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    const path = await placeDecision(dirOf())
    const target = join(outside, 'decision.md')
    await rename(path, target)
    await symlink(target, path)
    await rm(target)
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.removed).toEqual([])
    expect(deferredReasons(outcome)).toEqual([reason])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('根目录下的普通文件（不是目录）不挡疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await writeFile(join(root, 'derived.sqlite'), 'x')
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(await left(e, 'mem_s')).toEqual(CLEANED_LEFT)
  })
})

describe('扫描途中目录有变化：这次不疏化', () => {
  it('列完根目录之后项目目录被改名', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    await placeDecision(wsDir())
    let isTriggered = false
    fault.afterList = async path => {
      if (path !== root || isTriggered) return
      isTriggered = true
      await rename(wsDir(), join(root, 'project-moved'))
    }
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(isTriggered).toBe(true)
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it.each([1, 2])('第 %i 次列项目目录之后，同步进一条引用旧版的决定', async k => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    let listed = 0
    let isTriggered = false
    fault.afterList = async path => {
      if (path !== wsDir() || isTriggered || ++listed !== k) return
      isTriggered = true
      await placeDecision(wsDir())
    }
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(isTriggered).toBe(true)
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it.each([0, 500])('读项目里的记忆文件内容时同步进一条引用旧版的决定（另有 %i 个文件）', async extra => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    await Promise.all(Array.from({ length: extra }, (_, i) =>
      writeFile(join(wsDir(), `filler-${i}.md`), encodeRecord(record({ id: `mem_filler_${i}`, name: `填充 ${i}`, scope: 'workspace', workspacePath: WS }), {}))))
    let isTriggered = false
    let isThinning = false
    fault.afterRead = async path => {
      if (!isThinning || isTriggered || !path.startsWith(wsDir()) || !path.endsWith('.md')) return
      isTriggered = true
      await placeDecision(wsDir())
    }
    isThinning = true
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(isTriggered).toBe(true)
    expect((await e.store.linksTo('mem_s', GLOBAL)).refs).toHaveLength(1)
    expect(outcome.removed).toEqual([])
    expect(deferredReasons(outcome)).toEqual(['changed-during-scan'])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('不承诺的窗口：核对做完、删文件之前一刻同步进来的引用，这一版照删', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const victim = join(globalDir(), HISTORY_DIR, 'mem_s', `${newVersionId(CHAIN[1]![1], [])}.md`)
    let isTriggered = false
    fault.beforeRemove = async path => {
      if (path !== victim || isTriggered) return
      isTriggered = true
      await placeDecision(globalDir())
    }
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(isTriggered).toBe(true)
    expect(await left(e, 'mem_s')).toEqual(CLEANED_LEFT)
  })
})

describe('并入来源字段坏了', () => {
  it('versionMergedFrom 在、却缺 scopeKey：历史读不全，这条这次不疏化，不当成自己的版本', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const layer = globalLayer()
    const id2 = newVersionId(CHAIN[1]![1], [])
    const found = await e.store.history.read(layer, 'mem_s', id2)
    if (found.kind !== 'found') throw new Error('夹具缺第 2 版')
    await e.store.history.write(layer, { ...found.version, mergedFrom: 'mem_s', mergedFromScope: WS })
    const path = join(globalDir(), HISTORY_DIR, 'mem_s', `${id2}.md`)
    const raw = await readFile(path, 'utf8')
    expect(raw).toMatch(/^ {2}scopeKey:/m)
    await writeFile(path, raw.replace(/^ {2}scopeKey:.*\n/m, ''))
    expect((await e.store.history.list(layer, 'mem_s')).isComplete).toBe(false)
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.deferred).toEqual([{ dir: globalDir(), memoryId: 'mem_s', reason: 'history-incomplete' }])
    expect((await readFile(path, 'utf8')).length).toBeGreaterThan(0)
  })
})

describe('快照里的前提', () => {
  it('还能恢复的快照里，决定引用着旧版：当前决定去掉前提后疏化，旧版留着；恢复快照后前提指得到', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await placeDecision(globalDir())
    const old = (await e.store.get('mem_dec', GLOBAL))!
    const snapshot = await e.snapshots.capture({ operation: 'manual', description: '去掉前提之前', records: [old] }, NOW)
    await e.store.put({ ...old, premises: [] }, GLOBAL)
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    const restored = await e.snapshots.restore(snapshot, undefined, e.store, { target: 'exact', overwrite: true, now: () => NOW })
    expect(restored.restored).toEqual(['mem_dec'])
    expect((await e.store.get('mem_dec', GLOBAL))?.premises).toEqual([citedPremise()])
  })

  it('快照按作用域核对：别的项目的快照记录引用同 id 的同一版，不保护这个项目的版本', async () => {
    const e = env()
    const inWs = { scope: 'workspace', workspacePath: WS } as const
    await withChain(e, 'mem_p', wsLayer(), inWs)
    await e.snapshots.capture({ operation: 'manual', description: '别的项目', records: [decisionOf(citedPremise('mem_p', inWs), { scope: 'workspace', workspacePath: WS2 })] }, NOW)
    await thinHistory(e.deps, IN_WS, CLEANUP, NOW, log)
    expect(await left(e, 'mem_p', wsLayer())).toEqual(CLEANED_LEFT)
  })

  it('快照按作用域核对：本项目的快照记录引用这一版，留着', async () => {
    const e = env()
    const inWs = { scope: 'workspace', workspacePath: WS } as const
    await withChain(e, 'mem_p', wsLayer(), inWs)
    await e.snapshots.capture({ operation: 'manual', description: '本项目', records: [decisionOf(citedPremise('mem_p', inWs), inWs)] }, NOW)
    await thinHistory(e.deps, IN_WS, CLEANUP, NOW, log)
    expect(await left(e, 'mem_p', wsLayer())).toEqual(UNTOUCHED)
  })

  it('快照表读不全（有一份快照文件解析不了）：这次不疏化，记 warn', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await e.snapshots.capture({ operation: 'manual', description: '一份好的', records: [pageAt('mem_s', '现在')] }, NOW)
    await writeFile(join(root, STATE_DIR, 'snapshots', 'snap_broken.json'), '{ 没写完')
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.removed).toEqual([])
    expect(deferredReasons(outcome)).toEqual(['snapshots-incomplete'])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    expect(thinWarns()).toHaveLength(1)
  })
})

describe('跨进程互斥', () => {
  it('写锁退回进程内互斥（SQLite 不可用）：不做物理疏化，记 warn', async () => {
    const lock = createRootLock({ root, log, loadSqlite: () => undefined })
    const e = env(lock)
    await withChain(e, 'mem_s')
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(lock.isExclusive()).toBe(false)
    expect(outcome).toEqual({ removed: [], deferred: [{ reason: 'not-exclusive' }] })
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    expect(thinWarns()).toHaveLength(1)
  })

  it('真实子进程在删除前写进引用旧版的决定：退化的锁拦不住它，所以这边一版不删', async () => {
    const lock = createRootLock({ root, log, loadSqlite: () => undefined })
    const e = env(lock)
    await withChain(e, 'mem_s')
    const worker = spawnWorker(fileURLToPath(new URL('../helpers/cite-premise-worker.ts', import.meta.url)), [root, String(NOW), 'mem_s', citedPremise().digest])
    try {
      expect(await worker.nextLine()).toBe('ready')
      // 子进程在这边删第一个版本文件之前写进决定；这边没删（没走到删文件）就在疏化之后写，同样核对版本还在
      let isCited = false
      const cite = async () => {
        if (isCited) return
        isCited = true
        worker.send('cite')
        expect(await worker.nextLine()).toBe('cited')
      }
      fault.beforeRemove = async path => { if (path.startsWith(join(globalDir(), HISTORY_DIR))) await cite() }
      await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
      await cite()
      expect((await e.store.linksTo('mem_s', GLOBAL)).refs).toHaveLength(1)
      expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    } finally {
      await worker.kill()
    }
  })
})

describe('认不出的前提摘要', () => {
  it.each([
    ['大写', (d: string) => d.toUpperCase()],
    ['两头带空白', (d: string) => ` ${d} `],
    ['不是摘要', () => 'unknown'],
  ])('前提 id 对得上、摘要%s：这条记忆这次不疏化，记 warn', async (_kind, mangle) => {
    const e = env()
    await withChain(e, 'mem_s')
    const premise = citedPremise()
    await placeDecision(globalDir(), 'decision.md', { ...premise, digest: mangle(premise.digest) })
    const links = await e.store.linksTo('mem_s', GLOBAL)
    expect(links).toMatchObject({ isComplete: true, refs: [expect.anything()] })
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.deferred).toEqual([{ dir: globalDir(), memoryId: 'mem_s', reason: 'premise-unrecognized' }])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    expect(thinWarns()).toHaveLength(1)
  })

  it('摘要格式合法、只是和每一版都不同：照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await placeDecision(globalDir(), 'decision.md', { id: 'mem_s', digest: premiseDigest(pageAt('mem_s', '别的内容')) })
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(await left(e, 'mem_s')).toEqual(CLEANED_LEFT)
    expect(warns).toEqual([])
  })

  it('别的 id 上的坏摘要不挡这条', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await placeDecision(globalDir(), 'decision.md', { id: 'mem_other', digest: 'unknown' })
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(await left(e, 'mem_s')).toEqual(CLEANED_LEFT)
  })
})

describe('一次疏化只完整核对一遍', () => {
  it('要疏化的记忆从 5 条到 20 条：项目目录列的次数不变（不随条数增长）', async () => {
    const listsOf = async (count: number) => {
      const e = env()
      await withProject(e)
      for (let i = 0; i < count; i++) await withChain(e, `mem_${count}_${i}`)
      let lists = 0
      fault.afterList = async path => { if (path === wsDir()) lists++ }
      const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
      fault.afterList = undefined
      expect(outcome.removed).toHaveLength(count)
      await rm(root, { recursive: true, force: true })
      root = await mkdtemp(join(tmpdir(), 'pm-thinning-safety-'))
      return lists
    }
    const few = await listsOf(5)
    expect(await listsOf(20)).toBe(few)
  })
})

describe('一个项目读不全只挡这个项目', () => {
  it('项目二有读不出的文件：项目一的记忆照常疏化，全局记忆这次不疏化', async () => {
    const e = env()
    const inWs = { scope: 'workspace', workspacePath: WS } as const
    await withChain(e, 'mem_s')
    await withChain(e, 'mem_p', wsLayer(), inWs)
    await withProject(e, WS2)
    const broken = join(wsDir(WS2), 'broken.md')
    await writeFile(broken, '---\nid: mem_broken\nname: [没闭合\n---\n')
    await thinHistory(e.deps, { kind: 'visible', workspacePath: WS, usesGlobal: true }, CLEANUP, NOW, log)
    expect(await left(e, 'mem_p', wsLayer())).toEqual(CLEANED_LEFT)
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })
})

describe('保护集合：快照和历史版本也在删前核对的范围里', () => {
  it('列完快照表之后同步进一份引用旧版的快照：这批推迟；恢复那份快照后前提指得到', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const shot = await e.snapshots.capture({ operation: 'manual', description: '决定', records: [decisionOf(citedPremise())] }, NOW)
    const path = join(root, STATE_DIR, 'snapshots', `${shot.id}.json`)
    const raw = await readFile(path, 'utf8')
    await e.snapshots.discard(shot.id)
    let isTriggered = false
    fault.afterList = async listed => {
      if (listed !== join(root, STATE_DIR, 'snapshots') || isTriggered) return
      isTriggered = true
      await writeFile(path, raw)
    }
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(isTriggered).toBe(true)
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    const restored = await e.snapshots.restore(shot, undefined, e.store, { target: 'exact', overwrite: true, now: () => NOW })
    expect(restored.restored).toContain('mem_dec')
  })

  it('核对途中候选版本被换成正被引用的内容：这批推迟，那一版留着', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const id2 = newVersionId(CHAIN[1]![1], [])
    const found = await e.store.history.read(globalLayer(), 'mem_s', id2)
    if (found.kind !== 'found') throw new Error('夹具缺第 2 版')
    const replacement = { ...found.version, record: pageAt('mem_s', '同步来的更长内容') }
    await placeDecision(globalDir(), 'decision.md', { id: 'mem_s', digest: premiseDigest(replacement.record) })
    await e.snapshots.capture({ operation: 'manual', description: '让快照表在', records: [] }, NOW)
    let isTriggered = false
    fault.afterList = async listed => {
      if (listed !== join(root, STATE_DIR, 'snapshots') || isTriggered) return
      isTriggered = true
      await e.store.history.write(globalLayer(), replacement)
    }
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(isTriggered).toBe(true)
    expect((await e.store.history.read(globalLayer(), 'mem_s', id2)).kind).toBe('found')
  })

  it('读完全部历史之后、删前取名单快照之前候选版本被换掉：这批推迟，那一版留着', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const id2 = newVersionId(CHAIN[1]![1], [])
    const found = await e.store.history.read(globalLayer(), 'mem_s', id2)
    if (found.kind !== 'found') throw new Error('夹具缺第 2 版')
    const replacement = { ...found.version, record: pageAt('mem_s', '最后一刻同步来的') }
    await placeDecision(globalDir(), 'decision.md', { id: 'mem_s', digest: premiseDigest(replacement.record) })
    await e.snapshots.capture({ operation: 'manual', description: '让快照表在', records: [] }, NOW)
    // 快照表目录依次被列：第一次名单快照、读快照表、删前的名单快照（.state 排在 global 前面，换掉时 global 还没列到）
    let listed = 0
    let isTriggered = false
    fault.afterList = async path => {
      if (path !== join(root, STATE_DIR, 'snapshots') || ++listed !== 3) return
      isTriggered = true
      await e.store.history.write(globalLayer(), replacement)
    }
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(isTriggered).toBe(true)
    expect(deferredReasons(outcome)).toEqual(['changed-during-scan'])
    expect((await e.store.history.read(globalLayer(), 'mem_s', id2)).kind).toBe('found')
  })

  it('预筛之后、核对开始之前候选版本被换掉：按核对时读到的内容判，被引用的留着', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const id2 = newVersionId(CHAIN[1]![1], [])
    const found = await e.store.history.read(globalLayer(), 'mem_s', id2)
    if (found.kind !== 'found') throw new Error('夹具缺第 2 版')
    const replacement = { ...found.version, record: pageAt('mem_s', '换过的') }
    await placeDecision(globalDir(), 'decision.md', { id: 'mem_s', digest: premiseDigest(replacement.record) })
    let isTriggered = false
    const versionPath = join(globalDir(), HISTORY_DIR, 'mem_s', `${id2}.md`)
    fault.afterRead = async read => {
      // 预筛读完第 2 版之后立刻换掉它
      if (read !== versionPath || isTriggered) return
      isTriggered = true
      await e.store.history.write(globalLayer(), replacement)
    }
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(isTriggered).toBe(true)
    expect((await e.store.history.read(globalLayer(), 'mem_s', id2)).kind).toBe('found')
  })

  it('一条决定的历史版本还引用着旧版（当前版去掉了前提）：旧版留着', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const decision = decisionOf(citedPremise())
    await e.store.create({ ...decision, premises: [] })
    await e.store.history.write(globalLayer(), { versionId: 'decision-old', record: decision, extras: {}, startedAt: at(900), endedAt: at(1000), kind: STATE_CHANGE_VERSION, writes: [] })
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('项目里一条已不在的记忆留下的历史版本（孤儿历史）引用全局旧版：旧版留着', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    const inWs = { scope: 'workspace', workspacePath: WS } as const
    await e.store.history.write(wsLayer(), { versionId: 'gone-old', record: decisionOf(citedPremise(), inWs), extras: {}, startedAt: at(900), endedAt: at(1000), kind: STATE_CHANGE_VERSION, writes: [] })
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('历史版本按作用域核对：别的项目的历史版本引用同 id，不保护这个项目的版本', async () => {
    const e = env()
    const inWs = { scope: 'workspace', workspacePath: WS } as const
    await withChain(e, 'mem_p', wsLayer(), inWs)
    await withProject(e, WS2)
    const ws2Layer: HistoryLayer = { dir: wsDir(WS2), loc: { scope: 'workspace', workspacePath: WS2 } }
    await e.store.history.write(ws2Layer, { versionId: 'other-old', record: decisionOf(citedPremise('mem_p', inWs), { scope: 'workspace', workspacePath: WS2 }), extras: {}, startedAt: at(900), endedAt: at(1000), kind: STATE_CHANGE_VERSION, writes: [] })
    await thinHistory(e.deps, IN_WS, CLEANUP, NOW, log)
    expect(await left(e, 'mem_p', wsLayer())).toEqual(CLEANED_LEFT)
  })

  it('别的记忆的历史版本读不全（解析不了）：全局记忆这次不疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    const dir = join(wsDir(), HISTORY_DIR, 'mem_other')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'broken.md'), '---\nname: [没闭合\n---\n')
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(deferredReasons(outcome)).toEqual(['links-incomplete'])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it.each([
    ['目录名解码不了', 'mem_%E0%A4%A', 'x.md'],
    ['文件名不是版本 id', 'mem_other', 'not a version.md'],
  ])('历史目录里有认不出的条目（%s）：全局记忆这次不疏化', async (_kind, dirName, fileName) => {
    const e = env()
    await withChain(e, 'mem_s')
    const dir = join(globalDir(), HISTORY_DIR, dirName)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, fileName), encodeRecord(decisionOf(citedPremise()), {}))
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })
})

describe('搬历史带过来的不认识的文件', () => {
  it('不认识的 .md 随搬历史到了全局：全局记忆这次不疏化，那个文件不被删', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const from: HistoryLayer = { dir: join(outside, 'from'), loc: { scope: 'global' } }
    const versionOf = (n: number, endedAt: number) => ({ versionId: newVersionId(endedAt, []), record: pageAt('mem_other', n), extras: {}, startedAt: endedAt - HOUR, endedAt, kind: STATE_CHANGE_VERSION, writes: [] })
    await e.store.history.write(globalLayer(), versionOf(1, at(990)))
    await e.store.history.write(from, versionOf(2, at(995)))
    await writeFile(join(from.dir, HISTORY_DIR, 'mem_other', 'not a version.md'), '用户放的')
    // 这里没有临时文件：判定一律不删
    await e.store.history.move(from.dir, globalDir(), 'mem_other', () => false)
    const unknown = join(globalDir(), HISTORY_DIR, 'mem_other', 'not a version.md')
    expect(await readFile(unknown, 'utf8')).toBe('用户放的')
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(deferredReasons(outcome)).toEqual(['links-incomplete'])
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    expect(await readFile(unknown, 'utf8')).toBe('用户放的')
  })
})

describe('保护集合：引用扫描里没有被吞掉的失败', () => {
  it.each(['._decision.md', '.#decision.md'])('伴生文件形态的决定字段损坏（%s，前提还在）：这次不疏化', async name => {
    const e = env()
    await withChain(e, 'mem_s')
    const path = await placeDecision(globalDir(), name)
    const raw = await readFile(path, 'utf8')
    await writeFile(path, raw.replace(/^createdAt:.*$/m, 'createdAt: invalid-date'))
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    expect(thinWarns()).toHaveLength(1)
  })

  // 第 1 次是取名单快照时读，第 2 次是读全部目录时读；它引用着要删的那一版，读成了就没有要删的，不会再有第 3 次
  it.each([1, 2])('伴生文件形态的决定只在第 %i 次读时报一次权限错：这次不疏化', async n => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    const path = await placeDecision(wsDir(), '._decision.md')
    fault.readOnce.set(path, n)
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(fault.denied).toContain(path)
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('点开头的项目目录缺标记：认不出它是不是项目，全局记忆这次不疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const ws = '/tmp/.hidden-pm-project'
    await withProject(e, ws)
    await placeDecision(wsDir(ws))
    await rm(join(wsDir(ws), '.workspace'))
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(deferredReasons(outcome)).toEqual(['links-incomplete'])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('点开头、没有标记、也没有记忆文件的目录（.git 之类）：不挡疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await mkdir(join(root, '.git', 'objects'), { recursive: true })
    await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(await left(e, 'mem_s')).toEqual(CLEANED_LEFT)
  })

  it.each(['superseded', 'deleted'] as const)('.archive/ 里状态为 %s 的决定引用旧版：旧版留着', async status => {
    const e = env()
    await withChain(e, 'mem_s')
    await placeDecision(join(globalDir(), '.archive'), 'decision.md', citedPremise(), { status, deletedAt: NOW })
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('读文件改了访问时间、同目录写进非记忆文件：不挡疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    const path = await placeDecision(wsDir(), 'unrelated.md', { id: 'mem_else', digest: citedPremise().digest })
    let isTriggered = false
    fault.afterRead = async read => {
      if (read !== path || isTriggered) return
      isTriggered = true
      await writeFile(join(wsDir(), 'unrelated.tmp'), '不是记忆')
    }
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(isTriggered).toBe(true)
    expect(outcome.deferred).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(CLEANED_LEFT)
  })
})

describe('核对途中有一次没认出一个项目，名单快照前后都认得出', () => {
  const inWs = { scope: 'workspace', workspacePath: WS } as const
  const RENAMED = 'renamed-project'
  /** 引用旧版的决定放在哪：项目目录里的记忆、归档里的记忆、只剩历史版本里还引用着。 */
  const CITES = {
    记忆: (dir: string) => placeDecision(dir, 'decision.md', citedPremise(), inWs),
    归档: (dir: string) => placeDecision(join(dir, '.archive'), 'decision.md', citedPremise(), { ...inWs, status: 'deleted', deletedAt: NOW }),
    历史版本: async (dir: string) => {
      const e = env()
      await e.store.history.write({ dir, loc: inWs }, { versionId: 'decision-old', record: decisionOf(citedPremise(), inWs), extras: {}, startedAt: at(900), endedAt: at(1000), kind: STATE_CHANGE_VERSION, writes: [] })
    },
  }
  /** 项目目录在根外，根下是指向它的改名链接。返回链接路径。 */
  async function linkedProject(e: Env, ws = WS, name = RENAMED) {
    await withProject(e, ws)
    const moved = join(outside, name)
    await rename(wsDir(ws), moved)
    const link = join(root, name)
    await symlink(moved, link, 'dir')
    return link
  }
  /** 从此刻起数，第 n 次读这个文件时报一次权限错。 */
  const failNth = (path: string, n: number) => {
    fault.readCounts.clear()
    fault.readOnce.set(path, n)
  }

  // 标记依次被读：名单快照、列项目目录、读全部记忆（认项目一次、读目录一次）、删前的名单快照
  it.each((['记忆', '归档', '历史版本'] as const).flatMap(where => [1, 2, 3, 4, 5].map(n => [where, n] as const)))(
    '改名链接的项目里%s引用着旧版，标记第 %i 次读时报一次权限错：被引用的版本留着', async (where, n) => {
      const e = env()
      await withChain(e, 'mem_s')
      const link = await linkedProject(e)
      await CITES[where](link)
      // 另一条没有引用的记忆也要清：标记第 5 次读在删前那次名单快照里，有要删的才会取
      await withChain(e, 'mem_free')
      failNth(join(link, '.workspace'), n)
      const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
      expect(fault.denied).toEqual([join(link, '.workspace')])
      expect(outcome.removed).toEqual([])
      expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
      expect(new Set(deferredReasons(outcome))).toEqual(new Set([n === 5 ? 'changed-during-scan' : 'links-incomplete']))
      expect(thinWarns()).toHaveLength(1)
      // 恢复可读后再清一次：没有引用的清掉，被引用的照样留着
      const again = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
      expect(again.removed.map(r => r.memoryId)).toEqual(['mem_free'])
      expect(again.deferred).toEqual([])
      expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    })

  it.each([2, 3, 4])('实体项目目录里只有历史版本引用着旧版，标记第 %i 次读时报一次权限错：被引用的版本留着', async n => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    await CITES.历史版本(wsDir())
    failNth(join(wsDir(), '.workspace'), n)
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(fault.denied).toEqual([join(wsDir(), '.workspace')])
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('改名链接的项目里只剩历史版本、没有记忆文件，列项目目录时没认出它：被引用的版本留着', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const link = await linkedProject(e)
    for (const name of await readdir(link)) if (name.endsWith('.md')) await rm(join(link, name))
    await CITES.历史版本(link)
    failNth(join(link, '.workspace'), 2)
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(fault.denied).toEqual([join(link, '.workspace')])
    expect(outcome.removed).toEqual([])
    expect(deferredReasons(outcome)).toEqual(['links-incomplete'])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('读历史版本时项目的历史目录有一次报不存在（链接指向的盘短暂断开）：被引用的版本留着', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const link = await linkedProject(e)
    await CITES.历史版本(link)
    let listed = 0
    fault.afterList = async path => {
      if (path === join(link, HISTORY_DIR) && ++listed === 2) throw Object.assign(new Error('注入的不存在'), { code: 'ENOENT' })
    }
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(listed).toBeGreaterThanOrEqual(2)
    expect(outcome.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('读全部记忆时漏了项目二：只有全局记忆这次不疏化，项目一照常', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withChain(e, 'mem_p', wsLayer(), inWs)
    const link = await linkedProject(e, WS2)
    // 预筛按项目一读时也看一眼它的标记，排在名单快照、列项目目录之前
    failNth(join(link, '.workspace'), 4)
    const outcome = await thinHistory(e.deps, { kind: 'visible', workspacePath: WS, usesGlobal: true }, CLEANUP, NOW, log)
    expect(fault.denied).toEqual([join(link, '.workspace')])
    expect(outcome.deferred).toEqual([{ dir: globalDir(), memoryId: 'mem_s', reason: 'links-incomplete' }])
    expect(await left(e, 'mem_p', wsLayer())).toEqual(CLEANED_LEFT)
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
  })

  it('都读得出：改名链接、标准目录、归档、历史版本、名字像记忆文件的目录都在时照常疏化，不推迟', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withChain(e, 'mem_p', wsLayer(), inWs)
    const link = await linkedProject(e, WS2)
    const elsewhere = { id: 'mem_else', digest: citedPremise().digest }
    await placeDecision(join(link, '.archive'), 'decision.md', elsewhere, { scope: 'workspace', workspacePath: WS2, status: 'deleted', deletedAt: NOW })
    await e.store.history.write({ dir: link, loc: { scope: 'workspace', workspacePath: WS2 } }, { versionId: 'gone-old', record: decisionOf(elsewhere, { scope: 'workspace', workspacePath: WS2 }), extras: {}, startedAt: at(900), endedAt: at(1000), kind: STATE_CHANGE_VERSION, writes: [] })
    await mkdir(join(link, 'folder.md'))
    const outcome = await thinHistory(e.deps, { kind: 'visible', workspacePath: WS, usesGlobal: true }, CLEANUP, NOW, log)
    expect(outcome.deferred).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(CLEANED_LEFT)
    expect(await left(e, 'mem_p', wsLayer())).toEqual(CLEANED_LEFT)
    expect(warns).toEqual([])
  })
})

describe('放侧表的盘在读快照表那一刻短暂断开，名单快照前后都看得见', () => {
  /** 把一个目录换成指向根外的链接；hide、show 让链接指向的目录消失、回来，链接本身不动（inode 和 ctime 不变）。 */
  async function linkedAway(dir: string) {
    const target = join(outside, 'mounted')
    await rename(dir, target)
    await symlink(target, dir, 'dir')
    return { hide: () => rename(target, `${target}-away`), show: () => rename(`${target}-away`, target) }
  }
  const stateDir = () => join(root, STATE_DIR)
  const shotsDir = () => join(stateDir(), 'snapshots')
  const missing = () => Object.assign(new Error('注入的不存在'), { code: 'ENOENT' })

  /** 旧版只被一份快照里的决定引用着；另有一条没有引用的记忆也要清。reading：读快照表那一刻做的事，返回读完之后的恢复。 */
  async function thinWhile(reading: () => Promise<() => Promise<void>>) {
    const e = env()
    await withChain(e, 'mem_s')
    await withChain(e, 'mem_free')
    const shot = await e.snapshots.capture({ operation: 'manual', description: '决定', records: [decisionOf(citedPremise())] }, NOW)
    const begin = await reading()
    const listChecked = async () => {
      await begin()
      try {
        return await e.snapshots.listChecked()
      } finally {
        fault.afterList = undefined
        await finish?.()
        finish = undefined
      }
    }
    const outcome = await thinHistory({ ...e.deps, snapshots: { listChecked } }, GLOBAL, CLEANUP, NOW, log)
    return { e, shot, outcome }
  }
  /** 读完快照表之后要做的恢复，由故障自己登记。 */
  let finish: (() => Promise<void>) | undefined

  it.each<[string, () => Promise<() => Promise<void>>]>([
    ['快照目录列一次报不存在，查它本身还在', async () => async () => {
      fault.afterList = async path => { if (path === shotsDir()) throw missing() }
    }],
    ['侧表目录是链接，列快照目录前它指向的目录不见了', async () => {
      const { hide, show } = await linkedAway(stateDir())
      return async () => {
        await hide()
        finish = show
      }
    }],
    ['侧表目录是链接，列完快照目录、读文件之前它指向的目录不见了', async () => {
      const { hide, show } = await linkedAway(stateDir())
      return async () => {
        fault.afterList = async path => {
          if (path !== shotsDir()) return
          fault.afterList = undefined
          await hide()
          finish = show
        }
      }
    }],
    ['快照目录自己是链接，它指向的目录不见了', async () => {
      const { hide, show } = await linkedAway(shotsDir())
      return async () => {
        await hide()
        finish = show
      }
    }],
  ])('%s：全部推迟，快照引用的版本留着；恢复后再清，只清没有引用的', async (_label, reading) => {
    const { e, shot, outcome } = await thinWhile(reading)
    expect(outcome.removed).toEqual([])
    expect(new Set(deferredReasons(outcome))).toEqual(new Set(['snapshots-incomplete']))
    expect(await left(e, 'mem_s')).toEqual(UNTOUCHED)
    expect(thinWarns()).toHaveLength(1)
    expect((await e.snapshots.get(shot.id))?.data).toHaveLength(1)
    const again = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(again.removed.map(r => r.memoryId)).toEqual(['mem_free'])
    expect(again.deferred).toEqual([])
  })

  it('快照文件有同步冲突留下的副本、旁边有别的文件：照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const shot = await e.snapshots.capture({ operation: 'manual', description: '一份', records: [pageAt('mem_else', '现在')] }, NOW)
    await writeFile(join(shotsDir(), `${shot.id} (冲突副本).json`), await readFile(join(shotsDir(), `${shot.id}.json`)))
    await writeFile(join(shotsDir(), '.DS_Store'), 'x')
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.deferred).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(CLEANED_LEFT)
    expect(warns).toEqual([])
  })
})

describe('推迟时的那条 warn 点名第一个挡路的目录和原因', () => {
  const inWs = { scope: 'workspace', workspacePath: WS } as const
  const brokenMemory = '---\nid: mem_broken\nname: [没闭合\n---\n'
  it.each<[string, () => Promise<[dir: string, reason: string]>]>([
    ['点开头的目录标记是空的，里面有记忆', async () => {
      const dir = join(root, '.synced')
      await placeDecision(dir)
      await writeFile(join(dir, '.workspace'), '\n')
      return [dir, '目录读不了或缺标记']
    }],
    ['根目录里有一条断链', async () => {
      const link = join(root, 'away-project')
      await symlink(join(outside, 'away'), link, 'dir')
      return [link, '核实不了：断链、读不了、缺标记或名字认不出']
    }],
    ['项目里有解析不了的记忆文件', async () => {
      await mkdir(join(wsDir(), '.archive'), { recursive: true })
      await writeFile(join(wsDir(), '.archive', 'broken.md'), brokenMemory)
      return [join(wsDir(), '.archive'), '有记忆文件读不出或解析不了']
    }],
    ['全局这一层有解析不了的记忆文件', async () => {
      await writeFile(join(globalDir(), 'broken.md'), brokenMemory)
      return [globalDir(), '有记忆文件读不出或解析不了']
    }],
    ['项目目录缺标记', async () => {
      await rm(join(wsDir(), '.workspace'))
      return [wsDir(), '目录读不了或缺标记']
    }],
    ['别的记忆的历史版本解析不了', async () => {
      const dir = join(wsDir(), HISTORY_DIR, 'mem_other')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'broken.md'), brokenMemory)
      return [dir, '有历史版本读不出或解析不了']
    }],
    ['自己的历史版本解析不了', async () => {
      const dir = join(globalDir(), HISTORY_DIR, 'mem_s')
      await writeFile(join(dir, 'broken.md'), brokenMemory)
      return [dir, '有历史版本读不出或解析不了']
    }],
    ['快照文件解析不了', async () => {
      const dir = join(root, STATE_DIR, 'snapshots')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'snap_broken.json'), '{ 没写完')
      return [dir, '快照没有都读到']
    }],
  ])('%s', async (_label, block) => {
    const e = env()
    await withChain(e, 'mem_s')
    await withProject(e)
    const [dir, reason] = await block()
    const outcome = await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    expect(outcome.removed).toEqual([])
    expect(thinWarns().filter(w => w.includes('没疏化'))).toEqual([expect.stringContaining(`第一个挡路的目录：${dir}（${reason}）`)])
  })

  it('点名的是真挡住它的：别的项目也读不全时，说的是这个项目自己的', async () => {
    const e = env()
    await withChain(e, 'mem_p', wsLayer(), inWs)
    await withProject(e, WS2)
    await writeFile(join(wsDir(WS2), 'broken.md'), brokenMemory)
    const own = join(wsDir(), HISTORY_DIR, 'mem_other')
    await mkdir(own, { recursive: true })
    await writeFile(join(own, 'broken.md'), brokenMemory)
    await thinHistory(e.deps, IN_WS, CLEANUP, NOW, log)
    expect(thinWarns().filter(w => w.includes('没疏化'))).toEqual([expect.stringContaining(`第一个挡路的目录：${own}（`)])
  })

  // Windows 的文件名里不能有换行
  it.skipIf(process.platform === 'win32')('目录名里的密钥遮掉，换行折成一行', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const link = join(root, `away\n${FAKE_SECRET.sk}`)
    await symlink(join(outside, 'away'), link, 'dir')
    await thinHistory(e.deps, GLOBAL, CLEANUP, NOW, log)
    const [warned] = thinWarns()
    expect(warned).toContain('第一个挡路的目录：')
    expect(warned).not.toContain(FAKE_SECRET.sk)
    expect(warned).not.toContain('\n')
  })
})
