import { describe, expect, it } from 'vitest'
import { chmod, mkdir, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { conflictFingerprint, isUserRaised, type PendingTable } from '../../src/governance/decisions.ts'
import { memberScanFingerprints } from '../../src/governance/checkup-plan.ts'
import { tierPlan } from '../../src/governance/dreams-tiers.ts'
import { exceptionSourceOf } from '../../src/governance/rule-exceptions.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { CheckedGet, CheckedList } from '../../src/kv-table.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { pendingViewSchema, type PendingItem } from '../../src/gui/contract.ts'
import { NOW, SESSION_WS, env, err, ok, memoryTree, root, type EnvOpts } from '../helpers/gui-command-env.ts'
import { cardBase, createMemory } from '../helpers/held.ts'
import { checkedGet } from '../helpers/in-memory-kv.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 「这两条互相矛盾」（raise-conflict）：用户在记忆查看里选两条，建一张由用户点名的冲突卡、当场补一次建议。
// 真实临时目录（记忆文件 + .state 账本 + 视图），模型在进程边界用桩；并发和交错用账本表、视图写入器上的停点固定先后。

type Env = ReturnType<typeof env>
const GLOBAL = { kind: 'global' as const }
const PROJECT = { kind: 'workspace' as const, workspacePath: SESSION_WS }
const FIXED_SENTENCE = '用户认为这两条互相矛盾，没有说明哪里'

/** 模型桩：按顺序给出这几份回答（函数在调用时执行，可以在模型调用期间动账本），记下每次的提示词。 */
function scripted(...answers: Array<string | Error | (() => Promise<string>)>) {
  const prompts: Array<{ system: string; user: string }> = []
  const llm: SemanticLlm = {
    model: 'deepseek-v4-flash',
    complete: async (prompt) => {
      prompts.push(prompt)
      const next = answers.shift() ?? ''
      if (next instanceof Error) throw next
      return typeof next === 'function' ? next() : next
    },
  }
  return { llm, prompts }
}
const said = (action: string) => JSON.stringify({ action, reason: `理由 ${action}` })

/** 一对记忆：mem_a、mem_b（缺省全局）。 */
async function pair(e: Env, partial: Partial<MemoryRecord> = {}): Promise<[MemoryRecord, MemoryRecord]> {
  return [
    await createMemory(e, 'mem_a', { name: '甲', content: '用 pnpm', ...partial }),
    await createMemory(e, 'mem_b', { name: '乙', content: '用 npm', ...partial }),
  ]
}
const layerOf = (r: MemoryRecord) => (r.scope === 'global' ? GLOBAL : { kind: 'workspace' as const, workspacePath: r.workspacePath! })
const refOf = (r: MemoryRecord) => ({ memoryId: r.id, layer: layerOf(r), base: cardBase(r) })
const raise = (e: Env, records: readonly MemoryRecord[], note?: string) =>
  e.run({ cmd: 'raise-conflict', memories: [refOf(records[0]!), refOf(records[1]!)], ...(note !== undefined ? { note } : {}) } as never)
const labelOf = (r: MemoryRecord) => (r.scope === 'global' ? 'global' : r.workspacePath!)

/** 这一对的身份字段（同建卡时按锁内读到的两条算的）。 */
const identityOf = (records: readonly MemoryRecord[]) => {
  const sorted = [...records].sort((a, b) => (a.id < b.id ? -1 : 1))
  return { memoryIds: sorted.map(r => r.id), workspaces: sorted.map(labelOf), fingerprint: conflictFingerprint(sorted), memberScanFingerprints: memberScanFingerprints(sorted) }
}
/** 直接预置一条账本条目（未决或已结清），身份按给的两条算。 */
const putEntry = async (e: Env, id: string, records: readonly MemoryRecord[], extra: Partial<PendingDecision> = {}): Promise<PendingDecision> => {
  const entry: PendingDecision = { id, ...identityOf(records), summary: '旧的说法', firstSeenAt: 2, ...extra }
  await e.sidecar.pending.put(id, entry)
  return entry
}
const SETTLED_AT = 3
const settled = (verdict: NonNullable<PendingDecision['settled']>['verdict'], at = SETTLED_AT) => ({ settled: { verdict, at } })
const OLD_SUGGESTION = {
  suggestion: {
    id: 'sg_old', action: 'keep-a' as const, reason: '旧建议', ops: [{ kind: 'keep' as const, memoryId: 'mem_a' }, { kind: 'forget' as const, memoryId: 'mem_b' }],
    basis: { memories: [] }, isSourced: false, generatedAt: 1,
  },
}

const allEntries = async (e: Env) => (await e.decisions.listAllChecked()).entries
const pairEntries = async (e: Env) => (await allEntries(e)).filter(x => x.memoryIds.includes('mem_a') && x.memoryIds.includes('mem_b'))
const pendingDir = () => join(root, STATE_DIR, 'pending')
/** 账本目录里的条目文件（不含认领文件），文件名 → 原文；读不出的（如悬空链接）记成链接目标。 */
const ledgerFiles = async () => {
  const names = (await readdir(pendingDir()).catch(() => [] as string[])).filter(n => n.endsWith('.json')).sort()
  const textOf = (path: string) => readFile(path, 'utf8').catch(async () => `-> ${await readlink(path)}`)
  return Object.fromEntries(await Promise.all(names.map(async n => [n, await textOf(join(pendingDir(), n))] as const)))
}
const horizontalOf = async (e: Env, id: string) => {
  const item = pendingViewSchema.parse(await e.readView('pending')).items.find((i): i is Extract<PendingItem, { kind: 'conflict-horizontal' }> => i.kind === 'conflict-horizontal' && i.decisionId === id)
  return item
}

/** 账本表的停点：在原表上包一层，按需在认领、读、写、列表时插入动作。 */
function wrapTable(hooks: {
  claim?: (key: string, real: PendingTable) => Promise<void>
  /** 为真时这把认领拿不到（同别处正持有）。 */
  refuse?: (key: string) => boolean
  release?: (key: string) => void
  put?: (key: string, value: PendingDecision, real: PendingTable) => Promise<void>
  getChecked?: (key: string, real: () => Promise<CheckedGet<PendingDecision>>) => Promise<CheckedGet<PendingDecision>>
  listChecked?: (real: () => Promise<CheckedList<PendingDecision>>) => Promise<CheckedList<PendingDecision>>
}) {
  return (table: PendingTable): PendingTable => {
    const real = table as PendingTable & Required<Pick<PendingTable, 'getChecked' | 'listChecked'>>
    return {
      get: key => real.get(key),
      list: () => real.list(),
      delete: key => real.delete(key),
      deleteIf: (key, isStill) => real.deleteIf(key, isStill),
      revision: key => real.revision!(key),
      claim: async key => {
        await hooks.claim?.(key, real)
        if (hooks.refuse?.(key) === true) return undefined
        const release = await real.claim(key)
        return release === undefined ? undefined : async () => { await release(); hooks.release?.(key) }
      },
      put: async (key, value) => { await (hooks.put ?? ((k, v) => real.put(k, v)))(key, value, real) },
      getChecked: key => (hooks.getChecked ?? ((_k, r) => r()))(key, () => real.getChecked(key)),
      listChecked: () => (hooks.listChecked ?? (r => r()))(() => real.listChecked()),
    }
  }
}

/** 视图写入器计数：每次请求重写记一次。 */
function countingViews() {
  const counter = { requests: 0, fail: false }
  const wrapViews: NonNullable<EnvOpts['wrapViews']> = w => ({
    request: async (...args) => { counter.requests++; if (counter.fail) throw new Error('视图写不进去'); return w.request(...args) },
    rewriteAll: () => w.rewriteAll(), collectViews: () => w.collectViews(), requestCheckups: () => w.requestCheckups(),
  })
  return { counter, wrapViews }
}

describe('正常建卡', () => {
  it.each([
    ['空说明、按 a、b 的顺序勾', '', ['mem_a', 'mem_b']],
    ['有说明、按 b、a 的顺序勾', '一个说 pnpm 一个说 npm', ['mem_b', 'mem_a']],
  ] as const)('%s：条目按锁内读到的两条算，带标记和原因，建议写上，视图有标记和原因', async (_label, note, order) => {
    const { llm, prompts } = scripted(said('keep-a'))
    const e = env({ llm })
    const [a, b] = await pair(e)
    const picked = order[0] === 'mem_a' ? [a, b] : [b, a]
    const body = ok(await raise(e, picked, note))
    expect(body).toMatchObject({ cmd: 'raise-conflict', raise: 'created', suggestion: 'ready' })
    const entry = (await e.decisions.get(body.decisionId!))!
    expect(entry).toMatchObject({
      ...identityOf([a, b]), via: 'user', missReason: { kind: 'not-flagged' }, summary: note, firstSeenAt: NOW,
    })
    expect(entry.kind).toBeUndefined()
    expect(entry.suggestion?.action).toBe('keep-a')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.user).toContain(`## 矛盾之处\n${JSON.stringify(note === '' ? FIXED_SENTENCE : note)}`)
    const item = (await horizontalOf(e, entry.id))!
    expect(item.isUserRaised).toBe(true)
    expect(item.missReason).toEqual({ kind: 'not-flagged' })
    expect(item.suggestion?.action).toBe('keep-a')
  })

  it('空说明的卡，之后点「给出建议」「补充要求」给模型的「矛盾之处」也是固定句', async () => {
    const { llm, prompts } = scripted(said('unsure'), said('keep-b'), JSON.stringify({ action: 'keep-a', reason: '照要求' }))
    const e = env({ llm })
    const [a, b] = await pair(e)
    const id = ok(await raise(e, [a, b])).decisionId!
    ok(await e.run({ cmd: 'suggest', decisionId: id }))
    ok(await e.run({ cmd: 'draft-proposal', decisionId: id, request: '以甲为准', bases: [cardBase(a), cardBase(b)] }))
    expect(prompts).toHaveLength(3)
    for (const p of prompts) expect(p.user).toContain(JSON.stringify(FIXED_SENTENCE))
  })

  it('模型给都保留：not-conflict；采纳后结清为都保留', async () => {
    const { llm } = scripted(said('keep-both'))
    const e = env({ llm })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b]))
    expect(body).toMatchObject({ raise: 'created', suggestion: 'not-conflict' })
    const entry = (await e.decisions.get(body.decisionId!))!
    ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: entry.suggestion!.id } as never))
    expect((await e.decisions.getIncludingSettled(entry.id))?.settled?.verdict).toBe('keep-both')
  })

  it.each([
    ['本次答都保留、实际留下别的结论', 'keep-both', 'keep-a', 'ready'],
    ['本次答别的、实际留下都保留', 'keep-a', 'keep-both', 'not-conflict'],
  ] as const)('%s：按卡上实际留下的那份分类（%s → %s）', async (_label, answer, kept, expected) => {
    let e!: Env
    const { llm } = scripted(async () => {
      // 模型调用期间别处已写下当前依据的建议：这次的丢弃
      const [entry] = await e.decisions.list()
      const records = [await e.store.get('mem_a'), await e.store.get('mem_b')]
      const { suggestionBasis } = await import('../../src/governance/decisions.ts')
      await e.sidecar.pending.put(entry!.id, {
        ...entry!, suggestion: {
          id: 'sg_other', action: kept, reason: '别处', ops: kept === 'keep-both' ? [{ kind: 'keep', memoryId: 'mem_a' }, { kind: 'keep', memoryId: 'mem_b' }] : [{ kind: 'keep', memoryId: 'mem_a' }, { kind: 'forget', memoryId: 'mem_b' }],
          basis: suggestionBasis(entry!, records as MemoryRecord[]), isSourced: false, generatedAt: NOW,
        },
      })
      return said(answer)
    })
    e = env({ llm })
    const [a, b] = await pair(e)
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', suggestion: expected })
  })
})

