import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { homedir } from 'node:os'
import { injectionText } from '../index-line.ts'
import { maskSecrets } from '../secrets.ts'
import { ruleMatchText, splitRules, type InstructionRule } from './instruction-rules.ts'
import { meaningfulTerms } from './session-review.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { GLOBAL_SCOPE_KEY, scopeKey, type Scope } from '../scope.ts'
import type { BaselineTarget, SuggestionBasis } from './schema.ts'
import { baselineBasisOf, type BaselineBasis } from './decisions.ts'

/**
 * 指令文件（AGENTS.md / CLAUDE.md）按作用域现读：一个项目的指令文件 = 在它现在的文件夹开新会话时模型读到的那段，
 * 用宿主自己的发现和渲染规则（宿主指令文件包的 loadBaselineInstructions），和会话无关。项目取全局层加项目层；
 * 全局只取全局层（项目候选文件名、项目根标记都给空）。子目录里的指令文件、会话中途追加的都不算。只读，不写任何东西。
 */

/** 每条指令文件链的上限（字节）：宿主各 preset 的默认值。运行时没有公开接口读 preset 的配置，固定用它。 */
export const INSTRUCTION_MAX_BYTES = 65_536

/** 发现指令文件时给宿主的参数。三个可选项不给时按宿主的默认规则找。 */
export interface InstructionDiscoverOptions {
  cwd: string
  projectRootMarkers?: string[]
  instructionFileCandidates?: string[]
  localInstructionFileCandidates?: string[]
}

/** 宿主指令文件的发现与渲染接口，只写这里用到的部分；宿主的函数对不对得上，由接线处的类型检查保证。 */
export interface InstructionsModule {
  loadBaselineInstructions: (options: InstructionDiscoverOptions & { maxBytes: number }) =>
    Promise<{ text: string; omitted: { displayPath: string }[]; truncated: { displayPath: string }[] } | undefined>
  discoverBaselineInstructionFiles: (options: InstructionDiscoverOptions) => Promise<{ absolutePath: string; displayPath: string }[]>
}

/**
 * 一个作用域的指令文件：found 同时保存现读来源和宿主渲染文本；isTruncated 只表示宿主截断，prompt 在读取时准备一次。
 * none 是发现结果为空；unavailable 是作用域取不到（宿主包加载不了、发现或渲染抛错、答不出项目现在的文件夹），带原因。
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
 * folderOf 答一个项目键现在对应哪个文件夹：换过主文件夹的项目，键不再是它所在的目录。答不出时整个作用域算取不到，不算没有指令文件：
 * 「没有」会让体检按条目记下的旧路径认定文件已不在，把还成立的规则冲突清掉。缺省拿键当目录，装配时要给。
 */
export function createInstructionReader(
  load: () => Promise<InstructionsModule>, folderOf: (projectKey: string) => Promise<string | undefined> = async projectKey => projectKey,
): ReadInstructions {
  const optionsOf = async (scope: Scope) => {
    if (scope.kind === 'global') return globalOptions()
    const cwd = await folderOf(scope.workspacePath)
    return cwd === undefined ? undefined : { cwd, maxBytes: INSTRUCTION_MAX_BYTES }
  }
  const read = async (scope: Scope): Promise<InstructionFiles> => {
    try {
      const options = await optionsOf(scope)
      if (options === undefined) return { kind: 'unavailable', reason: '认不出这个项目现在在哪个文件夹' }
      const host = await load()
      const global = await host.discoverBaselineInstructionFiles(globalOptions())
      const discovered = scope.kind === 'workspace' ? await host.discoverBaselineInstructionFiles(options) : global
      const globalPaths = new Set(global.map(f => f.absolutePath))
      const groups = new Map<string, Map<string, string>>()
      const files: InstructionSource[] = []
      for (const f of discovered) {
        const layer = globalPaths.has(f.absolutePath) ? 'global' : scopeKey(scope)
        const source: InstructionSource = { layer, file: f.displayPath, path: f.absolutePath, read: 'unread', rules: [], terms: [] }
        let decoded: string | undefined
        try {
          const chunks: Buffer[] = []
          for await (const chunk of createReadStream(f.absolutePath, { end: INSTRUCTION_SOURCE_MAX_BYTES })) chunks.push(chunk)
          const bytes = Buffer.concat(chunks)
          if (bytes.length <= INSTRUCTION_SOURCE_MAX_BYTES) decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        } catch { /* 文件发现后消失或编码损坏，都保留未读状态。 */ }
        if (decoded !== undefined) {
          source.content = normalizeInstructionText(decoded)
          source.read = 'ok'
          const split = splitInstructionFile(decoded)
          source.rules = split.rules
          source.terms = split.terms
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
      const options = await optionsOf(scope)
      if (options === undefined) return null
      const host = await load()
      const rendered = await host.loadBaselineInstructions(options)
      return rendered === undefined || rendered.text.length === 0 ? null : [rendered.text]
    } catch {
      return null
    }
  } })
}

