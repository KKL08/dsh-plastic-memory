import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { keywordFrequency, keywordTerms, keywordText } from '../../src/search/dialogue-keyword-text.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueKeywordStore, listKeywordFiles, removeKeywordFiles } from '../../src/storage/dialogue-keywords.ts'
import type { KeywordBatch, KeywordScope } from '../../src/storage/dialogue-keywords.ts'
import { DialogueStoreUnavailable } from '../../src/storage/dialogue-records.ts'

let tokenizer: DialogueTokenizer
let dir: string
let path: string
let store: DialogueKeywordStore
beforeAll(async () => { tokenizer = await dialogueTokenizer() })
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-dialogue-keywords-'))
  path = join(dir, 'dialogue-keywords-v1-g7.sqlite')
  store = new DialogueKeywordStore(dir, 7)
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function inspect<T>(read: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(path)
  try { return read(db) } finally { db.close() }
}

// 先把要删和保留的词合进同一个倒排段，才能在后续分步整理时观察段内的残词。
function mergeSegments() {
  inspect(db => db.exec(`PRAGMA secure_delete = ON;
    INSERT INTO grams(grams) VALUES ('optimize');
    INSERT INTO shorts(shorts) VALUES ('optimize')`))
}

const a = { sessionId: 'a', revision: 19 }
const b = { sessionId: 'b', revision: 23 }
const all: KeywordScope = { sessions: [a, b], speakers: ['user', 'assistant', 'tool'] }
const message = (seq: number, raw: string, speaker: 'user' | 'assistant' | 'tool' = 'user') =>
  ({ seq, speaker, ...keywordText(raw) })
function batch(texts: string[], extra: Partial<KeywordBatch> = {}): KeywordBatch {
  return { ...a, fromWatermark: -1, watermark: texts.length - 1, messages: texts.map((t, i) => message(i, t)), ...extra }
}
const terms = (query: string) => keywordTerms(query, tokenizer)
function hits(query: string, scope = all) {
  const { docIds, count } = store.search(terms(query)[0]!.expressions, scope)
  expect(count).toBe(docIds.length)
  return store.messages(docIds).map(r => r.seq).sort((x, y) => x - y)
}

