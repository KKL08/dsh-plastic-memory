import type { MemoryRecord } from '../record-schema.ts'
import { SECRET_MASK, maskDiagnostic } from '../secrets.ts'

type MergeText = Pick<MemoryRecord, 'name' | 'summary' | 'content'>

// 禁止词也可以直接修饰动作。must not 只表示禁止，不能同时满足「必须」。
const PROHIBITION = /禁止|严禁|不准|不许|不允许|切勿|请勿|\b(?:must\s+not|never|not\s+allowed)\b/gi
const LIMITS = [
  PROHIBITION,
  /必须|务必|\b(?:must(?!\s+not\b)|required)\b/gi,
  /只能|只允许|\bonly\b/gi,
  /除非|\bunless\b/gi,
]

const fields = (r: MergeText) => [r.name, r.summary, r.content]

function normalize(text: string): string {
  // 圈号和作标点的全角冒号必须先分开，否则归一后就和数字、标识内的冒号分不清。
  const plain = text.replace(/[①-⑳]/g, ' ').replace(/(?<![0-9０-９])：|：(?![0-9０-９])/g, ' ')
    .normalize('NFKC').replace(/’/g, "'")
    .replace(/^[ \t]*(?:\(\d+\)|\d+(?:\.(?!\d)|\)))/gm, '')
  // 行内要有成串的步骤才去掉序号，免得删掉「上限 10、下限 2」里的数值。
  return plain.replace(/^.+$/gm, line => {
    const step = /(?<![\w./-]|\d:)\d+、(?!\d)/g
    const ordinals = line.match(step) ?? []
    const sequence = ordinals.length > 1 && ordinals.every((n, i) => parseInt(n, 10) === parseInt(ordinals[0]!, 10) + i)
    return sequence ? line.replace(step, ' ') : line.replace(/^[ \t]*\d+、/, '')
  })
}

