import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DialogueRecordStore, DialogueStoreUnavailable, SKIPPED_WATERMARK,
  type DialogueBatch, type DialogueRecordStoreOptions, type DialogueSegmentInput, type DialogueVersions,
} from '../../src/storage/dialogue-records.ts'
import { MESSAGE_INDEX_RULE } from '../../src/search/segments.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { keywordTerms } from '../../src/search/dialogue-keyword-text.ts'
import { findKeywords } from '../helpers/dialogue-batch.ts'
import { excluding, snapshotIndex, wordHits } from '../helpers/dialogue-store-index.ts'
import { readsSegmentText, sqliteProbe } from '../helpers/sqlite-probe.ts'

// 对话记录库的存储层：真 node:sqlite、临时目录。「另一个进程」用同一路径上的第二个实例模拟（各有自己的连接）。

let dir: string
let opened: DialogueRecordStore[] = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-dialogue-records-')) })
afterEach(async () => {
  for (const store of opened.splice(0)) store.close()
  await rm(dir, { recursive: true, force: true })
})

const storePath = () => join(dir, 'nested', 'dialogue-records.sqlite')
const V1: DialogueVersions = { segmentRule: 1, tokenizer: 1, intake: 1 }
const HOME = '/sessions/home'

function open(extra: Partial<DialogueRecordStoreOptions> = {}) {
  const warnings: string[] = []
  const log = { info: () => {}, warn: (m: string) => { warnings.push(m) }, error: (m: string) => { warnings.push(m) } }
  const store = new DialogueRecordStore({ path: storePath(), log, ...extra })
  opened.push(store)
  return { store, warnings }
}

/** 一段。 */
const seg = (seq: number, text: string, extra: Partial<DialogueSegmentInput> = {}): DialogueSegmentInput =>
  ({ turnSeq: 0, seq, segment: 0, at: 1000 + seq, speaker: 'user', text, ...extra })
/** 准备好库并开始收一个会话，返回提交一批的函数（水位自己接着上一批）。 */
function begin(store: DialogueRecordStore, sessionId = 's1', cwd = '/w/app') {
  const state = store.prepare(V1, 'dict-1', HOME)
  if (state.status === 'none') throw new Error('准备之后应当有库')
  const gen = state.write.gen
  const started = store.startSession(gen, sessionId, { cwd, isSubagent: false })!
  let watermark = started.watermark
  const commit = (segments: DialogueSegmentInput[], to: number, extra: Partial<DialogueBatch> = {}) => {
    const ok = store.commitBatch({ gen, sessionId, revision: started.revision, dictionary: 'dict-1', fromWatermark: watermark, watermark: to, segments, turns: [{ turnSeq: 0, at: 1000 }], ...extra })
    if (ok) watermark = to
    return ok
  }
  return { gen, revision: started.revision, commit }
}
/** 命中消息的正文（按段拼起）。 */
const textOf = (store: DialogueRecordStore, gen: number, hit: { sessionId: string; seq: number }) => store.segmentsOf(gen, hit.sessionId, hit.seq, hit.seq).map(s => s.text).join('')
const texts = (store: DialogueRecordStore, gen: number, match: string) => wordHits(dir, store, gen, match).map(h => textOf(store, gen, h))

