import { describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { versionPlan } from '../../src/governance/changeset-plans.ts'
import { basisOf } from '../../src/governance/changeset.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { tierPlan } from '../../src/governance/dreams-tiers.ts'
import { SEVERITY_BY_TYPE, resolveVerdictsOf, type DreamsHold, type PendingDecision } from '../../src/governance/schema.ts'
import { GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_VIEW_VERSION, healthViewSchema, isAwaitingDecision, libraryViewSchema, PENDING_LEVEL_OF_KIND, pendingItemScopes, pendingViewSchema, type MemoryCommandResult, type PendingItem, type PendingView } from '../../src/gui/contract.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { scopeCacheKey } from '../../src/scope.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { OTHER_WS, SESSION_WS, env, err, memoryTree, ok, registry, root, type EnvOpts } from '../helpers/gui-command-env.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { collectGlobalViews } from '../../src/gui/view-writer.ts'

// 「重要、等你定」（记忆梦境核实过、交给用户的一对）在处理视图里的样子，界面 resolve 命令收采纳（adopt），
// 以及账本读不全时待处理视图带上的标记。真实临时目录 + 账本，经 refresh-views 走写视图的整条路，断言视图、账本和记忆文件的终态。

type Env = ReturnType<typeof env>
type Held = Extract<PendingItem, { kind: 'important-pending' }>
const ws = (workspacePath: string) => ({ kind: 'workspace' as const, workspacePath })

async function create(e: Env, id: string, partial: Partial<MemoryRecord> = {}): Promise<MemoryRecord> {
  await e.store.create(record({ id, name: `${id} 的名称`, content: `${id} 的正文`, createdAt: 1, updatedAt: 1, lastConfirmedAt: e.clock.now, ...partial }))
  const scope = partial.workspacePath === undefined ? { kind: 'global' as const } : ws(partial.workspacePath)
  return (await e.store.get(id, scope))!
}

type Proposal = NonNullable<DreamsHold['proposal']>
const labelOf = (r: MemoryRecord) => (r.scope === 'global' ? 'global' : r.workspacePath!)

interface HoldOpts {
  id?: string
  fromKind?: DreamsHold['fromKind']
  /** 有方案时按改动性质生成（并成版本或纠错）；locked 没有方案。 */
  change?: 'state-change' | 'correct'
  cause?: DreamsHold['cause']
  summary?: string
  reason?: string
  excerpts?: Proposal['excerpts']
  olderBoundNote?: string
  olderBoundAt?: number
  draft?: { content: string; name?: string; summary?: string }
  /** 覆盖方案的操作（不标准的形状）。 */
  ops?: (entry: { older: MemoryRecord; newer: MemoryRecord }) => Proposal['ops']
  firstSeenAt?: number
  /** 去掉 workspaces：成员身份定不了。 */
  isUnlocated?: true
}

/** 直接预置一条账本条目（同记忆梦境写下的样子）：older 是旧的一方，newer 是较新的一方。 */
async function hold(e: Env, older: MemoryRecord, newer: MemoryRecord, opts: HoldOpts = {}): Promise<PendingDecision> {
  const cause = opts.cause ?? (opts.change === undefined ? 'locked' : 'important')
  const id = opts.id ?? 'dec_held'
  const ops = opts.ops?.({ older, newer })
    ?? (opts.change === undefined ? undefined
      : tierPlan({ runId: 'run_1', conclusion: 'c1', change: opts.change, newer, older, draft: opts.draft ?? { content: `${older.content}（改正）` } }))
  const entry: PendingDecision = {
    id, kind: 'important-pending', memoryIds: [older.id, newer.id], summary: opts.summary ?? '端口前后说法不同', firstSeenAt: opts.firstSeenAt ?? 5,
    ...(opts.isUnlocated ? {} : { workspaces: [labelOf(older), labelOf(newer)] }),
    fingerprint: conflictFingerprint([older, newer]),
    ...(opts.change !== undefined ? { change: opts.change } : {}),
    dreamsHold: {
      runId: 'run_1', at: 1, cause, fromKind: opts.fromKind ?? 'conflict', conclusion: 'c1',
      ...(ops === undefined ? {} : {
        proposal: {
          ops, newer: newer.id, reason: opts.reason ?? '后一条是在改端口之后记下的',
          excerpts: opts.excerpts ?? [{ sessionId: 'sess-a', seq: 3, speaker: 'user', text: '端口改成 8200 了' }, { sessionId: 'sess-a', seq: 4, speaker: 'tool', text: 'listening on 8200' }],
          ...(opts.olderBoundNote !== undefined ? { olderBoundNote: opts.olderBoundNote } : {}),
          ...(opts.olderBoundAt !== undefined ? { olderBoundAt: opts.olderBoundAt } : {}),
        },
      }),
    },
  }
  await e.sidecar.pending.put(id, entry)
  return entry
}

/** 不标准的五种方案形状：缺改动性质、空操作、多条操作、没有组号、目标不是成员。 */
const NONSTANDARD_SHAPES: Array<[string, (h: HoldOpts) => HoldOpts]> = [
  ['缺改动性质', h => ({ ...h, change: undefined, cause: 'important', ops: ({ older, newer }) => versionPlan({ id: 'g-v', current: newer, old: older, group: 'g' }) })],
  ['空操作', h => ({ ...h, ops: () => [] })],
  ['多条操作', h => ({ ...h, ops: ({ older, newer }) => [...versionPlan({ id: 'g-v', current: newer, old: older, group: 'g' }), ...versionPlan({ id: 'g-w', current: newer, old: older, group: 'g' })] })],
  ['没有组号', h => ({ ...h, ops: ({ older, newer }) => versionPlan({ id: 'g-v', current: newer, old: older }) })],
  ['目标不是成员', h => ({ ...h, ops: ({ newer }) => versionPlan({ id: 'g-v', current: newer, old: record({ id: 'mem_stranger' }), group: 'g' }) })],
]

async function pendingView(e: Env): Promise<PendingView> {
  ok(await e.run({ cmd: 'refresh-views' }))
  return pendingViewSchema.parse(await e.readView('pending'))
}
const heldOf = (view: PendingView, id = 'dec_held'): Held | undefined =>
  view.items.find((i): i is Held => i.kind === 'important-pending' && i.decisionId === id)

/** 一对全局记忆：旧的 8100、新的 8200。 */
async function pair(e: Env, partial: Partial<MemoryRecord> = {}) {
  return [
    await create(e, 'mem_old', { name: '旧端口', content: '服务监听 8100', createdAt: 1, ...partial }),
    await create(e, 'mem_new', { name: '新端口', content: '服务监听 8200', createdAt: 2, ...partial }),
  ] as const
}

describe('处理视图：「重要、等你定」出卡', () => {
  it('四种实际出现的组合各出一张卡：字段齐，能用的裁决就是条目按种类允许的那些，摘录只有说话方、文字和第几个会话', async () => {
    const e = env()
    const [o1, n1] = await pair(e)
    const [o2, n2] = [await create(e, 'mem_o2', { content: '用 npm', createdAt: 1 }), await create(e, 'mem_n2', { content: '用 pnpm', createdAt: 2 })]
    const [o3, n3] = [await create(e, 'mem_o3'), await create(e, 'mem_n3')]
    const [o4, n4] = [await create(e, 'mem_o4'), await create(e, 'mem_n4')]
    const version = await hold(e, o1, n1, { id: 'd1', change: 'state-change', fromKind: 'conflict', olderBoundNote: '旧的那条没写事实时间，按出处时间算' })
    const correct = await hold(e, o2, n2, { id: 'd2', change: 'correct', fromKind: 'missed-change', draft: { content: '统一用 pnpm', name: '包管理器', summary: '现在用 pnpm' } })
    const lockedConflict = await hold(e, o3, n3, { id: 'd3', fromKind: 'conflict' })
    const lockedMissed = await hold(e, o4, n4, { id: 'd4', fromKind: 'missed-change' })

    const view = await pendingView(e)
    expect(heldOf(view, 'd1')).toEqual({
      kind: 'important-pending', level: 'your-call', decisionId: 'd1', firstSeenAt: 5, summary: '端口前后说法不同',
      left: expect.objectContaining({ id: 'mem_old' }), right: expect.objectContaining({ id: 'mem_new' }),
      fromKind: 'conflict', cause: 'important', verdicts: [...resolveVerdictsOf(version)], scopes: [{ kind: 'global' }],
      proposal: {
        change: 'state-change', newerId: 'mem_new', reason: '后一条是在改端口之后记下的',
        excerpts: [{ speaker: 'user', text: '端口改成 8200 了', sessionIndex: 0 }, { speaker: 'tool', text: 'listening on 8200', sessionIndex: 0 }],
        olderBoundNote: '旧的那条没写事实时间，按出处时间算',
      },
    })
    expect(heldOf(view, 'd1')!.verdicts[0]).toBe('adopt')
    expect(heldOf(view, 'd2')).toMatchObject({
      fromKind: 'missed-change', cause: 'important', verdicts: [...resolveVerdictsOf(correct)],
      proposal: { change: 'correct', newerId: 'mem_n2', draft: { targetId: 'mem_o2', content: '统一用 pnpm', name: '包管理器', summary: '现在用 pnpm' } },
    })
    expect(heldOf(view, 'd3')).toMatchObject({ fromKind: 'conflict', cause: 'locked', verdicts: [...resolveVerdictsOf(lockedConflict)] })
    expect(heldOf(view, 'd3')!.verdicts).not.toContain('adopt')
    expect(heldOf(view, 'd3')).not.toHaveProperty('proposal')
    expect(heldOf(view, 'd4')).toMatchObject({ fromKind: 'missed-change', cause: 'locked', verdicts: [...resolveVerdictsOf(lockedMissed)] })
    expect(heldOf(view, 'd1')!.proposal).not.toHaveProperty('draft')
    expect(JSON.stringify(view)).not.toContain('sess-a')
    // 写出的原始视图（schema 解析前）同样不带会话 id 和事件序号
    const raw = JSON.stringify(await e.readView('pending'))
    expect(raw).not.toContain('sess-a')
    expect(raw).not.toContain('"seq"')
  })

  it('纠错方案只给补丁里出现的字段，不出现的不当成清空', async () => {
    const e = env()
    const [o, n] = await pair(e)
    await hold(e, o, n, { change: 'correct', draft: { content: '服务监听 8200' } })
    const draft = heldOf(await pendingView(e))!.proposal!.draft!
    expect(draft).toEqual({ targetId: 'mem_old', content: '服务监听 8200' })
  })

  it('排在读不出的文件之后、横向冲突之前，和它们一样归「需处理」', async () => {
    const e = env()
    const [o, n] = await pair(e)
    const [a, b] = [await create(e, 'mem_a'), await create(e, 'mem_b')]
    await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '互相矛盾', fingerprint: conflictFingerprint([a, b]) }, 1)
    await hold(e, o, n, { change: 'state-change' })
    const broken = await create(e, 'mem_broken')
    await writeFile((await e.store.locate(broken.id, { kind: 'global' }))!.filePath, '---\nname: [坏了\n---\n正文\n')

    const view = await pendingView(e)
    expect(view.items.filter(i => i.kind !== 'advice').map(i => [i.level, i.kind])).toEqual([
      ['your-call', 'unreadable-file'], ['your-call', 'important-pending'], ['your-call', 'conflict-horizontal'],
    ])
    expect(view.dot).toBe('amber')
  })

  it('只有它时左栏圆点琥珀，同时有密钥时红', async () => {
    const e = env()
    const [o, n] = await pair(e)
    await hold(e, o, n, { change: 'state-change' })
    const onlyHeld = await pendingView(e)
    expect(onlyHeld.items.filter(i => i.kind !== 'advice').map(i => i.kind)).toEqual(['important-pending'])
    expect(onlyHeld.dot).toBe('amber')
    await create(e, 'mem_secret', { content: `token ${FAKE_SECRET.github}` })
    expect((await pendingView(e)).dot).toBe('red')
  })

  it('「算不算待处理」的口径认它，读不出的文件也算', () => {
    expect(isAwaitingDecision({ level: PENDING_LEVEL_OF_KIND['important-pending'] })).toBe(true)
    expect(isAwaitingDecision({ level: PENDING_LEVEL_OF_KIND['unreadable-file'] })).toBe(true)
  })

  it('没有记忆梦境留的东西（dreamsHold）的条目不出卡', async () => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, { change: 'state-change' })
    const { dreamsHold: _hold, ...bare } = entry
    await e.sidecar.pending.put(entry.id, bare)
    expect(heldOf(await pendingView(e))).toBeUndefined()
  })

  it('成员按账本记下的作用域认：同 id 在别的作用域也有一份时，卡上是记下的那一份；条目归成员所在的范围', async () => {
    const e = env()
    const older = await create(e, 'mem_x', { scope: 'workspace', workspacePath: SESSION_WS, content: '项目里的 X', createdAt: 1 })
    const newer = await create(e, 'mem_y', { scope: 'workspace', workspacePath: OTHER_WS, createdAt: 2 })
    await hold(e, older, newer, { change: 'state-change' })
    await e.store.create(record({ id: 'mem_x', name: '全局那份', content: '全局的 X', scope: 'global', createdAt: 3, updatedAt: 3, lastConfirmedAt: e.clock.now }))

    const item = heldOf(await pendingView(e))!
    expect(item.left).toMatchObject({ id: 'mem_x', scope: 'workspace', workspacePath: SESSION_WS, content: '项目里的 X' })
    expect(item.scopes).toEqual([ws(SESSION_WS), ws(OTHER_WS)])
    expect(pendingItemScopes(item)).toEqual([ws(SESSION_WS), ws(OTHER_WS)])
  })

  it.each(NONSTANDARD_SHAPES)('方案不标准（%s）：不给方案、没有采纳，直接裁决照常，整份视图照常解析', async (_name, shape) => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, shape({ change: 'state-change' }))
    const item = heldOf(await pendingView(e))!
    expect(item).not.toHaveProperty('proposal')
    expect(item.hasUnshownProposal).toBe(true)
    expect(item.verdicts).toEqual(resolveVerdictsOf(entry).filter(v => v !== 'adopt'))
  })

  it('一个成员读不到：那一方为空、标出读不到，只能忽略；两个都读不到时仍归所属范围', async () => {
    const e = env()
    const older = await create(e, 'mem_x', { scope: 'workspace', workspacePath: SESSION_WS, createdAt: 1 })
    const newer = await create(e, 'mem_y', { scope: 'workspace', workspacePath: SESSION_WS, createdAt: 2 })
    await hold(e, older, newer, { change: 'state-change' })
    const fileOf = async (id: string) => (await e.store.locate(id, ws(SESSION_WS)))!.filePath
    await rm(await fileOf('mem_x'))
    const one = heldOf(await pendingView(e))!
    expect(one).toMatchObject({ left: null, right: { id: 'mem_y' }, isMemberUnlocated: true, verdicts: ['dismiss'] })
    expect(one.proposal).toBeDefined()

    await rm(await fileOf('mem_y'))
    const both = heldOf(await pendingView(e))!
    expect(both).toMatchObject({ left: null, right: null, verdicts: ['dismiss'] })
    expect(pendingItemScopes(both)).toEqual([ws(SESSION_WS)])
  })

  it('成员身份定不了（条目缺作用域）：两方都为空、只能忽略，不猜范围，只在「全部」里', async () => {
    const e = env()
    const [o, n] = await pair(e)
    await hold(e, o, n, { change: 'state-change', isUnlocated: true })
    const unlocated = heldOf(await pendingView(e))!
    expect(unlocated).toMatchObject({ left: null, right: null, isMemberUnlocated: true, verdicts: ['dismiss'], scopes: [] })
  })

  it('卡上记忆的自定义类型也进类型显示名表', async () => {
    const e = env()
    const [o, n] = await pair(e, { type: 'team-ritual' })
    await hold(e, o, n)
    expect((await pendingView(e)).typeLabels).toHaveProperty('team-ritual')
  })

  it('摘要、理由、摘录、旧版说明、改写稿出视图前按卡片口径遮盖密钥，其余文字原样（尖括号、标记字符不转义）', async () => {
    const e = env()
    const [o, n] = await pair(e)
    const secret = FAKE_SECRET.github
    await hold(e, o, n, {
      change: 'correct', summary: `摘要 ${secret} <b>`, reason: `理由 ${secret} **粗**`, olderBoundNote: `说明 ${secret}`,
      excerpts: [{ sessionId: 's', seq: 1, speaker: 'user', text: `原话 ${secret} <script>` }],
      draft: { content: `正文 ${secret}`, name: '名称', summary: `摘要 ${secret}` },
    })
    const item = heldOf(await pendingView(e))!
    expect(JSON.stringify(item)).not.toContain(secret)
    expect(item.summary).toBe('摘要 [已隐藏] <b>')
    expect(item.proposal).toMatchObject({
      reason: '理由 [已隐藏] **粗**', olderBoundNote: '说明 [已隐藏]', excerpts: [{ speaker: 'user', text: '原话 [已隐藏] <script>' }],
      draft: { content: '正文 [已隐藏]', name: '名称', summary: '摘要 [已隐藏]' },
    })
  })

  it('摘录带上事件时刻；同一条目里按会话第一次出现的先后编号（A、B、A 记成 0、1、0），不带会话 id 和序号', async () => {
    const e = env()
    const [o, n] = await pair(e)
    await hold(e, o, n, {
      change: 'state-change',
      excerpts: [
        { sessionId: 'sess-a', seq: 3, speaker: 'user', text: '端口改成 8200 了', at: 1_700_000_000_000 },
        { sessionId: 'sess-b', seq: 9, speaker: 'tool', text: 'listening on 8200' },
        { sessionId: 'sess-a', seq: 4, speaker: 'user', text: '旧的停了', at: 1_700_000_060_000 },
      ],
    })
    // 在 schema 解析之前查写出的原始视图：schema 会剥掉多出的键，解析后再查拦不住出口带出会话 id 和序号
    ok(await e.run({ cmd: 'refresh-views' }))
    const raw = await e.readView('pending') as { items: Array<{ decisionId?: string; proposal?: { excerpts: unknown[] } }> }
    expect(raw.items.find(i => i.decisionId === 'dec_held')!.proposal!.excerpts).toEqual([
      { speaker: 'user', text: '端口改成 8200 了', at: 1_700_000_000_000, sessionIndex: 0 },
      { speaker: 'tool', text: 'listening on 8200', sessionIndex: 1 },
      { speaker: 'user', text: '旧的停了', at: 1_700_000_060_000, sessionIndex: 0 },
    ])
  })

  it('旧的一方用出处时间当上限：视图带上限的时刻（olderBoundAt），不带整句；旧条目里存成整句的照原样带出', async () => {
    const e = env()
    const [o1, n1] = await pair(e)
    const [o2, n2] = [await create(e, 'mem_o2'), await create(e, 'mem_n2')]
    await hold(e, o1, n1, { id: 'd1', change: 'state-change', olderBoundAt: 1_700_000_000_000 })
    await hold(e, o2, n2, { id: 'd2', change: 'state-change', olderBoundNote: '没填事实时间，出处显示最晚2025-03-01已经说过' })
    const view = await pendingView(e)
    expect(heldOf(view, 'd1')!.proposal).toMatchObject({ olderBoundAt: 1_700_000_000_000 })
    expect(heldOf(view, 'd1')!.proposal).not.toHaveProperty('olderBoundNote')
    expect(heldOf(view, 'd2')!.proposal).toMatchObject({ olderBoundNote: '没填事实时间，出处显示最晚2025-03-01已经说过' })
    expect(heldOf(view, 'd2')!.proposal).not.toHaveProperty('olderBoundAt')
  })

  it.each([
    ['负数', -5], ['零', 0], ['超出日期范围', 1e20], ['字符串', '昨天'], ['null', null],
  ])('账本里出处上限的时刻是坏值（%s）：当作没有，条目照常读出、照常出卡', async (_label, bad) => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, { change: 'state-change', olderBoundAt: 1_700_000_000_000 })
    const file = join(root, STATE_DIR, 'pending', `${entry.id}.json`)
    const raw = JSON.parse(await readFile(file, 'utf8'))
    raw.dreamsHold.proposal.olderBoundAt = bad
    await writeFile(file, JSON.stringify(raw))
    const got = await e.decisions.get(entry.id)
    expect(got?.dreamsHold?.proposal).toMatchObject({ newer: 'mem_new' })
    expect(got!.dreamsHold!.proposal!.olderBoundAt).toBeUndefined()
    const item = heldOf(await pendingView(e))!
    expect(item.proposal).toMatchObject({ change: 'state-change' })
    expect(item.proposal).not.toHaveProperty('olderBoundAt')
  })

  it.each([
    ['负数', -5], ['零', 0], ['超出日期范围', 1e20], ['字符串', '昨天'], ['null', null],
  ])('账本里摘录的时刻是坏值（%s）：当作没有，条目照常读出、照常出卡', async (_label, bad) => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, { change: 'state-change' })
    const file = join(root, STATE_DIR, 'pending', `${entry.id}.json`)
    const raw = JSON.parse(await readFile(file, 'utf8'))
    raw.dreamsHold.proposal.excerpts[0].at = bad
    await writeFile(file, JSON.stringify(raw))
    const got = await e.decisions.get(entry.id)
    expect(got?.dreamsHold?.proposal?.excerpts[0]).toEqual({ sessionId: 'sess-a', seq: 3, speaker: 'user', text: '端口改成 8200 了' })
    expect(heldOf(await pendingView(e))!.proposal!.excerpts[0]).toEqual({ speaker: 'user', text: '端口改成 8200 了', sessionIndex: 0 })
  })

  it('视图版本是 27，同一份视图里多出的可选键被忽略', async () => {
    expect(GUI_VIEW_VERSION).toBe(27)
    const e = env()
    const view = await pendingView(e)
    expect(view.version).toBe(27)
    expect(pendingViewSchema.parse({ ...view, someFutureKey: 1 })).toEqual(view)
  })
})