/** 只取全局层的读法。家目录每次现取。 */
const globalOptions = () => ({ cwd: homedir(), maxBytes: INSTRUCTION_MAX_BYTES, instructionFileCandidates: [], localInstructionFileCandidates: [], projectRootMarkers: [] })

function normalizeInstructionText(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

/**
 * 切分缓存最多留这么多份原文：一次体检读到的指令文件是全局层加各项目层的几份，几十个项目也装得下；
 * 上限让常驻进程的占用不随见过的项目数一直长。
 */
export const SPLIT_CACHE_MAX = 64

/** 一份指令文件切出的规则条和每条的实义词（下标一一对应）。整份深冻结，命中的调用方共用同一份。 */
export interface SplitRules {
  readonly rules: readonly InstructionRule[]
  readonly terms: readonly (readonly string[])[]
}

/**
 * 按原文缓存切分结果（进程内）：键是读取器解码出的字符串（解码时照常去掉开头一个 BOM，换行不归一）的 sha1，字符串不同就重切。
 * 最多 SPLIT_CACHE_MAX 份，满了丢最早放进去的那份（命中不改变先后）。结果深冻结：缓存里的规则和实义词被共用，改不动才不会污染下一次命中。
 */
export function createSplitCache(split: (text: string) => InstructionRule[]): (text: string) => SplitRules {
  const entries = new Map<string, SplitRules>()
  return (text) => {
    const key = createHash('sha1').update(text).digest('hex')
    const hit = entries.get(key)
    if (hit !== undefined) return hit
    const rules = split(text).map(rule => Object.freeze({ ...rule, headings: Object.freeze([...rule.headings]) as string[] }))
    const value: SplitRules = Object.freeze({
      rules: Object.freeze(rules),
      terms: Object.freeze(rules.map(rule => Object.freeze([...meaningfulTerms(ruleMatchText(rule))]))),
    })
    if (entries.size >= SPLIT_CACHE_MAX) entries.delete(entries.keys().next().value!)
    entries.set(key, value)
    return value
  }
}

/** 读取器用的切分缓存（进程内一份）。测试构造指令来源时也经它，和真实读取同一口径。 */
export const splitInstructionFile = createSplitCache(splitRules)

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

/**
 * 生成处理建议、按要求生成方案时，纵向条目此刻对照的指令文件：texts 给模型看，side 是依据里的指令文件一半。
 * 对规则条的条目按 ruleBasisFor（目标规则和同一层其余规则）；旧形状的按记忆的作用域取整份文本（baselineFor、baselineBasisOf）。取不到为 undefined（缺基线）。
 */
export async function verticalSideFor(
  read: ReadInstructions, entry: { baselineTarget?: BaselineTarget | undefined; fingerprint?: string | undefined }, memory: MemoryRecord,
): Promise<{ texts: readonly string[]; side: BaselineBasis } | undefined> {
  if (entry.baselineTarget !== undefined) {
    const rule = await ruleBasisFor(read, { baselineTarget: entry.baselineTarget })
    return rule === null ? undefined : { texts: [rule.text], side: rule.basis }
  }
  const baseline = await baselineFor(read, memory)
  const side = baselineBasisOf(memory, baseline, entry.fingerprint)
  return side === undefined ? undefined : { texts: baseline!, side }
}

/** 单文件沿用宿主的一 MiB 读取上限。 */
export const INSTRUCTION_SOURCE_MAX_BYTES = 1024 * 1024

/**
 * 现读的指令来源；content 只用于核对宿主渲染，不能替代规则条外发。rules、terms 来自切分缓存（冻结、共用），下标一一对应；
 * 读不出的文件两者都为空。这个对象本身每次读取新建，体检的装包只读它、不改它。
 */
export interface InstructionSource {
  layer: string
  file: string
  path: string
  read: 'ok' | 'unread'
  content?: string
  keeper?: string
  rules: readonly InstructionRule[]
  /** 每条规则的实义词（规则原文加标题路径，见 instruction-rules.ts ruleMatchText）。 */
  terms: readonly (readonly string[])[]
}

/** 一次调用里的规则标识与原始来源，解析输出时只认这份映射。 */
export interface InstructionTarget { id: string; source: InstructionSource; rule: InstructionRule }

/**
 * 已按字节预算挑选并遮盖的规则条段。isNothingPicked：有可外发的规则、这一批一条都没带出（没挑出相关的，或都被上限挡掉），
 * 提示词据它写一句说明，不说成没有基线。
 */
export interface InstructionPrompt { text: string; targets: InstructionTarget[]; isNothingPicked?: boolean }

/** 用户写的规则与标题先遮盖疑似凭据，再折成一行。 */
export function instructionText(text: string): string {
  return injectionText(maskSecrets(text, { severity: 'suspected' }))
}

/** 只读取本次读取器已准备好的兼容规则段（全带时的装法），不重新格式化。 */
export function instructionPrompt(input: InstructionFiles): InstructionPrompt | null {
  return input.kind === 'found' ? input.prompt : null
}

/** 读取完成后一次性计算兼容规则段；调用方之后只读这份结果。 */
export function prepareInstructionFiles(input: Omit<Extract<InstructionFiles, { kind: 'found' }>, 'prompt'>): Extract<InstructionFiles, { kind: 'found' }> {
  return { ...input, prompt: buildInstructionPrompt(input.files) }
}

/** 一份文件和它按整轮统一编号的规则（R1 起，按发现顺序、文件内顺序，读不出和被去重的文件的规则也占号）。 */
export interface NumberedFile { source: InstructionSource; rules: InstructionTarget[] }

/** 整轮统一编号：全带和按批挑选共用这一份编号，没带出的规则也占号，规则号不随挑选结果变。 */
export function numberedRules(files: readonly InstructionSource[]): NumberedFile[] {
  let nextId = 0
  return files.map(source => ({ source, rules: source.rules.map(rule => ({ id: `R${++nextId}`, source, rule })) }))
}

/**
 * 兼容装法（规则少、全部重查、退回全带时用）：两条链各自从具体到宽泛挑文件，遇到第一条装不下的规则这条链就停，输出仍按发现顺序；
 * 预算包含分组、标题和标识。只读 files，不改它们。
 */
function buildInstructionPrompt(files: readonly InstructionSource[]): InstructionPrompt {
  const candidates = numberedRules(files)
  const selected = new Map<InstructionSource, InstructionTarget[]>()
  const header = ruleSectionHeader
  const line = ruleSectionLine
  for (const isGlobal of [true, false]) {
    let remaining = INSTRUCTION_MAX_BYTES
    let isStopped = false
    for (const { source, rules } of candidates.toReversed()) {
      if ((source.layer === 'global') !== isGlobal || !isFileClearable(source) || rules.length === 0 || isStopped) continue
      const picked: InstructionTarget[] = []
      let used = Buffer.byteLength(header(source))
      for (const rule of rules) {
        const bytes = Buffer.byteLength(line(rule))
        if (used + bytes > remaining) { isStopped = true; break }
        picked.push(rule)
        used += bytes
      }
      if (picked.length > 0) { selected.set(source, picked); remaining -= used }
    }
  }
  const sent = candidates.flatMap(({ source }) => selected.get(source) ?? [])
  return { text: candidates.map(({ source }) => selected.has(source) ? header(source) + selected.get(source)!.map(line).join('') : '').join(''), targets: sent }
}

/** 规则条段里一份文件的抬头：层和文件。外发的规则条段和处理建议的依据文本共用。 */
export function ruleSectionHeader(source: InstructionSource): string {
  return `层：${instructionText(source.layer)}\n文件：${instructionText(source.file)}\n`
}

/** 规则条段里的一条规则：标题路径（有的话）加标识和规则文字。 */
export function ruleSectionLine(t: InstructionTarget): string {
  return `${t.rule.headings.length ? `标题：${instructionText(t.rule.headings.join(' / '))}\n` : ''}- rule=${t.id} ${instructionText(t.rule.text)}\n`
}

/** 指令文件都读全了：没有读不出的文件。带出了哪些规则另算（见 governance/rule-routing.ts 每批的没带上清单）；不看宿主渲染的省略、截断。 */
export function isRuleReadComplete(files: Extract<InstructionFiles, { kind: 'found' }>): boolean {
  return !files.files.some(f => f.read === 'unread')
}

/** 目标所在的那份文件（按层和显示路径认）；这一轮发现结果里没有为 undefined。 */
export function sourceOf(files: InstructionFiles, layer: string, file: string): InstructionSource | undefined {
  return files.kind === 'found' ? files.files.find(f => f.layer === layer && f.file === file) : undefined
}

/** 目标规则此刻核对得了：这一层取到了，目标文件读成了，它的规则条里还有这条规则。挂账复核和处理建议的依据都按它判。 */
export function isRuleVerifiable(files: InstructionFiles, t: BaselineTarget): boolean {
  const source = sourceOf(files, t.layer, t.file)
  return source?.read === 'ok' && source.rules.some(r => r.ruleId === t.ruleId)
}

/**
 * 这份文件读全了、不是和别的文件内容相同而被去重的那份：它的规则条可以外发，它里面「没有某条规则」也可以当证据（和这一轮带出了哪些规则无关）。
 */
export function isFileClearable(source: InstructionSource): boolean {
  return source.read === 'ok' && source.keeper === undefined
}

/**
 * 目标文件确实不在了：这一层取到了、这一轮发现结果里没有它，对它记下的绝对路径 lstat 得到 ENOENT，对上级目录 lstat 得到的是目录。
 * 三条都满足才算；其余情况（条目上没有路径、上级读不了、上级不是目录）都算不知道。
 */
export async function isFileGone(files: InstructionFiles, t: BaselineTarget): Promise<boolean> {
  if (files.kind === 'unavailable' || t.path === undefined || sourceOf(files, t.layer, t.file) !== undefined) return false
  try {
    await lstat(t.path)
    return false
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false
  }
  try {
    return (await lstat(dirname(t.path))).isDirectory()
  } catch {
    return false
  }
}

/**
 * 处理一条对规则条的条目时给模型看的指令文件文本和依据：现读目标所在的层，目标规则核对不了时为 null。
 * 文本先放目标规则（带标题路径），再用剩下的额度（INSTRUCTION_MAX_BYTES，格式同外发的规则条段）放同一层里其余读得到的规则条；
 * 目标规则自己都放不完整时为 null。依据只认目标身份（层、文件、规则）：规则改了字就换了规则号，核对不了，按已失效处理。
 */
export async function ruleBasisFor(read: ReadInstructions, entry: { baselineTarget: BaselineTarget }): Promise<{ text: string; basis: NonNullable<SuggestionBasis['baseline']> } | null> {
  const t = entry.baselineTarget
  const files = await read(t.layer === GLOBAL_SCOPE_KEY ? { kind: 'global' } : { kind: 'workspace', workspacePath: t.layer })
  if (files.kind !== 'found' || !isRuleVerifiable(files, t)) return null
  const source = sourceOf(files, t.layer, t.file)!
  const rule = source.rules.find(r => r.ruleId === t.ruleId)!
  let nextId = 0
  const first = ruleSectionHeader(source) + ruleSectionLine({ id: `R${++nextId}`, source, rule })
  let remaining = INSTRUCTION_MAX_BYTES - Buffer.byteLength(first)
  if (remaining < 0) return null
  const parts = [first]
  for (const other of files.files) {
    if (other.layer !== t.layer || other.read !== 'ok' || other.keeper !== undefined || remaining <= 0) continue
    const lines: string[] = []
    let used = Buffer.byteLength(ruleSectionHeader(other))
    for (const r of other.rules) {
      if (other === source && r === rule) continue
      const text = ruleSectionLine({ id: `R${++nextId}`, source: other, rule: r })
      if (used + Buffer.byteLength(text) > remaining) { remaining = 0; break }
      lines.push(text)
      used += Buffer.byteLength(text)
    }
    if (lines.length === 0) continue
    parts.push(ruleSectionHeader(other) + lines.join(''))
    if (remaining > 0) remaining -= used
  }
  return { text: parts.join(''), basis: { workspace: t.layer, fingerprint: createHash('sha1').update(JSON.stringify([t.layer, t.file, t.ruleId])).digest('hex') } }
}
