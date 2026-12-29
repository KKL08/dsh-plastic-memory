import { DIALOGUE_QUERY_MAX_CHARS } from './dialogue-candidates.ts'
import { createSegmentRanker, dialogueTerms } from './dialogue-rank.ts'
import { identifierCandidates, identifierForms, IDENTIFIER_GROUP_SEPARATOR, segments } from './dialogue-tokenizer.ts'
import type { DialogueTokenizer } from './dialogue-tokenizer.ts'
import { foldForMatch } from './host-dialogue-messages.ts'
import { CJK } from './tokenizer.ts'

const cjkRuns = new RegExp(`[${CJK}ー]+`, 'gu')
const otherRuns = new RegExp(`[^${CJK}ー\\s]+`, 'gu')
const isCjk = new RegExp(`^[${CJK}ー]+$`, 'u')
// 跨分隔匹配的两端与短词共用边界，中日韩文字紧挨字母数字也算分开。
const wordChar = String.raw`(?![${CJK}ー])[\p{L}\p{N}]`
const shortWord = (word: string) => /^[\p{L}\p{N}]{1,2}$/u.test(word) && !isCjk.test(word)

function fold(text: string): string {
  return foldForMatch(text).normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC')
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
  const base = fold(raw)
  const words: string[] = []
  const shortStarts = new Map<string, Set<number>>()
  function add(word: string, start: number) {
    const starts = shortStarts.get(word) ?? new Set<number>()
    starts.add(start)
    shortStarts.set(word, starts)
  }
  for (const [run] of base.matchAll(cjkRuns)) {
    const chars = [...run]
    for (const [i, ch] of chars.entries()) words.push(ch + (chars[i + 1] ?? ''))
  }
  for (const run of base.matchAll(otherRuns)) {
    for (const word of run[0].matchAll(/[\p{L}\p{N}]+/gu)) {
      if (shortWord(word[0])) add(word[0], run.index + word.index)
    }
  }

  const normalized = raw.normalize('NFKC').replace(/[\s\0]+/gu, ' ')
  const { original, position } = align(normalized)
  const aliases: KeywordText['aliases'] = []
  const extra: string[] = []
  for (const match of normalized.matchAll(otherRuns)) {
    const run = match[0]
    const forms = names(run)
    if (!forms.length) continue
    const joined = new Set<string>()
    for (const form of forms) {
      const start = position(match.index + form.offset)
      if (form.name !== form.joined) {
        joined.add(form.joined)
        aliases.push({ joined: form.joined, start, name: form.name })
        if (shortWord(form.joined)) add(form.joined, start + sourceOffset(form.name, 0))
      }
      // 整串和里面的候选都可能拆出同一处短段，原文已独立成词的也只算一次。
      let end = 0
      for (const part of form.parts) {
        const at = form.name.indexOf(part, end)
        end = at + part.length
        if (shortWord(part)) add(part, start + at)
      }
    }
    for (const word of joined) extra.push(word)
  }
  for (const word of shortStarts.keys()) words.push(word)
  const text = [base, ...extra].join(IDENTIFIER_GROUP_SEPARATOR)
  return { text, words: words.join(' '), length: text.length, bodyLength: base.length, original, shortStarts, aliases }
}

/** 同一项各写法的结果取并集。每个 match 单独绑定到指定表。 */
export interface KeywordExpression {
  table: 'grams' | 'shorts'
  match: string
}

/** term 用于显示，literal 保留查询里的写法，forms 是核对用的规整写法。 */
export interface KeywordTerm {
  term: string
  literal: string
  forms: string[]
  expressions: KeywordExpression[]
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
    const phrases: string[][] = parts.length > 1 ? [parts] : []
    if (identifier) {
      const split = identifier.parts.map(fold)
      if (split.join(' ') !== parts.join(' ')) phrases.push(split)
    }
    for (const phrase of phrases) {
      expressions.push(phraseExpression(phrase))
      const pattern = phrase.join(String.raw`[^\p{L}\p{N}]+`)
      separated.push(new RegExp(`(?<!${wordChar})${pattern}(?!${wordChar})`, 'gu'))
    }
    const ranker = createSegmentRanker(literal, tokenizer)
    return {
      term, literal, forms, expressions, separated, exactCount: !separated.length && [...raw].length <= 3,
      matchesWhole: window => ranker.termMatches(window)[0] === 'whole',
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
export function keywordFrequency(doc: KeywordText, term: KeywordTerm): number {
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

/** 只在全中后判整词。补串也回到原文分词，避免把文件名的一部分当成完整路径。 */
export function keywordWhole(doc: KeywordText, term: KeywordTerm): boolean {
  function wholeAt(start: number, end: number) {
    // 每个码点至多占两个单元，先限长再取码点，避免展开整条长消息。
    const left = [...doc.original.slice(Math.max(0, start - 2 * CONTEXT), start)].slice(-CONTEXT).join('')
    const right = [...doc.original.slice(end, end + 2 * CONTEXT)].slice(0, CONTEXT).join('')
    // 分词不跨空白。窗口边沿可能截断另一个同名词，把它误判成独立成词。
    return term.matchesWhole(left.slice(left.lastIndexOf(' ') + 1) + doc.original.slice(start, end) + right.split(' ', 1)[0])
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
