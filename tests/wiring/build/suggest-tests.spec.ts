import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { changes, directTests, fullSuite, relations, suggest } from '../../../scripts/suggest-tests.ts'

it('补测表里的测试和输入都存在，每行说明为什么扫不到', () => {
  for (const [test, reason, paths] of relations) {
    expect(reason.trim()).not.toBe('')
    for (const path of [test, ...paths]) expect(existsSync(path), path).toBe(true)
  }
})

it('改到测试配置、setup 或 setup 引用的文件，都建议跑全量', () => {
  const setups = [...readFileSync('vitest.config.ts', 'utf8').matchAll(/'((?:tests|client)\/[^'*]+\.ts)'/g)].map(m => m[1])
  expect(setups).toContain('tests/home-guard.setup.ts')
  for (const setup of setups) {
    expect(fullSuite, setup).toContain(setup)
    for (const [, path] of readFileSync(setup, 'utf8').matchAll(/^import .*'(\.[^']+)'/gm)) expect(fullSuite, path).toContain(join(dirname(setup), path))
  }
  for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'client/tsconfig.json']) expect(fullSuite).toContain(path)
})

it('文档、子进程依赖和拼接出来的路径都能找到直接使用它们的测试', () => {
  const cases: [string, string[]][] = [
    ['wiring/contracts/conflict-action-names', ['CHANGELOG.md', 'guide/configuration.md']],
    ['tools/related-recheck', ['guide/configuration.md']],
    ['wiring/config', ['guide/configuration.md']],
    ['storage/retention-days', ['guide/configuration.md']],
    ['gui/auto-checkup-two-process', ['src/gui/auto-checkup.ts', 'src/governance/host-llm.ts', 'src/gui/view-writer.ts']],
    ['storage/topic-members', ['src/snapshot.ts', 'src/search/topic-context.ts', 'src/tools/search.ts']],
    ['wiring/build/package-icon', ['assets/icon.svg', 'locale/en.json', 'locale/zh.json', 'locale/detail.en.md', 'locale/detail.zh.md', 'scripts/publish-shape.cjs']],
    ['storage/rename-file', ['src/session-id.ts']],
    ['wiring/build/import-direction', ['src/session-id.ts', 'client/nav.ts', 'src/还没有的文件.ts']],
    ['wiring/harness/host-isolation', ['scripts/suggest-tests.ts']],
    ['wiring/harness/home-guard', ['src/index.ts']],
    ['wiring/harness/test-isolation', ['tests/storage/op-recovery-edges.spec.ts']],
    ['wiring/beta5-upgrade', ['tests/fixtures/beta5-upgrade/kv.json']],
    ['wiring/build/client-factory', ['client/nav.ts', 'src/scope.ts', 'scripts/build-client.ts']],
    ['governance/instruction-rule-blocks', ['tests/fixtures/split-rules-before.json']],
  ]
  for (const [name, paths] of cases) {
    const test = 'tests/' + name + '.spec.ts'
    const direct = directTests(paths, [test])
    for (const path of paths) expect(direct.get(path), path).toContain(test)
  }
  expect(directTests(['client/nav.ts'], ['client/styles.spec.ts']).get('client/nav.ts')).toContain('client/styles.spec.ts')
})

it('直接用到的测试排在前面，两段各自去重排序，未命中路径单列', () => {
  const factory = 'tests/wiring/build/client-factory.spec.ts'
  const direct = directTests(['scripts/build-client.ts', 'client/index.tsx', 'CHANGELOG.md'], [factory, 'tests/wiring/contracts/conflict-action-names.spec.ts'])
  expect(suggest(['tests/z.spec.ts', factory, 'tests/a.spec.ts', 'tests/z.spec.ts'], ['无关 文件'], direct)).toEqual([
    '直接用到这些文件的测试（2）',
    factory,
    'tests/wiring/contracts/conflict-action-names.spec.ts',
    '其余间接相关的（2）',
    'tests/a.spec.ts',
    'tests/z.spec.ts',
    '未选到测试：无关 文件',
  ])
})

const gone = (path: string) => '已删除（只能查到源码里直接提到它的测试）：' + path

