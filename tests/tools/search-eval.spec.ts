import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../src/store.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { expandQueryTerms, matchScore } from '../../src/text.ts'
import { RANKING_FIELDS, TIER_ORDER, substringEligible, type SearchTier } from '../../src/search/ranking.ts'
import { defaultJiebaLoader, resetJieba, tokenizerForQuery, type JiebaLoader } from '../../src/search/jieba-segmenter.ts'
import { executeSearch, TERM_HITS_LEAD, type SearchToolDeps } from '../../src/tools/search.ts'
import { WEAK_SEARCH_NOTE_CODES, type SearchNoteCode } from '../../src/contract-codes.ts'
import { fakeExec } from '../helpers/exec.ts'
import {
  BASELINE_ONLY_CATEGORIES, EVAL_CATEGORIES, EVAL_QUERIES, EVAL_RECORDS, NOTE_ONLY_CATEGORIES, PARAPHRASE_KINDS, STRICT_CATEGORIES,
  type EvalQuery,
} from '../fixtures/search-eval.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { briefReport, productionRun, type ProductionRun } from '../../scripts/eval-search.ts'

// 评估集回归（语料与查询见 tests/fixtures/search-eval.ts，逐条对比与调参用 scripts/eval-search.ts）。
// 两层：① 与权重无关的不变量逐条断言；② bigram 与 jieba 两档的 top-1 / top-3 聚合下限，不逐条断言。
// 锚点类（带标点的字面值）例外：逐条断言第一名，不计入聚合下限。
// 换说法类（paraphrase）只记基线：断言查询本身没写成字面能命中、两档都能跑出合法指标，不设分数线。
// 中英双写（bilingual）、长句（long-answerable）与库里没有答案（no-answer、long-no-answer）只评「命中弱」：
// 有答案的看首条对不对、判弱的有几条，没有答案的必须带说明、判弱不少于下限。
// 跑在 FileTable 临时目录上走 executeSearch，与生产同一条路。
// 全部评估查询每档只跑一遍（limit 10 与 50 各一遍，用评估脚本同一个函数），各用例按查询取结果，不每例重跑语料。

const jiebaProbe = await defaultJiebaLoader.importJieba().then(() => undefined, (err: unknown) => err instanceof Error ? err.message : String(err))
if (jiebaProbe !== undefined) console.log(`[search-eval] @node-rs/jieba 不可解析，跳过 jieba 档：${jiebaProbe}`)

/** bigram 档：让 jieba 加载失败（包不存在），查询分词退回二字切分，与可选依赖没装上时一致。 */
const missingJieba: JiebaLoader = {
  async importJieba() { throw Object.assign(new Error('search-eval: bigram 档'), { code: 'ERR_MODULE_NOT_FOUND' }) },
  readMainDictionary() { throw new Error('unreachable') },
}
const useTier = (tier: 'bigram' | 'jieba') => resetJieba(tier === 'bigram' ? missingJieba : undefined)

const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const silent = { warn() {} }
let root: string
let deps: SearchToolDeps
type Tier = 'bigram' | 'jieba'
const runs: Partial<Record<`${Tier}-${10 | 50}`, ProductionRun>> = {}
/** 某档、某 limit 下这条评估查询的返回 id 与说明码（beforeAll 里跑好的）。 */
const ran = (tier: Tier, limit: 10 | 50, q: EvalQuery) => {
  const run = runs[`${tier}-${limit}`]!
  return { ids: run.results.get(q)!, noteCode: run.notes.get(q) }
}

// 语料直接按文件格式写进 global 目录（逐条 store.put 会每次重写索引，全量并行跑时超出钩子时限）；读取仍走 FileTable
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-eval-'))
  await mkdir(join(root, GLOBAL_DIR))
  await Promise.all(EVAL_RECORDS.map(r => writeFile(join(root, GLOBAL_DIR, `${r.id}.md`), encodeRecord(r, {}), 'utf8')))
  const store = new MemoryStore(new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable())
  deps = { store, registry, tokenizer: { log: silent }, host: { contextOf: async () => ({ workspacePath: undefined, session: { id: 's', lastSeq: 1 } }) }}
  for (const tier of jiebaProbe === undefined ? ['bigram', 'jieba'] as const : ['bigram'] as const) {
    for (const limit of [10, 50] as const) runs[`${tier}-${limit}`] = await productionRun(store, tier, limit)
  }
}, 60_000)
afterAll(async () => {
  resetJieba()
  await rm(root, { recursive: true, force: true })
})

