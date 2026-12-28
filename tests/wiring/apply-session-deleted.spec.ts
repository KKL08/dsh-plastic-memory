import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { DIALOGUE_RECORDS_FILE } from '../../src/storage/paths.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { dialogueTimer, setup } from '../helpers/plugin-setup.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { equalEmbeddings } from '../helpers/vector.ts'

registerPluginCleanup()

type Plugin = Awaited<ReturnType<typeof setup>>

const TEXT = '周末去海边看日出'

/** 宿主的会话查询：几个会话说过同一句话；remove 之后清单里没有它，日志也读不到。 */
function hostSessions(cwd: () => string) {
  const ids = new Set(['sess-a', 'sess-b', 'sess-hot'])
  const time = Date.now()
  return {
    remove: (id: string) => { ids.delete(id) },
    sessionQuery: {
      listSessions: async () => [...ids].map(id => ({ header: { id, cwd: cwd() }, live: true })),
      readSession: async (id: string) => {
        if (!ids.has(id)) throw new Error('session not found')
        return { session: { id, cwd: cwd() }, inheritedEventCount: 0, events: [{ type: 'turn/start', seq: 0, time }, messageFrom('user', 1, TEXT, time)] }
      },
    },
  }
}

async function start(raw: object = {}, services: Parameters<typeof setup>[1] = {}) {
  const host = hostSessions(() => t.session.header.cwd!)
  const t: Plugin = await setup(raw, { ...services, sessionQuery: host.sessionQuery })
  return { t, host }
}

const search = (t: Plugin, args: object) => t.tool('memory_search').execute(args, t.exec)
const recordsPath = (t: Plugin) => join(localStateDir(t.memoryRoot), DIALOGUE_RECORDS_FILE)

/** 记录库里每个会话还留着几段、几轮、几条排队记录。 */
function rowsOf(t: Plugin, sessionId: string) {
  const db = new DatabaseSync(recordsPath(t), { readOnly: true })
  try {
    const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE session_id = ?`).get(sessionId) as { n: number }).n
    return { segments: count('segments'), turns: count('turns'), queue: count('queue') }
  } finally {
    db.close()
  }
}

/** 让会话在待建队列里也有一条，和收好的段、轮次一起验。 */
function enqueue(t: Plugin, ...sessionIds: string[]) {
  const store = new DialogueRecordStore({ path: recordsPath(t), log: { info() {}, warn() {}, error() {} } })
  try {
    const state = store.state()
    if (state.status === 'none') throw new Error('记录库还没建')
    store.enqueue(state.read.gen, sessionIds)
  } finally {
    store.close()
  }
}

/** 记忆根下全部记忆文件的内容。 */
async function memoryFiles(t: Plugin) {
  const names = (await readdir(t.memoryRoot, { recursive: true })).filter(name => name.endsWith('.md') && !name.startsWith('.')).sort()
  return Promise.all(names.map(async name => [name, await readFile(join(t.memoryRoot, name), 'utf8')]))
}

const announce = (t: Plugin, ...sessionIds: string[]) => t.listeners.get('workspace/session-deleted')!({ sessionIds })

it.each([
  ['开着', undefined],
  ['关着', { search: { source: 'memory', memoryQuotes: false } }],
] as const)('用户在宿主里删除会话，原话功能%s时都当场清掉它的段、轮次和排队记录，别的会话和记忆文件不动', async (_, off) => {
  const { t } = await start()
  await search(t, { source: 'dialogue', query: '海边' })
  expect(await t.save({ name: '出游计划', type: 'knowledge', content: TEXT, messageRef: 'sess-a#1' })).toMatchObject({ kind: 'saved' })
  if (off !== undefined) await t.update(off)
  enqueue(t, 'sess-a', 'sess-b')
  const kept = { segments: 1, turns: 1, queue: 1 }
  expect([rowsOf(t, 'sess-a'), rowsOf(t, 'sess-b')]).toEqual([kept, kept])
  const before = await memoryFiles(t)
  expect(before.length).toBeGreaterThan(0)

  // 库里没有的会话 id 夹在中间，不报错，也不挡后面的
  announce(t, 'never-collected', 'sess-a')

  expect([rowsOf(t, 'sess-a'), rowsOf(t, 'sess-b')]).toEqual([{ segments: 0, turns: 0, queue: 0 }, kept])
  expect(await memoryFiles(t)).toEqual(before)
})

it('会话删掉之后，搜到这条记忆时和回查两种出处时，都说得出会话已不在', async () => {
  const { t, host } = await start()
  await search(t, { source: 'dialogue', query: '海边' })
  const { record } = await t.save({ name: '出游计划', type: 'knowledge', content: TEXT, messageRef: 'sess-a#1' })
  await t.putGlobal({ id: 'mem_written', name: '看日出', content: TEXT, source: { sessionId: 'sess-a', eventRange: [0, 1], sourceMode: 'user-explicit' } })
  const source = t.tool('memory_source')
  const read = async (args: object) => JSON.stringify(await source.execute(args, t.exec))
  expect(await read({ memoryId: record!.id, anchor: 2 })).toContain(TEXT)
  expect(await read({ memoryId: 'mem_written' })).toContain(TEXT)

  host.remove('sess-a')
  announce(t, 'sess-a')

  const { hits } = await search(t, { source: 'memory', query: '看日出' }) as { hits: Array<{ id: string; quote?: string }> }
  expect(hits.find(hit => hit.id === 'mem_written')?.quote).toContain('出处的会话已不在')
  expect(await source.execute({ memoryId: record!.id, anchor: 2 }, t.exec)).toEqual({ kind: 'unavailable', memoryId: record!.id, reason: '出处的会话已不在' })
  expect(await source.execute({ memoryId: 'mem_written' }, t.exec)).toEqual({ kind: 'unavailable', memoryId: 'mem_written', reason: '原始会话读不到（可能已删除）' })
})

/** 向量库里还有引用的会话，和存着的段向量数。 */
async function vectorRefs(t: Plugin) {
  const dir = localStateDir(t.memoryRoot)
  const [file] = (await readdir(dir)).filter(name => /^vectors-.*\.sqlite$/.test(name))
  const db = new DatabaseSync(join(dir, file!), { readOnly: true })
  try {
    return {
      sessions: db.prepare('SELECT DISTINCT session_id AS id FROM segment_refs ORDER BY id').all().map(row => row.id),
      vectors: (db.prepare('SELECT count(*) AS n FROM segment_vectors').get() as { n: number }).n,
    }
  } finally {
    db.close()
  }
}

it('会话删掉之后，指向它的向量引用等下一次回填对账清掉，别的会话还在用的同一段向量留着', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(equalEmbeddings)
  try {
    const { timer, step } = dialogueTimer()
    const { t, host } = await start({ search: { semantic: { enabled: true, baseUrl: 'https://embed.test', model: 'test' } } }, { timer })
    await search(t, { source: 'dialogue', query: '海边' })
    await step()
    expect(await vectorRefs(t)).toEqual({ sessions: ['sess-a', 'sess-b', 'sess-hot'], vectors: 1 })

    host.remove('sess-a')
    announce(t, 'sess-a')
    await step()

    expect(await vectorRefs(t)).toEqual({ sessions: ['sess-b', 'sess-hot'], vectors: 1 })
  } finally {
    fetcher.mockRestore()
  }
})
