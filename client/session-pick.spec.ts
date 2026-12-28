// 会话归哪个项目：纯函数，按服务端的归属对照和路径断言。
import { describe, expect, it } from 'vitest'
import { belongsTo, workspaceOf } from './session-pick.ts'

describe('belongsTo / workspaceOf', () => {
  it('belongsTo / workspaceOf：对照优先，其次最深的已知项目，都没有时 workspaceOf 回原始 cwd', () => {
    const map = { '/link/app': '/w/app', '/x': '/w/app/pkg' }
    const at = (cwd: string | undefined) => ({ sessionId: 's1', cwd, workspaces: map })
    expect(belongsTo(at('/link/app/'), '/w/app')).toBe(true)
    expect(belongsTo(at('/w/app/pkg/a'), '/w/app')).toBe(false)
    expect(belongsTo(at('/w/app-other'), '/w/app')).toBe(false)
    expect(belongsTo(at(undefined), '/w/app')).toBe(false)
    expect(workspaceOf(at('/link/app'))).toBe('/w/app')
    expect(workspaceOf(at('/w/app/pkg/a'))).toBe('/w/app/pkg')
    expect(workspaceOf(at('/w/new/sub'))).toBe('/w/new/sub')
  })

  it('先按对话 id 认：目录相同、归属不同的两场对话各归各的，各借给自己的项目', () => {
    const maps = { workspaces: { '/w/app': '/w/app#0a1b2c3d' }, sessionWorkspaces: { old: '/w/app', new: '/w/app#0a1b2c3d' } }
    const at = (sessionId: string) => ({ sessionId, cwd: '/w/app', ...maps })
    expect([workspaceOf(at('old')), workspaceOf(at('new'))]).toEqual(['/w/app', '/w/app#0a1b2c3d'])
    expect([belongsTo(at('old'), '/w/app'), belongsTo(at('old'), '/w/app#0a1b2c3d')]).toEqual([true, false])
    expect([belongsTo(at('new'), '/w/app'), belongsTo(at('new'), '/w/app#0a1b2c3d')]).toEqual([false, true])
  })

  it('对照里有这场对话的 id 就不看目录：目录在别的项目里、宿主没给目录都一样；没有这个 id 才按目录认', () => {
    const maps = { workspaces: { '/w/blog': '/w/blog' }, sessionWorkspaces: { s1: '/w/app' } }
    expect(workspaceOf({ sessionId: 's1', cwd: '/w/blog', ...maps })).toBe('/w/app')
    expect(workspaceOf({ sessionId: 's1', cwd: undefined, ...maps })).toBe('/w/app')
    expect(belongsTo({ sessionId: 's1', cwd: undefined, ...maps }, '/w/app/')).toBe(true)
    expect(workspaceOf({ sessionId: 's2', cwd: '/w/blog/web', ...maps })).toBe('/w/blog')
    expect(workspaceOf({ sessionId: 's2', cwd: undefined, ...maps })).toBeUndefined()
  })
})
