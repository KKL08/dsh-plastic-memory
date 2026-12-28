#!/usr/bin/env bash
# Package whitelist: packs the package in the current directory with
# `pnpm pack` and checks the tarball itself, which is what gets published.
# The tarball carries only the built plugin and its published assets, never
# sources, tests or private trees. Every `main` and `exports` target in its
# manifest must be a file in the tarball (a wildcard target must match at
# least one) and must not be TypeScript source (.d.ts declarations are
# fine): pnpm rewrites them from publishConfig at pack time, npm does not.
# The packages its server files import must match the dependencies its
# manifest declares (check-pack-imports.ts, needs the dev dependencies).
# Run after `pnpm build`. Exits 1 on an unexpected or missing file, a bad
# entry point or a dependency mismatch.
#
# Usage: scripts/check-pack-whitelist.sh [out-dir]
# With out-dir the tarball is kept there; otherwise it is deleted.
set -euo pipefail

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
dest="${1:-$work/pack}"
mkdir -p "$dest"

pnpm pack --pack-destination "$dest" --json >"$work/pack.json" 2>"$work/pack.log" || { cat "$work/pack.json" "$work/pack.log"; exit 1; }
tgz="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).filename' "$work/pack.json")"
tar -tzf "$tgz" | sed 's#^package/##' | sort >"$work/files"
cat "$work/files"
echo "tarball: $(basename "$tgz"), $(wc -l <"$work/files" | tr -d ' ') files"

if grep -E '^(src|tests|client|docs|e2e|scripts|packages|guide|bench|lib/entry|lib/hosts/antigravity)/|(^|/)\.[^/]+/' "$work/files"; then echo 'unexpected files in the package'; exit 1; fi
for f in lib/index.js lib/client.js lib/hosts/dsh/{apply,config}.js lib/assembly/core.js lib/tool-defs/{confirm,forget,health,promote,save,scan,search,snapshot,source,subagent-gate,tool-definition}.js locale/en.json locale/zh.json locale/detail.en.md locale/detail.zh.md assets/icon.svg cordis.patch.yml README.md README.en.md THIRD_PARTY_NOTICES.md LICENSE; do
  grep -qxF "$f" "$work/files" || { echo "missing from the package: $f"; exit 1; }
done

tar -xzOf "$tgz" package/package.json >"$work/package.json"
node - "$work/package.json" "$work/files" <<'EOF'
const fs = require('fs')
const [manifest, list] = process.argv.slice(2)
const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'))
const files = new Set(fs.readFileSync(list, 'utf8').split('\n'))
const entries = []
if (pkg.main !== undefined) entries.push(['main', pkg.main])
const walk = (key, value) => {
  if (typeof value === 'string') entries.push([key, value])
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(`${key}[${JSON.stringify(k)}]`, v)
}
walk('exports', pkg.exports)
let bad = 0
for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
  for (const name of Object.keys(pkg[field] ?? {})) {
    if (!name.startsWith('@modelcontextprotocol/')) continue
    console.log(`unexpected package ${name} in ${field}`)
    bad++
  }
}
for (const [key, target] of entries) {
  const path = target.replace(/^\.\//, '')
  // A `*` in an exports target stands for any substring, slashes included.
  const pattern = new RegExp(`^${path.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  const matches = [...files].filter(f => pattern.test(f)).length
  const problem = /(?<!\.d)\.[cm]?ts$/.test(path) ? 'points to TypeScript source'
    : matches === 0 ? (path.includes('*') ? 'matches no file in the package' : 'is not in the package') : ''
  console.log(`entry ${key} -> ${target}${problem ? `: ${problem}` : path.includes('*') ? ` (${matches} files)` : ''}`)
  if (problem) bad++
}
if (bad) process.exit(1)
EOF

tar -xzf "$tgz" -C "$work"
node "$(dirname "${BASH_SOURCE[0]}")/check-pack-imports.ts" "$work/package"
