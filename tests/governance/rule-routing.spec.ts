import { describe, expect, it } from 'vitest'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { isDeepStrictEqual } from 'node:util'
import { layeredInstructions, type LayeredFile } from '../helpers/instructions.ts'
import { previousInstructionPrompt } from '../helpers/previous-instruction-prompt.ts'
import { record } from '../helpers/record.ts'
import { numberedRules, type InstructionFiles, type InstructionSource } from '../../src/governance/instructions.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import {
  compatRules, fullRuleBytes, prepareRoundRules, requiredRules, selectRules, ROUTE_MIN_BYTES, ROUTE_TOP_K,
  type BatchRules, type HistoryRow,
} from '../../src/governance/rule-routing.ts'
import { batchKey, batchMembers, checkContext, checkedTogether, instructionState, memberCopyKey } from '../../src/governance/checkup-plan.ts'
import { scanLineFingerprint } from '../../src/governance/changeset.ts'
import { buildSemanticPrompt, parseSemanticFindings, SEMANTIC_PROMPT_VERSION } from '../../src/governance/semantic-scan.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { Scope } from '../../src/scope.ts'

const GLOBAL: Scope = { kind: 'global' }
const W = '/work/w'
const PROJECT: Scope = { kind: 'workspace', workspacePath: W }

/** 和测试主题都不沾边的填充规则：每条约 1200 字节，二十条就超过路由阈值。 */
function filler(count: number): string {
  return Array.from({ length: count }, (_, i) => `${'〇'.repeat(400)}${String.fromCharCode(0x4e00 + i)}`).join('\n\n')
}

/** 一条记忆：名称、摘要用不参与比对的短标记，比对只看给的正文和标签。 */
function mem(id: string, content: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return record({ id, name: id, summary: '', content, ...extra })
}

const currentOf = (records: readonly MemoryRecord[]) => new Map(records.map(r => [memberCopyKey(r), scanLineFingerprint(r)]))

function route(files: InstructionFiles, batches: MemoryRecord[][], opts: {
  scope?: Scope; entries?: PendingDecision[] | undefined; history?: HistoryRow[] | undefined; isRouteAllowed?: boolean
} = {}) {
  return prepareRoundRules({
    files, scope: opts.scope ?? GLOBAL, batches, isRouteAllowed: opts.isRouteAllowed ?? true,
    entries: 'entries' in opts ? opts.entries : [], history: 'history' in opts ? opts.history : [], current: currentOf(batches.flat()),
  })
}

const carried = (b: BatchRules) => (b.kind === 'found' ? b.prompt.targets.map(t => t.rule.text) : [])
const files = (list: LayeredFile[]) => layeredInstructions(list)

/** 一条对规则条的未决条目（只填必带用到的字段）。 */
function entry(memoryId: string, copyScope: string, layer: string, rule: string, file = 'AGENTS.md'): PendingDecision {
  return {
    id: `pd_${memoryId}_${ruleId(rule)}`, kind: 'rule-conflict', memoryIds: [memoryId], workspaces: [copyScope], summary: '矛盾', baselineRef: rule,
    baselineTarget: { layer, file, ruleId: ruleId(rule) }, createdAt: 1, updatedAt: 1,
  } as unknown as PendingDecision
}

describe('全量大小', () => {
  // 抬头「层：global\n文件：AGENTS.md\n」32 字节；标题行「标题：规则\n」16 字节；「- rule=R1 」10 字节加正文加换行 1 字节
  const exact = '中'.repeat(5441) + 'ab' // 16325 字节：32 + 16 + 10 + 16325 + 1 = 16384
  it('按 UTF-8 字节、含抬头和标题行计：恰好等于阈值不路由，多一个字节就路由', () => {
    expect(ROUTE_MIN_BYTES).toBe(16_384)
    const at = files([{ layer: 'global', text: `# 规则\n\n${exact}` }])
    expect(fullRuleBytes(at.files)).toBe(16_384)
    expect(route(at, [[mem('m1', '无关')]]).fallback).toBe('small')
    const over = files([{ layer: 'global', text: `# 规则\n\n${exact}c` }])
    expect(fullRuleBytes(over.files)).toBe(16_385)
    expect(route(over, [[mem('m1', '无关')]]).fallback).toBeUndefined()
  })

  it('全带会被截成空段的单条大规则：全量大小照实算，超过阈值，走路由', () => {
    const big = files([{ layer: 'global', text: 'x'.repeat(70_000) }])
    expect(fullRuleBytes(big.files)).toBeGreaterThan(70_000)
    expect(compatRules(big)).toMatchObject({ kind: 'found', prompt: { text: '', targets: [] } })
    expect(route(big, [[mem('m1', '无关')]]).fallback).toBeUndefined()
  })

  it('读不出、被去重、没有规则的文件不计；两条链合计', () => {
    const one = files([{ layer: 'global', text: '统一用 pnpm' }])
    const base = fullRuleBytes(one.files)
    const more = files([
      { layer: 'global', text: '统一用 pnpm' },
      { layer: 'global', file: 'CLAUDE.md', text: '统一用 pnpm', keeper: 'AGENTS.md' },
      { layer: 'global', file: 'GONE.md', text: '读不出', read: 'unread' },
      { layer: 'global', file: 'EMPTY.md', text: '# 只有标题' },
    ])
    expect(fullRuleBytes(more.files)).toBe(base)
    const two = files([{ layer: 'global', text: '统一用 pnpm' }, { layer: W, text: '缩进两格' }])
    expect(fullRuleBytes(two.files)).toBe(base + Buffer.byteLength(`层：${W}\n文件：AGENTS.md\n- rule=R2 缩进两格\n`))
  })
})

