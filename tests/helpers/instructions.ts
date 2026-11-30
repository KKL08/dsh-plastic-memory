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

/** 按宿主格式构造现读原文和渲染文本，供规则条验收使用。 */
export function instructionFixture(text: string, layer = 'global'): Extract<InstructionFiles, { kind: 'found' }> {
  return prepareInstructionFiles({ kind: 'found', texts: [`Instructions from: AGENTS.md\n\n${text}`.replaceAll('</system-reminder>', '<\\/system-reminder>')], isTruncated: false,
    files: [{ file: 'AGENTS.md', path: 'AGENTS.md', layer, read: 'ok', send: 'full', content: text, rules: splitRules(text) }], rendered: { omitted: [], truncated: [] } })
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