describe('状态', () => {
  it('没用过时不建库文件，状态是还没建', () => {
    const { store } = open()
    expect(store.state()).toEqual({ status: 'none' })
    expect(existsSync(storePath())).toBe(false)
  })

  it('准备之后是在建；待建的建完是可用；规则没变再准备一次不动', () => {
    const { store } = open()
    const first = store.prepare(V1, 'dict-1', HOME)
    expect(first).toMatchObject({ status: 'building', read: { gen: 1, versions: V1, dictionary: 'dict-1', isComplete: false }, write: { gen: 1 } })
    expect(store.completeBuild(1)).toBe(true)
    expect(store.state()).toMatchObject({ status: 'ready', read: { gen: 1, isComplete: true } })
    expect(store.prepare(V1, 'dict-2', HOME)).toMatchObject({ status: 'ready', read: { gen: 1, dictionary: 'dict-1' } })
  })

  for (const [what, changed] of [
    ['切段规则', { ...V1, segmentRule: 2 }], ['分词器', { ...V1, tokenizer: 2 }], ['收录规则', { ...V1, intake: 2 }],
  ] as const) {
    it(`${what}的版本变了：开新的一代重建，建好之前查询还读旧的，建好切过去并删掉旧的`, () => {
      const { store } = open()
      const { gen, commit } = begin(store)
      commit([seg(1, 'alpha')], 1)
      store.completeBuild(gen)
      const state = store.prepare(changed, 'dict-1', HOME)
      expect(state).toMatchObject({ status: 'rebuilding', read: { gen: 1, versions: V1 }, write: { gen: 2, versions: changed, isComplete: false } })
      expect(texts(store, 1, 'alpha')).toEqual(['alpha'])
      const next = store.startSession(2, 's1', { cwd: '/w/app', isSubagent: false })!
      expect(next.watermark).toBe(-1)
      store.commitBatch({ gen: 2, sessionId: 's1', revision: next.revision, dictionary: 'dict-1', fromWatermark: -1, watermark: 1, segments: [seg(1, 'alpha beta')], turns: [] })
      expect(store.completeBuild(2)).toBe(true)
      expect(store.state()).toMatchObject({ status: 'ready', read: { gen: 2 }, write: { gen: 2 } })
      expect(texts(store, 2, 'alpha')).toEqual(['alpha beta'])
      expect(texts(store, 1, 'alpha')).toEqual([])
      expect(store.session(1, 's1')).toBeUndefined()
    })
  }

  it('第一次还没建完规则就变了：直接换成新的一代，不留旧规则算出来的那部分', () => {
    const { store } = open()
    const { commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    expect(store.prepare({ ...V1, intake: 2 }, 'dict-1', HOME)).toMatchObject({ status: 'building', read: { gen: 2 }, write: { gen: 2 } })
    expect(texts(store, 1, 'alpha')).toEqual([])
  })

  it('重建到一半规则又变了：那半代丢掉，另开一代，查询仍读最早那一代', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    store.completeBuild(gen)
    store.prepare({ ...V1, intake: 2 }, 'dict-1', HOME)
    expect(store.prepare({ ...V1, intake: 3 }, 'dict-1', HOME)).toMatchObject({ status: 'rebuilding', read: { gen: 1 }, write: { gen: 3 } })
    expect(store.startSession(2, 's1', { cwd: undefined, isSubagent: false })).toBeUndefined()
    expect(store.completeBuild(2)).toBe(false)
    expect(texts(store, 1, 'alpha')).toEqual(['alpha'])
  })

  it('代号不复用：清空从头建之后接着往上数，手里拿着旧代号的批次提交不进来', () => {
    const { store } = open()
    const { gen, revision, commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    const state = store.prepare(V1, 'dict-1', '/sessions/other')
    if (state.status === 'none') throw new Error('unreachable')
    expect(state.write.gen).toBeGreaterThan(gen)
    expect(store.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: 1, watermark: 2, segments: [seg(2, 'beta')], turns: [] })).toBe(false)
  })

  it('建完时队里还有别人刚排进来的会话：不算建完；只剩点了名的那些（这一趟读不到日志的）才算', () => {
    const a = open().store
    const b = open().store
    const { gen } = begin(a)
    a.enqueue(gen, ['s7'])
    b.enqueue(gen, ['s8'])
    expect(a.completeBuild(gen, ['s7'])).toBe(false)
    expect(a.state()).toMatchObject({ status: 'building' })
    expect(a.completeBuild(gen, ['s7', 's8'])).toBe(true)
    expect(a.state()).toMatchObject({ status: 'ready' })
    expect(a.queued(gen, 10)).toEqual(['s7', 's8'])
  })

  it('会话日志的位置和库里记的不一样：当成别处的库，清空从头建', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    store.completeBuild(gen)
    const state = store.prepare(V1, 'dict-1', '/sessions/other')
    expect(state).toMatchObject({ status: 'building', read: { isComplete: false } })
    if (state.status === 'none') throw new Error('unreachable')
    expect(texts(store, state.read.gen, 'alpha')).toEqual([])
    expect(store.session(state.read.gen, 's1')).toBeUndefined()
  })
})

describe('按批提交', () => {
  it('一批里的段、轮次边界和水位一起进库；段原文逐字保留，按序号和段序号取得回来', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    const long = ' 第一段\n\n'
    expect(commit([seg(1, 'hello world'), seg(3, long, { segment: 0, speaker: 'assistant', turnSeq: 2 }), seg(3, '第二段 ', { segment: 1, speaker: 'assistant', turnSeq: 2 })], 3,
      { turns: [{ turnSeq: 0, at: 1000 }, { turnSeq: 2 }] })).toBe(true)
    expect(store.session(gen, 's1')).toMatchObject({ watermark: 3, isRemoved: false, logSize: null })
    expect(store.segmentsOf(gen, 's1', 0, 9).map(s => [s.seq, s.segment, s.speaker, s.turnSeq, s.text])).toEqual([
      [1, 0, 'user', 0, 'hello world'], [3, 0, 'assistant', 2, long], [3, 1, 'assistant', 2, '第二段 '],
    ])
    expect(store.segmentsOf(gen, 's1', 3, 3).map(s => s.text).join('')).toBe(`${long}第二段 `)
    expect(store.turnsOf(gen, 's1')).toEqual([{ turnSeq: 0, at: 1000 }, { turnSeq: 2, at: undefined }])
  })

  it('没有段、只有轮次边界的一批也推进水位（空轮）', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    expect(commit([], 5, { turns: [{ turnSeq: 4, at: 1 }] })).toBe(true)
    expect(store.session(gen, 's1')!.watermark).toBe(5)
    expect(store.turnsOf(gen, 's1')).toEqual([{ turnSeq: 4, at: 1 }])
  })

  it('一批中途出错：这一批的段、轮次边界、水位都不留，之后重提交不丢不重', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    // 同一条消息的同一段出现两次，第二次撞唯一键
    expect(() => commit([seg(2, 'beta'), seg(3, 'gamma'), seg(3, 'gamma')], 3, { turns: [{ turnSeq: 2 }] })).toThrow(DialogueStoreUnavailable)
    expect(store.session(gen, 's1')!.watermark).toBe(1)
    expect(texts(store, gen, 'beta')).toEqual([])
    expect(store.turnsOf(gen, 's1')).toEqual([{ turnSeq: 0, at: 1000 }])
    expect(commit([seg(2, 'beta'), seg(3, 'gamma')], 3)).toBe(true)
    expect(store.segmentsOf(gen, 's1', 0, 9).map(s => s.text)).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('两个连接同时追同一个会话：从同一个水位算出来的两批只进一批，水位不回退', () => {
    const a = open().store
    const b = open().store
    const { gen, revision } = begin(a)
    const batch = (watermark: number, text: string): DialogueBatch => ({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: -1, watermark, segments: [seg(1, text)], turns: [] })
    expect(b.commitBatch(batch(2, 'from b'))).toBe(true)
    expect(a.commitBatch(batch(1, 'from a'))).toBe(false)
    expect(a.session(gen, 's1')!.watermark).toBe(2)
    expect(a.segmentsOf(gen, 's1', 0, 9).map(s => s.text)).toEqual(['from b'])
  })

  it('水位比起算的还小的一批不要', () => {
    const { store } = open()
    const { gen, revision, commit } = begin(store)
    commit([seg(5, 'alpha')], 5)
    expect(store.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: 5, watermark: 3, segments: [], turns: [] })).toBe(false)
    expect(store.session(gen, 's1')!.watermark).toBe(5)
  })
})

