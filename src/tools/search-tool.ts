import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { executeSearch, renderSearchResult, type SearchToolDeps } from './search.ts'
import { toToolOutput } from './output.ts'
import type { TypeRegistry } from '../type-registry.ts'
import { SEARCH_SOURCES } from '../contract-codes.ts'
import { DIALOGUE_NO_HIT, DIALOGUE_SECTION_HEADING, MEMORY_SECTION_HEADING } from '../search/dialogue-format.ts'
import { DIALOGUE_MAX_WINDOWS } from '../search/dialogue-windows.ts'

/**
 * types 的参数说明：固定用法 + 当前场景的类型列表。类型可配置，名字全从类型表读；
 * core 类型说「通常」已带入，是因为严格上限模式下可能被省略。
 */
function describeTypes(registry: TypeRegistry): string {
  const list = registry.all().map(t => t.recall === 'core' ? `${t.name}（${t.label}）：通常已整条带入开头的长期记忆` : `${t.name}（${t.label}）`)
  return [
    '按类型筛选，不填查全部类型。',
    'query 留空、只填 types 时列出这几类的记忆，按置信度和最近确认时间排，受 limit 限制，命中更多时结果开头会说明总数。',
    '其他场景和已退役类型的记忆也能按类型名搜到，类型名是开头记忆索引分组标题括号里的英文名。',
    `当前场景的类型：${list.join('；')}`,
  ].join('')
}

/**
 * memory_search 的 source 参数：这次查哪里，缺省跟随设置。工具形状不随设置变：设置是只查记忆时参数仍在，
 * 传了 dialogue 或 both 就照常查记忆并附一句说明。按配置决定是否执行原话检索。
 */
export const SEARCH_SOURCE_PARAMETER = {
  type: 'string',
  enum: [...SEARCH_SOURCES],
  description: '查哪里，缺省跟随用户的设置。memory：只查长期记忆；dialogue：只查本项目过往对话的原话，能找到没记成记忆的内容；both：两者都查。用户设置成只查记忆时，这里填 dialogue 或 both 仍只查记忆，结果开头会说明',
} as const

/** 按主题浏览与主题内关键词检索的工具说明。 */
export const SEARCH_TOPIC_DESCRIPTION = '用 topic 按主题看记忆：只给 topic 时按主题索引的顺序列出这个主题下的记忆，每条带 id、名称、摘要、标签和文件路径，不含正文；同时给 query 时在这个主题里按关键词查。两种用法都用 limit 控制每页条数、offset 翻页。检索结果的头行标出每条记忆所属的主题；不传 topic 时没搜到或命中弱，结果末尾附当下的主题目录。topic 传 * 列出全部主题。'
/** 主题参数只选记忆，兼容曾用名。 */
export const SEARCH_TOPIC_PARAMETER = { type: 'string', description: '主题名或曾用名；传「未整理」看还没归入任何主题的记忆。只传 * 列出范围内的全部主题（名字、条数、说明），不列记忆；同时给了 query 或 types 时按没传 topic 检索。只给 topic 时按主题索引的顺序列出成员，同时给 query 时在这个主题里按关键词查，都用 limit、offset 翻页。只查记忆，source 不传或设为 memory' } as const
/** 分页起点以结果给出的 offset 为准。 */
export const SEARCH_OFFSET_PARAMETER = { type: 'number', description: '跳过前面多少条，填 0 或正整数，缺省 0。关键词检索、按类型列出、按主题浏览和历史列表都可以翻页，结果里会给下一页的 offset；原话不翻页，只查原话时不传，两者都查时第二页起只翻记忆' } as const

/**
 * 把 memory_search 工具接到 dsh 框架上。纯逻辑在 search.ts，不依赖框架包，测试直接测它；
 * 本文件由 typecheck + 真机验证保证。types 说明在创建时从类型表生成，类型配置热更新后由 index.ts 重注册。
 */
