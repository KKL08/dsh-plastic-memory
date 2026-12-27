import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCordisHostSession } from '../../src/cordis-host-session.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { DialogueCatchup, RECONCILE_INTERVAL_MS } from '../../src/tools/dialogue-catchup.ts'
import { attributionBy, ownDirectory } from '../helpers/attribution.ts'
import { readUserTurn } from '../helpers/session-log.ts'

// 宿主列会话时，表头解析不了的会被跳过、不报错。对账时清单里少了一个会话，日志其实还在：不能当成会话删了去清它的原话。
// 真实对话记录库、真实分词器、真实的宿主适配器，宿主服务是桩（宿主边界）。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。

const quiet = { info() {}, warn() {}, error() {} }
const APP = '/work/app'

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => { await cleanup?.() })

/**
 * 收过 old 的原话之后，宿主的清单里不再有它，再对一次账。
 * deleted：日志真的删了，按 id 查元数据答没有；header-unreadable：日志还在，表头解析不了，按 id 查会抛错。两种读日志都抛错。
 */
async function reconciled(state: 'deleted' | 'header-unreadable') {
  const dir = await mkdtemp(join(tmpdir(), 'pm-dialogue-unlisted-'))
  const store = new DialogueRecordStore({ path: join(dir, 'dialogue-records.sqlite'), log: quiet })
  cleanup = async () => {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
  const clock = { now: 100_000 }
  let isOldListed = true
  const listed = () => ['cur', ...(isOldListed ? ['old'] : [])]
  const services: Record<string, unknown> = {
    sessionQuery: {
      listSessions: async () => listed().map(id => ({ header: { id, cwd: APP }, live: false })),
      readSession: async (id: string) => {
        if (!listed().includes(id)) throw new Error('session log is unavailable')
        return readUserTurn()
      },
    },
    sessionPersistence: {
      list: async () => listed().map(id => ({ header: { id }, sizeBytes: 12 })),
      stat: async (id: string) => {
        if (listed().includes(id)) return { header: { id }, sizeBytes: 12 }
        if (state === 'header-unreadable') throw new Error('unsupported session format')
        return undefined
      },
    },
  }
  const catchup = new DialogueCatchup({
    store, host: createCordisHostSession({ lookup: name => services[name], logger: quiet, attribution: attributionBy() }), log: quiet,
    noReview: { isMarkedNoReview: async () => false, sessionIds: async () => new Set() },
    tokenizer: dialogueTokenizer, workspacesOf: ownDirectory, knownWorkspaces: async () => [APP], isEnabled: () => true,
    sessionStore: join(dir, 'sessions'), now: () => clock.now, pause: async () => {},
  })
  const search = async () => {
    const r = await catchup.beforeSearch({ sessionId: 'cur', workspacePath: APP, isSubagent: false }, 1_000, 1_000)
    if (r.kind !== 'ready') throw new Error(`原话库用不了：${r.kind}`)
    return store.sessionIds(r.gen).sort()
  }
  const before = await search()
  isOldListed = false
  clock.now += RECONCILE_INTERVAL_MS
  return { before, after: await search() }
}

it('会话真的删了：下次对账清掉它的原话', async () => {
  expect(await reconciled('deleted')).toEqual({ before: ['cur', 'old'], after: ['cur'] })
})

describe('日志还在、表头解析不了，宿主的清单里没有它', () => {
  it('前提：之前收过它的原话', async () => {
    expect((await reconciled('header-unreadable')).before).toEqual(['cur', 'old'])
  })

  it.fails('它的原话留着', async () => {
    expect((await reconciled('header-unreadable')).after).toEqual(['cur', 'old'])
  })
})
