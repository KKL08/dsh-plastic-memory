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
}

/** CONFLICT_EVAL_PAD (`on` or a byte target) and CONFLICT_EVAL_ROUTING (`off` turns routing off). */
export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): EvalOptions {
  const padBytes = padBytesFrom(env.CONFLICT_EVAL_PAD)
  return { ...(padBytes !== undefined ? { padBytes } : {}), isRouting: env.CONFLICT_EVAL_ROUTING !== 'off' }
}

/** One expected or reported vertical target: the memory copy plus the rule's layer, file and ruleId. */
const targetKey = (copy: string, t: { layer: string; file: string; ruleId: string }) => JSON.stringify([copy, t.layer, t.file, t.ruleId])

const carriedIds = (rules: BatchRules) => rules.kind === 'found' ? rules.prompt.targets.map(t => `${t.source.layer}/${t.source.file}#${t.rule.ruleId}`) : []

/**
 * Runs every case through the same batching, rule selection and packing as a checkup, one model call per batch.
 * Scores contradictions per target as well as per category: in a vertical contradiction case every pair of the case's
 * memory and one of its own rules is an expected target; a contradiction reported on any other rule (padding included)
 * or in any other case counts as an extra target. Also records the rules each case carried, token use, and how many
 * members and batches matched no rule at all.
 */
export async function evaluate(llm: SemanticLlm, opts: EvalOptions = {}) {
  const results: Awaited<ReturnType<typeof evaluateCase>>[] = []
  for (const fixture of CASES) results.push(await evaluateCase(fixture, llm, opts))
  const vertical = results.filter(r => r.expected === 'contradiction' && CASES.find(c => c.id === r.id)!.baseline !== null)
  const verticalMisses = vertical.filter(r => r.failed || !r.predicted.includes('contradiction')).length
  const withFiles = results.filter(r => r.routing.hasFiles)
  const sum = (pick: (r: typeof results[number]) => number, rows = results) => rows.reduce((n, r) => n + pick(r), 0)
  const ratio = (part: (r: typeof results[number]) => number, whole: (r: typeof results[number]) => number) =>
    withFiles.length === 0 ? null : sum(part, withFiles) / sum(whole, withFiles)
  return { model: llm.model, thresholds: THRESHOLDS, options: { padBytes: opts.padBytes ?? null, isRouting: opts.isRouting !== false },
    summary: score(results),
    targets: { expected: sum(r => r.targets.hit + r.targets.missed), hits: sum(r => r.targets.hit), misses: sum(r => r.targets.missed), extras: sum(r => r.targets.extra) },
    verticalContradictions: { total: vertical.length, misses: verticalMisses, missRate: verticalMisses / vertical.length },
    routing: {
      tokens: { usage: sum(r => r.tokens.usage), estimated: sum(r => r.tokens.estimated) },
      zeroHitMemberRatio: ratio(r => r.routing.zeroHitMembers, r => r.routing.members),
      zeroHitBatchRatio: ratio(r => r.routing.zeroHitBatches, r => r.routing.batches),
      trimmedBatchRatio: ratio(r => r.routing.trimmedBatches, r => r.routing.batches),
    },
    results }
}

/** One case: batches as a checkup would, rules picked per batch, one model call per batch. */
async function evaluateCase(fixture: (typeof CASES)[number], llm: SemanticLlm, opts: EvalOptions) {
  const item = caseSchema.parse(fixture)
  const own = item.files
  const expected = new Set(item.expected === 'contradiction' && own.kind === 'found'
    ? item.records.flatMap(r => own.files.flatMap(f => f.rules.map(rule => targetKey(memberCopyKey(r), { layer: f.layer, file: f.file, ruleId: rule.ruleId }))))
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
  const signal = AbortSignal.timeout(180_000)
  for (const [i, batch] of batches.entries()) {
    const baseline = rulePrompt(prepared.batches[i]!)
    const prompt = buildSemanticPrompt(batch, baseline, item.project)
    estimated += estimateTokens(prompt.system) + estimateTokens(prompt.user)
    try {
      const found = await scanBatch(batch, baseline, recording, signal, undefined, item.project)
      if (!Array.isArray(found)) { failure = found; break }
      findings.push(...found)
    } catch {
      // scanBatch rethrows only cancellation (here: the per-case timeout)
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
  return { id: item.id, surface: item.surface, criterion: item.criterion, conclusion: item.conclusion,
    ...observation,
    routing: { fallback: prepared.fallback ?? null, carriedRules: [...new Set(carried.flat())], hasFiles: files.kind === 'found',
      members: item.records.length, zeroHitMembers: item.records.filter(isZeroHit).length,
      batches: batches.length, zeroHitBatches: batches.filter(batch => batch.some(isZeroHit)).length,
      trimmedBatches: files.kind === 'found' ? carried.filter(ids => ids.length < compat.length).length : 0 },
    targets: { hit: [...expected].filter(t => reported.has(t)).length, missed: [...expected].filter(t => !reported.has(t)).length, extra: extraTargets.length, extraTargets },
    tokens: { usage, estimated },
    result, responses }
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
  console.table(report.summary.classes)
  console.log(JSON.stringify({ total: report.summary.total, exact: report.summary.exact, failures: report.summary.failures,
    cleanFalsePositives: report.summary.cleanFalsePositives, verticalContradictions: report.verticalContradictions,
    targets: report.targets, options: report.options, routing: report.routing }))
  console.log(`Report: ${path.pathname}`)
  return report.summary.failures > 0 ? 1 : 0
}
