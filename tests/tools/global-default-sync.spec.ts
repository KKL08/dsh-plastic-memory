import { afterEach, describe, expect, it } from 'vitest'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { exceptionWorld, ledgerEntry, ruleEntryOf, type ExceptionWorld } from '../helpers/rule-exception-world.ts'
import { syncGlobalDefaults, type GlobalDefaultsDeps } from '../../src/tools/global-defaults.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { copyKey, scanContentFingerprint } from '../../src/governance/changeset.ts'
import { globalDefaultFingerprint } from '../../src/governance/rule-exceptions.ts'
import { instructionText } from '../../src/governance/instructions.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { CheckupCache, type RuleExceptionRow } from '../../src/storage/checkup-cache.ts'
import { CHECKUP_CACHE_FILE, GLOBAL_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { defaultRootLock } from '../../src/storage/root-lock.ts'
import { ScanStopped } from '../../src/tools/scan.ts'
import type { DefaultProject, PendingDecision } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import { executeUndo, restoreDeleted } from '../../src/tools/undo.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 体检收尾按整张例外表同步「几个项目另有规定」卡：真文件的记忆、真 SQLite 的体检结果库、账本和记忆表共用一把记忆根写锁。
// 交错用读表、账本写入上的停点固定先后，不靠等待

const worlds: ExceptionWorld[] = []
afterEach(async () => { for (const w of worlds.splice(0)) await w.close() })
const quiet = { info() {}, warn() {}, error() {} }

async function setup() {
  const w = await exceptionWorld({ isLedgerLocked: true })
  worlds.push(w)
  const [A, B, C] = [await w.project('a'), await w.project('b'), await w.project('c')]
  const g = await w.put({ id: 'mem_g', content: '注释用中文' })
  return { w, A, B, C, g }
}

const depsOf = (w: ExceptionWorld, over: Partial<GlobalDefaultsDeps> = {}): GlobalDefaultsDeps => ({ store: w.e.store, decisions: w.e.decisions, resultsDb: w.e.db, log: quiet, ...over })
const sync = (w: ExceptionWorld, over: Partial<GlobalDefaultsDeps> = {}, checkpoint: () => void = () => {}) => syncGlobalDefaults(depsOf(w, over), w.e.clock.now, checkpoint)

const ruleRow = (W: string, g: MemoryRecord, text: string, file = 'AGENTS.md'): RuleExceptionRow =>
  ({ workspace: W, memoryId: g.id, memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'rule', file, ruleId: ruleId(text) } })
const memoryRow = (W: string, g: MemoryRecord, p: Pick<MemoryRecord, 'id'> & Partial<MemoryRecord>, fp = scanContentFingerprint(p as MemoryRecord)): RuleExceptionRow =>
  ({ workspace: W, memoryId: g.id, memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'memory', memoryId: p.id, fingerprint: fp } })
/** 例外表里各项目的行（按项目整体替换）。 */
function rows(w: ExceptionWorld, byWorkspace: Record<string, RuleExceptionRow[]>) {
  for (const [W, list] of Object.entries(byWorkspace)) expect(w.e.db.replaceExceptions(W, list)).toBe(true)
}
/** 账本里一条规则例外来源：出处按「文件：原文」整理后存。 */
const ruleSource = (w: ExceptionWorld, W: string, g: MemoryRecord, text: string, file = 'AGENTS.md', extra: Partial<PendingDecision> = {}) =>
  w.entry(ruleEntryOf('rule-exception', g, w.target(W, text, file), { baselineRef: instructionText(`${file}：${text}`), ...extra }))
const cards = async (w: ExceptionWorld) => (await w.e.decisions.listAllChecked()).entries.filter(e => e.kind === 'global-default').sort((a, b) => (a.id < b.id ? -1 : 1))
const openCard = async (w: ExceptionWorld, memoryId = 'mem_g') => (await cards(w)).find(e => e.memoryIds[0] === memoryId && e.settled === undefined)
const projectsOf = async (w: ExceptionWorld, memoryId = 'mem_g') => (await openCard(w, memoryId))?.defaultProjects
const project = (workspace: string, counterparts: DefaultProject['counterparts'], moreCount = 0): DefaultProject => ({ workspace, counterparts, moreCount })

