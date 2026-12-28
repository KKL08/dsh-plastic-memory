import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCordisHostSession } from '../../src/hosts/dsh/cordis-host-session.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { DialogueCatchup, RECONCILE_INTERVAL_MS } from '../../src/tools/dialogue-catchup.ts'
import { attributionBy, ownDirectory } from './attribution.ts'
import { turnOpenedBy } from './session-log.ts'

const APP = '/work/app'

/** 清单里没有的会话，按会话标识查元数据时宿主怎么答：抛错、答没有、或答得出。 */
export type StatAnswer = (id: string) => Promise<unknown>

/**
 * 真实对话记录库、真实分词器、真实的宿主适配器，宿主服务是桩（宿主边界）。cur 是当前会话，一直在清单里；
 * others 开头也在，unlist 之后不在，读日志抛错。stat 传 null 是宿主没有这个查询。用完调 close。
 */
export async function unlistedDialogue(options: { others?: string[]; stat: StatAnswer | null }) {
  const dir = await mkdtemp(join(tmpdir(), 'pm-dialogue-unlisted-'))
  const warnings: string[] = []
  const log = { info() {}, warn: (message: string) => { warnings.push(message) }, error() {} }
  const store = new DialogueRecordStore({ path: join(dir, 'dialogue-records.sqlite'), log })
  const clock = { now: 100_000 }
  let listed = ['cur', ...options.others ?? ['old']]
  let { stat } = options
  const asked: string[] = []
  const marked = new Set<string>()
  const persistence = {
    list: async () => listed.map(id => ({ header: { id }, sizeBytes: 12 })),
    ...stat !== null && {
      stat: async (id: string) => {
        asked.push(id)
        return listed.includes(id) ? { header: { id }, sizeBytes: 12 } : stat!(id)
      },
    },
  }
  const services: Record<string, unknown> = {
    sessionQuery: {
      listSessions: async () => listed.map(id => ({ header: { id, cwd: APP }, live: false })),
      readSession: async (id: string) => {
        if (!listed.includes(id)) throw new Error('session log is unavailable')
        const { header, ...log } = turnOpenedBy('user')
        return { ...log, session: { ...header, id } }
      },
    },
    sessionPersistence: persistence,
  }
  const catchup = new DialogueCatchup({
    store, host: createCordisHostSession({ lookup: name => services[name], logger: log, attribution: attributionBy() }), log,
    noReview: { isMarkedNoReview: async id => marked.has(id), sessionIds: async () => new Set(marked) },
    tokenizer: dialogueTokenizer, workspacesOf: ownDirectory, knownWorkspaces: async () => [APP], isEnabled: () => true,
    sessionStore: join(dir, 'sessions'), now: () => clock.now, pause: async () => {},
  })
  return {
    warnings,
    /** 按会话标识问过宿主的会话。 */
    asked,
    marked,
    unlist: (...ids: string[]) => { listed = listed.filter(id => !ids.includes(id)) },
    answer: (next: StatAnswer) => { stat = next },
    /** 到点再对一次账，返回库里还有原话的会话。 */
    reconcile: async () => {
      clock.now += RECONCILE_INTERVAL_MS
      const r = await catchup.beforeSearch({ sessionId: 'cur', workspacePath: APP, isSubagent: false }, 1_000, 1_000)
      if (r.kind !== 'ready') throw new Error(`原话库用不了：${r.kind}`)
      return store.sessionIds(r.gen).filter(id => store.segmentsOf(r.gen, id, 0, Number.MAX_SAFE_INTEGER).length > 0)
    },
    close: async () => {
      store.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
