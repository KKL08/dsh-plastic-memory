import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile, readdir, readlink, rm, stat, symlink } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { workspaceDirName } from '../../src/storage/paths.ts'
import { SidecarStore, STATE_DIR, RECALL_STATS_FILE } from '../../src/storage/sidecar.ts'
import { KV_IMPORT_MARKER, KV_IMPORT_LOCK, type LegacyKvTables } from '../../src/storage/legacy-kv-import.ts'
import { kvImportMarkerSchema } from '../../src/storage/schema.ts'
import { memorySnapshotSchema, type MemorySnapshot, type PendingDecision, type ScanCacheEntry } from '../../src/governance/schema.ts'
import { record } from '../helpers/record.ts'

// 进程边界的失败注入与观察：记录写文件 / 改名的路径，按条件让一次 writeFile（写到一半）或 rename 失败。
// 不设故障时原样透传。
type FsFault = { op: 'writeFile' | 'rename'; target: string } | { op: 'readFile'; target: string; code: string }
const { fsLog } = vi.hoisted(() => ({
  fsLog: { fault: undefined as FsFault | undefined, writes: [] as string[], renames: [] as Array<[string, string]> },
}))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const injected = () => Object.assign(new Error('ENOSPC: injected failure'), { code: 'ENOSPC' })
  const writeFile = vi.fn(async (...args: Parameters<typeof actual.writeFile>) => {
    const path = String(args[0])
    fsLog.writes.push(path)
    const fault = fsLog.fault
    if (fault?.op === 'writeFile' && path.startsWith(`${fault.target}.tmp-`)) {
      fsLog.fault = undefined
      await actual.writeFile(path, String(args[1]).slice(0, Math.floor(String(args[1]).length / 2)), 'utf8')
      throw injected()
    }
    return actual.writeFile(...args)
  })
  const rename = vi.fn(async (...args: Parameters<typeof actual.rename>) => {
    fsLog.renames.push([String(args[0]), String(args[1])])
    const fault = fsLog.fault
    if (fault?.op === 'rename' && String(args[1]) === fault.target) {
      fsLog.fault = undefined
      throw injected()
    }
    return actual.rename(...args)
  })
  const readFile = vi.fn(async (...args: Parameters<typeof actual.readFile>) => {
    const fault = fsLog.fault
    if (fault?.op === 'readFile' && String(args[0]) === fault.target) {
      fsLog.fault = undefined
      throw Object.assign(new Error(`${fault.code}: injected failure`), { code: fault.code })
    }
    return actual.readFile(...args)
  }) as typeof actual.readFile
  return { ...actual, writeFile, rename, readFile }
})
afterEach(() => { fsLog.fault = undefined; fsLog.writes = []; fsLog.renames = [] })

const schemas = sidecarSchemas

function snap(id: string, partial: Partial<MemorySnapshot> = {}): MemorySnapshot {
  return { id, createdAt: 1, operation: 'manual', description: id, memoryIds: [], data: [], ...partial }
}
function pd(id: string, partial: Partial<PendingDecision> = {}): PendingDecision {
  return { id, memoryIds: ['mem_a', 'mem_b'], summary: id, firstSeenAt: 1, ...partial }
}
function cacheEntry(id: string): ScanCacheEntry {
  return { id, scannedAt: 1, scope: 'all', findings: [] }
}

/** 收集 warn，坏文件跳过要留痕。 */
function makeLog() {
  const warns: string[] = []
  return { warns, log: { info() {}, warn: (m: string) => { warns.push(m) }, error() {} } }
}

let root: string
let state: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-sidecar-'))
  state = join(root, STATE_DIR)
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

async function exists(path: string) {
  return stat(path).then(() => true, () => false)
}

/** 递归列出 .state 下所有文件（相对路径）。 */
async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory() && prefix === '' && e.name === 'lock') continue // 写锁的锁库目录：常驻、不存数据，不算侧表文件
    if (e.isDirectory()) out.push(...await listFiles(join(dir, e.name), `${prefix}${e.name}/`))
    else out.push(prefix + e.name)
  }
  return out.sort()
}

