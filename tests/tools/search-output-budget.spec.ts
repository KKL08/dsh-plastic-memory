import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { outputCharBudgetOf, raisePrunerThreshold, readPrunerThreshold, searchBudgetOf, thresholdRaiseWarner, SEARCH_BUDGET_FLOOR_CHARS, SEARCH_OUTPUT_DEFAULT_CHARS } from '../../src/tools/search-budget.ts'
import { executeSearch, renderSearchResult, IN_SNAPSHOT_NOTE, type SearchArgs, type SearchContext, type SearchHit, type SearchToolDeps } from '../../src/tools/search.ts'
import { createSearchTool } from '../../src/tools/search-tool.ts'
import { SnapshotCache } from '../../src/runtime.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { executeHealth } from '../../src/tools/health.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { PendingDecision, ScanCacheEntry } from '../../src/governance/schema.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { countSearchHits } from '../../client/hosts/dsh/chat/tool-summary.ts'

// 检索输出预算：配置的上限（C'，默认 7500）和宿主工具结果裁剪阈值留 5% 余量后取较小，下限 3000；没有裁剪服务时就是 C'，读不出阈值时 C' 再按默认值封顶。

const pruner = (thresholdChars: unknown) => ({ config: { thresholdChars } })
const budgetOf = (read: () => unknown) => searchBudgetOf(readPrunerThreshold(read), SEARCH_OUTPUT_DEFAULT_CHARS)

describe('配置的检索输出上限按规则规范化', () => {
  it('默认 7500、下限 3000', () => {
    expect(SEARCH_OUTPUT_DEFAULT_CHARS).toBe(7500)
    expect(SEARCH_BUDGET_FLOOR_CHARS).toBe(3000)
  })

  it.each([
    ['不写', 7500, undefined],
    ['字符串', 7500, '5000'],
    ['null', 7500, null],
    ['NaN', 7500, Number.NaN],
    ['Infinity', 7500, Number.POSITIVE_INFINITY],
    ['-Infinity', 7500, Number.NEGATIVE_INFINITY],
    ['2999.9：取整后低于下限', 3000, 2999.9],
    ['0', 3000, 0],
    ['-5', 3000, -5],
    ['3500.7：向下取整', 3500, 3500.7],
    ['12000：高于默认照用', 12_000, 12_000],
  ])('%s → %s', (_label, expected, value) => {
    expect(outputCharBudgetOf(value)).toBe(expected)
  })
})

describe('预算取配置上限和阈值推出的上限中较小的一个', () => {
  const known = (chars: number) => ({ kind: 'known' as const, chars })
  it.each([
    ['阈值 8192、配置 8000', 7782, known(8192), 8000],
    ['阈值 20000、配置 8000', 8000, known(20_000), 8000],
    ['阈值 20000、配置 12000', 12_000, known(20_000), 12_000],
    ['阈值 4000、配置 8000', 3800, known(4000), 8000],
    ['阈值 3000、配置 8000', 3000, known(3000), 8000],
    ['阈值 20000、配置原值 2000：按下限 3000', 3000, known(20_000), 2000],
    ['阈值 20000、配置原值 NaN：按 7500', 7500, known(20_000), Number.NaN],
    ['阈值读不出、配置 5000', 5000, { kind: 'unknown' as const }, 5000],
    ['阈值读不出、配置 12000：按 7500 封顶', 7500, { kind: 'unknown' as const }, 12_000],
    ['没有裁剪服务、配置 12000', 12_000, { kind: 'none' as const }, 12_000],
    ['没有裁剪服务、配置原值 2000', 3000, { kind: 'none' as const }, 2000],
  ])('%s → %s', (_label, expected, threshold, configured) => {
    expect(searchBudgetOf(threshold, configured)).toBe(expected)
  })
})

describe('预算跟随宿主裁剪阈值', () => {
  it.each([
    ['阈值 8192：推出的 7782 高于默认上限，按默认', 7500, 8192],
    ['阈值 7000', 6650, 7000],
    ['阈值 3000：到下限', 3000, 3000],
    ['阈值 6316：0.95 倍正好 6000', 6000, 6316],
    ['阈值 6315：向下取整到 5999', 5999, 6315],
    ['阈值 2000：低于下限仍取 3000', 3000, 2000],
  ])('%s → 预算 %s', (_label, budget, threshold) => {
    expect(budgetOf(() => pruner(threshold))).toBe(budget)
  })

  it('没有裁剪服务 → 7500，三态记为「没有」', () => {
    expect(readPrunerThreshold(() => undefined)).toEqual({ kind: 'none' })
    expect(budgetOf(() => undefined)).toBe(7500)
  })

  it('取服务抛错 → 7500，三态记为「未知」，检索不因此失败', () => {
    const read = () => { throw new Error('服务重启中') }
    expect(readPrunerThreshold(read)).toEqual({ kind: 'unknown' })
    expect(budgetOf(read)).toBe(7500)
  })

  it.each([['0', 0], ['1.5', 1.5], ['字符串', '8192'], ['负数', -1], ['缺 config', undefined]])('阈值是 %s → 「未知」，预算 7500', (_label, value) => {
    const read = () => value === undefined ? {} : pruner(value)
    expect(readPrunerThreshold(read)).toEqual({ kind: 'unknown' })
    expect(budgetOf(read)).toBe(7500)
  })

  it('已知阈值记下原值', () => {
    expect(readPrunerThreshold(() => pruner(8192))).toEqual({ kind: 'known', chars: 8192 })
  })
})