it('重命名同时检查旧路径和新路径，保留空格并区分删除和未跟踪', () => {
  expect(changes('R100\0旧 名\0新 名\0D\0删除\0M\0修改\0A\0新增\0', '未 跟踪\0')).toEqual({
    paths: ['旧 名', '新 名', '删除', '修改', '新增', '未 跟踪'],
    notes: ['重命名：旧 名 → 新 名', gone('旧 名'), gone('删除'), '未跟踪：未 跟踪'],
  })
})

function repository() {
  const cwd = mkdtempSync(join(tmpdir(), 'suggest-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  // git 在 rebase 和提交钩子里会导出 GIT_DIR 等变量，带着它们，下面的命令会改到正在开发的仓库。
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve('scripts/suggest-tests.ts'), ...args], { cwd, env, encoding: 'utf8' })
  git('init', '-q')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  const commit = (message: string, ...parents: string[]) =>
    git('commit-tree', git('write-tree'), '-m', message, ...parents.flatMap(parent => ['-p', parent]))
  function baseline() {
    const base = commit('共同起点')
    git('update-ref', 'HEAD', base)
    git('update-ref', 'refs/remotes/origin/main', base)
    return base
  }
  return { cwd, git, run, commit, baseline }
}

it('缺少基线时报错，空差异和公共配置变动各有提示', () => {
  const { cwd, git, run, baseline, commit } = repository()
  expect(run('vitest.config.ts')).toMatchObject({ status: 0, stdout: expect.stringContaining('建议跑全量：vitest.config.ts') })
  expect(run('tests/home-guard.setup.ts')).toMatchObject({ status: 0, stdout: expect.stringContaining('建议跑全量：tests/home-guard.setup.ts') })
  expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('无法获取相对 origin/main 的改动') })
  baseline()
  expect(run()).toMatchObject({ status: 0, stdout: expect.stringContaining('没有改动') })
  git('update-ref', 'refs/remotes/origin/main', commit('没有共同祖先'))
  expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('无法获取相对 origin/main 的改动') })
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  writeFileSync(join(cwd, 'package.json'), '{}')
  writeFileSync(join(cwd, '新 文件'), '')
  const result = run()
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('未跟踪：新 文件')
  expect(result.stdout).toContain('建议跑全量')
})

it('改名和删除仍按旧路径补测，原生查询只列出引用新文件的测试', () => {
  const { cwd, git, run, baseline } = repository()
  writeFileSync(join(cwd, 'CHANGELOG.md'), '旧内容')
  writeFileSync(join(cwd, 'README.md'), '说明')
  writeFileSync(join(cwd, 'source.ts'), 'export const value = 1')
  writeFileSync(join(cwd, 'related.spec.ts'), "import { value } from './source.ts'\nthrow new Error(String(value))")
  writeFileSync(join(cwd, 'other.spec.ts'), "throw new Error('只列文件')")
  mkdirSync(join(cwd, 'tests'))
  writeFileSync(join(cwd, 'tests/changelog.spec.ts'), "read('CHANGELOG.md')")
  writeFileSync(join(cwd, 'tests/readme.spec.ts'), "read('README.md')")
  git('add', 'CHANGELOG.md', 'README.md', 'related.spec.ts', 'other.spec.ts', 'tests')
  baseline()
  git('mv', 'CHANGELOG.md', '新 文件.md')
  rmSync(join(cwd, 'README.md'))
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('重命名：CHANGELOG.md → 新 文件.md')
  expect(result.stdout).toContain(gone('README.md'))
  expect(result.stdout).toContain('未跟踪：source.ts')
  expect(result.stdout).toContain('related.spec.ts')
  expect(result.stdout).not.toContain('other.spec.ts')
  expect(result.stdout).toContain('tests/changelog.spec.ts')
  expect(result.stdout).toContain('tests/readme.spec.ts')
  expect(result.stdout).toContain('未选到测试：新 文件.md')
  const explicit = run('./source.ts')
  expect(explicit.status, explicit.stderr).toBe(0)
  expect(explicit.stdout.trim().split('\n').slice(1, -1)).toEqual([
    '直接用到这些文件的测试（1）', 'related.spec.ts', '其余间接相关的（0）',
  ])
})

