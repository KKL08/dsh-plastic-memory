import { afterEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exceptionWorld, GLOBAL, pairEntryOf, worldModel, ws, type ExceptionWorld, type WorldFinding } from '../helpers/rule-exception-world.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { dreamsDismissal, type ScanToolResult, type SingleScanResult } from '../../src/tools/scan.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { kindOf, type DreamsHold, type PendingDecision } from '../../src/governance/schema.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, STATE_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import type { DreamsRecord, RecallStats } from '../../src/storage/schema.ts'
import type { RootLock } from '../../src/root-lock.ts'
import type { Scope } from '../../src/scope.ts'

// 体检挂例外提示时，归属范围开着记忆梦境就直接记成已忽略（仍在账本里），不出卡；开关在挂账那一刻、写锁里现读。

const quiet = { info() {}, warn() {}, error() {} }
const worlds: ExceptionWorld[] = []
const dirs: string[] = []
/** 测试里改成读不了的目录：清理前先恢复权限。 */
const lockedDirs: string[] = []
afterEach(async () => {
  for (const d of lockedDirs.splice(0)) await chmod(d, 0o755)
  for (const w of worlds.splice(0)) await w.close()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

type Setup = Awaited<ReturnType<typeof setup>>
async function setup(opts: Parameters<typeof exceptionWorld>[0] = {}) {
  const w = await exceptionWorld(opts)
  worlds.push(w)
  const W = await w.project('w')
  w.layers[W] = [w.file(W, '注释用英文')]
  const switches = new InMemoryKvTable<DreamsRecord>()
  const dreams = new DreamsStore(switches, new InMemoryKvTable())
  w.e.deps.dreams = dreams
  const g = await w.put({ id: 'mem_g', content: '注释用中文' })
  const g2 = await w.put({ id: 'mem_g2', content: '老脚本注释用拼音' })
  const p = await w.put({ id: 'mem_p', scope: 'workspace', workspacePath: W, content: '这个项目注释也用中文' })
  return { w, W, dreams, switches, g, g2, p }
}
/** 临时目录：记忆根写锁要在建世界之前按记忆根建好。 */
async function tempRoot(): Promise<{ root: string; memoryRoot: string }> {
  const root = await mkdtemp(join(tmpdir(), 'pm-dreams-exc-'))
  dirs.push(root)
  return { root, memoryRoot: join(root, 'memory') }
}

const HORIZONTAL: WorldFinding = { type: 'exception', ids: ['mem_g', 'mem_p'] }
const TWO_GLOBALS: WorldFinding = { type: 'exception', ids: ['mem_g', 'mem_g2'] }
const RULE: WorldFinding = { type: 'exception', ids: ['mem_g'], rule: '注释用英文' }
const ledger = async (w: ExceptionWorld) => (await w.e.pending.list()).map(([, e]) => e)
const pairOf = (e: Pick<PendingDecision, 'memoryIds'>) => [...e.memoryIds].sort().join('+')
const entryOf = async (w: ExceptionWorld, pair: string) => (await ledger(w)).find(e => pairOf(e) === pair)
function single(r: ScanToolResult): SingleScanResult {
  if (r.kind !== 'single') throw new Error(`不是单范围结果：${r.kind}`)
  return r
}

describe('归属范围', () => {
  it('W 项目体检报出两条全局记忆的例外：W 开、全局关出卡；W 关、全局开记成已忽略', async () => {
    const on = await setup()
    await on.dreams.setEnabled(ws(on.W), true)
    await on.w.scan(ws(on.W), worldModel([TWO_GLOBALS]))
    const card = await entryOf(on.w, 'mem_g+mem_g2')
    expect(card).toMatchObject({ kind: 'exception' })
    expect(card!.settled).toBeUndefined()

    const off = await setup()
    await off.dreams.setEnabled(GLOBAL, true)
    await off.dreams.setEnabled(ws(off.W), false)
    await off.w.scan(ws(off.W), worldModel([TWO_GLOBALS]))
    expect(await entryOf(off.w, 'mem_g+mem_g2')).toMatchObject({ kind: 'exception', settled: { verdict: 'dismiss' } })
  })

  it('全局记忆对 W 的规则：W 开、全局关时记成已忽略（按规则所在的项目算，不按记忆的作用域）', async () => {
    const { w, W, dreams } = await setup()
    await dreams.setEnabled(ws(W), true)
    await w.scan(ws(W), worldModel([RULE]))
    const [entry] = await ledger(w)
    expect(entry).toMatchObject({ kind: 'rule-exception', settled: { verdict: 'dismiss' } })
    expect(await ledger(w)).toHaveLength(1)
  })

  it('一全局一项目的那一对归项目：只开全局时出卡', async () => {
    const { w, W, dreams } = await setup()
    await dreams.setEnabled(GLOBAL, true)
    await dreams.setEnabled(ws(W), false)
    await w.scan(ws(W), worldModel([HORIZONTAL]))
    const entry = await entryOf(w, 'mem_g+mem_p')
    expect(entry).toMatchObject({ kind: 'exception' })
    expect(entry!.settled).toBeUndefined()
  })
})

describe('不能直接忽略时照常出卡', () => {
  const expectCard = async (s: Setup) => {
    await s.w.scan(ws(s.W), worldModel([HORIZONTAL]))
    const entries = await ledger(s.w)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'exception' })
    expect(entries[0]!.settled).toBeUndefined()
  }

  it('梦境关着', async () => {
    const s = await setup()
    await s.dreams.setEnabled(ws(s.W), false)
    await expectCard(s)
  })

  it('开关表有读不出的条目（读到的开关是开）', async () => {
    const s = await setup()
    await s.dreams.setEnabled(ws(s.W), true)
    s.switches.isComplete = false
    await expectCard(s)
  })

  it('开关读取抛错', async () => {
    const s = await setup()
    s.w.e.deps.dreams = { read: async () => { throw new Error('读不了') } }
    await expectCard(s)
  })

  it('扫描没接梦境开关', async () => {
    const s = await setup()
    await s.dreams.setEnabled('all', true)
    delete s.w.e.deps.dreams
    await expectCard(s)
  })

  it('写锁在第一次拿锁时降级成不跨进程互斥', async () => {
    const { root, memoryRoot } = await tempRoot()
    const lock = createRootLock({ root: memoryRoot, log: quiet, loadSqlite: () => undefined })
    const s = await setup({ root, lock })
    await s.dreams.setEnabled(ws(s.W), true)
    await expectCard(s)
    expect(lock.isExclusive()).toBe(false)
  })
})

