import { expect } from 'vitest'
import { readDreamsReport, type DreamsReportDeps } from '../../src/gui/dreams-report.ts'
import { createDreamAgentHost } from '../../src/hosts/dsh/dream-session.ts'
import type { DreamsStep } from '../../src/tools/dreams-run.ts'
import type { MemoryStore } from '../../src/store.ts'
import type { PendingDecisionsStore } from '../../src/governance/decisions.ts'

/** 调查成功就不再下钻。旧步骤会遇到两种宿主，分别验证账本上没有调查、带回退原因的情形。 */
export const oldStepHosts = ['没有调查能力', '支持调查但建会话失败'] as const

/** 合并后、下钻前走宿主的能力探测和建会话，按回退结果在同一批次记账。 */
export function investigationAttempt(mode: typeof oldStepHosts[number], root: string, store: MemoryStore, decisions: PendingDecisionsStore): DreamsStep {
  const services = {
    agents: { create: async () => { throw new Error('建会话失败') } },
    workspaceRegistry: {
      create: async () => ({}), findByMainDirectory: async () => [{}],
      archiveSession() {}, environments: { mainDirectory() {} },
    },
    sessionTitle: { rename() {} },
  }
  const available = mode === '支持调查但建会话失败'
  const ctx = {
    tools: { setRoot() {}, guard() {}, register() {}, getAll() {} },
    get: (key: keyof typeof services) => available ? services[key] : undefined,
  }
  const host = createDreamAgentHost(ctx as never, root, { info() {}, warn() {}, error() {} }, () => ({ mode: 'recent', kept: 5 }))
  return {
    name: 'investigate', needsChanges: false,
    async run(run) {
      expect(host.isAvailable()).toBe(available)
      if (!host.isAvailable()) return
      const result = await host.run({
        runId: run.runId, batch: 1, model: { provider: 'local', model: 'small' }, system: '', prompt: '',
        tools: [], signal: new AbortController().signal, timeoutMs: 900_000, guard: () => undefined,
        onStart: async () => {}, onRequest: () => undefined, submitted: () => false, reminder: () => undefined,
      })
      expect(result).toEqual({ kind: 'not-started', reason: 'session-setup' })
      if (!run.entryId()) await run.apply([])
      await store.writeSection(() => decisions.recordInvestigation(run.runId, { sessions: [], fallback: 'session-setup', kept: [], rejected: [] }))
    },
  }
}

/** 从报告读取旧步骤的实际结果，同时核对回退原因没有覆盖建议和改动。 */
export async function oldStepReport(mode: typeof oldStepHosts[number], deps: Omit<DreamsReportDeps, 'checkups'>) {
  const report = await readDreamsReport({ kind: 'global' }, { ...deps, checkups: { isInProgress: async () => false } })
  if (report.status !== 'ready') throw new Error('梦境报告读不到')
  const run = report.runs[0]!
  expect(run.investigation?.fallback).toBe(mode === '没有调查能力' ? undefined : 'session-setup')
  return run
}
