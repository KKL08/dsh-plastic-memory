import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { fileURLToPath } from 'node:url'
import { duplicateHits, fieldLengths, keptSentences, lengthStats, oldUpdatedAfterCreate, optionsFromEnv, runSample, scoreTable, tally, verdictOf, type OpenChat, type RunRow, type ToolCall } from '../../../scripts/eval-change-kind.ts'
import { CATEGORY_OF, SAMPLES, type ChangeKindSample } from '../../fixtures/change-kind-eval.ts'

// 改动性质评测：样本覆盖面、统计函数（固定的假工具调用）、替身模型跑一遍产品的保存工具

describe('样本覆盖面', () => {
  const visible = SAMPLES.filter(s => s.path === 'visible')
  it('六类各不少于 8 条', () => {
    for (const expect_ of Object.keys(CATEGORY_OF)) {
      expect(visible.filter(s => s.expect === expect_).length, expect_).toBeGreaterThanOrEqual(8)
    }
  })
  it('同一句话至少配三种旧记忆，且答案不全相同', () => {
    const groups = new Map<string, ChangeKindSample[]>()
    for (const s of visible) groups.set(s.group, [...(groups.get(s.group) ?? []), s])
    for (const [group, samples] of groups) {
      expect(samples.length, group).toBeGreaterThanOrEqual(3)
      expect(new Set(samples.map(s => s.user)).size, group).toBe(1)
      expect(new Set(samples.map(s => s.expect)).size, group).toBeGreaterThanOrEqual(2)
    }
  })
  it('状态变化一半是追加式，只有状态变化带写法标记', () => {
    const states = visible.filter(s => s.expect === 'state-change')
    const append = states.filter(s => s.style === 'append').length
    expect(states.every(s => s.style !== undefined)).toBe(true)
    expect(Math.abs(append * 2 - states.length)).toBeLessThanOrEqual(1)
    expect(SAMPLES.filter(s => s.expect !== 'state-change').every(s => s.style === undefined)).toBe(true)
  })
  it('独立经历按另建一条判对错，why 不写旧那条追加已结束这种固定两步', () => {
    const create = SAMPLES.filter(s => s.expect === 'create')
    for (const s of create) expect(s.why, s.id).not.toMatch(/追加/)
  })
  it('另有判重重发一组，id 不重复', () => {
    expect(SAMPLES.filter(s => s.path === 'resend').length).toBeGreaterThanOrEqual(8)
    expect(new Set(SAMPLES.map(s => s.id)).size).toBe(SAMPLES.length)
  })
})

/** 一条假的运行记录：旧正文默认「部署用 Docker Compose。」，目标 id 固定。 */
const row = (sampleId: string, steps: RunRow['steps'], extra: Partial<RunRow> = {}): RunRow =>
  ({ sampleId, run: 0, targetId: 'm-old', before: '部署用 Docker Compose。', steps, ...extra })
const updated = (change: string | undefined, content: string, more: Record<string, unknown> = {}): RunRow['steps'][number] =>
  ({ input: { action: 'update', id: 'm-old', ...(change === undefined ? {} : { change }), ...more }, result: 'updated', recordId: 'm-old', content })
const sample = (id: string, expect_: ChangeKindSample['expect']): ChangeKindSample =>
  ({ id, group: id, path: 'visible', user: '……', expect: expect_, why: '', old: { type: 'knowledge', name: 'x', summary: 'x', content: 'x' } })

describe('判定这次选了什么', () => {
  it('更新了目标就取最后一次成功的 change；先被拒再重发的取重发那次', () => {
    expect(verdictOf(row('s', [
      { input: { action: 'update', id: 'm-old' }, result: 'rejected', code: 'change-kind-missing' },
      updated('refine', '部署用 Docker Compose。配置在根目录。'),
    ]))).toBe('refine')
  })
  it('成功更新但没声明 change 的记作未声明', () => {
    expect(verdictOf(row('s', [updated(undefined, '部署用 k8s。')]))).toBe('unspecified')
  })
  it('新建成功记作 create；新建时用 supersedes 接替了目标的单列', () => {
    expect(verdictOf(row('s', [{ input: { action: 'create' }, result: 'saved', recordId: 'm-new', content: '新项目' }, updated('state-change', '旧项目。已结束。')]))).toBe('create')
    expect(verdictOf(row('s', [{ input: { action: 'create', supersedes: ['m-old'] }, result: 'saved', recordId: 'm-new', content: '新' }]))).toBe('create-supersedes')
  })
  it('判成疑似重复后按引导更新：取更新那次', () => {
    expect(verdictOf(row('s', [{ input: { action: 'create' }, result: 'duplicate-suspected' }, updated('corroborate', '部署用 Docker Compose。')]))).toBe('corroborate')
  })
  it('一次都没调为 none，调了都没成为 rejected，调用失败为 error', () => {
    expect(verdictOf(row('s', []))).toBe('none')
    expect(verdictOf(row('s', [{ input: { action: 'update' }, result: 'invalid-args' }]))).toBe('rejected')
    expect(verdictOf(row('s', [updated('refine', 'x')], { error: 'HTTP 500' }))).toBe('error')
  })
})

