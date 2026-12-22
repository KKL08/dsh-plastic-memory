/**
 * 例外表跨进程同步测试的子进程脚本（tests/tools/rule-exceptions-barriers.spec.ts 起它）：一个子进程就是另一个宿主进程，
 * 和测试进程共用记忆根和体检结果库，各自持有账本的一份副本、各自读到的指令文件。
 * 用法：node exception-sync-worker.ts <设置文件>（JSON：memoryRoot、dbPath、workspace、now、entries、files）
 * 写锁是真的跨进程锁，只把它的退避计时器换掉：放手之前只登记，第一次登记时报「在等锁」；放手之后立刻触发。
 * 协议：stdin 一行一条命令，stdout 一行一个 JSON。
 *   scan     对这个项目跑一次单项目体检（不等它做完）
 *   release  放手：登记过的和以后的退避计时器都立刻触发
 * 事件：就绪 {"event":"ready"}；写锁第一次撞忙 {"event":"waiting"}；第一次进入写锁 {"event":"entered"}；
 * 替换例外行 {"event":"replace","rows":[...]}；体检做完 {"event":"done"}；出错 {"event":"error","message":"..."}。
 * stdin 关闭时关库退出。
 */
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { CheckupCache } from '../../src/storage/checkup-cache.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { runScan, type ScanCoreDeps } from '../../src/tools/scan.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from './in-memory-kv.ts'
import { layeredInstructions, withRenderedInstructions, type LayeredFile } from './instructions.ts'

const [setupPath] = process.argv.slice(2)
if (setupPath === undefined) throw new Error('usage: exception-sync-worker.ts <setup.json>')
const setup = JSON.parse(readFileSync(setupPath, 'utf8')) as {
  memoryRoot: string; dbPath: string; workspace: string; now: number; entries: PendingDecision[]; files: LayeredFile[]
}

const emit = (line: object) => { process.stdout.write(`${JSON.stringify(line)}\n`) }
const quiet = { info() {}, warn() {}, error() {} }

let isReleased = false
let hasWaited = false
const held: Array<() => void> = []
const timers = {
  setTimeout(fn: () => void) {
    if (isReleased) {
      setImmediate(fn)
      return
    }
    held.push(fn)
    if (!hasWaited) {
      hasWaited = true
      emit({ event: 'waiting' })
    }
  },
}
const lock = createRootLock({ root: setup.memoryRoot, log: quiet, timers })
const run = lock.run.bind(lock)
let hasEntered = false
lock.run = fn => run(async () => {
  if (!hasEntered) {
    hasEntered = true
    emit({ event: 'entered' })
  }
  return fn()
})

const store = new MemoryStore(new FileTable({ root: setup.memoryRoot, lock, stats: new InMemoryKvTable(), log: quiet }), undefined, new InMemoryBatchKvTable())
const pending = new InMemoryKvTable<PendingDecision>()
for (const e of setup.entries) await pending.put(e.id, e)
const db = new CheckupCache({ path: setup.dbPath, log: quiet })
const replace = db.replaceExceptions.bind(db)
db.replaceExceptions = (workspace, rows) => {
  emit({ event: 'replace', rows })
  return replace(workspace, rows)
}
const deps: ScanCoreDeps = {
  store, decisions: new PendingDecisionsStore(pending, undefined, { completeCopiesOf: ids => store.completeCopiesOf(ids) }),
  cache: new InMemoryKvTable(), checkups: new CheckupRecordStore(new InMemoryKvTable()), checkupCache: db, log: quiet,
  registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
  instructions: withRenderedInstructions(async () => layeredInstructions(setup.files)),
  tokenCap: () => undefined,
  now: () => setup.now,
}

const scope = { kind: 'workspace' as const, workspacePath: setup.workspace }
createInterface({ input: process.stdin })
  .on('line', command => {
    if (command === 'scan') {
      runScan({ target: { kind: 'scope', scope }, llm: null, currentWorkspace: setup.workspace, startedAt: setup.now }, deps)
        .then(() => emit({ event: 'done' }), (err: unknown) => emit({ event: 'error', message: err instanceof Error ? err.message : String(err) }))
    } else if (command === 'release') {
      isReleased = true
      for (const fn of held.splice(0)) setImmediate(fn)
    }
  })
  .on('close', () => {
    db.close()
    process.exit(0)
  })
emit({ event: 'ready' })