describe('开关在挂账时现读', () => {
  it('扫描开头开着、挂账前被关掉：出卡；扫描开头关着、挂账前被打开：记成已忽略', async () => {
    for (const [start, during] of [[true, false], [false, true]] as const) {
      const s = await setup()
      await s.dreams.setEnabled(ws(s.W), start)
      const model = worldModel([HORIZONTAL])
      const complete = model.complete
      model.complete = async (input) => {
        await s.dreams.setEnabled(ws(s.W), during)
        return complete(input)
      }
      await s.w.scan(ws(s.W), model)
      const [entry] = await ledger(s.w)
      expect(entry!.settled?.verdict).toBe(during ? 'dismiss' : undefined)
    }
  })

  it('读开关时这一对的认领和写锁都已持有', async () => {
    const { root, memoryRoot } = await tempRoot()
    const inner = createRootLock({ root: memoryRoot, log: quiet })
    let depth = 0
    const lock: RootLock = {
      run: fn => inner.run(async () => {
        depth++
        try { return await fn() } finally { depth-- }
      }),
      isExclusive: () => inner.isExclusive(),
    }
    const s = await setup({ root, lock })
    await s.dreams.setEnabled(ws(s.W), true)
    let isAfterModel = false
    const seen: Array<{ depth: number; isPairFree: boolean }> = []
    const read = s.dreams.read.bind(s.dreams)
    s.w.e.deps.dreams = {
      read: async () => {
        if (isAfterModel) {
          const probe = await s.w.e.decisions.withPairClaim({ memoryIds: ['mem_g', 'mem_p'] }, async () => undefined)
          seen.push({ depth, isPairFree: probe.isClaimed })
        }
        return read()
      },
    }
    const model = worldModel([HORIZONTAL])
    const complete = model.complete
    model.complete = async (input) => {
      const out = await complete(input)
      isAfterModel = true
      return out
    }
    await s.w.scan(ws(s.W), model)
    expect(seen).toEqual([{ depth: expect.any(Number), isPairFree: false }])
    expect(seen[0]!.depth).toBeGreaterThan(0)
    expect((await ledger(s.w))[0]!.settled?.verdict).toBe('dismiss')
  })

  it('挂账持锁期间，另一个锁实例（另一个进程）的开关写入插不进来', async () => {
    const { root, memoryRoot } = await tempRoot()
    const lockA = createRootLock({ root: memoryRoot, log: quiet })
    const waits: Array<() => void> = []
    let onWait: () => void = () => {}
    const lockB = createRootLock({ root: memoryRoot, log: quiet, timers: { setTimeout: (fn) => { waits.push(fn); onWait() } } })
    const sidecarA = new SidecarStore({ root: memoryRoot, schemas: sidecarSchemas, lock: lockA, log: quiet })
    const sidecarB = new SidecarStore({ root: memoryRoot, schemas: sidecarSchemas, lock: lockB, log: quiet })
    const dreamsA = new DreamsStore(sidecarA.dreams, sidecarA.dreamMarks, undefined, lockA)
    const dreamsB = new DreamsStore(sidecarB.dreams, sidecarB.dreamMarks, undefined, lockB)
    const s = await setup({ root, lock: lockA })
    await dreamsA.setEnabled(ws(s.W), true)
    await dreamsB.read()
    let isAfterModel = false
    let writeB: Promise<unknown> | undefined
    const readInLock: boolean[] = []
    s.w.e.deps.dreams = {
      read: async () => {
        if (isAfterModel && writeB === undefined) {
          const blocked = new Promise<void>(resolve => { onWait = resolve })
          writeB = dreamsB.setEnabled(ws(s.W), false)
          await blocked
        }
        const state = await dreamsA.read()
        if (isAfterModel) readInLock.push(state.settings.get(s.W) === true)
        return state
      },
    }
    const model = worldModel([HORIZONTAL])
    const complete = model.complete
    model.complete = async (input) => {
      const out = await complete(input)
      isAfterModel = true
      return out
    }
    await s.w.scan(ws(s.W), model)
    expect(readInLock).toEqual([true])
    expect((await ledger(s.w))[0]!.settled?.verdict).toBe('dismiss')
    let isWritten = false
    void writeB!.then(() => { isWritten = true })
    for (let i = 0; i < 50 && !isWritten; i++) {
      for (const fn of waits.splice(0)) fn()
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(await writeB).toBe('written')
    expect((await dreamsA.read()).settings.get(s.W)).toBe(false)
  })
})

describe('开关那一半的判定', () => {
  it('写锁在第一次拿锁时降级：进锁前查是互斥的，锁内判定回假', async () => {
    const { memoryRoot } = await tempRoot()
    const lock = createRootLock({ root: memoryRoot, log: quiet, loadSqlite: () => undefined })
    const store = new MemoryStore(new FileTable({ root: memoryRoot, stats: new InMemoryKvTable<RecallStats>(), lock }), quiet, new InMemoryBatchKvTable())
    const dreams = new DreamsStore(new InMemoryKvTable<DreamsRecord>(), new InMemoryKvTable())
    await dreams.setEnabled('all', true)
    const ask = dreamsDismissal({ store, dreams }, GLOBAL)
    expect(store.isExclusive()).toBe(true)
    expect(await store.writeSection(ask)).toBe(false)
  })

  it('锁有效、开关读全、归属范围开着才回真；读不全回假', async () => {
    const { memoryRoot } = await tempRoot()
    const store = new MemoryStore(new FileTable({ root: memoryRoot, stats: new InMemoryKvTable<RecallStats>(), lock: createRootLock({ root: memoryRoot, log: quiet }) }), quiet, new InMemoryBatchKvTable())
    const switches = new InMemoryKvTable<DreamsRecord>()
    const dreams = new DreamsStore(switches, new InMemoryKvTable())
    const W: Scope = { kind: 'workspace', workspacePath: '/proj/w' }
    await dreams.setEnabled(W, true)
    expect(await store.writeSection(dreamsDismissal({ store, dreams }, W))).toBe(true)
    expect(await store.writeSection(dreamsDismissal({ store, dreams }, GLOBAL))).toBe(false)
    switches.isComplete = false
    expect(await store.writeSection(dreamsDismissal({ store, dreams }, W))).toBe(false)
  })
})

describe('工具结果', () => {
  it('直接忽略的那条不在待处理清单和返回的发现里，新增、沿用、已裁决的计数都不变', async () => {
    const { w, W, dreams } = await setup()
    await dreams.setEnabled(ws(W), true)
    const r = single(await w.scan(ws(W), worldModel([HORIZONTAL, { type: 'conflict', ids: ['mem_g2', 'mem_p'] }])))
    expect(r.findings.filter(f => f.type === 'exception')).toEqual([])
    expect(r.pendingDecisions.items.map(i => pairOf(i))).toEqual(['mem_g2+mem_p'])
    expect(r.pendingDecisions).toMatchObject({ created: 1, existing: 0 })
    expect(r.notes.map(n => n.code)).not.toContain('conflicts-settled')
    expect(await entryOf(w, 'mem_g+mem_p')).toMatchObject({ settled: { verdict: 'dismiss' } })
  })

  it('用户忽略过的例外重报不出「之前裁决过」的说明；两边都留过的冲突照旧出', async () => {
    const { w, W } = await setup()
    const model = worldModel([HORIZONTAL, { type: 'conflict', ids: ['mem_g2', 'mem_p'] }])
    await w.scan(ws(W), model)
    for (const e of await ledger(w)) {
      const verdict = kindOf(e) === 'exception' ? 'dismiss' : 'keep-both'
      expect((await executeConfirm({ action: 'resolve', decisionId: e.id, verdict }, { workspacePath: W }, w.confirmDeps())).kind).toBe('resolved')
    }
    // 换个模型：不沿用库里上一轮的结论，这一轮只报例外
    const exceptionOnly = single(await w.scan(ws(W), { ...worldModel([HORIZONTAL]), model: 'model-b' }))
    expect(exceptionOnly.notes.map(n => n.code)).not.toContain('conflicts-settled')
    const both = single(await w.scan(ws(W), model))
    expect(both.notes.find(n => n.code === 'conflicts-settled')?.text).toMatch(/^1 处冲突/)
  })
})

describe('例外表', () => {
  it('账本读全、锁有效、库能写时，梦境开着挂下的全局对项目例外，体检收尾后表里有行', async () => {
    const { w, W, dreams } = await setup()
    await dreams.setEnabled(ws(W), true)
    await w.scan(ws(W), worldModel([HORIZONTAL, RULE]))
    expect((await ledger(w)).every(e => e.settled?.verdict === 'dismiss')).toBe(true)
    expect(w.rows(W)).toHaveLength(2)
  })
})

describe('体检收拢重复的卡', () => {
  it('同一对两张卡、其中一张是用户手动指出的：体检收拢后留下带标记的那张和说明', async () => {
    const { w, W, g, p } = await setup()
    await w.entry(pairEntryOf(undefined, g, p, { firstSeenAt: 1 }))
    const user = await w.entry(pairEntryOf(undefined, g, p, { firstSeenAt: 2, via: 'user', summary: '用户写的说明' }))
    await w.scan(ws(W), worldModel([{ type: 'conflict', ids: ['mem_g', 'mem_p'] }]))
    const entries = await ledger(w)
    expect(entries.map(e => e.id)).toEqual([user.id])
    expect(entries[0]).toMatchObject({ via: 'user', summary: '用户写的说明' })
  })
})

describe('记忆这次读不全时不直接忽略', () => {
  /** 全局的归档目录；给了项目就是那个项目的。 */
  const archiveOf = (s: Setup, workspacePath?: string) => join(s.w.e.memoryRoot, workspacePath === undefined ? GLOBAL_DIR : workspaceDirName(workspacePath), ARCHIVE_DIR)
  async function lockArchive(s: Setup, workspacePath?: string) {
    const dir = archiveOf(s, workspacePath)
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o000)
    lockedDirs.push(dir)
  }
  async function unlockArchive(s: Setup, workspacePath?: string) {
    const dir = archiveOf(s, workspacePath)
    await chmod(dir, 0o755)
    lockedDirs.splice(lockedDirs.indexOf(dir), 1)
  }

  it.skipIf(!canDenyAccess)('全局的归档目录读不了：已有的例外卡保持未决，新报的照常出卡；恢复后再体检才记成已忽略', async () => {
    const s = await setup()
    await s.w.scan(ws(s.W), worldModel([TWO_GLOBALS]))
    const card = (await entryOf(s.w, 'mem_g+mem_g2'))!
    expect(card.settled).toBeUndefined()
    await s.dreams.setEnabled(GLOBAL, true)
    await s.dreams.setEnabled(ws(s.W), true)
    await lockArchive(s)
    await s.w.scan(ws(s.W), { ...worldModel([TWO_GLOBALS, HORIZONTAL]), model: 'model-b' })
    expect(await ledger(s.w)).toHaveLength(2)
    const kept = await entryOf(s.w, 'mem_g+mem_g2')
    expect(kept!.id).toBe(card.id)
    expect(kept!.settled).toBeUndefined()
    expect((await entryOf(s.w, 'mem_g+mem_p'))!.settled).toBeUndefined()

    await unlockArchive(s)
    await s.w.scan(ws(s.W), { ...worldModel([TWO_GLOBALS, HORIZONTAL]), model: 'model-c' })
    expect(await ledger(s.w)).toHaveLength(2)
    expect(await entryOf(s.w, 'mem_g+mem_g2')).toMatchObject({ id: card.id, settled: { verdict: 'dismiss' } })
    expect(await entryOf(s.w, 'mem_g+mem_p')).toMatchObject({ settled: { verdict: 'dismiss' } })
  })

  it.skipIf(!canDenyAccess)('全局读全、项目的归档目录读不了：一全局一项目的例外保持未决；恢复后再体检才记成已忽略', async () => {
    const s = await setup()
    await s.dreams.setEnabled('all', true)
    await lockArchive(s, s.W)
    await s.w.scan(ws(s.W), worldModel([HORIZONTAL]))
    const card = (await entryOf(s.w, 'mem_g+mem_p'))!
    expect(card).toMatchObject({ kind: 'exception' })
    expect(card.settled).toBeUndefined()

    await unlockArchive(s, s.W)
    await s.w.scan(ws(s.W), { ...worldModel([HORIZONTAL]), model: 'model-b' })
    expect(await ledger(s.w)).toHaveLength(1)
    expect(await entryOf(s.w, 'mem_g+mem_p')).toMatchObject({ id: card.id, settled: { verdict: 'dismiss' } })
  })

  it.skipIf(!canDenyAccess)('读不全时其余挂账照旧：重报合进已有的卡，命中用户的忽略不重挂', async () => {
    const s = await setup()
    await s.w.scan(ws(s.W), worldModel([TWO_GLOBALS, HORIZONTAL]))
    const open = (await entryOf(s.w, 'mem_g+mem_g2'))!
    const dismissed = (await entryOf(s.w, 'mem_g+mem_p'))!
    expect((await executeConfirm({ action: 'resolve', decisionId: dismissed.id, verdict: 'dismiss' }, { workspacePath: s.W }, s.w.confirmDeps())).kind).toBe('resolved')
    const settledBefore = await entryOf(s.w, 'mem_g+mem_p')
    await s.dreams.setEnabled(GLOBAL, true)
    await s.dreams.setEnabled(ws(s.W), true)
    await lockArchive(s)
    await s.w.scan(ws(s.W), { ...worldModel([TWO_GLOBALS, HORIZONTAL]), model: 'model-b' })
    expect(await ledger(s.w)).toHaveLength(2)
    const merged = await entryOf(s.w, 'mem_g+mem_g2')
    expect(merged!.id).toBe(open.id)
    expect(merged!.settled).toBeUndefined()
    expect(await entryOf(s.w, 'mem_g+mem_p')).toEqual(settledBefore)
  })
})

