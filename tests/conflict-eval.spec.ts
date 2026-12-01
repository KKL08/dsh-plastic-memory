import { describe, expect, it } from 'vitest'
import { CASES, caseSchema, CATEGORIES, SURFACES, CRITERIA } from './fixtures/conflict-eval.ts'
import { buildSemanticPrompt } from '../src/governance/semantic-scan.ts'
import { classify, score } from '../scripts/conflict-eval/scoring.ts'

describe('冲突复现题集', () => {
  it('题目格式合法，四种发现、三个面、四个判据都有覆盖', () => {
    for (const item of CASES) expect(caseSchema.safeParse(item).success, item.id).toBe(true)
    expect(new Set(CASES.map(c => c.id)).size).toBe(CASES.length)
    for (const category of CATEGORIES) expect(CASES.some(c => c.expected === category)).toBe(true)
    for (const surface of SURFACES) expect(CASES.some(c => c.surface === surface)).toBe(true)
    for (const criterion of CRITERIA) expect(CASES.some(c => c.criterion === criterion)).toBe(true)
    expect(CASES.filter(c => c.expected === 'none').length).toBeGreaterThanOrEqual(4)
    expect(caseSchema.safeParse({ ...CASES[0], expected: 'unknown' }).success).toBe(false)
    expect(caseSchema.safeParse({ ...CASES[0], records: [] }).success).toBe(false)
  })
  it('只按输出的类型归类，不拿说明文字改判', () => {
    expect(classify([{ type: 'conflict', summary: '这是例外，时间变化' }])).toEqual(['contradiction'])
    expect(classify([{ type: 'redundancy' }])).toEqual(['other'])
  })
  it('错分同时计漏报和误报，调用失败单独计数', () => {
    const report = score([
      { expected: 'change', predicted: ['contradiction'], failed: false },
      { expected: 'contradiction', predicted: ['contradiction', 'contradiction'], failed: false },
      { expected: 'none', predicted: [], failed: false },
      { expected: 'exception', predicted: [], failed: true },
    ])
    expect(report.classes.contradiction).toMatchObject({ hits: 1, misses: 0, falsePositives: 1, falsePositiveRate: 1 / 3 })
    expect(report.classes.change).toMatchObject({ hits: 0, misses: 1 })
    expect(report.classes.exception).toMatchObject({ misses: 1 })
    expect(report).toMatchObject({ exact: 2, total: 4, failures: 1 })
  })
})

it('走真实的提示词和解析，不把期望结论交给模型', async () => {
  const { evaluate } = await import('../scripts/eval-conflict.ts')
  const calls: string[] = []
  const report = await evaluate({ model: 'fixture-model', async complete(input) {
    calls.push(input.user)
    return '{"findings":[]}'
  } })
  expect(calls).toHaveLength(CASES.length)
  expect(calls[0]).toContain(CASES[0].records[0].content)
  expect(calls[0]).not.toContain(CASES[0].conclusion)
  expect(report.summary).toMatchObject({ total: CASES.length, failures: 0, exact: 5 })
  expect(report.verticalContradictions.missRate).toBe(1)
})

it('模型调用失败记成失败，不算答对无问题题', async () => {
  const { evaluate } = await import('../scripts/eval-conflict.ts')
  const report = await evaluate({ async complete() { throw new Error('offline') } })
  expect(report.summary).toMatchObject({ failures: CASES.length, exact: 0 })
})

it('带 key 的整套只能手动触发，缺 key 在安装宿主前就退出', async () => {
  const { readFileSync } = await import('node:fs')
  const { spawnSync } = await import('node:child_process')
  const { parse } = await import('yaml')
  const workflow = parse(readFileSync(new URL('../.github/workflows/conflict-eval.yml', import.meta.url), 'utf8'))
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
  const result = spawnSync('bash', ['scripts/conflict-eval/run.sh'], {
    env: { ...process.env, DEEPSEEK_API_KEY: '' }, encoding: 'utf8',
  })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('DEEPSEEK_API_KEY is required')
})

