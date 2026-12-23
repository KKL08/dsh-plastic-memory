import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { occupiesQuota, scanFingerprint } from '../../src/governance/changeset.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { adoptReviewDraft, isDraftAdoptable } from '../../src/tools/dreams-review.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import {
  ENGLISH, NOW, activeOf, draftDeps, dream, dropWorld, enableReview, intercept, ledgerEntry, logOf, newWorld, quiet, reportOf, sec, turn,
  undo, user, assistant, type ReviewWorld,
} from '../helpers/session-review-world.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { useShortRandoms } from '../helpers/short-randoms.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'

// 补记写下的能不能撤、撤了之后批次条目和报告怎样。撤销只收用户采纳的稿留下的回执：
// 这里测的是撤销的判定和撤后的条目、报告，补记自动新建的那条先标成采纳稿留下的（markAdopted），才撤得了。

let w: ReviewWorld
beforeEach(async () => {
  w = await newWorld()
  await enableReview(w)
})
afterEach(async () => { await dropWorld(w) })

async function created(): Promise<{ entryId: string; op: string; memory: MemoryRecord }> {
  w.reviewReplies.push({ items: [ENGLISH, { ...ENGLISH, kind: 'inferred', name: '交给用户的', content: '用户可能更喜欢英文文档。', summary: '可能喜欢英文文档' }] })
  const r = await dream(w)
  const entry = (await ledgerEntry(w, r.entryId!))!
  const receipt = entry.changes!.find(c => c.kind === 'create')!
  const [memory] = await activeOf(w)
  await markAdopted(w.decisions, r.entryId!, [receipt.op])
  return { entryId: r.entryId!, op: receipt.op, memory: memory! }
}

describe('梦境自动补记新建的 id', () => {
  afterEach(() => { vi.restoreAllMocks() })

  // NOW 的 36 进制是 mywpiww0
  it('随机段在前、补满 6 位，后 8 位是写入时刻的 36 进制，总长 18', async () => {
    useShortRandoms()
    const { memory } = await created()
    expect(memory.id).toMatch(/^mem_[0-9a-z]{6}mywpiww0$/)
    expect(memory.id).toHaveLength(18)
  })
})

/** 报告里补记自己的条目（拿掉 markAdopted 标采纳用的那几条）。 */
const ownItems = <T extends { id: string }>(items: readonly T[] | undefined) => (items ?? []).filter(i => !i.id.startsWith('adopted:'))

describe('新建的撤销', () => {
  it('没动过的新建能撤：这条删掉', async () => {
    const { entryId, op, memory } = await created()
    expect(await undo(w, entryId, op)).toMatchObject({ kind: 'undone' })
    expect((await activeOf(w)).map(r => r.id)).not.toContain(memory.id)
  })

  const edits: Array<[string, (r: MemoryRecord) => MemoryRecord]> = [
    ['名称', r => ({ ...r, name: '改过的名称' })],
    ['摘要', r => ({ ...r, summary: '改过的摘要' })],
    ['正文', r => ({ ...r, content: '改过的正文。' })],
    ['标签', r => ({ ...r, tags: ['改过'] })],
    ['事实时间', r => ({ ...r, factTime: '2020' })],
  ]
  for (const [field, edit] of edits) {
    it(`之后${field}改过：撤不了`, async () => {
      const { entryId, op, memory } = await created()
      await w.store.update(memory, edit)
      expect(await undo(w, entryId, op)).toMatchObject({ kind: 'error', code: 'stale' })
      expect((await activeOf(w)).map(r => r.id)).toContain(memory.id)
    })
  }

  it('按 op 撤被之后改过的一条挡住：结果指出挡在哪一项、原因是改过；不带 op 的整批请求回参数不合法、什么都不动', async () => {
    const { entryId, op, memory } = await created()
    await w.store.update(memory, r => ({ ...r, content: '改过的正文。' }))
    const before = await ledgerEntry(w, entryId)
    expect(await undo(w, entryId)).toMatchObject({ kind: 'error', code: 'invalid-args' })
    expect(await ledgerEntry(w, entryId)).toEqual(before)
    expect(await undo(w, entryId, op)).toMatchObject({ kind: 'error', code: 'stale', undoBlock: { op, memoryId: memory.id, reason: 'changed' } })
    expect((await activeOf(w)).find(r => r.id === memory.id)?.content).toBe('改过的正文。')
  })

  it('之后改过又改回原样：撤不了', async () => {
    const { entryId, op, memory } = await created()
    await w.store.update(memory, r => ({ ...r, content: '临时', lastChange: { kind: 'edit', at: NOW, op: 'op_x', by: 'gui' } }))
    await w.store.update(memory, r => ({ ...r, content: memory.content, lastChange: { kind: 'edit', at: NOW, op: 'op_y', by: 'gui' } }))
    expect(await undo(w, entryId, op)).toMatchObject({ kind: 'error', code: 'stale' })
    expect((await activeOf(w)).map(r => r.id)).toContain(memory.id)
  })

  it('之后被补证过：撤不了', async () => {
    const { entryId, op, memory } = await created()
    await w.decisions.addChangeRun('pd_other', { kind: 'edit', summary: '补证', memoryIds: [memory.id], workspaces: ['/proj/a'] }, 'batch-edited', NOW)
    await applyChangeset([{ id: 'o1', kind: 'corroborate', memoryId: memory.id, scopeKey: '/proj/a', basis: [{ memoryId: memory.id, scopeKey: '/proj/a', fingerprint: scanFingerprint(memory) }] }], {
      entryId: 'pd_other', by: 'gui', at: NOW, isSecretChecked: false,
      anchor: { sessionId: 's9', eventRange: [1, 1], sourceMode: 'user-explicit', initiator: 'user', evidence: { user: true, tool: false }, at: NOW },
    }, { store: w.store, snapshots: w.snapshots, decisions: w.decisions, log: quiet })
    expect(await undo(w, entryId, op)).toMatchObject({ kind: 'error', code: 'stale' })
    expect((await activeOf(w)).map(r => r.id)).toContain(memory.id)
  })

  it('撤了之后重跑同一段：不再新建', async () => {
    w.stepDreams = intercept(w.dreams, 'commitReviewMark', () => 'throw')
    const { entryId, op } = await created()
    expect(await undo(w, entryId, op)).toMatchObject({ kind: 'undone' })
    w.stepDreams = w.dreams
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect(await activeOf(w)).toEqual([])
  })
})

