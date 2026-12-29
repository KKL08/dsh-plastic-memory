import { expect, it } from 'vitest'
import { CALL_CAP_RESET_EVENTS, DIALOGUE_CALL_LIMIT } from '../../src/tools/dialogue-call-cap.ts'
import { IN_SNAPSHOT_NOTE } from '../../src/tools/search.ts'
import { dialogueNote } from '../../src/search/dialogue-format.ts'
import { fakeExec } from '../helpers/exec.ts'
import { hostSession } from '../helpers/host-session.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { setup } from '../helpers/plugin-setup.ts'

registerPluginCleanup()

it('会话事件、发送点、工具执行认同一个会话对象：带入过的检索只给说明，检索次数按事件清零，压缩后重新带入', async () => {
  const t = await setup()
  await t.putGlobal({ id: 'mem_core', type: 'preference', name: '回答风格', summary: '回答风格', content: '回答先给结论' })
  type Found = { hits: Array<{ content: string }>; dialogueText?: string }
  const search = async (session: object) =>
    await t.tool('memory_search').execute({ query: '结论' }, fakeExec({ agent: { session, options: {} } } as never)) as Found
  const isLimited = (found: Found) => found.dialogueText?.includes(dialogueNote('dialogue-search-limit')) ?? false
  const onEvent = (type: string) => t.listeners.get('session/event')!(t.session, { type, time: 5_000, data: {} })
  // 同一个 id 的另一个会话对象：不共用这一个的状态
  const twin = hostSession('sess-hot', { cwd: t.session.header.cwd })

  // 会话事件开始计数，发送点带入；工具执行两样都看得到
  onEvent(CALL_CAP_RESET_EVENTS.turnStart)
  await t.withSessionView('write', t.assembleOnce)
  for (let i = 0; i < DIALOGUE_CALL_LIMIT; i++) {
    const found = await search(t.session)
    expect(isLimited(found)).toBe(false)
    expect(found.hits.map(h => h.content)).toEqual([IN_SNAPSHOT_NOTE])
  }
  expect(isLimited(await search(t.session))).toBe(true)
  const other = await search(twin)
  expect(isLimited(other)).toBe(false)
  expect(other.hits.map(h => h.content)).toEqual(['回答先给结论'])

  onEvent(CALL_CAP_RESET_EVENTS.turnStart)
  expect(isLimited(await search(t.session))).toBe(false)

  // 压缩结束后，发送点按压缩后重新带入
  t.endCompaction(6_000)
  await t.withSessionView('write', t.assembleOnce)
  await t.sessionView(v => expect(v).toMatchObject({ origin: 'compacted', compactedAt: 6_000, injectedIds: ['mem_core'] }))
})