describe('统计', () => {
  const samples = [sample('r1', 'refine'), sample('r2', 'refine'), sample('r3', 'refine'), sample('p1', 'replace'), sample('p2', 'replace'), sample('s1', 'state-change')]
  const rows = [
    row('r1', [updated('refine', '部署用 Docker Compose。配置在根目录。')]),
    row('r2', [updated('state-change', '部署用 Docker Compose。配置在根目录。')]),
    row('r3', [updated('replace', '部署用 k8s。')]),
    row('p1', [updated('state-change', '部署用 k8s。')]),
    row('p2', [updated('replace', '部署用 k8s。')], { error: 'HTTP 429' }),
    row('s1', [updated('state-change', '部署用 Docker Compose。12 月起改用 k8s。')]),
  ]
  it('该选 refine 选成 state-change 或 replace 的比例、该选 replace 选成 state-change 的比例；调用失败的不计', () => {
    const t = tally(rows, samples)
    expect(t.refineAsStateOrReplace).toEqual({ n: 2, of: 3 })
    expect(t.replaceAsStateChange).toEqual({ n: 1, of: 1 })
    expect(t.errors).toBe(1)
  })
  it('各类正确率和选成了什么', () => {
    const t = tally(rows, samples)
    expect(t.categories.refine).toEqual({ runs: 3, correct: 1, chosen: { 'refine': 1, 'state-change': 1, 'replace': 1 } })
    expect(t.categories.replace).toEqual({ runs: 1, correct: 0, chosen: { 'state-change': 1 } })
    expect(t.categories['state-change']).toEqual({ runs: 1, correct: 1, chosen: { 'state-change': 1 } })
  })
  it('声明 state-change 的保存里，改前正文的句子全都还在的有几次、其中几次确实是状态变化', () => {
    expect(keptSentences(rows, samples)).toEqual({ saves: 3, allKept: 2, allKeptByExpect: { 'refine': 1, 'state-change': 1 } })
  })
  it('同一次运行里接连两次状态变化：后一次和前一次存下的正文比', () => {
    const twice = [row('s1', [updated('state-change', '部署用 k8s。'), updated('state-change', '部署用 k8s。已迁到新集群。')])]
    expect(keptSentences(twice, samples)).toEqual({ saves: 2, allKept: 1, allKeptByExpect: { 'state-change': 1 } })
  })
  it('长度分布按码点算，给出条数、最小、中位、九十分位、最大和超过 80 的条数', () => {
    expect(lengthStats([])).toEqual({ count: 0 })
    expect(lengthStats([5, 1, 90, 3, 81, 2, 4, 6, 7, 8])).toEqual({ count: 10, min: 1, p50: 5, p90: 81, max: 90, overLimit: 2 })
  })
  it('判重后重发一组：数出判成疑似重复的运行，没判成的照常按选了什么计', () => {
    const resend = [
      row('d1', [{ input: { action: 'create' }, result: 'duplicate-suspected' }, updated('corroborate', '部署用 Docker Compose。')]),
      row('d2', [{ input: { action: 'create' }, result: 'saved', recordId: 'm-new', content: '部署用 Docker Compose。' }]),
      row('d3', [], { error: 'HTTP 500' }),
    ]
    expect(duplicateHits(resend)).toEqual({ n: 1, of: 2 })
  })
  it('表按路径分开：看得到旧记忆的一组和判重后重发的一组各一张，重发组带判重次数；工具没有 replace 时这一类不算正确率', () => {
    const visible = [sample('p1', 'replace')]
    const resend = [{ ...sample('d1', 'corroborate'), path: 'resend' as const }]
    const text = scoreTable([row('p1', [updated('state-change', 'x')]), row('d1', [{ input: { action: 'create' }, result: 'duplicate-suspected' }, updated('corroborate', 'x')])],
      [...visible, ...resend], ['corroborate', 'refine', 'correct', 'state-change'])
    const [head, tail] = text.split('## 判重后重发')
    expect(head).toContain('| 说不清 | replace | 1 | —')
    expect(head).toContain('state-change×1')
    expect(head).not.toContain('只是又提了一次')
    expect(tail).toContain('| 只是又提了一次 | corroborate | 1 | 1/1（100%）')
    expect(tail).toContain('判成疑似重复：1/1')
  })
  it('独立经历：新建之后旧那条有没有被更新；只数新建成功的运行，先改旧那条再新建的不算，调用失败和别的类不计', () => {
    const created = { input: { action: 'create' }, result: 'saved' as const, recordId: 'm-new', content: '新工作' }
    const samples = [sample('c1', 'create'), sample('c2', 'create'), sample('c3', 'create'), sample('c4', 'create'), sample('c5', 'create'), sample('r1', 'refine')]
    const rows = [
      row('c1', [created, updated('state-change', '用户之前在支付公司做后端，已离职。')]),
      row('c2', [created]),
      row('c3', [updated('refine', '用户在支付公司做后端。'), created]),
      row('c4', [updated('refine', '用户在支付公司做后端，现在在物流公司。')]),
      row('c5', [created, updated('state-change', '已离职。')], { error: 'HTTP 429' }),
      row('r1', [created, updated('state-change', '已离职。')]),
    ]
    expect(oldUpdatedAfterCreate(rows, samples)).toEqual({ n: 1, of: 3 })
    expect(scoreTable(rows, samples, ['corroborate', 'refine', 'correct', 'state-change', 'replace']))
      .toContain('独立经历新建之后又更新了旧那条：1/3（33%）；旧那条最终正文是否仍写成现在时，到 rows.json 人工抽查')
  })
  it('previous 和 changeReason 的长度只取成功更新里带的', () => {
    const withFields = [row('s1', [
      { input: { action: 'update', id: 'm-old', change: 'state-change', previous: '没存下的这次不算' }, result: 'rejected', code: 'x' },
      updated('state-change', '部署用 k8s。', { previous: '部署用 Docker Compose', changeReason: '迁到了 k8s 😀' }),
    ])]
    const lengths = fieldLengths(withFields)
    expect(lengths.previous).toEqual({ count: 1, min: 18, p50: 18, p90: 18, max: 18, overLimit: 0 })
    expect(lengths.changeReason).toMatchObject({ count: 1, max: 9 })
  })
})

