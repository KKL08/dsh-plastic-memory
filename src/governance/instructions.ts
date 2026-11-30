import { createReadStream } from 'node:fs'
import { dirname } from 'node:path'
import { homedir } from 'node:os'
import type { loadBaselineInstructions, discoverBaselineInstructionFiles } from '@deepseek-ai/dsh-agent-instructions'
import { injectionText } from '../index-line.ts'
import { maskSecrets } from '../secrets.ts'
import { splitRules, type InstructionRule } from './instruction-rules.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { scopeKey, type Scope } from '../scope.ts'

/**
 * 指令文件（AGENTS.md / CLAUDE.md）按作用域现读：一个项目的指令文件 = 在它的 workspacePath 开新会话时模型读到的那段，
 * 用宿主自己的发现和渲染规则（宿主指令文件包的 loadBaselineInstructions），和会话无关。项目取全局层加项目层；
 * 全局只取全局层（项目候选文件名、项目根标记都给空）。子目录里的指令文件、会话中途追加的都不算。只读，不写任何东西。
 */

/** 每条指令文件链的上限（字节）：宿主各 preset 的默认值。运行时没有公开接口读 preset 的配置，固定用它。 */
export const INSTRUCTION_MAX_BYTES = 65_536

/** 宿主指令文件的发现与渲染接口。 */
export interface InstructionsModule {
  loadBaselineInstructions: typeof loadBaselineInstructions
  discoverBaselineInstructionFiles: typeof discoverBaselineInstructionFiles
}

/**
 * 一个作用域的指令文件：found 同时保存现读来源和宿主渲染文本；isTruncated 只表示宿主截断，prompt 在读取时准备一次。
 * none 是发现结果为空；unavailable 是作用域取不到（宿主包加载不了、发现或渲染抛错），带原因。
 */
export type InstructionFiles =
  | { kind: 'found'; texts: readonly string[]; isTruncated: boolean; files: InstructionSource[]; prompt: InstructionPrompt; rendered: { omitted: string[]; truncated: string[] } }
  | { kind: 'none' }
  | { kind: 'unavailable'; reason: string }

/** 按作用域取指令文件：项目是全局层加这个项目，全局只有全局层。 */
export interface ReadInstructions {
  (scope: Scope): Promise<InstructionFiles>
  /** 只重读宿主渲染文本，用于锁内指纹复核；不发现、切分或遮盖规则。 */
  readRendered(scope: Scope): Promise<readonly string[] | null>
}

/**
 * 读取器。load 加载宿主指令文件包（装配入口动态 import，解析到宿主自己那份）；加载失败或读取抛错都算取不到，不往外抛。
 * 全局层的位置由宿主按进程环境变量（DSH_HOME、DSH_AGENTS_HOME）定。
 */
