import type { RawEvent } from '../../src/session-log.ts'

// 宿主官方会话工具（session_search、session_event_search、session_event_read）给模型的文字，照宿主的排法写。
// 0.3.x 和 0.4.0 起只有搜索结果的命中行不同，读取工具两边一样。

type HostLine = '0.3' | '0.4'
/** 一处搜索命中；seq 为 null 是命中标题（只有 0.4.0 起会有）；field 是 0.4.0 起的字段名，0.3.x 的命中行写事件类型，由 type 给。 */
export interface SnippetHit { sessionId: string; seq: number | null; snippet: string; field?: string; type?: string }

const TIME = '2026-01-02T03:04:05.000Z'
const locationOf = (host: HostLine, { seq, field = 'prompt', type = 'user/message' }: SnippetHit) =>
  seq === null ? `title | title | ${TIME}` : host === '0.4' ? `seq ${seq} | ${field} | ${TIME}` : `seq ${seq} | ${type} | current | ${TIME}`

/** session_search 的结果：每个会话一处最好的命中。 */
export function sessionSearchText(host: HostLine, hits: readonly SnippetHit[]): string {
  return [`Session search results (${hits.length}):`, ...hits.flatMap((hit, i) => [
    '', `${i + 1}. Session ${hit.sessionId} — 出游`, `   Created: ${TIME}`, '   Parent: root',
    ...host === '0.4' ? [`   Match: ${locationOf(host, hit)}`] : ['   Availability: persisted', `   Best match: ${locationOf(host, hit)}`],
    `   Snippet: ${hit.snippet}`,
  ])].join('\n')
}

/** session_event_search 的结果：一个会话里的多处命中。 */
export function eventSearchText(host: HostLine, sessionId: string, hits: readonly Omit<SnippetHit, 'sessionId'>[]): string {
  return [`Session ${sessionId} — 出游`, '', `Event search results (${hits.length}):`, ...hits.flatMap((hit, i) => [
    `${i + 1}. ${locationOf(host, { sessionId, ...hit })}`, `   Snippet: ${hit.snippet}`,
  ])].join('\n')
}

/** 邻居；text 是宿主从事件里取出的文字，没有时是空串。 */
export interface Neighbor { seq: number; type: string; text: string }
const neighborText = ({ seq, type, text }: Neighbor) =>
  `- seq ${seq} | ${type} | ${TIME}${text === '' ? ' | (no semantic text)' : `\n  ${text.replaceAll('\n', '\n  ')}`}`

/** session_event_read 的结果：目标事件整条放在 JSON 代码块里，前后邻居列在后面。 */
export function eventReadText(sessionId: string, target: RawEvent, { before = [], after = [] }: { before?: Neighbor[]; after?: Neighbor[] } = {}): string {
  return [
    `Session ${sessionId} — 出游`, `Target event seq ${target.seq}:`, '```json', JSON.stringify(target, null, 2), '```',
    ...before.length > 0 ? ['', 'Before:', ...before.map(neighborText)] : [],
    ...after.length > 0 ? ['', 'After:', ...after.map(neighborText)] : [],
  ].join('\n')
}

/** 工具成功的结果：value 是工具返回的原文，content 是给模型的内容，没被改过时就是原文。 */
export const okResult = (value: string, content = value) => ({ isError: false, value, content: [{ type: 'text', text: content }] })
