import { describe, expect, it } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { copyKey, scanContentFingerprint } from '../../src/governance/changeset.ts'
import { globalDefaultFingerprint } from '../../src/governance/rule-exceptions.ts'
import type { DefaultProject, PendingDecision } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import { env, err, ok, NOW, root } from '../helpers/gui-command-env.ts'
import { cardBase, createMemory } from '../helpers/held.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { noInstructions } from '../helpers/instructions.ts'

// 「几个项目另有规定」卡的「保留」和撤销：真实临时目录（记忆文件 + .state 账本），只认卡上这一版；撤销认具体哪一次保留

type Env = ReturnType<typeof env>
const A = '/tmp/pm-gd-a'
const B = '/tmp/pm-gd-b'
const D = '/tmp/pm-gd-d'
const CARD = 'pd_card'

const projects = (ws: readonly string[]): DefaultProject[] => ws.map(workspace => ({ workspace, counterparts: [{ kind: 'memory', quote: '' }], moreCount: 0 }))
/** 全局记忆 g 的卡条目：成员扫描指纹按 g 此刻算（可另给）。 */
function cardOf(g: MemoryRecord, ws: readonly string[] = [A, B], fp = scanContentFingerprint(g)): PendingDecision {
  return {
    id: CARD, kind: 'global-default', memoryIds: [g.id], summary: '另有规定', firstSeenAt: 1, workspaces: ['global'],
    fingerprint: globalDefaultFingerprint(fp, ws), memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: g.id })]: fp }, defaultProjects: projects(ws),
  }
}
async function setup() {
  const e = env()
  const g = await createMemory(e, 'mem_g', { content: '注释用中文' })
  const card = cardOf(g)
  await e.sidecar.pending.put(card.id, card)
  return { e, g, card }
}
const keep = (e: Env, card: PendingDecision, g: MemoryRecord, extra: Record<string, unknown> = {}) =>
  e.run({ cmd: 'resolve', decisionId: card.id, verdict: 'dismiss', keep: { cardFingerprint: card.fingerprint!, base: cardBase(g) }, ...extra } as never)
const undo = (e: Env, keepId?: string) => e.run({ cmd: 'undo', decisionId: CARD, ...(keepId !== undefined ? { keepId } : {}) } as never)
const entryOf = (e: Env) => e.decisions.getIncludingSettled(CARD)

