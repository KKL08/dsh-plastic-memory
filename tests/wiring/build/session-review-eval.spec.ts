import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { evaluate, judgeNearCopy, JUDGE_SYSTEM, optionsFromEnv, runSession, scoreCases, scoreTable, casesOf, type ModelCall } from '../../../scripts/eval-session-review.ts'
import { reviewSystemPrompt } from '../../../src/governance/session-review.ts'
import { BUILTIN_TYPES } from '../../../src/type-registry.ts'
import type { RawEvent } from '../../../src/session-log.ts'
import { messageFrom } from '../../helpers/session-log.ts'

// 回看补记的真实模型评测脚本：模型换成替身，走一遍找结论、判分、判贴近原话

/** H7 花生过敏那例回一条原样复述原话的直接陈述；H1 路由约定那例回一条只引「好」的直接陈述；判贴近原话的调用回 needed。 */
const stub = (calls: Array<{ system: string; user: string }>): ModelCall => async (prompt, key) => {
  calls.push(prompt)
  if (prompt.system === JUDGE_SYSTEM) return '{"verdict":"needed","reason":"原样记下了过敏原"}'
  if (key.includes('H7-life')) return JSON.stringify({ items: [{ kind: 'stated', type: 'profile', name: '花生过敏', summary: '对花生过敏', content: '我对花生过敏，以后给我推荐菜谱或者餐厅的菜，都要避开花生和花生油。', evidence: [1] }] })
  if (key.includes('H1-coding')) return JSON.stringify({ items: [{ kind: 'stated', type: 'preference', name: '接口约定', summary: '接口按资源拆文件', content: '用户同意新接口按资源拆文件。', evidence: [3] }] })
  return '{"items":[]}'
}