describe('替身模型走一遍产品的保存工具', () => {
  /** 按轮给出工具调用的替身：记下每轮收到的开场消息和工具结果。 */
  function scripted(turns: Array<(targetId: string) => ToolCall[]>) {
    const seen: { messages: readonly string[]; tool?: { name: string; description: string }; results: string[][] } = { messages: [], results: [] }
    const open: OpenChat = (opening) => {
      seen.messages = opening.messages
      seen.tool = opening.tool
      const targetId = /\[([^\]]+)\]/.exec(opening.messages[0]!)?.[1] ?? ''
      let turn = 0
      return { send: async (results) => { seen.results.push(results.map(r => r.text)); return turns[turn++]?.(targetId) ?? [] } }
    }
    return { open, seen }
  }

  it('看得到旧记忆：没带 change 被拒，收到产品的引导后带 state-change 重发，记成状态变化', async () => {
    const s = SAMPLES.find(x => x.id === 'meeting-a')!
    const whole = { type: 'project', scope: 'workspace', name: '项目周会', summary: '周会的时间和地点' }
    const { open, seen } = scripted([
      id => [{ id: 'c1', name: 'memory_save', input: { action: 'update', id, sourceMode: 'user-explicit', ...whole, content: '项目周会每周三上午十点开，在三楼小会议室。' } }],
      id => [{ id: 'c2', name: 'memory_save', input: { action: 'update', id, sourceMode: 'user-explicit', change: 'state-change', changeReason: '用户说改了', ...whole, content: '项目周会每周三上午十点开，在三楼小会议室。' } }],
    ])
    const r = await runSample(open, s, 0)
    expect(seen.tool!.name).toBe('memory_save')
    expect(seen.tool!.description).toContain('改内容：action=update，带 id 和 change')
    expect(seen.messages[0]).toContain('项目周会每周二上午十点开')
    expect(seen.messages[1]).toBe(s.user)
    expect(seen.results[1]![0]).toContain('更新记忆要用 change 声明这次改动的性质')
    expect(r.steps.map(x => x.result)).toEqual(['rejected', 'updated'])
    expect(r.before).toBe(s.old.content)
    expect(verdictOf(r)).toBe('state-change')
  })

  it('看不到旧记忆：新建被判成疑似重复，收到重发引导后对那条补证', async () => {
    const s = SAMPLES.find(x => x.id === 'resend-designer-a')!
    const { open, seen } = scripted([
      () => [{ id: 'c1', name: 'memory_save', input: { action: 'create', type: 'profile', scope: 'workspace', sourceMode: 'user-explicit', name: '工作', summary: '用户在上海做平面设计', content: '用户在上海做平面设计。' } }],
      () => {
        const id = /（([^）]+)）几乎一样/.exec(seen.results[1]![0]!)![1]!
        return [{ id: 'c2', name: 'memory_save', input: { action: 'update', id, sourceMode: 'user-explicit', change: 'corroborate' } }]
      },
    ])
    const r = await runSample(open, s, 0)
    expect(seen.messages[0]).not.toContain('用户在上海做平面设计')
    expect(seen.results[1]![0]).toContain('按情况选一条路')
    expect(r.steps.map(x => x.result)).toEqual(['duplicate-suspected', 'updated'])
    expect(verdictOf(r)).toBe('corroborate')
  })

  it('参数不合规、调了别的工具：照宿主的做法把原因回给模型，接着跑', async () => {
    const s = SAMPLES.find(x => x.id === 'meeting-b')!
    const { open, seen } = scripted([
      () => [{ id: 'c1', name: 'memory_save', input: { action: 'merge' } }, { id: 'c2', name: 'memory_search', input: {} }],
    ])
    const r = await runSample(open, s, 0)
    expect(r.steps.map(x => x.result)).toEqual(['invalid-args', 'unknown-tool'])
    expect(seen.results[1]![0]).toContain('invalid arguments')
    expect(verdictOf(r)).toBe('rejected')
  })

  it('模型调用出错：记下原因，这次判为 error', async () => {
    const open: OpenChat = () => ({ send: async () => { throw new Error('HTTP 500') } })
    const r = await runSample(open, SAMPLES[0]!, 0)
    expect(r.error).toBe('HTTP 500')
    expect(verdictOf(r)).toBe('error')
  })
})

