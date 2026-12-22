import { describe, expect, it } from 'vitest'
import { CASES, caseSchema, CATEGORIES, SURFACES, CRITERIA } from '../../fixtures/conflict-eval.ts'
import { buildSemanticPrompt } from '../../../src/governance/semantic-scan.ts'
import { classify, score } from '../../../scripts/conflict-eval/scoring.ts'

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
  it('某类没有正例时达不达标无从判断，passed 为 null；有正例的照旧按阈值判', () => {
    const report = score([
      { expected: 'contradiction', predicted: ['contradiction'], failed: false },
      { expected: 'change', predicted: [], failed: false },
      { expected: 'none', predicted: [], failed: false },
    ])
    expect(report.classes.contradiction.passed).toBe(true)
    expect(report.classes.change.passed).toBe(false)
    expect(report.classes.exception).toMatchObject({ positives: 0, recall: null, passed: null })
    expect(report.classes['premise-changed'].passed).toBeNull()
  })
  it('有正例、没反例时误报率无从算，passed 也为 null', () => {
    const report = score([{ expected: 'contradiction', predicted: ['contradiction'], failed: false }])
    expect(report.classes.contradiction).toMatchObject({ positives: 1, negatives: 0, recall: 1, falsePositiveRate: null, passed: null })
  })
})

it('走真实的提示词和解析，不把期望结论交给模型', async () => {
  const { evaluate } = await import('../../../scripts/eval-conflict.ts')
  const calls: string[] = []
  const report = await evaluate({ model: 'fixture-model', async complete(input) {
    calls.push(input.user)
    return '{"findings":[]}'
  } })
  expect(calls).toHaveLength(CASES.length)
  expect(calls[0]).toContain(CASES[0].records[0].content)
  expect(calls[0]).not.toContain(CASES[0].conclusion)
  const scored = CASES.filter(c => !c.isOutsideSemanticLayer).length
  expect(report.summary).toMatchObject({ total: scored, failures: 0, exact: 6 })
  expect(report.verticalContradictions.missRate).toBe(1)
})

it('模型调用失败记成失败，不算答对无问题题', async () => {
  const { evaluate } = await import('../../../scripts/eval-conflict.ts')
  const report = await evaluate({ async complete() { throw new Error('offline') } })
  expect(report.summary).toMatchObject({ failures: CASES.filter(c => !c.isOutsideSemanticLayer).length, exact: 0 })
})

it('带 key 的整套只能手动触发，缺 key 在安装宿主前就退出', async () => {
  const { readFileSync } = await import('node:fs')
  const { spawnSync } = await import('node:child_process')
  const { parse } = await import('yaml')
  const workflow = parse(readFileSync(new URL('../../../.github/workflows/conflict-eval.yml', import.meta.url), 'utf8'))
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
  const result = spawnSync('bash', ['scripts/conflict-eval/run.sh'], {
    env: { ...process.env, DEEPSEEK_API_KEY: '' }, encoding: 'utf8',
  })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('DEEPSEEK_API_KEY is required')
})

it('CI 下打印报告时，失败轮按宿主错误码和原因归并成几行带次数', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { spawnSync } = await import('node:child_process')
  const dir = await mkdtemp(join(tmpdir(), 'pm-conflict-eval-report-'))
  const failed = (failure: object) => ({ id: 'c-x', round: 1, result: { failed: true, findings: [], batches: 1, failure } })
  const report = {
    summary: { total: 5, failures: 4, exact: 1, classes: {} },
    verticalContradictions: { total: 0, misses: 0, missRate: 0 },
    results: [
      failed({ kind: 'model-error', hostCode: 'AUTH' }),
      failed({ kind: 'model-error', hostCode: 'AUTH' }),
      failed({ kind: 'model-error', message: 'Request aborted or timed out' }),
      failed({ kind: 'unparseable' }),
      { id: 'c-y', round: 1, result: { failed: false, findings: [], batches: 1 } },
    ],
  }
  await writeFile(join(dir, 'r.json'), JSON.stringify(report))
  const result = spawnSync(process.execPath, ['scripts/conflict-eval/print-report.ts', dir, 'r.json'], { env: { ...process.env, GITHUB_ACTIONS: 'true' }, encoding: 'utf8' })
  await rm(dir, { recursive: true, force: true })
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('{"total":5,"failures":4}')
  expect(result.stdout.split('\n')).toEqual(expect.arrayContaining(['Failed rounds: 4/5', 'AUTH ×2', 'Request aborted or timed out ×1', 'unparseable ×1']))
})