describe('处理视图：账本读不全', () => {
  it('账本里有一个解析不了的条目文件：待处理视图标出读不全，读到的条目照常出卡', async () => {
    const e = env()
    const [o, n] = await pair(e)
    await hold(e, o, n, { change: 'state-change' })
    expect(await pendingView(e)).not.toHaveProperty('isIncomplete')
    await writeFile(join(root, STATE_DIR, 'pending', 'broken.json'), '{坏的')
    const view = await pendingView(e)
    expect(view.isIncomplete).toBe(true)
    expect(heldOf(view)).toBeDefined()
  })

  it.skipIf(!canDenyAccess)('账本目录读不了：按读不全写出，0 条也不当成读全了', async () => {
    const e = env()
    await pair(e)
    const dir = join(root, STATE_DIR, 'pending')
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o000)
    try {
      const view = await pendingView(e)
      expect(view.isIncomplete).toBe(true)
      expect(view.items.filter(i => 'decisionId' in i)).toEqual([])
      // 圆点按读到的条目定：读不全且一条都没读到时不亮
      expect(view.dot).toBe('none')
    } finally { await chmod(dir, 0o755) }
  })

  it('读账本抛错：其它视图照常生成，待处理按空条目加读不全写出，并记一条日志；盘上原本没有健康视图时这一轮也不写', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const wrap: EnvOpts['wrapPending'] = table => ({ ...bindAll(table), listChecked: async () => { throw new Error('账本读坏了') } })
    const e = env({ wrapPending: wrap })
    const [o, n] = await pair(e)
    await hold(e, o, n, { change: 'state-change' })
    const view = await pendingView(e)
    expect(view.isIncomplete).toBe(true)
    expect(view.items.filter(i => 'decisionId' in i)).toEqual([])
    expect(libraryViewSchema.parse(await e.readView('library')).layers.length).toBeGreaterThan(0)
    await expect(readFile(join(root, GUI_VIEW_DIR, GUI_VIEW_FILES.health))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('待决账本读取失败'), expect.any(Error))
    warn.mockRestore()
  })
  it('读账本抛错的那一轮不重写健康视图：盘上保留按读全的账本算的那份（带未处理冲突的扣分），待处理照常按读不全写出', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let isBroken = false
    const wrap: EnvOpts['wrapPending'] = table => ({ ...bindAll(table), listChecked: async () => { if (isBroken) throw new Error('账本读坏了'); return table.listChecked!() } })
    const e = env({ wrapPending: wrap })
    const [o, n] = await pair(e)
    await e.decisions.upsert({ memoryIds: [o.id, n.id], workspaces: ['global', 'global'], summary: '端口矛盾', fingerprint: conflictFingerprint([o, n]) }, 1)
    const key = scopeCacheKey({ kind: 'global' })
    await e.cache.put(key, { id: key, scannedAt: e.clock.now - 1000, scope: 'global', findings: [
      { type: 'conflict', layer: 'semantic', severity: SEVERITY_BY_TYPE.conflict, memoryIds: [o.id, n.id], summary: '端口矛盾', suggestedAction: '' },
    ] })
    ok(await e.run({ cmd: 'refresh-views' }))
    const healthFile = join(root, GUI_VIEW_DIR, GUI_VIEW_FILES.health)
    const before = await readFile(healthFile)
    const globalLayer = healthViewSchema.parse(JSON.parse(before.toString('utf8'))).layers.find(l => l.layer.kind === 'global')!
    expect(globalLayer.issues.map(i => i.type)).toContain('conflict')
    expect(globalLayer.score).toBeLessThan(100)

    isBroken = true
    e.clock.now += 60_000
    ok(await e.run({ cmd: 'refresh-views' }))
    expect((await readFile(healthFile)).equals(before)).toBe(true)
    expect(pendingViewSchema.parse(await e.readView('pending')).isIncomplete).toBe(true)
    warn.mockRestore()
  })

  it('账本整个列不出（逐条列举和带完整性的列举都抛同一个错）：收集视图只列一次账本，待处理按空条目加读不全写出，其它视图照常', async () => {
    const warn = vi.fn()
    const boom = new Error('账本读坏了')
    let isBroken = false
    let reads = 0
    const wrap: EnvOpts['wrapPending'] = table => ({
      ...bindAll(table),
      list: async () => { reads += 1; if (isBroken) throw boom; return table.list() },
      listChecked: async () => { reads += 1; if (isBroken) throw boom; return table.listChecked!() },
    })
    const e = env({ wrapPending: wrap })
    const [o, n] = await pair(e)
    await hold(e, o, n, { change: 'state-change' })
    isBroken = true
    reads = 0
    const views = await collectGlobalViews({
      store: e.store, decisions: e.decisions, cache: e.cache, snapshots: e.snapshots, checkups: e.checkups, autoCheckups: e.autoCheckups,
      registry, memoryRoot: root, now: () => e.clock.now, log: { info() {}, warn, error() {} },
    })
    const view = pendingViewSchema.parse(views.pending)
    expect(view.isIncomplete).toBe(true)
    expect(view.items.filter(i => 'decisionId' in i)).toEqual([])
    expect(libraryViewSchema.parse(views.library).layers.length).toBeGreaterThan(0)
    expect(healthViewSchema.safeParse(views.health).success).toBe(true)
    expect(reads).toBe(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('待决账本读取失败'), boom)
  })
})