describe('入选', () => {
  const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet']

  it('分数是两侧实义词的交集大小，拉丁字母不分大小写；没有共同词的不入选', () => {
    const f = files([{ layer: 'global', text: '统一用 PNPM 管理依赖\n\n注释用英文\n\n提交前跑测试' }])
    const picked = selectRules(mem('m1', '前端也用 pnpm 管理'), numberedRules(f.files), GLOBAL)
    // 「pnpm」「管理」两个共同词；另两条没有共同词
    expect([...picked]).toEqual([['R1', 2]])
  })

  it('每层取前 K 名，和第 K 名同分的全部入选；第 K 名之后分数更低的不入选', () => {
    expect(ROUTE_TOP_K).toBe(8)
    // 第 i 条规则含前 10-i 个词：分数 10、9、…、1，严格递减
    const ranked = files([{ layer: 'global', text: words.map((_, i) => words.slice(0, 10 - i).join(' ')).join('\n\n') }])
    const m = mem('m1', words.join(' '))
    expect([...selectRules(m, numberedRules(ranked.files), GLOBAL).keys()]).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8'])
    // 十条同分（都只含 alpha 加一个各自的词）：和第 K 名同分，全部入选
    const tied = files([{ layer: 'global', text: words.map(w => `alpha ${w}x`).join('\n\n') }])
    expect(selectRules(mem('m1', 'alpha'), numberedRules(tied.files), GLOBAL).size).toBe(10)
  })

  it('每层各取前 K 名：项目层的名次不挤占全局层', () => {
    const both = files([
      { layer: 'global', text: words.map((_, i) => words.slice(0, 10 - i).join(' ')).join('\n\n') },
      { layer: W, text: words.map((_, i) => `${words.slice(0, 10 - i).join(' ')} p`).join('\n\n') },
    ])
    const picked = selectRules(mem('m1', words.join(' '), { scope: 'workspace', workspacePath: W }), numberedRules(both.files), PROJECT)
    expect(picked.size).toBe(16)
  })

  it('锚点：记忆里带标点的整词是规则文字的子串就入选，不占名额；反过来（规则的词是记忆的子串）不算', () => {
    const top = words.slice(0, 8).map((_, i) => `${words.join(' ')} 第${'一二三四五六七八'[i]}`).join('\n\n')
    const f = files([{ layer: 'global', text: `${top}\n\n禁止读写/srv/cache` }])
    const numbered = numberedRules(f.files)
    // 前八条各有十个共同词；锚点规则只有 srv、cache 两个，排在 K 之外
    const picked = selectRules(mem('m1', `${words.join(' ')} 缓存放在 /srv/cache 下`), numbered, GLOBAL)
    expect(picked.size).toBe(9)
    expect(picked.get('R9')).toBe(2)
    const reversed = selectRules(mem('m1', `${words.join(' ')} 缓存放在 /srv/cache/tmp 下`), numbered, GLOBAL)
    expect(reversed.has('R9')).toBe(false)
  })

  it('排名最高的那条是锚点、未决条目必带或历史发现必带时，它不占名额：另外八条普通规则都在', () => {
    const vocab = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india']
    // 第一条和记忆的共同词最多；后面八条依次少一个，分数严格递减
    const top = `${vocab.join(' ')} 禁止读写/srv/cache`
    const plain = Array.from({ length: 8 }, (_, i) => vocab.slice(0, 8 - i).join(' '))
    const f = files([{ layer: 'global', text: [top, ...plain, filler(20)].join('\n\n') }])
    const all = [top, ...plain]
    const m = mem('m', vocab.join(' '))
    // 锚点
    expect(carried(route(f, [[{ ...m, content: `${vocab.join(' ')} /srv/cache` }]]).batches[0]!)).toEqual(all)
    // 未决条目必带
    expect(carried(route(f, [[m]], { entries: [entry('m', 'global', 'global', top)] }).batches[0]!)).toEqual(all)
    // 历史发现必带
    const history: HistoryRow[] = [{ members: batchMembers([m]), result: [{ memoryIds: ['m'], memoryScope: 'global', baselineTarget: { layer: 'global', file: 'AGENTS.md', ruleId: ruleId(top) } }] }]
    expect(carried(route(f, [[m]], { history }).batches[0]!)).toEqual(all)
    // 都不是时：前八名就是第一条到第八条，最后一条落选
    expect(carried(route(f, [[m]]).batches[0]!)).toEqual(all.slice(0, 8))
  })

  it('被去重的文件不打分、不占名额：名次只在留下的那一份里排', () => {
    const text = words.map((_, i) => words.slice(0, 10 - i).join(' ')).join('\n\n')
    const f = files([{ layer: 'global', file: 'CLAUDE.md', text, keeper: 'AGENTS.md' }, { layer: 'global', text }])
    // 被去重的 CLAUDE.md 占 R1–R10，留下的 AGENTS.md 是 R11–R20
    expect([...selectRules(mem('m1', words.join(' ')), numberedRules(f.files), GLOBAL).keys()]).toEqual(['R11', 'R12', 'R13', 'R14', 'R15', 'R16', 'R17', 'R18'])
  })

  it('项目轮里的全局记忆只给项目层的规则打分；项目记忆两层都打；全局轮照常', () => {
    const f = files([{ layer: 'global', text: '统一用 pnpm' }, { layer: W, text: '前端用 pnpm' }])
    const numbered = numberedRules(f.files)
    expect([...selectRules(mem('g', 'pnpm'), numbered, PROJECT).keys()]).toEqual(['R2'])
    expect([...selectRules(mem('p', 'pnpm', { scope: 'workspace', workspacePath: W }), numbered, PROJECT).keys()]).toEqual(['R1', 'R2'])
    expect([...selectRules(mem('g', 'pnpm'), numberedRules(files([{ layer: 'global', text: '统一用 pnpm' }]).files), GLOBAL).keys()]).toEqual(['R1'])
  })

  it('标签也参与比对：只改标签，入选就可能变', () => {
    const f = files([{ layer: 'global', text: '统一用 pnpm\n\n部署走 kubernetes' }])
    const numbered = numberedRules(f.files)
    expect([...selectRules(mem('m1', '无关'), numbered, GLOBAL).keys()]).toEqual([])
    expect([...selectRules(mem('m1', '无关', { tags: ['kubernetes'] }), numbered, GLOBAL).keys()]).toEqual(['R2'])
  })
})