describe('把会话移出库', () => {
  it('停写旧全文表后仍保存段、轮次和水位，移出会话后全文表完整', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    expect(commit([seg(1, 'alpha'), seg(2, 'beta')], 2)).toBe(true)
    expect(store.segmentsOf(gen, 's1', 1, 2).map(s => s.text)).toEqual(['alpha', 'beta'])
    expect(store.turnsOf(gen, 's1')).toEqual([{ turnSeq: 0, at: 1000 }])
    expect(store.session(gen, 's1')?.watermark).toBe(2)
    expect(store.state()).toMatchObject({ write: { gen, versions: V1 } })
    const raw = new DatabaseSync(storePath())
    try {
      expect(raw.prepare('SELECT rowid FROM messages_fts').all()).toEqual([])
      store.removeSession('s1')
      expect(store.segmentsOf(gen, 's1', 1, 2)).toEqual([])
      raw.exec("INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')")
    } finally {
      raw.close()
    }
  })

  it('段、可检索的消息、轮次边界、排队记录都删掉；拿着旧修订号的批次提交不进来，删掉的不会被写回', () => {
    const a = open().store
    const b = open().store
    const { gen, revision, commit } = begin(a)
    commit([seg(1, 'alpha')], 1)
    a.enqueue(gen, ['s1'])
    b.removeSession('s1')
    expect(a.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: 1, watermark: 2, segments: [seg(2, 'beta')], turns: [] })).toBe(false)
    expect(a.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: -1, watermark: 2, segments: [seg(2, 'beta')], turns: [] })).toBe(false)
    expect(texts(a, gen, 'alpha')).toEqual([])
    expect(texts(a, gen, 'beta')).toEqual([])
    expect(a.segmentsOf(gen, 's1', 0, 9)).toEqual([])
    expect(a.turnsOf(gen, 's1')).toEqual([])
    expect(a.queued(gen, 10)).toEqual([])
    expect(a.session(gen, 's1')).toMatchObject({ watermark: -1, isRemoved: true })
    expect(a.sessionIds(gen)).toEqual([])
  })

  it('移出后重新开始收：换一个修订号从头来', () => {
    const { store } = open()
    const { gen, revision, commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    store.removeSession('s1')
    const again = store.startSession(gen, 's1', { cwd: '/w/app', isSubagent: false })!
    expect(again).toMatchObject({ watermark: -1, isRemoved: false, logSize: null })
    expect(again.revision).not.toBe(revision)
    expect(store.commitBatch({ gen, sessionId: 's1', revision: again.revision, dictionary: 'dict-1', fromWatermark: -1, watermark: 1, segments: [seg(1, 'alpha')], turns: [] })).toBe(true)
    expect(texts(store, gen, 'alpha')).toEqual(['alpha'])
  })

  it('记整个不收：只在还一条没收到、修订号对得上时记；记了之后照旧能从头收', () => {
    const { store } = open()
    const { gen, revision } = begin(store)
    store.markSkipped(gen, 's1', revision + 1)
    expect(store.session(gen, 's1')).toMatchObject({ watermark: -1 })
    store.markSkipped(gen, 's1', revision)
    expect(store.session(gen, 's1')).toMatchObject({ watermark: SKIPPED_WATERMARK, isRemoved: false, logSize: null })
    expect(store.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: SKIPPED_WATERMARK, watermark: 1, segments: [seg(1, 'alpha')], turns: [] })).toBe(true)
    store.markSkipped(gen, 's1', revision)
    expect(store.session(gen, 's1')).toMatchObject({ watermark: 1 })
  })

  it('删掉的对话不留在库文件和它旁边的日志文件里', async () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    const secret = 'zq9-unique-phrase-in-dialogue'
    commit([seg(1, secret), seg(2, 'zq9uniq')], 2)
    store.removeSession('s1')
    store.close()
    for (const suffix of ['', '-journal', '-wal']) {
      const bytes = await readFile(storePath() + suffix).catch(() => Buffer.alloc(0))
      expect(bytes.includes(secret)).toBe(false)
      expect(bytes.includes('zq9uniq')).toBe(false)
    }
    expect(gen).toBe(1)
  })

  it('段的行号不复用：移出一个会话之后新收的段排在所有旧行号后面，按行号往后翻不会漏', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    commit([seg(1, 'alpha'), seg(2, 'beta')], 2)
    const raw = new DatabaseSync(storePath())
    const last = raw.prepare('SELECT MAX(id) AS id FROM segments WHERE gen = ?').get(gen)!.id
    store.removeSession('s1')
    const again = begin(store, 's2')
    again.commit([seg(1, 'gamma')], 1)
    try { expect(raw.prepare('SELECT text FROM segments WHERE id > ?').all(last!).map(r => r.text)).toEqual(['gamma']) } finally { raw.close() }
  })

  it('按会话和序号补建时沿序号范围扫，不按代取出整代再排序', () => {
    const probe = sqliteProbe()
    const { store } = open({ loadSqlite: () => probe.module })
    const { gen, commit } = begin(store)
    commit(Array.from({ length: 30 }, (_, i) => seg(i + 1, `alpha ${i}`)), 30)
    const { result, statements } = probe.record(() => store.messageSeqsAfter(gen, 's1', 10, 5))
    expect(result).toEqual([11, 12, 13, 14, 15])
    const raw = new DatabaseSync(storePath())
    try {
      const plans = new Map(statements.filter(st => [...st.reads].some(r => r.startsWith('segments.')))
        .map(st => [st.sql, (raw.prepare(`EXPLAIN QUERY PLAN ${st.sql}`).all() as Array<{ detail: string }>).map(p => p.detail)]))
      const scans = [...plans.values()].filter(plan => plan.some(detail => detail.includes('seq>?')))
      expect(scans).toEqual([[expect.stringMatching(/^SEARCH segments USING COVERING INDEX .*\(gen=\? AND session_id=\? AND seq>\?\)$/)]])
      expect([...plans.values()].flat().filter(detail => detail.startsWith('SCAN') || detail.includes('TEMP B-TREE'))).toEqual([])
    } finally {
      raw.close()
    }
  })

  it('排队可以按位置一个个往后翻', () => {
    const { store } = open()
    const { gen } = begin(store)
    store.enqueue(gen, ['s3', 's1', 's2'])
    const first = store.queuedAfter(gen, 0, 1)[0]!
    expect(first.sessionId).toBe('s3')
    expect(store.queuedAfter(gen, first.position, 5).map(q => q.sessionId)).toEqual(['s1', 's2'])
  })

  it('重建切换与旧批次交错：新的一代切过去之后，往旧的一代提交的批次不要', () => {
    const a = open().store
    const b = open().store
    const { gen, revision, commit } = begin(a)
    commit([seg(1, 'alpha')], 1)
    a.completeBuild(gen)
    b.prepare({ ...V1, intake: 2 }, 'dict-1', HOME)
    b.completeBuild(2)
    expect(a.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: 1, watermark: 2, segments: [seg(2, 'beta')], turns: [] })).toBe(false)
    expect(a.state()).toMatchObject({ status: 'ready', read: { gen: 2 } })
    expect(texts(a, 2, 'beta')).toEqual([])
  })
})