it('缺字段的题不合法；阈值在文件里写死、附理由', async () => {
  const { THRESHOLDS } = await import('../scripts/conflict-eval/thresholds.ts')
  for (const key of ['id', 'surface', 'records', 'baseline', 'expected', 'conclusion']) {
    const incomplete: Record<string, unknown> = { ...CASES[0] }
    delete incomplete[key]
    expect(caseSchema.safeParse(incomplete).success, key).toBe(false)
  }
  for (const category of CATEGORIES) {
    expect(THRESHOLDS[category].minRecall).toBeGreaterThanOrEqual(0.8)
    expect(THRESHOLDS[category].maxFalsePositiveRate).toBeLessThanOrEqual(0.05)
    expect(THRESHOLDS[category].reason.length).toBeGreaterThan(0)
  }
})

it('评估题的基线也切成规则，合法标识能解析成纵向发现', async () => {
  const { evaluate } = await import('../scripts/eval-conflict.ts')
  const report = await evaluate({ async complete({ user }) {
    const rule = /- rule=(R\d+)/.exec(user)?.[1]
    const id = /- id=(\S+)/.exec(user)?.[1]
    return JSON.stringify({ findings: rule && id ? [{ type: 'conflict', memoryIds: [id], rule, summary: '矛盾', suggestedAction: '确认' }] : [] })
  } })
  expect(report.results[0]!.predicted).toEqual(['contradiction'])
  expect(report.results[0]!.result.findings[0]).toHaveProperty('baselineTarget.ruleId')
})

it('项目题的规则层、文件和检查项目与题意相符', async () => {
  const { evaluate } = await import('../scripts/eval-conflict.ts')
  const calls: string[] = []
  await evaluate({ async complete({ user }) { calls.push(user); return '{"findings":[]}' } })
  for (const [index, item] of CASES.entries()) {
    if (item.baseline === null) continue
    const global = item.id === 'c-global'
    expect(calls[index]).toContain(`层：${global ? 'global' : 'project-amber'}\n文件：AGENTS.md`)
    if (!global) expect(calls[index]).toContain('这次检查的是项目 project-amber 的记忆')
  }
  const repeated = calls[CASES.findIndex(item => item.id === 'e-repeated')]!
  expect(repeated).toContain('层：project-jade\n文件：AGENTS.md')
})

it('评估项目独立于规则段，提示词只认显式项目参数', () => {
  const item = caseSchema.parse(CASES.find(item => item.id === 'c-instructions'))
  expect(item.project).toBe('project-amber')
  expect(item.baseline).not.toHaveProperty('project')
  const baseline = { ...item.baseline!, project: '不应采用的项目' }
  expect(buildSemanticPrompt(item.records, baseline).user).not.toContain('这次检查的是项目')
  expect(buildSemanticPrompt(item.records, baseline, item.project).user).toContain('这次检查的是项目 project-amber 的记忆')
})

