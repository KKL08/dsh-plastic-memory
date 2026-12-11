import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { CASES, caseSchema, instructionFilesOf } from '../tests/fixtures/conflict-eval.ts'
import { buildSemanticPrompt, planSemanticBatches, scanBatch, type SemanticFailure, type SemanticLlm } from '../src/governance/semantic-scan.ts'
import { memberCopyKey } from '../src/governance/checkup-plan.ts'
import { copyKey, scanLineFingerprint } from '../src/governance/changeset.ts'
import { numberedRules } from '../src/governance/instructions.ts'
import { compatRules, prepareRoundRules, rulePrompt, selectRules, type BatchRules } from '../src/governance/rule-routing.ts'
import type { Finding } from '../src/governance/schema.ts'
import { estimateTokens } from '../src/snapshot.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import type { Scope } from '../src/scope.ts'
import { classify, score, type Observation } from './conflict-eval/scoring.ts'
import { padBaseline, padBytesFrom } from './conflict-eval/padding.ts'
import { THRESHOLDS } from './conflict-eval/thresholds.ts'

export interface EvalOptions {
  /** Pad each case's instruction files with unrelated rules until all sendable rules exceed this many bytes; undefined keeps the cases as written. */
  padBytes?: number
  /** Whether batches carry only the rules picked for them (when the rules are large enough); false always carries every rule. */
  isRouting?: boolean
  /** How many rounds each case runs, one after another; undefined runs each case once. */
  rounds?: number
  /** Ids of the cases to run, in fixture order; undefined runs every case. */
  caseIds?: string[]
}

/**
 * CONFLICT_EVAL_PAD (`on` or a byte target), CONFLICT_EVAL_ROUTING (`off` turns routing off),
 * CONFLICT_EVAL_ROUNDS (a positive integer) and CONFLICT_EVAL_CASES (comma-separated case ids).
 * Throws on a malformed value or an unknown case id, so a run never starts on a typo.
 */
export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): EvalOptions {
  const padBytes = padBytesFrom(env.CONFLICT_EVAL_PAD)
  const rounds = roundsFrom(env.CONFLICT_EVAL_ROUNDS)
  const caseIds = caseIdsFrom(env.CONFLICT_EVAL_CASES)
  return { ...(padBytes !== undefined ? { padBytes } : {}), isRouting: env.CONFLICT_EVAL_ROUTING !== 'off',
    ...(rounds !== undefined ? { rounds } : {}), ...(caseIds !== undefined ? { caseIds } : {}) }
}

function roundsFrom(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined
  if (!/^[1-9]\d*$/.test(value)) throw new Error('CONFLICT_EVAL_ROUNDS must be a positive integer')
  return Number(value)
}

function caseIdsFrom(value: string | undefined): string[] | undefined {
  if (value === undefined || value === '') return undefined
  const ids = value.split(',')
  const unknown = ids.filter(id => !CASES.some(c => c.id === id))
  if (unknown.length > 0) throw new Error(`CONFLICT_EVAL_CASES has unknown case ids: ${unknown.join(', ')}`)
  return ids
}

/** One expected or reported vertical target: the memory copy plus the rule's layer, file and ruleId. */
const targetKey = (copy: string, t: { layer: string; file: string; ruleId: string }) => JSON.stringify([copy, t.layer, t.file, t.ruleId])

const carriedIds = (rules: BatchRules) => rules.kind === 'found' ? rules.prompt.targets.map(t => `${t.source.layer}/${t.source.file}#${t.rule.ruleId}`) : []

/**
 * Runs the chosen cases (every case by default) through the same batching, rule selection and packing as a checkup,
 * one model call per batch. Each case runs `rounds` times in a row, never concurrently: each round is one row in
 * `results`. The counts come from `tally`.
 */
export async function evaluate(llm: SemanticLlm, opts: EvalOptions = {}) {
  const rounds = opts.rounds ?? 1
  const selected = opts.caseIds === undefined ? CASES : CASES.filter(c => opts.caseIds!.includes(c.id))
  const results: RoundRow[] = []
  for (const fixture of selected) {
    for (let round = 1; round <= rounds; round++) results.push(await evaluateRound(fixture, llm, opts, round))
  }
  return { model: llm.model, thresholds: THRESHOLDS,
    options: { padBytes: opts.padBytes ?? null, isRouting: opts.isRouting !== false, rounds, caseIds: opts.caseIds ?? null },
    ...tally(results),
    results }
}

