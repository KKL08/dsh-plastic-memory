/**
 * 离线体检基线和候选召回，只用合成记忆，无需凭据。默认跑全部档位并在千条档附等长对照。
 *   pnpm bench:checkup --tier all
 *   node scripts/bench-checkup-baseline.ts --tier 1k --seed 42 --out result.md
 * --tier 可选 300、1k、3k、all。指定 --out 时将终端表格同时写入该文件。
 * 300 条档的远隔只按创建序号判断，实际送检时中间隔的记录较少，仍可能同批。
 * 等长改替换首条摘要首字，加长追加首条正文，新增在末尾加入首条的副本，改热门替换被关联最多的摘要首字。
 */
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { batchKey, batchMembers, checkContext } from '../src/governance/checkup-plan.ts'
import { buildSemanticPrompt, planSemanticBatches, SEMANTIC_PROMPT_VERSION } from '../src/governance/semantic-scan.ts'
import { estimateTokens } from '../src/snapshot.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { GLOBAL_SCOPE_KEY } from '../src/scope.ts'
import { candidateRows } from './bench-checkup-candidates.ts'
import type { CheckupPair } from './bench-checkup-fixtures.ts'
import { generateCheckupFixture, generateUniformCheckupRecords } from './bench-checkup-fixtures.ts'

function plan(records: MemoryRecord[]) {
  const rounds = new Set(records.map(record => record.workspacePath ?? GLOBAL_SCOPE_KEY))
  return [...rounds].map(round => {
    const visible = records.filter(record => record.scope === 'global' || record.workspacePath === round)
    return { round, visible, batches: planSemanticBatches(visible) }
  })
}

function combinations(records: MemoryRecord[], round: string) {
  const chooseTwo = (size: number) => size * (size - 1) / 2
  const repeated = round === GLOBAL_SCOPE_KEY ? 0 : records.filter(record => record.scope === 'global').length
  return chooseTwo(records.length) - chooseTwo(repeated)
}

const context = checkContext(SEMANTIC_PROMPT_VERSION, {}, 'none')

function keyOf(round: string, batch: MemoryRecord[]) {
  return JSON.stringify([round, batchKey(context, batchMembers(batch))])
}

function cost(rounds: ReturnType<typeof plan>, cached: Set<string>) {
  const result = { batches: 0, records: 0, tokens: 0 }
  for (const { round, batches } of rounds) {
    for (const batch of batches) {
      if (cached.size && cached.has(keyOf(round, batch))) continue
      const prompt = buildSemanticPrompt(batch, null, round === GLOBAL_SCOPE_KEY ? undefined : round)
      result.batches++
      result.records += batch.length
      result.tokens += estimateTokens(prompt.system) + estimateTokens(prompt.user)
    }
  }
  return result
}

/** pairResults 按标注原序返回各轮同批并集，要求夹具的 ID 全库唯一。各变动独立对照原库全部命中的情况，估算不截断预算。 */
export function measureCheckupBaseline(records: MemoryRecord[], pairs: CheckupPair[]) {
  const original = plan(records)
  const categories: Record<string, { total: number; together: number }> = {}
  let total = 0
  // 项目轮也能补到全局对。各轮共用一份无向对集合，用全库序号编码，避免重复计数。
  const indices = new Map(records.map((record, index) => [record.id, index]))
  const pairKey = (a: number, b: number) => Math.min(a, b) * records.length + Math.max(a, b)
  const covered = new Set<number>()
  for (const { round, visible, batches } of original) {
    total += combinations(visible, round)
    for (const batch of batches) {
      const members = batch.map(record => indices.get(record.id)!)
      for (const [i, member] of members.entries()) {
        for (let j = 0; j < i; j++) covered.add(pairKey(member, members[j]))
      }
    }
  }
  const pairResults = pairs.map(pair => {
    const left = indices.get(pair.leftId)
    const right = indices.get(pair.rightId)
    const together = left !== undefined && right !== undefined && covered.has(pairKey(left, right))
    const counts = categories[pair.category] ??= { total: 0, together: 0 }
    counts.total++
    if (together) counts.together++
    return { ...pair, together }
  })
  // 同一对可同时跨时间、类型和主题。按实际同批结果分列，互斥分类只用于召回统计。
  const attributes: Record<string, { together: number; apart: number }> = {}
  const samples = {
    跨时间: pairResults.filter(pair => pair.distance > records.length / 3),
    跨类型: pairResults.filter(pair => !pair.sameType),
    跨主题: pairResults.filter(pair => pair.sameTopic === false),
    无共同词: pairResults.filter(pair => pair.rarestSharedTermCount === 0),
  }
  for (const [name, sample] of Object.entries(samples)) {
    const together = sample.filter(pair => pair.together).length
    attributes[name] = { together, apart: sample.length - together }
  }
  const cached = new Set(original.flatMap(({ round, batches }) => batches.map(batch => keyOf(round, batch))))
  const resend = (changed: MemoryRecord[]) => {
    const rounds = plan(changed)
    return { ...cost(rounds, cached), planned: rounds.reduce((sum, item) => sum + item.batches.length, 0) }
  }
  const rename = (id: string) => resend(records.map(record => record.id === id
    ? { ...record, summary: '新' + record.summary.slice(1) } : record))
  const inbound = new Map<string, number>()
  for (const record of records) {
    for (const id of record.related ?? []) inbound.set(id, (inbound.get(id) ?? 0) + 1)
  }
  const hot = [...inbound].sort((left, right) => right[1] - left[1])[0]
  const [first, ...rest] = records
  const createdAt = records.at(-1)!.createdAt + 60_000
  const added = { ...first, id: 'memo-added', createdAt, updatedAt: createdAt, lastConfirmedAt: createdAt }
  const changes = {
    等长改: rename(first.id),
    加长: resend([{ ...first, content: first.content + '按原图比例缩放预览图。'.repeat(40) }, ...rest]),
    删除: resend(rest),
    新增: resend([...records, added]),
    ...(hot && { 改热门: rename(hot[0]) }),
  }
  return { total, together: covered.size, categories, pairResults, attributes, cold: cost(original, new Set()), changes }
}