describe('按一个检索项取候选', () => {
  it('整条消息超过六千个词，末尾的词也能查到', () => {
    store.commitBatch(batch(['hello world '.repeat(6500) + 'zqxjkv']))
    expect(hits('zqxjkv')).toEqual([0])
  })

  it('三种标识符和代码内的名字互通，能查中段，同一消息命中多个写法也只算一次', () => {
    const names = ['getUserName', 'get_user_name', 'getusername']
    store.commitBatch(batch([...names, 'const{a,b,c,d,e,f}=get_user_name(x)', 'get user name']))
    for (const name of names) expect(hits(name)).toEqual(name === 'getusername' ? [0, 1, 2, 3] : [0, 1, 2, 3, 4])
    expect(hits('erNam')).toContain(0)
  })

  it('有无变音符两种写法互相查到', () => {
    store.commitBatch(batch(['café', 'cafe']))
    for (const q of ['café', 'cafe']) expect(hits(q)).toEqual([0, 1])
  })

  it('短词认整词和驼峰边界，紧挨汉字也能查到', () => {
    store.commitBatch(batch(['go ts id', 'userId', 'video token', '3月 B站', 'gopher testscanner']))
    for (const q of ['go', 'ts']) expect(hits(q)).toEqual([0])
    expect(hits('id')).toEqual([0, 1])
    for (const q of ['3', 'B']) expect(hits(q)).toEqual([3])
    expect(terms('id token').map(t => store.search(t.expressions, all).count)).toEqual([2, 1])
  })

  it('中日韩单字、两字都能查到，单字覆盖开头、中间和末尾', () => {
    store.commitBatch(batch(['北京市 カナ 한글', '南北京', '京城']))
    expect(hits('京')).toEqual([0, 1, 2])
    expect(hits('北京')).toEqual([0, 1])
    for (const q of ['カ', 'ナ', 'カナ', '한', '글', '한글']) expect(hits(q)).toEqual([0])
  })

  it('随机混排的消息逐条扫描，每个检索项的候选都包含全部真命中', () => {
    let seed = 951
    const pieces = ['北京市', '京城', 'カナ', '한글', 'get_user_name', 'getUserName', 'get user name', 'a b', 'userId', 'video', 'café', 'cafe', '3月', 'B站', 'node.js', 'v2.4.1']
    const texts = Array.from({ length: 200 }, () => Array.from({ length: 8 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return pieces[seed >>> 28]
    }).join(' '))
    const docs = texts.map(keywordText)
    store.commitBatch(batch(texts))
    for (const query of [...pieces, '京', '北京', 'カ', '글', 'erNam', 'id', 'a_b', '3', 'B', 'getusername']) {
      for (const term of terms(query)) {
        const found = store.search(term.expressions, all)
        const actual = new Set(store.messages(found.docIds).map(row => row.seq))
        expect(found.count).toBe(actual.size)
        const expected = docs.flatMap((doc, i) => keywordFrequency(doc, term) ? [i] : [])
        expect(expected.length, query).toBeGreaterThan(0)
        expect(expected.filter(i => !actual.has(i)), term.literal).toEqual([])
      }
    }
  })

  it('按会话、修订号和说话人过滤，跨两张表取并集，再按编号读身份和规整长度', () => {
    store.commitBatch(batch(['a_b', 'ab', 'a b'], { messages: [{ ...message(0, 'a_b'), at: 1700.5 }, message(1, 'ab', 'tool'), message(2, 'a b', 'assistant')] }))
    store.commitBatch(batch(['ab'], b))
    const expressions = terms('a_b')[0]!.expressions
    const scope: KeywordScope = { sessions: [a], speakers: ['user', 'assistant'] }
    const { docIds, count } = store.search(expressions, scope)
    expect(count).toBe(2)
    expect(docIds).toHaveLength(2)
    expect(store.messages(docIds).sort((x, y) => x.seq - y.seq)).toEqual([
      { ...a, docId: expect.any(Number), seq: 0, speaker: 'user', at: 1700.5, length: keywordText('a_b').length },
      { ...a, docId: expect.any(Number), seq: 2, speaker: 'assistant', at: 0, length: 3 },
    ])
    expect(store.messages(docIds.slice(1))).toMatchObject([{ docId: docIds[1] }])
    expect(store.search(expressions, all).count).toBe(4)
    expect(hits('a_b', { ...all, sessions: [{ ...a, revision: 20 }] })).toEqual([])
    expect(hits('a_b', { ...all, sessions: [] })).toEqual([])
    expect(hits('a_b', { ...all, speakers: [] })).toEqual([])
  })
})