const search = (query: string, limit = 10) => executeSearch({ query, limit }, fakeExec(), deps)

/** 与执行器同一条清洗规则（纯数字、单个非 CJK 字符不作 token），用来独立判定每条命中的档位。 */
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const isNoiseTerm = (t: string) => /^\p{N}+$/u.test(t) || ([...t].length === 1 && !CJK_CHAR.test(t))
const byId = new Map(EVAL_RECORDS.map(r => [r.id, r]))

/** 用生产分词器（当前档）独立算出每条记录相对查询的档位；不在任何档返回 undefined。
 * token 命中 = 某字段分词含它，或某字段小写原文以子串含它。 */
async function tierOracle(query: string): Promise<(r: MemoryRecord) => SearchTier | undefined> {
  const tokenize = await tokenizerForQuery(query, { log: silent })
  const tokens = [...new Set(tokenize(query))].filter(t => !isNoiseTerm(t))
  const eligible = substringEligible(tokens)
  const legacy = expandQueryTerms(query)
  return r => {
    const texts = RANKING_FIELDS.map(f => f === 'tags' ? r.tags.join(' ') : r[f])
    const fieldTokens = texts.flatMap(t => tokenize(t))
    const hit = tokens.filter((t, i) => fieldTokens.includes(t) || (eligible[i]! && texts.some(x => x.toLowerCase().includes(t)))).length
    if (hit > 0) return hit === tokens.length ? 'all' : 'partial'
    return matchScore(r, legacy) > 0 ? 'substring' : undefined
  }
}

/** 档位决定说明码属于哪一类：有全命中无码；只有子串档 substring-fallback；有部分命中时按首条覆盖度二选一。 */
const expectedNotes = (tiers: SearchTier[]): readonly (SearchNoteCode | undefined)[] =>
  tiers.length === 0 || tiers.includes('all') ? [undefined] : tiers.includes('partial') ? ['or-fallback', 'low-coverage'] : ['substring-fallback']

describe('评估语料本身', () => {
  it('60 到 100 条、四个字段齐全、正文一百到五百字；查询覆盖全部类别，预期 id 都在语料里', () => {
    expect(EVAL_RECORDS.length).toBeGreaterThanOrEqual(60)
    expect(EVAL_RECORDS.length).toBeLessThanOrEqual(100)
    expect(new Set(EVAL_RECORDS.map(r => r.id)).size).toBe(EVAL_RECORDS.length)
    for (const r of EVAL_RECORDS) {
      expect(r.name.length).toBeGreaterThan(0)
      expect(r.summary.length).toBeGreaterThan(0)
      expect(r.content.length).toBeGreaterThanOrEqual(100)
      expect(r.content.length).toBeLessThanOrEqual(500)
    }
    expect(EVAL_RECORDS.filter(r => r.tags.length > 0).length).toBeGreaterThan(EVAL_RECORDS.length * 0.9)
    expect(new Set(EVAL_QUERIES.map(q => q.category))).toEqual(new Set(EVAL_CATEGORIES))
    for (const q of EVAL_QUERIES) for (const id of q.relevant) expect(byId.has(id)).toBe(true)
  })
})

