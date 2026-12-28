import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { measureCheckupCandidates, withLongSummaries } from '../../scripts/bench-checkup-candidates.ts'
import { generateCheckupFixture } from '../../scripts/bench-checkup-fixtures.ts'
import type { CandidateInput, Source } from '../../src/governance/checkup-candidates.ts'
import { CHECKUP_CANDIDATE_LIMIT, checkupCandidates, isCheckupOversized, prepareCheckupPairs } from '../../src/governance/checkup-candidates.ts'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import { semanticMemoryLine, SEMANTIC_BATCH_TOKEN_BUDGET } from '../../src/governance/semantic-scan.ts'
import { estimateTokens, tokenTenths } from '../../src/snapshot.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { memoryFingerprint } from '../../src/vector/embedding.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { VectorStore } from '../../src/vector/store.ts'
import { record } from '../helpers/record.ts'

function note(id: string, fields: Partial<MemoryRecord> = {}) {
  return record({ id, type: id, name: '', summary: '', content: '', source: undefined, ...fields })
}

function candidates(records: MemoryRecord[], options: Partial<CandidateInput> = {}) {
  return checkupCandidates({
    records, scope: { kind: 'global' }, pending: [], findings: [], index: { entry: '', pages: {} }, ...options,
  })
}

it('无共同词的两份记忆靠向量互选，只留一个普通组合', () => {
  const records = [note('a', { content: 'checkout' }), note('b', { content: '结账' })]
  const [left, right] = records.map(memberCopyKey)
  expect(candidates(records)).toEqual([])
  const neighbors = new Map([[left, [right]], [right, [left]]])
  expect(candidates(records, { neighbors })).toEqual([{ left, right, score: 0, sources: ['vector'], isRequired: false }])
})

it('向量自选的四对和别人单向选来的十二对分开计数', () => {
  const center = note('center')
  const leaves = Array.from({ length: 20 }, (_, i) => note('leaf' + i))
  const key = memberCopyKey(center)
  const neighbors = new Map(leaves.map(r => [memberCopyKey(r), [key]]))
  neighbors.set(key, leaves.slice(0, 4).map(memberCopyKey))
  const result = candidates([center, ...leaves], { neighbors })
  expect(result).toHaveLength(16)
  expect(result.map(p => p.right)).toEqual(expect.arrayContaining(neighbors.get(key)!))
})

it('未决和历史发现按副本合并，前提、相关、取代链接正反只走一跳', () => {
  const a = note('a', { related: ['b', 'absent'] })
  const b = note('b', { premises: [{ id: 'c', digest: '旧摘要' }] })
  const c = note('c')
  const d = note('d', { supersedes: ['c'] })
  const [ka, kb, kc, kd] = [a, b, c, d].map(memberCopyKey)
  const other = memberCopyKey({ ...a, scope: 'workspace', workspacePath: '/other' })
  const result = candidates([d, b, a, c], { pending: [[kb, ka], [other, kc]], findings: [[ka, kb], [kd, ka]] })
  expect(result).toHaveLength(4)
  expect(result.every(pair => pair.isRequired)).toBe(true)
  expect(result).toEqual(expect.arrayContaining([
    expect.objectContaining({ left: ka, right: kb, sources: expect.arrayContaining(['pending', 'finding', 'link']) }),
    expect.objectContaining({ left: kb, right: kc, sources: ['link'] }),
    expect.objectContaining({ left: kc, right: kd, sources: ['link'] }),
    expect.objectContaining({ left: ka, right: kd, sources: ['finding'] }),
  ]))
})

it('单条达到预算就退出，必带对合计刚好装满时保留，多一个 token 就排除', () => {
  const half = SEMANTIC_BATCH_TOKEN_BUDGET / 2
  function sized(id: string, tokens: number) {
    const r = note(id, { related: ['a'], content: 'x' })
    r.content += 'x'.repeat(Math.floor((tokens * 10 - tokenTenths(semanticMemoryLine(r))) / 3))
    expect(estimateTokens(semanticMemoryLine(r))).toBe(tokens)
    return r
  }
  expect(isCheckupOversized(half * 2 - 1)).toBe(false)
  expect(isCheckupOversized(half * 2)).toBe(true)
  expect(isCheckupOversized(half * 2 + 1)).toBe(true)
  const a = sized('a', half)
  const b = sized('b', half)
  const result = candidates([a, b, sized('c', half + 1), sized('d', half * 2), sized('e', half * 2 + 1)])
  expect(result).toMatchObject([{ left: memberCopyKey(a), right: memberCopyKey(b), isRequired: true }])
})

