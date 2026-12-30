import { DIALOGUE_QUERY_MAX_CHARS } from './dialogue-candidates.ts'
import { createSegmentRanker, dialogueTerms } from './dialogue-rank.ts'
import { identifierCandidates, identifierForms, IDENTIFIER_GROUP_SEPARATOR, IDENTIFIER_MAX_LENGTH, segments } from './dialogue-tokenizer.ts'
import type { DialogueTokenizer } from './dialogue-tokenizer.ts'
import { foldForMatch } from './host-dialogue-messages.ts'
import type { KeywordExpression } from '../storage/dialogue-keywords.ts'
import { CJK } from './tokenizer.ts'

const cjkRuns = new RegExp(`[${CJK}ー]+`, 'gu')
const otherRuns = new RegExp(`[^${CJK}ー\\s]+`, 'gu')
const isCjk = new RegExp(`^[${CJK}ー]+$`, 'u')
// 跨分隔匹配的两端与短词共用边界，中日韩文字紧挨字母数字也算分开。
const wordChar = String.raw`(?![${CJK}ー])[\p{L}\p{N}]`
const shortWord = (word: string) => /^[\p{L}\p{N}]{1,2}$/u.test(word) && !isCjk.test(word)

function fold(text: string): string {
  // ASCII 和基本汉字不需要兼容转换或去变音符，空白仍按正文规则合并。
  if (!/[^\p{ASCII}\u4E00-\u9FFF]/u.test(text)) return text.replace(/[\s\0]+/gu, ' ').toLowerCase()
  const decomposed = foldForMatch(text).normalize('NFD')
  const plain = /\p{M}/u.test(decomposed) ? decomposed.replace(/(\p{Script=Latin})\p{M}+/gu, '$1') : decomposed
  return plain.normalize('NFC')
}

/** 一条消息或一段正文。入库用 text、words、length，正文打分用 bodyLength。 */
export interface KeywordText {
  text: string
  words: string
  length: number
  bodyLength: number
  /** 保留大小写，供命中处的分词窗口使用。 */
  original: string
  shortStarts: Map<string, Set<number>>
  /** 补串对应的正文位置，供核对时合并同一处的不同写法。 */
  aliases: { joined: string; start: number; name: string }[]
}

// 候选里的连字符子段、整截各自按出现顺序给出，两路分别往后找，保留重复名字的位置。
function names(run: string) {
  const out: { name: string; offset: number; joined: string; parts: string[] }[] = []
  // 单个普通单词没有大小写或数字切口，里面也不可能再提取别的名字。
  if (/^(?:[A-Z]?[a-z]+|[A-Z]+|[0-9]+)$/.test(run)) return out
  function collect(name: string, offset: number) {
    const forms = identifierForms(name)
    if (forms) out.push({ name: fold(name), offset, joined: fold(forms.joined), parts: forms.parts.map(fold) })
  }
  collect(run, 0)
  let part = 0
  let compound = 0
  for (const name of identifierCandidates(run)) {
    const hyphenated = name.includes('-')
    const offset = run.indexOf(name, hyphenated ? compound : part)
    if (hyphenated) compound = offset + name.length
    else part = offset + name.length
    collect(name, offset)
  }
  return out
}

// 大小写折叠可能改变长度。按原顺序换算名字的位置，窗口也要对齐，同时保留驼峰。
function align(text: string) {
  // 输入已经过兼容规整。没有组合标记和能变换大小写的非 ASCII 字符时，折叠不改变位置。
  if (!/(?![a-zA-Z])[\p{Changes_When_Casemapped}\p{M}]/u.test(text)) return { original: text, position: (at: number) => at }
  const shifts: { at: number; delta: number }[] = []
  const original = text.replace(/[^\p{ASCII}\u4E00-\u9FFF]\p{M}*|\p{Script=Latin}\p{M}+/gu, (ch: string, at: number) => {
    const folded = fold(ch)
    if (folded.length === ch.length) return ch
    shifts.push({ at, delta: folded.length - ch.length })
    return folded
  })
  let next = 0
  let delta = 0
  function position(index: number) {
    // 带连字符的名字先给出各段，再回到整串开头。
    while (next > 0 && shifts[next - 1]!.at >= index) delta -= shifts[--next]!.delta
    while (next < shifts.length && shifts[next]!.at < index) delta += shifts[next++]!.delta
    return index + delta
  }
  return { original, position }
}

