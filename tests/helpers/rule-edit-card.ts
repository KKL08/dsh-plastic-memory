import { readFile } from 'node:fs/promises'
import { expect } from 'vitest'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { env, ok, type EnvOpts } from './gui-command-env.ts'
import { record } from './record.ts'
import { projectFile } from './rule-edit-world.ts'

export const RULE_LINE = '- 用 npm 安装依赖'
export const RULE_FILE = '# 包管理\n\n- 用 npm 安装依赖\n- 先跑测试\n'
export const EDITED_FILE = '# 包管理\n\n- 用 pnpm 安装依赖\n- 先跑测试\n'

/** 模型替身：按调用次数依次给回复，用完后重复最后一条。 */
export function replies(...answers: string[]): SemanticLlm & { calls: number } {
  const llm = {
    calls: 0,
    complete: async () => answers[Math.min(llm.calls++, answers.length - 1)]!,
  }
  return llm
}

export const editRuleReply = (replacement = '用 pnpm 安装依赖') => JSON.stringify({ action: 'edit-rule', reason: '记忆写明后来改用 pnpm', replacement })

/**
 * 一张「记忆和指令文件矛盾」的卡：临时项目里的 AGENTS.md（按真实磁盘现读的清单），项目里的一条记忆，挂在那一句上的未决条目。
 * 给了 suggest 时先用模型替身生成一份建议。
 */
export async function ruleCard(opts: { text?: string; llm?: SemanticLlm; suggest?: boolean; env?: EnvOpts; rule?: string } = {}) {
  const file = await projectFile(opts.text ?? RULE_FILE)
  const llm = opts.llm ?? replies(editRuleReply())
  const e = env({ readInstructions: file.read, llm, ...opts.env })
  await e.store.create(record({ id: 'mem_r', name: '包管理器', content: '改用 pnpm 了', scope: 'workspace', workspacePath: file.project, createdAt: 1, updatedAt: 1, lastConfirmedAt: e.clock.now }))
  const memory = (await e.store.get('mem_r', { workspacePath: file.project }))!
  const target = file.target(opts.rule ?? RULE_LINE)
  const entry: PendingDecision = (await e.decisions.upsert({
    kind: 'rule-conflict', memoryIds: ['mem_r'], workspaces: [file.project], baselineRef: 'AGENTS.md：包管理', baselineTarget: target, summary: '记忆说改用 pnpm，AGENTS.md 还写 npm',
    fingerprint: conflictFingerprint([memory], [target.ruleId]),
  }, e.clock.now)).entry
  if (opts.suggest !== false) ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
  const suggestion = () => e.decisions.get(entry.id).then(d => d?.suggestion)
  const bytes = () => readFile(file.path)
  const text = () => readFile(file.path, 'utf8')
  /** 准备一次，返回凭据 id。 */
  const prepare = async () => {
    const id = (await suggestion())!.id
    const r = ok(await e.run({ cmd: 'prepare-rule-edit', decisionId: entry.id, suggestionId: id }))
    expect(r.ruleEditPrepared).toBeDefined()
    return r.ruleEditPrepared!.credentialId
  }
  return { ...file, e, entry, memory, target, suggestion, bytes, text, prepare, llm }
}
