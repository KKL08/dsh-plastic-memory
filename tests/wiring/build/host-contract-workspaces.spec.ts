import { describe, expect, it } from 'vitest'
import { projectDirOf, quotedSessions, stepProblems, type SavedMemory } from '../../../scripts/host-contract/workspaces.ts'
import { messageReferenceNote } from '../../../src/search/dialogue-format.ts'
import { assembleSnapshot } from '../../../src/snapshot.ts'
import { workspaceDirName } from '../../../src/storage/paths.ts'
import { buildTypeRegistry } from '../../../src/type-registry.ts'
import { record } from '../../helpers/record.ts'

/** 用插件自己的组装函数拼一份快照：一条全局记忆，加上 workspacePath 这个项目的几条偏好。 */
function snapshotOf(workspacePath: string | undefined, contents: string[] = [], hasGlobal = true): string {
  const own = contents.map((content, i) => record({ id: `mem_${i}`, type: 'preference', name: content, content, scope: 'workspace', workspacePath }))
  const shared = hasGlobal ? [record({ id: 'mem_global', type: 'preference', name: '全局', content: '全局记忆', scope: 'global', workspacePath: undefined })] : []
  return assembleSnapshot({
    records: [...own, ...shared], registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), workspacePath, budget: 1500, now: Date.now(), memoryRoot: '/home/me/memories',
  }).text
}

describe('从快照认出它带的是哪个项目', () => {
  it('认得出项目目录，另起的键也认得出；没带项目、一条记忆都没有时认不出', () => {
    expect(projectDirOf(snapshotOf('/work/app'))).toBe(workspaceDirName('/work/app'))
    expect(projectDirOf(snapshotOf('/work/app#3f2a9c1e'))).toBe(workspaceDirName('/work/app#3f2a9c1e'))
    expect(projectDirOf(snapshotOf(undefined))).toBeUndefined()
    expect(projectDirOf(snapshotOf('/work/app', [], false))).toBeUndefined()
  })
})

describe('一步对不对得上', () => {
  const app: SavedMemory = { content: '探针 1：旧的', projectKey: '/work/app' }
  const other: SavedMemory = { content: '探针 2：别处的', projectKey: '/work/other' }
  const check = (snapshot: string | undefined, savedIn: string | undefined) =>
    stepProblems({ snapshot, savedIn, expected: '/work/app', known: [app, other], saved: [app, other] })

  it('快照带的和保存进的都是预期的项目：没有问题', () => {
    expect(check(snapshotOf('/work/app', [app.content]), '/work/app')).toEqual([])
  })

  it('保存进了别的项目：既不是预期的，也和快照对不上', () => {
    expect(check(snapshotOf('/work/app', [app.content]), '/work/other')).toEqual([
      '保存进了 /work/other，应是 /work/app',
      `快照带的是 ${workspaceDirName('/work/app')} 的项目记忆，保存进了 ${workspaceDirName('/work/other')}`,
    ])
  })

  it('快照带的是别的项目：对不上，缺了自己的，多了别人的', () => {
    expect(check(snapshotOf('/work/other', [other.content]), '/work/app')).toEqual([
      `快照带的是 ${workspaceDirName('/work/other')} 的项目记忆，保存进了 ${workspaceDirName('/work/app')}`,
      '快照里缺：探针 1：旧的', '快照里有别的项目的：探针 2：别处的',
    ])
  })

  it('没有快照、快照没带项目都算有问题', () => {
    expect(check(undefined, '/work/app')).toEqual(['会话里没有快照'])
    expect(check(snapshotOf(undefined), '/work/app')).toHaveLength(2)
  })
})

it('从检索结果里取出引到的对话：同一场只算一次，没有引用为空', () => {
  const text = ['b#4', 'a#2', 'b#9'].map(ref => `用户：说过的话${messageReferenceNote(ref)}`).join('\n')
  expect(quotedSessions(text)).toEqual(['a', 'b'])
  expect(quotedSessions('没有匹配的原话。')).toEqual([])
  expect(quotedSessions(undefined)).toEqual([])
})
