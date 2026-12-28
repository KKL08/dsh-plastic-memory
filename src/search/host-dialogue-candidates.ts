import type { SessionSearch } from '../capabilities/session-search.ts'
import { tokenTenths } from '../snapshot.ts'
import { DIALOGUE_CANDIDATE_LIMIT, DIALOGUE_EVIDENCE_MAX_TOKENS, DIALOGUE_QUERY_MAX_CHARS, queryTermsOf, type DialogueCandidateProvider, type DialogueRelaxation } from './dialogue-candidates.ts'
import type { DialogueMessageCandidate, DialogueMessageSegment, DialogueSegment } from './dialogue-rank.ts'
import type { DialogueTokenizer } from './dialogue-tokenizer.ts'
import type { HostQueryWord } from './host-dialogue-hits.ts'
import { readHostMessages, type HostMessage } from './host-dialogue-messages.ts'
import { identityOf } from './message-identity.ts'

/** 打分时一个词最多按出现这么多次算。 */
const TERM_FREQUENCY_CAP = 50
/** 单条消息最多挑出这么多字（token）的段，取和自建检索每条消息读进来的量相同的数。 */
const HOST_MESSAGE_EVIDENCE_MAX_TOKENS = 6000

/** 向量找到的消息里有这么多个查询词，才算宿主漏给的命中：只有一个词时多半是「用」「做」这类常见词碰巧出现。 */
const MISSED_HIT_MIN_WORDS = 2

// 折叠会改写的字符都在这个范围里；ASCII 和常用汉字占正文的绝大多数，不逐个字符处理
const FOLDABLE = /[^\p{ASCII}\u4E00-\u9FFF]/gu

/**
 * 核对命中前的规整，写法和宿主比对前做的一致：先合成 Unicode 写法、把连着的空白并成一个空格，再逐个字符取兼容写法、折叠大小写。
 * 先转大写再转小写，ß 和 ss、词尾的 ς 和 σ 才折叠成同一种写法。
 */
function foldForMatch(text: string): string {
  return text.normalize('NFC').replace(/[\s\0]+/gu, ' ')
    .replace(FOLDABLE, char => char.normalize('NFKC').toLowerCase().toUpperCase().toLowerCase()).toLowerCase()
}

/** pieces 是一条消息各段规整后的正文。含这个词的段的下标；整条里有而每一段单独都没有时（切段切在词中间），是词跨着的那几段。 */
function segmentsWith(pieces: readonly string[], word: string): number[] {
  const whole = pieces.flatMap((piece, i) => piece.includes(word) ? [i] : [])
  if (whole.length > 0) return whole
  const text = pieces.join('')
  const crossed = new Set<number>()
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + word.length)) {
    let start = 0
    for (const [i, piece] of pieces.entries()) {
      if (start < at + word.length && start + piece.length > at) crossed.add(i)
      start += piece.length
    }
  }
  return [...crossed]
}

/** 发给宿主的一个词，带着规整后的写法。 */
type Word = HostQueryWord & { folded: string }
/** 正文里核对过的一条消息：hits 是正文里真有的词，按查询先后，至少一个；pieces 是各段规整后的正文。 */
interface Verified { message: HostMessage; pieces: string[]; hits: Word[]; score: number }

/** 词在正文里出现几次，数到上限为止。 */
function countOf(text: string, word: string): number {
  let count = 0
  for (let at = text.indexOf(word); at !== -1 && count < TERM_FREQUENCY_CAP; at = text.indexOf(word, at + word.length)) count += 1
  return count
}

/**
 * 在整条正文上核对命中、算分，顺序不变；一个词都找不到的丢掉（只命中宿主给工具输出拼上的错误码或原因的就是这样）。
 * 分数是各词的 ln(1 + 放行会话数 / 命中会话数) 乘上词频按消息长度折算后的值，相加；越大越好。
 */