describe('路由时一批带什么', () => {
  it('带出的规则按文件发现顺序、文件内顺序输出，规则号沿用整轮编号（没带的也占号）；成员顺序打乱后规则段、targets、键都一样', () => {
    const f = files([
      { layer: 'global', text: `${filler(20)}\n\n注释用英文` },
      { layer: 'global', file: 'CLAUDE.md', text: '统一用 pnpm 管理依赖' },
    ])
    const a = mem('ma', '注释写英文')
    const b = mem('mb', 'pnpm 管理')
    const [one] = route(f, [[a, b]]).batches
    const [two] = route(f, [[b, a]]).batches
    expect(carried(one!)).toEqual(['注释用英文', '统一用 pnpm 管理依赖'])
    expect(one).toEqual(two)
    expect(one!.kind === 'found' && one!.prompt.text).toBe('层：global\n文件：AGENTS.md\n- rule=R21 注释用英文\n层：global\n文件：CLAUDE.md\n- rule=R22 统一用 pnpm 管理依赖\n')
    const key = (rules: BatchRules, records: MemoryRecord[]) => batchKey(checkContext(SEMANTIC_PROMPT_VERSION, { model: 'm' }, instructionState(rules)), batchMembers(records))
    expect(key(one!, [a, b])).toBe(key(two!, [b, a]))
  })

  it('同分的候选跨文件时，预算只够一条装的是先发现的那份文件里的', () => {
    const half = '半'.repeat(21_000)
    const f = files([
      { layer: 'global', text: `${filler(1)}\n\n${half}甲 pnpm` },
      { layer: 'global', file: 'CLAUDE.md', text: `${half}乙 pnpm` },
    ])
    const [b] = route(f, [[mem('m1', 'pnpm')]]).batches
    expect(carried(b!)).toEqual([`${half}甲 pnpm`])
    expect(b).toMatchObject({ missed: { required: [], others: [{ rule: { text: `${half}乙 pnpm` } }] } })
  })

  it('多个成员：选中它的副本多的先装，再按分数和；文件抬头只在第一条装进去时扣一次', () => {
    // 预算只剩够装两条：被两份副本选中的 R2 先装；R1、R3 都只被一份选中，分数和高的 R3 装进去
    const big = '大'.repeat(10_900)
    const f = files([{ layer: 'global', text: [`${big}一 alpha`, `${big}二 alpha bravo`, `${big}三 bravo charlie delta`, filler(1)].join('\n\n') }])
    const [b] = route(f, [[mem('m1', 'alpha'), mem('m2', 'bravo charlie delta')]]).batches
    expect(carried(b!)).toEqual([`${big}二 alpha bravo`, `${big}三 bravo charlie delta`])
    expect(b).toMatchObject({ missed: { others: [{ id: 'R1' }] } })
    // 两条共用一份抬头
    expect(b!.kind === 'found' && b!.prompt.text.match(/^层：/gm)).toHaveLength(1)
  })

  it('必带先装；装不下的跳过，接着试后面的小规则；两条链各算各的上限', () => {
    const huge = '巨'.repeat(15_000) // 一条约 45 KB
    const f = files([
      { layer: 'global', text: [`${huge}甲`, `${huge}乙 pnpm`, '统一用 pnpm', filler(1)].join('\n\n') },
      { layer: W, text: `${huge}丙 pnpm` },
    ])
    const m = mem('m1', 'pnpm', { scope: 'workspace', workspacePath: W })
    const entries = [entry('m1', W, 'global', `${huge}甲`)]
    const [b] = route(f, [[m]], { scope: PROJECT, entries }).batches
    // 必带的「甲」先占了全局链；入选的「乙」装不下被跳过，后面的短规则照样装；项目链有自己的上限
    expect(carried(b!)).toEqual([`${huge}甲`, '统一用 pnpm', `${huge}丙 pnpm`])
    expect(b).toMatchObject({ missed: { required: [], others: [{ rule: { text: `${huge}乙 pnpm` } }] } })
  })

  it('必带超过上限：单条必带装不下、必带总量超限时后面的必带没装下，都记进没带上的必带', () => {
    const f = files([{ layer: 'global', text: ['x'.repeat(70_000), `${'甲'.repeat(15_000)}`, `${'乙'.repeat(15_000)}`, filler(1)].join('\n\n') }])
    const entries = [entry('m1', 'global', 'global', 'x'.repeat(70_000)), entry('m1', 'global', 'global', '甲'.repeat(15_000)), entry('m1', 'global', 'global', '乙'.repeat(15_000))]
    const [b] = route(f, [[mem('m1', '无关')]], { entries }).batches
    expect(carried(b!)).toEqual(['甲'.repeat(15_000)])
    expect(b!.kind === 'found' && b!.missed.required.map(t => t.id)).toEqual(['R1', 'R3'])
  })

  it('刚好等于上限的那条装得下，多一个字节就装不下', () => {
    // 抬头 32 字节 + 「- rule=R1 」10 字节 + 正文 + 换行 1 字节 = 65536
    const fits = 'y'.repeat(65_536 - 43)
    const exact = files([{ layer: 'global', text: `${fits}\n\n${filler(1)}` }])
    const entries = (text: string) => [entry('m1', 'global', 'global', text)]
    expect(carried(route(exact, [[mem('m1', '无关')]], { entries: entries(fits) }).batches[0]!)).toEqual([fits])
    const over = files([{ layer: 'global', text: `${fits}y\n\n${filler(1)}` }])
    expect(route(over, [[mem('m1', '无关')]], { entries: entries(`${fits}y`) }).batches[0]).toMatchObject({ prompt: { targets: [] }, missed: { required: [{ id: 'R1' }] } })
  })

  // 抬头「层：global\n文件：AGENTS.md\n」和「层：global\n文件：CLAUDE.md\n」都是 32 字节；一行「- rule=R1 」10 字节加正文加换行 1 字节
  it('装不下的那次尝试不扣它那份文件的抬头：后面一条刚好装满 65536 字节的照样装得下', () => {
    const exact = `pnpm ${'x'.repeat(65_488)}` // 32 + 10 + 65493 + 1 = 65536
    const tooBig = `规则太长 ${'y'.repeat(70_000)}`
    const f = files([{ layer: 'global', text: exact }, { layer: 'global', file: 'CLAUDE.md', text: tooBig }])
    // 必带的大规则先试、装不下；入选的那条随后装满整条链
    const [b] = route(f, [[mem('m', 'pnpm')]], { entries: [entry('m', 'global', 'global', tooBig, 'CLAUDE.md')] }).batches
    expect(carried(b!)).toEqual([exact])
    expect(b!.kind === 'found' && b!.missed.required.map(t => t.rule.text)).toEqual([tooBig])
  })

  it('同一份文件的抬头只扣一次：两条规则连抬头刚好 65536 字节都装得下，多一个字节第二条就装不下', () => {
    const small = 'pnpm 一' // 8 字节：一行 19 字节
    const fill = (n: number) => `pnpm ${'y'.repeat(n)}` // 32 + 19 + 10 + (5 + n) + 1 = 65536 时 n = 65469
    const at = files([{ layer: 'global', text: `${small}\n\n${fill(65_469)}` }])
    expect(carried(route(at, [[mem('m', 'pnpm')]]).batches[0]!)).toEqual([small, fill(65_469)])
    const over = files([{ layer: 'global', text: `${small}\n\n${fill(65_470)}` }])
    expect(carried(route(over, [[mem('m', 'pnpm')]]).batches[0]!)).toEqual([small])
  })

  it('有可外发的规则、这一批一条都没挑出：规则段为空并带标记；文件里本来没有规则的不带标记', () => {
    const f = files([{ layer: 'global', text: filler(20) }])
    const [b] = route(f, [[mem('m1', '无关')]]).batches
    expect(b).toMatchObject({ kind: 'found', prompt: { text: '', targets: [], isNothingPicked: true }, missed: { required: [], others: [] } })
    expect(compatRules(files([{ layer: 'global', text: '# 只有标题' }]))).toEqual({ kind: 'found', prompt: { text: '', targets: [] }, missed: { required: [], others: [] } })
  })

  it('两批先后装包互不影响；完整 files 和每份来源的规则都不被改写', () => {
    const f = files([{ layer: 'global', text: `${filler(20)}\n\n统一用 pnpm\n\n注释用英文` }])
    const before = structuredClone(f.files.map(s => ({ ...s, rules: [...s.rules], terms: [...s.terms] })))
    const result = route(f, [[mem('m1', 'pnpm')], [mem('m2', '注释')]])
    expect(result.batches.map(carried)).toEqual([['统一用 pnpm'], ['注释用英文']])
    expect(route(f, [[mem('m2', '注释')]]).batches.map(carried)).toEqual([['注释用英文']])
    expect(isDeepStrictEqual(f.files.map(s => ({ ...s, rules: [...s.rules], terms: [...s.terms] })), before)).toBe(true)
  })
})