describe('开关目录里有对不上的文件时不直接忽略', () => {
  /** 开关放在真实侧表上。 */
  function fileSwitches(s: Setup) {
    const sidecar = new SidecarStore({ root: s.w.e.root, schemas: sidecarSchemas, log: quiet })
    const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
    s.w.e.deps.dreams = dreams
    return { dreams, dir: join(s.w.e.root, STATE_DIR, 'dreams') }
  }
  const expectCard = async (s: Setup) => {
    await s.w.scan(ws(s.W), worldModel([TWO_GLOBALS]))
    const entries = await ledger(s.w)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'exception' })
    expect(entries[0]!.settled).toBeUndefined()
  }

  it('同一范围多一份旧副本（开着）、正式的是关：开关照常写成，体检照常出卡', async () => {
    const s = await setup()
    const { dreams, dir } = fileSwitches(s)
    expect(await dreams.setEnabled(GLOBAL, true)).toBe('written')
    await writeFile(join(dir, 'zz-conflicted-copy.json'), JSON.stringify({ id: 'global', enabled: true }))
    expect(await dreams.setEnabled(GLOBAL, false)).toBe('written')
    await expectCard(s)
    // 其余读开关的地方照旧：读到的表仍算读全
    expect((await dreams.read()).isComplete).toBe(true)
  })

  it('只有一份文件名和里面的 id 对不上的（开着）：体检照常出卡', async () => {
    const s = await setup()
    const { dir } = fileSwitches(s)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'copy-of-global.json'), JSON.stringify({ id: 'global', enabled: true }))
    await expectCard(s)
  })

  it('没有多余的文件：开着照常记成已忽略', async () => {
    const s = await setup()
    const { dreams } = fileSwitches(s)
    await dreams.setEnabled(GLOBAL, true)
    await s.w.scan(ws(s.W), worldModel([TWO_GLOBALS]))
    expect(await entryOf(s.w, 'mem_g+mem_g2')).toMatchObject({ settled: { verdict: 'dismiss' } })
  })
})

