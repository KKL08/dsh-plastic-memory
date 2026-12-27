import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDshAttributor } from '../../../src/hosts/dsh/attribution.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../../helpers/workspace-host.ts'

// 假宿主自检：直接问它挂出来的工作区登记表，每个动作之后宿主那边该看到什么

/** 0.4.0 形态的登记表里，这里要问的几样。 */
interface Registry {
  list(): Array<{ id: string; defaultEnvironmentId: string; sessionIds: string[] }>
  resolveBySession(sessionId: string): { id: string } | undefined
  resolveByPath(path: string): Promise<{ id: string } | undefined>
  environments: { mainDirectory(environmentId: string): string }
}
const registryOf = (host: FakeWorkspaceHost) => host.ctx.get('workspaceRegistry') as Registry

describe('假宿主自检', () => {
  it('建工作区：新建的排在最前，标题缺省是文件夹名；同一个主文件夹再建返回已有的', () => {
    const host = fakeWorkspaceHost('0.4.0')
    expect(registryOf(host).list()).toEqual([])
    const app = host.createWorkspace('/work/app')
    const site = host.createWorkspace('/work/site', '官网')
    expect(host.createWorkspace('/work/app')).toBe(app)
    expect(registryOf(host).list()).toMatchObject([{ id: site, title: '官网', sessionIds: [] }, { id: app, title: 'app', sessionIds: [] }])
  })

  it('删工作区：账一并删，按对话、按目录都查不到；同一个文件夹重建得到新 id，旧对话不回来', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    const first = host.createWorkspace('/work/app')
    host.createSession('s1')
    host.attachSession(first, 's1')
    host.deleteWorkspace(first)
    expect(registryOf(host).list()).toEqual([])
    expect(registryOf(host).resolveBySession('s1')).toBeUndefined()
    expect(await registryOf(host).resolveByPath('/work/app')).toBeUndefined()

    const second = host.createWorkspace('/work/app')
    expect(second.slice(0, 8)).not.toBe(first.slice(0, 8))
    expect(registryOf(host).resolveBySession('s1')).toBeUndefined()
  })

  it('换主文件夹：id 和账不变，按新目录查得到、按旧目录查不到', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace('/work/app')
    host.createSession('s1')
    host.attachSession(id, 's1')
    host.moveMainDirectory(id, '/work/moved')
    const [workspace] = registryOf(host).list()
    expect(workspace).toMatchObject({ id, sessionIds: ['s1'] })
    expect(registryOf(host).environments.mainDirectory(workspace!.defaultEnvironmentId)).toBe('/work/moved')
    expect(await registryOf(host).resolveByPath('/work/moved')).toMatchObject({ id })
    expect(await registryOf(host).resolveByPath('/work/app')).toBeUndefined()
  })

  it('先建对话后挂账：挂之前查不到，挂之后查得到；后挂的排在前面', () => {
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace('/work/app')
    host.createSession('s1')
    host.createSession('s2')
    expect(registryOf(host).resolveBySession('s1')).toBeUndefined()
    host.attachSession(id, 's1')
    expect(registryOf(host).resolveBySession('s1')).toMatchObject({ id })
    expect(registryOf(host).resolveBySession('s2')).toBeUndefined()
    host.attachSession(id, 's2')
    expect(registryOf(host).list()[0]!.sessionIds).toEqual(['s2', 's1'])
  })

  it('挂账和宿主一样拒绝：没建过的对话、已经在别的工作区账上的对话', () => {
    const host = fakeWorkspaceHost('0.4.0')
    const app = host.createWorkspace('/work/app')
    const site = host.createWorkspace('/work/site')
    expect(() => host.attachSession(app, 'never-created')).toThrow(/never-created/)
    host.createSession('s1')
    host.attachSession(app, 's1')
    expect(() => host.attachSession(site, 's1')).toThrow(/s1/)
    expect(registryOf(host).resolveBySession('s1')).toMatchObject({ id: app })
  })

  it('0.4.0 形态：工作区不带路径，主文件夹按环境 id 取，拿别的 id 去取会抛错', () => {
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace('/work/app')
    const [workspace] = registryOf(host).list()
    expect(workspace).not.toHaveProperty('path')
    expect(registryOf(host).environments.mainDirectory(workspace!.defaultEnvironmentId)).toBe('/work/app')
    expect(() => registryOf(host).environments.mainDirectory(id)).toThrow()
  })

  it('旧宿主形态：工作区带路径，没有环境、不能按对话查账，主文件夹建后换不了', () => {
    const host = fakeWorkspaceHost('legacy')
    const id = host.createWorkspace('/work/app')
    host.createSession('s1')
    host.attachSession(id, 's1')
    expect(registryOf(host).list()).toEqual([{ id, title: 'app', path: '/work/app', sessionIds: ['s1'] }])
    expect(registryOf(host)).not.toHaveProperty('environments')
    expect(registryOf(host)).not.toHaveProperty('resolveBySession')
    expect(() => host.moveMainDirectory(id, '/work/moved')).toThrow()
  })

  it('没挂登记表的形态：动作照做，插件一侧取不到登记表', () => {
    const host = fakeWorkspaceHost('unmounted')
    host.createWorkspace('/work/app')
    expect(host.ctx.get('workspaceRegistry')).toBeUndefined()
  })

  it.each(['0.4.0', 'legacy'] as const)('%s 形态上现有的按目录认项目照常能用', async (shape) => {
    const host = fakeWorkspaceHost(shape)
    host.createWorkspace(process.cwd())
    expect(await createDshAttributor(host.ctx).ofDirectory(`${process.cwd()}/tests`)).toMatchObject({ projectKey: process.cwd(), basis: 'primary-folder' })
  })

  it('两个假宿主：给第二个另起序号，各自的第一个工作区 id 不同；不给就相同', () => {
    const first = fakeWorkspaceHost('0.4.0').createWorkspace('/repo')
    expect(fakeWorkspaceHost('0.4.0').createWorkspace('/repo')).toBe(first)
    const other = fakeWorkspaceHost('0.4.0', { idsFrom: 101 }).createWorkspace('/repo')
    expect(other).not.toBe(first)
    expect(other.slice(0, 8)).not.toBe(first.slice(0, 8))
  })

  it.each(['0.4.0', 'legacy'] as const)('%s 形态：目录存在时存解析过软链接的路径，按软链接和按实际路径都查得到同一个工作区', async shape => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-host-')))
    try {
      const link = join(root, 'link')
      symlinkSync(root, link)
      const host = fakeWorkspaceHost(shape)
      const id = host.createWorkspace(link)
      expect(host.createWorkspace(root)).toBe(id)
      const registry = host.ctx.get('workspaceRegistry') as {
        list(): Array<{ path?: string; defaultEnvironmentId?: string }>
        resolveByPath(path: string): Promise<{ id: string } | undefined>
        environments?: { mainDirectory(environmentId: string): string }
      }
      expect((await registry.resolveByPath(link))?.id).toBe(id)
      expect((await registry.resolveByPath(root))?.id).toBe(id)
      const [{ path, defaultEnvironmentId }] = registry.list()
      expect(path ?? registry.environments?.mainDirectory(defaultEnvironmentId ?? '')).toBe(root)
    }
    finally { rmSync(root, { recursive: true, force: true }) }
  })
})
