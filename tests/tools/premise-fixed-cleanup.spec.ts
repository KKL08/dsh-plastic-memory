import { chmod, mkdir, rename, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { premiseDigest } from '../../src/links.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { ScanStopped, type ScanInput } from '../../src/tools/scan.ts'
import { checkupStep } from '../../src/tools/dreams-checkup.ts'
import type { DreamsStepContext } from '../../src/tools/dreams-run.ts'
import { checkupDuty } from '../../src/governance/dreams-gate.ts'
import { runCheckup, type CheckupRunDeps } from '../../src/gui/checkup-run.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { premiseState, type CopyEvidence } from '../../src/governance/premise-check.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { readCopyEvidenceForDeletion } from '../../src/tools/workspace-gate.ts'
import type { Scope } from '../../src/scope.ts'
import { checkupEnv, stubModel, type CheckupEnv } from '../helpers/checkup-env.ts'
import { depthLock } from '../helpers/depth-lock.ts'
import { record } from '../helpers/record.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 前提修好之后，体检收尾收掉已挂的「依据已变」（测试切入点：体检核心 runScan，记忆是临时目录里真的文件）。
// 一条决定 mem_d 依据 mem_p；mem_p 之后改过，规则层挂出一条依据已变，再按不同方式把前提修好、重新体检。

const envs: CheckupEnv[] = []
afterEach(async () => { for (const e of envs.splice(0)) await e.close() })
async function env(): Promise<CheckupEnv> {
  const e = await checkupEnv()
  envs.push(e)
  return e
}

const premiseOf = (partial: Partial<MemoryRecord> = {}) => record({ id: 'mem_p', name: '容量', content: '容量 10', ...partial })
const decisionOf = (premise: MemoryRecord, partial: Partial<MemoryRecord> = {}) =>
  record({ id: 'mem_d', name: '暂停扩容', type: 'decision', content: '容量够用，暂停扩容', premises: [{ id: premise.id, digest: premiseDigest(premise) }], ...partial })

/** 依据已变的未决条目。 */
const premiseOpen = async (e: CheckupEnv) => (await e.decisions.list()).filter(d => d.kind === 'premise-changed')

/** 改一条记忆（用户在记忆页改了正文），按它所在的作用域写回。 */
async function edit(e: CheckupEnv, id: string, change: Partial<MemoryRecord>, partial: Partial<MemoryRecord> = {}): Promise<void> {
  const r = (await e.store.get(id, partial.scope === 'workspace' ? { kind: 'workspace', workspacePath: partial.workspacePath! } : { kind: 'global' }))!
  await e.store.put({ ...r, ...change })
}

/** 播种并挂出一条依据已变：前提和决定同在 partial 指的作用域（缺省全局）。返回那条条目。 */
async function seedChanged(e: CheckupEnv, partial: Partial<MemoryRecord> = {}, scan: Partial<ScanInput> = {}) {
  const premise = premiseOf(partial)
  await e.store.put(premise)
  await e.store.put(decisionOf(premise, partial))
  await edit(e, 'mem_p', { content: '容量 100' }, partial)
  await e.scan({ llm: null, layers: 'rule', ...scan })
  const open = await premiseOpen(e)
  // 前提：依据已变确实挂出来了
  expect(open).toHaveLength(1)
  e.clock.now += 1000
  return open[0]!
}

/** 三种修好方式。 */
const FIXES: Array<[string, (e: CheckupEnv) => Promise<void>]> = [
  ['决定按前提现在的内容重记摘要', async (e) => {
    const premise = (await e.store.get('mem_p'))!
    await edit(e, 'mem_d', { premises: [{ id: 'mem_p', digest: premiseDigest(premise) }] })
  }],
  ['前提内容改回原样', async (e) => { await edit(e, 'mem_p', { content: '容量 10' }) }],
  ['决定去掉这条前提', async (e) => { await edit(e, 'mem_d', { premises: [] }) }],
]

describe('三种修好方式，规则层或全部检查都收掉', () => {
  for (const [name, fix] of FIXES) {
    for (const layers of ['rule', 'full'] as const) {
      it(`${name}，layers=${layers}：已挂的依据已变收掉`, async () => {
        const e = await env()
        await seedChanged(e)
        await fix(e)
        await e.scan({ llm: null, layers })
        expect(await premiseOpen(e)).toEqual([])
      })
    }
  }

  it('只跑内容检查（layers=semantic）：前提修好了也不收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[0]![1](e)
    await e.scan({ llm: null, layers: 'semantic' })
    expect(await premiseOpen(e)).toEqual([entry])
  })
})

const P = '/work/app'
const Q = '/work/other'
const inP = { scope: 'workspace' as const, workspacePath: P }
const scopeP = { kind: 'scope' as const, scope: { kind: 'workspace' as const, workspacePath: P } }

/** 记忆文件所在的路径（按作用域现读）。 */
async function fileOf(e: CheckupEnv, id: string, scope: Scope = { kind: 'global' }): Promise<string> {
  return (await e.store.readRaw(scope, { includeArchive: true })).records.find(l => l.record.id === id)!.filePath
}

