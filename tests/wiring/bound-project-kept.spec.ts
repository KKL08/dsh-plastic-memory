import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import type { ProjectAttributor } from '../../src/capabilities/project-attribution.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { apply, Config } from '../../src/index.ts'
import { scopeCacheKey, type Scope } from '../../src/scope.ts'
import { executeScan } from '../../src/tools/scan.ts'
import { coreInputs, emptyCapabilities } from '../helpers/core-inputs.ts'
import { fakeExec } from '../helpers/exec.ts'
import { makeTmpRoot, mockCtx, registerPluginCleanup, sidecarAt } from '../helpers/plugin-host.ts'

// 有工作区对照占着的项目键不算已删除：键对应的文件夹不在、记忆根下也没有它的目录时，跟着项目走的数据照样留着。
// 每条用例都放一个没有对照的同样的项目作对照组。

/** 打开后，读工作区对照文件报 I/O 错；文件内容不动。 */
const disk = vi.hoisted(() => ({ failsBindingReads: false }))
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  const readFile = (...args: Parameters<typeof fs.readFile>) => disk.failsBindingReads && /[\\/]workspace-bindings[\\/]/.test(String(args[0]))
    ? Promise.reject(Object.assign(new Error('读盘出错'), { code: 'EIO' }))
    : fs.readFile(...args)
  return { ...fs, readFile }
})
afterEach(() => { disk.failsBindingReads = false })

registerPluginCleanup()

const scopeOf = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })
/** 一个用着 projectKey 的工作区留下的对照；宿主里还有没有这个工作区不影响判断。 */
const bind = (sidecar: ReturnType<typeof sidecarAt>, projectKey: string) => {
  const pair = { projectKey, mainFolder: projectKey }
  return sidecar.workspaceBindings.update('ws-1', () => ({ id: 'ws-1', ...pair, usage: [pair], sessions: [], updatedAt: 1 }))
}

/** 有对照的和没有对照的项目各一个，都有体检留下的数据。folderOf 答项目现在的文件夹，缺省是没有工作区时的答案：键自己。 */
async function scanWorld(folderOf: ProjectAttributor['folderOf'] = async projectKey => projectKey) {
  const dir = await makeTmpRoot()
  const capabilities = emptyCapabilities()
  const core = assembleCore({ ...coreInputs(dir), capabilities: { ...capabilities, attribution: { ...capabilities.attribution, folderOf } } })
  const [bound, gone] = [join(dir, 'bound'), join(dir, 'gone')]
  await bind(core.sidecar, bound)
  for (const [i, key] of [bound, gone].entries()) {
    const id = scopeCacheKey(scopeOf(key))
    await core.sidecar.scanCache.put(id, { id, scannedAt: 1, scope: key, findings: [], isTrackedByCheckups: true })
    core.incremental.checkupCache.write(key, { key: 'k', checkedAt: 1, members: [[JSON.stringify([key, 'mem_p']), 'fp']], result: [] })
    await core.sidecar.pending.put(`pd_${i}`, {
      id: `pd_${i}`, kind: 'rule-conflict', memoryIds: ['mem_p'], workspaces: [key], summary: '和规则不一致', firstSeenAt: 1,
      baselineRef: '注释用英文', baselineTarget: { layer: 'global', file: 'AGENTS.md', ruleId: ruleId('注释用英文') },
    })
  }
  expect((await core.sidecar.pending.list()).map(([id]) => id)).toEqual(['pd_0', 'pd_1'])
  return {
    bound, gone,
    checkup: () => executeScan({ scope: 'all' }, core.toolDeps.scan, fakeExec()),
    kept: async () => ({
      caches: (await core.sidecar.scanCache.list()).map(([, entry]) => entry.scope).filter(scope => scope !== 'global').sort(),
      rounds: core.incremental.checkupCache.rounds()?.sort(),
      conflicts: (await core.sidecar.pending.list()).map(([id]) => id),
    }),
    close: async () => { for (const { run } of [...core.cleanups].reverse()) await run() },
  }
}

it('全库体检收尾：语义缓存、内容检查的结论、规则条冲突都留着', async () => {
  const { bound, checkup, kept, close } = await scanWorld()
  await checkup()
  expect(await kept()).toEqual({ caches: [bound], rounds: [bound], conflicts: ['pd_0'] })
  await close()
})

it('全库体检收尾时有对照读不出：分不清哪个项目还有工作区在用，一样都不清；读得出之后照常清', async () => {
  const { bound, gone, checkup, kept, close } = await scanWorld()
  disk.failsBindingReads = true
  await checkup()
  expect(await kept()).toEqual({ caches: [bound, gone], rounds: [bound, gone], conflicts: ['pd_0', 'pd_1'] })
  disk.failsBindingReads = false
  await checkup()
  expect(await kept()).toEqual({ caches: [bound], rounds: [bound], conflicts: ['pd_0'] })
  await close()
})

it('全库体检收尾时答不出项目现在的文件夹：没有对照的也不清', async () => {
  const { bound, gone, checkup, kept, close } = await scanWorld(async () => undefined)
  await checkup()
  expect(await kept()).toEqual({ caches: [bound, gone], rounds: [bound, gone], conflicts: ['pd_0', 'pd_1'] })
  await close()
})

/** 同上，跟着项目走的是体检记录和自动体检设置；清理在刷新视图时做。 */
async function viewWorld() {
  const dir = await makeTmpRoot()
  const memoryRoot = join(dir, 'memories')
  const commands: Array<{ handler(call: object): Promise<{ text?: string }> }> = []
  const ctx = mockCtx({ commands: { register: def => { commands.push(def as never); return () => {} } } })
  await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
  const sidecar = sidecarAt(memoryRoot)
  const [bound, gone] = [join(dir, 'bound'), join(dir, 'gone')]
  await bind(sidecar, bound)
  for (const key of [bound, gone]) {
    await sidecar.autoCheckups.put(key, { id: key, frequency: 1 })
    await sidecar.checkups.put(key, { id: key, completed: { startedAt: 1, completedAt: 2, by: 'manual' } } as never)
  }
  expect(await sidecar.checkups.list()).toHaveLength(2)
  return {
    bound, gone,
    refresh: async () => {
      const { text } = await commands[0]!.handler({ rawInput: ' refresh-views', agent: { session: { header: { id: 'sess-x' }, seq: 1 } } })
      expect(JSON.parse(text!)).toEqual({ ok: true, cmd: 'refresh-views', memoryRoot })
    },
    kept: async () => ({
      settings: (await sidecar.autoCheckups.list()).map(([key]) => key).sort(),
      checkups: (await sidecar.checkups.list()).map(([key]) => key).sort(),
    }),
  }
}

it('刷新视图：体检记录和自动体检设置都留着', async () => {
  const { bound, refresh, kept } = await viewWorld()
  await refresh()
  expect(await kept()).toEqual({ settings: [bound], checkups: [bound] })
})

it('刷新视图时有对照读不出：体检记录和自动体检设置都不清；读得出之后再刷新，有对照的仍在', async () => {
  const { bound, gone, refresh, kept } = await viewWorld()
  disk.failsBindingReads = true
  await refresh()
  expect(await kept()).toEqual({ settings: [bound, gone], checkups: [bound, gone] })
  disk.failsBindingReads = false
  await refresh()
  expect(await kept()).toEqual({ settings: [bound], checkups: [bound] })
})