describe('挂卡和快照', () => {
  it('两个项目各有有效行：挂一张卡，列表两项，规则给文件和原话、项目记忆给摘要', async () => {
    const { w, A, B, g } = await setup()
    const p = await w.put({ id: 'mem_p', scope: 'workspace', workspacePath: B, content: '这个项目注释用英文', summary: '本项目注释用英文' })
    await ruleSource(w, A, g, '注释一律用英文')
    rows(w, { [A]: [ruleRow(A, g, '注释一律用英文')], [B]: [memoryRow(B, g, p)] })
    await sync(w)
    const card = (await openCard(w))!
    const fp = scanContentFingerprint(g)
    expect(card).toMatchObject({
      kind: 'global-default', memoryIds: [g.id], workspaces: ['global'], firstSeenAt: w.e.clock.now,
      fingerprint: globalDefaultFingerprint(fp, [A, B]), memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: g.id })]: fp },
    })
    expect(card.defaultProjects).toEqual([
      project(A, [{ kind: 'rule', file: 'AGENTS.md', quote: '注释一律用英文' }]),
      project(B, [{ kind: 'memory', quote: '本项目注释用英文' }]),
    ])
  })

  it('只有一个项目：不出卡', async () => {
    const { w, A, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '注释一律用英文'), ruleRow(A, g, '另一条', 'CLAUDE.md')] })
    await sync(w)
    expect(await cards(w)).toEqual([])
  })

  it('项目记忆改过、读全了不在：这一项还在，原话为空', async () => {
    const { w, A, B, g } = await setup()
    const pa = await w.put({ id: 'mem_pa', scope: 'workspace', workspacePath: A, content: '原来的说法' })
    await w.put({ ...pa, content: '改过的说法', updatedAt: pa.updatedAt + 1 })
    await w.put({ id: 'mem_pb', scope: 'workspace', workspacePath: B, content: '留着一条，目录在' })
    rows(w, { [A]: [memoryRow(A, g, pa)], [B]: [memoryRow(B, g, { id: 'mem_gone' }, 'fp-gone')] })
    await sync(w)
    expect(await projectsOf(w)).toEqual([A, B].map(W => project(W, [{ kind: 'memory', quote: '' }])))
  })

  it.skipIf(!canDenyAccess)('项目目录读不了：这一项还在，原话为空', async () => {
    const { w, A, C, g } = await setup()
    const pa = await w.put({ id: 'mem_pa', scope: 'workspace', workspacePath: A, content: '读得到', summary: '读得到的摘要' })
    const pc = await w.put({ id: 'mem_pc', scope: 'workspace', workspacePath: C, content: '读不到' })
    rows(w, { [A]: [memoryRow(A, g, pa)], [C]: [memoryRow(C, g, pc)] })
    await w.lock(join(w.e.memoryRoot, workspaceDirName(C)))
    await sync(w)
    expect(await projectsOf(w)).toEqual([project(A, [{ kind: 'memory', quote: '读得到的摘要' }]), project(C, [{ kind: 'memory', quote: '' }])])
  })

  it('规则来源在账本里找不到：原话为空', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '注释一律用英文')], [B]: [ruleRow(B, g, '注释一律用英文')] })
    await sync(w)
    expect(await projectsOf(w)).toEqual([A, B].map(W => project(W, [{ kind: 'rule', file: 'AGENTS.md', quote: '' }])))
  })

  it('同一个项目四处规定：规则在前，留三条，截掉的计数', async () => {
    const { w, A, B, g } = await setup()
    const p1 = await w.put({ id: 'mem_p1', scope: 'workspace', workspacePath: A, content: '甲', summary: '' })
    const p2 = await w.put({ id: 'mem_p2', scope: 'workspace', workspacePath: A, content: '乙', summary: '' })
    await ruleSource(w, A, g, '规则二', 'b.md')
    await ruleSource(w, A, g, '规则一', 'a.md')
    rows(w, {
      [A]: [memoryRow(A, g, p2), memoryRow(A, g, p1), ruleRow(A, g, '规则二', 'b.md'), ruleRow(A, g, '规则一', 'a.md')],
      [B]: [ruleRow(B, g, '注释一律用英文')],
    })
    await sync(w)
    const [a] = (await projectsOf(w))!
    expect(a).toEqual(project(A, [
      { kind: 'rule', file: 'a.md', quote: '规则一' }, { kind: 'rule', file: 'b.md', quote: '规则二' }, { kind: 'memory', quote: '甲' },
    ], 1))
  })

  it('同一条规则有一条按旧的全局记忆记下的来源：不选它', async () => {
    const { w, A, B, g } = await setup()
    const old = { ...g, content: '旧的全局记忆' }
    await w.entry(ruleEntryOf('rule-exception', old, w.target(A, '注释一律用英文'), { baselineRef: instructionText('AGENTS.md：旧的原话') }))
    await ruleSource(w, A, g, '注释一律用英文')
    rows(w, { [A]: [ruleRow(A, g, '注释一律用英文')], [B]: [ruleRow(B, g, '注释一律用英文')] })
    await sync(w)
    expect((await projectsOf(w))![0]).toEqual(project(A, [{ kind: 'rule', file: 'AGENTS.md', quote: '注释一律用英文' }]))
  })

  it('项目记忆的原话超过上限：卡上原话截短后以「…」结尾、总长 120 个码点；没超过的原样', async () => {
    const { w, A, B, g } = await setup()
    const long = await w.put({ id: 'mem_long', scope: 'workspace', workspacePath: A, content: '长'.repeat(200), summary: '' })
    const short = await w.put({ id: 'mem_short', scope: 'workspace', workspacePath: B, content: '短的一句。', summary: '' })
    rows(w, { [A]: [memoryRow(A, g, long)], [B]: [memoryRow(B, g, short)] })
    await sync(w)
    const [a, b] = (await projectsOf(w))!.map(p => (p.counterparts[0] as { quote: string }).quote)
    expect(a).toBe(`${'长'.repeat(119)}…`)
    expect(b).toBe('短的一句。')
  })

  it('摘要为空取正文；先遮盖再截断，密钥跨过第 120 个码点时仍被遮住；文件名也过净化', async () => {
    const { w, A, B, g } = await setup()
    const content = `${'字'.repeat(110)}${FAKE_SECRET.github}`
    const p = await w.put({ id: 'mem_p', scope: 'workspace', workspacePath: A, content, summary: '' })
    const file = `密钥 ${FAKE_SECRET.sk}.md`
    await ruleSource(w, B, g, '注释一律用英文', file)
    rows(w, { [A]: [memoryRow(A, g, p)], [B]: [ruleRow(B, g, '注释一律用英文', file)] })
    await sync(w)
    const [a, b] = (await projectsOf(w))!
    const quote = (a!.counterparts[0] as { quote: string }).quote
    expect(quote.startsWith('字'.repeat(110))).toBe(true)
    expect(quote).not.toContain(FAKE_SECRET.github.slice(0, 10))
    expect(quote).toContain(SECRET_MASK.slice(0, 3))
    expect(JSON.stringify(b)).not.toContain(FAKE_SECRET.sk)
  })
})

