import { chmod, mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from '../../src/root-access.ts'
import { writeHostGrant } from '../../src/storage/host-grants.ts'
import { createPointer, writePointer, writePointerCandidate } from '../../src/storage/user-pointer.ts'
import { hasFileModes } from '../helpers/platform.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { expectMovedIn, relocationHome, rememberAt, withPlugin, type RelocationHome } from '../helpers/relocation-world.ts'

// 用户目录里有对话原文：由插件新建时只有本人能打开，已经在的不改权限。

registerPluginCleanup()

let w: RelocationHome
beforeEach(async () => { w = await relocationHome() })

const text = '周末去海边看日出'
const modeOf = async (path: string) => ((await stat(path)).mode & 0o777).toString(8)
const outer = () => join(w.home, '.lightcone')
const modes = async () => [await modeOf(outer()), await modeOf(w.userDir)]

describe.skipIf(!hasFileModes)('用户目录的权限', () => {
  it('第一次启动：新建的两层都只有本人能打开', async () => {
    await withPlugin({}, t => t.remember(text))
    expect(await modes()).toEqual(['700', '700'])
  })

  it('从老位置搬过来：新建的两层都只有本人能打开，记忆照常查得到', async () => {
    await rememberAt(w.O, text)
    // 造老记忆时写过指针，用户目录已经在了；删掉，让搬家自己建
    await rm(outer(), { recursive: true })
    await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ content: text }]) })
    await expectMovedIn(w)
    expect(await modes()).toEqual(['700', '700'])
  })

  it('已经在的两层不改权限', async () => {
    await mkdir(w.userDir, { recursive: true })
    await chmod(outer(), 0o755)
    await chmod(w.userDir, 0o755)
    await withPlugin({}, t => t.remember(text))
    expect(await modes()).toEqual(['755', '755'])
  })

  it('外层已经在、里层没有：外层不改，里层只有本人能打开', async () => {
    await mkdir(outer())
    await chmod(outer(), 0o755)
    await withPlugin({}, t => t.remember(text))
    expect(await modes()).toEqual(['755', '700'])
  })

  const pair = () => ({ memoryRoot: join(w.home, 'elsewhere'), localStateDir: join(w.home, 'elsewhere-state') })
  it.each([
    ['写指针', () => writePointer({ version: 1, ...pair() })],
    ['补写指针', () => createPointer({ version: 1, ...pair() })],
    ['写指针的候选', () => writePointerCandidate('dsh', { version: 1, ...pair() })],
    ['写授权', () => writeHostGrant({ version: 1, host: 'dsh', ...pair() })],
    ['用户确认新建记忆库', () => createRoot({ host: 'other', pluginVersion: '1.0.0', settings: {} } as never)],
  ])('先动用户目录的是%s：两层都只有本人能打开', async (_name, write) => {
    await write()
    expect(await modes()).toEqual(['700', '700'])
  })

  it('PLASTIC_MEMORY_HOME 指到别处：只管它指的那一层，缺的上级按系统默认', async () => {
    const dir = join(w.home, 'data', 'memory')
    vi.stubEnv('PLASTIC_MEMORY_HOME', dir)
    await mkdir(join(w.home, 'sample'), { recursive: true })
    await withPlugin({}, t => t.remember(text))
    expect(await modeOf(dir)).toBe('700')
    expect(await modeOf(join(w.home, 'data'))).toBe(await modeOf(join(w.home, 'sample')))
  })
})
