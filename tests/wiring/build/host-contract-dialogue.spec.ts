import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clip, headingOf, longText, RecordsProbe, refsOf, sessionOrder, verdict } from '../../../scripts/host-contract/dialogue-stage.ts'
import { askHost, isIndexing, notActiveEntries } from '../../../scripts/host-contract/host-search.ts'
import { describeResult, isOnlyReferenced } from '../../../scripts/host-contract/session-tools.ts'
import { DIALOGUE_SEGMENT_GAP, dialogueSessionHeading, givenBeforeNote, messageReferenceNote, renderDialogueLine, wrapDialogueQuote } from '../../../src/search/dialogue-format.ts'
import { MESSAGE_INDEX_RULE, splitIntoSegments } from '../../../src/search/segments.ts'
import { dialogueTokenizer } from '../../../src/search/dialogue-tokenizer.ts'
import { DialogueKeywordStore } from '../../../src/storage/dialogue-keywords.ts'
import { DialogueCatchup } from '../../../src/tools/dialogue-catchup.ts'
import { ownDirectory } from '../../helpers/attribution.ts'
import { messageFrom } from '../../helpers/session-log.ts'
import { DialogueRecordStore } from '../../../src/storage/dialogue-records.ts'
import { DIALOGUE_RECORDS_FILE } from '../../../src/storage/paths.ts'

const at = Date.parse('2026-12-28T10:00:00')
const quote = (ref: string, text: string) => renderDialogueLine({ speaker: 'user', at, text }) + messageReferenceNote(ref)
/** 和插件一样的写法拼两场对话的原话，前面带一行说明。 */
const rendered = '没有一条消息含全部关键词\n' + wrapDialogueQuote([
  `${dialogueSessionHeading('留着的', at)}\n${quote('s-kept#4', '第一段\n\n第二段')}${DIALOGUE_SEGMENT_GAP}${quote('s-kept#9', '后面一句')}`,
  `${dialogueSessionHeading(undefined, at, true)}\n${quote('s-old#7', '归档的话')}`,
].join('\n\n'), '')

describe('从检索结果里认出对话', () => {
  it('会话按出现先后，引用只取这个会话的，会话头各归各的', () => {
    expect(sessionOrder(rendered)).toEqual(['s-kept', 's-old'])
    expect(refsOf(rendered, 's-kept')).toEqual(['s-kept#4', 's-kept#9'])
    expect(headingOf(rendered, 's-kept')).toBe('留着的 · 2026-12-28')
    expect(headingOf(rendered, 's-old')).toBe('已归档 · 2026-12-28')
    expect(headingOf(rendered, 's-other')).toBeUndefined()
  })

  it('只给引用和给全文分得开', () => {
    const note = givenBeforeNote(['s-kept#4', 's-kept#9'])
    expect(refsOf(note, 's-kept')).toEqual(['s-kept#4', 's-kept#9'])
    expect(isOnlyReferenced(note, '后面一句', 's-kept#9')).toBe(true)
    expect(isOnlyReferenced(rendered, '后面一句', 's-kept#9')).toBe(false)
    expect(isOnlyReferenced('过往对话里没有找到。', '后面一句', 's-kept#9')).toBe(false)
  })
})

describe('造长消息', () => {
  it('长消息开头在限长的前几段里，结尾只在后面的段里', () => {
    const segments = splitIntoSegments(longText('开头headprobe', '结尾tailprobe'))
    const indexed = segments.slice(0, MESSAGE_INDEX_RULE.count(segments)).join('')
    expect(indexed).toContain('headprobe')
    expect(indexed).not.toContain('tailprobe')
    expect(segments.join('')).toContain('tailprobe')
  })
})

describe('直接问宿主的搜索服务', () => {
  const serviceWith = (progress: { state: string; counts?: { indexed: number; total: number } } | undefined) => ({
    capabilities: () => ({ enabled: true, indexedFields: [] }),
    async *stream() {
      yield { type: 'matches' as const, items: [{ sessionId: 'a' }, { sessionId: 'b' }] }
      yield { type: 'done' as const, complete: progress === undefined, ...progress && { progress } }
    },
  })

  it('收齐命中的会话和结束时的进度', async () => {
    expect(await askHost(serviceWith({ state: 'indexing', counts: { indexed: 1, total: 9 } }), 'word'))
      .toEqual({ sessions: ['a', 'b'], isComplete: false, progress: { state: 'indexing', counts: { indexed: 1, total: 9 } } })
  })

  it('宿主报还在建就算没建完，带不带计数都一样', () => {
    expect(isIndexing({ state: 'indexing', counts: { indexed: 1, total: 9 } })).toBe(true)
    expect(isIndexing({ state: 'indexing' })).toBe(true)
    expect(isIndexing({ state: 'failed', counts: { indexed: 1, total: 9 } })).toBe(false)
    expect(isIndexing(undefined)).toBe(false)
  })
})

