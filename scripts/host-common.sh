#!/usr/bin/env bash
# Shared steps for the real-host checks (scripts/host-smoke.sh = R0 install smoke,
# scripts/host-contract/run.sh = R1 host contract). Source this file (kept beside the scripts: a lib/ subdir is gitignored); every
# function is prefixed host_ and reads/sets the variables documented below.
#
#   REPO      repository root (set by the caller)
#   PINNED    pinned dsh host version, read from the plugin's own devDependencies
#   HOST      per-version cache dir holding the installed host (node_modules/.bin/dsh)
#   TMP       per-run scratch root (STAGE, HOMEDIR, LOGS, FAKE_HOME live under it)
#   HOST_ISOLATION_ENV  VAR=value list every host launch and plugin install
#             passes through env (the fake home, pnpm, the agents root)
#
# Isolation: the run fails unless FAKE_HOME is still empty at exit (checked on
# every exit path). Changes under the real ~/.dsh are a breach on CI and a
# warning locally; HOST_ISOLATION_STRICT=1 makes them a breach locally too.
#
# host_run NAME CMD... runs one step, logs to $LOGS/NAME.log, prints elapsed
# seconds, and returns non-zero on failure (callers rely on set -e + a trap).

host_init() {
  # The host runs pnpm to install the plugin, and the environment below is built
  # from the user's pnpm settings.
  command -v pnpm >/dev/null || { echo "$HOST_TAG: pnpm is required (the host runs it to install the plugin); install pnpm and run again" >&2; return 1; }
  case "${HOST_ISOLATION_STRICT:-}" in
    '' | 0 | 1) ;;
    *) echo "$HOST_TAG: HOST_ISOLATION_STRICT must be unset, 0 or 1 (got '$HOST_ISOLATION_STRICT')" >&2; return 1 ;;
  esac
  # The dsh CLI package (@deepseek-ai/dsh) is versioned in lockstep with the
  # @deepseek-ai/dsh-* libraries the plugin pins as devDependencies; read the pin
  # from dsh-tools rather than adding a second place to bump.
  PINNED="$(node -e 'process.stdout.write(require(process.argv[1]).devDependencies["@deepseek-ai/dsh-tools"])' "$REPO/package.json")"
  # Asked of pnpm here, under the real HOME and outside the repo (where the
  # host's own pnpm runs): the store the plugin install should reuse, and the
  # registry and network settings from the user's npmrc, which the host's pnpm
  # can no longer read. Unset keys read back as "undefined" and are not passed.
  # Auth tokens are never asked for, so a private registry that needs one
  # cannot install the plugin.
  local pnpm_store pnpm_registry pnpm_network=() key value
  pnpm_store="$(cd "${TMPDIR:-/tmp}" && pnpm store path)"
  pnpm_registry="$(cd "${TMPDIR:-/tmp}" && pnpm config get registry)"
  for key in proxy https-proxy noproxy cafile strict-ssl; do
    value="$(cd "${TMPDIR:-/tmp}" && pnpm config get "$key")"
    [ -z "$value" ] || [ "$value" = undefined ] || pnpm_network+=("pnpm_config_$(printf %s "$key" | tr - _)=$value")
  done
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/${1:-host-check}.XXXXXX")"
  STAGE="$TMP/stage"
  HOMEDIR="$TMP/home"
  LOGS="$TMP/logs"
  # The host itself is cached per pinned version: resolving the full dsh
  # dependency tree is the slow part and identical on every run. The plugin
  # install and DSH_HOME are fresh each run — that is what the checks test.
  HOST="${HOST_SMOKE_CACHE:-$HOME/.cache/dsh-plastic-memory}/host-$PINNED"
  DSH="$HOST/node_modules/.bin/dsh"
  # HOMEDIR is the isolated DSH_HOME; FAKE_HOME is the empty home directory the
  # host process gets. Anything the host, the plugin or their children write
  # after falling back to $HOME lands there, and it must still be empty when the
  # run ends (host_assert_isolated).
  FAKE_HOME="$TMP/fake-home"
  mkdir -p "$STAGE" "$HOMEDIR" "$LOGS" "$FAKE_HOME"
  # Real-home tripwire: always a breach on CI (no other dsh there); locally a
  # warning, since a running dsh writes ~/.dsh legitimately, unless
  # HOST_ISOLATION_STRICT=1. The switch only tightens.
  if [ "${GITHUB_ACTIONS:-}" = true ] || [ "${HOST_ISOLATION_STRICT:-}" = 1 ]; then ISOLATION_STRICT=1; else ISOLATION_STRICT=0; fi
  # The environment every host launch and plugin install gets, defined only
  # here. Never exported: the scripts themselves need the real HOME for the
  # host cache, the keychain and the user's pnpm config.
  # - CFFIXED_USER_HOME: macOS system calls (the default workspace lookup) ignore
  #   HOME; harmless elsewhere. XDG_*: set on CI runners, would bypass HOME.
  # - DSH_AGENTS_HOME: the global instructions root, kept out of ~/.agents.
  # - pnpm (the host runs it for `plugin add`): the store points back at the real
  #   one, the only intended write outside TMP, so packages come from the cache;
  #   cache and state stay in TMP but outside the fake home. pnpm 11 reads the
  #   pnpm_config_ prefix; the registry also goes out as npm_config_registry,
  #   which npm and older pnpm read.
  HOST_ISOLATION_ENV=(
    HOME="$FAKE_HOME"
    CFFIXED_USER_HOME="$FAKE_HOME"
    XDG_CONFIG_HOME="$FAKE_HOME/.config"
    XDG_CACHE_HOME="$FAKE_HOME/.cache"
    XDG_DATA_HOME="$FAKE_HOME/.local/share"
    XDG_STATE_HOME="$FAKE_HOME/.local/state"
    DSH_AGENTS_HOME="$TMP/agents"
    pnpm_config_store_dir="$pnpm_store"
    pnpm_config_cache_dir="$TMP/pnpm/cache"
    pnpm_config_state_dir="$TMP/pnpm/state"
    pnpm_config_registry="$pnpm_registry" npm_config_registry="$pnpm_registry"
    ${pnpm_network[@]+"${pnpm_network[@]}"}
  )
  STEP=""
}

