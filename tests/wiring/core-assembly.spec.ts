import { readdir } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import { HISTORY_STEP } from '../../src/commit-change.ts'
import * as opSteps from '../../src/governance/op-steps.ts'
import { executeSearch } from '../../src/tools/search.ts'
import { coreInputs } from '../helpers/core-inputs.ts'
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