describe('保留', () => {
  it('成功：条目结清为忽略，记下卡上的项目、全局记忆此刻的扫描指纹和这一次的身份；结果带同一个身份', async () => {
    const { e, g, card } = await setup()
    const body = ok(await keep(e, card, g))
    const entry = (await entryOf(e))!
    expect(entry.settled).toEqual({ verdict: 'dismiss', at: NOW, kept: { workspaces: [A, B], fingerprint: scanContentFingerprint(g), keepId: body.keepId } })
    expect(body).toMatchObject({ cmd: 'resolve', decisionId: CARD })
    expect(body.keepId).toEqual(expect.any(String))
    // 除结清信息外条目一字不改
    const { settled: _settled, ...rest } = entry
    expect(rest).toEqual(card)
  })

  it.each([
    ['卡指纹对不上', async (s: Awaited<ReturnType<typeof setup>>) => keep(s.e, { ...s.card, fingerprint: 'other' }, s.g)],
    ['卡加载之后全局记忆被改过', async (s: Awaited<ReturnType<typeof setup>>) => {
      await s.e.store.update(s.g, r => ({ ...r, content: '改了', updatedAt: r.updatedAt + 1 }), { kind: 'global' })
      return keep(s.e, s.card, s.g)
    }],
    ['全局记忆在卡挂出之后被改过（卡上的版本对，扫描指纹和卡上记的不同）', async (s: Awaited<ReturnType<typeof setup>>) => {
      const changed = (await s.e.store.update(s.g, r => ({ ...r, content: '改了', updatedAt: r.updatedAt + 1 }), { kind: 'global' }))!
      return keep(s.e, s.card, changed)
    }],
    ['全局记忆已软删', async (s: Awaited<ReturnType<typeof setup>>) => {
      await s.e.store.softDelete(s.g, { at: { kind: 'global' } })
      return keep(s.e, s.card, s.g)
    }],
  ])('%s：回 stale，账本不变', async (_name, act) => {
    const s = await setup()
    const before = await entryOf(s.e)
    const body = err(await act(s))
    expect(body.code).toBe('stale')
    expect(await entryOf(s.e)).toEqual(before)
  })

  it('全局记忆只有编辑版本变了（扫描指纹没变）：回 stale，账本不变', async () => {
    const s = await setup()
    // 标签不进扫描指纹，进编辑版本
    const retagged = (await s.e.store.update(s.g, r => ({ ...r, tags: ['新标签'], updatedAt: r.updatedAt + 1 }), { kind: 'global' }))!
    expect(scanContentFingerprint(retagged)).toBe(scanContentFingerprint(s.g))
    expect(err(await keep(s.e, s.card, s.g)).code).toBe('stale')
    // 版本时刻对得上、内容摘要对不上：同样不认
    expect(err(await keep(s.e, s.card, s.g, { keep: { cardFingerprint: s.card.fingerprint!, base: { ...cardBase(retagged), digest: cardBase(s.g).digest } } })).code).toBe('stale')
    expect(await entryOf(s.e)).toEqual(s.card)
  })

  it('全局记忆在认领和写锁之内才读：读之前两份认领都已拿到、锁已进，读完才出锁', async () => {
    const events: string[] = []
    class Spied extends InMemoryKvTable<PendingDecision> {
      override async claim(key: string) {
        const release = await super.claim(key)
        events.push(`认领 ${key.startsWith('pair_') ? '配对' : key}`)
        return release
      }
    }
    const table = new Spied()
    const store = new PendingDecisionsStore(table, {
      run: async fn => { events.push('进锁'); try { return await fn() } finally { events.push('出锁') } },
      isExclusive: () => true,
    })
    const g = { id: 'mem_g', name: 'n', content: 'x', summary: '', type: 'fact', tags: [], status: 'active', updatedAt: 1, scope: 'global' } as unknown as MemoryRecord
    const card = cardOf(g)
    await table.put(card.id, card)
    const r = await store.keepGlobalDefault(CARD, { cardFingerprint: card.fingerprint!, base: cardBase(g) }, async () => { events.push('读全局记忆'); return g }, NOW, () => {})
    expect(r.kind).toBe('kept')
    const at = (name: string) => events.indexOf(name)
    expect(at('读全局记忆')).toBeGreaterThan(at('认领 配对'))
    expect(at('读全局记忆')).toBeGreaterThan(at(`认领 ${CARD}`))
    expect(at('读全局记忆')).toBeGreaterThan(at('进锁'))
    expect(at('读全局记忆')).toBeLessThan(events.lastIndexOf('出锁'))
    expect(at('认领 配对')).toBeGreaterThanOrEqual(0)
  })

  it('同 id 只有项目副本、全局那份不在：回 stale，账本不变', async () => {
    const e = env()
    const g = await createMemory(e, 'mem_g', { content: '注释用中文' })
    const card = cardOf(g)
    await e.sidecar.pending.put(card.id, card)
    const project = await createMemory(e, 'mem_g', { content: '注释用中文', scope: 'workspace', workspacePath: A })
    await e.store.softDelete(g, { at: { kind: 'global' } })
    expect(err(await keep(e, card, project)).code).toBe('stale')
    expect(await entryOf(e)).toEqual(card)
  })

  it('另一个标签页已经保留过：回 stale（条目已不在待处理），保留记录不变', async () => {
    const { e, g, card } = await setup()
    ok(await keep(e, card, g))
    const after = await entryOf(e)
    expect(err(await keep(e, card, g)).code).toBe('stale')
    expect(await entryOf(e)).toEqual(after)
  })

  it('条目正被别处认领：回 claimed，账本不变', async () => {
    const { e, g, card } = await setup()
    const release = await e.decisions.hold(CARD)
    expect(err(await keep(e, card, g)).code).toBe('claimed')
    await release!()
    expect(await entryOf(e)).toEqual(card)
  })

  it('进锁之后发现写锁不是跨进程互斥：回 lock-unavailable，什么都不写', async () => {
    const table = new InMemoryKvTable<PendingDecision>()
    const store = new PendingDecisionsStore(table, { run: fn => fn(), isExclusive: () => false })
    const g = { id: 'mem_g', status: 'active', updatedAt: 1 } as MemoryRecord
    const card = cardOf({ ...g, content: 'x', name: 'n', summary: '', type: 'fact', tags: [] } as unknown as MemoryRecord)
    await table.put(card.id, card)
    const r = await store.keepGlobalDefault(CARD, { cardFingerprint: card.fingerprint!, base: { updatedAt: 1, digest: 'd' } }, async () => undefined, NOW, () => {})
    expect(r).toEqual({ kind: 'lock-unavailable' })
    expect(await table.get(CARD)).toEqual(card)
  })
})

