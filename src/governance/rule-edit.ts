import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { RuleEditBlockReason, RuleEditWriteFailure } from '../contract-codes.ts'
import { SECRET_MASK, secretHits } from '../secrets.ts'
import { GLOBAL_SCOPE_KEY } from '../scope.ts'
import { renameFile } from '../storage/rename-file.ts'
import { ruleId as ruleIdOf, splitRuleBlocks, type RuleBlock } from './instruction-rules.ts'
import { INSTRUCTION_SOURCE_MAX_BYTES, instructionText, sourceOf, type ReadInstructions } from './instructions.ts'

/**
 * 在指令文件里改一句：定位（locateRuleLine）、改后的一句合不合格（composeRuleEdit）、撤销时找回改过的那一句（locateUndoLine），
 * 以及唯一替换指令文件内容的写入（replaceRuleLine）。生成建议、确认、应用、撤销都走这几个函数，判定只有这一份。
 * 准入是保守的：证明不了「改对地方、改后结构不变、改完能原样撤回」的一律不能改。
 */

/** 插件托管区块的边界标记（AGENTS.md 里由插件追加的那一段）：区块里的行不归用户手写，不改。 */
const MANAGED_START = '<!-- dsh-memory:start -->'
const MANAGED_END = '<!-- dsh-memory:end -->'

/** 改后的正文按 UTF-8 计的上限：一句规则用不了这么长，挡住模型把一段文字塞进一行。 */
export const REPLACEMENT_MAX_BYTES = 2000

/** 不能改的原因（取值和含义见 contract-codes.ts RULE_EDIT_BLOCK_REASONS）。 */
export type NotEditableReason = RuleEditBlockReason

export interface NotEditable { ok: false; reason: NotEditableReason }

/** 同一次打开文件得到的字节和文件属性；只在服务端内部用，写之前逐项核对。 */
export interface ReadEvidence {
  bytes: Buffer
  discoveredPath: string
  realPath: string
  dev: number
  ino: number
  uid: number
  gid: number
  mode: number
  nlink: number
}

/** 切好的一行：文字和它原来的行尾（最后一行没有换行时为空串）。 */
export interface FileLine { text: string; eol: string }

/** 一次定位的结果（编辑证据去掉改后的一行）。 */
export interface RuleLine {
  layer: string
  file: string
  discoveredPath: string
  realPath: string
  ruleId: string
  headings: string[]
  lineIndex: number
  beforeLine: string
  prefix: string
  body: string
  tail: string
  eol: string
  read: ReadEvidence
  hasBom: boolean
  lines: readonly FileLine[]
}

/** 带改后一行的编辑证据。 */
export interface RuleEdit extends RuleLine { afterLine: string }

/** 要定位的那一句：层、显示路径、规则号、条目记下的发现路径。 */
export interface RuleLineTarget { layer: string; file: string; ruleId: string; path?: string | undefined }

const fail = (reason: NotEditableReason): NotEditable => ({ ok: false, reason })

/** 列表符号：和规则归一认的一样（符号后要有空白）。 */
const LIST_MARKER = /^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/
/** 前缀：开头的空白、可选的列表符号、其后的空白。只作用于原始文字。 */
const PREFIX = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)?/
const TAIL = /\s*$/

/**
 * 一行文字里没有任何控制字符（含水平制表符、换行）、格式字符（零宽字符、双向控制符、软连字符、词连接符、行内的 BOM）、孤立代理项。
 * 应用和撤销都用它；文件开头的 BOM 在解析时单独记下，不在行里。
 */
export function isPlainLine(text: string): boolean {
  return !/\p{Cc}|\p{Cf}|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)
}

/** 现读一层的指令文件清单时用的作用域。 */
function scopeOfLayer(layer: string) {
  return layer === GLOBAL_SCOPE_KEY ? { kind: 'global' as const } : { kind: 'workspace' as const, workspacePath: layer }
}

/**
 * 按清单找到来源、解析真实路径、从同一个文件描述符读属性和字节。不满足的返回原因；找到时给读取证据和切好的行。
 * 清单是现读的（调用方传不带缓存的读取器）。
 */