function verify(messages: readonly HostMessage[], words: readonly Word[], allowedCount: number): Verified[] {
  const found = messages.map(message => {
    const pieces = message.segments.map(segment => foldForMatch(segment.text))
    const text = pieces.join('')
    return { message, pieces, length: text.length, counts: words.map(word => countOf(text, word.folded)) }
  }).filter(({ counts }) => counts.some(count => count > 0))
  const averageLength = found.reduce((sum, { length }) => sum + length, 0) / found.length
  // 没单独查过的词没有会话数；宿主索引落后时，正文里有的词也可能报 0 个会话
  const rarity = words.map(({ sessionCount = 1 }) => Math.log(1 + allowedCount / Math.max(sessionCount, 1)))
  return found.map(({ message, pieces, length, counts }) => ({
    message, pieces, hits: words.filter((_, i) => counts[i]! > 0),
    score: counts.reduce((sum, n, i) => sum + rarity[i]! * n * 2.2 / (n + 1.2 * (0.25 + 0.75 * length / averageLength)), 0),
  }))
}

/** 保留项：不常见又有会话命中的词；一个都没有时，是有命中的词里命中会话最少的那个。 */
function keptWords(words: readonly Word[]): Word[] {
  const present = words.filter(({ sessionCount = 0 }) => sessionCount > 0)
  const uncommon = present.filter(word => !word.isCommon)
  return uncommon.length > 0 ? uncommon : present.sort((a, b) => a.sessionCount! - b.sessionCount!).slice(0, 1)
}

/** 按这个先后取段，直到再加一段就超过单条消息的上限。 */
function withinMessageCap(segments: readonly DialogueMessageSegment[]): DialogueMessageSegment[] {
  let used = 0
  const overAt = segments.findIndex(segment => (used += tokenTenths(segment.text)) > HOST_MESSAGE_EVIDENCE_MAX_TOKENS * 10)
  return overAt === -1 ? [...segments] : segments.slice(0, overAt)
}

/**
 * 挑段：给含词的段，含词多的在前，再按段号；单条消息有上限。kept 给了时只数保留项。
 * 按调用先后累计挑出的文字量，到了一次检索的上限，后面的消息给第 0 段、不丢。
 */
function createPicker(termsOf: (words: readonly Word[]) => string[]) {
  let usedTenths = 0
  return (segments: readonly DialogueSegment[], { pieces, hits }: Pick<Verified, 'pieces' | 'hits'>, kept?: readonly Word[]): DialogueMessageSegment[] => {
    if (usedTenths >= DIALOGUE_EVIDENCE_MAX_TOKENS * 10) return [{ ...segments[0]!, matched: [] }]
    const places = hits.map(word => ({ word, at: new Set(segmentsWith(pieces, word.folded)) }))
    const found = segments.map((segment, i) => ({ segment, words: places.filter(({ at }) => at.has(i)).map(({ word }) => word) })).filter(({ words }) => words.length > 0)
    const weightOf = (words: readonly Word[]) => kept === undefined ? words.length : words.filter(word => kept.includes(word)).length
    found.sort((a, b) => weightOf(b.words) - weightOf(a.words) || a.segment.segment - b.segment.segment)
    const picked = withinMessageCap(found.map(({ segment, words }) => ({ ...segment, matched: termsOf(words) })))
    for (const { text } of picked) usedTenths += tokenTenths(text)
    return picked
  }
}

/**
 * 用宿主的全文搜索得出候选：取命中、读回整条正文、在正文上核对和打分，再挑段。主批、补位、放宽的含义和自建索引的一样，
 * 档位只有全中和缺词：宿主按子串比对，不分是不是完整的词。查询的输入要带 currentSessionId 和 deadline。
 */
