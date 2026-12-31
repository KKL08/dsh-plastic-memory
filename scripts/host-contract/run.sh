#!/usr/bin/env bash
# Host contract: boot a fresh, real dsh host with the packed plugin and a
# sibling verify plugin that drives the memory_* tools through the real
# ctx.tools with synthetic sessions. The checks fall into four groups:
#   install and load  the installed package boots, registers its tools and
#                     its automatic checkup timer
#   tool contract     tool behaviour against the real host, no LLM needed
#   GUI contract      before booting, the installed package's browser half is
#                     checked key-free (scripts/host-contract/verify-client.ts):
#                     factory load, its slots against the host's declarations,
#                     locale files; after boot, /memory commands run through
#                     the host's command service and must decode with the GUI
#                     contract schema
#   semantic layer    model-backed checks; they run only when DEEPSEEK_API_KEY
#                     is set and the host can pick a default model, otherwise
#                     they are reported as SKIPPED.
# 第三趟始终运行：只用合成凭据和预加载的 HTTP 响应，验证默认模型自动体检成功落盘、带出处的处理建议、认证脱敏及 550 分类。
# Model-backed checks can also run on another provider route the host ships
# (scripts/host-contract/test-model.ts): set TEST_LLM_PROVIDER, TEST_LLM_MODEL
# and TEST_LLM_API_KEY together. That route then takes precedence over
# DEEPSEEK_API_KEY, and the default model points at it.
# 第三趟独立指定官方路由，不继承替代路由或真实凭据。
# Never touches ~/.dsh: the host gets an isolated DSH_HOME and an empty fake
# HOME that must stay empty (scripts/host-common.sh); the first boot reports the
# home it saw, which must be that fake home. The relocation boots get a second
# fake home of their own, where only .dsh and .lightcone may appear.
#
#   scripts/host-contract/run.sh              run (temp dir removed on exit)
#   HOST_SMOKE_KEEP=1 ...                     keep the temp dir (logs, DSH_HOME); the real key
#                                             reaches the host only through its environment, never on disk
#   DEEPSEEK_API_KEY=... ...                  enable the real-model semantic-layer cases
#   TEST_LLM_PROVIDER=... TEST_LLM_MODEL=... TEST_LLM_API_KEY=... ...
#                                             same cases on another provider route
#   HOST_CONTRACT_ONLY=workspaces ...         run only the workspace cases (project memory follows the
#                                             workspace); one boot, no model
#   HOST_CONTRACT_ONLY=relocation ...         run only the relocation cases (an existing memory library
#                                             moves out of ~/.dsh at startup); two boots, no model
#   HOST_CONTRACT_ONLY=host-search ...        run only the cases about searching past messages through the
#                                             host's own session search and session tools; four boots on
#                                             hosts from 0.4.0, two on older ones, no model
#   HOST_CONTRACT_ONLY=dream-session ...     只验梦境会话，两次启动共用隔离目录和合成响应
#   HOST_CONTRACT_ONLY=session-stat ...       run only the cases about looking up a session that the host's
#                                             session list leaves out; one boot, no model
#   HOST_ISOLATION_STRICT=1 ...               changes under the real ~/.dsh fail the run locally too
#                                             (the default on CI); quit dsh first
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
# Schema version of the host's credentials file understood by the pinned host
# (refs.<NAME> holds the secret), used by the synthetic credential of the third
# boot; bump alongside the pinned host if it changes.
CREDENTIALS_SCHEMA_VERSION="${CREDENTIALS_SCHEMA_VERSION:-1}"
HOST_TAG="host-contract"
case "${HOST_CONTRACT_ONLY:-}" in
  '' | workspaces | relocation | host-search | session-stat | dream-session) ;;
  *) echo "$HOST_TAG: HOST_CONTRACT_ONLY must be unset, 'workspaces', 'relocation', 'host-search', 'session-stat' or 'dream-session' (got '$HOST_CONTRACT_ONLY')" >&2; exit 1 ;;
esac
. "$REPO/scripts/host-common.sh"

host_init host-contract
trap host_cleanup EXIT
SECONDS=0
# A half-set alternate route fails here, before the slow build, instead of
# silently falling back to the official key.
STEP=model-config
node "$REPO/scripts/host-contract/test-model.ts" check | sed "s/^/$HOST_TAG: /"
echo "$HOST_TAG: pinned dsh host = @deepseek-ai/dsh@$PINNED"
echo "$HOST_TAG: temp root       = $TMP"
host_mark_real_home
# host_scan_real_home watches ~/.dsh; the relocation boots watch this one too
REAL_USER_DIR="$HOME/.lightcone/plastic-memory"
if [ -d "$REAL_USER_DIR" ]; then REAL_USER_DIR_EXISTED=1; else REAL_USER_DIR_EXISTED=0; fi

