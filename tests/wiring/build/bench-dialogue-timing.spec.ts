import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'

it.each([true, false])('计时替换匹配为 %s 时，命中记录耗时，未命中明确报错退出', async matches => {
  const script = await readFile(new URL('../../../scripts/bench-dialogue.ts', import.meta.url), 'utf8')
  // 直接执行脚本内的加载钩子，避免为验证替换而启动整套基准。
  const hook = runInNewContext(script.match(/const timingHook = (`[\s\S]*?(?<!\\)`)\n/u)![1]!) as string
  const root = await mkdtemp(join(tmpdir(), 'timing-'))
  try {
    const directory = join(root, 'src', 'search')
    await mkdir(directory, { recursive: true })
    const module = join(directory, 'dialogue-windows.ts')
    await writeFile(module, matches ? 'export function buildWindows(input: unknown) { return input }' : 'export function\nbuildWindows(input: unknown) { return input }')
    const code = `let calls = 0;
Reflect.set(globalThis, Symbol.for('dialogue.bench.windowTime'), ms => { if (Number.isFinite(ms) && ms >= 0) calls++ });
const { buildWindows } = await import(${JSON.stringify(pathToFileURL(module).href)});
console.log(JSON.stringify({ value: buildWindows(7), calls }));`
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), '--input-type=module', '-e', code], { encoding: 'utf8' })
    if (matches) {
      expect(result.status, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({ value: 7, calls: 1 })
    } else {
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('buildWindows 计时替换未命中')
      expect(result.stdout).toBe('')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
