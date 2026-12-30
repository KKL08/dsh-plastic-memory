import { expect, it } from 'vitest'
import { dialogueNote } from '../../src/search/dialogue-format.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { dialogueTimer, setup } from '../helpers/plugin-setup.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { FakeSessionSearch } from '../helpers/session-search-host.ts'

registerPluginCleanup()

const TEXT = '周末去海边看日出'
// 同一会话里再搜到只列引用，不再给正文
const REF = 'sess-a#1'

it('索引没建完时宿主就绪后查宿主，服务停用或撤下后查自己的已建部分', async () => {
  const time = 1_000_000
  // 暂不触发后台收录，让检索只追活跃会话，记录库还没标记建完。
  const { timer } = dialogueTimer()
  const services: Record<string, unknown> = {
    timer,
    sessionQuery: {
      listSessions: async () => ['sess-a', 'sess-hot'].map(id => ({ header: { id, cwd: t.session.header.cwd }, live: true })),
      readSession: async (id: string) => ({
        session: { id, cwd: t.session.header.cwd }, inheritedEventCount: 0,
        events: [{ type: 'turn/start', seq: 0, time }, messageFrom('user', 1, id === 'sess-a' ? TEXT : '别的', time)],
      }),
    },
  }
  const t = await setup({}, services)
  const search = async () => JSON.stringify(await t.tool('memory_search').execute({ source: 'dialogue', query: '海边' }, t.exec))
  expect(await search()).toContain(REF)

  const host = new FakeSessionSearch()
  const match = { field: 'prompt', seq: 1, time, snippet: TEXT, highlights: [] }
  host.frames = [{ type: 'matches', items: [{ sessionId: 'sess-a', createdAt: time, match }] }, { type: 'done', hasMore: false, complete: true }]
  host.within = { items: [match], hasMore: false, complete: true }
  host.enabled = false
  services.sessionSearch = host
  expect(await search()).toContain(REF)
  expect(host.requests).toEqual([])

  host.enabled = true
  expect(await search()).toContain(REF)
  expect(host.requests[0]).toMatchObject({ method: 'stream', query: { query: '"海边"', includeSessionIds: ['sess-a', 'sess-hot'] } })

  const asked = host.requests.length
  for (const stop of [() => { host.enabled = false }, () => { delete services.sessionSearch }]) {
    stop()
    const text = await search()
    expect(text).not.toContain(dialogueNote('dialogue-unavailable'))
    expect(text).toContain('原话的关键词索引还在建')
    expect(text).toContain(REF)
  }
  expect(host.requests).toHaveLength(asked)
})