/** 整条规整一次。补写形式隔开放在末尾，不改变原文里相邻的字符。 */
export function keywordText(raw: string): KeywordText {
  return parse(raw, undefined)
}

/** 查询时只生成这些词可能用到的短词和拼合位置，规整和位置换算与入库相同。 */
export function keywordBody(raw: string, terms: readonly KeywordTerm[]): KeywordBody {
  return parse(raw, terms)
}

/** 只问有没有时，原文已命中的长词不再拆名字，短词和可能的拼合写法仍完整核对。 */
export function keywordHits<T extends KeywordTerm>(raw: string, terms: readonly T[]): T[] {
  const base = fold(raw)
  let body: KeywordBody | undefined
  return terms.filter(term => {
    if (term.forms.some(form => !shortWord(form) && base.includes(form))) return true
    body ??= keywordBody(raw, terms)
    return keywordFrequency(body, term) > 0
  })
}

/** 正文核对不读索引专用的词表和长度。 */
export type KeywordBody = Omit<KeywordText, 'words' | 'length'>

// 拼合不跨空白。用首组三字符定位可能相关的片段，分隔符可以夹在任意两字之间。
// 非 ASCII 字母数字可能折叠成别的字母，整段仍交给原来的标识符规则。
function* nameRuns(text: string, wanted: string[] | undefined) {
  if (!wanted || wanted.some(form => /[^\p{ASCII}]/u.test(form))) {
    yield* text.matchAll(otherRuns)
    return
  }
  if (!wanted.length) return
  const starts = wanted.filter(form => /^[a-z0-9]+$/.test(form)).map(form => form.slice(0, 3).split('').join('[^a-z0-9 ]*'))
  starts.push(String.raw`(?![\p{ASCII}\u4E00-\u9FFF])[\p{L}\p{N}]`)
  const probe = new RegExp(starts.join('|'), 'giu')
  for (let hit; (hit = probe.exec(text));) {
    const start = text.lastIndexOf(' ', hit.index) + 1
    const space = text.indexOf(' ', hit.index)
    const end = space < 0 ? text.length : space
    for (const run of text.slice(start, end).matchAll(otherRuns)) {
      run.index += start
      yield run
    }
    probe.lastIndex = end
  }
}

// ASCII、基本汉字、全角 ASCII 和常用标点没有组合标记或特殊大小写折叠。
// 这些字符逐字取兼容写法和整串取的结果相同，可让原文窗口和正文共用一次规整。
const simpleText = /^[\p{ASCII}\u4E00-\u9FFF\uFF01-\uFF5E\u3000-\u301F\u2010-\u2015\u2018-\u2026]*$/u

function parse(raw: string, terms: readonly KeywordTerm[] | undefined): KeywordText {
  const normalized = raw.normalize('NFKC').replace(/[\s\0]+/gu, ' ')
  const simple = simpleText.test(raw)
  const base = simple ? normalized.toLowerCase() : fold(raw)
  const wanted = terms?.flatMap(t => t.forms).filter(form => !isCjk.test(form))
  const short = !wanted || wanted.some(shortWord)
  const words: string[] = []
  const shortStarts = new Map<string, Set<number>>()
  function add(word: string, start: number) {
    const starts = shortStarts.get(word) ?? new Set<number>()
    starts.add(start)
    shortStarts.set(word, starts)
  }
  for (const [run] of wanted ? [] : base.matchAll(cjkRuns)) {
    const chars = [...run]
    for (const [i, ch] of chars.entries()) words.push(ch + (chars[i + 1] ?? ''))
  }
  // 长词按子串命中，条数会把夹在别的词里的也算上。整词另记一份，用来判断它有多稀有。
  // 太长的多半是哈希、base64，不记。
  const longWords = new Set<string>()
  for (const run of short ? base.matchAll(otherRuns) : []) {
    for (const word of run[0].matchAll(/[\p{L}\p{N}]+/gu)) {
      if (shortWord(word[0])) add(word[0], run.index + word.index)
      else if (!wanted && word[0].length <= IDENTIFIER_MAX_LENGTH) longWords.add(word[0])
    }
  }

  const { original, position } = simple ? { original: normalized, position: (at: number) => at } : align(normalized)
  const aliases: KeywordText['aliases'] = []
  const extra: string[] = []
  for (const match of nameRuns(normalized, wanted)) {
    const run = match[0]
    // ASCII 名字只会去掉分隔符、转小写。整串拼起来也不含查询词时，子段更不可能命中。
    if (wanted && !/[^\p{ASCII}]/u.test(run)) {
      const joined = run.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
      if (!wanted.some(form => joined.includes(form))) continue
    }
    const forms = names(run)
    if (!forms.length) continue
    const joined = new Set<string>()
    for (const form of forms) {
      const start = position(match.index + form.offset)
      if (form.name !== form.joined) {
        if (!wanted) joined.add(form.joined)
        aliases.push({ joined: form.joined, start, name: form.name })
        if (shortWord(form.joined)) add(form.joined, start + sourceOffset(form.name, 0))
      }
      // 整串和里面的候选都可能拆出同一处短段，原文已独立成词的也只算一次。
      if (!short) continue
      let end = 0
      for (const part of form.parts) {
        const at = form.name.indexOf(part, end)
        end = at + part.length
        if (shortWord(part)) add(part, start + at)
        else if (!wanted) longWords.add(part)
      }
    }
    for (const word of joined) extra.push(word)
  }
  if (!wanted) {
    for (const word of shortStarts.keys()) words.push(word)
    words.push(...longWords)
  }
  const text = [base, ...extra].join(IDENTIFIER_GROUP_SEPARATOR)
  return { text, words: words.join(' '), length: text.length, bodyLength: base.length, original, shortStarts, aliases }
}