describe('不变量（与权重无关）', { timeout: 60_000 }, () => {
  it('id 直达：以一条记忆的 id（前后带空白也行）为查询，该条排第一', async () => {
    useTier('bigram')   // id 不含汉字，两档同一分词器
    // 直达是和内容无关的确定路径，抽首、中、尾三条，外加 id 被别条正文提到的那条（提到它的不能排到它前面）
    const mentioned = EVAL_RECORDS.filter(r => EVAL_RECORDS.some(o => o !== r && o.content.includes(r.id))).slice(0, 1)
    const sample = new Set([EVAL_RECORDS[0]!, EVAL_RECORDS[EVAL_RECORDS.length >> 1]!, EVAL_RECORDS[EVAL_RECORDS.length - 1]!, ...mentioned])
    for (const r of sample) {
      expect((await search(` ${r.id} `, 3)).hits[0]?.id).toBe(r.id)
    }
  })

  it('零 token 查询：不做关键词过滤，按 confidence、lastConfirmedAt 降序，受 limit，不附说明码', async () => {
    useTier('bigram')
    const expected = [...EVAL_RECORDS]
      .sort((a, b) => b.confidence - a.confidence || b.lastConfirmedAt - a.lastConfirmedAt)
      .map(r => r.id)
    for (const q of ['', '   ', '\t\n']) {
      const r = await search(q, 50)
      expect(r.hits.map(h => h.id)).toEqual(expected.slice(0, 50))
      expect(r.noteCode).toBeUndefined()
    }
    expect((await search('', 5)).hits.map(h => h.id)).toEqual(expected.slice(0, 5))
  })

  for (const tier of ['bigram', 'jieba'] as const) {
    describe.skipIf(tier === 'jieba' && jiebaProbe !== undefined)(`${tier} 档`, () => {
      it('每条评估查询：全命中档在部分命中档之前、子串档在最后，说明码与返回列表的档位一致', async () => {
        useTier(tier)
        for (const q of EVAL_QUERIES.filter(q => q.category !== 'zero-token' && q.category !== 'id-direct')) {
          const oracle = await tierOracle(q.query)
          const r = ran(tier, 50, q)
          const tiers = r.ids.map(id => oracle(byId.get(id)!))
          expect(tiers, q.query).not.toContain(undefined)
          const order = (tiers as SearchTier[]).map(t => TIER_ORDER[t])
          expect(order, q.query).toEqual([...order].sort((a, b) => a - b))
          expect(expectedNotes(tiers as SearchTier[]), q.query).toContain(r.noteCode)
        }
      })

      it('今天靠子串能命中的仍命中：旧逻辑全部词项命中的记录都在结果里（候选不超过 limit 的查询）', async () => {
        useTier(tier)
        let checked = 0
        for (const q of EVAL_QUERIES.filter(q => q.category !== 'zero-token')) {
          const oracle = await tierOracle(q.query)
          const candidates = EVAL_RECORDS.filter(r => oracle(r) !== undefined)
          if (candidates.length > 50) continue
          const legacy = expandQueryTerms(q.query)
          const legacyAll = EVAL_RECORDS.filter(r => matchScore(r, legacy) === legacy.length).map(r => r.id)
          const hits = ran(tier, 50, q).ids
          expect(hits, q.query).toEqual(expect.arrayContaining(legacyAll))
          checked++
        }
        expect(checked).toBeGreaterThan(EVAL_QUERIES.length / 2)   // 不是空过
      })
    })
  }

  it('四种说明码在评估语料上的触发：全命中无码；部分命中按首条覆盖度 or-fallback / low-coverage；只有 id 子串 substring-fallback', async () => {
    useTier('bigram')
    expect((await search('pnpm lockfile')).noteCode).toBeUndefined()
    const half = await search('pnpm zzqqxx')
    expect(half.noteCode).toBe('or-fallback')
    expect(half.note).toContain('范围内一条都没命中的：zzqqxx。')
    expect(half.hits[0]!.matchNote).toBe(' · 匹配：pnpm')
    expect((await search('pnpm zzqqxx wwkkjj')).noteCode).toBe('low-coverage')
    expect((await search('记忆文件手编后出处对不上怎么办')).noteCode).toBe('or-fallback')
    // memor 以子串出现在 memory 里，算全命中
    const fieldSub = await search('memor')
    expect(fieldSub.hits.length).toBeGreaterThan(0)
    expect(fieldSub.noteCode).toBeUndefined()
    // k7q2 只出现在 id 里
    const sub = await search('k7q2')
    expect(sub.hits.map(h => h.id)).toEqual(['mem_k7q2a1'])
    expect(sub.noteCode).toBe('substring-fallback')
  })
})

