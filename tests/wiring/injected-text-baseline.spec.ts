import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { snapshotTextOf } from '../../src/snapshot-message.ts'
import { bootScene, fixClock } from '../helpers/baseline-scene.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'

// 带进会话的文字逐字比对：同一批记忆经 agent/pre-step 走一步，快照正文、发给模型的整条快照消息、
// 别的会话改过记忆之后的变化通知，各和 tests/fixtures/injected-text/ 里的基准文件相同。

registerPluginCleanup()

const savedTz = process.env.TZ
beforeAll(() => { process.env.TZ = 'Asia/Singapore' })
afterAll(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz })
beforeEach(fixClock)
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const baseline = (name: string) => `../fixtures/injected-text/${name}`
/** 整条消息的文本；宿主给每条消息另编的 id 不比。 */
const messageText = ({ id: _id, ...message }: UserMessage) => `${JSON.stringify(message, null, 2)}\n`

describe('带进会话的文字和基准文件逐字相同', () => {
  it('上限以内：全文区、主题目录、只带标题的成员行；整条消息的正文和来源', async () => {
    const t = await bootScene()
    const messages = await t.step(t.openSession('sess-main'), 1)
    expect(messages).toHaveLength(1)
    await expect(`${t.mask(snapshotTextOf(messages[0]!)!)}\n`).toMatchFileSnapshot(baseline('snapshot.txt'))
    await expect(t.mask(messageText(messages[0]!))).toMatchFileSnapshot(baseline('snapshot-message.json'))
  })

  it('严格按上限：装不下的记忆不带', async () => {
    const t = await bootScene({ snapshotTokenBudget: 260, snapshotOverflow: 'strict' })
    const [message] = await t.step(t.openSession('sess-main'), 1)
    await expect(`${t.mask(snapshotTextOf(message!)!)}\n`).toMatchFileSnapshot(baseline('snapshot-strict.txt'))
  })

  it('变化通知：别的会话改了内容、删了一条、把一条提升到全局', async () => {
    const t = await bootScene({ governance: { toolLoading: 'eager' } })
    const main = t.openSession('sess-main')
    await t.step(main, 1)
    const other = t.openSession('sess-other')
    t.later()
    expect(await t.call(other, 'memory_save', {
      action: 'update', id: 'mem_a_port', change: 'correct', sourceMode: 'user-explicit', summary: '开发端口 4000', edits: [{ oldString: '3000', newString: '4000' }],
    })).toMatchObject({ kind: 'updated' })
    t.later()
    await t.call(other, 'memory_forget', { ids: ['mem_g_stale'], reason: '不再适用' })
    t.later()
    expect(await t.call(other, 'memory_promote', { ids: ['mem_a_commit'], target: 'global' })).toMatchObject({ promoted: [{ id: 'mem_a_commit', target: 'global' }] })
    t.later()
    const messages = await t.step(main, 2)
    expect(messages).toHaveLength(1)
    await expect(t.mask(messageText(messages[0]!))).toMatchFileSnapshot(baseline('change-notice.json'))
  })
})