/** 宿主自带的裁剪服务：实例一直是同一个，config 是冻结的，只能整份换掉。 */
const hostPruner = (thresholdChars: number) => ({ config: Object.freeze({ thresholdChars, headChars: 4096, tailChars: 1024 }) })
/** 换不了 config 的实例：赋值当场抛错。 */
const lockedPruner = (thresholdChars: number) => Object.freeze(hostPruner(thresholdChars))
/** 赋值不报错、读回来还是原值的实例。 */
const stubbornPruner = (thresholdChars: number) => {
  const config = hostPruner(thresholdChars).config
  return { get config() { return config }, set config(_next) { /* 收下但不用 */ } }
}

describe('配置的上限超过宿主阈值允许的量时，调高宿主阈值', () => {
  it.each([7500, 5000, Number.NaN])('配置 %s 没有高过默认：阈值再低也不去调', (configured) => {
    const service = hostPruner(2000)
    const before = service.config
    expect(raisePrunerThreshold(() => service, configured)).toEqual({ result: 'unneeded' })
    expect(service.config).toBe(before)
  })

  it('配置 7782 时阈值 8192 已经够用：不调', () => {
    const service = hostPruner(8192)
    expect(raisePrunerThreshold(() => service, 7782)).toEqual({ result: 'unneeded' })
    expect(service.config.thresholdChars).toBe(8192)
  })

  it('宿主阈值已经更高：不往下调', () => {
    const service = hostPruner(50_000)
    expect(raisePrunerThreshold(() => service, 12_000)).toEqual({ result: 'unneeded' })
    expect(service.config.thresholdChars).toBe(50_000)
  })

  it('没有裁剪服务：不需要调', () => {
    expect(raisePrunerThreshold(() => undefined, 12_000)).toEqual({ result: 'unneeded' })
  })

  it('配置 12000、阈值 8192：调到 12632，头尾保留量原样', () => {
    const service = hostPruner(8192)
    expect(raisePrunerThreshold(() => service, 12_000)).toEqual({ result: 'ok' })
    expect(service.config).toEqual({ thresholdChars: 12_632, headChars: 4096, tailChars: 1024 })
  })

  it('赋值抛错：回失败和原因，不往外抛', () => {
    const service = lockedPruner(8192)
    expect(raisePrunerThreshold(() => service, 12_000)).toEqual({ result: 'failed', reason: expect.stringContaining('TypeError') })
    expect(service.config.thresholdChars).toBe(8192)
  })

  it('赋值没报错但读回来没变：失败', () => {
    expect(raisePrunerThreshold(() => stubbornPruner(8192), 12_000)).toMatchObject({ result: 'failed' })
  })

  it.each([
    ['取服务抛错', () => { throw new Error('服务重启中') }],
    ['阈值不合法', () => pruner('8192')],
  ])('调之前就读不出（%s）：失败', (_label, read) => {
    expect(raisePrunerThreshold(read, 12_000)).toMatchObject({ result: 'failed' })
  })

  it('3000–20000 每 500 一格：调完都放得下配置的上限，头尾保留量不动', () => {
    for (let configured = 3000; configured <= 20_000; configured += 500) {
      const service = hostPruner(8192)
      const { result } = raisePrunerThreshold(() => service, configured)
      expect(result, `配置 ${configured}`).toBe(configured > 7500 ? 'ok' : 'unneeded')
      if (result === 'ok') expect(Math.floor(0.95 * service.config.thresholdChars), `配置 ${configured}`).toBeGreaterThanOrEqual(configured)
      expect(service.config).toMatchObject({ headChars: 4096, tailChars: 1024 })
      expect(searchBudgetOf(readPrunerThreshold(() => service), configured), `配置 ${configured}`).toBe(configured)
    }
  })
})

// ── 检索输出按预算收尾 ──

const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
/** 撑长度用的正文：不含测试里查的词，每句以全角句号结尾。 */
const SENTENCE = '这是一段用来撑长度的普通说明文字。'
const filler = (chars: number) => SENTENCE.repeat(Math.ceil(chars / SENTENCE.length)).slice(0, chars)
/** 码点数：测试自己数，不用被测的量长函数。 */
const points = (text: string) => [...text].length