async function readSource(read: ReadInstructions, layer: string, file: string, discoveredPath: string | undefined): Promise<NotEditable | { read: ReadEvidence; hasBom: boolean; lines: FileLine[]; text: string }> {
  if (discoveredPath === undefined) return fail('source-unavailable')
  const files = await read(scopeOfLayer(layer))
  const source = sourceOf(files, layer, file)
  if (files.kind !== 'found' || source === undefined || source.path !== discoveredPath || source.read !== 'ok' || source.keeper !== undefined) return fail('source-unavailable')
  if (files.files.some(f => f.layer === layer && f.read === 'unread')) return fail('layer-incomplete')
  const evidence = await readEvidence(discoveredPath)
  if (evidence === undefined) return fail('file-unsupported')
  const parsed = parseBytes(evidence.bytes)
  return parsed === undefined ? fail('file-unsupported') : { read: evidence, ...parsed }
}

/** 解析真实路径，打开后先取属性再读内容；普通文件、只有一个硬链接、属主是当前用户且可写、不超过上限才给。读不了为 undefined。
 * Windows 没有 process.getuid，stat 的 uid 恒为 0，没有属主可比，这一项不查。 */
async function readEvidence(discoveredPath: string): Promise<ReadEvidence | undefined> {
  let real: string
  let handle: FileHandle
  try {
    real = await realpath(discoveredPath)
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    return undefined
  }
  try {
    const s = await handle.stat()
    if (!s.isFile() || s.nlink !== 1 || (process.getuid !== undefined && s.uid !== process.getuid()) || (s.mode & 0o200) === 0 || s.size > INSTRUCTION_SOURCE_MAX_BYTES) return undefined
    const bytes = await handle.readFile()
    if (bytes.length > INSTRUCTION_SOURCE_MAX_BYTES) return undefined
    return { bytes, discoveredPath, realPath: real, dev: s.dev, ino: s.ino, uid: s.uid, gid: s.gid, mode: s.mode, nlink: s.nlink }
  } catch {
    return undefined
  } finally {
    await handle.close()
  }
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf])

/** 严格 UTF-8 解码；开头的 BOM 单独记下，按 \r\n、\n、\r 切行并保留各行行尾。 */
function parseBytes(bytes: Buffer): { hasBom: boolean; lines: FileLine[]; text: string } | undefined {
  const hasBom = bytes.subarray(0, 3).equals(BOM)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(hasBom ? bytes.subarray(3) : bytes)
  } catch {
    return undefined
  }
  const lines: FileLine[] = []
  const re = /\r\n|\n|\r/g
  let from = 0
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    lines.push({ text: text.slice(from, m.index), eol: m[0] })
    from = m.index + m[0].length
  }
  lines.push({ text: text.slice(from), eol: '' })
  return { hasBom, lines, text }
}

/** 全文（不含 BOM）里第 index 行文字的字符区间。 */
function lineRange(lines: readonly FileLine[], index: number): [number, number] {
  let start = 0
  for (let i = 0; i < index; i++) start += lines[i]!.text.length + lines[i]!.eol.length
  return [start, start + lines[index]!.text.length]
}

const joinLines = (lines: readonly FileLine[]) => lines.map(l => l.text + l.eol).join('')

/** 第 index 行有没有和某处密钥命中相交（命中跨过这一行的边界也算）。 */
function touchesSecret(lines: readonly FileLine[], index: number): boolean {
  const [a, b] = lineRange(lines, index)
  return secretHits(joinLines(lines)).some(h => h.start < b && h.end > a)
}

/**
 * 切分认不准结构的位置：下一行只由 `=` 或只由 `-` 组成（前面最多三个空格，会把这一行变成标题）；落在跨行的 `<!--` 到 `-->` 之间；
 * 不带列表符号却以四个及以上空白开头（缩进代码）；上一行是空行、这一行以四个及以上空格开头（带不带列表符号都可能是缩进代码块）；
 * 以 `>` 开头（引用）；在托管区块里或这一行本身带区块标记。
 */
function isStructureUnsafe(lines: readonly FileLine[], index: number): boolean {
  const line = lines[index]!.text
  const next = lines[index + 1]?.text
  if (next !== undefined && /^ {0,3}(?:=+|-+)[ \t]*$/.test(next)) return true
  if (/^\s{4,}/.test(line) && !/^\s*(?:[-*+]|\d{1,9}[.)])\s+\S/.test(line)) return true
  if (/^ {4,}/.test(line) && index > 0 && lines[index - 1]!.text.trim() === '') return true
  if (/^\s*>/.test(line)) return true
  if (isInMultilineComment(lines, index)) return true
  return isInManagedBlock(lines, index)
}

