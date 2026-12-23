/**
 * LongMemEval-S 评测：模型看问题写 memory_search 调用，插件在这道题的对话里检索，模型读检索结果答题，裁判照官方模板判分。
 * 各步分开跑，逐题追加到输出目录，中断后重跑会跳过已完成的题。用法见同目录 README.md。
 *
 *   node scripts/benchmark/retrieval/longmemeval/run.ts <step> --data <longmemeval_s_cleaned.json> --out <dir> [--ids a,b,c] [--concurrency n] [--keyword-only]
 */
import { existsSync, readFileSync } from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { embeddingInput } from '../../../../src/vector/embedding.ts'
import { deepseekChat, openaiJudge, requireKey, type ToolCall } from './clients.ts'
import { evidenceSessions, isAbstention, loadDataset, type LongMemEvalItem } from './dataset.ts'
import { GivenSegments, searchIn, segmentTexts, withLibrary, type Library } from './library.ts'
import { accuracy, budgetPerCall, retrievalSummary } from './metrics.ts'
import { answerPrompt, judgePrompt, judgeLabel, queryRequest } from './prompts.ts'
import { VectorCache } from './vectors.ts'

// 检索结果里的日期按 UTC 显示，和数据集的时间一致
process.env.TZ = 'UTC'

/** 每题给模型的原话总量（token），平分给这一题的各条检索调用。 */
const DIALOGUE_TOKENS = 20_000
/** 宿主裁剪工具结果的阈值（字符）：按原话总量放开，同一题的各次检索用同一个值。 */
const PRUNER_CHARS = DIALOGUE_TOKENS * 6 + 4000
/** 插件的向量一路有时限，没赶上时整题重跑，最多几次。 */
const VECTOR_ATTEMPTS = 3
const STEPS = ['query', 'vectors', 'search', 'answer', 'judge', 'score'] as const

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string' }, out: { type: 'string' }, ids: { type: 'string' }, concurrency: { type: 'string', default: '16' }, 'keyword-only': { type: 'boolean', default: false },
} })
const [step] = positionals
if (step === undefined || values.data === undefined || values.out === undefined || !(step === 'all' || (STEPS as readonly string[]).includes(step))) {
  throw new Error(`用法：node scripts/benchmark/retrieval/longmemeval/run.ts <${[...STEPS, 'all'].join('|')}> --data <数据文件> --out <输出目录> [--ids a,b,c] [--concurrency n] [--keyword-only]`)
}
const out = values.out
const concurrency = Number(values.concurrency)
if (!Number.isInteger(concurrency) || concurrency <= 0) throw new Error('--concurrency 要是正整数')
const keywordOnly = values['keyword-only']
const ids = values.ids?.split(',')
const items = (await loadDataset(values.data)).filter(item => ids === undefined || ids.includes(item.question_id))
await mkdir(out, { recursive: true })

interface QueryRow { questionId: string; calls: ToolCall[]; usage: { inputTokens: number; outputTokens: number } }
interface SearchRow { questionId: string; keywordOnly: boolean; texts: string[]; rankings: string[][] }
interface AnswerRow { questionId: string; answer: string; usage: { inputTokens: number; outputTokens: number } }
interface JudgeRow { questionId: string; reply: string; isCorrect: boolean }

/** 读一步的产出，按题号取最后一行。 */
function rows<T extends { questionId: string }>(name: string): Map<string, T> {
  const file = join(out, `${name}.jsonl`)
  if (!existsSync(file)) return new Map()
  const parsed = readFileSync(file, 'utf8').split('\n').filter(line => line !== '').flatMap(line => {
    try {
      return [JSON.parse(line) as T]
    } catch {
      // 进程中途被杀会留下写了一半的行：跳过，这题重跑
      console.error(`${name}.jsonl 有一行不完整，已跳过`)
      return []
    }
  })
  return new Map(parsed.map(row => [row.questionId, row]))
}
const save = (name: string, row: object) => appendFile(join(out, `${name}.jsonl`), JSON.stringify(row) + '\n')

