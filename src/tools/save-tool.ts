import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { PipelineResult } from '../pipeline.ts'
import { executeSave, renderSaveResult, type SaveToolDeps } from './save.ts'
import { toToolOutput } from './output.ts'
import { VALIDITY_DATE_FORMAT, VALIDITY_FORMAT } from '../validity.ts'
import { CHANGE_KINDS } from '../record-schema.ts'

/**
 * 子 agent 会话里的写入规则（工具说明只有一份，各会话共用，所以写成条件段）。
 * 子 agent 收到的是委派方裁剪过的任务，存下的记录先待确认，由委派方决定去留。
 * 只说新建条数有上限、不写数值：改配额不用重注册工具，超额时拒绝原因里带实际上限。
 */
const SUBAGENT_RULES = '子 agent 会话里：新建的类型只能是当前场景里的 knowledge、project，project 只记观察到的项目状态，不记决定和目标，新建条数有上限。存下的记录待确认，由委派方决定去留，存完在回复里报出 id 和摘要。被判重复或和指令文件矛盾时，也告诉委派方。有疑似密钥的，把密钥换成它的存放位置再存。'

/** topic 参数的说明：参数表里登记成可选字符串，不必填。 */
export const SAVE_TOPIC_DESCRIPTION = '主题名。和现有主题的名字或曾用名相同就归进去，没有就新建；update 时传它可换主题。memory_search 的 topic 传 * 列出现有主题。'

/** messageRef 参数的说明：参数表里登记成可选字符串，不必填。 */
export const SAVE_MESSAGE_REF_DESCRIPTION = '内容提炼自过往原话时，填检索结果里的消息引用（会话 id#序号），memory_source 能回到那里。'

/** topicAbout 参数的说明：参数表里登记成可选字符串，不必填。 */
export const SAVE_TOPIC_ABOUT_DESCRIPTION = '新主题的一句说明，和 topic 一起传。'

/**
 * 把 memory_save 工具接到 dsh 框架上。纯逻辑在 save.ts，不依赖框架包，测试直接测它；
 * 本文件由 typecheck + 真机验证保证。allowSubagent 为真时说明带子 agent 规则段（子 agent 写入随治理开关，见 index.ts）。
 * allowMessageRef 为真时参数带 messageRef：原话检索关着时传了也会被拒，不列出来免得模型白试；开关变了由 index.ts 重注册。
 */