function tableRows(label: string, result: ReturnType<typeof measureCheckupBaseline>) {
  const { categories, pairResults, total, together, cold, changes } = result
  const marked = pairResults.length ? { 标注合计: { total: pairResults.length, together: pairResults.filter(pair => pair.together).length } } : {}
  const subgroups: typeof categories = {}
  for (const pair of pairResults) {
    if (pair.category !== '无共同词') continue
    const counts = subgroups[`无共同词（${pair.noOverlapKind}）`] ??= { total: 0, together: 0 }
    counts.total++
    if (pair.together) counts.together++
  }
  const rows = Object.entries({ 全部组合: { total, together }, ...marked, ...categories, ...subgroups }).map(([name, counts]) =>
    `| ${label} | ${name} | ${counts.together}/${counts.total} | ${(100 * counts.together / counts.total).toFixed(2)}% | — |`)
  for (const [name, value] of Object.entries({ 冷库: { ...cold, planned: cold.batches }, ...changes })) {
    rows.push(`| ${label} | ${name} | ${value.batches}/${value.planned} | ${value.records} | ${value.tokens} |`)
  }
  return rows
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    tier: { type: 'string', default: 'all' }, seed: { type: 'string', default: '42' }, out: { type: 'string' },
  } })
  const tiers = { 300: 300, '1k': 1000, '3k': 3000 }
  if (values.tier !== 'all' && !Object.hasOwn(tiers, values.tier)) throw new Error('--tier 只接受 300、1k、3k、all')
  const seed = Number(values.seed)
  const rows = [
    `体检基线（种子 ${seed}，按完整计划估算）`, '',
    '| 库 | 分类或变动 | 同批对/总对 或 失效批/计划批 | 同批占比或发送条次 | 输入 token |',
    '|---|---|---:|---:|---:|',
  ]
  const recall: string[] = []
  const attributeRows = ['', '| 库 | 属性 | 现状同批 | 现状不同批 |', '|---|---|---:|---:|']
  for (const [tier, count] of Object.entries(tiers)) {
    if (values.tier !== 'all' && values.tier !== tier) continue
    const fixture = generateCheckupFixture(count, seed)
    const { records, pairs } = fixture
    const result = measureCheckupBaseline(records, pairs)
    recall.push(...candidateRows(fixture, result.pairResults))
    rows.push(...tableRows(`混合 ${count}`, result))
    for (const [name, counts] of Object.entries(result.attributes)) {
      attributeRows.push(`| 混合 ${count} | ${name} | ${counts.together} | ${counts.apart} |`)
    }
    if (count === 1000) rows.push(...tableRows('全局等长 1000', measureCheckupBaseline(generateUniformCheckupRecords(), [])))
  }
  const output = rows.concat(attributeRows, recall).join('\n') + '\n'
  process.stdout.write(output)
  if (values.out) writeFileSync(values.out, output)
}
