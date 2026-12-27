import { expect, it } from 'vitest'
import { dialogueNote } from '../../src/search/dialogue-format.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { setup } from '../helpers/plugin-setup.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { FakeSessionSearch } from '../helpers/session-search-host.ts'

registerPluginCleanup()

const TEXT = '周末去海边看日出'
// 同一会话里再搜到只列引用，不再给正文
const REF = 'sess-a#1'

it('宿主的会话搜索服务晚于插件就绪：就绪前查自建索引，就绪后查宿主；之后服务停用或撤下，只说原话查不了，不回到自建索引', async () => {
  const time = Date.now()
  const services: Record<string, unknown> = {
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
    expect(text).toContain(dialogueNote('dialogue-unavailable'))
    expect(text).not.toContain(REF)
  }
  expect(host.requests).toHaveLength(asked)
})
