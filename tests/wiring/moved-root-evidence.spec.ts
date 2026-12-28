import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dirname, join, resolve, sep } from 'node:path'
import { excludesPluginEvidence, type SessionLog } from '../../src/session-log.ts'
import { evidenceKindOf } from '../../src/tools/dreams-tiers.ts'
import { executeSave } from '../../src/tools/save.ts'
import { fakeExec } from '../helpers/exec.ts'
import { movedHome, type MovedHome } from '../helpers/moved-root.ts'
import { candidate, record } from '../helpers/record.ts'
import { messageFrom } from '../helpers/session-log.ts'

// 会话里读过记忆文件再保存，读到的内容不算记忆之外的依据。记忆根换了位置，旧会话里用老路径读的、新会话里用新路径读的都一样。

let home: MovedHome
beforeEach(() => { home = movedHome() })
afterEach(async () => { await home.remove() })

/** 计划任务开的一轮里读了一个文件，读成了。 */
const readLog = (path: string): SessionLog => ({
  header: { isSeeded: false, cwd: home.home }, inheritedEventCount: 0,
  events: [
    { type: 'turn/start', seq: 0, time: 1 }, messageFrom('schedule', 1),
    { type: 'tool/call', seq: 2, data: { callId: 'c1', name: 'read', arguments: JSON.stringify({ path }) } },
    { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '结果' }] } } },
  ],
})

describe.each([['新位置', 'newRoot'], ['老位置（指向新位置的链接）', 'oldRoot']] as const)('记忆根写的是%s', (_label, opened) => {
  /** 在读过 path 的会话里保存一条，回它的出处上记的依据。 */
  async function savedAfterReading(path: string) {
    home.linkOld()
    const core = home.open(home[opened])
    await core.store.create(record({ id: 'mem_a', name: '甲' }))
    const context = { workspacePath: join(home.home, 'proj'), usesGlobal: true, delegationDepth: 0, session: { id: 's1', lastSeq: 3, turnStartSeq: 0 } }
    const result = await executeSave(candidate({ scope: 'workspace', sourceMode: 'environment-observed' }), fakeExec(), {
      ...core.toolDeps.save, host: { ...core.toolDeps.save.host, saveContextOf: async () => context, readSessionLog: async () => readLog(path) },
    })
    if (result.kind !== 'saved') throw new Error(JSON.stringify(result))
    return result.record.sourceTrail![0]!.evidence
  }

  it('保存之前读的是别的文件：算工具依据', async () => {
    expect(await savedAfterReading(join(home.home, 'proj', 'package.json'))).toEqual({ user: false, tool: true })
  })

  it.each([
    ['老路径', () => join(home.oldRoot, 'global', 'a.md')],
    ['新路径', () => join(home.newRoot, 'global', 'a.md')],
    ['~ 写法的老路径', () => '~/.dsh/memories/global/a.md'],
    ['~ 写法的新路径', () => '~/.lightcone/plastic-memory/memories/global/a.md'],
  ])('保存之前用%s读过记忆文件：不算依据', async (_kind, pathOf) => {
    expect(await savedAfterReading(pathOf())).toEqual({ user: false, tool: false })
  })

  it('梦境整理核对依据时，老路径的链接已经删掉，照样认得是记忆', async () => {
    home.linkOld()
    const old = join(home.oldRoot, 'global', 'a.md')
    home.unlinkOld()
    expect(await evidenceKindOf(readLog(old), 3, { pluginTools: [], memoryRoot: home[opened], homeDir: home.home })).toBe('memory')
  })
})

it('搬之前在老位置的上一级目录里搜过：搬完照样判不了是不是记忆之外的，不变成工具依据', async () => {
  const above = dirname(home.oldRoot)
  const searched: SessionLog = {
    header: { isSeeded: false, cwd: home.home }, inheritedEventCount: 0,
    events: [
      { type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'grep', arguments: JSON.stringify({ pattern: 'pnpm', path: above }) } },
      { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'memories/global/a.md pnpm' }] } } },
    ],
  }
  const kindFrom = (memoryRoot: string) => evidenceKindOf(searched, 2, { pluginTools: [], memoryRoot, homeDir: home.home })
  const core = home.open(home.oldRoot)
  await core.store.create(record({ id: 'mem_a', name: '甲' }))
  await core.close()
  expect(await kindFrom(home.oldRoot)).toBe('unknown')
  home.moveToNew()
  expect([await kindFrom(home.newRoot), await kindFrom(home.oldRoot)]).toEqual(['unknown', 'unknown'])
})

it('记忆根是自定义的路径：两个缺省位置下的文件都不当成记忆', () => {
  const isExcluded = excludesPluginEvidence({ toolNames: [], memoryRoot: join(home.home, 'custom'), homeDir: home.home })
  const reads = (path: string) => isExcluded({ name: 'read', arguments: JSON.stringify({ path }) })
  expect(reads(join(home.home, 'custom', 'a.md'))).toBe(true)
  expect(reads(join(home.oldRoot, 'a.md'))).toBe(false)
  expect(reads(join(home.newRoot, 'a.md'))).toBe(false)
})

it('用户目录不在家目录下：两个位置照样都认，末尾带斜杠也一样', () => {
  vi.stubEnv('PLASTIC_MEMORY_HOME', resolve(sep, 'data', 'lightcone'))
  const root = resolve(sep, 'data', 'lightcone', 'memories')
  const isExcluded = excludesPluginEvidence({ toolNames: [], memoryRoot: root + sep, homeDir: home.home })
  const reads = (path: string) => isExcluded({ name: 'read', arguments: JSON.stringify({ path }) })
  expect(reads(join(root, 'a.md'))).toBe(true)
  expect(reads(join(home.oldRoot, 'a.md'))).toBe(true)
  expect(reads(`${root}-backup${sep}a.md`)).toBe(false)
  expect(reads(`${home.oldRoot}-backup${sep}a.md`)).toBe(false)
})