describe('整步不做或停下', () => {
  it('体检结果库读不了：整步不做，账本不变', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    const unreadable = new CheckupCache({ path: join(w.e.root, CHECKUP_CACHE_FILE), log: quiet, loadSqlite: () => undefined })
    await sync(w, { resultsDb: unreadable })
    expect(await cards(w)).toEqual([])
  })

  it('体检结果库读不了：已挂的卡不撤', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await sync(w)
    const before = await cards(w)
    expect(before).toHaveLength(1)
    const unreadable = new CheckupCache({ path: join(w.e.root, CHECKUP_CACHE_FILE), log: quiet, loadSqlite: () => undefined })
    await sync(w, { resultsDb: unreadable })
    expect(await cards(w)).toEqual(before)
  })

  it('进段时账本没读全：整步不做，账本不变', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    w.e.pending.isComplete = false
    await sync(w)
    w.e.pending.isComplete = true
    expect(await cards(w)).toEqual([])
  })

  it('写锁降级：进段就发现的、进账本的锁才发现的，都不写', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    const store = Object.assign(Object.create(w.e.store) as typeof w.e.store, { isExclusive: () => false })
    await sync(w, { store })
    expect(await cards(w)).toEqual([])
    const lock = defaultRootLock(w.e.memoryRoot, quiet)
    const degraded = new PendingDecisionsStore(w.e.pending, { run: fn => lock.run(fn), isExclusive: () => false })
    await sync(w, { decisions: degraded })
    expect(await cards(w)).toEqual([])
  })

  it('全局作用域读不全：表里已没有这条全局记忆，它的未决卡也不撤', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await sync(w)
    const before = await cards(w)
    expect(before).toHaveLength(1)
    rows(w, { [A]: [], [B]: [] })
    await writeFile(join(w.e.memoryRoot, GLOBAL_DIR, 'broken.md'), '---\n坏的')
    await sync(w)
    expect(await cards(w)).toEqual(before)
  })

  it('一条全局记忆的行指纹混杂：它的卡不动，别的照常', async () => {
    const { w, A, B, C, g } = await setup()
    const g2 = await w.put({ id: 'mem_g2', content: '用 pnpm' })
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await sync(w)
    const before = await openCard(w)
    rows(w, { [A]: [ruleRow(A, g, '一'), ruleRow(A, g2, '二')], [B]: [{ ...ruleRow(B, g, '一'), memoryFingerprint: 'fp-new' }, ruleRow(B, g2, '二')], [C]: [ruleRow(C, g, '一')] })
    await sync(w)
    expect(await openCard(w)).toEqual(before)
    expect(await openCard(w, 'mem_g2')).toBeDefined()
  })
})

