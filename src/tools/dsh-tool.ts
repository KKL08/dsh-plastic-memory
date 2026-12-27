import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs, ParameterSchemaSpec, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toToolOutput } from './output.ts'
import { createWriteGate, type WriteGateDeps } from '../tool-defs/subagent-gate.ts'
import type { MemoryToolDefinition } from '../tool-defs/tool-definition.ts'

/** 把工具定义投影成 DSH 工具，不带写入门：入参由 defineTool 按完整的参数表校验，结果收成无损 JSON 再交给宿主。 */
export function toDshTool<const P extends ParameterSchemaSpec, R>(definition: MemoryToolDefinition<P, InferArgs<P>, R>): ToolDefinition {
  const tool = defineTool({
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output: {
      schema: { type: 'json' },
      // 宿主传回的是 execute 产物的结构等价克隆，双重 cast 的依据见 output.ts
      render: (args, value) => [{ type: 'text', text: definition.render(value as unknown as R, args) }],
    },
    execute: async (args, exec) => toToolOutput(await definition.execute(args, exec)),
  })
  return definition.unlistedParams === undefined ? tool : withoutParams(tool, definition.unlistedParams)
}

/** 投影出能注册的 DSH 工具：定义上写着要过写入门的，套上门。 */
export function toRegistrableTool<const P extends ParameterSchemaSpec, R>(definition: MemoryToolDefinition<P, InferArgs<P>, R>, gate: WriteGateDeps): ToolDefinition {
  const tool = toDshTool(definition)
  return definition.isGated ? gateSubagentWrites(tool, gate, definition.allowSubagent) : tool
}

/** 给 DSH 工具套上写入门。门包在 defineTool 的产物外面：被拒的调用不查入参，结果也不经 toToolOutput。 */
export function gateSubagentWrites(tool: ToolDefinition, deps: WriteGateDeps, allowSubagent?: () => boolean): ToolDefinition {
  const gate = createWriteGate(tool, deps, allowSubagent)
  return {
    ...tool,
    description: gate.description,
    output: {
      ...tool.output,
      render: (args, value) => {
        const rejection = gate.rejectionTextOf(value)
        return rejection === undefined ? tool.output.render(args, value) : [{ type: 'text', text: rejection }]
      },
    },
    execute: (args, exec) => gate.run(exec, () => tool.execute(args, exec)),
  }
}

/**
 * 从给模型看的参数表里去掉几个参数。execute 查入参用的是 defineTool 里的原表，所以要复制一份再删，不能改原对象：
 * 模型传了照样查类型、照样生效。
 */
function withoutParams(tool: ToolDefinition, names: readonly string[]): ToolDefinition {
  const { properties, ...rest } = tool.parameters as { properties: Record<string, unknown> }
  const listed = Object.fromEntries(Object.entries(properties).filter(([name]) => !names.includes(name)))
  return { ...tool, parameters: { ...rest, properties: listed } }
}
