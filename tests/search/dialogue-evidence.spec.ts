import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DialogueRecordStore, DialogueStoreUnavailable, type DialogueSegmentInput } from '../../src/storage/dialogue-records.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { messageKey } from '../../src/search/message-identity.ts'
import { MESSAGE_INDEX_MAX_TOKENS, SEGMENT_MAX_TOKENS } from '../../src/search/segments.ts'
import { estimateTokens } from '../../src/snapshot.ts'

const LOG = { info() {}, warn() {}, error() {} }
const versions = { segmentRule: 1, tokenizer: 1, intake: 1 }
let dir: string
let db: DialogueRecordStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-dialogue-evidence-'))
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG })
})
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })

const row = (seq: number, rest: Partial<DialogueSegmentInput> = {}): DialogueSegmentInput => ({ seq, segment: 0, turnSeq: 0, speaker: 'user', text: `第 ${seq} 条`, ...rest })

function prepare(tokenizer = 1): number {
  const state = db.prepare({ ...versions, tokenizer }, '', '/sessions')
  if (state.status === 'none') throw new Error('没建成库')
  return state.write.gen
}

function write(gen: number, sessionId: string, segments: DialogueSegmentInput[], turns: Array<{ turnSeq: number; at?: number }> = []): number {
  const session = db.startSession(gen, sessionId, { cwd: undefined, isSubagent: false })!
  expect(db.commitBatch({ gen, sessionId, revision: session.revision, dictionary: '', fromWatermark: session.watermark, watermark: Math.max(...segments.map(s => s.seq)), segments, turns,
    index: [...new Set(segments.map(s => s.seq))].map(seq => ({ seq, w: '', b: '', c: '' })) })).toBe(true)
  return session.revision
}

function open() {
  const read = createDialogueEvidence(db).open()
  if (read.status === 'none') throw new Error('没有库')
  return read
}

it('还没有库：只有状态', () => {
  expect(createDialogueEvidence(db).open()).toEqual({ status: 'none' })
})

it('库的状态分在建、可读、重建中；重建时读的是旧的一代，切过去之后开头那次读取不再是现行的', () => {
  const first = prepare()
  write(first, 's', [row(1)])
  const building = open()
  expect(building).toMatchObject({ status: 'building', gen: first })
  db.completeBuild(first)
  const ready = open()
  expect(ready).toMatchObject({ status: 'ready', gen: first })
  const second = prepare(2)
  const rebuilding = open()
  expect(rebuilding).toMatchObject({ status: 'rebuilding', gen: first })
  expect(rebuilding.segmentsBetween({ sessionId: 's', seq: 1 }, 0, 9).map(s => s.seq)).toEqual([1])
  expect([building, ready, rebuilding].map(read => read.isCurrent())).toEqual([true, true, true])
  db.completeBuild(second)
  expect([building, ready, rebuilding].map(read => read.isCurrent())).toEqual([false, false, false])
  expect(open().isCurrent()).toBe(true)
  db.destroy()
  expect(rebuilding.isCurrent()).toBe(false)
})

it('取一条消息的段只给进索引的开头部分，总段数照实；消息不在了给空段和零', () => {
  const gen = prepare()
  const text = '汉'.repeat(400)
  expect(estimateTokens(text)).toBeLessThanOrEqual(SEGMENT_MAX_TOKENS)
  const total = 60
  write(gen, 's', Array.from({ length: total }, (_, segment) => row(5, { segment, text })))
  const read = open().indexedSegments({ sessionId: 's', seq: 5 })
  expect(read.segmentCount).toBe(total)
  expect(read.segments.map(s => s.segment)).toEqual(Array.from({ length: Math.floor(MESSAGE_INDEX_MAX_TOKENS / estimateTokens(text)) }, (_, i) => i))
  expect(open().indexedSegments({ sessionId: 's', seq: 6 })).toEqual({ segments: [], segmentCount: 0 })
  expect(open().segmentsBetween({ sessionId: 's', seq: 5 }, 5, 5)).toHaveLength(total)
})

it('取一条消息的全部段：进索引的开头之后的也在，总段数照实；消息不在了给空段和零', () => {
  const gen = prepare()
  const text = '汉'.repeat(400)
  const total = 60
  write(gen, 's', [row(4), ...Array.from({ length: total }, (_, segment) => row(5, { segment, text: segment === total - 1 ? '尾巴上的话' : text })), row(6)])
  const read = open()
  expect(read.indexedSegments({ sessionId: 's', seq: 5 }).segments.map(s => s.text)).not.toContain('尾巴上的话')
  const whole = read.allSegments({ sessionId: 's', seq: 5 })
  expect(whole.segmentCount).toBe(total)
  expect(whole.segments.map(s => [s.seq, s.segment])).toEqual(Array.from({ length: total }, (_, i) => [5, i]))
  expect(whole.segments.at(-1)!.text).toBe('尾巴上的话')
  expect(read.allSegments({ sessionId: 's', seq: 7 })).toEqual({ segments: [], segmentCount: 0 })
})