type PrunerSetting = number | 'none' | 'throw'

function setup(initial: PrunerSetting = 8192) {
  const stats = new InMemoryBatchKvTable<RecallStats>()
  const store = new MemoryStore(new InMemoryTable(), undefined, stats)
  const cache = new SnapshotCache({ store, registry, budget: 100_000 })
  const setting = { value: initial }
  const host = {
    contextOf: async (): Promise<SearchContext> => ({ workspacePath: undefined, session: { id: 's', lastSeq: 1 } }),
    toolResultPrunerOf: () => {
      if (setting.value === 'throw') throw new Error('服务重启中')
      return setting.value === 'none' ? undefined : pruner(setting.value)
    },
  }
  const deps: SearchToolDeps = { store, registry, host, sessionRecall: cache }
  /** 带配置的检索输出上限（原值，每次检索现读）。 */
  const withOutputBudget = (outputBudget: () => number): SearchToolDeps => ({ ...deps, outputBudget })
  const plain: SearchToolDeps = { store, registry, host: { contextOf: host.contextOf }, sessionRecall: cache }
  const search = async (args: SearchArgs, d: SearchToolDeps = deps) => {
    const result = await executeSearch(args, fakeExec(), d)
    return { result, text: renderSearchResult(result) }
  }
  /** 依次存入；查询留空时按 lastConfirmedAt 降序排，存入顺序就是排名。 */
  const seed = async (lengths: readonly number[], patch: (i: number) => Partial<MemoryRecord> = () => ({})) => {
    const records = lengths.map((chars, i) =>
      record({ id: `mem_r${String(i).padStart(2, '0')}`, summary: `第 ${i} 条`, content: filler(chars), lastConfirmedAt: 10_000 - i, ...patch(i) }))
    for (const r of records) await store.put(r)
    return records
  }
  return { store, stats, cache, setting, deps, plain, search, seed, withOutputBudget }
}

type Shape = 'full' | 'excerpt' | 'note' | 'head'
const shapeOf = (h: SearchHit): Shape => h.isHeadOnly ? 'head' : h.content === IN_SNAPSHOT_NOTE ? 'note' : h.isExcerpt ? 'excerpt' : 'full'
const shapes = (hits: readonly SearchHit[]) => hits.map(shapeOf)
const times = (n: number, shape: Shape): Shape[] => new Array<Shape>(n).fill(shape)

describe('预算按每次检索现读', () => {
  it('两次检索之间换了裁剪服务实例（阈值变了）：第二次按新阈值', async () => {
    const { search, seed, setting } = setup(8192)
    await seed(times(12, 'full').map(() => 1500))
    const first = await search({ query: '', limit: 12 })
    expect(first.text).toContain('本次输出上限 7500 字')
    setting.value = 4000
    const second = await search({ query: '', limit: 12 })
    expect(second.text).toContain('本次输出上限 3800 字')
    expect(points(second.text)).toBeLessThanOrEqual(3800)
  })

  it('取服务抛错：按 7500 收尾，检索照常返回', async () => {
    const { search, seed } = setup('throw')
    await seed(times(12, 'full').map(() => 1500))
    const { text, result } = await search({ query: '', limit: 12 })
    expect(result.noteCode).toBeUndefined()
    expect(text).toContain('本次输出上限 7500 字')
    expect(points(text)).toBeLessThanOrEqual(7500)
  })
})

describe('检索开头先调宿主阈值', () => {
  /** 配置 12000 的检索环境；裁剪服务的实例可以中途换掉。 */
  async function raising(service: unknown) {
    const { search, seed, deps } = setup()
    await seed(new Array<number>(12).fill(1500))
    const state = { service }
    const warnings: string[] = []
    const d: SearchToolDeps = {
      ...deps, host: { ...deps.host, toolResultPrunerOf: () => state.service }, outputBudget: () => 12_000,
      onRaiseFailed: thresholdRaiseWarner({ warn: (message: string) => { warnings.push(message) } }),
    }
    return { state, warnings, run: () => search({ query: '', limit: 12 }, d) }
  }

  it('配置 12000、阈值 8192：阈值调到 12632，这次检索就按 12000 给', async () => {
    const service = hostPruner(8192)
    const { run, warnings } = await raising(service)
    const { text } = await run()
    expect(points(text)).toBeGreaterThan(7782)
    expect(points(text)).toBeLessThanOrEqual(12_000)
    expect(service.config.thresholdChars).toBe(12_632)
    expect(warnings).toEqual([])
  })

  it.each([['赋值抛错', lockedPruner(8192)], ['读回来没变', stubbornPruner(8192)]])('调不动（%s）：检索照常，按宿主阈值允许的 7782 给', async (_label, service) => {
    const { run } = await raising(service)
    const { text, result } = await run()
    expect(result.hits.length).toBeGreaterThan(0)
    expect(text).toContain('本次输出上限 7782 字')
    expect(points(text)).toBeLessThanOrEqual(7782)
    expect(text).not.toContain('阈值')
  })

  it('两次检索之间宿主换了实例：第二次检索把新实例也调上去', async () => {
    const { state, run } = await raising(hostPruner(8192))
    await run()
    const reloaded = hostPruner(8192)
    state.service = reloaded
    const { text } = await run()
    expect(reloaded.config.thresholdChars).toBe(12_632)
    expect(points(text)).toBeGreaterThan(7782)
  })

  it('调不动时同一种原因只记一条日志，换了原因再记一条', async () => {
    const { state, warnings, run } = await raising(lockedPruner(8192))
    await run()
    await run()
    expect(warnings).toHaveLength(1)
    state.service = stubbornPruner(8192)
    await run()
    await run()
    expect(warnings).toHaveLength(2)
  })
})