it('缺字段的题不合法；阈值在文件里写死、附理由', async () => {
  const { THRESHOLDS } = await import('../../../scripts/conflict-eval/thresholds.ts')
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
  const { evaluate } = await import('../../../scripts/eval-conflict.ts')
  const report = await evaluate({ async complete({ user }) {
    const rule = /- rule=(R\d+)/.exec(user)?.[1]
    const id = /- id=(\S+)/.exec(user)?.[1]
    return JSON.stringify({ findings: rule && id ? [{ type: 'conflict', memoryIds: [id], rule, summary: '矛盾', suggestedAction: '确认' }] : [] })
  } })
  expect(report.results[0]!.predicted).toEqual(['contradiction'])
  expect(report.results[0]!.result.findings[0]).toHaveProperty('baselineTarget.ruleId')
})

it('项目题的规则层、文件和检查项目与题意相符', async () => {
  const { evaluate } = await import('../../../scripts/eval-conflict.ts')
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

  /** 题目自己的规则：原有题的规则原文带文件名，包管理器几题的规则原文是 npm 那句。 */
  const OWN = /AGENTS\.md|package-lock\.json/

  it('垫上不相干的规则超过阈值：开路由时每题只带挑出的规则，关路由时全带；记下带出的规则、目标计分、token 和两个比例', async () => {
    const { evaluate, optionsFromEnv } = await import('../../../scripts/eval-conflict.ts')
    const { ROUTE_MIN_BYTES } = await import('../../../src/governance/rule-routing.ts')
    expect(optionsFromEnv({ CONFLICT_EVAL_PAD: 'on', CONFLICT_EVAL_ROUTING: 'off' })).toEqual({ padBytes: ROUTE_MIN_BYTES * 2, isRouting: false })
    expect(optionsFromEnv({})).toEqual({ isRouting: true })
    const on = await evaluate(answering(OWN), { padBytes: ROUTE_MIN_BYTES * 2 })
    const off = await evaluate(answering(OWN), { padBytes: ROUTE_MIN_BYTES * 2, isRouting: false })
    const pick = (r: typeof on, id: string) => r.results.find(x => x.id === id)!
    // 有指令文件的题：路由时不退回；带出的规则比全带少
    expect(pick(on, 'c-instructions').routing.fallback).toBeNull()
    expect(pick(off, 'c-instructions').routing.fallback).toBe('disallowed')
    expect(pick(on, 'c-instructions').routing.carriedRules.length).toBeLessThan(pick(off, 'c-instructions').routing.carriedRules.length)
    expect(pick(on, 'c-instructions').routing.carriedRules).toHaveLength(1)
    // 题目自己的规则带出了：预期目标报对，没有多报
    expect(pick(on, 'c-instructions').targets).toMatchObject({ hit: 1, missed: 0, extra: 0 })
    expect(on.targets.hits).toBe(off.targets.hits)
    expect(on.targets.expected).toBe(9)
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
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const { ROUTE_MIN_BYTES } = await import('../../../src/governance/rule-routing.ts')
    const both = await evaluate(answering(OWN, true), { padBytes: ROUTE_MIN_BYTES * 2, isRouting: false })
    expect(both.results.find(x => x.id === 'c-instructions')!.targets).toMatchObject({ hit: 1, missed: 0, extra: 1 })
    const wrong = await evaluate(answering(/不会出现的规则/), { padBytes: ROUTE_MIN_BYTES * 2, isRouting: false })
    expect(wrong.results.find(x => x.id === 'c-instructions')!.predicted).toEqual(['contradiction'])
    expect(wrong.results.find(x => x.id === 'c-instructions')!.targets).toMatchObject({ hit: 0, missed: 1, extra: 1 })
    expect(wrong.targets).toMatchObject({ hits: 0, misses: 9 })
  }, 60_000)

  it('不垫时和原来一样：规则少不路由，没有批被筛减', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const plain = await evaluate(answering(OWN))
    expect(plain.results.filter(r => r.routing.hasFiles).every(r => r.routing.fallback === 'small')).toBe(true)
    expect(plain.routing.trimmedBatchRatio).toBe(0)
  }, 60_000)
})

