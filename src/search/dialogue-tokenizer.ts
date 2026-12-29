import { currentJieba } from './jieba-segmenter.ts'
import type { QueryTokenizerOptions } from './jieba-segmenter.ts'
import { bigramSegmenter, CJK } from './tokenizer.ts'

/** 分词器版本：切法加归一化规则。三列的内容会变的改动都要加一。 */
export const DIALOGUE_TOKENIZER_VERSION = 3

/** 一段最多拆成几段才追加；再多的多半是哈希、编码串，拆开只会撑大索引。 */
export const IDENTIFIER_MAX_PARTS = 8
/** 一段（NFKC 之后，按码点计）最长多少才追加；更长的是哈希、base64、长 URL 一类，只按原样进。 */
export const IDENTIFIER_MAX_LENGTH = 64

/** 一个标识符类的段在原样之外追加进 w、b 两列的内容。 */
export interface IdentifierForms {
  /** 拆开的各段，已转小写，按原顺序；至少两段、至多 IDENTIFIER_MAX_PARTS 段。 */
  parts: string[]
  /** 各段直接连成的一个词，如 get_user_name、getUserName 都得到 getusername。 */
  joined: string
}

/**
 * 判定一个非 CJK 段要不要追加拆分形式，要就给出拆开的各段和拼合形式；不追加返回 undefined。
 * 入参是 NFKC 之后、转小写之前的一段（不含空白、不含 CJK），大小写边界要靠原来的大小写判断。
 * 追加要同时满足：含字母，拆出 2 到 IDENTIFIER_MAX_PARTS 段，码点数不超过 IDENTIFIER_MAX_LENGTH。
 * 索引侧和查询侧都只经这一个函数判定和拆分，两边切法不能分叉。
 */
export function identifierForms(segment: string): IdentifierForms | undefined {
  if (!/\p{L}/u.test(segment) || [...segment].length > IDENTIFIER_MAX_LENGTH) return undefined
  const parts = segment
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/(\p{L})(\p{N})/gu, '$1 $2')
    .replace(/(\p{N})(\p{L})/gu, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(part => part.toLowerCase())
  if (parts.length < 2 || parts.length > IDENTIFIER_MAX_PARTS) return undefined
  return { parts, joined: parts.join('') }
}

/**
 * 追加在列末尾的每组标识符形式前面放的 token。unicode61 把私用区字符当 token 字符，它单独成一个 token，
 * 短语跨不过它：相邻两组、旧列最后一个 token 和第一组之间都接不成原文没有的短语。
 */
export const IDENTIFIER_GROUP_SEPARATOR = '\uE000'

// 字母、数字、下划线、$ 连成的一截，中间可以用连字符连起来。两个量词之间隔着必须出现的连字符，没有回溯的嵌套。
const IDENTIFIER_RUN = /[\p{L}\p{N}_$]+(?:-+[\p{L}\p{N}_$]+)*/gu

// UUID 按连字符拆开后五个子串的长度
const UUID_PART_LENGTHS = [8, 4, 4, 4, 12]
const HEX = /^[0-9a-f]+$/i

/** 连字符拆开的子串里，落在 UUID 上的下标：连续五个依次 8、4、4、4、12 位、都只含十六进制字符。 */
function uuidIndexes(subs: string[]): Set<number> {
  const hit = new Set<number>()
  for (let start = 0; start + UUID_PART_LENGTHS.length <= subs.length; start++) {
    const isUuid = UUID_PART_LENGTHS.every((length, i) => {
      const sub = subs[start + i] as string
      return sub.length === length && HEX.test(sub)
    })
    if (isUuid) for (let i = 0; i < UUID_PART_LENGTHS.length; i++) hit.add(start + i)
  }
  return hit
}

/**
 * 一个非 CJK 段（不含空白，NFKC 之后、转小写之前）里的标识符候选，按出现顺序。
 * 带连字符的一截按连字符拆开的每个子串各是一个候选（减法两边的名字），整截再排在它们后面算一个（--dry-run、.user-name 这类名字）。
 * 落在 UUID 上的五个子串不作候选，同一截的其余子串和整截照旧。等于整段本身的候选不给：整段自己的形式已经写过。
 */
export function identifierCandidates(run: string): string[] {
  const out: string[] = []
  for (const [piece] of run.matchAll(IDENTIFIER_RUN)) {
    const subs = piece.split(/-+/)
    const uuid = uuidIndexes(subs)
    const kept = subs.filter((_, i) => !uuid.has(i))
    const candidates = subs.length > 1 ? [...kept, piece] : kept
    for (const candidate of candidates) if (candidate !== run) out.push(candidate)
  }
  return out
}

/** bm25 的列权重，顺序 w、b、c。先用保守值。 */
export const DIALOGUE_BM25_WEIGHTS = [4, 2, 1] as const

/** 一行文本的三列，以空格分隔 token，供 unicode61 索引。 */
export interface DialogueColumns {
  /** 搜索模式的词；词典不可用时为空串。 */
  w: string
  /** 汉字段、假名谚文段各自的二元组，及原样保留的其他段（由 unicode61 再按符号拆开）。 */
  b: string
  /** 每个汉字各占一个 token。 */
  c: string
}