// ---- 聚合下限 ----
//
// 门槛就是本版（0.2.0）定稿参数下跑出的命中数，作为基线：只设下限、允许变好，掉一条就失败。
// 只算进门槛的类别（48 条查询）：bigram top-1 43、top-3 48；jieba top-1 45、top-3 48。
// 七个类别各自也按本版结果设下限，聚合数不变但类别之间此消彼长时同样能看出来。
// 调参或换分词器后某条掉了名次，先跑 scripts/eval-search.ts 看逐条差异，确认是有意的取舍再改基线。

interface Floor { top1: number; top3: number }
const FLOORS: Record<'bigram' | 'jieba', Floor> = {
  bigram: { top1: 43, top3: 48 },
  jieba: { top1: 45, top3: 48 },
}
const CATEGORY_FLOORS: Record<'bigram' | 'jieba', Partial<Record<EvalQuery['category'], Floor>>> = {
  bigram: {
    'short-cjk': { top1: 9, top3: 11 }, 'long-cjk': { top1: 14, top3: 14 }, identifier: { top1: 5, top3: 5 },
    'partial-word': { top1: 7, top3: 8 }, 'plain-name': { top1: 4, top3: 6 }, 'id-direct': { top1: 2, top3: 2 }, 'zero-token': { top1: 2, top3: 2 },
  },
  jieba: {
    'short-cjk': { top1: 10, top3: 11 }, 'long-cjk': { top1: 14, top3: 14 }, identifier: { top1: 5, top3: 5 },
    'partial-word': { top1: 7, top3: 8 }, 'plain-name': { top1: 5, top3: 6 }, 'id-direct': { top1: 2, top3: 2 }, 'zero-token': { top1: 2, top3: 2 },
  },
}

function rankOf(q: EvalQuery, ids: string[]): number {
  const i = ids.findIndex(id => q.relevant.includes(id))
  return i < 0 ? Infinity : i + 1
}

const GATED_QUERIES = EVAL_QUERIES.filter(q => ![...BASELINE_ONLY_CATEGORIES, ...STRICT_CATEGORIES, ...NOTE_ONLY_CATEGORIES].includes(q.category))

describe('聚合下限', { timeout: 60_000 }, () => {
  for (const tier of ['bigram', 'jieba'] as const) {
    it.skipIf(tier === 'jieba' && jiebaProbe !== undefined)(`${tier} 档 top-1 ≥ ${FLOORS[tier].top1}、top-3 ≥ ${FLOORS[tier].top3}（共 ${GATED_QUERIES.length} 条），七个类别各自不低于本版结果`, () => {
      let top1 = 0
      let top3 = 0
      const perCategory = new Map<string, Floor>()
      for (const q of GATED_QUERIES) {
        const r = rankOf(q, ran(tier, 10, q).ids)
        const c = perCategory.get(q.category) ?? { top1: 0, top3: 0 }
        if (r === 1) { top1++; c.top1++ }
        if (r <= 3) { top3++; c.top3++ }
        perCategory.set(q.category, c)
      }
      expect(top1).toBeGreaterThanOrEqual(FLOORS[tier].top1)
      expect(top3).toBeGreaterThanOrEqual(FLOORS[tier].top3)
      // 七个类别都有基线，没有漏的、也没有多出来没设基线的
      expect([...perCategory.keys()].sort()).toEqual(Object.keys(CATEGORY_FLOORS[tier]).sort())
      for (const [category, floor] of Object.entries(CATEGORY_FLOORS[tier])) {
        const got = perCategory.get(category)!
        expect(got.top1, `${category} top-1`).toBeGreaterThanOrEqual(floor!.top1)
        expect(got.top3, `${category} top-3`).toBeGreaterThanOrEqual(floor!.top3)
      }
    })
  }
})