host_stage_and_pack
host_ensure
PATCH="$TMP/verify.cordis.patch.yml"
sed "s#__VERIFY_URL__#file://$REPO/scripts/host-contract/verify-plugin.ts#" "$REPO/scripts/host-contract/verify.cordis.patch.yml" > "$PATCH"

# Tenth boot: project memory follows the workspace (scripts/host-contract/workspaces.ts).
# It moves, deletes and recreates workspaces, so it gets its own DSH_HOME; no
# model and no key. HOST_CONTRACT_ONLY=workspaces runs this boot alone.
RESULTS10="$TMP/results-workspaces.json"
code10=0
boot_workspaces() {
  local seen="$TMP/home-seen-workspaces.txt" ws_env=(env -u DEEPSEEK_API_KEY -u TEST_LLM_API_KEY)
  host_run workspaces-add "${ws_env[@]}" "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$TMP/workspaces" "$DSH" plugin --profile host add "$TGZ"
  STEP=workspaces
  "${ws_env[@]}" "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$TMP/workspaces" HOST_CONTRACT_HOME_OUT="$seen" HOST_CONTRACT_OUT="$RESULTS10" \
    HOST_CONTRACT_PHASE=workspaces HOST_CONTRACT_HOST_VERSION="$PINNED" "$DSH" --profile host --patch "$PATCH" >"$LOGS/workspaces.log" 2>&1 || code10=$?
  if [ ! -f "$RESULTS10" ]; then
    echo "$HOST_TAG: workspaces host exited ($code10) without results; workspaces.log errors:" >&2
    grep -iE "error|fatal" "$LOGS/workspaces.log" | head -n 10 >&2 || true
    exit 1
  fi
  host_assert_home_seen "$seen"
}

# Eleventh and twelfth boots: a memory library left under ~/.dsh by an older
# release moves to the user directory at startup, and stays there after a restart
# (scripts/host-contract/relocation.ts). The move only happens at the default
# location, so these boots leave DSH_HOME unset and get a fake home of their own;
# PLASTIC_MEMORY_HOME is set explicitly, inside that home. No model and no key.
# HOST_CONTRACT_ONLY=relocation runs these two boots alone.
RESULTS11="$TMP/results-relocation.json"
RESULTS12="$TMP/results-relocation-restart.json"
code11=0
code12=0
boot_relocation() {
  local own_home="$TMP/relocation-home" seen="$TMP/home-seen-relocation.txt" handoff="$TMP/relocation-handoff.json"
  local own_env=("${HOST_ISOLATION_ENV[@]/=$FAKE_HOME/=$own_home}")
  # For this function only: every launch below gets the relocation home
  local HOST_ISOLATION_ENV=("${own_env[@]}")
  local base=(env -u DSH_HOME -u DEEPSEEK_API_KEY -u TEST_LLM_API_KEY PLASTIC_MEMORY_HOME="$own_home/.lightcone/plastic-memory")
  mkdir -p "$own_home"
  host_run relocation-add "${base[@]}" "${HOST_ISOLATION_ENV[@]}" "$DSH" plugin --profile host add "$TGZ"
  host_run relocation-seed "${base[@]}" "${HOST_ISOLATION_ENV[@]}" node "$REPO/scripts/host-contract/relocation.ts" seed "$handoff" "$TMP/relocation-project"
  STEP=relocation
  "${base[@]}" "${HOST_ISOLATION_ENV[@]}" HOST_CONTRACT_HOME_OUT="$seen" HOST_CONTRACT_OUT="$RESULTS11" HOST_CONTRACT_HANDOFF="$handoff" \
    HOST_CONTRACT_PHASE=relocation "$DSH" --profile host --patch "$PATCH" >"$LOGS/relocation.log" 2>&1 || code11=$?
  relocation_has_results "$RESULTS11" "$code11"
  FAKE_HOME="$own_home" host_assert_home_seen "$seen"
  STEP=relocation-restart
  "${base[@]}" "${HOST_ISOLATION_ENV[@]}" HOST_CONTRACT_OUT="$RESULTS12" HOST_CONTRACT_HANDOFF="$handoff" \
    HOST_CONTRACT_PHASE=relocation-restart "$DSH" --profile host --patch "$PATCH" >"$LOGS/relocation-restart.log" 2>&1 || code12=$?
  relocation_has_results "$RESULTS12" "$code12"
}

