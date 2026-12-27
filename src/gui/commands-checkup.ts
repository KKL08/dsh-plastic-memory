import { entryCopies, verifyRuleEdit, proposalDigest, type RuleEditGrant, type RuleEditIo, type RuleEditSource } from '../governance/decisions.ts'
import { randomUUID } from 'node:crypto'
import { genId } from '../governance/schema.ts'
import { ModelSelectionUnreadable } from '../governance/background-llm.ts'
import { locateCopy } from '../tools/workspace-gate.ts'
import type { MemoryCommandResult } from './contract.ts'
import { processInterval, runCheckup } from './checkup-run.ts'
import { runOrganize } from './organize-run.ts'
import { INDEX_MAX_TOPICS_DEFAULT } from '../topic-index.ts'
import { scanOutcome } from './views.ts'
import { checkupScanWorkspaces } from '../tools/scope-preread.ts'
import { readCheckupDuties, dreamsScopeStatus, DREAMS_DEFAULTS } from '../governance/dreams-gate.ts'
import { type CommandContext, type CommandOf, commandTools, fail, fileNameOf, relativeScopeFailure, restoreUnfinished } from './commands-shared.ts'

/** 改指令文件里一句的确认凭据多久过期。 */
const RULE_EDIT_CREDENTIAL_MS = 10 * 60_000

/** 本命令处理器实例发出的确认凭据（只在内存里，不落盘、不跨进程）：凭据 id → 记下的核对内容和过期时刻。 */
export type RuleEditGrants = Map<string, { grant: RuleEditGrant; expiresAt: number }>