/** 同一批查询词的几种组合，都从同一份去过停用词、按查询先后排的检索项生成。 */
export interface DialogueMatch {
  /** 各查询词之间 AND。 */
  all: string
  /** 各查询词之间 OR；单词时与 all 相同。 */
  any: string
  /**
   * 整词匹配式：每项只留 w 列的形式（标识符的拆分、拼合、原样都留），只能查 c 列的汉字单字改查 w 列同一个字；项内 OR、项间 AND。
   * 命中它的行每个检索项都是整词。分词器降级（w 列为空）时没有。
   */
  whole?: string
  /** 每个检索项各自的表达式，和检索项逐项对齐，重复项保留；all 就是它们用 AND 连起来。 */
  terms: string[]
}

/** 一次加载的分词器快照；索引和查询共用归一化及词典。 */
export interface DialogueTokenizer {
  tokenizerVersion: number
  /** 实际加载的主词典及用户词典内容 hash；降级时无值。 */
  dictionaryVersion: string | undefined
  /** 降级时只使用 b、c，查询不引用 w。 */
  degraded: boolean
  columns(text: string): DialogueColumns
  /** 没有可检索文字时返回 undefined；仅含停用词时保留原词。 */
  match(query: string): DialogueMatch | undefined
}

const HAS_ALNUM = /[\p{L}\p{N}]/u
// CJK 里除汉字以外的文字：jieba 只会把它们逐字切，所以不交给词典，两侧都走二字滑窗。
// 长音符 ー 的文字属性是通用，不算假名，单列进来：否则它会把片假名词切成几段，丢了字序。
const KANA_HANGUL = String.raw`\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC`
// 汉字段、假名谚文段、其他段（不含 CJK、不含空白的连续串），按出现顺序。
const SEGMENT = new RegExp(String.raw`(\p{Script=Han}+)|([${KANA_HANGUL}]+)|[^${CJK}\u30FC\s]+`, 'gu')
// 只去少量高频虚词，避免扩充词表后误删技术词；全被去掉时保留原词。
const STOP_WORDS = new Set(['的', '了', '是', '在', '和', '吗', '呢', '吧', '啊', '呀', '哦', '也', '都', '就', '又', '与', '及', '或', '而', '着'])

interface Segment {
  text: string
  kind: 'han' | 'kanaHangul' | 'other'
}

