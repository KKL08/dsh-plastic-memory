import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferArgs, ParameterSchemaSpec, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toToolOutput } from './output.ts'
import type { MemoryToolDefinition } from './tool-definition.ts'

/** 把工具定义投影成 DSH 工具：入参由 defineTool 按完整的参数表校验，结果收成无损 JSON 再交给宿主。 */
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

/**
 * 从给模型看的参数表里去掉几个参数。execute 查入参用的是 defineTool 里的原表，所以要复制一份再删，不能改原对象：
 * 模型传了照样查类型、照样生效。
 */
function withoutParams(tool: ToolDefinition, names: readonly string[]): ToolDefinition {
  const { properties, ...rest } = tool.parameters as { properties: Record<string, unknown> }
  const listed = Object.fromEntries(Object.entries(properties).filter(([name]) => !names.includes(name)))
  return { ...tool, parameters: { ...rest, properties: listed } }
}
