import assert from 'node:assert/strict'
import type { CandidateInput, CheckupCandidate } from '../src/governance/checkup-candidates.ts'
import { packCheckupRound } from '../src/governance/checkup-batches.ts'
import { evidenceOf, rulesToCarry } from '../src/governance/checkup-evidence.ts'
import { batchMembers, memberCopyKey, modelContext, type FindingsRow } from '../src/governance/checkup-plan.ts'
import { buildSemanticPrompt, SEMANTIC_PROMPT_VERSION } from '../src/governance/semantic-scan.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { estimateTokens } from '../src/snapshot.ts'
import { candidateRounds } from './bench-checkup-candidates.ts'
import type { generateCheckupFixture } from './bench-checkup-fixtures.ts'

/** 基线和组批用同一组变动，每种只改原库的一条，按全库唯一的记忆 id 跟踪。 */
export function checkupChanges<T>(records: MemoryRecord[], resend: (changed: MemoryRecord[], id: string) => T) {
  const rename = (id: string) => resend(records.map(record => record.id === id
    ? { ...record, summary: '新' + record.summary.slice(1) } : record), id)
  const inbound = new Map<string, number>()
  for (const record of records) {
    for (const id of record.related ?? []) inbound.set(id, (inbound.get(id) ?? 0) + 1)
  }
  const hot = [...inbound].sort((left, right) => right[1] - left[1])[0]
  const [first, ...rest] = records
  const createdAt = records.at(-1)!.createdAt + 60_000
  const added = { ...first, id: 'memo-added', createdAt, updatedAt: createdAt, lastConfirmedAt: createdAt }
  return {
    等长改: rename(first.id),
    加长: resend([{ ...first, content: first.content + '按原图比例缩放预览图。'.repeat(40) }, ...rest], first.id),
    删除: resend(rest, first.id),
    新增: resend([...records, added], added.id),
    ...(hot && { 改热门: rename(hot[0]) }),
  }
}

type Round = Pick<CandidateInput, 'scope' | 'records'>
const model = modelContext(SEMANTIC_PROMPT_VERSION, {})
const now = 1

function evidenceFor({ scope, records }: Round, rows: FindingsRow[]) {
  const current = new Map(batchMembers(records))
  const carry = rulesToCarry({ records, current, scope, files: { kind: 'none' }, isRouteAllowed: true, entries: [], history: [] })
  return evidenceOf({ current, carry, rows, model, rules: new Map(), recheckBefore: 0 })
}

function tokens({ scope }: Round, records: MemoryRecord[]) {
  const prompt = buildSemanticPrompt(records, null, scope.kind === 'global' ? undefined : scope.workspacePath)
  return estimateTokens(prompt.system) + estimateTokens(prompt.user)
}

/** 按整轮完整计划模拟成功写行。冷库统计到必查结束，改动各自对照原库所有候选都比过的证据。 */
export function batchRows(fixture: ReturnType<typeof generateCheckupFixture>) {
  const { records, topics } = fixture
  const original = new Map<string, { rows: FindingsRow[]; pairs: Set<string> }>()
  const key = (p: CheckupCandidate) => JSON.stringify([p.left, p.right])
  const cold = { batches: 0, tokens: 0, pending: 0 }
  for (const r of candidateRounds(fixture)) {
    const batches = packCheckupRound({ ...r, evidence: evidenceFor(r, []), now })
    const rows = batches.map(({ records }, i) => ({
      key: String(i), members: batchMembers(records), checkedAt: now,
      result: { model, findings: [], rules: [], missed: [], scanStartedAt: now },
    }))
    const required = batches.filter(b => b.kind === 'required')
    cold.batches += required.length
    for (const b of required) cold.tokens += tokens(r, b.records)
    const checked = evidenceFor(r, rows.slice(0, required.length))
    const remaining = r.candidates.filter(p => !checked.pairChecked(p.left, p.right))
    assert(r.records.every(m => checked.selfChecked(memberCopyKey(m))), '必查批漏了自身检查')
    assert(remaining.every(p => !p.isRequired), '必查批漏了必带组合')
    const complete = evidenceFor(r, rows)
    assert(remaining.every(p => complete.pairChecked(p.left, p.right)), '待比批漏了组合')
    cold.pending += remaining.length
    original.set(r.round, { rows, pairs: new Set(r.candidates.map(key)) })
  }
  const output = [
    '', `组批（${records.length} 条，按完整提示词估算，含各项目轮可见的全局记忆）`,
    `冷启动自身检查及必带组合共 ${cold.batches} 批，输入 ${cold.tokens} token，剩余待比 ${cold.pending} 对。`,
  ]
  if (records.length === 300) return output
  const changes = checkupChanges(records, (changed, id) => {
    const cost = { required: 0, pending: 0, own: 0, added: 0, unseen: 0 }
    const target = changed.find(r => r.id === id)
    const copy = target && memberCopyKey(target)
    for (const r of candidateRounds({ records: changed, topics })) {
      const { rows, pairs } = original.get(r.round)!
      const evidence = evidenceFor(r, rows)
      for (const p of r.candidates) {
        if (p.left === copy || p.right === copy) cost.own++
        else if (!pairs.has(key(p))) {
          cost.added++
          if (!evidence.pairChecked(p.left, p.right)) cost.unseen++
        }
      }
      for (const b of packCheckupRound({ ...r, evidence, now })) {
        if (b.kind === 'required') cost.required += tokens(r, b.records)
        if (b.kind === 'pending' && b.records.some(m => m.id === id)) cost.pending += tokens(r, b.records)
      }
    }
    return cost
  })
  return [
    ...output, '', '| 变动 | 自己的候选对 | 必查输入 | 自己的待比输入 | 合计 | 其他新增对 | 其中没比过 |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...Object.entries(changes).map(([name, c]) =>
      `| ${name} | ${c.own} | ${c.required} | ${c.pending} | ${c.required + c.pending} | ${c.added} | ${c.unseen} |`),
  ]
}
