import type { MemoryLogger } from '../store.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import type { PendingDecision } from '../governance/schema.ts'
import type { RelatedRecheckHook } from '../commit-change.ts'
import { readChangeKind, type MemoryRecord } from '../record-schema.ts'
import { ledgerLabel, scopeOfMemory } from '../scope.ts'
import { maskSecretSurface } from '../secrets.ts'
import { injectionText } from '../index-line.ts'
import { sha1 } from '../governance/changeset.ts'
import { locateCopy } from './workspace-gate.ts'

/**
 * 沿关联发复查信号（实验，配置 governance.relatedRecheck，缺省关）：一张记忆做了状态变化、纠错或替换，
 * 自己的 related 里列着它的决定（类型 decision）进待决账本，种类同按前提判的「依据已变」（premise-changed），
 * 条目带 via: 'related' 和按前提判的那一半分开。只提醒复查，不改决定。
 */

/** 沿关联发的条目在账本里的来源标记（premise-changed 条目的 via）。按前提判的条目没有这个字段。 */
export const RELATED_RECHECK_VIA = 'related'

/** 条目说明里状态页这次改动的说法，按改动性质。 */
export const RELATED_RECHECK_CHANGE_TEXT = {
  'state-change': '状态变了',
  correct: '纠正过',
  replace: '换了结论',
} as const

/** 发复查的改动性质就是说法表里列的那几种：表和判定用同一份。 */
function isRecheckKind(kind: string | undefined): kind is keyof typeof RELATED_RECHECK_CHANGE_TEXT {
  return kind !== undefined && Object.hasOwn(RELATED_RECHECK_CHANGE_TEXT, kind)
}

/** 钩子依赖：账本由调用方共享，开关在每次内容写入后现读。 */
export interface RelatedRecheckDeps {
  decisions: PendingDecisionsStore
  /** 实验开关，每次调用现读。 */
  isEnabled: () => boolean
  /** 查不全、写账本失败时各记一条 warn；缺省用 console。 */
  log?: MemoryLogger
}

/** 条目说明里用的名称：先遮疑似密钥，再折成一行。 */
function nameOf(record: MemoryRecord): string {
  return injectionText(maskSecretSurface(record, { severity: 'suspected' }).name)
}

/** 一条信号是哪次写入挂的：决定、它关联的那张页、那次写入的操作 id。整组撤回按它认出这次挂的条目。 */
function signalFingerprint(decisionId: string, pageId: string, op: string): string {
  return sha1([RELATED_RECHECK_VIA, decisionId, pageId, op])
}

/**
 * 给落盘原语用的钩子：一条记忆的内容改动写成之后（写入段内、提交后步骤做完）调一次。
 * 写下的这一版最近一次内容改动是状态变化、纠错或替换（结论换了，引用它的决定同样要看一眼）、开关开着时，沿关联给挂在它上面的决定挂账；查不全、写账本失败只记 warn，不抛。
 * 带 replaced 时（page 被取代、并成了另一条的历史版本）按状态变化算，条目指向接替它的现行页 by：
 * 卡片上看的是现行的那张，裁决时按旧页 id 清账也清不掉它；指纹仍按旧页记，整组撤回时认得出。
 */
export function relatedRecheckHook(deps: RelatedRecheckDeps): RelatedRecheckHook {
  const log = deps.log ?? console
  return async (page, store, replaced) => {
    const kind = replaced === undefined ? readChangeKind(page.lastChange?.kind) : 'state-change'
    if (!isRecheckKind(kind)) return
    if (!deps.isEnabled()) return
    const { op, at } = replaced ?? page.lastChange!
    const shown = replaced?.by ?? page
    try {
      // 写成的记录有确定的作用域；项目页只找本项目，全局页逐个作用域核对副本。
      const pageScope = scopeOfMemory(page)!
      const links = await store.indexedLinksTo(page.id, pageScope)
      if (!links.isComplete) {
        log.warn('[plastic-memory] 关联链接未查全，本次复查信号未发出')
        return
      }
      const ids = new Set(links.refs.filter(ref => ref.kind === 'related').map(ref => ref.sourceId))
      for (const id of ids) {
        // 和变化的那张页、接替它的那张同 id 的（别的作用域里的副本也算）是这次变化的一方，不给它发
        if (id === page.id || id === shown.id) continue
        const scopes = pageScope.kind === 'global' ? await store.copiesOf(id) : [pageScope]
        for (const scope of scopes) {
          const decision = await locateCopy(store, id, scope)
          if (decision === undefined || decision.status !== 'active' || decision.type !== 'decision'
            || !decision.related?.includes(page.id) || decision.premises?.some(premise => premise.id === page.id)) continue
          const tail = replaced === undefined ? '' : `，现以「${nameOf(shown)}」为准`
          // 资格已按作用域核对；upsert 的 read 只按 id 读，会漏掉项目里的决定。
          await deps.decisions.upsert({
            kind: 'premise-changed', via: RELATED_RECHECK_VIA,
            memoryIds: [decision.id, shown.id], workspaces: [ledgerLabel(scope), ledgerLabel(scopeOfMemory(shown)!)],
            summary: `「${nameOf(decision)}」关联的「${nameOf(page)}」${RELATED_RECHECK_CHANGE_TEXT[kind]}${tail}，请复查决定是否还成立`,
            fingerprint: signalFingerprint(decision.id, page.id, op),
          }, at)
          break
        }
      }
    } catch (err) {
      log.warn('[plastic-memory] 沿关联发复查信号失败，记忆已保存', err)
    }
  }
}

/**
 * 自动整组撤回（整批退、组做到一半退、清半截组）退回一次写入之后调它：收回这次写入挂上的、还没结清的信号。
 * pageId 是那次写入改的记忆（决定关联的那张页），op 是那次写入的操作 id；按信号指纹认，逐条认领、重读，仍是那条未结清的才删。
 * 同一对已有未结清的信号、那次写入沿用了它的，一并收回（之前那次改动的提醒随之没了，不另记哪次是新建的）。
 * 沿用的条目保留它原来的成员顺序，决定不一定排在第一个，所以逐个成员试着当决定核对指纹。
 */
export async function withdrawRelatedRechecks(decisions: PendingDecisionsStore, write: { pageId: string; op: string }): Promise<void> {
  // list、get 只给未结清的：用户已经处理过的这里看不到
  const isMine = (entry: PendingDecision | undefined) => entry !== undefined && entry.kind === 'premise-changed'
    && entry.via === RELATED_RECHECK_VIA && entry.memoryIds.some(id => entry.fingerprint === signalFingerprint(id, write.pageId, write.op))
  for (const entry of await decisions.list()) {
    if (!isMine(entry)) continue
    await decisions.withClaim(entry.id, async () => {
      if (isMine(await decisions.get(entry.id))) await decisions.remove(entry.id)
    })
  }
}

/**
 * 实验开关关着时体检调它：删掉账本里沿关联发的、还没结清的条目（种类 premise-changed、via 为 related）。
 * 逐条认领、重读，仍是未结清的这种条目才删；正被认领的这次不动。已结清的、按前提判的、via 是别的取值的都不碰。
 */
export async function dropRelatedRechecks(decisions: PendingDecisionsStore): Promise<void> {
  for (const entry of await decisions.list()) {
    if (entry.kind !== 'premise-changed' || entry.via !== RELATED_RECHECK_VIA) continue
    await decisions.withClaim(entry.id, async () => {
      const current = await decisions.get(entry.id)
      if (current?.kind === 'premise-changed' && current.via === RELATED_RECHECK_VIA) await decisions.remove(entry.id)
    })
  }
}
