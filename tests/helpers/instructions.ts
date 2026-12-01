import { splitRules } from '../../src/governance/instruction-rules.ts'
import { instructionPrompt, instructionTexts, prepareInstructionFiles, type InstructionFiles, type ReadInstructions } from '../../src/governance/instructions.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'

/**
 * 测试用的取指令文件（读磁盘的那一层换成固定内容）：按作用域键（全局 `global`、项目为路径）给指令原文，
 * 项目键给的就是全局层加本项目的那一段；也可以直接给一份结果（取不到、被截断）。没列出的作用域按没有指令文件。
 */
export function instructionsOf(byScope: Record<string, string | InstructionFiles | (() => string | InstructionFiles)> = {}): ReadInstructions {
  return withRenderedInstructions(async scope => {
    const given = byScope[scopeKey(scope)]
    const value = typeof given === 'function' ? given() : given
    if (value === undefined) return { kind: 'none' }
    return typeof value === 'string' ? instructionFixture(value, scopeKey(scope)) : value
  })
}

/** 哪个作用域都没有指令文件。 */
export const noInstructions: ReadInstructions = instructionsOf()

/** 按宿主格式构造现读原文和渲染文本，供规则条的用例使用。文件的绝对路径按层给（全局层在 GLOBAL_INSTRUCTIONS_DIR 下，项目层在项目路径下）。 */
export function instructionFixture(text: string, layer = 'global'): Extract<InstructionFiles, { kind: 'found' }> {
  return prepareInstructionFiles({ kind: 'found', texts: [`Instructions from: AGENTS.md\n\n${text}`.replaceAll('</system-reminder>', '<\\/system-reminder>')], isTruncated: false,
    files: [{ file: 'AGENTS.md', path: layerFilePath(layer, 'AGENTS.md'), layer, read: 'ok', send: 'full', content: text, rules: splitRules(text) }], rendered: { omitted: [], truncated: [] } })
}

/** 指令文件太长、规则条只发出了前面一部分（后面一条超过上限，文件 send 为 partial；宿主渲染同样截断）。 */
export function partialInstructionFixture(text: string, layer = 'global'): Extract<InstructionFiles, { kind: 'found' }> {
  return { ...instructionFixture(`${text}\n\n${'长'.repeat(30_000)}`, layer), isTruncated: true }
}

/** 测试里全局层指令文件所在的目录（不需要真实存在）。 */
export const GLOBAL_INSTRUCTIONS_DIR = '/fixture-home/.dsh'

/** 一份指令文件在测试里的绝对路径：全局层在 GLOBAL_INSTRUCTIONS_DIR 下，项目层在项目路径下。 */
export function layerFilePath(layer: string, file: string): string {
  return `${layer === 'global' ? GLOBAL_INSTRUCTIONS_DIR : layer}/${file}`
}

/** 一份分层的指令文件：layer、file 给身份，path 缺省按 layerFilePath；read 缺省读成了，keeper 给出时是去重掉的那份。 */
export interface LayeredFile { layer: string; file?: string; path?: string; text: string; read?: 'ok' | 'unread'; keeper?: string }

/** 按发现顺序给几份分层文件，构造读取器的结果（规则条段和发送状态照真实读取器算）。 */
export function layeredInstructions(files: readonly LayeredFile[]): Extract<InstructionFiles, { kind: 'found' }> {
  return prepareInstructionFiles({
    kind: 'found', texts: [], isTruncated: false, rendered: { omitted: [], truncated: [] },
    files: files.map(f => {
      const file = f.file ?? 'AGENTS.md'
      const isRead = (f.read ?? 'ok') === 'ok'
      return {
        layer: f.layer, file, path: f.path ?? layerFilePath(f.layer, file), read: f.read ?? 'ok', send: 'full' as const, rules: isRead ? splitRules(f.text) : [],
        ...(isRead ? { content: f.text } : {}), ...(f.keeper !== undefined ? { keeper: f.keeper } : {}),
      }
    }),
  })
}

/** 独立提示词测试的多文件输入，给每份合成文件固定身份。 */
export function instructionPromptFixture(texts: readonly string[]) {
  const files = texts.map((text, index) => ({ ...instructionFixture(text).files[0]!, file: index === 0 ? 'AGENTS.md' : `rules-${index + 1}.md` }))
  return instructionPrompt(prepareInstructionFiles({ kind: 'found', texts: [], files, rendered: { omitted: [], truncated: [] }, isTruncated: false }))!
}

/** 为固定读取替身配齐渲染接口；真实文件读取使用宿主的轻量入口。 */
export function withRenderedInstructions(read: (scope: Scope) => Promise<InstructionFiles>): ReadInstructions {
  return Object.assign(read, { readRendered: async (scope: Scope) => instructionTexts(await read(scope)) })
}
