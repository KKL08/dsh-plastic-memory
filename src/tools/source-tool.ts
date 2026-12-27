import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { FIND_HIT_CAP, MESSAGE_REF_TEXT_CAP, TEXT_CAP, WINDOW_CAP, executeSource, renderSourceResult, type SourceArgs, type SourceToolDeps } from './source.ts'
import { toDshTool } from './dsh-tool.ts'
import { defineMemoryTool } from './tool-definition.ts'
import type { ContextHost } from '../capabilities/caller-identity.ts'

export interface SourceToolBindingDeps extends SourceToolDeps {
  host: SourceToolDeps['host'] & ContextHost<Parameters<typeof executeSource>[1]>
}

/**
 * memory_source 的定义：回查某条记忆的原始出处窗口，执行逻辑在 source.ts。
 * 何时该调由注入快照里的档位文案（EVIDENCE_GUIDANCE）引导，工具描述只说能力不说姿态——
 * 姿态归档位管，写进描述会让 off 档的"不鼓励"失效。
 */
export function sourceDefinition(deps: SourceToolBindingDeps) {
  return defineMemoryTool({
    name: 'memory_source',
    isGated: false,
    description: [
      '回到原始会话看上下文：给 memoryId 读一条长期记忆的出处，给 messageRef 读原话检索结果里的一条消息，两个给一个。只读，只能读当前项目和全局记忆；原始会话读不到时会明确告知。',
      '只给 messageRef，读这条消息和前后各一轮；只给 memoryId，读出处附近的上下文。',
      '想多看、翻页、按关键词找、接着读被截断的消息，分别用 window、cursor、mode: find、offset，结果里会写明下一步带什么。',
      `引用的那条消息一次最多给 ${MESSAGE_REF_TEXT_CAP} 字符，其余每条最多 ${TEXT_CAP} 字符。`,
    ].join(''),
    parameters: {
      messageRef: { type: 'string', description: '原话检索结果里给的消息引用' },
      memoryId: { type: 'string', description: '要读出处的记忆 id（mem_ 开头）' },
      anchor: { type: 'number', description: '记忆有多个出处时读第几个，从 1 起，缺省 1（最新的）' },
      mode: { type: 'string', enum: ['window', 'page', 'find'], description: '读法。find：按关键词找，配 query。window 和 page 可以不写：读哪里由 cursor、offset 决定，开窗和翻页读多少由 window 决定' },
      cursor: { type: 'string', description: '翻页的位置：填结果末尾给的 before:<seq> 或 after:<seq>' },
      query: { type: 'string', description: `配 mode: find，要找的文字，1–200 个字符；整段当一串连续文字找，不拆词、不分大小写。一次最多给 ${FIND_HIT_CAP} 处，还有更多时结果末尾给接着找的 cursor` },
      include: { type: 'string', enum: ['text', 'all'], description: 'text（缺省）读对话文字，工具调用和结果默认不带。all 把它们带上：这类内容一般是噪声，判断确实要看某次工具调用的具体信息时再用' },
      hop: { type: 'string', enum: ['parent', 'child'], description: '配 memoryId：parent 读父会话委派前后，child 读子会话的原始过程' },
      offset: { type: 'number', description: `配 messageRef，接着读被截断的那条消息：填结果里给的数字，从这个字符位置起再给最多 ${MESSAGE_REF_TEXT_CAP} 字符` },
      window: { type: 'number', description: `读多少条会话事件，上限 ${WINDOW_CAP}。配 messageRef 是围绕引用的消息读这么多条，配 memoryId 是在出处附近读这么多条，带 cursor 翻页时是这一页的条数。不带时按默认范围读。实际返回可能多带两三条背景。` },
    },
    execute: async (args: SourceArgs, call) => executeSource(args, await deps.host.contextOf(call), deps),
    render: result => renderSourceResult(result),
  })
}

/** memory_source 的 DSH 工具。 */
export function createSourceTool(deps: SourceToolBindingDeps): ToolDefinition {
  return toDshTool(sourceDefinition(deps))
}