describe('配置的检索输出上限', () => {
  it('配置 5000、阈值 20000、结果放不下：按 5000 降级，开头写本次输出上限 5000 字', async () => {
    const { search, seed, withOutputBudget } = setup(20_000)
    await seed(times(12, 'full').map(() => 1500))
    const { text } = await search({ query: '', limit: 12 }, withOutputBudget(() => 5000))
    expect(text).toContain('本次输出上限 5000 字')
    expect(points(text)).toBeLessThanOrEqual(5000)
  })

  it('两次检索之间配置换了值：第二次按新值', async () => {
    const { search, seed, withOutputBudget } = setup(20_000)
    await seed(times(12, 'full').map(() => 1500))
    const configured = { value: 5000 }
    const d = withOutputBudget(() => configured.value)
    expect((await search({ query: '', limit: 12 }, d)).text).toContain('本次输出上限 5000 字')
    configured.value = 4000
    const second = await search({ query: '', limit: 12 }, d)
    expect(second.text).toContain('本次输出上限 4000 字')
    expect(points(second.text)).toBeLessThanOrEqual(4000)
  })

  it('宿主不带裁剪读取入口：配置了 3000 也不限长度', async () => {
    const { search, seed, plain } = setup()
    await seed(times(12, 'full').map(() => 1500))
    const { text } = await search({ query: '', limit: 12 }, { ...plain, outputBudget: () => 3000 })
    expect(text).not.toContain('本次输出上限')
    expect(points(text)).toBeGreaterThan(3000)
  })

  it('阈值读不出、配置 12000：按 7500 收尾，不按配置放长', async () => {
    const { search, seed, withOutputBudget } = setup('throw')
    await seed(times(12, 'full').map(() => 1500))
    const { text } = await search({ query: '', limit: 12 }, withOutputBudget(() => 12_000))
    expect(text).toContain('本次输出上限 7500 字')
    expect(points(text)).toBeLessThanOrEqual(7500)
  })

  it('没有裁剪服务、配置 12000：按 12000 收尾', async () => {
    const { search, seed, withOutputBudget } = setup('none')
    await seed(times(30, 'full').map(() => 1500))
    const { text } = await search({ query: '', limit: 30 }, withOutputBudget(() => 12_000))
    expect(text).toContain('本次输出上限 12000 字')
    expect(points(text)).toBeGreaterThan(7500)
    expect(points(text)).toBeLessThanOrEqual(12_000)
  })

  it('阈值 20000、不传配置：按默认 7500 收尾', async () => {
    const { search, seed } = setup(20_000)
    await seed(times(12, 'full').map(() => 1500))
    const { text } = await search({ query: '', limit: 12 })
    expect(text).toContain('本次输出上限 7500 字')
    expect(points(text)).toBeLessThanOrEqual(7500)
  })
})

describe('量长度按码点', () => {
  it('增补平面字符：UTF-16 长度超过预算、码点数没超，不降级', async () => {
    const { search, store } = setup(3000)
    // 每条 760 个增补平面字符：UTF-16 各 1520，两条合计超过 3000；码点合计 1520 加头行，在 3000 以内
    const astral = '𝒜'.repeat(760)
    await store.put(record({ id: 'mem_a1', content: astral, lastConfirmedAt: 2 }))
    await store.put(record({ id: 'mem_a2', content: astral, lastConfirmedAt: 1 }))
    const { text, result } = await search({ query: '' })
    expect(text.length).toBeGreaterThan(3000)
    expect(points(text)).toBeLessThanOrEqual(3000)
    expect(shapes(result.hits)).toEqual(['full', 'full'])
    expect(text).not.toContain('本次输出上限')
  })
})