describe('待建队列和覆盖情况', () => {
  it('排队按先后、不重复；存在库里，换一个连接接着取；建完一个拿掉一个', () => {
    const { store } = open()
    const { gen } = begin(store)
    store.enqueue(gen, ['s3', 's1'])
    store.enqueue(gen, ['s1', 's2'])
    store.close()
    const again = open().store
    expect(again.queued(gen, 2)).toEqual(['s3', 's1'])
    again.dequeue(gen, 's3')
    expect(again.queued(gen, 10)).toEqual(['s1', 's2'])
  })

  it('记下会话日志大小，再收时保留大小，移出的不在大小清单里', () => {
    const { store } = open()
    const { gen, revision } = begin(store)
    expect(store.sessionLogSizes(gen)).toEqual(new Map([['s1', null]]))
    store.recordLogSize(gen, 's1', revision, 100)
    const second = store.startSession(gen, 's2', { cwd: '/w/app', isSubagent: false })!
    store.recordLogSize(gen, 's2', second.revision, 200)
    expect(store.sessionLogSizes(gen)).toEqual(new Map([['s1', 100], ['s2', 200]]))
    store.startSession(gen, 's1', { cwd: '/w/app', isSubagent: false })
    store.removeSession('s2')
    expect(store.sessionLogSizes(gen)).toEqual(new Map([['s1', 100]]))
  })

  it('覆盖情况：收过且不在排队的会话数、还在排队的个数、库里最晚一段的时刻', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    expect(store.coverage(gen)).toEqual({ sessions: 1, queued: 0, coveredUntil: undefined })
    commit([seg(1, 'alpha', { at: 5000 }), seg(2, 'beta', { at: 7000 })], 2)
    store.startSession(gen, 's2', { cwd: '/w/app', isSubagent: false })
    store.enqueue(gen, ['s2', 's9'])
    expect(store.coverage(gen)).toEqual({ sessions: 1, queued: 2, coveredUntil: 7000 })
  })
})

