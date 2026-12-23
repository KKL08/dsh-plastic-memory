import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { measureCheckupBaseline } from '../../../scripts/bench-checkup-baseline.ts'
import { generateCheckupFixture } from '../../../scripts/bench-checkup-fixtures.ts'
import { memoryRecordSchema } from '../../../src/record-schema.ts'
import { meaningfulTerms } from '../../../src/governance/session-review.ts'
import { buildSemanticPrompt, planSemanticBatches, semanticMemoryLine } from '../../../src/governance/semantic-scan.ts'
import { estimateTokens } from '../../../src/snapshot.ts'
import { anchorTerms } from '../../../src/search/ranking.ts'

// 常规单测只核 300 条档；1000、3000 条档在 CI 的规模基准任务里带 PM_BENCH_ALL_TIERS=1 跑。
const TIERS = process.env.PM_BENCH_ALL_TIERS === '1' ? [300, 1000, 3000] : [300]

function smallFixture() {
  const fixture = generateCheckupFixture(300, 42)
  const { pairs } = fixture
  const start = fixture.records.findIndex(r => r.id === pairs[0].leftId)
  const records = fixture.records.slice(start, start + 7)
  for (const record of records) delete record.related
  const local = (index: number, workspacePath: string) => ({ ...records[index], scope: 'workspace' as const, workspacePath })
  return { records: [records[0], records[1], local(3, '/atlas'), local(6, '/folio')], pairs: [pairs[0], {
    ...pairs[0], leftId: records[1].id, rightId: records[3].id, round: '/atlas', category: '跨时间' as const,
  }] }
}

it('全局组合只算一次，不同项目互不比较，标注按实际同批计数', () => {
  const { records, pairs } = smallFixture()
  records[0].content = '长'.repeat(51_000)
  const result = measureCheckupBaseline(records, pairs)
  expect(result).toMatchObject({ total: 5, together: 2, categories: {
    相邻: { total: 1, together: 0 }, 跨时间: { total: 1, together: 1 },
  } })
})

it('五种变动各自对照原库，项目热门记忆只重发本轮，按完整提示词估价', () => {
  const { records, pairs } = smallFixture()
  records.push({ ...records[2], id: 'local-note', related: [records[2].id] })
  const before = JSON.stringify(records)
  const { cold, changes } = measureCheckupBaseline(records, pairs)
  expect(cold).toMatchObject({ batches: 3, records: 9 })
  expect(changes.等长改).toMatchObject({ batches: 3, records: 9 })
  expect(changes.加长.tokens).toBeGreaterThan(cold.tokens)
  expect(changes.删除).toMatchObject({ batches: 3, records: 6 })
  expect(changes.新增).toMatchObject({ batches: 3, records: 12 })
  const edited = { ...records[2], content: '新' + records[2].content.slice(1) }
  const prompt = buildSemanticPrompt([records[0], records[1], edited, records[4]], null, '/atlas')
  expect(changes.改热门).toEqual({ planned: 3, batches: 1, records: 4, tokens: estimateTokens(prompt.system) + estimateTokens(prompt.user) })
  expect(JSON.stringify(records)).toBe(before)
})