/** 并发跑一批题。单题出错只记下，其余照跑；有出错的题时这一步以失败结束，重跑会再试这些题。 */
async function each(name: string, list: readonly LongMemEvalItem[], workers: number, run: (item: LongMemEvalItem) => Promise<void>): Promise<void> {
  const queue = [...list]
  let done = 0
  const failed: string[] = []
  await Promise.all(Array.from({ length: workers }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      try {
        await run(item)
      } catch (error) {
        failed.push(item.question_id)
        console.error(`${name} ${item.question_id}：${(error as Error).message}`)
      }
      if (++done % 50 === 0) console.log(`${name} ${done}/${list.length}`)
    }
  }))
  console.log(`${name}：完成 ${list.length - failed.length}/${list.length}`)
  if (failed.length > 0) throw new Error(`${name}：${failed.length} 题出错，重跑这一步会再试这些题`)
}

/** 前一步要先跑完：缺哪题就报错。 */
function need<T>(done: Map<string, T>, name: string, item: LongMemEvalItem): T {
  const row = done.get(item.question_id)
  if (row === undefined) throw new Error(`还没有 ${name} 步骤的结果`)
  return row
}

const memorySearchQueries = (calls: readonly ToolCall[]) => calls.flatMap(call => {
  if (call.name !== 'memory_search') return []
  try {
    const { query } = JSON.parse(call.arguments) as { query?: unknown }
    return typeof query === 'string' && query.trim() !== '' ? [query] : []
  } catch {
    return []
  }
})

/** 依次执行一题的工具调用，同一题共用一份全文账本；交回每条调用给模型的文字和每次检索的会话排名。 */
async function execute(library: Library, calls: readonly ToolCall[]) {
  const given = new GivenSegments()
  const settings = { dialogueTokens: budgetPerCall(DIALOGUE_TOKENS, calls.length), prunerChars: PRUNER_CHARS, given }
  const texts: string[] = []
  const rankings: string[][] = []
  let isVectorDropped = false
  for (const call of calls) {
    if (call.name !== 'memory_search') { texts.push(`没有这个工具：${call.name}`); continue }
    let args: unknown
    try { args = JSON.parse(call.arguments) } catch { args = undefined }
    if (typeof args !== 'object' || args === null) { texts.push('参数不是合法的 JSON。'); continue }
    try {
      const searched = await searchIn(library, args as Record<string, unknown>, settings)
      texts.push(searched.text)
      rankings.push(searched.sessions)
      isVectorDropped ||= searched.isVectorDropped
    } catch (error) {
      // 参数不合工具定义：宿主把错误文字交回模型
      if (error instanceof Error && error.name === 'ToolArgsError') texts.push(error.message)
      else throw error
    }
  }
  return { texts, rankings, isVectorDropped }
}

