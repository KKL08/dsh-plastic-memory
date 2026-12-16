import { CONTENT_LENGTH_HINT } from '../src/save-signals.ts'
import { CHECKUP_CANDIDATE_LIMIT, checkupCandidates } from '../src/governance/checkup-candidates.ts'
import { memberCopyKey } from '../src/governance/checkup-plan.ts'
import { GLOBAL_SCOPE_KEY, isInScope, scopeOfLedger } from '../src/scope.ts'
import { memberLine } from '../src/topic-index.ts'
import type { CheckupPair } from './bench-checkup-fixtures.ts'
import { generateCheckupFixture } from './bench-checkup-fixtures.ts'

/** 在各轮用同一份夹具的主题页和可见集合，供召回与组批评测共用。 */
export function* candidateRounds({ records, topics }: Pick<ReturnType<typeof generateCheckupFixture>, 'records' | 'topics'>) {
  const termCache = new WeakMap()
  for (const round of new Set(records.map(r => r.workspacePath ?? GLOBAL_SCOPE_KEY))) {
    const scope = scopeOfLedger(round)
    const own = records.filter(r => isInScope(r, scope))
    const pages: Record<string, string> = {}
    for (const r of own) {
      const topic = topics[r.id]
      if (!topic) continue
      const page = topic + '.md'
      pages[page] ??= '# ' + topic + '\n'
      pages[page] += memberLine({ ...r, fileName: r.id + '.md' }) + '\n'
    }
    const visible = records.filter(r => r.scope === 'global' || r.workspacePath === round)
    const candidates = checkupCandidates({ records: visible, scope, termCache, pending: [], findings: [], index: { entry: '', pages } })
    yield { round, scope, own, records: visible, candidates }
  }
}

/** 按标注所属轮检查召回，必带对另从夹具的关联链接取，避免用候选反推分母。 */
export function measureCheckupCandidates({ records, pairs, topics }: ReturnType<typeof generateCheckupFixture>) {
  const recalled = new Set<CheckupPair>()
  const copies = new Map(records.map(record => [record.id, memberCopyKey(record)]))
  const key = (a: string, b: string) => JSON.stringify([a, b].sort())
  const categories: Record<string, { total: number; hits: number }> = {}
  function count(name: string, hit: boolean) {
    const value = categories[name] ??= { total: 0, hits: 0 }
    value.total++
    if (hit) value.hits++
  }

  let total = 0
  let maxLimited = 0
  for (const { round, own, candidates } of candidateRounds({ records, topics })) {
    total += candidates.length
    const selected = new Map(candidates.map(pair => [key(pair.left, pair.right), pair]))
    const lookup = (a: string, b: string) => selected.get(key(copies.get(a)!, copies.get(b)!))
    for (const pair of pairs) {
      if (pair.round !== round) continue
      const hit = lookup(pair.leftId, pair.rightId) !== undefined
      if (hit) recalled.add(pair)
      count(pair.category, hit)
      if (pair.category !== '短偏好' && pair.category !== '无共同词') count('有共同词合计', hit)
    }
    // 每条关联按发起端所属轮计一次。
    for (const r of own) {
      for (const id of r.related ?? []) count('必带', lookup(r.id, id)?.isRequired === true)
    }
    const limited = new Map<string, number>()
    for (const pair of candidates) {
      if (pair.isRequired || pair.sources.includes('small-type')) continue
      for (const copy of [pair.left, pair.right]) {
        const n = (limited.get(copy) ?? 0) + 1
        limited.set(copy, n)
        maxLimited = Math.max(maxLimited, n)
      }
    }
  }
  return { categories, recalled, total, average: 2 * total / records.length, maxLimited }
}

/** 基线逐对结果与夹具标注同序，属性可重叠。跨层指一端全局、一端项目。 */
export function candidateRows(fixture: ReturnType<typeof generateCheckupFixture>, baseline: readonly { together: boolean }[]) {
  const { records, pairs } = fixture
  const { categories, recalled, total, average, maxLimited } = measureCheckupCandidates(fixture)
  const longer = measureCheckupCandidates(withLongSummaries(fixture)).categories
  const global = new Set(records.filter(r => r.scope === 'global').map(r => r.id))
  const apart = new Set(pairs.filter((_, i) => !baseline[i].together))
  function ratio(hits: number, total: number) {
    return total ? `${hits}/${total}（${(100 * hits / total).toFixed(2)}%）` : '—'
  }
  function sampleRow(name: string, sample: CheckupPair[]) {
    const subset = sample.filter(p => apart.has(p))
    const rate = (rows: CheckupPair[]) => ratio(rows.filter(p => recalled.has(p)).length, rows.length)
    return `| ${name} | ${rate(sample)} | ${rate(subset)} |`
  }
  return [
    '', `候选召回（${records.length} 条，${total} 对，每条平均 ${average.toFixed(2)} 个，单条普通组合最多 ${maxLimited} 个：被别人单方面选中的最多留 ${CHECKUP_CANDIDATE_LIMIT} 个，自己选的另算）`, '',
    '| 分类 | 召回 | 加入 60 条汇总后 |', '|---|---:|---:|',
    ...Object.entries(categories).map(([name, value]) =>
      `| ${name} | ${ratio(value.hits, value.total)} | ${ratio(longer[name].hits, longer[name].total)} |`),
    '', '| 属性 | 全部标注 | 现状不同批 |', '|---|---:|---:|',
    sampleRow('合计', pairs),
    sampleRow('有共同词', pairs.filter(p => p.rarestSharedTermCount > 0)),
    sampleRow('跨时间', pairs.filter(p => p.distance > records.length / 3)),
    sampleRow('跨类型', pairs.filter(p => !p.sameType)),
    sampleRow('跨主题', pairs.filter(p => p.sameTopic === false)),
    sampleRow('跨层', pairs.filter(p => global.has(p.leftId) !== global.has(p.rightId))),
  ]
}

/** 用分散抽取的原文拼出六十条全局汇总。只加干扰项，不改原库和矛盾标注。 */
export function withLongSummaries(fixture: ReturnType<typeof generateCheckupFixture>) {
  const { records } = fixture
  const summaries = Array.from({ length: 60 }, (_, i) => {
    const parts = records.filter((_, j) =>
      ((Math.imul(j + 1, 2654435761) ^ Math.imul(i + 1, 40503)) >>> 0) % 10 === 0)
    return {
      ...records[i], id: 'summary-' + i, name: '汇总 ' + i, type: 'note', summary: '项目约定汇总',
      content: parts.map(r => r.content).join('；').slice(0, CONTENT_LENGTH_HINT),
      scope: 'global' as const, workspacePath: undefined, related: undefined,
    }
  })
  return { ...fixture, records: records.concat(summaries) }
}

// 直接运行本脚本量同步耗时。整库转成单轮全局，夹具生成不计时，分词从空缓存开始。
if (import.meta.main) {
  for (const count of [1000, 2000, 3000]) {
    const fixture = generateCheckupFixture(count, 42)
    const records = fixture.records.map(r => ({ ...r, scope: 'global' as const, workspacePath: undefined }))
    const start = performance.now()
    const pairs = checkupCandidates({ records, scope: { kind: 'global' }, pending: [], findings: [], index: { entry: '', pages: {} } })
    console.log(`${count} 条全局单轮，${pairs.length} 对，${(performance.now() - start).toFixed(1)} ms`)
  }
}
