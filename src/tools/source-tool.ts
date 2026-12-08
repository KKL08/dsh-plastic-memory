import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { FIND_HIT_CAP, MESSAGE_REF_TEXT_CAP, TEXT_CAP, executeSource, renderSourceResult, type SourceToolDeps, type SourceResult } from './source.ts'
import { toToolOutput } from './output.ts'
import type { ContextHost } from './host-session.ts'

export interface SourceToolBindingDeps extends SourceToolDeps {
  host: SourceToolDeps['host'] & ContextHost<Parameters<typeof executeSource>[1]>
}

/**
 * memory_source 绑定：回查某条记忆的原始出处窗口。
 * 何时该调由注入快照里的档位文案（EVIDENCE_GUIDANCE）引导，工具描述只说能力不说姿态——
 * 姿态归档位管，写进描述会让 off 档的"不鼓励"失效。
 */
export function createSourceTool(deps: SourceToolBindingDeps): ToolDefinition {
  return defineTool({
    name: 'memory_source',
    description: [
      '回查一条长期记忆的全部出处，可选择出处、前后翻页、按关键词找、带上工具调用和结果、追溯父子会话。',
      '只读，只能回查当前项目和全局记忆；原始会话已不可读时会明确告知。',
      `也能按原话检索结果里给的消息引用看那条消息的更多内容和前后各一轮；这条消息最多给 ${MESSAGE_REF_TEXT_CAP} 字符，超出会标明截断。memoryId 和 messageRef 只给一个。`,
      `前后各一轮里的其他消息每条最多给 ${TEXT_CAP} 字符；前后还有内容时，末尾给出往前、往后翻页用的 cursor。`,
      `截断后带上同一个 messageRef 和结果里给的 offset，就能从那个位置接着读这条消息，每次最多再给 ${MESSAGE_REF_TEXT_CAP} 字符，读到末尾会说明。`,
      `没带 offset 时，引用还可以改按会话事件读：配 window 或 mode: window 围绕这条消息开窗；配 mode: page 和结果里给的 cursor 前后翻页；配 mode: find 和 query 按关键词找，接着找时再带上返回的 cursor。这三种都可以加 include: all 带上工具调用和结果，只加 include: all 时按事件开窗。按会话事件开窗时，引用的那条消息仍最多给 ${MESSAGE_REF_TEXT_CAP} 字符，超出会标明截断，其余每条最多给 ${TEXT_CAP} 字符。开窗里引用的那条消息被截断时，同样带上 offset 接着读。翻页和按关键词找时，每条最多给 ${TEXT_CAP} 字符。接着翻时带上同一个 messageRef。`,
    ].join(''),
    parameters: {
      messageRef: { type: 'string', description: '原话检索结果里给的消息引用' },
      memoryId: { type: 'string', description: '要回查的记忆 id（快照/搜索结果里的 mem_ 开头 id）' },
      anchor: { type: 'number', description: 'memoryId 的出处清单编号，从 1 起，缺省 1（最新的）' },
      mode: { type: 'string', enum: ['window', 'page', 'find'], description: 'window 按会话事件围绕记忆出处或引用消息开窗（memoryId 不传 mode 时就是它），page 配 cursor 接着翻，find 配 query 按关键词找、接着找时再配 cursor' },
      cursor: { type: 'string', description: '上次返回的 before:<seq> 或 after:<seq>，只配 mode: page 或 find 用；find 只支持 after' },
      query: { type: 'string', description: `只配 mode: find 用的关键词，去首尾空白后 1–200 个字符；整段当一串连续文字在会话里找，不拆词、不分大小写。一次最多给 ${FIND_HIT_CAP} 处，还有更多时结果会给接着找的 cursor` },
      include: { type: 'string', enum: ['text', 'all'], description: '按会话事件读时，text 只读对话文字（缺省），all 带上工具调用和结果；引用开窗时如果引用指向工具消息，整个窗口都带上工具调用和结果。只带引用读前后各一轮时（配 include: text 也一样），工具消息给不给随用户设置；带 offset 接着读时不看这个参数' },
      hop: { type: 'string', enum: ['parent', 'child'], description: '配合 memoryId：parent 读父会话委派前后，child 读子会话原始过程' },
      offset: { type: 'number', description: `接着读引用的那条消息：只和同一个 messageRef 一起用，填上次结果里给的数字，从这个字符位置起接着读，每次最多给 ${MESSAGE_REF_TEXT_CAP} 字符。可以同时带 include，它不影响接着读的结果：引用指向工具消息时也读得到工具结果` },
      window: { type: 'number', description: '读取的事件条数，上限 24；记忆出处缺省覆盖当轮对话；引用按事件开窗时缺省 24（目标前 12 个、后 11 个）' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: renderSourceResult(value as unknown as SourceResult) }],
    },
    execute: async (args, exec) => {
      const context = await deps.host.contextOf(exec)
      return toToolOutput(await executeSource(args, context, deps))
    },
  })
}