describe('撤卡', () => {
  async function withCard() {
    const s = await setup()
    rows(s.w, { [s.A]: [ruleRow(s.A, s.g, '一')], [s.B]: [ruleRow(s.B, s.g, '一')], [s.C]: [ruleRow(s.C, s.g, '一')] })
    await sync(s.w)
    expect(await openCard(s.w)).toBeDefined()
    const kept: PendingDecision = ledgerEntry({
      kind: 'global-default', memoryIds: [s.g.id], workspaces: ['global'], firstSeenAt: 1,
      settled: { verdict: 'dismiss', at: 2, kept: { workspaces: ['/other/x', '/other/y'], fingerprint: 'fp-old', keepId: 'k' } },
    })
    await s.w.entry(kept)
    return { ...s, kept }
  }

  it('项目降到一个、降到零（表里整个没了这条）：未决卡删掉，保留记录不动', async () => {
    for (const left of [1, 0]) {
      const { w, A, B, C, g, kept } = await withCard()
      rows(w, { [A]: left === 1 ? [ruleRow(A, g, '一')] : [], [B]: [], [C]: [] })
      await sync(w)
      expect(await cards(w)).toEqual([kept])
    }
  })

  it('全局记忆改过（表里还是旧行）：未决卡删掉', async () => {
    const { w, g, kept } = await withCard()
    await w.put({ ...g, content: '改过了', updatedAt: g.updatedAt + 1 })
    await sync(w)
    expect(await cards(w)).toEqual([kept])
  })
})

describe('叫停', () => {
  it('进入同步前叫停：什么都不做', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await expect(sync(w, {}, () => { throw new ScanStopped() })).rejects.toBeInstanceOf(ScanStopped)
    expect(await cards(w)).toEqual([])
  })

  it('做完第一条全局记忆后叫停：第一条写了，第二条没动', async () => {
    const { w, A, B, g } = await setup()
    const g2 = await w.put({ id: 'mem_g2', content: '用 pnpm' })
    rows(w, { [A]: [ruleRow(A, g, '一'), ruleRow(A, g2, '二')], [B]: [ruleRow(B, g, '一'), ruleRow(B, g2, '二')] })
    let calls = 0
    const stopAfterFirst = () => {
      // 每条全局记忆开头一次、写入前一次：第二条开头叫停
      if (++calls === 3) throw new ScanStopped()
    }
    await expect(sync(w, {}, stopAfterFirst)).rejects.toBeInstanceOf(ScanStopped)
    expect((await cards(w)).map(e => e.memoryIds[0])).toEqual(['mem_g'])
  })
})