/** 第 index 行开始或结束时处在一段跨行的 HTML 注释里。 */
function isInMultilineComment(lines: readonly FileLine[], index: number): boolean {
  let isOpen = false
  for (let i = 0; i <= index; i++) {
    const wasOpen = isOpen
    const text = lines[i]!.text
    let pos = 0
    for (;;) {
      const at = text.indexOf(isOpen ? '-->' : '<!--', pos)
      if (at === -1) break
      pos = at + (isOpen ? 3 : 4)
      isOpen = !isOpen
    }
    if (i === index) return wasOpen || isOpen
  }
  return false
}

/** 托管区块按第一处开始标记到第一处结束标记算（和追加区块的写法一样按字面量找）；只有开始没有结束时到文件末尾都算。 */
function isInManagedBlock(lines: readonly FileLine[], index: number): boolean {
  const start = lines.findIndex(l => l.text.includes(MANAGED_START))
  const end = lines.findIndex(l => l.text.includes(MANAGED_END))
  if (lines[index]!.text.includes(MANAGED_START) || lines[index]!.text.includes(MANAGED_END)) return true
  return start !== -1 && index > start && (end === -1 || end < start || index < end)
}

/** 第 index 行恰好是一个只占这一行的普通段落或列表项块，块的原文就是这一行。 */
function singleLineBlock(blocks: readonly RuleBlock[], lines: readonly FileLine[], index: number): RuleBlock | undefined {
  const block = blocks.find(b => b.start <= index && index < b.end)
  if (block === undefined || block.start !== index || block.end !== index + 1) return undefined
  if (block.kind !== 'paragraph' && block.kind !== 'list') return undefined
  return block.text === lines[index]!.text ? block : undefined
}

/**
 * 定位一句（生成建议、确认、应用共用）：现读这一层的清单，按层和显示路径找来源，它的发现路径必须等于条目记下的；
 * 真实路径是只有一个硬链接、属主是当前用户且可写的普通文件；按原始字节切行；规则号在全文恰好一块、只占一行、是普通段落或列表项，
 * 不在认不准结构的位置；整行没有控制字符；正文交给发往模型的整理函数后一字不变；整行不和密钥命中相交。
 * 给了期望整行、期望标题路径时逐字核对。
 */
export async function locateRuleLine(read: ReadInstructions, target: RuleLineTarget, expected: { line?: string; headings?: readonly string[] } = {}): Promise<RuleLine | NotEditable> {
  const source = await readSource(read, target.layer, target.file, target.path)
  if ('ok' in source) return source
  const { lines } = source
  const blocks = splitRuleBlocks(source.text)
  const matches = blocks.filter(b => b.ruleId === target.ruleId)
  if (matches.length !== 1) return fail('rule-not-unique')
  const index = matches[0]!.start
  const block = singleLineBlock(blocks, lines, index)
  if (block === undefined || isStructureUnsafe(lines, index)) return fail('structure-unsupported')
  const beforeLine = lines[index]!.text
  if (!isPlainLine(beforeLine)) return fail('text-unsupported')
  const prefix = PREFIX.exec(beforeLine)![0]
  const tail = TAIL.exec(beforeLine.slice(prefix.length))![0]
  const body = beforeLine.slice(prefix.length, beforeLine.length - tail.length)
  if (body === '' || instructionText(body) !== body || LIST_MARKER.test(body.normalize('NFKC'))) return fail('text-unsupported')
  if (touchesSecret(lines, index)) return fail('text-unsupported')
  if (expected.line !== undefined && expected.line !== beforeLine) return fail('line-changed')
  if (expected.headings !== undefined && !sameHeadings(expected.headings, block.headings)) return fail('line-changed')
  return {
    layer: target.layer, file: target.file, discoveredPath: source.read.discoveredPath, realPath: source.read.realPath, ruleId: target.ruleId,
    headings: block.headings, lineIndex: index, beforeLine, prefix, body, tail, eol: lines[index]!.eol, read: source.read, hasBom: source.hasBom, lines,
  }
}