type RoundRow = Awaited<ReturnType<typeof evaluateRound>>

/**
 * The report's counts over evaluated rounds, which may come from a saved report. Every round is one observation in
 * `summary`, so the scoring rules stay the same at any round count; `cases` adds per-case round counts (see CaseRounds).
 * Scores contradictions per target as well as per category: in a vertical contradiction case every pair of one of the
 * case's target memories and one of its own rules is an expected target; a contradiction reported on any other rule
 * (padding included) or in any other case counts as an extra target. Also sums token use and how many members and
 * batches matched no rule at all.
 * Rounds of cases marked `isOutsideSemanticLayer` count toward none of these scores; `outsideSemanticLayer` lists what
 * they reported. Token use and routing ratios still include them.
 */
export function tally(results: readonly RoundRow[]) {
  const isOutside = (r: RoundRow) => CASES.find(c => c.id === r.id)!.isOutsideSemanticLayer === true
  const scored = results.filter(r => !isOutside(r))
  const ids = (rows: readonly RoundRow[]) => [...new Set(rows.map(r => r.id))]
  const cases = ids(scored).map(id => caseRounds(id, scored.filter(r => r.id === id).map(r => r.outcome)))
  const outsideSemanticLayer = ids(results.filter(isOutside)).map(id => outsideRounds(results.filter(r => r.id === id)))
  const vertical = scored.filter(r => r.expected === 'contradiction' && CASES.find(c => c.id === r.id)!.baseline !== null)
  const verticalMisses = vertical.filter(r => r.failed || !r.predicted.includes('contradiction')).length
  const withFiles = results.filter(r => r.routing.hasFiles)
  const sum = (pick: (r: RoundRow) => number, rows: readonly RoundRow[] = scored) => rows.reduce((n, r) => n + pick(r), 0)
  const ratio = (part: (r: RoundRow) => number, whole: (r: RoundRow) => number) =>
    withFiles.length === 0 ? null : sum(part, withFiles) / sum(whole, withFiles)
  return {
    summary: score(scored),
    targets: { expected: sum(r => r.targets.hit + r.targets.missed), hits: sum(r => r.targets.hit), misses: sum(r => r.targets.missed), extras: sum(r => r.targets.extra) },
    verticalContradictions: { total: vertical.length, misses: verticalMisses, missRate: verticalMisses / vertical.length },
    routing: {
      tokens: { usage: sum(r => r.tokens.usage, results), estimated: sum(r => r.tokens.estimated, results) },
      zeroHitMemberRatio: ratio(r => r.routing.zeroHitMembers, r => r.routing.members),
      zeroHitBatchRatio: ratio(r => r.routing.zeroHitBatches, r => r.routing.batches),
      trimmedBatchRatio: ratio(r => r.routing.trimmedBatches, r => r.routing.batches),
    },
    cases,
    outsideSemanticLayer,
  }
}

/** What one unscored case reported: finding counts by type, per round and over all rounds. */
interface OutsideRounds {
  id: string
  expected: RoundRow['expected']
  failures: number
  findings: Record<string, number>
  rounds: { round: number; failed: boolean; findings: Record<string, number> }[]
}

function outsideRounds(rows: readonly RoundRow[]): OutsideRounds {
  const countTypes = (findings: readonly { type: string }[]) => {
    const counts: Record<string, number> = {}
    for (const f of findings) counts[f.type] = (counts[f.type] ?? 0) + 1
    return counts
  }
  return { id: rows[0]!.id, expected: rows[0]!.expected, failures: rows.filter(r => r.failed).length,
    findings: countTypes(rows.flatMap(r => r.result.findings)),
    rounds: rows.map(r => ({ round: r.round, failed: r.failed, findings: countTypes(r.result.findings) })) }
}

/** Why a missed round missed, judged from the raw responses about the case's target memories. */
type MissReason = 'unreported' | 'asException' | 'ruleUnmatched'

/** How one round went. A failed round is neither a hit nor a miss; a round can miss and still be a false positive. */
interface RoundOutcome { isFailed: boolean; isHit: boolean; isFalsePositive: boolean; missReason: MissReason | null }