describe('条目建了以后的失败都不撤卡', () => {
  it.each([
    ['模型报错', () => scripted(new Error('网络断了'))],
    ['输出读不出', () => scripted('不是 JSON')],
    ['模型拿不准', () => scripted(said('unsure'))],
  ] as const)('%s：created/none，条目在', async (_label, make) => {
    const { llm } = make()
    const e = env({ llm })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b]))
    expect(body).toMatchObject({ raise: 'created', suggestion: 'none' })
    expect(await e.decisions.get(body.decisionId!)).toMatchObject({ via: 'user' })
  })

  it('写入时条目正被别处认领：created/none，条目在', async () => {
    let e!: Env
    const releases: Array<() => Promise<void>> = []
    const { llm } = scripted(async () => {
      const [entry] = await e.decisions.list()
      releases.push((await e.decisions.hold(entry!.id))!)
      return said('keep-a')
    })
    e = env({ llm })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b]))
    expect(body).toMatchObject({ raise: 'created', suggestion: 'none' })
    for (const r of releases) await r()
    expect((await e.decisions.get(body.decisionId!))?.suggestion).toBeUndefined()
  })

  it('生成期间成员刚被改过：created/none，条目在', async () => {
    let e!: Env
    const { llm } = scripted(async () => {
      await e.store.update({ id: 'mem_b' }, r => ({ ...r, summary: '改了摘要', updatedAt: NOW + 1 }))
      return said('keep-a')
    })
    e = env({ llm })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b]))
    expect(body).toMatchObject({ raise: 'created', suggestion: 'none' })
    expect(await e.decisions.get(body.decisionId!)).toBeDefined()
  })

  it('建议写入抛错：created/none，条目在', async () => {
    const { llm } = scripted(said('keep-a'))
    const e = env({
      llm,
      wrapPending: wrapTable({ put: async (key, value, real) => { if (value.suggestion !== undefined) throw new Error('写不进去'); await real.put(key, value) } }),
    })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b]))
    expect(body).toMatchObject({ raise: 'created', suggestion: 'none' })
    expect(await e.decisions.get(body.decisionId!)).toMatchObject({ via: 'user' })
  })

  it('终态读条目读不出（坏 JSON）：created/none，不说卡已消失', async () => {
    const { llm } = scripted(said('keep-a'))
    const e = env({
      llm,
      wrapPending: wrapTable({ getChecked: async key => { await writeFile(join(pendingDir(), `${key}.json`), '{坏'); return checkedGet<PendingDecision>({ value: undefined, isReadable: false, reason: 'corrupt' }) } }),
    })
    const [a, b] = await pair(e)
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', suggestion: 'none' })
  })

  it('终态读到「重要、等你定」却没有梦境方案（视图不画这种卡）：created-gone，不回 held', async () => {
    const { llm } = scripted(said('keep-a'))
    const e = env({
      llm,
      wrapPending: wrapTable({
        getChecked: async (key, real) => {
          const read = await real()
          const { dreamsHold: _hold, ...rest } = read.value!
          await e.sidecar.pending.put(key, { ...rest, kind: 'important-pending' })
          return real()
        },
      }),
    })
    const [a, b] = await pair(e)
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created-gone' })
  })

  it('终态读到的条目文件成了指向不存在目标的链接：created/none，不说卡已消失', async () => {
    const { llm } = scripted(said('keep-a'))
    const e = env({
      llm,
      wrapPending: wrapTable({
        getChecked: async (key, real) => {
          const file = join(pendingDir(), `${key}.json`)
          await rm(file)
          await symlink(join(pendingDir(), 'nowhere.json'), file)
          return real()
        },
      }),
    })
    const [a, b] = await pair(e)
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', suggestion: 'none' })
  })

  it('终态时一条成员已软删、条目上的建议依据仍对得上：不回 ready、not-conflict', async () => {
    const { llm } = scripted(said('keep-a'))
    let e!: Env
    e = env({
      llm,
      wrapPending: wrapTable({
        getChecked: async (_key, real) => {
          await e.store.softDelete({ id: 'mem_b' })
          return real()
        },
      }),
    })
    const [a, b] = await pair(e)
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', suggestion: 'none' })
  })

  it.each([
    ['被裁决', async (e: Env, id: string) => { await e.decisions.settle(id, 'keep-both', NOW) }],
    ['被删', async (e: Env, id: string) => { await e.decisions.remove(id) }],
    ['被体检改判成漏记的变化', async (e: Env) => { await e.decisions.upsert({ kind: 'missed-change', ...identityOf([(await e.store.get('mem_a'))!, (await e.store.get('mem_b'))!]), summary: '漏记' }, NOW) }],
  ] as const)('建议生成期间条目%s：created-gone', async (_label, act) => {
    let e!: Env
    const { llm } = scripted(async () => { await act(e, (await e.decisions.list())[0]!.id); return said('keep-a') })
    e = env({ llm })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b]))
    expect(body.raise).toBe('created-gone')
    expect(body.suggestion).toBeUndefined()
  })

  it('模型在途时改判成漏记的变化、又改回冲突：按终态的冲突分类', async () => {
    let e!: Env
    const { llm } = scripted(async () => {
      const id = identityOf([(await e.store.get('mem_a'))!, (await e.store.get('mem_b'))!])
      await e.decisions.upsert({ kind: 'missed-change', ...id, summary: '漏记' }, NOW)
      await e.decisions.upsert({ ...id, summary: '又是冲突' }, NOW)
      return said('keep-a')
    })
    e = env({ llm })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b]))
    expect(body.raise).toBe('created')
    expect(body.suggestion).toBe('ready')
    expect(await e.decisions.get(body.decisionId!)).toMatchObject({ via: 'user' })
  })
})