host_run() {
  STEP="$1"; shift
  local t0=$SECONDS
  if ! "$@" >"$LOGS/$STEP.log" 2>&1; then
    return 1
  fi
  echo "$HOST_TAG: step $STEP ok ($((SECONDS - t0))s)"
}

# Print the failing step's log tail; run the isolation check if the script did
# not get to it (a run that failed early is the likeliest to have missed a
# setting), before TMP goes; remove TMP unless HOST_SMOKE_KEEP=1.
host_cleanup() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    echo "$HOST_TAG: FAIL at step: ${STEP:-<setup>} (exit $code)" >&2
    if [ -n "${STEP:-}" ] && [ -f "$LOGS/$STEP.log" ]; then
      echo "----- $STEP.log (tail) -----" >&2
      tail -n 40 "$LOGS/$STEP.log" >&2
    fi
    if [ "${STEP:-}" = plugin-add ]; then
      echo "$HOST_TAG: note: the isolated host does not read your .npmrc, so a private registry that needs authentication cannot install the plugin" >&2
    fi
  fi
  if [ -z "${ISOLATION_CHECKED:-}" ] && ! host_assert_isolated && [ "$code" -eq 0 ]; then
    echo "$HOST_TAG: FAIL at step: isolation" >&2
    code=1
  fi
  if [ "${HOST_SMOKE_KEEP:-}" = "1" ]; then
    echo "$HOST_TAG: kept temp dir: $TMP" >&2
  else
    rm -rf "$TMP"
  fi
  exit "$code"
}

# Build lib/ into STAGE and write the published package shape (the single
# rewrite in scripts/publish-shape.cjs), then npm pack it. Sets TGZ. Extra
# arguments go to publish-shape.cjs (host-smoke passes --without-optional for
# the stage that ships without optionalDependencies).
host_stage_and_pack() {
  host_run build "$REPO/node_modules/.bin/tsc" -p "$REPO/tsconfig.build.json" --outDir "$STAGE/lib"
  host_run build-client node "$REPO/scripts/build-client.ts" --outfile "$STAGE/lib/client.js"
  host_run stage-files cp "$REPO/cordis.patch.yml" "$REPO/README.md" "$STAGE/"
  host_run stage-locale cp -R "$REPO/locale" "$STAGE/"
  host_run stage-assets cp -R "$REPO/assets" "$STAGE/"
  host_run stage node "$REPO/scripts/publish-shape.cjs" "$REPO/package.json" "$STAGE/package.json" "$@"
  host_run pack sh -c 'cd "$1" && npm pack --loglevel=error' _ "$STAGE"
  TGZ="$STAGE/$(ls -t "$STAGE"/*.tgz | head -n 1 | xargs basename)"
  [ -f "$TGZ" ] || { STEP=pack; echo "$HOST_TAG: no tarball produced" >&2; return 1; }
  echo "$HOST_TAG: packed          = $(basename "$TGZ")"
}