describe('多轮与指定题', () => {
  it('轮数和题目缺省时每题一轮、全跑；给了就按给的解析；非法值和不存在的题报错', async () => {
    const { optionsFromEnv } = await import('../../../scripts/eval-conflict.ts')
    expect(optionsFromEnv({})).toEqual({ isRouting: true })
    expect(optionsFromEnv({ CONFLICT_EVAL_ROUNDS: '', CONFLICT_EVAL_CASES: '' })).toEqual({ isRouting: true })
    expect(optionsFromEnv({ CONFLICT_EVAL_ROUNDS: '20', CONFLICT_EVAL_CASES: 'c-instructions,n-why' })).toEqual({ isRouting: true, rounds: 20, caseIds: ['c-instructions', 'n-why'] })
    for (const rounds of ['0', '-1', '1.5', 'abc', '3x']) expect(() => optionsFromEnv({ CONFLICT_EVAL_ROUNDS: rounds }), rounds).toThrow('CONFLICT_EVAL_ROUNDS')
    expect(() => optionsFromEnv({ CONFLICT_EVAL_CASES: 'c-instructions,no-such-case' })).toThrow('no-such-case')
    expect(() => optionsFromEnv({ CONFLICT_EVAL_CASES: 'c-instructions,,n-why' })).toThrow('CONFLICT_EVAL_CASES')
  })

  /** 按调用顺序依次给出的回答：字符串原样返回，函数拿用户消息现算，null 表示这次调用抛错。 */
  const scripted = (answers: (string | ((user: string) => string) | null)[]) => {
    let inFlight = 0
    const state = { maxInFlight: 0, signals: [] as (AbortSignal | undefined)[] }
    const llm = { model: 'fixture-model', async complete({ user }: { user: string }, signal?: AbortSignal) {
      inFlight++
      state.maxInFlight = Math.max(state.maxInFlight, inFlight)
      state.signals.push(signal)
      await Promise.resolve()
      inFlight--
      const answer = answers.shift()
      if (answer === undefined) throw new Error('调用次数超出剧本')
      if (answer === null) throw new Error('offline')
      return typeof answer === 'string' ? answer : answer(user)
    } }
    return { llm, state }
  }
  /** 对这批第一条记忆报一条纵向发现，rule 缺省取规则段里第一条。 */
  const vertical = (type: string, rule?: string) => (user: string) => JSON.stringify({ findings: [{ type,
    memoryIds: [/- id=(\S+)/.exec(user)![1]], rule: rule ?? /- rule=(R\d+)/.exec(user)![1], summary: '说明', suggestedAction: '确认' }] })
  const EMPTY = '{"findings":[]}'

  it('每题跑 N 轮：各轮、各题都顺序执行，各轮用新的超时，每轮摊成一行进计分；逐题给出命中、误报、失败轮数', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    // c-instructions：第一轮报对，第二轮没报，第三轮两次调用都失败；T1：三轮都没报
    const { llm, state } = scripted([vertical('conflict'), EMPTY, null, null, EMPTY, EMPTY, EMPTY])
    const report = await evaluate(llm, { rounds: 3, caseIds: ['c-instructions', 'T1'] })
    expect(state.maxInFlight).toBe(1)
    expect(new Set([state.signals[0], state.signals[1], state.signals[2]]).size).toBe(3)
    expect(report.results.map(r => [r.id, r.round])).toEqual([['c-instructions', 1], ['c-instructions', 2], ['c-instructions', 3], ['T1', 1], ['T1', 2], ['T1', 3]])
    expect(report.summary).toMatchObject({ total: 6, failures: 1 })
    expect(report.summary.classes.contradiction).toMatchObject({ positives: 6, hits: 1, misses: 5 })
    expect(report.targets).toMatchObject({ expected: 6, hits: 1, misses: 5 })
    expect(report.cases).toEqual([
      { id: 'c-instructions', rounds: 3, hits: 1, falsePositives: 0, failures: 1, misses: { total: 1, unreported: 1, asException: 0, ruleUnmatched: 0 } },
      { id: 'T1', rounds: 3, hits: 0, falsePositives: 0, failures: 0, misses: { total: 3, unreported: 3, asException: 0, ruleUnmatched: 0 } },
    ])
    expect(report.options).toMatchObject({ rounds: 3, caseIds: ['c-instructions', 'T1'] })
  })

  it('纵向矛盾里混进题外的 id、rule 又配不上时，按题内记忆数仍是一条，算 rule 配不上被丢', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const { llm } = scripted([JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['pkg-pnpm', 'AGENTS.md'], rule: 'R99', summary: '矛盾', suggestedAction: '确认' }] })])
    const report = await evaluate(llm, { caseIds: ['T1'] })
    expect(report.cases[0]!.misses).toEqual({ total: 1, unreported: 0, asException: 0, ruleUnmatched: 1 })
  })

  it('漏报轮按三种原因计数：没报、报成例外、报了矛盾但 rule 配不上被丢；报成例外那轮同时算误报，两种都报时算报成例外', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const both = (user: string) => JSON.stringify({ findings: [...JSON.parse(vertical('conflict', 'R99')(user)).findings, ...JSON.parse(vertical('exception')(user)).findings] })
    const { llm } = scripted([vertical('exception'), vertical('conflict', 'R99'), EMPTY, vertical('conflict'), both])
    const report = await evaluate(llm, { rounds: 5, caseIds: ['c-instructions'] })
    expect(report.cases[0]).toEqual({ id: 'c-instructions', rounds: 5, hits: 1, falsePositives: 2, failures: 0,
      misses: { total: 4, unreported: 1, asException: 2, ruleUnmatched: 1 } })
  })

  it('不给轮数和题目时每题一轮、全跑，逐题汇总和行一一对应', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const report = await evaluate({ model: 'fixture-model', async complete() { return EMPTY } })
    expect(report.results).toHaveLength(CASES.length)
    expect(report.cases.map(c => c.id)).toEqual(CASES.filter(c => !c.isOutsideSemanticLayer).map(c => c.id))
    expect(report.cases.every(c => c.rounds === 1)).toBe(true)
    expect(report.options).toMatchObject({ rounds: 1, caseIds: null })
    // 不该有发现的题，什么都没报就是答对，不算漏报
    const clean = report.cases.filter(c => CASES.find(x => x.id === c.id)!.expected === 'none')
    expect(clean.map(c => c.id)).toContain('N1')
    for (const c of clean) expect(c.misses.total, c.id).toBe(0)
  })
})

