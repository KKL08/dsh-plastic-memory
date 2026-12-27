// pnpm test:suggest [文件…] 只列开发时建议先跑的测试，提交前仍跑全量。
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

/** 只补测试源码里没有完整路径的输入，路径相对仓库根目录。以斜杠结尾的是整个目录。 */
export const relations: [test: string, reason: string, paths: string[]][] = [
  ['tests/storage/topic-members.spec.ts', '按模块名拼出源码路径', ['src/snapshot.ts', 'src/search/topic-context.ts', 'src/tools/search.ts']],
  ['tests/wiring/build/package-icon.spec.ts', '按语言读取元数据，再按详情字段读取文档', ['locale/en.json', 'locale/zh.json', 'locale/detail.en.md', 'locale/detail.zh.md']],
  ['tests/wiring/build/import-direction.spec.ts', '扫描全部源码的引用方向', ['src/', 'client/']],
  ['tests/storage/rename-file.spec.ts', '扫描全部源码里的改名调用', ['src/']],
  ['tests/wiring/build/client-factory.spec.ts', '构建整个客户端，连带它用到的公共源码', ['client/', 'src/']],
  ['client/styles.spec.ts', '扫描客户端源码里的样式写法', ['client/']],
  ['tests/wiring/harness/host-isolation.spec.ts', '扫描测试和脚本里的宿主凭据用法', ['scripts/', 'tests/']],
  ['tests/wiring/harness/home-guard.spec.ts', '另起进程加载插件入口', ['src/index.ts', 'src/hosts/dsh/apply.ts']],
  ['tests/wiring/harness/test-isolation.spec.ts', '按名字拼出要检查的测试', ['tests/storage/state-change-recovery.spec.ts', 'tests/storage/op-recovery-edges.spec.ts']],
  ['tests/wiring/beta5-upgrade.spec.ts', '读取旧版夹具目录', ['tests/fixtures/beta5-upgrade/']],
]

/** 同时查仓库路径和相对引用。注释里提到的文件也算，子进程只追一跳。 */
export function directTests(paths: string[], tests: string[]) {
  const direct = new Map(paths.map(path => [path, new Set<string>()]))
  function references(file: string) {
    const source = readFileSync(file, 'utf8')
    const local = new Set<string>()
    for (const [, path] of source.matchAll(/['"`](\.\.?\/[^'"`\r\n]+)['"`]/g)) local.add(join(dirname(file), path))
    return (path: string) => source.includes(path) || local.has(path)
  }
  const workerRefs = globSync('tests/helpers/*-worker.ts').map(file => ({ file, mentions: references(file) }))
  for (const test of tests) {
    const mentions = references(test)
    const children = workerRefs.filter(worker => mentions(worker.file))
    for (const [path, matches] of direct) {
      if (test === path || mentions(path) || children.some(worker => worker.mentions(path))) matches.add(test)
    }
  }
  for (const [test, , inputs] of relations) {
    if (!tests.includes(test)) continue
    for (const [path, matches] of direct) {
      if (inputs.some(input => input.endsWith('/') ? path.startsWith(input) : path === input)) matches.add(test)
    }
  }
  return direct
}

/** 解析以空字符分隔的差异和未跟踪文件，重命名保留两端的补测关系。 */
export function changes(diff: string, untracked: string) {
  const paths = new Set<string>()
  const notes: string[] = []
  const fields = diff.split('\0')
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++]
    const path = fields[i++]
    paths.add(path)
    if (status.startsWith('R')) {
      const next = fields[i++]
      paths.add(next)
      notes.push('重命名：' + path + ' → ' + next)
    }
    if (status === 'D' || status.startsWith('R')) notes.push('已删除（只能查到源码里直接提到它的测试）：' + path)
  }
  for (const path of untracked.split('\0').filter(Boolean)) {
    paths.add(path)
    notes.push('未跟踪：' + path)
  }
  return { paths: [...paths], notes }
}

/** 跨路径合并来源，直接用到的优先，每个测试只列一次。 */
export function suggest(related: string[], unmatched: string[], direct: Map<string, Set<string>>) {
  const first = new Set([...direct.values()].flatMap(tests => [...tests]))
  const rest = [...new Set(related)].filter(test => !first.has(test)).sort()
  return [
    '直接用到这些文件的测试（' + first.size + '）',
    ...[...first].sort(),
    '其余间接相关的（' + rest.length + '）',
    ...rest,
    ...unmatched.map(path => '未选到测试：' + path).sort(),
  ]
}

// 公共配置和各项目的 setup 在测试文件导入前生效，setup 引用的文件也算。
export const fullSuite = new Set([
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'vitest.config.ts',
  'tsconfig.json', 'tsconfig.build.json', 'client/tsconfig.json', 'client/test-setup.ts',
  'tests/home-guard.ts', 'tests/home-guard.setup.ts', 'tests/dsh-home.setup.ts',
  'tests/shift-clock.setup.ts', 'tests/ci-timing.setup.ts',
  'tests/helpers/remove-tree.ts', 'client/gateway.fake.ts',
])

function inputs(args: string[]) {
  if (args.length) {
    const paths = [...new Set(args.map(path => relative(process.cwd(), resolve(path))))]
    return { paths, notes: paths.filter(path => !existsSync(path)).map(path => '已删除或不存在：' + path) }
  }
  const diff = spawnSync('git', ['diff', '--name-status', '-z', '-M', '--merge-base', 'origin/main', '--'], { encoding: 'utf8' })
  if (diff.error) throw diff.error
  if (diff.status !== 0) {
    console.error('无法获取相对 origin/main 的改动：' + diff.stderr.trim())
    process.exit(1)
  }
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' })
  return changes(diff.stdout, untracked)
}

async function main(args: string[]) {
  const { paths, notes } = inputs(args)
  for (const note of notes) console.log(note)
  if (!paths.length) return console.log('从与 origin/main 的分叉点起没有改动')
  const common = paths.filter(path => fullSuite.has(path))
  if (common.length) return console.log('建议跑全量：' + common.join('、'))

  const { createVitest } = await import('vitest/node')
  const ctx = await createVitest('test', { watch: false, run: true, cache: false, maxWorkers: 2 })
  try {
    const tests = await ctx.globTestSpecifications()
    const direct = directTests(paths, tests.map(spec => relative(process.cwd(), spec.moduleId)))
    const query = async (targets: string[]) => {
      ctx.config.related = targets.map(path => resolve(path))
      return (await ctx.getRelevantTestSpecifications()).map(spec => relative(process.cwd(), spec.moduleId))
    }
    let related: string[] = []
    let unmatched = paths.filter(path => !direct.get(path)!.size)
    let failure: string | undefined
    try {
      // 每查一次都要重走全部测试的依赖，所以合起来查，只有源码里没人提到的路径再逐个查。
      related = await query(paths)
      if (related.length) {
        const missed: string[] = []
        for (const path of unmatched) if (!(await query([path])).length) missed.push(path)
        unmatched = missed
      }
    } catch (error) {
      // 多半是源码写到一半解析不了。直接用到的仍然列出来，退出码非零表示不完整。
      failure = error instanceof Error ? error.message : String(error)
      process.exitCode = 1
    }
    console.log('建议先跑以下测试，提交前仍跑全量')
    for (const line of suggest(related, unmatched, direct)) console.log(line)
    if (failure) console.error('依赖图没建成，间接相关的没查到：' + failure)
    else console.log('测试另起的子进程只追一层，更深的依赖不在清单里')
  } finally {
    await ctx.close()
  }
}

if (import.meta.main) await main(process.argv.slice(2))