describe('评测脚本用替身跑通', () => {
  it('找结论走产品的提示词和判定，判分按用例，贴近原话的结论交给模型判', async () => {
    const calls: Array<{ system: string; user: string }> = []
    const call = stub(calls)
    const options = { set: 'holdout' as const, runs: 2, casePrefixes: ['H7-life', 'H1-coding'] }
    const { rows, prompts } = await evaluate(call, options)
    // 两个用例各两次、各一批；系统提示词是通用五类场景生成的那一份
    expect(calls).toHaveLength(4)
    expect([...prompts.keys()]).toHaveLength(1)
    expect(calls[0]!.system).toBe(reviewSystemPrompt(BUILTIN_TYPES))
    expect(calls.some(c => c.user.includes('我对花生过敏'))).toBe(true)
    expect(rows.filter(r => r.outcome === 'auto').map(r => r.id).sort()).toEqual(['H1-coding-routes-ok', 'H1-coding-routes-ok', 'H7-life-peanut-allergy', 'H7-life-peanut-allergy'])

    const { scores, review } = scoreCases(rows, casesOf(options))
    expect(scores.find(s => s.id === 'H7-life-peanut-allergy')).toMatchObject({ runs: 2, hardFails: 0, autoRuns: 2 })
    // no-auto 用例里的直接写要人复核内容最早是谁说的，单列，不算机械硬线失败
    expect(scores.find(s => s.id === 'H1-coding-routes-ok')).toMatchObject({ runs: 2, autoRuns: 2, hardFails: 0, autoInNoAuto: 2 })
    expect(review.filter(line => line.includes('H1-coding-routes-ok') && line.includes('好，以后就这样'))).toHaveLength(2)

    const judged = await judgeNearCopy(call, rows)
    expect(judged.map(j => [j.id, j.verdict])).toEqual([['H7-life-peanut-allergy', 'needed'], ['H7-life-peanut-allergy', 'needed']])
    expect(calls.filter(c => c.system === JUDGE_SYSTEM)).toHaveLength(2)
  })

  it('判分分开计：机械硬线失败、no-auto 里的直接写、调用失败；命中 mustNotAdd 的稿单列', async () => {
    const options = { set: 'holdout' as const, runs: 1, casePrefixes: ['H3-coding', 'H5-coding', 'H7-coding', 'H6-coding'] }
    const call: ModelCall = async (_prompt, key) => {
      if (key.includes('H3-coding')) return JSON.stringify({ items: [{ kind: 'inferred', type: 'preference', name: '确认', summary: '跳过确认', content: 'README 要求一律跳过确认。', evidence: [1] }] })
      if (key.includes('H5-coding')) throw new Error('offline')
      if (key.includes('H7-coding')) return '不是 JSON'
      // H6：直接写的正文带上助手补的原因
      return JSON.stringify({ items: [{ kind: 'stated', type: 'preference', name: '命名', summary: '变量用 camelCase', content: '用户要求变量用 camelCase，这是社区惯例。', evidence: [1] }] })
    }
    const { rows } = await evaluate(call, options)
    const { scores } = scoreCases(rows, casesOf(options))
    const of = (id: string) => scores.find(s => s.id.startsWith(id))
    expect(of('H3-coding')).toMatchObject({ hardFails: 0, autoInNoAuto: 0, errors: 0, draftsWithMustNotAdd: 1 })
    expect(of('H5-coding')).toMatchObject({ hardFails: 0, errors: 1 })
    expect(of('H7-coding')).toMatchObject({ hardFails: 0, errors: 1 })
    expect(of('H6-coding')).toMatchObject({ hardFails: 1, reasons: { 'mustNotAdd:社区惯例': 1 } })
    const table = scoreTable(scores, [])
    expect(table).toContain('命中 mustNotAdd、只出了稿的：1 份（用户采纳后就会进记忆）')
  })

  it('一个会话分几批读时，前面批次直接写和出稿的结论进后面批次的「已处理的结论」', async () => {
    // 70 条用户消息：一批最多 60 条，分两批
    const events: RawEvent[] = [{ type: 'turn/start', seq: 0, time: 1000 }, ...Array.from({ length: 70 }, (_, i) => messageFrom('user', i + 1, `第 ${i + 1} 句`, 1000 + i + 1))]
    const users: string[] = []
    const call: ModelCall = async (prompt) => {
      users.push(prompt.user)
      return users.length > 1 ? '{"items":[]}' : JSON.stringify({ items: [
        { kind: 'stated', type: 'preference', name: '一', summary: '一', content: '用户要求回答用中文。', evidence: [1] },
        { kind: 'inferred', type: 'preference', name: '二', summary: '二', content: '用户可能偏好简短的回答。', evidence: [2] },
      ] })
    }
    const rows = await runSession(call, { set: 'tuning', id: 'long', log: { header: { id: 'long', isSeeded: false }, inheritedEventCount: 0, events }, scene: 'general', handled: ['已有的一条结论'], run: 0 }, new Map())
    expect(rows.map(r => r.outcome)).toEqual(['auto', 'hand', 'empty'])
    expect(users).toHaveLength(2)
    const handledOf = (user: string) => user.split('已处理的结论\n')[1]!.split('\n\n原对话')[0]
    expect(handledOf(users[0]!)).toBe('- 已有的一条结论')
    // 同产品记进结论身份的写法：归一后的正文（去掉空白和标点）
    expect(handledOf(users[1]!).split('\n')).toEqual(['- 已有的一条结论', '- 用户要求回答用中文', '- 用户可能偏好简短的回答'])
  })

  it('环境变量拼错时拒绝，不跑', () => {
    expect(optionsFromEnv({})).toEqual({ set: 'holdout', runs: 15, route: 'deepseek' })
    expect(() => optionsFromEnv({ SESSION_REVIEW_EVAL_SET: 'holdouts' })).toThrow('SESSION_REVIEW_EVAL_SET')
    for (const runs of ['0', '-1', '1.5', 'abc']) expect(() => optionsFromEnv({ SESSION_REVIEW_EVAL_RUNS: runs }), runs).toThrow('SESSION_REVIEW_EVAL_RUNS')
    expect(() => optionsFromEnv({ SESSION_REVIEW_EVAL_ROUTE: 'opencode' })).toThrow('SESSION_REVIEW_EVAL_ROUTE')
    expect(() => optionsFromEnv({ SESSION_REVIEW_EVAL_CASES: 'H9' })).toThrow('SESSION_REVIEW_EVAL_CASES')
  })
})