/** term 用于显示，literal 保留查询里的写法，forms 是核对用的规整写法。 */
export interface KeywordTerm {
  term: string
  literal: string
  forms: string[]
  expressions: KeywordExpression[]
  /** 单个字母数字长词只查整词的写法，条数用来判断稀有度。 */
  whole?: KeywordExpression
  /** 各段按顺序出现、两头成词的写法，仅用于核对原文。 */
  separated: RegExp[]
  /** 为真时可直接用索引命中的消息条数。 */
  exactCount: boolean
  matchesWhole(window: string): boolean
}

// 长词只取均匀分布的组，限制倒排交集的开销，正文核对仍用完整的词。
const MAX_TRIGRAMS = 24
function quote(s: string) {
  return '"' + s.replaceAll('"', '""') + '"'
}

function expression(form: string): KeywordExpression {
  const chars = [...form]
  if (chars.length < 3) return { table: 'shorts', match: quote(form) + (chars.length === 1 && isCjk.test(form) ? '*' : '') }
  return phraseExpression([form])
}

function phraseExpression(parts: string[]): KeywordExpression {
  // 只在段内取组，段间分隔符未知。长段共用一次抽样，全是短段时才查短词表。
  const grams = [...new Set(parts.flatMap(part => {
    const chars = [...part]
    return chars.slice(2).map((_, i) => chars.slice(i, i + 3).join(''))
  }))]
  if (!grams.length) return { table: 'shorts', match: [...new Set(parts)].map(quote).join(' AND ') }
  const chosen = grams.length <= MAX_TRIGRAMS ? grams : Array.from({ length: MAX_TRIGRAMS },
    (_, i) => grams[Math.round(i * (grams.length - 1) / (MAX_TRIGRAMS - 1))]!)
  // 全文表不存位置，每组三个字符各自引用，不能拼成一个长短语。
  return { table: 'grams', match: chosen.map(quote).join(' AND ') }
}

