import { describe, expect, it } from 'vitest'
import { PendingDecisionsStore, proposalDigest, verifyRuleEdit, type PendingTable, type RuleEditGrant } from '../../src/governance/decisions.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { RootLock } from '../../src/root-lock.ts'
import { env, err, ok } from '../helpers/gui-command-env.ts'
import { EDITED_FILE, RULE_FILE, replies, ruleCard } from '../helpers/rule-edit-card.ts'

/** 一个停点：到这里先报到、再等放行。 */
function stopPoint() {
  let arrive!: () => void
  let release!: () => void
  const arrived = new Promise<void>(r => { arrive = r })
  const released = new Promise<void>(r => { release = r })
  return { arrived, release, wait: async () => { arrive(); await released } }
}

/** 账本表的替身：写入满足 when 的那一份之前停在停点上（只停一次）。 */
function pausingPut(stop: ReturnType<typeof stopPoint>, when: (value: PendingDecision) => boolean) {
  let isArmed = false
  const wrap = (t: PendingTable): PendingTable => new Proxy(t, {
    get: (target, key, receiver) => {
      if (key === 'put') {
        return async (k: string, v: PendingDecision) => {
          if (isArmed && when(v)) {
            isArmed = false
            await stop.wait()
          }
          return target.put(k, v)
        }
      }
      const value: unknown = Reflect.get(target, key, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { wrap, arm: () => { isArmed = true } }
}

const isRuleEdited = (v: PendingDecision) => v.settled?.verdict === 'rule-edited'

describe('改指令文件里的一句：并发', () => {
  it('两个实例同时应用同一条：只有一个写成，另一个回 claimed，文件只改一次', async () => {
    const stop = stopPoint()
    const pause = pausingPut(stop, isRuleEdited)
    const c = await ruleCard({ env: { wrapPending: pause.wrap } })
    // 第二个实例认领不到之后要重写视图，那要等第一个放开写锁：到了重写这一步就报到
    let reachedViews!: () => void
    const viewsReached = new Promise<void>(r => { reachedViews = r })
    const other = env({
      readInstructions: c.read, llm: c.llm,
      wrapViews: views => ({ ...views, request: (...args: Parameters<typeof views.request>) => { reachedViews(); return views.request(...args) }, rewriteAll: () => views.rewriteAll(), collectViews: () => views.collectViews(), requestCheckups: () => views.requestCheckups() }),
    })
    const first = await c.prepare()
    const suggestionId = (await c.suggestion())!.id
    const second = ok(await other.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, suggestionId })).ruleEditPrepared!.credentialId
    pause.arm()
    const running = c.e.run({ cmd: 'apply-rule-edit', credentialId: first })
    await stop.arrived
    // 第一个已经写了文件、正要结清：第二个认领不到
    expect(await c.text()).toBe(EDITED_FILE)
    const losing = other.run({ cmd: 'apply-rule-edit', credentialId: second })
    await viewsReached
    expect(await c.text()).toBe(EDITED_FILE)
    stop.release()
    expect(err(await losing).code).toBe('claimed')
    expect(ok(await running).ruleEdit?.outcome).toBe('applied')
    expect(await c.text()).toBe(EDITED_FILE)
    expect((await c.e.decisions.getIncludingSettled(c.entry.id))!.settled!.verdict).toBe('rule-edited')
  })

  it('应用进行中体检清账拿不到认领、不删条目', async () => {
    const stop = stopPoint()
    const pause = pausingPut(stop, isRuleEdited)
    const c = await ruleCard({ env: { wrapPending: pause.wrap } })
    const credential = await c.prepare()
    const snapshot = (await c.e.decisions.ruleEntrySnapshots(() => true)).find(s => s.entry.id === c.entry.id)!
    pause.arm()
    const running = c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })
    await stop.arrived
    let isConfirmed = false
    expect(await c.e.decisions.dropRuleEntry(snapshot, async () => { isConfirmed = true; return true }, () => {})).toBe(false)
    expect(isConfirmed).toBe(false)
    stop.release()
    expect(ok(await running).ruleEdit?.outcome).toBe('applied')
    expect((await c.e.decisions.getIncludingSettled(c.entry.id))!.settled!.verdict).toBe('rule-edited')
  })

  it('撤销进行中另一个实例再撤、或应用旧凭据：都不动文件；撤销做完后条目回到未决', async () => {
    const stop = stopPoint()
    const pause = pausingPut(stop, v => v.settled === undefined && v.kind === 'rule-conflict')
    const c = await ruleCard({ env: { wrapPending: pause.wrap } })
    const other = env({ readInstructions: c.read, llm: c.llm })
    const suggestionId = (await c.suggestion())!.id
    const stale = ok(await other.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, suggestionId })).ruleEditPrepared!.credentialId
    const applied = ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: await c.prepare() }))
    const { operationId } = applied.ruleEdit as { operationId: string }
    pause.arm()
    const undoing = c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId })
    await stop.arrived
    // 文件已换回、条目还没回到未决
    expect(await c.text()).toBe(RULE_FILE)
    expect(err(await other.run({ cmd: 'undo', decisionId: c.entry.id, operationId })).code).toBe('claimed')
    // 旧凭据此刻就判失效；失效后要重写视图，等写锁放开才回
    const replay = other.run({ cmd: 'apply-rule-edit', credentialId: stale })
    expect(await c.text()).toBe(RULE_FILE)
    stop.release()
    ok(await undoing)
    expect(err(await replay).code).toBe('stale')
    expect(await c.text()).toBe(RULE_FILE)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })
})