describe('账本只完整读一次', () => {
  it('300 条全局记忆、依据都没变：整步只完整读一次账本，条目一次都不写', async () => {
    const { w, A, B } = await setup()
    const byWorkspace: Record<string, RuleExceptionRow[]> = { [A]: [], [B]: [] }
    for (let i = 0; i < 300; i++) {
      const g = await w.put({ id: `mem_g${String(i).padStart(3, '0')}`, content: `第 ${i} 条全局约定` })
      for (const W of [A, B]) byWorkspace[W]!.push(ruleRow(W, g, `规定 ${i}`))
      const fp = scanContentFingerprint(g)
      await w.entry({
        id: `pd_${g.id}`, kind: 'global-default', memoryIds: [g.id], summary: '另有规定', firstSeenAt: 1, workspaces: ['global'],
        fingerprint: globalDefaultFingerprint(fp, [A, B]), memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: g.id })]: fp },
        defaultProjects: [project(A, [{ kind: 'rule', file: 'AGENTS.md', quote: '' }]), project(B, [{ kind: 'rule', file: 'AGENTS.md', quote: '' }])],
      })
    }
    rows(w, byWorkspace)
    let fullReads = 0
    let writes = 0
    const pending = w.e.pending
    const [listChecked, put, del] = [pending.listChecked.bind(pending), pending.put.bind(pending), pending.delete.bind(pending)]
    pending.listChecked = async () => { fullReads++; return listChecked() }
    pending.put = async (key, value) => { writes++; return put(key, value) }
    pending.delete = async (key) => { writes++; return del(key) }
    await sync(w)
    expect({ fullReads, writes }).toEqual({ fullReads: 1, writes: 0 })
  }, 60_000)
})