it('分支落后时只列分叉后的提交、暂存、未暂存和未跟踪改动', () => {
  const { cwd, git, run, baseline, commit } = repository()
  writeFileSync(join(cwd, '本地.md'), '原文')
  git('add', '本地.md')
  const base = baseline()
  writeFileSync(join(cwd, '主线.md'), '主线')
  git('add', '主线.md')
  git('update-ref', 'refs/remotes/origin/main', commit('主线前进', base))
  git('read-tree', base)
  rmSync(join(cwd, '主线.md'))
  writeFileSync(join(cwd, '分支.md'), '分支')
  git('add', '分支.md')
  git('update-ref', 'HEAD', commit('本分支提交', base))
  writeFileSync(join(cwd, '暂存.md'), '暂存')
  git('add', '暂存.md')
  writeFileSync(join(cwd, '本地.md'), '修改')
  writeFileSync(join(cwd, '未跟踪.md'), '新增')
  writeFileSync(join(cwd, '.git/info/exclude'), '忽略.md')
  writeFileSync(join(cwd, '忽略.md'), '本机文件')
  const result = run()
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).not.toContain('主线.md')
  expect(result.stdout).not.toContain('忽略.md')
  for (const path of ['分支.md', '暂存.md', '本地.md', '未跟踪.md']) expect(result.stdout).toContain('未选到测试：' + path)
})

it('测试自己和相对路径引用排在前面，经过普通模块的引用排在后面', () => {
  const { cwd, run } = repository()
  mkdirSync(join(cwd, 'nested'))
  writeFileSync(join(cwd, 'inner.ts'), 'export const value = 1')
  writeFileSync(join(cwd, 'value.ts'), "export { value } from './inner.ts'")
  writeFileSync(join(cwd, 'bridge.ts'), "export { value } from './value.ts'")
  writeFileSync(join(cwd, 'nested/direct.spec.ts'), "import { value } from '../value.ts'\nthrow value")
  writeFileSync(join(cwd, 'indirect.spec.ts'), "import { value } from './bridge.ts'\nthrow value")
  mkdirSync(join(cwd, 'tests/helpers'), { recursive: true })
  mkdirSync(join(cwd, 'tests/fixtures'))
  writeFileSync(join(cwd, 'tests/fixtures/input.txt'), '夹具')
  writeFileSync(join(cwd, 'tests/helpers/read-worker.ts'), "readFile(new URL('../fixtures/./input.txt', import.meta.url))")
  writeFileSync(join(cwd, 'nested/child.spec.ts'), "spawn('node', ['tests/helpers/read-worker.ts'])")
  writeFileSync(join(cwd, 'self.spec.ts'), "throw new Error('只列文件')")
  const result = run('value.ts', 'inner.ts', 'self.spec.ts', 'tests/fixtures/input.txt')
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout.trim().split('\n').slice(1, -1)).toEqual([
    '直接用到这些文件的测试（3）',
    'nested/child.spec.ts',
    'nested/direct.spec.ts',
    'self.spec.ts',
    '其余间接相关的（1）',
    'indirect.spec.ts',
  ])
})

it('源码写到一半解析不了：照样列出直接用到的测试，说明哪里有错，退出码非零', () => {
  const { cwd, run } = repository()
  writeFileSync(join(cwd, 'broken.ts'), 'const = ;')
  writeFileSync(join(cwd, 'broken.spec.ts'), "import './broken.ts'")
  const result = run('broken.ts')
  expect(result.status).toBe(1)
  expect(result.stdout).toContain('broken.spec.ts')
  expect(result.stderr).toContain('依赖图没建成')
  expect(result.stderr).toContain('broken.ts')
  expect(result.stderr).not.toMatch(/^\s+at /m)
})

it('外面带着 GIT_DIR 跑时，临时仓库的命令不碰那个仓库', () => {
  const outer = repository()
  outer.baseline()
  const snapshot = () => ['HEAD', 'config'].map(name => readFileSync(join(outer.cwd, '.git', name), 'utf8')) + outer.git('for-each-ref')
  const before = snapshot()
  vi.stubEnv('GIT_DIR', join(outer.cwd, '.git'))
  onTestFinished(() => { vi.unstubAllEnvs() })
  const inner = repository()
  inner.baseline()
  expect(existsSync(join(inner.cwd, '.git'))).toBe(true)
  expect(snapshot()).toBe(before)
})
