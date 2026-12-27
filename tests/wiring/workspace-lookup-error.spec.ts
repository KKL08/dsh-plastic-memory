import { afterAll, beforeAll, expect, it } from 'vitest'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveWorkspacePath } from '../../src/runtime.ts'

// 在注册过的项目的子目录里开会话，查项目根时宿主的注册表出错：查不出来不等于没注册，不能把子目录当成单独的项目，
// 记忆会存进另一个作用域。真实目录，注册表是桩（宿主边界）。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。

let project: string
let sub: string
beforeAll(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), 'pm-workspace-lookup-')))
  sub = join(project, 'packages', 'app')
  await mkdir(sub, { recursive: true })
})
afterAll(() => rm(project, { recursive: true, force: true }))

/** 从子目录解析一次归属。isFailing：查项目根那一下抛错。 */
async function resolved(isFailing: boolean) {
  const asked: string[] = []
  const registry = {
    resolveByPath: async (path: string) => {
      asked.push(path)
      if (path !== project) return undefined
      if (isFailing) throw new Error('registry unavailable')
      return { path: project }
    },
  }
  const path = await resolveWorkspacePath({ get: () => registry }, sub).catch(() => undefined)
  return { path, asked }
}

it('查得出时：归到注册过的项目', async () => {
  expect((await resolved(false)).path).toBe(project)
})

it('前提：出错的那次问到过项目根', async () => {
  expect((await resolved(true)).asked).toContain(project)
})

it.fails('查项目根出错：不把子目录当成单独的项目', async () => {
  expect((await resolved(true)).path).not.toBe(sub)
})
