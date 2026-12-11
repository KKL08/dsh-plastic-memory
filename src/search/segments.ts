import { estimateTokens, tokenTenths } from '../snapshot.ts'

/** 一段的 token 上限：段是正文读取、计费和挑段的单位。 */
export const SEGMENT_MAX_TOKENS = 300
/** 切分规则版本：上限、切法、token 估算三样合起来的版本号。切分结果会变的改动都要加一。 */
export const SEGMENT_RULE_VERSION = 1

/**
 * 一条消息进全文索引的文字上限（token），约 1 万汉字或 2 万英文字符：单行索引的大小有界，挑段的分词量也有界。
 * 改它会改变已有行的索引内容，要同时把分词器版本号加一，让库开新的一代重建。
 */
export const MESSAGE_INDEX_MAX_TOKENS = 6000

/**
 * 一条消息从第 0 段起进全文索引的段数：累计估算不超过 MESSAGE_INDEX_MAX_TOKENS 的那些段，第 0 段一定进。
 * 写入时算索引列、补算整词列、检索时补读都按它判，三处不能各算各的。
 */
export function indexedSegmentCount(texts: readonly string[]): number {
  let used = 0
  let count = 0
  for (const text of texts) {
    used += tokenTenths(text)
    if (count > 0 && used > MESSAGE_INDEX_MAX_TOKENS * 10) break
    count += 1
  }
  return count
}

/**
 * 读一条消息开头多少段就判得出进索引的段，和判定本身：给存储层按消息读索引范围用。
 * 切段的贪心合并保证相邻两段之和超过 SEGMENT_MAX_TOKENS，开头这么多段之和必超过上限，再往后读不会改变结果。
 */
export const MESSAGE_INDEX_RULE = {
  readSegments: 2 * MESSAGE_INDEX_MAX_TOKENS / SEGMENT_MAX_TOKENS,
  count: indexedSegmentCount,
} as const

interface Block {
  text: string
  byLine: boolean
}

// 换行留在前一行，CRLF 作为一个分隔符；也保留文末没有换行的最后一行。
function lines(text: string): string[] {
  return text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []
}

/** 开栏：行首三个以上反引号且这一行后面没有反引号（行首的 ```foo``` 是行内代码，不是围栏），或三个以上波浪号。交回开栏的标记。 */
function fenceOpening(line: string): string | undefined {
  return line.match(/^(`{3,})[^`]*$|^(~{3,})/)?.slice(1).find(x => x !== undefined)
}

/** 收栏：和开栏同一种字符、不短于开栏的一行。 */
function closesFence(line: string, fence: string): boolean {
  const closing = line.match(/^(`{3,}|~{3,})[\t ]*(?:\r\n|\r|\n)?$/)?.[1]
  return closing !== undefined && closing[0] === fence[0] && closing.length >= fence.length
}

/**
 * 文字切在 position 时，切点是否落在没收尾的围栏代码块里：在就交回那个围栏的标记（如 ```、~~~），补栏照它写。
 * 和分段用同一套围栏规则；切点所在那一行切下来的部分按一整行判。
 */
export function fenceAt(text: string, position: number): string | undefined {
  let fence = ''
  for (const line of lines(text.slice(0, position))) {
    if (fence !== '') {
      if (closesFence(line, fence)) fence = ''
    } else fence = fenceOpening(line) ?? ''
  }
  return fence === '' ? undefined : fence
}

function blocks(text: string): Block[] {
  const out: Block[] = []
  let current = ''
  let kind: 'text' | 'code' | 'table' = 'text'
  let fence = ''
  let afterBlank = false
  const flush = () => {
    if (current !== '') out.push({ text: current, byLine: kind !== 'text' })
    current = ''
  }
  for (const line of lines(text)) {
    if (fence !== '') {
      current += line
      if (closesFence(line, fence)) fence = ''
      continue
    }
    if (/^\s*$/.test(line)) {
      current += line
      afterBlank = true
      continue
    }
    const opening = fenceOpening(line)
    const isTable = line.startsWith('|')
    const startsBlock = /^#{1,6} |^[\t ]*(?:[-*+]|\d+\.) /.test(line)
    if (afterBlank || opening !== undefined || startsBlock || kind === 'code' || (kind === 'table') !== isTable) flush()
    if (current === '') kind = opening !== undefined ? 'code' : isTable ? 'table' : 'text'
    current += line
    fence = opening ?? ''
    afterBlank = false
  }
  flush()
  return out
}

function sentences(text: string): string[] {
  const out: string[] = []
  let start = 0
  // 句末标点（连着的几个算一处）带上紧跟的闭合引号括号、行内空白和一个换行，归前一句；半角点后必须是空白或文末。
  // 单独的换行也是边界，一次只吞一个：下一行开头的引号、缩进留给下一句。
  const boundary = /(?:[。！？!?；;]+|\.(?=\s|$))[”’」』）】》〉〕］｝"')\]}]*[^\S\r\n]*(?:\r\n|\r|\n)?|\r\n|\r|\n/g
  for (const match of text.matchAll(boundary)) {
    const end = match.index + match[0].length
    out.push(text.slice(start, end))
    start = end
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

/** 硬切的最小单位：一个码点，CRLF 算一个，不把它劈到两段。 */
function atoms(text: string): string[] {
  return text.match(/\r\n|[\s\S]/gu) ?? []
}

/** 上限换成十分之一 token：累加值不超过它，和整段估算不超过上限是一回事。 */
const MAX_TENTHS = SEGMENT_MAX_TOKENS * 10

/** 按原文顺序贪心装段：加上下一份不超限就加，超了另起一段。用量逐份累加，不重算已装的部分。 */
function merge(parts: readonly string[]): string[] {
  const out: string[] = []
  let current = ''
  let used = 0
  for (const part of parts) {
    const cost = tokenTenths(part)
    if (current !== '' && used + cost > MAX_TENTHS) {
      out.push(current)
      current = ''
      used = 0
    }
    current += part
    used += cost
  }
  if (current !== '') out.push(current)
  return out
}

/**
 * 把一条消息无损切成有序的段，每段不超过上限；下标就是段序号，空字符串返回一段。
 * 超长的块先在块内切开，切出来的各份再和前后的块一起贪心装段：块尾剩下的零头并进相邻的段，不单独成一小段。
 */
export function splitIntoSegments(text: string): string[] {
  if (estimateTokens(text) <= SEGMENT_MAX_TOKENS) return [text]
  const parts: string[] = []
  for (const block of blocks(text)) {
    if (estimateTokens(block.text) <= SEGMENT_MAX_TOKENS) {
      parts.push(block.text)
      continue
    }
    const units = block.byLine ? lines(block.text) : sentences(block.text)
    const split = units.flatMap(unit => estimateTokens(unit) <= SEGMENT_MAX_TOKENS ? [unit] : merge(atoms(unit)))
    for (const part of merge(split)) parts.push(part)
  }
  return merge(parts)
}