// 控制字符（含 NUL）会截断传给 SQLite 的字符串，双引号会打断短语；两侧都先换成空格，不依赖分词器碰巧切开它们。
function normalize(text: string): string {
  return text.normalize('NFKC').replace(/[\p{Cc}"]/gu, ' ')
}

/**
 * 索引和查询共用这一个分段，jieba 只收到纯汉字段，两侧切法才不会分叉。
 * 其他段整段保留：路径、文件名、标识符的分隔符交给 unicode61 拆，词序靠短语查询保住。
 * 代价：混排的词典词（如 4s店）不作为一个词，查它等于各段都要命中。
 */
export function segments(text: string): Segment[] {
  const out: Segment[] = []
  for (const [seg, han, kanaHangul] of text.matchAll(SEGMENT)) {
    if (han !== undefined) out.push({ text: seg, kind: 'han' })
    else if (kanaHangul !== undefined) out.push({ text: seg, kind: 'kanaHangul' })
    else if (HAS_ALNUM.test(seg)) out.push({ text: seg, kind: 'other' })
  }
  return out
}

// 逐项追加：正文没有长度上限，展开成参数遇到超多 token 会抛 RangeError
function append(out: string[], tokens: string[]): void {
  for (const tok of tokens) out.push(tok)
}

/** 按 unicode61 切词，符号作分隔，并折叠带单个变音符的拉丁字母。 */
export const words = (text: string) => [...text].map(ch => {
  const decomposed = ch.normalize('NFD')
  return /^\p{Script=Latin}\p{M}$/u.test(decomposed) ? decomposed[0]! : ch
}).join('').match(/[\p{L}\p{N}\p{Co}]+/gu) ?? []

function quote(token: string): string {
  return `"${token.replaceAll('"', '""')}"`
}

/** 一个检索项：查询词（只用来去停用词）、三列表达式、整词表达式。 */
interface MatchTerm { word: string; expression: string; whole: string }

function withoutStopWords(terms: MatchTerm[]): MatchTerm[] {
  const filtered = terms.filter(({ word }) => !STOP_WORDS.has(word))
  return filtered.length === 0 ? terms : filtered
}

/** 用户词典路径现读，加载与告警复用记忆检索的单例；不读写正文文件。 */
export async function dialogueTokenizer(opts?: QueryTokenizerOptions): Promise<DialogueTokenizer> {
  const loaded = await currentJieba(opts)
  const jieba = loaded.jieba
  return {
    tokenizerVersion: DIALOGUE_TOKENIZER_VERSION,
    dictionaryVersion: loaded.dictionaryVersion,
    degraded: jieba === undefined,
    columns(text) {
      const normalized = normalize(text)
      const w: string[] = []
      const b: string[] = []
      // 整条消息里已经写过的名字，按有序的拆分各段认：先收齐整段的，段里的候选再按它去重，同一个名字只追加一份。
      // 拼合相同、拆法不同的名字（parseHttpurl、parseHttpUrl）各算一个
      const written = new Set<string>()
      const candidates: string[] = []
      // 每段各自切，不跨文字连成二元组；整词和子词都是单个 unicode61 token，不会首尾相接造出假短语
      for (const { text: original, kind } of segments(normalized)) {
        const forms = kind === 'other' ? identifierForms(original) : undefined
        const seg = original.toLowerCase()
        if (kind === 'other') {
          w.push(seg)
          b.push(seg)
          if (forms !== undefined) {
            // 拼合词隔开原样和拆分词，避免两组词在接缝处命中倒序短语。
            w.push(forms.joined)
            b.push(forms.joined)
            append(w, forms.parts)
            append(b, forms.parts)
            written.add(forms.parts.join(' '))
          }
          append(candidates, identifierCandidates(original))
          continue
        }
        const bigrams = bigramSegmenter.segment(seg)
        append(b, bigrams)
        if (jieba !== undefined) append(w, kind === 'han' ? jieba.cutForSearch(seg, true) : bigrams)
      }
      // 段里各个标识符的形式整体接在旧列末尾，不插进两段之间：旧列里相邻的短语原样保留
      for (const candidate of candidates) {
        const forms = identifierForms(candidate)
        if (forms === undefined) continue
        const identity = forms.parts.join(' ')
        if (written.has(identity)) continue
        written.add(identity)
        const group = [IDENTIFIER_GROUP_SEPARATOR, forms.joined, ...forms.parts]
        append(w, group)
        append(b, group)
      }
      return {
        w: jieba === undefined ? '' : w.join(' '),
        b: b.join(' '),
        c: (normalized.match(/\p{Script=Han}/gu) ?? []).join(' '),
      }
    },
    match(query) {
      const terms: MatchTerm[] = []
      const columnsOf = (forms: readonly string[], columns: readonly string[]) => `(${columns.flatMap(column => forms.map(form => `${column} : ${form}`)).join(' OR ')})`
      for (const { text: original, kind } of segments(normalize(query))) {
        const forms = kind === 'other' ? identifierForms(original) : undefined
        const seg = original.toLowerCase()
        if (forms !== undefined) {
          // 分档从第一个引号取查询词，所以拆分短语必须排在拼合词前面。
          const rawPhrases = [forms.parts.join(' '), forms.joined, seg]
          // words 对非 ASCII 只是近似切词，保留原样短语才能继续命中旧列中的组合重音。
          const isAscii = rawPhrases.every(phrase => [...phrase].every(char => char.charCodeAt(0) <= 0x7f))
          const seen = new Set<string>()
          const phrases = rawPhrases.filter((phrase, i) => {
            if (!isAscii) return i < 2 || seg !== forms.joined
            const key = words(phrase).join(' ')
            if (seen.has(key)) return false
            seen.add(key)
            return true
          }).map(quote)
          terms.push({ word: seg, expression: columnsOf(phrases, jieba === undefined ? ['b'] : ['w', 'b']), whole: columnsOf(phrases, ['w']) })
          continue
        }
        if (kind !== 'han') {
          // 假名谚文段在 w、b 两列都是同样的二元组，查 w 不改变命中集合，只让正常写入的行多得 w 列权重，和其他段一致
          const phrase = quote(kind === 'other' ? seg : bigramSegmenter.segment(seg).join(' '))
          terms.push({ word: seg, expression: columnsOf([phrase], jieba === undefined ? ['b'] : ['w', 'b']), whole: columnsOf([phrase], ['w']) })
          continue
        }
        // 降级时汉字段的每个二元组各成一组（组间 AND）
        for (const word of jieba === undefined ? bigramSegmenter.segment(seg) : jieba.cut(seg, true)) {
          // 单字在 b 列会和邻字连成二元组，只能查 c 列；它是不是独立成词要看 w 列
          if ([...word].length === 1) terms.push({ word, expression: `c : ${quote(word)}`, whole: `w : ${quote(word)}` })
          else if (jieba === undefined) terms.push({ word, expression: `(b : ${quote(word)})`, whole: '' })
          else terms.push({ word, expression: `(w : ${quote(word)} OR b : ${quote(bigramSegmenter.segment(word).join(' '))})`, whole: `(w : ${quote(word)})` })
        }
      }
      const kept = withoutStopWords(terms)
      if (kept.length === 0) return undefined
      const expressions = kept.map(term => term.expression)
      return {
        all: expressions.join(' AND '), any: expressions.join(' OR '), terms: expressions,
        ...jieba === undefined ? {} : { whole: kept.map(term => term.whole).join(' AND ') },
      }
    },
  }
}
