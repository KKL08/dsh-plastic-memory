import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assembleCore } from '../../src/assembly/core.ts'
import { DIALOGUE_INTAKE_VERSION } from '../../src/search/dialogue-intake.ts'
import { keywordTerms, keywordText } from '../../src/search/dialogue-keyword-text.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { SEGMENT_RULE_VERSION } from '../../src/search/segments.ts'
import type { RawEvent } from '../../src/session-log.ts'
import { DialogueKeywordStore, listKeywordFiles } from '../../src/storage/dialogue-keywords.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { DIALOGUE_RECORDS_FILE } from '../../src/storage/paths.ts'
import { DialogueCatchup, RECONCILE_INTERVAL_MS } from '../../src/tools/dialogue-catchup.ts'
import type { DialogueCatchupDeps } from '../../src/tools/dialogue-catchup.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { coreInputs } from '../helpers/core-inputs.ts'

let dir: string
let tokenizer: DialogueTokenizer
const opened: Array<{ close(): void }> = []
const log = { info() {}, warn() {}, error() {} }
const current = { sessionId: 'cur', workspacePath: '/proj', isSubagent: false }
const sessionStore = '/sessions'
const recordsPath = () => join(dir, DIALOGUE_RECORDS_FILE)
const path = (gen = 1) => join(dir, `dialogue-keywords-v1-g${gen}.sqlite`)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pm-keyword-catchup-'))
  tokenizer = await dialogueTokenizer()
})
afterEach(() => {
  for (const connection of opened.splice(0)) connection.close()
  rmSync(dir, { recursive: true, force: true })
})

function records() {
  const store = new DialogueRecordStore({ path: recordsPath(), log })
  opened.push(store)
  return store
}

function index(gen = 1) {
  const store = new DialogueKeywordStore(dir, gen)
  opened.push(store)
  return store
}

function hits(word: string, gen = 1) {
  const store = index(gen)
  const scope = { sessions: store.sessions(), speakers: ['user', 'assistant', 'tool'] as const }
  const { docIds } = store.search(keywordTerms(word, tokenizer)[0]!.expressions, scope)
  return store.messages(docIds).map(m => [m.sessionId, m.seq])
}

function events(...texts: string[]): RawEvent[] {
  return [
    { seq: 0, time: 100, type: 'turn/start', data: {} },
    ...texts.map((text, i) => ({ seq: i + 1, time: 101 + i, type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } })),
    { seq: texts.length + 1, time: 101 + texts.length, type: 'turn/end', data: {} },
  ]
}

function rig(extra: Partial<DialogueCatchupDeps> = {}) {
  const store = records()
  const sessions = new Map<string, RawEvent[]>()
  const reads: string[] = []
  const marked = new Set<string>()
  const clock = { now: 100_000 }
  const catchup = new DialogueCatchup({
    store, keywordDir: dir, log, sessionStore,
    host: {
      listSessions: async () => [...sessions.keys()].map(id => ({
        id, isSubagent: false, isLive: false, delegationDepth: 0, cwd: '/proj', parentSessionId: undefined,
      })),
      async readSessionLog(id) {
        reads.push(id)
        return sessions.has(id) ? { header: { id, isSeeded: false }, inheritedEventCount: 0, events: sessions.get(id)! } : null
      },
    },
    noReview: { isMarkedNoReview: async id => marked.has(id), sessionIds: async () => new Set(marked) },
    tokenizer: async () => tokenizer,
    workspacesOf: ownDirectory, knownWorkspaces: async () => ['/proj'], isEnabled: () => true,
    now: () => clock.now, pause: async () => {}, ...extra,
  })
  opened.push({ close: () => catchup.stop() })
  function prepare() {
    const state = store.prepare({ segmentRule: SEGMENT_RULE_VERSION, tokenizer: tokenizer.tokenizerVersion, intake: DIALOGUE_INTAKE_VERSION },
      tokenizer.dictionaryVersion ?? '', sessionStore)
    if (state.status === 'none') throw new Error('未建库')
    return state.write.gen
  }
  // 直接准备只有正文和旧全文行的库，宿主清单里保留会话，不提供可补建的日志。
  function seed(id: string, texts: string[], at = 1, db = store) {
    const gen = prepare()
    sessions.set(id, [])
    const { revision, watermark } = db.startSession(gen, id, { cwd: '/proj', isSubagent: false })!
    const messages = texts.map((text, i) => ({ text, seq: watermark + 1 + i }))
    expect(db.commitBatch({
      gen, sessionId: id, revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: watermark,
      watermark: watermark + texts.length + 1, turns: [],
      segments: messages.flatMap(({ text, seq }) => text.split('|').map((part, segment) =>
        ({ seq, turnSeq: 0, segment, at, speaker: 'assistant', text: part }))),
      index: messages.map(({ text, seq }) => ({ seq, ...tokenizer.columns(text.replaceAll('|', '')) })),
    })).toBe(true)
    return revision
  }
  return { store, catchup, clock, sessions, reads, marked, prepare, seed }
}