describe('这一对已有未决条目', () => {
  const OPEN_KINDS: Array<[string, Partial<PendingDecision>]> = [
    ['冲突', {}],
    ['漏记的变化', { kind: 'missed-change' }],
    ['例外', { kind: 'exception' }],
    ['「重要、等你定」', { kind: 'important-pending', dreamsHold: { runId: 'r', at: 1, cause: 'locked', fromKind: 'conflict', conclusion: 'c' } }],
  ]

  it.each(OPEN_KINDS.flatMap(([label, extra]) => [[`${label}`, extra, true], [`${label}、拿不到模型`, extra, false]] as const))(
    '%s：回 existing，条目一字不改，不调模型', async (_label, extra, hasModel) => {
      const { llm, prompts } = scripted()
      const e = env({ llm: hasModel ? llm : null })
      const [a, b] = await pair(e)
      await putEntry(e, 'pd_open', [a, b], extra)
      const before = await ledgerFiles()
      expect(ok(await raise(e, [b, a], '说明会被丢掉'))).toMatchObject({ raise: 'existing', decisionId: 'pd_open' })
      expect(await ledgerFiles()).toEqual(before)
      expect(prompts).toEqual([])
    })

  it('有两条重复的未决条目：取最早那条', async () => {
    const e = env({ llm: scripted().llm })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_later', [a, b], { firstSeenAt: 9 })
    await putEntry(e, 'pd_earlier', [a, b], { firstSeenAt: 4 })
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'existing', decisionId: 'pd_earlier' })
  })

  it('作用域损坏的旧条目不算已有：另建一条，旧的不动', async () => {
    const { llm } = scripted(said('keep-a'))
    const e = env({ llm })
    const [a, b] = await pair(e)
    const damaged = await putEntry(e, 'pd_damaged', [a, b], { workspaces: ['global'] })
    const body = ok(await raise(e, [a, b]))
    expect(body.raise).toBe('created')
    expect(body.decisionId).not.toBe('pd_damaged')
    expect(await e.decisions.get('pd_damaged')).toEqual(damaged)
  })

  it('那一条正被认领：claimed', async () => {
    const e = env({ llm: scripted().llm })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_open', [a, b])
    const release = (await e.decisions.hold('pd_open'))!
    expect(err(await raise(e, [a, b])).code).toBe('claimed')
    await release()
  })

  it('认领内重读发现刚被结清：claimed，什么都没写', async () => {
    let armed = true
    const e = env({
      llm: scripted().llm,
      wrapPending: wrapTable({
        claim: async (key, real) => {
          if (key !== 'pd_open' || !armed) return
          armed = false
          await real.put(key, { ...(await real.get(key))!, ...settled('keep-both') })
        },
      }),
    })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_open', [a, b])
    const before = (await allEntries(e)).length
    expect(err(await raise(e, [a, b])).code).toBe('claimed')
    expect((await allEntries(e)).length).toBe(before)
  })

  it('认领内重读读不出：ledger-incomplete，什么都没写', async () => {
    const e = env({
      llm: scripted().llm,
      wrapPending: wrapTable({ claim: async key => { if (key === 'pd_open') await writeFile(join(pendingDir(), 'pd_open.json'), '{坏') } }),
    })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_open', [a, b])
    expect(err(await raise(e, [a, b])).code).toBe('ledger-incomplete')
    const files = await ledgerFiles()
    expect(Object.keys(files)).toEqual(['pd_open.json'])
  })
})

