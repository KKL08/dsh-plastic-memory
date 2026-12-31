import { SKIPPED_WATERMARK } from '../storage/dialogue-records.ts'
import type { DialogueEvidenceRead } from './dialogue-evidence.ts'
import type { DialogueSegment } from './dialogue-rank.ts'
import { matchesConditions, type SearchConditions } from './search-conditions.ts'
import { queryCurrentHostHits, queryHostHits, type HostHit, type HostHitPlace, type HostHits, type HostHitVerdict, type HostHitsDeps, type HostHitsQuery } from './host-dialogue-hits.ts'

/** 和取命中的查询一样，只是搜哪些字段在这里定：用户的话和助手的回复，工具输出看开关和宿主索引没索引。 */
export interface HostMessagesQuery extends Omit<HostHitsQuery, 'fields'> {
  /** 搜不搜工具输出。 */
  includeTools: boolean
  /** 只要符合时间和说话人的消息；带 role 时不搜工具输出。 */
  conditions?: SearchConditions
}

/** 判断命中由这里按 evidence 给，不用调用方传。 */
export interface HostMessagesDeps extends Omit<HostHitsDeps, 'judge'> {
  /** 这次检索开头定下的那次读取。 */
  evidence: DialogueEvidenceRead
}

/** 读回正文的一条命中：segments 是整条消息的全部段，至少一段。 */
export interface HostMessage extends HostHit {
  segments: DialogueSegment[]
  segmentCount: number
}

/** unavailable：查询期间记录库换了代或被删了，这一路这次用不了。 */
export type HostMessages = { kind: 'unavailable' } | HostMessagesFound
/** 查到的消息；检索项、各词的会话数、没查全的原因照取命中那一步的原样。 */
export interface HostMessagesFound extends Omit<HostHits, 'hits'> {
  kind: 'ready'
  /** 可以交给模型的消息，按宿主返回的先后。 */
  messages: HostMessage[]
  /** 查询途中判过可以返回、读正文时已经不在的条数。 */
  lostCount: number
  /** 要搜工具输出，但宿主没给它建索引，这次没搜。 */
  isToolOutputUnindexed: boolean
  /** 当前会话里全部词都中、因为仍在上下文里没有返回的条数；hasMore 时实际可能更多。 */
  inContext: { count: number; hasMore: boolean }
}

// 折叠会改写的字符都在这个范围里；ASCII 和常用汉字占正文的绝大多数，不逐个字符处理
const FOLDABLE = /[^\p{ASCII}\u4E00-\u9FFF]/gu

/**
 * 核对命中前的规整，写法和宿主比对前做的一致：先合成 Unicode 写法、把连着的空白并成一个空格，再逐个字符取兼容写法、折叠大小写。
 * 先转大写再转小写，ß 和 ss、词尾的 ς 和 σ 才折叠成同一种写法。
 */
export function foldForMatch(text: string): string {
  return text.normalize('NFC').replace(/[\s\0]+/gu, ' ')
    .replace(FOLDABLE, char => char.normalize('NFKC').toLowerCase().toUpperCase().toLowerCase()).toLowerCase()
}

/**
 * 按对话记录库里的事实判断一处命中。读得到正文就是按收录规则收了的；读不到又在水位之内的，是按规则不收的：
 * 记忆工具和官方会话工具的结果、超长的工具输出、分叉继承来的、子代理会话里委派来的第一条任务。
 * 宿主给工具输出拼上了错误码和原因，只命中它们、正文里一个词都没有的也不给，免得占掉每个会话取多处的名额。
 */
function judgeHit(evidence: DialogueEvidenceRead, hit: HostHitPlace, terms: readonly string[], isWanted: (hit: HostHitPlace) => boolean): HostHitVerdict {
  if (evidence.indexedSegments(hit).segmentCount > 0) {
    if (!isWanted(hit)) return 'dropped'
    if (hit.field !== 'tool-result') return 'returnable'
    const text = evidence.allSegments(hit).segments.map(segment => foldForMatch(segment.text)).join('')
    return terms.some(term => text.includes(foldForMatch(term))) ? 'returnable' : 'dropped'
  }
  const watermark = evidence.session(hit.sessionId)?.watermark ?? -1
  return watermark !== SKIPPED_WATERMARK && hit.seq > watermark ? 'not-caught-up' : 'dropped'
}

/**
 * 用宿主搜索查一次，把可以返回的命中读回整条正文。不打分、不挑段。
 * 查询是异步的，期间记录库可能换代、会话可能被移出：查完再核一次还是不是开头那一代，不是就不读正文、这一路不可用；
 * 是的话接着现读正文，中间不让出，不用查询途中读到过的。宿主没有搜索服务、查询出错、库读不了都照常抛出。
 */
export async function readHostMessages({ includeTools: wantsTools, conditions, ...query }: HostMessagesQuery, { evidence, ...deps }: HostMessagesDeps): Promise<HostMessages> {
  // 命中是宿主按放行清单过滤的，读正文之前自己再核一次；读不出上下文里有哪些消息时，当前会话整段不参与
  const allowed = new Set(query.sessionIds)
  if (query.current.inContextSeqs === undefined) allowed.delete(query.current.sessionId)
  const includeTools = wantsTools && conditions?.role === undefined
  const hasToolIndex = deps.search.status().indexedFields.includes('tool-result')
  const hitsQuery: HostHitsQuery = { ...query, fields: conditions?.role === 'user' ? ['prompt'] : conditions?.role === 'assistant' ? ['response'] : ['prompt', 'response', ...includeTools && hasToolIndex ? ['tool-result' as const] : []] }
  const isWanted = (hit: HostHitPlace) => conditions === undefined || evidence.indexedSegments(hit).segments.slice(0, 1).some(segment => matchesConditions(conditions, segment))
  // 库在查询途中被删掉后再读会重新建出一个空库，所以先看还是不是开头那一代
  const hitsDeps: HostHitsDeps = { ...deps, ...conditions && { isCounted: hit => evidence.isCurrent() && isWanted(hit) },
    judge: (hit, terms) => allowed.has(hit.sessionId) && evidence.isCurrent() ? judgeHit(evidence, hit, terms, isWanted) : 'dropped' }
  const found = await queryHostHits(hitsQuery, hitsDeps)
  const { inContext, hits, incomplete } = found.words.length > 0 && allowed.has(query.current.sessionId)
    ? await queryCurrentHostHits(hitsQuery, found, hitsDeps) : { inContext: { count: 0, hasMore: false }, hits: found.hits, incomplete: [] }
  if (!evidence.isCurrent()) return { kind: 'unavailable' }
  const messages = hits.map(hit => ({ ...hit, ...evidence.allSegments(hit) })).filter(message => message.segmentCount > 0)
  return {
    terms: found.terms, words: found.words, kind: 'ready', messages, incomplete: [...new Set([...found.incomplete, ...incomplete, ...conditions ? ['conditioned' as const] : []])],
    lostCount: hits.length - messages.length, isToolOutputUnindexed: includeTools && !hasToolIndex, inContext,
  }
}