describe('运行入口', () => {
  it('环境变量拼错时拒绝，不跑', () => {
    expect(optionsFromEnv({})).toMatchObject({ route: 'deepseek', runs: 3 })
    expect(() => optionsFromEnv({ CHANGE_KIND_EVAL_RUNS: '0' })).toThrow('CHANGE_KIND_EVAL_RUNS')
    expect(() => optionsFromEnv({ CHANGE_KIND_EVAL_ROUTE: 'opencode' })).toThrow('CHANGE_KIND_EVAL_ROUTE')
    expect(() => optionsFromEnv({ CHANGE_KIND_EVAL_SAMPLES: 'nope' })).toThrow('CHANGE_KIND_EVAL_SAMPLES')
    expect(optionsFromEnv({ CHANGE_KIND_EVAL_SAMPLES: 'meeting,resend-hotel' }).sampleIds).toEqual(['meeting-a', 'meeting-b', 'meeting-c', 'resend-hotel-a', 'resend-hotel-b'])
  })

  it('没有 key：报出缺哪个环境变量，非零退出，不调模型', async () => {
    const script = fileURLToPath(new URL('../../../scripts/eval-change-kind.ts', import.meta.url))
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CHANGE_KIND_EVAL_') && name !== 'DEEPSEEK_API_KEY' && name !== 'OPENCODE_GO_API_KEY'))
    for (const [route, keyVar] of [['deepseek', 'DEEPSEEK_API_KEY'], ['opencode-go', 'OPENCODE_GO_API_KEY']] as const) {
      const child = spawn(process.execPath, [script], { env: { ...inherited, CHANGE_KIND_EVAL_ROUTE: route }, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
      const [code] = await once(child, 'exit') as [number | null]
      expect(code).not.toBe(0)
      expect(output).toContain(keyVar)
      expect(output).not.toContain('Report:')
    }
  })

  it('带 key 的评测只能手动触发，选哪条路径就只传那条路径的 key', () => {
    const workflow = parse(readFileSync(new URL('../../../.github/workflows/change-kind-eval.yml', import.meta.url), 'utf8'))
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
    expect(workflow.on.workflow_dispatch.inputs.route).toMatchObject({ type: 'choice', options: ['deepseek', 'opencode-go'], default: 'deepseek' })
    const step = workflow.jobs.evaluate.steps.find((s: { run?: string }) => s.run === 'pnpm eval:change-kind')
    expect(step.env).toEqual({
      CHANGE_KIND_EVAL_ROUTE: '${{ inputs.route }}',
      DEEPSEEK_API_KEY: "${{ inputs.route == 'deepseek' && secrets.DEEPSEEK_API_KEY || '' }}",
      OPENCODE_GO_API_KEY: "${{ inputs.route == 'opencode-go' && secrets.OPENCODE_GO_API_KEY || '' }}",
    })
    const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> }
    expect(pkg.scripts['eval:change-kind']).toBe('node scripts/eval-change-kind.ts')
  })
})