describe('旧裁决 + 手动指出', () => {
  it.each([
    ['都保留', {}, 'keep-both'],
    ['不算冲突（漏记的变化上）', { kind: 'missed-change' as const }, 'not-conflict'],
    ['记成例外', {}, 'exception'],
    ['同种类的不再提醒', {}, 'dismiss'],
  ] as const)('%s且内容没变：重开原条目（id 和成员顺序不变），带标记、ruled-out，旧建议去掉，摘要为说明；撤销那次裁决回 not-found', async (_label, extra, verdict) => {
    const { llm } = scripted(said('keep-a'))
    const e = env({ llm })
    const [a, b] = await pair(e)
    const old = await putEntry(e, 'pd_old', [a, b], { ...extra, memoryIds: ['mem_b', 'mem_a'], ...OLD_SUGGESTION, ...settled(verdict) })
    const body = ok(await raise(e, [a, b], '你看这两条'))
    expect(body).toMatchObject({ raise: 'created', decisionId: 'pd_old', suggestion: 'ready' })
    const entry = (await e.decisions.get('pd_old'))!
    expect(entry.memoryIds).toEqual(old.memoryIds)
    expect(entry.kind).toBeUndefined()
    expect(entry).toMatchObject({ via: 'user', missReason: { kind: 'ruled-out' }, summary: '你看这两条' })
    expect(entry.settled).toBeUndefined()
    expect(entry.suggestion?.id).not.toBe('sg_old')
    expect((await pairEntries(e)).map(x => x.id)).toEqual(['pd_old'])
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_old' })).code).toBe('not-found')
    // 例外表按已结清的「记成例外」重算：这一对已经没有这种来源
    expect((await allEntries(e)).flatMap(x => exceptionSourceOf(x) ?? [])).toEqual([])
  })

  const withHold = (records: [MemoryRecord, MemoryRecord], proposal: boolean): Partial<PendingDecision> => {
    const [older, newer] = records
    const ops = proposal ? tierPlan({ runId: 'run_1', conclusion: 'c1', change: 'state-change', newer, older, draft: { content: older.content } }) : undefined
    return {
      ...(ops !== undefined ? { change: 'state-change' as const } : {}),
      evidence: [{ sessionId: 's', seq: 1 }] as never,
      dreamsHold: {
        runId: 'run_1', at: 1, cause: ops === undefined ? 'locked' : 'important', fromKind: 'conflict', conclusion: 'c1',
        ...(ops === undefined ? {} : { proposal: { ops, newer: newer.id, reason: '后来改了', excerpts: [] } }),
      },
    }
  }

  it('旧的都保留带梦境方案、方案依据全部对得上：按「重要、等你定」重开，created/held，不调模型', async () => {
    const { llm, prompts } = scripted()
    const e = env({ llm })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_old', [a, b], { ...withHold([a, b], true), ...settled('keep-both') })
    const body = ok(await raise(e, [a, b]))
    expect(body).toMatchObject({ raise: 'created', decisionId: 'pd_old', suggestion: 'held' })
    expect(prompts).toEqual([])
    const entry = (await e.decisions.get('pd_old'))!
    expect(entry.kind).toBe('important-pending')
    expect(entry.dreamsHold?.proposal).toBeDefined()
    expect(entry.via).toBe('user')
  })

  it.each([
    ['冲突指纹已变', { fingerprint: 'fp-older' }],
    ['没记冲突指纹', { fingerprint: undefined }],
  ] as const)('删一方的裁决带仍成立的梦境方案、账本里的%s：方案保留，created/held，不调模型', async (_label, ledger) => {
    const { llm, prompts } = scripted(said('keep-a'))
    const e = env({ llm })
    const [a, b] = await pair(e)
    const hold = withHold([a, b], true)
    await putEntry(e, 'pd_del', [a, b], { ...hold, ...settled('keep-left'), ...ledger })
    const body = ok(await raise(e, [a, b]))
    expect(body).toMatchObject({ raise: 'created', decisionId: 'pd_del', suggestion: 'held' })
    expect(prompts).toEqual([])
    const entry = (await e.decisions.get('pd_del'))!
    expect(entry.kind).toBe('important-pending')
    expect(entry.dreamsHold).toEqual(hold.dreamsHold)
    expect(entry.change).toBe('state-change')
    expect(entry.evidence).toEqual(hold.evidence)
    expect(entry.settled).toBeUndefined()
    expect(entry.via).toBe('user')
  })

  it.each([
    ['锁定通知（没有方案）', false, false],
    ['方案依据已变（只改了取代关系，两种扫描指纹不变）', true, true],
  ] as const)('%s：按冲突重开，去掉 dreamsHold、change、evidence，生成建议', async (_label, proposal, changeSupersedes) => {
    const { llm, prompts } = scripted(said('keep-a'))
    const e = env({ llm })
    let [a, b] = await pair(e)
    await putEntry(e, 'pd_old', [a, b], { ...withHold([a, b], proposal), ...settled('keep-both') })
    if (changeSupersedes) {
      await e.store.update({ id: 'mem_b' }, r => ({ ...r, supersedes: ['mem_gone'] }))
      b = (await e.store.get('mem_b'))!
    }
    const body = ok(await raise(e, [a, b]))
    expect(body).toMatchObject({ raise: 'created', decisionId: 'pd_old', suggestion: 'ready' })
    expect(prompts).toHaveLength(1)
    const entry = (await e.decisions.get('pd_old'))!
    expect(entry.kind).toBeUndefined()
    expect(entry).not.toHaveProperty('dreamsHold')
    expect(entry).not.toHaveProperty('change')
    expect(entry).not.toHaveProperty('evidence')
    expect(entry.via).toBe('user')
  })

  it.each([
    ['都保留', () => settled('keep-both')],
    ['不算冲突', () => ({ kind: 'missed-change' as const, ...settled('not-conflict') })],
    ['记成例外', () => settled('exception')],
    ['同种类的不再提醒', () => settled('dismiss')],
    ['带仍成立的梦境方案', (r: [MemoryRecord, MemoryRecord]) => ({ ...withHold(r, true), ...settled('keep-both') })],
    ['带锁定通知', (r: [MemoryRecord, MemoryRecord]) => ({ ...withHold(r, false), ...settled('keep-both') })],
  ] as const)('拿不到模型、旧裁决是%s：llm-unavailable，旧裁决不动', async (_label, make) => {
    const e = env({ llm: null })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_old', [a, b], make([a, b]) as Partial<PendingDecision>)
    const before = await ledgerFiles()
    expect(err(await raise(e, [a, b])).code).toBe('llm-unavailable')
    expect(await ledgerFiles()).toEqual(before)
  })
})

describe('多条旧记录', () => {
  it.each([
    ['同种类的不再提醒加漏记的变化上的不算冲突，都仍成立', (r: [MemoryRecord, MemoryRecord]) => [
      { id: 'pd_x', records: r, extra: settled('dismiss') },
      { id: 'pd_y', records: r, extra: { kind: 'missed-change' as const, ...settled('not-conflict') } },
    ]],
    ['一条仍成立的排除裁决加一条删一方的裁决', (r: [MemoryRecord, MemoryRecord]) => [
      { id: 'pd_x', records: r, extra: settled('keep-both') },
      { id: 'pd_y', records: r, extra: settled('keep-left') },
    ]],
    ['一条内容仍相同的改写结清', (r: [MemoryRecord, MemoryRecord]) => [
      { id: 'pd_x', records: r, extra: { settled: { verdict: 'plan-applied' as const, at: SETTLED_AT, receipts: [], snapshotId: 'snap' } } },
    ]],
  ] as const)('%s：ledger-ambiguous，账本逐字不变', async (_label, make) => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    for (const x of make([a, b])) await putEntry(e, x.id, x.records, x.extra as Partial<PendingDecision>)
    const before = await ledgerFiles()
    expect(err(await raise(e, [a, b])).code).toBe('ledger-ambiguous')
    expect(await ledgerFiles()).toEqual(before)
  })

  it('一条仍成立的排除裁决加一条依据已变的都保留：重开排除那条，另一条不动；之后体检再报不删这张卡', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_excl', [a, b], { kind: 'missed-change', ...settled('not-conflict') })
    const stale = await putEntry(e, 'pd_void', [a, b], { ...settled('keep-both'), fingerprint: 'fp-old' })
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', decisionId: 'pd_excl' })
    expect(await e.decisions.getIncludingSettled('pd_void')).toEqual(stale)
    await e.decisions.upsert({ ...identityOf([a, b]), summary: '体检' }, NOW + 1)
    expect(await e.decisions.get('pd_excl')).toMatchObject({ via: 'user' })
  })
})

describe('不成立的旧结清', () => {
  it('内容改过的都保留：原 id 写回为未决，结清信息和旧建议清掉，firstSeenAt 为现在，not-flagged，没有另一条', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_old', [a, b], { ...settled('keep-both'), ...OLD_SUGGESTION, fingerprint: 'fp-old' })
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', decisionId: 'pd_old' })
    const entry = (await e.decisions.get('pd_old'))!
    expect(entry).toMatchObject({ firstSeenAt: NOW, missReason: { kind: 'not-flagged' }, via: 'user', ...identityOf([a, b]) })
    expect(entry.suggestion?.id).not.toBe('sg_old')
    expect((await pairEntries(e)).map(x => x.id)).toEqual(['pd_old'])
  })

  it('两条依据已变的都保留：写回结清时刻最晚的那条，另一条不动', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    const early = await putEntry(e, 'pd_early', [a, b], { ...settled('keep-both', 3), fingerprint: 'fp-1' })
    await putEntry(e, 'pd_late', [a, b], { ...settled('keep-both', 7), fingerprint: 'fp-2' })
    expect(ok(await raise(e, [a, b]))).toMatchObject({ decisionId: 'pd_late' })
    expect(await e.decisions.getIncludingSettled('pd_early')).toEqual(early)
  })

  it('两条依据已变的都保留、结清时刻相同：按 id 取大的那条写回（不看列出的先后），另一条不动', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    // 文件名排序时 pd_x-1.json 在 pd_x.json 前面，按 id 比 pd_x-1 更大
    const other = await putEntry(e, 'pd_x', [a, b], { ...settled('keep-both', 5), fingerprint: 'fp-1' })
    await putEntry(e, 'pd_x-1', [a, b], { ...settled('keep-both', 5), fingerprint: 'fp-2' })
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', decisionId: 'pd_x-1' })
    expect(await e.decisions.getIncludingSettled('pd_x')).toEqual(other)
  })

  it('依据已变的都保留、记的成员顺序和这次报的相反：原 id 写回，成员顺序和作用域照旧对齐', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e, { scope: 'workspace', workspacePath: SESSION_WS })
    const old = identityOf([a, b])
    await putEntry(e, 'pd_old', [a, b], {
      memoryIds: [...old.memoryIds].reverse(), workspaces: [SESSION_WS, SESSION_WS], ...settled('keep-both'), fingerprint: 'fp-old',
    })
    expect(ok(await raise(e, [b, a]))).toMatchObject({ raise: 'created', decisionId: 'pd_old' })
    const entry = (await e.decisions.get('pd_old'))!
    expect(entry.memoryIds).toEqual(['mem_b', 'mem_a'])
    expect(entry.workspaces).toEqual([SESSION_WS, SESSION_WS])
    expect(entry).toMatchObject({ firstSeenAt: NOW, via: 'user', fingerprint: old.fingerprint, memberScanFingerprints: old.memberScanFingerprints })
    expect(entry.settled).toBeUndefined()
  })

  it('删一方的裁决、败方又在用：原 id 重开，结清信息和旧建议清掉，带标记', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_del', [a, b], { ...settled('keep-left'), ...OLD_SUGGESTION })
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', decisionId: 'pd_del' })
    const entry = (await e.decisions.get('pd_del'))!
    expect(entry.settled).toBeUndefined()
    expect(entry.suggestion?.id).not.toBe('sg_old')
    expect(entry.via).toBe('user')
  })

  it('别的种类的不再提醒：新建一条，旧的不动，原因不是 ruled-out', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    const old = await putEntry(e, 'pd_old', [a, b], { kind: 'missed-change', ...settled('dismiss') })
    const body = ok(await raise(e, [a, b]))
    expect(body.decisionId).not.toBe('pd_old')
    expect(await e.decisions.getIncludingSettled('pd_old')).toEqual(old)
    expect((await e.decisions.get(body.decisionId!))?.missReason).toEqual({ kind: 'not-flagged' })
  })
})

