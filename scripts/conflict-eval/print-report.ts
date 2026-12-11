/**
 * Prints a saved conflict evaluation report: `node scripts/conflict-eval/print-report.ts <dir> <file>`.
 * run.sh calls it after the host exits, so the evaluation tables are shown and raw host diagnostics never are.
 * Failed rounds are grouped by the host error code and the masked message (see `modelError`), one line per reason with
 * its count, so a run whose calls all failed says why in the CI log as well.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logLine } from '../../src/secrets.ts'
import type { SemanticFailure } from '../../src/governance/semantic-scan.ts'

interface ReportRound { result: { failed: boolean; failure?: SemanticFailure } }

const [dir, file] = process.argv.slice(2) as [string, string]
const report = JSON.parse(readFileSync(join(dir, file), 'utf8'))

/**
 * One reason per failed round: the host error code and the message (a model error always carries at least one),
 * or the failure kind for an unparseable response.
 * The message is already masked by `modelError`; logLine folds it onto one line.
 */
const reasonOf = (failure: SemanticFailure) => failure.kind === 'unparseable'
  ? failure.kind
  : [failure.hostCode, failure.message].filter(part => part !== undefined).join(' ')
const reasons = (report.results as ReportRound[]).flatMap(r => r.result.failed ? [logLine(reasonOf(r.result.failure!))] : [])
const counts = new Map<string, number>()
for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1)

if (process.env.GITHUB_ACTIONS === 'true') {
  // In CI, print only case and failure counts (and the failure reasons below); the full report stays in output/.
  console.log(JSON.stringify({ total: report.summary.total, failures: report.summary.failures }))
} else {
  console.table(report.summary.classes)
  console.log(JSON.stringify({ ...report.summary, verticalContradictions: report.verticalContradictions }))
  console.log(join(dir, file))
}
if (reasons.length > 0) {
  // Counted over every round, unscored cases included, as the exit code is; summary.failures counts scored rounds only.
  console.log(`Failed rounds: ${reasons.length}/${report.results.length}`)
  for (const [reason, n] of counts) console.log(`${reason} ×${n}`)
}