describe('指定该报的记忆', () => {
  const NEW_CASES = ['T1', 'W1', 'W2', 'T2', 'N1']

  it('纵向矛盾的四种写法和一道一致的反例在题集里，T2 只指 pnpm 那条记忆；指向题外记忆的题不合法', () => {
    for (const id of NEW_CASES) expect(CASES.some(c => c.id === id), id).toBe(true)
    const t2 = CASES.find(c => c.id === 'T2')!
    expect(t2.records).toHaveLength(5)
    expect(t2.targetMemoryIds).toHaveLength(1)
    const target = t2.records.find(r => r.id === t2.targetMemoryIds![0])!
    expect(target.content).toContain('统一用 pnpm 安装依赖')
    // 另外四条和「不要使用 pnpm」无关：都不提 pnpm
    for (const r of t2.records.filter(r => r !== target)) expect(r.content).not.toContain('pnpm')
    expect(CASES.find(c => c.id === 'N1')!.expected).toBe('none')
    expect(caseSchema.safeParse({ ...t2, targetMemoryIds: ['no-such-memory'] }).success).toBe(false)
    expect(caseSchema.safeParse({ ...t2, targetMemoryIds: [] }).success).toBe(false)
  })

  it('有 targetMemoryIds 时预期目标只取它指的记忆；报在题里别的记忆上算多报，不算漏报', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const t2 = CASES.find(c => c.id === 'T2')!
    const conflictOn = (memoryId: string) => ({ model: 'fixture-model', async complete({ user }: { user: string }) {
      return JSON.stringify({ findings: [{ type: 'conflict', memoryIds: [memoryId], rule: /- rule=(R\d+)/.exec(user)![1], summary: '矛盾', suggestedAction: '确认' }] })
    } })
    const right = await evaluate(conflictOn(t2.targetMemoryIds![0]!), { caseIds: ['T2'] })
    expect(right.targets).toMatchObject({ expected: 1, hits: 1, misses: 0, extras: 0 })
    expect(right.cases[0]).toMatchObject({ hits: 1, falsePositives: 0 })
    const other = t2.records.find(r => r.id !== t2.targetMemoryIds![0])!.id
    const wrong = await evaluate(conflictOn(other), { caseIds: ['T2'] })
    expect(wrong.targets).toMatchObject({ expected: 1, hits: 0, misses: 1, extras: 1 })
    expect(wrong.cases[0]).toMatchObject({ hits: 0, falsePositives: 1, misses: { total: 1, unreported: 1 } })
  })

  it('漏报原因只看 targetMemoryIds 指的记忆：无关记忆被报成例外、pnpm 那条没报，算没报', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const t2 = CASES.find(c => c.id === 'T2')!
    const other = t2.records.find(r => r.id !== t2.targetMemoryIds![0])!.id
    const report = await evaluate({ model: 'fixture-model', async complete({ user }: { user: string }) {
      return JSON.stringify({ findings: [{ type: 'exception', memoryIds: [other], rule: /- rule=(R\d+)/.exec(user)![1], summary: '例外', suggestedAction: '确认' }] })
    } }, { caseIds: ['T2'] })
    expect(report.cases[0]!.misses).toEqual({ total: 1, unreported: 1, asException: 0, ruleUnmatched: 0 })
  })

  it('没有 targetMemoryIds 的题照旧取全部记忆：原有 22 道题的预期目标还是 5 个', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const original = CASES.filter(c => !NEW_CASES.includes(c.id)).map(c => c.id)
    expect(original).toHaveLength(22)
    expect(CASES.filter(c => c.targetMemoryIds !== undefined).map(c => c.id)).toEqual(['T2'])
    const report = await evaluate({ model: 'fixture-model', async complete() { return '{"findings":[]}' } }, { caseIds: original })
    expect(report.targets).toMatchObject({ expected: 5, misses: 5 })
  })
})