describe('原因', () => {
  // 有效期按天存：相差要跨天才分得出先后
  const DAY = 86_400_000
  const at = NOW - 3 * DAY
  it.each([
    ['一条过期', { mem_a: undefined, mem_b: at }, { kind: 'expired', memoryId: 'mem_b' }],
    ['两条都过期取 validTo 早的', { mem_a: at, mem_b: at - DAY }, { kind: 'expired', memoryId: 'mem_b' }],
    ['validTo 相同取靠前的', { mem_a: at, mem_b: at }, { kind: 'expired', memoryId: 'mem_a' }],
  ] as const)('%s', async (_label, validTo, expected) => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const a = await createMemory(e, 'mem_a', { name: '甲', content: '用 pnpm', ...(validTo.mem_a !== undefined ? { validTo: validTo.mem_a } : {}) })
    const b = await createMemory(e, 'mem_b', { name: '乙', content: '用 npm', ...(validTo.mem_b !== undefined ? { validTo: validTo.mem_b } : {}) })
    const body = ok(await raise(e, [b, a]))
    expect((await e.decisions.get(body.decisionId!))?.missReason).toEqual(expected)
  })

  it('既有仍成立的排除裁决又过期：ruled-out', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const a = await createMemory(e, 'mem_a', { name: '甲', content: '用 pnpm', validTo: NOW - 5 })
    const b = await createMemory(e, 'mem_b', { name: '乙', content: '用 npm' })
    await putEntry(e, 'pd_old', [a, b], settled('keep-both'))
    ok(await raise(e, [a, b]))
    expect((await e.decisions.get('pd_old'))?.missReason).toEqual({ kind: 'ruled-out' })
  })

  it('只改了有效期的都保留（冲突指纹不变、成员扫描指纹变了）：不算 ruled-out，按写回处理', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    let [a, b] = await pair(e)
    await putEntry(e, 'pd_old', [a, b], settled('keep-both'))
    await e.store.update({ id: 'mem_b' }, r => ({ ...r, validTo: NOW + 1_000_000 }))
    b = (await e.store.get('mem_b'))!
    ok(await raise(e, [a, b]))
    const entry = (await e.decisions.get('pd_old'))!
    expect(entry).toMatchObject({ firstSeenAt: NOW, missReason: { kind: 'not-flagged' } })
  })
})

describe('缺作用域的旧条目', () => {
  it('归属读得出：先补齐，再按补齐后的结果走已有，账本里这一对只有一条', async () => {
    const e = env({ llm: scripted().llm })
    const [a, b] = await pair(e)
    const { workspaces: _w, ...legacy } = identityOf([a, b])
    await e.sidecar.pending.put('pd_legacy', { id: 'pd_legacy', ...legacy, summary: '旧', firstSeenAt: 2 })
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'existing', decisionId: 'pd_legacy' })
    expect((await e.decisions.get('pd_legacy'))?.workspaces).toEqual(['global', 'global'])
    expect((await pairEntries(e)).map(x => x.id)).toEqual(['pd_legacy'])
  })

  it('归属读得出、旧条目是仍成立的都保留：补齐后重开它', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    const { workspaces: _w, ...legacy } = identityOf([a, b])
    await e.sidecar.pending.put('pd_legacy', { id: 'pd_legacy', ...legacy, summary: '旧', firstSeenAt: 2, ...settled('keep-both') })
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', decisionId: 'pd_legacy' })
    expect((await pairEntries(e)).map(x => x.id)).toEqual(['pd_legacy'])
  })

  it('归属读得出、旧条目是依据已变的都保留：补齐后沿原 id 写回为未决，账本里这一对只有一条', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    const { workspaces: _w, ...legacy } = identityOf([a, b])
    await e.sidecar.pending.put('pd_legacy', { id: 'pd_legacy', ...legacy, summary: '旧', firstSeenAt: 2, ...settled('keep-both'), ...OLD_SUGGESTION, fingerprint: 'fp-old' })
    expect(ok(await raise(e, [a, b], '你看这两条'))).toMatchObject({ raise: 'created', decisionId: 'pd_legacy', suggestion: 'ready' })
    const entry = (await e.decisions.get('pd_legacy'))!
    expect(entry).toMatchObject({
      ...identityOf([a, b]), firstSeenAt: NOW, via: 'user', missReason: { kind: 'not-flagged' }, summary: '你看这两条',
    })
    expect(entry.settled).toBeUndefined()
    expect(entry.suggestion?.id).not.toBe('sg_old')
    expect((await pairEntries(e)).map(x => x.id)).toEqual(['pd_legacy'])
  })

  it('归属说不准（同 id 在全局和项目各有一份）：新建一条，旧条目不动；之后体检补齐时合进手动卡，旧条目收掉', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    await createMemory(e, 'mem_a', { name: '甲', content: '用 pnpm', workspacePath: SESSION_WS, scope: 'workspace' })
    const { workspaces: _w, ...legacy } = identityOf([a, b])
    const old = { id: 'pd_legacy', ...legacy, summary: '旧', firstSeenAt: 2 }
    await e.sidecar.pending.put('pd_legacy', old)
    const body = ok(await raise(e, [a, b], '用户说明'))
    expect(body.decisionId).not.toBe('pd_legacy')
    expect(await e.decisions.get('pd_legacy')).toEqual(old)
    // 项目那份彻底删掉、归属变成唯一后体检再报这一对：补齐旧条目，合进受保护的手动卡，先出现的旧条目当重复收掉，
    // 标记和用户写的说明留着
    expect(await e.store.hardDelete({ id: 'mem_a', workspacePath: SESSION_WS }, { at: PROJECT })).toBe(true)
    await e.decisions.upsert({ ...identityOf([a, b]), summary: '体检的说法' }, NOW + 1)
    const open = (await e.decisions.list()).filter(x => x.memoryIds.includes('mem_a'))
    expect(open.map(x => ({ id: x.id, via: x.via, summary: x.summary, workspaces: x.workspaces }))).toEqual([
      { id: body.decisionId, via: 'user', summary: '用户说明', workspaces: ['global', 'global'] },
    ])
  })
})