# Install the pinned host into the cache if missing. Two pnpm settings mirror
# what npm does for a real user: peers are auto-installed (dsh-app-boot reaches
# its cordis-plugin-group peer that way) and node_modules is hoisted (flat
# layout, like dsh's own installer).
host_ensure() {
  if [ -x "$DSH" ]; then
    echo "$HOST_TAG: host cache hit  = $HOST"
    return 0
  fi
  mkdir -p "$HOST"
  printf '{"name":"host-smoke-host","private":true}\n' > "$HOST/package.json"
  host_run host-install sh -c 'cd "$1" && pnpm add --ignore-scripts --config.auto-install-peers=true --config.node-linker=hoisted "@deepseek-ai/dsh@$2"' _ "$HOST" "$PINNED"
  [ -x "$DSH" ] || { STEP=host-install; echo "$HOST_TAG: dsh bin missing at $DSH" >&2; return 1; }
}

# Install the packed plugin into a fresh profile under the isolated HOMEDIR.
host_install_plugin() {
  local profile="$1"
  host_run plugin-add env "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$HOMEDIR" "$DSH" plugin --profile "$profile" add "$TGZ"
}

# Browser half of the installed package (key-free): dsh.client + exports['./client']
# are declared, lib/client.js loads through a fake window.__ModuleLoader__ in the
# factory format, and locale/*.json ship. Checks the copy `plugin add` installed
# under HOMEDIR, i.e. what a user actually gets.
host_verify_client() {
  local pkg
  pkg="$(find "$HOMEDIR" -type f -path '*/node_modules/dsh-plastic-memory/package.json' 2>/dev/null | head -n 1)"
  [ -n "$pkg" ] || { STEP=client; echo "$HOST_TAG: installed dsh-plastic-memory/package.json not found under $HOMEDIR" >&2; return 1; }
  host_run client node "$REPO/scripts/host-contract/verify-client.ts" "$(dirname "$pkg")" "$HOST"
  # The slot checks are echoed so their results show up in the run output
  { grep -E '^(PASS|FAIL)  .*expected slot' "$LOGS/client.log" || true; } | sed "s/^/$HOST_TAG: /"
}

# Print a path list (one per line) to stderr, each line led by PREFIX: the first
# 50, then how many more there were.
host_print_capped() {
  local prefix="$1" list="$2" total
  total="$(printf '%s\n' "$list" | wc -l | tr -d ' ')"
  printf '%s\n' "$list" | awk -v p="$prefix" 'NR <= 50 { print p $0 }' >&2
  [ "$total" -le 50 ] || echo "${prefix}... and $((total - 50)) more" >&2
}

# Fail unless DIR (the fake home) exists and holds no entry at all: hidden files,
# empty directories and symlinks count. A missing directory fails too, since it
# cannot show that nothing was written there. Lists what it found on stderr.
host_fake_home_empty() {
  local dir="$1" entries
  if [ ! -d "$dir" ]; then
    echo "$HOST_TAG: fake home $dir is missing (isolation breach: cannot show nothing was written there)" >&2
    return 1
  fi
  # Sorted so the directories that show where the write went come first.
  entries="$(find "$dir" -mindepth 1 2>&1 | sort || true)"
  [ -n "$entries" ] || return 0
  echo "$HOST_TAG: fake home is not empty (isolation breach): $(printf '%s\n' "$entries" | wc -l | tr -d ' ') entries; something launched by the run fell back to \$HOME:" >&2
  host_print_capped "" "$entries"
  return 1
}

# Positive control for the fake home: an in-host probe wrote the home directory
# the host process saw (os.homedir()) to FILE. An always-empty fake home proves
# nothing if the host never got it.
host_assert_home_seen() {
  local seen
  seen="$(cat "$1" 2>/dev/null || true)"
  if [ "$seen" != "$FAKE_HOME" ]; then
    STEP=fake-home
    echo "$HOST_TAG: the host saw home '${seen:-<nothing reported>}', not the fake home $FAKE_HOME (fake home not passed to the host)" >&2
    return 1
  fi
  echo "$HOST_TAG: step fake-home ok (host home = fake home)"
}

