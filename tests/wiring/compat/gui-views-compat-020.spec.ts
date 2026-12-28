import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GUI_CHECKUP_VIEW_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_VIEW_VERSION, GUI_SESSION_WORKSPACE_MAP_FILE, GUI_WORKSPACE_MAP_FILE } from '../../../src/gui/contract.ts'
import { ViewWriter, collectCheckupView, collectGlobalViews } from '../../../src/gui/view-writer.ts'
import { SidecarStore } from '../../../src/storage/sidecar.ts'
import { buildTypeRegistry } from '../../../src/type-registry.ts'
import { parseView, type ViewName } from '../../../client/gateway.ts'
import { createPluginEnv, sidecarSchemas } from '../../helpers/plugin-env.ts'
import { record } from '../../helpers/record.ts'
import { loadRelease020ParseView, openRelease020Runtime } from '../../helpers/release-020.ts'

// 界面视图文件（.state/gui/*.json）两个版本都写、都读：视图带版本号，读到不是自己版本的按「需要刷新」处理、请服务端重写，
// 写入方替换前只比自己版本的生成时刻。这里用 0.2.0 发布包的视图写入器和它浏览器半侧读视图的函数，和新版本轮流写读同一组文件。

const NOW = Date.UTC(2026, 10, 10)
const WS = '/tmp/pm-gui-views-compat-020'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const VIEWS: ReadonlyArray<readonly [ViewName, string]> = [
  ...Object.entries(GUI_VIEW_FILES) as Array<[ViewName, string]>,
  ['checkups', GUI_CHECKUP_VIEW_FILE],
  ['workspaces', GUI_WORKSPACE_MAP_FILE],
]

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-gui-views-compat-020-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

/**
 * 新版本的视图写入器，接线同插件入口；告警收进 warnings（写失败它只记日志、不往外抛）。
 * afterCollect：全局视图收集完、写出之前调用，用来把别的进程的写入插在这中间。
 */
function currentWriter(now: () => number, warnings: string[], afterCollect: () => Promise<void>) {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, now })
  const env = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, now })
  const writer = new ViewWriter({
    memoryRoot: root, now, sleep: async () => {}, lock: sidecar.lock,
    log: { info() {}, error() {}, warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) } },
    collect: async () => {
      const views = await collectGlobalViews({ ...env, registry, memoryRoot: root, now })
      await afterCollect()
      return views
    },
    collectCheckups: () => collectCheckupView({ ...env, now }),
  })
  return { writer, store: env.store }
}

const viewText = (file: string) => readFile(join(root, GUI_VIEW_DIR, file), 'utf8')
/** 每个视图文件此刻的版本号。 */
const versions = async () => Object.fromEntries(await Promise.all(VIEWS.map(async ([name, file]) => [name, (JSON.parse(await viewText(file)) as { version: unknown }).version])))
/** 用某一方读视图的函数读每个视图文件，按视图名给出读的结果。 */
const readAll = async (read: (name: ViewName, text: string) => { status: string }) =>
  Object.fromEntries(await Promise.all(VIEWS.map(async ([name, file]) => [name, read(name, await viewText(file)).status])))
const every = (value: unknown) => Object.fromEntries(VIEWS.map(([name]) => [name, value]))
const cwdsOf = async () => (JSON.parse(await viewText(GUI_WORKSPACE_MAP_FILE)) as { cwds: Record<string, string> }).cwds

describe('界面视图文件与 0.2.0', () => {
  it('两边的视图版本号：0.2.0 是 16，新版本是 27', async () => {
    expect((await openRelease020Runtime({ root, now: () => NOW })).viewVersion).toBe(16)
    expect(GUI_VIEW_VERSION).toBe(27)
  })

  it('两边轮流写同一组视图文件三轮：各自读到对方写的都是「需要刷新」，重写后读到自己的；盘上 0.2.0 那份生成得更晚也照样重写；归属对照两边记的都留着；没有一方报错', async () => {
    const clock = { now: NOW }
    const warnings: string[] = []
    // 新版本收集完、写出之前，0.2.0 抢先写一遍：盘上那份比新版本这次收集的生成时刻晚，新版本仍按版本不符重写
    let interleave = async () => {}
    const fresh = currentWriter(() => clock.now, warnings, () => interleave())
    await fresh.store.create(record({ name: '项目里的一条', scope: 'workspace', workspacePath: WS }))
    const old = await openRelease020Runtime({ root, now: () => clock.now, warnings })
    const oldRead = await loadRelease020ParseView()
    const cwds: Record<string, string> = {}

    for (let round = 1; round <= 3; round++) {
      clock.now += 60_000
      await old.views.rewriteAll()
      await old.views.requestWorkspace(`/old-cwd-${round}`, WS)
      cwds[`/old-cwd-${round}`] = WS
      expect(await versions(), `第 ${round} 轮 0.2.0 写完`).toEqual(every(16))
      expect(await readAll(oldRead)).toEqual(every('ready'))
      expect(await readAll(parseView)).toEqual(every('outdated'))
      expect(await cwdsOf()).toEqual(cwds)

      clock.now += 60_000
      interleave = async () => {
        clock.now += 1
        await old.views.rewriteAll()
        clock.now += 1
        interleave = async () => {}
      }
      await fresh.writer.rewriteAll()
      await fresh.writer.requestWorkspace(`/new-cwd-${round}`, WS)
      cwds[`/new-cwd-${round}`] = WS
      expect(await versions(), `第 ${round} 轮新版本写完`).toEqual(every(27))
      expect(await readAll(parseView)).toEqual(every('ready'))
      expect(await readAll(oldRead)).toEqual(every('outdated'))
      expect(await cwdsOf()).toEqual(cwds)
    }
    expect(warnings).toEqual([])
  })

  it('新版本另记按对话 id 的归属：目录对照仍只有版本号和目录两项，0.2.0 读得回旧条目、接着写，读得懂自己写出的；它不动按对话 id 的那份', async () => {
    const warnings: string[] = []
    const fresh = currentWriter(() => NOW, warnings, async () => {})
    const old = await openRelease020Runtime({ root, now: () => NOW, warnings })
    await Promise.all([fresh.writer.requestWorkspace('/new-cwd', WS), fresh.writer.requestSessionWorkspace('s1', WS)])
    expect(JSON.parse(await viewText(GUI_WORKSPACE_MAP_FILE))).toEqual({ version: GUI_VIEW_VERSION, cwds: { '/new-cwd': WS } })
    const sessions = await viewText(GUI_SESSION_WORKSPACE_MAP_FILE)

    await old.views.requestWorkspace('/old-cwd', WS)
    const read = (await loadRelease020ParseView())('workspaces', await viewText(GUI_WORKSPACE_MAP_FILE))
    expect(read).toEqual({ status: 'ready', data: { version: old.viewVersion, cwds: { '/new-cwd': WS, '/old-cwd': WS } } })
    expect(await viewText(GUI_SESSION_WORKSPACE_MAP_FILE)).toBe(sessions)
    expect(warnings).toEqual([])
  })
})
