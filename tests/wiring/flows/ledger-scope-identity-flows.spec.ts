import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { PendingDecisionsStore, conflictFingerprint, type PendingTable } from '../../../src/governance/decisions.ts'
import { memberScanFingerprints } from '../../../src/governance/checkup-plan.ts'
import { SnapshotStore } from '../../../src/governance/snapshots.ts'
import { pendingDecisionSchema, type MemorySnapshot, type PendingDecision } from '../../../src/governance/schema.ts'
import { premiseDigest } from '../../../src/links.ts'
import type { MemoryRecord } from '../../../src/record-schema.ts'
import { encodeRecord } from '../../../src/storage/frontmatter.ts'
import { WORKSPACE_MARKER } from '../../../src/storage/paths.ts'
import { SidecarStore } from '../../../src/storage/sidecar.ts'
import { executeForget } from '../../../src/tools/forget.ts'
import { locateCopy } from '../../../src/tools/workspace-gate.ts'
import type { Scope } from '../../../src/scope.ts'
import { checkupEnv, stubModel, type CheckupEnv } from '../../helpers/checkup-env.ts'
import { findingModel } from '../../helpers/finding-model.ts'
import { InMemoryKvTable } from '../../helpers/in-memory-kv.ts'
import { record } from '../../helpers/record.ts'
import { loadRelease020Schemas, openRelease020Pending } from '../../helpers/release-020.ts'
import { sidecarSchemas } from '../../helpers/sidecar-schemas.ts'

// 两个项目各有一份同 id 的记忆（手工复制记忆文件得来）：删除、裁决只动条目记下的那一份，清账只清实际删掉的副本。
// 测试切入点：治理执行器（memory_forget、memory_confirm）和体检核心，记忆是临时目录里真的文件，账本在内存里。

const P = '/work/one'
const Q = '/work/two'
const at = (ws: string): Scope => ({ kind: 'workspace', workspacePath: ws })

const envs: CheckupEnv[] = []
afterEach(async () => { for (const e of envs.splice(0)) await e.close() })

/** P、Q 各有一份 mem_x、mem_y（内容带项目名），Q 另有 mem_z。Q 的几份是直接写进 Q 目录的文件，同手工复制。 */
async function twoProjects(): Promise<CheckupEnv> {
  const e = await checkupEnv()
  envs.push(e)
  for (const id of ['mem_x', 'mem_y']) await e.store.put(record({ id, scope: 'workspace', workspacePath: P, name: id, content: `P ${id}` }))
  await e.store.put(record({ id: 'mem_z', scope: 'workspace', workspacePath: Q, name: 'mem_z', content: 'Q mem_z' }))
  const dir = (await e.store.locate('mem_z', at(Q)))!.dir
  for (const id of ['mem_x', 'mem_y']) {
    await writeFile(join(dir, `${id}.md`), encodeRecord(record({ id, scope: 'workspace', workspacePath: Q, name: id, content: `Q ${id}` }), {}))
  }
  return e
}

const read = (e: CheckupEnv, id: string, ws: string) => locateCopy(e.store, id, at(ws))

/** 按这一对此刻的副本挂一条冲突（同体检挂账的输入）。 */
async function hang(e: CheckupEnv, ws: string, ids: readonly [string, string]): Promise<PendingDecision> {
  const records = await Promise.all(ids.map(id => read(e, id, ws))) as MemoryRecord[]
  return (await e.decisions.upsert({
    memoryIds: [...ids], summary: `${ws} 的冲突`, workspaces: [ws, ws],
    fingerprint: conflictFingerprint(records), memberScanFingerprints: memberScanFingerprints(records),
  }, e.clock.now, id => read(e, id, ws))).entry
}

const forgetDeps = (e: CheckupEnv) => ({ store: e.store, decisions: e.decisions, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), now: () => e.clock.now })
const ids = (entries: readonly PendingDecision[]) => entries.map(d => d.id).sort()

