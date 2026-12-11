#!/usr/bin/env bash
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
test -n "${DEEPSEEK_API_KEY:-}" || { echo 'DEEPSEEK_API_KEY is required' >&2; exit 1; }
# Reject bad CONFLICT_EVAL_* values with their reason before installing the host; the host run hides errors.
node --experimental-strip-types --no-warnings -e 'try { (await import(process.argv[1])).optionsFromEnv() } catch (e) { console.error(e.message); process.exit(1) }' "$REPO/scripts/eval-conflict.ts"
HOST_TAG=conflict-eval
. "$REPO/scripts/host-common.sh"
# After the key check above: the fake home and the exit-time check that it
# stayed empty come from host_init and host_cleanup.
host_init conflict-eval
trap host_cleanup EXIT
host_stage_and_pack
host_ensure
host_install_plugin host
REPORT="$(node -e 'console.log(require("node:crypto").randomUUID() + ".json")')"
PATCH="$TMP/eval.patch.yml"
node --input-type=module - "$PATCH" "$REPO/scripts/conflict-eval/plugin.ts" <<'JS'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
writeFileSync(process.argv[2], JSON.stringify([{ insert: [{ id: 'memory-conflict-eval', name: pathToFileURL(process.argv[3]).href, inject: ['llm', 'agentDefaultModel'] }] }]))
JS
# Keep host diagnostics local; model responses are saved in the ignored report.
code=0
env "${HOST_ISOLATION_ENV[@]}" CONFLICT_EVAL_REPORT="$REPORT" DSH_HOME="$HOMEDIR" "$DSH" --profile host --patch "$PATCH" >"$LOGS/eval.log" 2>&1 || code=$?
if [ ! -f "$REPO/output/conflict-eval/$REPORT" ]; then
  echo 'Host exited without an evaluation report.' >&2
  exit 1
fi
# Print only evaluation tables and masked failure reasons, never raw host diagnostics.
node --experimental-strip-types --no-warnings "$REPO/scripts/conflict-eval/print-report.ts" "$REPO/output/conflict-eval" "$REPORT"

# The host exits with the code the evaluation plugin passes to appExit: 1 when any round failed.
exit "$code"
