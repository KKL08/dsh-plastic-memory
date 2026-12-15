import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { PipelineResult } from '../pipeline.ts'
import { executeSave, renderSaveResult, type SaveToolDeps } from './save.ts'
import { toToolOutput } from './output.ts'
import { VALIDITY_DATE_FORMAT, VALIDITY_FORMAT } from '../validity.ts'
import { CHANGE_KINDS } from '../record-schema.ts'
import { LINKS_PER_KIND_MAX } from '../links.ts'
import { TOPIC_NAME_MAX } from '../topic-index.ts'

/**
 * 子 agent 会话里的写入规则（工具说明只有一份，各会话共用，所以写成条件段）。
 * 子 agent 收到的是委派方裁剪过的任务，存下的记录先待确认，由委派方决定去留。
 * 只说新建条数有上限、不写数值：改配额不用重注册工具，超额时拒绝原因里带实际上限。
 */
const SUBAGENT_RULES = '子 agent 会话里：存下的是待确认的记录，不进主会话注入，由委派方决定去留，存完在回复里报出 id 和摘要。只能新建当前场景里的 knowledge、project，project 只记观察到的项目状态，不记决定和目标；新建条数有上限。被重复检查拦下或和指令文件矛盾时告诉委派方；有疑似密钥的改写成指针再存。'

/** topic 参数的说明：参数表里登记成可选字符串，不必填。 */
export const SAVE_TOPIC_DESCRIPTION = `主题名：和现有主题的名字或曾用名相同（不分大小写）就归进去，没有就新建；update 带它就把这条挪过去。最多 ${TOPIC_NAME_MAX} 字。memory_search 的 topic 传 * 列出现有主题。`

/** messageRef 参数的说明：参数表里登记成可选字符串，不必填。 */
export const SAVE_MESSAGE_REF_DESCRIPTION = '提炼自哪条过往原话：填原话检索结果里的消息引用（会话 id#序号），记成这条的出处，memory_source 能回到那里。内容来自同一轮几条消息时填最后一条。'

/** topicAbout 参数的说明：参数表里登记成可选字符串，不必填。 */
export const SAVE_TOPIC_ABOUT_DESCRIPTION = '新建主题时的一句说明，和 topic 一起传。'

/**
 * 把 memory_save 工具接到 dsh 框架上。纯逻辑在 save.ts，不依赖框架包，测试直接测它；
 * 本文件由 typecheck + 真机验证保证。allowSubagent 为真时说明带子 agent 规则段（子 agent 写入随治理开关，见 index.ts）。
 * allowMessageRef 为真时参数带 messageRef、说明写补证可带它：原话检索关着时传了也会被拒，不列出来免得模型白试；开关变了由 index.ts 重注册。
 */
