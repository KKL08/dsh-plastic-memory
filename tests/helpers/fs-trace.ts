/**
 * 观察和挂起插件对 node:fs、node:fs/promises 的调用，平时原样透传。
 * 测试文件里要自己挂上，不挂的话 on 和 hold 都不起作用，「没有调用」的断言会空过：
 *   vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))
 *   vi.mock('node:fs', async importOriginal => (await import('../helpers/fs-trace.ts')).traceFs(await importOriginal()))
 *
 * on 期间每次调用记进 calls，形如 `fs/promises.readFile(<路径>)`、`fs.readFileSync(<路径>)`。
 * hold 只管 node:fs/promises，传给它的字符串不带模块前缀，形如 `readFile(<路径>)`；它返回 promise 时，这次调用等 promise 落定再执行。
 */
export const fsTrace = { on: false, calls: [] as string[], hold: undefined as ((call: string) => Promise<void> | undefined) | undefined }

/** 记录异步文件调用，允许用例挂起指定操作。 */
export function tracePromises(actual: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, typeof value === 'function' && /^[a-z]/.test(key)
    ? (...args: unknown[]) => {
      if (fsTrace.on) fsTrace.calls.push(`fs/promises.${key}(${String(args[0])})`)
      const call = () => (value as (...a: unknown[]) => unknown)(...args)
      const held = fsTrace.hold?.(`${key}(${String(args[0])})`)
      return held === undefined ? call() : held.then(call)
    }
    : value]))
}

/** 记录同步和回调式文件调用，原样返回结果。 */
export function traceFs(actual: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, typeof value === 'function' && /^[a-z]/.test(key)
    ? (...args: unknown[]) => { if (fsTrace.on) fsTrace.calls.push(`fs.${key}(${String(args[0])})`); return (value as (...a: unknown[]) => unknown)(...args) }
    : value]))
}