describe('失败与零写入', () => {
  async function zeroWrite(opts: EnvOpts, setup: (e: Env, a: MemoryRecord, b: MemoryRecord) => Promise<unknown>, expected: string) {
    const { counter, wrapViews } = countingViews()
    const e = env({ llm: scripted(said('keep-a')).llm, wrapViews, ...opts })
    const [a, b] = await pair(e)
    const command = await setup(e, a, b)
    const memories = await memoryTree()
    const ledger = await ledgerFiles()
    const body = await e.run((command ?? { cmd: 'raise-conflict', memories: [refOf(a), refOf(b)] }) as never)
    expect(err(body).code).toBe(expected)
    expect(await memoryTree()).toEqual(memories)
    expect(await ledgerFiles()).toEqual(ledger)
    expect(counter.requests).toBeGreaterThan(0)
    return { e, body }
  }
  const cmdWith = (memories: unknown[], note?: string) => ({ cmd: 'raise-conflict', memories, ...(note !== undefined ? { note } : {}) })

  it.each([
    ['一项', (a: MemoryRecord) => cmdWith([refOf(a)])],
    ['三项', (a: MemoryRecord, b: MemoryRecord) => cmdWith([refOf(a), refOf(b), refOf(a)])],
    ['同 id', (a: MemoryRecord) => cmdWith([refOf(a), refOf(a)])],
    ['缺 layer', (a: MemoryRecord, b: MemoryRecord) => cmdWith([{ memoryId: a.id, base: cardBase(a) }, refOf(b)])],
    ['两个作用域', (a: MemoryRecord, b: MemoryRecord) => cmdWith([refOf(a), { ...refOf(b), layer: PROJECT }])],
    ['说明 501 个码点', (a: MemoryRecord, b: MemoryRecord) => cmdWith([refOf(a), refOf(b)], 'x'.repeat(501))],
    ['说明含代理对、按码点 501 个', (a: MemoryRecord, b: MemoryRecord) => cmdWith([refOf(a), refOf(b)], '😀'.repeat(501))],
  ] as const)('参数不对（%s）：invalid-args', async (_label, make) => {
    const { counter, wrapViews } = countingViews()
    const e = env({ llm: scripted().llm, wrapViews })
    const [a, b] = await pair(e)
    const memories = await memoryTree()
    const { cmd, ...args } = make(a, b) as { cmd: string }
    const body = await e.runRaw(` ${cmd} ${JSON.stringify(args)}`)
    expect(err(body).code).toBe('invalid-args')
    expect(await memoryTree()).toEqual(memories)
    expect(await ledgerFiles()).toEqual({})
    expect(counter.requests).toBeGreaterThan(0)
  })

  it.each([
    ['500 个码点', 'x'.repeat(500)],
    ['500 个代理对（按码点 500 个）', '😀'.repeat(500)],
    ['首尾空白去掉后 500 个', `  ${'x'.repeat(500)}\n`],
  ])('说明%s：通过', async (_label, note) => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    ok(await raise(e, [a, b], note))
  })

  it('体检关闭：governance-disabled', () => zeroWrite({ governanceEnabled: false }, async () => undefined, 'governance-disabled'))
  it('子 agent：subagent-readonly', () => zeroWrite({ delegationDepth: 1 }, async () => undefined, 'subagent-readonly'))
  it('说明含高危密钥（第 130 个码点以后才出现）：secret-critical', () =>
    zeroWrite({}, async (_e, a, b) => cmdWith([refOf(a), refOf(b)], `${'说'.repeat(130)} ${FAKE_SECRET.sk}`), 'secret-critical'))
  it('没有已有卡、拿不到模型：llm-unavailable', () => zeroWrite({ llm: null }, async () => undefined, 'llm-unavailable'))
  it('内容版本不符：stale，带这一条', async () => {
    const { body } = await zeroWrite({}, async (e, a, b) => {
      await e.store.update({ id: 'mem_b' }, r => ({ ...r, content: '改过', updatedAt: NOW + 1 }))
      return cmdWith([refOf(a), refOf(b)])
    }, 'stale')
    expect(err(body).memoryIds).toEqual(['mem_b'])
  })
  it('一条已删：not-found，带这一条', async () => {
    const { body } = await zeroWrite({}, async (e, a, b) => {
      await e.store.softDelete({ id: 'mem_a' })
      return cmdWith([refOf(a), refOf(b)])
    }, 'not-found')
    expect(err(body).memoryIds).toEqual(['mem_a'])
  })
  it('一条含高危密钥：has-secret', () => zeroWrite({}, async (e, a, _b) => {
    await e.store.update({ id: 'mem_b' }, r => ({ ...r, content: `token ${FAKE_SECRET.sk}` }))
    const b = (await e.store.get('mem_b'))!
    return cmdWith([refOf(a), refOf(b)])
  }, 'has-secret'))
  it('账本有一条读不出：ledger-incomplete', () => zeroWrite({}, async () => {
    await mkdir(pendingDir(), { recursive: true })
    await writeFile(join(pendingDir(), 'pd_bad.json'), '{坏')
    return undefined
  }, 'ledger-incomplete'))
  it('账本有一条是指向不存在目标的链接：ledger-incomplete', () => zeroWrite({}, async () => {
    await mkdir(pendingDir(), { recursive: true })
    await symlink(join(pendingDir(), 'nowhere.json'), join(pendingDir(), 'pd_dangling.json'))
    return undefined
  }, 'ledger-incomplete'))
  it.skipIf(!canDenyAccess)('账本目录读不了（能建认领、列不出条目）：ledger-incomplete', async () => {
    const { counter, wrapViews } = countingViews()
    const e = env({ llm: scripted(said('keep-a')).llm, wrapViews })
    const [a, b] = await pair(e)
    await mkdir(pendingDir(), { recursive: true })
    await writeFile(join(pendingDir(), 'pd_keep.json'), JSON.stringify({ id: 'pd_keep', memoryIds: ['x', 'y'], summary: '', firstSeenAt: 1 }))
    const memories = await memoryTree()
    const ledger = await ledgerFiles()
    let body
    await chmod(pendingDir(), 0o300)
    try {
      body = await raise(e, [a, b])
    } finally {
      await chmod(pendingDir(), 0o755)
    }
    expect(err(body).code).toBe('ledger-incomplete')
    expect(await memoryTree()).toEqual(memories)
    expect(await ledgerFiles()).toEqual(ledger)
    expect(counter.requests).toBeGreaterThan(0)
  })
  it('认领内第二次列账本读不全：ledger-incomplete', () => {
    let calls = 0
    return zeroWrite({ wrapPending: wrapTable({ listChecked: async real => { calls++; const r = await real(); return calls >= 2 ? { ...r, isComplete: false } : r } }) }, async () => undefined, 'ledger-incomplete')
  })
  it('配对认领不到：claimed', () => zeroWrite({ wrapPending: wrapTable({ refuse: key => key.startsWith('pair_') }) }, async () => undefined, 'claimed'))
})

describe('补齐作用域之后的拒绝：只有补齐这一处写入', () => {
  /** 这一对的旧结清条目，没记作用域、内容改过（作废的都保留）：补齐时它是候选。 */
  async function legacyVoid(e: Env, a: MemoryRecord, b: MemoryRecord) {
    const { workspaces: _w, ...legacy } = identityOf([a, b])
    const entry: PendingDecision = { id: 'pd_legacy', ...legacy, fingerprint: 'fp-old', summary: '旧', firstSeenAt: 2, ...settled('keep-both') }
    await e.sidecar.pending.put(entry.id, entry)
    return entry
  }
  /** 拒绝之后的账本：只有那条旧条目补上了作用域。 */
  const expectOnlyFilled = async (e: Env, entry: PendingDecision) => {
    expect(Object.keys(await ledgerFiles())).toEqual(['pd_legacy.json'])
    expect(await e.decisions.getIncludingSettled('pd_legacy')).toEqual({ ...entry, workspaces: ['global', 'global'] })
  }

  it('补齐之后拿不到模型：llm-unavailable', async () => {
    const e = env({ llm: null })
    const [a, b] = await pair(e)
    const entry = await legacyVoid(e, a, b)
    expect(err(await raise(e, [a, b])).code).toBe('llm-unavailable')
    await expectOnlyFilled(e, entry)
  })

  it('补齐之后第二次列账本读不全：ledger-incomplete', async () => {
    let calls = 0
    const e = env({ llm: scripted(said('keep-a')).llm, wrapPending: wrapTable({ listChecked: async real => { const r = await real(); return ++calls === 2 ? { ...r, isComplete: false } : r } }) })
    const [a, b] = await pair(e)
    const entry = await legacyVoid(e, a, b)
    expect(err(await raise(e, [a, b])).code).toBe('ledger-incomplete')
    await expectOnlyFilled(e, entry)
  })

  it('补齐之后目标候选认领不到：claimed', async () => {
    let claims = 0
    const e = env({ llm: scripted(said('keep-a')).llm, wrapPending: wrapTable({ refuse: key => key === 'pd_legacy' && ++claims === 2 }) })
    const [a, b] = await pair(e)
    const entry = await legacyVoid(e, a, b)
    expect(err(await raise(e, [a, b])).code).toBe('claimed')
    await expectOnlyFilled(e, entry)
  })
})

