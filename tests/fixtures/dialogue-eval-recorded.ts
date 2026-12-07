import type { DialogueEvalQuery } from './dialogue-eval.ts'

/**
 * 对话模型拿到本插件的工具定义和检索引导、只看到用户这一句问题时，第一步写出的检索调用；
 * 每道整句题思考开、关各录三次，共六条。一条调用只留检索的查询和来源（模型没写来源的不写），
 * 一次都没调检索的记成空的 searches。评测脚本用它们代替手写整句，量这两类题在真实用法下的读数。
 */
export interface RecordedCall {
  questionId: string
  searches: readonly { query: string; source?: 'memory' | 'dialogue' | 'both' }[]
}

/** 六十条调用，顺序照录制先后；同一道题内的先后决定录下的查询的序号。 */
export const DIALOGUE_EVAL_RECORDED_CALLS: readonly RecordedCall[] = [
  { questionId: 'before-anchor-1', searches: [{ query: '服务端命名 保留旧字段', source: 'both' }, { query: 'naming backward compatibility legacy field server', source: 'both' }] },
  { questionId: 'before-anchor-1', searches: [{ query: '服务端命名 保留旧字段', source: 'both' }, { query: '字段命名 兼容 旧字段', source: 'both' }] },
  { questionId: 'before-anchor-1', searches: [{ query: '服务端 命名 保留 旧字段', source: 'both' }, { query: 'server naming legacy field backwards compatibility', source: 'both' }] },
  { questionId: 'before-anchor-1', searches: [{ query: '服务端命名 保留旧字段', source: 'both' }, { query: '旧字段 兼容 命名 原因', source: 'both' }] },
  { questionId: 'before-anchor-2', searches: [{ query: '地图标记偏移 原因', source: 'both' }, { query: 'marker offset map coordinate', source: 'both' }] },
  { questionId: 'before-anchor-1', searches: [{ query: '服务端 命名 旧字段 保留' }, { query: '字段命名 server legacy field' }] },
  { questionId: 'before-anchor-1', searches: [{ query: '服务端命名 旧字段 保留' }, { query: '命名 兼容 遗留字段' }] },
  { questionId: 'before-anchor-2', searches: [{ query: '地图标记偏移 原因', source: 'both' }, { query: '地图 marker 偏移 offset 坐标', source: 'both' }] },
  { questionId: 'before-anchor-2', searches: [{ query: '地图标记偏移 原因', source: 'both' }, { query: '地图标记偏移', source: 'both' }] },
  { questionId: 'before-anchor-2', searches: [{ query: '地图标记偏移 原因', source: 'both' }, { query: 'marker offset 坐标偏移 地图', source: 'both' }] },
  { questionId: 'before-anchor-2', searches: [{ query: '地图标记偏移 原因', source: 'both' }, { query: 'marker offset map', source: 'both' }] },
  { questionId: 'before-anchor-2', searches: [{ query: '地图标记偏移 原因', source: 'both' }, { query: 'marker offset map', source: 'both' }] },
  { questionId: 'before-anchor-3', searches: [{ query: '报表 空行 保留', source: 'both' }, { query: '空行 报表 为什么', source: 'dialogue' }] },
  { questionId: 'before-anchor-3', searches: [{ query: '报表 空行', source: 'both' }, { query: '报表保留空行 原因', source: 'dialogue' }] },
  { questionId: 'before-anchor-3', searches: [{ query: '报表 空行 保留', source: 'both' }, { query: 'empty rows report', source: 'both' }] },
  { questionId: 'before-anchor-3', searches: [{ query: '报表 空行', source: 'both' }, { query: '保留空行 原因', source: 'both' }] },
  { questionId: 'before-anchor-3', searches: [{ query: '报表 空行 保留', source: 'both' }, { query: '报表 空行', source: 'dialogue' }] },
  { questionId: 'before-anchor-4', searches: [{ query: '聚餐 靠门 座位', source: 'both' }, { query: '聚餐 不要靠门', source: 'dialogue' }] },
  { questionId: 'before-anchor-4', searches: [{ query: '聚餐 靠门 座位', source: 'both' }, { query: '聚餐 不要 靠门 位置 风水', source: 'dialogue' }] },
  { questionId: 'before-anchor-3', searches: [{ query: '报表 空行 保留', source: 'both' }, { query: '空行 报表 保留 原因', source: 'memory' }] },
  { questionId: 'before-anchor-4', searches: [{ query: '聚餐 靠门', source: 'both' }, { query: '座位 门口 饭局', source: 'both' }] },
  { questionId: 'before-anchor-4', searches: [{ query: '聚餐 靠门 座位' }, { query: '聚餐不要靠门 原因', source: 'both' }] },
  { questionId: 'before-anchor-4', searches: [{ query: '聚餐 靠门 座位', source: 'both' }, { query: '聚餐座位 不要坐门口 为什么', source: 'both' }] },
  { questionId: 'before-anchor-4', searches: [{ query: '聚餐 不要靠门', source: 'both' }, { query: '饭局 座位 门 风水', source: 'both' }] },
  { questionId: 'before-anchor-5', searches: [{ query: '睡前 不听 节目', source: 'both' }, { query: '睡前 播客 音乐 睡眠', source: 'both' }] },
  { questionId: 'before-anchor-5', searches: [{ query: '睡前 不听节目', source: 'both' }, { query: '睡前 听节目 习惯', source: 'both' }] },
  { questionId: 'before-anchor-5', searches: [{ query: '睡前 听节目', source: 'both' }, { query: '睡前 节目 不听 原因', source: 'both' }] },
  { questionId: 'before-anchor-5', searches: [{ query: '睡前 不听 节目' }] },
  { questionId: 'before-anchor-5', searches: [{ query: '睡前 不听节目', source: 'both' }, { query: '睡觉 听播客 节目', source: 'both' }] },
  { questionId: 'before-anchor-5', searches: [{ query: '睡前 不听节目', source: 'both' }, { query: '睡前听节目 睡眠', source: 'both' }] },
  { questionId: 'paraphrase-1', searches: [{ query: '导出 断点 续传 漏行', source: 'both' }, { query: 'export resume missing rows offset', source: 'both' }] },
  { questionId: 'paraphrase-1', searches: [{ query: '导出 中断 续 漏行', source: 'both' }, { query: 'export resume skip lines missing rows', source: 'both' }] },
  { questionId: 'paraphrase-1', searches: [{ query: '导出 断点续传 漏行', source: 'both' }, { query: 'export resume missing rows checkpoint', source: 'both' }] },
  { questionId: 'paraphrase-1', searches: [{ query: '导出 断线 重连 漏行', source: 'both' }, { query: 'export resume reconnect missing rows', source: 'both' }] },
  { questionId: 'paraphrase-1', searches: [{ query: '导出 断点续传 漏行', source: 'both' }, { query: 'export resume missing rows offset', source: 'both' }] },
  { questionId: 'paraphrase-2', searches: [{ query: '删除 淘汰 最近看过 内容', source: 'both' }, { query: 'LRU 缓存 淘汰策略', source: 'both' }] },
  { questionId: 'paraphrase-2', searches: [{ query: '刚看过的内容 先删掉 淘汰 缓存', source: 'both' }, { query: 'LRU 内存 清理 保留 最近使用', source: 'both' }] },
  { questionId: 'paraphrase-2', searches: [{ query: '缓存 淘汰 LRU 最近使用', source: 'both' }, { query: '删除 内容 清理 保留最近', source: 'both' }] },
  { questionId: 'paraphrase-2', searches: [{ query: '刚看过的内容 不会被先删掉', source: 'both' }, { query: '淘汰 删除 策略 最近访问 LRU', source: 'both' }] },
  { questionId: 'paraphrase-2', searches: [{ query: '刚看过 内容 先删掉 淘汰 顺序', source: 'both' }, { query: '缓存 淘汰策略 LRU', source: 'both' }] },
  { questionId: 'paraphrase-3', searches: [{ query: '填错 重填 表单', source: 'both' }, { query: '填表 内容 修改 重新填写', source: 'both' }] },
  { questionId: 'paraphrase-3', searches: [{ query: '填错 重填 表单', source: 'both' }, { query: '填错 重新填写 提交', source: 'both' }] },
  { questionId: 'paraphrase-3', searches: [{ query: '填错 重填', source: 'both' }, { query: '表单 填写 修改', source: 'both' }] },
  { questionId: 'paraphrase-3', searches: [{ query: '填错 重填 表单' }, { query: '填写 错误 提交 重新填写' }] },
  { questionId: 'paraphrase-1', searches: [] },
  { questionId: 'paraphrase-3', searches: [{ query: '填错 重填 表单' }, { query: '填写 改错 重新填写 是否保留已填内容' }] },
  { questionId: 'paraphrase-3', searches: [{ query: '填错 重填 表单', source: 'both' }, { query: '填写 表单 提交 修改', source: 'both' }] },
  { questionId: 'paraphrase-4', searches: [{ query: '垫子 充气 瘪', source: 'both' }, { query: '床垫 漏气', source: 'both' }] },
  { questionId: 'paraphrase-4', searches: [{ query: '垫子 瘪 漏气', source: 'both' }, { query: '充气垫 睡垫 买', source: 'both' }] },
  { questionId: 'paraphrase-4', searches: [{ query: '垫子 瘪 漏气', source: 'both' }, { query: '垫子 购买', source: 'both' }] },
  { questionId: 'paraphrase-2', searches: [] },
  { questionId: 'paraphrase-5', searches: [{ query: '约朋友 短路线 散步 路线', source: 'both' }, { query: '朋友 见面 路程 距离 短', source: 'both' }] },
  { questionId: 'paraphrase-5', searches: [{ query: '约朋友 短路线 徒步', source: 'both' }, { query: '朋友 爬山 路线 短', source: 'both' }] },
  { questionId: 'paraphrase-4', searches: [] },
  { questionId: 'paraphrase-4', searches: [] },
  { questionId: 'paraphrase-4', searches: [] },
  { questionId: 'paraphrase-5', searches: [{ query: '约朋友 短路线', source: 'both' }, { query: '朋友 路线 选择 散步 爬山', source: 'both' }] },
  { questionId: 'paraphrase-5', searches: [{ query: '短路线 约朋友 爬山 短', source: 'both' }, { query: '路线 选择 徒步 同伴', source: 'both' }] },
  { questionId: 'paraphrase-5', searches: [{ query: '短路线 徒步 约朋友', source: 'both' }, { query: '路线 偏好 不喜欢长距离', source: 'both' }] },
  { questionId: 'paraphrase-5', searches: [] },
]