export function createInstructionReader(load: () => Promise<InstructionsModule>): ReadInstructions {
  const read = async (scope: Scope): Promise<InstructionFiles> => {
    try {
      const host = await load()
      const globalOptions = instructionOptions({ kind: 'global' })
      const global = await host.discoverBaselineInstructionFiles(globalOptions)
      const options = instructionOptions(scope)
      const discovered = scope.kind === 'workspace' ? await host.discoverBaselineInstructionFiles(options) : global
      const globalPaths = new Set(global.map(f => f.absolutePath))
      const groups = new Map<string, Map<string, string>>()
      const files: InstructionSource[] = []
      for (const f of discovered) {
        const layer = globalPaths.has(f.absolutePath) ? 'global' : scopeKey(scope)
        const source: InstructionSource = { layer, file: f.displayPath, path: f.absolutePath, read: 'unread', rules: [], send: 'partial' }
        try {
          const chunks: Buffer[] = []
          for await (const chunk of createReadStream(f.absolutePath, { end: INSTRUCTION_SOURCE_MAX_BYTES })) chunks.push(chunk)
          const bytes = Buffer.concat(chunks)
          if (bytes.length <= INSTRUCTION_SOURCE_MAX_BYTES) {
            source.content = normalizeInstructionText(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
            source.read = 'ok'
          }
        } catch { /* 文件发现后消失或编码损坏，都保留未读状态。 */ }
        if (source.read === 'ok') {
          source.rules = splitRules(source.content!)
          const group = layer === 'global' ? 'global' : dirname(source.path)
          let contents = groups.get(group)
          if (contents === undefined) groups.set(group, contents = new Map())
          const text = source.content!.trim()
          source.keeper = contents.get(text)
          if (source.keeper === undefined) contents.set(text, source.file)
        }
        files.push(source)
      }
      const rendered = await host.loadBaselineInstructions(options)
      if (files.length === 0) return { kind: 'none' }
      return prepareInstructionFiles({
        kind: 'found', files, texts: rendered === undefined ? [] : [rendered.text],
        isTruncated: rendered !== undefined && (rendered.omitted.length > 0 || rendered.truncated.length > 0),
        rendered: { omitted: rendered?.omitted.map(f => f.displayPath) ?? [], truncated: rendered?.truncated.map(f => f.displayPath) ?? [] },
      })
    } catch (err) {
      return { kind: 'unavailable', reason: err instanceof Error ? err.message : String(err) }
    }
  }
  return Object.assign(read, { readRendered: async (scope: Scope) => {
    try {
      const host = await load()
      const rendered = await host.loadBaselineInstructions(instructionOptions(scope))
      return rendered === undefined || rendered.text.length === 0 ? null : [rendered.text]
    } catch {
      return null
    }
  } })
}

function instructionOptions(scope: Scope) {
  return scope.kind === 'workspace' ? { cwd: scope.workspacePath, maxBytes: INSTRUCTION_MAX_BYTES }
    : { cwd: homedir(), maxBytes: INSTRUCTION_MAX_BYTES, instructionFileCandidates: [], localInstructionFileCandidates: [], projectRootMarkers: [] }
}

function normalizeInstructionText(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

/** 同一次体检内每个作用域只读一次：第一次的结果（含进行中的那次）给之后的调用共用。 */
export function cacheInstructions(read: ReadInstructions): ReadInstructions {
  const seen = new Map<string, Promise<InstructionFiles>>()
  return Object.assign((scope: Scope) => {
    const key = scopeKey(scope)
    let files = seen.get(key)
    if (files === undefined) seen.set(key, files = read(scope))
    return files
  }, { readRendered: read.readRendered })
}

/** 旧账本指纹和锁内复核使用的宿主渲染文本；没有或取不到为 null。 */
export function instructionTexts(files: InstructionFiles): readonly string[] | null {
  return files.kind === 'found' ? files.texts : null
}

/** 这条记忆的垂直冲突对照的指令文件文本：项目记忆对它所在项目的（含全局层），全局记忆只对全局层；没有或取不到为 null。 */
export async function baselineFor(read: ReadInstructions, memory: Pick<MemoryRecord, 'scope' | 'workspacePath'>): Promise<readonly string[] | null> {
  const scope: Scope = memory.scope === 'workspace' && memory.workspacePath !== undefined ? { kind: 'workspace', workspacePath: memory.workspacePath } : { kind: 'global' }
  return read.readRendered(scope)
}

/** 单文件沿用宿主的一 MiB 读取上限。 */
export const INSTRUCTION_SOURCE_MAX_BYTES = 1024 * 1024

/** 现读的指令来源；content 只用于核对宿主渲染，不能替代规则条外发。 */
export interface InstructionSource {
  layer: string
  file: string
  path: string
  read: 'ok' | 'unread'
  content?: string
  keeper?: string
  rules: InstructionRule[]
  send: 'full' | 'partial'
}

/** 一次调用里的规则标识与原始来源，解析输出时只认这份映射。 */
export interface InstructionTarget { id: string; source: InstructionSource; rule: InstructionRule }

/** 已按字节预算挑选并遮盖的规则条段。 */
export interface InstructionPrompt { text: string; targets: InstructionTarget[] }

/** 用户写的规则与标题先遮盖疑似凭据，再折成一行。 */
export function instructionText(text: string): string {
  return injectionText(maskSecrets(text, { severity: 'suspected' }))
}

/** 只读取本次读取器已准备好的规则段，不重新格式化或改变发送状态。 */
export function instructionPrompt(input: InstructionFiles): InstructionPrompt | null {
  return input.kind === 'found' ? input.prompt : null
}

/** 读取完成后一次性计算规则段和发送状态；调用方之后只读这份结果。 */
export function prepareInstructionFiles(input: Omit<Extract<InstructionFiles, { kind: 'found' }>, 'prompt'>): Extract<InstructionFiles, { kind: 'found' }> {
  return { ...input, prompt: buildInstructionPrompt(input.files) }
}

/** 两条链各自从具体到宽泛挑文件，输出仍按发现顺序；预算包含分组、标题和标识。 */
function buildInstructionPrompt(files: InstructionSource[]): InstructionPrompt {
  let nextId = 0
  const candidates = files.map(source => ({ source, rules: source.rules.map(rule => ({ id: `R${++nextId}`, source, rule })) }))
  // 标识在选择前分配，预算不会因选择结果改变位数。
  const selected = new Map<InstructionSource, InstructionTarget[]>()
  const header = (source: InstructionSource) => `层：${instructionText(source.layer)}\n文件：${instructionText(source.file)}\n`
  const line = (t: InstructionTarget) => `${t.rule.headings.length ? `标题：${instructionText(t.rule.headings.join(' / '))}\n` : ''}- rule=${t.id} ${instructionText(t.rule.text)}\n`
  for (const isGlobal of [true, false]) {
    let remaining = INSTRUCTION_MAX_BYTES
    let isStopped = false
    for (const { source, rules } of candidates.toReversed()) {
      if ((source.layer === 'global') !== isGlobal) continue
      source.send = 'partial'
      if (source.read === 'unread' || source.keeper !== undefined) continue
      if (rules.length === 0) { source.send = 'full'; continue }
      if (isStopped) continue
      const picked: InstructionTarget[] = []
      const overhead = Buffer.byteLength(header(source))
      let used = overhead
      for (const rule of rules) {
        const bytes = Buffer.byteLength(line(rule))
        if (used + bytes > remaining) { isStopped = true; break }
        picked.push(rule)
        used += bytes
      }
      if (picked.length > 0) { selected.set(source, picked); remaining -= used }
      if (picked.length === rules.length) source.send = 'full'
    }
  }
  for (const source of files) {
    if (source.keeper !== undefined) source.send = files.find(f => f.layer === source.layer && f.file === source.keeper)!.send
  }
  const sent = candidates.flatMap(({ source }) => selected.get(source) ?? [])
  return { text: candidates.map(({ source }) => selected.has(source) ? header(source) + selected.get(source)!.map(line).join('') : '').join(''), targets: sent }
}

/** 宿主完整保留目标文件；重复候选以保留的那份为准。 */
export function isHostRendered(files: Extract<InstructionFiles, { kind: 'found' }>, source: InstructionSource): boolean {
  const file = source.keeper ?? source.file
  return !files.rendered.omitted.includes(file) && !files.rendered.truncated.includes(file)
}

/** 现读原文与宿主渲染一致才允许沿用整份基线挂账。 */
export function isCurrentRendered(files: Extract<InstructionFiles, { kind: 'found' }>, source: InstructionSource): boolean {
  const header = `Instructions from: ${source.keeper ?? source.file}\n\n`
  const text = (header + source.content!).replaceAll('</system-reminder>', '<\\/system-reminder>')
  return files.texts.some(rendered => normalizeInstructionText(rendered).replaceAll(`${header}\uFEFF`, header).includes(text))
}
