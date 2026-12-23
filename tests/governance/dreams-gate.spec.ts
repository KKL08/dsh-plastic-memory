import { describe, expect, it } from 'vitest'
import {
  DREAMS_DEFAULTS, changeQuota, countChanges, dreamContentFingerprint, dreamsGate, resolveDreamsConfig, resolveDreamsEnabled, usageWithin,
  type DreamsGateInput,
} from '../../src/governance/dreams-gate.ts'
import { dreamsFailureClass } from '../../src/gui/contract.ts'
import { record } from '../helpers/record.ts'

// 记忆梦境什么时候可以开始：范围开关的取值和四道门槛，都是纯函数，时钟由调用方给

const DAY = 86_400_000
const NOW = 1_800_000_000_000
const WS = '/proj/a'

describe('范围开关', () => {
  const settings = (entries: Record<string, boolean>) => new Map(Object.entries(entries))
  it('单独设过的用它自己的，没设过的跟随默认值，默认值没设是关', () => {
    const ws = { kind: 'workspace', workspacePath: WS } as const
    const global = { kind: 'global' } as const
    expect(resolveDreamsEnabled(settings({}), ws)).toEqual({ isEnabled: false, isOwn: false })
    expect(resolveDreamsEnabled(settings({ all: true }), ws)).toEqual({ isEnabled: true, isOwn: false })
    expect(resolveDreamsEnabled(settings({ all: true, [WS]: false }), ws)).toEqual({ isEnabled: false, isOwn: true })
    expect(resolveDreamsEnabled(settings({ [WS]: true }), ws)).toEqual({ isEnabled: true, isOwn: true })
    expect(resolveDreamsEnabled(settings({ [WS]: true }), global)).toEqual({ isEnabled: false, isOwn: false })
    expect(resolveDreamsEnabled(settings({ all: false, global: true }), global)).toEqual({ isEnabled: true, isOwn: true })
  })
})

describe('内容指纹与变化计数', () => {
  it('名称、摘要、正文、事实时间、有效期、取代关系变了才算变；确认时间、来源方式、召回统计不算', () => {
    const base = record({ id: 'mem_a', name: '甲', summary: '摘要', content: '正文' })
    const same = [
      { ...base, lastConfirmedAt: 99, updatedAt: 99, recallCount: 7, lastRecalledAt: 5 },
      { ...base, source: { sessionId: 's2', eventRange: [3, 4] as [number, number], sourceMode: 'agent-inferred' as const } },
      { ...base, tags: ['x'] },
    ]
    for (const r of same) expect(dreamContentFingerprint(r)).toBe(dreamContentFingerprint(base))
    const changed = [
      { ...base, name: '乙' }, { ...base, summary: '另一个摘要' }, { ...base, content: '另一段正文' },
      { ...base, factTime: '2026-11' }, { ...base, validFrom: 1 }, { ...base, validTo: 2 }, { ...base, supersedes: ['mem_old'] },
    ]
    for (const r of changed) expect(dreamContentFingerprint(r), JSON.stringify(r)).not.toBe(dreamContentFingerprint(base))
  })

  it('新增、删掉、内容变了各算一条，同一条只算一次；没有基线时每条在用记忆算一条', () => {
    const a = record({ id: 'mem_a' })
    const b = record({ id: 'mem_b' })
    const c = record({ id: 'mem_c' })
    const marks = { mem_a: dreamContentFingerprint(a), mem_b: dreamContentFingerprint(b), mem_gone: 'x' }
    const current = { mem_a: dreamContentFingerprint(a), mem_b: dreamContentFingerprint({ ...b, content: '改了' }), mem_c: dreamContentFingerprint(c) }
    expect(countChanges(marks, current)).toBe(3)
    expect(countChanges(marks, marks)).toBe(0)
    expect(countChanges(undefined, current)).toBe(3)
    expect(countChanges(undefined, {})).toBe(0)
  })
})

