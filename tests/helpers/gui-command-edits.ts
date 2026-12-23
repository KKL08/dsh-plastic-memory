import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import type { Scope } from '../../src/scope.ts'
import { locateCopy } from '../../src/tools/workspace-gate.ts'
import { SESSION_WS, type env } from './gui-command-env.ts'

/** 编辑命令默认操作当前会话的项目。 */
export const wsScope = { kind: 'workspace', workspacePath: SESSION_WS } as const

/** 记下收到的提示词，按顺序回答；回答是 Error 时抛出（模型报错）。 */
export function scripted(...answers: Array<string | Error>) {
  const prompts: Array<{ system: string; user: string }> = []
  const llm: SemanticLlm = {
    model: 'deepseek-v4-flash',
    complete: async (prompt) => {
      prompts.push(prompt)
      const next = answers.shift() ?? ''
      if (next instanceof Error) throw next
      return next
    },
  }
  return { llm, prompts }
}

/** 卡片上的引用：作用域和此刻的版本。 */
export async function refOf(e: ReturnType<typeof env>, id: string, layer: Scope = wsScope) {
  const r = (await locateCopy(e.store, id, layer))!
  return { memoryId: id, layer, base: { updatedAt: r.updatedAt, digest: editFingerprint(r) } }
}