/** 表的方法绑在原对象上（展开后单独替换其中一个）。 */
function bindAll<T extends object>(table: T): T {
  const out: Record<string, unknown> = {}
  let proto: object | null = table
  while (proto !== null && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      const value = (table as Record<string, unknown>)[key]
      if (key !== 'constructor' && typeof value === 'function' && !(key in out)) out[key] = (value as (...a: unknown[]) => unknown).bind(table)
    }
    proto = Object.getPrototypeOf(proto) as object | null
  }
  return out as T
}

describe('resolve 命令：采纳记忆梦境的方案', () => {
  it('并成版本的方案：采纳后旧的一条并进较新那条，结果不带快照号；撤销后条目回到「重要、等你定」、方案还在', async () => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, { change: 'state-change' })
    const r = ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'adopt' }))
    expect(r).not.toHaveProperty('snapshotId')
    expect((await e.store.get('mem_old'))?.status).not.toBe('active')
    expect(await e.decisions.get(entry.id)).toBeUndefined()
    expect(heldOf(await pendingView(e))).toBeUndefined()

    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect((await e.store.get('mem_old'))?.status).toBe('active')
    expect(await e.decisions.get(entry.id)).toMatchObject({ kind: 'important-pending', dreamsHold: entry.dreamsHold })
    expect(heldOf(await pendingView(e))).toMatchObject({ proposal: { change: 'state-change' } })
  })

  it('并成版本的方案：旧的一条是软删（进最近删除），之前改过它的已结清撤销记录留着', async () => {
    const e = env()
    const [o] = await pair(e)
    // 先有一次整理所选改过旧的那条（带逐操作回执，留作撤销）
    await e.decisions.addChangeRun('pd_x', { kind: 'edit', summary: '一条', workspaces: ['global'], memoryIds: [o.id] }, 'batch-edited', e.clock.now)
    const op = { id: 'o-x', kind: 'edit' as const, memoryId: o.id, scopeKey: 'global', basis: [basisOf(o)], patch: { summary: '改过的摘要' }, expect: { summary: o.summary } }
    await applyChangeset([op], { entryId: 'pd_x', by: 'user', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: { info() {}, warn() {}, error() {} } })
    await e.store.writeSection(() => e.decisions.finishChangeRun('pd_x', { writes: [], workspaces: ['global'] }))
    const [older, newer] = [(await e.store.get('mem_old'))!, (await e.store.get('mem_new'))!]
    const entry = await hold(e, older, newer, { change: 'state-change' })
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'adopt' }))
    expect((await e.store.get('mem_old'))?.status).toBe('deleted')
    expect((await e.decisions.listSettled()).map(d => d.id)).toContain('pd_x')
  })

  it('纠错的方案：采纳后旧的一条改写成方案里的内容', async () => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, { change: 'correct', fromKind: 'missed-change', draft: { content: '服务监听 8200', name: '端口' } })
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'adopt' }))
    expect(await e.store.get('mem_old')).toMatchObject({ content: '服务监听 8200', name: '端口' })
  })

  it('方案的依据已变：回 stale 带服务端那句话，条目和记忆文件都不动', async () => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, { change: 'state-change' })
    await e.store.updateIfLive({ id: 'mem_new' }, r => ({ ...r, content: '服务监听 9000' }))
    const tree = await memoryTree()
    const r = err(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'adopt' }))
    expect(r.code).toBe('stale')
    expect(r.detail).toBe('梦境方案的依据已失效，保留条目，请重新体检。')
    expect(await e.decisions.get(entry.id)).toEqual(entry)
    expect(await memoryTree()).toEqual(tree)
  })

  it.each(NONSTANDARD_SHAPES)('方案不标准（%s）：采纳回 stale，记忆文件和账本条目文件逐字节不变', async (_name, shape) => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, shape({ change: 'state-change' }))
    const ledgerFile = join(root, STATE_DIR, 'pending', `${entry.id}.json`)
    const [tree, ledgerBytes] = [await memoryTree(), await readFile(ledgerFile)]
    const r = err(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'adopt' }))
    expect(r.code).toBe('stale')
    expect(await memoryTree()).toEqual(tree)
    expect((await readFile(ledgerFile)).equals(ledgerBytes)).toBe(true)
  })

  it('锁定通知（没有方案）和别的种类发 adopt 都被拒，条目不动', async () => {
    const e = env()
    const [o, n] = await pair(e)
    const locked = await hold(e, o, n)
    expect(err(await e.run({ cmd: 'resolve', decisionId: locked.id, verdict: 'adopt' })).code).toBe('invalid-args')
    expect(await e.decisions.get(locked.id)).toEqual(locked)
    const [a, b] = [await create(e, 'mem_a'), await create(e, 'mem_b')]
    const conflict = (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint([a, b]) }, 1)).entry
    expect(err(await e.run({ cmd: 'resolve', decisionId: conflict.id, verdict: 'adopt' })).code).toBe('invalid-args')
  })

  it('成员在别的项目：先回跨项目确认，带上许可重发后照常采纳', async () => {
    const e = env()
    const older = await create(e, 'mem_x', { scope: 'workspace', workspacePath: OTHER_WS, createdAt: 1 })
    const newer = await create(e, 'mem_y', { scope: 'workspace', workspacePath: OTHER_WS, createdAt: 2 })
    const entry = await hold(e, older, newer, { change: 'state-change' })
    const first = err(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'adopt' }))
    expect(first.code).toBe('cross-workspace')
    expect(await e.decisions.get(entry.id)).toEqual(entry)
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'adopt', allowCrossWorkspace: true }))
    expect(await e.decisions.get(entry.id)).toBeUndefined()
  })

  it('条目正被别处处理时回 claimed，已被处理后回 not-found', async () => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, { change: 'state-change' })
    const busy = await e.decisions.withClaim(entry.id, () => e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'adopt' }))
    expect(busy.isClaimed).toBe(true)
    expect(err((busy as { value: MemoryCommandResult }).value).code).toBe('claimed')
    ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'dismiss' }))
    expect(err(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'adopt' })).code).toBe('not-found')
  })

  it('补建议、采纳建议对它仍然拒绝；按要求生成不带两条的依据版本时拒绝', async () => {
    const e = env()
    const [o, n] = await pair(e)
    const entry = await hold(e, o, n, { change: 'state-change' })
    expect(err(await e.run({ cmd: 'suggest', decisionId: entry.id })).code).toBe('invalid-args')
    expect(err(await e.run({ cmd: 'draft-proposal', decisionId: entry.id, request: '合并', bases: [] } as never)).code).toBe('invalid-args')
    expect(err(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: 'sg' })).code).toBe('invalid-args')
    expect(await e.decisions.get(entry.id)).toEqual(entry)
  })
})
