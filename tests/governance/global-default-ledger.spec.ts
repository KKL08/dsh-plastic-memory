import { describe, expect, it } from 'vitest'
import { PendingDecisionsStore, type GlobalDefaultState } from '../../src/governance/decisions.ts'
import { globalDefaultFingerprint } from '../../src/governance/rule-exceptions.ts'
import { copyKey } from '../../src/governance/changeset.ts'
import { pendingDecisionSchema, type DefaultProject, type PendingDecision } from '../../src/governance/schema.ts'
import type { RootLock } from '../../src/root-lock.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'

// 「几个项目另有规定」卡的账本操作：按体检算好的项目集合挂、撤、刷新、原地转回未决；保留记录不因集合缩小被删或改

const A = '/projects/a'
const B = '/projects/b'
const C = '/projects/c'
const D = '/projects/d'
const G = 'mem_g'
const NOW = 1_000_000

/** 账本表：可以在某次写入、删除时抛错，记下每次写入和删除。 */
class Table extends InMemoryKvTable<PendingDecision> {
  writes: string[] = []
  failPut: ((key: string, value: PendingDecision) => boolean) | undefined
  failDelete: ((key: string) => boolean) | undefined
  override async put(key: string, value: PendingDecision) {
    if (this.failPut?.(key, value) === true) throw new Error('写不进')
    // 账本按 schema 落盘：写不合法的条目当场报出来
    pendingDecisionSchema.parse(value)
    this.writes.push(`put ${key}`)
    return super.put(key, value)
  }
  override async delete(key: string) {
    if (this.failDelete?.(key) === true) throw new Error('删不掉')
    this.writes.push(`delete ${key}`)
    return super.delete(key)
  }
}

function setup(lock: RootLock = { run: fn => fn(), isExclusive: () => true }) {
  const table = new Table()
  const store = new PendingDecisionsStore(table, lock)
  return { table, store }
}

const projects = (...ws: string[]): DefaultProject[] => ws.map(workspace => ({ workspace, counterparts: [{ kind: 'memory', quote: `${workspace} 的原话` }], moreCount: 0 }))
const set = (fp: string, ...ws: string[]): GlobalDefaultState => ({ kind: 'set', memoryFingerprint: fp, workspaces: ws, cardFingerprint: globalDefaultFingerprint(fp, ws) })
const EMPTY: GlobalDefaultState = { kind: 'empty' }
const noStop = () => {}

/** 先按同步的做法完整读一次账本（读不全返回 undefined），再同步这一条。 */
async function sync(store: PendingDecisionsStore, state: GlobalDefaultState, now = NOW, opts: { snapshot?: () => Promise<DefaultProject[]>; checkpoint?: () => void } = {}) {
  const snapshot = opts.snapshot ?? (async () => projects(...(state.kind === 'set' ? state.workspaces : [])))
  const ledger = await store.readGlobalDefaultLedger()
  return ledger === undefined ? undefined : store.syncGlobalDefault({ memoryId: G, state, snapshot }, ledger, now, opts.checkpoint ?? noStop)
}

const card = (id: string, fp: string, ws: string[], extra: Partial<PendingDecision> = {}): PendingDecision => ({
  id, kind: 'global-default', memoryIds: [G], summary: '另有规定', firstSeenAt: 10, workspaces: ['global'],
  fingerprint: globalDefaultFingerprint(fp, ws), memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: G })]: fp },
  defaultProjects: projects(...ws), ...extra,
})
const keptCard = (id: string, fp: string, ws: string[], keepId = 'keep_1') => card(id, fp, ws, { settled: { verdict: 'dismiss', at: 20, kept: { workspaces: ws, fingerprint: fp, keepId } } })
const cards = async (table: Table) => (await table.list()).map(([, e]) => e).filter(e => e.kind === 'global-default')

describe('挂卡和撤卡', () => {
  it('两个项目以上：新建一条未决卡，成员扫描指纹只记全局那一份，项目清单取快照', async () => {
    const { table, store } = setup()
    expect(await sync(store, set('fp-g', A, B))).toBe('done')
    const [entry] = await cards(table)
    expect(entry).toMatchObject({
      kind: 'global-default', memoryIds: [G], workspaces: ['global'], firstSeenAt: NOW, fingerprint: globalDefaultFingerprint('fp-g', [A, B]),
      memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: G })]: 'fp-g' }, defaultProjects: projects(A, B),
    })
    expect(entry!.settled).toBeUndefined()
  })

  it('集合为空：删掉未决卡，保留记录不动', async () => {
    const { table, store } = setup()
    await table.put('pd_open', card('pd_open', 'fp-g', [A, B]))
    await table.put('pd_kept', keptCard('pd_kept', 'fp-old', [A, C]))
    expect(await sync(store, EMPTY)).toBe('done')
    expect((await cards(table)).map(e => e.id)).toEqual(['pd_kept'])
    expect(await table.get('pd_kept')).toEqual(keptCard('pd_kept', 'fp-old', [A, C]))
  })
})

