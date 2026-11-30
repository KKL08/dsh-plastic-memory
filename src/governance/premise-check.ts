import { isAbsolute } from 'node:path'
import type { MemoryRecord } from '../record-schema.ts'
import { SEVERITY_BY_TYPE, type Finding, type PendingDecision } from './schema.ts'
import { premiseDigest } from '../links.ts'
import { maskSecretSurface } from '../secrets.ts'
import { injectionText } from '../index-line.ts'
import { GLOBAL_SCOPE_KEY, scopeOfLedger, type Scope } from '../scope.ts'
import { sha1 } from './changeset.ts'

/**
 * 依据已变：决定记下的前提（premises 里每项的 id 和当时的内容摘要）和被依据的记忆现在的内容摘要（premiseDigest）对不上。
 * 代码直接比，不问模型；只报，不改决定那条记忆。
 */

/**
 * 按 owner 能够着的作用域（项目记忆看本项目和全局，全局记忆只看全局）找前提那条在用的记忆；找不到、不在用、够不着的为 undefined。
 * 由调用方按这次体检读到的记忆给出。
 */
export type PremiseLookup = (owner: MemoryRecord, premiseId: string) => MemoryRecord | undefined

/**
 * 这批记忆里依据已变的前提，每个（决定，前提）一条发现：type premise-changed、layer rule、severity 按 SEVERITY_BY_TYPE，
 * memoryIds 是 [决定的 id, 前提的 id]，summary、suggestedAction 提到记忆时写 name。只看在用的记忆；
 * 前提找不到（lookup 为 undefined）的跳过，不算依据已变。同一条记忆的 premises 里同一个 id 写了几次只报一次。
 */
export function findPremiseChanges(records: readonly MemoryRecord[], lookup: PremiseLookup): Finding[] {
  const findings: Finding[] = []
  for (const record of records) {
    if (record.status !== 'active') continue
    const seen = new Set<string>()
    for (const premise of record.premises ?? []) {
      if (seen.has(premise.id)) continue
      seen.add(premise.id)
      const found = lookup(record, premise.id)
      if (found === undefined || premiseDigest(found) === premise.digest) continue
      const decisionName = injectionText(maskSecretSurface(record, { severity: 'suspected' }).name)
      const premiseName = injectionText(maskSecretSurface(found, { severity: 'suspected' }).name)
      findings.push({
        type: 'premise-changed', layer: 'rule', severity: SEVERITY_BY_TYPE['premise-changed'],
        memoryIds: [record.id, premise.id],
        summary: `「${decisionName}」依据的「${premiseName}」改过了`,
        suggestedAction: `复查「${decisionName}」在「${premiseName}」改动后是否还成立`,
      })
    }
  }
  return findings
}

/** 依据已变的前提要在决定那条够得着的范围里：项目记忆够得着本项目和全局，全局记忆只够得着全局。 */
export function isReachableFrom(owner: MemoryRecord): (r: MemoryRecord) => boolean {
  const ws = owner.scope === 'workspace' ? owner.workspacePath : undefined
  return r => r.scope === 'global' || (ws !== undefined && r.workspacePath === ws)
}

/**
 * 一份副本此刻在不在的证据（按作用域加 id 现读，见 tools/workspace-gate.ts）。found 是读到了这一份（任何状态）；absent 是含归档都没有这个 id。
 * 删除用的证据（readCopyEvidenceForDeletion）只来自一次读全的读取，读不全、读取出错一律 unknown，找到了副本也一样；
 * 挂账用的宽证据（locateCopyEvidence）定位到就是 found，从不给 absent。
 */
export type CopyEvidence = { kind: 'found'; record: MemoryRecord } | { kind: 'absent' } | { kind: 'unknown' }

/**
 * 判为已修好的依据，对应四种情形：决定里已没有这条前提（removed）；前提在用、够得着、摘要对上了（matched）；
 * 前提在原作用域确实不在了（gone）；前提在、但不在用了（inactive）。
 */
