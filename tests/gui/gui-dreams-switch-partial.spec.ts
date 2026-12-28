import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { OTHER_WS, SESSION_WS, env, ok, root } from '../helpers/gui-command-env.ts'
import { breakMidway, clearReadFaults, failRead } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'

// 改默认的梦境、回看补记开关：默认值已经写下，有项目的记录恰好读不出。命令说部分完成，不说没存上，视图和调度器照样跟上。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(clearReadFaults)

it.each(['set-dreams', 'set-session-review'] as const)('%s 改默认值，一个项目没推进：回部分完成，视图里默认值已经变了，日志点名那个项目；再提交一次补齐', async cmd => {
  const warns: string[] = []
  const e = env({ withDreams: true, log: { info() {}, error() {}, warn: message => { warns.push(message) } } })
  const all = { kind: 'all' } as const
  for (const workspacePath of [SESSION_WS, OTHER_WS]) {
    await e.store.create(record({ id: `mem_${workspacePath === OTHER_WS ? 'o' : 's'}`, scope: 'workspace', workspacePath }))
    // 改的是哪个开关，项目就跟随哪个，另一个单独开着
    ok(await e.run({ cmd: cmd === 'set-dreams' ? 'set-session-review' : 'set-dreams', scope: { kind: 'workspace', workspacePath }, enabled: true }))
  }
  ok(await e.run({ cmd, scope: all, enabled: true }))
  const notified = e.dreamsChanges.count
  const path = join(root, STATE_DIR, 'dreams', `${createHash('sha1').update(OTHER_WS).digest('hex')}.json`)
  const fault = breakMidway({ read: path, nth: 2 }, () => failRead(path))
  const partial = ok(await e.run({ cmd, scope: all, enabled: false }))
  expect(fault.isBroken()).toBe(true)
  expect(partial.isPartial).toBe(true)
  expect(e.dreamsChanges.count).toBe(notified + 1)
  const view = await e.readCheckupView()
  expect(cmd === 'set-dreams' ? view.dreams?.defaultEnabled : view.dreams?.defaultSessionReview).toBe(false)
  const [warned] = warns.filter(w => w.includes('默认设置已经生效'))
  expect(warned).toContain('再提交一次补齐')
  expect(warned).toContain(OTHER_WS)
  expect(warned).not.toContain(SESSION_WS)
  const retried = ok(await e.run({ cmd, scope: all, enabled: false }))
  expect(retried.isPartial).toBeUndefined()
  expect((await e.sidecar.dreams.get(OTHER_WS))?.reviewEpoch).toMatchObject({ isOn: false, allRev: 2 })
})