// ---- 锚点类：逐条第一名 ----
//
// 版本号、路径、带冒号的标识符被分词打散后，只差一个版本号的几条记录同分或分数相近，名次只看确认时间。
// 字面整词命中排序键让字面含该值的记录在同档内排前，所以每条都要第一名，不留余量。

const ANCHOR_QUERIES = EVAL_QUERIES.filter(q => STRICT_CATEGORIES.includes(q.category))

describe('锚点类（逐条第一名）', { timeout: 60_000 }, () => {
  it('版本号、路径、带冒号的标识符各有几条，含只差一个版本号的情形', () => {
    expect(ANCHOR_QUERIES.length).toBeGreaterThanOrEqual(9)
    expect(ANCHOR_QUERIES.some(q => /\d+\.\d+\.\d+-rc\.\d+/.test(q.query))).toBe(true)
    expect(ANCHOR_QUERIES.some(q => q.query.includes('/'))).toBe(true)
    expect(ANCHOR_QUERIES.some(q => q.query.includes(':'))).toBe(true)
  })

  for (const tier of ['bigram', 'jieba'] as const) {
    it.skipIf(tier === 'jieba' && jiebaProbe !== undefined)(`${tier} 档：每条锚点查询的第一名都是字面含该值的记录`, () => {
      const misses: string[] = []
      for (const q of ANCHOR_QUERIES) {
        const first = ran(tier, 10, q).ids[0]
        if (first === undefined || !q.relevant.includes(first)) misses.push(`${q.query} → ${first ?? '（空）'}`)
      }
      expect(misses).toEqual([])
    })
  }
})

// ---- 换说法类：只记基线 ----
//
// 查询先只看记忆的 name 列表写，再对照全文标注相关集合。为了不写成「恰好能命中」，机械检查每条查询的主要实词
// 都不出现在相关记忆的 name、summary、tags、content 里。
// 主要实词 = 生产查询分词器（jieba 档，cutForSearch，含它切出的子词）切出的 token，去掉不足两个字符的，
// 再去掉下面这份疑问、语气、指代类虚词。出现 = 字段分词结果含它，或字段小写原文以子串含它。

const FUNCTION_WORDS = new Set([
  '怎么', '怎么办', '怎样', '什么', '哪个', '哪些', '多久', '多少', '是否', '要不要', '能不能', '可以',
  '应该', '一般', '还是', '时候', '我们', '自己', '有没有', '为什么', '如何', '一下',
])

const PARAPHRASES = EVAL_QUERIES.filter(q => q.category === 'paraphrase')