describe('并发', () => {
  /** 读表停点：第一次读完整张表后停住，等放行。 */
  function pausedTable(w: ExceptionWorld, events: string[], label: string) {
    let release!: () => void
    let reached!: () => void
    const gate = new Promise<void>(r => { release = r })
    const isReached = new Promise<void>(r => { reached = r })
    let isFirst = true
    const resultsDb = {
      readAllExceptions: () => {
        events.push(`${label} 读表`)
        return w.e.db.readAllExceptions()
      },
    }
    // 停点放在读完表之后、整步其余部分之前：段内的锁要等它做完才放
    const store = Object.assign(Object.create(w.e.store) as typeof w.e.store, {
      readRaw: async (...args: Parameters<typeof w.e.store.readRaw>) => {
        if (isFirst) {
          isFirst = false
          reached()
          await gate
        }
        return w.e.store.readRaw(...args)
      },
    })
    return { deps: { resultsDb, store }, release, isReached }
  }
  function recordPuts(w: ExceptionWorld, events: string[]) {
    const real = w.e.pending.put.bind(w.e.pending)
    w.e.pending.put = async (key, value) => {
      events.push(`写 ${value.kind ?? 'conflict'}${value.settled?.kept !== undefined ? ' 保留' : ''}`)
      return real(key, value)
    }
  }
  /** 下一次认领成功、键满足 isKey 时兑现（另一个操作拿到认领、接着去等写锁）。 */
  const nextClaim = (w: ExceptionWorld, isKey: (key: string) => boolean) => new Promise<void>((resolve) => {
    const real = w.e.pending.claim.bind(w.e.pending)
    w.e.pending.claim = async (key) => {
      const release = await real(key)
      if (release !== undefined && isKey(key)) resolve()
      return release
    }
  })
  const keepCard = async (w: ExceptionWorld, g: MemoryRecord) => {
    const card = (await openCard(w))!
    const current = (await w.e.store.get(g.id, { kind: 'global' }))!
    const { editFingerprint } = await import('../../src/governance/snapshots.ts')
    return w.e.decisions.keepGlobalDefault(card.id, { cardFingerprint: card.fingerprint!, base: { updatedAt: current.updatedAt, digest: editFingerprint(current) } },
      async id => w.e.store.get(id, { kind: 'global' }), w.e.clock.now, () => {})
  }

  it('旧同步读到 {A,B} 后停住，另一次同步按 {A,C} 挂卡、用户保留：旧同步只能在段内写完，新保留不丢', async () => {
    const { w, A, B, C, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    const events: string[] = []
    recordPuts(w, events)
    const late = pausedTable(w, events, '旧同步')
    const first = sync(w, late.deps)
    await late.isReached
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [], [C]: [ruleRow(C, g, '一')] })
    const second = sync(w, { resultsDb: { readAllExceptions: () => { events.push('新同步 读表'); return w.e.db.readAllExceptions() } } })
    late.release()
    await first
    await second
    expect((await keepCard(w, g)).kind).toBe('kept')
    // 旧同步的写入在新同步读表之前：同一写入段串行
    expect(events.indexOf('写 global-default')).toBeLessThan(events.indexOf('新同步 读表'))
    await sync(w)
    const all = await cards(w)
    expect(all).toHaveLength(1)
    expect(all[0]!.settled?.kept?.workspaces).toEqual([A, C])
  })

  it('同样的交错换成全局记忆改写：新保留不丢，不写回旧指纹的卡', async () => {
    const { w, A, B, C, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    const events: string[] = []
    const late = pausedTable(w, events, '旧同步')
    const first = sync(w, late.deps)
    await late.isReached
    const rewrite = w.e.store.update(g, r => ({ ...r, content: '改写后的全局记忆', updatedAt: r.updatedAt + 1 }), { kind: 'global' })
    late.release()
    await first
    const g2 = (await rewrite)!
    rows(w, { [A]: [ruleRow(A, g2, '一')], [B]: [], [C]: [ruleRow(C, g2, '一')] })
    await sync(w)
    expect((await keepCard(w, g2)).kind).toBe('kept')
    await sync(w)
    const all = await cards(w)
    expect(all).toHaveLength(1)
    expect(all[0]!.settled?.kept).toMatchObject({ workspaces: [A, C], fingerprint: scanContentFingerprint(g2) })
  })

  it('同步停在段内时全局记忆改写：改写等到这次同步写完才落盘，旧同步写的是改写前的卡，下一次同步换成新指纹', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    const events: string[] = []
    recordPuts(w, events)
    const late = pausedTable(w, events, '旧同步')
    const first = sync(w, late.deps)
    await late.isReached
    const rewrite = w.e.store.update(g, r => ({ ...r, content: '改写后的全局记忆', updatedAt: r.updatedAt + 1 }), { kind: 'global' })
      .then((r) => { events.push('改写落盘'); return r })
    late.release()
    await first
    const g2 = (await rewrite)!
    expect(events.indexOf('写 global-default')).toBeLessThan(events.indexOf('改写落盘'))
    expect((await openCard(w))!.memberScanFingerprints).toEqual({ [copyKey({ scopeKey: 'global', memoryId: g.id })]: scanContentFingerprint(g) })
    // 表里还是旧指纹的行：按全局记忆改过撤卡；新指纹的行挂回来、卡上换成新指纹
    await sync(w)
    expect(await openCard(w)).toBeUndefined()
    rows(w, { [A]: [ruleRow(A, g2, '一')], [B]: [ruleRow(B, g2, '一')] })
    await sync(w)
    expect((await openCard(w))!.memberScanFingerprints).toEqual({ [copyKey({ scopeKey: 'global', memoryId: g.id })]: scanContentFingerprint(g2) })
  })

  it('同步停在段内时用户按旧卡保留：保留先拿到这张卡的认领，同步跳过它不写；保留按用户看到的那版生效，下一次同步按新集合原地转回未决', async () => {
    const { w, A, B, C, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await sync(w)
    const old = (await openCard(w))!
    const current = (await w.e.store.get(g.id, { kind: 'global' }))!
    const events: string[] = []
    recordPuts(w, events)
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [], [C]: [ruleRow(C, g, '一')] })
    const late = pausedTable(w, events, '同步')
    const syncing = sync(w, late.deps)
    await late.isReached
    // 保留先认领这张卡的配对身份，再等写锁：拿到认领之后才放行同步
    const keepClaimed = nextClaim(w, key => key.startsWith('pair_'))
    const keeping = w.e.decisions.keepGlobalDefault(old.id, { cardFingerprint: old.fingerprint!, base: { updatedAt: current.updatedAt, digest: editFingerprint(current) } },
      async id => w.e.store.get(id, { kind: 'global' }), w.e.clock.now, () => {}).then((r) => { events.push(`保留 ${r.kind}`); return r })
    await keepClaimed
    late.release()
    await syncing
    expect(await keeping).toMatchObject({ kind: 'kept' })
    // 同步没有在保留之前或之后改这张卡：只有保留那一次写入
    expect(events).toEqual(['同步 读表', '写 global-default 保留', '保留 kept'])
    expect((await cards(w))[0]!.settled?.kept?.workspaces).toEqual([A, B])
    await sync(w)
    const [reopened] = await cards(w)
    expect(reopened).toMatchObject({ id: old.id, fingerprint: globalDefaultFingerprint(scanContentFingerprint(g), [A, C]) })
    expect(reopened!.settled).toBeUndefined()
  })

  it('同步停在段内时撤销上一次保留：撤销先拿到条目的认领，同步跳过它；撤销生效，下一次同步按新集合刷新这张未决卡', async () => {
    const { w, A, B, C, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await sync(w)
    const kept = await keepCard(w, g)
    if (kept.kind !== 'kept') throw new Error('保留没成')
    const id = (await cards(w))[0]!.id
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [], [C]: [ruleRow(C, g, '一')] })
    const events: string[] = []
    recordPuts(w, events)
    const late = pausedTable(w, events, '同步')
    const syncing = sync(w, late.deps)
    await late.isReached
    const deps = { ...w.confirmDeps(), ignores: { unignoreIfSame: async () => false } }
    // 撤销先认领条目，再等写锁：拿到认领之后才放行同步
    const undoClaimed = nextClaim(w, key => key === id)
    const undoing = executeUndo({ decisionId: id, keepId: kept.keepId }, { workspacePath: undefined }, deps).then((r) => { events.push(`撤销 ${r.kind}`); return r })
    await undoClaimed
    late.release()
    await syncing
    expect(await undoing).toMatchObject({ kind: 'undone' })
    // 同步没写：转回未决只有撤销那一次
    expect(events).toEqual(['同步 读表', '写 global-default', '撤销 undone'])
    expect((await openCard(w))!.fingerprint).toBe(globalDefaultFingerprint(scanContentFingerprint(g), [A, B]))
    await sync(w)
    expect(await openCard(w)).toMatchObject({ id, fingerprint: globalDefaultFingerprint(scanContentFingerprint(g), [A, C]) })
  })

  it('两次同步同时按相同依据进来：只建一条，第二次不写', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    const events: string[] = []
    recordPuts(w, events)
    await Promise.all([sync(w), sync(w)])
    expect(await cards(w)).toHaveLength(1)
    expect(events).toEqual(['写 global-default'])
  })

  it('同步撞上这张卡正被处理（认领不到）：跳过，不报错，别的照常', async () => {
    const { w, A, B, g } = await setup()
    const g2 = await w.put({ id: 'mem_g2', content: '用 pnpm' })
    rows(w, { [A]: [ruleRow(A, g, '一'), ruleRow(A, g2, '二')], [B]: [ruleRow(B, g, '一'), ruleRow(B, g2, '二')] })
    await w.e.decisions.withPairClaim({ kind: 'global-default', memoryIds: [g.id] }, () => sync(w))
    expect((await cards(w)).map(e => e.memoryIds[0])).toEqual(['mem_g2'])
  })

  it('保留之后再同步、集合没变：保留记录不动，不再出卡', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await sync(w)
    const kept = await keepCard(w, g)
    expect(kept.kind).toBe('kept')
    const card = (await cards(w))[0]!
    await sync(w)
    expect(await cards(w)).toEqual([card])
  })
})