describe('磁盘上手改过的卡条目', () => {
  it('条目文件多一个不认识的字段：整表算没读全，「保留」不认它，文件原样不被重写', async () => {
    const { e, g, card } = await setup()
    const file = join(root, '.state', 'pending', `${card.id}.json`)
    const text = JSON.stringify({ ...card, userMemo: '别丢' })
    await writeFile(file, text)
    expect((await e.decisions.listAllChecked()).isComplete).toBe(false)
    expect(err(await keep(e, card, g)).code).toBe('stale')
    expect(await readFile(file, 'utf8')).toBe(text)
  })

  it.each([
    ['结清信息里多一个不认识的字段', (c: PendingDecision) => ({ ...c, settled: { ...c.settled, receipts: [] } })],
    ['缺卡指纹', (c: PendingDecision) => { const { fingerprint: _, ...rest } = c; return rest }],
  ])('保留过的条目文件%s：整表算没读全，账本读不出，撤销不认它，文件原样不被重写', async (_name, edit) => {
    const { e, g, card } = await setup()
    const { keepId } = ok(await keep(e, card, g))
    const file = join(root, '.state', 'pending', `${card.id}.json`)
    const text = JSON.stringify(edit((await e.decisions.getIncludingSettled(card.id))!))
    await writeFile(file, text)
    expect((await e.decisions.listAllChecked()).isComplete).toBe(false)
    expect(await e.decisions.readGlobalDefaultLedger()).toBeUndefined()
    expect((await undo(e, keepId)).ok).toBe(false)
    expect(await readFile(file, 'utf8')).toBe(text)
  })
})

describe('撤销保留', () => {
  it('带对的身份：条目回到未决，保留信息随结清一起去掉，记忆文件不动', async () => {
    const { e, g, card } = await setup()
    const { keepId } = ok(await keep(e, card, g))
    const before = await e.store.get(g.id, { kind: 'global' })
    ok(await undo(e, keepId))
    expect(await entryOf(e)).toEqual(card)
    expect(await e.store.get(g.id, { kind: 'global' })).toEqual(before)
  })

  it('不带身份：回 invalid-args；条目已是未决：回 not-found', async () => {
    const { e, g, card } = await setup()
    expect(err(await undo(e, 'whatever')).code).toBe('not-found')
    const { keepId } = ok(await keep(e, card, g))
    expect(err(await undo(e)).code).toBe('invalid-args')
    expect((await entryOf(e))!.settled?.kept?.keepId).toBe(keepId)
  })

  it('保留①、体检把它转回未决、保留②、再用①的身份撤销：回 stale，②不被撤掉', async () => {
    const { e, g, card } = await setup()
    const first = ok(await keep(e, card, g)).keepId!
    const fp = scanContentFingerprint(g)
    const sync = await e.decisions.syncGlobalDefault({
      memoryId: g.id, state: { kind: 'set', memoryFingerprint: fp, workspaces: [A, D], cardFingerprint: globalDefaultFingerprint(fp, [A, D]) }, snapshot: async () => projects([A, D]),
    }, (await e.decisions.readGlobalDefaultLedger())!, NOW, () => {})
    expect(sync).toBe('done')
    const reopened = (await e.decisions.get(CARD))!
    const second = ok(await keep(e, reopened, g)).keepId!
    expect(second).not.toBe(first)
    expect(err(await undo(e, first)).code).toBe('stale')
    expect((await entryOf(e))!.settled?.kept?.keepId).toBe(second)
  })

  it('撤销①、再保留②、重发①的撤销：回 stale，②不被撤掉', async () => {
    const { e, g, card } = await setup()
    const first = ok(await keep(e, card, g)).keepId!
    ok(await undo(e, first))
    const second = ok(await keep(e, card, g)).keepId!
    expect(err(await undo(e, first)).code).toBe('stale')
    expect((await entryOf(e))!.settled?.kept?.keepId).toBe(second)
  })

  it('保留记录跨过保留期：清扫不删', async () => {
    const { e, g, card } = await setup()
    ok(await keep(e, card, g))
    await e.decisions.sweep(NOW + 365 * 86_400_000)
    expect((await entryOf(e))!.settled?.kept).toBeDefined()
  })
})