describe('本次没报的那一对不动', () => {
  const HOLD: DreamsHold = { runId: 'run_1', at: 1, cause: 'important', fromKind: 'conflict', conclusion: '留新的' }
  it.each([
    ['普通的未决例外', 'exception', {}],
    ['普通的未决冲突', undefined, {}],
    ['漏记的变化', 'missed-change', {}],
    ['用户指出的未决卡', 'exception', { via: 'user', summary: '用户写的说明' }],
    ['「重要、等你定」', 'important-pending', { dreamsHold: HOLD }],
    ['已忽略的例外', 'exception', { settled: { verdict: 'dismiss', at: 1 } }],
    ['依据变了的已忽略例外', 'exception', { fingerprint: 'old', settled: { verdict: 'dismiss', at: 1 } }],
    ['冲突的「不再提醒」', undefined, { settled: { verdict: 'dismiss', at: 1 } }],
    ['两边都留的排除裁决', undefined, { settled: { verdict: 'keep-both', at: 1 } }],
  ] as const)('%s', async (_name, kind, extra) => {
    const { w, W, dreams, g2, p } = await setup()
    await dreams.setEnabled('all', true)
    const seeded = await w.entry(pairEntryOf(kind, g2, p, extra as Partial<PendingDecision>))
    const before = await entryOf(w, 'mem_g2+mem_p')
    expect(before!.id).toBe(seeded.id)
    await w.scan(ws(W), worldModel([TWO_GLOBALS]))
    expect(await entryOf(w, 'mem_g2+mem_p')).toEqual(before)
    expect(await entryOf(w, 'mem_g+mem_g2')).toMatchObject({ settled: { verdict: 'dismiss' } })
  })
})
