import { createSegmentRanker } from '../../src/search/dialogue-rank.ts'
import { beforeAll, describe, expect, it } from 'vitest'
import { keywordBody, keywordHits, keywordText, keywordTerms, keywordFrequency, keywordWhole } from '../../src/search/dialogue-keyword-text.ts'
import type { KeywordTerm } from '../../src/search/dialogue-keyword-text.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'

let tokenizer: DialogueTokenizer
beforeAll(async () => {
  tokenizer = await dialogueTokenizer()
})

const terms = (query: string) => keywordTerms(query, tokenizer)
const first = (query: string) => terms(query)[0]!

// 逐个检查实际编出的短词和三字符组，任一写法的组齐全才会入选。
function candidate(doc: ReturnType<typeof keywordText>, term: KeywordTerm) {
  const words = doc.words.split(' ')
  return term.expressions.some(({ table, match }) => match.split(' AND ').every(token => {
    const [, word, prefix] = /^"([^"]+)"(\*?)$/u.exec(token)!
    if (table === 'shorts') return words.some(w => prefix ? w.startsWith(word!) : w === word)
    return [...word!].length === 3 && doc.text.includes(word!)
  }))
}

function check(text: string, query: string) {
  const doc = keywordText(text)
  const term = first(query)
  expect(candidate(doc, term), text + ' / ' + query).toBe(true)
  expect(keywordFrequency(doc, term)).toBeGreaterThan(0)
}

