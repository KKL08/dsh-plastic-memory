import { describe, expect, it } from 'vitest'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { executeScan } from '../../src/tools/scan.ts'
import { checkupStep, type CheckupStepDeps } from '../../src/tools/dreams-checkup.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { SESSION_WS, allEntries, env, ok, registry, root } from '../helpers/gui-command-env.ts'
import { fakeExec } from '../helpers/exec.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { record } from '../helpers/record.ts'

// 界面手动体检和 memory_scan 两个入口都把梦境开关交给挂账：项目开着记忆梦境时，例外提示直接记成已忽略。
// 自动体检、梦境里的体检两个入口的用例在各自的测试文件里。

const W = { kind: 'workspace' as const, workspacePath: SESSION_WS }
/** 内容检查每批都报 mem_a、mem_b 是例外。 */
const exceptionLlm: SemanticLlm = {
  complete: async () => JSON.stringify({ findings: [{ type: 'exception', memoryIds: ['mem_a', 'mem_b'], summary: '老系统是编码规则的例外', suggestedAction: '处理' }] }),
}
const projectPair = [
  record({ id: 'mem_a', name: '编码', content: '所有服务都用 UTF-8', scope: 'workspace', workspacePath: SESSION_WS }),
  record({ id: 'mem_b', name: '老系统', content: '老系统用 GBK', scope: 'workspace', workspacePath: SESSION_WS }),
]

describe('入口', () => {
  it('界面手动体检：项目开着梦境时，这个项目的例外记成已忽略', async () => {
    const e = env({ llm: exceptionLlm, withDreams: true })
    for (const r of projectPair) await e.store.create(r)
    await e.dreams!.setEnabled(W, true)
    ok(await e.run({ cmd: 'scan', workspacePath: SESSION_WS }))
    const entries = await allEntries(e)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'exception', settled: { verdict: 'dismiss' } })
  })

  it('memory_scan：项目开着梦境时，这个项目的例外记成已忽略', async () => {
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
    const e = createPluginEnv(sidecar, { root, stats: sidecar.recallStats })
    const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
    for (const r of projectPair) await e.store.create(r)
    await dreams.setEnabled(W, true)
    const result = await executeScan({ scope: SESSION_WS }, {
      ...e, dreams, cache: sidecar.scanCache, registry, instructions: noInstructions,
      host: { contextOf: async () => ({ workspacePath: SESSION_WS }), llmOf: () => exceptionLlm },
    }, fakeExec())
    expect(result.kind).toBe('single')
    const entries = (await sidecar.pending.list()).map(([, x]) => x)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'exception', settled: { verdict: 'dismiss' } })
  })

  it('梦境里的体检一步必须接上梦境开关，漏了编译不过', () => {
    const { dreams: _dreams, ...withoutDreams } = {} as CheckupStepDeps['scan']
    // @ts-expect-error 漏接梦境开关
    expect(checkupStep({ scan: withoutDreams }).name).toBe('checkup')
  })
})