describe('不路由时照现在的装法全带', () => {
  const big = '长'.repeat(30_000)
  /** 全局链被一条超长规则挡住（装不下就停掉这条链），项目链正常。 */
  const tall = () => files([
    { layer: 'global', text: `宽规则\n\n${filler(20)}` },
    { layer: 'global', file: 'CLAUDE.md', text: `${big}\n\n具体规则` },
    { layer: W, text: '项目规则 pnpm' },
  ])
  const sample = [mem('p1', 'pnpm', { scope: 'workspace', workspacePath: W })]

  it.each([
    ['规则少（不超过阈值）', 'small'],
    ['调用方不让（全部重查没做完）', 'disallowed'],
    ['账本读不全，必带算不出来', 'required-unknown'],
    ['历史行读不出，必带算不出来', 'required-unknown'],
  ] as const)('%s：每批的规则段、编号、顺序和读取器的全带规则段逐字一致，没带出的可外发规则都进没带上，来源不被改写', (name, reason) => {
    const f = name.startsWith('规则少') ? files([{ layer: 'global', text: '宽规则' }, { layer: 'global', file: 'CLAUDE.md', text: '具体规则' }, { layer: W, text: '项目规则 pnpm' }]) : tall()
    const snapshot = JSON.stringify(f.files)
    const result = route(f, [sample, sample], {
      scope: PROJECT, isRouteAllowed: name !== '调用方不让（全部重查没做完）',
      ...(name.startsWith('账本') ? { entries: undefined } : {}), ...(name.startsWith('历史行') ? { history: undefined } : {}),
    })
    expect(result.fallback).toBe(reason)
    for (const b of result.batches) {
      expect(b.kind === 'found' && b.prompt.text).toBe(f.prompt.text)
      expect(b.kind === 'found' && b.prompt.targets.map(t => t.id)).toEqual(f.prompt.targets.map(t => t.id))
      const sendable = numberedRules(f.files).flatMap(n => n.rules).filter(t => !f.prompt.targets.some(x => x.id === t.id))
      expect(b.kind === 'found' && b.missed.others.map(t => t.id)).toEqual(sendable.map(t => t.id))
    }
    expect(JSON.stringify(f.files)).toBe(snapshot)
  })

  it('全带时全局链遇到第一条装不下的规则就停：后面更宽泛的文件不再装', () => {
    const [b] = route(tall(), [sample], { scope: PROJECT, isRouteAllowed: false }).batches
    expect(carried(b!)).toEqual(['项目规则 pnpm'])
  })

  it('第二批路由时抛错：整轮退回全带，不出现一批路由、一批全带', () => {
    const f = tall()
    const broken = mem('p2', 'pnpm', { scope: 'workspace', workspacePath: W })
    Object.defineProperty(broken, 'tags', { get() { throw new Error('标签读不出') } })
    const result = route(f, [sample, [broken]], { scope: PROJECT })
    expect(result.fallback).toBe('error')
    expect((result.error as Error).message).toBe('标签读不出')
    expect(result.batches.map(carried)).toEqual([['项目规则 pnpm'], ['项目规则 pnpm']])
  })

  it('第一批路由的结果和全带不同时，第二批路由抛错：第一批也换回全带', () => {
    const f = files([
      { layer: 'global', text: `宽规则\n\n${filler(20)}` },
      { layer: W, text: '项目规则 pnpm\n\n缩进两格' },
    ])
    const first = [mem('p1', 'pnpm', { scope: 'workspace', workspacePath: W })]
    // 单独路由时第一批只带「项目规则 pnpm」，全带时两条项目规则都在
    expect(route(f, [first], { scope: PROJECT }).batches.map(carried)).toEqual([['项目规则 pnpm']])
    const full = carried(compatRules(f))
    expect(full).toEqual(expect.arrayContaining(['项目规则 pnpm', '缩进两格']))
    const broken = mem('p2', 'pnpm', { scope: 'workspace', workspacePath: W })
    Object.defineProperty(broken, 'tags', { get() { throw new Error('标签读不出') } })
    const result = route(f, [first, [broken]], { scope: PROJECT })
    expect(result.fallback).toBe('error')
    expect(result.batches.map(carried)).toEqual([full, full])
  })

  it('不路由时不做格子筛选：项目轮的全局记忆照样看到全局层规则', () => {
    const f = files([{ layer: 'global', text: '统一用 pnpm' }, { layer: W, text: '缩进两格' }])
    expect(route(f, [[mem('g', '无关')]], { scope: PROJECT }).batches.map(carried)).toEqual([['统一用 pnpm', '缩进两格']])
  })

  it('没有指令文件、层取不到：每批原样带出这个状态', () => {
    expect(route({ kind: 'none' }, [sample]).batches).toEqual([{ kind: 'none' }])
    expect(route({ kind: 'unavailable', reason: 'x' }, [sample]).batches).toEqual([{ kind: 'unavailable' }])
  })
})