describe('P 删 mem_x、Q 的副本还在', () => {
  for (const [name, options] of [['按会话定位（memory_forget）', {}], ['指明 P 那一份（界面删除）', { target: at(P) }]] as const) {
    it(`${name}：P 的条目清掉，Q 的未决条目和已结清记录都在`, async () => {
      const e = await twoProjects()
      const pEntry = await hang(e, P, ['mem_x', 'mem_y'])
      const qOpen = await hang(e, Q, ['mem_x', 'mem_y'])
      const qSettled = await hang(e, Q, ['mem_x', 'mem_z'])
      await e.decisions.settle(qSettled.id, 'keep-both', e.clock.now)
      const settledBefore = await e.decisions.listSettled()

      const r = await executeForget({ ids: ['mem_x'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e), options)

      expect(r).toMatchObject({ ok: true, forgotten: ['mem_x'], clearedDecisions: 1 })
      expect((await read(e, 'mem_x', P))?.status).toBe('deleted')
      expect((await read(e, 'mem_x', Q))?.status).toBe('active')
      expect(ids(await e.decisions.list())).toEqual([qOpen.id])
      expect(await e.decisions.listSettled()).toEqual(settledBefore)
      expect(await e.decisions.get(pEntry.id)).toBeUndefined()
    })
  }

  it('按会话遗忘连带清掉了全局的同 id 副本：全局那份的条目也清掉，Q 的条目都在', async () => {
    const e = await twoProjects()
    for (const id of ['mem_x', 'mem_g']) await e.store.create(record({ id, name: id, content: `全局 ${id}` }))
    const global = await Promise.all(['mem_x', 'mem_g'].map(id => locateCopy(e.store, id, { kind: 'global' }))) as MemoryRecord[]
    const globalEntry = (await e.decisions.upsert({
      memoryIds: ['mem_x', 'mem_g'], summary: '全局的冲突', workspaces: ['global', 'global'], fingerprint: conflictFingerprint(global),
    }, e.clock.now)).entry
    const pEntry = await hang(e, P, ['mem_x', 'mem_y'])
    const qOpen = await hang(e, Q, ['mem_x', 'mem_y'])

    const r = await executeForget({ ids: ['mem_x'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e))

    expect(r).toMatchObject({ ok: true, forgotten: ['mem_x'], clearedDecisions: 2 })
    // 前提：删的是 P 那份，存储按会话删除时连带清掉了全局那份
    expect((await read(e, 'mem_x', P))?.status).toBe('deleted')
    expect(await locateCopy(e.store, 'mem_x', { kind: 'global' })).toBeUndefined()
    expect(await e.decisions.get(globalEntry.id)).toBeUndefined()
    expect(await e.decisions.get(pEntry.id)).toBeUndefined()
    expect(ids(await e.decisions.list())).toEqual([qOpen.id])
  })

  /** 预读、快照之后，存储真正删之前插一手（只插一次）。 */
  function beforeDelete(e: CheckupEnv, act: () => Promise<void>): void {
    const original = e.store.softDeleteUnlessSecret.bind(e.store)
    let isDone = false
    e.store.softDeleteUnlessSecret = async (...args) => {
      if (!isDone) {
        isDone = true
        await act()
      }
      return original(...args)
    }
  }

  it('预读之后才出现的全局同 id 副本，按会话遗忘时被连带删掉：它的条目也清掉', async () => {
    const e = await twoProjects()
    await e.store.create(record({ id: 'mem_g', name: 'mem_g', content: '全局 mem_g' }))
    let globalEntry: PendingDecision | undefined
    beforeDelete(e, async () => {
      await e.store.create(record({ id: 'mem_x', name: 'mem_x', content: '全局 mem_x', updatedAt: 1, createdAt: 1 }))
      const global = await Promise.all(['mem_x', 'mem_g'].map(id => locateCopy(e.store, id, { kind: 'global' }))) as MemoryRecord[]
      globalEntry = (await e.decisions.upsert({
        memoryIds: ['mem_x', 'mem_g'], summary: '全局的冲突', workspaces: ['global', 'global'], fingerprint: conflictFingerprint(global),
      }, e.clock.now)).entry
    })

    const r = await executeForget({ ids: ['mem_x'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e))

    expect(r).toMatchObject({ ok: true, forgotten: ['mem_x'] })
    expect((await read(e, 'mem_x', P))?.status).toBe('deleted')
    expect(await locateCopy(e.store, 'mem_x', { kind: 'global' })).toBeUndefined()
    expect(await e.decisions.get(globalEntry!.id)).toBeUndefined()
  })

  it('预读之后全局那份写坏了、存储没删掉它：它的条目不清，改回来之后照旧在', async () => {
    const e = await twoProjects()
    for (const id of ['mem_x', 'mem_g']) await e.store.create(record({ id, name: id, content: `全局 ${id}`, updatedAt: 1, createdAt: 1 }))
    const global = await Promise.all(['mem_x', 'mem_g'].map(id => locateCopy(e.store, id, { kind: 'global' }))) as MemoryRecord[]
    const globalEntry = (await e.decisions.upsert({
      memoryIds: ['mem_x', 'mem_g'], summary: '全局的冲突', workspaces: ['global', 'global'], fingerprint: conflictFingerprint(global),
    }, e.clock.now)).entry
    const globalFile = (await e.store.locate('mem_x', { kind: 'global' }))!.filePath
    const original = await readFile(globalFile, 'utf8')
    beforeDelete(e, () => writeFile(globalFile, original.replace('---\n', '---\nname: [\n')))

    const r = await executeForget({ ids: ['mem_x'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e))

    expect(r).toMatchObject({ ok: true, forgotten: ['mem_x'] })
    expect((await read(e, 'mem_x', P))?.status).toBe('deleted')
    await writeFile(globalFile, original)
    expect((await locateCopy(e.store, 'mem_x', { kind: 'global' }))?.content).toBe('全局 mem_x')
    expect(await e.decisions.get(globalEntry.id)).toEqual(globalEntry)
  })

  /** 记下每次逐份读全记忆库查副本时问的 id。 */
  function countEnumerations(e: CheckupEnv): string[][] {
    const calls: string[][] = []
    const original = e.store.completeCopiesOf.bind(e.store)
    e.store.completeCopiesOf = async ids => {
      calls.push([...ids])
      return original(ids)
    }
    return calls
  }

  it('一次遗忘几条：账本里没有缺作用域的旧条目时不逐份读全记忆库', async () => {
    const e = await twoProjects()
    const pEntry = await hang(e, P, ['mem_x', 'mem_y'])
    const calls = countEnumerations(e)
    const r = await executeForget({ ids: ['mem_x', 'mem_y'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e), { target: at(P) })
    expect(r.forgotten).toEqual(['mem_x', 'mem_y'])
    expect(await e.decisions.get(pEntry.id)).toBeUndefined()
    expect(calls).toEqual([])
  })

  it('一次遗忘几条、有缺作用域的旧条目提到它们：整批只读一遍，只问旧条目里出现的 id', async () => {
    const e = await twoProjects()
    const legacy = (await e.decisions.upsert({ memoryIds: ['mem_z', 'mem_w'], summary: '旧条目' }, e.clock.now)).entry
    const legacyY = (await e.decisions.upsert({ memoryIds: ['mem_y', 'mem_v'], summary: '旧条目' }, e.clock.now)).entry
    const legacyX = (await e.decisions.upsert({ memoryIds: ['mem_u', 'mem_x'], summary: '旧条目' }, e.clock.now)).entry
    const calls = countEnumerations(e)
    await executeForget({ ids: ['mem_x', 'mem_y'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e), { target: at(P) })
    expect(calls).toEqual([['mem_x', 'mem_y']])
    expect(ids(await e.decisions.list())).toEqual(ids([legacy, legacyY, legacyX]))
    await executeForget({ ids: ['mem_z'], reason: '不要了' }, { workspacePath: Q }, forgetDeps(e))
    expect(calls).toEqual([['mem_x', 'mem_y'], ['mem_z']])
    expect(ids(await e.decisions.list())).toEqual(ids([legacyY, legacyX]))
  })

  it('缺作用域的旧条目：别处还有这个 id 的副本时不清，只有被删的那个作用域有它时清', async () => {
    const e = await twoProjects()
    const legacyShared = (await e.decisions.upsert({ memoryIds: ['mem_x', 'mem_y'], summary: '旧条目' }, e.clock.now)).entry
    const legacyOwn = (await e.decisions.upsert({ memoryIds: ['mem_z', 'mem_w'], summary: '旧条目' }, e.clock.now)).entry
    await executeForget({ ids: ['mem_x'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e))
    expect(ids(await e.decisions.list())).toEqual(ids([legacyShared, legacyOwn]))
    await executeForget({ ids: ['mem_z'], reason: '不要了' }, { workspacePath: Q }, forgetDeps(e))
    expect(ids(await e.decisions.list())).toEqual([legacyShared.id])
  })
})

describe('副本读不全时不认唯一归属', () => {
  /** Q 的一份副本暂时读不出：文件还在，内容坏了。两种坏法：id 行还在只是别处写坏了；id 行本身写坏了。 */
  const BREAKS: Array<[string, (id: string) => string]> = [
    ['id 行在、别处写坏了', id => `---\nid: ${id}\nname: [坏了\n---\n正文`],
    ['id 行本身写坏了', () => '---\nid: [坏了\n---\n正文'],
  ]
  const breakIn = async (e: CheckupEnv, ws: string, id: string, text: string) => {
    await writeFile(join((await e.store.locate('mem_z', at(ws)))!.dir, `${id}.md`), text)
  }
  /** Q 留下的缺作用域旧裁决：删了一方、带快照。 */
  const legacyVerdict = (): PendingDecision => ({
    id: 'pd_old', memoryIds: ['mem_x', 'mem_y'], summary: 'Q 的旧裁决', firstSeenAt: 1, fingerprint: 'fp-q',
    settled: { verdict: 'keep-left', at: 1, snapshotId: 'snap_q' },
  })

  for (const [name, broken] of BREAKS) {
    it(`Q 的两份读不出（${name}）：P 再报这一对，Q 的旧裁决不补成 P 的、原样留着，P 另建一条`, async () => {
      const e = await twoProjects()
      await e.pending.put('pd_old', legacyVerdict())
      for (const id of ['mem_x', 'mem_y']) await breakIn(e, Q, id, broken(id))
      const pEntry = await hang(e, P, ['mem_x', 'mem_y'])
      expect(pEntry.workspaces).toEqual([P, P])
      expect(pEntry.id).not.toBe('pd_old')
      expect(await e.pending.get('pd_old')).toEqual(legacyVerdict())
    })

    it(`Q 的 mem_x 读不出（${name}）：指明删 P 那一份，Q 留下的缺作用域旧裁决不清`, async () => {
      const e = await twoProjects()
      await e.pending.put('pd_old', legacyVerdict())
      await breakIn(e, Q, 'mem_x', broken('mem_x'))
      const r = await executeForget({ ids: ['mem_x'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e), { target: at(P) })
      expect(r.forgotten).toEqual(['mem_x'])
      expect(await e.pending.get('pd_old')).toEqual(legacyVerdict())
    })
  }

  /** Q 的 mem_x、mem_y 还在磁盘上，普通的目录清单却看不到它们的几种情形。 */
  const HIDES: Array<[string, (e: CheckupEnv) => Promise<void>]> = [
    ['Q 的项目目录是指向记忆根之外的符号链接', async e => {
      const qDir = (await e.store.locate('mem_z', at(Q)))!.dir
      const elsewhere = join(e.root, 'elsewhere')
      await rename(qDir, elsewhere)
      await symlink(elsewhere, qDir)
    }],
    ['Q 的项目目录改成点开头、丢了项目标记', async e => {
      const qDir = (await e.store.locate('mem_z', at(Q)))!.dir
      const hidden = join(dirname(qDir), `.${basename(qDir)}`)
      await rename(qDir, hidden)
      await rm(join(hidden, WORKSPACE_MARKER))
    }],
    ['Q 的两份是旧版起的 ._ 开头文件名，暂时写坏了', async e => {
      const qDir = (await e.store.locate('mem_z', at(Q)))!.dir
      for (const id of ['mem_x', 'mem_y']) {
        await rm(join(qDir, `${id}.md`))
        await writeFile(join(qDir, `._${id}.md`), `---\nid: ${id}\nname: [坏了\n---\n正文`)
      }
    }],
    ['Q 的两份都只在归档里', async e => {
      for (const id of ['mem_x', 'mem_y']) expect(await e.store.softDelete({ id, workspacePath: Q }, { at: at(Q), now: e.clock.now })).toBe(true)
    }],
  ]

  for (const [name, hide] of HIDES) {
    it(`${name}：P 再报这一对，Q 的旧裁决不补成 P 的、原样留着，P 另建一条`, async () => {
      const e = await twoProjects()
      await e.pending.put('pd_old', legacyVerdict())
      await hide(e)
      const pEntry = await hang(e, P, ['mem_x', 'mem_y'])
      expect(pEntry.workspaces).toEqual([P, P])
      expect(pEntry.id).not.toBe('pd_old')
      expect(await e.pending.get('pd_old')).toEqual(legacyVerdict())
    })

    it(`${name}：指明删 P 那一份，Q 留下的缺作用域旧裁决不清`, async () => {
      const e = await twoProjects()
      await e.pending.put('pd_old', legacyVerdict())
      await hide(e)
      const r = await executeForget({ ids: ['mem_x'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e), { target: at(P) })
      expect(r.forgotten).toEqual(['mem_x'])
      expect(await e.pending.get('pd_old')).toEqual(legacyVerdict())
    })
  }

  it('Q 没有这两条、只有系统伴生文件和不放记忆的点开头目录：照常算读全，旧裁决补成 P 的', async () => {
    const e = await twoProjects()
    await e.pending.put('pd_old', legacyVerdict())
    const qDir = (await e.store.locate('mem_z', at(Q)))!.dir
    for (const id of ['mem_x', 'mem_y']) await rm(join(qDir, `${id}.md`))
    await writeFile(join(qDir, '._mem_z.md'), Buffer.from([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]))
    await mkdir(join(e.memoryRoot, '.git', 'objects'), { recursive: true })
    await writeFile(join(e.memoryRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    const pEntry = await hang(e, P, ['mem_x', 'mem_y'])
    expect(pEntry.id).toBe('pd_old')
    expect((await e.pending.get('pd_old'))?.workspaces).toEqual([P, P])
  })

  it('有项目目录列不出：P 再报不补旧条目，删 P 那一份也不按 id 清旧条目', async () => {
    const e = await twoProjects()
    await e.pending.put('pd_old', legacyVerdict())
    const qDir = (await e.store.locate('mem_z', at(Q)))!.dir
    await chmod(qDir, 0o111)
    try {
      const pEntry = await hang(e, P, ['mem_x', 'mem_y'])
      expect(pEntry.id).not.toBe('pd_old')
      await executeForget({ ids: ['mem_x'], reason: '不要了' }, { workspacePath: P }, forgetDeps(e), { target: at(P) })
    } finally {
      await chmod(qDir, 0o700)
    }
    expect(await e.pending.get('pd_old')).toEqual(legacyVerdict())
  })
})

/** 挂账停在第一次读账本处，等放行。 */
function pauseFirstList(table: PendingTable) {
  let open!: () => void
  let arrive!: () => void
  const opened = new Promise<void>(r => { open = r })
  const reached = new Promise<void>(r => { arrive = r })
  const list = table.list.bind(table)
  let isFirst = true
  table.list = async () => {
    if (isFirst) { isFirst = false; arrive(); await opened }
    return list()
  }
  return { open, reached }
}

const scopeTarget = (ws: string) => ({ kind: 'scope' as const, scope: at(ws) })

describe('两个项目同 id，旧的那次体检不覆盖别的项目新挂的条目', () => {
  it('P 的体检停在挂账前，Q 的体检挂了例外提示；P 接着挂冲突：Q 的例外原样在，P 另有自己的条目', async () => {
    const e = await twoProjects()
    let release!: () => void
    let arrive!: () => void
    const opened = new Promise<void>(r => { release = r })
    const reached = new Promise<void>(r => { arrive = r })
    const upsert = e.decisions.upsert.bind(e.decisions)
    let isFirst = true
    e.decisions.upsert = async (...args) => {
      if (isFirst) { isFirst = false; arrive(); await opened }
      return upsert(...args)
    }
    const old = e.scan({ llm: stubModel({ findings: [{ type: 'conflict', ids: ['mem_x', 'mem_y'] }] }), target: scopeTarget(P) })
    await reached
    e.clock.now += 1000
    await e.scan({ llm: stubModel({ findings: [{ type: 'exception' as 'conflict', ids: ['mem_x', 'mem_y'] }] }), target: scopeTarget(Q) })
    const fresh = (await e.decisions.list()).filter(d => d.kind === 'exception')
    expect(fresh.map(d => d.workspaces)).toEqual([[Q, Q]])
    release()
    await old
    const open = await e.decisions.list()
    expect(open).toEqual(expect.arrayContaining(fresh))
    expect(open.filter(d => d.kind === undefined).map(d => d.workspaces)).toEqual([[P, P]])
  })
})

describe('P、Q 同时挂同一对', () => {
  it('认领撞上的一方这次跳过，下一轮补上；先挂上的那条不被改写', async () => {
    const e = await twoProjects()
    const pause = pauseFirstList(e.pending)
    const pHang = hang(e, P, ['mem_x', 'mem_y'])
    await pause.reached
    const qRecords = await Promise.all(['mem_x', 'mem_y'].map(id => read(e, id, Q))) as MemoryRecord[]
    const q = await e.decisions.upsert({ memoryIds: ['mem_x', 'mem_y'], summary: `${Q} 的冲突`, workspaces: [Q, Q], fingerprint: conflictFingerprint(qRecords) }, e.clock.now)
    expect(q.isSkipped).toBe(true)
    pause.open()
    const pEntry = await pHang
    expect(pEntry.workspaces).toEqual([P, P])
    const qEntry = await hang(e, Q, ['mem_x', 'mem_y'])
    expect(qEntry.workspaces).toEqual([Q, Q])
    expect((await e.decisions.list()).map(d => d.id).sort()).toEqual([pEntry.id, qEntry.id].sort())
    expect(await e.decisions.get(pEntry.id)).toEqual(pEntry)
  })

  type Op = { ws: 'P' | 'Q'; act: 'report' | 'dismiss' | 'keep-both' }
  const opArb: fc.Arbitrary<Op> = fc.record({ ws: fc.constantFrom('P' as const, 'Q' as const), act: fc.constantFrom('report' as const, 'report' as const, 'dismiss' as const, 'keep-both' as const) })
  // 每一步两件事一起跑（一起的两件在同一个账本上交错）
  const stepArb = fc.array(opArb, { minLength: 1, maxLength: 2 })

  it('种子 20261115、60 轮随机交错：每一步之后不同项目的条目互不改写（workspaces 不变、settled 不丢），最后各项目各有一条', async () => {
    const totals = { skipped: 0, settled: 0 }
    await fc.assert(fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 8 }), async (steps) => {
      const decisions = new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())
      const label = { P, Q }
      const report = async (ws: 'P' | 'Q', now: number) => {
        const r = await decisions.upsert({ memoryIds: ['mem_x', 'mem_y'], summary: `${label[ws]} 报的`, workspaces: [label[ws], label[ws]], fingerprint: `fp-${ws}` }, now)
        if (r.isSkipped) totals.skipped++
      }
      const seenWorkspaces = new Map<string, readonly string[]>()
      const everSettled = new Set<string>()
      let now = 1
      for (const step of steps) {
        now++
        await Promise.all(step.map(async ({ ws, act }) => {
          if (act === 'report') return report(ws, now)
          const own = (await decisions.list()).find(d => d.workspaces?.[0] === label[ws])
          if (own !== undefined && await decisions.settle(own.id, act, now)) totals.settled++
        }))
        const all = [...await decisions.list(), ...await decisions.listSettled()]
        for (const d of all) {
          const ws = d.workspaces!
          expect(ws[0]).toBe(ws[1])
          expect(d.summary.startsWith(ws[0]!)).toBe(true)
          expect(seenWorkspaces.get(d.id) ?? ws).toEqual(ws)
          seenWorkspaces.set(d.id, ws)
          if (everSettled.has(d.id)) expect(d.settled).toBeDefined()
          if (d.settled !== undefined) everSettled.add(d.id)
        }
        for (const id of everSettled) expect(all.some(d => d.id === id)).toBe(true)
      }
      // 下一轮两边依次各报一次：各项目各有一条
      await report('P', now + 1)
      await report('Q', now + 1)
      const all = [...await decisions.list(), ...await decisions.listSettled()]
      expect(all.map(d => d.workspaces![0]).sort()).toEqual([P, Q])
    }), { seed: 20261115, numRuns: 60 })
    // 前提：这组种子里确实有撞上认领跳过的，也确实有结清的
    expect(totals.skipped).toBeGreaterThan(0)
    expect(totals.settled).toBeGreaterThan(0)
  }, 60_000)
})

describe('版本共存', () => {
  it('上一个发布版和当前读法读新版写的账本（含补齐过的条目）都正常；模拟的旧进程把 P、Q 两条合成一条后，新版照读、照常挂账', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pm-ledger-scope-compat-'))
    try {
      const quiet = { info() {}, warn() {}, error() {}, debug() {} }
      const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
      // mem_u、mem_v 只在 P 有：旧条目补齐用
      const owners: Record<string, Scope[]> = { mem_x: [at(P), at(Q)], mem_y: [at(P), at(Q)], mem_u: [at(P)], mem_v: [at(P)] }
      const decisions = new PendingDecisionsStore(sidecar.pending, undefined, { completeCopiesOf: async ids => new Map(ids.map(id => [id, owners[id] ?? []])) })
      const up = async (input: Parameters<PendingDecisionsStore['upsert']>[0], now = 1) => (await decisions.upsert(input, now)).entry
      const pEntry = await up({ memoryIds: ['mem_x', 'mem_y'], summary: 'P', workspaces: [P, P], fingerprint: 'fp-p' })
      const qEntry = await up({ memoryIds: ['mem_x', 'mem_y'], summary: 'Q', workspaces: [Q, Q], fingerprint: 'fp-q' })
      expect(await decisions.settle(qEntry.id, 'keep-both', 2)).toBe(true)
      const legacy = await up({ memoryIds: ['mem_u', 'mem_v'], summary: '旧条目', fingerprint: 'fp-uv' })
      const filled = await up({ memoryIds: ['mem_v', 'mem_u'], summary: '再报', workspaces: [P, P], fingerprint: 'fp-uv' }, 3)
      // 前提：补齐确实发生了，新版自己读得到全部三条
      expect(filled.id).toBe(legacy.id)
      expect(filled.workspaces).toEqual([P, P])
      const rows = [...await decisions.list(), ...await decisions.listSettled()]
      expect(rows.map(d => d.id).sort()).toEqual([pEntry.id, qEntry.id, legacy.id].sort())

      // 当前读法（条目 schema 没改）和上一个发布版都照读
      const old = await loadRelease020Schemas()
      for (const d of rows) {
        expect(pendingDecisionSchema.safeParse(d).success).toBe(true)
        expect(old.pendingDecision.safeParse(d).success, d.id).toBe(true)
      }
      const warnings: string[] = []
      const release = await openRelease020Pending({ root, warnings })
      expect((await release.list()).map(([, e]) => e.id).sort()).toEqual(rows.map(d => d.id).sort())
      expect(warnings).toEqual([])

      // 只认 id 的旧进程：P 再报时命中 Q 那条，改成 P 的作用域和指纹，P 自己那条删掉（同一对只剩一条）
      const merged = { ...(await sidecar.pending.get(qEntry.id))!, workspaces: [P, P], fingerprint: 'fp-p', settled: undefined }
      await sidecar.pending.put(qEntry.id, merged)
      await sidecar.pending.delete(pEntry.id)

      const afterOld = await decisions.list()
      expect(afterOld.map(d => d.id).sort()).toEqual([qEntry.id, legacy.id].sort())
      const pAgain = await up({ memoryIds: ['mem_x', 'mem_y'], summary: 'P 再报', workspaces: [P, P], fingerprint: 'fp-p' }, 4)
      expect(pAgain.id).toBe(qEntry.id)
      const qAgain = await decisions.upsert({ memoryIds: ['mem_x', 'mem_y'], summary: 'Q 再报', workspaces: [Q, Q], fingerprint: 'fp-q' }, 4)
      expect(qAgain.created).toBe(true)
      expect(qAgain.entry.workspaces).toEqual([Q, Q])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('「依据已变」带方向', () => {
  it('同一项目先挂 决定→前提，再报 前提→决定：另建一条，两条各按自己的方向记；冲突两个方向仍是同一条', async () => {
    const decisions = new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())
    const premise = (ids: [string, string]) => decisions.upsert({ kind: 'premise-changed', memoryIds: ids, summary: ids.join('→'), workspaces: [P, P], fingerprint: ids.join('') }, 1)
    const ab = (await premise(['mem_a', 'mem_b'])).entry
    const ba = await premise(['mem_b', 'mem_a'])
    expect(ba.created).toBe(true)
    expect(ba.entry.memoryIds).toEqual(['mem_b', 'mem_a'])
    expect((await premise(['mem_a', 'mem_b'])).entry.id).toBe(ab.id)
    expect((await decisions.get(ab.id))!.memoryIds).toEqual(['mem_a', 'mem_b'])

    const conflict = (ids: [string, string]) => decisions.upsert({ memoryIds: ids, summary: '矛盾', workspaces: [P, P], fingerprint: 'fp-c' }, 1)
    const first = (await conflict(['mem_a', 'mem_b'])).entry
    expect((await conflict(['mem_b', 'mem_a'])).entry.id).toBe(first.id)
  })

  it('A→B 挂着、修好 A→B 并弄坏 B→A：体检后 [A, B] 那条收掉，另有一条成员顺序为 [B, A] 的；之后 B→A 也修好，它也收掉', async () => {
    const e = await checkupEnv()
    envs.push(e)
    const premiseA = record({ id: 'mem_b', name: '容量', content: '容量 10' })
    await e.store.put(premiseA)
    await e.store.put(record({ id: 'mem_a', name: '暂停扩容', type: 'decision', content: '容量够用，暂停扩容', premises: [{ id: 'mem_b', digest: premiseDigest(premiseA) }] }))
    const put = async (id: string, change: Partial<MemoryRecord>) => { await e.store.put({ ...(await e.store.get(id))!, ...change }) }
    await put('mem_b', { content: '容量 100' })
    await e.scan({ llm: null, layers: 'rule' })
    const premiseOpen = async () => (await e.decisions.list()).filter(d => d.kind === 'premise-changed')
    const [ab] = await premiseOpen()
    expect(ab!.memoryIds).toEqual(['mem_a', 'mem_b'])

    // 修好 A→B（决定按前提现在的内容重记），同时 B 改成也依据 A，然后改 A，让 B→A 对不上
    const a = (await e.store.get('mem_a'))!
    await put('mem_b', { type: 'decision', premises: [{ id: 'mem_a', digest: premiseDigest(a) }] })
    await put('mem_a', { content: '容量够用，暂停扩容到下季度', premises: [{ id: 'mem_b', digest: premiseDigest((await e.store.get('mem_b'))!) }] })
    e.clock.now += 1000
    await e.scan({ llm: null, layers: 'rule' })
    const open = await premiseOpen()
    expect(open.map(d => d.memoryIds)).toEqual([['mem_b', 'mem_a']])
    expect(open[0]!.id).not.toBe(ab!.id)

    // B→A 也修好：两向都对得上，这条也收掉
    await put('mem_b', { premises: [{ id: 'mem_a', digest: premiseDigest((await e.store.get('mem_a'))!) }] })
    e.clock.now += 1000
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen()).toEqual([])
  })

  type Change = 'edit-a' | 'edit-b' | 'fix-ab' | 'fix-ba'
  const changeArb: fc.Arbitrary<Change> = fc.constantFrom('edit-a', 'edit-b', 'fix-ab', 'fix-ba')

  it('种子 20261115、60 轮随机改两条互为依据的记忆、每步之后体检：未决的依据已变正好是此刻对不上的那几个方向，各一条，成员顺序就是方向', async () => {
    const seen = { both: 0, flips: 0 }
    await fc.assert(fc.asyncProperty(fc.array(changeArb, { minLength: 1, maxLength: 6 }), async (changes) => {
      const e = await checkupEnv()
      try {
        // A、B 都是决定，各自依据对方；version 是正文版本，recorded 是对方记下的那个版本（对不上就是那一向依据变了）
        const version = { mem_a: 0, mem_b: 0 }
        const recorded = { mem_a: 0, mem_b: 0 }
        const text = (id: 'mem_a' | 'mem_b') => `${id} 第 ${version[id]} 版`
        const digestOf = (id: 'mem_a' | 'mem_b') => premiseDigest({ name: id, summary: '', content: text(id) })
        const write = async (id: 'mem_a' | 'mem_b') => {
          const other = id === 'mem_a' ? 'mem_b' : 'mem_a'
          const premiseVersion = version[other]
          version[other] = recorded[id]
          const digest = digestOf(other)
          version[other] = premiseVersion
          await e.store.put(record({ id, name: id, summary: '', type: 'decision', content: text(id), premises: [{ id: other, digest }] }))
        }
        await write('mem_a')
        await write('mem_b')
        const orderOf = new Map<string, string>()
        let lastBroken = ''
        for (const change of changes) {
          if (change === 'edit-a') version.mem_a++
          if (change === 'edit-b') version.mem_b++
          if (change === 'fix-ab') recorded.mem_a = version.mem_b
          if (change === 'fix-ba') recorded.mem_b = version.mem_a
          await write('mem_a')
          await write('mem_b')
          e.clock.now += 1000
          await e.scan({ llm: null, layers: 'rule' })
          const broken = [
            ...(recorded.mem_a !== version.mem_b ? ['mem_a>mem_b'] : []),
            ...(recorded.mem_b !== version.mem_a ? ['mem_b>mem_a'] : []),
          ]
          if (broken.length === 2) seen.both++
          if (lastBroken !== '' && broken.length === 1 && broken[0] !== lastBroken) seen.flips++
          if (broken.length === 1) lastBroken = broken[0]!
          const open = (await e.decisions.list()).filter(d => d.kind === 'premise-changed')
          expect(open.map(d => d.memoryIds.join('>')).sort()).toEqual(broken)
          for (const d of open) {
            expect(orderOf.get(d.id) ?? d.memoryIds.join('>')).toBe(d.memoryIds.join('>'))
            orderOf.set(d.id, d.memoryIds.join('>'))
          }
        }
      } finally {
        await e.close()
      }
    }), { seed: 20261115, numRuns: 60 })
    // 前提：确实出现过两向同时对不上，也确实从一向换到过另一向
    expect(seen.both).toBeGreaterThan(0)
    expect(seen.flips).toBeGreaterThan(0)
  }, 120_000)

  type Report = { kind: 'premise-changed' | 'conflict'; isReversed: boolean; isDismiss: boolean }
  const reportArb: fc.Arbitrary<Report> = fc.record({ kind: fc.constantFrom('premise-changed' as const, 'conflict' as const), isReversed: fc.boolean(), isDismiss: fc.boolean() })

  it('种子 20261115、60 轮随机方向翻转：依据已变每个方向最多一条未决，成员顺序就是挂上时的方向；冲突不分方向最多一条', async () => {
    let flips = 0
    await fc.assert(fc.asyncProperty(fc.array(reportArb, { minLength: 1, maxLength: 12 }), async (reports) => {
      const decisions = new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())
      const orderOf = new Map<string, string>()
      let last: boolean | undefined
      let now = 1
      for (const r of reports) {
        now++
        if (r.kind === 'premise-changed' && last !== undefined && last !== r.isReversed) flips++
        if (r.kind === 'premise-changed') last = r.isReversed
        const ids = r.isReversed ? ['mem_b', 'mem_a'] : ['mem_a', 'mem_b']
        const result = await decisions.upsert({ ...(r.kind === 'conflict' ? {} : { kind: r.kind }), memoryIds: ids, summary: 's', workspaces: [P, P], fingerprint: `fp-${now}` }, now)
        // 依据已变这一向挂上（或更新）的条目，成员顺序就是这一向
        if (r.kind === 'premise-changed' && !result.isSkipped && !result.settled) expect(result.entry.memoryIds).toEqual(ids)
        if (r.isDismiss) await decisions.settle(result.entry.id, 'dismiss', now)
        const open = await decisions.list()
        const premise = open.filter(d => d.kind === 'premise-changed')
        for (const d of premise) {
          const order = d.memoryIds.join('>')
          expect(orderOf.get(d.id) ?? order).toBe(order)
          orderOf.set(d.id, order)
        }
        expect(new Set(premise.map(d => d.memoryIds.join('>'))).size).toBe(premise.length)
        expect(open.filter(d => d.kind === undefined).length).toBeLessThanOrEqual(1)
      }
    }), { seed: 20261115, numRuns: 60 })
    // 前提：确实翻转过方向
    expect(flips).toBeGreaterThan(0)
  }, 60_000)
})

describe('跨项目重复挂账按成员副本读', () => {
  it('已挂着这一组，再报时核对之前 P 的 mem_x 删进了最近删除、别的项目另有一份在用的同 id：按 P 那一份核对，这次挂账跳过，不按别处那份更新原条目', async () => {
    const e = await checkupEnv()
    envs.push(e)
    await e.store.put(record({ id: 'mem_x', name: '一的包管理', summary: '用 pnpm', scope: 'workspace', workspacePath: P }))
    await e.store.put(record({ id: 'mem_y', name: '二的包管理', summary: '用 pnpm', scope: 'workspace', workspacePath: Q }))
    const R = '/work/a-copied'
    await e.store.put(record({ id: 'mem_r', scope: 'workspace', workspacePath: R }))
    const rDir = (await e.store.locate('mem_r', at(R)))!.dir
    const hung = (await e.decisions.upsert({ kind: 'cross-duplicate', memoryIds: ['mem_x', 'mem_y'], workspaces: [P, Q], summary: '上次挂的', fingerprint: 'fp-earlier' }, 1)).entry
    // 挂账读账本那一刻（入口复核之后）：P 那份被删，R 里手工复制了一份在用的
    let isArmed = false
    const upsert = e.decisions.upsert.bind(e.decisions)
    const results: Array<Awaited<ReturnType<typeof upsert>>> = []
    e.decisions.upsert = async (...args) => {
      isArmed = true
      const r = await upsert(...args)
      results.push(r)
      // 挂账刚做完那一刻，原条目还是上次挂的样子
      expect(await e.pending.get(hung.id)).toEqual(hung)
      return r
    }
    const list = e.pending.list.bind(e.pending)
    e.pending.list = async () => {
      if (isArmed) {
        isArmed = false
        expect(await e.store.softDelete({ id: 'mem_x', workspacePath: P }, { at: at(P), now: e.clock.now })).toBe(true)
        await writeFile(join(rDir, 'mem_x.md'), encodeRecord(record({ id: 'mem_x', name: '别处那份', summary: '复制来的', scope: 'workspace', workspacePath: R }), {}))
        // 前提：不带作用域按 id 读，读到的是 R 那份在用的
        expect(await e.store.get('mem_x')).toMatchObject({ workspacePath: R, status: 'active' })
      }
      return list()
    }
    const m = findingModel()
    m.crossReply = JSON.stringify({ duplicates: [{ topic: '包管理器', workspaces: [P, Q], suggestion: '提一条全局', memoryIds: ['mem_x', 'mem_y'], promote: 'mem_x' }] })
    await e.scan({ llm: m, target: { kind: 'checkup', workspaces: [P, Q] } })
    expect(isArmed).toBe(false)
    expect(results.map(r => [r.entry.id, r.isSkipped])).toEqual([[hung.id, true]])
  })
})
