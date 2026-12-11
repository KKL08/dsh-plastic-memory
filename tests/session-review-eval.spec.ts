import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { evaluate, judgeNearCopy, JUDGE_SYSTEM, optionsFromEnv, runSession, scoreCases, scoreTable, casesOf, type ModelCall } from '../scripts/eval-session-review.ts'
import { reviewSystemPrompt } from '../src/governance/session-review.ts'
import { BUILTIN_TYPES } from '../src/type-registry.ts'
import type { RawEvent } from '../src/session-log.ts'
import { messageFrom } from './helpers/session-log.ts'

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
  const workflow = parse(readFileSync(new URL('../.github/workflows/session-review-eval.yml', import.meta.url), 'utf8'))
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
  expect(workflow.on.workflow_dispatch.inputs.route).toMatchObject({ type: 'choice', options: ['deepseek', 'opencode-go'], default: 'deepseek' })
  const step = workflow.jobs.evaluate.steps.find((s: { run?: string }) => s.run === 'pnpm eval:session-review')
  expect(step.env).toEqual({
    SESSION_REVIEW_EVAL_ROUTE: '${{ inputs.route }}',
    DEEPSEEK_API_KEY: "${{ inputs.route == 'deepseek' && secrets.DEEPSEEK_API_KEY || '' }}",
    OPENCODE_GO_API_KEY: "${{ inputs.route == 'opencode-go' && secrets.OPENCODE_GO_API_KEY || '' }}",
  })
})