describe('格子（路由时）', () => {
  const f = () => files([{ layer: 'global', text: `统一用 pnpm\n\n${filler(20)}` }, { layer: W, text: '前端也用 pnpm' }])

  it('只有全局记忆的项目批不带全局层规则；混合批里全局层规则由项目记忆带进来，全局记忆也看得到', () => {
    const g = mem('g', 'pnpm')
    const p = mem('p', 'pnpm', { scope: 'workspace', workspacePath: W })
    expect(route(f(), [[g]], { scope: PROJECT }).batches.map(carried)).toEqual([['前端也用 pnpm']])
    expect(route(f(), [[g, p]], { scope: PROJECT }).batches.map(carried)).toEqual([['统一用 pnpm', '前端也用 pnpm']])
  })

  it('全局轮里全局记忆照常给全局层打分', () => {
    const only = files([{ layer: 'global', text: `统一用 pnpm\n\n${filler(20)}` }])
    expect(route(only, [[mem('g', 'pnpm')]]).batches.map(carried)).toEqual([['统一用 pnpm']])
  })
})

describe('必带', () => {
  const rules = `统一用 pnpm\n\n缩进两格\n\n${filler(20)}`

  it('自己格子里未决的条目指向的规则必带：记忆改得和规则毫无共同词也带；别的格子、已结清、副本不在输入里的不算', () => {
    const f = files([{ layer: 'global', text: rules }, { layer: W, text: '前端用 yarn' }])
    const p = mem('p', '完全无关的内容', { scope: 'workspace', workspacePath: W })
    const settled = { ...entry('p', W, 'global', '缩进两格'), settled: { at: 1, verdict: 'dismiss' } } as unknown as PendingDecision
    const elsewhere = entry('g', 'global', 'global', '缩进两格')
    const missing = entry('gone', W, W, '前端用 yarn')
    const [b] = route(f, [[p]], { scope: PROJECT, entries: [entry('p', W, 'global', '统一用 pnpm'), settled, elsewhere, missing] }).batches
    expect(carried(b!)).toEqual(['统一用 pnpm'])
  })

  it('条目指向被去重的文件：带的是 keeper 上同一条；规则已不在文件里时不带', () => {
    const f = files([{ layer: 'global', text: rules }, { layer: 'global', file: 'CLAUDE.md', text: rules, keeper: 'AGENTS.md' }])
    const m = mem('m', '无关')
    const [b] = route(f, [[m]], { entries: [entry('m', 'global', 'global', '缩进两格', 'CLAUDE.md'), entry('m', 'global', 'global', '已经删掉的规则')] }).batches
    expect(b!.kind === 'found' && b!.prompt.targets.map(t => [t.source.file, t.rule.text])).toEqual([['AGENTS.md', '缩进两格']])
  })

  it('库里旧行的纵向发现：那份副本的行指纹没变就必带；别的规则改了引起重选、同一行里别的成员变了、只改了标签都照样带；副本变了就不带', () => {
    const before = files([{ layer: 'global', text: rules }])
    const m = mem('m', '注释写中文')
    const other = mem('o', '别的记忆')
    const row = (members: MemoryRecord[], file = 'AGENTS.md'): HistoryRow => ({
      members: batchMembers(members),
      result: [{ memoryIds: ['m'], memoryScope: 'global', baselineTarget: { layer: 'global', file, ruleId: ruleId('缩进两格') } }],
    })
    const history = [row([m, other])]
    // 别的规则改了（会引起重选），这条照样在
    const after = files([{ layer: 'global', text: `统一用 yarn\n\n缩进两格\n\n${filler(20)}` }])
    expect(carried(route(after, [[m, { ...other, content: '别的记忆改过' }]], { history }).batches[0]!)).toEqual(['缩进两格'])
    // 只改了标签：行指纹不变，照样带
    expect(carried(route(before, [[{ ...m, tags: ['新标签'] }]], { history }).batches[0]!)).toEqual(['缩进两格'])
    // 副本自己变了：不带
    expect(carried(route(before, [[{ ...m, content: '注释改写成英文' }]], { history }).batches[0]!)).toEqual([])
    // 规则删了：不带
    const removed = files([{ layer: 'global', text: `统一用 pnpm\n\n${filler(20)}` }])
    expect(carried(route(removed, [[m]], { history }).batches[0]!)).toEqual([])
    // 发现指向被去重的文件：转到 keeper 上
    const dup = files([{ layer: 'global', text: rules }, { layer: 'global', file: 'CLAUDE.md', text: rules, keeper: 'AGENTS.md' }])
    const [b] = route(dup, [[m]], { history: [row([m], 'CLAUDE.md')] }).batches
    expect(b!.kind === 'found' && b!.prompt.targets.map(t => t.source.file)).toEqual(['AGENTS.md'])
  })

  it('同 id 的全局副本和项目副本各算各的：条目记的是哪一份，只给那一份必带', () => {
    const f = files([{ layer: 'global', text: rules }, { layer: W, text: '前端用 yarn' }])
    const projectCopy = mem('s', '无关', { scope: 'workspace', workspacePath: W })
    const required = requiredRules({
      scope: PROJECT, numbered: numberedRules(f.files), entries: [entry('s', 'global', W, '前端用 yarn')], history: [],
      current: currentOf([projectCopy, mem('s', '无关')]),
    })
    expect([...required.keys()]).toEqual([memberCopyKey(mem('s', '无关'))])
  })
})