/** 条目挂在一句规则上时，那一句此刻能改就给出它（生成建议和方案时用），否则 undefined。 */
export async function editableRuleLine(read: ReadInstructions, entry: { baselineTarget?: RuleLineTarget | undefined }): Promise<RuleLine | undefined> {
  if (entry.baselineTarget === undefined) return undefined
  const line = await locateRuleLine(read, entry.baselineTarget)
  return 'ok' in line ? undefined : line
}

const sameHeadings = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((h, i) => h === b[i])

/**
 * 把第 index 行换成 newLine 的候选全文合不合格（改和撤销共用）：全文不超过上限；重切后块数不变，这一块仍是同种、只占这一行，
 * 其余各块的种类、行范围、规则号、标题路径逐一不变；新块的规则号在全文恰好一块；新行不在认不准结构的位置；没有别的行和新行逐字相同；
 * 没有密钥命中和新行相交。
 */
function checkCandidate(lines: readonly FileLine[], hasBom: boolean, index: number, newLine: string): boolean {
  const candidate = lines.map((l, i) => (i === index ? { ...l, text: newLine } : l))
  const text = joinLines(candidate)
  if (Buffer.byteLength(text) + (hasBom ? 3 : 0) > INSTRUCTION_SOURCE_MAX_BYTES) return false
  const before = splitRuleBlocks(joinLines(lines))
  const after = splitRuleBlocks(text)
  if (before.length !== after.length) return false
  for (let i = 0; i < before.length; i++) {
    const [b, a] = [before[i]!, after[i]!]
    if (a.kind !== b.kind || a.start !== b.start || a.end !== b.end) return false
    if (b.start === index) continue
    if (a.ruleId !== b.ruleId || !sameHeadings(a.headings, b.headings)) return false
  }
  const block = singleLineBlock(after, candidate, index)
  if (block === undefined || after.filter(b => b.ruleId === block.ruleId).length !== 1) return false
  if (isStructureUnsafe(candidate, index)) return false
  if (candidate.some((l, i) => i !== index && l.text === newLine)) return false
  return !touchesSecret(candidate, index)
}

/**
 * 改后的一句（生成建议、确认、应用共用）。replacement 是模型给的正文：单行、没有控制字符、格式字符和孤立代理项、不超过上限、首尾没有空白、
 * 不含托管区块标记和遮盖占位、交给发往模型的整理函数后一字不变、不像标题、引用、围栏、注释、列表、分隔线，不含 `|`（下一行是表格分隔行时会变成表头），
 * 不是整行只有 `=`（下划线标题的下划线）；
 * 改后一行 = 前缀 + 正文 + 尾部，和原来不同；候选全文过 checkCandidate。
 */
export function composeRuleEdit(line: RuleLine, replacement: string): RuleEdit | NotEditable {
  if (!isReplacementText(replacement)) return fail('replacement-invalid')
  const afterLine = line.prefix + replacement + line.tail
  if (afterLine === line.beforeLine || !checkCandidate(line.lines, line.hasBom, line.lineIndex, afterLine)) return fail('replacement-invalid')
  return { ...line, afterLine }
}