# The host of the current STEP wrote its results file; otherwise show why not.
relocation_has_results() {
  [ ! -f "$1" ] || return 0
  echo "$HOST_TAG: $STEP host exited ($2) without results; $STEP.log errors:" >&2
  grep -iE "error|fatal" "$LOGS/$STEP.log" | head -n 10 >&2 || true
  return 1
}

# Only the two expected directories appeared in the relocation home, and nothing
# was written under the real user directory (same rule as for the real ~/.dsh).
relocation_isolated() {
  local entries
  STEP=relocation-isolation
  entries="$(ls -A "$TMP/relocation-home" | sort | tr '\n' ' ')"
  if [ "$entries" != ".dsh .lightcone " ]; then
    echo "$HOST_TAG: relocation home holds '${entries% }', expected only '.dsh .lightcone' (isolation breach)" >&2
    return 1
  fi
  local DSH_HOME_REAL="$REAL_USER_DIR" REAL_HOME_EXISTED="$REAL_USER_DIR_EXISTED" REAL_HOME_NOTE
  host_scan_real_home || { echo "$HOST_TAG: the directory above is the real $REAL_USER_DIR" >&2; return 1; }
  echo "$HOST_TAG: step relocation-isolation ok (only .dsh and .lightcone in the relocation home)"
}

# Thirteenth to sixteenth boots: past messages searched through the host's own
# session search, and its session tools (scripts/host-contract/host-search.ts,
# session-tools.ts). No model and no key. The first three share one DSH_HOME, so
# the same library is read with the search service on, off and half indexed; the
# last one has its own, since it changes what the plugin records.
# Hosts before 0.4.0 have no search service and skip the off and partial boots.
HOST_SEARCH_CASES=()
HOST_SEARCH_EXITS=()
case "$PINNED" in 0.[0-3].*) HAS_HOST_SEARCH=0 ;; *) HAS_HOST_SEARCH=1 ;; esac
boot_search_phase() {
  local phase="$1" home="$2" exit_code=0
  local results="$TMP/results-$phase.json" seen="$TMP/home-seen-$phase.txt"
  shift 2
  STEP="$phase"
  env -u DEEPSEEK_API_KEY -u TEST_LLM_API_KEY "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$home" HOST_CONTRACT_HOME_OUT="$seen" HOST_CONTRACT_OUT="$results" \
    HOST_CONTRACT_HANDOFF="$TMP/handoff-host-search.json" HOST_CONTRACT_PHASE="$phase" HOST_CONTRACT_HOST_VERSION="$PINNED" \
    "$DSH" --profile host --patch "$PATCH" "$@" >"$LOGS/$phase.log" 2>&1 || exit_code=$?
  if [ ! -f "$results" ]; then
    echo "$HOST_TAG: $phase host exited ($exit_code) without results; $phase.log errors:" >&2
    grep -iE "error|fatal" "$LOGS/$phase.log" | head -n 10 >&2 || true
    exit 1
  fi
  host_assert_home_seen "$seen"
  HOST_SEARCH_CASES+=("$phase=$results")
  HOST_SEARCH_EXITS+=("$phase:$exit_code")
}
boot_host_search() {
  local home="$TMP/host-search" tools_home="$TMP/session-tools" patch="$TMP/host-search" no_key=(env -u DEEPSEEK_API_KEY -u TEST_LLM_API_KEY)
  host_run host-search-add "${no_key[@]}" "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$home" "$DSH" plugin --profile host add "$TGZ"
  boot_search_phase host-search "$home"
  if [ "$HAS_HOST_SEARCH" = 1 ]; then
    printf -- '- id: session-search-sqlite\n  disabled: true\n' > "$patch-off.yml"
    boot_search_phase host-search-off "$home" --patch "$patch-off.yml"
    # What the host logged about running without its search service; read this
    # when a case of that boot fails.
    echo "$HOST_TAG: host-search-off.log lines about errors or session search (at most 20):"
    grep -iE "error|fatal|warn|session.?search" "$LOGS/host-search-off.log" | grep -vE '"id":|"detail":' | head -n 20 | cut -c 1-300 | sed 's/^/  /' || true
    # An empty index filled one event per query slice never catches up in one search.
    cat > "$patch-partial.yml" <<EOF
- id: session-search-sqlite
  config:
    warmup: false
    indexPath: $(node -p 'JSON.stringify(process.argv[1])' "$TMP/host-search-partial.sqlite")
    buildSessions: 1
    buildSliceMs: 0
    backgroundPauseMs: 60000
    maxWarmupPauseMs: 60000
    queryWaitMs: 10000
EOF
    boot_search_phase host-search-partial "$home" --patch "$patch-partial.yml"
  fi
  # The host's patch replaces a plugin's whole config, so the plugin's base keys
  # from verify.cordis.patch.yml are repeated here; keep the two in step.
  cat > "$patch-tools.yml" <<EOF
- id: plastic-memory
  config:
    writeMode: proactive
    template: coding
    governance:
      toolLoading: eager
    search:
      dialogueToolResults: true
- insert:
    - id: host-session-tools
      name: '@deepseek-ai/dsh-tool-session-query'
EOF
  if [ "$HAS_HOST_SEARCH" = 1 ]; then
    printf -- '- id: session-search-sqlite\n  config:\n    warmup: false\n    indexToolResults: true\n' >> "$patch-tools.yml"
  else
    # Older hosts search inside the query service, which ships switched off.
    printf -- "- id: session-query-sqlite\n  config:\n    path: ':memory:'\n    openAt: first-search\n" >> "$patch-tools.yml"
  fi
  host_run session-tools-add "${no_key[@]}" "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$tools_home" "$DSH" plugin --profile host add "$TGZ"
  boot_search_phase session-tools "$tools_home" --patch "$patch-tools.yml"
}