const workspace = { kind: 'workspace', workspacePath: '/atlas' } as const

it('类型正好五十条时全部互比，超过五十条时只留其他来源，项目轮不出全局对', () => {
  const records = Array.from({ length: 50 }, (_, i) => note(String(i), { type: 'preference' }))
  const result = candidates(records)
  expect(result).toHaveLength(1225)
  expect(result.every(pair => !pair.isRequired && pair.sources.includes('small-type'))).toBe(true)
  const local = note('local', { type: 'preference', scope: 'workspace', workspacePath: workspace.workspacePath })
  records[0].related = ['1']
  expect(candidates([...records, local], { scope: workspace })).toEqual([])
  const project = candidates([...records.slice(0, 49), local], { scope: workspace })
  expect(project).toHaveLength(49)
  expect(project.every(pair => pair.left === memberCopyKey(local))).toBe(true)
})

it('标签和旧原文能跨类型召回，名称与摘要里的罕见锚点比常见词得分高', () => {
  const a = note('a', { tags: ['atlas'], name: 'node:sqlite' })
  const b = note('b', { changeTrail: [{ kind: 'state-change', at: 1, previous: 'atlas' }] })
  const c = note('c', { summary: 'node:sqlite' })
  const d = note('d', { content: 'atlas node sqlite' })
  const result = candidates([a, b, c, d])
  const fromA = (r: MemoryRecord) => result.find(pair => pair.left === memberCopyKey(a) && pair.right === memberCopyKey(r))!
  expect(fromA(b)).toMatchObject({ sources: ['keyword'], isRequired: false })
  expect(fromA(c).score).toBeGreaterThan(fromA(d).score)
  expect(fromA(d).score).toBeGreaterThan(fromA(b).score)
})

it('同一稀有词两侧各有独有取值才加权，识别端口和版本尾缀，排除日期、年份和记忆 id', () => {
  function score(a: string, b: string) {
    const [pair] = candidates([note('mem_8100', { content: a }), note('mem_8200', { content: b })])
    expect(pair.sources).toContain('keyword')
    return pair.score
  }
  const plain = score('cache alpha', 'cache beta')
  expect(score('cache_v1', 'cache_v2')).toBeGreaterThan(plain)
  expect(score('cache 8100', 'cache 8200')).toBeGreaterThan(plain)
  expect(score('cache v1', 'cache v2')).toBeGreaterThan(plain)
  expect(score('cache 8100', 'cache')).toBe(score('cache alpha', 'cache'))
  expect(score('cache 8100 8200', 'cache 8100')).toBe(score('cache 8100 alpha', 'cache 8100'))
  expect(score('cache 1999年', 'cache 2020年')).toBe(score('cache alpha年', 'cache beta年'))
  expect(score('cache 1999年7月', 'cache 2020年6月')).toBe(score('cache alpha年7月', 'cache beta年6月'))
  expect(score('cache 1920', 'cache 2048')).toBeGreaterThan(plain)
  expect(score('cache 2000', 'cache 2048')).toBeGreaterThan(plain)
  expect(score('cache 第 2 步', 'cache 第 3 步')).toBe(score('cache 第 二 步', 'cache 第 三 步'))
  expect(score('cache 3 条', 'cache 4 条')).toBe(score('cache 三 条', 'cache 四 条'))
  expect(score('cache 1999-07-31', 'cache 2020/03/18')).toBe(score('cache alpha', 'cache beta/gamma/delta'))
  expect(score('cache 3月1日', 'cache 5月2日')).toBe(score('cache 三 月 一 日', 'cache 五 月 二 日'))
  expect(score('cache mem_8100', 'cache mem_8200')).toBe(score('cache mem alpha', 'cache mem beta'))
  expect(score('cache mem_manual-1', 'cache mem_manual-2')).toBe(score('cache mem manual alpha', 'cache mem manual beta'))
  expect(score('cache mem_manual-8100', 'cache mem_manual-8200')).toBe(score('cache mem manual alpha', 'cache mem manual beta'))
})