/** 体检、整理索引、后台模型和改指令文件里一句的处理函数。grants 是命令处理器建的那一份确认凭据表。 */
export function checkupCommands(context: CommandContext, grants: RuleEditGrants) {
  const { deps, cmd, exec, now } = context
  const { notFound, behind } = commandTools(context)
  /** 改指令文件里的一句：现读的指令文件清单，按条目记下的副本读成员。 */
  const ruleEditIo: Pick<RuleEditIo, 'instructions' | 'readMembers'> = {
    instructions: deps.instructions,
    readMembers: async entry => {
      const copies = entryCopies(entry)
      return copies.kind === 'copies' ? Promise.all(copies.members.map(m => locateCopy(deps.store, m.memoryId, m.scope))) : entry.memoryIds.map(() => undefined)
    },
  }

  return {
    async scan(command: CommandOf<'scan'>): Promise<MemoryCommandResult> {
      // 和自动体检用同一个模型（设置里说的是「体检用的模型」，不分手动自动）；拿不到就不扫（只跑规则层会让界面以为体检做完了）
      // 选择读不出：回自己的码，界面按码写中英文说明（服务端原话只在 detail 里）
      const resolved = await deps.resolveCheckupLlm().catch((err: unknown) => {
        if (err instanceof ModelSelectionUnreadable) return err
        throw err
      })
      if (resolved instanceof ModelSelectionUnreadable) return fail(cmd, resolved.code, resolved.message)
      const { llm, fellBack, reason } = resolved
      if (llm === null) return fail(cmd, 'llm-unavailable', '拿不到体检用的模型，可在设置里选一个可用模型，或在对话里让 agent 体检')
      if (fellBack) (deps.log ?? console).warn('[plastic-memory] 体检选的模型现在用不了，这次改用默认模型', reason)
      const target = command.layer !== undefined ? { kind: 'global' as const }
        : command.workspacePath !== undefined ? { kind: 'workspace' as const, workspacePath: command.workspacePath } : { kind: 'all' as const }
      const { workspacePath: currentWorkspace } = await deps.host.commandContextOf(exec)
      // 开跑前认领要查的范围（和自动体检共用一套认领）：正在体检就回 busy；「全部」要认领全局和每个项目，有一个认领不到整个回 busy
      const r = await runCheckup({
        target, by: 'manual', llm,
        // 选的模型用不了、改用了默认模型：结果里说明
        ...(fellBack ? { modelFallback: { reason: reason ?? 'provider-gone' } } : {}),
        ...(currentWorkspace !== undefined ? { currentWorkspace } : {}),
        ...(command.isFullRecheck === true ? { isFullRecheck: true } : {}),
        ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      }, {
        scan: { store: deps.store, registry: deps.registry, decisions: deps.decisions, cache: deps.cache, ignores: deps.ignores, holds: deps.holds, instructions: deps.instructions, ...deps.incremental, ...(deps.dreams !== undefined ? { dreams: deps.dreams } : {}) },
        checkups: deps.checkups, views: deps.views,
        interval: deps.heartbeat ?? processInterval,
        onClaimChanged: () => deps.views.requestCheckups(),
        ...(deps.dreamSnapshots !== undefined ? { dreamSnapshots: deps.dreamSnapshots } : {}),
        // 时钟现读：完成记录的完成时间是体检做完的时刻，不是命令开始的时刻
        now: () => deps.now?.() ?? Date.now(),
        log: deps.log ?? console,
      })
      switch (r.kind) {
        case 'busy': return r.reason === 'restore-unfinished' ? restoreUnfinished(cmd) : fail(cmd, 'busy', `${r.scope.kind === 'global' ? '全局' : r.scope.workspacePath} 正在体检，查完再来`)
        // 插件卸载：认领之前就停了，或核心在写入检查点前停下了，这次没提交；其余取消是认领中途被别的进程接手
        case 'cancelled': return deps.signal?.aborted === true
          ? fail(cmd, 'failed', '插件已停用或重载，这次体检停下了，没有提交')
          : fail(cmd, 'busy', '体检中途被别的进程接手，这次没有提交')
        case 'failed':
        case 'model-unavailable': return fail(cmd, 'failed', r.cause.message ?? r.cause.hostCode ?? r.cause.kind)
      }
      // 体检结果和冲突卡先出：建议在后续段里逐条补到卡上，命令不等它（它自己兜住异常）
      void deps.suggestions?.run({
        target, by: 'manual', llm, outcome: r, ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      })
      // 判新增的覆盖范围：项目体检读的是本项目的可见集合（全局 + 本项目），只查全局是全局，全库体检是全部作用域
      const covered = target.kind === 'global' ? [target]
        : target.kind === 'workspace' ? [{ kind: 'global' as const }, target] : 'all'
      const duties = await readCheckupDuties(deps.dreams)
      // 梦境说明按这次实际查到的范围算：同 covered，全库体检展开成全局加体检清单里的项目
      const scanned = covered === 'all' ? [{ kind: 'global' as const }, ...checkupScanWorkspaces(await deps.store.listWorkspaceDirs()).map(workspacePath => ({ kind: 'workspace' as const, workspacePath }))] : covered
      const dreamsScopes = scanned.flatMap(scope => {
        const status = dreamsScopeStatus(duties, scope, deps.dreamsConfig?.() ?? DREAMS_DEFAULTS, now)
        return status === undefined ? [] : [{ scope, coverage: status.dreamsCoverage }]
      })
      return {
        ...(dreamsScopes.length > 0 ? { dreamsScopes } : {}),
        ok: true, cmd, notes: r.notes.map(n => n.code),
        ...(r.semanticBatches !== undefined ? { semanticBatches: r.semanticBatches } : {}),
        ...(r.usageTokens !== undefined ? { usageTokens: r.usageTokens } : {}),
        ...(r.compared !== undefined ? scanOutcome(r.compared.before, r.compared.after, covered) : {}),
      }
    },

    async organizeIndex(command: CommandOf<'organize-index'>): Promise<MemoryCommandResult> {
      const relative = relativeScopeFailure(cmd, command.scope)
      if (relative !== undefined) return relative
      const llm = deps.host.llmOf(exec)
      if (llm === null) return fail(cmd, 'llm-unavailable', '借用的会话拿不到模型')
      const r = await runOrganize({ scope: command.scope, llm, ...(deps.signal !== undefined ? { signal: deps.signal } : {}) }, {
        store: deps.store, decisions: deps.decisions, checkups: deps.checkups,
        interval: deps.heartbeat ?? processInterval,
        maxTopics: deps.maxTopics?.() ?? INDEX_MAX_TOPICS_DEFAULT,
        onClaimChanged: () => deps.views.requestCheckups(),
        ...(deps.dreamSnapshots !== undefined ? { dreamSnapshots: deps.dreamSnapshots } : {}),
        now: () => deps.now?.() ?? Date.now(),
        log: deps.log ?? console,
      })
      switch (r.kind) {
        case 'busy': return r.reason === 'restore-unfinished' ? restoreUnfinished(cmd) : fail(cmd, 'busy', `${r.scope.kind === 'global' ? '全局' : r.scope.workspacePath} 正在体检或整理，做完再来`)
        case 'failed': return fail(cmd, 'failed', r.message)
        case 'empty': return { ok: true, cmd, organized: { applied: 0, skipped: 0 } }
      }
      return {
        ok: true, cmd, organized: { applied: r.applied, skipped: r.skipped },
        ...(r.decisionId !== undefined ? { decisionId: r.decisionId } : {}), ...(r.isPartial ? { isPartial: true as const } : {}),
      }
    },

    async setAutoCheckup(command: CommandOf<'set-auto-checkup'>): Promise<MemoryCommandResult> {
      const relative = relativeScopeFailure(cmd, command.scope)
      if (relative !== undefined) return relative
      await deps.autoCheckups.set(command.scope, command.frequency)
      await deps.views.requestCheckups()
      deps.onAutoCheckupChanged?.()
      return { ok: true, cmd }
    },

    async setModelSelection(command: CommandOf<'set-model-selection'>): Promise<MemoryCommandResult> {
      await deps.selections.set(command.key, command.selection)
      await deps.views.requestCheckups()
      return { ok: true, cmd }
    },

    async prepareRuleEdit(command: CommandOf<'prepare-rule-edit'>): Promise<MemoryCommandResult> {
      for (const [id, held] of grants) if (held.expiresAt < now) grants.delete(id)
      // 修订号在读条目前后各读一次，相等才算读到的就是这一版（同体检清账）
      const revision = await deps.decisions.revision(command.decisionId)
      const entry = await deps.decisions.get(command.decisionId)
      if (entry === undefined) return notFound(command.decisionId)
      if (revision === undefined || await deps.decisions.revision(command.decisionId) !== revision) return behind('stale', entry.memoryIds, '卡片刚有变化，界面已换成最新内容。没有修改')
      if (entry.kind !== 'rule-conflict' || entry.baselineTarget === undefined) return fail(cmd, 'invalid-args', `待处理发现 ${entry.id} 不是挂在指令文件某一句上的冲突`)
      const { proposal } = command
      let source: RuleEditSource
      let ruleEdit: { beforeLine: string; replacement: string; headings: readonly string[] }
      if (proposal !== undefined) {
        if (proposal.action !== 'edit-rule' || proposal.ruleEdit === undefined || proposal.ops.length > 0) return fail(cmd, 'invalid-args', '这份方案不是改指令文件里的一句')
        ruleEdit = proposal.ruleEdit
        source = { kind: 'request', basis: proposal.basis, reason: proposal.reason, digest: proposalDigest({ action: 'edit-rule', reason: proposal.reason, ruleEdit }) }
      } else {
        const { suggestion } = entry
        if (suggestion === undefined || suggestion.id !== command.suggestionId) return behind('stale', entry.memoryIds, '建议已换了一份。没有修改')
        if (suggestion.action !== 'edit-rule' || suggestion.ruleEdit === undefined) return fail(cmd, 'invalid-args', '这份建议不是改指令文件里的一句')
        source = { kind: 'suggestion', suggestionId: suggestion.id }
        ruleEdit = suggestion.ruleEdit
      }
      const checked = await verifyRuleEdit(entry, source, ruleEdit, ruleEditIo)
      if (checked.kind === 'stale') return behind('stale', entry.memoryIds, '这条记忆或建议刚有变化。没有修改')
      if (checked.kind === 'not-editable') return { ...fail(cmd, 'not-editable', '指令文件里的这一句现在不能改。没有修改'), notEditable: checked.reason }
      if (checked.kind === 'invalid-args') return fail(cmd, 'invalid-args', '改后的这一句不合要求。没有修改')
      const { edit } = checked
      const credentialId = randomUUID()
      grants.set(credentialId, { grant: { decisionId: entry.id, revision, source, replacement: ruleEdit.replacement, edit }, expiresAt: now + RULE_EDIT_CREDENTIAL_MS })
      return {
        ok: true, cmd,
        ruleEditPrepared: {
          credentialId, fileName: fileNameOf(edit.file), discoveredPath: edit.discoveredPath, ...(edit.realPath !== edit.discoveredPath ? { realPath: edit.realPath } : {}),
          beforeLine: edit.beforeLine, afterLine: edit.afterLine, headings: [...edit.headings],
        },
      }
    },

    async applyRuleEdit(command: CommandOf<'apply-rule-edit'>): Promise<MemoryCommandResult> {
      // 取出即作废：成功失败都不能重放
      const held = grants.get(command.credentialId)
      grants.delete(command.credentialId)
      if (held === undefined || held.expiresAt < now) return { ...fail(cmd, 'stale', '确认已失效，请重新确认一次。没有修改'), isCredentialLost: true }
      const { grant } = held
      const fileName = fileNameOf(grant.edit.file)
      const source = grant.source.kind
      const r = await deps.decisions.applyRuleEdit(grant, { ...ruleEditIo, newId: () => genId('re'), now, log: message => deps.log?.warn(`[plastic-memory] ${message}`) })
      switch (r.kind) {
        case 'applied': return { ok: true, cmd, decisionId: grant.decisionId, ruleEdit: { outcome: 'applied', operationId: r.operationId, fileName, source } }
        case 'rolled-back': return { ok: true, cmd, decisionId: grant.decisionId, ruleEdit: { outcome: 'rolled-back', fileName, source } }
        case 'written-unrecorded': return { ok: true, cmd, decisionId: grant.decisionId, ruleEdit: { outcome: 'written-unrecorded', fileName, beforeLine: r.beforeLine, source } }
        case 'claimed': return fail(cmd, 'claimed', `待处理发现 ${grant.decisionId} 正在被另一次操作处理，没有修改`)
        case 'lock-unavailable': return fail(cmd, 'lock-unavailable', '写锁此刻不可用，没有修改指令文件')
        case 'write-failed': return { ...fail(cmd, 'write-failed', '那一行没能写进去，文件保持原样'), writeFailure: r.reason }
        case 'stale': return behind('stale', [], '这一句、这条记忆或这张卡在确认之后有变化。没有修改')
        case 'invalid-args': return fail(cmd, 'invalid-args', '改后的这一句不合要求。没有修改')
      }
    },
  }
}