# Seventeenth boot: what the host answers about a session its list leaves out
# (scripts/host-contract/session-stat.ts). It plants unreadable session logs, so
# it gets its own DSH_HOME; no model and no key.
boot_session_stat() {
  local home="$TMP/session-stat"
  host_run session-stat-add env -u DEEPSEEK_API_KEY -u TEST_LLM_API_KEY "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$home" "$DSH" plugin --profile host add "$TGZ"
  boot_search_phase session-stat "$home"
}

# 两次启动分别用标准和程序调用预设，第二次恢复第一次的日志。0.4.1-alpha.1 起标准预设默认关着，要打开 legacyEnabled 才能设成默认，
# 之前的版本没有这一项。工作区登记从 0.4.0-rc.1 起才有梦境需要的接口。
boot_dream_session() {
  local home="$TMP/dream-session" patch="$TMP/dream.yml" fixture="$TMP/dream.json" preload package phase preset code
  local no_key=(env -u DEEPSEEK_API_KEY -u TEST_LLM_API_KEY -u TEST_LLM_PROVIDER -u TEST_LLM_MODEL -u HOST_CONTRACT_HTTP_KEY)
  host_run dream-add "${no_key[@]}" "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$home" "$DSH" plugin --profile web add "$TGZ"
  package="$(find "$home" -type f -path '*/node_modules/dsh-plastic-memory/lib/hosts/dsh/dream-session.js' | head -n 1)"
  test -n "$package"
  node "$REPO/scripts/host-contract/http-fixture.ts" "$home" "$CREDENTIALS_SCHEMA_VERSION" "$TMP/dream-model.json" "$patch" "$fixture"
  preload="$(node -e 'process.stdout.write(require("node:url").pathToFileURL(process.argv[1]).href)' "$REPO/scripts/host-contract/http-fixture.ts")"
  for preset in standard ptc; do
    phase="dream-$preset"
    STEP="$phase"
    cat > "$TMP/$phase.yml" <<EOF
- id: agent-preset-registry
  config:
    default: $preset
    legacyEnabled: true
- insert:
    - id: plastic-memory-host-contract
      name: file://$REPO/scripts/host-contract/verify-plugin.ts
      inject: [tools]
EOF
    # 办公模板启用带缺口的决定类型。审查插件只在选中自动审查的会话里调模型。
    if [ "$preset" = standard ]; then
      cat >> "$TMP/$phase.yml" <<EOF
- id: plastic-memory
  config:
    writeMode: proactive
    template: office
- insert:
    - id: auto-review
      name: file://$HOST/node_modules/@deepseek-ai/dsh-experimental-auto-review/lib/index.js
EOF
    else
      printf -- '- id: ui-cua\n  disabled: true\n- id: cua-runtime\n  disabled: true\n' >> "$TMP/$phase.yml"
    fi
    code=0
    "${no_key[@]}" "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$home" HOST_CONTRACT_HOME_OUT="$TMP/$phase.home" HOST_CONTRACT_OUT="$TMP/$phase.json" \
      HOST_CONTRACT_PHASE="$phase" HOST_CONTRACT_DREAM_MODULE="$package" HOST_CONTRACT_HTTP_FIXTURE="$fixture" NODE_OPTIONS="--import=$preload" \
      "$DSH" --profile web --patch "$patch" --patch "$TMP/$phase.yml" --no-open --host 127.0.0.1 --port 0 >/dev/null 2>"$LOGS/$phase.log" || code=$?
    relocation_has_results "$TMP/$phase.json" "$code"
    host_assert_home_seen "$TMP/$phase.home"
    HOST_SEARCH_CASES+=("$phase=$TMP/$phase.json")
    HOST_SEARCH_EXITS+=("$phase:$code")
  done
}

