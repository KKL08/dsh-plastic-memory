/**
 * 对话记录库跨进程用例的子进程脚本：一个进程一条对话记录库连接，开着不关，直到 stdin 关闭。
 * 用法：node dialogue-store-worker.ts <库路径> <信号目录> <标签> <pause|nopause>
 * pause 模式：这个进程第一次开事务（BEGIN IMMEDIATE）之前停住，发 `<标签>.begin`，等 `<标签>.go` 再开（库调用是同步的，这里同步地等）。
 * 协议：就绪后 stdout 打 `ready`；stdin 每行一条 JSON 命令，按顺序执行，每条回一行 JSON：
 *   {"op":"write","sessionId":"x","text":"..."}  收一条只有一段的消息，回 {"ok":true}
 *   {"op":"remove","sessionId":"x"}              移出会话，回 {"ok":true}
 *   {"op":"search","query":"..."}               在读的一代里查，回 {"hits":["会话"]}
 * 库这一次用不了回 {"unavailable":true}；别的错误回 {"error":"..."}。
 */
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DialogueRecordStore, DialogueStoreUnavailable } from '../../src/storage/dialogue-records.ts'
import { sqliteProbe } from './sqlite-probe.ts'

const [path, signalDir, tag, mode] = process.argv.slice(2)
if (path === undefined || signalDir === undefined || tag === undefined || (mode !== 'pause' && mode !== 'nopause')) {
  throw new Error('usage: dialogue-store-worker.ts <path> <signalDir> <tag> <pause|nopause>')
}

const probe = sqliteProbe()
if (mode === 'pause') {
  const tick = new Int32Array(new SharedArrayBuffer(4))
  probe.beforeExec = sql => {
    if (!sql.startsWith('BEGIN IMMEDIATE')) return
    probe.beforeExec = undefined
    writeFileSync(join(signalDir, `${tag}.begin`), '')
    while (!existsSync(join(signalDir, `${tag}.go`))) Atomics.wait(tick, 0, 0, 5)
  }
}
const store = new DialogueRecordStore({ path, log: { info() {}, warn() {}, error() {} }, loadSqlite: () => probe.module })
const VERSIONS = { segmentRule: 1, tokenizer: 1, intake: 1 }

function run(cmd: { op: string; sessionId?: string; text?: string; query?: string }): unknown {
  if (cmd.op === 'write') {
    const state = store.prepare(VERSIONS, 'dict-1', '/sessions/home')
    if (state.status === 'none') throw new Error('准备之后应当有库')
    const gen = state.write.gen
    const started = store.startSession(gen, cmd.sessionId!, { cwd: '/w/app', isSubagent: false })!
    const ok = store.commitBatch({
      gen, sessionId: cmd.sessionId!, revision: started.revision, dictionary: 'dict-1', fromWatermark: started.watermark, watermark: started.watermark + 1, turns: [],
      segments: [{ turnSeq: 0, seq: started.watermark + 1, segment: 0, at: 1000, speaker: 'user', text: cmd.text! }],
      index: [{ seq: started.watermark + 1, w: cmd.text!, b: cmd.text!, c: '' }],
    })
    return { ok }
  }
  if (cmd.op === 'remove') { store.removeSession(cmd.sessionId!); return { ok: true } }
  if (cmd.op === 'search') {
    const state = store.state()
    if (state.status === 'none') return { hits: [] }
    return { hits: store.search(state.read.gen, `"${cmd.query!}"`, { limit: 10, weights: [4, 2, 1] }).map(hit => hit.sessionId) }
  }
  throw new Error(`未知命令：${cmd.op}`)
}

createInterface({ input: process.stdin })
  .on('line', line => {
    let reply: unknown
    try {
      reply = run(JSON.parse(line))
    } catch (err) {
      reply = err instanceof DialogueStoreUnavailable ? { unavailable: true } : { error: String(err) }
    }
    process.stdout.write(JSON.stringify(reply) + '\n')
  })
  .on('close', () => store.close())
process.stdout.write('ready\n')