describe('七天用量', () => {
  it('只数最近 7×24 小时内的运行', () => {
    const runs = [{ at: NOW - 8 * DAY, tokens: 1000 }, { at: NOW - 7 * DAY + 1, tokens: 20 }, { at: NOW - 1, tokens: 3 }]
    expect(usageWithin(runs, NOW)).toBe(23)
    expect(usageWithin([], NOW)).toBe(0)
  })
})

describe('四道门槛', () => {
  const ok: DreamsGateInput = {
    now: NOW,
    config: DREAMS_DEFAULTS,
    record: { completed: { runId: 'r1', startedAt: NOW - 8 * DAY - 10, endedAt: NOW - 8 * DAY }, checkup: { runId: 'r1', at: NOW - 8 * DAY, succeededAt: NOW - 8 * DAY, closing: 'complete', coverage: { isReadComplete: true, baseline: 'none', total: 0, checkedNow: 0, never: 0, changed: 0, awaiting: 0, oldestCheckedAt: null, stopped: 'done' } } },
    changes: DREAMS_DEFAULTS.minChanges,
    usageRuns: [],
    isIdle: true,
  }
  const gate = (over: Partial<DreamsGateInput>) => dreamsGate({ ...ok, ...over })

  it('都满足：过', () => {
    expect(gate({})).toEqual({ pass: true })
  })

  it('第 1 道：没满间隔不过；满了但没有够多的变化、消息，上次也做完了，不过', () => {
    expect(gate({ record: { completed: { runId: 'r1', startedAt: NOW - 6 * DAY, endedAt: NOW - 6 * DAY } } })).toMatchObject({ pass: false, gate: 1, reason: 'too-soon' })
    expect(gate({ changes: DREAMS_DEFAULTS.minChanges - 1 })).toMatchObject({ pass: false, gate: 1, reason: 'no-changes' })
    expect(gate({ changes: 0, unreviewedMessages: DREAMS_DEFAULTS.minNewMessages - 1 })).toMatchObject({ pass: false, gate: 1, reason: 'no-changes' })
  })

  it('第 1 道的两种计数各自够了都算：变了的记忆够多，或没回看的用户消息够多', () => {
    expect(gate({ changes: DREAMS_DEFAULTS.minChanges, unreviewedMessages: 0 })).toEqual({ pass: true })
    expect(gate({ changes: 0, unreviewedMessages: DREAMS_DEFAULTS.minNewMessages })).toEqual({ pass: true })
  })

  it('从没做完过：视同已满间隔，仍要有够多的内容', () => {
    expect(gate({ record: {} })).toEqual({ pass: true })
    expect(gate({ record: undefined, changes: 1 })).toMatchObject({ pass: false, gate: 1, reason: 'no-changes' })
  })

  it('上次没做完：不看变化数，也不看间隔，空闲了就接着做（手动运行让路之后也一样）', () => {
    const unfinished = { runId: 'r2', startedAt: NOW - 60_000, stoppedAt: NOW - 30_000, reason: 'yielded' }
    const old = { runId: 'r1', startedAt: NOW - 8 * DAY, endedAt: NOW - 8 * DAY }
    const recent = { runId: 'r1', startedAt: NOW - DAY, endedAt: NOW - DAY }
    expect(gate({ record: { completed: old, unfinished }, changes: 0 })).toEqual({ pass: true })
    expect(gate({ record: { completed: recent, unfinished }, changes: 0 })).toEqual({ pass: true })
  })

  it('基线不可用（做完过但对不上）：不知道变了多少，按够数算；还没读记忆时这一条先不判', () => {
    expect(gate({ changes: 'unknown' })).toEqual({ pass: true })
    expect(gate({ changes: undefined })).toEqual({ pass: true })
    expect(gate({ changes: undefined, record: { completed: { runId: 'r1', startedAt: NOW - DAY, endedAt: NOW - DAY } } })).toMatchObject({ pass: false, reason: 'too-soon' })
  })

  it('连续出错：1 小时后再试，连着 3 次后等满一个间隔', () => {
    const unfinished = { runId: 'r2', startedAt: NOW - 100, stoppedAt: NOW - 100, reason: 'failed' }
    const failed = (count: number, ago: number) => gate({ record: { ...ok.record, unfinished, failure: { count, failedAt: NOW - ago } } })
    expect(failed(1, 59 * 60_000)).toMatchObject({ pass: false, gate: 1, reason: 'retry-later' })
    expect(failed(1, 60 * 60_000)).toEqual({ pass: true })
    expect(failed(3, 6 * DAY)).toMatchObject({ pass: false, gate: 1, reason: 'retry-later' })
    expect(failed(3, 7 * DAY)).toEqual({ pass: true })
  })

  describe('凭据类和网络类失败：1 小时、24 小时、等一个周期', () => {
    const HOUR = 3_600_000
    const MINUTE = 60_000
    const unfinished = { runId: 'r2', startedAt: NOW - 100, stoppedAt: NOW - 100, reason: 'failed' }
    const modelError = (hostCode: string) => ({ step: 'ask', kind: 'model-error', hostCode })
    /** 第 count 次连续失败、ago 之前失败、最近一次原因是 cause 时门槛的结果。 */
    const failed = (count: number, ago: number, cause: { kind: string; hostCode?: string } | undefined, minIntervalDays = DREAMS_DEFAULTS.minIntervalDays) => gate({
      config: { ...DREAMS_DEFAULTS, minIntervalDays },
      record: { ...ok.record, unfinished, failure: { count, failedAt: NOW - ago }, lastResult: { cause } },
    })
    const expectRetryAt = (count: number, wait: number, cause: { kind: string; hostCode?: string } | undefined, minIntervalDays?: number) => {
      const label = `${JSON.stringify(cause)} 第 ${count} 次`
      expect(failed(count, wait - MINUTE, cause, minIntervalDays), label).toMatchObject({ pass: false, gate: 1, reason: 'retry-later' })
      expect(failed(count, wait, cause, minIntervalDays), label).toEqual({ pass: true })
    }

    it('凭据类（AUTH）连续三次：第 1 次后 1 小时，第 2 次后 24 小时，第 3 次后等满设定的间隔天数', () => {
      const auth = modelError('AUTH')
      expectRetryAt(1, HOUR, auth)
      expectRetryAt(2, 24 * HOUR, auth)
      expectRetryAt(3, DREAMS_DEFAULTS.minIntervalDays * DAY, auth)
      expectRetryAt(3, 3 * DAY, auth, 3)
      expectRetryAt(2, 24 * HOUR, modelError('ACCOUNT_SIGN_IN_REQUIRED'))
      expectRetryAt(2, 24 * HOUR, modelError('NO_ADAPTER'))
    })

    it('网络类（TIMEOUT、TRANSPORT）同样是 1 小时、24 小时、等一个周期', () => {
      const timeout = modelError('TIMEOUT')
      expectRetryAt(1, HOUR, timeout)
      expectRetryAt(2, 24 * HOUR, timeout)
      expectRetryAt(3, DREAMS_DEFAULTS.minIntervalDays * DAY, timeout)
      expectRetryAt(2, 24 * HOUR, modelError('TRANSPORT'))
    })

    it('其他原因照旧：限流、额度、插件自己的错、没有错误码的模型错误、没有原因，第 2 次 1 小时，第 3 次等一个周期', () => {
      const others = [modelError('RATE_LIMIT'), modelError('QUOTA'), { step: 'ask', kind: 'error', message: 'x' }, { step: 'ask', kind: 'model-error', message: 'socket hang up' }, undefined]
      for (const cause of others) {
        expectRetryAt(2, HOUR, cause)
        expectRetryAt(3, DREAMS_DEFAULTS.minIntervalDays * DAY, cause)
      }
    })

    it('原因交替时只看最近一次：第 2 次是凭据类 24 小时、是其他原因 1 小时；第 5 次网络类 24 小时；第 4 次凭据类 1 小时', () => {
      expectRetryAt(2, 24 * HOUR, modelError('AUTH'))
      expectRetryAt(2, HOUR, modelError('RATE_LIMIT'))
      expectRetryAt(5, 24 * HOUR, modelError('TIMEOUT'))
      expectRetryAt(4, HOUR, modelError('AUTH'))
    })
  })

  it('第 4 道：七天用量到了上限不过；上限为 0 不限', () => {
    const usageRuns = [{ at: NOW - DAY, tokens: DREAMS_DEFAULTS.weeklyTokenCap }]
    expect(gate({ usageRuns })).toMatchObject({ pass: false, gate: 4, reason: 'over-budget' })
    expect(gate({ usageRuns, config: { ...DREAMS_DEFAULTS, weeklyTokenCap: 0 } })).toEqual({ pass: true })
    expect(gate({ usageRuns: [{ at: NOW - 8 * DAY, tokens: DREAMS_DEFAULTS.weeklyTokenCap }] })).toEqual({ pass: true })
  })

  it('第 2 道：不空闲不过；没给（调用方还没查）时只判前面两道', () => {
    expect(gate({ isIdle: false })).toMatchObject({ pass: false, gate: 2, reason: 'busy' })
    expect(gate({ isIdle: undefined })).toEqual({ pass: true })
  })

  it('按 1、4、2 的顺序报第一道没过的', () => {
    const usageRuns = [{ at: NOW - DAY, tokens: DREAMS_DEFAULTS.weeklyTokenCap }]
    expect(gate({ changes: 0, usageRuns, isIdle: false })).toMatchObject({ gate: 1 })
    expect(gate({ usageRuns, isIdle: false })).toMatchObject({ gate: 4 })
  })

  it('手动运行：不看间隔、变化和空闲，用量照查', () => {
    const usageRuns = [{ at: NOW - DAY, tokens: DREAMS_DEFAULTS.weeklyTokenCap }]
    expect(gate({ isManual: true, changes: 0, isIdle: false, record: { completed: { runId: 'r', startedAt: NOW - 1, endedAt: NOW } } })).toEqual({ pass: true })
    expect(gate({ isManual: true, usageRuns })).toMatchObject({ pass: false, gate: 4 })
  })
})

