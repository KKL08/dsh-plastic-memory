/**
 * 疏化的跨进程测试的子进程脚本（tests/storage/history-thinning-safety.spec.ts）。
 * 用法：node cite-premise-worker.ts <memoryRoot> <时刻毫秒> <被引用的记忆 id> <前提摘要>
 * 协议：就绪后 stdout 打 `ready`；stdin 收到一行 `cite` 就在全局建一条以这一版为前提的决定，写完打 `cited`，退出码 0。
 * 写锁和父进程一样退回进程内互斥（SQLite 不可用），两边的写入互相拦不住。
 */
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { FileTable } from '../../src/storage/file-table.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { record } from './record.ts'
import { InMemoryKvTable } from './in-memory-kv.ts'

const [root, at, targetId, digest] = process.argv.slice(2)
if (root === undefined || at === undefined || targetId === undefined || digest === undefined) throw new Error('usage: cite-premise-worker.ts <root> <at> <targetId> <digest>')

const log = { info() {}, warn() {}, error() {} }
const lock = createRootLock({ root, log, loadSqlite: () => undefined })
const table = new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log, lock, now: () => Number(at) })

const lines = createInterface({ input: process.stdin })
process.stdout.write('ready\n')
const [line] = await once(lines, 'line') as [string]
lines.close()
if (line !== 'cite') throw new Error(`unknown command: ${line}`)
await table.create(record({ id: 'mem_dec', name: '决定', type: 'decision', premises: [{ id: targetId, digest }] }))
process.stdout.write('cited\n')