/** 整句两类：主读数来自录下的查询，题库里的手写整句只作对照。 */
export const isSentenceQuestion = (q: Pick<DialogueEvalQuery, 'category'>) => q.category === 'before-anchor' || q.category === 'paraphrase'

/** 一次调用里实际查了原话的查询：来源为 memory 的不经原话路径，剔掉。 */
const dialogueSearchesOf = (call: RecordedCall) => call.searches.filter(s => s.source !== 'memory').map(s => s.query)

/**
 * 主集合：关键词题照旧，整句题换成录下的查询；同一道题下文字完全相同的查询只算一题，
 * 题号为「原题号/r序号」，序号按首次出现的先后从 1 起，类别、答案和锚沿用原题。手写整句本身不进主集合。
 */
export function mainSetOf(queries: readonly DialogueEvalQuery[], calls: readonly RecordedCall[]): DialogueEvalQuery[] {
  return queries.flatMap(q => isSentenceQuestion(q)
    ? [...new Set(calls.filter(call => call.questionId === q.id).flatMap(dialogueSearchesOf))].map((query, i) => ({ ...q, id: `${q.id}/r${i + 1}`, query }))
    : [q])
}

/**
 * 一道题的按次读数：一条调用里只要有一条查了原话的查询给出答案，这条调用算给出。
 * 没调检索的（noSearch）和只查记忆的（memoryOnly）不进分母；isGiven 只会被问到查了原话的查询。
 */
export function perCallOf(calls: readonly RecordedCall[], questionId: string, isGiven: (query: string) => boolean) {
  const own = calls.filter(call => call.questionId === questionId)
  const searched = own.filter(call => call.searches.length > 0)
  const dialogueCalls = searched.map(dialogueSearchesOf).filter(queries => queries.length > 0)
  return { calls: own.length, noSearch: own.length - searched.length, memoryOnly: searched.length - dialogueCalls.length,
    denominator: dialogueCalls.length, given: dialogueCalls.filter(queries => queries.some(isGiven)).length }
}