it('各档七类各有至少五十对，按所属轮次能找回两端并核实分类', () => {
  for (const count of TIERS) {
    const { records, pairs, topics, hotId } = generateCheckupFixture(count, 42)
    const byId = new Map(records.map(record => [record.id, record]))
    expect(hotId).not.toBe(records[0].id)
    expect(byId.size).toBe(count)
    expect(new Set(pairs.map(pair => [pair.leftId, pair.rightId].sort().join(':'))).size).toBe(pairs.length)
    for (const category of ['相邻', '跨时间', '跨类型', '跨主题', '数字或版本', '无共同词', '短偏好']) {
      expect(pairs.filter(pair => pair.category === category).length).toBeGreaterThanOrEqual(50)
    }
    for (const category of ['相邻', '跨时间', '跨类型', '跨主题', '数字或版本']) {
      const sample = pairs.filter(pair => pair.category === category)
      // 单类允许漏掉一成，让至少九成样本无法靠只出现几次的共同词直接入选。
      expect(sample.filter(pair => pair.rarestSharedTermCount >= 10).length).toBeGreaterThanOrEqual(sample.length * 0.9)
    }
    const cluster = records.filter(record => record.related?.includes(hotId))
    expect(cluster.length).toBeGreaterThanOrEqual(30)
    expect([byId.get(hotId)!, ...cluster].every(record => record.content.includes('样板画册'))).toBe(true)
    const unrelated = pairs.filter(pair => pair.category === '无共同词' || pair.category === '短偏好')
    expect(new Set(unrelated.flatMap(pair => [pair.leftId, pair.rightId])).size).toBe(unrelated.length * 2)
    for (const kind of ['相邻', '远隔或跨类型']) {
      expect(unrelated.filter(pair => pair.category === '无共同词' && pair.noOverlapKind === kind).length).toBeGreaterThanOrEqual(25)
    }
    const languageSample = count === 300 ? unrelated : unrelated.filter(pair => pair.category === '无共同词')
    const translated = languageSample.filter(pair => /[a-z]/.test(byId.get(pair.rightId)!.content))
    expect(translated.length).toBeGreaterThanOrEqual(50)
    expect(languageSample.length - translated.length).toBeGreaterThanOrEqual(50)
    expect(Object.keys(topics).length).toBeLessThanOrEqual(count / 2)
    const rounds = new Set(records.map(record => record.workspacePath ?? 'global'))
    expect(rounds.size).toBeGreaterThanOrEqual(4)
    const batches = new Map([...rounds].map(round => [round, planSemanticBatches(records.filter(record =>
      record.scope === 'global' || record.workspacePath === round))]))
    for (const pair of pairs) {
      const left = byId.get(pair.leftId)!
      const right = byId.get(pair.rightId)!
      expect(left.id).not.toBe(right.id)
      expect(pair.sameType).toBe(left.type === right.type)
      expect(pair.distance).toBe(records.indexOf(right) - records.indexOf(left))
      expect(pair.sameTopic).toBe(topics[left.id] && topics[right.id] ? topics[left.id] === topics[right.id] : null)
      expect(pair.round).toBe(left.workspacePath ?? right.workspacePath ?? 'global')
      const planned = batches.get(pair.round)!
      expect(planned.flat().includes(right)).toBe(true)
      if (pair.category === '相邻') {
        expect(left.type).toBe(right.type)
        expect(records.indexOf(right) - records.indexOf(left)).toBe(1)
        expect(planned.some(batch => batch.includes(left) && batch.includes(right))).toBe(true)
      } else if (pair.category === '跨时间') {
        expect(records.indexOf(right) - records.indexOf(left)).toBeGreaterThan(count / 3)
      } else if (pair.category === '跨类型') expect(left.type).not.toBe(right.type)
      else if (pair.category === '跨主题') {
        expect(topics[left.id]).toBeTruthy()
        expect(topics[right.id]).toBeTruthy()
        expect(topics[left.id]).not.toBe(topics[right.id])
      } else if (pair.category === '数字或版本') {
        expect(left.content).not.toBe(right.content)
        expect(left.content.replace(/\d/g, '')).toBe(right.content.replace(/\d/g, ''))
      } else {
        expect(pair.noOverlapKind).toBe(pair.sameType && pair.distance === 1 ? '相邻' : '远隔或跨类型')
        if (pair.noOverlapKind === '远隔或跨类型') expect(!pair.sameType || pair.distance > count / 3).toBe(true)
        for (const extract of [meaningfulTerms, anchorTerms]) {
          const words = new Set(extract(left.content))
          expect([...extract(right.content)].filter(word => words.has(word))).toEqual([])
        }
        if (pair.category === '短偏好') {
          expect(left.type).toBe(right.type)
          expect(planned.flat().filter(record => record.type === left.type).length).toBeLessThanOrEqual(50)
        }
      }
    }
  }
})

