import { readdir } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import { HISTORY_STEP } from '../../src/commit-change.ts'
import * as opSteps from '../../src/governance/op-steps.ts'
import { executeSearch } from '../../src/tools/search.ts'
import { confirmDefinition } from '../../src/tool-defs/confirm.ts'
import { forgetDefinition } from '../../src/tool-defs/forget.ts'
import { promoteDefinition } from '../../src/tool-defs/promote.ts'
import { saveDefinition } from '../../src/tool-defs/save.ts'
import { searchDefinition } from '../../src/tool-defs/search.ts'
import { snapshotDefinition } from '../../src/tool-defs/snapshot.ts'
import { sourceDefinition } from '../../src/tool-defs/source.ts'
import { bareInputs, coreInputs } from '../helpers/core-inputs.ts'
import { makeTmpRoot, registerPluginCleanup, seedMemory } from '../helpers/plugin-host.ts'

// 核心装配不认识宿主：这里只给它临时目录、一份固定的设置和什么都给不出的能力。

registerPluginCleanup()

const STEP_KINDS = [HISTORY_STEP, ...Object.entries(opSteps).filter(([name]) => name.endsWith('_STEP')).map(([, kind]) => kind as string)]

it('装配返回时，中断后要补做的十二种步骤都已登记', async () => {
  const core = assembleCore(coreInputs(await makeTmpRoot()))
  expect(STEP_KINDS).toHaveLength(12)
  expect(STEP_KINDS.filter(kind => !core.store.hasStep(kind))).toEqual([])
})

it('没有任何宿主对象也能装配：建的时候不碰磁盘，建完能查到记忆，清理函数都能跑完', async () => {
  const dir = await makeTmpRoot()
  const inputs = coreInputs(dir)
  const core = assembleCore(inputs)
  expect(await readdir(dir)).toEqual([])
  const { memoryRoot } = inputs.environment
  await seedMemory(memoryRoot)
  expect(await executeSearch({ query: 'mem_seed' }, {}, core.toolDeps.search)).toMatchObject({ hits: [{ id: 'mem_seed' }] })
  for (const { run } of [...core.cleanups].reverse()) await run()
})

it('没有原话来源、没有指令文件的宿主：保存、检索、出处、遗忘、快照、裁决、提升都走得通，设置里开着原话也不建库', async () => {
  const dir = await makeTmpRoot()
  const inputs = bareInputs(dir)
  const core = assembleCore(inputs)
  expect([core.dialogueStore, core.dialogueCatchup, core.agentsMd, core.toolDeps.search.dialogue]).toEqual([undefined, undefined, undefined, undefined])
  const { toolDeps } = core
  const save = async (name: string, content: string) => {
    const saved = await saveDefinition(toolDeps.save, { allowSubagent: () => true, allowMessageRef: false })
      .execute({ action: 'create', name, type: 'knowledge', scope: 'workspace', content, summary: name, sourceMode: 'agent-inferred' } as never, {})
    if (saved.kind !== 'saved') throw new Error(JSON.stringify(saved))
    return saved.record.id
  }
  const left = await save('打包方式', '发布前先跑一遍完整构建。')
  const right = await save('会议室', '周三下午的会在三楼小会议室开。')

  const search = searchDefinition(toolDeps.search)
  expect(await search.execute({ query: '构建' }, {})).toMatchObject({ hits: [{ id: left }] })
  // 设置里写着两者都查：这个宿主没有原话，照只查记忆处理
  expect(inputs.settings.search.source.get()).toBe('both')
  expect(await search.execute({ query: '构建', source: 'both' }, {})).toMatchObject({ hits: [{ id: left }], pathNote: expect.any(String) })
  expect(await sourceDefinition(toolDeps.source).execute({ memoryId: left }, {})).toMatchObject({ kind: expect.any(String) })

  await forgetDefinition(toolDeps.forget).execute({ ids: [left], reason: '不用了' } as never, {})
  expect((await core.store.get(left, { workspacePath: '/projects/demo' }))?.status).toBe('deleted')
  const snapshot = snapshotDefinition(toolDeps.snapshot)
  const listed = await snapshot.execute({ action: 'list' }, {})
  if (listed.kind !== 'listed') throw new Error(listed.kind)
  expect(await snapshot.execute({ action: 'restore', snapshotId: listed.snapshots[0]!.id }, {})).toMatchObject({ kind: 'restored', restored: [left] })

  const { entry } = await core.decisions.upsert({ memoryIds: [left, right], workspaces: ['/projects/demo', '/projects/demo'], summary: '矛盾' }, Date.now())
  expect(await confirmDefinition(toolDeps.confirm).execute({ action: 'resolve', decisionId: entry.id, verdict: 'keep-left' } as never, {})).toMatchObject({ kind: 'resolved' })
  expect((await core.store.get(right, { workspacePath: '/projects/demo' }))?.status).toBe('deleted')

  // 没有指令文件可写：记忆原样留在项目里
  const promote = promoteDefinition(toolDeps.promote)
  const count = (await core.snapshots.list()).length
  expect(await promote.execute({ ids: [left], target: 'agents-md' }, {})).toMatchObject({ promoted: [], skipped: [left], snapshotId: null })
  expect(await core.snapshots.list()).toHaveLength(count)
  expect(await core.store.get(left, { workspacePath: '/projects/demo' })).toMatchObject({ status: 'active', scope: 'workspace' })
  expect(await promote.execute({ ids: [left] }, {})).toMatchObject({ promoted: [{ id: left, target: 'global' }] })

  for (const { run } of [...core.cleanups].reverse()) await run()
  expect((await readdir(dir)).sort()).toEqual(['memories', 'state'])
  expect((await readdir(inputs.environment.localStateDir)).filter(name => name.startsWith('dialogue'))).toEqual([])
})