describe('进度和消息同批提交', () => {
  it('只在起始水位为负一时建行，拒绝错修订号或错水位，空批仍推进进度', () => {
    expect(store.commitBatch(batch(['late'], { fromWatermark: 0, watermark: 1 }))).toBe(false)
    expect(store.sessions()).toEqual([])
    expect(store.commitBatch(batch([], { watermark: 3 }))).toBe(true)
    expect(store.commitBatch(batch(['wrong'], { revision: 20, fromWatermark: 3, watermark: 4 }))).toBe(false)
    expect(store.commitBatch(batch(['wrong'], { fromWatermark: 2, watermark: 4 }))).toBe(false)
    expect(store.commitBatch(batch(['wrong']))).toBe(false)
    expect(hits('wrong')).toEqual([])
    expect(store.sessions()).toEqual([{ ...a, indexedThrough: 3 }])
    expect(store.commitBatch(batch([], { fromWatermark: 3, watermark: 5 }))).toBe(true)
    store.close()
    expect(store.sessions()).toEqual([{ ...a, indexedThrough: 5 }])
    expect(store.stats(all)).toEqual({ total: 0, averageLength: 0 })
  })

  it('第二条消息写失败时，两张倒排、消息行、统计和进度一起回滚', () => {
    store.commitBatch(batch(['first']))
    inspect(db => db.exec("CREATE TRIGGER fail BEFORE INSERT ON messages WHEN NEW.seq = 2 BEGIN SELECT RAISE(ABORT, '写到第二条'); END"))
    expect(() => store.commitBatch(batch([], { fromWatermark: 0, watermark: 2, messages: [message(1, '漏掉 missing'), message(2, 'last')] }))).toThrow('写到第二条')
    expect(store.sessions()).toEqual([{ ...a, indexedThrough: 0 }])
    expect(store.stats(all)).toEqual({ total: 1, averageLength: 5 })
    expect(hits('first')).toEqual([0])
    inspect(db => {
      expect(db.prepare('SELECT seq FROM messages').all()).toEqual([{ seq: 0 }])
      for (const [table, term] of [['grams', 'mis'], ['shorts', '漏掉']]) {
        expect(db.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?`).all(term)).toEqual([])
      }
    })
  })

  it('多批写入和删会话后，各说话人的计数、长度合计和范围平均值与逐行统计一致', () => {
    function check() {
      inspect(db => {
        for (const speaker of all.speakers) {
          const rows = db.prepare(`SELECT s.session_id, s.${speaker}_count AS n, s.${speaker}_length AS len FROM sessions s ORDER BY s.session_id`).all()
          expect(rows).toEqual(db.prepare(`SELECT s.session_id, count(m.doc_id) AS n, total(m.length) AS len
            FROM sessions s LEFT JOIN messages m ON s.session_key = m.session_key AND m.speaker = ? GROUP BY s.session_id ORDER BY s.session_id`).all(speaker))
        }
      })
    }
    store.commitBatch(batch(['get_user_name', 'hi']))
    store.commitBatch(batch([], { fromWatermark: 1, watermark: 4, messages: [message(2, 'yes', 'assistant'), message(3, 'abcd', 'tool'), message(4, 'hello')] }))
    store.commitBatch(batch(['other'], b))
    check()
    const length = keywordText('get_user_name').length + 2 + 5
    expect(store.stats(all)).toEqual({ total: 6, averageLength: (length + 3 + 4 + 5) / 6 })
    expect(store.stats({ sessions: [a], speakers: ['user', 'tool'] })).toEqual({ total: 4, averageLength: (length + 4) / 4 })
    expect(store.stats({ sessions: [{ ...b, revision: 24 }], speakers: ['user'] }).total).toBe(0)
    expect(store.stats({ ...all, speakers: [] }).total).toBe(0)
    store.dropSession('a')
    check()
    expect(store.stats(all)).toEqual({ total: 1, averageLength: 5 })
    expect(inspect(db => db.prepare('SELECT seq FROM messages').all())).toEqual([{ seq: 0 }])
  })

  it('库忙时保留原库，释放写锁后能继续追', () => {
    store.commitBatch(batch(['keep']))
    inspect(db => {
      db.exec('BEGIN IMMEDIATE')
      expect(() => store.commitBatch(batch(['later'], b))).toThrow(expect.objectContaining({ isBusy: true }))
      db.exec('ROLLBACK')
    })
    expect(hits('keep')).toEqual([0])
    expect(store.commitBatch(batch(['later'], b))).toBe(true)
  })
})

describe('独立文件和清理', () => {
  it('页为十六千字节，两张全文表都不存正文，首次建完的时刻跨连接保留', () => {
    expect(store.builtAt()).toBeUndefined()
    store.commitBatch(batch(['zqxjkv 长消息 龘龘']))
    store.markBuilt(1000)
    store.markBuilt(2000)
    store.close()
    expect(store.builtAt()).toBe(1000)
    inspect(db => {
      expect(db.prepare('PRAGMA page_size').get()).toEqual({ page_size: 16384 })
      expect(db.prepare('SELECT text FROM grams').get()).toEqual({ text: null })
      expect(db.prepare('SELECT words FROM shorts').get()).toEqual({ words: null })
      expect(db.prepare('SELECT * FROM messages').get()).toEqual({ doc_id: 1, session_key: 1, seq: 0, speaker: 'user', at: 0, length: keywordText('zqxjkv 长消息 龘龘').length })
    })
    expect(readFileSync(path).includes('zqxjkv 长消息 龘龘')).toBe(false)
  })

  it('两张全文表都关闭按删除比例触发的同步合并', () => {
    store.sessions()
    inspect(db => {
      for (const table of ['grams', 'shorts']) {
        expect(db.prepare(`SELECT v FROM ${table}_config WHERE k = 'deletemerge'`).get(), table).toEqual({ v: 0 })
      }
    })
  })

  it('连接开着时读到坏倒排，本次报不可用，下次从空库开始并能写能查', () => {
    store.commitBatch(batch(['before']))
    expect(hits('before')).toEqual([0])
    // 先重开，只读进度，让倒排页不在连接缓存里。只破坏倒排，保留库头和会话表。
    store.close()
    expect(store.sessions()).toHaveLength(1)
    const page = inspect(db => db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'grams_data'").get()!.rootpage as number)
    const file = readFileSync(path)
    file[(page - 1) * 16384] = 0
    writeFileSync(path, file)
    expect(() => hits('before')).toThrow(DialogueStoreUnavailable)
    expect(store.sessions()).toEqual([])
    expect(store.commitBatch(batch(['after']))).toBe(true)
    expect(hits('after')).toEqual([0])
    expect(hits('before')).toEqual([])
  })

  it('版本变化和换代各用新文件，旧库保留到切换，损坏或指定重建只清本代', () => {
    store.commitBatch(batch(['old']))
    store.close()
    const old = join(dir, 'dialogue-keywords-v0-g7.sqlite')
    renameSync(path, old)
    expect(store.sessions()).toEqual([])
    store.commitBatch(batch(['new']))
    const next = new DialogueKeywordStore(dir, 8)
    try {
      expect(next.sessions()).toEqual([])
      next.commitBatch(batch(['next']))
      expect(hits('new')).toEqual([0])
      store.close()
      writeFileSync(path, '数据库损坏')
      expect(store.sessions()).toEqual([])
      store.commitBatch(batch(['rebuilt']))
      expect(hits('rebuilt')).toEqual([0])
      store.rebuild()
      expect(hits('rebuilt')).toEqual([])
      expect(next.sessions()).toHaveLength(1)
      expect(readFileSync(old).includes('old')).toBe(true)
    } finally { next.close() }
  })

  it('只清索引文件和附属文件，可保留指定代，删不掉的留在原处', () => {
    const names = ['dialogue-keywords-v0-g7.sqlite', 'dialogue-keywords-v1-g8.sqlite-wal', 'dialogue-keywords-v1-g7.sqlite-journal', 'dialogue-keywords-v0-g7.sqlite-shm']
    const others = ['dialogue-records.sqlite', 'dialogue-records.sqlite-journal', 'dialogue-keywords-v1-g7.sqlite.bak']
    for (const name of [...names, ...others]) writeFileSync(join(dir, name), '保留')
    expect(listKeywordFiles(dir).map(f => f.name).sort()).toEqual([...names].sort())
    removeKeywordFiles(dir, [7])
    expect(readdirSync(dir).sort()).toEqual([...others, names[2]].sort())
    const blocked = 'dialogue-keywords-v1-g3.sqlite'
    mkdirSync(join(dir, blocked))
    removeKeywordFiles(dir, [])
    expect(readdirSync(dir).sort()).toEqual([...others, blocked].sort())
    for (const name of others) expect(readFileSync(join(dir, name), 'utf8')).toBe('保留')
  })

  it('删除后立刻清两张倒排，分步整理跨重开继续，完成后原始字节不留被删词', () => {
    store.commitBatch(batch(['zqxjkv 龘龘']))
    store.commitBatch(batch(['keep 留下'], b))
    const contains = (term: string) => readFileSync(path).includes(term)
    for (const term of ['zqx', '龘龘']) expect(contains(term)).toBe(true)
    store.dropSession('a')
    expect(store.sessions()).toEqual([{ ...b, indexedThrough: 0 }])
    expect(hits('zqx')).toEqual([])
    expect(hits('龘龘')).toEqual([])
    inspect(db => {
      for (const table of ['grams', 'shorts']) expect(db.prepare(`SELECT rowid FROM ${table}`).all()).toEqual([{ rowid: 2 }])
    })
    store.close()
    expect(store.tidyStep()).toBe(true)
    store.close()
    let steps = 1
    while (store.tidyStep()) expect(++steps).toBeLessThan(20)
    expect(store.tidyStep()).toBe(false)
    for (const term of ['zqx', '龘龘']) expect(contains(term)).toBe(false)
    expect(hits('keep')).toEqual([0])
    expect(hits('留下')).toEqual([0])
  })

  it('合并过的索引只删少量消息，两张表的残词也都能抹掉', () => {
    // 单字单独一条，不会出现在三字符组里，查文件字节时才能分辨哪张表没清。
    store.commitBatch(batch(['zqxjkv', '龘']))
    store.commitBatch(batch(Array(30).fill('keep 留下'), b))
    mergeSegments()
    store.dropSession('a')
    const residual = () => ['zqx', '龘'].map(word => readFileSync(path).includes(word))
    expect(residual()).toEqual([true, true])
    let steps = 0
    while (store.tidyStep()) expect(++steps).toBeLessThan(20)
    expect(residual()).toEqual([false, false])
    expect(store.sessions()).toEqual([{ ...b, indexedThrough: 29 }])
  })

  it('倒排超过一步的页数时，第一次只清开头，重开后接着清到末尾', () => {
    // 大量不同的三字符组把两端的标记隔开。两端分别只被长词表收为一个完整的组。
    const filler = Array.from({ length: 30000 }, (_, i) => String.fromCodePoint(0x20000 + i) + 'x').join('')
    const last = '𰀀𰀀𰀀'
    // 标点只进长词表，不会在短词表里另留一份整词。
    const first = '!!!'
    store.commitBatch(batch([first, last]))
    store.commitBatch(batch([filler], b))
    store.dropSession('a')
    const residual = () => {
      const bytes = readFileSync(path)
      return [first, last].map(word => bytes.includes(word))
    }
    expect(residual()).toEqual([true, true])
    expect(store.tidyStep()).toBe(true)
    expect(residual()).toEqual([false, true])
    store.close()
    let steps = 0
    while (store.tidyStep()) expect(++steps).toBeLessThan(30)
    expect(residual()).toEqual([false, false])
  })

  it.each(['长词', '短词'])('%s表整理到一半又删会话，重置进度并抹掉两张表的新旧残词', kind => {
    // 在两张表的首尾各放一个标记。开头消失、末尾仍在，才算真正打断了这张表的合并。
    // 长词表的标记用标点：字母数字词在短词表里还有一份整词。
    const first = ['!!!', 'qz']
    const last = ['龘龘龘', '𠀀']
    const extra = ['xyz', 'zx']
    // 用足够多的不同字组把首尾隔开，两张表都保留足够多的行，避免删除时就合并。
    const filler = Array.from({ length: 40000 }, (_, i) => String.fromCodePoint(0x4e00 + i % 16000, 0x4e00 + Math.floor(i / 16000))).join('')
    store.commitBatch(batch([...first, ...last]))
    store.commitBatch(batch([extra[0]], b))
    store.commitBatch(batch([extra[1]], { sessionId: 'c' }))
    store.commitBatch(batch([filler, ...Array(100).fill('keep hi')], { sessionId: 'keep' }))
    mergeSegments()
    const residual = (words: string[]) => {
      const bytes = readFileSync(path)
      return words.filter(word => bytes.includes(word))
    }
    const progress = () => inspect(db => db.prepare("SELECT value FROM meta WHERE key = 'needs_tidy'").get()?.value)
    const markers = [...first, ...last, ...extra]
    expect(residual(markers)).toEqual(markers)
    store.dropSession('a')
    const index = kind === '长词' ? 0 : 1
    let steps = 0
    while (residual([first[index]]).length) {
      expect(store.tidyStep()).toBe(true)
      expect(++steps).toBeLessThan(30)
    }
    expect(residual([last[index], ...extra])).toEqual([last[index], ...extra])
    expect(progress()).toBeGreaterThan(1)
    store.dropSession('b')
    store.dropSession('c')
    expect(progress()).toBe(1)
    store.close()
    while (store.tidyStep()) expect(++steps).toBeLessThan(60)
    expect(residual(markers)).toEqual([])
    expect(progress()).toBeUndefined()
    expect(store.sessions()).toEqual([{ sessionId: 'keep', revision: a.revision, indexedThrough: 100 }])
  })

  it('只有一个会话时清空后整理也抹掉两张表里的残词', () => {
    store.commitBatch(batch(['zqxjkv 龘龘']))
    expect(readFileSync(path).includes('zqxjkv')).toBe(true)
    store.dropSession('a')
    let steps = 0
    while (store.tidyStep()) expect(++steps).toBeLessThan(20)
    for (const term of ['zqx', 'zqxjkv', '龘龘']) expect(readFileSync(path).includes(term)).toBe(false)
  })
})
