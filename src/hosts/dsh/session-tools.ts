import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { HOST_SESSION_TOOL_NAMES } from '../../contract-codes.ts'
import type { ToolResultLimit } from '../../capabilities/tool-result-limit.ts'
import type { DialogueEvidence } from '../../search/dialogue-evidence.ts'
import type { DialogueSegment } from '../../search/dialogue-rank.ts'
import type { FullTextLedger } from '../../search/full-text-ledger.ts'
import { segmentKey, type MessageIdentity } from '../../search/message-identity.ts'
import { messageText, type RawEvent } from '../../session-log.ts'
import type { MemoryLogger } from '../../storage/table.ts'
import { canRecordSegments, readPrunerThreshold } from '../../tools/search-budget.ts'

interface SessionToolDeps { ledger: FullTextLedger; evidence: DialogueEvidence; host: ToolResultLimit }

/** 结果里给出的一条消息和给出来的文字；文字可能只是正文的一部分，也可能带着正文以外的内容。 */
type GivenText = MessageIdentity & { text: string }

/**
 * session_event_read：目标事件整条放在 JSON 代码块里，前后邻居列在后面，一行「- seq N | 类型 | 时间」接正文，正文每行缩进两格。
 * 没有正文的邻居只有前一行。JSON 里的换行都转义了，所以单独成行的反引号一定是代码块的结尾。
 */
function eventReadTexts(output: string, sessionId: string): GivenText[] {
  const [head, json] = /\n```json\n([^]*?)\n```/.exec(output)!
  const target = JSON.parse(json!) as RawEvent & { seq: number }
  const neighbors = output.slice(output.indexOf(head) + head.length).matchAll(/(?<=\n)- seq (\d+) \| [^\n]*((?:\n  [^\n]*)+)/g)
  return [
    { sessionId, seq: target.seq, text: messageText(target)?.text ?? '' },
    ...[...neighbors].map(([, seq, text]) => ({ sessionId, seq: Number(seq), text: text! })),
  ]
}

/** 命中行：0.4.0 起是「seq N | 字段 | 时间」，0.3.x 是「seq N | 事件类型 | 可见性 | 时间」；节选折过空白，只占一行。命中标题的没有序号，不匹配。 */
const HIT = String.raw`seq (\d+) \| ([^|\n]+) \| [^\n]*\n   Snippet: ([^\n]*)`
const EVENT_HIT = new RegExp(String.raw`(?<=\n)\d+\. ${HIT}`, 'g')
const SESSION_HIT = new RegExp(String.raw`(?<=\n)\d+\. Session ([^\n]+?) — [^\n]*(?:\n   (?!Match: |Best match: )[^\n]*)*\n   (?:Match|Best match): ${HIT}`, 'g')

/** 推理是单独的字段，序号却和同一条消息的正文相同：它的节选不是正文。 */
const hitText = (sessionId: string, seq: string, field: string, snippet: string): GivenText[] =>
  field === 'thinking' ? [] : [{ sessionId, seq: Number(seq), text: snippet }]

/** 会给出消息正文的工具，各自从结果里取出给了哪些消息的什么文字；target 是参数指的会话，session_search 搜全部会话，用不上它。 */
const TEXTS_OF: ReadonlyMap<string, (output: string, target: string) => GivenText[]> = new Map([
  ['session_event_read', eventReadTexts],
  ['session_event_search', (output: string, target: string) => [...output.matchAll(EVENT_HIT)].flatMap(([, seq, field, snippet]) => hitText(target, seq!, field!, snippet!))],
  ['session_search', (output: string) => [...output.matchAll(SESSION_HIT)].flatMap(([, id, seq, field, snippet]) => hitText(id!, seq!, field!, snippet!))],
])

/** 比正文用的规整：宿主给节选时把连续空白折成一个空格，拼多个文本块时又插进换行，所以空白全部去掉再比；它建索引前还做了 NFC。 */
const squashed = (text: string) => text.normalize('NFC').replace(/[\s\0]+/gu, '')

/** 给出来的文字是不是包含整条正文。正文后面可能还跟着这条消息里的工具调用、工具报错的错误码；排在正文前面的认不出，当作没给过。 */
const isWhole = (given: string, segments: readonly DialogueSegment[]) =>
  segments.length > 0 && squashed(given).startsWith(squashed(segments.map(segment => segment.text).join('')))

/**
 * 给模型的内容就是工具返回的原文时交回它；失败的、被截短、转存或改写过的没有。
 * 宿主截短和转存只换 content，value 留着原文；失败的结果没有 value。两边逐字比就都认得出，不用认宿主的提示语。
 */
function fullOutputOf({ value, content }: Readonly<ToolExecutionResult>): string | undefined {
  const [block] = content
  return content.length === 1 && block!.type === 'text' && block!.text === value ? block!.text : undefined
}

/**
 * 旁听宿主官方会话工具的结果：它给过模型的整条原话记进账本，memory_search 再遇到只给引用。
 * 在程序里调用的不记：结果先给了程序，模型不一定看得到。记录库里没有的消息、长过宿主裁剪阈值的结果也不记。
 */