describe('核对宿主和记录库', () => {
  it('列出开着却没起来的配置项，停用的不算', () => {
    const update = async () => {}
    const entries = [
      { options: { id: 'ready' }, fiber: { state: 2 }, update }, { options: { id: 'waiting' }, fiber: { state: 0 }, update },
      { options: { id: 'off', disabled: true }, update }, { options: { id: 'absent' }, update },
    ]
    expect(notActiveEntries({ entries: () => entries, await: async () => {} })).toEqual(['absent:没有实例', 'waiting:0'])
  })

  it('追库后按可读代列出全部段，一条长消息只计一次，移出后不再计入', async ({ onTestFinished }) => {
    const home = mkdtempSync(join(tmpdir(), 'pm-records-probe-'))
    const dir = join(home, 'plastic-memory', 'root')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, DIALOGUE_RECORDS_FILE)
    const log = { info() {}, warn() {}, error() {} }
    const store = new DialogueRecordStore({ path, log })
    const text = longText('开头headprobe', '结尾tailprobe')
    const catchup = new DialogueCatchup({
      store, keywordDir: dir, log, sessionStore: join(home, 'sessions'),
      host: {
        listSessions: async () => ['s', 'gone'].map(id => ({ id, cwd: home, isLive: false, isSubagent: false, delegationDepth: 0, parentSessionId: undefined })),
        readSessionLog: async id => ({ header: { id, isSeeded: false }, inheritedEventCount: 0,
          events: [{ type: 'turn/start', seq: 0, time: 1 }, messageFrom('user', 1, id === 's' ? text : '即将移出', 2)] }),
      },
      noReview: { isMarkedNoReview: async () => false, sessionIds: async () => new Set() },
      tokenizer: () => dialogueTokenizer(), workspacesOf: ownDirectory, knownWorkspaces: async () => [home], isEnabled: () => true,
    })
    onTestFinished(() => { catchup.stop(); rmSync(home, { recursive: true, force: true }) })
    const ready = await catchup.advance(Infinity)
    if (ready.kind !== 'ready') throw new Error('追库未完成')
    const { gen } = ready
    const probe = new RecordsProbe(home)
    expect(probe.generations()).toBe(JSON.stringify([{ gen, is_read: 1 }]))
    expect(probe.isReady()).toBe(true)
    store.enqueue(gen, ['s'])
    expect(probe.isReady()).toBe(false)
    store.dequeue(gen, 's')
    expect(probe.session('gone').indexed).toBe(1)
    catchup.dropSession('gone')
    catchup.stop()
    const db = new DatabaseSync(path)
    try {
      const rows = db.prepare("SELECT id FROM segments WHERE gen = ? AND session_id = 's' ORDER BY id").all(gen)
      expect(rows).toHaveLength(splitIntoSegments(text).length)
      expect(probe.session('s')).toEqual({ segmentIds: rows.map(row => row.id), indexed: 1, isRemoved: false })
      expect(probe.session('gone')).toEqual({ segmentIds: [], indexed: 0, isRemoved: true })
      expect(() => new RecordsProbe(join(home, 'none')).generations()).toThrow('找到 0 个')

      // 记录还在，关键词文件尚未建立，或记录库还没有可读代。
      const empty = { segmentIds: [], indexed: 0, isRemoved: false }
      db.exec('UPDATE generations SET is_read = 0')
      expect(probe.session('s')).toEqual(empty)
      expect(probe.isReady()).toBe(false)
      db.exec('UPDATE generations SET is_read = 1')
      const index = new DialogueKeywordStore(dir, gen)
      index.rebuild()
      expect(probe.session('s')).toEqual(empty)
      expect(probe.isReady()).toBe(false)
      // 重建刚开始，文件已经存在，尚未记下建完的时间。
      try {
        expect(index.builtAt()).toBeUndefined()
        expect(probe.isReady()).toBe(false)
      } finally { index.close() }
    } finally { db.close() }
  })
})

describe('写给人看的结论', () => {
  it('没成立的那项带着实际的值，一项都没查也算不通过', () => {
    expect(verdict([['甲', true, '不写'], ['乙', false, '拿到的']])).toEqual({ ok: false, detail: '甲=对 | 乙=不对，实际 拿到的' })
    expect(verdict([['甲', true, '']]).ok).toBe(true)
    expect(verdict([]).ok).toBe(false)
    expect(clip('一二三四五六', 4)).toBe('"一二 …… 五六"')
  })

  it('官方工具的结果给没给完整看得出来', () => {
    const content = [{ type: 'text', text: '原文' }]
    expect(describeResult({ content, value: '原文' })).toBe('isError=false content块=text content字数=2 value=字数2 逐字相同=true')
    expect(describeResult({ content, value: '更长的原文' })).toContain('逐字相同=false')
    expect(describeResult({ content, isError: true })).toContain('isError=true')
  })
})