export function createSaveTool(deps: SaveToolDeps, options: { allowSubagent?: boolean; allowMessageRef?: boolean } = {}): ToolDefinition {
  const typeNames = deps.registry.all().map(t => t.name)
  const description = deps.registry.renderSaveDescription()
  const tool = defineTool({
    name: 'memory_save',
    description: options.allowSubagent ? `${description}\n\n${SUBAGENT_RULES}` : description,
    parameters: {
      // dsh 参数 DSL：漏写 required: true 即为可选。name、type、content、summary 只在整条写入时必填（edits 时可省），scope 只在新建时必填，由管线按 action 校验
      action: { type: 'string', enum: ['create', 'update'], required: true, description: 'create 新建；update 改已有的一条。' },
      topic: { type: 'string', description: SAVE_TOPIC_DESCRIPTION },
      topicAbout: { type: 'string', description: SAVE_TOPIC_ABOUT_DESCRIPTION },
      id: { type: 'string', description: '要更新的记忆的 id，update 时必填。' },
      change: { type: 'string', enum: [...CHANGE_KINDS], description: '这次改动的性质。update 改内容或记 corroborate 时必填，怎么选见说明。' },
      changeReason: { type: 'string', description: 'state-change、replace 时可填，一句话说明为什么变了。' },
      previous: { type: 'string', description: 'state-change 时可填，从旧正文逐字摘一句原来的说法，以后按旧说法也能搜到。' },
      name: { type: 'string', description: '简短标题，2-16 字，新建时必填。' },
      type: { type: 'string', enum: typeNames, description: '记忆类型，新建时必填，各类型见说明里的列表。' },
      scope: { type: 'string', enum: ['global', 'workspace'], description: '新建时必填，通常填 workspace；用户明说所有项目都适用才填 global，这时也先存在当前项目，用户确认后才提升。' },
      content: { type: 'string', description: '整条正文，新建时必填；update 时替换全部旧正文。' },
      edits: {
        type: 'array',
        description: 'update 时用它只改几处，不和 content 同传。按顺序应用，有一处对不上就整次不写。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            oldString: { type: 'string', required: true, description: '从当前正文原样摘取，默认只能命中一处。' },
            newString: { type: 'string', required: true, description: '换成的文字；空字符串表示删掉。' },
            replaceAll: { type: 'boolean', description: '替换每一处。' },
          },
        },
      },
      summary: { type: 'string', description: '一句话说清讲什么，不重复 name，新建时必填。' },
      tags: { type: 'array', items: { type: 'string' }, description: '以后可能用来搜它、但正文、name、summary 里没有的词，如同义词、中英文别名、缩写。重写整条时不传就清空。' },
      sourceMode: { type: 'string', enum: ['user-explicit', 'agent-action-confirmed', 'user-behavior', 'environment-observed', 'agent-inferred'], required: true, description: '信息从哪来。user-explicit：用户明说的。agent-action-confirmed：你做的事经用户确认有效或被采纳。user-behavior：用户反复做出的同类动作。environment-observed：从文件、命令输出、配置里直接读到的。agent-inferred：中间有一步是你推出来的。不是用户本人发起的轮次（定时任务、别的 agent）只能填后两种。' },
      confidence: { type: 'number' },
      supersedes: { type: 'array', items: { type: 'string' }, description: '新建时用，填被这条整个接替的旧记忆 id。同一作用域里的随即失效，搜不到。' },
      factTime: { type: 'string', description: '这件事发生或成立的时间：YYYY、YYYY-MM、YYYY-MM-DD 或带时刻的 ISO 8601。按用户说的精度写，没说不填。update 传 "" 清除。' },
      validFrom: { type: 'string', description: `用户说了从什么时候起才成立时填，到点前搜不到。本机时间 "${VALIDITY_FORMAT}"，没说时刻只写 "${VALIDITY_DATE_FORMAT}"，update 传 "" 清除。` },
      validTo: { type: 'string', description: '用户给了截止时间，或信息本身有确定的到期日才填，过期后搜不到。格式同 validFrom，update 传 "" 清除。' },
      allowSecret: { type: 'boolean', description: '疑似密钥被拦下、用户确认不是密钥后，带 true 重发。' },
      force: { type: 'boolean' },
      related: { type: 'array', items: { type: 'string' }, description: '相关记忆的 id，追加在已有的后面。' },
      premises: { type: 'array', items: { type: 'string' }, description: '这条内容的前提写在别的记忆里时，填它们的 id，前提以后变了能看出来。追加在已有的后面。' },
      ...options.allowMessageRef ? { messageRef: { type: 'string', description: SAVE_MESSAGE_REF_DESCRIPTION } } : {},
      confirmGlobal: { type: 'string' },
    },
    output: {
      schema: { type: 'json' },
      render: (args, value) => [{ type: 'text', text: renderSaveResult(value as unknown as PipelineResult, args, { allowMessageRef: options.allowMessageRef }) }],
    },
    execute: async (args, exec) => toToolOutput(await executeSave(args, exec, deps)),
  })
  return withoutUnlistedParams(tool)
}

/** 收下但不列给模型的参数：force、confirmGlobal 只在被拦下后用，拒绝文字写了参数名和填法；confidence 不填就按 sourceMode 的上限。 */
const UNLISTED_PARAMS = ['confidence', 'force', 'confirmGlobal']

/**
 * 把 UNLISTED_PARAMS 从给模型看的参数表里去掉。execute 查入参用的是 defineTool 里的原表，所以要复制一份再删，不能改原对象：
 * 模型传了照样查类型、照样生效。
 */
function withoutUnlistedParams(tool: ToolDefinition): ToolDefinition {
  const { properties, ...rest } = tool.parameters as { properties: Record<string, unknown> }
  const listed = Object.fromEntries(Object.entries(properties).filter(([name]) => !UNLISTED_PARAMS.includes(name)))
  return { ...tool, parameters: { ...rest, properties: listed } }
}