describe('SidecarStore：四张表落 .state/', () => {
  it('构造不做 I/O：.state/ 不存在', async () => {
    new SidecarStore({ root, schemas })
    expect(await exists(state)).toBe(false)
  })

  it('snapshots：每条一个 snapshots/<id>.json，get / list / delete', async () => {
    const s = new SidecarStore({ root, schemas })
    await s.snapshots.put('snap_a', snap('snap_a'))
    await s.snapshots.put('snap_b', snap('snap_b', { data: [record({ id: 'mem_x' })] }))
    const raw = JSON.parse(await readFile(join(state, 'snapshots', 'snap_b.json'), 'utf8'))
    expect(memorySnapshotSchema.parse(raw).data[0]!.id).toBe('mem_x')
    expect((await s.snapshots.get('snap_a'))?.description).toBe('snap_a')
    expect((await s.snapshots.list()).map(([k]) => k).sort()).toEqual(['snap_a', 'snap_b'])
    expect(await s.snapshots.delete('snap_a')).toBe(true)
    expect(await s.snapshots.delete('snap_a')).toBe(false)
    expect(await s.snapshots.get('snap_a')).toBeUndefined()
    expect(await exists(join(state, 'snapshots', 'snap_a.json'))).toBe(false)
  })

  it('pending：每条一个 pending/<id>.json；覆盖写取最新值', async () => {
    const s = new SidecarStore({ root, schemas })
    await s.pending.put('pd_a', pd('pd_a'))
    await s.pending.put('pd_a', pd('pd_a', { summary: '改过' }))
    expect(await listFiles(join(state, 'pending'))).toEqual(['pd_a.json'])
    expect((await s.pending.get('pd_a'))?.summary).toBe('改过')
    expect(await s.pending.list()).toEqual([['pd_a', pd('pd_a', { summary: '改过' })]])
  })

  it('scan-cache：文件名是 sha1(缓存键)，list 还原原始缓存键', async () => {
    const s = new SidecarStore({ root, schemas })
    const key = 'cache_/home/dev/proj'
    await s.scanCache.put(key, cacheEntry(key))
    const hashed = createHash('sha1').update(key).digest('hex')
    expect(await listFiles(join(state, 'scan-cache'))).toEqual([`${hashed}.json`])
    expect(await s.scanCache.get(key)).toEqual(cacheEntry(key))
    expect(await s.scanCache.list()).toEqual([[key, cacheEntry(key)]])
    expect(await s.scanCache.delete(key)).toBe(true)
    expect(await s.scanCache.list()).toEqual([])
  })

  it('recall-stats：整张表一个 recall-stats.json；删不存在的键不建文件', async () => {
    const s = new SidecarStore({ root, schemas })
    expect(await s.recallStats.delete('mem_none')).toBe(false)
    expect(await s.recallStats.get('mem_none')).toBeUndefined()
    expect(await exists(state)).toBe(false)

    await s.recallStats.put('mem_a', { id: 'mem_a', recallCount: 1, lastRecalledAt: 10 })
    await s.recallStats.put('mem_b', { id: 'mem_b', recallCount: 2, lastRecalledAt: null })
    const raw = JSON.parse(await readFile(join(state, RECALL_STATS_FILE), 'utf8'))
    expect(Object.keys(raw).sort()).toEqual(['mem_a', 'mem_b'])
    expect(await s.recallStats.get('mem_b')).toEqual({ id: 'mem_b', recallCount: 2, lastRecalledAt: null })
    expect(await s.recallStats.delete('mem_a')).toBe(true)
    expect((await s.recallStats.list()).map(([k]) => k)).toEqual(['mem_b'])
  })

  it('recall-stats.putMany：一次写入多条、与已有条目合并，只换一次文件', async () => {
    const s = new SidecarStore({ root, schemas })
    await s.recallStats.put('mem_a', { id: 'mem_a', recallCount: 1, lastRecalledAt: 1 })
    const before = (await stat(join(state, RECALL_STATS_FILE))).ino
    await s.recallStats.putMany([
      ['mem_b', { id: 'mem_b', recallCount: 2, lastRecalledAt: 2 }],
      ['mem_c', { id: 'mem_c', recallCount: 3, lastRecalledAt: 3 }],
    ])
    expect((await s.recallStats.list()).map(([k]) => k).sort()).toEqual(['mem_a', 'mem_b', 'mem_c'])
    expect((await stat(join(state, RECALL_STATS_FILE))).ino).not.toBe(before) // tmp + rename 换了文件
    expect((await listFiles(state)).filter(f => f.includes('.tmp-'))).toEqual([])
  })

  it('recall-stats 跨实例可见：另一个实例（模拟另一进程）写入后本实例读到新值', async () => {
    const a = new SidecarStore({ root, schemas })
    const b = new SidecarStore({ root, schemas })
    await a.recallStats.put('mem_a', { id: 'mem_a', recallCount: 1, lastRecalledAt: 1 })
    expect((await b.recallStats.get('mem_a'))?.recallCount).toBe(1)
    await b.recallStats.put('mem_a', { id: 'mem_a', recallCount: 5, lastRecalledAt: 2 })
    expect((await a.recallStats.get('mem_a'))?.recallCount).toBe(5)
  })

  /** 四张侧表各并发写 10 条。 */
  const writeConcurrently = (s: Store) => Promise.all([
    ...Array.from({ length: 10 }, (_, i) => s.snapshots.put(`snap_${i}`, snap(`snap_${i}`))),
    ...Array.from({ length: 10 }, (_, i) => s.pending.put(`pd_${i}`, pd(`pd_${i}`))),
    ...Array.from({ length: 10 }, (_, i) => s.scanCache.put(`cache_${i}`, cacheEntry(`cache_${i}`))),
    ...Array.from({ length: 10 }, (_, i) => s.recallStats.put(`mem_${i}`, { id: `mem_${i}`, recallCount: i, lastRecalledAt: null })),
  ])

  it('并发写入后目录里没有 tmp 残留', async () => {
    await writeConcurrently(new SidecarStore({ root, schemas }))
    expect((await listFiles(state)).filter(f => f.includes('.tmp-'))).toEqual([])
  })

  it('并发写入不丢条目：分文件的三张表各 10 个文件，单文件表进程内串行、10 条都在', async () => {
    const s = new SidecarStore({ root, schemas })
    await writeConcurrently(s)
    const files = await listFiles(state)
    expect(files.filter(f => f.startsWith('snapshots/'))).toHaveLength(10)
    expect(files.filter(f => f.startsWith('pending/'))).toHaveLength(10)
    expect(files.filter(f => f.startsWith('scan-cache/'))).toHaveLength(10)
    expect(await s.recallStats.list()).toHaveLength(10)
  })

  type Store = SidecarStore<MemorySnapshot, PendingDecision, ScanCacheEntry, { id: string }>
  const sha1 = (key: string) => createHash('sha1').update(key).digest('hex')
  /** 四张侧表各一组：先写旧值，再覆盖成新值；file 是这条落盘的文件，read 用另一个实例（另一个读者）读回。 */
  const tables: Array<{ name: string; file: () => string; write: (s: Store, version: 'old' | 'new') => Promise<void>; read: (s: Store) => Promise<unknown> }> = [
    {
      name: 'snapshots', file: () => join(state, 'snapshots', 'snap_1.json'),
      write: (s, v) => s.snapshots.put('snap_1', snap('snap_1', { description: `${v} 版说明` })),
      read: s => s.snapshots.get('snap_1'),
    },
    {
      name: 'pending', file: () => join(state, 'pending', 'pd_1.json'),
      write: (s, v) => s.pending.put('pd_1', pd('pd_1', { summary: `${v} 版摘要` })),
      read: s => s.pending.get('pd_1'),
    },
    {
      name: 'scan-cache', file: () => join(state, 'scan-cache', `${sha1('/proj')}.json`),
      write: (s, v) => s.scanCache.put('/proj', { ...cacheEntry('/proj'), scannedAt: v === 'old' ? 1 : 2 }),
      read: s => s.scanCache.get('/proj'),
    },
    {
      name: 'recall-stats', file: () => join(state, RECALL_STATS_FILE),
      write: (s, v) => s.recallStats.put('mem_a', { id: 'mem_a', recallCount: v === 'old' ? 1 : 2, lastRecalledAt: null }),
      read: s => s.recallStats.list(),
    },
  ]

  it.each(tables.flatMap(t => (['writeFile', 'rename'] as const).map(op => ({ ...t, op }))))(
    '原子写（$name）：覆盖已有数据时 $op 失败，读者只看到完整旧值；写入走临时文件 + rename，不原地覆盖',
    async ({ file, write, read, op }) => {
      const writer = new SidecarStore({ root, schemas })
      await write(writer, 'old')
      const oldBytes = await readFile(file())
      const oldValue = await read(new SidecarStore({ root, schemas }))
      expect(oldValue).toBeDefined()

      fsLog.writes = []
      fsLog.renames = []
      fsLog.fault = { op, target: file() }
      await expect(write(writer, 'new')).rejects.toThrow('injected failure')
      expect(fsLog.fault).toBeUndefined() // 故障确实在这一次覆盖写里触发
      // 没有直接写目标文件；写的是它旁边的临时文件
      expect(fsLog.writes).not.toContain(file())
      expect(fsLog.writes.some(p => p.startsWith(`${file()}.tmp-`))).toBe(true)
      expect(await readFile(file())).toEqual(oldBytes)
      expect(await read(new SidecarStore({ root, schemas }))).toEqual(oldValue)

      // 同一实例下一次写照常成功，经临时文件 rename 成目标文件
      fsLog.renames = []
      await write(writer, 'new')
      expect(fsLog.renames).toHaveLength(1)
      expect(fsLog.renames[0]![0].startsWith(`${file()}.tmp-`)).toBe(true)
      expect(fsLog.renames[0]![1]).toBe(file())
      expect(await read(new SidecarStore({ root, schemas }))).not.toEqual(oldValue)
    },
  )

  it('坏 JSON 与不合 schema 的文件跳过并记日志，不抛；在途 tmp 文件不当成条目', async () => {
    const { warns, log } = makeLog()
    const s = new SidecarStore({ root, schemas, log })
    await s.snapshots.put('snap_ok', snap('snap_ok'))
    await writeFile(join(state, 'snapshots', 'snap_broken.json'), '{ not json', 'utf8')
    await writeFile(join(state, 'snapshots', 'snap_shape.json'), JSON.stringify({ id: 'snap_shape' }), 'utf8')
    await writeFile(join(state, 'snapshots', 'snap_x.json.tmp-1-abc'), JSON.stringify(snap('snap_x')), 'utf8')
    expect((await s.snapshots.list()).map(([k]) => k)).toEqual(['snap_ok'])
    expect(await s.snapshots.get('snap_broken')).toBeUndefined()
    expect(await s.snapshots.get('snap_shape')).toBeUndefined()
    expect(warns.some(w => w.includes('snap_broken.json'))).toBe(true)
    expect(warns.some(w => w.includes('snap_shape.json'))).toBe(true)
  })

  it('recall-stats.json 整体坏掉按空表读、不抛；单条不合 schema 只跳过那一条', async () => {
    const { warns, log } = makeLog()
    const s = new SidecarStore({ root, schemas, log })
    await mkdir(state, { recursive: true })
    await writeFile(join(state, RECALL_STATS_FILE), 'garbage', 'utf8')
    expect(await s.recallStats.list()).toEqual([])
    expect(warns.length).toBeGreaterThan(0)

    await writeFile(join(state, RECALL_STATS_FILE), JSON.stringify({
      mem_ok: { id: 'mem_ok', recallCount: 1, lastRecalledAt: null },
      mem_bad: { id: 'mem_bad', recallCount: 'many' },
    }), 'utf8')
    expect((await s.recallStats.list()).map(([k]) => k)).toEqual(['mem_ok'])
    expect(warns.some(w => w.includes('mem_bad'))).toBe(true)
  })

  it.each([
    ['数组', '[1, 2]'],
    ['字符串', '"text"'],
    ['数字', '42'],
    ['null', 'null'],
  ])('recall-stats.json 是合法 JSON 但不是对象（%s）：按空表读、不抛，记一条日志', async (_label, text) => {
    const { warns, log } = makeLog()
    const s = new SidecarStore({ root, schemas, log })
    await mkdir(state, { recursive: true })
    await writeFile(join(state, RECALL_STATS_FILE), text, 'utf8')
    expect(await s.recallStats.list()).toEqual([])
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain(RECALL_STATS_FILE)
    expect(warns[0]).toContain('不是对象')
  })

  it('put 的键必须等于值的 id（list 从文件内容还原键）', async () => {
    const s = new SidecarStore({ root, schemas })
    await expect(s.snapshots.put('snap_a', snap('snap_b'))).rejects.toThrow()
    await expect(s.scanCache.put('k1', cacheEntry('k2'))).rejects.toThrow()
  })
})