describe('保留之后要不要再问', () => {
  it('保留 {A,B,C} 后集合缩成 {A,B}、缩到空、再回到 {A,B,C}：都不再出卡，保留记录不变', async () => {
    const { table, store } = setup()
    const kept = keptCard('pd_kept', 'fp-g', [A, B, C])
    await table.put(kept.id, kept)
    for (const state of [set('fp-g', A, B), EMPTY, set('fp-g', A, B, C)]) {
      expect(await sync(store, state)).toBe('done')
      expect(await cards(table)).toEqual([kept])
    }
  })

  it('集合变成 {A,D}：同一条原地转回未决，换指纹和快照，首次出现时刻更新', async () => {
    const { table, store } = setup()
    await table.put('pd_kept', keptCard('pd_kept', 'fp-g', [A, B, C]))
    table.writes = []
    expect(await sync(store, set('fp-g', A, D), NOW + 5)).toBe('done')
    expect(table.writes).toEqual(['put pd_kept'])
    const [entry] = await cards(table)
    expect(entry).toEqual(card('pd_kept', 'fp-g', [A, D], { firstSeenAt: NOW + 5 }))
  })

  it('全局记忆改写后仍有两个项目：保留记录转回未决', async () => {
    const { table, store } = setup()
    await table.put('pd_kept', keptCard('pd_kept', 'fp-g', [A, B]))
    expect(await sync(store, set('fp-g2', A, B))).toBe('done')
    const [entry] = await cards(table)
    expect(entry).toEqual(card('pd_kept', 'fp-g2', [A, B], { firstSeenAt: NOW }))
  })

  it('转回未决的那次写入抛错：保留记录原样', async () => {
    const { table, store } = setup()
    const kept = keptCard('pd_kept', 'fp-g', [A, B])
    await table.put(kept.id, kept)
    table.failPut = () => true
    await expect(sync(store, set('fp-g', A, D))).rejects.toThrow('写不进')
    expect(await cards(table)).toEqual([kept])
  })

  it('有效的保留记录和未决卡并存：删掉未决卡，保留记录不变', async () => {
    const { table, store } = setup()
    const kept = keptCard('pd_kept', 'fp-g', [A, B, C])
    await table.put(kept.id, kept)
    await table.put('pd_open', card('pd_open', 'fp-g', [A, B]))
    expect(await sync(store, set('fp-g', A, B))).toBe('done')
    expect(await cards(table)).toEqual([kept])
  })

  it('有几条不再成立的保留记录、没有未决卡：只转回其中一条，其余不动', async () => {
    const { table, store } = setup()
    await table.put('pd_k1', keptCard('pd_k1', 'fp-old', [A, B], 'k1'))
    await table.put('pd_k2', keptCard('pd_k2', 'fp-old', [A, C], 'k2'))
    expect(await sync(store, set('fp-g', A, B))).toBe('done')
    const all = await cards(table)
    expect(all.filter(e => e.settled === undefined)).toHaveLength(1)
    expect(all.filter(e => e.settled !== undefined)).toHaveLength(1)
  })
})