/** 保留分词器对整句的停用词判断，按首次出现顺序返回去重后的检索项。 */
export function keywordTerms(query: string, tokenizer: DialogueTokenizer): KeywordTerm[] {
  const q = [...query].slice(0, DIALOGUE_QUERY_MAX_CHARS).join('').normalize('NFKC').replace(/[\p{Cc}"]/gu, ' ')
  const literals = new Map<string, string>()
  for (const { text, kind } of segments(q)) {
    if (kind === 'han') continue
    const literal = kind === 'kanaHangul' ? text : text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    for (const term of dialogueTerms(text, tokenizer)) if (!literals.has(term)) literals.set(term, literal)
  }
  return [...new Set(dialogueTerms(q, tokenizer))].map(term => {
    const literal = literals.get(term) ?? term
    const raw = fold(literal)
    const identifier = isCjk.test(literal) ? undefined : identifierForms(literal)
    const forms = [...new Set(identifier ? [raw, fold(identifier.joined)] : [raw])]
    const expressions = forms.map(expression)
    const separated: RegExp[] = []
    // 原样短语按标点切，标识符另保留驼峰与数字边界切出的整条短语。
    const parts = raw.match(/[\p{L}\p{N}]+/gu) ?? []
    const split = identifier?.parts.map(fold)
    const phrases = split ? [split] : []
    if (parts.length > 1 && parts.join(' ') !== split?.join(' ')) phrases.unshift(parts)
    for (const phrase of phrases) {
      expressions.push(phraseExpression(phrase))
      const pattern = phrase.join(phrase === split ? String.raw`[^\p{L}\p{N}]*` : String.raw`[^\p{L}\p{N}]+`)
      separated.push(new RegExp(`(?<!${wordChar})${pattern}(?!${wordChar})`, 'gu'))
    }
    const ranker = createSegmentRanker(literal, tokenizer)
    // 同一条查询里，重复出现的代码和引文常有完全相同的分词窗口。
    const whole = new Map<string, boolean>()
    return {
      term, literal, forms, expressions, separated,
      ...parts.length === 1 && !identifier && [...raw].length >= 3 && !isCjk.test(raw) && { whole: { table: 'shorts', match: quote(raw) } },
      exactCount: !separated.length && [...raw].length <= 3,
      matchesWhole(window) {
        const known = whole.get(window)
        if (known !== undefined) return known
        const result = ranker.termMatches(window)[0] === 'whole'
        whole.set(window, result)
        return result
      },
    }
  })
}

// 找回拼合之前的起点，避免 get_user_name 和 getusername 各算一次。
function sourceOffset(name: string, index: number) {
  let offset = 0
  for (const ch of name) {
    if (/[\p{L}\p{N}]/u.test(ch)) {
      if (index === 0) break
      index -= ch.length
    }
    offset += ch.length
  }
  return offset
}

/** 返回不重叠的出现次数。短字母数字只认整词，不能在长词里找子串。 */
export function keywordFrequency(doc: KeywordBody, term: KeywordTerm): number {
  const hits = new Set<number>()
  const base = doc.text.slice(0, doc.bodyLength)
  for (const form of term.forms) {
    if (shortWord(form)) {
      for (const start of doc.shortStarts.get(form) ?? []) hits.add(start)
      continue
    }
    for (let i = base.indexOf(form); i >= 0; i = base.indexOf(form, i + form.length)) hits.add(i)
    for (const { joined, name, start } of doc.aliases) {
      for (let i = joined.indexOf(form); i >= 0; i = joined.indexOf(form, i + form.length)) hits.add(start + sourceOffset(name, i))
    }
  }
  for (const pattern of term.separated) {
    for (const match of base.matchAll(pattern)) hits.add(match.index)
  }
  return hits.size
}

// 上下文覆盖标识符的最长拆分范围，长消息也只给分词器看命中附近的文字。
const CONTEXT = 64

/** 整词判断只找到第一处就停。补串也回到原文分词，避免把文件名的一部分当成完整路径。 */
export function keywordWhole(doc: KeywordBody, term: KeywordTerm): boolean {
  function wholeAt(start: number, end: number) {
    // 每个码点至多占两个单元，先限长再取码点，避免展开整条长消息。
    const before = doc.original.slice(Math.max(0, start - 2 * CONTEXT), start)
    const after = doc.original.slice(end, end + 2 * CONTEXT)
    // 空白处本就会断词，先裁掉无关的词。截断长窗口时才需要按码点展开。
    const left = before.slice(before.lastIndexOf(' ') + 1)
    const right = after.split(' ', 1)[0]!
    return term.matchesWhole(
      (left.length <= CONTEXT ? left : [...left].slice(-CONTEXT).join(''))
      + doc.original.slice(start, end)
      + (right.length <= CONTEXT ? right : [...right].slice(0, CONTEXT).join('')),
    )
  }
  const base = doc.text.slice(0, doc.bodyLength)
  for (const form of term.forms) {
    if (shortWord(form)) {
      for (const start of doc.shortStarts.get(form) ?? []) {
        // 拼合后只有一两个字母的名字仍需核对整项。
        if (form === term.forms[0] || wholeAt(start, start + form.length)) return true
      }
      continue
    }
    for (let i = base.indexOf(form); i >= 0; i = base.indexOf(form, i + 1)) {
      if (wholeAt(i, i + form.length)) return true
    }
    for (const { joined, name, start } of doc.aliases) {
      for (let i = joined.indexOf(form); i >= 0; i = joined.indexOf(form, i + 1)) {
        if (wholeAt(start + sourceOffset(name, i), start + sourceOffset(name, i + form.length))) return true
      }
    }
  }
  for (const pattern of term.separated) {
    for (const match of base.matchAll(pattern)) {
      if (wholeAt(match.index, match.index + match[0].length)) return true
    }
  }
  return false
}
