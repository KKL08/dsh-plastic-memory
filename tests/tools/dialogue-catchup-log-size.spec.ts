import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { interruptedTurnClosers, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { DatabaseSync } from 'node:sqlite'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import { dialogueTokenizer, type DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { CATCHUP_LOG_READ_TIMEOUT_MS, DialogueCatchup, RECONCILE_INTERVAL_MS, type DialogueCatchupDeps } from '../../src/tools/dialogue-catchup.ts'
import { searchAfterCatchup } from '../helpers/dialogue-batch.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { secondConnection } from '../helpers/second-connection.ts'

let dir: string
let tokenizer: DialogueTokenizer
const stores: Array<{ close(): void }> = []
const log = { info() {}, warn() {}, error() {} }
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dialogue-size-'))
  tokenizer = await dialogueTokenizer({ log })
})
afterEach(async () => {
  vi.useRealTimers()
  for (const store of stores.splice(0)) store.close()
  removeTree(dir)
})
const event = (seq: number, type: string, data: unknown = {}): RawEvent => ({ seq, type, time: 1000 + seq, data })
const message = (seq: number, text: string) => event(seq, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } })
const turn = (seq = 0, text = 'alpha') => [event(seq, 'turn/start', { turn: 1 }), message(seq + 1, text), event(seq + 2, 'turn/end', { reason: { kind: 'completed' } })]

function world(events = turn()) {
  return { events, now: 1000, marked: false, isSeeded: false, isUnreadable: false, sizes: 'normal' as 'normal' | 'null' | 'missing', reads: 0, afterRead: async () => {} }
}
function rig(w: ReturnType<typeof world>, isLive = false, extra: Partial<DialogueCatchupDeps> = {}) {
  const store = new DialogueRecordStore({ path: join(dir, 'records.sqlite'), log })
  const size = () => w.events.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e)), 0)
  const host = {
    async listSessions() { return [{ id: 's', cwd: '/project', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive }] },
    async sessionLogSizes() { return w.sizes === 'null' ? null : new Map(w.sizes === 'missing' ? [] : [['s', size()]]) },
    async readSessionLog(): Promise<SessionLog | null> {
      w.reads += 1
      if (w.isUnreadable) return null
      const events = [...w.events]
      const result = { header: { id: 's', isSeeded: w.isSeeded }, inheritedEventCount: w.isSeeded ? undefined : 0,
        events: isLive ? events : [...events, ...interruptedTurnClosers(events as SessionEvent[])] }
      await w.afterRead()
      return result
    },
  }
  const deps: DialogueCatchupDeps = {
    store, keywordDir: dir, host, log, tokenizer: async () => tokenizer, workspacesOf: ownDirectory,
    knownWorkspaces: async () => ['/project'], sessionStore: '/sessions', isEnabled: () => true,
    noReview: { isMarkedNoReview: async () => w.marked, sessionIds: async () => new Set(w.marked ? ['s'] : []) },
    now: () => w.now, pause: async () => {}, ...extra,
  }
  const catchup = new DialogueCatchup(deps)
  const gen = () => { const s = store.state(); if (s.status === 'none') throw new Error('库尚未建立'); return s.write.gen }
  const texts = () => store.segmentsOf(gen(), 's', 0, 10000).map(r => r.text)
  const recorded = () => store.session(gen(), 's')!.logSize
  const next = async (budget = 1000) => { w.now += RECONCILE_INTERVAL_MS; return catchup.advance(budget) }
  stores.push({ close: () => catchup.stop() })
  const find = async (query: string) => (await searchAfterCatchup(catchup, gen(), tokenizer, query)).map(m => m.seq)
  return { store, host, catchup, gen, texts, recorded, size, next, find }
}