export type PremiseFixedReason = 'removed' | 'matched' | 'gone' | 'inactive'

/**
 * 依据已变的判定：holds 是依据确实还对不上；fixed 是有正面证据说明已经修好（或者不再成立），带上按哪一种情形判的；
 * 拿不准的一律 unknown。只有 fixed 能据以删账，holds 才能据以挂账，unknown 两样都不做。
 */
export type PremiseVerdict = { state: 'holds' } | { state: 'unknown' } | { state: 'fixed'; reason: PremiseFixedReason }

/** 账本标签还原成作用域：全局，或项目的绝对路径。成员读不到时记下的「(未知)」「(未知项目)」还原不了，为 undefined。 */
function scopeOfLabel(label: string): Scope | undefined {
  return label === GLOBAL_SCOPE_KEY || isAbsolute(label) ? scopeOfLedger(label) : undefined
}

/**
 * 依据已变条目的两份成员副本：决定 =（workspaces[0]，memoryIds[0]），前提 =（workspaces[1]，memoryIds[1]）。
 * 条目缺 workspaces、成员不是两项、或标签还原不了时为 undefined：判定按 unknown 算。
 */
export function premiseCopies(entry: Pick<PendingDecision, 'memoryIds' | 'workspaces'>): { decision: { scope: Scope; id: string }; premise: { scope: Scope; id: string } } | undefined {
  const { memoryIds: ids, workspaces } = entry
  if (ids.length !== 2 || workspaces?.length !== 2) return undefined
  const decision = scopeOfLabel(workspaces[0]!)
  const premise = scopeOfLabel(workspaces[1]!)
  return decision === undefined || premise === undefined ? undefined : { decision: { scope: decision, id: ids[0]! }, premise: { scope: premise, id: ids[1]! } }
}

/**
 * 一对（决定，前提）此刻的判定。两个证据都按条目记下的那份副本现读；premiseId 是前提的 id（前提读不到时从这里认摘要项）。
 * 摘要项是决定 premises 里第一条 id 等于前提 id 的那一项（和 findPremiseChanges 的去重同口径）。
 * 先判拿不准：决定读不到或不在用、前提读不全、前提在用但够不着，都是 unknown，哪怕决定里已经没有这条前提。
 * - fixed：决定里已没有这条前提；或前提在原作用域确实不在了；或前提在、但不在用了；或摘要对上了。
 * - 其余 holds：决定、前提都在用，前提够得着决定，决定里有摘要项，摘要和前提此刻的对不上。
 */
export function premiseState(decision: CopyEvidence, premise: CopyEvidence, premiseId: string): PremiseVerdict {
  if (decision.kind !== 'found' || decision.record.status !== 'active' || premise.kind === 'unknown') return { state: 'unknown' }
  const active = premise.kind === 'found' && premise.record.status === 'active' ? premise.record : undefined
  if (active !== undefined && !isReachableFrom(decision.record)(active)) return { state: 'unknown' }
  const item = decision.record.premises?.find(p => p.id === premiseId)
  if (item === undefined) return { state: 'fixed', reason: 'removed' }
  if (premise.kind === 'absent') return { state: 'fixed', reason: 'gone' }
  if (active === undefined) return { state: 'fixed', reason: 'inactive' }
  return item.digest === premiseDigest(active) ? { state: 'fixed', reason: 'matched' } : { state: 'holds' }
}

/**
 * 依据已变挂账用的指纹：决定的 id、前提的 id、前提此刻的内容摘要。用户忽略之后，前提没再变就不再报；前提又改了（摘要变了）就重新报。
 * 决定那条自己改了不影响它。
 */
export function premiseChangeFingerprint(decisionId: string, premiseId: string, currentDigest: string): string {
  return sha1([decisionId, premiseId, currentDigest])
}