// 先取出标识再读数字，避免标识里的数字单独报缺，或被当作合并稿保留了某个数。
const TOKEN = /https?:\/\/[\w./:@?&=%#~+-]+|[\w./:@~-]+/gi
const trimWord = (s: string) => s.replace(/^[:-]+|(?<![.?:/-])[.?:/-]+$/g, '')

function isIdentifier(word: string): boolean {
  if (!/[a-zA-Z]/.test(word) || /^[a-zA-Z]+(?:-[a-zA-Z]+)+$/.test(word)) return false
  if (/^(?:v\d+(?:\.\d+)+|\d+(?:\.\d+)?[a-z]*(?:-\d+(?:\.\d+)?[a-z]*)?)$/i.test(word)) return false
  return /[\d/._:@-]|[a-z][A-Z]|^[A-Z]{2,}$/.test(word)
}

// 日期整体比较，免得几个无关数字凑出日期。没有年份的短横线写法既可能是月日，也可能是区间。
// 两边能对上同一个月日时先认日期，否则没有补零的短横线写法按区间的两个端点比。
function numbers(text: string) {
  const plain = text.replace(/(?<=\d),(?=\d{3}(?!\d))/g, '')
  // 前面是空白、标点或汉字的短横线才是负号。紧贴数字的是区间和日期，「3天-5天」也是区间，行首的是列表符号。
  const values = plain.match(/(?<=\S[^\S\n]+|[(:,、]|(?<!\d[ \t]*\p{Script=Han}{0,1})\p{Script=Han})[-−]\d+(?:\.\d+)?(?![-/\d])|(?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}[-/]\d{1,2}[-/]\d{1,2}(?!\d)|\d{1,2}[-/]\d{1,2}(?!\d|[.:]\d)|\d+(?:[.:]\d+)*/gu) ?? []
  return values.map(raw => {
    if (/^[-−]/.test(raw)) return { raw, key: raw.replace('−', '-') }
    if (!/[年月/-]/.test(raw)) return { raw, key: raw.replace(/^0+(?=\d)/, '') }
    const parts = raw.match(/\d+/g)!
    const key = parts.map(Number).join('/')
    const range = /^\d+-\d+$/.test(raw) && !parts.some(p => /^0\d/.test(p))
    return { raw, key, ends: range ? parts : undefined }
  })
}

// 中文取紧随否定的两个字，保留「直接」「自动」这样的短词，不把后面改写的宾语算进去。英文取整个词。
const NEGATION = new RegExp(`(${PROHIBITION.source}|不|别|勿|\\b(?:not|cannot|[a-z]+n't)\\b)[ \\t]*(\\p{Script=Han}{1,2}|[a-z]+\\b)`, 'giu')
// 「不要删除」「不能公开」里动作在情态词后面，只比「要删」「能公」会漏掉整个否定被删的写法。
// 「不能超过 100」这类上下限换成「最多 100」很常见，靠数字比。
const MODAL = /^(?:应当|应该|可以|能够|需要|[要能可应该会得必])(?!(?:超[过出]|[多少大小高低早晚]于)\s*\d)(\p{Script=Han}{2})/u
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

function negations(field: string) {
  // 引号内的命令也可能紧跟否定词，查动作时只去掉引号。
  const text = field.replace(/`/g, ' ')
  const phrases = new Map<string, string>()
  // 用禁止类的词禁掉的动作，换说法时要看它们自己还带不带否定。
  const prohibited = new Set<string>()
  const segments = segmenter.segment(text)
  for (const m of text.matchAll(NEGATION)) {
    // 「别」可以是名词或副词的一部分，只认独立成词的用法。
    if (m[1] === '别' && segments.containing(m.index)?.segment !== '别') continue
    // 「能不能」「要不要」是在问，不是否定。
    if (m[1] === '不' && text[m.index - 1] === m[2][0]) continue
    // 报告里多带两个字，看得出禁的是什么。
    const rest = text.slice(m.index + m[0].length).match(/^\p{Script=Han}{1,2}/u)?.[0] ?? ''
    const modal = m[1] === '不' ? text.slice(m.index + 1).trimStart().match(MODAL) : null
    const phrase = modal ? '不' + modal[0] : (m[0] + (/^[a-z]/i.test(m[2]) ? '' : rest)).replace(/[ \t]+/g, ' ')
    phrases.set(m[2].toLowerCase(), phrase)
    if (modal) phrases.set(modal[1]!, phrase)
    if (new RegExp(`^(?:${PROHIBITION.source})$`, 'i').test(m[1])) prohibited.add(m[2].toLowerCase())
  }
  return { phrases, prohibited }
}

function extract(text: string) {
  const words = new Set<string>()
  const plain = text.replace(TOKEN, token => {
    const word = trimWord(token)
    words.add(word)
    return isIdentifier(word) && !/^[A-Z]+$/.test(word) ? ' ' : token
  })
  return { words, numbers: numbers(plain), limits: LIMITS.map(re => plain.match(re) ?? []) }
}

/** 比较所有成员和合并稿的名称、摘要、正文。返回报告用的缺项，去重、遮盖后最多列五项。 */
export function lostInMerge(members: readonly MergeText[], fused: MergeText): string[] {
  const target = fields(fused).map(normalize).join('\n')
  const keptNegatives = negations(target).phrases
  const kept = extract(target)
  const keptWords = new Set([...kept.words].map(w => w.toLowerCase()))
  const keptNumbers = new Set(kept.numbers.flatMap(n => [n.key, ...n.ends ?? []]))
  const missing = new Map<string, string>()
  for (const original of members.flatMap(fields)) {
    // 全半角归一后才显出的密钥要在拆词前遮盖，否则单看值或其中的数字已认不出密码标签。
    const normalized = original.normalize('NFKC')
    const masked = maskDiagnostic(normalized)
    const field = normalize(original)
    const lose = (s: string, key = s.toLowerCase()) => {
      const shown = masked === normalized || masked.includes(s) ? s : SECRET_MASK
      missing.set(shown === SECRET_MASK ? shown : key, shown)
    }
    const plain = field.replace(/`([^`\n]+)`/g, (_, code: string) => {
      if (/^[\w./:@~-]+$/.test(code)) {
        if (!keptWords.has(trimWord(code).toLowerCase())) lose(code)
        return ' '
      }
      const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (!new RegExp(`(?<![\\w/.@~:-])${escaped}(?![\\w/@]|[.:-]\\w)`, 'i').test(target)) lose(code)
      return ' '
    })
    // 「16 GB」和「16GB」一样只比数字，隔开的单位不当全大写标识。
    const source = extract(plain.replace(/(?<![\w./:-])(\d+(?:\.\d+)?)[ \t]+[A-Z]{2,3}\b/g, '$1'))
    for (const { key, raw, ends } of source.numbers) {
      if (keptNumbers.has(key)) continue
      if (ends === undefined) lose(raw, key)
      else for (const end of ends) if (!keptNumbers.has(end)) lose(end)
    }
    const limitWords = new Set(source.limits.flat().flatMap(s => s.match(/[a-z]+/gi) ?? []))
    for (const w of source.words) if (isIdentifier(w) && !limitWords.has(w) && !keptWords.has(w.toLowerCase())) lose(w)
    const { phrases, prohibited } = negations(field)
    for (const [word, phrase] of phrases) {
      const retained = /^[a-z]/.test(word) ? keptWords.has(word) : target.includes(word)
      if (retained && !keptNegatives.has(word)) lose(phrase)
    }
    source.limits.forEach(([word], i) => {
      // 禁止的动作在合并稿里都换成「不能」这类说法也算保留；前面已经连着动作报过的，不再单报一次。
      if (i === 0 && prohibited.size && [...prohibited].every(w => keptNegatives.has(w))) return
      if (word && !kept.limits[i].length && ![...missing.values()].some(s => s.startsWith(word))) lose(word, `限制词${i}`)
    })
  }
  return [...new Set(missing.values())].slice(0, 5).map(maskDiagnostic)
}
