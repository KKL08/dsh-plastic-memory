import { describe, expect, it } from 'vitest'
import { env, err, ok, SESSION_WS } from '../helpers/gui-command-env.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { executeSearch, renderSearchResult } from '../../src/tools/search.ts'
import { thresholdRaiseWarner } from '../../src/tools/search-budget.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'

// 设置页查检索输出上限（search-output-state）：当场试一次调宿主阈值，交回结果和检索实际用的上限。

const pruner = (thresholdChars: number) => ({ config: Object.freeze({ thresholdChars, headChars: 4096, tailChars: 1024 }) })
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

describe('search-output-state', () => {
  it.each([
    { label: '配置是默认的 7500', configured: 7500, service: pruner(8192), result: 'unneeded', effectiveChars: 7500, threshold: 8192 },
    { label: '配置 12000，调得动', configured: 12_000, service: pruner(8192), result: 'ok', effectiveChars: 12_000, threshold: 12_632 },
    { label: '配置 12000，换不了', configured: 12_000, service: Object.freeze(pruner(8192)), result: 'failed', effectiveChars: 7782, threshold: 8192 },
  ])('$label → $result，给出的上限就是接着一次检索实际用的', async ({ configured, service, result, effectiveChars, threshold }) => {
    const searchOutput = { toolResultPrunerOf: () => service, outputBudget: () => configured }
    const e = env({ searchOutput })
    expect(ok(await e.run({ cmd: 'search-output-state' })).searchOutput).toEqual({ result, effectiveChars })
    expect(service.config.thresholdChars).toBe(threshold)

    for (let i = 0; i < 30; i++) await e.store.put(record({ id: `mem_r${i}`, content: '这是一段用来撑长度的普通说明文字。'.repeat(85) }))
    const host = { contextOf: async () => ({ workspacePath: SESSION_WS, session: { id: 's', lastSeq: 1 } }), toolResultPrunerOf: searchOutput.toolResultPrunerOf }
    const text = renderSearchResult(await executeSearch({ query: '', limit: 30 }, fakeExec(), { store: e.store, registry, host, outputBudget: searchOutput.outputBudget }))
    expect(text).toContain(`本次输出上限 ${effectiveChars} 字`)
  })

  it('没有裁剪服务：不需要调，上限就是配置的', async () => {
    const e = env({ searchOutput: { toolResultPrunerOf: () => undefined, outputBudget: () => 12_000 } })
    expect(ok(await e.run({ cmd: 'search-output-state' })).searchOutput).toEqual({ result: 'unneeded', effectiveChars: 12_000 })
  })

  it('没调成时记一条日志，重复查不再记', async () => {
    const warnings: string[] = []
    const onRaiseFailed = thresholdRaiseWarner({ warn: (message) => { warnings.push(message) } })
    const e = env({ searchOutput: { toolResultPrunerOf: () => Object.freeze(pruner(8192)), outputBudget: () => 12_000, onRaiseFailed } })
    await e.run({ cmd: 'search-output-state' })
    await e.run({ cmd: 'search-output-state' })
    expect(warnings).toHaveLength(1)
  })

  it('没接裁剪服务的读取入口：回 failed', async () => {
    expect(err(await env().run({ cmd: 'search-output-state' })).code).toBe('failed')
  })
})
