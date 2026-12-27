import { cpSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { expectedPlaces, moveProblems, runRelocationCases, seedOldLibrary, type RelocationHandoff } from '../../../scripts/host-contract/relocation.ts'
import { canRenameDirInUse } from '../../helpers/platform.ts'
import { registerPluginCleanup } from '../../helpers/plugin-host.ts'
import { boot, relocationHome, type RelocationHome } from '../../helpers/relocation-world.ts'
import { fakeWorkspaceHost } from '../../helpers/workspace-host.ts'

// 真实宿主的契约里查搬家的那几条，在这里先对着装在替身宿主上的插件跑一遍：老库造得出来，该过的过，没搬、搬坏了的认得出来。

registerPluginCleanup()

let w: RelocationHome
beforeEach(async () => { w = await relocationHome() })
afterEach(() => { vi.restoreAllMocks() })

const handoffPath = () => join(w.home, 'handoff.json')
const readHandoff = () => JSON.parse(readFileSync(handoffPath(), 'utf8')) as RelocationHandoff
const seed = async () => {
  const handoff = await seedOldLibrary(join(w.home, 'work'))
  writeFileSync(handoffPath(), JSON.stringify(handoff))
  return handoff
}

/** 起一次插件，把这一趟的几条跑完。 */
async function launch(isRestart: boolean, raw: object = {}) {
  const host = fakeWorkspaceHost('0.4.0')
  const t = await boot(raw, { services: { workspaceRegistry: host.ctx.get('workspaceRegistry'), environments: host.ctx.get('environments') } })
  const outcomes: Array<{ id: string; ok: boolean; detail: string }> = []
  try {
    await t.sync()
    await runRelocationCases({
      handoffPath: handoffPath(), mkExec: () => ({}) as never, call: (tool, args) => t.call(tool, args as object), runCommand: () => t.command({ cmd: 'info' }),
      attempt: async (id, fn) => { outcomes.push({ id, ...await fn() }) },
    }, isRestart)
  } finally {
    await t.dispose()
  }
  return outcomes
}

it('预期的两对位置和插件用的一样', () => {
  expect(expectedPlaces(w.home, w.userDir)).toEqual({ before: { memoryRoot: w.O, localStateDir: w.S }, after: { memoryRoot: w.N, localStateDir: w.T } })
})

describe.skipIf(!canRenameDirInUse)('查搬家的几条', () => {
  it('0.2.2 写的老库：第一趟搬成、工具照常、存下一条，重启后都还在', async () => {
    await seed()
    const first = await launch(false)
    expect(first.filter(o => !o.ok)).toEqual([])
    expect(first.map(o => o.id)).toEqual(['RELOCATION-HOME', 'RELOCATION-ROOTS', 'RELOCATION-MOVED', 'RELOCATION-TOOLS'])
    expect(readHandoff().memories).toHaveLength(3)
    const second = await launch(true)
    expect(second.filter(o => !o.ok)).toEqual([])
    expect(second.map(o => o.id)).toEqual(['RELOCATION-RESTART-HOME', 'RELOCATION-RESTART-ROOTS', 'RELOCATION-RESTART-MOVED', 'RELOCATION-RESTART-TOOLS'])
  })

  it('没搬：除了家目录那条都不过，报告里是实际的样子', async () => {
    await seed()
    // 新位置没有登记清单，等到上限：不真的等
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => setImmediate(fn)) as never)
    let now = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now += 100)
    const outcomes = await launch(false, { memoryRoot: w.O })
    expect(outcomes.map(o => o.ok)).toEqual([true, false, false, false])
    expect(outcomes[1]!.detail).toContain(`用的是 ${w.O}`)
    expect(outcomes[2]!.detail).toContain(`${w.O} 是真实目录，应是链接→${w.N}`)
    expect(outcomes[3]!.detail).toContain(`的路径是 ${w.O}`)
  })

  it('复制过去的、标记没写完成的、又搬了一次的，都认得出来', async () => {
    await seed()
    await launch(false)
    const handoff = readHandoff()
    expect(moveProblems(handoff)).toEqual([])

    const markerPath = join(w.N, '.state', 'relocation.json')
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as object
    writeFileSync(markerPath, JSON.stringify({ ...marker, completedAt: undefined }))
    expect(moveProblems({ ...handoff, marker: undefined })).toEqual([expect.stringContaining('标记没写完成')])
    writeFileSync(markerPath, JSON.stringify({ ...marker, startedAt: 1 }))
    expect(moveProblems(handoff)).toEqual([expect.stringContaining('又搬了一次')])
    writeFileSync(markerPath, JSON.stringify(marker))

    renameSync(w.T, `${w.T}-original`)
    cpSync(`${w.T}-original`, w.T, { recursive: true })
    expect(moveProblems(handoff)).toEqual([expect.stringContaining('不是搬过来的那一份')])
    rmSync(w.T, { recursive: true })
    expect(moveProblems(handoff)).toEqual([expect.stringContaining(`${w.T} 是不存在`)])
  })
})