# Each results file comes from one boot; a failed case is reported against the
# boot that ran it, with that boot's log tail, not against the last boot started.
# H17 在第三趟计入通过或失败，不再算作第一趟无 key 时的跳过；H18 同趟计数。
# Arguments: STEP=RESULTS_FILE for every boot.
report_cases() {
  STEP=results
  FAILED_STEPS="$TMP/failed-steps"
  set +e
  node -e '
const fs = require("fs");
const [out, ...pairs] = process.argv.slice(1);
const runs = pairs.map(p => p.split(/=(.*)/s)).filter(([, f]) => fs.existsSync(f));
const r = runs.flatMap(([step, f]) => JSON.parse(fs.readFileSync(f, "utf8")).map(o => ({ ...o, step })));
for (const o of r) console.log(`${o.isObserved ? "INFO" : o.ok ? (o.skipped ? "SKIP" : "PASS") : "FAIL"}  ${o.id}  ${o.detail}`);
const fails = r.filter(o => !o.ok).length, skips = r.filter(o => o.skipped).length, observed = r.filter(o => o.isObserved).length;
console.log(`host-contract: ${r.length - fails - skips - observed} passed, ${skips} skipped, ${fails} failed`);
fs.writeFileSync(out, [...new Set(r.filter(o => !o.ok).map(o => o.step))].map(s => `${s}\n`).join(""));
process.exit(fails ? 1 : 0);
' "$FAILED_STEPS" "$@"
  local summary=$? step
  set -e
  if [ "$summary" -ne 0 ]; then
    [ ! -f "$FAILED_STEPS" ] || while read -r step; do
      [ -n "$step" ] || continue
      echo "$HOST_TAG: failed case(s) ran in step: $step" >&2
      echo "----- $step.log (tail) -----" >&2
      tail -n 40 "$LOGS/$step.log" >&2
    done < "$FAILED_STEPS"
    exit 1
  fi
}

if [ "${HOST_CONTRACT_ONLY:-}" = workspaces ]; then
  boot_workspaces
  report_cases "workspaces=$RESULTS10"
  if [ "$code10" -ne 0 ]; then
    STEP=workspaces
    echo "$HOST_TAG: host exited ($code10) after writing results" >&2
    exit 1
  fi
  host_assert_isolated
  echo "$HOST_TAG: PASS (workspace cases only) in ${SECONDS}s — host @$PINNED, $ISOLATION_NOTE"
  exit 0
fi

if [ "${HOST_CONTRACT_ONLY:-}" = relocation ]; then
  boot_relocation
  report_cases "relocation=$RESULTS11" "relocation-restart=$RESULTS12"
  if [ "$code11" -ne 0 ] || [ "$code12" -ne 0 ]; then
    STEP=relocation
    echo "$HOST_TAG: host exited (first=$code11 restart=$code12) after writing results" >&2
    exit 1
  fi
  relocation_isolated
  host_assert_isolated
  echo "$HOST_TAG: PASS (relocation cases only) in ${SECONDS}s — host @$PINNED, $ISOLATION_NOTE"
  exit 0
fi
if [ "${HOST_CONTRACT_ONLY:-}" = host-search ] || [ "${HOST_CONTRACT_ONLY:-}" = session-stat ] || [ "${HOST_CONTRACT_ONLY:-}" = dream-session ]; then
  case "$HOST_CONTRACT_ONLY" in
    host-search) boot_host_search ;;
    session-stat) boot_session_stat ;;
    dream-session) boot_dream_session ;;
  esac
  report_cases "${HOST_SEARCH_CASES[@]}"
  for exited in "${HOST_SEARCH_EXITS[@]}"; do
    [ "${exited#*:}" -ne 0 ] || continue
    STEP="${exited%:*}"
    echo "$HOST_TAG: $STEP host exited (${exited#*:}) after writing results" >&2
    exit 1
  done
  host_assert_isolated
  echo "$HOST_TAG: PASS ($HOST_CONTRACT_ONLY cases only) in ${SECONDS}s — host @$PINNED, $ISOLATION_NOTE"
  exit 0
fi