# Start the real-home tripwire (MARKER). Call it early, before the build, so a
# strict run that cannot pass stops before the slow part.
# In strict mode a dsh that still has files open under the real ~/.dsh (the
# desktop app keeps running after its window closes) would trip it for reasons
# unrelated to the run, so refuse up front instead.
host_mark_real_home() {
  local real="${DSH_HOME_REAL:-$HOME/.dsh}" holders
  if [ "$ISOLATION_STRICT" = 1 ] && [ -d "$real" ]; then
    command -v lsof >/dev/null || { STEP=isolation; echo "$HOST_TAG: strict isolation needs lsof to look for a running dsh" >&2; return 1; }
    real="$(cd "$real" && pwd -P)"
    holders="$( { lsof -n -w -Fpcn 2>/dev/null || true; } | awk -v root="$real/" '
      /^p/ { pid = substr($0, 2) } /^c/ { cmd = substr($0, 2) }
      /^n/ && index(substr($0, 2), root) == 1 { print "  pid " pid " " cmd }' | sort -u)"
    if [ -n "$holders" ]; then
      STEP=isolation
      echo "$HOST_TAG: strict isolation: these processes have files open under $real; quit dsh completely (closing its window keeps it running) and run again:" >&2
      echo "$holders" >&2
      return 1
    fi
  fi
  if [ -d "$real" ]; then REAL_HOME_EXISTED=1; else REAL_HOME_EXISTED=0; fi
  MARKER="$TMP/.marker"; : > "$MARKER"
}

# Real-home tripwire: list what under the real ~/.dsh is newer than MARKER. It
# cannot tell who wrote it, so it is a breach only in strict mode (CI by
# default); otherwise a warning. A scan error means monitoring was incomplete,
# judged the same way. Neither a home that never existed nor entries vanishing
# mid-scan (a running dsh churns its database journals) is an error; a home
# removed during the run counts as changed. Sets
# REAL_HOME_NOTE. (Read isolation rests on the DSH_HOME redirect and on test
# scripts naming the host credentials file only for the contract's synthetic
# one, which a static check in tests/wiring/harness/host-isolation.spec.ts enforces; mtimes
# cannot prove that nothing was read.)
host_scan_real_home() {
  local real="${DSH_HOME_REAL:-$HOME/.dsh}" touched="" errors="" count bad=0
  REAL_HOME_NOTE="~/.dsh untouched"
  if [ -d "$real" ]; then
    touched="$(LC_ALL=C find "$real" -newer "$MARKER" 2>"$TMP/.real-home-scan.err" || true)"
    errors="$(grep -v 'No such file or directory' "$TMP/.real-home-scan.err" || true)"
  elif [ "$REAL_HOME_EXISTED" = 1 ]; then
    touched="$real (removed during the run)"
  fi
  if [ -n "$touched" ]; then
    count="$(printf '%s\n' "$touched" | wc -l | tr -d ' ')"
    if [ "$ISOLATION_STRICT" = 1 ]; then
      echo "$HOST_TAG: real dsh home was written to (isolation breach):" >&2
      host_print_capped "" "$touched"
      bad=1
    else
      # Not prefixed with HOST_TAG: the PASS line carries the count, and log
      # filters that take the last tagged lines keep the result summary.
      echo "  warning: real dsh home changed during the run; another dsh instance may be writing it (HOST_ISOLATION_STRICT=1 counts this as a breach):" >&2
      host_print_capped "    " "$touched"
      REAL_HOME_NOTE="~/.dsh: $count entries changed during the run (warning)"
    fi
  fi
  if [ -n "$errors" ]; then
    if [ "$ISOLATION_STRICT" = 1 ]; then
      echo "$HOST_TAG: real dsh home scan failed (monitoring incomplete):" >&2
      host_print_capped "" "$errors"
      bad=1
    else
      echo "  warning: real dsh home scan failed (monitoring incomplete):" >&2
      host_print_capped "    " "$errors"
      REAL_HOME_NOTE="$REAL_HOME_NOTE, scan incomplete (warning)"
    fi
  fi
  return "$bad"
}

# Isolation verdict: the fake home must be empty; when MARKER is set, the
# real-home tripwire runs as well. Runs once per script: host_cleanup calls it
# on exit paths that did not. Sets ISOLATION_NOTE for the PASS line.
host_assert_isolated() {
  local bad=0
  ISOLATION_CHECKED=1
  REAL_HOME_NOTE="~/.dsh not watched"
  host_fake_home_empty "$FAKE_HOME" || bad=1
  if [ -n "${MARKER:-}" ]; then host_scan_real_home || bad=1; fi
  ISOLATION_NOTE="fake home empty, $REAL_HOME_NOTE"
  [ "$bad" -eq 0 ] || STEP=isolation
  return "$bad"
}