describe('收录和补建', () => {
  it('装配时索引跟着指定的记录库目录走，标为不回看会同步删除最后一个会话', async () => {
    const inputs = coreInputs(dir)
    inputs.capabilities.host.readSessionLog = async id => ({ header: { id, isSeeded: false }, inheritedEventCount: 0, events: events('wired') })
    vi.useFakeTimers({ toFake: ['Date'], now: 100_000 })
    const core = assembleCore({ ...inputs, environment: { ...inputs.environment, dialogueRecordsDir: dir } })
    try {
      await core.dialogueCatchup.beforeSearch(current, 300, 0)
      expect(existsSync(path())).toBe(true)
      expect(listKeywordFiles(inputs.environment.localStateDir)).toEqual([])
      expect(hits('wired')).toEqual([['cur', 1]])
      await core.noReview.mark('cur', 200)
      expect(existsSync(path())).toBe(false)
    } finally {
      vi.useRealTimers()
      for (const cleanup of [...core.cleanups].reverse()) await cleanup.run()
    }
  })

  it('第一批正文提交后就在索引里，耗尽预算也不用等补建', async () => {
    const r = rig({ batchMessages: 1, pause: async () => { r.clock.now += 150 } })
    r.sessions.set('s', events('first', 'second'))
    await r.catchup.advance(150)
    expect(hits('first')).toEqual([['s', 1]])
    expect(hits('second')).toEqual([])
    expect(index().builtAt()).toBeUndefined()
    expect(r.catchup.keywordStatus(1, ['s'])).toMatchObject({ available: true, lagging: false, coveredSessions: 1 })
  })

  it.each([true, false])('旧全文写入为 %s 时，当前会话整条直写，空批也推进水位', async write => {
    const { catchup, store, sessions } = rig({ writeFullTextIndex: () => write })
    sessions.set('cur', events('first ' + 'hello world '.repeat(6500) + 'get_user_name'))
    await catchup.beforeSearch(current, 300, 0)
    expect(hits('getusername')).toEqual([['cur', 1]])
    expect(index().messages([1])).toMatchObject([{ seq: 1, at: 101 }])
    expect(store.search(1, tokenizer.match('first')!.all, { limit: 5, weights: [4, 2, 1] })).toHaveLength(write ? 1 : 0)
    expect(index().builtAt()).toBeUndefined()
    sessions.get('cur')!.push({ seq: 3, time: 103, type: 'turn/start', data: {} })
    await catchup.beforeSearch(current, 300, 0)
    expect(index().sessions()).toMatchObject([{ indexedThrough: 3 }])
    expect(catchup.keywordStatus(1, ['cur'])).toMatchObject({ available: true, lagging: false, coveredSessions: 1 })
  })

  it('索引写失败不回滚正文，只有放行了落后会话才报落后，下一拍补齐', async () => {
    const warn = vi.fn()
    const { catchup, store, sessions, clock } = rig({ log: { ...log, warn } })
    sessions.set('cur', events('first'))
    await catchup.advance(150)
    const built = clock.now
    expect(index().builtAt()).toBe(built)
    const db = new DatabaseSync(path())
    try {
      db.exec("CREATE TRIGGER full BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, '磁盘已满'); END")
      sessions.get('cur')!.push({ ...events('later')[1]!, seq: 3 })
      expect(await catchup.beforeSearch(current, 300, 0)).toMatchObject({ kind: 'ready', isCaughtUp: true })
      expect(store.segmentsOf(1, 'cur', 3, 3)[0]!.text).toBe('later')
      expect(hits('later')).toEqual([])
      expect(catchup.keywordStatus(1, ['cur'])).toMatchObject({ available: true, builtAt: built, lagging: true })
      expect(catchup.keywordStatus(1, ['other'])).toMatchObject({ lagging: false })
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/关键词索引.*磁盘已满/))
      db.exec('DROP TRIGGER full')
    } finally { db.close() }
    clock.now++
    await catchup.advance(150)
    expect(hits('later')).toEqual([['cur', 3]])
    expect(catchup.keywordStatus(1, ['cur'])).toMatchObject({ lagging: false, builtAt: built })
  })

  it('索引打不开时正文照收，状态报不可用，恢复后不重读日志', async () => {
    const { catchup, sessions, reads, store } = rig()
    mkdirSync(path())
    sessions.set('cur', events('saved'))
    expect(await catchup.advance(150)).toMatchObject({ kind: 'ready' })
    expect(store.session(1, 'cur')!.watermark).toBe(2)
    expect(catchup.keywordStatus(1, ['cur'])).toEqual({ available: false })
    rmSync(path(), { recursive: true })
    await catchup.advance(150)
    expect(hits('saved')).toEqual([['cur', 1]])
    expect(reads).toEqual(['cur'])
  })

  it.each(['直写', '补建', '查状态'])('%s时索引打不开，同一原因只警告一次', async step => {
    const warn = vi.fn()
    const r = rig({ log: { ...log, warn }, batchMessages: 1, pause: async () => { r.clock.now += 150 } })
    mkdirSync(path())
    r.prepare()
    if (step === '直写') r.sessions.set('cur', events('first', 'second'))
    if (step === '补建') r.seed('cur', ['saved'])
    if (step !== '查状态') await r.catchup.advance(150)
    else r.catchup.keywordStatus(1, ['cur'])
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('关键词索引'))
    r.catchup.keywordStatus(1, ['cur'])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('删除会话时索引正忙不警告，其他读写失败只警告一次', async () => {
    const warn = vi.fn()
    const r = rig({ log: { ...log, warn } })
    r.sessions.set('cur', events('saved'))
    await r.catchup.advance(150)
    const db = new DatabaseSync(path())
    try {
      db.exec('BEGIN IMMEDIATE')
      r.catchup.dropSession('cur')
      expect(warn).not.toHaveBeenCalled()
      db.exec("ROLLBACK; CREATE TRIGGER blocked BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, '删除失败'); END")
      r.catchup.dropSession('cur')
      r.catchup.dropSession('cur')
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/关键词索引.*删除失败/))
    } finally { db.close() }
  })

  it('老库先补最近会话，按消息拼段，中途停止后重开接着补，空会话也追平', async () => {
    const r = rig({ batchMessages: 1, pause: async () => { r.clock.now += 150 } })
    r.seed('a', ['older'], 1)
    r.seed('z', ['get_us|er_name', 'second'], 50)
    r.seed('empty', [])
    r.store.completeBuild(1)
    await r.catchup.advance(150)
    expect(index().sessions()).toMatchObject([{ sessionId: 'z', indexedThrough: 0 }])
    expect(hits('getusername')).toEqual([['z', 0]])
    expect(index().builtAt()).toBeUndefined()
    r.catchup.stop()
    r.clock.now++
    await r.catchup.advance(1000)
    expect(index().sessions().map(s => [s.sessionId, s.indexedThrough]).sort()).toEqual([['a', 1], ['empty', 0], ['z', 2]])
    expect(hits('second')).toEqual([['z', 1]])
    expect(index().messages([1, 2, 3]).map(m => [m.sessionId, m.at]).sort()).toEqual([['a', 1], ['z', 50], ['z', 50]])
    expect(index().builtAt()).toBeDefined()
    expect(r.reads).toEqual([])
  })

  it('补建期间另一个连接追加消息，只推进到开读时的水位，下一拍补新消息', async () => {
    const other = records()
    let appended = false
    const r = rig({ batchMessages: 1, pause: async () => {
      if (!appended) {
        appended = true
        r.seed('s', ['third'], 50, other)
      }
    } })
    r.seed('s', ['first', 'second'])
    r.store.completeBuild(1)
    await r.catchup.advance(150)
    expect(index().sessions()).toMatchObject([{ indexedThrough: 2 }])
    expect(index().builtAt()).toBeUndefined()
    expect(hits('third')).toEqual([])
    await r.catchup.advance(150)
    expect(hits('third')).toEqual([['s', 3]])
    expect(index().builtAt()).toBeDefined()
    expect(r.reads).toEqual([])
  })

  it('检索前优先补当前会话，没后台时再用队列预算补其余会话', async () => {
    const r = rig()
    r.seed('cur', ['focus'])
    r.seed('recent', ['later'], 90)
    r.store.completeBuild(1)
    await r.catchup.beforeSearch(current, 300, 0)
    expect(hits('focus')).toEqual([['cur', 0]])
    expect(hits('later')).toEqual([])
    await r.catchup.beforeSearch(current, 300, 150)
    expect(hits('later')).toEqual([['recent', 0]])
    expect(r.reads).toEqual(['cur', 'cur'])
  })

  it('规整耗时先到时，未满四十条也先提交并让出', async () => {
    let tick = 0
    const r = rig({ now: () => ++tick, pause: async () => { tick += 150 } })
    r.seed('s', Array(40).fill('word'))
    r.store.completeBuild(1)
    await r.catchup.advance(150)
    const progress = index().sessions()[0]!.indexedThrough
    expect(progress).toBeGreaterThanOrEqual(0)
    expect(progress).toBeLessThan(39)
    expect(hits('word')).toHaveLength(progress + 1)
  })

  it('另一连接抢先提交了下一批，本次算完这批也让出，避免连续重复规整', async () => {
    const other = rig()
    let pauses = 0
    const r = rig({ pause: async () => {
      if (++pauses === 1) await other.catchup.advance(150)
    } })
    for (const id of ['one', 'two']) {
      r.seed(id, ['shared'])
      other.sessions.set(id, [])
    }
    r.store.completeBuild(1)
    await r.catchup.advance(150)
    expect(hits('shared')).toHaveLength(2)
    expect(pauses).toBe(2)
  })

  it('后台补建遇到等待中的检索，让出后不再推进下一批', async () => {
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    let search: Promise<unknown> | undefined
    let loads = 0
    const r = rig({ batchMessages: 1, pause: async () => {
      search ??= r.catchup.beforeSearch({ ...current, workspacePath: undefined }, 0, 0)
    }, tokenizer: async () => {
      if (++loads === 2) await blocked
      return tokenizer
    } })
    r.seed('s', ['first', 'second'])
    r.store.completeBuild(1)
    await r.catchup.advance(150)
    expect(loads).toBe(2)
    release()
    await search
    expect(index().sessions()).toMatchObject([{ indexedThrough: 0 }])
  })
})