# Which model the model-backed checks use: the state file tells the verify
# plugin; on the alternate route a second overlay adds that route and points
# the default model at it. The alternate route's key stays in the environment
# the host inherits; the overlay names only the variable.
MODEL_STATE="$TMP/model.json"
MODEL_PATCH="$TMP/model.cordis.patch.yml"
host_run model node "$REPO/scripts/host-contract/test-model.ts" prepare "$HOST" "$MODEL_STATE" "$MODEL_PATCH"
sed "s/^/$HOST_TAG: /" "$LOGS/model.log"
MODEL_KIND="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).kind)' "$MODEL_STATE")"
# On the alternate route the official key never reaches the host (plugin
# install included), so nothing can quietly fall back to it through the
# inherited environment; the default command line stays as it was.
HOST_ENV=(env "${HOST_ISOLATION_ENV[@]}")
MODEL_ARGS=()
if [ "$MODEL_KIND" = alternate ]; then
  HOST_ENV=(env -u DEEPSEEK_API_KEY "${HOST_ISOLATION_ENV[@]}")
  MODEL_ARGS=(--patch "$MODEL_PATCH")
fi
# host_install_plugin with the same environment as the boots below
host_run plugin-add "${HOST_ENV[@]}" DSH_HOME="$HOMEDIR" "$DSH" plugin --profile host add "$TGZ"
host_verify_client

RESULTS="$TMP/results.json"
HANDOFF="$TMP/handoff.json"
HOME_SEEN="$TMP/home-seen.txt"
set +e
"${HOST_ENV[@]}" DSH_HOME="$HOMEDIR" HOST_CONTRACT_HOME_OUT="$HOME_SEEN" HOST_CONTRACT_OUT="$RESULTS" HOST_CONTRACT_HANDOFF="$HANDOFF" HOST_CONTRACT_MODEL_STATE="$MODEL_STATE" "$DSH" --profile host --patch "$PATCH" ${MODEL_ARGS[@]+"${MODEL_ARGS[@]}"} >"$LOGS/boot.log" 2>&1
code=$?
set -e
STEP=boot
if [ ! -f "$RESULTS" ]; then
  echo "$HOST_TAG: host exited ($code) without results; boot.log errors:" >&2
  grep -iE "error|fatal" "$LOGS/boot.log" | head -n 10 >&2 || true
  exit 1
fi
host_assert_home_seen "$HOME_SEEN"
# Second boot of the same isolated home (H12): the record restored in H7 must come
# back from disk in a fresh host process, and its snapshot must survive the restart.
RESULTS2="$TMP/results-restart.json"
if [ ! -f "$HANDOFF" ]; then
  echo "$HOST_TAG: first boot exited ($code) without a handoff file; restart check cannot run. boot.log errors:" >&2
  grep -iE "error|fatal" "$LOGS/boot.log" | head -n 10 >&2 || true
  exit 1
fi
STEP=restart
set +e
"${HOST_ENV[@]}" DSH_HOME="$HOMEDIR" HOST_CONTRACT_OUT="$RESULTS2" HOST_CONTRACT_HANDOFF="$HANDOFF" HOST_CONTRACT_MODEL_STATE="$MODEL_STATE" HOST_CONTRACT_PHASE=restart "$DSH" --profile host --patch "$PATCH" ${MODEL_ARGS[@]+"${MODEL_ARGS[@]}"} >"$LOGS/restart.log" 2>&1
code2=$?
set -e
if [ ! -f "$RESULTS2" ]; then
  echo "$HOST_TAG: restarted host exited ($code2) without results; restart.log errors:" >&2
  grep -iE "error|fatal" "$LOGS/restart.log" | head -n 10 >&2 || true
  exit 1
fi
# 第三趟始终运行，官方适配器照常解析合成凭据，只有 HTTP 响应由预加载模块提供。
RESULTS3="$TMP/results-bad-key.json"
STEP=bad-key
HTTP_FIXTURE="$TMP/http-fixture.json"
HTTP_MODEL_STATE="$TMP/http-model.json"
HTTP_PATCH="$TMP/http.cordis.patch.yml"
node "$REPO/scripts/host-contract/http-fixture.ts" "$HOMEDIR" "$CREDENTIALS_SCHEMA_VERSION" "$HTTP_MODEL_STATE" "$HTTP_PATCH" "$HTTP_FIXTURE"
# file URL 可包含空格；NODE_OPTIONS 仅作用于这一趟，不传给前两趟或安装步骤。
HTTP_IMPORT="$(node -e 'process.stdout.write(require("node:url").pathToFileURL(process.argv[1]).href)' "$REPO/scripts/host-contract/http-fixture.ts")"
set +e
env -u DEEPSEEK_API_KEY -u TEST_LLM_API_KEY -u HOST_CONTRACT_HTTP_KEY "${HOST_ISOLATION_ENV[@]}" \
  DSH_HOME="$HOMEDIR" HOST_CONTRACT_OUT="$RESULTS3" \
  HOST_CONTRACT_MODEL_STATE="$HTTP_MODEL_STATE" HOST_CONTRACT_PHASE=bad-key \
  HOST_CONTRACT_HTTP_FIXTURE="$HTTP_FIXTURE" NODE_OPTIONS="--import=$HTTP_IMPORT" \
  "$DSH" --profile host --patch "$PATCH" --patch "$HTTP_PATCH" >"$LOGS/bad-key.log" 2>&1