describe('一批最终没有规则条时的提示词', () => {
  const r = [mem('m1', '无关')]
  const userOf = (b: BatchRules) => buildSemanticPrompt(r, b.kind === 'found' ? b.prompt : null, W).user
  const keyOf = (b: BatchRules) => instructionState(b)

  it('没有指令文件、层取不到、文件里没有规则、没挑出、全被上限挡掉：五种状态各自的说明，后两种不说没有基线', () => {
    const none = route({ kind: 'none' }, [r]).batches[0]!
    const unavailable = route({ kind: 'unavailable', reason: 'x' }, [r]).batches[0]!
    const noRules = route(files([{ layer: 'global', text: '# 只有标题' }]), [r]).batches[0]!
    const nothingPicked = route(files([{ layer: 'global', text: filler(20) }]), [r]).batches[0]!
    const blocked = route(files([{ layer: 'global', text: `${'x'.repeat(70_000)}\n\n${filler(1)}` }]), [r], { entries: [entry('m1', 'global', 'global', 'x'.repeat(70_000))] }).batches[0]!
    for (const b of [none, unavailable]) expect(userOf(b)).toContain('无权威配置基线')
    expect(userOf(noRules)).not.toContain('无权威配置基线')
    expect(userOf(noRules)).not.toContain('没有挑出相关的规则条')
    for (const b of [nothingPicked, blocked]) {
      expect(userOf(b)).not.toContain('无权威配置基线')
      expect(userOf(b)).toContain('这一批没有挑出相关的规则条')
    }
    // 键：没有、取不到、有来源但这一批为空，三者互不相同
    expect(new Set([keyOf(none), keyOf(unavailable), keyOf(nothingPicked)]).size).toBe(3)
    expect(keyOf(blocked)).toBe(keyOf(nothingPicked))
    // 提示词不同（一个带「没有挑出」的说明），键也不同
    expect(keyOf(noRules)).not.toBe(keyOf(nothingPicked))
  })

  it('检查项目时说明基线取自这个项目的指令文件，不说成是全部指令文件', () => {
    const b = route(files([{ layer: W, text: '统一用 pnpm' }]), [r], { scope: PROJECT }).batches[0]!
    const user = userOf(b)
    expect(user).toContain(`下面的基线是取自项目 ${W} 的指令文件（含全局层）的规则条`)
    expect(user).not.toContain(`下面的基线是项目 ${W} 的指令文件`)
  })

  it('这一批一条规则都没带出时，模型回的纵向发现丢掉', () => {
    const b = route(files([{ layer: 'global', text: `统一用 pnpm\n\n${filler(20)}` }]), [r]).batches[0]!
    expect(carried(b)).toEqual([])
    const raw = JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['m1'], rule: 'R1', summary: '矛盾', suggestedAction: '改' }] })
    expect(parseSemanticFindings(raw, new Set(['m1']), { targets: b.kind === 'found' ? b.prompt.targets : [], scopes: new Map([['m1', 'global']]) })).toEqual([])
  })
})

