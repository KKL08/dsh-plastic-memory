import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DialogueRecordStore, DialogueStoreUnavailable } from '../../src/storage/dialogue-records.ts'
import type { DialogueNeighbors, DialogueRecordStoreOptions, DialogueSegmentInput } from '../../src/storage/dialogue-records.ts'
import { sqliteProbe } from '../helpers/sqlite-probe.ts'
import { secondConnection } from '../helpers/second-connection.ts'

const versions = { segmentRule: 1, tokenizer: 1, intake: 1 }
const dictionary = '词典'
const sessionRoot = '/sessions'
let dir: string
let store: DialogueRecordStore | undefined

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-dialogue-neighbors-')) })
afterEach(async () => {
  store?.close()
  store = undefined
  await rm(dir, { recursive: true, force: true })
})

const storePath = () => join(dir, 'dialogue-records.sqlite')

function open(loadSqlite?: DialogueRecordStoreOptions['loadSqlite']) {
  store = new DialogueRecordStore({ path: storePath(), log: { info: () => {}, warn: () => {}, error: () => {} }, loadSqlite })
  const state = store.prepare(versions, dictionary, sessionRoot)
  if (state.status === 'none') throw new Error('准备后应当有库')
  return { db: store, gen: state.write.gen }
}

function segment(seq: number, extra: Partial<DialogueSegmentInput> = {}): DialogueSegmentInput {
  return { seq, segment: 0, turnSeq: 0, speaker: 'user', text: `片段 ${seq}`, ...extra }
}

function write(db: DialogueRecordStore, gen: number, sessionId: string, segments: readonly DialogueSegmentInput[]) {
  const session = db.startSession(gen, sessionId, { cwd: undefined, isSubagent: false })!
  expect(db.commitBatch({
    gen, sessionId, revision: session.revision, dictionary, fromWatermark: session.watermark,
    watermark: Math.max(...segments.map(row => row.seq)), segments, turns: [],
    index: [...new Set(segments.map(row => row.seq))].map(seq => ({ seq, w: '片段', b: '', c: '' })),
  })).toBe(true)
}

function neighborSeqs(result: Map<string, DialogueNeighbors>, sessionId: string, seq: number) {
  const { before, beforeBeyond, after, afterBeyond } = result.get(JSON.stringify([sessionId, seq]))!
  return { before: before?.seq, beforeBeyond, after: after?.seq, afterBeyond }
}

it('按序号取最近的用户或助手消息，跨过工具调用和序号空档', () => {
  const { db, gen } = open()
  write(db, gen, 's', [
    segment(1, { at: 90 }), segment(4, { speaker: 'assistant', at: 10 }), segment(5, { speaker: 'tool', at: 20 }),
    segment(7, { at: 30 }), segment(8, { speaker: 'tool', at: 40 }), segment(11, { at: 80 }), segment(16, { at: 50 }),
  ])
  const result = db.neighborsOf(gen, [{ sessionId: 's', seq: 7 }], {})
  expect(neighborSeqs(result, 's', 7)).toEqual({ before: 4, beforeBeyond: 1, after: 11, afterBeyond: 16 })
})

it('上下文中的消息从邻居和再外一条中排除，其他会话的相同序号仍可返回', () => {
  const { db, gen } = open()
  const sessions = ['当前会话', '另一个会话']
  const rows = Array.from({ length: 9 }, (_, index) => segment(index + 1))
  for (const sessionId of sessions) write(db, gen, sessionId, rows)

  const result = db.neighborsOf(gen, sessions.map(sessionId => ({ sessionId, seq: 5 })), {
    excludeMessages: { sessionId: '当前会话', seqs: [2, 4, 6, 8] },
  })
  expect(neighborSeqs(result, '当前会话', 5)).toEqual({ before: 3, beforeBeyond: 1, after: 7, afterBeyond: 9 })
  expect(neighborSeqs(result, '另一个会话', 5)).toEqual({ before: 4, beforeBeyond: 3, after: 6, afterBeyond: 7 })
})

it('三段消息成为邻居时返回第零段的原文和定位信息，总段数是三', () => {
  const { db, gen } = open()
  const text = '第一段\u0000续文'
  write(db, gen, 's', [
    segment(6, { text, turnSeq: 5, at: 42, speaker: 'assistant' }),
    segment(6, { text: '第二段', turnSeq: 5, at: 42, speaker: 'assistant', segment: 1 }),
    segment(6, { text: '第三段', turnSeq: 5, at: 42, speaker: 'assistant', segment: 2 }),
    segment(9),
  ])

  const result = db.neighborsOf(gen, [{ sessionId: 's', seq: 9 }], {})
  expect(result.get('["s",9]')).toStrictEqual({
    before: { sessionId: 's', seq: 6, segment: 0, segmentCount: 3, text, turnSeq: 5, at: 42, speaker: 'assistant' },
  })
})

