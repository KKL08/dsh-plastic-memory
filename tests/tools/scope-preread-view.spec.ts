import { chmod, copyFile, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdviceIgnoreStore, adviceFingerprint } from '../../src/governance/advice-ignores.ts'
import type { AdviceIgnore, Finding } from '../../src/governance/schema.ts'
import { resolveHealthThresholds } from '../../src/governance/health-presets.ts'
import { BLOAT_THRESHOLD } from '../../src/governance/rule-scan.ts'
import { scopeView, scoreScope } from '../../src/governance/scope-health.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeAt, scopeCacheKey, type Scope } from '../../src/scope.ts'
import { collectGlobalViews } from '../../src/gui/view-writer.ts'
import { ARCHIVE_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { executeHealth, type HealthToolDeps } from '../../src/tools/health.ts'
import { prereadScopes } from '../../src/tools/scope-preread.ts'
import { checkupEnv, findingKeys, stubModel, CHECKUP_NOW, DAY_MS, type CheckupEnv } from '../helpers/checkup-env.ts'
import { fakeExec } from '../helpers/exec.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { instructionsOf } from '../helpers/instructions.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { record } from '../helpers/record.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 两个范围各有一份同 id 的记忆、全库预读折叠时只留一份：全库体检、计分、视图对每个范围都按它自己那份算，和单查这个范围一致。
// 记忆是临时目录里真的文件，账本、视图在内存里；只在模型边界放桩。

const P = '/work/one'
const Q = '/work/two'
const R = '/work/three'
const AT_P: Scope = { kind: 'workspace', workspacePath: P }
const GLOBAL: Scope = { kind: 'global' }

const inWs = (id: string, ws: string, extra: Partial<MemoryRecord> = {}) => record({ id, scope: 'workspace', workspacePath: ws, name: `${ws} ${id}`, content: `${ws} ${id}`, ...extra })
const conflict = (memoryIds: string[], extra: Partial<Finding> = {}): Finding =>
  ({ type: 'conflict', layer: 'semantic', severity: 'warning', memoryIds, summary: '说法对不上', suggestedAction: '裁决', ...extra })

const envs: CheckupEnv[] = []
afterEach(async () => { for (const e of envs.splice(0)) await e.close() })
async function env(opts: Parameters<typeof checkupEnv>[0] = {}): Promise<CheckupEnv> {
  const e = await checkupEnv(opts)
  envs.push(e)
  return e
}

/** P 有 mem_x、mem_y；Q 有更新的 mem_x 和 mem_z：全库折叠时 mem_x 留下的是 Q 那份。 */
async function shadowedP(e: CheckupEnv): Promise<void> {
  await e.store.create(inWs('mem_x', P))
  await e.store.create(inWs('mem_y', P))
  await e.store.create(inWs('mem_x', Q, { updatedAt: 5 }))
  await e.store.create(inWs('mem_z', Q))
}

describe('全库体检把每个范围自己的那份发给模型', () => {
  it('P 的 mem_x 被 Q 更新的同 id 副本遮住：P 这一轮照样发 mem_x、mem_y，冲突挂成 P 自己的一条', async () => {
    const e = await env()
    await shadowedP(e)
    const m = stubModel({ findings: [{ type: 'conflict', ids: ['mem_x', 'mem_y'] }] })
    await e.scan({ llm: m, target: { kind: 'checkup' } })
    expect(m.calls.map(ids => [...ids].sort())).toContainEqual(['mem_x', 'mem_y'])
    const own = (await e.decisions.list()).filter(d => d.memoryIds.includes('mem_x'))
    expect(own.map(d => d.workspaces)).toEqual([[P, P]])
  })
})

/** 给一个范围写上一次体检的视图：发现原样放进去（健康分读它）。 */
async function viewWith(e: CheckupEnv, scope: Scope, findings: Finding[]): Promise<void> {
  const id = scopeCacheKey(scope)
  await e.views.put(id, { id, scannedAt: e.clock.now, scope: scope.kind === 'global' ? 'global' : scope.workspacePath, findings })
}

/** 全库计分（同 memory_health 全库的预读）和单查（同 memory_health 单查的预读）对一个范围的结论。 */
async function verdicts(e: CheckupEnv, workspaces: readonly string[], scope: Scope) {
  const all = await prereadScopes(e.deps, [GLOBAL, ...workspaces.map(scopeAt)], undefined, { isReadErrorTolerated: true })
  const single = await prereadScopes(e.deps, scope.kind === 'workspace' ? [scope, GLOBAL] : [scope], scope.kind === 'workspace' ? scope.workspacePath : undefined)
  const pick = (r: ReturnType<typeof scoreScope>) => ({ records: r.records, rule: r.ruleFindings, semantic: r.semanticFindings, score: r.health.score })
  return { all: pick(scoreScope(e.deps, all, scope, e.clock.now)), single: pick(scoreScope(e.deps, single, scope, e.clock.now)), data: all, singleData: single }
}

/** 一份副本的身份：作用域、项目、更新时间、文件。 */
const copyFacts = (r: MemoryRecord | undefined, filePath: string | undefined) =>
  r === undefined ? undefined : { scope: r.scope, workspacePath: r.workspacePath, updatedAt: r.updatedAt, filePath }

/**
 * 参照：单查 S 的预读里折叠的那份（resolveLiveFirst 以 S 的路径为提示，同 main 单查的取法，不经过按范围取副本），
 * 每个 id 取哪份。拿它比全库和单查两边的范围视图，取法写错时两边一起错也拦得住。
 */
function expectViewsMatchSingleCollapse(scope: Scope, all: Parameters<typeof scopeView>[0], single: Parameters<typeof scopeView>[0]) {
  const expected = new Map([...single.byId.keys()].map(id => [id, copyFacts(single.byId.get(id), single.filePaths.get(id))]))
  for (const data of [all, single]) {
    const view = scopeView(data, scope)
    expect(new Map([...expected.keys()].map(id => [id, copyFacts(view.byId.get(id), view.filePaths.get(id))]))).toEqual(expected)
  }
}

/** 把一份记忆文件在同一目录里再放一份（同范围两份同 id）。 */
async function duplicateFile(e: CheckupEnv, id: string, at: Scope): Promise<void> {
  const file = (await e.store.locate(id, at))!.filePath
  await copyFile(file, join(dirname(file), `${id}-copy.md`))
}

/** 各种数据形态：建好记忆，返回参与全库计分的项目。各范围都缓存一条涉及 mem_x 的表述不清，验语义发现的取舍。 */
const SHAPES: Array<[string, (e: CheckupEnv) => Promise<string[]>]> = [
  ['P、Q 同 id，Q 较新', async (e) => {
    await shadowedP(e)
    return [P, Q]
  }],
  ['全局、P 同 id，全局较新', async (e) => {
    await e.store.create(record({ id: 'mem_x', updatedAt: 5 }))
    await e.store.create(inWs('mem_x', P))
    await e.store.create(inWs('mem_y', P))
    return [P]
  }],
  ['全局、P 同 id，P 较新', async (e) => {
    await e.store.create(record({ id: 'mem_x' }))
    await e.store.create(inWs('mem_x', P, { updatedAt: 5 }))
    await e.store.create(inWs('mem_y', P))
    return [P]
  }],
  ['全局、P 同 id，updatedAt 相同', async (e) => {
    await e.store.create(record({ id: 'mem_x', updatedAt: 3 }))
    await e.store.create(inWs('mem_x', P, { updatedAt: 3 }))
    await e.store.create(inWs('mem_y', P))
    return [P]
  }],
  ['同范围两份', async (e) => {
    await e.store.create(inWs('mem_x', P))
    await e.store.create(inWs('mem_y', P))
    await duplicateFile(e, 'mem_x', AT_P)
    return [P]
  }],
  ['在用和归档并存：P 的 mem_x 已删、Q 的在用，P 的 mem_y 取代 mem_x', async (e) => {
    await e.store.create(inWs('mem_x', P, { updatedAt: 9 }))
    await e.store.create(inWs('mem_y', P, { supersedes: ['mem_x'] }))
    await e.store.create(inWs('mem_x', Q, { updatedAt: 5 }))
    expect(await e.store.softDelete({ id: 'mem_x', workspacePath: P }, { at: AT_P, now: 9 })).toBe(true)
    return [P, Q]
  }],
  ['全局那份在用、P 那份已删但更新', async (e) => {
    await e.store.create(record({ id: 'mem_x', updatedAt: 1 }))
    await e.store.create(inWs('mem_x', P, { updatedAt: 9 }))
    await e.store.create(inWs('mem_y', P))
    expect(await e.store.softDelete({ id: 'mem_x', workspacePath: P }, { at: AT_P, now: 9 })).toBe(true)
    return [P]
  }],
  ['P 的 mem_x 被 Q 遮住，取代只剩归档的项目 R 里的旧记录', async (e) => {
    await e.store.create(inWs('mem_old', R, { status: 'superseded' }))
    await e.store.create(inWs('mem_x', P, { supersedes: ['mem_old'] }))
    await e.store.create(inWs('mem_y', P))
    await e.store.create(inWs('mem_x', Q, { updatedAt: 5 }))
    return [P, Q]
  }],
]

/** 按名字取一种数据形态。 */
const shape = (name: string) => SHAPES.find(([n]) => n === name)![1]

describe('全库计分和单查同一个范围，结论一样', () => {
  for (const [name, build] of SHAPES) {
    it(`${name}：每个范围的记录、规则发现、语义发现、健康分都和单查相同，取的副本和单查折叠的一样`, async () => {
      const e = await env()
      const workspaces = await build(e)
      const scopes = [GLOBAL, ...workspaces.map(scopeAt)]
      for (const scope of scopes) await viewWith(e, scope, [{ ...conflict(['mem_x']), type: 'unclear' }])
      for (const scope of scopes) {
        const { all, single, data, singleData } = await verdicts(e, workspaces, scope)
        expect(all).toEqual(single)
        expectViewsMatchSingleCollapse(scope, data, singleData)
      }
    })
  }

  it('P 的 mem_x 被 Q 遮住、取代只剩归档的旧记录：全库计分里 P 不报 orphan', async () => {
    const e = await env()
    const workspaces = await shape('P 的 mem_x 被 Q 遮住，取代只剩归档的项目 R 里的旧记录')(e)
    const { all } = await verdicts(e, workspaces, AT_P)
    expect(all.rule.filter(f => f.type === 'orphan')).toEqual([])
  })

  it('全局、P 同 id、全局较新：P 的视图取全局那份，全库和单查都按它算', async () => {
    const e = await env()
    const workspaces = await shape('全局、P 同 id，全局较新')(e)
    const { all, single, data } = await verdicts(e, workspaces, AT_P)
    expect(scopeView(data, AT_P).byId.get('mem_x')!.scope).toBe('global')
    expect(all.records.map(r => r.id)).toEqual(['mem_y'])
    expect(all).toEqual(single)
  })

  it('全局、P 同 id、updatedAt 相同：P 的视图取 P 那份，和单查 P 折叠的一样', async () => {
    const e = await env()
    const workspaces = await shape('全局、P 同 id，updatedAt 相同')(e)
    const { all, single, data, singleData } = await verdicts(e, workspaces, AT_P)
    expect(scopeView(data, AT_P).byId.get('mem_x')!.scope).toBe('workspace')
    expect(singleData.byId.get('mem_x')!.scope).toBe('workspace')
    expect(all.records.map(r => r.id).sort()).toEqual(['mem_x', 'mem_y'])
    expect(all).toEqual(single)
  })

  it('同范围两份同 id：P 只算一份，同 id 副本的目录说明照旧', async () => {
    const e = await env()
    const workspaces = await shape('同范围两份')(e)
    const { all, data } = await verdicts(e, workspaces, AT_P)
    expect(all.records.map(r => r.id).sort()).toEqual(['mem_x', 'mem_y'])
    expect(data.directoryNotes.filter(n => n.code === 'duplicate-id').map(n => n.text.includes('mem_x'))).toEqual([true])
  })
})

it('同一个项目有两个目录、各有一份同 id：标准目录那份删了、另一份还在用，已删的那份不单列进最近删除', async () => {
  const e = await env()
  await e.store.create(inWs('mem_x', P, { content: '改名目录里的' }))
  const [standard, renamed, away] = [dirOf(e, P), join(e.memoryRoot, 'my-project'), join(e.root, 'away')]
  await rename(standard, renamed)
  // 改名目录一时不在，这期间又存了一份同 id 的，落在另建的标准目录里
  await rename(renamed, away)
  await e.store.create(inWs('mem_x', P, { content: '标准目录里的' }))
  await rename(away, renamed)
  await e.store.softDelete({ id: 'mem_x', workspacePath: P }, { at: AT_P })

  const data = await prereadScopes(e.deps, [AT_P], P)
  expect([...data.byId.values()].map(r => [r.id, r.status])).toEqual([['mem_x', 'active']])
  // 按项目彻底删除、恢复定位到的都是在用的那份：单列出来的已删行点了会删错
  expect(data.shadowedDeleted).toEqual([])
})

/** memory_health 的依赖：会话在 ws（缺省没有当前项目）。 */
function healthDeps(e: CheckupEnv, ws?: string): HealthToolDeps {
  return {
    store: e.store, registry: e.deps.registry, decisions: e.decisions, cache: e.views, checkups: e.checkups,
    thresholds: resolveHealthThresholds('normal'), host: { contextOf: async () => ({ workspacePath: ws }) }, now: () => e.clock.now,
  }
}
async function healthAll(e: CheckupEnv) {
  const r = await executeHealth({ scope: 'all' }, healthDeps(e), fakeExec())
  if (r.kind !== 'checkup') throw new Error(`expected checkup, got ${r.kind}`)
  return r
}
const hang = async (e: CheckupEnv, memoryIds: string[], workspaces: string[]) =>
  (await e.decisions.upsert({ memoryIds, summary: `${workspaces.join('+')} 的冲突`, fingerprint: `fp-${workspaces.join('+')}`, workspaces }, e.clock.now)).entry
const dirOf = (e: CheckupEnv, ws: string) => join(e.memoryRoot, workspaceDirName(ws))

describe('跨作用域冲突聚合按成员记下的作用域认副本', () => {
  /** 全局 mem_g 和 P 的 mem_x、Q 的 mem_x 各挂一条冲突，但 Q 现在没有 mem_x（只有 mem_q）。 */
  async function qLostCopy(e: CheckupEnv) {
    await e.store.create(record({ id: 'mem_g' }))
    await e.store.create(inWs('mem_x', P))
    await e.store.create(inWs('mem_q', Q))
    return [await hang(e, ['mem_g', 'mem_x'], ['global', P]), await hang(e, ['mem_g', 'mem_x'], ['global', Q])]
  }

  it('Q 读全了、没有 mem_x：Q 那条不算一方，聚合里只剩一个项目，不列', async () => {
    const e = await env()
    await qLostCopy(e)
    expect((await healthAll(e)).crossLayerConflicts).toEqual([])
  })

  it('Q 有读不出的文件：缺的那份可能就在里面，照旧按 id 认，聚合列出 P、Q', async () => {
    const e = await env()
    const [p, q] = await qLostCopy(e)
    await writeFile(join(dirOf(e, Q), 'broken.md'), '---\nname: [\n---\n正文\n')
    expect((await healthAll(e)).crossLayerConflicts).toEqual([{ globalId: 'mem_g', workspaces: [P, Q], decisionIds: [p!.id, q!.id] }])
  })

  it.skipIf(!canDenyAccess)('Q 读得出、但归档目录读不了（这个范围这次没读全）：照旧按 id 认，聚合列出 P、Q', async () => {
    const e = await env()
    const [p, q] = await qLostCopy(e)
    await e.store.create(inWs('mem_gone', Q))
    expect(await e.store.softDelete({ id: 'mem_gone', workspacePath: Q }, { at: scopeAt(Q), now: CHECKUP_NOW })).toBe(true)
    const archive = join(dirOf(e, Q), ARCHIVE_DIR)
    await chmod(archive, 0o000)
    try {
      expect((await healthAll(e)).crossLayerConflicts).toEqual([{ globalId: 'mem_g', workspaces: [P, Q], decisionIds: [p!.id, q!.id] }])
    } finally {
      await chmod(archive, 0o755)
    }
  })

  it.skipIf(!canDenyAccess)('Q 的记忆目录读不了：照旧按 id 认，聚合列出 P、Q', async () => {
    const e = await env()
    const [p, q] = await qLostCopy(e)
    await chmod(dirOf(e, Q), 0o000)
    try {
      expect((await healthAll(e)).crossLayerConflicts).toEqual([{ globalId: 'mem_g', workspaces: [P, Q], decisionIds: [p!.id, q!.id] }])
    } finally {
      await chmod(dirOf(e, Q), 0o755)
    }
  })
})

describe('全库体检认「暂时读不到」的成员按它自己那份', () => {
  it('P 的 mem_x 读到了（过期、不进这次检查）、折叠留下的是 Q 那份：P 的 mem_x 不算暂时读不到，上次关于它的发现不再沿用', async () => {
    const e = await env()
    await e.store.create(inWs('mem_x', P, { validTo: CHECKUP_NOW + DAY_MS }))
    await e.store.create(inWs('mem_y', P))
    await e.store.create(inWs('mem_w', P))
    await e.store.create(inWs('mem_x', Q, { updatedAt: 5 }))
    const m = stubModel({ findings: [{ type: 'unclear', ids: ['mem_x'] }] })
    await e.scan({ llm: m, target: { kind: 'scope', scope: AT_P }, currentWorkspace: P })
    expect(findingKeys(await e.view(AT_P))).toEqual(['unclear:mem_x'])
    // P 的归档目录读不了：P 这次没读全，顶层的 mem_x 照样读到
    expect(await e.store.softDelete({ id: 'mem_w', workspacePath: P }, { at: AT_P, now: CHECKUP_NOW })).toBe(true)
    const archive = join(dirOf(e, P), ARCHIVE_DIR)
    await chmod(archive, 0o000)
    try {
      e.clock.now += 2 * DAY_MS
      await e.scan({ llm: m, target: { kind: 'checkup' } })
      expect(findingKeys(await e.view(AT_P))).not.toContain('unclear:mem_x')
    } finally {
      await chmod(archive, 0o755)
    }
  })
})

/** 视图写出（界面）的预读和四个视图；ignores 给了就顺带清已忽略。 */
function views(e: CheckupEnv, ignores?: AdviceIgnoreStore) {
  return collectGlobalViews({ store: e.store, decisions: e.decisions, cache: e.views, ...(ignores !== undefined ? { ignores } : {}), registry: e.deps.registry, memoryRoot: e.memoryRoot, now: () => e.clock.now })
}
const copyOf = async (e: CheckupEnv, id: string, at: Scope) => (await e.store.locate(id, at))!

describe('视图写出清已忽略：读到的同 id 副本没有一份对得上才清', () => {
  it('忽略的是 P 那份，Q 有同 id、更新的副本：视图写出后这条忽略还在；内容在每份里都对不上的忽略照样清掉', async () => {
    const e = await env()
    await shadowedP(e)
    const ignores = new AdviceIgnoreStore(new InMemoryKvTable<AdviceIgnore>())
    const pX = (await copyOf(e, 'mem_x', AT_P)).record
    const own = await ignores.ignore('unclear', [pX], e.clock.now)
    await ignores.ignore('bloat', [{ ...pX, content: '改之前的内容' }], e.clock.now)
    await views(e, ignores)
    expect(await ignores.list()).toEqual([own])
  })
})

describe('界面视图按每个范围自己那份', () => {
  it('P 的冲突计进 P 的健康层；P 的建议卡显示 P 那份的内容和文件', async () => {
    const e = await env()
    await shadowedP(e)
    await viewWith(e, AT_P, [conflict(['mem_x', 'mem_y']), { ...conflict(['mem_x']), type: 'unclear' }])
    await hang(e, ['mem_x', 'mem_y'], [P, P])
    const v = await views(e)
    const layer = v.health.layers.find(l => l.layer.kind === 'workspace' && l.layer.workspacePath === P)!
    expect(layer.issues).toContainEqual({ type: 'conflict', count: 1 })
    const pX = await copyOf(e, 'mem_x', AT_P)
    const advice = v.pending.items.filter(i => i.kind === 'advice' && i.type === 'unclear')
    expect(advice.map(i => i.kind === 'advice' ? i.memories.map(m => [m.content, m.filePath]) : [])).toEqual([[[pX.record.content, pX.filePath]]])
  })

  const secretCards = async (e: CheckupEnv) => (await views(e)).pending.items.flatMap(i => i.kind === 'secret' ? [[i.memory.workspacePath, i.memory.id, i.memory.filePath]] : [])

  it('P 含密钥、Q 有同 id 更新的不含密钥的一份：待处理里有 P 这条的密钥卡', async () => {
    const e = await env()
    await e.store.create(inWs('mem_x', P, { content: `key ${FAKE_SECRET.sk}` }))
    await e.store.create(inWs('mem_x', Q, { updatedAt: 5 }))
    expect(await secretCards(e)).toEqual([[P, 'mem_x', (await copyOf(e, 'mem_x', AT_P)).filePath]])
  })

  it('P、Q 的同 id 都含密钥：待处理里有两张密钥卡', async () => {
    const e = await env()
    await e.store.create(inWs('mem_x', P, { content: `key ${FAKE_SECRET.sk}` }))
    await e.store.create(inWs('mem_x', Q, { content: `key ${FAKE_SECRET.github}`, updatedAt: 5 }))
    expect((await secretCards(e)).map(c => c[0]).sort()).toEqual([P, Q])
  })
})

describe('全库体检清规则条的冲突按每个范围自己那份认成员', () => {
  it('P 对 P 指令文件规则的冲突、成员是 P 的 mem_x（被 Q 更新的同 id 遮住）：规则不在了，全库体检把它清掉', async () => {
    let rules = '用 npm'
    const e = await env({ instructions: instructionsOf({ [P]: () => rules }) })
    await e.store.create(inWs('mem_x', P, { content: '用 pnpm' }))
    await e.store.create(inWs('mem_y', P))
    await e.store.create(inWs('mem_x', Q, { updatedAt: 5 }))
    const m = stubModel({ findings: [{ type: 'conflict', ids: ['mem_x'], rule: 'R1' }] })
    await e.scan({ llm: m, target: { kind: 'scope', scope: AT_P }, currentWorkspace: P })
    expect((await e.decisions.list()).map(d => [d.kind, d.workspaces])).toEqual([['rule-conflict', [P]]])
    rules = '用 yarn'
    m.findings = []
    e.clock.now += 1000
    await e.scan({ llm: m, target: { kind: 'checkup' } })
    expect(await e.decisions.list()).toEqual([])
  })
})

describe('全库体检清规则条的冲突按每个范围自己那份认成员（规则不变）', () => {
  it('规则还在，P 的 mem_x 改过后这一批对它不再报、对另一条同样被遮住的记忆报了别的规则冲突：mem_x 对 R1 的条目清掉，新的一条挂上', async () => {
    const e = await env({ instructions: instructionsOf({ [P]: '用 npm\n\n提交前跑测试' }) })
    await e.store.create(inWs('mem_x', P, { content: '用 pnpm' }))
    await e.store.create(inWs('mem_w', P, { content: '提交前不用跑测试' }))
    await e.store.create(inWs('mem_y', P))
    await e.store.create(inWs('mem_x', Q, { updatedAt: 9 }))
    await e.store.create(inWs('mem_w', Q, { updatedAt: 9 }))
    const m = stubModel({ findings: [{ type: 'conflict', ids: ['mem_x'], rule: 'R1' }] })
    await e.scan({ llm: m, target: { kind: 'scope', scope: AT_P }, currentWorkspace: P })
    expect((await e.decisions.list()).map(d => [d.kind, d.memoryIds, d.workspaces])).toEqual([['rule-conflict', ['mem_x'], [P]]])
    // P 的 mem_x 改过（仍比 Q 那份旧），这一批重发、一起检查过 mem_x 而没再报
    await e.store.update({ id: 'mem_x', workspacePath: P }, cur => ({ ...cur, content: '用 pnpm 或 npm', updatedAt: 7 }), AT_P)
    m.findings = [{ type: 'conflict', ids: ['mem_w'], rule: 'R2' }]
    e.clock.now += 1000
    await e.scan({ llm: m, target: { kind: 'checkup' } })
    expect((await e.decisions.list()).map(d => [d.kind, d.memoryIds, d.workspaces])).toEqual([['rule-conflict', ['mem_w'], [P]]])
  })
})

describe('memory_health 单查项目时的全局密钥告警不变', () => {
  it('全局 mem_s 含密钥、较旧，P 的 mem_s 不含、较新：单查 P 的全局密钥告警是 0', async () => {
    const e = await env()
    await e.store.create(record({ id: 'mem_s', content: `key ${FAKE_SECRET.sk}`, updatedAt: 1 }))
    await e.store.create(inWs('mem_s', P, { updatedAt: 9 }))
    const r = await executeHealth({}, healthDeps(e, P), fakeExec())
    if (r.kind !== 'single') throw new Error(`expected single, got ${r.kind}`)
    expect(r.globalSecretAlert).toBe(0)
  })
})

describe('同 id 几份副本的建议忽略：这次读到的任一份指纹对得上，这条建议就算已忽略', () => {
  const LONG = 'x'.repeat(BLOAT_THRESHOLD + 1)
  /** 待处理里 mem_x 的超长建议卡：每张卡上各记忆所在的项目。 */
  const bloatCards = async (e: CheckupEnv, ignores: AdviceIgnoreStore) => (await views(e, ignores)).pending.items
    .flatMap(i => i.kind === 'advice' && i.type === 'bloat' ? [i.memories.map(m => m.workspacePath)] : [])
  /** 照界面的做法忽略：记下卡上那一份。 */
  const ignoreCard = async (e: CheckupEnv, ignores: AdviceIgnoreStore) => {
    const [[ws]] = await bloatCards(e, ignores) as [[string]]
    await ignores.ignore('bloat', [(await copyOf(e, 'mem_x', scopeAt(ws))).record], e.clock.now)
  }
  /** 从忽略表读出记下的是哪个项目那份：按指纹比对 P、Q 两份。 */
  const recordedIn = async (e: CheckupEnv, ignores: AdviceIgnoreStore) => {
    const [entry] = await ignores.list()
    const hits = []
    for (const ws of [P, Q]) if (adviceFingerprint((await copyOf(e, 'mem_x', scopeAt(ws))).record) === entry!.fingerprints[0]) hits.push(ws)
    expect(hits).toHaveLength(1)
    return hits[0]!
  }
  /** 某一层（ws 不给是全局层）列在已忽略里的建议。 */
  const ignoredIn = async (e: CheckupEnv, ignores: AdviceIgnoreStore, ws: string | undefined) =>
    (await views(e, ignores)).health.layers.find(l => ws === undefined ? l.layer.kind === 'global' : l.layer.kind === 'workspace' && l.layer.workspacePath === ws)!.ignored.map(i => `${i.type}:${i.memories.map(m => m.id).join(',')}`)
  /** P、Q 各一份内容不同的超长 mem_x，忽略一次。 */
  const twoCopiesIgnored = async () => {
    const e = await env()
    await e.store.create(inWs('mem_x', P, { content: LONG }))
    await e.store.create(inWs('mem_x', Q, { content: `${LONG}z`, updatedAt: 5 }))
    const ignores = new AdviceIgnoreStore(new InMemoryKvTable<AdviceIgnore>())
    await ignoreCard(e, ignores)
    return { e, ignores }
  }
  const editCopy = (e: CheckupEnv, ws: string) =>
    e.store.update({ id: 'mem_x', workspacePath: ws }, cur => ({ ...cur, content: `${LONG}改过`, updatedAt: 7 }), scopeAt(ws))

  it('两份内容相同：忽略一次，两个项目都不再提示，刷新几次也不来回跳', async () => {
    const e = await env()
    for (const ws of [P, Q]) await e.store.create(inWs('mem_x', ws, { name: '同一份', content: LONG }))
    const ignores = new AdviceIgnoreStore(new InMemoryKvTable<AdviceIgnore>())
    expect(await bloatCards(e, ignores)).toHaveLength(1)
    await ignoreCard(e, ignores)
    for (let i = 0; i < 3; i++) {
      expect(await bloatCards(e, ignores)).toEqual([])
      expect(await ignores.list()).toHaveLength(1)
    }
  })

  it('两份内容不同：忽略一次，两份都压住，两个项目的健康层都把它列在已忽略里', async () => {
    const { e, ignores } = await twoCopiesIgnored()
    expect(await bloatCards(e, ignores)).toEqual([])
    expect(await ignoredIn(e, ignores, P)).toEqual(['bloat:mem_x'])
    expect(await ignoredIn(e, ignores, Q)).toEqual(['bloat:mem_x'])
  })

  it('忽略之后改没记下的那一份：记下的那份还对得上，仍然压住', async () => {
    const { e, ignores } = await twoCopiesIgnored()
    const recorded = await recordedIn(e, ignores)
    await editCopy(e, recorded === P ? Q : P)
    expect(await bloatCards(e, ignores)).toEqual([])
    expect(await ignores.list()).toHaveLength(1)
  })

  it('忽略之后改记下的那一份：P、Q 两个项目的建议都重新出现', async () => {
    const { e, ignores } = await twoCopiesIgnored()
    await editCopy(e, await recordedIn(e, ignores))
    expect(await bloatCards(e, ignores)).toHaveLength(1)
    expect(await ignoredIn(e, ignores, P)).toEqual([])
    expect(await ignoredIn(e, ignores, Q)).toEqual([])
  })

  it('只有一份副本、忽略之后改了内容：建议重新出现', async () => {
    const e = await env()
    await e.store.create(inWs('mem_x', P, { content: LONG }))
    const ignores = new AdviceIgnoreStore(new InMemoryKvTable<AdviceIgnore>())
    await ignoreCard(e, ignores)
    expect(await bloatCards(e, ignores)).toEqual([])
    await editCopy(e, P)
    expect(await bloatCards(e, ignores)).toEqual([[P]])
  })

  it('记下的是 P 那份，全局另有同 id、同内容、更新的一份：视图写出后这条忽略还在，P 的视图取到的那份（全局那份）的建议算已忽略', async () => {
    const e = await env()
    await e.store.create(inWs('mem_x', P, { name: '同一份', content: LONG, updatedAt: 1 }))
    await e.store.create(record({ id: 'mem_x', name: '同一份', content: LONG, updatedAt: 3 }))
    const ignores = new AdviceIgnoreStore(new InMemoryKvTable<AdviceIgnore>())
    const entry = await ignores.ignore('bloat', [(await copyOf(e, 'mem_x', AT_P)).record], e.clock.now)
    // P 的视图取的是全局那份（较新），这条建议出在全局层
    for (let i = 0; i < 2; i++) {
      expect(await bloatCards(e, ignores)).toEqual([])
      expect(await ignoredIn(e, ignores, undefined)).toEqual(['bloat:mem_x'])
      expect(await ignores.list()).toEqual([entry])
    }
  })

  it('同一个项目里两份同 id、内容不同，记下的是较旧、没被取中的那份：视图写出后这条忽略还在，这条建议算已忽略', async () => {
    const e = await env()
    await e.store.create(inWs('mem_x', P, { content: LONG, updatedAt: 2 }))
    const { record: older, filePath } = await copyOf(e, 'mem_x', AT_P)
    const olderText = await readFile(filePath, 'utf8')
    await e.store.update({ id: 'mem_x', workspacePath: P }, cur => ({ ...cur, content: `${LONG}新`, updatedAt: 5 }), AT_P)
    await writeFile(join(dirOf(e, P), 'mem_x-copy.md'), olderText)
    expect((await copyOf(e, 'mem_x', AT_P)).record.content).toBe(`${LONG}新`)
    const ignores = new AdviceIgnoreStore(new InMemoryKvTable<AdviceIgnore>())
    const entry = await ignores.ignore('bloat', [older], e.clock.now)
    for (let i = 0; i < 2; i++) {
      expect(await bloatCards(e, ignores)).toEqual([])
      expect(await ignores.list()).toEqual([entry])
    }
  })

  it('某个范围有读不出的文件：指纹已对不上的忽略先不清，文件修好、读全之后才清', async () => {
    const e = await env()
    await e.store.create(inWs('mem_x', P, { content: LONG }))
    const ignores = new AdviceIgnoreStore(new InMemoryKvTable<AdviceIgnore>())
    const stale = await ignores.ignore('bloat', [{ ...(await copyOf(e, 'mem_x', AT_P)).record, content: '改之前的内容' }], e.clock.now)
    const broken = join(dirOf(e, Q), 'broken.md')
    await e.store.create(inWs('mem_q', Q))
    await writeFile(broken, '---\nname: [\n---\n正文\n')
    await views(e, ignores)
    expect(await ignores.list()).toEqual([stale])
    await rm(broken)
    await views(e, ignores)
    expect(await ignores.list()).toEqual([])
  })
})