describe('原话索引和正文核对', () => {
  it('三种标识符写法在单独出现和长串代码中互通，也能查到中间一段', () => {
    const names = ['getUserName', 'get_user_name', 'getusername']
    for (const name of names) for (const query of names) {
      check(name, query)
      check('const{a,b,c,d,e,f}=' + name + '(x)', query)
    }
    check('getUserName', 'erNam')
    check('ｇｅｔ＿ｕｓｅｒ＿ｎａｍｅ', 'getusername')
    expect(keywordText('getUserName').text).toBe('getusername')
    expect(keywordText('get_user_name')).toMatchObject({
      text: 'get_user_name\uE000getusername', length: 25, bodyLength: 13,
    })
  })

  it('同一处名字的原写法、拼合和短段不重复计数', () => {
    const doc = keywordText('get_user_name getUserName')
    expect(keywordFrequency(doc, first('get_user_name'))).toBe(2)
    expect(keywordFrequency(doc, first('user'))).toBe(2)
    expect(keywordFrequency(keywordText('x+userId'), first('id'))).toBe(1)
    check('a_b', 'ab')
    expect(keywordFrequency(keywordText('a_b ab'), first('a_b'))).toBe(2)
    expect(keywordFrequency(keywordText('ß get_user_name'), first('user'))).toBe(1)
    check('𐐨Id', 'id')
    expect(keywordFrequency(keywordText('ß{a,b,c,d,e,f,g,h}=get_user_name'), first('user'))).toBe(1)
  })

  it('拉丁字母忽略变音符，假名保留浊点，连续空白合并', () => {
    check('café', 'cafe')
    check('cafe', 'café')
    expect(keywordText('CafE\u0301  \nが').text).toBe('cafe が')
    expect(keywordFrequency(keywordText('café cafe CAFE'), first('cafe'))).toBe(3)
  })

  it('一两个字母数字按整词核对，识别驼峰和中日韩边界', () => {
    for (const w of ['go', 'ts', 'id']) check(w, w)
    for (const [text, word] of [['userId', 'id'], ['3月', '3'], ['B站', 'B']] as const) check(text, word)
    expect(keywordWhole(keywordText('id'), first('id'))).toBe(true)
    const video = keywordText('video token')
    expect(candidate(video, first('id'))).toBe(false)
    expect(keywordWhole(video, first('id'))).toBe(false)
    expect(terms('id token').map(t => keywordFrequency(video, t))).toEqual([0, 1])
    expect(keywordFrequency(keywordText('id userId video'), first('id'))).toBe(2)
  })

  it('拼合相同的名字只补一次，拆法不同的短段都保留', () => {
    check('const{a,b,c,d,e,f}=useRid+userId', 'id')
    const doc = keywordText('const{a,b,c,d,e,f}=use_rid+user_id')
    expect(doc.text.split('\uE000').slice(1)).toEqual(['userid'])
  })

  it('中日韩单字用前缀覆盖首中尾，双字用相邻组，扩展区汉字不拆开', () => {
    for (const q of ['北', '京', '市', '北京', 'カ', 'カナ', '한', '한글', '𠀀']) check('北京市 カナ 한글 𠀀京', q)
    expect(keywordText('北京市').words).toBe('北京 京市 市')
    expect(first('京').expressions).toEqual([{ table: 'shorts', match: '"京"*' }])
    expect(first('北京').expressions).toEqual([{ table: 'shorts', match: '"北京"' }])
  })

  it('谚文声调符属于谚文段，不能被当成首尾标点删成空串', () => {
    expect(first('\u302e').forms).toEqual(['\u302e'])
  })

  it('同串重复的名字按出现位置数频次，补写的拼合形式只存一份', () => {
    const doc = keywordText('const{a,b,c,d,e,f}=getUserName+get_user_name+get_user_name')
    expect(keywordFrequency(doc, first('getusername'))).toBe(3)
    expect(doc.text.split('\uE000').slice(1)).toEqual(['getusername'])
    expect(keywordFrequency(keywordText('const{a,b,c,d,e,f}=userId+userId'), first('id'))).toBe(2)
  })

  it('窗口边沿截断的另一个时段，不能让中间的时或段算整词', () => {
    const doc = keywordText('时段 ' + 'a'.repeat(60) + ' 时段')
    for (const query of ['时', '段']) expect(keywordWhole(doc, first(query))).toBe(false)
  })

  it('查询按文字种类断开，去两头标点和停用词，按码点截断', () => {
    expect(terms('的 (APIを) get_user_name').map(t => t.literal)).toEqual(['API', 'を', 'get_user_name'])
    expect(first('get_user_name')).toMatchObject({ term: 'get user name', forms: ['get_user_name', 'getusername'] })
    expect(terms('的').map(t => t.term)).toEqual(['的'])
    expect(terms('😀'.repeat(2046) + ' go')).toHaveLength(1)
    expect(first('😀'.repeat(2046) + ' go').literal).toBe('g')
    expect(terms('...')).toEqual([])
  })

  it('三字符组先去重再均匀抽取两端在内的二十四组，分散命中要在正文排除', () => {
    const long = 'abcdefghijklmnopqrstuvwxyz0123456789'
    const groups = first(long).expressions[0]!.match.split(' AND ')
    expect(groups).toEqual(Array.from({ length: 24 }, (_, i) => {
      const start = Math.round(i * 33 / 23)
      return '"' + long.slice(start, start + 3) + '"'
    }))
    expect(first('aaaaaa').expressions[0]!.match).toBe('"aaa"')
    const doc = keywordText('abc bcd')
    expect(candidate(doc, first('abcd'))).toBe(true)
    expect(keywordFrequency(doc, first('abcd'))).toBe(0)
  })

  it('整词认驼峰拆分，排除普通后缀，折叠变长后仍找对窗口', () => {
    const user = first('user')
    expect(keywordWhole(keywordText('getUserName'), user)).toBe(true)
    expect(keywordWhole(keywordText('superuser'), user)).toBe(false)
    expect(keywordWhole(keywordText('get_user_name'), first('userName'))).toBe(true)
    expect(keywordWhole(keywordText('ß'.repeat(100) + ' getUserName ' + 'x'.repeat(120)), user)).toBe(true)
    expect(keywordWhole(keywordText('get_user_name'), first('getusername'))).toBe(true)
  })

  it('只把出现处左右各六十四个码点交给整词判断', () => {
    const term = first('user')
    const doc = keywordText('𠀀'.repeat(100) + 'user' + '𠀁'.repeat(100))
    const windows: string[] = []
    expect(keywordWhole(doc, { ...term, matchesWhole(text) {
      windows.push(text)
      return term.matchesWhole(text)
    } })).toBe(true)
    expect(windows).toEqual(['𠀀'.repeat(64) + 'user' + '𠀁'.repeat(64)])
  })

  it('只出现版本号开头时，索引和核对都不命中整个版本号', () => {
    const version = first('v2.4.1')
    const doc = keywordText('ＡＰＩ Ｖ２')
    expect(candidate(doc, version)).toBe(false)
    expect(keywordFrequency(doc, version)).toBe(0)
    expect(keywordWhole(doc, version)).toBe(false)
    expect(keywordWhole(keywordText('v2.4.1'), version)).toBe(true)
  })

  it('只出现文件名缺少后缀时，拼合写法也不算完整整词', () => {
    const file = first('file_name.txt')
    for (const text of ['file_name', 'filename']) expect(keywordWhole(keywordText(text), file)).toBe(false)
    expect(keywordWhole(keywordText('file_name.txt'), file)).toBe(true)
  })

  it('整串拼合不把文件名、方法名或版本号的一部分当成独立写法', () => {
    for (const [q, joined, fragment] of [
      ['v2.4.1', 'v241', 'v2'], ['file_name.txt', 'filenametxt', 'filename'], ['obj.getUserName', 'objgetusername', 'getusername'],
    ] as const) {
      const term = first(q)
      expect(term.forms).toEqual([q.toLowerCase(), joined])
      expect(keywordFrequency(keywordText(fragment), term)).toBe(0)
      check(joined, q)
    }
  })

  it('各段按顺序跨标点和空白命中，保留分词器原有的驼峰与数字短语', () => {
    for (const [query, text] of [
      ['get_user_name', 'get user name'], ['use-case', 'the use case is'], ['node.js', 'node js'],
      ['src/search/rank', 'src search rank'], ['a_b', 'a b'], ['v2.4.1', 'v2 4 1'],
      ['getUserName', 'get user name'], ['v2.4.1', 'v 2 4 1'], ['obj.getUserName', 'obj get user name'],
      ['obj.getUserName', 'obj getUserName'], ['café-au-lait', 'cafe / au\nlait'],
    ] as const) {
      expect(createSegmentRanker(query, tokenizer).termMatches(text)).toEqual(['whole'])
      check(text, query)
      const term = first(query)
      expect(keywordFrequency(keywordText(text), term)).toBe(1)
      expect(keywordWhole(keywordText(text), term)).toBe(true)
    }
  })

  it('跨分隔写法要求两头成词、顺序相同且中间没有别的词', () => {
    const term = first('use-case')
    for (const text of ['reuse cases', 'reuse case', 'use cases', 'case use', 'use other case']) {
      const doc = keywordText(text)
      expect(candidate(doc, term)).toBe(true)
      expect(keywordFrequency(doc, term)).toBe(0)
      expect(keywordWhole(doc, term)).toBe(false)
    }
    expect(keywordFrequency(keywordText('use-case usecase use / case use_case'), term)).toBe(4)
    expect(keywordFrequency(keywordText('a_b a b ab'), first('a_b'))).toBe(3)
  })

  it('跨空白命中也交给原文窗口分词，段内的数字拆法会影响整词判断', () => {
    const doc = keywordText('abc v2 def')
    const term = first('abc-v2-def')
    expect(keywordFrequency(doc, term)).toBe(1)
    expect(createSegmentRanker(term.literal, tokenizer).termMatches(doc.original)).not.toContain('whole')
    expect(keywordWhole(doc, term)).toBe(false)
  })

  it('跨分隔候选只取长段内部的组，全短时按词求交，长段共用二十四组预算', () => {
    expect(first('node.js').expressions).toContainEqual({ table: 'grams', match: '"nod" AND "ode"' })
    expect(first('a_b').expressions).toContainEqual({ table: 'shorts', match: '"a" AND "b"' })
    expect(first('v2.4.1').expressions).toContainEqual({ table: 'shorts', match: '"v2" AND "4" AND "1"' })
    const parts = ['abcdefghijklmnopqr', 'stuvwxyz0123456789']
    const term = first(parts.join('/'))
    for (const [i, split] of [parts, [parts[0]!, 'stuvwxyz', '0123456789']].entries()) {
      const groups = term.expressions[i + 2]!.match.split(' AND ')
      const expected = split.flatMap(word => Array.from({ length: word.length - 2 }, (_, j) => word.slice(j, j + 3)))
      expect(groups).toEqual(Array.from({ length: 24 }, (_, j) => '"' + expected[Math.round(j * (expected.length - 1) / 23)] + '"'))
    }
    check(parts.join(' '), parts.join('/'))
  })

  it('只有不含分隔写法且不超过三码点的检索项能直接使用索引条数', () => {
    for (const q of ['id', 'abc', '𠀀', 'カナダ']) expect(first(q).exactCount, q).toBe(true)
    for (const q of ['abcd', 'a_b', 'v2', 'aB', 'node.js']) expect(first(q).exactCount, q).toBe(false)
  })

  it('固定种子混用分隔符，直接逐词扫描对照顺序、次数与索引候选', () => {
    let seed = 12345
    const separators = [' ', ' / ', '\n--', '…', '：', ' +_ ', '\t.', '／']
    for (const [query, parts] of [
      ['getUserName', ['get', 'user', 'name']], ['a_b', ['a', 'b']], ['node.js', ['node', 'js']],
      ['v2.4.1', ['v2', '4', '1']], ['src/search/rank', ['src', 'search', 'rank']],
    ] as const) {
      const term = first(query)
      for (let i = 0; i < 40; i++) {
        const tokens = [...parts, 'next', ...parts.slice().reverse(), 'end', ...parts]
        const raw = tokens.map(word => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
          return word + separators[seed >>> 29]
        }).join('')
        const words = raw.match(/[a-z0-9]+/g)!
        const count = words.filter((_, j) => parts.every((part, k) => words[j + k] === part)).length
        const doc = keywordText(raw)
        expect(keywordFrequency(doc, term), raw).toBe(count)
        if (count) expect(candidate(doc, term), raw).toBe(true)
        expect(keywordWhole(doc, term), raw).toBe(createSegmentRanker(query, tokenizer).termMatches(raw)[0] === 'whole')
      }
    }
  })

  it('固定种子混排正文逐条直接扫描，核对命中都能由索引取到', () => {
    let seed = 731
    const pieces = ['北京市', '京城', 'カナ', '한글', 'get_user_name', 'getUserName', 'userId', 'video', 'café', 'cafe', '3月', 'B站']
    const queries = ['北', '京', '市', '北京', 'カ', '한글', 'getusername', 'get_user_name', 'ernam', 'id', 'café', '3', 'B', 'video']
    const compiled = queries.map(first)
    for (let i = 0; i < 100; i++) {
      const raw = Array.from({ length: 8 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return pieces[seed % pieces.length]
      }).join(' ')
      const code = 'const{a,b,c,d,e,f}=' + raw.replaceAll(' ', '+')
      const inCode = keywordText(code)
      const expectedIds = raw.split(' ').filter(piece => piece === 'userId').length
      const id = compiled[queries.indexOf('id')]!
      expect(keywordFrequency(inCode, id)).toBe(expectedIds)
      if (expectedIds) expect(candidate(inCode, id)).toBe(true)
      const doc = keywordText(raw)
      const scan = raw.toLowerCase().replaceAll('é', 'e').replaceAll('_', '')
      queries.forEach((q, j) => {
        const needle = q.toLowerCase().replaceAll('é', 'e').replaceAll('_', '')
        const found = q === 'id' ? raw.includes('userId') : scan.includes(needle)
        const term = compiled[j]!
        expect(keywordFrequency(doc, term) > 0, raw + ' / ' + q).toBe(found)
        if (found) expect(candidate(doc, term), raw + ' / ' + q).toBe(true)
      })
    }
  })
})