export function createHostCandidates(deps: { search: SessionSearch; tokenizer(): Promise<DialogueTokenizer> }): DialogueCandidateProvider {
  return {
    prepare: async () => {
      const tokenizer = await deps.tokenizer()
      return async ({ query: asked, sessionIds, contextFilter: { excludeMessages }, includeTools, evidence, currentSessionId, deadline }) => {
        if (currentSessionId === undefined || deadline === undefined) throw new Error('用宿主搜索取候选要给当前会话和截止时间')
        const query = [...asked].slice(0, DIALOGUE_QUERY_MAX_CHARS).join('')
        const found = await readHostMessages({ query, sessionIds, current: { sessionId: currentSessionId, inContextSeqs: excludeMessages?.seqs }, includeTools, deadline }, { search: deps.search, tokenizer, evidence })
        if (found.kind === 'unavailable') return found
        const words = found.words.map(word => ({ ...word, folded: foldForMatch(word.literal) }))
        const wordsIn = (folded: string) => words.filter(word => folded.includes(word.folded))
        const allTerms = queryTermsOf(query, tokenizer)
        // 几个检索项可以是同一个词
        const termsOf = (some: readonly Word[]) => found.terms.filter(({ literal }) => some.some(word => word.literal === literal)).map(({ term }) => term)
        const kept = keptWords(words)
        const keptHits = ({ hits }: Verified) => hits.filter(hit => kept.includes(hit)).length
        const allowedCount = excludeMessages === undefined ? sessionIds.filter(id => id !== currentSessionId).length : sessionIds.length
        // 排序稳定：同分的保持宿主返回的先后，覆盖的保留项一样多的保持分数的先后
        const ranked = verify(found.messages, words, allowedCount).sort((a, b) => b.score - a.score)
        const whole = ranked.filter(({ hits }) => hits.length === words.length)
        // 只中了常见词的不要；定不出保留项（各词都没单独查过或没查成）时没有常见词可言，都留着
        const partial = ranked.filter(item => item.hits.length < words.length && (kept.length === 0 || keptHits(item) > 0)).sort((a, b) => keptHits(b) - keptHits(a)).slice(0, DIALOGUE_CANDIDATE_LIMIT)

        const pick = createPicker(termsOf)
        const toCandidate = (item: Verified, rest: Pick<DialogueMessageCandidate, 'tier' | 'matchedTermCount' | 'segments'>): DialogueMessageCandidate => {
          const { turnSeq, at, speaker } = item.message.segments[0]!
          return { ...identityOf(item.message), turnSeq, at, speaker, matched: termsOf(item.hits), score: item.score, segmentCount: item.message.segmentCount, ...rest }
        }
        const wholeMessages = whole.slice(0, DIALOGUE_CANDIDATE_LIMIT).map(item => toCandidate(item, { tier: 'all', matchedTermCount: allTerms.terms.length, segments: pick(item.message.segments, item) }))
        // 主批已经取满时补位的排在它们后面、进不了输出
        const partialMessages = (whole.length < DIALOGUE_CANDIDATE_LIMIT ? partial : []).map(item => toCandidate(item, { tier: 'partial', matchedTermCount: keptHits(item), segments: pick(item.message.segments, item, kept) }))
        const isRelaxed = words.length > 1 && whole.length === 0
        const missedHit = (segments: readonly DialogueSegment[]) => {
          const pieces = segments.map(segment => foldForMatch(segment.text))
          const hits = wordsIn(pieces.join(''))
          // 文字量每条单独算：和上面共用的话，候选多时额度已经用完，给不出含词的段
          return hits.length < MISSED_HIT_MIN_WORDS ? undefined : { matched: termsOf(hits), segments: createPicker(termsOf)(segments, { pieces, hits }) }
        }
        const relaxation: DialogueRelaxation = {
          isRelaxed, terms: isRelaxed ? termsOf(kept) : [], commonTerms: isRelaxed ? termsOf(words.filter(word => word.isCommon && !kept.includes(word))) : [],
          counts: undefined, isLimited: isRelaxed && partialMessages.length === DIALOGUE_CANDIDATE_LIMIT, partialMessages: isRelaxed ? partialMessages.length : 0,
          ...whole.length === 0 && { unmatchedTerms: termsOf(words.filter(({ sessionCount }) => sessionCount === 0)) },
        }
        const messages = [...wholeMessages, ...partialMessages]
        return {
          ...allTerms, messages, fillCount: isRelaxed ? 0 : partialMessages.length, relaxation, query, isTokenizerDegraded: tokenizer.degraded,
          matchedTerms: text => termsOf(wordsIn(foldForMatch(text))),
          ...isRelaxed && { missedHit },
          isRereadEmpty: found.lostCount > 0 && messages.length === 0,
          excludedInContext: found.inContext.count, isExcludedAtLeast: found.inContext.hasMore,
          incomplete: found.incomplete, isToolOutputUnindexed: found.isToolOutputUnindexed,
        }
      }
    },
  }
}
