// 发布包白名单（scripts/check-pack-whitelist.sh）：查 pnpm pack 打出的 tarball 本身。
// 发布走 `npm stage publish <tarball>`，npm 不认 publishConfig.main/exports，所以入口只能以 tarball 里的清单为准：
// main 和 exports 的每个目标都要在包里（带通配符的至少匹配到一个文件），且不能指向 .ts（.d.ts 类型声明除外）。夹具是临时目录里的包副本，文件用占位内容，不依赖构建。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isolationRoot } from '../../home-guard.ts'
import { canRunShellScripts } from '../../helpers/platform.ts'

const script = resolve('scripts/check-pack-whitelist.sh')
const realPkg = JSON.parse(readFileSync('package.json', 'utf8')) as Record<string, unknown> & {
  publishConfig: { main?: string; exports?: Record<string, string> }
}

const packedFiles = [
  'lib/index.js', 'lib/client.js', 'lib/hosts/dsh/apply.js', 'lib/hosts/dsh/config.js', 'lib/assembly/core.js',
  ...['confirm', 'forget', 'health', 'promote', 'save', 'scan', 'search', 'snapshot', 'source', 'subagent-gate', 'tool-definition'].map(name => `lib/tool-defs/${name}.js`),
  'locale/en.json', 'locale/zh.json', 'locale/detail.en.md', 'locale/detail.zh.md',
  'assets/icon.svg', 'cordis.patch.yml',
  'README.md', 'README.en.md', 'THIRD_PARTY_NOTICES.md', 'LICENSE',
]

const copies: string[] = []
afterEach(() => {
  for (const dir of copies.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function packageCopy(edit: (pkg: typeof realPkg) => void = () => {}, extraFiles: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'pm-pack-'))
  copies.push(dir)
  // 不放 src/：入口指向 src/index.ts 时，打包会把它连带收进包，被「不该进包的目录」那条先拦下，测不到入口检查。
  for (const f of [...packedFiles, ...extraFiles]) {
    mkdirSync(dirname(join(dir, f)), { recursive: true })
    writeFileSync(join(dir, f), f.endsWith('.json') ? '{}\n' : 'x\n')
  }
  const pkg = structuredClone(realPkg)
  edit(pkg)
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  return dir
}

function check(cwd: string, ...args: string[]) {
  const r = spawnSync('bash', [script, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, NODE_COMPILE_CACHE: join(isolationRoot(), 'node-compile-cache') },
  })
  return { status: r.status, output: `${r.stdout}${r.stderr}` }
}

// 检查脚本只在开发机和 Linux CI 上跑；Windows 上 bash 里的 tar 会把 C: 当成远程主机名
describe.skipIf(!canRunShellScripts)('发布包白名单', { timeout: 60_000 }, () => {
  it('配置正常时通过，报出入口 lib/index.js；不给输出目录时不留 tarball', () => {
    const cwd = packageCopy()
    const r = check(cwd)
    expect(r.output).toMatch(/entry .*lib\/index\.js/)
    expect(r.status).toBe(0)
    expect(readdirSync(cwd).filter(f => f.endsWith('.tgz'))).toEqual([])
  })

  it('publishConfig 不再改写入口时报错：发出的清单指向 src/index.ts', () => {
    const r = check(packageCopy(pkg => {
      delete pkg.publishConfig.main
      delete pkg.publishConfig.exports
    }))
    expect(r.status).not.toBe(0)
    expect(r.output).toMatch(/entry .*src\/index\.ts/)
  })

  it('exports 的目标不在包里时报错', () => {
    const r = check(packageCopy(pkg => {
      pkg.publishConfig.exports = { ...pkg.publishConfig.exports, './client': './lib/missing.js' }
    }))
    expect(r.status).not.toBe(0)
    expect(r.output).toMatch(/entry .*lib\/missing\.js/)
  })

  it('入口指向包里的 .ts 文件时报错', () => {
    const r = check(packageCopy(pkg => {
      pkg.publishConfig.exports = { ...pkg.publishConfig.exports, '.': './lib/index.ts' }
    }, ['lib/index.ts']))
    expect(r.status).not.toBe(0)
    expect(r.output).toMatch(/entry .*lib\/index\.ts: points to TypeScript source/)
  })

  it('入口指向 .d.ts 类型声明时不报错', () => {
    const r = check(packageCopy(pkg => {
      pkg.publishConfig.exports = { ...pkg.publishConfig.exports, './types': './lib/index.d.ts' }
    }, ['lib/index.d.ts']))
    expect(r.output).toMatch(/entry .*lib\/index\.d\.ts\n/)
    expect(r.status).toBe(0)
  })

  it('带通配符的 exports 目标一个文件都匹配不到时报错', () => {
    const r = check(packageCopy(pkg => {
      pkg.publishConfig.exports = { ...pkg.publishConfig.exports, './locale/*.json': './locale/*.yaml' }
    }))
    expect(r.status).not.toBe(0)
    expect(r.output).toMatch(/entry .*locale\/\*\.yaml/)
  })

  it('给了输出目录时把 tarball 留在那里', () => {
    const cwd = packageCopy()
    const out = join(cwd, 'dist')
    const r = check(cwd, out)
    expect(r.status).toBe(0)
    expect(existsSync(out) ? readdirSync(out) : []).toEqual([`dsh-plastic-memory-${String(realPkg.version)}.tgz`])
  })

  it('files 带进脚本、工作区、指南、基准或点开头的目录时逐个报出', () => {
    const unexpected = ['.hidden/a.md', 'bench/a.js', 'guide/a.md', 'lib/.cache/a.js', 'packages/a/index.js', 'scripts/a.js']
    const r = check(packageCopy(pkg => {
      pkg.files = [...pkg.files as string[], '.hidden', 'bench', 'guide', 'packages', 'scripts']
    }, unexpected))
    expect(r.status).not.toBe(0)
    // 文件清单本身会先打印一遍，只看汇总行之后报出来的；清单由 sort 排，次序随系统语言变，这里不看次序
    const reported = r.output.split(/^tarball: .*\n/m)[1]?.trim().split('\n') ?? []
    expect(reported.at(-1)).toBe('unexpected files in the package')
    expect(reported.slice(0, -1).sort()).toEqual(unexpected)
  })
})