describe('预读之后、认领之内两条又变了', () => {
  it.each([
    ['被改', 'stale', async (e: Env) => { await e.store.update({ id: 'mem_b' }, r => ({ ...r, content: '改过', updatedAt: NOW + 1 })) }],
    ['被删', 'not-found', async (e: Env) => { await e.store.softDelete({ id: 'mem_b' }) }],
  ] as const)('一条%s：%s，带这一条，不建条目', async (_label, code, act) => {
    let e!: Env
    e = env({ llm: scripted(said('keep-a')).llm, wrapPending: wrapTable({ claim: async key => { if (key.startsWith('pair_')) await act(e) } }) })
    const [a, b] = await pair(e)
    const body = err(await raise(e, [a, b]))
    expect(body.code).toBe(code)
    expect(body.memoryIds).toEqual(['mem_b'])
    expect(await ledgerFiles()).toEqual({})
  })
})

describe('并发（停点固定先后）', () => {
  it('同一对两个请求：第一个写入时第二个到达，回 claimed；之后再发回 existing；账本里一条', async () => {
    let e!: Env
    let second: Awaited<ReturnType<typeof raise>> | undefined
    e = env({
      llm: scripted(said('keep-a'), said('keep-a')).llm,
      wrapPending: wrapTable({
        put: async (key, value, real) => {
          await real.put(key, value)
          if (second === undefined && value.via === 'user') second = await raise(e, [(await e.store.get('mem_a'))!, (await e.store.get('mem_b'))!])
        },
      }),
    })
    const [a, b] = await pair(e)
    const first = ok(await raise(e, [a, b]))
    expect(first.raise).toBe('created')
    expect(err(second!).code).toBe('claimed')
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'existing', decisionId: first.decisionId })
    expect((await pairEntries(e)).map(x => x.id)).toEqual([first.decisionId])
  })

  it('全局和项目各有同 id 的一对：同时建时后到的回 claimed；再发各建一条，身份不混', async () => {
    let e!: Env
    let second: Awaited<ReturnType<typeof raise>> | undefined
    let projectPair!: [MemoryRecord, MemoryRecord]
    e = env({
      llm: scripted(said('keep-a'), said('keep-a')).llm,
      wrapPending: wrapTable({
        put: async (key, value, real) => {
          await real.put(key, value)
          if (second === undefined && value.via === 'user') second = await raise(e, projectPair)
        },
      }),
    })
    const [a, b] = await pair(e)
    projectPair = await pair(e, { scope: 'workspace', workspacePath: SESSION_WS })
    const first = ok(await raise(e, [a, b]))
    expect(err(second!).code).toBe('claimed')
    const again = ok(await raise(e, projectPair))
    expect(again.raise).toBe('created')
    const entries = (await allEntries(e)).filter(x => x.via === 'user').map(x => ({ id: x.id, workspaces: x.workspaces }))
    expect(entries).toEqual(expect.arrayContaining([
      { id: first.decisionId, workspaces: ['global', 'global'] },
      { id: again.decisionId, workspaces: [SESSION_WS, SESSION_WS] },
    ]))
    expect(entries).toHaveLength(2)
  })

  it('建卡写入时体检挂同一对：体检这次跳过；之后体检再报合进这张卡，标记留着', async () => {
    let e!: Env
    let report: Awaited<ReturnType<Env['decisions']['upsert']>> | undefined
    e = env({
      llm: scripted(said('keep-a')).llm,
      wrapPending: wrapTable({
        put: async (key, value, real) => {
          await real.put(key, value)
          if (report === undefined && value.via === 'user') report = await e.decisions.upsert({ ...identityOf([(await e.store.get('mem_a'))!, (await e.store.get('mem_b'))!]), summary: '体检' }, NOW)
        },
      }),
    })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b], '用户说明'))
    expect(report?.isSkipped).toBe(true)
    await e.decisions.upsert({ ...identityOf([a, b]), summary: '体检' }, NOW + 1)
    const entries = await pairEntries(e)
    expect(entries.map(x => ({ id: x.id, via: x.via, summary: x.summary }))).toEqual([{ id: body.decisionId, via: 'user', summary: '用户说明' }])
  })

  it('重开旧裁决时撤销那次裁决：撤销回 claimed；建卡之后再撤销回 not-found；账本里一条', async () => {
    let e!: Env
    let undo: Awaited<ReturnType<Env['run']>> | undefined
    e = env({
      llm: scripted(said('keep-a')).llm,
      wrapPending: wrapTable({
        put: async (key, value, real) => {
          await real.put(key, value)
          if (undo === undefined && value.via === 'user') undo = await e.run({ cmd: 'undo', decisionId: 'pd_old' })
        },
      }),
    })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_old', [a, b], settled('keep-both'))
    expect(ok(await raise(e, [a, b]))).toMatchObject({ raise: 'created', decisionId: 'pd_old' })
    expect(err(undo!).code).toBe('claimed')
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_old' })).code).toBe('not-found')
    expect((await pairEntries(e)).map(x => ({ id: x.id, via: x.via }))).toEqual([{ id: 'pd_old', via: 'user' }])
  })

  it('先在最近删除里恢复删一方裁决的败方（等同撤销，条目回到未决）、再手动建卡：回 existing，那张卡不带标记，账本里一条', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    const { entry } = await e.decisions.upsert({ ...identityOf([a, b]), summary: '体检' }, 2)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left' }))
    ok(await e.run({ cmd: 'restore', memoryId: 'mem_b', layer: GLOBAL }))
    const body = ok(await raise(e, [a, (await e.store.get('mem_b'))!]))
    expect(body).toMatchObject({ raise: 'existing', decisionId: entry.id })
    expect((await pairEntries(e)).map(x => ({ id: x.id, via: x.via, settled: x.settled }))).toEqual([{ id: entry.id, via: undefined, settled: undefined }])
  })
})

describe('说明加工成摘要', () => {
  it('疑似密钥遮住，换行和连续空白折成一个空格', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b], '第一行\n\n第二行   第三行\tpassword=hunter2hunter2'))
    expect((await e.decisions.get(body.decisionId!))?.summary).toBe('第一行 第二行 第三行 [已隐藏]')
  })

  it.each([
    ['120 个码点：原样', '中'.repeat(120), '中'.repeat(120)],
    ['121 个码点：前 119 个加截断标记', '中'.repeat(121), `${'中'.repeat(119)}…`],
    ['含代理对的按码点截', '😀'.repeat(130), `${'😀'.repeat(119)}…`],
  ])('%s', async (_label, note, summary) => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    const body = ok(await raise(e, [a, b], note))
    expect((await e.decisions.get(body.decisionId!))?.summary).toBe(summary)
  })
})