describe('清理和换代', () => {
  it('删除及标成不回看后立即查不到，后台抹掉残词，最后一个会话删掉就删文件', async () => {
    const r = rig()
    r.sessions.set('a', events('zqxjkv'))
    r.sessions.set('b', events('qwvxyz'))
    r.sessions.set('keep', events('remain'))
    await r.catchup.advance(150)
    expect(hits('zqx')).toHaveLength(1)
    expect(hits('qwv')).toHaveLength(1)
    r.catchup.dropSession('a')
    r.marked.add('b')
    r.catchup.dropSession('b')
    expect(hits('zqx')).toEqual([])
    expect(hits('qwv')).toEqual([])
    await r.catchup.advance(150)
    const bytes = readFileSync(path())
    for (const term of ['zqx', 'qwv']) expect(bytes.includes(term)).toBe(false)
    expect(hits('remain')).toHaveLength(1)
    r.catchup.dropSession('keep')
    expect(existsSync(path())).toBe(false)
  })

  it('另一个连接移出或重收会话，对账分拍删掉旧修订，保留有效会话', async () => {
    const r = rig({ pause: async () => { r.clock.now += 150 } })
    for (const id of ['a', 'b', 'c', 'keep']) r.seed(id, ['original'])
    r.store.completeBuild(1)
    await r.catchup.advance(5000)
    const other = records()
    for (const id of ['a', 'b', 'c']) other.removeSession(id)
    r.seed('b', ['replacement'], 10, other)
    r.sessions.delete('a')
    r.sessions.delete('c')
    r.clock.now += RECONCILE_INTERVAL_MS
    await r.catchup.advance(150)
    expect(index().sessions()).toHaveLength(3)
    await r.catchup.advance(5000)
    expect(hits('original')).toEqual([['keep', 0]])
    expect(hits('replacement')).toEqual([['b', 0]])
  })

  it('连接开着时另一连接移出再重收同名会话，对账后整库重建并重记建完时刻', async () => {
    const r = rig()
    r.seed('a', ['past'])
    r.store.completeBuild(1)
    await r.catchup.advance(150)
    const other = records()
    other.removeSession('a')
    r.seed('a', ['updated'], 20, other)
    r.clock.now++
    expect(r.catchup.keywordStatus(1, ['a'])).toMatchObject({ available: true, lagging: true })
    await r.catchup.advance(150)
    expect(hits('past')).toEqual([])
    expect(hits('updated')).toEqual([['a', 0]])
    expect(index().builtAt()).toBe(r.clock.now)
  })

  it('没有一个会话的修订号对得上时，整库重建并重记首次建完时刻', async () => {
    const r = rig()
    const revision = r.seed('s', ['fresh'])
    r.store.completeBuild(1)
    const old = index()
    old.commitBatch({ sessionId: 's', revision: revision + 1, fromWatermark: -1, watermark: 1,
      messages: [{ seq: 0, speaker: 'user', ...keywordText('obsolete') }] })
    old.markBuilt(1)
    old.close()
    await r.catchup.advance(150)
    expect(hits('obsolete')).toEqual([])
    expect(hits('fresh')).toEqual([['s', 0]])
    expect(index().builtAt()).toBe(r.clock.now)
  })

  it('新会话直写后对账清掉旧会话，保留新消息', async () => {
    const r = rig()
    r.prepare()
    r.sessions.set('cur', events('fresh'))
    const old = index()
    old.commitBatch({ sessionId: 'gone', revision: 1, fromWatermark: -1, watermark: 1,
      messages: [{ seq: 0, speaker: 'user', ...keywordText('obsolete') }] })
    old.markBuilt(1)
    old.close()
    await r.catchup.advance(150)
    expect(hits('fresh')).toEqual([['cur', 1]])
    expect(hits('obsolete')).toEqual([])
  })

  it('检索前对账发现别的会话标了不回看，即使没有队列预算也清掉索引行', async () => {
    const r = rig()
    r.sessions.set('cur', events('keep'))
    r.sessions.set('other', events('private'))
    await r.catchup.advance(150)
    expect(hits('private')).toHaveLength(1)
    r.marked.add('other')
    r.clock.now += RECONCILE_INTERVAL_MS
    await r.catchup.beforeSearch(current, 300, 0)
    expect(r.store.session(1, 'other')!.isRemoved).toBe(true)
    expect(hits('private')).toEqual([])
    expect(hits('keep')).toHaveLength(1)
  })

  it('补建让出时另一代已接手，旧批停止并且不能误删新文件', async () => {
    const other = records()
    let switched = false
    const r = rig({ batchMessages: 1, pause: async () => {
      if (switched) return
      switched = true
      other.prepare({ segmentRule: SEGMENT_RULE_VERSION + 1, tokenizer: tokenizer.tokenizerVersion, intake: DIALOGUE_INTAKE_VERSION },
        tokenizer.dictionaryVersion ?? '', sessionStore)
      other.completeBuild(2)
      index(2).markBuilt(42)
    } })
    r.seed('s', ['first', 'second'])
    r.store.completeBuild(1)
    await r.catchup.advance(150)
    expect(switched).toBe(true)
    expect(index(2).builtAt()).toBe(42)
    expect(hits('second')).toEqual([])
    expect(r.catchup.keywordStatus(1, ['s'])).toEqual({ available: false })
  })

  it('补建让出时会话被移出，不会把后续批写回来', async () => {
    let removed = false
    const r = rig({ batchMessages: 1, pause: async () => {
      if (!removed) { removed = true; r.catchup.dropSession('s') }
    } })
    r.seed('s', ['first', 'second'])
    r.seed('keep', ['remain'], 0)
    r.store.completeBuild(1)
    await r.catchup.advance(150)
    expect(removed).toBe(true)
    expect(index().sessions().some(s => s.sessionId === 's')).toBe(false)
    expect(hits('second')).toEqual([])
  })

  it('换代时两代分别写，旧代仍可查，切换后删旧代和旧版本文件', async () => {
    const r = rig()
    r.sessions.set('cur', events('oldtext'))
    await r.catchup.advance(150)
    const oldVersion = join(dir, 'dialogue-keywords-v0-g1.sqlite')
    writeFileSync(oldVersion, '旧版')
    tokenizer = { ...tokenizer, tokenizerVersion: tokenizer.tokenizerVersion + 1 }
    r.sessions.set('cur', events('newtext'))
    await r.catchup.beforeSearch(current, 300, 0)
    expect(hits('oldtext')).toEqual([['cur', 1]])
    expect(hits('newtext', 2)).toEqual([['cur', 1]])
    expect(existsSync(oldVersion)).toBe(true)
    await r.catchup.advance(150)
    expect(existsSync(path(1))).toBe(false)
    expect(existsSync(oldVersion)).toBe(false)
    expect(hits('newtext', 2)).toEqual([['cur', 1]])
  })

  it('切换时新代索引打不开也删除旧代文件，旧版本等新索引建完再清', async () => {
    const r = rig()
    r.sessions.set('cur', events('oldtext'))
    await r.catchup.advance(150)
    const oldVersion = join(dir, 'dialogue-keywords-v0-g1.sqlite')
    writeFileSync(oldVersion, '旧版')
    expect(existsSync(path())).toBe(true)
    tokenizer = { ...tokenizer, tokenizerVersion: tokenizer.tokenizerVersion + 1 }
    mkdirSync(path(2))
    expect(await r.catchup.advance(150)).toMatchObject({ kind: 'ready', gen: 2 })
    expect(existsSync(path())).toBe(false)
    expect(existsSync(oldVersion)).toBe(true)
    rmSync(path(2), { recursive: true })
    await r.catchup.advance(150)
    expect(existsSync(oldVersion)).toBe(false)
    expect(hits('oldtext', 2)).toEqual([['cur', 1]])
  })

  it('补建让出时删库，后台不重开，所有代和附属文件都清掉', async () => {
    const r = rig({ batchMessages: 1, pause: async () => r.catchup.destroy() })
    r.seed('s', ['first', 'second'])
    r.store.completeBuild(1)
    writeFileSync(join(dir, 'dialogue-keywords-v0-g2.sqlite-shm'), '旧版')
    expect(await r.catchup.advance(150)).toEqual({ kind: 'off' })
    expect(listKeywordFiles(dir)).toEqual([])
    expect(existsSync(recordsPath())).toBe(false)
  })

  it('用户要求删库时，索引文件未删净要报错', () => {
    const r = rig()
    mkdirSync(path())
    expect(() => r.catchup.destroy()).toThrow()
  })
})
