import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveWorkspacePath } from '../../src/runtime.ts'

// 在注册过的项目的子目录里开会话，查项目根时宿主的注册表出错：查不出来不等于没注册，不能把子目录当成单独的项目，
// 记忆会存进另一个作用域。真实目录，注册表是桩（宿主边界）。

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

it('查项目根出错：不把子目录当成单独的项目', async () => {
  expect((await resolved(true)).path).not.toBe(sub)
})

describe('逐级往上问，有的答得出、有的问不出来', () => {
  /** 从子目录解析。failing 里的目录问不出来，registered 里的是注册过的项目，其余答没注册。 */
  const resolveWith = ({ failing, registered = [] }: { failing: string[]; registered?: string[] }) => resolveWorkspacePath({ get: () => ({
    resolveByPath: async (path: string) => {
      if (failing.includes(path)) throw new Error('registry unavailable')
      return registered.includes(path) ? { path } : undefined
    },
  }) }, sub)

  it('嵌套的项目，近的一级问不出来、外层命中：不记到外层项目', async () => {
    await expect(resolveWith({ failing: [dirname(sub)], registered: [project] })).rejects.toThrow('registry unavailable')
  })

  it('当前目录自己和近的一级都问不出来、外层命中：同样不记到外层项目', async () => {
    await expect(resolveWith({ failing: [sub, dirname(sub)], registered: [project] })).rejects.toThrow('registry unavailable')
  })

  it('近的一级命中、更远的问不出来：归到近的', async () => {
    expect(await resolveWith({ failing: [project], registered: [dirname(sub)] })).toBe(dirname(sub))
  })

  it('只有当前目录自己问不出来：上级命中就归上级，都没命中就用当前目录', async () => {
    expect(await resolveWith({ failing: [sub], registered: [project] })).toBe(project)
    expect(await resolveWith({ failing: [sub] })).toBe(sub)
  })

  it('当前目录自己和上级都问不出来、没有命中：用当前目录', async () => {
    expect(await resolveWith({ failing: [sub, project] })).toBe(sub)
  })
})