/**
 * Round counts for one case. A hit round reports every expected target (vertical contradiction cases) or the expected
 * category (other cases); a false-positive round reports any other kind of finding or any extra target. Misses leave
 * out failed rounds and split by reason, which only means something for vertical contradiction cases: `unreported` (no
 * recognisable exception or dropped contradiction on a target memory, malformed entries included), `asException` (a target memory
 * was reported as an exception instead), `ruleUnmatched` (a target memory was reported as a vertical contradiction on
 * a rule id the batch did not carry, which the parser drops). A round with both an exception and a dropped contradiction
 * on a target memory counts as `asException`: that count decides whether the prompt needs a rule on which side is wider.
 * Carried rule ids are pooled over the round's batches; every case today fits in one batch.
 */
export interface CaseRounds {
  id: string
  rounds: number
  hits: number
  falsePositives: number
  failures: number
  misses: { total: number } & Record<MissReason, number>
}

function caseRounds(id: string, outcomes: readonly RoundOutcome[]): CaseRounds {
  const count = (pick: (o: RoundOutcome) => boolean) => outcomes.filter(pick).length
  return { id, rounds: outcomes.length, hits: count(o => o.isHit), falsePositives: count(o => o.isFalsePositive), failures: count(o => o.isFailed),
    misses: { total: count(o => o.missReason !== null), unreported: count(o => o.missReason === 'unreported'),
      asException: count(o => o.missReason === 'asException'), ruleUnmatched: count(o => o.missReason === 'ruleUnmatched') } }
}

/**
 * The findings array of a raw model response, before any filtering; an unparseable response has none.
 * Strips and slices the response the same way as `parseSemanticFindings`; keep the two in step.
 */
