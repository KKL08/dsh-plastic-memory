import { isCompleteRead } from '../storage/table.ts'
import { restoreCounts, type RestorePlan } from '../governance/dream-snapshots.ts'
import type { MemoryCommand, MemoryCommandResult } from './contract.ts'
import { holdCheckups, processInterval } from './checkup-run.ts'
import { errorLogLine, logLine } from '../secrets.ts'
import { ledgerLabel, scopeKey, type Scope } from '../scope.ts'
import { DREAMS_ALL_KEY } from '../governance/dreams-gate.ts'
import { isAnyRunning } from '../governance/session-activity.ts'
import { incompleteScopeError } from '../tools/dreams-run.ts'
import { listReviewSessions } from '../tools/dreams-review.ts'
import { readDreamsReport } from './dreams-report.ts'
import { type CommandContext, type CommandOf, type Err, type MemoryCommandDeps, type Ok, fail, relativeScopeFailure } from './commands-shared.ts'

const busyScope = (cmd: MemoryCommand['cmd'], scope: Scope) => fail(cmd, 'busy', `${scope.kind === 'global' ? '全局' : scope.workspacePath} 正在体检、整理或运行记忆梦境，做完再来`)

/**
 * 还原、撤回和它们的预览共用的拒绝（认领之外）：这个范围读不全回 failed；有做到一半的还原、有没做完的运行、
 * 操作日志里这个范围的条目还有没补完的步骤，回 busy。看不出有没有的也不放行，回 failed：梦境记录读不全，操作日志此刻读不出，
 * 或步骤所属的条目不在读得出的账本里（账本读不全，它可能就是这个范围的）。都不是时返回空。
 */
export async function restoreRefusal(cmd: MemoryCommand['cmd'], scope: Scope, deps: MemoryCommandDeps): Promise<Err | undefined> {
  const unreadable = await unreadableRefusal(cmd, scope, deps)
  if (unreadable !== undefined) return unreadable
  if (await deps.dreamSnapshots!.isRestoring(scope)) return busyScope(cmd, scope)
  const state = await deps.dreams!.read()
  if (state.records.get(scopeKey(scope))?.unfinished !== undefined) return busyScope(cmd, scope)
  const act = cmd === 'undo-dreams-restore' ? '撤回' : '还原'
  if (!state.isComplete) return fail(cmd, 'failed', `记忆梦境的记录读不全，看不出这个范围有没有没做完的运行，这次不${act}`)
  const label = ledgerLabel(scope)
  const { entries, isComplete } = await deps.decisions.listAllChecked()
  const scopeOfEntry = new Map(entries.map(e => [e.id, e.workspaces?.[0]]))
  const pendingOf = (isHit: (entryId: string) => boolean) =>
    deps.store.hasPendingStepChecked(step => 'entryId' in step && typeof step.entryId === 'string' && isHit(step.entryId))
  const own = pendingOf(id => scopeOfEntry.get(id) === label)
  if (own === 'pending') return busyScope(cmd, scope)
  if (own === 'unreadable') return fail(cmd, 'failed', `操作日志这一刻读不出，看不出这个范围还有没有没做完的写入，这次不${act}`)
  if (!isComplete && pendingOf(id => !scopeOfEntry.has(id)) !== 'none') return fail(cmd, 'failed', `待处理和运行记录读不全，这次不${act}`)
  return undefined
}

/** 这个范围读不全（有读不出的文件）：还原、继续、回到还原前都不做，回 failed。 */
async function unreadableRefusal(cmd: MemoryCommand['cmd'], scope: Scope, deps: Pick<MemoryCommandDeps, 'store'>): Promise<Err | undefined> {
  const read = await deps.store.readRaw(scope, { includeArchive: true })
  return isCompleteRead(read) ? undefined : fail(cmd, 'failed', `${incompleteScopeError(read).message}。先修好读不出的文件再还原`)
}

/** 还原清单换成命令结果里的条数和跳过的那几条；laterRuns 是一并还原的之后几次运行（没有时不带）。 */
export function restoreResult({ items, recovered, findings = [] }: Pick<RestorePlan, 'items' | 'recovered'> & { findings?: readonly unknown[] | undefined }, laterRuns: number): NonNullable<Ok['dreamsRestore']> {
  return {
    ...restoreCounts({ items, recovered }), skippedItems: items.flatMap(i => (i.action === 'skip' ? [{ memoryId: i.memoryId, reason: i.skip! }] : [])),
    ...(laterRuns > 0 ? { laterRuns } : {}), ...(findings.length > 0 ? { findings: findings.length } : {}),
  }
}

