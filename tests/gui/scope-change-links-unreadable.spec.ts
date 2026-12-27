import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MemoryCommandResult } from '../../src/gui/contract.ts'
import type { Scope } from '../../src/scope.ts'
import { env, ok, OTHER_WS, SESSION_WS } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'

// 换作用域时去掉越界的关联和前提：指向的那条在目标够得着的地方有一份、此刻读不出，别的项目还有同 id 的一份。
// 读不出的那份不能当成没有、据此判越界去掉。走界面命令，真实目录。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(() => clearReadFaults())

const G: Scope = { kind: 'global' }
const WS: Scope = { kind: 'workspace', workspacePath: SESSION_WS }
type Env = ReturnType<typeof env>

/** 三个入口：mem_m 动手前在哪、搬到哪；prepare 做完前面的步骤，返回动手的那一下。 */
const ENTRANCES: Array<{ what: string; from: Scope; to: Scope; prepare: (e: Env) => Promise<() => Promise<MemoryCommandResult>> }> = [
  { what: '提升为全局', from: WS, to: G, prepare: async e => () => e.run({ cmd: 'promote-memory', memoryId: 'mem_m', layer: WS }) },
  { what: '移到项目', from: G, to: WS, prepare: async e => () => e.run({ cmd: 'move-memory', memoryId: 'mem_m', workspacePath: SESSION_WS }) },
  {
    what: '撤销移到项目', from: G, to: G,
    prepare: async (e) => {
      const { decisionId } = ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_m', workspacePath: SESSION_WS }))
      return () => e.run({ cmd: 'undo', decisionId: decisionId! })
    },
  },
]

/** mem_m 关联并依据 mem_g（全局一份、另一个项目一份）；动手时全局那份按 broken 说的读不出，之后恢复，看 mem_m 搬到没有、剩下的关联和前提。 */
async function run({ from, to, prepare }: (typeof ENTRANCES)[number], broken?: 'corrupt' | 'no-content') {
  const e = env()
  await e.store.create(record({ id: 'mem_g', name: '全局事实' }))
  await e.store.create(record({ id: 'mem_g', name: '别的项目里的', scope: 'workspace', workspacePath: OTHER_WS }))
  await e.store.create(record({
    id: 'mem_m', name: '要搬的', related: ['mem_g'], premises: [{ id: 'mem_g', digest: 'dg_g' }],
    ...(from.kind === 'global' ? {} : { scope: 'workspace', workspacePath: from.workspacePath }),
  }))
  const act = await prepare(e)
  const path = (await e.store.locate('mem_g', G))!.filePath
  const fault = broken === undefined ? undefined : broken === 'corrupt' ? await corruptFile(path, s => s.replace(/^type: .*$/m, 'type: [')) : failRead(path, Infinity)
  const copies = (await e.store.copiesOf('mem_g')).map(s => s.kind)
  const result = await act()
  await fault?.restore()
  const moved = await e.store.locate('mem_m', to)
  // 撤销移动是从项目搬回全局
  const isSourceLeft = (await e.store.locate('mem_m', from.kind === to.kind ? WS : from)) !== undefined
  return { copies, outcome: { ok: result.ok, isMoved: moved !== undefined && !isSourceLeft, related: moved?.record.related, premises: moved?.record.premises?.map(p => p.id) } }
}

// 读不出的是被关联的那条，不挡搬这一条：命令要成功、要搬到
const MOVED_WITH_LINKS = { ok: true, isMoved: true, related: ['mem_g'], premises: ['mem_g'] }

describe.each(ENTRANCES.map(e => [e.what, e] as const))('%s', (_what, entrance) => {
  it('读得出时：搬到了，关联和前提都留着', async () => {
    expect((await run(entrance)).outcome).toEqual(MOVED_WITH_LINKS)
  })

  it.each(['corrupt', 'no-content'] as const)('前提：全局那份读不出时（%s），只认得出别的项目那份', async (broken) => {
    expect((await run(entrance, broken)).copies).toEqual(['workspace'])
  })

  it.fails('全局那份解析不了、id 行还在：照常搬，关联和前提都留着', async () => {
    expect((await run(entrance, 'corrupt')).outcome).toEqual(MOVED_WITH_LINKS)
  })

  it.fails('全局那份连内容都读不出：照常搬，关联和前提都留着', async () => {
    expect((await run(entrance, 'no-content')).outcome).toEqual(MOVED_WITH_LINKS)
  })
})