it('取全部段每次现读：同一次读取里会话中途被移出，再取就没有了', () => {
  const gen = prepare()
  write(gen, 's', [row(1)])
  const read = open()
  expect(read.allSegments({ sessionId: 's', seq: 1 }).segments).toHaveLength(1)
  db.removeSession('s')
  expect(read.allSegments({ sessionId: 's', seq: 1 })).toEqual({ segments: [], segmentCount: 0 })
})

it('同一次读取里一条消息的段只查一次库；另开一次读取重新查', () => {
  const gen = prepare()
  write(gen, 's', [row(1), row(2)])
  const indexedSegmentsOf = vi.spyOn(db, 'indexedSegmentsOf')
  const read = open()
  const first = read.indexedSegments({ sessionId: 's', seq: 1 })
  expect(read.indexedSegments({ sessionId: 's', seq: 1 })).toEqual(first)
  expect(read.indexedSegments({ sessionId: 's', seq: 2 }).segments.map(s => s.seq)).toEqual([2])
  expect(indexedSegmentsOf.mock.calls.map(call => call[2])).toEqual([1, 2])
  expect(open().indexedSegments({ sessionId: 's', seq: 1 })).toEqual(first)
  expect(indexedSegmentsOf).toHaveBeenCalledTimes(3)
})

it('按序号范围取段和取轮次只看目标所在的会话，空轮也在', () => {
  const gen = prepare()
  write(gen, 's', [row(1), row(3, { turnSeq: 2 }), row(3, { turnSeq: 2, segment: 1 }), row(7, { turnSeq: 6 })], [{ turnSeq: 0, at: 10 }, { turnSeq: 2 }, { turnSeq: 4, at: 30 }, { turnSeq: 6 }])
  write(gen, 'other', [row(3)], [{ turnSeq: 1 }])
  const read = open()
  expect(read.segmentsBetween({ sessionId: 's', seq: 7 }, 1, 3).map(s => [s.sessionId, s.seq, s.segment])).toEqual([['s', 1, 0], ['s', 3, 0], ['s', 3, 1]])
  expect(read.turns({ sessionId: 's', seq: 7 })).toEqual([{ turnSeq: 0, at: 10 }, { turnSeq: 2, at: undefined }, { turnSeq: 4, at: 30 }, { turnSeq: 6, at: undefined }])
})

it('邻居按目标的身份键给出，带再外一条的序号；没有邻居的目标是空对象', () => {
  const gen = prepare()
  write(gen, 's', [row(1), row(2), row(4), row(6), row(8)])
  write(gen, 'alone', [row(1)])
  const marked = { sessionId: 's', seq: 4, fingerprint: 'f' }
  const result = open().neighbors([marked, { sessionId: 'alone', seq: 1 }], { sessionId: 's', seqs: [6] })
  expect([...result.keys()]).toEqual([messageKey(marked), messageKey({ sessionId: 'alone', seq: 1 })])
  expect(result.get(messageKey(marked))).toMatchObject({ before: { sessionId: 's', seq: 2, segmentCount: 1 }, beforeBeyond: 1, after: { sessionId: 's', seq: 8 } })
  expect(result.get(messageKey(marked))).not.toHaveProperty('afterBeyond')
  expect(result.get(messageKey({ sessionId: 'alone', seq: 1 }))).toEqual({})
})

it('收录状态和在不在队里分开问：没收过的会话也可能在队里', () => {
  const gen = prepare()
  const revision = write(gen, 's', [row(3)])
  db.enqueue(gen, ['waiting'])
  const read = open()
  expect(read.session('s')).toMatchObject({ watermark: 3, revision, isRemoved: false })
  expect(read.session('waiting')).toBeUndefined()
  expect(['s', 'waiting'].map(read.isQueued)).toEqual([false, true])
})

it('向量范围给出读的那一代和各会话的修订号，移出的、没收过的不在里面', () => {
  const gen = prepare()
  const kept = write(gen, 'b', [row(1)])
  const other = write(gen, 'a', [row(1)])
  write(gen, 'gone', [row(1)])
  db.removeSession('gone')
  expect(open().vectorScope(new Set(['b', 'gone', 'never', 'a']))).toEqual({ gen, sessions: [{ sessionId: 'b', revision: kept }, { sessionId: 'a', revision: other }] })
})

it('各方法单独拿出来也能用；库读不了时照原样报这一次用不了', () => {
  const gen = prepare()
  write(gen, 's', [row(1)], [{ turnSeq: 0 }])
  const { turns, segmentsBetween, isCurrent } = open()
  expect([turns({ sessionId: 's', seq: 1 }).length, segmentsBetween({ sessionId: 's', seq: 1 }, 1, 1).length, isCurrent()]).toEqual([1, 1, true])
  const broken = createDialogueEvidence(Object.assign(Object.create(db) as DialogueRecordStore, { state: () => { throw new DialogueStoreUnavailable('被占着', true) } }))
  expect(() => broken.open()).toThrow(DialogueStoreUnavailable)
})
