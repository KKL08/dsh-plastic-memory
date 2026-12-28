import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DialogueRecordStore, DialogueStoreUnavailable, SKIPPED_WATERMARK,
  type DialogueBatch, type DialogueMessageIndexInput, type DialogueRecordStoreOptions, type DialogueSegmentInput, type DialogueVersions,
} from '../../src/storage/dialogue-records.ts'
import { MESSAGE_INDEX_RULE } from '../../src/search/segments.ts'
import { sqliteProbe } from '../helpers/sqlite-probe.ts'

// 对话记录库的存储层：真 node:sqlite、临时目录。「另一个进程」用同一路径上的第二个实例模拟（各有自己的连接）。
// 三列索引词在这里手写：每条消息的各段正文用空格拼起来放进 w、b 两列，分词器另有自己的测试。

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
const WEIGHTS = [4, 2, 1] as const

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
/** 每条消息一行索引：各段正文用空格拼起来放进 w、b 两列，c 列留空。 */
const indexOf = (segments: readonly DialogueSegmentInput[]): DialogueMessageIndexInput[] => [...new Set(segments.map(s => s.seq))].map(seq => {
  const text = segments.filter(s => s.seq === seq).sort((a, b) => a.segment - b.segment).map(s => s.text).join(' ')
  return { seq, w: text, b: text, c: '' }
})
/** 补算整词列时按行号往后取消息；最多取 n 条。 */
const upTo = (n: number) => { let taken = 0; return () => taken++ < n }

/** 准备好库并开始收一个会话，返回提交一批的函数（水位自己接着上一批）。 */
function begin(store: DialogueRecordStore, sessionId = 's1', cwd = '/w/app') {
  const state = store.prepare(V1, 'dict-1', HOME)
  if (state.status === 'none') throw new Error('准备之后应当有库')
  const gen = state.write.gen
  const started = store.startSession(gen, sessionId, { cwd, isSubagent: false })!
  let watermark = started.watermark
  const commit = (segments: DialogueSegmentInput[], to: number, extra: Partial<DialogueBatch> = {}) => {
    const ok = store.commitBatch({ gen, sessionId, revision: started.revision, dictionary: 'dict-1', fromWatermark: watermark, watermark: to, segments, index: indexOf(segments), turns: [{ turnSeq: 0, at: 1000 }], ...extra })
    if (ok) watermark = to
    return ok
  }
  return { gen, revision: started.revision, commit }
}
/** 命中消息的正文（按段拼起）。 */
const textOf = (store: DialogueRecordStore, gen: number, hit: { sessionId: string; seq: number }) => store.segmentsOf(gen, hit.sessionId, hit.seq, hit.seq).map(s => s.text).join('')
const texts = (store: DialogueRecordStore, gen: number, match: string) => store.search(gen, match, { limit: 20, weights: WEIGHTS }).map(h => textOf(store, gen, h))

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
      store.commitBatch({ gen: 2, sessionId: 's1', revision: next.revision, dictionary: 'dict-1', fromWatermark: -1, watermark: 1, segments: [seg(1, 'alpha beta')], index: indexOf([seg(1, 'alpha beta')]), turns: [] })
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
    expect(store.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: 1, watermark: 2, segments: [seg(2, 'beta')], index: indexOf([seg(2, 'beta')]), turns: [] })).toBe(false)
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
    const batch = (watermark: number, text: string): DialogueBatch => ({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: -1, watermark, segments: [seg(1, text)], index: indexOf([seg(1, text)]), turns: [] })
    expect(b.commitBatch(batch(2, 'from b'))).toBe(true)
    expect(a.commitBatch(batch(1, 'from a'))).toBe(false)
    expect(a.session(gen, 's1')!.watermark).toBe(2)
    expect(a.segmentsOf(gen, 's1', 0, 9).map(s => s.text)).toEqual(['from b'])
  })

  it('水位比起算的还小的一批不要', () => {
    const { store } = open()
    const { gen, revision, commit } = begin(store)
    commit([seg(5, 'alpha')], 5)
    expect(store.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: 5, watermark: 3, segments: [], index: [], turns: [] })).toBe(false)
    expect(store.session(gen, 's1')!.watermark).toBe(5)
  })
})