it('只规整查询用到的写法时，短词、拼合和分隔写法的词频和整词判断与整条一致', () => {
  const raw = 'ß ＵｓｅｒＩｄ get_user_name userId i_d use-rid const{a,b,c,d,e,f}=get_user_name(x) 3月 café 人工合成 iPhone 17'
  const doc = keywordText(raw)
  for (const query of ['人工 合成', 'getusername', 'id 3', 'video ab xyz café', 'cafe iPhone17', 'get_user_name 合成 id']) {
    const words = terms(query)
    const body = keywordBody(raw, words)
    expect(body.bodyLength).toBe(doc.bodyLength)
    expect(keywordHits(raw, words)).toEqual(words.filter(word => keywordFrequency(doc, word)))
    for (const word of words) {
      expect(keywordFrequency(body, word)).toBe(keywordFrequency(doc, word))
      expect(keywordWhole(body, word)).toBe(keywordWhole(doc, word))
    }
  }
})

it('筛选标识符时，词头夹分隔符、变音字母和同一串里的多个名字都能定位', () => {
  const raw = '前缀 g_et_user_name(x)  c_afé  中间 get_user_name+get_user_name'
  const words = terms('getusername cafe')
  const doc = keywordBody(raw, words)
  expect(words.map(word => keywordFrequency(doc, word))).toEqual([3, 1])
  expect(keywordHits(raw, words)).toEqual(words)
})

it('短词表记下三个字以上的字母数字整词，和标识符拆出的段；太长的不记', () => {
  const words = keywordText(`用age排序 Café ＡＰＩ getUserName ${'a'.repeat(64)} ${'b'.repeat(65)}`).words.split(' ')
  expect(words).toEqual(expect.arrayContaining(['age', 'cafe', 'api', 'getusername', 'get', 'user', 'name', 'a'.repeat(64)]))
  expect(words).not.toContain('b'.repeat(65))
})