function rawFindings(raw: string): { type?: unknown; memoryIds?: unknown; rule?: unknown }[] {
  const stripped = raw.replace(/```(?:json)?/g, '').trim()
  try {
    const findings = (JSON.parse(stripped.slice(stripped.indexOf('{'), stripped.lastIndexOf('}') + 1)) as { findings?: unknown }).findings
    return Array.isArray(findings) ? findings.filter(f => f !== null && typeof f === 'object') : []
  } catch {
    return []
  }
}

/** One round of one case: batches as a checkup would, rules picked per batch, one model call per batch, its own timeout. */
async function evaluateRound(fixture: (typeof CASES)[number], llm: SemanticLlm, opts: EvalOptions, round: number) {
  const item = caseSchema.parse(fixture)
  const own = item.files
  const targetRecords = item.records.filter(r => item.targetMemoryIds?.includes(r.id) ?? true)
  const expected = new Set(item.expected === 'contradiction' && own.kind === 'found'
    ? targetRecords.flatMap(r => own.files.flatMap(f => f.rules.map(rule => targetKey(memberCopyKey(r), { layer: f.layer, file: f.file, ruleId: rule.ruleId }))))
    : [])
  const files = opts.padBytes !== undefined && fixture.baseline !== null ? instructionFilesOf(padBaseline(fixture.baseline, opts.padBytes)) : item.files
  const scope: Scope = item.project !== undefined ? { kind: 'workspace', workspacePath: item.project } : { kind: 'global' }
  const batches = planSemanticBatches(item.records)
  const prepared = prepareRoundRules({
    files, scope, batches, isRouteAllowed: opts.isRouting !== false, entries: [], history: [],
    current: new Map(item.records.map(r => [memberCopyKey(r), scanLineFingerprint(r)])),
  })
  const compat = carriedIds(compatRules(files))
  const responses: string[] = []
  let usage = 0
  const recording: SemanticLlm = { model: llm.model, async complete(input, signal, onUsage) {
    const raw = await llm.complete(input, signal, (tokens) => { usage += tokens; onUsage?.(tokens) })
    responses.push(raw)
    return raw
  } }
  const findings: Finding[] = []
  let failure: SemanticFailure | undefined
  let estimated = 0
  const sentRules = new Set<string>()
  const signal = AbortSignal.timeout(180_000)
  for (const [i, batch] of batches.entries()) {
    const baseline = rulePrompt(prepared.batches[i]!)
    for (const target of baseline?.targets ?? []) sentRules.add(target.id)
    const prompt = buildSemanticPrompt(batch, baseline, item.project)
    estimated += estimateTokens(prompt.system) + estimateTokens(prompt.user)
    try {
      const found = await scanBatch(batch, baseline, recording, signal, undefined, item.project)
      if (!Array.isArray(found)) { failure = found; break }
      findings.push(...found)
    } catch {
      // scanBatch rethrows only cancellation (here: this round's timeout)
      failure = { kind: 'model-error', message: 'Request aborted or timed out' }
      break
    }
  }
  const result = failure !== undefined
    ? { failed: true as const, findings: [], batches: batches.length, failure }
    : { failed: false as const, findings, batches: batches.length }
  const numbered = files.kind === 'found' ? numberedRules(files.files) : []
  const isZeroHit = (r: MemoryRecord) => files.kind === 'found' && selectRules(r, numbered, scope).size === 0
  const carried = prepared.batches.map(carriedIds)
  const reported = new Set(result.findings.flatMap(f => f.type === 'conflict' && f.baselineTarget !== undefined
    ? [targetKey(copyKey({ scopeKey: f.memoryScope!, memoryId: f.memoryIds[0]! }), f.baselineTarget)] : []))
  const extraTargets = [...reported].filter(t => !expected.has(t))
  const observation: Observation = { expected: item.expected, predicted: classify(result.findings), failed: result.failed }
  const isHit = !result.failed && item.expected !== 'none'
    && (expected.size > 0 ? [...expected].every(t => reported.has(t)) : observation.predicted.includes(item.expected))
  const targetIds = new Set(targetRecords.map(r => r.id))
  // Vertical or not is counted over the case's own ids, as the parser does after dropping unknown ids.
  const recordIds = new Set(item.records.map(r => r.id))
  const aboutTarget = responses.flatMap(rawFindings).filter(f => Array.isArray(f.memoryIds) && f.memoryIds.some(id => targetIds.has(id)))
  const outcome: RoundOutcome = { isFailed: result.failed, isHit,
    isFalsePositive: !result.failed && (observation.predicted.some(p => p !== item.expected) || extraTargets.length > 0),
    missReason: result.failed || item.expected === 'none' || isHit ? null
      : aboutTarget.some(f => f.type === 'exception') ? 'asException'
      : aboutTarget.some(f => f.type === 'conflict' && new Set((f.memoryIds as unknown[]).filter(id => recordIds.has(id as string))).size === 1 && !sentRules.has(String(f.rule))) ? 'ruleUnmatched'
      : 'unreported' }
  return { id: item.id, round, surface: item.surface, criterion: item.criterion, conclusion: item.conclusion,
    ...observation,
    routing: { fallback: prepared.fallback ?? null, carriedRules: [...new Set(carried.flat())], hasFiles: files.kind === 'found',
      members: item.records.length, zeroHitMembers: item.records.filter(isZeroHit).length,
      batches: batches.length, zeroHitBatches: batches.filter(batch => batch.some(isZeroHit)).length,
      trimmedBatches: files.kind === 'found' ? carried.filter(ids => ids.length < compat.length).length : 0 },
    targets: { hit: [...expected].filter(t => reported.has(t)).length, missed: [...expected].filter(t => !reported.has(t)).length, extra: extraTargets.length, extraTargets },
    tokens: { usage, estimated },
    outcome, result, responses }
}

export async function saveEvaluation(llm: SemanticLlm) {
  const report = await evaluate(llm, optionsFromEnv())
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  const metadata = { createdAt: new Date().toISOString(), datasetHash: hash(JSON.stringify(CASES)),
    promptHash: hash(buildSemanticPrompt([], null).system),
    scanHash: hash(await readFile(new URL('../src/governance/semantic-scan.ts', import.meta.url), 'utf8')) }
  const directory = new URL('../output/conflict-eval/', import.meta.url)
  await mkdir(directory, { recursive: true })
  const filename = process.env.CONFLICT_EVAL_REPORT ?? `${metadata.createdAt.replaceAll(':', '-')}.json`
  if (!/^[a-zA-Z0-9.-]+\.json$/.test(filename)) throw new Error('Invalid report filename')
  const path = new URL(filename, directory)
  await writeFile(path, JSON.stringify({ ...metadata, ...report }, null, 2) + '\n', { mode: 0o600 })
  console.table(Object.fromEntries(Object.entries(report.summary.classes).map(([category, c]) => [category, { ...c, passed: c.passed ?? 'not judged' }])))
  console.log(JSON.stringify({ total: report.summary.total, exact: report.summary.exact, failures: report.summary.failures,
    cleanFalsePositives: report.summary.cleanFalsePositives, verticalContradictions: report.verticalContradictions,
    targets: report.targets, options: report.options, routing: report.routing,
    outsideSemanticLayer: report.outsideSemanticLayer.map(c => ({ id: c.id, failures: c.failures, findings: c.findings })) }))
  console.log(`Report: ${path.pathname}`)
  return report.results.some(r => r.failed) ? 1 : 0
}