it('会话开头只有后邻居，末尾只有前邻居', () => {
  const { db, gen } = open()
  write(db, gen, 's', [segment(1), segment(3)])
  const result = db.neighborsOf(gen, [{ sessionId: 's', seq: 1 }, { sessionId: 's', seq: 3 }], {})
  expect(Object.keys(result.get('["s",1]')!)).toEqual(['after'])
  expect(result.get('["s",1]')!.after?.seq).toBe(3)
  expect(Object.keys(result.get('["s",3]')!)).toEqual(['before'])
  expect(result.get('["s",3]')!.before?.seq).toBe(1)
})

it('目标是工具消息时仍取两侧的用户和助手消息', () => {
  const { db, gen } = open()
  write(db, gen, 's', [segment(1), segment(2, { speaker: 'tool' }), segment(3, { speaker: 'tool' }), segment(6, { speaker: 'assistant' })])
  const result = db.neighborsOf(gen, [{ sessionId: 's', seq: 2 }], {})
  expect(neighborSeqs(result, 's', 2)).toEqual({ before: 1, beforeBeyond: undefined, after: 6, afterBeyond: undefined })
})

it('一条查询取完不同会话的目标，各自返回所在会话的邻居', () => {
  const probe = sqliteProbe()
  const { db, gen } = open(() => probe.module)
  const first = '会话 "甲"'
  const second = '会话 \\乙'
  write(db, gen, first, [segment(1), segment(5), segment(8)])
  write(db, gen, second, [segment(2), segment(5), segment(9)])

  const targets = [{ sessionId: first, seq: 5 }, { sessionId: second, seq: 5 }]
  const { result, statements } = probe.record(() => db.neighborsOf(gen, targets, {}))
  expect(statements).toHaveLength(1)
  expect(result.size).toBe(2)
  expect(result.get(JSON.stringify([first, 5]))).toMatchObject({ before: { sessionId: first, seq: 1 }, after: { sessionId: first, seq: 8 } })
  expect(result.get(JSON.stringify([second, 5]))).toMatchObject({ before: { sessionId: second, seq: 2 }, after: { sessionId: second, seq: 9 } })
})

it('重建时两代并存，邻居和总段数取自指定的一代', () => {
  const { db, gen } = open()
  write(db, gen, 's', [segment(1), segment(3, { text: '旧段' }), segment(7), segment(12), segment(15)])
  expect(db.completeBuild(gen)).toBe(true)
  const next = db.prepare({ ...versions, segmentRule: 2 }, dictionary, sessionRoot)
  if (next.status !== 'rebuilding') throw new Error('应当同时保有两代')
  write(db, next.write.gen, 's', [segment(2), segment(3), segment(3, { segment: 1 }), segment(4), segment(7), segment(9), segment(14)])

  const targets = [{ sessionId: 's', seq: 7 }]
  const result = db.neighborsOf(gen, targets, {})
  expect(neighborSeqs(result, 's', 7)).toEqual({ before: 3, beforeBeyond: 1, after: 12, afterBeyond: 15 })
  expect(result.get('["s",7]')?.before).toMatchObject({ text: '旧段', segmentCount: 1 })
  expect(neighborSeqs(db.neighborsOf(next.write.gen, targets, {}), 's', 7)).toEqual({ before: 4, beforeBeyond: 3, after: 9, afterBeyond: 14 })
})

it('目标会话的原话被删光后，邻居和再外一条都为空', () => {
  const { db, gen } = open()
  write(db, gen, '旧会话', [segment(1), segment(2), segment(3)])
  write(db, gen, '仍存在的会话', [segment(1), segment(2), segment(3)])
  db.removeSession('旧会话')

  const target = { sessionId: '旧会话', seq: 2 }
  const result = db.neighborsOf(gen, [target], {})
  expect(result).toEqual(new Map([[JSON.stringify([target.sessionId, target.seq]), {}]]))
})

it('读取段失败时抛出对话记录库不可用', () => {
  const { db, gen } = open()
  write(db, gen, 's', [segment(1), segment(3)])
  const other = secondConnection(storePath())
  try { other.exec('DROP TABLE segments') }
  finally { other.close() }

  expect(() => db.neighborsOf(gen, [{ sessionId: 's', seq: 1 }], {})).toThrow(DialogueStoreUnavailable)
})