const run: Record<(typeof STEPS)[number], () => Promise<void>> = {
  async query() {
    const done = rows<QueryRow>('query'), key = requireKey('DEEPSEEK_API_KEY')
    await each('query', items.filter(item => !done.has(item.question_id)), concurrency, async item => {
      const reply = await deepseekChat(key, queryRequest(item.question, item.question_date))
      await save('query', { questionId: item.question_id, calls: reply.toolCalls, usage: reply.usage })
    })
  },

  // 取插件会发给嵌入接口的全部文字：库里的原话段和模型写的查询
  async vectors() {
    const done = rows<{ questionId: string }>('vectors'), written = rows<QueryRow>('query'), key = requireKey('OPENAI_API_KEY'), cache = new VectorCache(out)
    try {
      await each('vectors', items.filter(item => !done.has(item.question_id)), concurrency, async item => {
        const queries = memorySearchQueries(need(written, 'query', item).calls).map(query => embeddingInput(query).text)
        const segments = await withLibrary(item, undefined, async library => segmentTexts(library.env))
        const { texts, tokens } = await cache.fill(key, [...segments, ...queries])
        await save('vectors', { questionId: item.question_id, texts: segments.length + queries.length, newTexts: texts, tokens })
      })
    } finally {
      cache.close()
    }
  },

  // 插件的向量一路有时限，一题一题跑，免得几题同时检索互相拖慢
  async search() {
    const done = rows<SearchRow>('search'), queries = rows<QueryRow>('query')
    if ([...done.values()].some(row => row.keywordOnly !== keywordOnly)) throw new Error(`这个输出目录的检索${keywordOnly ? '开了' : '没开'}向量，换一个输出目录`)
    const cache = keywordOnly ? undefined : new VectorCache(out)
    try {
      await each('search', items.filter(item => !done.has(item.question_id)), 1, async item => {
        const { calls } = need(queries, 'query', item)
        for (let attempt = 1; ; attempt++) {
          const result = await withLibrary(item, cache, library => execute(library, calls))
          if (!result.isVectorDropped) {
            await save('search', { questionId: item.question_id, keywordOnly, texts: result.texts, rankings: result.rankings })
            return
          }
          if (attempt === VECTOR_ATTEMPTS) throw new Error(`${VECTOR_ATTEMPTS} 次都没赶上向量一路的时限，请在机器空闲时重跑`)
        }
      })
    } finally {
      cache?.close()
    }
  },

  async answer() {
    const done = rows<AnswerRow>('answer'), searched = rows<SearchRow>('search'), key = requireKey('DEEPSEEK_API_KEY')
    await each('answer', items.filter(item => !done.has(item.question_id)), concurrency, async item => {
      const { texts } = need(searched, 'search', item)
      const reply = await deepseekChat(key, { messages: [{ role: 'user', content: answerPrompt(texts.join('\n\n'), item.question_date, item.question) }] })
      const answer = reply.content.trim()
      if (answer === '') throw new Error('回答是空的')
      await save('answer', { questionId: item.question_id, answer, usage: reply.usage })
    })
  },

  async judge() {
    const done = rows<JudgeRow>('judge'), answers = rows<AnswerRow>('answer'), key = requireKey('OPENAI_API_KEY')
    await each('judge', items.filter(item => !done.has(item.question_id)), concurrency, async item => {
      const { answer } = need(answers, 'answer', item)
      const reply = await openaiJudge(key, judgePrompt({ questionType: item.question_type, question: item.question, answer: item.answer, response: answer, isAbstention: isAbstention(item.question_id) }))
      await save('judge', { questionId: item.question_id, reply, isCorrect: judgeLabel(reply) })
    })
  },

  // 没有结果的题按没中、答错算，开头先列出缺了几题
  async score() {
    const searched = rows<SearchRow>('search'), judged = rows<JudgeRow>('judge')
    const missing = (done: Map<string, unknown>) => items.filter(item => !done.has(item.question_id)).length
    const gaps = [`search 缺 ${missing(searched)} 题`, judged.size === 0 ? '' : `judge 缺 ${missing(judged)} 题`].filter(gap => gap !== '' && !gap.includes(' 0 题'))
    if (gaps.length > 0) console.log(`注意：${gaps.join('，')}，下面的分数按没中、答错算`)
    const answerable = items.filter(item => !isAbstention(item.question_id))
    const retrieval = retrievalSummary(answerable.map(item => ({ rankings: searched.get(item.question_id)?.rankings, evidence: evidenceSessions(item) })), [1, 3, 5, 10])
    const percent = (count: number, total: number) => `${count}/${total} (${(count / total * 100).toFixed(1)}%)`
    const mode = [...searched.values()].some(row => row.keywordOnly) ? '只用关键词' : '关键词加向量'
    console.log(`检索（${mode}，每题全部查询合起来算，${retrieval.questions} 道有答案的题）`)
    console.log('  k       Recall Any@k        Recall All@k')
    for (const k of [1, 3, 5, 10]) console.log(`  ${String(k).padEnd(8)}${percent(retrieval.hit[k]!, retrieval.questions).padEnd(20)}${k < 5 ? '' : percent(retrieval.all[k]!, retrieval.questions)}`)
    if (judged.size === 0) return
    const isCorrect = (item: LongMemEvalItem) => judged.get(item.question_id)?.isCorrect === true
    const line = (name: string, list: readonly LongMemEvalItem[]) => {
      if (list.length === 0) return
      const result = accuracy(list.filter(isCorrect).length, list.length)
      console.log(`  ${name}：${percent(result.correct, result.total)}，95% 区间 ${(result.low * 100).toFixed(1)}%–${(result.high * 100).toFixed(1)}%`)
    }
    console.log('答题（各题型含该题型的拒答题）')
    line('全部', items)
    for (const type of new Set(items.map(item => item.question_type))) line(type, items.filter(item => item.question_type === type))
    line('拒答题', items.filter(item => isAbstention(item.question_id)))
  },
}

// all 里某一步有题出错时接着跑后面的步骤，其余题照常出结果；最后以失败结束，重跑会补上出错的题
let failed = false
for (const name of step === 'all' ? STEPS.filter(name => !(keywordOnly && name === 'vectors')) : [step as (typeof STEPS)[number]]) {
  try {
    await run[name]()
  } catch (error) {
    if (step !== 'all') throw error
    console.error((error as Error).message)
    failed = true
  }
}
if (failed) process.exitCode = 1