describe('批次条目和报告', () => {
  it('只有补记报告的批次条目收尾后还在', async () => {
    w.reviewReplies.push({ items: [{ ...ENGLISH, kind: 'inferred' }] })
    const r = await dream(w)
    expect((await ledgerEntry(w, r.entryId!))?.sessionReview?.items).toHaveLength(1)
  })

  it('没写也没交给用户、只记了会话结果的条目同样留着', async () => {
    const r = await dream(w)
    expect((await reportOf(w, r.entryId!))?.sessions).toEqual([expect.objectContaining({ sessionId: 's1', state: 'reviewed' })])
  })

  it('会话都没有新内容时不记报告，这次运行不留批次条目', async () => {
    await dream(w)
    const r = await dream(w)
    expect(w.reviewPrompts).toHaveLength(1)
    expect(r.entryId === undefined || (await ledgerEntry(w, r.entryId)) === undefined).toBe(true)
  })

  it('单撤之后还有未处理的稿：条目留着', async () => {
    const { entryId, op } = await created()
    await undo(w, entryId, op)
    expect((await reportOf(w, entryId))?.items.some(i => i.draftState === 'open')).toBe(true)
  })

  it('写下的那条撤掉之后：报告和稿都留着，撤销不再标整批已撤销', async () => {
    const { entryId, op, memory } = await created()
    expect(await undo(w, entryId, op)).toMatchObject({ kind: 'undone' })
    expect((await activeOf(w)).map(r => r.id)).not.toContain(memory.id)
    const report = await reportOf(w, entryId)
    expect(report?.undoneAt).toBeUndefined()
    expect((await ledgerEntry(w, entryId))?.batchUndoneAt).toBeUndefined()
    expect(ownItems(report?.items)).toHaveLength(2)
  })

  it('旧版整批撤销标过的条目（batchUndoneAt）：没处理的稿采纳回 stale、不再写入', async () => {
    const { entryId, op } = await created()
    // 旧版整批撤销留下的样子：写入撤掉，条目标上整批撤销。现在撤销不再标，旧数据还带着
    expect(await undo(w, entryId, op)).toMatchObject({ kind: 'undone' })
    await w.store.writeSection(() => w.decisions.markBatchUndone(entryId, NOW))
    const open = (await reportOf(w, entryId))!.items.find(i => i.draftState === 'open')!
    expect(await adoptReviewDraft(entryId, open.id, draftDeps(w))).toEqual({ kind: 'stale' })
    expect(await activeOf(w)).toEqual([])
    expect(isDraftAdoptable(open, (await ledgerEntry(w, entryId))!, false)).toBe(false)
  })

  it('依据节选遮盖疑似密钥、折成一行', async () => {
    w.sessions.set('s1', logOf('s1', [turn(0, sec(0)), user(1, `以后提交信息一律用英文写\n顺便 token 是 ${FAKE_SECRET.github}`, sec(1)), assistant(2, '好', sec(2))]))
    w.reviewReplies.push({ items: [ENGLISH] })
    const r = await dream(w)
    const [excerpt] = (await reportOf(w, r.entryId!))!.items[0]!.excerpts
    expect(excerpt!.text).toContain(SECRET_MASK)
    expect(excerpt!.text).not.toContain(FAKE_SECRET.github)
    expect(excerpt!.text).not.toContain('\n')
  })
})

describe('占不占改动量', () => {
  it('新建不占，之后对这条的修改照常占', () => {
    expect(occupiesQuota('create')).toBe(false)
    for (const kind of ['edit', 'forget', 'corroborate', 'set-validity']) expect(occupiesQuota(kind)).toBe(true)
  })
})