/** 把一个目录改成只有执行权限（列不出里面的文件）跑 fn，跑完改回来。 */
async function withUnreadableDir(dir: string, fn: () => Promise<void>): Promise<void> {
  await chmod(dir, 0o111)
  try {
    await fn()
  } finally {
    await chmod(dir, 0o700)
  }
}

describe('前提在原作用域确实不在了、或已不在用', () => {
  it('前提被彻底删除（目录读得全、没有读不出的文件）：收掉', async () => {
    const e = await env()
    await seedChanged(e)
    expect(await e.store.hardDelete({ id: 'mem_p' })).toBe(true)
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([])
  })

  it('前提被手改成 deleted（文件还在原处）：收掉', async () => {
    const e = await env()
    await seedChanged(e)
    const premise = (await e.store.get('mem_p'))!
    await writeFile(await fileOf(e, 'mem_p'), encodeRecord({ ...premise, status: 'deleted' }, {}), 'utf8')
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([])
  })
})

describe('拿不准的都不收', () => {
  it.skipIf(!canDenyAccess)('前提所在的目录读不了：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e, inP, { target: scopeP })
    expect(await e.store.hardDelete({ id: 'mem_p', workspacePath: P })).toBe(true)
    await withUnreadableDir(join(e.memoryRoot, workspaceDirName(P)), async () => {
      await e.scan({ llm: null, layers: 'rule', target: scopeP })
    })
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it('前提所在的作用域有读不出的文件：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    expect(await e.store.hardDelete({ id: 'mem_p' })).toBe(true)
    await writeFile(join(e.memoryRoot, GLOBAL_DIR, 'broken.md'), '没有 frontmatter\n')
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it('读不出的文件在锁内现读时才出现：不收', async () => {
    const e = await env()
    const lock = depthLock()
    e.decisions = new PendingDecisionsStore(e.pending, lock)
    e.deps.decisions = e.decisions
    const entry = await seedChanged(e)
    expect(await e.store.hardDelete({ id: 'mem_p' })).toBe(true)
    const readRaw = e.store.readRaw.bind(e.store)
    let isBroken = false
    e.store.readRaw = async (scope, opts) => {
      if (lock.depth > 0 && !isBroken) {
        isBroken = true
        await writeFile(join(e.memoryRoot, GLOBAL_DIR, 'broken.md'), '没有 frontmatter\n')
      }
      return readRaw(scope, opts)
    }
    await e.scan({ llm: null, layers: 'rule' })
    // 前提：确实是在锁内现读时才坏的
    expect(isBroken).toBe(true)
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it('前提在用、摘要对得上，但决定够不着它（全局决定、项目里的前提）：不收', async () => {
    const e = await env()
    const premise = premiseOf(inP)
    await e.store.put(premise)
    await e.store.put(decisionOf(premise))
    const entry: PendingDecision = { id: 'pd_reach', kind: 'premise-changed', memoryIds: ['mem_d', 'mem_p'], workspaces: ['global', P], summary: '依据改过了', firstSeenAt: e.clock.now }
    await e.pending.put(entry.id, entry)
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it('决定那条的文件坏了：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[1]![1](e)
    await writeFile(await fileOf(e, 'mem_d'), '没有 frontmatter\n')
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it.skipIf(!canDenyAccess)('项目这一轮里全局没读全（决定和前提都在项目里、已修好）：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e, inP, { target: scopeP })
    await edit(e, 'mem_p', { content: '容量 10' }, inP)
    await e.store.put(record({ id: 'mem_g', name: '全局的一条' }))
    await withUnreadableDir(join(e.memoryRoot, GLOBAL_DIR), async () => {
      await e.scan({ llm: null, layers: 'rule', target: scopeP })
    })
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it('项目这一轮里全局有一个断掉的记忆文件链接（决定和前提都在项目里、已修好）：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e, inP, { target: scopeP })
    await edit(e, 'mem_p', { content: '容量 10' }, inP)
    await mkdir(join(e.memoryRoot, GLOBAL_DIR), { recursive: true })
    await symlink(join(e.root, 'offline-global.md'), join(e.memoryRoot, GLOBAL_DIR, 'linked.md'))
    await e.scan({ llm: null, layers: 'rule', target: scopeP })
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it.each([
    ['缺 workspaces', undefined],
    ['前提的标签是「(未知)」', ['global', '(未知)']],
    ['前提的标签是「(未知项目)」', ['global', '(未知项目)']],
    ['workspaces 只有一项', ['global']],
  ])('%s（决定已去掉这条前提）：不收', async (_name, workspaces) => {
    const e = await env()
    await e.store.put(premiseOf())
    await e.store.put(decisionOf(premiseOf(), { premises: [] }))
    const entry: PendingDecision = { id: 'pd_labels', kind: 'premise-changed', memoryIds: ['mem_d', 'mem_p'], ...(workspaces !== undefined ? { workspaces } : {}), summary: '依据改过了', firstSeenAt: e.clock.now }
    await e.pending.put(entry.id, entry)
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it('沿关联发的条目（via=related）：前提修好了也不收', async () => {
    const e = await env()
    await e.store.put(premiseOf())
    await e.store.put(decisionOf(premiseOf(), { premises: [] }))
    const entry: PendingDecision = { id: 'pd_via', kind: 'premise-changed', via: 'related', memoryIds: ['mem_d', 'mem_p'], workspaces: ['global', 'global'], summary: '关联的改过了', firstSeenAt: e.clock.now }
    await e.pending.put(entry.id, entry)
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it('已结清的条目：前提修好了也不动', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    expect(await e.decisions.settle(entry.id, 'dismiss', e.clock.now)).toBe(true)
    const settled = await e.pending.get(entry.id)
    await FIXES[0]![1](e)
    await e.scan({ llm: null, layers: 'rule' })
    expect(await e.pending.get(entry.id)).toEqual(settled)
  })
})

describe('holds 的四项各缺一项都不判 holds', () => {
  const premise = premiseOf({ content: '容量 100' })
  const recorded = premiseOf()
  const decision = decisionOf(recorded)
  const found = (r: MemoryRecord): CopyEvidence => ({ kind: 'found', record: r })

  it('四项都满足：holds', () => {
    expect(premiseState(found(decision), found(premise), 'mem_p').state).toBe('holds')
  })
  it('前提软删：不是 holds（已不在用，算修好）', () => {
    expect(premiseState(found(decision), found({ ...premise, status: 'deleted' }), 'mem_p').state).toBe('fixed')
  })
  it('前提够不着决定：不是 holds（拿不准）', () => {
    expect(premiseState(found(decision), found({ ...premise, ...inP }), 'mem_p').state).toBe('unknown')
  })
  it('决定里没有这个前提 id：不是 holds（已修好）', () => {
    expect(premiseState(found({ ...decision, premises: [{ id: 'mem_other', digest: 'x' }] }), found(premise), 'mem_p').state).toBe('fixed')
  })
  it('摘要一致：不是 holds（已修好）', () => {
    expect(premiseState(found(decision), found(recorded), 'mem_p').state).toBe('fixed')
  })
  it('决定读不全、不在用，或前提读不全：unknown', () => {
    expect(premiseState({ kind: 'unknown' }, found(premise), 'mem_p').state).toBe('unknown')
    expect(premiseState({ kind: 'absent' }, found(premise), 'mem_p').state).toBe('unknown')
    expect(premiseState(found({ ...decision, status: 'deleted' }), found(premise), 'mem_p').state).toBe('unknown')
    expect(premiseState(found(decision), { kind: 'unknown' }, 'mem_p').state).toBe('unknown')
  })
})

describe('同 id 的决定在两个项目里各有一份，只按条目记下的那份判', () => {
  const inQ = { scope: 'workspace' as const, workspacePath: Q }
  const scopeQ = { kind: 'scope' as const, scope: { kind: 'workspace' as const, workspacePath: Q } }

  /** 全局前提改过；决定在 P、Q 各一份，都按旧摘要记着。先扫 first 那个项目挂出它的条目。 */
  async function seedCopies(e: CheckupEnv, first: typeof scopeP) {
    const premise = premiseOf()
    await e.store.put(premise)
    await e.store.put(decisionOf(premise, inP))
    await e.store.put(decisionOf(premise, inQ), { kind: 'workspace', workspacePath: Q })
    // 前提：两份副本各在自己的项目里
    expect(await e.store.copiesOf('mem_d')).toEqual([{ kind: 'workspace', workspacePath: P }, { kind: 'workspace', workspacePath: Q }])
    await edit(e, 'mem_p', { content: '容量 100' })
    await e.scan({ llm: null, layers: 'rule', target: first })
    const [entry] = await premiseOpen(e)
    e.clock.now += 1000
    return entry!
  }
  const fixIn = async (e: CheckupEnv, at: typeof inP) => {
    const premise = (await e.store.get('mem_p'))!
    await edit(e, 'mem_d', { premises: [{ id: 'mem_p', digest: premiseDigest(premise) }] }, at)
  }

  it('P 的那份修好、Q 的没修：P 这一轮收掉记在 P 的条目，之后 Q 这一轮按 Q 的那份重新挂出', async () => {
    const e = await env()
    const entry = await seedCopies(e, scopeP)
    expect(entry.workspaces).toEqual([P, 'global'])
    await fixIn(e, inP)
    await e.scan({ llm: null, layers: 'rule', target: scopeP })
    expect(await premiseOpen(e)).toEqual([])
    await e.scan({ llm: null, layers: 'rule', target: scopeQ })
    expect((await premiseOpen(e)).map(d => d.workspaces)).toEqual([[Q, 'global']])
  })

  it('条目记在 P、P 的那份没修，Q 的那份修好了：Q 这一轮不动它，P 这一轮也不收', async () => {
    const e = await env()
    const entry = await seedCopies(e, scopeP)
    await fixIn(e, inQ)
    await e.scan({ llm: null, layers: 'rule', target: scopeQ })
    expect(await premiseOpen(e)).toEqual([entry])
    await e.scan({ llm: null, layers: 'rule', target: scopeP })
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it('条目记在 Q、P 的那份修好了：P 这一轮不收 Q 的条目', async () => {
    const e = await env()
    const entry = await seedCopies(e, scopeQ)
    expect(entry.workspaces).toEqual([Q, 'global'])
    await fixIn(e, inP)
    await e.scan({ llm: null, layers: 'rule', target: scopeP })
    expect(await premiseOpen(e)).toEqual([entry])
  })
})

/** 拦下收账对某条条目的第一次认领（列完候选、认领之前），先跑 interfere。只拦一次，interfere 里的认领不拦。 */
function beforeFirstClaim(e: CheckupEnv, entryId: string, interfere: () => Promise<void>): { hits: () => number } {
  const withPairClaim = e.decisions.withPairClaim.bind(e.decisions)
  let hits = 0
  e.decisions.withPairClaim = async (entry, fn) => {
    if ('id' in entry && entry.id === entryId && hits === 0) {
      hits++
      await interfere()
    }
    return withPairClaim(entry, fn)
  }
  return { hits: () => hits }
}

/** 三对全局的（决定，前提）都已修好，账本里各挂着一条依据已变，按 firstSeenAt 1、2、3 排。 */
async function seedThreeFixed(e: CheckupEnv): Promise<PendingDecision[]> {
  const entries: PendingDecision[] = []
  for (const n of [1, 2, 3]) {
    const premise = record({ id: `mem_p${n}`, name: `前提 ${n}`, content: `前提 ${n}` })
    await e.store.put(premise)
    await e.store.put(record({ id: `mem_d${n}`, name: `决定 ${n}`, type: 'decision', premises: [{ id: premise.id, digest: premiseDigest(premise) }] }))
    const entry: PendingDecision = { id: `pd_${n}`, kind: 'premise-changed', memoryIds: [`mem_d${n}`, `mem_p${n}`], workspaces: ['global', 'global'], summary: '依据改过了', firstSeenAt: n }
    await e.pending.put(entry.id, entry)
    entries.push(entry)
  }
  return entries
}

describe('并发停点', () => {
  it('列完候选、认领之前前提又被改坏：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[0]![1](e)
    const hook = beforeFirstClaim(e, entry.id, () => edit(e, 'mem_p', { content: '容量 1000' }))
    await e.scan({ llm: null, layers: 'rule' })
    expect(hook.hits()).toBe(1)
    expect(await premiseOpen(e)).toEqual([entry])
  })

  it('锁内复核之后、删除之前叫停：这条和后面的都不删，前面已删的不回滚', async () => {
    const e = await env()
    const lock = depthLock()
    e.decisions = new PendingDecisionsStore(e.pending, lock)
    e.deps.decisions = e.decisions
    const [, second, third] = await seedThreeFixed(e)
    // 锁内每条读四次（决定、前提两份证据各读两遍）：第二条的第四次读完、复核做完之后叫停，停在删除之前
    let isStopping = false
    let lockedReads = 0
    const readRaw = e.store.readRaw.bind(e.store)
    e.store.readRaw = async (scope, opts) => {
      const r = await readRaw(scope, opts)
      if (lock.depth > 0 && ++lockedReads === 8) isStopping = true
      return r
    }
    await expect(e.scan({ llm: null, layers: 'rule', shouldStop: () => isStopping })).rejects.toBeInstanceOf(ScanStopped)
    expect(await e.decisions.list()).toEqual([second, third])
  })

  it('列完候选之后另一次扫描又报了这一对（之后又修好）：条目变了，不删', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[0]![1](e)
    beforeFirstClaim(e, entry.id, async () => {
      await edit(e, 'mem_p', { content: '容量 1000' })
      e.clock.now += 1000
      await e.scan({ llm: null, layers: 'rule' })
      await FIXES[0]![1](e)
    })
    await e.scan({ llm: null, layers: 'rule' })
    const [after] = await premiseOpen(e)
    // 另一次扫描按改坏后的前提更新了条目：沿用原条目，指纹换成新的
    expect(after?.id).toBe(entry.id)
    expect(after?.fingerprint).not.toBe(entry.fingerprint)
  })

  it('条目正被别处认领：这次跳过，放掉之后下一次体检收掉', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[0]![1](e)
    const release = (await e.decisions.hold(entry.id))!
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([entry])
    await release()
    e.clock.now += 1000
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([])
  })
})

describe('收掉之后前提再改坏', () => {
  it('下一轮重新挂出一条新条目', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[1]![1](e)
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([])
    await edit(e, 'mem_p', { content: '容量 1000' })
    e.clock.now += 1000
    await e.scan({ llm: null, layers: 'rule' })
    const open = await premiseOpen(e)
    expect(open.map(d => d.memoryIds)).toEqual([['mem_d', 'mem_p']])
    expect(open[0]!.id).not.toBe(entry.id)
  })
})

describe('梦境体检步骤、开了梦境的范围里的手动体检', () => {
  it('记忆梦境里的体检步骤会收', async () => {
    const e = await env()
    await seedChanged(e)
    await FIXES[0]![1](e)
    const { checkups: _checkups, ...scan } = e.deps
    const skipped: unknown[] = []
    const ctx = {
      scope: { kind: 'global' }, runId: 'run_1', llm: async () => stubModel(), shouldStop: () => false,
      addUsage: async () => {}, skip: (s: unknown) => { skipped.push(s) },
    } as unknown as DreamsStepContext
    // 梦境开关全关：这里只看依据已变的收账
    const dreams = { read: async () => ({ isComplete: true, settings: new Map<string, boolean>(), records: new Map(), usageRuns: [] }) }
    await checkupStep({ scan: { ...scan, dreams } }).run(ctx)
    expect(skipped).toEqual([])
    expect(await premiseOpen(e)).toEqual([])
  })

  it('开了梦境的全局，界面手动体检也会收', async () => {
    const e = await env()
    await seedChanged(e)
    await FIXES[0]![1](e)
    const dreams = { read: async () => ({ isComplete: true, settings: new Map([['global', true]]), records: new Map(), usageRuns: [] }) }
    // 前提：这个范围确实开着梦境
    expect(checkupDuty(await dreams.read(), { kind: 'global' })).toBe('dreams')
    const outcome = await runCheckup({ target: { kind: 'global' }, by: 'manual', llm: stubModel() }, {
      scan: { ...e.deps, dreams }, checkups: e.checkups, now: () => e.clock.now,
      views: { collectViews: async () => { throw new Error('测试不收集界面视图') }, rewriteAll: async () => {} } as unknown as CheckupRunDeps['views'],
      interval: () => () => {}, log: e.deps.log!,
    })
    expect(outcome.kind).toBe('done')
    expect(await premiseOpen(e)).toEqual([])
  })
})

describe('随机交错', () => {
  // 两对（决定，前提）：1 是全局决定依据全局前提，2 是项目 P 里的决定依据全局前提。测试自己记一份模型（前提现在的内容、在不在用、
  // 决定记下的是哪个内容的摘要），判定以模型为准，不复用被测代码。用户的改动插在体检读记忆、认领条目的时刻（写锁外：
  // 真实的写入要拿同一把写锁，插不进锁段中间）。
  type Pair = 1 | 2
  type Act = 'break' | 'restore' | 'rerecord' | 'drop' | 'readd' | 'delete' | 'revive'
  interface Round { target: 'global' | 'project'; layers: 'rule' | 'full' | 'semantic'; acts: Array<{ pair: Pair; act: Act; at: number }> }
  const roundArb: fc.Arbitrary<Round> = fc.record({
    target: fc.constantFrom('global' as const, 'project' as const),
    layers: fc.constantFrom('rule' as const, 'full' as const, 'semantic' as const),
    acts: fc.array(fc.record({
      pair: fc.constantFrom(1 as const, 2 as const),
      act: fc.constantFrom<Act>('break', 'restore', 'rerecord', 'drop', 'readd', 'delete', 'revive'),
      at: fc.integer({ min: 0, max: 12 }),
    }), { maxLength: 3 }),
  })

  it('种子 20261115、60 轮：删掉的条目在删除那一刻是已修好的；一轮里一直没修好的条目这一轮之后还在；最后静止时账本和模型一致', async () => {
    const totals = { deleted: 0, interleaved: 0 }
    await fc.assert(fc.asyncProperty(fc.array(roundArb, { minLength: 1, maxLength: 4 }), async (rounds) => {
      const e = await checkupEnv()
      try {
        const lock = depthLock()
        e.decisions = new PendingDecisionsStore(e.pending, lock)
        e.deps.decisions = e.decisions
        const model = new Map<Pair, { content: string; isActive: boolean; recorded: string | undefined }>()
        const decisionScope = (n: Pair): Partial<MemoryRecord> => (n === 1 ? {} : inP)
        for (const n of [1, 2] as const) {
          await e.store.put(record({ id: `mem_p${n}`, name: `前提 ${n}`, content: 'v0' }))
          model.set(n, { content: 'v0', isActive: true, recorded: 'v0' })
          const premise = (await e.store.get(`mem_p${n}`))!
          await e.store.put(record({ id: `mem_d${n}`, name: `决定 ${n}`, type: 'decision', premises: [{ id: premise.id, digest: premiseDigest(premise) }], ...decisionScope(n) }))
        }
        const isFixed = (n: Pair) => {
          const m = model.get(n)!
          return m.recorded === undefined || !m.isActive || m.recorded === m.content
        }
        const pairOf = (entry: PendingDecision): Pair | undefined =>
          entry.via === undefined && entry.kind === 'premise-changed' ? (entry.memoryIds[0] === 'mem_d1' ? 1 : entry.memoryIds[0] === 'mem_d2' ? 2 : undefined) : undefined

        // 删除那一刻核对模型：只有已修好的依据已变才会被删。删除出错会被体检收尾吞掉只记日志，所以记下来、每轮之后断言
        const violations: string[] = []
        const del = e.pending.delete.bind(e.pending)
        e.pending.delete = async (key) => {
          const entry = await e.pending.get(key)
          const n = entry === undefined ? undefined : pairOf(entry)
          if (n !== undefined) {
            totals.deleted++
            if (!isFixed(n)) violations.push(`删除 ${key} 时第 ${n} 对还没修好`)
          }
          return del(key)
        }

        let version = 0
        let isActing = false
        const fixedSeen = new Set<Pair>()
        const apply = async (pair: Pair, act: Act) => {
          isActing = true
          try {
            const m = model.get(pair)!
            const premise = (await e.store.get(`mem_p${pair}`))!
            const decision = (await e.store.get(`mem_d${pair}`, pair === 1 ? { kind: 'global' } : { kind: 'workspace', workspacePath: P }))!
            if (act === 'break' || act === 'restore') {
              m.content = act === 'break' ? `v${++version}` : 'v0'
              await e.store.put({ ...premise, content: m.content })
            } else if (act === 'rerecord') {
              m.recorded = m.content
              await e.store.put({ ...decision, premises: [{ id: premise.id, digest: premiseDigest({ ...premise, content: m.content }) }] })
            } else if (act === 'drop') {
              m.recorded = undefined
              await e.store.put({ ...decision, premises: [] })
            } else if (act === 'readd') {
              m.recorded = 'v0'
              await e.store.put({ ...decision, premises: [{ id: premise.id, digest: premiseDigest({ ...premise, content: 'v0' }) }] })
            } else if (act === 'delete' && m.isActive) {
              m.isActive = false
              expect(await e.store.softDelete({ id: premise.id }, { now: e.clock.now })).toBe(true)
            } else if (act === 'revive' && !m.isActive) {
              m.isActive = true
              await e.store.put({ ...premise, status: 'active' })
            }
            if (isFixed(pair)) fixedSeen.add(pair)
          } finally {
            isActing = false
          }
        }

        // 插入点：体检在写锁外读记忆、认领条目的每一次调用之前
        let pending: Round['acts'] = []
        let calls = 0
        const point = async () => {
          if (isActing || lock.depth > 0) return
          const now = calls++
          for (const a of pending.filter(x => x.at === now)) {
            totals.interleaved++
            await apply(a.pair, a.act)
          }
        }
        const get = e.store.get.bind(e.store)
        e.store.get = async (...args) => { await point(); return get(...args) }
        const readRaw = e.store.readRaw.bind(e.store)
        e.store.readRaw = async (...args) => { await point(); return readRaw(...args) }
        const claim = e.pending.claim.bind(e.pending)
        e.pending.claim = async (key) => { await point(); return claim(key) }

        const scanOf = (target: Round['target'], layers: Round['layers']) =>
          e.scan({ llm: null, layers, ...(target === 'project' ? { target: scopeP } : {}) })
        for (const round of rounds) {
          const before = (await e.decisions.list()).filter(d => pairOf(d) !== undefined)
          fixedSeen.clear()
          for (const n of [1, 2] as const) if (isFixed(n)) fixedSeen.add(n)
          pending = round.acts
          calls = 0
          await scanOf(round.target, round.layers)
          // 这一轮没轮到的改动放到体检之后
          for (const a of pending.filter(x => x.at >= calls)) await apply(a.pair, a.act)
          pending = []
          expect(violations).toEqual([])
          const after = new Set((await e.decisions.list()).map(d => d.id))
          for (const entry of before) {
            if (!fixedSeen.has(pairOf(entry)!)) expect(after.has(entry.id), `第 ${pairOf(entry)} 对一直没修好，条目 ${entry.id} 却没了`).toBe(true)
          }
          e.clock.now += 1000
        }
        // 静止之后各扫一遍：挂着的正好是模型里没修好的那几对
        await scanOf('global', 'rule')
        await scanOf('project', 'rule')
        expect(violations).toEqual([])
        const open = (await e.decisions.list()).map(pairOf).filter(n => n !== undefined).sort()
        expect(open).toEqual(([1, 2] as const).filter(n => !isFixed(n)))
      } finally {
        await e.close()
      }
    }), { seed: 20261115, numRuns: 60 })
    // 前提：这组种子里确实有收掉的条目，也确实有插在体检中间的改动
    expect(totals.deleted).toBeGreaterThan(0)
    expect(totals.interleaved).toBeGreaterThan(0)
  }, 60_000)
})

describe('拿不准优先于已修好', () => {
  it('项目里的决定已去掉这条前提，但列完候选、认领之前全局里的前提文件坏了：不收', async () => {
    const e = await env()
    const premise = premiseOf()
    await e.store.put(premise)
    await e.store.put(decisionOf(premise, inP))
    await edit(e, 'mem_p', { content: '容量 100' })
    await e.scan({ llm: null, layers: 'rule', target: scopeP })
    const [entry] = await premiseOpen(e)
    expect(entry?.workspaces).toEqual([P, 'global'])
    await edit(e, 'mem_d', { premises: [] }, inP)
    const file = await fileOf(e, 'mem_p')
    const hook = beforeFirstClaim(e, entry!.id, () => writeFile(file, '没有 frontmatter\n'))
    await e.scan({ llm: null, layers: 'rule', target: scopeP })
    expect(hook.hits()).toBe(1)
    expect(await e.pending.get(entry!.id)).toEqual(entry)
  })

  it('决定已去掉这条前提、前提在用但够不着：判定是拿不准，不是已修好', () => {
    const decision = decisionOf(premiseOf(), { premises: [] })
    expect(premiseState({ kind: 'found', record: decision }, { kind: 'found', record: premiseOf({ scope: 'workspace', workspacePath: Q }) }, 'mem_p').state).toBe('unknown')
  })
})

describe('证据必须来自一次读全的读取', () => {
  it('前提文件是指向不存在目标的符号链接（列出了、没读成）：不收，目标回来后依据仍对不上', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    const file = await fileOf(e, 'mem_p')
    const target = join(e.root, 'elsewhere-premise.md')
    await rename(file, target)
    await symlink(target, file)
    // 前提：链接通着时照常读得到前提
    expect((await e.store.get('mem_p'))?.content).toBe('容量 100')
    await rename(target, `${target}.offline`)
    await e.scan({ llm: null, layers: 'rule' })
    expect(await e.pending.get(entry.id)).toEqual(entry)
  })

  it('归档里有一份已删的旧副本、在用的那份在认领前变得读不出：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[1]![1](e)
    const file = await fileOf(e, 'mem_p')
    const premise = (await e.store.get('mem_p'))!
    beforeFirstClaim(e, entry.id, async () => {
      await mkdir(join(e.memoryRoot, GLOBAL_DIR, '.archive'), { recursive: true })
      await writeFile(join(e.memoryRoot, GLOBAL_DIR, '.archive', 'old-premise.md'), encodeRecord({ ...premise, status: 'deleted', deletedAt: e.clock.now }, {}))
      await writeFile(file, '---\nid: mem_p\n[写到一半')
    })
    await e.scan({ llm: null, layers: 'rule' })
    expect(await e.pending.get(entry.id)).toEqual(entry)
  })

  it('项目目录缺了标记：前提的证据是拿不准，不是不在', async () => {
    const e = await env()
    await e.store.put(premiseOf(inP))
    await unlink(join(e.memoryRoot, workspaceDirName(P), WORKSPACE_MARKER))
    expect(await readCopyEvidenceForDeletion(e.store, { kind: 'workspace', workspacePath: P }, 'mem_p')).toEqual({ kind: 'unknown' })
  })
})

describe('读全覆盖归档；真实目录不算没读成', () => {
  const archiveOf = (e: CheckupEnv) => join(e.memoryRoot, GLOBAL_DIR, '.archive')

  it('归档里有一个指向不存在目标的记忆文件链接：证据拿不准，不收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[1]![1](e)
    await mkdir(archiveOf(e), { recursive: true })
    await symlink(join(e.root, 'offline-archive.md'), join(archiveOf(e), 'unreadable.md'))
    expect(await readCopyEvidenceForDeletion(e.store, { kind: 'global' }, 'mem_p')).toEqual({ kind: 'unknown' })
    await e.scan({ llm: null, layers: 'rule' })
    expect(await e.pending.get(entry.id)).toEqual(entry)
  })

  it('作用域里有一个名字以 .md 结尾的真实目录：照常收掉', async () => {
    const e = await env()
    await seedChanged(e)
    await FIXES[1]![1](e)
    await mkdir(join(e.memoryRoot, GLOBAL_DIR, 'attachments.md'))
    await mkdir(join(archiveOf(e), 'attachments.md'), { recursive: true })
    await e.scan({ llm: null, layers: 'rule' })
    expect(await premiseOpen(e)).toEqual([])
  })

  it('归档里的文件在认领前变得解析不了：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[1]![1](e)
    const hook = beforeFirstClaim(e, entry.id, async () => {
      await mkdir(archiveOf(e), { recursive: true })
      await writeFile(join(archiveOf(e), 'broken.md'), '没有 frontmatter\n')
    })
    await e.scan({ llm: null, layers: 'rule' })
    expect(hook.hits()).toBe(1)
    expect(await e.pending.get(entry.id)).toEqual(entry)
  })
})

describe('挂账的入口复核照旧按定位到的副本判', () => {
  it('全局里有一个读不出的文件时，新的依据已变照常挂出', async () => {
    const e = await env()
    const premise = premiseOf()
    await e.store.put(premise)
    await e.store.put(decisionOf(premise))
    await edit(e, 'mem_p', { content: '容量 100' })
    await writeFile(join(e.memoryRoot, GLOBAL_DIR, 'broken.md'), '没有 frontmatter\n')
    await e.scan({ llm: null, layers: 'rule' })
    expect((await premiseOpen(e)).map(d => d.memoryIds)).toEqual([['mem_d', 'mem_p']])
  })
})

describe('两份证据要同属一个时刻', () => {
  it('读完决定、读前提之前手改了两条，拼出盘面上从没出现过的已修好：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[1]![1](e)
    const premiseFile = await fileOf(e, 'mem_p')
    const decisionFile = await fileOf(e, 'mem_d')
    const premise = (await e.store.get('mem_p'))!
    const decision = (await e.store.get('mem_d'))!
    // 认领前前提又被改坏（容量 100）：决定记的是容量 10 的摘要，依据对不上
    let isWatching = false
    beforeFirstClaim(e, entry.id, async () => {
      await writeFile(premiseFile, encodeRecord({ ...premise, content: '容量 100' }, {}))
      isWatching = true
    })
    // 锁内第一次读完（读决定那一份）之后：决定改记容量 1000 的摘要，前提改回容量 10。每一刻依据都对不上
    const readRaw = e.store.readRaw.bind(e.store)
    e.store.readRaw = async (scope, opts) => {
      const read = await readRaw(scope, opts)
      if (isWatching) {
        isWatching = false
        await writeFile(decisionFile, encodeRecord({ ...decision, premises: [{ id: 'mem_p', digest: premiseDigest({ ...premise, content: '容量 1000' }) }] }, {}))
        await writeFile(premiseFile, encodeRecord(premise, {}))
      }
      return read
    }
    await e.scan({ llm: null, layers: 'rule' })
    expect(await e.pending.get(entry.id)).toBeDefined()
  })
})

describe('本轮挂账碰过的条目不收', () => {
  it('反过来的依据（前提那条也依据决定）仍对不上：按方向另挂一条 [前提, 决定]；原条目这一向修好了，本轮收掉，回执里的条目都还在账本里', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    const decision = (await e.store.get('mem_d'))!
    // 前提那条改成也依据决定（按决定现在的摘要记），再修好 决定→前提 这一向、同时改了决定，让 前提→决定 对不上
    await edit(e, 'mem_p', { type: 'decision', premises: [{ id: 'mem_d', digest: premiseDigest(decision) }] })
    const premise = (await e.store.get('mem_p'))!
    await edit(e, 'mem_d', { content: '容量够用，暂停扩容到下季度', premises: [{ id: 'mem_p', digest: premiseDigest(premise) }] })
    const r = await e.scan({ llm: null, layers: 'rule' })
    const open = await premiseOpen(e)
    expect(open.map(d => d.memoryIds)).toEqual([['mem_p', 'mem_d']])
    expect(open.map(d => d.id)).not.toContain(entry.id)
    expect(r.kind === 'single' && r.pendingDecisions.items.every(i => open.some(d => d.id === i.id))).toBe(true)
  })
  it('这一向本轮报过、但挂账时认领撞上跳过了，收账之前这一向刚被修好：不收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    // 这一轮挂账认领这一对时撞上别处（只撞这一次），这一向这次没挂上账；就在这时用户把这一向修好了
    const claim = e.pending.claim.bind(e.pending)
    let denied = 0
    e.pending.claim = async (key) => {
      if (!key.startsWith('pair_') || denied++ > 0) return claim(key)
      await FIXES[0]![1](e)
      return undefined
    }
    await e.scan({ llm: null, layers: 'rule' })
    expect(denied).toBeGreaterThan(0)
    // 前提：这一向此刻确实修好了，不是因为对不上才留着
    const [decision, premise] = await Promise.all(['mem_d', 'mem_p'].map(id => readCopyEvidenceForDeletion(e.store, { kind: 'global' }, id)))
    expect(premiseState(decision!, premise!, 'mem_p').state).toBe('fixed')
    expect(await e.pending.get(entry.id)).toEqual(entry)
  })

  it('反过来的那一向本轮报过、但挂账时认领撞上跳过了：不算碰过这一向，这一向修好了照收', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    const decision = (await e.store.get('mem_d'))!
    await edit(e, 'mem_p', { type: 'decision', premises: [{ id: 'mem_d', digest: premiseDigest(decision) }] })
    const premise = (await e.store.get('mem_p'))!
    await edit(e, 'mem_d', { content: '容量够用，暂停扩容到下季度', premises: [{ id: 'mem_p', digest: premiseDigest(premise) }] })
    const claim = e.pending.claim.bind(e.pending)
    let denied = 0
    e.pending.claim = async (key) => (key.startsWith('pair_') && denied++ === 0 ? undefined : claim(key))
    await e.scan({ llm: null, layers: 'rule' })
    expect(denied).toBeGreaterThan(0)
    expect(await e.pending.get(entry.id)).toBeUndefined()
  })
})

describe('收账留痕', () => {
  it('每收掉一条记一行日志：条目、决定和前提的 id 与作用域、按哪一条判的已修好', async () => {
    const e = await env()
    const entry = await seedChanged(e, inP, { target: scopeP })
    await edit(e, 'mem_d', { premises: [] }, inP)
    const infos: string[] = []
    e.deps.log = { ...e.deps.log!, info: (...args: unknown[]) => { infos.push(args.map(String).join(' ')) } }
    await e.scan({ llm: null, layers: 'rule', target: scopeP })
    expect(await premiseOpen(e)).toEqual([])
    expect(infos).toHaveLength(1)
    for (const part of [entry.id, 'mem_d', 'mem_p', P, '决定已去掉这条前提']) expect(infos[0]).toContain(part)
  })
})

describe('整条快照、配对认领', () => {
  it('列完候选之后条目只改了说明、指纹没变：不删', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[0]![1](e)
    const changed = { ...entry, summary: '另一处改过这条的说明' }
    beforeFirstClaim(e, entry.id, () => e.pending.put(entry.id, changed))
    await e.scan({ llm: null, layers: 'rule' })
    expect(await e.pending.get(entry.id)).toEqual(changed)
  })

  it('这一对的配对认领被占着：不删，放掉之后下一次体检收掉', async () => {
    const e = await env()
    const entry = await seedChanged(e)
    await FIXES[0]![1](e)
    await e.decisions.withPairClaim(entry, async () => {
      await e.scan({ llm: null, layers: 'rule' })
      expect(await e.pending.get(entry.id)).toEqual(entry)
    })
    e.clock.now += 1000
    await e.scan({ llm: null, layers: 'rule' })
    expect(await e.pending.get(entry.id)).toBeUndefined()
  })
})