describe('没超预算时输出不变', () => {
  it('L ≤ B：带裁剪服务和不带时，结构化结果和渲染文字都逐字相同', async () => {
    const { search, seed, plain } = setup(8192)
    await seed([120, 250, 80, 300, 200, 150, 260, 90, 300, 40, 50, 60])
    for (const args of [{ query: '' }, { query: '', limit: 3 }, { query: '', limit: 3, offset: 3 }, { query: '普通' }] satisfies SearchArgs[]) {
      const budgeted = await search(args)
      const unlimited = await search(args, plain)
      expect(budgeted.result).toEqual(unlimited.result)
      expect(budgeted.text).toBe(unlimited.text)
      expect(points(budgeted.text)).toBeLessThanOrEqual(7500)
    }
  })
})

describe('降级顺序', () => {
  it('12 条各 1500 字、预算 7500：从最后一条往前降到头行，前 5 条最后才动，形态按预先写好的序列', async () => {
    const { search, seed } = setup(8192)
    await seed(times(12, 'full').map(() => 1500))
    const { result, text } = await search({ query: '', limit: 12 })
    // 旧规则：前 5 条全文、第 6 条起节选；收尾后第 6–12 条先全部只剩头行，第 5 条再降为节选就够了
    expect(shapes(result.hits)).toEqual([...times(4, 'full'), 'excerpt', ...times(7, 'head')])
    expect(points(text)).toBeLessThanOrEqual(7500)
    expect(text).toContain('本次输出上限 7500 字：1 条改为节选，7 条只给头行。要某条的全文，query 填它的 id、source 传 memory，或读头行末尾的路径。')
  })

  it('预算 3000：第 6 条起全部只剩头行之后，前 5 条也从后往前降，降到第 2 条为节选时放得下', async () => {
    const { search, seed } = setup(3000)
    await seed(times(12, 'full').map(() => 1500))
    const { result, text } = await search({ query: '', limit: 12 })
    expect(shapes(result.hits)).toEqual(['full', 'excerpt', ...times(10, 'head')])
    expect(points(text)).toBeLessThanOrEqual(3000)
    expect(text).toContain('当前上限偏低')
  })
})

/** 下一页的 offset：说明里没有时为 undefined。 */
const nextOffsetOf = (result: { moreNote?: string }) => {
  const m = result.moreNote?.match(/下一页用 offset: (\d+)/)
  return m === null || m === undefined ? undefined : Number(m[1])
}
const longSummary = (i: number, chars: number) => `第 ${i} 条摘要${'长'.repeat(chars)}`

describe('截条数翻页', () => {
  it('50 条只剩头行仍超：截到 m 条、提示 offset: m，用它再搜第 1 条就是原第 m + 1 条', async () => {
    const { search, seed } = setup(3000)
    await seed(new Array(50).fill(40), i => ({ summary: longSummary(i, 120) }))
    const first = await search({ query: '', limit: 50 })
    const m = first.result.hits.length
    expect(m).toBeGreaterThan(0)
    expect(m).toBeLessThan(50)
    expect(points(first.text)).toBeLessThanOrEqual(3000)
    expect(first.result.hits.every(h => h.isHeadOnly)).toBe(true)
    expect(nextOffsetOf(first.result)).toBe(m)
    expect(first.result.moreNote).not.toContain('limit')
    expect(first.text).toContain(`${50 - m} 条移到下一页`)
    const second = await search({ query: '', limit: 50, offset: m })
    expect(second.result.hits[0]!.id).toBe(`mem_r${String(m).padStart(2, '0')}`)
  })

  it('翻到底：随机条数和长度，每条恰好出现一次，每页至少 1 条（固定种子 60 轮）', async () => {
    const SEED = 7
    await fc.assert(fc.asyncProperty(
      fc.record({
        count: fc.integer({ min: 1, max: 40 }),
        limit: fc.integer({ min: 1, max: 50 }),
        threshold: fc.constantFrom(3000, 4000, 8192),
        summaries: fc.array(fc.integer({ min: 0, max: 400 }), { minLength: 40, maxLength: 40 }),
        contents: fc.array(fc.integer({ min: 10, max: 2500 }), { minLength: 40, maxLength: 40 }),
      }),
      async ({ count, limit, threshold, summaries, contents }) => {
        const { search, seed } = setup(threshold)
        await seed(contents.slice(0, count), i => ({ summary: longSummary(i, summaries[i]!) }))
        const budget = Math.max(3000, Math.floor(threshold * 0.95))
        const seen: string[] = []
        let offset: number | undefined = 0
        for (let page = 0; offset !== undefined; page++) {
          expect(page).toBeLessThanOrEqual(count)
          const { result, text } = await search({ query: '', limit, ...(offset > 0 ? { offset } : {}) })
          expect(result.hits.length).toBeGreaterThanOrEqual(1)
          expect(points(text)).toBeLessThanOrEqual(budget)
          seen.push(...result.hits.map(h => h.id))
          offset = nextOffsetOf(result)
          if (offset !== undefined) expect(offset).toBe(seen.length)
        }
        expect(seen).toEqual(Array.from({ length: count }, (_, i) => `mem_r${String(i).padStart(2, '0')}`))
      },
    ), { seed: SEED, numRuns: 60 })
  })

  it('两页之间删掉一条已返回的记忆：下一页按新位置切，不报错', async () => {
    const { search, seed, store } = setup(8192)
    const records = await seed(new Array(6).fill(40))
    const first = await search({ query: '', limit: 3 })
    expect(first.result.hits.map(h => h.id)).toEqual(['mem_r00', 'mem_r01', 'mem_r02'])
    expect(await store.softDelete(records[0]!)).toBe(true)
    const second = await search({ query: '', limit: 3, offset: 3 })
    // 删掉第 1 条后原第 4 条前移到第 3 位，下一页从原第 5 条开始：原第 4 条这一轮漏掉，翻页不保证这种情况不漏
    expect(second.result.noteCode).toBeUndefined()
    expect(second.result.hits.map(h => h.id)).toEqual(['mem_r04', 'mem_r05'])
  })
})

