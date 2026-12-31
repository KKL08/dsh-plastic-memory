import { executeSearch, renderSearchResult, type SearchArgs, type SearchToolDeps } from '../tools/search.ts'
import { defineMemoryTool } from './tool-definition.ts'
import type { TypeRegistry } from '../type-registry.ts'
import { SEARCH_SOURCES } from '../contract-codes.ts'
import { SEARCH_ROLES } from '../search/search-conditions.ts'
import { DIALOGUE_MAX_WINDOWS } from '../search/dialogue-windows.ts'

/**
 * types 的参数说明：固定用法 + 当前场景的类型列表。类型可配置，名字全从类型表读；
 * core 类型说「通常」已带入，是因为严格上限模式下可能被省略。
 */
function describeTypes(registry: TypeRegistry): string {
  const list = registry.all().map(t => t.recall === 'core' ? `${t.name}（${t.label}，通常已在开头带入）` : `${t.name}（${t.label}）`)
  return `按类型筛选，不填查全部。只给 types 时按置信度和最近确认时间列出。别的场景和已退役类型的名字也能用。当前场景的类型：${list.join('、')}`
}

/**
 * memory_search 的 source 参数：这次查哪里，缺省跟随设置。工具形状不随设置变：设置是只查记忆时参数仍在，
 * 传了 dialogue 或 both 就照常查记忆并附一句说明。按配置决定是否执行原话检索。
 */
export const SEARCH_SOURCE_PARAMETER = {
  type: 'string',
  enum: [...SEARCH_SOURCES],
  description: '查哪里，缺省跟随用户设置。memory 只查记忆，dialogue 只查原话，both 都查。',
} as const

/** 按主题浏览与主题内关键词检索的工具说明。 */
export const SEARCH_TOPIC_DESCRIPTION = '- 按主题：只给 topic 列出这个主题的记忆，配 query 在主题内查；topic 传 * 列出全部主题。'
/** 主题参数只选记忆，兼容曾用名。 */
export const SEARCH_TOPIC_PARAMETER = { type: 'string', description: '主题名或曾用名；传「未整理」看没归主题的记忆，传 * 列出全部主题。只查记忆。' } as const
/** 分页起点以结果给出的 offset 为准。 */
export const SEARCH_OFFSET_PARAMETER = { type: 'number', description: '跳过前面多少条，缺省 0，下一页的 offset 结果里会给。原话不翻页。' } as const

/** memory_search 的定义，执行逻辑在 tools/search.ts。types 说明在创建时从类型表生成，类型配置热更新后由 hosts/dsh/apply.ts 重注册。 */
export function searchDefinition(deps: SearchToolDeps) {
  return defineMemoryTool({
    name: 'memory_search',
    isGated: false,
    description: [
      '查长期记忆（本项目和全局）和本项目过往对话的原话。找记忆用这个工具，代码和项目文件用 grep：记忆目录里混着已删除和别的项目的记忆，grep 也不排序。',
      '',
      '几种查法：',
      '- 关键词：query 填关键词，按相关性返回。',
      '- 取一条的当前全文：query 填它的 id，source 传 memory。',
      '- 看历史：id 配 history: true 列出版本，id 配 version 读某一版。',
      '- 按类型列出：只给 types。',
      SEARCH_TOPIC_DESCRIPTION,
      '',
      '查询写法：',
      '- 写要找的那段内容里会一起出现的几个词，空格分开；版本号、路径可以原样写。记忆和原话共用一个查询。',
      '- 中英文写法不互通，混在一个查询里只算部分命中。记忆和原话的说法可能和用户不同：索引里的说法、用户这次的说法、意思相近的写法、另一种语言，各搜一次。',
      '- 原话里代码标识符的写法互通：getUserName、get_user_name、getusername 搜任一种都能找到另外两种；只写其中一截也能找到。',
      '- 搜几次、什么时候停，看结果是否已经回答了问题。',
      '',
      '原话：',
      '- 当前上下文里还看得到的消息不在结果里。',
      '- 原话照当时的原文给，可能含密钥等敏感内容。',
      '- 结果里每条消息带引用，memory_source 带上引用能读整条和前后各一轮。',
      '- 原话不翻页；结果里写着会接着给时，原样带上 query 再搜一次。连着搜原话有次数上限。',
    ].join('\n'),
    parameters: {
      source: SEARCH_SOURCE_PARAMETER,
      topic: SEARCH_TOPIC_PARAMETER,
      offset: SEARCH_OFFSET_PARAMETER,
      id: { type: 'string', description: '记忆 id，配 history 或 version 用。' },
      history: { type: 'boolean', description: '配 id 设为 true，列出历史版本，新的在前。' },
      version: { type: 'string', description: '配 id 读一版全文，填 history 列出的版本标识。' },
      query: { type: 'string', description: '空格分隔的关键词，比对记忆的名称、摘要、标签、正文、主题名，以及状态变化时记下的旧说法。填记忆 id 时取它的当前全文。' },
      types: { type: 'array', items: { type: 'string' }, description: describeTypes(deps.registry) },
      scope: { type: 'string', enum: ['global', 'workspace', 'all-visible'], description: '缺省 all-visible，即全局加当前项目。' },
      limit: { type: 'number', description: `记忆每页最多几条，缺省 10，最大 50。原话一次最多 ${DIALOGUE_MAX_WINDOWS} 组，不归它管。` },
      match: { type: 'string', enum: ['any', 'all'], description: '缺省 any，返回全部命中，按命中程度排；all 只要含全部关键词的记忆。' },
      after: { type: 'string', description: '只看这个时间起的记忆和原话，配 query 用。可填日期 2026-12-24、带时刻的 2026-12-24 15:00，或往回算的 24h、7d、2w。' },
      before: { type: 'string', description: '只看这个时间之前的记忆和原话，配 query 用。可填 2026-12-31、2026-12-31 15:00、24h、7d、2w。' },
      role: { type: 'string', enum: [...SEARCH_ROLES], description: '只看谁说的原话，配 query 用。可填 user（用户）、assistant（助手）。' },
    },
    execute: (args: SearchArgs, call) => executeSearch(args, call, deps),
    render: result => renderSearchResult(result),
  })
}