describe('语义层不判的题', () => {
  const OUTSIDE = ['e-repeated', 'p-capacity', 'p-policy', 'p-global']

  it('四道题在题集里标成语义层不判，依据已变的题都在其中', () => {
    expect(CASES.filter(c => c.isOutsideSemanticLayer === true).map(c => c.id)).toEqual(OUTSIDE)
    for (const c of CASES.filter(c => c.expected === 'premise-changed')) expect(c.isOutsideSemanticLayer, c.id).toBe(true)
  })

  /** 每题对第一条记忆报一条例外、一条纵向矛盾（有规则时）和一条模糊，让每道题都有可计的发现。 */
  const reportsEverything = { model: 'fixture-model', async complete({ user }: { user: string }) {
    const id = /- id=(\S+)/.exec(user)![1]
    const rule = /- rule=(R\d+)/.exec(user)?.[1]
    const finding = (type: string, extra: object = {}) => ({ type, memoryIds: [id], summary: '说明', suggestedAction: '确认', ...extra })
    return JSON.stringify({ findings: [finding('exception', rule ? { rule } : {}), ...(rule ? [finding('conflict', { rule })] : []), finding('unclear')] })
  } }

  it('四题不进任何计数：各口径和只跑其余题时一样；另列一栏逐轮记下报了什么', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const scored = CASES.filter(c => !OUTSIDE.includes(c.id)).map(c => c.id)
    const all = await evaluate(reportsEverything, { rounds: 2 })
    const only = await evaluate(reportsEverything, { rounds: 2, caseIds: scored })
    expect(all.summary).toEqual(only.summary)
    expect(all.summary.total).toBe(scored.length * 2)
    expect(all.summary.classes['premise-changed']).toMatchObject({ positives: 0, hits: 0, misses: 0 })
    expect(all.targets).toEqual(only.targets)
    expect(all.verticalContradictions).toEqual(only.verticalContradictions)
    expect(all.cases).toEqual(only.cases)
    expect(all.cases.map(c => c.id)).toEqual(scored)
    // 另列一栏：每题每轮报的发现按类型计数
    expect(all.outsideSemanticLayer.map(c => c.id)).toEqual(OUTSIDE)
    expect(only.outsideSemanticLayer).toEqual([])
    const policy = all.outsideSemanticLayer.find(c => c.id === 'p-policy')!
    expect(policy).toEqual({ id: 'p-policy', expected: 'premise-changed', failures: 0, findings: { exception: 2, conflict: 2, unclear: 2 },
      rounds: [{ round: 1, failed: false, findings: { exception: 1, conflict: 1, unclear: 1 } }, { round: 2, failed: false, findings: { exception: 1, conflict: 1, unclear: 1 } }] })
    // p-capacity 没有指令文件：只指一条记忆、不带规则的例外被解析丢掉，只剩模糊
    expect(all.outsideSemanticLayer.find(c => c.id === 'p-capacity')!.findings).toEqual({ unclear: 2 })
    // 原始行照旧留在 results 里
    expect(all.results.filter(r => OUTSIDE.includes(r.id))).toHaveLength(8)
  }, 60_000)

  it('四题调用失败时记在另列一栏，不算进 summary 的失败', async () => {
    const { evaluate } = await import('../../../scripts/eval-conflict.ts')
    const report = await evaluate({ async complete() { throw new Error('offline') } }, { caseIds: ['p-policy', 'N1'] })
    expect(report.summary).toMatchObject({ total: 1, failures: 1 })
    expect(report.outsideSemanticLayer).toEqual([{ id: 'p-policy', expected: 'premise-changed', failures: 1, findings: {},
      rounds: [{ round: 1, failed: true, findings: {} }] }])
  })
})