describe('改指令文件里的一句：锁内重读', () => {
  it('锁外读过条目之后、进锁之前别的操作把它结清：回内容失效，文件不动，别的结清留着', async () => {
    const c = await ruleCard()
    const stop = stopPoint()
    let isArmed = true
    const lock: RootLock = {
      run: async fn => { if (isArmed) { isArmed = false; await stop.wait() } return c.e.sidecar.lock.run(fn) },
      isExclusive: () => c.e.sidecar.lock.isExclusive?.() ?? false,
    }
    const store = new PendingDecisionsStore(c.e.sidecar.pending, lock)
    const s = (await c.suggestion())!
    const entry = (await c.e.decisions.get(c.entry.id))!
    const io = { instructions: c.read, readMembers: async () => [await c.e.store.get('mem_r', { workspacePath: c.project })], newId: () => 'op_1', now: c.e.clock.now, log: () => {} }
    const checked = await verifyRuleEdit(entry, { kind: 'suggestion', suggestionId: s.id }, s.ruleEdit!, io)
    if (checked.kind !== 'ok') throw new Error(checked.kind)
    const grant: RuleEditGrant = { decisionId: entry.id, revision: await c.e.decisions.revision(entry.id), source: { kind: 'suggestion', suggestionId: s.id }, replacement: s.ruleEdit!.replacement, edit: checked.edit }
    const running = store.applyRuleEdit(grant, io)
    await stop.arrived
    await c.e.decisions.settle(c.entry.id, 'keep-both', c.e.clock.now, { fingerprint: 'fp-other' })
    stop.release()
    expect(await running).toEqual({ kind: 'stale' })
    expect(await c.text()).toBe(RULE_FILE)
    expect((await c.e.decisions.getIncludingSettled(c.entry.id))!.settled!.verdict).toBe('keep-both')
  })
})

describe('改指令文件里的一句：方案摘要', () => {
  it('按要求生成的方案：凭据绑定的方案摘要和锁内要写的改法对不上就不写', async () => {
    const c = await ruleCard({ suggest: false, llm: replies(JSON.stringify({ action: 'edit-rule', reason: '会改成 pnpm', replacement: '用 pnpm 安装依赖' })) })
    const memory = (await c.e.store.get('mem_r', { workspacePath: c.project }))!
    const drafted = ok(await c.e.run({ cmd: 'draft-proposal', decisionId: c.entry.id, request: '把那句改成 pnpm', bases: [{ updatedAt: memory.updatedAt, digest: editFingerprint(memory) }] })).proposal!
    const entry = (await c.e.decisions.get(c.entry.id))!
    const io = { instructions: c.read, readMembers: async () => [await c.e.store.get('mem_r', { workspacePath: c.project })], newId: () => 'op_1', now: c.e.clock.now, log: () => {} }
    const checked = await verifyRuleEdit(entry, { kind: 'request', basis: drafted.basis, reason: drafted.reason, digest: '' }, drafted.ruleEdit!, io)
    if (checked.kind !== 'ok') throw new Error(checked.kind)
    const grantFor = (digest: string): RuleEditGrant => ({
      decisionId: entry.id, revision: undefined, source: { kind: 'request', basis: drafted.basis, reason: drafted.reason, digest }, replacement: drafted.ruleEdit!.replacement, edit: checked.edit,
    })
    const revision = await c.e.decisions.revision(entry.id)
    const other = proposalDigest({ action: 'edit-rule', reason: '别的说明', ruleEdit: drafted.ruleEdit! })
    expect(await c.e.decisions.applyRuleEdit({ ...grantFor(other), revision }, io)).toEqual({ kind: 'stale' })
    expect(await c.text()).toBe(RULE_FILE)
    const bound = proposalDigest({ action: 'edit-rule', reason: drafted.reason, ruleEdit: drafted.ruleEdit! })
    expect(await c.e.decisions.applyRuleEdit({ ...grantFor(bound), revision }, io)).toEqual({ kind: 'applied', operationId: 'op_1' })
    expect(await c.text()).toBe(EDITED_FILE)
  })
})