describe('一次运行的改动量上限', () => {
  it('上限条数是本范围在用条数乘比例取整，不低于 10 条', () => {
    expect(changeQuota(100, 0.3)).toBe(30)
    expect(changeQuota(37, 0.3)).toBe(11)
    expect(changeQuota(36, 0.3)).toBe(10)
    expect(changeQuota(12, 0.3)).toBe(10)
    expect(changeQuota(3, 0.3)).toBe(10)
  })

  it('比例默认 0.3；不在 (0, 1] 里的用默认值并报出来', () => {
    expect(DREAMS_DEFAULTS.maxChangeRatio).toBe(0.3)
    expect(resolveDreamsConfig({ maxChangeRatio: 1 })).toEqual({ config: { ...DREAMS_DEFAULTS, maxChangeRatio: 1 }, badKeys: [] })
    for (const bad of [0, -0.1, 1.5, Number.NaN, '0.3']) {
      expect(resolveDreamsConfig({ maxChangeRatio: bad })).toEqual({ config: DREAMS_DEFAULTS, badKeys: ['maxChangeRatio'] })
    }
  })
})

describe('梦境失败的原因分类', () => {
  const modelError = (hostCode?: string) => ({ step: 'ask', kind: 'model-error', ...(hostCode === undefined ? {} : { hostCode }) })

  it('六个凭据码是凭据类，超时和连不上是网络类，其余（限流、断流、插件自己的错、没有原因）是其他', () => {
    for (const code of ['AUTH', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'NO_ADAPTER']) {
      expect(dreamsFailureClass(modelError(code)), code).toBe('credential')
    }
    expect(dreamsFailureClass(modelError('TIMEOUT'))).toBe('network')
    expect(dreamsFailureClass(modelError('TRANSPORT'))).toBe('network')
    expect(dreamsFailureClass(modelError('RATE_LIMIT'))).toBe('other')
    expect(dreamsFailureClass(modelError('STREAM_CLOSED'))).toBe('other')
    expect(dreamsFailureClass({ kind: 'error', hostCode: 'AUTH' })).toBe('other')
    expect(dreamsFailureClass(undefined)).toBe('other')
  })
})
