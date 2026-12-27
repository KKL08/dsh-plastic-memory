import { expect, it } from 'vitest'
import { identityOf, marksOf, messageKey, segmentKey, turnKey } from '../../src/search/message-identity.ts'
import { quoteTurnKey, pickTurnMessages } from '../../src/search/memory-quotes.ts'
import { buildWindows, DIALOGUE_MAX_WINDOWS } from '../../src/search/dialogue-windows.ts'
import type { DialogueSegment, FusedDialogueMessage } from '../../src/search/dialogue-rank.ts'

const marks = { sourceHost: 'other-host', fingerprint: 'f1' }
const segment = (seq: number, rest: Partial<DialogueSegment> = {}): DialogueSegment => ({ sessionId: 's', seq, turnSeq: 0, segment: 0, at: undefined, speaker: 'user', text: '甲', ...rest })
const hit = (seq: number, rank: number, rest: Partial<DialogueSegment>): FusedDialogueMessage => {
  const { segment: _segment, text: _text, ...message } = segment(seq, rest)
  return { ...message, rank, tier: 'all', matched: ['甲'], matchedTermCount: 1, score: -1, segmentCount: 1, via: ['original'], isPureSemantic: false, originalMatched: ['甲'],
    segments: [{ ...segment(seq, rest), matched: ['甲'] }] }
}

it('只有会话和序号的身份，键就是这两样（段键加段号、轮键用轮起点）', () => {
  expect(messageKey({ sessionId: 's"1', seq: 12 })).toBe('["s\\"1",12]')
  expect(segmentKey({ sessionId: 's', seq: 12, segment: 3 })).toBe('["s",12,3]')
  expect(turnKey({ sessionId: 's', turnSeq: 10 })).toBe('["s",10]')
  expect(quoteTurnKey('s', 10)).toBe(turnKey({ sessionId: 's', turnSeq: 10 }))
})

it('可选项写成 undefined 和不写一样', () => {
  const bare = { sessionId: 's', seq: 12 }
  const blank = { ...bare, sourceHost: undefined, fingerprint: undefined }
  expect(messageKey(blank)).toBe(messageKey(bare))
  expect(segmentKey({ ...blank, segment: 0 })).toBe(segmentKey({ ...bare, segment: 0 }))
  expect(Object.keys(identityOf(blank))).toEqual(['sessionId', 'seq'])
  expect(marksOf(blank)).toEqual({})
})

it('同一会话同一序号，来源宿主或指纹不同就是两条消息', () => {
  const bare = { sessionId: 's', seq: 12 }
  const variants = [bare, { ...bare, sourceHost: 'a' }, { ...bare, fingerprint: 'a' }, { ...bare, sourceHost: 'a', fingerprint: 'a' }, { ...bare, sourceHost: 'a', fingerprint: 'b' }]
  expect(new Set(variants.map(messageKey)).size).toBe(variants.length)
  expect(new Set(variants.map(v => segmentKey({ ...v, segment: 0 }))).size).toBe(variants.length)
  expect(messageKey(identityOf({ ...bare, ...marks, turnSeq: 10 } as never))).toBe(messageKey({ ...bare, ...marks }))
})

it('窗口里的命中和邻居、已给过的消息、附的原话都带着完整身份', () => {
  const messages = [hit(2, 0, marks), hit(9, 1, { ...marks, fingerprint: 'f2' })]
  const fill = buildWindows({
    messages, fillMessages: [], budgetTokens: 1000, attachedTurns: new Set(), given: new Set(), alreadyGiven: new Set([segmentKey(messages[1]!.segments[0]!)]),
    neighbors: new Map([[messageKey(messages[0]!), { after: { ...segment(3, { ...marks, fingerprint: 'f3' }), segmentCount: 1 } }]]), costOf: () => 1, maxWindows: DIALOGUE_MAX_WINDOWS,
  })
  expect(fill.windows.flatMap(w => w.messages).map(identityOf)).toEqual([{ sessionId: 's', seq: 2, ...marks }, { sessionId: 's', seq: 3, sourceHost: 'other-host', fingerprint: 'f3' }])
  expect(fill.givenBefore).toEqual([{ sessionId: 's', seq: 9, sourceHost: 'other-host', fingerprint: 'f2' }])
  expect(pickTurnMessages([segment(1, marks)], [])).toMatchObject([{ seq: 1, ...marks }])
})