describe('体检收尾', () => {
  async function scanned() {
    const s = await setup()
    const { w, A, B, g } = s
    for (const W of [A, B]) {
      w.layers[W] = [w.file(W, '注释一律用英文')]
      await ruleSource(w, W, g, '注释一律用英文')
    }
    return s
  }

  it('全库体检：项目例外表同步之后挂卡，原话取自账本来源', async () => {
    const { w, A, B } = await scanned()
    await w.scan('checkup')
    expect(await projectsOf(w)).toEqual([A, B].map(W => project(W, [{ kind: 'rule', file: 'AGENTS.md', quote: '注释一律用英文' }])))
  })

  it('只查全局的体检也同步', async () => {
    const { w, A, B, g } = await scanned()
    rows(w, { [A]: [ruleRow(A, g, '注释一律用英文')], [B]: [ruleRow(B, g, '注释一律用英文')] })
    await w.scan({ kind: 'global' })
    expect(await openCard(w)).toBeDefined()
  })

  it('一个项目的指令文件这次读不了：它的行被同步删掉、卡撤掉；下一次读全再挂出', async () => {
    const { w, A, B } = await scanned()
    await w.scan('checkup')
    expect(await openCard(w)).toBeDefined()
    const files = w.layers[B]!
    w.layers[B] = 'unavailable'
    await w.scan('checkup')
    expect(await openCard(w)).toBeUndefined()
    w.layers[B] = files
    await w.scan('checkup')
    expect((await projectsOf(w))!.map(p => p.workspace)).toEqual([A, B])
  })

  it('同步抛错：记日志，体检照常收尾', async () => {
    const { w } = await scanned()
    const real = w.e.pending.put.bind(w.e.pending)
    w.e.pending.put = async (key, value) => {
      if (value.kind === 'global-default') throw new Error('写不进')
      return real(key, value)
    }
    await w.scan('checkup')
    expect(await openCard(w)).toBeUndefined()
    expect(w.e.logs.some(l => l.includes('写不进'))).toBe(true)
  })

  it('单个项目的体检收尾也同步：另一个项目的表行还在，卡照常挂出', async () => {
    const { w, A, B, g } = await scanned()
    rows(w, { [B]: [ruleRow(B, g, '注释一律用英文')] })
    expect(await openCard(w)).toBeUndefined()
    await w.scan({ kind: 'workspace', workspacePath: A })
    expect((await projectsOf(w))!.map(p => p.workspace)).toEqual([A, B])
  })

  it('删掉全局记忆再从最近删除恢复：删除清掉卡条目，表行仍有效时下一次体检（只查全局）重新挂卡', async () => {
    const { w, A, B, g } = await scanned()
    await w.scan('checkup')
    expect(await openCard(w)).toBeDefined()
    const deps = { ...w.confirmDeps(), ignores: { unignoreIfSame: async () => false } }
    const forgot = await executeForget({ ids: [g.id], reason: '不要了' }, { workspacePath: undefined }, deps, { target: { kind: 'global' } })
    expect(forgot.forgotten).toEqual([g.id])
    expect(await cards(w)).toEqual([])
    expect((await restoreDeleted({ memoryId: g.id, scope: { kind: 'global' } }, { workspacePath: undefined }, deps)).kind).toBe('restored')
    await w.scan({ kind: 'global' })
    expect((await projectsOf(w))!.map(p => p.workspace)).toEqual([A, B])
  })
})