describe('规则多时的对照', () => {
  /**
   * 模型桩：对每批第一条记忆报矛盾。both 为假时只报一条：规则段里有题目自己的规则就报它，否则报最后一条（填充规则排在题目规则之后）；
   * both 为真时题目自己的规则和最后一条都报。
   */
  const answering = (own: RegExp, both = false) => ({ model: 'fixture-model', async complete({ user }: { user: string }) {
    const rules = [...user.matchAll(/^- rule=(R\d+) (.*)$/gm)].map(m => ({ id: m[1]!, text: m[2]! }))
    const id = /- id=(\S+)/.exec(user)?.[1]
    const mine = rules.find(r => own.test(r.text))
    const picked = both ? [...new Set([mine, rules.at(-1)])] : [mine ?? rules.at(-1)]
    const findings = id === undefined ? [] : picked.flatMap(rule => rule === undefined ? [] : [{ type: 'conflict', memoryIds: [id], rule: rule.id, summary: '矛盾', suggestedAction: '确认' }])
    return JSON.stringify({ findings })
  } })

  it('垫上不相干的规则超过阈值：开路由时每题只带挑出的规则，关路由时全带；记下带出的规则、目标计分、token 和两个比例', async () => {
    const { evaluate, optionsFromEnv } = await import('../scripts/eval-conflict.ts')
    const { ROUTE_MIN_BYTES } = await import('../src/governance/rule-routing.ts')
    expect(optionsFromEnv({ CONFLICT_EVAL_PAD: 'on', CONFLICT_EVAL_ROUTING: 'off' })).toEqual({ padBytes: ROUTE_MIN_BYTES * 2, isRouting: false })
    expect(optionsFromEnv({})).toEqual({ isRouting: true })
    const own = /AGENTS\.md/
    const on = await evaluate(answering(own), { padBytes: ROUTE_MIN_BYTES * 2 })
    const off = await evaluate(answering(own), { padBytes: ROUTE_MIN_BYTES * 2, isRouting: false })
    const pick = (r: typeof on, id: string) => r.results.find(x => x.id === id)!
    // 有指令文件的题：路由时不退回；带出的规则比全带少
    expect(pick(on, 'c-instructions').routing.fallback).toBeNull()
    expect(pick(off, 'c-instructions').routing.fallback).toBe('disallowed')
    expect(pick(on, 'c-instructions').routing.carriedRules.length).toBeLessThan(pick(off, 'c-instructions').routing.carriedRules.length)
    expect(pick(on, 'c-instructions').routing.carriedRules).toHaveLength(1)
    // 题目自己的规则带出了：预期目标报对，没有多报
    expect(pick(on, 'c-instructions').targets).toMatchObject({ hit: 1, missed: 0, extra: 0 })
    expect(on.targets.hits).toBe(off.targets.hits)
    expect(on.targets.expected).toBe(5)
    expect(on.routing.tokens.estimated).toBeLessThan(off.routing.tokens.estimated)
    // 带出规则少于全带的批：关路由时没有，开路由时有
    expect(off.routing.trimmedBatchRatio).toBe(0)
    expect(on.routing.trimmedBatchRatio).toBeGreaterThan(0)
    // 至少有一个零命中成员的批：按每题记下的批数算
    const withFiles = on.results.filter(r => r.routing.hasFiles)
    const sum = (f: (r: typeof withFiles[number]) => number) => withFiles.reduce((n, r) => n + f(r), 0)
    expect(on.routing.zeroHitBatchRatio).toBe(sum(r => r.routing.zeroHitBatches) / sum(r => r.routing.batches))
    for (const r of withFiles) expect(r.routing.zeroHitBatches).toBe(r.routing.zeroHitMembers > 0 ? 1 : 0)
  }, 60_000)

  it('正确规则和垫的规则同时被报：报对 1、多报 1；只报在垫的规则上：漏报 1、多报 1', async () => {
    const { evaluate } = await import('../scripts/eval-conflict.ts')
    const { ROUTE_MIN_BYTES } = await import('../src/governance/rule-routing.ts')
    const both = await evaluate(answering(/AGENTS\.md/, true), { padBytes: ROUTE_MIN_BYTES * 2, isRouting: false })
    expect(both.results.find(x => x.id === 'c-instructions')!.targets).toMatchObject({ hit: 1, missed: 0, extra: 1 })
    const wrong = await evaluate(answering(/不会出现的规则/), { padBytes: ROUTE_MIN_BYTES * 2, isRouting: false })
    expect(wrong.results.find(x => x.id === 'c-instructions')!.predicted).toEqual(['contradiction'])
    expect(wrong.results.find(x => x.id === 'c-instructions')!.targets).toMatchObject({ hit: 0, missed: 1, extra: 1 })
    expect(wrong.targets).toMatchObject({ hits: 0, misses: 5 })
  }, 60_000)

  it('不垫时和原来一样：规则少不路由，没有批被筛减', async () => {
    const { evaluate } = await import('../scripts/eval-conflict.ts')
    const plain = await evaluate(answering(/AGENTS\.md/))
    expect(plain.results.filter(r => r.routing.hasFiles).every(r => r.routing.fallback === 'small')).toBe(true)
    expect(plain.routing.trimmedBatchRatio).toBe(0)
  }, 60_000)
})