describe('不收的入口', () => {
  it.each([
    ['不带保留的忽略', { verdict: 'dismiss' }],
    ['别的裁决值', { verdict: 'keep-both' }],
    ['带保留但裁决不是忽略', { verdict: 'keep-both', keep: 'card' }],
    ['带保留又带留作当前的那条', { verdict: 'dismiss', keep: 'card', current: 'mem_g' }],
    ['带保留又带建议', { verdict: 'dismiss', keep: 'card', suggestionId: 'sg_1' }],
  ])('resolve %s：回 invalid-args，账本和记忆都不变', async (_name, args) => {
    const { e, g, card } = await setup()
    const before = await e.store.get(g.id, { kind: 'global' })
    const { keep: withKeep, ...rest } = args as Record<string, unknown>
    const body = err(await e.run({
      cmd: 'resolve', decisionId: CARD, ...rest,
      ...(withKeep !== undefined ? { keep: { cardFingerprint: card.fingerprint!, base: cardBase(g) } } : {}),
    } as never))
    expect(body.code).toBe('invalid-args')
    expect(await entryOf(e)).toEqual(card)
    expect(await e.store.get(g.id, { kind: 'global' })).toEqual(before)
  })

  it.each([
    ['给出建议', { cmd: 'suggest', decisionId: CARD }],
    ['按要求生成方案', { cmd: 'draft-proposal', decisionId: CARD, request: '改一改', bases: [{ memoryId: 'mem_g', updatedAt: 1, digest: 'd' }] }],
    ['采纳方案', { cmd: 'apply-proposal', decisionId: CARD, suggestionId: 'sg_1' }],
  ])('%s：回 invalid-args，账本和记忆都不变，没有模型调用', async (_name, command) => {
    let calls = 0
    const e = env({ llm: { model: 'm', complete: async () => { calls++; return '{}' } } })
    const g = await createMemory(e, 'mem_g', { content: '注释用中文' })
    const card = cardOf(g)
    await e.sidecar.pending.put(card.id, card)
    expect(err(await e.run(command as never)).code).toBe('invalid-args')
    expect(await entryOf(e)).toEqual(card)
    expect(await e.store.get(g.id, { kind: 'global' })).toEqual(g)
    expect(calls).toBe(0)
  })

  it('memory_confirm 的 resolve：不收这张卡，账本不变', async () => {
    const { e, card } = await setup()
    const r = await executeConfirm({ action: 'resolve', decisionId: CARD, verdict: 'dismiss' }, { workspacePath: undefined }, {
      store: e.store, decisions: e.decisions, snapshots: e.snapshots, instructions: noInstructions, now: () => e.clock.now,
    })
    expect(r.kind).toBe('error')
    expect(await entryOf(e)).toEqual(card)
  })

  it('别的种类带保留或带保留身份的撤销：回 invalid-args；不带的照旧处理', async () => {
    const e = env()
    const a = await createMemory(e, 'mem_a', { content: '用 pnpm' })
    const b = await createMemory(e, 'mem_b', { content: '用 npm' })
    const exception: PendingDecision = { id: 'pd_exc', kind: 'exception', memoryIds: [a.id, b.id], summary: '例外', firstSeenAt: 1, workspaces: ['global', 'global'], fingerprint: 'f' }
    await e.sidecar.pending.put(exception.id, exception)
    expect(err(await e.run({ cmd: 'resolve', decisionId: exception.id, verdict: 'dismiss', keep: { cardFingerprint: 'f', base: cardBase(a) } } as never)).code).toBe('invalid-args')
    expect(await e.decisions.getIncludingSettled(exception.id)).toEqual(exception)
    ok(await e.run({ cmd: 'resolve', decisionId: exception.id, verdict: 'dismiss' }))
    expect(err(await e.run({ cmd: 'undo', decisionId: exception.id, keepId: 'k' } as never)).code).toBe('invalid-args')
    ok(await e.run({ cmd: 'undo', decisionId: exception.id }))
    expect((await e.decisions.get(exception.id))?.settled).toBeUndefined()
  })

  it('仍未决的别的种类收到带保留身份的撤销：回 invalid-args，不回找不到；不带的照旧回找不到', async () => {
    const e = env()
    const a = await createMemory(e, 'mem_a', { content: '用 pnpm' })
    const b = await createMemory(e, 'mem_b', { content: '用 npm' })
    const exception: PendingDecision = { id: 'pd_exc', kind: 'exception', memoryIds: [a.id, b.id], summary: '例外', firstSeenAt: 1, workspaces: ['global', 'global'], fingerprint: 'f' }
    await e.sidecar.pending.put(exception.id, exception)
    expect(err(await e.run({ cmd: 'undo', decisionId: exception.id, keepId: 'k' } as never)).code).toBe('invalid-args')
    expect(err(await e.run({ cmd: 'undo', decisionId: exception.id })).code).toBe('not-found')
    expect(await e.decisions.getIncludingSettled(exception.id)).toEqual(exception)
  })

  it('带保留但条目不在：回 stale', async () => {
    const { e, g, card } = await setup()
    await e.decisions.remove(CARD)
    expect(err(await keep(e, card, g)).code).toBe('stale')
  })

  it('最近删除里恢复全局记忆：卡条目不被当成那次删除的裁决，不受影响', async () => {
    const { e, g, card } = await setup()
    const forget = ok(await e.run({ cmd: 'forget', memoryId: g.id, layer: { kind: 'global' } } as never))
    expect(forget.snapshotId).toEqual(expect.any(String))
    // 删除连带清掉含这条全局记忆的条目（卡条目在内）
    expect(await entryOf(e)).toBeUndefined()
    await e.sidecar.pending.put(card.id, card)
    ok(await e.run({ cmd: 'restore', memoryId: g.id, layer: { kind: 'global' } } as never))
    expect(await entryOf(e)).toEqual(card)
  })
})

it('撤销不经记忆写入', async () => {
  const { e, g, card } = await setup()
  const { keepId } = ok(await keep(e, card, g))
  const undoDeps = { store: e.store, decisions: e.decisions, snapshots: e.snapshots, ignores: new AdviceIgnoreStore(e.sidecar.adviceIgnores), now: () => e.clock.now }
  let writes = 0
  const store = new Proxy(e.store, {
    get: (t, k) => {
      const v = Reflect.get(t, k) as unknown
      if (typeof v !== 'function') return v
      return (...args: unknown[]) => {
        if (['put', 'update', 'create', 'softDelete', 'restoreArchived', 'updateIfLive'].includes(String(k))) writes++
        return (v as (...a: unknown[]) => unknown).apply(t, args)
      }
    },
  })
  const r = await executeUndo({ decisionId: CARD, keepId }, { workspacePath: undefined }, { ...undoDeps, store })
  expect(r.kind).toBe('undone')
  expect(writes).toBe(0)
})