/** 完整还原只在项目范围有。 */
export const noFullOnGlobal = (cmd: MemoryCommand['cmd']) => fail(cmd, 'invalid-args', '全局范围没有完整还原，只能用默认选项')

/** 回看补记的会话清单。 */
export async function listSessionsToReview(deps: MemoryCommandDeps, command: CommandOf<'list-review-sessions'>): Promise<MemoryCommandResult> {
  if (deps.reviewSessions === undefined) return fail(command.cmd, 'failed', '记忆梦境还没准备好')
  return { ok: true, cmd: command.cmd, reviewSessions: await listReviewSessions(command.scope, deps.reviewSessions) }
}

/** 梦境报告。 */
export async function dreamsReport(deps: MemoryCommandDeps, command: CommandOf<'dreams-report'>): Promise<MemoryCommandResult> {
  const host = deps.host
  return {
    ok: true, cmd: command.cmd,
    dreamsReport: await readDreamsReport(command.scope, {
      store: deps.store, decisions: deps.decisions, snapshots: deps.snapshots, checkups: deps.checkups,
      investigationSessionStatus: deps.investigationSessionStatus,
      ...(deps.dreams !== undefined ? { dreams: deps.dreams } : {}),
      ...(deps.dreamSnapshots !== undefined ? { chains: deps.dreamSnapshots } : {}),
      ...(host.sessionTitleOf !== undefined ? { sessionTitleOf: (id: string) => host.sessionTitleOf!(id) } : {}),
    }),
  }
}