describe('有界返回', () => {
  it('摘要 10000 字的一条：头行依次缩短后长度在预算以内，[id] 类型｜ 不截', async () => {
    const { search, store } = setup(8192)
    await store.put(record({ id: 'mem_long', type: 'knowledge', summary: '摘'.repeat(10_000), content: '短正文' }))
    const { result, text } = await search({ query: '' })
    expect(points(text)).toBeLessThanOrEqual(7500)
    expect(text).toContain('[mem_long] knowledge｜')
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]!.isHeadOnly).toBe(true)
    expect(result.hits[0]!.summary).toBe(`${'摘'.repeat(60)}…`)
    expect(text).toContain('1 条头行已缩短')
  })

  it('必留说明加一条 [id] 类型｜ 本身超过预算：照样返回最小形态，offset 仍前进', async () => {
    const { search, store } = setup(3000)
    // id 和类型不截：id 3000 字时一条头行本身就超
    const id = `mem_${'x'.repeat(3000)}`
    await store.put(record({ id, summary: '摘'.repeat(500), content: '正文'.repeat(500), lastConfirmedAt: 2 }))
    await store.put(record({ id: 'mem_next', summary: '下一条', content: '正文', lastConfirmedAt: 1 }))
    const { result, text } = await search({ query: '', limit: 2 })
    expect(result.hits.map(h => h.id)).toEqual([id])
    expect(text).toContain(`[${id}] knowledge｜\n`.slice(0, -1))
    expect(result.hits[0]!.summary).toBe('')
    expect(nextOffsetOf(result)).toBe(1)
    const next = await search({ query: '', limit: 2, offset: 1 })
    expect(next.result.hits.map(h => h.id)).toEqual(['mem_next'])
  })

  it('最小终态：必留说明 + 一条 [id] 类型｜，路径、出处、摘要都去掉', async () => {
    const { search, store } = setup(3000)
    const id = `mem_${'y'.repeat(2950)}`
    await store.put(record({ id, summary: '摘要', content: '正文' }))
    const { text } = await search({ query: '' })
    const lines = text.split('\n')
    expect(lines.at(-1)).toBe(`[${id}] knowledge｜`)
  })
})