it('命令行与指定文件输出同一份表，各节的表头和行都在（只报数，不核读数）', () => {
  // 全局等长库只在 1000 条档生成，那几行随大档一起核
  const count = TIERS.includes(1000) ? 1000 : 300
  const dir = mkdtempSync(join(tmpdir(), 'checkup-'))
  try {
    const path = join(dir, 'result.md')
    const output = execFileSync(process.execPath, ['scripts/bench-checkup-baseline.ts', '--tier', count === 1000 ? '1k' : '300', '--out', path], { encoding: 'utf8' })
    expect(output).toMatch(new RegExp(`^\\| 混合 ${count} \\| 无共同词（相邻） \\| \\d+/\\d+ \\|`, 'm'))
    expect(output).toMatch(new RegExp(`^\\| 混合 ${count} \\| 无共同词（远隔或跨类型） \\| \\d+/\\d+ \\|`, 'm'))
    expect(output).toContain('| 库 | 属性 | 现状同批 | 现状不同批 |')
    expect(output).toMatch(new RegExp(`^\\| 混合 ${count} \\| 跨主题 \\| \\d+ \\| \\d+ \\|`, 'm'))
    expect(output).toMatch(new RegExp(`^\\| 混合 ${count} \\| 相邻 \\| \\d+/\\d+ \\|`, 'm'))
    if (count === 1000) {
      expect(output).toMatch(/^\| 全局等长 1000 \| 全部组合 \| \d+\/\d+ \| [\d.]+% \|/m)
      expect(output).toMatch(/^\| 全局等长 1000 \| 等长改 \| \d+\/\d+ \| \d+ \|/m)
      expect(output).toMatch(/^\| 全局等长 1000 \| 加长 \| \d+\/\d+ \| \d+ \|/m)
    }
    expect(readFileSync(path, 'utf8')).toBe(output)
  } finally {
    rmSync(dir, { recursive: true })
  }
})

it('各档库按种子逐字复现记忆和标注，换种子会改变记忆', () => {
  for (const count of TIERS) {
    const fixture = generateCheckupFixture(count, 42)
    expect(fixture.records).toHaveLength(count)
    expect(fixture.records.every(record => memoryRecordSchema.safeParse(record).success)).toBe(true)
    expect(JSON.stringify(fixture)).toBe(JSON.stringify(generateCheckupFixture(count, 42)))
    expect(fixture.records).not.toEqual(generateCheckupFixture(count, 43).records)
  }
})

it('项目轮补到全局轮拆开的全局对，两端都缺席的标注不算同批', () => {
  const { records, pairs } = smallFixture()
  const [a, b, local] = records
  // 全局轮为 [前、甲] [乙]，插入更早的项目记忆后成为 [项目、前] [甲、乙]。
  const front = { ...a, id: 'front', createdAt: a.createdAt - 1 }
  local.createdAt = front.createdAt - 1
  for (const record of [front, a, b, local]) record.content = '长'.repeat(20_000)
  const missing = { ...pairs[0], leftId: 'absent-a', rightId: 'absent-b' }
  const result = measureCheckupBaseline([front, a, b, local], [pairs[0], missing])
  expect(result).toMatchObject({ total: 6, together: 3, categories: { 相邻: { total: 2, together: 1 } } })
  expect(result.pairResults).toEqual([{ ...pairs[0], together: true }, { ...missing, together: false }])
})

it('同一设置的互斥值两两标全，每类共同词都要面对超过八个候选', () => {
  const { records, pairs, groups } = generateCheckupFixture(300, 42)
  const keys = new Set(pairs.map(pair => [pair.leftId, pair.rightId].sort().join(':')))
  for (const group of groups) {
    for (const [index, id] of group.entries()) {
      for (const other of group.slice(0, index)) expect(keys.has([id, other].sort().join(':'))).toBe(true)
    }
  }
  expect(groups.filter(group => group.length === 10)).toHaveLength(10)
  expect(pairs).toHaveLength(565)
  const numeric = pairs.filter(pair => pair.category === '数字或版本' && pair.rarestSharedTermCount >= 50)
  for (const pattern of [/cache_v\d+/, /宽度固定为 \d+/]) {
    expect(numeric.some(pair => pattern.test(records.find(r => r.id === pair.leftId)!.summary))).toBe(true)
  }
  const popular = records.filter(record => record.summary.includes('样板画册'))
  expect(popular.length).toBeGreaterThan(50)
  expect(pairs.filter(pair => popular.some(r => r.id === pair.leftId) && popular.some(r => r.id === pair.rightId)).length).toBeGreaterThan(2)
})