describe('换说法类（只记基线，不设分数线）', { timeout: 60_000 }, () => {
  it('15 到 20 条，四种换说法都有；相关记忆分散在不同类型，不挤在几条上', () => {
    expect(PARAPHRASES.length).toBeGreaterThanOrEqual(15)
    expect(PARAPHRASES.length).toBeLessThanOrEqual(20)
    for (const q of PARAPHRASES) {
      expect(q.paraphrase, q.query).toBeDefined()
      expect(q.relevant.length, q.query).toBeGreaterThan(0)
    }
    expect(new Set(PARAPHRASES.map(q => q.paraphrase))).toEqual(new Set(PARAPHRASE_KINDS))
    for (const kind of PARAPHRASE_KINDS) expect(PARAPHRASES.filter(q => q.paraphrase === kind).length, kind).toBeGreaterThanOrEqual(3)
    const relevantIds = PARAPHRASES.flatMap(q => q.relevant)
    expect(new Set(relevantIds.map(id => byId.get(id)!.type)).size).toBeGreaterThanOrEqual(5)
    for (const id of new Set(relevantIds)) expect(relevantIds.filter(x => x === id).length, id).toBeLessThanOrEqual(2)
  })

  it.skipIf(jiebaProbe !== undefined)('每条查询的主要实词都不出现在相关记忆的四个字段里', async () => {
    useTier('jieba')
    expect(PARAPHRASES.length).toBeGreaterThan(0)   // 不是空过
    for (const q of PARAPHRASES) {
      const tokenize = await tokenizerForQuery(q.query, { log: silent })
      const content = [...new Set(tokenize(q.query))].filter(t => [...t].length >= 2 && !FUNCTION_WORDS.has(t))
      expect(content.length, q.query).toBeGreaterThan(0)
      for (const id of q.relevant) {
        const r = byId.get(id)!
        for (const f of RANKING_FIELDS) {
          const text = f === 'tags' ? r.tags.join(' ') : r[f]
          const fieldTokens = new Set(tokenize(text))
          const lower = text.toLowerCase()
          const leaked = content.filter(t => fieldTokens.has(t) || lower.includes(t))
          expect(leaked, `${q.query} → ${id}.${f}`).toEqual([])
        }
      }
    }
  })

  for (const tier of ['bigram', 'jieba'] as const) {
    it.skipIf(tier === 'jieba' && jiebaProbe !== undefined)(`${tier} 档能跑通，top-1、top-3、MRR 是合法数值`, () => {
      let top1 = 0
      let top3 = 0
      let mrr = 0
      for (const q of PARAPHRASES) {
        const r = rankOf(q, ran(tier, 10, q).ids)
        if (r === 1) top1++
        if (r <= 3) top3++
        mrr += Number.isFinite(r) ? 1 / r : 0
      }
      mrr /= PARAPHRASES.length
      expect(top1).toBeGreaterThanOrEqual(0)
      expect(top3).toBeGreaterThanOrEqual(top1)
      expect(top3).toBeLessThanOrEqual(PARAPHRASES.length)
      expect(Number.isFinite(mrr)).toBe(true)
      expect(mrr).toBeGreaterThanOrEqual(0)
      expect(mrr).toBeLessThanOrEqual(1)
    })
  }
})

// ---- 命中弱 ----
//
// 说明是给模型的反馈信号：没有全命中就说明；排第一的缺了整个关键词就附逐词命中条数，每条对上了哪些词由逐条标注给出；
// 排第一的覆盖不到一半才判弱、劝换词再搜。词面分不出「库里没有答案」和「对的记忆换了说法」，
// 所以库里没有答案的查询只要求带说明、短词查询附计数行，不要求判弱；首条已经正确却判弱的设上限。
// 0.65 阈值、缺关键词即判弱时：评估集首条正确却判弱 bigram 5 条、jieba 3 条，模型自己写查询的对话评测里首条正确的部分命中
// 几乎全被判弱，判弱失去了区分度。改成覆盖不到一半才判弱后：bigram 1 条、jieba 0 条；没有答案的查询判弱约一半，其余带说明。
// 换语言查：记忆标签里存了另一种语言的别名时，只写一种写法就全命中、不出说明；没存别名时带说明、附计数行。

const WEAK_CORRECT_CEILING = 1
/** 库里没有答案的查询（短词与长句共 18 条）至少判弱几条：本版 bigram 8 条、jieba 9 条。判弱不要求全中，但掉到这以下说明排序或覆盖计算退化了。 */
const NO_ANSWER_WEAK_FLOOR = 8
const NO_ANSWER_QUERIES = EVAL_QUERIES.filter(q => q.category !== 'zero-token' && q.relevant.length === 0)
const isWeak = (code: SearchNoteCode | undefined) => code !== undefined && (WEAK_SEARCH_NOTE_CODES as readonly string[]).includes(code)
/** or-fallback 附了逐词命中条数：排第一的缺了整个关键词时才附（覆盖过半、没缺词的只有一句说明）。 */
const withCountLine = (r: { noteCode?: SearchNoteCode; note?: string }) =>
  r.noteCode === 'or-fallback' && r.note?.split('\n')[1]?.startsWith(TERM_HITS_LEAD) === true