describe('改指令文件里的一句：跨进程互斥', () => {
  /** 按确认时同样的核对拿到编辑证据，拼一张凭据内容（命令层的凭据表在闭包里，这里直接调编排函数）。 */
  async function grantOf(c: Awaited<ReturnType<typeof ruleCard>>): Promise<RuleEditGrant> {
    const entry = (await c.e.decisions.get(c.entry.id))!
    const s = entry.suggestion!
    const io = { instructions: c.read, readMembers: async () => [await c.e.store.get('mem_r', { workspacePath: c.project })] }
    const checked = await verifyRuleEdit(entry, { kind: 'suggestion', suggestionId: s.id }, s.ruleEdit!, io)
    if (checked.kind !== 'ok') throw new Error(checked.kind)
    return { decisionId: entry.id, revision: await c.e.decisions.revision(entry.id), source: { kind: 'suggestion', suggestionId: s.id }, replacement: s.ruleEdit!.replacement, edit: checked.edit }
  }
  const io = (c: Awaited<ReturnType<typeof ruleCard>>) => ({
    instructions: c.read, readMembers: async () => [await c.e.store.get('mem_r', { workspacePath: c.project })], newId: () => 'op_1', now: c.e.clock.now, log: () => {},
  })

  it.each([
    ['互斥失效', (lock: RootLock): RootLock => ({ run: fn => lock.run(fn), isExclusive: () => false })],
    ['锁没有查询能力', (lock: RootLock): RootLock => ({ run: fn => lock.run(fn) })],
  ])('%s：回 lock-unavailable，文件和条目都不动', async (_, wrap) => {
    const c = await ruleCard()
    const store = new PendingDecisionsStore(c.e.sidecar.pending, wrap(c.e.sidecar.lock))
    expect(await store.applyRuleEdit(await grantOf(c), io(c))).toEqual({ kind: 'lock-unavailable' })
    expect(await c.text()).toBe(RULE_FILE)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it('拿锁之前查着有效、第一次拿锁时才发现失效：回 lock-unavailable，文件和条目都不动', async () => {
    const c = await ruleCard()
    let isEntered = false
    const store = new PendingDecisionsStore(c.e.sidecar.pending, { run: fn => c.e.sidecar.lock.run(() => { isEntered = true; return fn() }), isExclusive: () => !isEntered })
    expect(await store.applyRuleEdit(await grantOf(c), io(c))).toEqual({ kind: 'lock-unavailable' })
    expect(await c.text()).toBe(RULE_FILE)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it('撤销时互斥失效：回 lock-unavailable，文件不动', async () => {
    const c = await ruleCard()
    const applied = ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: await c.prepare() }))
    const { operationId } = applied.ruleEdit as { operationId: string }
    const store = new PendingDecisionsStore(c.e.sidecar.pending, { run: fn => c.e.sidecar.lock.run(fn), isExclusive: () => false })
    expect(await store.undoRuleEdit(c.entry.id, operationId, io(c))).toEqual({ kind: 'lock-unavailable' })
    expect(await c.text()).toBe(EDITED_FILE)
  })

  it('互斥有效时同一编排照常写成', async () => {
    const c = await ruleCard()
    const store = new PendingDecisionsStore(c.e.sidecar.pending, { run: fn => c.e.sidecar.lock.run(fn), isExclusive: () => true })
    expect(await store.applyRuleEdit(await grantOf(c), io(c))).toEqual({ kind: 'applied', operationId: 'op_1' })
    expect(await c.text()).toBe(EDITED_FILE)
  })
})