describe('pending 认领', () => {
  it('同一条只有一个持有者，两个实例（两个进程）之间同样互斥；释放后可再认领；认领文件不当条目读', async () => {
    const a = new SidecarStore({ root, schemas })
    const b = new SidecarStore({ root, schemas })
    await a.pending.put('pd_a', pd('pd_a'))
    const release = await a.pending.claim('pd_a')
    expect(release).toBeDefined()
    expect(await a.pending.claim('pd_a')).toBeUndefined()
    expect(await b.pending.claim('pd_a')).toBeUndefined()
    expect(await b.pending.claim('pd_b')).toBeDefined()
    expect((await b.pending.list()).map(([k]) => k)).toEqual(['pd_a'])
    await release!()
    expect(await b.pending.claim('pd_a')).toBeDefined()
  })

  it('释放只删自己的认领：被当成残留清掉、别人又认领了，旧持有者释放时不动新的', async () => {
    const s = new SidecarStore({ root, schemas })
    const stale = await s.pending.claim('pd_a')
    await writeFile(join(state, 'pending', 'pd_a.claim'), JSON.stringify({ pid: process.pid, at: Date.now(), id: 'newer' }))
    await stale!()
    expect(JSON.parse(await readFile(join(state, 'pending', 'pd_a.claim'), 'utf8')).id).toBe('newer')
  })
})