export function createSearchTool(deps: SearchToolDeps): ToolDefinition {
  return defineTool({
    name: 'memory_search',
    description: [
      '查长期记忆用这个工具：想知道某件事有没有记过、记的是什么，或按 id 取一条。',
      '范围是本项目和全局记忆。结果按相关性排好，记忆条目里的密钥已遮盖，每条带出处、是否陈旧和记忆文件的绝对路径，要看原文就直接读这个文件；正文给全文或其中一段（节选）。代码和项目文件用 grep 搜；找记忆统一用这个工具：记忆目录里还存着已删除和其他项目的记忆，grep 的结果也不排序。',
      '能查本项目过往对话的原话，能找到没记成记忆的内容。当前上下文里还看得到的消息不在原话结果里。原话照当时的原文给出，可能含密钥等敏感内容。原话检索可用、设置允许扩查且有可用模型时，如果没有一条消息整词齐全（全部关键词都以完整的词出现在这条消息里），会扩查一轮：用模型生成相关的关键词再搜，结果合并进来；扩查出错、超时或给不出关键词时结果里会说明，没有可用模型或没补到新内容时只返回原查询的结果。连着搜原话有次数上限，用完时结果会说明，查记忆不受影响。',
      `排在前面的记忆后面可能附着它出处的原话（看用户的设置）。记忆和原话都查时，结果分${MEMORY_SECTION_HEADING}${DIALOGUE_SECTION_HEADING}两段：其他原话是没附在记忆下面的原话；落在已附原话那一轮里的命中，含全部关键词的（词齐全）并到那条记忆下面，缺词的不另列；消息所在的那一轮是某条记忆的出处时，会注明对应哪条记忆。`,
      '用 id 配 history: true 列出历史版本（新的在前，用 limit 控制每页条数，按结果里给的 offset 翻页）；用 id 配 version 读一版的全文，正文里的密钥已遮盖。要读当前内容，把 id 填进 query。',
      SEARCH_TOPIC_DESCRIPTION,
      '查询写法：',
      '- 查询是空格分隔的关键词，中英文均可，版本号、路径这类原样文字可以直接搜。记忆和原话用同一个查询：写你要找的那段内容里会一起出现的几个词。',
      `- 原话按消息匹配：一条消息含全部关键词算词齐全，分在不同段里也算，不跨消息凑。很长的消息只有开头一部分能搜到，后文可按引用读。没有消息词齐全且关键词不止一个时，放宽成找缺词（含部分关键词）的消息，太常见的词不参与；开头会说明，并列出各词出现在几条消息里、哪些太常见。`,
      '- 几种说法分开搜，每种一次：记忆和原话里的说法可能和用户的不同，开头记忆索引里的说法、用户的原话、你判断意思相近的写法，各用一次查询。',
      '- 中文和英文写法分开匹配：记忆里只有其中一种写法时，两种一起写只算部分命中。先用对话里用的语言写；判断记忆或原话可能用的是另一种语言时，再用那种语言单独搜一次。',
      '- 原话里代码标识符的几种写法可以互查：getUserName、get_user_name、getusername 搜其中任一种都能找到另外两种，写在不带空格的一串代码里的也一样。只写其中一个词（如 user）能找到 getUserName、get_user_name 这类有大小写或下划线分隔的写法，找不到全小写连写的 getusername。',
      '- match 缺省为 any，返回按档位排好的全部命中；设为 all 只返回同时含全部关键词的记忆；有部分命中但没有全命中时，开头会说明并列出各关键词命中几条。',
      '- 想从几个角度找，可以分几次搜，每次一个角度。搜几次、什么时候停，由你根据结果是否已经回答了问题来判断。',
      '',
      '记忆结果：',
      '- 记忆条目里，同时命中全部关键词的排在最前，其次是命中部分关键词的，最后是一个关键词都没命中、只按查询原文的片段字面对上的（比如只在记忆 id 里）。关键词是某个词的一部分也算命中（deploy 能命中 deployment）。',
      '- 不是全命中的结果，头行会注明命中情况：完整对上了哪些关键词，或只对上一部分；排在最后的那种标「仅子串命中」；全命中的不标。',
      '- 没有记忆同时含全部关键词时，开头会说明；排第一的有关键词没完整对上时，还会列出各关键词在范围内命中几条。',
      '- 排第一的对上的查询内容不到一半、或结果都是「仅子串命中」时，开头会提示命中弱，并列出各关键词命中几条。',
      '- 这些说明是参考信号，结果是否已经回答了问题，以你读到的内容为准。',
      '- 开头说明共命中多少条、返回不全时：要更全就按结果里给的 offset 翻下一页，太杂就换更具体的关键词。',
      '- 排在前面的带完整正文；很长的记忆和排在后面的条目可能只给正文的一段（有命中词时取命中词附近），头行会标「节选」和正文总字符数。要全文，用这个工具按 id 查，或读头行末尾的文件。',
      '- 本会话已给过且内容未变的全文可能只给说明句，query 填 id 可再取全文；节选最多三个命中片段，中间用省略标记分隔。',
      '- 本次输出上限取两者中较小的一个：用户设置的检索输出上限，和略低于 DeepSeek Harness 工具结果裁剪阈值的长度。放不下时先省其他原话和可省的说明，再从排在后面的条目起改为节选、只给头行，最后把条目移到下一页；本次输出上限越低，越多条目只给节选或头行，结果开头会说明这次省了什么、怎么取回。按 id 查的那条照给全文。裁剪阈值把本次输出上限压得偏低时，memory_health 会列出调阈值的建议。',
      '',
      '原话结果：',
      '- 按相关性排：初查时整词齐全的在前，其次词齐全，最后缺词；相关记忆和扩查也影响先后。',
      `- ${DIALOGUE_SECTION_HEADING}按组给出，组数有上限；挨着的命中合成一组，组内按对话顺序；有余量时附前后各一条消息的开头。`,
      '- 命中消息通常给含关键词的段，也可能给开头一段，后面标出命中的词；没给全的标「节选」和共几段。',
      `- ${DIALOGUE_SECTION_HEADING}每条消息带引用，memory_source 用它能展开这条消息和前后各一轮，长消息可接着读。`,
      '- 总量受用户设的上限约束，先装命中再装背景；没装下的命中末尾报条数。',
      '- 本会话给过全文且没变的段从略，命中段都给过的消息不占组数，末尾一行列出它们的引用，多了只列前几个并报其余几个没列出；压缩上下文后重新给。',
      `- 对话记录库完整又没有命中时才写「${DIALOGUE_NO_HIT}」，不完整时开头会说明。`,
    ].join('\n'),
    parameters: {
      source: SEARCH_SOURCE_PARAMETER,
      topic: SEARCH_TOPIC_PARAMETER,
      offset: SEARCH_OFFSET_PARAMETER,
      id: { type: 'string', description: '记忆 id。配 history: true 列历史版本，配 version 读一版；要读当前内容，把 id 填进 query' },
      history: { type: 'boolean', description: '配 id 设为 true 时列历史版本；false 等同未传' },
      version: { type: 'string', description: '配 id 读一版的全文，填列历史（history: true）返回的版本标识，不含 .md 后缀' },
      query: { type: 'string', description: '空格分隔的关键词，中英文均可；比对记忆的名称、摘要、标签和正文，不传 topic 时也比对主题名、曾用名和主题说明，对上的主题列在结果开头。结果里命中情况的标注见工具说明「记忆结果」' },
      types: { type: 'array', items: { type: 'string' }, description: describeTypes(deps.registry) },
      scope: { type: 'string', enum: ['global', 'workspace', 'all-visible'], description: '缺省 all-visible（global + 当前 workspace）' },
      limit: { type: 'number', description: `记忆每页最多返回几条，填正整数，缺省 10，最大 50；命中更多时结果开头会说明总数和下一页的 offset。原话的条数不归它管：原话一次最多 ${DIALOGUE_MAX_WINDOWS} 组，总量由用户设置的上限决定` },
      match: { type: 'string', enum: ['any', 'all'], description: '匹配模式，缺省 any：返回按档位排好的全部命中；all：只返回同时含全部关键词的记忆' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: renderSearchResult(value as unknown as Parameters<typeof renderSearchResult>[0]) }],
    },
    execute: async (args, exec) => toToolOutput(await executeSearch(args, exec, deps)),
  })
}