describe('刷新未决卡', () => {
  it('集合不变、没有重复：一次写入都没有，快照也不刷新', async () => {
    const { table, store } = setup()
    await table.put('pd_open', card('pd_open', 'fp-g', [A, B]))
    table.writes = []
    let snapshots = 0
    expect(await sync(store, set('fp-g', A, B), NOW, { snapshot: async () => { snapshots++; return projects(A, B) } })).toBe('done')
    expect(table.writes).toEqual([])
    expect(snapshots).toBe(0)
  })

  it('集合不变、项目里的原话变了：快照保持原样', async () => {
    const { table, store } = setup()
    const open = card('pd_open', 'fp-g', [A, B])
    await table.put(open.id, open)
    const changed = projects(A, B).map(p => ({ ...p, counterparts: [{ kind: 'memory' as const, quote: '改过的原话' }] }))
    await sync(store, set('fp-g', A, B), NOW, { snapshot: async () => changed })
    expect(await table.get(open.id)).toEqual(open)
  })

  it.each([['多一个', [A, B], [A, B, C]], ['少一个', [A, B, C], [A, C]]])('项目%s（仍有两个以上）：同一条换指纹和快照，首次出现时刻不变', async (_name, before, ws) => {
    const { table, store } = setup()
    await table.put('pd_open', card('pd_open', 'fp-g', before))
    expect(await sync(store, set('fp-g', ...ws))).toBe('done')
    expect(await cards(table)).toEqual([card('pd_open', 'fp-g', ws)])
  })

  it('两条未决的重复卡：先更新最早的一条，再删另一条', async () => {
    const { table, store } = setup()
    await table.put('pd_late', card('pd_late', 'fp-g', [A, B], { firstSeenAt: 30 }))
    await table.put('pd_early', card('pd_early', 'fp-g', [A, B], { firstSeenAt: 5 }))
    table.writes = []
    expect(await sync(store, set('fp-g', A, C))).toBe('done')
    expect(table.writes).toEqual(['put pd_early', 'delete pd_late'])
    expect(await cards(table)).toEqual([card('pd_early', 'fp-g', [A, C], { firstSeenAt: 5 })])
  })

  it('清重复时第一条删成了、第二条删的时候抛错：目标已更新，第一条已删，第二条还在', async () => {
    const { table, store } = setup()
    await table.put('pd_1', card('pd_1', 'fp-g', [A, B], { firstSeenAt: 1 }))
    await table.put('pd_2', card('pd_2', 'fp-g', [A, B], { firstSeenAt: 2 }))
    await table.put('pd_3', card('pd_3', 'fp-g', [A, B], { firstSeenAt: 3 }))
    table.failDelete = key => key === 'pd_3'
    await expect(sync(store, set('fp-g', A, C))).rejects.toThrow('删不掉')
    expect((await cards(table)).map(e => e.id).sort()).toEqual(['pd_1', 'pd_3'])
    expect(await table.get('pd_1')).toEqual(card('pd_1', 'fp-g', [A, C], { firstSeenAt: 1 }))
  })

  it('清理中有一条认领不到：跳过它，其余照常', async () => {
    const { table, store } = setup()
    await table.put('pd_1', card('pd_1', 'fp-g', [A, B], { firstSeenAt: 1 }))
    await table.put('pd_2', card('pd_2', 'fp-g', [A, B], { firstSeenAt: 2 }))
    await table.put('pd_3', card('pd_3', 'fp-g', [A, B], { firstSeenAt: 3 }))
    const release = await table.claim('pd_2')
    expect(await sync(store, set('fp-g', A, B))).toBe('done')
    expect((await cards(table)).map(e => e.id).sort()).toEqual(['pd_1', 'pd_2'])
    await release!()
  })

  it('刷新时也删掉这条记忆已不成立的保留记录', async () => {
    const { table, store } = setup()
    await table.put('pd_open', card('pd_open', 'fp-g', [A, B]))
    await table.put('pd_old', keptCard('pd_old', 'fp-old', [A, B]))
    expect(await sync(store, set('fp-g', A, B, C))).toBe('done')
    expect((await cards(table)).map(e => e.id)).toEqual(['pd_open'])
  })
})

describe('不写的几种情形', () => {
  it('账本没读全：读不出同步用的账本，什么都不写', async () => {
    const { table, store } = setup()
    await table.put('pd_open', card('pd_open', 'fp-g', [A, B]))
    table.isComplete = false
    table.writes = []
    expect(await store.readGlobalDefaultLedger()).toBeUndefined()
    expect(await sync(store, EMPTY)).toBeUndefined()
    expect(table.writes).toEqual([])
  })

  it('读账本抛错：读不出同步用的账本，什么都不写', async () => {
    const { table, store } = setup()
    table.listChecked = async () => { throw new Error('目录读不了') }
    expect(await store.readGlobalDefaultLedger()).toBeUndefined()
    expect(table.writes).toEqual([])
  })

  it('表只有普通列表、没有读全校验：不当成读全', async () => {
    const { table, store } = setup()
    await table.put('pd_open', card('pd_open', 'fp-g', [A, B]))
    Object.defineProperty(table, 'listChecked', { value: undefined })
    expect(await store.readGlobalDefaultLedger()).toBeUndefined()
  })

  it('同一段里前一次的写入对后一次可见：同一条记忆同步两次只建一条', async () => {
    const { table, store } = setup()
    const ledger = (await store.readGlobalDefaultLedger())!
    const input = { memoryId: G, state: set('fp-g', A, B), snapshot: async () => projects(A, B) }
    expect(await store.syncGlobalDefault(input, ledger, NOW, noStop)).toBe('done')
    expect(await store.syncGlobalDefault(input, ledger, NOW, noStop)).toBe('done')
    expect(await cards(table)).toHaveLength(1)
  })

  it('写锁不是跨进程互斥（含锁没有这项能力）：回锁不可用，什么都不写', async () => {
    for (const lock of [{ run: <T>(fn: () => Promise<T>) => fn(), isExclusive: () => false }, { run: <T>(fn: () => Promise<T>) => fn() }]) {
      const { table, store } = setup(lock)
      expect(await sync(store, set('fp-g', A, B))).toBe('lock-unavailable')
      expect(table.writes).toEqual([])
    }
  })

  it('这条记忆的卡正被别处处理（认领不到）：回认领不到，什么都不写', async () => {
    const { table, store } = setup()
    let inner: Promise<unknown> | undefined
    await store.withPairClaim({ kind: 'global-default', memoryIds: [G] }, async () => {
      inner = sync(store, set('fp-g', A, B))
      expect(await inner).toBe('claimed')
    })
    expect(table.writes).toEqual([])
  })

  it('快照读完、写入之前叫停：这一条不写', async () => {
    const { table, store } = setup()
    let isRead = false
    const checkpoint = () => { if (isRead) throw new Error('叫停') }
    await expect(sync(store, set('fp-g', A, B), NOW, { snapshot: async () => { isRead = true; return projects(A, B) }, checkpoint })).rejects.toThrow('叫停')
    expect(table.writes).toEqual([])
  })
})
