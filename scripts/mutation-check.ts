// pnpm test:mutants 跑整份清单，也可以在后面列出要跑的 id。
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import type { Reporter } from 'vitest/reporters'
import { mutations } from './mutations.ts'
import type { Mutation } from './mutations.ts'

/** 原文没有唯一匹配时返回 undefined，避免代码改动后误改另一处。 */
export function replaceOnce(source: string, before: string, after: string): string | undefined {
  const at = source.indexOf(before)
  if (at < 0 || at !== source.lastIndexOf(before)) return undefined
  return source.replace(before, () => after)
}

interface Report {
  // 失败时保留全部错误类型，避免同一用例里另有异常也算断言拦住。
  cases: Record<string, 'passed' | 'skipped' | 'duplicate' | readonly (string | undefined)[]>
  error?: string
}

function problem(report: Report, expected: string[]) {
  if (report.error) return report.error
  for (const name of expected) {
    const state = report.cases[name]
    if (!state) return '用例没找到：' + name
    if (state === 'skipped') return '用例未执行：' + name
    if (state === 'duplicate') return '用例重名：' + name
    if (state === 'passed') continue
    if (state.includes('TimeoutError')) return '超时：' + name
    if (!state.length || state.some(type => type !== 'AssertionError')) return '用例异常：' + name
  }
}

function failures(report: Report) {
  return Object.keys(report.cases).filter(name => Array.isArray(report.cases[name]))
}

/** 对照原样结果，逐个核对点名的用例。run 只在副本里写入替换后的全文。 */
export async function checkMutation(change: Pick<Mutation, 'before' | 'after' | 'tests'>, source: string, baseline: Report, run: (text: string) => Promise<Report>) {
  const text = replaceOnce(source, change.before, change.after)
  if (text === undefined) return { status: '清单过期' }
  const expected = Object.entries(change.tests).flatMap(([file, names]) => names.map(name => file + ' > ' + name))
  const failed = failures(baseline).filter(name => Object.keys(change.tests).some(file => name.startsWith(file + ' > ')))
  if (failed.length) return { status: '原样就是红的', detail: failed.join('、') }
  const issue = problem(baseline, expected)
  if (issue) return { status: '跑不成', detail: issue }
  const report = await run(text)
  const extra = failures(report).filter(name => !expected.includes(name))
  const error = problem(report, expected)
  if (error) return { status: '跑不成', detail: error, extra }
  const missed = expected.filter(name => report.cases[name] === 'passed')
  return missed.length ? { status: '没拦住', detail: missed.join('、'), extra } : { status: '拦住了', extra }
}

// 子进程把结果留在副本里，按错误类型区分断言失败和执行异常，避免从终端输出猜原因。
const reportFile = 'mutation-result.json'

/** 记录用例全名和失败原因。收集失败、未捕获异常和超时都不能证明测试拦住了改动，重名的用例分不清是哪一条。 */
export function reportOf(...[modules, errors]: Parameters<NonNullable<Reporter['onTestRunEnd']>>): Report {
  const report: Report = { cases: {} }
  if (errors.length) report.error = errors[0].message
  for (const mod of modules) {
    const file = relative(process.cwd(), mod.moduleId).split(sep).join('/')
    for (const suite of [mod, ...mod.children.allSuites()]) {
      const [error] = suite.errors()
      if (error) report.error = (/Transform failed|SyntaxError/.test(error.message) ? '编译错：' : '') + file + ' ' + error.message
    }
    for (const test of mod.children.allTests()) {
      const name = file + ' > ' + test.fullName
      const result = test.result()
      if (name in report.cases) {
        report.cases[name] = 'duplicate'
      } else if (result.state === 'failed') {
        report.cases[name] = result.errors.map(e => /^(Test|Hook) timed out in /.test(e.message) ? 'TimeoutError' : e.name)
      } else {
        report.cases[name] = result.state === 'passed' ? 'passed' : 'skipped'
      }
    }
  }
  return report
}

export default class MutationReporter implements Reporter {
  onTestRunEnd(...args: Parameters<NonNullable<Reporter['onTestRunEnd']>>) {
    writeFileSync(reportFile, JSON.stringify(reportOf(...args)))
  }
}

function elapsed(start: number) {
  return ((performance.now() - start) / 1000).toFixed(1) + ' 秒'
}

async function main(ids: string[]) {
  const selected = ids.length ? ids.map(id => {
    const item = mutations.find(m => m.id === id)
    if (!item) throw new Error('清单里没有这一项：' + id)
    return item
  }) : mutations
  const start = performance.now()
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pm-mutants-')))
  const cwd = join(root, 'project')
  let child: ReturnType<typeof spawn> | undefined
  let interrupted = false
  function stop() {
    interrupted = true
    process.exitCode = 130
    child?.kill()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  async function run(files: string[]): Promise<Report> {
    const output = join(cwd, reportFile)
    rmSync(output, { force: true })
    child = spawn(process.execPath, [
      'node_modules/vitest/vitest.mjs', 'run', '--minWorkers=1', '--maxWorkers=2',
      // 缺省的加载方式会往 node_modules 里写临时配置，副本里那是指向工作区的链接。
      '--no-cache', '--configLoader=runner', '--reporter=./scripts/mutation-check.ts', ...files,
      // 随机序列每条只跑一轮：点名的都是固定场景，不受轮数影响。
    ], { cwd, env: { ...process.env, PM_INTERLEAVE_RUNS: '1', TMPDIR: root, TMP: root, TEMP: root }, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const [code] = await once(child, 'close')
    child = undefined
    if (!existsSync(output)) return { cases: {}, error: stderr || '测试没有生成报告' }
    const report: Report = JSON.parse(readFileSync(output, 'utf8'))
    if (code !== 0 && !failures(report).length) report.error ??= stderr || '测试进程异常退出'
    return report
  }

  try {
    for (const path of ['src', 'client', 'tests', 'scripts', 'locale', 'package.json', 'tsconfig.json', 'vitest.config.ts']) {
      cpSync(path, join(cwd, path), { recursive: true })
    }
    symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'junction')
    const files = [...new Set(selected.flatMap(item => Object.keys(item.tests)))]
    const baselineStart = performance.now()
    const baseline = await run(files)
    if (interrupted) return
    console.log(`原样基线：${files.length} 个文件，耗时 ${elapsed(baselineStart)}`)
    let caught = 0
    for (const item of selected) {
      const itemStart = performance.now()
      const file = join(cwd, item.file)
      const source = existsSync(file) ? readFileSync(file, 'utf8') : ''
      const result = await checkMutation(item, source, baseline, async text => {
        writeFileSync(file, text)
        try {
          return await run(Object.keys(item.tests))
        } finally {
          writeFileSync(file, source)
        }
      })
      if (interrupted) return
      console.log(`[${result.status}] ${item.id}  ${item.description}（${elapsed(itemStart)}）`)
      if (result.detail) console.log('  ' + result.detail)
      for (const name of result.extra ?? []) console.log('  额外失败：' + name)
      if (result.status === '拦住了') caught++
    }
    console.log(`拦住了 ${caught}/${selected.length}，耗时 ${elapsed(start)}`)
    if (caught !== selected.length) process.exitCode = 1
  } finally {
    rmSync(root, { recursive: true, force: true })
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (import.meta.main) await main(process.argv.slice(2))