function isReplacementText(text: string): boolean {
  if (text === '' || !isPlainLine(text) || Buffer.byteLength(text) > REPLACEMENT_MAX_BYTES || text.trim() !== text) return false
  if (text.includes(MANAGED_START) || text.includes(MANAGED_END) || text.includes(SECRET_MASK) || instructionText(text) !== text) return false
  const n = text.normalize('NFKC')
  if (LIST_MARKER.test(n) || /^(?:#|>|`{3,}|~{3,}|<!--)/.test(n) || n.includes('|') || /^=+$/.test(n)) return false
  return !/^([-*_])(\s*\1){2,}\s*$/.test(n)
}

/** 撤销用的回执：改的是哪个来源的哪一句，改前改后的整行，改时那一句的标题路径。 */
export interface RuleEditReceipt { layer: string; file: string; discoveredPath: string; realPath: string; beforeLine: string; afterLine: string; headings?: readonly string[] | undefined }

/** 撤销时找回的那一行：读取证据、行位置和切好的行。 */
export interface UndoLine { read: ReadEvidence; hasBom: boolean; lines: readonly FileLine[]; lineIndex: number }

/**
 * 撤销资格（只用在撤销，不要求旧规则还在）：回执的层、显示名、发现路径逐项等于条目目标的；回执的来源仍在现读的清单里、真实路径等于回执的，文件过定位时同样的文件检查；
 * 文件里恰好一行逐字等于改后的一行，它是只占一行的普通段落或列表项、不在认不准结构的位置，标题路径和回执记下的逐项相同；回执里改前的一行没有控制字符和区块标记，
 * 取它的正文算出的规则号等于条目原目标的；换回后的候选全文过 checkCandidate。
 */
export async function locateUndoLine(read: ReadInstructions, receipt: RuleEditReceipt, target: RuleLineTarget): Promise<UndoLine | NotEditable> {
  if (receipt.layer !== target.layer || receipt.file !== target.file || receipt.discoveredPath !== target.path) return fail('source-unavailable')
  const source = await readSource(read, receipt.layer, receipt.file, receipt.discoveredPath)
  if ('ok' in source) return source
  if (source.read.realPath !== receipt.realPath) return fail('source-unavailable')
  const { lines } = source
  const at = lines.flatMap((l, i) => (l.text === receipt.afterLine ? [i] : []))
  if (at.length !== 1) return fail('line-changed')
  const index = at[0]!
  const block = singleLineBlock(splitRuleBlocks(source.text), lines, index)
  if (block === undefined || isStructureUnsafe(lines, index)) return fail('structure-unsupported')
  if (receipt.headings === undefined || !sameHeadings(receipt.headings, block.headings)) return fail('line-changed')
  const before = receipt.beforeLine
  if (!isPlainLine(before) || before.includes(MANAGED_START) || before.includes(MANAGED_END) || ruleIdOf(before) !== target.ruleId) return fail('line-changed')
  if (!checkCandidate(lines, source.hasBom, index, before)) return fail('replacement-invalid')
  return { read: source.read, hasBom: source.hasBom, lines, lineIndex: index }
}

/** 写入的结果：已替换，或没写成的原因（见 contract-codes.ts RULE_EDIT_WRITE_FAILURES）。 */
export type ReplaceOutcome = { ok: true } | { ok: false; reason: RuleEditWriteFailure }

/**
 * 唯一替换指令文件内容的函数（应用、补偿、撤销共用）。写之前重新解析发现路径、从一个文件描述符重读，真实路径、设备号和 inode、
 * 普通文件、属主、组、权限位、硬链接数、全文字节有一项和读取证据不同就不写。新内容 = BOM 原样 + 各行原样，只换第 lineIndex 行的文字。
 * 同目录独占创建权限 0600 的临时文件，写完先把组改成原文件的（改不了就不写），再把权限设成原文件的权限位，再改名覆盖真实路径（软链接本身不动）。
 * 任何一步失败都删掉临时文件。
 */
export async function replaceRuleLine(read: ReadEvidence, lines: readonly FileLine[], hasBom: boolean, lineIndex: number, newLine: string): Promise<ReplaceOutcome> {
  const now = await readEvidence(read.discoveredPath)
  if (
    now === undefined || now.realPath !== read.realPath || now.dev !== read.dev || now.ino !== read.ino || now.uid !== read.uid || now.gid !== read.gid
    || now.mode !== read.mode || now.nlink !== read.nlink || !now.bytes.equals(read.bytes)
  ) {
    return { ok: false, reason: 'changed' }
  }
  const content = Buffer.concat([hasBom ? BOM : Buffer.alloc(0), Buffer.from(joinLines(lines.map((l, i) => (i === lineIndex ? { ...l, text: newLine } : l))))])
  const temp = join(dirname(read.realPath), `.${basename(read.realPath)}.${randomUUID()}.tmp`)
  let handle: FileHandle | undefined
  try {
    handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    await handle.writeFile(content)
    // 先在 0600 下改组，再放开权限位：反过来时中间有一刻临时文件对目录所属的组可读
    if ((await handle.stat()).gid !== read.gid) {
      try {
        await handle.chown(read.uid, read.gid)
      } catch {
        await handle.close()
        handle = undefined
        await unlink(temp)
        return { ok: false, reason: 'group' }
      }
    }
    await handle.chmod(read.mode & 0o7777)
    await handle.close()
    handle = undefined
    await renameFile(temp, read.realPath)
    return { ok: true }
  } catch {
    await handle?.close().catch(() => undefined)
    await unlink(temp).catch(() => undefined)
    return { ok: false, reason: 'io' }
  }
}