describe('斜杠词是普通的词：要字面命中', { timeout: 60_000 }, () => {
  const textOf = (id: string) => { const r = byId.get(id)!; return [r.id, r.name, r.summary, r.tags.join(' '), r.content].join('\n').toLowerCase() }
  for (const tier of ['bigram', 'jieba'] as const) {
    describe.skipIf(tier === 'jieba' && jiebaProbe !== undefined)(`${tier} 档`, () => {
      it('api/v2 按字面锚点排：讲 /api/v2/ 的记录第一', async () => {
        useTier(tier)
        expect((await search('api/v2')).hits[0]?.id).toBe('mem_i7p2w4')
      })

      it('TCP/IP 两个词都要命中：只靠 scripts 里的 ip 子串的记录不算全命中，判弱或附计数行，首条带命中标注', async () => {
        useTier(tier)
        const r = await search('TCP/IP')
        expect(r.noteCode, r.hits.map(h => h.id).join(' ')).toBeDefined()
        expect(isWeak(r.noteCode) || withCountLine(r), r.note).toBe(true)
        expect(r.hits[0]!.matchNote).not.toBe('')
      })

      it('src/search 排序：不含 src 的记录不算全命中', async () => {
        useTier(tier)
        const tierOf = await tierOracle('src/search 排序')
        const fullWithoutSrc = EVAL_RECORDS.filter(r => tierOf(r) === 'all' && !textOf(r.id).includes('src')).map(r => r.id)
        expect(fullWithoutSrc).toEqual([])
        const r = await search('src/search 排序')
        if (r.noteCode === undefined) expect(textOf(r.hits[0]!.id)).toContain('src')
      })
    })
  }
})

describe('命中弱', { timeout: 60_000 }, () => {
  it('评估集有换语言查（记忆存了别名 / 没存）、库里没有答案、有答案的长句、没有答案的长句几类查询；没有答案的 relevant 为空', () => {
    expect(EVAL_QUERIES.filter(q => q.category === 'bilingual').length).toBeGreaterThanOrEqual(3)
    expect(EVAL_QUERIES.filter(q => q.category === 'bilingual-no-alias').length).toBeGreaterThanOrEqual(3)
    expect(EVAL_QUERIES.some(q => q.query.includes('/') && (NOTE_ONLY_CATEGORIES as readonly string[]).includes(q.category))).toBe(false)
    expect(EVAL_QUERIES.filter(q => q.category === 'no-answer').length).toBeGreaterThanOrEqual(6)
    expect(EVAL_QUERIES.filter(q => q.category === 'long-answerable').length).toBeGreaterThanOrEqual(8)
    expect(EVAL_QUERIES.filter(q => q.category === 'long-no-answer').length).toBeGreaterThanOrEqual(8)
    for (const q of EVAL_QUERIES.filter(q => q.category === 'no-answer' || q.category === 'long-no-answer')) expect(q.relevant).toEqual([])
  })

  for (const tier of ['bigram', 'jieba'] as const) {
    describe.skipIf(tier === 'jieba' && jiebaProbe !== undefined)(`${tier} 档`, () => {
      it('库里没有答案的查询（短词与长句）全部带说明；短词查询判弱或附计数行', async () => {
        useTier(tier)
        const silent: string[] = []
        for (const q of NO_ANSWER_QUERIES) {
          const r = await search(q.query)
          expect(r.hits.length, q.query).toBeGreaterThan(0)   // 有常见词能部分命中，不是空结果
          if (r.noteCode === undefined || (q.category === 'no-answer' && !isWeak(r.noteCode) && !withCountLine(r))) silent.push(`${q.query} → ${r.noteCode ?? '无说明码'}`)
        }
        expect(silent).toEqual([])
      })

      it(`库里没有答案的查询至少 ${NO_ANSWER_WEAK_FLOOR} 条判弱`, () => {
        const weak = NO_ANSWER_QUERIES.filter(q => isWeak(ran(tier, 10, q).noteCode))
        expect(weak.length).toBeGreaterThanOrEqual(NO_ANSWER_WEAK_FLOOR)
      })

      it('换语言查、记忆标签里存了别名：首条正确，全命中、不出说明', () => {
        const bad: string[] = []
        for (const q of EVAL_QUERIES.filter(q => q.category === 'bilingual')) {
          const r = ran(tier, 10, q)
          const first = r.ids[0]
          if (first === undefined || !q.relevant.includes(first) || r.noteCode !== undefined) bad.push(`${q.query} → ${first ?? '（空）'} ${r.noteCode ?? ''}`)
        }
        expect(bad).toEqual([])
      })

      it('换语言查、记忆没存别名：有部分命中，但不当成全命中，判弱或附计数行', async () => {
        useTier(tier)
        const bad: string[] = []
        for (const q of EVAL_QUERIES.filter(q => q.category === 'bilingual-no-alias')) {
          const r = await search(q.query)
          if (r.hits.length === 0 || (!isWeak(r.noteCode) && !withCountLine(r))) bad.push(`${q.query} → ${r.hits.length} 条 ${r.noteCode ?? '无说明码'}`)
        }
        expect(bad).toEqual([])
      })

      it('两种写法一起写、记忆只有一种：目标排第一，附计数行而不判弱', async () => {
        useTier(tier)
        const bad: string[] = []
        for (const q of EVAL_QUERIES.filter(q => q.category === 'dual-lang')) {
          const r = await search(q.query)
          if (rankOf(q, r.hits.map(h => h.id)) !== 1 || isWeak(r.noteCode) || !withCountLine(r)) bad.push(`${q.query} → ${r.hits[0]?.id ?? '（空）'} ${r.noteCode ?? '无说明码'}`)
        }
        expect(bad).toEqual([])
      })

      it(`首条正确却判弱的查询不超过 ${WEAK_CORRECT_CEILING} 条（记忆没存别名的换语言查与库里没有答案的除外）`, () => {
        const weakCorrect: string[] = []
        for (const q of EVAL_QUERIES.filter(q => q.category !== 'zero-token' && q.category !== 'bilingual-no-alias' && q.relevant.length > 0)) {
          const r = ran(tier, 10, q)
          if (isWeak(r.noteCode) && rankOf(q, r.ids) === 1) weakCorrect.push(q.query)
        }
        expect(weakCorrect.length, weakCorrect.join('、')).toBeLessThanOrEqual(WEAK_CORRECT_CEILING)
      })
    })
  }
})