export function createSaveTool(deps: SaveToolDeps, options: { allowSubagent?: boolean; allowMessageRef?: boolean } = {}): ToolDefinition {
  const typeNames = deps.registry.all().map(t => t.name)
  const description = deps.registry.renderSaveDescription({ allowMessageRef: options.allowMessageRef })
  return defineTool({
    name: 'memory_save',
    description: options.allowSubagent ? `${description}\n\n${SUBAGENT_RULES}` : description,
    parameters: {
      // dsh 参数 DSL：漏写 required: true 即为可选。name、type、content、summary 只在整条写入时必填（edits 时可省），scope 只在新建时必填，由管线按 action 校验
      action: { type: 'string', enum: ['create', 'update'], required: true, description: 'create 新建；update 改已有的一条。' },
      topic: { type: 'string', description: SAVE_TOPIC_DESCRIPTION },
      topicAbout: { type: 'string', description: SAVE_TOPIC_ABOUT_DESCRIPTION },
      id: { type: 'string', description: 'update 时必填，目标记忆的 id。' },
      change: { type: 'string', enum: [...CHANGE_KINDS], description: 'update 改内容或补证时必填，怎么选见说明里的「change 按顺序问」。' },
      changeReason: { type: 'string', description: 'state-change 或 replace 时可填：一句话说明为什么变了，记进变化记录。' },
      previous: { type: 'string', description: 'state-change 时可填：从改前正文逐字摘一句，说明之前是什么，记进变化记录，按旧说法检索时能靠它找到这条。' },
      name: { type: 'string', description: '简短标题，2-16 字。' },
      type: { type: 'string', enum: typeNames, description: '记忆类型，各类型见说明里的类型列表。' },
      scope: { type: 'string', enum: ['global', 'workspace'], description: '新建时必填，通常填 workspace，只对当前项目；用户明说所有项目都适用才填 global，新建时先存进当前项目，用户确认后才提升。update 不用传，不改 scope。' },
      content: { type: 'string', description: '整条正文，替换原来的全部正文；只改几处用 edits。' },
      edits: {
        type: 'array',
        description: '只改正文里的几处，配 update、不和 content 同传。按顺序应用，任一处对不上整次都不写；没传的字段保留原值。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            oldString: { type: 'string', required: true, description: '要替换的原文，从当前正文原样摘取，默认只能命中一处。' },
            newString: { type: 'string', required: true, description: '换成的文字；删掉这段填空字符串。' },
            replaceAll: { type: 'boolean', description: 'true 时替换 oldString 的每一处。' },
          },
        },
      },
      summary: { type: 'string', description: '一句话说清这条讲什么，显示在索引里，不复述 name，不堆关键词。' },
      tags: { type: 'array', items: { type: 'string' }, description: '以后可能拿来搜它、但正文、name、summary 里都没有的词：同义词、中英文别名、缩写。用 content 重写时不传就清空。' },
      sourceMode: { type: 'string', enum: ['user-explicit', 'user-behavior', 'environment-observed', 'agent-inferred', 'agent-action-confirmed'], required: true, description: '信息从哪来，决定置信度上限。user-explicit：用户明说的。agent-action-confirmed：你做的事经用户确认有效或被采纳。user-behavior：用户反复做出的同类动作。environment-observed：从文件、命令输出、配置里直接读到的。agent-inferred：中间有一步是你推出来的。这一轮不是用户本人发起的（定时任务、别的 agent 发来）时，只能填 environment-observed 或 agent-inferred。' },
      confidence: { type: 'number', description: '0 到 1，0.9 表示确定，0.5 表示推测。不填按 sourceMode 的上限，超过上限按上限算；补证时只升不降。' },
      supersedes: { type: 'array', items: { type: 'string' }, description: 'create 时用：被这条整个接替的旧记忆 id，同一作用域里的随即失效，不再带入，也搜不到。有 id 找不到时整条不保存；update 时传了，这个字段只留传入 id 里实际接替上的和原有、仍失效的。' },
      factTime: { type: 'string', description: '这件事发生或成立的时间：YYYY、YYYY-MM、YYYY-MM-DD 或带时刻的 ISO 8601，按用户说的精度写，没说不填。不影响带入和检索。update 传 "" 清除。' },
      validFrom: { type: 'string', description: `生效起始，本机时间，用户说了从什么时候开始才填。写 "${VALIDITY_FORMAT}"，没说时刻只写 "${VALIDITY_DATE_FORMAT}"。到点前不带入、也搜不到。` },
      validTo: { type: 'string', description: `失效截止，本机时间，用户给了截止时间或信息本身有确定到期日才填。格式同 validFrom，截止在今天的要写时刻。过了截止就不带入、也搜不到。update 时随 content 或 edits 一起传，传 "" 清除。` },
      allowSecret: { type: 'boolean', description: '疑似密钥被拦下、用户确认不是密钥后，带 true 重发。' },
      force: { type: 'boolean', description: '只用于 create：被判成和已有记忆几乎一样、确认是另一件事后，带 true 重发。' },
      related: { type: 'array', items: { type: 'string' }, description: `相关记忆的 id，追加在已有的后面，每条最多 ${LINKS_PER_KIND_MAX} 个。项目记忆能指向本项目和全局记忆，全局记忆只能指向全局记忆。` },
      premises: { type: 'array', items: { type: 'string' }, description: '这条内容依赖的前提在哪些记忆里，填它们的 id：插件记下它们当时的内容，前提以后变了能看出来。其余同 related。' },
      ...options.allowMessageRef ? { messageRef: { type: 'string', description: SAVE_MESSAGE_REF_DESCRIPTION } } : {},
      confirmGlobal: { type: 'string', description: '改全局记忆被拦下时，原样填提示给的确认码。' },
    },
    output: {
      schema: { type: 'json' },
      render: (args, value) => [{ type: 'text', text: renderSaveResult(value as unknown as PipelineResult, args, { allowMessageRef: options.allowMessageRef }) }],
    },
    execute: async (args, exec) => toToolOutput(await executeSave(args, exec, deps)),
  })
}