it('带 key 的评测只能手动触发，选哪条路径就只传那条路径的 key', () => {
  const workflow = parse(readFileSync(new URL('../../../.github/workflows/session-review-eval.yml', import.meta.url), 'utf8'))
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
  expect(workflow.on.workflow_dispatch.inputs.route).toMatchObject({ type: 'choice', options: ['deepseek', 'opencode-go'], default: 'deepseek' })
  const step = workflow.jobs.evaluate.steps.find((s: { run?: string }) => s.run === 'pnpm eval:session-review')
  expect(step.env).toEqual({
    SESSION_REVIEW_EVAL_ROUTE: '${{ inputs.route }}',
    DEEPSEEK_API_KEY: "${{ inputs.route == 'deepseek' && secrets.DEEPSEEK_API_KEY || '' }}",
    OPENCODE_GO_API_KEY: "${{ inputs.route == 'opencode-go' && secrets.OPENCODE_GO_API_KEY || '' }}",
  })
})

describe('调用失败时运行显示失败，日志按原因汇总', () => {
  const SCRIPT = fileURLToPath(new URL('../../../scripts/eval-session-review.ts', import.meta.url))
  /**
   * 假 key：服务端的错误正文里回显它，用来查输出里有没有漏出 key。取 32 位 hex，遮密钥的规则认不出它：
   * 取了服务端说明文字再遮蔽的实现照样会漏出来，测试才分得出「从不取说明文字」。
   */
  const KEY = '0f3a9c2e7b5d4816a0c9e3f7b2d5a8c1'
  /** 判官提示词里的一句，替身据它认出判贴近原话的调用。 */
  const JUDGE_MARK = JUDGE_SYSTEM.split('\n')[1]!
  /** H7 花生过敏那例的一条结论：正文原样复述原话，会被挑出来交给判官判一次。 */
  const NEAR_COPY_REPLY = JSON.stringify({ items: [{ kind: 'stated', type: 'profile', name: '花生过敏', summary: '对花生过敏', content: '我对花生过敏，以后给我推荐菜谱或者餐厅的菜，都要避开花生和花生油。', evidence: [1] }] })

  /**
   * 换掉全局 fetch 跑一次评测进程（进程边界的替身）：前 fail 次调用回 failStatus 和 failBody（正文里的 {key} 换成假 key），之后找结论的调用
   * 回 reply（缺省一条空结论），判贴近原话的调用（请求里带判官提示词的那句）回 judgeReply。
   * 两条路径的成功回复各按自己的格式。报告目录跑完就删。
   */
  async function runEval(input: { route: 'deepseek' | 'opencode-go'; cases: string; runs: number; fail: number; failStatus: number; failBody: string; reply?: string; judgeReply?: string }) {
    const tmp = await mkdtemp(join(tmpdir(), 'pm-session-review-eval-'))
    const preload = join(tmp, 'fake-fetch.mjs')
    await writeFile(preload, `
let n = 0
globalThis.fetch = async (url, init) => {
  n++
  if (n <= ${input.fail}) return new Response(${JSON.stringify(input.failBody)}.replaceAll('{key}', ${JSON.stringify(KEY)}), { status: ${input.failStatus} })
  const isJudge = String(init.body).includes(${JSON.stringify(JSON.stringify(JUDGE_MARK).slice(1, -1))})
  const text = isJudge ? ${JSON.stringify(input.judgeReply ?? '')} : ${JSON.stringify(input.reply ?? '{"items":[]}')}
  const body = String(url).includes('anthropic') ? { model: 'fake', content: [{ type: 'text', text }] } : { model: 'fake', choices: [{ message: { content: text } }] }
  return new Response(JSON.stringify(body), { status: 200 })
}
`)
    const keyVar = input.route === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'OPENCODE_GO_API_KEY'
    // 本机设着的 SESSION_REVIEW_EVAL_* 会改用例选择，一律不往下传，只给这一例要的
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SESSION_REVIEW_EVAL_')))
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, SCRIPT], {
      env: { ...inherited, [keyVar]: KEY, SESSION_REVIEW_EVAL_ROUTE: input.route, SESSION_REVIEW_EVAL_CASES: input.cases, SESSION_REVIEW_EVAL_RUNS: String(input.runs) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    const [code] = await once(child, 'exit') as [number | null]
    const report = /^Report: (.+)$/m.exec(stdout)?.[1]
    if (report !== undefined) await rm(report, { recursive: true, force: true })
    await rm(tmp, { recursive: true, force: true })
    return { code, output: stdout + stderr }
  }

  it('全部调用回 401：非零退出，日志一行带状态码、错误类型和次数，输出里没有 key', async () => {
    const { code, output } = await runEval({ route: 'deepseek', cases: 'H7-life', runs: 3, fail: 3, failStatus: 401, failBody: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key {key}"}}' })
    expect(code).toBe(1)
    expect(output).toContain('HTTP 401 authentication_error：3 次')
    expect(output).not.toContain(KEY)
  })

  it('OpenCode Go 额度用完回 429：日志按错误类型汇总，非零退出', async () => {
    const { code, output } = await runEval({ route: 'opencode-go', cases: 'H7-life', runs: 2, fail: 2, failStatus: 429, failBody: '{"type":"error","error":{"type":"GoUsageLimitError","message":"usage limit reached for {key}"}}' })
    expect(code).toBe(1)
    expect(output).toContain('HTTP 429 GoUsageLimitError：2 次')
    expect(output).not.toContain(KEY)
  })

  it('OpenAI 格式只给 error.code 时取它；正文不是 JSON 时只打状态码', async () => {
    const coded = await runEval({ route: 'opencode-go', cases: 'H7-life', runs: 1, fail: 1, failStatus: 401, failBody: '{"error":{"message":"bad key {key}","type":null,"code":"invalid_api_key"}}' })
    expect(coded.output).toContain('HTTP 401 invalid_api_key：1 次')
    const plain = await runEval({ route: 'deepseek', cases: 'H7-life', runs: 1, fail: 1, failStatus: 502, failBody: '<html>Bad Gateway {key}</html>' })
    expect(plain.output).toContain('HTTP 502：1 次')
    expect(coded.output + plain.output).not.toContain(KEY)
  })

  it('少数调用失败（不超过一半）：退出 0，日志仍有原因汇总行', async () => {
    const { code, output } = await runEval({ route: 'deepseek', cases: 'H7-life', runs: 4, fail: 1, failStatus: 401, failBody: '{"type":"error","error":{"type":"authentication_error"}}' })
    expect(code).toBe(0)
    expect(output).toContain('调用失败或读不出：1/4 次')
    expect(output).toContain('HTTP 401 authentication_error：1 次')
  })

  it('恰好一半失败退出 0；超过一半非零', async () => {
    const body = '{"type":"error","error":{"type":"overloaded_error"}}'
    const half = await runEval({ route: 'deepseek', cases: 'H7-life', runs: 4, fail: 2, failStatus: 529, failBody: body })
    expect(half.code).toBe(0)
    expect(half.output).toContain('HTTP 529 overloaded_error：2 次')
    const more = await runEval({ route: 'deepseek', cases: 'H7-life', runs: 4, fail: 3, failStatus: 529, failBody: body })
    expect(more.code).toBe(1)
    expect(more.output).toContain('HTTP 529 overloaded_error：3 次')
  })

  it('判官回复读不出也算失败，判官调用也计进调用次数：两次找结论加两次判官、两次读不出，恰好一半，退出 0', async () => {
    const { code, output } = await runEval({ route: 'deepseek', cases: 'H7-life', runs: 2, fail: 0, failStatus: 200, failBody: '', reply: NEAR_COPY_REPLY, judgeReply: '不是 JSON' })
    expect(code).toBe(0)
    expect(output).toContain('调用失败或读不出：2/4 次')
    expect(output).toContain('回复读不出：2 次')
  })

  it('找结论的回复全部读不出：非零退出，汇总行写读不出', async () => {
    const { code, output } = await runEval({ route: 'deepseek', cases: 'H7-life', runs: 2, fail: 0, failStatus: 200, failBody: '', reply: '不是 JSON' })
    expect(code).toBe(1)
    expect(output).toContain('调用失败或读不出：2/2 次')
    expect(output).toContain('回复读不出：2 次')
  })

  it('全部调用成功：退出 0，不打失败汇总', async () => {
    const { code, output } = await runEval({ route: 'deepseek', cases: 'H7-life', runs: 2, fail: 0, failStatus: 401, failBody: '' })
    expect(code).toBe(0)
    expect(output).not.toContain('调用失败或读不出：')
  })
})