describe('这份副本和这条规则一起查过', () => {
  const f = () => files([{ layer: 'global', text: `统一用 pnpm\n\n${'巨'.repeat(22_000)} yarn\n\n${filler(20)}` }])
  const target = (rule: string) => ({ layer: 'global', file: 'AGENTS.md', ruleId: ruleId(rule) })
  const a = mem('a', 'pnpm')
  const b = mem('b', 'yarn')
  /** 两批：a 一批、b 一批，各自按路由装好，按给的状态标成这次查过或命中。 */
  function batches(over: Partial<{ sent: 'ok' | 'failed'; hit: boolean }>[] = [{ sent: 'ok' }, { sent: 'ok' }]) {
    const rules = route(f(), [[a], [b]]).batches
    return [[a], [b]].map((records, i) => ({
      members: batchMembers(records), rules: rules[i]!,
      hit: over[i]?.hit === true ? { key: 'k', checkedAt: 1, members: batchMembers(records), result: [] } : undefined,
      ...(over[i]?.sent !== undefined ? { sent: over[i]!.sent } : {}),
    }))
  }
  const copyA = memberCopyKey(a)

  it('同一个有效、身份可靠的批，成员里有这份副本，最终带出里有这条规则：算；命中的批（没重发）也算', () => {
    expect(checkedTogether(batches(), copyA, target('统一用 pnpm'), () => true)).toBeDefined()
    expect(checkedTogether(batches([{ hit: true }, { sent: 'ok' }]), copyA, target('统一用 pnpm'), () => true)).toBeDefined()
  })

  it('副本和规则在不同批、规则只在候选里没装下、批无效（这次失败或没发）、批身份不可靠：都不算', () => {
    // 「yarn」那条规则在 b 的批里，不在 a 的批里
    expect(checkedTogether(batches(), copyA, target(`${'巨'.repeat(22_000)} yarn`), () => true)).toBeUndefined()
    expect(checkedTogether(batches([{ sent: 'failed' }, { sent: 'ok' }]), copyA, target('统一用 pnpm'), () => true)).toBeUndefined()
    expect(checkedTogether(batches([{}, { sent: 'ok' }]), copyA, target('统一用 pnpm'), () => true)).toBeUndefined()
    expect(checkedTogether(batches(), copyA, target('统一用 pnpm'), () => false)).toBeUndefined()
    // 候选里有、因上限没装下：b 的批必带三条大规则，只装得下前两条
    const big = (n: string) => `${n}${'巨'.repeat(10_000)}`
    const three = files([{ layer: 'global', text: [big('一'), big('二'), big('三'), filler(1)].join('\n\n') }])
    const entries = ['一', '二', '三'].map(n => entry('b', 'global', 'global', big(n)))
    const [rules] = route(three, [[b]], { entries }).batches
    expect(rules!.kind === 'found' && rules!.missed.required.map(t => t.rule.text)).toEqual([big('三')])
    const one = [{ members: batchMembers([b]), rules: rules!, hit: undefined, sent: 'ok' as const }]
    expect(checkedTogether(one, memberCopyKey(b), { layer: 'global', file: 'AGENTS.md', ruleId: ruleId(big('二')) }, () => true)).toBeDefined()
    expect(checkedTogether(one, memberCopyKey(b), { layer: 'global', file: 'AGENTS.md', ruleId: ruleId(big('三')) }, () => true)).toBeUndefined()
  })
})

