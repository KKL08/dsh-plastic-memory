import { mkdir, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { GUI_CHECKUP_VIEW_FILE, GUI_PROJECTS_VIEW_FILE, GUI_SESSION_WORKSPACE_MAP_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_WORKSPACE_MAP_FILE, sessionViewFile } from '../../src/gui/contract.ts'
import { bootScene, fixClock } from '../helpers/baseline-scene.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { dialogueTimer } from '../helpers/plugin-setup.ts'
import { readUserTurn } from '../helpers/session-log.ts'

// 界面读的视图文件逐字段比对（连同字段先后）：全局视图、体检视图、会话视图、会话归属对照，
// 各和 tests/fixtures/gui-views/ 里的基准文件相同。

registerPluginCleanup()

const savedTz = process.env.TZ
beforeAll(() => { process.env.TZ = 'Asia/Singapore' })
afterAll(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz })
beforeEach(fixClock)
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** 等后台的写入落盘。不用 vi.waitFor：时钟是固定的，它每查一次都会把时钟往前拨。 */
async function until(isDone: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 5_000
  while (!(await isDone())) {
    if (performance.now() > deadline) throw new Error('等了 5 秒还没写出来')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

it('写出的视图文件和基准文件相同；后台收对话记录、记录哪些目录有会话在跑时解析的目录不进会话归属对照', async () => {
  const dialogue = dialogueTimer()
  const agents: Array<{ status: string; session: object }> = []
  const listed: Array<{ header: { id: string; cwd: string } }> = []
  const t = await bootScene({}, {
    timer: dialogue.timer, agents: { list: () => agents }, sessionQuery: { readSession: readUserTurn, listSessions: async () => listed },
  })
  const listedCwd = join(t.alpha, 'docs')
  const runningCwd = join(t.beta, 'app')
  for (const dir of [listedCwd, runningCwd]) await mkdir(dir, { recursive: true })
  listed.push({ header: { id: 'sess-listed', cwd: listedCwd } })

  const session = t.openSession('sess-main')
  t.listeners.get('session/created')!(session)
  await t.step(session, 1)
  // 体检视图内容没变就不重写，停在第一次写的时刻：先等启动那遍写完，再拨时钟
  await t.command(session, '/memory refresh-views')
  t.later()
  expect(await t.call(session, 'memory_save', {
    action: 'create', name: '周会时间', type: 'project', scope: 'workspace', content: '项目周会在每周三上午十点开。', summary: '周会每周三十点', sourceMode: 'user-explicit',
  })).toMatchObject({ kind: 'saved' })

  // 另一个目录里有会话在跑：等它解析出来、写进共享的活动表
  const running = { status: 'running', session: { header: { cwd: runningCwd } } }
  agents.push(running)
  t.listeners.get('agent/status')!({ agent: running, status: 'running' })
  const activityDir = join(t.memoryRoot, '.state', 'activity')
  await until(async () => {
    const files = await readdir(activityDir).catch(() => [])
    const entries = await Promise.all(files.filter(f => f.endsWith('.json')).map(f => readFile(join(activityDir, f), 'utf8')))
    return entries.some(text => text.includes(`${JSON.stringify(t.beta)}:`))
  })
  // 后台收一次对话记录：列出的会话要按目录判断属于哪个项目
  expect(t.resolved).not.toContain(listedCwd)
  await dialogue.step()
  expect(t.resolved).toContain(listedCwd)

  expect(await t.command(session, '/memory refresh-views')).toMatchObject({ ok: true })
  const dir = join(t.memoryRoot, GUI_VIEW_DIR)
  const sessionView = sessionViewFile('sess-main')
  const files = [...Object.values(GUI_VIEW_FILES), GUI_CHECKUP_VIEW_FILE, GUI_PROJECTS_VIEW_FILE, GUI_WORKSPACE_MAP_FILE, GUI_SESSION_WORKSPACE_MAP_FILE, sessionView]
  const written = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(e => e.isFile()).map(e => join(e.parentPath, e.name))
  expect(written.sort()).toEqual(files.map(f => join(dir, f)).sort())

  const map = JSON.parse(await readFile(join(dir, GUI_WORKSPACE_MAP_FILE), 'utf8')) as { cwds: Record<string, string> }
  expect(map.cwds).toEqual({ [t.cwd]: t.alpha })
  expect(JSON.parse(await readFile(join(dir, GUI_SESSION_WORKSPACE_MAP_FILE), 'utf8'))).toMatchObject({ sessions: { 'sess-main': t.alpha } })
  for (const file of files) {
    const text = t.mask(JSON.stringify(JSON.parse(await readFile(join(dir, file), 'utf8')), null, 2))
    await expect(`${text}\n`).toMatchFileSnapshot(`../fixtures/gui-views/${file === sessionView ? 'session.json' : file}`)
  }
})
