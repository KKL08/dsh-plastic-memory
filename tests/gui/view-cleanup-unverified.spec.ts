import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import { collectGlobalViews } from '../../src/gui/view-writer.ts'
import { env, NOW, registry, root } from '../helpers/gui-command-env.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, clearReadFaults } from '../helpers/read-faults.ts'

// 生成视图顺带清理：不在了的项目的体检记录、自动体检设置，和对不上记忆的建议忽略。项目的记忆目录是链接、此刻断了，
// 目录清单里没有它也不出说明：不能当成项目不在了去清。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

let outside: string
beforeEach(async () => { outside = await mkdtemp(join(tmpdir(), 'pm-view-cleanup-')) })
afterEach(async () => {
  await clearReadFaults()
  await rm(outside, { recursive: true, force: true })
})

/** 项目文件夹已经删掉（上级还在），记忆目录是链接。生成 times 次视图，看三张表里还剩几条。linkName 不给就沿用插件起的目录名。 */
async function cleaned(state: 'linked' | 'broken' | 'removed', linkName?: string, times = 1) {
  const e = env()
  const ignores = new AdviceIgnoreStore(e.sidecar.adviceIgnores)
  await mkdir(join(outside, 'projects'))
  const project = join(outside, 'projects', 'gone')
  const scope = { kind: 'workspace', workspacePath: project } as const
  await e.store.create(record({ id: 'mem_p', scope: 'workspace', workspacePath: project }))
  await ignores.ignore('unclear', [(await e.store.get('mem_p', scope))!], NOW - 1)
  await e.checkups.recordOrganized(scope, NOW - 1)
  await e.autoCheckups.set(scope, 7)
  const link = await linkProjectOutside(root, join(outside, 'volume'), project, linkName)
  if (state === 'broken') await breakDirectory(link)
  if (state === 'removed') await rm(link)
  const listing = await e.store.listWorkspaceDirs()
  const logs: string[] = []
  for (let i = 0; i < times; i++) await collectGlobalViews({
    store: e.store, decisions: e.decisions, snapshots: e.snapshots, cache: e.cache, checkups: e.checkups, autoCheckups: e.autoCheckups, ignores, registry, memoryRoot: root,
    now: () => NOW, log: { info() {}, warn: (...args: unknown[]) => { logs.push(args.map(String).join(' ')) }, error() {} },
  })
  return {
    logs, listed: listing.entries.map(x => x.workspacePath), notes: listing.directoryNotes, unverified: (await e.store.census())!.unverified.length,
    project, ignores: (await ignores.list()).length, checkups: (await e.checkups.list()).map(c => c.id), autoCheckups: [...(await e.autoCheckups.read()).keys()],
  }
}

describe.each([
  ['沿用插件起的目录名', undefined],
  ['自己起的名字', 'my-project'],
])('记忆目录是链接，%s', (_what, linkName) => {
  it('链接好着：三样都留着', async () => {
    const r = await cleaned('linked', linkName)
    expect(r).toMatchObject({ listed: [r.project], unverified: 0, ignores: 1, checkups: [r.project], autoCheckups: [r.project] })
  })

  it('链接删掉了：三样都清掉', async () => {
    expect(await cleaned('removed', linkName)).toMatchObject({ listed: [], unverified: 0, ignores: 0, checkups: [], autoCheckups: [] })
  })

  it('前提：链接断了时清单里没有它、也没有说明，名单快照记着有一处核实不了', async () => {
    expect(await cleaned('broken', linkName)).toMatchObject({ listed: [], notes: [], unverified: 1 })
  })

  it('链接断了：体检记录留着', async () => {
    const r = await cleaned('broken', linkName)
    expect(r.checkups).toEqual([r.project])
  })

  it('链接断了：自动体检设置留着', async () => {
    const r = await cleaned('broken', linkName)
    expect(r.autoCheckups).toEqual([r.project])
  })

  it('链接断了：建议忽略留着', async () => {
    expect((await cleaned('broken', linkName)).ignores).toBe(1)
  })

  it('链接断了：说清留着什么', async () => {
    expect((await cleaned('broken', linkName)).logs).toEqual([
      expect.stringContaining('清单里没有的 1 个项目的体检记录、自动体检设置先留着'),
      expect.stringContaining('1 条对不上记忆的建议忽略先留着'),
    ])
  })

  it('接着再生成一次视图：同样的日志不重复记', async () => {
    expect((await cleaned('broken', linkName, 2)).logs).toHaveLength(2)
  })

  it.each(['linked', 'removed'] as const)('没有要留着的（%s）：不记', async state => {
    expect((await cleaned(state, linkName)).logs).toEqual([])
  })
})