describe('条目写下之后的故障不改结果', () => {
  /** 三种写法：新建、重开仍成立的都保留、写回作废的都保留。 */
  const WAYS = [
    ['新建', async () => undefined, undefined],
    ['重开', async (e: Env, a: MemoryRecord, b: MemoryRecord) => { await putEntry(e, 'pd_old', [a, b], settled('keep-both')) }, 'pd_old'],
    ['写回', async (e: Env, a: MemoryRecord, b: MemoryRecord) => { await putEntry(e, 'pd_old', [a, b], { ...settled('keep-both'), fingerprint: 'fp-old' }) }, 'pd_old'],
  ] as const

  const expectCreated = async (e: Env, body: Awaited<ReturnType<typeof raise>>, id: string | undefined, suggestion = 'ready') => {
    const done = ok(body)
    expect(done).toMatchObject({ raise: 'created', suggestion })
    if (id !== undefined) expect(done.decisionId).toBe(id)
    expect(await e.decisions.get(done.decisionId!)).toMatchObject({ via: 'user' })
  }

  it.each(WAYS)('%s：条目认领释放时抛错，已写下的结果照常返回', async (_label, setup, id) => {
    const e = env({ llm: scripted(said('keep-a')).llm, wrapPending: wrapTable({ release: key => { if (key === 'pd_old') throw new Error('释放出错') } }) })
    const [a, b] = await pair(e)
    await setup(e, a, b)
    await expectCreated(e, await raise(e, [a, b]), id)
  })

  it.each(WAYS)('%s：配对认领释放时抛错，已写下的结果照常返回', async (_label, setup, id) => {
    const e = env({ llm: scripted(said('keep-a')).llm, wrapPending: wrapTable({ release: key => { if (key.startsWith('pair_')) throw new Error('释放出错') } }) })
    const [a, b] = await pair(e)
    await setup(e, a, b)
    await expectCreated(e, await raise(e, [a, b]), id)
  })

  it.each(WAYS)('%s：建议写入抛错，created/none', async (_label, setup, id) => {
    const e = env({ llm: scripted(said('keep-a')).llm, wrapPending: wrapTable({ put: async (key, value, real) => { if (value.suggestion !== undefined) throw new Error('写不进去'); await real.put(key, value) } }) })
    const [a, b] = await pair(e)
    await setup(e, a, b)
    await expectCreated(e, await raise(e, [a, b]), id, 'none')
  })

  it.each(WAYS)('%s：终态读取抛错，created/none', async (_label, setup, id) => {
    let isAnswered = false
    const e = env({
      llm: scripted(async () => { isAnswered = true; return said('keep-a') }).llm,
      wrapPending: wrapTable({ getChecked: async (_key, real) => { if (isAnswered) throw new Error('读不了'); return real() } }),
    })
    const [a, b] = await pair(e)
    await setup(e, a, b)
    await expectCreated(e, await raise(e, [a, b]), id, 'none')
  })

  it.each(WAYS)('%s：视图重写抛错，结果照常', async (_label, setup, id) => {
    const { counter, wrapViews } = countingViews()
    counter.fail = true
    const e = env({ llm: scripted(said('keep-a')).llm, wrapViews })
    const [a, b] = await pair(e)
    await setup(e, a, b)
    await expectCreated(e, await raise(e, [a, b]), id)
    expect(counter.requests).toBeGreaterThan(0)
  })

  /** 只收告警的日志。 */
  const collectWarnings = () => {
    const warnings: string[] = []
    return { warnings, log: { info() {}, warn: (message: string) => { warnings.push(message) }, error() {} } }
  }

  it('读借来的会话就抛错：failed，账本不动，视图照样重写；日志带调用栈，界面仍是原话', async () => {
    const { counter, wrapViews } = countingViews()
    const { warnings, log } = collectWarnings()
    const e = env({ llm: scripted(said('keep-a')).llm, wrapViews, log, contextError: new Error('会话不见了') })
    const [a, b] = await pair(e)
    const before = await ledgerFiles()
    const body = err(await raise(e, [a, b]))
    expect(body).toMatchObject({ code: 'failed', detail: '会话不见了' })
    expect(warnings).toEqual([expect.stringMatching(/没能建卡：Error: 会话不见了 +at .*gui-commands-raise-conflict\.spec\.ts:\d+/)])
    expect(await ledgerFiles()).toEqual(before)
    expect(counter.requests).toBeGreaterThan(0)
  })

  it('业务写入之前抛错：failed，账本不动，视图照样重写；日志带调用栈，界面仍是原话', async () => {
    const { counter, wrapViews } = countingViews()
    const { warnings, log } = collectWarnings()
    const e = env({ llm: scripted(said('keep-a')).llm, wrapViews, log, wrapPending: wrapTable({ listChecked: async () => { throw new Error('列不出') } }) })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_old', [a, b], settled('keep-both'))
    const before = await ledgerFiles()
    const body = err(await raise(e, [a, b]))
    expect(body).toMatchObject({ code: 'failed', detail: '列不出' })
    expect(warnings).toEqual([expect.stringMatching(/没能建卡：Error: 列不出 +at .*gui-commands-raise-conflict\.spec\.ts:\d+/)])
    expect(await ledgerFiles()).toEqual(before)
    expect(counter.requests).toBeGreaterThan(0)
  })
})

describe('仍会并存的顺序（观察现有行为，不是承诺）', () => {
  it('别的种类的「不再提醒」：手动建卡另建一条；撤销那次不再提醒后两张卡并存，没带标记的那张能进梦境；之后体检再报合进手动卡、收掉另一张', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [a, b] = await pair(e)
    await putEntry(e, 'pd_missed', [a, b], { kind: 'missed-change', ...settled('dismiss') })
    const manual = ok(await raise(e, [a, b], '用户说明')).decisionId!
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_missed' }))
    const open = await e.decisions.list()
    expect(open.map(x => ({ id: x.id, kind: x.kind, via: x.via }))).toEqual([
      { id: 'pd_missed', kind: 'missed-change', via: undefined },
      { id: manual, kind: undefined, via: 'user' },
    ])
    // 梦境「处理矛盾」一步只跳过带标记的：没带标记的那张不被跳过
    expect(isUserRaised(open[0]!)).toBe(false)
    expect((await e.store.get('mem_a'))?.status).toBe('active')
    await e.decisions.upsert({ ...identityOf([a, b]), summary: '体检' }, NOW + 1)
    expect((await e.decisions.list()).map(x => ({ id: x.id, kind: x.kind, via: x.via, summary: x.summary }))).toEqual([
      { id: manual, kind: undefined, via: 'user', summary: '用户说明' },
    ])
  })

  it('梦境方案（纠错）采纳之后手动建卡另建一条；撤销采纳后两张卡并存，手动卡的标记和说明留着', async () => {
    const e = env({ llm: scripted(said('keep-a')).llm })
    const [older, newer] = await pair(e)
    const ops = tierPlan({ runId: 'run_1', conclusion: 'c1', change: 'correct', newer, older, draft: { content: '用 pnpm（已更正）' } })!
    await e.sidecar.pending.put('pd_held', {
      id: 'pd_held', kind: 'important-pending', ...identityOf([older, newer]), summary: '梦境', firstSeenAt: 2, change: 'correct',
      dreamsHold: { runId: 'run_1', at: 1, cause: 'important', fromKind: 'conflict', conclusion: 'c1', proposal: { ops, newer: newer.id, reason: '更正', excerpts: [] } },
    })
    ok(await e.run({ cmd: 'resolve', decisionId: 'pd_held', verdict: 'adopt' }))
    const [a, b] = [(await e.store.get('mem_a'))!, (await e.store.get('mem_b'))!]
    const manual = ok(await raise(e, [a, b], '用户说明')).decisionId!
    expect(manual).not.toBe('pd_held')
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_held' }))
    const open = await e.decisions.list()
    expect(open.map(x => ({ id: x.id, kind: x.kind, via: x.via, summary: x.summary }))).toEqual([
      { id: 'pd_held', kind: 'important-pending', via: undefined, summary: '梦境' },
      { id: manual, kind: undefined, via: 'user', summary: '用户说明' },
    ])
    expect((await e.store.get('mem_a'))?.content).toBe('用 pnpm')
  })
})