describe('批缓存键', () => {
  const llm = { provider: 'p', model: 'm' }
  const keyOf = (f: InstructionFiles, records: MemoryRecord[], opts: Parameters<typeof route>[2] = {}) => {
    const [rules] = route(f, [records], opts).batches
    return batchKey(checkContext(SEMANTIC_PROMPT_VERSION, llm, instructionState(rules!)), batchMembers(records))
  }
  const base = `统一用 pnpm\n\n缩进两格\n\n${filler(20)}`
  const m = mem('m1', 'pnpm 缩进')

  it('最终规则段、带出规则的身份、文件状态、成员、上下文都不变：键不变；未决条目变了但最终集合没变也一样', () => {
    const f = files([{ layer: 'global', text: base }])
    const key = keyOf(f, [m])
    expect(keyOf(files([{ layer: 'global', text: base }]), [m])).toBe(key)
    // 条目指向的规则本来就入选了：带出的集合不变
    expect(keyOf(f, [m], { entries: [entry('m1', 'global', 'global', '统一用 pnpm')] })).toBe(key)
  })

  it('路由和不路由互换、最终带出的一样：键相同；带出的不一样：键不同', () => {
    // 两条规则都入选、全带也正好是这两条：规则少不路由，和路由时最终输入相同
    const small = files([{ layer: 'global', text: '统一用 pnpm\n\n缩进两格' }])
    const routedSame = files([{ layer: 'global', text: `统一用 pnpm\n\n缩进两格\n\n${'〇'.repeat(6000)}` }])
    expect(route(small, [[m]]).fallback).toBe('small')
    expect(route(routedSame, [[m]]).fallback).toBeUndefined()
    expect(keyOf(routedSame, [m])).toBe(keyOf(small, [m]))
    expect(keyOf(routedSame, [m], { isRouteAllowed: false })).not.toBe(keyOf(routedSame, [m]))
  })

  it.each([
    ['前面插一条规则引起改号', `先读文档\n\n${base}`],
    ['原先没入选的规则挤进前 K', `${base}\n\n${Array.from({ length: 8 }, (_, i) => `pnpm 缩进 ${'abcdefgh'[i]}`).join('\n\n')}`],
    ['规则变长改变装包', `统一用 pnpm 管理全部依赖\n\n缩进两格\n\n${filler(20)}`],
  ] as const)('%s：键变', (_, text) => {
    expect(keyOf(files([{ layer: 'global', text }]), [m])).not.toBe(keyOf(files([{ layer: 'global', text: base }]), [m]))
  })

  it('规则段和带出的规则都不变，只有带出规则所在文件的读取状态或去重关系变了：键变', () => {
    const [rules] = route(files([{ layer: 'global', text: base }]), [[m]]).batches
    if (rules!.kind !== 'found') throw new Error('应有来源')
    const withSource = (change: Partial<InstructionSource>): BatchRules => {
      const source = { ...rules!.prompt.targets[0]!.source, ...change }
      return { ...rules!, prompt: { ...rules!.prompt, targets: rules!.prompt.targets.map(t => ({ ...t, source })) } }
    }
    const key = instructionState(rules!)
    expect(instructionState(withSource({}))).toBe(key)
    expect(instructionState(withSource({ read: 'unread' }))).not.toBe(key)
    expect(instructionState(withSource({ keeper: 'KEEP.md' }))).not.toBe(key)
  })

  it('规则段文字一样、规则身份不同（密钥遮盖后同形）：键变', () => {
    const other = `${FAKE_SECRET.sk.slice(0, -1)}b`
    const withKey = (secret: string) => files([{ layer: 'global', text: `统一用 pnpm 拉取，凭据 ${secret}\n\n${filler(20)}` }])
    const [a] = route(withKey(FAKE_SECRET.sk), [[m]]).batches
    const [b] = route(withKey(other), [[m]]).batches
    expect(a!.kind === 'found' && b!.kind === 'found' && a!.prompt.text === b!.prompt.text).toBe(true)
    expect(keyOf(withKey(other), [m])).not.toBe(keyOf(withKey(FAKE_SECRET.sk), [m]))
  })

  it('只改标签改变了入选：键变；同样的规则文字换到另一份文件：键变；文件变成被去重（带出的改从 keeper 来）：键变', () => {
    const f = files([{ layer: 'global', text: base }])
    const key = keyOf(f, [m])
    expect(keyOf(f, [{ ...m, tags: ['〇〇'] }])).not.toBe(key)
    expect(keyOf(files([{ layer: 'global', file: 'CLAUDE.md', text: base }]), [m])).not.toBe(key)
    const kept = files([{ layer: 'global', file: 'KEEP.md', text: base }, { layer: 'global', text: base, keeper: 'KEEP.md' }])
    expect(keyOf(kept, [m])).not.toBe(key)
  })
})

describe('不路由时和原来的全带装法逐字一致', () => {
  it('固定种子的随机输入（两层、多文件、超长规则、去重和读不出的文件）：规则段、编号、来源身份都一样', () => {
    let a = 20261201
    const rand = () => {
      a = (a + 0x6d2b79f5) | 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const sizes = [5, 40, 900, 9_000, 30_000, 70_000]
    for (let run = 0; run < 100; run++) {
      const list: LayeredFile[] = []
      for (const layer of ['global', W]) {
        const count = 1 + Math.floor(rand() * 3)
        for (let i = 0; i < count; i++) {
          const file = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'][i]!
          const rules = Array.from({ length: Math.floor(rand() * 4) }, (_, k) => `规则${run}-${layer.length}-${i}-${k} ${'x'.repeat(sizes[Math.floor(rand() * sizes.length)]!)}`)
          const roll = rand()
          const first = list.find(f => f.layer === layer)
          if (roll < 0.15 && first !== undefined && first.keeper === undefined && first.read !== 'unread') list.push({ layer, file, text: first.text, keeper: first.file ?? 'AGENTS.md' })
          else list.push({ layer, file, text: rules.join('\n\n'), ...(roll > 0.9 ? { read: 'unread' as const } : {}) })
        }
      }
      const f = files(list)
      const want = previousInstructionPrompt(f.files)
      const got = compatRules(f)
      const shape = (p: { text: string; targets: { id: string; source: InstructionSource; rule: { ruleId: string } }[] }) =>
        [p.text, p.targets.map(t => [t.id, t.source.layer, t.source.file, t.rule.ruleId])]
      expect(got.kind === 'found' && shape(got.prompt), `第 ${run} 组`).toEqual(shape(want))
      expect(got.kind === 'found' && got.prompt.targets.every((t, i) => t.source === want.targets[i]!.source), `第 ${run} 组`).toBe(true)
    }
  }, 60_000)
})