describe('把会话移出库', () => {
  it('跳过全文写入时仍保存段、轮次和水位，移出会话后全文表完整', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    expect(commit([seg(1, 'alpha'), seg(2, 'beta')], 2, { writeFullTextIndex: false })).toBe(true)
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

  it('段、全文索引行、轮次边界、排队记录都删掉；拿着旧修订号的批次提交不进来，删掉的不会被写回', () => {
    const a = open().store
    const b = open().store
    const { gen, revision, commit } = begin(a)
    commit([seg(1, 'alpha')], 1)
    a.enqueue(gen, ['s1'])
    b.removeSession('s1')
    expect(a.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: 1, watermark: 2, segments: [seg(2, 'beta')], index: indexOf([seg(2, 'beta')]), turns: [] })).toBe(false)
    expect(a.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: -1, watermark: 2, segments: [seg(2, 'beta')], index: indexOf([seg(2, 'beta')]), turns: [] })).toBe(false)
    expect(texts(a, gen, 'alpha OR beta')).toEqual([])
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
    expect(store.commitBatch({ gen, sessionId: 's1', revision: again.revision, dictionary: 'dict-1', fromWatermark: -1, watermark: 1, segments: [seg(1, 'alpha')], index: indexOf([seg(1, 'alpha')]), turns: [] })).toBe(true)
    expect(texts(store, gen, 'alpha')).toEqual(['alpha'])
  })

  it('记整个不收：只在还一条没收到、修订号对得上时记；记了之后照旧能从头收', () => {
    const { store } = open()
    const { gen, revision } = begin(store)
    store.markSkipped(gen, 's1', revision + 1)
    expect(store.session(gen, 's1')).toMatchObject({ watermark: -1 })
    store.markSkipped(gen, 's1', revision)
    expect(store.session(gen, 's1')).toMatchObject({ watermark: SKIPPED_WATERMARK, isRemoved: false, logSize: null })
    expect(store.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: SKIPPED_WATERMARK, watermark: 1, segments: [seg(1, 'alpha')], index: indexOf([seg(1, 'alpha')]), turns: [] })).toBe(true)
    store.markSkipped(gen, 's1', revision)
    expect(store.session(gen, 's1')).toMatchObject({ watermark: 1 })
  })

  it('删掉的对话不留在库文件和它旁边的日志文件里', async () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    const secret = 'zq9-unique-phrase-in-dialogue'
    commit([seg(1, secret)], 1, { index: [{ seq: 1, w: 'zq9uniq', b: 'zq9uniq', c: '' }] })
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
    const last = store.messagesAfter(gen, 0, MESSAGE_INDEX_RULE, upTo(10)).at(-1)!.id
    store.removeSession('s1')
    const again = begin(store, 's2')
    again.commit([seg(1, 'gamma')], 1)
    expect(store.messagesAfter(gen, last, MESSAGE_INDEX_RULE, upTo(10)).map(r => r.text)).toEqual(['gamma'])
  })

  it('按行号往后取消息时沿行号范围扫，不按代取出整代再排序', () => {
    const probe = sqliteProbe()
    const { store } = open({ loadSqlite: () => probe.module })
    const { gen, commit } = begin(store)
    commit(Array.from({ length: 30 }, (_, i) => seg(i + 1, `alpha ${i}`)), 30)
    const { result, statements } = probe.record(() => store.messagesAfter(gen, 10, MESSAGE_INDEX_RULE, upTo(5)))
    expect(result.map(r => r.text)).toEqual(['alpha 10', 'alpha 11', 'alpha 12', 'alpha 13', 'alpha 14'])
    const raw = new DatabaseSync(storePath())
    try {
      const plans = new Map(statements.filter(st => [...st.reads].some(r => r.startsWith('segments.')))
        .map(st => [st.sql, (raw.prepare(`EXPLAIN QUERY PLAN ${st.sql}`).all() as Array<{ detail: string }>).map(p => p.detail)]))
      const scans = [...plans.values()].filter(plan => plan.some(detail => detail.includes('rowid>?')))
      expect(scans).toEqual([['SEARCH segments USING INTEGER PRIMARY KEY (rowid>?)']])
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
    expect(a.commitBatch({ gen, sessionId: 's1', revision, dictionary: 'dict-1', fromWatermark: 1, watermark: 2, segments: [seg(2, 'beta')], index: indexOf([seg(2, 'beta')]), turns: [] })).toBe(false)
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

  it('按相关度排，带回会话的工作目录和是否子 agent 会话', () => {
    const { store, gen } = seeded()
    const hits = store.search(gen, 'w : "deploy"', { limit: 10, weights: WEIGHTS })
    expect(hits.map(h => textOf(store, gen, h)).sort()).toEqual(['deploy deploy checklist', 'deploy elsewhere', 'deploy error log', 'deploy steps'])
    expect(hits.every((h, i) => i === 0 || hits[i - 1]!.score <= h.score)).toBe(true)
    expect(hits.find(h => h.sessionId === 's2')).toMatchObject({ cwd: '/w/other', isSubagent: false, seq: 1, turnSeq: 0 })
  })

  it('可以只要某些说话人、某些工作目录，可以排除会话，可以限条数', () => {
    const { store, gen } = seeded()
    const search = (extra: object) => store.search(gen, 'deploy', { limit: 10, weights: WEIGHTS, ...extra }).map(h => textOf(store, gen, h)).sort()
    expect(search({ speakers: ['user', 'assistant'] })).toEqual(['deploy deploy checklist', 'deploy elsewhere', 'deploy steps'])
    expect(search({ cwds: ['/w/other'] })).toEqual(['deploy elsewhere'])
    expect(search({ cwds: [] })).toEqual([])
    expect(search({ excludeSessionIds: ['s1'] })).toEqual(['deploy elsewhere'])
    expect(search({ limit: 2 })).toHaveLength(2)
  })

  it('换词典后只重算 w 列：原来的词搜不到了，新词搜得到，b 列和原文不动；算到哪记在库里，换一个连接接着算', () => {
    const { store, gen } = seeded()
    expect(store.beginDictionary(gen, 'dict-2')).toBe(true)
    expect(store.state()).toMatchObject({ read: { dictionary: 'dict-2', wRewriteAfter: 0 } })
    const rows = store.messagesAfter(gen, 0, MESSAGE_INDEX_RULE, upTo(2))
    expect(rows.map(r => r.text)).toEqual(['deploy steps', 'deploy deploy checklist'])
    expect(store.rewriteW(gen, 'dict-2', rows.map(r => ({ id: r.id, w: 'rollout' })), rows.at(-1)!.id)).toBe(true)
    store.close()
    const again = open().store
    const state = again.state()
    if (state.status === 'none') throw new Error('unreachable')
    expect(state.read.wRewriteAfter).toBe(rows.at(-1)!.id)
    const rest = again.messagesAfter(gen, state.read.wRewriteAfter!, MESSAGE_INDEX_RULE, upTo(10))
    expect(rest.map(r => r.text)).toEqual(['deploy error log', 'deploy elsewhere'])
    expect(again.search(gen, 'w : "rollout"', { limit: 10, weights: WEIGHTS }).map(h => textOf(again, gen, h)).sort()).toEqual(['deploy deploy checklist', 'deploy steps'])
    expect(again.search(gen, 'w : "deploy"', { limit: 10, weights: WEIGHTS }).map(h => textOf(again, gen, h)).sort()).toEqual(['deploy elsewhere', 'deploy error log'])
    expect(again.search(gen, 'b : "deploy"', { limit: 10, weights: WEIGHTS })).toHaveLength(4)
    expect(again.rewriteW(gen, 'dict-2', rest.map(r => ({ id: r.id, w: 'rollout' })), rest.at(-1)!.id)).toBe(true)
    expect(again.rewriteW(gen, 'dict-2', [])).toBe(true)
    expect(again.state()).toMatchObject({ read: { dictionary: 'dict-2', wRewriteAfter: undefined } })
    expect(again.rewriteW(99, 'dict-2', [])).toBe(false)
  })

  it('换了词典之后，按旧词典算的批不要；重算时词典又被换了，这一批重算也不要', () => {
    const { store, gen } = seeded()
    const stale = store.startSession(gen, 's3', { cwd: '/w/app', isSubagent: false })!
    store.beginDictionary(gen, 'dict-2')
    const batch = (dictionary: string): DialogueBatch => ({ gen, sessionId: 's3', revision: stale.revision, dictionary, fromWatermark: -1, watermark: 1, segments: [seg(1, 'late words')], index: indexOf([seg(1, 'late words')]), turns: [] })
    expect(store.commitBatch(batch('dict-1'))).toBe(false)
    expect(store.session(gen, 's3')!.watermark).toBe(-1)
    const rows = store.messagesAfter(gen, 0, MESSAGE_INDEX_RULE, upTo(10))
    store.beginDictionary(gen, 'dict-3')
    expect(store.rewriteW(gen, 'dict-2', rows.map(r => ({ id: r.id, w: 'rollout' })), rows.at(-1)!.id)).toBe(false)
    expect(store.search(gen, 'w : "rollout"', { limit: 10, weights: WEIGHTS })).toEqual([])
    expect(store.commitBatch(batch('dict-3'))).toBe(true)
  })

  it('分词器降级时收的批没有整词列：照收，记下从哪开始要补算；补算收尾时又来了这样的批，不算补完', () => {
    const { store, gen } = seeded()
    expect(store.state()).toMatchObject({ read: { wRewriteAfter: undefined } })
    const s3 = store.startSession(gen, 's3', { cwd: '/w/app', isSubagent: false })!
    const batch = (from: number, to: number): DialogueBatch => ({
      gen, sessionId: 's3', revision: s3.revision, dictionary: '', fromWatermark: from, watermark: to, segments: [seg(to, `plain ${to}`)], index: [{ seq: to, w: '', b: `plain ${to}`, c: '' }], turns: [],
    })
    expect(store.commitBatch(batch(-1, 1))).toBe(true)
    const state = store.state()
    if (state.status === 'none') throw new Error('unreachable')
    const after = state.read.wRewriteAfter!
    expect(store.messagesAfter(gen, after, MESSAGE_INDEX_RULE, upTo(10)).map(r => r.text)).toEqual(['plain 1'])
    // 另一个连接读完要补的消息、正要收尾时，又进来一批没有整词列的
    const rows = store.messagesAfter(gen, after, MESSAGE_INDEX_RULE, upTo(10))
    expect(store.rewriteW(gen, 'dict-1', rows.map(r => ({ id: r.id, w: 'plain' })), rows.at(-1)!.id)).toBe(true)
    expect(open().store.commitBatch(batch(1, 2))).toBe(true)
    expect(store.rewriteW(gen, 'dict-1', [])).toBe(true)
    const left = store.state()
    if (left.status === 'none') throw new Error('unreachable')
    expect(store.messagesAfter(gen, left.read.wRewriteAfter!, MESSAGE_INDEX_RULE, upTo(10)).map(r => r.text)).toEqual(['plain 2'])
  })

  it('正文里的 NUL 字符原样取得回来', () => {
    const { store } = open()
    const { gen, commit } = begin(store)
    const text = 'before\u0000after alpha'
    commit([seg(1, text)], 1)
    expect(store.segmentsOf(gen, 's1', 0, 9).map(s => s.text)).toEqual([text])
    expect(texts(store, gen, 'alpha')).toEqual([text])
    expect(store.messagesAfter(gen, 0, MESSAGE_INDEX_RULE, upTo(10)).map(r => r.text)).toEqual([text])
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

it('放行集合下推查询，空集合不打开库，两千个会话不超参数上限', () => {
  const { store } = open()
  const a = begin(store, 'allowed'); a.commit([seg(1, 'needle')], 1)
  const b = begin(store, 'denied'); b.commit(Array.from({ length: 100 }, (_, i) => seg(i + 1, 'needle')), 100)
  expect(store.search(a.gen, 'needle', { weights: WEIGHTS, limit: 60, sessionIds: ['allowed'] }).map(h => h.sessionId)).toEqual(['allowed'])
  const ids = Array.from({ length: 2000 }, (_, i) => i === 0 ? 'allowed' : `s${i}`)
  expect(store.search(a.gen, 'needle', { weights: WEIGHTS, limit: 60, sessionIds: ids })).toHaveLength(1)
  const unavailable = open({ loadSqlite: () => { throw new Error('不该打开库') } }).store
  expect(unavailable.search(a.gen, 'needle', { weights: WEIGHTS, limit: 60, sessionIds: [] })).toEqual([])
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
  commit([seg(1, 'alpha'), seg(1, 'alpha beta', { segment: 1 }), seg(2, 'beta')], 2)
  const matches = Array.from({ length: n }, (_, i) => i % 2 ? 'beta' : 'alpha')
  expect(store.countMessages(gen, matches, { sessionIds: ['s1'], speakers: ['user'] })).toEqual({ total: 2, terms: matches.map(term => term === 'alpha' ? 1 : 2) })
  expect(texts(store, gen, 'alpha')).toHaveLength(1)
})

/** 保留按列聚合的参照式，核对消息去重、范围和逐项顺序。 */
function columnCounts(db: DatabaseSync, gen: number, matches: readonly string[], scope: { sessionIds: readonly string[]; speakers: readonly string[] }) {
  const flags = matches.map((_, i) => `MAX(s.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)) AS term${i}`)
  const counts = ['COUNT(*) AS total', ...matches.map((_, i) => `COUNT(CASE WHEN term${i} THEN 1 END) AS term${i}`)]
  const row = db.prepare(`SELECT ${counts.join(', ')} FROM (
    SELECT ${['s.session_id', 's.seq', ...flags].join(', ')} FROM segments s
    WHERE s.gen = ? AND s.session_id IN (SELECT value FROM json_each(?)) AND s.speaker IN (SELECT value FROM json_each(?))
    GROUP BY s.session_id, s.seq)`).get(...matches, gen, JSON.stringify(scope.sessionIds), JSON.stringify(scope.speakers)) as Record<string, number>
  return { total: row.total!, terms: matches.map((_, i) => row[`term${i}`]!) }
}

/** 同一参照式分批执行；小批量也能在随机小库里覆盖跨批拼接。 */
function batchedCounts(db: DatabaseSync, gen: number, matches: readonly string[], scope: { sessionIds: readonly string[]; speakers: readonly string[] }, batchSize: number) {
  const batches = Array.from({ length: Math.ceil(matches.length / batchSize) }, (_, i) => columnCounts(db, gen, matches.slice(i * batchSize, (i + 1) * batchSize), scope))
  return { total: batches[0]!.total, terms: batches.flatMap(batch => batch.terms) }
}

it.each([1, 2, 3])('固定种子 %s 的两百条多段消息在五十组查询下三种计数逐项相同', seed => {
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
      return Array.from({ length: 1 + random(3) }, (_, segment) => seg(seq, Array.from({ length: 1 + random(4) }, () => vocabulary[random(11)]!).join(' '), { segment, speaker }))
    }).flat()
    expect(commit(rows, 100)).toBe(true)
  }
  const connection = new DatabaseSync(storePath())
  try {
    for (let i = 0; i < 50; i++) {
      const matches = Array.from({ length: 1 + random(12) }, () => vocabulary[random(12)]!)
      const scope = { sessionIds: i % 2 ? ['s1'] : ['s1', 's2'], speakers: i % 3 ? ['user', 'assistant'] : ['user', 'assistant', 'tool'] }
      const expected = columnCounts(connection, 1, matches, scope)
      expect(batchedCounts(connection, 1, matches, scope, 500)).toEqual(expected)
      expect(batchedCounts(connection, 1, matches, scope, 5)).toEqual(expected)
      expect(store.countMessages(1, matches, scope)).toEqual(expected)
    }
  } finally { connection.close() }
})

it('排除计数仅统计指定代、会话、序号和说话人的匹配消息', () => {
  const { store } = open()
  const { gen, commit } = begin(store)
  commit([seg(1, 'alpha'), seg(1, 'alpha', { segment: 1 }), seg(2, 'alpha', { speaker: 'assistant' }), seg(3, 'alpha', { speaker: 'tool' }), seg(4, 'beta'), seg(5, 'alpha')], 5)
  begin(store, 's2').commit([seg(1, 'alpha')], 1)
  const scope = { speakers: ['user', 'assistant'], excludeMessages: { sessionId: 's1', seqs: [1, 2, 3, 4] } }
  expect(store.countExcluded(gen, 'alpha', scope)).toBe(2)
  expect(store.countExcluded(gen, 'alpha', { ...scope, speakers: ['user', 'assistant', 'tool'] })).toBe(3)
  expect(store.countExcluded(gen + 1, 'alpha', scope)).toBe(0)
  expect(store.countExcluded(gen, 'absent', scope)).toBe(0)
})

it('消息命中项数在范围、说话人、工作目录和上下文过滤后计算，再截候选', () => {
  const { store } = open()
  const { gen, commit } = begin(store)
  commit([seg(1, 'alpha'), seg(2, 'alpha beta'), seg(3, 'alpha beta'), seg(4, 'alpha'), seg(5, 'beta', { speaker: 'tool' })], 5)
  begin(store, 's2').commit([seg(1, 'alpha beta')], 1)
  begin(store, 's3', '/elsewhere').commit([seg(1, 'alpha beta')], 1)
  const opts = { limit: 2, weights: WEIGHTS, coverage: ['alpha', 'beta'], sessionIds: ['s1', 's2', 's3'], speakers: ['user'], cwds: ['/w/app'], excludeSessionIds: ['s2'], excludeMessages: { sessionId: 's1', seqs: [2] } }
  const result = store.search(gen, 'alpha OR beta', opts)
  expect(result.map(row => [row.sessionId, row.seq])).toEqual([['s1', 3], ['s1', 4]])
  const tools = store.search(gen, 'alpha OR beta', { ...opts, limit: 4, speakers: ['user', 'tool'] })
  expect(tools.map(row => row.seq)).toEqual([3, 5, 4, 1])
  expect(tools.map(row => row.coverage)).toEqual([[true, true], [false, true], [true, false], [true, false]])
})

it.each(['计数中途', '排除计数'])('%s 读库抛错时关闭连接并抛出不可用，不返回部分计数', stage => {
  const probe = sqliteProbe()
  const { store } = open({ loadSqlite: () => probe.module })
  const { gen, commit } = begin(store)
  commit([seg(1, 'alpha beta')], 1)
  let queries = 0
  probe.beforeExecute = ({ sql }) => {
    if (sql.startsWith('SELECT COUNT') && ++queries === (stage === '计数中途' ? 3 : 1)) throw new Error('存档读取失败')
  }
  expect(() => stage === '计数中途'
    ? store.countMessages(gen, ['alpha', 'beta'], { sessionIds: ['s1'], speakers: ['user'] })
    : store.countExcluded(gen, 'alpha', { speakers: ['user'], excludeMessages: { sessionId: 's1', seqs: [1] } })).toThrow(DialogueStoreUnavailable)
  expect(queries).toBe(stage === '计数中途' ? 3 : 1)
  probe.beforeExecute = undefined
  expect(texts(store, gen, 'alpha')).toEqual(['alpha beta'])
})