code3=$?
set -e
if [ ! -f "$RESULTS3" ]; then
  echo "$HOST_TAG: bad-key host exited ($code3) without results; bad-key.log errors:" >&2
  grep -iE "error|fatal" "$LOGS/bad-key.log" | head -n 10 >&2 || true
  exit 1
fi
# Fourth and fifth boots, same home: memory_search output must follow the
# tool-result pruner's threshold. The pruner is reconfigured to its floor case
# (threshold 2000, so the output budget stays at 3000), then switched off.
RESULTS4="$TMP/results-search-floor.json"
RESULTS5="$TMP/results-search-no-pruner.json"
FLOOR_PATCH="$TMP/search-floor.cordis.patch.yml"
NO_PRUNER_PATCH="$TMP/search-no-pruner.cordis.patch.yml"
printf -- '- id: tool-result-pruner\n  config:\n    thresholdChars: 2000\n    headChars: 1000\n    tailChars: 500\n' > "$FLOOR_PATCH"
printf -- '- id: tool-result-pruner\n  disabled: true\n' > "$NO_PRUNER_PATCH"
boot_phase() {
  local phase="$1" results="$2" patch="$3"
  STEP="$phase"
  set +e
  "${HOST_ENV[@]}" DSH_HOME="$HOMEDIR" HOST_CONTRACT_OUT="$results" HOST_CONTRACT_MODEL_STATE="$MODEL_STATE" HOST_CONTRACT_PHASE="$phase" "$DSH" --profile host --patch "$PATCH" --patch "$patch" ${MODEL_ARGS[@]+"${MODEL_ARGS[@]}"} >"$LOGS/$phase.log" 2>&1
  local exit_code=$?
  set -e
  if [ ! -f "$results" ]; then
    echo "$HOST_TAG: $phase host exited ($exit_code) without results; $phase.log errors:" >&2
    grep -iE "error|fatal" "$LOGS/$phase.log" | head -n 10 >&2 || true
    exit 1
  fi
  return "$exit_code"
}
code4=0
boot_phase search-floor "$RESULTS4" "$FLOOR_PATCH" || code4=$?
code5=0
boot_phase search-no-pruner "$RESULTS5" "$NO_PRUNER_PATCH" || code5=$?
# Sixth boot, same home: the earlier boots load every governance tool up front
# (toolLoading: eager); this one goes back to the default on-demand loading and
# checks the loader tool against real agents.
RESULTS6="$TMP/results-on-demand.json"
ON_DEMAND_PATCH="$TMP/on-demand.cordis.patch.yml"
# The host's patch replaces a plugin's whole config rather than merging it, so
# this overlay repeats the base keys from verify.cordis.patch.yml; keep the two
# in step.
printf -- '- id: plastic-memory\n  config:\n    writeMode: proactive\n    template: coding\n    governance:\n      toolLoading: on-demand\n' > "$ON_DEMAND_PATCH"
code6=0
boot_phase on-demand "$RESULTS6" "$ON_DEMAND_PATCH" || code6=$?
# 第七趟沿用安装包，移开前六趟的记忆目录，从启动前就能查出写进默认目录的新文件。
mv "$HOMEDIR/memories" "$TMP/previous-memories"
RESULTS7="$TMP/results-custom.json"
CUSTOM_PATCH="$TMP/custom.cordis.patch.yml"
cat > "$CUSTOM_PATCH" <<EOF
- id: plastic-memory
  config:
    writeMode: proactive
    memoryRoot: $(node -p 'JSON.stringify(process.argv[1])' "$HOMEDIR/custom-memories")
    governance:
      enabled: false
    template: compliance
    scenes:
      compliance:
        label: 合规
        types: [regulation]
    customTypes:
      regulation:
        label: 规章
        description: 团队需要遵守的规定
        whenToSave: 用户说明一项长期有效的规定时
        recall: search
        governancePriority: medium
EOF
code7=0
boot_phase custom "$RESULTS7" "$CUSTOM_PATCH" || code7=$?
# 网页端用独立的临时目录。登录链接只供进程内换取凭据，标准输出不进日志。
RESULTS8="$TMP/results-panel.json"
PANEL_PATCH="$TMP/panel.cordis.patch.yml"
cat > "$PANEL_PATCH" <<EOF
- insert:
    - id: plastic-memory-host-contract
      name: file://$REPO/scripts/host-contract/verify-plugin.ts
      inject: [tools]
