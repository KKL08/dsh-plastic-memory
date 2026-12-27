import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { recordSessionToolDialogue } from '../../src/hosts/dsh/session-tools.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { FullTextLedger } from '../../src/search/full-text-ledger.ts'
import { MESSAGE_INDEX_MAX_TOKENS, splitIntoSegments } from '../../src/search/segments.ts'
import { estimateTokens } from '../../src/snapshot.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { eventReadText, eventSearchText, okResult } from '../helpers/session-tools.ts'

let dir: string
let db: DialogueRecordStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-session-tools-'))
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: { info() {}, warn() {}, error() {} } })
})
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })

/** 库里收好一条消息，宿主裁剪阈值够高，官方工具给出 output；交回库里的各段和按某个阈值问「给过没有」。 */
function given(text: string, name: string, args: object, output: string) {
  const state = db.prepare({ segmentRule: 1, tokenizer: 1, intake: 1 }, '', '/sessions')
  if (state.status === 'none') throw new Error('没建成库')
  const { gen } = state.write
  const { revision, watermark } = db.startSession(gen, 'sess-a', { cwd: undefined, isSubagent: false })!
  const segments = splitIntoSegments(text).map((part, segment) => ({ seq: 1, segment, turnSeq: 0, speaker: 'user' as const, text: part }))
  db.commitBatch({ gen, sessionId: 'sess-a', revision, dictionary: '', fromWatermark: watermark, watermark: 1, segments, turns: [], index: [{ seq: 1, w: '', b: '', c: '' }] })
  const ledger = new FullTextLedger()
  const session = { header: { id: 'sess-hot' } }
  recordSessionToolDialogue(
    { name, arguments: args, agent: { session } } as unknown as ToolExecution, okResult(output) as ToolExecutionResult,
    { ledger, evidence: createDialogueEvidence(db), host: { toolResultPrunerOf: () => ({ config: { thresholdChars: 100_000 } }) } },
  )
  return segments.map(segment => (threshold: number) => ledger.hasSegment(session, { sessionId: 'sess-a', ...segment }, threshold))
}

it('宿主裁剪阈值够高时，读取工具给过的长消息，超出索引范围的段也逐段记了；长度按这次结果的码点数记，之后阈值比它低就不算给过', () => {
  const text = Array.from({ length: 900 }, (_, i) => `第 ${i} 天🏕沿着河走，晚上在营地写日记。\n`).join('')
  expect(estimateTokens(text)).toBeGreaterThan(MESSAGE_INDEX_MAX_TOKENS)
  const output = eventReadText('sess-a', messageFrom('user', 1, text))
  const wasGiven = given(text, 'session_event_read', { session_id: 'sess-a', seq: 1 }, output)
  expect(wasGiven.length).toBeGreaterThan(20)
  const chars = Array.from(output).length
  expect(wasGiven.map(has => has(chars))).toEqual(wasGiven.map(() => true))
  expect(wasGiven.map(has => has(chars - 1))).toEqual(wasGiven.map(() => false))
})

it.each([
  ['宿主拼多个文本块时插进换行', '帐篷一顶睡袋两个', '帐篷一顶\n睡袋两个'],
  ['宿主建索引前合成了字符', 'cafe\u0301 订位', 'caf\u00e9 订位'],
])('%s：照样认出是整条正文', (_, text, snippet) => {
  const [has] = given(text, 'session_event_search', { session_id: 'sess-a', query: 'x' }, eventSearchText('0.4', 'sess-a', [{ seq: 1, snippet: snippet.replace(/\s+/g, ' ') }]))
  expect(has!(Infinity)).toBe(true)
})