describe('没变就不写', () => {
  /** 一段操作里开了几次写事务，连同它的返回值。 */
  function counted<T>(action: () => T): { result: T; transactions: number } {
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec')
    try {
      const result = action()
      return { result, transactions: exec.mock.calls.filter(([sql]) => sql === 'BEGIN IMMEDIATE').length }
    } finally {
      exec.mockRestore()
    }
  }
  /** 用另一个连接直接看会话那一行。 */
  function sessionRow(gen: number, sessionId: string) {
    const raw = new DatabaseSync(storePath())
    try {
      return raw.prepare('SELECT revision, cwd, is_subagent, log_size, is_removed FROM sessions WHERE gen = ? AND session_id = ?').get(gen, sessionId)
    } finally {
      raw.close()
    }
  }

  it('准备：记的会话日志位置和正在写的那一代规则都没变，不开写事务，返回当前状态', () => {
    const { store } = open()
    const { gen } = begin(store)
    const { result, transactions } = counted(() => store.prepare(V1, 'dict-1', HOME))
    expect(transactions).toBe(0)
    expect(result).toEqual(store.state())
    expect(result).toMatchObject({ write: { gen } })
  })

  it('准备：库在但还没有任何一代、规则变了、会话日志位置变了，都照常在写事务里建', () => {
    const { store } = open()
    // 先让库文件和表建出来，只数准备这一步
    expect(store.sessionIds(1)).toEqual([])
    const fresh = counted(() => store.prepare(V1, 'dict-1', HOME))
    expect(fresh.transactions).toBe(1)
    expect(fresh.result).toMatchObject({ status: 'building', write: { gen: 1 } })
    store.completeBuild(1)
    const changed = counted(() => store.prepare({ ...V1, intake: 2 }, 'dict-1', HOME))
    expect(changed.transactions).toBe(1)
    expect(changed.result).toMatchObject({ status: 'rebuilding', read: { gen: 1 }, write: { gen: 2 } })
    const moved = counted(() => store.prepare({ ...V1, intake: 2 }, 'dict-1', '/sessions/other'))
    expect(moved.transactions).toBe(1)
    expect(moved.result).toMatchObject({ status: 'building', read: { gen: 3 }, write: { gen: 3 } })
  })

  it('开始收会话：已有这个会话、工作目录和是不是子代理都没变，不开写事务，返回已有进度', () => {
    const { store } = open()
    const { gen, revision, commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    store.startSession(gen, 's1', { cwd: '/w/app', isSubagent: false })
    const { result, transactions } = counted(() => store.startSession(gen, 's1', { cwd: '/w/app', isSubagent: false }))
    expect(transactions).toBe(0)
    expect(result).toEqual({ watermark: 1, revision, isRemoved: false, logSize: null })
  })

  it('别的连接正拿着写锁：没变的会话照常返回进度，不报忙', () => {
    const { store } = open()
    const { gen, revision } = begin(store)
    const other = new DatabaseSync(storePath())
    other.exec('BEGIN IMMEDIATE')
    try {
      expect(store.prepare(V1, 'dict-1', HOME)).toMatchObject({ write: { gen } })
      expect(store.startSession(gen, 's1', { cwd: '/w/app', isSubagent: false })).toEqual({ watermark: -1, revision, isRemoved: false, logSize: null })
    } finally {
      other.exec('ROLLBACK')
      other.close()
    }
  })

  it.each([
    ['工作目录', { cwd: '/w/other', isSubagent: false }, { cwd: '/w/other', is_subagent: 0, log_size: null }],
    ['是不是子代理', { cwd: '/w/app', isSubagent: true }, { cwd: '/w/app', is_subagent: 1, log_size: null }],
  ] as const)('开始收会话：%s变了，照常写一次，进度不变', (_what, info, row) => {
    const { store } = open()
    const { gen, revision, commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    const { result, transactions } = counted(() => store.startSession(gen, 's1', info))
    expect(transactions).toBe(1)
    expect(result).toEqual({ watermark: 1, revision, isRemoved: false, logSize: null })
    expect(sessionRow(gen, 's1')).toMatchObject({ ...row, revision, is_removed: 0 })
  })

  it('日志大小变了只写一次，水位和修订号保持不变', () => {
    const { store } = open()
    const { gen, revision, commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    const raw = new DatabaseSync(storePath())
    const before = raw.prepare('PRAGMA data_version').get()!.data_version
    store.recordLogSize(gen, 's1', revision, 100)
    expect(raw.prepare('PRAGMA data_version').get()!.data_version).toBe(Number(before) + 1)
    raw.close()
    expect(store.session(gen, 's1')).toEqual({ watermark: 1, revision, isRemoved: false, logSize: 100 })
    expect(sessionRow(gen, 's1')).toMatchObject({ cwd: '/w/app', is_subagent: 0, log_size: 100, revision, is_removed: 0 })
  })

  it('开始收会话：没收过的、移出过的，照常在写事务里从头收', () => {
    const { store } = open()
    const { gen, revision } = begin(store)
    const added = counted(() => store.startSession(gen, 's2', { cwd: '/w/app', isSubagent: false }))
    expect(added.transactions).toBe(1)
    expect(added.result).toMatchObject({ watermark: -1, isRemoved: false, logSize: null })
    store.removeSession('s1')
    const back = counted(() => store.startSession(gen, 's1', { cwd: '/w/app', isSubagent: false }))
    expect(back.transactions).toBe(1)
    expect(back.result).toMatchObject({ watermark: -1, isRemoved: false, logSize: null })
    expect(back.result!.revision).not.toBe(revision)
    expect(sessionRow(gen, 's1')).toMatchObject({ is_removed: 0 })
  })
})

describe('查询', () => {
  function seeded() {
    const { store } = open()
    const one = begin(store, 's1', '/w/app')
    one.commit([seg(1, 'deploy steps', { speaker: 'user' }), seg(2, 'deploy deploy checklist', { speaker: 'assistant' }), seg(3, 'deploy error log', { speaker: 'tool' })], 3)
    const two = begin(store, 's2', '/w/other')
    two.commit([seg(1, 'deploy elsewhere')], 1)
    return { store, gen: one.gen }
  }

  it('按相关度排，命中会话的工作目录和子代理标记完整', async () => {
    const { store, gen } = seeded()
    const index = snapshotIndex(dir, store, gen)
    const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
    try {
      const { messages } = await findKeywords(index, store, gen, tokenizer, 'deploy', store.sessionIds(gen), true)
      expect(messages.map(h => textOf(store, gen, h)).sort()).toEqual(['deploy deploy checklist', 'deploy elsewhere', 'deploy error log', 'deploy steps'])
      expect(messages.every((h, i) => i === 0 || messages[i - 1]!.score >= h.score)).toBe(true)
      const hit = messages.find(h => h.sessionId === 's2')!
      expect(hit).toMatchObject({ seq: 1, turnSeq: 0 })
      const db = new DatabaseSync(storePath())
      try {
        expect(db.prepare('SELECT cwd, is_subagent FROM sessions WHERE gen = ? AND session_id = ?').get(gen, hit.sessionId)).toEqual({ cwd: '/w/other', is_subagent: 0 })
      } finally { db.close() }
    } finally { index.close() }
  })

  it('按放行会话和说话人筛选，空范围没有结果', async () => {
    const { store, gen } = seeded()
    const index = snapshotIndex(dir, store, gen)
    const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
    const search = async (ids: string[], tools: boolean) =>
      (await findKeywords(index, store, gen, tokenizer, 'deploy', ids, tools)).messages.map(h => textOf(store, gen, h)).sort()
    try {
      expect(await search(store.sessionIds(gen), false)).toEqual(['deploy deploy checklist', 'deploy elsewhere', 'deploy steps'])
      expect(await search(['s2'], true)).toEqual(['deploy elsewhere'])
      expect(await search([], true)).toEqual([])
      expect(await search(store.sessionIds(gen).filter(id => id !== 's1'), true)).toEqual(['deploy elsewhere'])
    } finally { index.close() }
  })

  it('更换词典后重新打开，词典标识和原文都在，检索仍能命中', () => {
    const { store, gen } = seeded()
    expect(store.beginDictionary(gen, 'dict-2')).toBe(true)
    const again = open().store
    expect(again.state()).toMatchObject({ read: { dictionary: 'dict-2' } })
    expect(texts(again, gen, 'deploy').sort()).toEqual(['deploy deploy checklist', 'deploy elsewhere', 'deploy error log', 'deploy steps'])
    expect(again.beginDictionary(99, 'dict-2')).toBe(false)
  })

  it('换了词典之后，两次换词典都拒绝过期批次', () => {
    const { store, gen } = seeded()
    const stale = store.startSession(gen, 's3', { cwd: '/w/app', isSubagent: false })!
    store.beginDictionary(gen, 'dict-2')
    const batch = (dictionary: string): DialogueBatch => ({ gen, sessionId: 's3', revision: stale.revision, dictionary, fromWatermark: -1, watermark: 1, segments: [seg(1, 'late words')], turns: [] })
    expect(store.commitBatch(batch('dict-1'))).toBe(false)
    expect(store.session(gen, 's3')!.watermark).toBe(-1)
    store.beginDictionary(gen, 'dict-3')
    expect(store.commitBatch(batch('dict-2'))).toBe(false)
    expect(texts(store, gen, 'late')).toEqual([])
    expect(store.commitBatch(batch('dict-3'))).toBe(true)
  })

  it('两个连接先后提交分词器降级时的批次，正文都能搜到', () => {
    const { store, gen } = seeded()
    const s3 = store.startSession(gen, 's3', { cwd: '/w/app', isSubagent: false })!
    const batch = (from: number, to: number): DialogueBatch => ({
      gen, sessionId: 's3', revision: s3.revision, dictionary: '', fromWatermark: from, watermark: to, segments: [seg(to, `plain ${to}`)], turns: [],
    })
    expect(store.commitBatch(batch(-1, 1))).toBe(true)
    expect(texts(store, gen, 'plain')).toEqual(['plain 1'])
    expect(open().store.commitBatch(batch(1, 2))).toBe(true)
    expect(texts(store, gen, 'plain').sort()).toEqual(['plain 1', 'plain 2'])
  })

  it('正文里的 NUL 字符原样取得回来', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    const text = 'before\u0000after alpha'
    commit([seg(1, text)], 1)
    expect(store.segmentsOf(gen, 's1', 0, 9).map(s => s.text)).toEqual([text])
    expect(texts(store, gen, 'alpha')).toEqual([text])
    expect(store.indexedSegmentsOf(gen, 's1', 1, MESSAGE_INDEX_RULE).segments.map(r => r.text)).toEqual([text])
  })
})

describe('用不了的时候', () => {
  it('node:sqlite 加载不到：每个操作都抛「这一次用不了」，不建文件', () => {
    const { store } = open({ loadSqlite: () => undefined })
    expect(() => store.prepare(V1, '', HOME)).toThrow(DialogueStoreUnavailable)
    expect(existsSync(storePath())).toBe(false)
  })

  it('库文件是坏的：删掉换新库，照常能用', async () => {
    const first = open().store
    first.prepare(V1, '', HOME)
    first.close()
    await writeFile(storePath(), 'not a database, definitely '.repeat(200))
    const { store } = open()
    expect(store.prepare(V1, '', HOME)).toMatchObject({ status: 'building' })
  })

  it('库的结构版本和本插件的不一样：在原文件里清空重建', () => {
    const first = open().store
    const { gen, commit } = begin(first)
    commit([seg(1, 'alpha')], 1)
    first.close()
    const raw = new DatabaseSync(storePath())
    raw.exec('PRAGMA user_version = 99')
    raw.close()
    const { store } = open()
    expect(store.state()).toEqual({ status: 'none' })
    expect(gen).toBe(1)
  })

  it('结构版本不一样的库正被别的连接写着：这一次用不了，库不动', () => {
    const first = open().store
    const { commit } = begin(first)
    commit([seg(1, 'alpha')], 1)
    first.close()
    const other = new DatabaseSync(storePath())
    other.exec('PRAGMA user_version = 99')
    other.exec('BEGIN IMMEDIATE')
    const { store } = open()
    expect(() => store.state()).toThrow(DialogueStoreUnavailable)
    other.exec('ROLLBACK')
    expect((other.prepare('SELECT COUNT(*) AS n FROM segments').get() as { n: number }).n).toBe(1)
    other.close()
  })

  it('库正被别的连接占着：抛「忙」，不删库；对方放开后照常能用，原来的行还在', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    const other = new DatabaseSync(storePath())
    other.exec('BEGIN EXCLUSIVE')
    let caught: unknown
    try { store.enqueue(gen, ['s2']) } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(DialogueStoreUnavailable)
    expect((caught as DialogueStoreUnavailable).isBusy).toBe(true)
    other.exec('ROLLBACK')
    other.close()
    expect(texts(store, gen, 'alpha')).toEqual(['alpha'])
  })

  it('删库：文件没了，之后从还没建开始', () => {
    const { store } = open()
    const { commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    store.destroy()
    expect(existsSync(storePath())).toBe(false)
    expect(store.state()).toEqual({ status: 'none' })
  })

  it('删库时文件删不掉：抛错，不当成删掉了', async () => {
    const { store } = open()
    const { commit } = begin(store)
    commit([seg(1, 'alpha')], 1)
    store.close()
    // 旁边的日志文件位置上放一个非空目录：删不掉
    await mkdir(storePath() + '-wal', { recursive: true })
    await writeFile(join(storePath() + '-wal', 'keep'), 'x')
    expect(() => store.destroy()).toThrow()
  })
})

it('放行集合下推查询，空集合不返回结果，两千个会话不超参数上限', () => {
  const { store } = open()
  const a = begin(store, 'allowed'); a.commit([seg(1, 'needle')], 1)
  const b = begin(store, 'denied'); b.commit(Array.from({ length: 100 }, (_, i) => seg(i + 1, 'needle')), 100)
  const index = snapshotIndex(dir, store, a.gen)
  const find = (ids: string[]) => index.messages(index.search([{ table: 'shorts', match: 'needle' }], {
    speakers: ['user'], sessions: ids.map(sessionId => ({ sessionId, revision: sessionId === 'denied' ? b.revision : a.revision })),
  }).docIds)
  try {
    expect(find(['denied'])).toHaveLength(100)
    expect(find(['allowed']).map(h => h.sessionId)).toEqual(['allowed'])
    const ids = Array.from({ length: 2000 }, (_, i) => i === 0 ? 'allowed' : `s${i}`)
    expect(find(ids)).toHaveLength(1)
    expect(find([])).toEqual([])
  } finally { index.close() }
})

describe('日志大小进度', () => {
  it('新会话大小为空，只按当前修订号写入，移出后旧修订号不能写回', () => {
    const { store } = open()
    const { gen, revision } = begin(store)
    expect(store.startSession(gen, 's1', { cwd: '/w/app', isSubagent: false })!.logSize).toBeNull()
    expect(store.sessionLogSizes(gen)).toEqual(new Map([['s1', null]]))
    store.recordLogSize(gen, 's1', revision + 1, 10)
    expect(store.session(gen, 's1')!.logSize).toBeNull()
    store.recordLogSize(gen, 's1', revision, 20)
    expect(store.startSession(gen, 's1', { cwd: '/w/app', isSubagent: false })!.logSize).toBe(20)
    store.removeSession('s1')
    store.recordLogSize(gen, 's1', revision, 30)
    expect(store.sessionLogSizes(gen)).toEqual(new Map())
    expect(store.session(gen, 's1')!.logSize).toBe(20)
    const restarted = store.startSession(gen, 's1', { cwd: '/w/app', isSubagent: false })!
    expect(restarted.logSize).toBeNull()
    store.recordLogSize(gen, 's1', revision, 40)
    expect(store.session(gen, 's1')!.logSize).toBeNull()
    store.recordLogSize(gen, 's1', restarted.revision, 50)
    expect(store.sessionLogSizes(gen)).toEqual(new Map([['s1', 50]]))
    store.prepare({ ...V1, intake: 2 }, 'dict-1', HOME)
    expect(store.startSession(gen + 1, 's1', { cwd: '/w/app', isSubagent: false })!.logSize).toBeNull()
  })

  it('写大小遇到写锁时沿库不可用路径抛错，原大小保留', () => {
    const { store } = open()
    const { gen, revision } = begin(store)
    const other = new DatabaseSync(storePath())
    other.exec('BEGIN IMMEDIATE')
    try { expect(() => store.recordLogSize(gen, 's1', revision, 30)).toThrow(DialogueStoreUnavailable) }
    finally { other.exec('ROLLBACK'); other.close() }
    expect(store.session(gen, 's1')!.logSize).toBeNull()
  })
})

it.each([1999, 2000, 2047])('计数接收 %s 个检索项后仍能继续查库', n => {
  const { store } = open()
  const { gen, commit } = begin(store)
  commit([seg(1, 'alpha '), seg(1, 'alpha beta', { segment: 1 }), seg(2, 'beta')], 2)
  const matches = Array.from({ length: n }, (_, i) => i % 2 ? 'beta' : 'alpha')
  const index = snapshotIndex(dir, store, gen)
  try {
    const scope = { sessions: index.sessions(), speakers: ['user'] as const }
    expect(index.stats(scope).total).toBe(2)
    expect(matches.map(match => index.search([{ table: 'shorts', match }], scope).count)).toEqual(matches.map(term => term === 'alpha' ? 1 : 2))
    expect(index.search([{ table: 'shorts', match: 'alpha' }], scope).count).toBe(1)
  } finally { index.close() }
})

it.each([1, 2, 3])('固定种子 %s 的两百条多段消息在五十组查询下对照原文、索引和检索结果，三种计数逐项相同', async seed => {
  const { store } = open()
  let state = seed
  const random = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state / 2 ** 32 * max)
  }
  const vocabulary = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa', 'lambda', 'absent']
  for (const sessionId of ['s1', 's2']) {
    const { commit } = begin(store, sessionId)
    const rows = Array.from({ length: 100 }, (_, seq) => {
      const speaker = ['user', 'assistant', 'tool'][random(3)]!
      return Array.from({ length: 1 + random(3) }, (_, segment) => seg(seq, Array.from({ length: 1 + random(4) }, () => vocabulary[random(11)]!).join(' ') + ' ', { segment, speaker }))
    }).flat()
    expect(commit(rows, 100)).toBe(true)
  }
  const index = snapshotIndex(dir, store, 1)
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  try {
    for (let i = 0; i < 50; i++) {
      const matches = Array.from({ length: 1 + random(12) }, () => vocabulary[random(12)]!)
      const sessionIds = i % 2 ? ['s1'] : ['s1', 's2']
      const tools = i % 3 === 0
      const scope = { sessions: index.sessions().filter(s => sessionIds.includes(s.sessionId)),
        speakers: tools ? ['user', 'assistant', 'tool'] as const : ['user', 'assistant'] as const }
      const messages = sessionIds.flatMap(id => {
        const texts = new Map<number, string>()
        for (const row of store.segmentsOf(1, id, 0, 99)) {
          if (tools || row.speaker !== 'tool') texts.set(row.seq, (texts.get(row.seq) ?? '') + row.text)
        }
        return [...texts.values()]
      })
      const query = matches.join(' ')
      const expected = [...new Set(matches)].map(term => messages.filter(text => text.includes(term)).length)
      expect(index.stats(scope).total).toBe(messages.length)
      expect(keywordTerms(query, tokenizer).map(term => index.search(term.expressions, scope).count)).toEqual(expected)
      const found = await findKeywords(index, store, 1, tokenizer, query, sessionIds, tools)
      expect(found.relaxation.counts).toEqual({ total: messages.length, terms: expected, upperBounds: expected.map(() => false) })
    }
  } finally { index.close() }
})

