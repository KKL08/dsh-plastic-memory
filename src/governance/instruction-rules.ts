import { createHash } from 'node:crypto'

/** 一条规则保留原文和标题路径，身份只由归一后的原文决定。 */
export interface InstructionRule { ruleId: string; text: string; headings: string[] }

const listItem = /^\s*([-*+]|\d{1,9}[.)])\s+\S/

/** 归一只消除格式差异，保留规则文字的含义。 */
function normalizeRule(text: string): string {
  return text.normalize('NFKC').replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/, '').replace(/\s+/g, ' ').trim()
    .replace(/\p{Script=Latin}/gu, c => c.toLowerCase())
}

/** 取原文归一结果的十二位摘要；无关条目或遮盖方式不会改变规则身份。 */
export function ruleId(text: string): string {
  return createHash('sha1').update(normalizeRule(text)).digest('hex').slice(0, 12)
}

/** 规则一侧参与路由比对的文字：规则原文、换行、标题路径（空格连接）。实义词和锚点子串都按它算。 */
export function ruleMatchText(rule: InstructionRule): string {
  return `${rule.text}\n${rule.headings.join(' ')}`
}

/** 按块切分 Markdown；围栏和表格保持完整，同一文件里相同身份只留首次出现。 */
export function splitRules(text: string): InstructionRule[] {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const out: InstructionRule[] = []
  const seen = new Set<string>()
  const headings: string[] = []
  let block: string[] = []
  let kind: 'paragraph' | 'list' | 'table' | undefined
  const flush = () => {
    const text = block.join('\n')
    if (normalizeRule(text)) {
      const id = ruleId(text)
      if (!seen.has(id)) { seen.add(id); out.push({ ruleId: id, text, headings: headings.filter(Boolean) }) }
    }
    block = []
    kind = undefined
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      flush()
      block.push(line)
      const close = new RegExp(`^\\s*${fence[1]![0]}{${fence[1]!.length},}\\s*$`)
      while (++i < lines.length) { block.push(lines[i]!); if (close.test(lines[i]!)) break }
      flush()
      continue
    }
    const heading = /^\s{0,3}(#{1,6})(?:\s+(.*)|$)/.exec(line)
    if (heading || !line.trim() || /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line) || /^\s*<!--.*-->\s*$/.test(line)) {
      flush()
      if (heading) { headings.length = heading[1]!.length; headings[heading[1]!.length - 1] = (heading[2] ?? '').trim() }
      continue
    }
    if (line.trimStart().startsWith('|')) {
      if (kind !== 'table') flush()
      kind = 'table'
    } else if (listItem.test(line)) {
      flush()
      kind = 'list'
    } else {
      if (kind === 'table') flush()
      kind ??= 'paragraph'
    }
    block.push(line)
  }
  flush()
  return out
}
