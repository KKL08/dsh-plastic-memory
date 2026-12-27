import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { projectAttributionSchema, type ProjectAttribution } from '../../src/capabilities/project-attribution.ts'
import { createDshAttributor } from '../../src/hosts/dsh/attribution.ts'

// DSH 上的项目归属：宿主的工作区登记表是替身（宿主边界），目录用真实的临时目录（解析要 realpath）

let root: string
let sub: string
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pm-attribution-')))
  sub = join(root, 'sub', 'deep')
  await mkdir(sub, { recursive: true })
})
afterAll(async () => { await rm(root, { recursive: true, force: true }) })

/** 登记表里只有一个工作区，主文件夹是 dir。 */
const registered = (dir: string, workspace: { path?: string }) => ({
  get: (name: string) => (name === 'workspaceRegistry' ? { resolveByPath: async (path: string) => (path === dir ? workspace : undefined) } : undefined),
})
const unregistered = { get: () => undefined }

/** 同一个目录两种问法都问一遍，结果要相同，且符合 schema；返回那份结果。 */
async function attribute(ctx: { get(name: string): unknown }, dir: string | undefined): Promise<ProjectAttribution> {
  const attributor = createDshAttributor(ctx)
  const result = await attributor.ofDirectory(dir)
  expect(await attributor.ofSession({ sessionId: 's', cwd: dir, parentSessionId: 'parent', delegationDepth: 1 })).toEqual(result)
  expect(projectAttributionSchema.parse(result)).toEqual(result)
  return result
}

describe('DSH 上的项目归属', () => {
  it.each([['没有目录', undefined], ['目录是空串', ''], ['目录已不存在', '/definitely/not/a/real/dir']])('%s：没有项目，也没有当前目录', async (_label, dir) => {
    expect(await attribute(unregistered, dir)).toStrictEqual({ basis: 'none', isProvisional: false })
  })

  it('在登记的工作区主文件夹里或它的子目录里：归这个工作区，依据是主文件夹的路径', async () => {
    const expected = { projectKey: root, currentDir: root, basis: 'primary-folder', isProvisional: false }
    expect(await attribute(registered(root, {}), root)).toStrictEqual(expected)
    expect(await attribute(registered(root, {}), sub)).toStrictEqual(expected)
  })

  it('工作区自己带着路径：项目键和当前目录都用它给的', async () => {
    expect(await attribute(registered(root, { path: '/registered/spelling' }), sub))
      .toStrictEqual({ projectKey: '/registered/spelling', currentDir: '/registered/spelling', basis: 'primary-folder', isProvisional: false })
  })

  it('没命中登记的工作区、没有登记表、登记表查询抛错：归目录本身', async () => {
    const expected = { projectKey: sub, currentDir: sub, basis: 'session-folder', isProvisional: false }
    expect(await attribute(registered('/elsewhere', {}), sub)).toStrictEqual(expected)
    expect(await attribute(unregistered, sub)).toStrictEqual(expected)
    expect(await attribute({ get: () => ({ resolveByPath: async () => { throw new Error('boom') } }) }, sub)).toStrictEqual(expected)
  })
})