it('排除计数仅统计指定代、会话、序号和说话人的匹配消息', async () => {
  const { store } = open()
  const { gen, commit } = begin(store)
  commit([seg(1, 'alpha'), seg(1, 'alpha', { segment: 1 }), seg(2, 'alpha', { speaker: 'assistant' }), seg(3, 'alpha', { speaker: 'tool' }), seg(4, 'beta'), seg(5, 'alpha')], 5)
  begin(store, 's2').commit([seg(1, 'alpha')], 1)
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const count = async (generation: number, query: string, tools = false) => {
    const index = snapshotIndex(dir, store, generation)
    try {
      return (await findKeywords(index, store, generation, tokenizer, query, ['s1', 's2'], tools, excluding('s1', [1, 2, 3, 4]))).excludedInContext
    } finally { index.close() }
  }
  expect(await count(gen, 'alpha')).toBe(2)
  expect(await count(gen, 'alpha', true)).toBe(3)
  expect(await count(gen, 'absent')).toBe(0)
  store.prepare({ ...V1, intake: 2 }, 'dict-1', HOME)
  expect(await count(gen + 1, 'alpha')).toBe(0)
})

it('消息命中项数在放行会话、说话人和上下文过滤后计算，按命中项返回候选', async () => {
  const { store } = open()
  const { gen, commit } = begin(store)
  // 让两项都低于常见词门槛，放宽后仍能看到只命中一项的消息。
  commit([seg(1, 'alpha'), seg(2, 'alpha beta'), seg(3, 'alpha beta'), seg(4, 'alpha'), seg(5, 'beta', { speaker: 'tool' }),
    ...Array.from({ length: 15 }, (_, i) => seg(6 + i, 'other'))], 20)
  begin(store, 's2').commit([seg(1, 'alpha beta')], 1)
  begin(store, 's3', '/elsewhere').commit([seg(1, 'alpha beta')], 1)
  const index = snapshotIndex(dir, store, gen)
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const search = async (tools: boolean) => (await findKeywords(index, store, gen, tokenizer, 'alpha beta', ['s1'], tools, excluding('s1', [2]))).messages
  try {
    const result = await search(false)
    expect(result.map(row => [row.sessionId, row.seq])).toEqual([['s1', 3], ['s1', 4], ['s1', 1]])
    const tools = await search(true)
    expect(tools.map(row => row.seq)).toEqual([3, 5, 4, 1])
    expect(tools.map(row => row.matched)).toEqual([['alpha', 'beta'], ['beta'], ['alpha'], ['alpha']])
  } finally { index.close() }
})

it.each(['计数中途', '排除计数'])('%s 读库抛错时关闭连接并抛出不可用，不返回部分计数', async stage => {
  const probe = sqliteProbe()
  const { store } = open({ loadSqlite: () => probe.module })
  const { gen, commit } = begin(store)
  commit([seg(1, 'alpha beta'), seg(2, 'alpha beta'), seg(3, 'alpha beta')], 3)
  const index = snapshotIndex(dir, store, gen)
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const excluded = stage === '排除计数' ? excluding('s1', [1, 2, 3]) : undefined
  let queries = 0
  probe.beforeExecute = statement => {
    if (readsSegmentText(statement) && ++queries === (excluded ? 1 : 3)) throw new Error('存档读取失败')
  }
  try {
    const search = () => findKeywords(index, store, gen, tokenizer, 'alpha beta', ['s1'], false, excluded)
    await expect(search()).rejects.toThrow(DialogueStoreUnavailable)
    expect(queries).toBe(excluded ? 1 : 3)
    probe.beforeExecute = undefined
    const result = await search()
    expect(result.relaxation.counts?.terms).toEqual([3, 3])
    expect(result.excludedInContext).toBe(excluded ? 3 : 0)
  } finally { index.close() }
})