export function recordSessionToolDialogue(
  exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>, { ledger, evidence, host }: SessionToolDeps,
): void {
  const textsOf = TEXTS_OF.get(exec.name)
  if (textsOf === undefined || exec.parent !== undefined) return
  const output = fullOutputOf(result)
  if (output === undefined) return
  // 长度按码点数，和 memory_search 登记时的口径一样；登不登记也用同一个判断
  const outputChars = [...output].length
  if (!canRecordSegments(readPrunerThreshold(() => host.toolResultPrunerOf(exec)), outputChars)) return
  const read = evidence.open()
  if (read.status === 'none') return
  // 官方会话工具没有所属会话时会失败，成功的一定有
  const { session } = exec.agent!
  const given = textsOf(output, (exec.arguments as { session_id?: string }).session_id ?? session.header.id)
  const whole = given.flatMap(({ text, ...message }) => {
    const { segments } = read.allSegments(message)
    return isWhole(text, segments) ? segments : []
  })
  ledger.recordSegments(session, whole.map(segment => ({ key: segmentKey(segment), text: segment.text })), outputChars)
}

/** 宿主工具注册表里用到的查法，0.4.0 起才有；带作用域时连那个作用域继承到的一起查。 */
interface ToolRegistrations { getRegistration(name: string, scope?: object): unknown }

const SESSION_TOOLS: ReadonlySet<string> = new Set(HOST_SESSION_TOOL_NAMES)

/**
 * 宿主的官方会话工具现在开没开：五个里任一个查得到注册，或旁听到过它们的成功调用。
 * 注册在 agent 或它的预设作用域里的，不带作用域查不到，要给出那个 agent，或等旁听到一次调用才知道。
 * 被包含的注册表后来有了同名的定义时，查注册会抛错：这时答「判断不了」。
 */
class SessionToolsDetector {
  /** 旁听到过调用；undefined 是旁听到过、后来重查时抛了错，不知道还在不在。 */
  private isHeard: boolean | undefined = false
  /** 旁听到的调用是哪些 agent 发的，重查时用它们的作用域查。 */
  private readonly callers = new Set<object>()

  private readonly tools: ToolRegistrations
  private readonly log: Pick<MemoryLogger, 'warn'>
  constructor(tools: ToolRegistrations, log: Pick<MemoryLogger, 'warn'>) {
    this.tools = tools
    this.log = log
  }

  /**
   * 注册每次现查：被包含的注册表后来增减工具，宿主不发变化通知。
   * @param agent - 现在的会话用的 agent，带上它的作用域再查一次；没有就只查不带作用域的。
   * @returns undefined 是判断不了。
   */
  isOn(agent: object | undefined): boolean | undefined {
    if (this.isHeard) return true
    const isRegistered = this.isRegisteredIn(agent === undefined ? [undefined] : [undefined, agent])
    return isRegistered === false ? this.isHeard : isRegistered
  }

  /** 旁听一次工具结果。没有解析到定义的是模型叫了没装的工具名，和失败的调用一样不算。 */
  observe(exec: Readonly<ToolExecution> & { definition?: unknown }, result: Readonly<ToolExecutionResult>): void {
    if (!SESSION_TOOLS.has(exec.name) || exec.definition === undefined || result.isError) return
    this.isHeard = true
    if (exec.agent !== undefined) this.callers.add(exec.agent)
  }

  /** 宿主的工具注册变了时调。无关的变化也会来，所以旁听到的结论只在带不带作用域都查不到时才清。 */
  recheck(): void {
    if (this.isHeard === false) return
    this.isHeard = this.isRegisteredIn([undefined, ...this.callers])
    if (this.isHeard === false) this.callers.clear()
  }

  /** agent 销毁后不再留着它。 */
  forget(agent: object): void {
    this.callers.delete(agent)
  }

  /**
   * 这些作用域里有没有任一个查得到注册，undefined 是不带作用域；查时抛错答 undefined。
   * 错误不能往外抛：宿主在 tools/change 的监听器抛错时会撤掉引发这次通知的注册，那多半是别的插件的工具。
   * 不用 get：它只看当前选中的工具根，程序调用模式的根只答程序入口，根不在时还会抛错。
   */
  private isRegisteredIn(scopes: readonly (object | undefined)[]): boolean | undefined {
    try {
      return scopes.some(scope => HOST_SESSION_TOOL_NAMES.some(name => this.tools.getRegistration(name, scope) !== undefined))
    } catch (err) {
      this.log.warn('[plastic-memory] 这次查不出宿主的官方会话工具开没开', err)
      return undefined
    }
  }
}

/** 0.4.0 之前的宿主没有不经工具根的查法，开没开判断不了，返回 undefined。 */
export function createSessionToolsDetector(tools: object, log: Pick<MemoryLogger, 'warn'>): SessionToolsDetector | undefined {
  return 'getRegistration' in tools ? new SessionToolsDetector(tools as ToolRegistrations, log) : undefined
}