describe('按 id 直达的全文例外', () => {
  it('9000 字的记忆按 id 查、预算 7500：全文照给，说明超出上限、可能被裁；同次其他命中照常降', async () => {
    const { search, store } = setup(8192)
    const big = filler(9000)
    await store.put(record({ id: 'mem_big', name: 'mem_big', content: big, lastConfirmedAt: 3 }))
    await store.put(record({ id: 'mem_big_other', name: 'mem_big 附近', content: `mem_big ${filler(1500)}`, lastConfirmedAt: 2 }))
    const { result, text } = await search({ query: 'mem_big' })
    expect(result.hits[0]!.id).toBe('mem_big')
    expect(result.hits[0]!.content).toBe(big)
    expect(text).toContain('按 id 查的这条全文照给，超出本次输出上限 7500 字')
    expect(text).toContain('可能被裁掉中间部分')
    expect(result.hits.slice(1).every(h => h.isHeadOnly)).toBe(true)
  })

  it('全文超出上限、整段输出仍在宿主阈值以内：说明超出上限，不说可能被裁', async () => {
    const { search, store } = setup(8192)
    await store.put(record({ id: 'mem_mid', name: 'mem_mid', content: filler(7900) }))
    const { result, text } = await search({ query: 'mem_mid' })
    expect(result.hits[0]!.content).toBe(filler(7900))
    expect(points(text)).toBeGreaterThan(7500)
    expect(points(text)).toBeLessThanOrEqual(8192)
    expect(text).toContain('按 id 查的这条全文照给，超出本次输出上限 7500 字。')
  })

  it('正文本身不到宿主阈值、加上头行和说明后超过：说可能被裁', async () => {
    const { search, store } = setup(8192)
    await store.put(record({ id: 'mem_edge', name: 'mem_edge', content: filler(8150) }))
    const { text } = await search({ query: 'mem_edge' })
    expect(points(text)).toBeGreaterThan(8192)
    expect(text).toContain('超出本次输出上限 7500 字，DeepSeek Harness 压缩上下文时可能被裁掉中间部分。')
  })

  it('正文 8080 码点、阈值 8192：头行和超出上限的说明加上去才超过阈值，也说可能被裁', async () => {
    const { search, store } = setup(8192)
    await store.put(record({ id: 'mem_edge2', name: 'mem_edge2', content: filler(8080) }))
    const { text } = await search({ query: 'mem_edge2' })
    expect(points(text)).toBeGreaterThan(8192)
    expect(text).toContain('超出本次输出上限 7500 字，DeepSeek Harness 压缩上下文时可能被裁掉中间部分。')
  })

  it('没有裁剪服务：照给全文，说明超出上限 7500，但不说可能被裁', async () => {
    const { search, store } = setup('none')
    await store.put(record({ id: 'mem_big', name: 'mem_big', content: filler(9000) }))
    const { text } = await search({ query: 'mem_big' })
    expect(text).toContain('超出本次输出上限 7500 字')
    expect(text).not.toContain('可能被裁')
  })

  it('offset: 1 时不享受例外：第 1 页之外的同 id 命中照常降级', async () => {
    const { search, store } = setup(3000)
    await store.put(record({ id: 'mem_big', name: 'mem_big', content: filler(9000), lastConfirmedAt: 3 }))
    await store.put(record({ id: 'mem_big2', name: 'mem_big 又一条', content: `mem_big ${filler(9000)}`, lastConfirmedAt: 2 }))
    const { result, text } = await search({ query: 'mem_big', offset: 1 })
    expect(result.hits[0]!.id).toBe('mem_big2')
    expect(result.hits[0]!.content).not.toBe(filler(9000))
    expect(points(text)).toBeLessThanOrEqual(3000)
    expect(text).not.toContain('全文照给')
  })
})

describe('健康检查那一行和检索里「当前上限偏低」那句按同一判定', () => {
  // 降过级的检索和同一份配置下的健康检查逐行比对：阈值压低了上限时两边都出，否则都不出
  it.each([
    ['配置 8000、阈值 8192', 8000, 8192, 7782, false],
    ['配置 8000、阈值 4000', 8000, 4000, 3800, true],
    ['配置 3000、阈值 20000（上限是用户自己设的）', 3000, 20_000, 3000, false],
    ['配置 5000、阈值 4000', 5000, 4000, 3800, true],
    ['配置 3000、阈值 3000（上限等于阈值、也等于配置）', 3000, 3000, 3000, false],
    ['配置 8000、阈值读不出', 8000, 'throw', 7500, false],
    ['配置 8000、没有裁剪服务', 8000, 'none', 8000, false],
  ] as const)('%s', async (_label, configured, threshold, budget, isLow) => {
    const { search, seed, withOutputBudget, store } = setup(threshold)
    await seed(times(12, 'full').map(() => 1500))
    const d = withOutputBudget(() => configured)
    const { text } = await search({ query: '', limit: 12 }, d)
    expect(text).toContain(`本次输出上限 ${budget} 字：`)
    expect(text.includes('当前上限偏低')).toBe(isLow)
    const health = await executeHealth({}, {
      store, registry, host: d.host, outputBudget: d.outputBudget,
      decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()), cache: new InMemoryKvTable<ScanCacheEntry>(),
      thresholds: { actionScoreThreshold: 70, pendingOverdueDays: 7, scanStaleDays: 7 },
    }, fakeExec())
    expect(health.kind === 'single' ? health.lowSearchBudget : 'not single').toEqual(isLow ? { thresholdChars: threshold, budgetChars: budget } : undefined)
  })
})