describe('改写全局记忆之后的下一次体检', () => {
  it('只剩旧指纹的行：撤掉未决卡；新指纹的有效集合到两个：挂出，卡上的全局记忆指纹随之更新', async () => {
    const { w, A, B, C, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await sync(w)
    const g2 = (await w.e.store.update(g, r => ({ ...r, content: '改写了', updatedAt: r.updatedAt + 1 }), { kind: 'global' }))!
    await sync(w)
    expect(await openCard(w)).toBeUndefined()
    rows(w, { [A]: [ruleRow(A, g2, '一')], [B]: [], [C]: [ruleRow(C, g2, '一')] })
    await sync(w)
    expect((await openCard(w))!.memberScanFingerprints).toEqual({ [copyKey({ scopeKey: 'global', memoryId: g.id })]: scanContentFingerprint(g2) })
  })

  it('新指纹的有效集合不足两个：撤掉未决卡；改写撤回、指纹恢复：卡重新出现', async () => {
    const { w, A, B, g } = await setup()
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await sync(w)
    const g2 = (await w.e.store.update(g, r => ({ ...r, content: '改写了', updatedAt: r.updatedAt + 1 }), { kind: 'global' }))!
    rows(w, { [A]: [ruleRow(A, g2, '一')], [B]: [] })
    await sync(w)
    expect(await openCard(w)).toBeUndefined()
    await w.e.store.update(g2, r => ({ ...r, content: g.content, updatedAt: r.updatedAt + 1 }), { kind: 'global' })
    rows(w, { [A]: [ruleRow(A, g, '一')], [B]: [ruleRow(B, g, '一')] })
    await sync(w)
    expect(await openCard(w)).toBeDefined()
  })
})