it('先排除全局对、超预算对、必带和小类型，再取最近四份有当前向量的项目副本', async () => {
  const center = note('center', { related: ['link'], content: '甲'.repeat(26_000) })
  const local = (id: string, patch: Partial<MemoryRecord> = {}) => note(id, { scope: 'workspace', workspacePath: '/atlas', ...patch })
  const blocked = [note('global'), local('large', { content: '乙'.repeat(26_000) }), local('link'),
    local('pending'), local('finding'), local('same', { type: center.type }), local('stale'), local('missing')]
  const others = Array.from({ length: 6 }, (_, i) => local('other' + i))
  const records = [center, ...blocked, ...others]
  const key = memberCopyKey(center)
  const input: CandidateInput = {
    scope: workspace, records, index: { entry: '', pages: {} },
    pending: [[key, memberCopyKey(blocked[3])]], findings: [[key, memberCopyKey(blocked[4])]],
  }
  const dir = await mkdtemp(join(tmpdir(), 'pm-neighbors-'))
  const source = { baseUrl: 'https://embed.test', model: 'test', enabled: true }
  const store = new VectorStore(dir, source)
  const vectors = new VectorLayer(dir, async () => undefined)
  try {
    vectors.configure(source)
    store.setMode({ dimensions: 2, sendDimensions: false })
    const present = records.filter(r => r.id !== 'missing')
    // 被排除的几份与中心同向，剩余六份按角度从远到近排列。
    store.write(present.map(r => ({
      kind: 'memory', copyKey: memberCopyKey(r), key: memoryFingerprint(r.id === 'stale' ? { ...r, content: '旧' } : r),
    })), present.map(r => {
      const angle = others.includes(r) ? (6 - others.indexOf(r)) / 10 : 0
      return new Float32Array([Math.cos(angle), Math.sin(angle)])
    }))
    const pairs = prepareCheckupPairs(input)
    const neighbors = await pairs.neighbors(vectors)
    expect(neighbors?.get(key)).toEqual(others.slice(2).reverse().map(memberCopyKey))
    expect(neighbors?.has(memberCopyKey(blocked[6]))).toBe(false)
    expect(neighbors?.has(memberCopyKey(blocked[7]))).toBe(false)
    const result = checkupCandidates({ ...input, neighbors }, pairs)
    expect(result.filter(p => p.isRequired)).toHaveLength(3)
    expect(result.filter(p => p.sources.includes('small-type'))).toHaveLength(1)
  } finally {
    store.close()
    vectors.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('项目轮全局记忆的八个关键词名额全留给项目，必带不占名额', () => {
  const center = note('center', { content: 'atlas globalgroup', related: ['p0'] })
  const globals = Array.from({ length: 10 }, (_, i) => note('g' + i, { content: 'globalgroup' }))
  // 项目内彼此更相似，只有全局这一端会选中跨层对。
  const locals = Array.from({ length: 10 }, (_, i) => note('p' + i, {
    scope: 'workspace', workspacePath: workspace.workspacePath, content: 'atlas localgroup',
  }))
  const result = candidates([center, ...globals, ...locals], { scope: workspace })
  const cross = result.filter(pair => pair.right === memberCopyKey(center))
  expect(cross.filter(pair => pair.isRequired)).toHaveLength(1)
  expect(cross.filter(pair => !pair.isRequired && pair.sources.includes('keyword'))).toHaveLength(8)
  expect(result.every(pair => locals.some(local => pair.left === memberCopyKey(local)))).toBe(true)
})

it('项目主题只收项目成员，未整理不成组，同会话认旧出处和历次锚，重合时只出一对', () => {
  const a = note('a', { scope: 'workspace', workspacePath: '/atlas', source: record().source })
  const b = note('b', { scope: 'workspace', workspacePath: '/atlas', sourceTrail: [{ ...a.source!, at: 1 }] })
  const global = note('g')
  const index = { entry: '', pages: { 'atlas.md': '# 图册\n- [甲](a.md "a")\n- [乙](b.md "b")\n- [丙](g.md "g")' } }
  const other = ['c', 'd'].map(id => note(id, { scope: 'workspace', workspacePath: '/atlas' }))
  const result = candidates([a, b, global, ...other], { scope: workspace, index })
  expect(result).toMatchObject([{ left: memberCopyKey(a), right: memberCopyKey(b), score: 0, isRequired: false }])
  expect(result[0].sources.sort()).toEqual(['session', 'topic'])
  expect(candidates([a, b], { scope: workspace })[0].sources).toEqual(['session'])
})

it('两个宿主的会话恰好同名不算同会话；没写宿主的和写明 DeepSeek Harness 的算同一个，同一个宿主的不看原文摘要', () => {
  const at = (extra: object) => ({ sourceTrail: [{ sessionId: 'same', eventRange: [1, 2] as [number, number], sourceMode: 'user-explicit', at: 1, ...extra }] })
  const pair = (left: object, right: object) => candidates([note('a', at(left)), note('b', at(right))]).map(p => p.sources)
  expect(pair({}, { host: 'antigravity', digest: 'ab' })).toEqual([])
  expect(pair({}, { host: 'dsh' })).toEqual([['session']])
  expect(pair({ host: 'antigravity', digest: 'ab' }, { host: 'antigravity', digest: 'cd' })).toEqual([['session']])
})

it('同会话先取关键词分数高的，再按创建时间距离补足四条', () => {
  const center = note('center', { source: record().source, createdAt: 100, content: '封面' })
  const others = [1, 95, 99, 102, 103, 105].map(createdAt => note(String(createdAt), {
    source: record().source, scope: 'workspace', workspacePath: '/atlas', createdAt,
    content: createdAt === 1 ? '封面' : '',
  }))
  // 让项目成员彼此优先选中，避免反向选择遮住全局这一端的排序。
  const group = others.map(r => ({ ...r, tags: ['版式', '画册'] }))
  const result = candidates([center, ...group], { scope: workspace })
  const chosen = result.filter(pair => pair.right === memberCopyKey(center) && pair.sources.includes('session'))
  expect(chosen.map(pair => pair.left).sort()).toEqual([group[0], group[2], group[3], group[4]].map(memberCopyKey).sort())
})

it('热门记忆自己选的都留，被别人选中的按分数最多留上限个，必带和小类型均不占上限', () => {
  const leaves = Array.from({ length: 32 }, (_, i) => note('leaf' + i, {
    content: 'term' + String.fromCharCode(97 + i % 26) + (i < 26 ? 'a' : 'b'),
  }))
  leaves[31].content += ' extra'
  const center = note('center', { content: leaves.map(r => r.content).join(' '), related: ['link'] })
  const records = [center, ...leaves, note('link'), note('same', { type: center.type })]
  const result = candidates(records)
  // 中心自己选了关键词前 8 个；另外 24 个叶子单方面选它，按分数留上限个；再加必带和小类型各一个。
  expect(result).toHaveLength(8 + CHECKUP_CANDIDATE_LIMIT + 2)
  expect(result.some(pair => pair.right === memberCopyKey(leaves[31]))).toBe(true)
  expect(result.some(pair => pair.isRequired)).toBe(true)
  expect(result.some(pair => pair.sources.includes('small-type'))).toBe(true)
  expect(candidates(records.reverse())).toEqual(result)
})

it('小类型里已经互比的同类记忆不占关键词名额：同类共同词再多，跨类型的那条也选得上', () => {
  // p 属于小类型，10 条同类记忆和它共同词更多；另一个大类型里只有 x 和它有共同词
  // x 那边同类（大类型）的 10 条也和它共同词更多，两端各自的前 8 名都被同类占满
  const siblings = Array.from({ length: 10 }, (_, i) => note('sib' + i, { type: 'preference', content: `cadence ledger rhythm tempo sib${i}` }))
  const p = note('p', { type: 'preference', content: 'cadence ledger rhythm tempo quarterly' })
  const near = Array.from({ length: 10 }, (_, i) => note('near' + i, { type: 'project', content: `kappa lambda sigma omega near${i}` }))
  const big = Array.from({ length: 50 }, (_, i) => note('big' + i, { type: 'project', content: `unrelated${i}` }))
  const x = note('x', { type: 'project', content: 'kappa lambda sigma omega quarterly' })
  const result = candidates([p, ...siblings, x, ...near, ...big])
  const [left, right] = [memberCopyKey(p), memberCopyKey(x)].sort()
  expect(result.find(pair => pair.left === left && pair.right === right)?.sources).toContain('keyword')
})

it('两条记忆互相选中时，各自被很多高分组合反向选满也不会被挤掉', () => {
  const source = record().source
  // 叶子数要让单方面选中 s、t 的超过上限：s、t 各自只选得走 8 片。
  const leaves = Array.from({ length: 30 }, (_, i) => note('leaf' + i, { content: `sa${i}x tb${i}y` }))
  const s = note('s', { source, content: leaves.map((_, i) => `sa${i}x`).join(' ') })
  const t = note('t', { source, content: leaves.map((_, i) => `tb${i}y`).join(' ') })
  const result = candidates([s, t, ...leaves])
  const [left, right] = [memberCopyKey(s), memberCopyKey(t)].sort()
  expect(result.find(pair => pair.left === left && pair.right === right)?.sources).toEqual(['session'])
  for (const copy of [left, right]) {
    expect(result.filter(pair => pair.left === copy || pair.right === copy).length).toBeLessThanOrEqual(12 + CHECKUP_CANDIDATE_LIMIT)
  }
})

it.each([300, 1000])('%i 条库共同词召回合计至少九成五、各类至少九成，必带和小类型短偏好全召回', count => {
  const { categories, maxLimited } = measureCheckupCandidates(generateCheckupFixture(count, 42))
  for (const [name, total] of Object.entries({ 相邻: 60, 跨时间: 120, 跨类型: 160, 跨主题: 55, 数字或版本: 55 })) {
    expect(categories[name].total, name).toBe(total)
    expect(categories[name].hits, name).toBeGreaterThanOrEqual(Math.ceil(total * 0.9))
  }
  expect(categories.有共同词合计.total).toBe(450)
  expect(categories.有共同词合计.hits).toBeGreaterThanOrEqual(428)
  expect(categories.必带).toEqual({ hits: 36, total: 36 })
  expect(categories.短偏好).toEqual({ hits: 50, total: 50 })
  expect(categories.无共同词.total).toBe(count === 300 ? 65 : 100)
  // 自己选的至多 12 个（关键词 8、主题会话 4），被选中的至多上限个。
  expect(maxLimited).toBeLessThanOrEqual(12 + CHECKUP_CANDIDATE_LIMIT)
})

it('同一对另有必带来源时仍保留关键词分数和命中来源', () => {
  const a = note('a', { content: 'atlas', related: ['b'] })
  const b = note('b', { content: 'atlas' })
  const [pair] = candidates([a, b])
  expect(pair.isRequired).toBe(true)
  expect(pair.sources).toEqual(expect.arrayContaining(['link', 'keyword']))
  expect(pair.score).toBeGreaterThan(0)
})

it('一个常见词覆盖超过八条时，数字差异不单独抬高分数', () => {
  const records = Array.from({ length: 9 }, (_, i) => note(String(i), { content: 'atlas ' + (8100 + i) }))
  const plain = candidates(records.map((r, i) => ({ ...r, content: 'atlas ' + String.fromCharCode(97 + i).repeat(3) })))
  // 对照组文字不同，平手时的次序也会变，按两端排序后逐字段比较。
  const byPair = (a: typeof plain[number], b: typeof plain[number]) => a.left.localeCompare(b.left) || a.right.localeCompare(b.right)
  expect(candidates(records).sort(byPair)).toEqual(plain.sort(byPair))
})

it('同主题和同会话分属两组时仍合计只取四条，未归主题的会话成员也能入选', () => {
  const center = note('center', { createdAt: 10, source: record().source })
  const topic = Array.from({ length: 5 }, (_, i) => note('t' + i, { content: '图册', createdAt: 11 + 2 * i }))
  const session = Array.from({ length: 5 }, (_, i) => note('s' + i, { content: '版式', createdAt: 12 + 2 * i, source: center.source }))
  const page = ['# 归档', ...[center, ...topic].map(r => `- [条目](file.md "${r.id}")`)].join('\n')
  const result = candidates([center, ...topic, ...session], { index: { entry: '', pages: { 'archive.md': page } } })
  const chosen = result.filter(pair => pair.left === memberCopyKey(center))
  expect(chosen.map(pair => pair.right).sort()).toEqual([session[0], session[1], topic[0], topic[1]].map(memberCopyKey))
})

it('准入五十一条中有一条超长时，其余五十条仍不走小类型', () => {
  const records = Array.from({ length: 51 }, (_, i) => note(String(i), { type: 'config' }))
  records[0].content = '长'.repeat(51000)
  expect(candidates(records)).toEqual([])
})

it('旧原文参与匹配，改过的端口与仍用旧端口的记录按当前取值加权', () => {
  const previous = [{ at: 1, kind: 'state-change', previous: 'atlas 8100' }]
  const b = note('b', { content: 'atlas 8100' })
  const score = (content: string) => candidates([note('a', { content, changeTrail: previous }), b])[0].score
  expect(score('8200')).toBeGreaterThan(score('beta'))
})

it('相同共同词下短记录优先，交换两端分数不变，输出按分数降序', () => {
  const a = note('a', { content: 'atlas' })
  const b = note('b', { content: 'atlas beta gamma delta' })
  const c = note('c', { content: 'atlas' })
  const result = candidates([a, b, c])
  // 三条只共享一个词，词数为 1、4、1。
  const short = Math.log(2)
  const long = short / Math.cbrt(4)
  expect(result.map(pair => pair.score)).toEqual([short, long, long])
  expect(candidates([a, b])[0].score).toBe(candidates([{ ...a, content: b.content }, { ...b, content: a.content }])[0].score)
})

it('千条库加入六十条汇总后，共同词召回下降不超过五个百分点', () => {
  const fixture = generateCheckupFixture(1000, 42)
  const before = measureCheckupCandidates(fixture).categories.有共同词合计
  const longer = withLongSummaries(fixture)
  expect(longer.records).toHaveLength(1060)
  expect(longer.records.slice(-60).every(r => r.content.length === 2000)).toBe(true)
  const after = measureCheckupCandidates(longer).categories.有共同词合计
  expect(after.total).toBe(450)
  expect(after.hits / after.total).toBeGreaterThanOrEqual(before.hits / before.total - 0.05)
})

it('输入倒序和随机重命名不改变平手时各类召回', () => {
  const fixture = generateCheckupFixture(300, 42)
  const original = measureCheckupCandidates(fixture).categories
  const records = [...fixture.records].reverse()
  expect(measureCheckupCandidates({ ...fixture, records }).categories).toEqual(original)
  const rename = (id: string) => createHash('sha256').update(id).digest('hex')
  const renamed = {
    records: records.map(r => ({ ...r, id: rename(r.id), related: r.related?.map(rename) })),
    pairs: fixture.pairs.map(p => ({ ...p, leftId: rename(p.leftId), rightId: rename(p.rightId) })),
    groups: fixture.groups.map(group => group.map(rename)),
    topics: Object.fromEntries(Object.entries(fixture.topics).map(([id, topic]) => [rename(id), topic])),
    hotId: rename(fixture.hotId),
  }
  expect(measureCheckupCandidates(renamed).categories).toEqual(original)
})

it('同次体检跨轮复用全局记录的词表，词频和名额仍按本轮计算', () => {
  const a = note('a', { content: 'atlas' })
  const b = note('b', { content: 'atlas' })
  const local = note('c', { content: 'atlas', scope: 'workspace', workspacePath: '/atlas' })
  const termCache: CandidateInput['termCache'] = new WeakMap()
  candidates([a, b], { termCache })
  const cached = termCache.get(a)
  expect(cached).toBeDefined()
  const pairs = candidates([local, a, b], { scope: workspace, termCache })
  expect(termCache.get(a)).toBe(cached)
  expect(pairs).toEqual(candidates([local, a, b], { scope: workspace }))
  const source: Source = 'keyword'
  expect(pairs.map(pair => pair.sources)).toEqual([[source], [source]])
})

it('超过名额的候选全部平手时，倒序和重命名都不改变实际选中的文字对', () => {
  const records = Array.from({ length: 24 }, (_, i) => note(String(i), { content: 'atlas word' + String.fromCharCode(97 + i) }))
  function selected(rows: MemoryRecord[]) {
    const labels = new Map(rows.map(r => [memberCopyKey(r), r.content]))
    return candidates(rows).map(p => [labels.get(p.left), labels.get(p.right)].sort().join('/')).sort()
  }
  const expected = selected(records)
  expect(expected.length).toBeGreaterThan(0)
  expect(selected([...records].reverse())).toEqual(expected)
  expect(selected(records.map(r => ({ ...r, id: createHash('sha256').update(r.id).digest('hex') })))).toEqual(expected)
})
