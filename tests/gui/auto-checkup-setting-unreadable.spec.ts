import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { checkupKey, type CheckupView } from '../../src/gui/contract.ts'
import type { Scope } from '../../src/scope.ts'
import { env, OTHER_WS, root, SESSION_WS } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { corruptFile } from '../helpers/read-faults.ts'

// 「全部」开着自动体检、一个项目单独设成仅手动，这份设置此刻读不出：不能当成没设、跟着「全部」跑。
// 调度器按体检视图里的频率和到期决定查哪些范围。真实目录。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。

const MANUAL: Scope = { kind: 'workspace', workspacePath: SESSION_WS }
const FOLLOWING: Scope = { kind: 'workspace', workspacePath: OTHER_WS }
const statusOf = (view: CheckupView, scope: Scope) => view.scopes.find(s => s.scope.kind === 'workspace' && scope.kind === 'workspace' && s.scope.workspacePath === scope.workspacePath)

/** 弄坏「仅手动」那份设置前后各生成一次体检视图。 */
async function scenario() {
  const e = env()
  for (const [id, workspacePath] of [['mem_a', SESSION_WS], ['mem_b', OTHER_WS]] as const) await e.store.create(record({ id, scope: 'workspace', workspacePath }))
  await e.run({ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 7 })
  await e.run({ cmd: 'set-auto-checkup', scope: MANUAL, frequency: 'manual' })
  const before = await e.readCheckupView()
  await corruptFile(join(root, STATE_DIR, 'auto-checkups', `${createHash('sha1').update(checkupKey(MANUAL)).digest('hex')}.json`))
  const setting = await e.sidecar.autoCheckups.get(checkupKey(MANUAL))
  // 重新生成视图：改「全部」的频率会重写它
  await e.run({ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 3 })
  return { before, setting, after: await e.readCheckupView() }
}

describe('一个项目「仅手动」的自动体检设置读不出', () => {
  it('前提：读得出时这个项目仅手动、不到期；之后设置读不出，视图重新生成过', async () => {
    const { before, setting, after } = await scenario()
    expect(statusOf(before, MANUAL)).toMatchObject({ frequency: 'manual', isDue: false })
    expect(setting).toBeUndefined()
    expect(after.scopes.length).toBe(before.scopes.length)
    expect(statusOf(after, MANUAL)).toBeDefined()
  })

  it('跟随「全部」的另一个项目照常到期', async () => {
    const { after } = await scenario()
    expect(statusOf(after, FOLLOWING)).toMatchObject({ frequency: 3, isDue: true })
  })

  it.fails('这个项目不到期，不自动体检', async () => {
    const { after } = await scenario()
    expect(statusOf(after, MANUAL)?.isDue).toBe(false)
  })
})