describe('低预算提示', () => {
  it('阈值 6000、有降级：说明里提上限偏低；阈值 6316 不提', async () => {
    for (const [threshold, isLow] of [[6000, true], [6316, false]] as const) {
      const { search, seed } = setup(threshold)
      await seed(times(12, 'full').map(() => 1500))
      const { text } = await search({ query: '', limit: 12 })
      expect(text).toContain('本次输出上限')
      expect(text.includes('当前上限偏低')).toBe(isLow)
    }
  })

  it('配置 3000、阈值 20000、降过级：写省了什么，不写当前上限偏低（上限是用户自己设的）', async () => {
    const { search, seed, withOutputBudget } = setup(20_000)
    await seed(times(12, 'full').map(() => 1500))
    const { text } = await search({ query: '', limit: 12 }, withOutputBudget(() => 3000))
    expect(text).toContain('本次输出上限 3000 字：')
    expect(text).toMatch(/条只给头行/)
    expect(text).not.toContain('当前上限偏低')
  })

  it('配置 8000、阈值 4000、降过级：写当前上限偏低', async () => {
    const { search, seed, withOutputBudget } = setup(4000)
    await seed(times(12, 'full').map(() => 1500))
    const { text } = await search({ query: '', limit: 12 }, withOutputBudget(() => 8000))
    expect(text).toContain('本次输出上限 3800 字')
    expect(text).toContain('当前上限偏低，更多条目可能只给节选。')
  })

  it('阈值 6000、没有降级：不加提示', async () => {
    const { search, seed } = setup(6000)
    await seed([100, 100])
    const { text } = await search({ query: '' })
    expect(text).not.toContain('上限偏低')
    expect(text).not.toContain('本次输出上限')
  })
})

describe('对话卡片按头行数条数', () => {
  it('降级、头行缩短之后数出的条数等于本页命中条数，相邻只剩头行的命中各算一条', async () => {
    const { search, seed } = setup(3000)
    await seed(new Array(30).fill(400), i => ({ summary: longSummary(i, 30) }))
    const { result, text } = await search({ query: '', limit: 30 })
    expect(result.hits.filter(h => h.isHeadOnly).length).toBeGreaterThan(1)
    expect(countSearchHits(text)).toBe(result.hits.length)
  })

  it('正文以换行结尾的命中后面跟着只剩头行的命中：条数仍对', async () => {
    const { search, store } = setup(3000)
    await store.put(record({ id: 'mem_nl', content: '第一行\n第二行\n', lastConfirmedAt: 100 }))
    for (let i = 0; i < 20; i++) await store.put(record({ id: `mem_h${i}`, summary: longSummary(i, 20), content: filler(600), lastConfirmedAt: 50 - i }))
    const { result, text } = await search({ query: '', limit: 21 })
    expect(result.hits[0]!.content).toBe('第一行\n第二行\n')
    expect(result.hits.slice(1).some(h => h.isHeadOnly)).toBe(true)
    expect(countSearchHits(text)).toBe(result.hits.length)
  })

  it('只剩一条、头行缩到最短：卡片仍数出 1 条', async () => {
    const { search, store } = setup(3000)
    await store.put(record({ id: `mem_${'z'.repeat(2950)}`, summary: '摘要', content: '正文' }))
    const { text } = await search({ query: '' })
    expect(countSearchHits(text)).toBe(1)
  })
})

describe('召回计数', () => {
  it('截条数截掉的命中仍计召回，和不限长度时一致', async () => {
    const limited = setup(3000)
    const unlimited = setup(3000)
    for (const env of [limited, unlimited]) await env.seed(new Array(20).fill(40), i => ({ summary: longSummary(i, 200) }))
    const a = await limited.search({ query: '', limit: 20 })
    await unlimited.search({ query: '', limit: 20 }, unlimited.plain)
    expect(a.result.hits.length).toBeLessThan(20)
    const counts = async (env: ReturnType<typeof setup>) => Promise.all(Array.from({ length: 20 }, async (_, i) => (await env.stats.get(`mem_r${String(i).padStart(2, '0')}`))?.recallCount ?? 0))
    expect(await counts(limited)).toEqual(await counts(unlimited))
    expect((await counts(limited)).every(n => n === 1)).toBe(true)
  })
})

describe('工具说明', () => {
  const tool = () => createSearchTool(setup().deps)
  const parameter = (name: string) => (tool().parameters as { properties: Record<string, { description?: string }> }).properties[name]!.description!

  it('输出上限怎么定、这次省了什么由结果开头说明，工具说明不讲，也不指向默认不加载的 memory_health；翻页按结果里给的 offset，不让调大 limit', () => {
    const d = tool().description
    expect(d).not.toContain('裁剪阈值')
    expect(d).not.toContain('memory_health')
    expect(d).not.toContain('输出长度跟随')
    expect(d).not.toContain('阈值调得越低')
    expect(parameter('offset')).toContain('下一页的 offset 结果里会给')
    expect(d).not.toContain('调大 limit')
  })

  it('offset 参数缺省 0、原话不翻页；limit 参数写缺省和最大条数', () => {
    expect(parameter('offset')).toMatch(/缺省 0[^。]*。原话不翻页/)
    expect(parameter('offset')).not.toContain('配 topic 翻页')
    expect(parameter('limit')).toContain('缺省 10，最大 50')
  })
})