describe('评估脚本 scripts/eval-search.ts --brief 的输出', () => {
  const METRICS = /^top-1 \d+\/\d+ {2}top-3 \d+\/\d+ {2}MRR \d\.\d{3}/

  it('每种分词一行总览，下面按类别分行（换说法类单独成行、注明只记基线）；不打印调参对照', () => {
    const lines = briefReport(runs['bigram-10']!, runs['jieba-10']).split('\n')
    const tiers = jiebaProbe === undefined ? ['bigram', 'jieba'] : ['bigram']
    for (const tier of tiers) {
      const at = lines.findIndex(l => l.startsWith(`${tier.padEnd(8)} top-1 `))
      expect(at, `${tier} 总览行`).toBeGreaterThan(-1)
      expect(lines[at]!.slice(9)).toMatch(METRICS)
      const rows = lines.slice(at + 1, at + 1 + EVAL_CATEGORIES.length)
      expect(rows.map(l => l.trim().split(/\s+/)[0])).toEqual([...EVAL_CATEGORIES])
      for (const row of rows) expect(row.trim().replace(/^\S+\s+/, '')).toMatch(METRICS)
      const baseline = rows.filter(l => BASELINE_ONLY_CATEGORIES.includes(l.trim().split(/\s+/)[0] as never))
      expect(baseline.length).toBeGreaterThan(0)
      for (const row of baseline) expect(row).toContain('只记基线')
    }
    expect(lines.filter(l => l.startsWith('## ')).map(l => l.split('（')[0]!.split('：')[0])).toEqual(
      jiebaProbe === undefined ? ['## 两档指标', '## 逐条差异', '## 命中弱'] : ['## 两档指标', '## 命中弱'],
    )
  })
})