describe('SidecarStore：KV 导入协议', () => {
  /** 旧 KV 替身。open 在调用那一刻拷下两张表；discard 先跑 onDiscard（可抛错），不抛才清空两张表（像宿主那样删行）。 */
  function legacyOf(tables: Partial<LegacyKvTables>, opts: { onDiscard?: () => Promise<void> } = {}) {
    let calls = 0
    let discards = 0
    const rows = { snapshots: [...(tables.snapshots ?? [])], pending: [...(tables.pending ?? [])] }
    const open = async (): Promise<LegacyKvTables> => {
      calls++
      return {
        snapshots: [...rows.snapshots],
        pending: [...rows.pending],
        discard: async () => {
          discards++
          if (opts.onDiscard) await opts.onDiscard()
          rows.snapshots = []
          rows.pending = []
        },
      }
    }
    return { open, calls: () => calls, discards: () => discards }
  }
  async function readMarker() {
    return kvImportMarkerSchema.parse(JSON.parse(await readFile(join(state, KV_IMPORT_MARKER), 'utf8')))
  }

  it('无旧 KV：首次访问写 source: none 的标记', async () => {
    const s = new SidecarStore({ root, schemas, now: () => 42 })
    expect(await s.snapshots.list()).toEqual([])
    expect(await readMarker()).toEqual({ version: 1, importedAt: 42, source: 'none', counts: { snapshots: 0, pending: 0 } })
  })

  it('旧 KV 服务暂时缺席（openLegacyKv 返回 undefined）：不写标记，本进程只探测一次；下个实例重新探测，服务在了就导入', async () => {
    let probes = 0
    const absent = new SidecarStore({ root, schemas, openLegacyKv: async () => { probes++; return undefined } })
    await absent.snapshots.put('snap_n', snap('snap_n'))
    expect(await exists(join(state, KV_IMPORT_MARKER))).toBe(false)
    await absent.pending.list()
    await absent.scanCache.get('x')
    expect(probes).toBe(1)
    expect(await exists(join(state, KV_IMPORT_MARKER))).toBe(false)

    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a')]], pending: [['pd_a', pd('pd_a')]] })
    const next = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect((await next.snapshots.list()).map(([k]) => k).sort()).toEqual(['snap_a', 'snap_n'])
    expect((await next.pending.list()).map(([k]) => k)).toEqual(['pd_a'])
    expect(await readMarker()).toMatchObject({ source: 'kv', counts: { snapshots: 1, pending: 1 } })
    expect(legacy.calls()).toBe(1)
  })

  it('旧 KV 服务在但两张表都空：写 source: none 的标记，不丢弃', async () => {
    const legacy = legacyOf({})
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open, now: () => 9 })
    expect(await s.snapshots.list()).toEqual([])
    expect(await readMarker()).toEqual({ version: 1, importedAt: 9, source: 'none', counts: { snapshots: 0, pending: 0 } })
    expect(legacy.discards()).toBe(0)
  })

  it('有旧 KV：首次访问前导入 snapshots 与 pending，写 source: kv 的标记与条数', async () => {
    const legacy = legacyOf({
      snapshots: [['snap_a', snap('snap_a')], ['snap_b', snap('snap_b')]],
      pending: [['pd_a', pd('pd_a')]],
    })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open, now: () => 7 })
    expect((await s.pending.list()).map(([k]) => k)).toEqual(['pd_a'])
    expect((await s.snapshots.list()).map(([k]) => k).sort()).toEqual(['snap_a', 'snap_b'])
    expect(await readMarker()).toEqual({ version: 1, importedAt: 7, source: 'kv', counts: { snapshots: 2, pending: 1 }, discarded: true })
    expect(legacy.calls()).toBe(1)
  })

  it('并发首次访问只导入一次', async () => {
    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a')]] })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    await Promise.all([s.snapshots.list(), s.pending.list(), s.scanCache.get('x'), s.snapshots.put('snap_n', snap('snap_n'))])
    expect(legacy.calls()).toBe(1)
    expect((await s.snapshots.list()).map(([k]) => k).sort()).toEqual(['snap_a', 'snap_n'])
  })

  it('标记已存在：不再打开旧 KV', async () => {
    await new SidecarStore({ root, schemas }).snapshots.list() // 写 none 标记
    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a')]] })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect(await s.snapshots.list()).toEqual([])
    expect(legacy.calls()).toBe(0)
  })

  it('召回统计不经导入屏障：只碰 recall-stats 不触发导入', async () => {
    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a')]] })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    await s.recallStats.get('mem_a')
    await s.recallStats.put('mem_a', { id: 'mem_a', recallCount: 1, lastRecalledAt: null })
    expect(legacy.calls()).toBe(0)
    expect(await exists(join(state, KV_IMPORT_MARKER))).toBe(false)
  })

  it('导入中断后续传：已迁入且被改过的条目不被覆盖，缺的补上，标记出现', async () => {
    // 上次导入写了两条就崩了（无标记）；之后插件改过其中一条
    await mkdir(join(state, 'snapshots'), { recursive: true })
    await mkdir(join(state, 'pending'), { recursive: true })
    await writeFile(join(state, 'snapshots', 'snap_a.json'), JSON.stringify(snap('snap_a')), 'utf8')
    await writeFile(join(state, 'pending', 'pd_a.json'), JSON.stringify(pd('pd_a', { summary: '迁移后改过' })), 'utf8')
    const legacy = legacyOf({
      snapshots: [['snap_a', snap('snap_a')], ['snap_b', snap('snap_b')]],
      pending: [['pd_a', pd('pd_a', { summary: 'KV 里的旧值' })], ['pd_b', pd('pd_b')]],
    })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect((await s.pending.get('pd_a'))?.summary).toBe('迁移后改过')
    expect((await s.pending.get('pd_b'))?.id).toBe('pd_b')
    expect((await s.snapshots.list()).map(([k]) => k).sort()).toEqual(['snap_a', 'snap_b'])
    expect((await readMarker()).counts).toEqual({ snapshots: 2, pending: 2 })
    expect((await listFiles(state)).filter(f => f.includes('.tmp-'))).toEqual([])
  })

  it('续传时目标文件已存在但解析不了（不支持硬链接的卷上导入中断留下的半截文件）：换成完整内容；能解析的已有目标照旧跳过', async () => {
    await mkdir(join(state, 'snapshots'), { recursive: true })
    await mkdir(join(state, 'pending'), { recursive: true })
    await writeFile(join(state, 'snapshots', 'snap_a.json'), JSON.stringify(snap('snap_a')).slice(0, 25), 'utf8')
    await writeFile(join(state, 'snapshots', 'snap_b.json'), JSON.stringify({ id: 'snap_b' }), 'utf8')
    await writeFile(join(state, 'pending', 'pd_a.json'), JSON.stringify(pd('pd_a', { summary: '迁移后改过' })), 'utf8')
    const legacy = legacyOf({
      snapshots: [['snap_a', snap('snap_a', { description: 'KV 里的完整内容' })], ['snap_b', snap('snap_b', { description: 'KV 里的 b' })]],
      pending: [['pd_a', pd('pd_a', { summary: 'KV 里的旧值' })]],
    })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect((await s.snapshots.get('snap_a'))?.description).toBe('KV 里的完整内容')
    expect((await s.snapshots.get('snap_b'))?.description).toBe('KV 里的 b')
    expect((await s.pending.get('pd_a'))?.summary).toBe('迁移后改过')
    expect((await readMarker()).counts).toEqual({ snapshots: 2, pending: 1 })
    expect((await listFiles(state)).filter(f => f.includes('.tmp-'))).toEqual([])
  })

  it('续传时读已有目标遇到权限或 I/O 错误：不当成坏文件覆盖，本次导入中止、不写标记，目标原样', async () => {
    await mkdir(join(state, 'snapshots'), { recursive: true })
    const target = join(state, 'snapshots', 'snap_a.json')
    const redacted = JSON.stringify(snap('snap_a', { description: '已脱敏' }))
    await writeFile(target, redacted, 'utf8')
    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a', { description: 'KV 里的明文' })]] })
    fsLog.fault = { op: 'readFile', target, code: 'EACCES' }
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open, log: makeLog().log })
    await s.snapshots.list()
    expect(await readFile(target, 'utf8')).toBe(redacted)
    expect(await exists(join(state, KV_IMPORT_MARKER))).toBe(false)
    expect(legacy.discards()).toBe(0)
  })

  it('排他创建时目标还在、读时已被别处删掉：不拿旧 KV 的值重建', async () => {
    await mkdir(join(state, 'pending'), { recursive: true })
    const target = join(state, 'pending', 'pd_a.json')
    await writeFile(target, JSON.stringify(pd('pd_a')), 'utf8')
    const legacy = legacyOf({ pending: [['pd_a', pd('pd_a', { summary: 'KV 里的旧值' })]] })
    fsLog.fault = { op: 'readFile', target, code: 'ENOENT' }
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    await s.pending.list()
    expect(fsLog.renames.filter(([, to]) => to === target)).toEqual([])
    expect((await readMarker()).counts.pending).toBe(0)
  })

  it('旧 KV 里不合 schema 或键不能当文件名的条目跳过并记日志，其余照常导入', async () => {
    const { warns, log } = makeLog()
    const legacy = legacyOf({
      snapshots: [['snap_ok', snap('snap_ok')], ['snap_bad', { id: 'snap_bad' }], ['../evil', snap('../evil')]],
    })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open, log })
    expect((await s.snapshots.list()).map(([k]) => k)).toEqual(['snap_ok'])
    expect((await readMarker()).counts.snapshots).toBe(1)
    expect(warns.some(w => w.includes('snap_bad'))).toBe(true)
    expect(warns.some(w => w.includes('../evil'))).toBe(true)
    expect(await exists(join(root, 'evil.json'))).toBe(false)
  })

  it('打开旧 KV 失败：不写标记、记日志，侧表照常可用；下一个实例（下次启动）重试', async () => {
    const { warns, log } = makeLog()
    const s = new SidecarStore({ root, schemas, log, openLegacyKv: async () => { throw new Error('domain busy') } })
    await s.snapshots.put('snap_n', snap('snap_n'))
    expect((await s.snapshots.list()).map(([k]) => k)).toEqual(['snap_n'])
    expect(await exists(join(state, KV_IMPORT_MARKER))).toBe(false)
    expect(warns.some(w => w.includes('domain busy'))).toBe(true)

    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a')]] })
    const next = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect((await next.snapshots.list()).map(([k]) => k).sort()).toEqual(['snap_a', 'snap_n'])
    expect((await readMarker()).source).toBe('kv')
  })

  it('标记文件坏掉按缺失处理，重新导入（排他创建保证不覆盖）；损坏只告警一次', async () => {
    const { warns, log } = makeLog()
    await mkdir(state, { recursive: true })
    await writeFile(join(state, KV_IMPORT_MARKER), '{ broken', 'utf8')
    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a')]] })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open, log })
    expect((await s.snapshots.list()).map(([k]) => k)).toEqual(['snap_a'])
    expect(legacy.calls()).toBe(1)
    expect(warns.filter(w => w.includes('导入标记损坏'))).toHaveLength(1)
    expect((await readMarker()).source).toBe('kv')
  })

  it('导入完成后丢弃旧 KV 行：恰好一次，且发生在标记写下之后', async () => {
    let markerAtDiscard: boolean | undefined
    const legacy = legacyOf(
      { snapshots: [['snap_a', snap('snap_a')]], pending: [['pd_a', pd('pd_a')]] },
      { onDiscard: async () => { markerAtDiscard = await exists(join(state, KV_IMPORT_MARKER)) } },
    )
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    await s.snapshots.list()
    await s.pending.list()
    expect(legacy.discards()).toBe(1)
    expect(markerAtDiscard).toBe(true)
  })

  it('标记已存在：不丢弃旧 KV', async () => {
    await new SidecarStore({ root, schemas }).snapshots.list() // 写 none 标记
    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a')]] })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    await s.snapshots.list()
    expect(legacy.discards()).toBe(0)
  })

  it('丢弃失败只记日志：本次操作照常成功，标记保留', async () => {
    const { warns, log } = makeLog()
    const legacy = legacyOf(
      { snapshots: [['snap_a', snap('snap_a')]] },
      { onDiscard: async () => { throw new Error('kv locked') } },
    )
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open, log })
    expect((await s.snapshots.list()).map(([k]) => k)).toEqual(['snap_a'])
    expect(legacy.discards()).toBe(1)
    expect(warns.some(w => w.includes('kv locked'))).toBe(true)
    expect((await readMarker()).source).toBe('kv')
  })

  it('丢弃后标记再丢失：重新导入找不到旧行，期间删掉的待决不会复活', async () => {
    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a')]], pending: [['pd_a', pd('pd_a')]] })
    const first = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect((await first.pending.list()).map(([k]) => k)).toEqual(['pd_a'])
    expect(await first.pending.delete('pd_a')).toBe(true) // 冲突已处理
    await rm(join(state, KV_IMPORT_MARKER))

    const second = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect(await second.pending.list()).toEqual([])
    expect(legacy.calls()).toBe(2)
    expect((await readMarker()).counts).toEqual({ snapshots: 0, pending: 0 })
  })

  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>(r => { resolve = r })
    return { promise, resolve }
  }

  it('两个进程同时启动：先导完的一方之后被处理掉的待决，不会被晚一步的导入者写回来', async () => {
    const legacy = legacyOf({ pending: [['pd_p', pd('pd_p')]] })
    /** open 拷下行之后停在 gate 上，模拟取完旧行还没写盘的进程。 */
    const gatedOpen = (gate: Promise<void>, opened: () => void) => async () => {
      const tables = await legacy.open()
      opened()
      await gate
      return tables
    }
    const aGate = deferred(), aOpened = deferred(), bGate = deferred(), bOpened = deferred(), bReached = deferred()
    const a = new SidecarStore({ root, schemas, openLegacyKv: gatedOpen(aGate.promise, aOpened.resolve) })
    // B 的 now 被调到 = B 已越过标记检查（走到导入锁或写标记）；open 被调到同理
    const b = new SidecarStore({ root, schemas, openLegacyKv: gatedOpen(bGate.promise, bOpened.resolve), now: () => { bReached.resolve(); return Date.now() } })

    const aList = a.pending.list()
    await aOpened.promise // A 正在导入，标记未写
    const bList = b.pending.list()
    await Promise.race([bOpened.promise, bReached.promise])
    aGate.resolve()
    expect((await aList).map(([k]) => k)).toEqual(['pd_p'])
    expect(await a.pending.delete('pd_p')).toBe(true) // 迁移完成后用户处理掉了 P
    bGate.resolve()
    await bList

    expect(await b.pending.list()).toEqual([])
    expect(await a.pending.get('pd_p')).toBeUndefined()
    expect(legacy.calls()).toBe(1) // B 在锁内看到标记，没有再取旧行
  })

  it.each([
    ['早先版本写的标记（无 discarded 字段）', {}],
    ['discarded: false', { discarded: false }],
  ])('标记写下但旧行没删（%s）：下次启动补删旧行，不重新导入', async (_, extra) => {
    await mkdir(state, { recursive: true })
    await writeFile(join(state, KV_IMPORT_MARKER), JSON.stringify({ version: 1, importedAt: 1, source: 'kv', counts: { snapshots: 1, pending: 1 }, ...extra }), 'utf8')
    // 导入之后用户处理掉了 pd_a、删了 snap_a，旧行还留在 KV 里
    const legacy = legacyOf({ snapshots: [['snap_a', snap('snap_a')]], pending: [['pd_a', pd('pd_a')]] })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect(await s.pending.list()).toEqual([])
    expect(await s.snapshots.list()).toEqual([])
    expect(legacy.discards()).toBe(1)
    expect(await readMarker()).toEqual({ version: 1, importedAt: 1, source: 'kv', counts: { snapshots: 1, pending: 1 }, discarded: true })

    const again = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    await again.snapshots.list()
    expect(legacy.calls()).toBe(1) // 清理完成后不再打开旧 KV
  })

  it('删除旧行失败：标记记为未清理，下次启动重试删除，期间处理掉的待决不复活', async () => {
    const { warns, log } = makeLog()
    let attempts = 0
    const legacy = legacyOf({ pending: [['pd_a', pd('pd_a')]] }, { onDiscard: async () => { if (++attempts === 1) throw new Error('kv locked') } })
    const first = new SidecarStore({ root, schemas, openLegacyKv: legacy.open, log })
    expect((await first.pending.list()).map(([k]) => k)).toEqual(['pd_a'])
    expect(warns.some(w => w.includes('kv locked'))).toBe(true)
    expect((await readMarker()).discarded).toBe(false)
    expect(await first.pending.delete('pd_a')).toBe(true)

    const second = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect(await second.pending.list()).toEqual([])
    expect(legacy.discards()).toBe(2)
    expect((await readMarker()).discarded).toBe(true)
  })

  it('旧行待清理时宿主没有 KV 服务：标记保持未清理，服务回来后再删', async () => {
    await mkdir(state, { recursive: true })
    await writeFile(join(state, KV_IMPORT_MARKER), JSON.stringify({ version: 1, importedAt: 1, source: 'kv', counts: { snapshots: 0, pending: 1 }, discarded: false }), 'utf8')
    const absent = new SidecarStore({ root, schemas, openLegacyKv: async () => undefined })
    expect(await absent.pending.list()).toEqual([])
    expect((await readMarker()).discarded).toBe(false)

    const legacy = legacyOf({ pending: [['pd_a', pd('pd_a')]] })
    const next = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect(await next.pending.list()).toEqual([])
    expect(legacy.discards()).toBe(1)
    expect((await readMarker()).discarded).toBe(true)
  })

  it.each([
    ['持锁进程已退出', () => ({ pid: spawnSync(process.execPath, ['-e', '']).pid, at: Date.now() })],
    ['锁超时', () => ({ pid: process.pid, at: 0 })],
  ])('导入锁残留（%s）：清掉后照常导入，导完不留锁', async (_, lockOf) => {
    await mkdir(state, { recursive: true })
    await writeFile(join(state, KV_IMPORT_LOCK), JSON.stringify({ ...lockOf(), id: 'stale' }), 'utf8')
    const legacy = legacyOf({ pending: [['pd_a', pd('pd_a')]] })
    const s = new SidecarStore({ root, schemas, openLegacyKv: legacy.open })
    expect((await s.pending.list()).map(([k]) => k)).toEqual(['pd_a'])
    expect((await readMarker()).discarded).toBe(true)
    expect(await listFiles(state)).toEqual([KV_IMPORT_MARKER, 'pending/pd_a.json'])
  })

  it('持锁期间定时刷新锁的时间戳：慢导入超过 60 秒也不会被当成残留清掉，释放后不再刷新', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const lockPath = join(state, KV_IMPORT_LOCK)
      const lockAt = async () => (JSON.parse(await readFile(lockPath, 'utf8')) as { at: number }).at
      let clock = 0
      const legacy = legacyOf({ pending: [['pd_a', pd('pd_a')]] })
      const aGate = deferred(), aOpened = deferred()
      const a = new SidecarStore({
        root, schemas, now: () => clock,
        openLegacyKv: async () => { const t = await legacy.open(); aOpened.resolve(); await aGate.promise; return t },
      })
      const { warns, log } = makeLog()
      let bNowCalls = 0
      const b = new SidecarStore({ root, schemas, log, openLegacyKv: legacy.open, now: () => { bNowCalls++; return clock } })

      const aList = a.pending.list()
      await aOpened.promise // A 持锁，锁时间戳 0
      clock = 65_000
      vi.advanceTimersByTime(10_000)
      await vi.waitFor(async () => { expect(await lockAt()).toBe(65_000) })

      clock = 70_000 // 离加锁已超 60 秒，离上次刷新只有 5 秒
      const bList = b.pending.list()
      await vi.waitFor(() => { expect(bNowCalls).toBeGreaterThanOrEqual(3) }) // B 至少判过一轮锁
      expect(warns.filter(w => w.includes('导入锁残留'))).toEqual([])

      aGate.resolve()
      expect((await aList).map(([k]) => k)).toEqual(['pd_a'])
      await bList
      expect(legacy.calls()).toBe(1)
      expect(await exists(lockPath)).toBe(false)
      vi.advanceTimersByTime(30_000) // 释放后计时器已停，不会重建锁文件
      expect(await exists(lockPath)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('带完整性的列举（listChecked）', () => {
  const quietLog = { info() {}, warn() {}, error() {} }
  const fileOf = (dir: string, key: string) => join(state, dir, `${createHash('sha1').update(key).digest('hex')}.json`)

  it('目录还不存在：空、完整；条目都读得出：完整', async () => {
    const s = new SidecarStore({ root, schemas })
    expect(await s.dreams.listChecked()).toEqual({ entries: [], isComplete: true, unread: [] })
    await s.dreams.put('all', { id: 'all', enabled: true })
    await s.dreams.put('/proj/a', { id: '/proj/a', enabled: false })
    const read = await s.dreams.listChecked()
    expect(read.isComplete).toBe(true)
    expect(read.entries.map(([key]) => key).sort()).toEqual(['/proj/a', 'all'])
    expect(await exists(fileOf('dreams', 'all'))).toBe(true)
  })

  it('有文件解析不了、或形状不对：其余条目照常读出，标成不完整；现有的 list 仍然只是跳过它', async () => {
    const s = new SidecarStore({ root, schemas, log: quietLog })
    await s.dreams.put('all', { id: 'all', enabled: true })
    await s.dreams.put('/proj/a', { id: '/proj/a', enabled: false })
    await writeFile(fileOf('dreams', '/proj/a'), '{ 坏的', 'utf8')
    expect(await s.dreams.listChecked()).toEqual({ entries: [['all', { id: 'all', enabled: true }]], isComplete: false, unread: [basename(fileOf('dreams', '/proj/a'))] })
    expect((await s.dreams.list()).map(([key]) => key)).toEqual(['all'])
    await writeFile(fileOf('dreams', '/proj/a'), JSON.stringify({ id: '/proj/a', enabled: 'yes' }), 'utf8')
    expect((await s.dreams.listChecked()).isComplete).toBe(false)
  })

  it('目录本身读不了：空、不完整', async () => {
    const s = new SidecarStore({ root, schemas, log: quietLog })
    await mkdir(state, { recursive: true })
    await writeFile(join(state, 'activity'), '不是目录', 'utf8')
    expect(await s.activity.listChecked()).toEqual({ entries: [], isComplete: false, unread: [] })
  })

  it('梦境记录表的读改写碰到读不出的条目：抛错、原文件不动；条目不存在时照常新建', async () => {
    const s = new SidecarStore({ root, schemas, log: quietLog })
    await s.dreams.put('/proj/a', { id: '/proj/a', enabled: false })
    const bad = `${await readFile(fileOf('dreams', '/proj/a'), 'utf8')}!`
    await writeFile(fileOf('dreams', '/proj/a'), bad, 'utf8')
    await expect(s.dreams.update('/proj/a', cur => ({ ...cur, id: '/proj/a', enabled: true }))).rejects.toThrow('不覆盖')
    expect(await readFile(fileOf('dreams', '/proj/a'), 'utf8')).toBe(bad)
    expect(await s.dreams.update('usage', cur => ({ ...cur, id: 'usage', runs: [] }))).toBe(true)
  })

  it('条目文件是指向不存在目标的链接时读改写：抛错、不调更新函数，链接原样不动', async () => {
    const s = new SidecarStore({ root, schemas })
    await s.snapshots.put('snap_a', snap('snap_a'))
    const path = join(state, 'snapshots', 'snap_b.json')
    await symlink(join(state, 'nowhere.json'), path)
    const update = vi.fn(() => snap('snap_b'))
    await expect(s.snapshots.update('snap_b', update)).rejects.toThrow('读不出，不覆盖')
    expect(update).not.toHaveBeenCalled()
    expect(await readlink(path)).toBe(join(state, 'nowhere.json'))
  })

  it('条目文件是指向不存在目标的链接：目录项在、读不出，列举不完整，按键读也是读不出', async () => {
    const s = new SidecarStore({ root, schemas, log: quietLog })
    await s.dreams.put('all', { id: 'all', enabled: true })
    await symlink(join(state, 'nowhere.json'), fileOf('dreams', '/proj/a'))
    expect(await s.dreams.listChecked()).toEqual({ entries: [['all', { id: 'all', enabled: true }]], isComplete: false, unread: [basename(fileOf('dreams', '/proj/a'))] })
    await mkdir(join(state, 'model-selections'), { recursive: true })
    await symlink(join(state, 'nowhere.json'), fileOf('model-selections', 'sel'))
    expect(await s.modelSelections.getChecked('sel')).toEqual({ value: undefined, isReadable: false, reason: 'read-failed' })
  })

  it('读不出之后、核对之前文件被删掉：算没有，列举仍完整，按键读是确认没有', async () => {
    let doomed = ''
    // 解析失败记日志的那一刻把文件删掉：读完、核对在不在之前
    const deleting = { info() {}, error() {}, warn(message: string) { if (message.includes('解析失败')) rmSync(doomed, { force: true }) } }
    const s = new SidecarStore({ root, schemas, log: deleting })
    await s.dreams.put('all', { id: 'all', enabled: true })
    doomed = fileOf('dreams', '/proj/a')
    await writeFile(doomed, '{ 坏的', 'utf8')
    expect(await s.dreams.listChecked()).toEqual({ entries: [['all', { id: 'all', enabled: true }]], isComplete: true, unread: [] })
    await mkdir(join(state, 'model-selections'), { recursive: true })
    doomed = fileOf('model-selections', 'sel')
    await writeFile(doomed, '{ 坏的', 'utf8')
    expect(await s.modelSelections.getChecked('sel')).toEqual({ value: undefined, isReadable: true })
  })

  it('在途的临时文件不算条目，也不算读不出', async () => {
    const s = new SidecarStore({ root, schemas })
    await s.dreamMarks.put('global', { id: 'global', runId: 'r1', takenAt: 1, marks: { mem_a: 'f' } })
    await writeFile(`${fileOf('dream-marks', 'global')}.tmp-1-abc`, '{', 'utf8')
    expect(await s.dreamMarks.listChecked()).toEqual({ entries: [['global', { id: 'global', runId: 'r1', takenAt: 1, marks: { mem_a: 'f' } }]], isComplete: true, unread: [] })
  })
})

describe('体检记录表的认领（带心跳）', () => {
  const claimPath = (key: string) => join(state, 'checkups', `${createHash('sha1').update(key).digest('hex')}.claim`)
  const readClaim = async (key: string) => JSON.parse(await readFile(claimPath(key), 'utf8')) as { pid: number; at: number; id: string }

  it('认领文件在体检记录旁边，写进程号、时间和随机标识；持有期间别的实例认领不到，isClaimed 为真', async () => {
    const clock = { now: 1000 }
    const a = new SidecarStore({ root, schemas, now: () => clock.now })
    const b = new SidecarStore({ root, schemas, now: () => clock.now })
    expect(await b.checkups.isClaimed('global')).toBe(false)
    const held = await a.checkups.claimRefreshable('global')
    expect(held).toBeDefined()
    expect(await readClaim('global')).toMatchObject({ pid: process.pid, at: 1000, id: expect.any(String) })
    expect(await b.checkups.claimRefreshable('global')).toBeUndefined()
    expect(await b.checkups.isClaimed('global')).toBe(true)
    // 认领文件不当条目读
    expect(await b.checkups.list()).toEqual([])
    await held!.release()
    expect(await b.checkups.isClaimed('global')).toBe(false)
    expect(await b.checkups.claimRefreshable('global')).toBeDefined()
  })

  it('刷新把认领时间改成此刻：一直刷新就不会被当成残留；60 秒没刷新算残留，别的实例可以接手', async () => {
    const clock = { now: 0 }
    const a = new SidecarStore({ root, schemas, now: () => clock.now })
    const b = new SidecarStore({ root, schemas, now: () => clock.now })
    const held = await a.checkups.claimRefreshable('global')
    clock.now = 50_000
    expect(await held!.refresh()).toBe(true)
    expect((await readClaim('global')).at).toBe(50_000)
    clock.now = 100_000
    expect(await b.checkups.isClaimed('global')).toBe(true)
    expect(await b.checkups.claimRefreshable('global')).toBeUndefined()
    clock.now = 110_001
    expect(await b.checkups.isClaimed('global')).toBe(false)
    expect(await b.checkups.claimRefreshable('global')).toBeDefined()
  })

  it('认领时写了占用者：另一个实例读得到，刷新后仍在，放掉后没有；没写占用者的读到认领、没有占用者', async () => {
    const clock = { now: 1000 }
    const a = new SidecarStore({ root, schemas, now: () => clock.now })
    const b = new SidecarStore({ root, schemas, now: () => clock.now })
    const held = await a.checkups.claimRefreshable('global', 'organize')
    expect(await b.checkups.readClaim('global')).toEqual({ by: 'organize' })
    clock.now = 50_000
    expect(await held!.refresh()).toBe(true)
    clock.now = 100_000
    expect(await b.checkups.readClaim('global')).toEqual({ by: 'organize' })
    // 久不刷新的算残留，不算有人占着
    clock.now = 110_001
    expect(await b.checkups.readClaim('global')).toBeUndefined()
    await held!.release()
    expect(await b.checkups.readClaim('global')).toBeUndefined()
    await a.checkups.claimRefreshable('global')
    expect(await b.checkups.readClaim('global')).toEqual({})
  })

  it('被接手后：旧持有者刷新发现不是自己的了，返回 false、不改别人的认领；释放也只删自己的', async () => {
    const clock = { now: 0 }
    const a = new SidecarStore({ root, schemas, now: () => clock.now })
    const b = new SidecarStore({ root, schemas, now: () => clock.now })
    const old = await a.checkups.claimRefreshable('global')
    clock.now = 61_000
    const taker = await b.checkups.claimRefreshable('global')
    expect(taker).toBeDefined()
    const takerClaim = await readClaim('global')
    expect(await old!.refresh()).toBe(false)
    expect(await readClaim('global')).toEqual(takerClaim)
    await old!.release()
    expect(await readClaim('global')).toEqual(takerClaim)
    await taker!.release()
    expect(await a.checkups.isClaimed('global')).toBe(false)
  })

  it('认领文件被清掉后再刷新：返回 false，不把认领写回来', async () => {
    const a = new SidecarStore({ root, schemas })
    const held = await a.checkups.claimRefreshable('global')
    await rm(claimPath('global'))
    expect(await held!.refresh()).toBe(false)
    expect(await a.checkups.isClaimed('global')).toBe(false)
  })
})

describe('工作区对照', () => {
  const store = () => new SidecarStore({ root, schemas, log: makeLog().log })
  const file = (id: string) => join(state, 'workspace-bindings', createHash('sha1').update(id).digest('hex') + '.json')
  const binding = (id: string, sessionId: string, recordedAt: number) => ({
    id, projectKey: '/repo', mainFolder: '/repo',
    usage: [{ projectKey: '/repo', mainFolder: '/repo' }],
    sessions: [{ sessionId, recordedAt }], updatedAt: recordedAt,
  })
  const reads = (id: string) => vi.mocked(readFile).mock.calls.filter(([path]) => path === file(id)).length

  it('以工作区 id 的 SHA-1 命名，重复写只追加新的键和文件夹组合，保留对话首次记下的时间', async () => {
    const table = store().workspaceBindings
    const first = { ...binding('甲/a', 's', 1), reconnect: { status: 'pending' as const } }
    await table.update(first.id, () => first)
    expect(JSON.parse(await readFile(file(first.id), 'utf8'))).toEqual(first)
    expect(await table.get(first.id)).toEqual(first)
    const moved = { projectKey: '/repo', mainFolder: '/new' }
    const switched = { projectKey: '/other', mainFolder: '/new' }
    const next = {
      ...binding(first.id, 's', 2), ...switched, usage: [...first.usage, moved, switched, moved],
      reconnect: { status: 'answered' as const, projectKey: '/other', answeredAt: 2 },
    }
    await table.update(first.id, () => next)
    expect(await store().workspaceBindings.get(first.id)).toEqual({
      ...next, usage: [...first.usage, moved, switched], sessions: first.sessions,
    })
  })

  it('调用方只传这次新增的键和文件夹组合、新增的对话，以前记下的都还在', async () => {
    const table = store().workspaceBindings
    const first = binding('a', 's1', 1)
    await table.update('a', () => first)
    const moved = { projectKey: '/repo', mainFolder: '/new' }
    await table.update('a', () => ({ ...first, mainFolder: '/new', usage: [moved], sessions: [{ sessionId: 's2', recordedAt: 2 }], updatedAt: 2 }))
    expect(await store().workspaceBindings.get('a')).toEqual({
      ...first, mainFolder: '/new', usage: [...first.usage, moved],
      sessions: [...first.sessions, { sessionId: 's2', recordedAt: 2 }], updatedAt: 2,
    })
  })

  it('另一个实例改了键并记下不接回，单读和列举都能看到', async () => {
    const table = store().workspaceBindings
    const row = binding('a', 's', 1)
    await table.update('a', () => row)
    expect(await table.get('a')).toEqual(row)
    expect(await table.list()).toEqual([['a', row]])
    const next = {
      ...row, projectKey: '/new', usage: [...row.usage, { projectKey: '/new', mainFolder: '/repo' }],
      reconnect: { status: 'answered' as const, projectKey: null, answeredAt: 3 }, updatedAt: 3,
    }
    await store().workspaceBindings.update('a', () => next)
    expect(await table.get('a')).toEqual(next)
    expect(await table.list()).toEqual([['a', next]])
  })

  it('查不到时能查到另一实例刚记的对话，一批查询共用一次重读', async () => {
    const reader = store().workspaceBindings
    const writer = store().workspaceBindings
    await writer.update('a', () => binding('a', 's', 1))
    expect(await reader.ownerOf('s')).toBe('a')
    await writer.update('a', () => binding('a', 't', 2))
    expect(await reader.ownerOf('t')).toBe('a')
    await writer.update('a', () => binding('a', 'u', 3))
    const before = reads('a')
    expect(await reader.ownersOf(['s', 'x', 'u', 'y'])).toEqual(new Map([['s', 'a'], ['u', 'a']]))
    expect(reads('a') - before).toBe(1)
    expect(await reader.ownerOf('x')).toBeUndefined()
  })

  it('同一对话取记下时间最晚的工作区，本实例写完就能从内存查到', async () => {
    const table = store().workspaceBindings
    await table.update('a', () => binding('a', 's', 2))
    expect(await table.ownerOf('s')).toBe('a')
    await table.update('b', () => binding('b', 's', 3))
    await table.update('c', () => binding('c', 's', 1))
    const before = reads('b')
    expect(await table.ownerOf('s')).toBe('b')
    expect(reads('b')).toBe(before)
    const other = store().workspaceBindings
    await other.update('d', () => binding('d', 's', 1))
    expect(await other.ownerOf('s')).toBe('b')
  })

  it('列举跳过坏文件，写入拒绝覆盖并保留原字节', async () => {
    const table = store().workspaceBindings
    const row = binding('a', 's', 1)
    await table.update('a', () => row)
    const broken = Buffer.from('{"id":"b"')
    await writeFile(file('b'), broken)
    expect(await table.list()).toEqual([['a', row]])
    expect(await table.getChecked('b')).toEqual({ value: undefined, isReadable: false, reason: 'corrupt' })
    await expect(table.update('b', () => binding('b', 't', 2))).rejects.toThrow('读不出')
    expect(await readFile(file('b'))).toEqual(broken)
  })

  it('进入写入段时另一个实例先记了一场对话，锁内重读后两场都在', async () => {
    const a = store()
    const b = store()
    const first = binding('a', 's', 1)
    const second = binding('a', 't', 2)
    b.lock.onEnter!(async () => { await a.workspaceBindings.update('a', () => first) })
    await b.workspaceBindings.update('a', () => second)
    expect((await a.workspaceBindings.get('a'))?.sessions).toEqual([...first.sessions, ...second.sessions])
  })

  it('写对照保留项目标记和工作目录映射的原文，已有侧表仍能读取', async () => {
    const a = store()
    const dir = join(root, workspaceDirName('/repo'))
    await mkdir(dir)
    await mkdir(join(state, 'gui'), { recursive: true })
    const marker = join(dir, '.workspace')
    const map = join(state, 'gui', 'workspaces.json')
    const text = JSON.stringify({ version: 27, cwds: { '/repo/sub': '/repo' } })
    await writeFile(marker, '/repo\n')
    await writeFile(map, text)
    await a.snapshots.put('snap_a', snap('snap_a'))
    await a.workspaceBindings.update('a', () => binding('a', 's', 1))
    expect(await store().snapshots.get('snap_a')).toEqual(snap('snap_a'))
    expect(await readFile(marker, 'utf8')).toBe('/repo\n')
    expect(await readFile(map, 'utf8')).toBe(text)
  })
})
