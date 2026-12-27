import { describe, expect, it } from 'vitest'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import { fakeWorkspaceHost } from '../helpers/workspace-host.ts'

// 宿主的登记来源：三种形态的登记表用假宿主，缺个别成员的登记表现写

const ctxWith = (workspaceRegistry: unknown) => ({ get: (name: string) => (name === 'workspaceRegistry' ? workspaceRegistry : undefined) })

describe('宿主的登记来源', () => {
  it('列出工作区：没挂登记表是 undefined，挂了但一个都没登记是空数组', () => {
    expect(createDshWorkspaces(fakeWorkspaceHost('unmounted').ctx).list()).toBeUndefined()
    expect(createDshWorkspaces(fakeWorkspaceHost('0.4.0').ctx).list()).toEqual([])
    expect(createDshWorkspaces(fakeWorkspaceHost('legacy').ctx).list()).toEqual([])
  })

  it('列出工作区时登记表抛错：错误原样抛出，不当成没有工作区', () => {
    const error = new Error('登记表没打开')
    expect(() => createDshWorkspaces(ctxWith({ list: () => { throw error } })).list()).toThrow(error)
  })

  it('0.4.0：工作区不带路径，主文件夹取环境的主目录；换过之后再列是新的', () => {
    const host = fakeWorkspaceHost('0.4.0')
    const app = host.createWorkspace('/work/app')
    const site = host.createWorkspace('/work/site', '官网')
    host.createSession('s1')
    host.attachSession(app, 's1')
    const workspaces = createDshWorkspaces(host.ctx)
    expect(workspaces.list()).toStrictEqual([
      { id: site, title: '官网', mainDirectory: '/work/site', sessionIds: [] },
      { id: app, title: 'app', mainDirectory: '/work/app', sessionIds: ['s1'] },
    ])
    host.moveMainDirectory(app, '/work/moved')
    expect(workspaces.list()![1]).toStrictEqual({ id: app, title: 'app', mainDirectory: '/work/moved', sessionIds: ['s1'] })
  })

  it('旧宿主：每个工作区的主文件夹就是它自己带的路径', () => {
    const host = fakeWorkspaceHost('legacy')
    const app = host.createWorkspace('/work/app')
    const site = host.createWorkspace('/work/site', '官网')
    host.createSession('s1')
    host.attachSession(app, 's1')
    expect(createDshWorkspaces(host.ctx).list()).toStrictEqual([
      { id: site, title: '官网', mainDirectory: '/work/site', sessionIds: [] },
      { id: app, title: 'app', mainDirectory: '/work/app', sessionIds: ['s1'] },
    ])
  })

  it('主文件夹按登记表有没有环境选取法：有环境的不看工作区自带的路径，没有环境的看路径，都没有就是 undefined', () => {
    const workspace = { id: 'w1', title: 'app', sessionIds: [], defaultEnvironmentId: 'env-1' }
    const environments = { mainDirectory: () => '/from/environment' }
    const mainDirectoryOf = (registry: object) => createDshWorkspaces(ctxWith(registry)).list()![0]!.mainDirectory
    expect(mainDirectoryOf({ list: () => [{ ...workspace, path: '/from/path' }], environments })).toBe('/from/environment')
    expect(mainDirectoryOf({ list: () => [{ ...workspace, path: '/from/path' }] })).toBe('/from/path')
    expect(mainDirectoryOf({ list: () => [workspace] })).toBeUndefined()
  })

  it('工作区不带账：账上的对话按空数组，不抛错', () => {
    const registry = { list: () => [{ id: 'w1', title: 'app', path: '/work/app' }] }
    expect(createDshWorkspaces(ctxWith(registry)).list()).toStrictEqual([{ id: 'w1', title: 'app', mainDirectory: '/work/app', sessionIds: [] }])
  })

  it('按对话查工作区：挂账之前查不到，挂账之后查到那个工作区，删掉工作区后又查不到', () => {
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace('/work/app')
    host.createWorkspace('/work/site')
    const workspaces = createDshWorkspaces(host.ctx)
    host.createSession('s1')
    expect(workspaces.ofSession('s1')).toBeUndefined()
    host.attachSession(id, 's1')
    expect(workspaces.ofSession('s1')).toStrictEqual({ id, title: 'app', mainDirectory: '/work/app', sessionIds: ['s1'] })
    host.deleteWorkspace(id)
    expect(workspaces.ofSession('s1')).toBeUndefined()
  })

  it.each(['legacy', 'unmounted'] as const)('%s 形态：对话挂了账也按对话查不到，不抛错', (shape) => {
    const host = fakeWorkspaceHost(shape)
    host.createSession('s1')
    host.attachSession(host.createWorkspace('/work/app'), 's1')
    expect(createDshWorkspaces(host.ctx).ofSession('s1')).toBeUndefined()
  })

  it('能不能按对话查工作区：只有 0.4.0 形态能，旧宿主和没挂登记表的不能', () => {
    expect(createDshWorkspaces(fakeWorkspaceHost('0.4.0').ctx).tracksSessions()).toBe(true)
    expect(createDshWorkspaces(fakeWorkspaceHost('legacy').ctx).tracksSessions()).toBe(false)
    expect(createDshWorkspaces(fakeWorkspaceHost('unmounted').ctx).tracksSessions()).toBe(false)
  })

  it('每次现取登记表：建好之后宿主才挂上的也用得到', () => {
    const host = fakeWorkspaceHost('0.4.0')
    host.createWorkspace('/work/app')
    let isMounted = false
    const workspaces = createDshWorkspaces({ get: name => (isMounted ? host.ctx.get(name) : undefined) })
    expect([workspaces.list(), workspaces.tracksSessions()]).toEqual([undefined, false])
    isMounted = true
    expect([workspaces.list()?.length, workspaces.tracksSessions()]).toEqual([1, true])
  })
})