EOF
HOST_ENV=(env -u DEEPSEEK_API_KEY -u TEST_LLM_API_KEY "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$TMP/panel")
host_run panel-add "${HOST_ENV[@]}" "$DSH" plugin --profile web add "$TGZ"
STEP=panel
code8=0
"${HOST_ENV[@]}" HOST_CONTRACT_OUT="$RESULTS8" HOST_CONTRACT_PHASE=panel HOST_CONTRACT_HOST_VERSION="$PINNED" \
  "$DSH" --profile web --patch "$PANEL_PATCH" --no-open --host 127.0.0.1 --port 0 >/dev/null 2>"$LOGS/panel.log" || code8=$?
if [ ! -f "$RESULTS8" ]; then
  echo "$HOST_TAG: web host exited ($code8) without results" >&2
  exit 1
fi
# 第九趟仍用网页端和它的目录：只有网页端的会话按宿主自带预设起，裁剪服务在预设的隔离分组里。
# 检索输出上限配成 12000，超过预设里的缺省阈值允许的量；裁剪服务不另配。
RESULTS9="$TMP/results-search-raise.json"
RAISE_PATCH="$TMP/search-raise.cordis.patch.yml"
printf -- '- id: plastic-memory\n  config:\n    search:\n      outputCharBudget: 12000\n' > "$RAISE_PATCH"
STEP=search-raise
code9=0
"${HOST_ENV[@]}" HOST_CONTRACT_OUT="$RESULTS9" HOST_CONTRACT_PHASE=search-raise \
  "$DSH" --profile web --patch "$PANEL_PATCH" --patch "$RAISE_PATCH" --no-open --host 127.0.0.1 --port 0 >/dev/null 2>"$LOGS/search-raise.log" || code9=$?
if [ ! -f "$RESULTS9" ]; then
  echo "$HOST_TAG: search-raise host exited ($code9) without results" >&2
  exit 1
fi
boot_workspaces
boot_relocation
boot_host_search
boot_session_stat
if [ "$HAS_HOST_SEARCH" = 1 ]; then boot_dream_session; fi
report_cases "boot=$RESULTS" "restart=$RESULTS2" "bad-key=$RESULTS3" "search-floor=$RESULTS4" "search-no-pruner=$RESULTS5" "on-demand=$RESULTS6" "custom=$RESULTS7" "panel=$RESULTS8" "search-raise=$RESULTS9" "workspaces=$RESULTS10" "relocation=$RESULTS11" "relocation-restart=$RESULTS12" "${HOST_SEARCH_CASES[@]}"
# The verify plugin exits the host with 0 only when every case passed; a host that
# wrote the results and then died on shutdown must not be reported as PASS.
search_exits="$(printf '%s\n' "${HOST_SEARCH_EXITS[@]}" | grep -v ':0$' || true)"
if [ -n "$search_exits" ] || [ "$code" -ne 0 ] || [ "$code2" -ne 0 ] || [ "$code3" -ne 0 ] || [ "$code4" -ne 0 ] || [ "$code5" -ne 0 ] || [ "$code6" -ne 0 ] || [ "$code7" -ne 0 ] || [ "$code8" -ne 0 ] || [ "$code9" -ne 0 ] || [ "$code10" -ne 0 ] || [ "$code11" -ne 0 ] || [ "$code12" -ne 0 ]; then
  STEP=host-exit
  echo "$HOST_TAG: host exited (first=$code restart=$code2 bad-key=$code3 search-floor=$code4 search-no-pruner=$code5 on-demand=$code6 custom=$code7 panel=$code8 search-raise=$code9 workspaces=$code10 relocation=$code11 relocation-restart=$code12 ${HOST_SEARCH_EXITS[*]}) after writing results; log tails:" >&2
  for exited in boot:$code restart:$code2 bad-key:$code3 search-floor:$code4 search-no-pruner:$code5 on-demand:$code6 custom:$code7 panel:$code8 search-raise:$code9 workspaces:$code10 relocation:$code11 relocation-restart:$code12 "${HOST_SEARCH_EXITS[@]}"; do
    [ "${exited#*:}" -ne 0 ] || continue
    echo "----- ${exited%:*}.log (tail) -----" >&2
    tail -n 20 "$LOGS/${exited%:*}.log" >&2
  done
  exit 1
fi
relocation_isolated
host_assert_isolated
echo "$HOST_TAG: PASS in ${SECONDS}s — host @$PINNED, $ISOLATION_NOTE"