/** 记忆梦境的动作命令：立即运行、还原的三条、两个开关、「不回看」。 */
export function dreamsCommands(context: CommandContext) {
  const { deps, cmd, now } = context

  return {
    async runDreams(command: CommandOf<'run-dreams'>): Promise<MemoryCommandResult> {
      const relative = relativeScopeFailure(cmd, command.scope)
      if (relative !== undefined) return relative
      const runner = deps.dreamsRunner?.()
      if (runner === undefined) return fail(cmd, 'failed', '记忆梦境还没准备好')
      if (deps.isGovernanceEnabled?.() === false) return fail(cmd, 'governance-disabled', '体检已关闭，记忆梦境也不运行；可在配置文件里把 governance.enabled 改成 true 打开')
      if (command.force !== true && isAnyRunning(await runner.activity(), command.scope)) return { ok: true, cmd, dreams: { kind: 'sessions-running' } }
      const r = await runner.runNow(command.scope, command.force === true ? { yieldOnlyToNew: true } : {})
      if (r.kind === 'busy') return busyScope(cmd, command.scope)
      if (r.kind === 'disabled') return fail(cmd, 'governance-disabled', '体检已关闭，记忆梦境也不运行；可在配置文件里把 governance.enabled 改成 true 打开')
      return {
        ok: true, cmd,
        dreams: {
          kind: r.kind, ...(r.runId !== undefined ? { runId: r.runId } : {}), usageTokens: r.usageTokens,
          ...(r.modelFallback !== undefined ? { modelFallback: r.modelFallback } : {}),
        },
        ...(r.entryId !== undefined ? { decisionId: r.entryId } : {}),
      }
    },

    async restoreRun(command: CommandOf<'restore-dreams-run' | 'resume-dreams-restore' | 'undo-dreams-restore'>): Promise<MemoryCommandResult> {
      const relative = relativeScopeFailure(cmd, command.scope)
      if (relative !== undefined) return relative
      const snaps = deps.dreamSnapshots
      if (snaps === undefined || deps.dreams === undefined) return fail(cmd, 'failed', '记忆梦境还没准备好')
      const scope = command.scope
      if (command.cmd === 'restore-dreams-run' && command.option === 'full' && scope.kind === 'global') return noFullOnGlobal(cmd)
      // 先认领这个范围：和梦境、体检、整理互斥。认领被接手（心跳续不上、别处接手）：在下一笔写之前停下，还原记录留在进行中
      const controller = new AbortController()
      const held = await holdCheckups(deps.checkups, [scope], {
        by: 'restore',
        interval: deps.heartbeat ?? processInterval,
        onLost: () => { controller.abort(new DOMException('restore claim taken over', 'AbortError')) },
        onChange: () => deps.views.requestCheckups(), log: deps.log ?? console,
      })
      if ('busy' in held) return busyScope(cmd, scope)
      try {
        const restoreDeps = { decisions: deps.decisions, snapshots: deps.snapshots }
        if (command.cmd === 'resume-dreams-restore') {
          const unreadable = await unreadableRefusal(cmd, scope, deps)
          if (unreadable !== undefined) return unreadable
          const isDone = command.choice === 'continue'
            ? await snaps.continueRestore(scope, restoreDeps, controller.signal)
            : await snaps.rollbackRestore(scope, controller.signal)
          return isDone ? { ok: true, cmd } : fail(cmd, 'stale', '没有做到一半的还原')
        }
        // 「继续撤回」：撤回中途停下的接着做（这个范围此刻标着撤回中，梦境没在运行）
        if (command.cmd === 'undo-dreams-restore' && (await snaps.interruptedUndo(scope)) !== undefined) {
          const unreadable = await unreadableRefusal(cmd, scope, deps)
          if (unreadable !== undefined) return unreadable
          const counts = await snaps.undoRestore(scope, undefined, controller.signal, command.restoredAt)
          return counts === undefined ? fail(cmd, 'stale', '没有能撤回的还原') : { ok: true, cmd, dreamsRestoreUndo: counts }
        }
        const refused = await restoreRefusal(cmd, scope, deps)
        if (refused !== undefined) return refused
        if (command.cmd === 'undo-dreams-restore') {
          const { records, isComplete } = await deps.dreams.read()
          if (!isComplete) return fail(cmd, 'failed', '记忆梦境的记录读不全，看不出还原之后有没有又运行过，这次不撤回')
          const counts = await snaps.undoRestore(scope, records.get(scopeKey(scope)), controller.signal, command.restoredAt)
          return counts === undefined ? fail(cmd, 'stale', '没有能撤回的还原') : { ok: true, cmd, dreamsRestoreUndo: counts }
        }
        const note = command.note?.trim()
        const r = await snaps.restore(scope, command.chain, restoreDeps, controller.signal, command.option ?? 'default', note === '' ? undefined : note)
        if (r.kind === 'unavailable') return fail(cmd, 'stale', '这次运行此刻不能还原')
        return { ok: true, cmd, dreamsRestore: restoreResult(r.record, r.laterRuns) }
      } finally {
        await held.release()
      }
    },

    async setSwitch(command: CommandOf<'set-dreams' | 'set-session-review'>): Promise<MemoryCommandResult> {
      const relative = relativeScopeFailure(cmd, command.scope)
      if (relative !== undefined) return relative
      if (deps.dreamsSwitches === undefined) return fail(cmd, 'failed', '记忆梦境还没准备好')
      const target = command.scope.kind === 'all' ? DREAMS_ALL_KEY : command.scope
      const outcome = command.cmd === 'set-dreams'
        ? await deps.dreamsSwitches.setEnabled(target, command.enabled)
        : await deps.dreamsSwitches.setSessionReview(target, command.enabled)
      if (outcome === 'unknown') return fail(cmd, 'failed', '记忆梦境的开关记录读不全，没有改；稍后再试')
      await deps.views.requestCheckups()
      // 梦境开关还决定横向冲突卡上的梦境说明、健康视图各层的职责；这条命令不走命令后的全量重写，在这里补写这两份
      if (command.cmd === 'set-dreams') await deps.views.request(['pending', 'health'])
      deps.onDreamsChanged?.()
      if (outcome === 'written') return { ok: true, cmd }
      for (const { key, error } of outcome.failures) {
        deps.log?.warn(`[plastic-memory] 记忆梦境的默认设置已经生效，${logLine(key)} 没能跟着更新，再提交一次补齐：${errorLogLine(error)}`)
      }
      return { ok: true, cmd, isPartial: true }
    },

    async markNoReview(command: CommandOf<'mark-no-review'>): Promise<MemoryCommandResult> {
      if (deps.noReview === undefined) return fail(cmd, 'failed', '记忆梦境还没准备好')
      const changed: string[] = []
      const failed: string[] = []
      for (const sessionId of command.sessionIds) {
        try {
          if (command.isMarked) await deps.noReview.mark(sessionId, now)
          else await deps.noReview.unmark(sessionId)
          changed.push(sessionId)
        } catch (error) {
          deps.log?.warn(`[plastic-memory] 会话 ${sessionId} 的「不回看」没改成`, error)
          failed.push(sessionId)
        }
      }
      if (changed.length === 0) return fail(cmd, 'failed', `${failed.length} 个会话都没改成`)
      return { ok: true, cmd, noReview: { changed, failed } }
    },
  }
}