it('三百条档按实际送检行估算接近等长库，每个项目都超过一批', () => {
  const { records } = generateCheckupFixture(300, 42)
  const average = records.reduce((sum, r) => sum + estimateTokens(semanticMemoryLine(r)), 0) / records.length
  expect(average).toBeGreaterThanOrEqual(175)
  expect(average).toBeLessThanOrEqual(205)
  for (const round of ['/atlas', '/folio', '/gallery']) {
    expect(planSemanticBatches(records.filter(r => !r.workspacePath || r.workspacePath === round)).length).toBeGreaterThanOrEqual(2)
  }
})

it('按完整送检字段独立复算最稀有共同词，普通画册另有十五到三十条互不冲突的页面设置', () => {
  const { records, pairs } = generateCheckupFixture(300, 42)
  const words = new Map(records.map(r => {
    const text = [r.name, r.summary, r.tags.join(' '), r.content].join('\n')
    return [r.id, new Set([...meaningfulTerms(text), ...anchorTerms(text)])]
  }))
  const frequency = new Map<string, number>()
  for (const terms of words.values()) {
    for (const term of terms) frequency.set(term, (frequency.get(term) ?? 0) + 1)
  }
  for (const pair of pairs) {
    const common = [...words.get(pair.leftId)!].filter(word => words.get(pair.rightId)!.has(word))
    expect(pair.rarestSharedTermCount).toBe(common.length ? Math.min(...common.map(word => frequency.get(word)!)) : 0)
  }
  for (const album of ['山景画册', '海景画册']) {
    const pages = records.filter(r => r.summary.startsWith(album) && r.summary.includes('页底色'))
    expect(new Set(pages.map(r => r.summary)).size).toBeGreaterThanOrEqual(15)
    expect(pages.length).toBeLessThanOrEqual(30)
  }
})

it.each(TIERS)('%i 条库按属性交叉计数，每项至少四十对现状不同批', count => {
  const { records, pairs } = generateCheckupFixture(count, 42)
  const { pairResults, attributes } = measureCheckupBaseline(records, pairs)
  const samples = {
    跨时间: pairResults.filter(p => p.distance > count / 3),
    跨类型: pairResults.filter(p => !p.sameType),
    跨主题: pairResults.filter(p => p.sameTopic === false),
    无共同词: pairResults.filter(p => p.rarestSharedTermCount === 0),
  }
  for (const [key, sample] of Object.entries(samples)) {
    const apart = sample.filter(p => !p.together).length
    expect(apart, key).toBeGreaterThanOrEqual(40)
    expect(attributes[key]).toEqual({ together: sample.length - apart, apart })
  }
})

it.each(TIERS)('%i 条库的共同词标注覆盖跨层和项目内部，各组库尾另分主题', count => {
  const { records, pairs, topics, groups } = generateCheckupFixture(count, 42)
  const byId = new Map(records.map(r => [r.id, r]))
  const common = pairs.filter(p => p.rarestSharedTermCount)
  const layers = common.map(p => [p.leftId, p.rightId].filter(id => byId.get(id)!.scope === 'workspace').length)
  expect(layers.filter(n => n === 1).length).toBeGreaterThanOrEqual(50)
  expect(layers.filter(n => n === 2).length).toBeGreaterThan(0)
  for (const group of groups.filter(g => g.length === 10)) {
    for (const id of group.slice(6)) {
      expect(topics[id]).toBeTruthy()
      expect(group.slice(0, 6).map(key => topics[key])).not.toContain(topics[id])
    }
  }
})

