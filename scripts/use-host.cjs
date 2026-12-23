#!/usr/bin/env node
// 把 package.json 的宿主开发依赖改写到另一个 dsh 版本，供 CI 的下界档和升级前试新宿主用（改完要
// `pnpm install --no-frozen-lockfile`，改动不提交）。@deepseek-ai/dsh-* 换成该版本（该版本没发的包拿掉）；cordis、
// schemastery 换成该版本宿主 CLI 依赖的版本（宿主每次发版 vendor 的这两个包都可能升号）。
// host-common.sh 从 devDependencies 读宿主版本，所以之后的 host:smoke / host:contract 也跑这个版本。
//   用法：node scripts/use-host.cjs [版本]   省略版本 = peer 下界（dsh-tools 范围里 `>=` 后面的版本）
const fs = require('fs')
const { execFileSync } = require('child_process')
const p = JSON.parse(fs.readFileSync('package.json', 'utf8'))
const version = process.argv[2] ?? p.peerDependencies['@deepseek-ai/dsh-tools'].match(/>=\s*(\S+)/)[1]
const hostDeps = JSON.parse(execFileSync('npm', ['view', `@deepseek-ai/dsh@${version}`, 'dependencies', '--json'], { encoding: 'utf8' }))
// 只在较新宿主里有的包（如 0.3.0 起才有的 dsh-session-store）在旧版本上没发，装不上，拿掉；测试辅助按宿主版本取用
const dropped = []
for (const name of Object.keys(p.devDependencies)) {
  if (!name.startsWith('@deepseek-ai/dsh-')) continue
  const versions = JSON.parse(execFileSync('npm', ['view', name, 'versions', '--json'], { encoding: 'utf8' }))
  if (versions.includes(version)) p.devDependencies[name] = version
  else { delete p.devDependencies[name]; dropped.push(name) }
}
for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/schemastery']) {
  p.devDependencies[name] = hostDeps[name].replace(/^[~^]/, '')
}
fs.writeFileSync('package.json', JSON.stringify(p, null, 2) + '\n')
console.log(`use-host: dev dependencies now target dsh ${version} (cordis ${p.devDependencies['@deepseek-ai/cordis']}, schemastery ${p.devDependencies['@deepseek-ai/schemastery']})`)
if (dropped.length > 0) console.log(`use-host: not published for ${version}, removed: ${dropped.join(', ')}`)
