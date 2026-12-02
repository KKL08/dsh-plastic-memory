import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { executeScan, renderScanResult, type ScanToolDeps, type ScanToolResult } from './scan.ts'
import { toToolOutput } from './output.ts'

/** 把 memory_scan 接到 dsh 框架上。测试只测 scan.ts 纯逻辑，本文件由 typecheck 保证。 */
export function createScanTool(deps: ScanToolDeps): ToolDefinition {
  return defineTool({
    name: 'memory_scan',
    description: '对记忆库做体检。规则检查（密钥泄漏、过期、超长、孤儿引用、格式损坏）不调用模型、实时；内容检查用模型查矛盾、漏记的变化、例外、冗余、错位、模糊，'
      + '结果按作用域分别缓存、能沿用的直接复用，供 memory_health 使用。可裁决的发现登记为待处理发现，结果里给出 decisionId；其他发现作为检查结果列出。'
      + '开了记忆梦境的范围照样完整检查；记忆之间的矛盾交给记忆梦境处理，这里不生成处理建议。'
      + '默认只查当前项目能看到的记忆（全局加本项目）。'
      + '全库体检（scope="all"）按项目逐个检查，需要新查或刷新内容检查时调用模型，记忆多时分批调用，能沿用的结果直接复用；调用前先用 ask_user_question 让用户选范围：'
      + '全部项目都查，还是只查其中几个（用户勾选的路径传 scopes）。'
      + '体检不改记忆：要清理时，先把发现交给用户确认，再用 memory_forget、memory_save、memory_confirm 执行。',
    parameters: {
      scope: { type: 'string', description: '缺省=当前 workspace；"all"=全库体检（须先经用户确认范围）；也可传 workspace 的绝对路径（项目目录路径，如 /path/to/proj——记忆存储目录名不是合法值）' },
      scopes: { type: 'array', items: { type: 'string' }, description: '体检范围：用户经 ask_user_question 勾选的 workspace 绝对路径列表（合法路径可先用 memory_health scope="all" 查看，不调用模型）；给出时忽略 scope' },
      layers: { type: 'string', enum: ['rule', 'semantic', 'full'], description: '默认 full。rule 只做规则检查，不调用模型；semantic 只做内容检查，能沿用的结果直接复用，需要新查或刷新时调用模型' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: renderScanResult(value as unknown as ScanToolResult) }],
    },
    execute: async (args, exec) => toToolOutput(await executeScan(args, deps, exec)),
  })
}