// 只检查夹具能否区分排序和加权。按轮算词频，同一份得分分别按两个方向截取前八。
function recallByOrder(count: number) {
  const { records, pairs } = generateCheckupFixture(count, 42)
  const parts = new Map<string, string[]>()
  const terms = new Map(records.map(r => {
    const words = new Set<string>()
    for (const part of [r.name, r.summary, ...r.tags, ...r.content.split('\n')]) {
      if (!parts.has(part)) parts.set(part, [...meaningfulTerms(part), ...anchorTerms(part)])
      for (const term of parts.get(part)!) words.add(term)
    }
    return [r.id, words]
  }))
  const numbers = new Map([...terms].map(([id, words]) => [id, [...words].filter(w => /\d/.test(w))]))
  const runs = [false, true].flatMap(boost => [1, -1].map(direction => ({
    boost, direction, hits: new Set<typeof pairs[number]>(),
  })))
  for (const round of new Set(pairs.map(pair => pair.round))) {
    const visible = records.filter(r => !r.workspacePath || r.workspacePath === round)
    const postings = new Map<string, number[]>()
    const sizes = new Map<string, number>()
    for (const [i, r] of visible.entries()) {
      sizes.set(r.type, (sizes.get(r.type) ?? 0) + 1)
      for (const term of terms.get(r.id)!) {
        if (!postings.has(term)) postings.set(term, [])
        postings.get(term)!.push(i)
      }
    }
    // 只需给标注端点排序，竞争者仍是整轮可见的记忆。
    const sample = pairs.filter(pair => pair.round === round)
    for (const r of visible) {
      const targets = sample.filter(p => p.leftId === r.id || p.rightId === r.id)
      if (!targets.length) continue
      if (sizes.get(r.type)! <= 50) {
        for (const p of targets) if (p.sameType) for (const run of runs) run.hits.add(p)
      }
      if (!targets.some(p => p.rarestSharedTermCount)) continue
      const words = terms.get(r.id)!
      const scores = new Float64Array(visible.length)
      const sharedText = new Uint8Array(visible.length)
      for (const word of words) {
        const matches = postings.get(word)!
        const weight = Math.log(visible.length / matches.length)
        const isText = !/\d/.test(word)
        for (const i of matches) {
          scores[i] += weight
          if (isText) sharedText[i] = 1
        }
      }
      const ranked = visible.flatMap((other, i) => {
        if (other === r || !scores[i] || (round !== 'global' && !r.workspacePath && !other.workspacePath)) return []
        const theirs = terms.get(other.id)!
        const boost = sharedText[i] && numbers.get(r.id)!.some(w => !theirs.has(w))
          && numbers.get(other.id)!.some(w => !words.has(w))
        return [{ id: other.id, score: scores[i], weighted: scores[i] * (boost ? 1.2 : 1) }]
      })
      for (const run of runs) {
        const field = run.boost ? 'weighted' : 'score'
        ranked.sort((a, b) => b[field] - a[field] || run.direction * a.id.localeCompare(b.id))
        const selected = new Set(ranked.slice(0, 8).map(item => item.id))
        for (const p of targets) if (selected.has(p.leftId) || selected.has(p.rightId)) run.hits.add(p)
      }
    }
  }
  return runs.map(run => {
    const totals: Record<string, number> = {}
    for (const p of pairs) totals[p.category] = (totals[p.category] ?? 0) + Number(run.hits.has(p))
    const numeric = [...run.hits].filter(p => p.category === '数字或版本')
    const versions = numeric.filter(p => numbers.get(p.leftId)!.some(w => w.startsWith('cache_v')))
    return { totals, widths: numeric.length - versions.length, versions: versions.length }
  })
}

it.each(TIERS)('%i 条库各类召回不随并列顺序改变（加不加数字版本加权都一样）', count => {
  const [asc, desc, weightedAsc, weightedDesc] = recallByOrder(count)
  expect(asc).toEqual(desc)
  expect(weightedAsc).toEqual(weightedDesc)
})

it('整册和分栏各自独立取值，整册宽度覆盖所有栏宽', () => {
  const { records, groups } = generateCheckupFixture(300, 42)
  const byId = new Map(records.map(r => [r.id, r.summary]))
  const values = groups.filter(g => g.length === 10).map(group => {
    const numbers = group.map(id => Number(byId.get(id)!.match(/(\d+)(?: 像素)?$/)![1]))
    expect(new Set(numbers).size).toBe(10)
    expect(Math.max(...numbers) - Math.min(...numbers)).toBeGreaterThan(9)
    return numbers
  })
  for (const group of groups.slice(0, 2)) expect(group.every(id => byId.get(id)!.includes('整册'))).toBe(true)
  expect(Math.min(...values[0])).toBeGreaterThanOrEqual(Math.max(...values[2], ...values[4]))
})