describe('按日志大小同步', () => {
  it('两个实例共用一个库文件，开着的一方停掉后另一方收到最后的消息', async () => {
    const w = world()
    const writer = rig(w, true)
    const reader = rig(w)
    await writer.catchup.advance(1000)
    await reader.catchup.advance(1000)
    w.events.push(...turn(3, 'omega'))
    writer.catchup.stop()
    await reader.next()
    expect(reader.texts()).toEqual(['alpha', 'omega'])
  })

  it('别的进程未结束的一轮只收到真实事件，追加后真实结果和回答都能查到', async () => {
    const w = world([event(0, 'turn/start', { turn: 1 }), event(1, 'step/start', { turn: 1, step: 1 }),
      event(2, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'tool-call', id: 'call', name: 'read', arguments: '{}' }] } }),
      event(3, 'tool/call', { callId: 'call', turn: 1, step: 1 })])
    const r = rig(w)
    await r.catchup.advance(1000)
    expect(r.texts()).toEqual([])
    expect(r.store.session(r.gen(), 's')!.watermark).toBe(3)
    expect(r.recorded()).toBe(r.size())
    w.events.push({ ...event(4, 'tool/result', { turn: 1, step: 1, message: { source: { callId: 'call' }, content: [{ type: 'text', text: 'result' }] } }), surfaceOp: 'append' } as RawEvent,
      message(5, 'answer'), event(6, 'step/end'), event(7, 'turn/end', { reason: { kind: 'completed' } }))
    await r.next()
    expect(r.texts()).toEqual(['result', 'answer'])
    expect(await r.find('answer')).toEqual([5])
  })

  it('两轮之间读过的会话在下一次对账收到续写的消息', async () => {
    const w = world(); const r = rig(w)
    await r.catchup.advance(1000)
    w.events.push(...turn(3, 'omega'))
    await r.next()
    expect(r.texts()).toEqual(['alpha', 'omega'])
    expect(r.recorded()).toBe(r.size())
  })

  it('已收过的关闭会话大小相等时不排队，大小为空或不同就排队', async () => {
    const w = world(); const r = rig(w)
    await r.catchup.advance(1000)
    await r.next(0)
    expect(r.store.queued(r.gen(), 10)).toEqual([])
    expect(w.reads).toBe(1)
    w.events.push(...turn(3))
    await r.next(0)
    expect(r.store.queued(r.gen(), 10)).toEqual(['s'])
    await r.catchup.advance(1000)
    r.store.removeSession('s')
    r.store.startSession(r.gen(), 's', { cwd: '/project', isSubagent: false })
    expect(r.recorded()).toBeNull()
    await r.next(0)
    expect(r.store.queued(r.gen(), 10)).toEqual(['s'])
  })

  it.each(['null', 'missing', 'absent'] as const)('大小不可用时已收过的关闭会话不按大小排队，情形为 %s', async kind => {
    const w = world(); const r = rig(w)
    await r.catchup.advance(1000)
    const before = r.recorded()
    if (kind === 'absent') Object.assign(r.host, { sessionLogSizes: undefined })
    else w.sizes = kind
    w.events.push(...turn(3))
    await r.next()
    expect(w.reads).toBe(1)
    expect(r.recorded()).toBe(before)
    expect(r.store.queued(r.gen(), 10)).toEqual([])
  })

  it('本进程开着的会话在没有大小时照旧每次对账排队', async () => {
    const w = world(); w.sizes = 'null'; const r = rig(w, true)
    await r.catchup.advance(1000)
    await r.next(0)
    expect(r.store.queued(r.gen(), 10)).toEqual(['s'])
    await r.catchup.advance(1000)
    expect(w.reads).toBe(2)
    expect(r.recorded()).toBeNull()
  })

  it.each(['未提供大小方法', '大小始终未知'] as const)('%s时本进程刚关闭的会话再收一次，之后不再重读', async kind => {
    const w = world(); const r = rig(w)
    let isLive = true
    r.host.listSessions = async () => [{ id: 's', cwd: '/project', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive }]
    if (kind === '未提供大小方法') Object.assign(r.host, { sessionLogSizes: undefined })
    else w.sizes = 'null'
    await r.catchup.advance(1000)
    expect(r.texts()).toEqual(['alpha'])
    expect(w.reads).toBe(1)
    expect(r.recorded()).toBeNull()
    w.events.push(...turn(3, 'omega'))
    isLive = false
    await r.next()
    expect(await r.find('omega')).toEqual([4])
    expect(r.texts()).toEqual(['alpha', 'omega'])
    expect(w.reads).toBe(2)
    expect(r.recorded()).toBeNull()
    expect(r.store.queued(r.gen(), 10)).toEqual([])
    await r.next()
    expect(w.reads).toBe(2)
    expect(r.store.queued(r.gen(), 10)).toEqual([])
  })

  it('有大小且大小未变时，本进程刚关闭的会话不重读', async () => {
    const w = world(); const r = rig(w)
    let isLive = true
    r.host.listSessions = async () => [{ id: 's', cwd: '/project', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive }]
    r.host.sessionLogSizes = async () => new Map([['s', 100]])
    await r.catchup.advance(1000)
    expect(r.texts()).toEqual(['alpha'])
    expect(w.reads).toBe(1)
    expect(r.recorded()).toBe(100)
    w.events.push(...turn(3, 'omega'))
    isLive = false
    await r.next()
    expect(w.reads).toBe(1)
    expect(r.texts()).toEqual(['alpha'])
    expect(r.recorded()).toBe(100)
    expect(r.store.queued(r.gen(), 10)).toEqual([])
    await r.next()
    expect(w.reads).toBe(1)
  })

  it('只提交部分批时不记大小，接交快照仍不记，重新读完才记', async () => {
    const w = world([...turn(), ...turn(3, 'beta'), ...turn(6, 'gamma')])
    const r = rig(w, false, { batchMessages: 1, pause: async () => { w.now += 10 } })
    await r.catchup.advance(5)
    expect(r.texts()).toEqual(['alpha'])
    expect(r.recorded()).toBeNull()
    expect(r.store.isQueued(r.gen(), 's')).toBe(true)
    await r.catchup.advance(1000)
    expect(r.texts()).toEqual(['alpha', 'beta', 'gamma'])
    expect(w.reads).toBe(1)
    expect(r.recorded()).toBeNull()
    expect(r.store.isQueued(r.gen(), 's')).toBe(true)
    await r.catchup.advance(1000)
    expect(r.recorded()).toBe(r.size())
    expect(r.store.isQueued(r.gen(), 's')).toBe(false)
  })

  it('读取期间日志增长仍记读取之前的大小，下次对账补上新消息', async () => {
    const w = world(); const r = rig(w); const before = r.size()
    w.afterRead = async () => { w.events.push(...turn(3, 'omega')); w.afterRead = async () => {} }
    await r.catchup.advance(1000)
    expect(r.texts()).toEqual(['alpha'])
    expect(r.recorded()).toBe(before)
    await r.next()
    expect(r.texts()).toEqual(['alpha', 'omega'])
    expect(r.recorded()).toBe(r.size())
  })

  it('归属分不清的会话记下大小，大小不变时不再重读', async () => {
    const w = world(); w.isSeeded = true; const r = rig(w)
    await r.catchup.advance(1000)
    expect(r.recorded()).toBe(r.size())
    expect(r.store.session(r.gen(), 's')!.watermark).toBe(-2)
    await r.next()
    expect(w.reads).toBe(1)
    expect(r.texts()).toEqual([])
  })

  it('会话移出再回来从空大小开始重新收录', async () => {
    const w = world(); const r = rig(w)
    await r.catchup.advance(1000)
    w.marked = true; r.catchup.dropSession('s')
    w.marked = false
    await r.next(0)
    const restarted = r.store.startSession(r.gen(), 's', { cwd: '/project', isSubagent: false })!
    expect(restarted.logSize).toBeNull()
    await r.catchup.advance(1000)
    expect(r.texts()).toEqual(['alpha'])
    expect(r.recorded()).toBe(r.size())
  })

  it('带开关列却缺少大小列的库打开后重建，随后能收能查', async () => {
    const w = world(); const r = rig(w)
    await r.catchup.advance(1000)
    r.catchup.stop()
    const raw = secondConnection(join(dir, 'records.sqlite'))
    const columns = raw.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
    if (columns.some(c => c.name === 'log_size')) raw.exec('ALTER TABLE sessions DROP COLUMN log_size')
    if (!columns.some(c => c.name === 'is_open')) raw.exec('ALTER TABLE sessions ADD COLUMN is_open INTEGER NOT NULL DEFAULT 0')
    raw.close()
    expect(r.store.state()).toEqual({ status: 'none' })
    await r.catchup.advance(1000)
    expect(r.texts()).toEqual(['alpha'])
    expect(r.recorded()).toBe(r.size())
  })

  it('日志读不到时不写大小并留在队里', async () => {
    const w = world(); w.isUnreadable = true; const r = rig(w)
    await r.catchup.advance(1000)
    expect(r.recorded()).toBeNull()
    expect(r.store.isQueued(r.gen(), 's')).toBe(true)
  })

  it('读取返回前停用时不再打开库写大小', async () => {
    const w = world(); const r = rig(w)
    w.afterRead = async () => r.catchup.destroy()
    expect(await r.catchup.advance(1000)).toEqual({ kind: 'off' })
    expect(r.store.state()).toEqual({ status: 'none' })
  })

  it('大小调用超时不阻塞下轮列清单', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = world(); const r = rig(w, true)
    await r.catchup.advance(1000)
    const before = r.recorded()
    let resolve!: (sizes: Map<string, number>) => void
    const sizes = vi.fn(() => new Promise<Map<string, number>>(done => { resolve = done }))
    r.host.sessionLogSizes = sizes
    const listed = vi.spyOn(r.host, 'listSessions')
    w.events.push(...turn(3, 'omega'))
    const pending = r.next()
    await vi.advanceTimersByTimeAsync(CATCHUP_LOG_READ_TIMEOUT_MS)
    await pending
    expect(r.recorded()).toBe(before)
    expect(r.texts()).toEqual(['alpha', 'omega'])
    await r.next()
    expect(listed).toHaveBeenCalledTimes(2)
    expect(sizes).toHaveBeenCalledTimes(1)
    resolve(new Map([['s', r.size()]]))
  })
  it('新对账不会改掉在途读取持有的旧大小', async () => {
    const w = world(); const r = rig(w); const before = r.size()
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    w.afterRead = async () => { entered(); await gate }
    const first = r.catchup.advance(1000)
    await started
    w.events.push(...turn(3, 'omega'))
    await r.next(0)
    release()
    await first
    expect(r.recorded()).toBe(before)
    w.afterRead = async () => {}
    await r.next()
    expect(r.texts()).toEqual(['alpha', 'omega'])
  })

  it('提交中途失败只保留成功批的水位，大小不写且会话留队', async () => {
    const w = world([...turn(), ...turn(3, 'beta')])
    let raw: DatabaseSync
    const r = rig(w, false, { batchMessages: 1, pause: async () => {
      raw = secondConnection(join(dir, 'records.sqlite'))
      raw.exec("CREATE TRIGGER reject_segment BEFORE INSERT ON segments BEGIN SELECT RAISE(ABORT, 'write failed'); END")
      raw.close()
    } })
    expect(await r.catchup.advance(1000)).toEqual({ kind: 'unavailable', isBusy: false })
    expect(r.store.session(r.gen(), 's')!.watermark).toBe(1)
    expect(r.recorded()).toBeNull()
    expect(r.store.isQueued(r.gen(), 's')).toBe(true)
    expect(r.texts()).toEqual(['alpha'])
  })

  it('写大小失败时追赶返回不可用并保持排队', async () => {
    const w = world(); const r = rig(w)
    await r.catchup.advance(0)
    const raw = secondConnection(join(dir, 'records.sqlite'))
    raw.exec("CREATE TRIGGER reject_size BEFORE UPDATE OF log_size ON sessions BEGIN SELECT RAISE(ABORT, 'write failed'); END")
    raw.close()
    expect(await r.catchup.advance(1000)).toEqual({ kind: 'unavailable', isBusy: false })
    expect(r.recorded()).toBeNull()
    expect(r.store.isQueued(r.gen(), 's')).toBe(true)
    expect(r.texts()).toEqual(['alpha'])
  })

  it('另一个连接先提交时本次批被拒绝，不写本次观察的大小', async () => {
    const w = world(); const first = rig(w); const second = rig(w)
    const before = first.size()
    w.afterRead = async () => {
      w.afterRead = async () => {}
      w.events.push(...turn(3, 'omega'))
      await second.catchup.advance(1000)
    }
    await first.catchup.advance(1000)
    expect(first.recorded()).toBe(first.size())
    expect(first.recorded()).toBeGreaterThan(before)
    expect(first.texts()).toEqual(['alpha', 'omega'])
  })

  it('日志读取超时不写大小，迟到结果不提交', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = world(); const r = rig(w)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    w.afterRead = () => gate
    const pending = r.catchup.advance(1000)
    await vi.advanceTimersByTimeAsync(CATCHUP_LOG_READ_TIMEOUT_MS)
    await pending
    expect(r.recorded()).toBeNull()
    expect(r.store.isQueued(r.gen(), 's')).toBe(true)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(r.recorded()).toBeNull()
    expect(r.texts()).toEqual([])
  })

  it('大小相等的开着会话在别的连接持有写锁时仍能追完', async () => {
    const w = world(); const r = rig(w, true)
    await r.catchup.advance(1000)
    const raw = secondConnection(join(dir, 'records.sqlite'))
    raw.exec('BEGIN IMMEDIATE')
    try {
      const result = await r.catchup.beforeSearch({ sessionId: 'unknown', workspacePath: undefined, isSubagent: false }, 1000, 0)
      expect(result.kind).toBe('ready')
      expect(w.reads).toBe(2)
      expect(r.recorded()).toBe(r.size())
    } finally {
      raw.exec('ROLLBACK')
      raw.close()
    }
  })

})
