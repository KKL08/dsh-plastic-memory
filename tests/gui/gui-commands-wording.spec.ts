import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// 界面命令失败时回的原话会照原样显示在界面上，也可能经退回的命令通道进会话，
// 和给模型的回执要用同一个说法「待处理发现」。跑命令的测试只覆盖少数分支，
// 所以直接按语法树扫源码里的字符串和模板字面量；注释不进这两类节点，不会误报。

const GUI_DIR = fileURLToPath(new URL('../../src/gui/', import.meta.url))
const COMMANDS_FILES = readdirSync(GUI_DIR).filter(name => /^commands.*\.ts$/.test(name)).map(name => `${GUI_DIR}${name}`)

/** 收集一份源码里所有字符串字面量、模板字面量各段的文本，带文件名和所在行号。 */
function literalTexts(path: string): { file: string; line: number; text: string }[] {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  const file = path.slice(GUI_DIR.length)
  const found: { file: string; line: number; text: string }[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, text: node.text })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

describe('界面命令失败原话的说法', () => {
  it('commands*.ts 的字符串和模板字面量里不出现「待决项」，统一说「待处理发现」', () => {
    const hits = COMMANDS_FILES.flatMap(literalTexts).filter(({ text }) => text.includes('待决项'))
    expect(hits).toEqual([])
  })
})
