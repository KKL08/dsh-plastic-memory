/**
 * 运行前快照的拍包基准：在临时目录生成一个全局范围（N 条在用记忆、每条若干历史版本、一部分归档、几页主题索引），
 * 用插件自己的打包（storage/scope-pack.ts）和写锁拍一份包，同时另起一个进程不停地在写锁里写记忆文件，量：
 *   - 锁外复制字节的耗时；
 *   - 等写锁、锁内 stat 复核（含对不上的重读）的耗时；
 *   - 锁内复核之后重写包的耗时（另一进程在复制期间改过文件时才有）；
 *   - 最后改名到位等写锁、锁内改名的耗时；
 *   - 拍包期间进程峰值（process.resourceUsage().maxRSS）比起步多多少；
 *   - 另一进程等写锁最长等了多久、有没有超时（写锁跨进程最多等 10 秒）。
 * 生成夹具放在子进程里做，不抬高本进程的峰值；跑完删除临时目录。另一进程有写入超时、或峰值增量超过 200MB 时退出码非 0。
 *
 * --preview 换一档：还原确认框的预览。在一个项目范围里生成同样规模的记忆和历史版本（历史版本是能解析的版本文件），拍一份运行前包、
 * 让一次梦境运行改一条并结清，然后量确认框服务端要做的事，连量三次：点入口到确认框出数（拒绝判定读的两样：这个范围连归档整读一遍、
 * 账本整读一遍，加默认还原的清单），和选中「完整还原」后它的清单（读包、逐条比历史版本）；最后真的做一次完整还原（动手时重算清单、
 * 拍还原前包、写回），再撤回它，各量一次。
 *
 * 用法：
 *   node scripts/bench-dream-snapshots.ts                              默认 1 万条记忆、每条 5 个历史版本（共 5 万个）
 *   node scripts/bench-dream-snapshots.ts --memories 10000 --versions 1   1 万条、1 万个历史版本
 *   node scripts/bench-dream-snapshots.ts --preview                    还原确认框的预览，默认 1 万条、5 万个历史版本
 */
import { execFileSync, fork } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir, cpus, platform, arch } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { encodeRecord } from '../src/storage/frontmatter.ts'
import { ARCHIVE_DIR, DREAM_SNAPSHOTS_DIR, GLOBAL_DIR, HISTORY_DIR, STATE_DIR, WORKSPACE_MARKER, workspaceDirName } from '../src/storage/paths.ts'
import { INDEX_DIR, INDEX_ENTRY_FILE, INDEX_TOPICS_DIR } from '../src/storage/index-store.ts'
import { createRootLock } from '../src/storage/root-lock.ts'
import { packScopeDirs } from '../src/storage/scope-pack.ts'
import { CONFIDENCE_BY_SOURCE, type MemoryRecord } from '../src/record-schema.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { atomicWrite } from '../src/storage/state-files.ts'
import { FileTable } from '../src/storage/file-table.ts'
import { MemoryStore } from '../src/store.ts'
import { PendingDecisionsStore } from '../src/governance/decisions.ts'
import { SnapshotStore } from '../src/governance/snapshots.ts'
import { DreamSnapshots } from '../src/governance/dream-snapshots.ts'
import { adviceIgnoreSchema, memorySnapshotSchema, pendingDecisionSchema, scanCacheSchema } from '../src/governance/schema.ts'
import { basisOf } from '../src/governance/changeset.ts'
import { applyChangeset } from '../src/tools/changeset.ts'
import { ledgerLabel, scopeKey, type Scope } from '../src/scope.ts'

const SCRIPT = fileURLToPath(import.meta.url)
const MB = 1024 * 1024
const RSS_LIMIT_MB = 200
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const T0 = Date.UTC(2026, 0, 1)

const { values } = parseArgs({
  options: {
    memories: { type: 'string', default: '10000' },
    versions: { type: 'string', default: '5' },
    generate: { type: 'string' },
    workspace: { type: 'string' },
    writer: { type: 'string' },
    preview: { type: 'boolean', default: false },
  },
})

/** 一条记忆：正文约 800 字，接近真实记忆文件的大小。给了 workspacePath 就是那个项目的记忆。 */
function memoryOf(i: number, isArchived: boolean, workspacePath?: string): MemoryRecord {
  return {
    id: `mem_${i}`, name: `基准记忆 ${i}`, type: 'knowledge', tags: ['基准'],
    ...(workspacePath === undefined ? { scope: 'global' } : { scope: 'workspace', workspacePath }),
    content: `第 ${i} 条记忆的正文。`.repeat(60), summary: `第 ${i} 条记忆的摘要`,
    source: { sessionId: 'bench', eventRange: [0, 1], sourceMode: 'user-explicit' },
    createdAt: T0, updatedAt: T0 + i, lastConfirmedAt: T0, lastRecalledAt: null, recallCount: 0,
    status: isArchived ? 'deleted' : 'active', confidence: CONFIDENCE_BY_SOURCE['user-explicit'],
    ...(isArchived ? { deletedAt: T0 + i } : {}),
  } as MemoryRecord
}

/**
 * 子进程里生成夹具：顶层记忆、每 20 条归档 1 条、每条若干历史版本、30 页主题索引。
 * 给了 workspacePath 就生成那个项目的记忆，历史版本写成能解析的版本文件（带版本的起止时刻、写入清单）。
 */
async function generate(dir: string, memories: number, versions: number, workspacePath?: string): Promise<void> {
  for (const sub of [ARCHIVE_DIR, HISTORY_DIR, join(INDEX_DIR, INDEX_TOPICS_DIR)]) await mkdir(join(dir, sub), { recursive: true })
  if (workspacePath !== undefined) await writeFile(join(dir, WORKSPACE_MARKER), `${workspacePath}\n`)
  const jobs: Array<() => Promise<void>> = []
  for (let i = 0; i < memories; i++) {
    const isArchived = i % 20 === 0
    const record = memoryOf(i, isArchived, workspacePath)
    const text = encodeRecord(record, {})
    const versionText = (v: number) => workspacePath === undefined ? text : encodeRecord(record, {
      versionOf: record.id, versionStartedAt: new Date(T0).toISOString(), versionEndedAt: new Date(T0 + v + 1).toISOString(),
      versionKind: 'state-change', versionWrites: [{ op: `op_bench_${v}`, at: new Date(T0 + v + 1).toISOString() }],
    })
    jobs.push(() => writeFile(join(dir, isArchived ? ARCHIVE_DIR : '', `基准记忆-${i}.md`), text))
    jobs.push(async () => {
      const history = join(dir, HISTORY_DIR, `mem_${i}`)
      await mkdir(history, { recursive: true })
      for (let v = 0; v < versions; v++) await writeFile(join(history, `2026010${v % 9 + 1}T00000000${v % 10}Z.md`), versionText(v))
    })
  }
  for (let p = 0; p < 30; p++) {
    jobs.push(() => writeFile(join(dir, INDEX_DIR, INDEX_TOPICS_DIR, `t${p}.md`), Array.from({ length: Math.ceil(memories / 30) }, (_, k) => `- mem_${p + k * 30}`).join('\n')))
  }
  jobs.push(() => writeFile(join(dir, INDEX_DIR, INDEX_ENTRY_FILE), '# 主题\n'))
  for (let i = 0; i < jobs.length; i += 256) await Promise.all(jobs.slice(i, i + 256).map(job => job()))
}

/** 子进程里另一个写入方：在写锁里改一条记忆文件，间隔 20ms；收到 stop 报最长等锁和超时次数。 */
function writer(root: string): void {
  const lock = createRootLock({ root, log: quiet })
  const dir = join(root, GLOBAL_DIR)
  let isStopping = false
  let maxWaitMs = 0
  let writes = 0
  let timeouts = 0
  process.on('message', (m) => { if (m === 'stop') isStopping = true })
  const loop = async () => {
    for (let i = 0; !isStopping; i++) {
      const asked = performance.now()
      try {
        await lock.run(async () => {
          maxWaitMs = Math.max(maxWaitMs, performance.now() - asked)
          await writeFile(join(dir, `基准记忆-${(i * 7) % 1000 + 1}.md`), encodeRecord({ ...memoryOf(i, false), content: `另一进程第 ${i} 次改写` }, {}))
          writes++
        })
      } catch {
        timeouts++
      }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    process.send!({ maxWaitMs, writes, timeouts })
    process.exit(0)
  }
  process.send!('ready')
  void loop()
}

async function main(): Promise<void> {
  const memories = Number(values.memories)
  const versions = Number(values.versions)
  const root = await mkdtemp(join(tmpdir(), 'pm-bench-dream-snap-'))
  try {
    const dir = join(root, GLOBAL_DIR)
    const genStart = performance.now()
    execFileSync(process.execPath, [SCRIPT, '--generate', dir, '--memories', String(memories), '--versions', String(versions)], { stdio: 'inherit' })
    const genMs = performance.now() - genStart

    const child = fork(SCRIPT, ['--writer', root], { stdio: 'inherit' })
    await new Promise<void>(resolve => child.once('message', () => resolve()))
    const lock = createRootLock({ root, log: quiet })
    const dest = join(root, 'pack.tgz')

    const rssStart = process.resourceUsage().maxRSS
    const t0 = performance.now()
    // 进写入段两次：头一次是锁内复核，第二次是最后改名到位
    const enters: number[] = []
    const ins: number[] = []
    const outs: number[] = []
    const { count } = await packScopeDirs([dir], dest, { scope: 'global' }, async (fn) => {
      enters.push(performance.now())
      return lock.run(async () => {
        ins.push(performance.now())
        try {
          return await fn()
        } finally {
          outs.push(performance.now())
        }
      })
    })
    const [copyEnd = 0, renameEnter = 0] = enters
    const [lockIn = 0, renameIn = 0] = ins
    const [lockOut = 0, renameOut = 0] = outs
    const end = performance.now()
    const rssEnd = process.resourceUsage().maxRSS

    child.send('stop')
    const other = await new Promise<{ maxWaitMs: number; writes: number; timeouts: number }>(resolve => child.once('message', m => resolve(m as never)))
    const size = (await stat(dest)).size
    // maxRSS 单位是 KB
    const rssDeltaMb = (rssEnd - rssStart) / 1024

    const ms = (n: number) => `${n.toFixed(0)} ms`
    console.log(`## 运行前快照拍包基准（${platform()} ${arch()}，${cpus().length} 核，Node ${process.versions.node}）\n`)
    console.log(`夹具：${memories} 条记忆（每 20 条归档 1 条）、${memories * versions} 个历史版本、30 页主题索引；生成 ${ms(genMs)}（子进程）\n`)
    console.log('| 项 | 读数 |')
    console.log('|---|---|')
    console.log(`| 锁外复制字节 | ${ms(copyEnd - t0)} |`)
    console.log(`| 等写锁 | ${ms(lockIn - copyEnd)} |`)
    console.log(`| 锁内 stat 复核（含重读对不上的） | ${ms(lockOut - lockIn)} |`)
    console.log(`| 锁内复核之后重写包 | ${ms(renameEnter - lockOut)} |`)
    console.log(`| 改名到位（等写锁、锁内改名） | ${ms(renameIn - renameEnter)}、${ms(renameOut - renameIn)} |`)
    console.log(`| 合计 | ${ms(end - t0)} |`)
    console.log(`| 包大小 | ${(size / MB).toFixed(1)} MB |`)
    console.log(`| 包里的记忆文件数 | ${count} |`)
    console.log(`| 进程峰值增量（maxRSS） | ${rssDeltaMb.toFixed(0)} MB（起步 ${(rssStart / 1024).toFixed(0)} MB，上限 +${RSS_LIMIT_MB} MB） |`)
    console.log(`| 另一进程：写入次数 / 最长等锁 / 超时 | ${other.writes} / ${ms(other.maxWaitMs)} / ${other.timeouts} |`)
    if (other.timeouts > 0 || rssDeltaMb > RSS_LIMIT_MB) process.exitCode = 1
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** 还原确认框的预览这一档（见文件开头）。 */
async function preview(): Promise<void> {
  const memories = Number(values.memories)
  const versions = Number(values.versions)
  const root = await mkdtemp(join(tmpdir(), 'pm-bench-restore-preview-'))
  const workspacePath = '/bench/restore-preview'
  const scope: Scope = { kind: 'workspace', workspacePath }
  try {
    const dir = join(root, workspaceDirName(workspacePath))
    execFileSync(process.execPath, [SCRIPT, '--generate', dir, '--workspace', workspacePath, '--memories', String(memories), '--versions', String(versions)], { stdio: 'inherit' })
    const lock = createRootLock({ root, log: quiet })
    const sidecar = new SidecarStore({ root, lock, schemas: { snapshots: memorySnapshotSchema, pending: pendingDecisionSchema, scanCache: scanCacheSchema, adviceIgnores: adviceIgnoreSchema }, log: quiet })
    const store = new MemoryStore(new FileTable({ root, lock, stats: sidecar.recallStats, log: quiet }), quiet, sidecar.recallStats)
    const decisions = new PendingDecisionsStore(sidecar.pending, lock, { completeCopiesOf: ids => store.completeCopiesOf(ids) })
    const snapshots = new SnapshotStore(sidecar.snapshots)
    let now = T0 + 1_000_000
    const snaps = new DreamSnapshots({ dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store, decisions, atomicWrite, retentionMs: () => 14 * 86_400_000, isEnabled: () => true, now: () => now, log: quiet })
    // 一次梦境运行：开串拍包，改一条的摘要，结清
    const chain = (await store.writeSection(() => snaps.begin(scope, 'run_bench', 'run_bench')))!
    const packStart = performance.now()
    await snaps.take(scope, chain)
    const packMs = performance.now() - packStart
    await decisions.addDreamsRun('run_bench', { summary: '记忆梦境', workspace: ledgerLabel(scope) }, now)
    const target = (await store.get('mem_1', scope))!
    const applied = await applyChangeset([{ id: 'o-bench', kind: 'edit', memoryId: target.id, scopeKey: scopeKey(scope), basis: [basisOf(target)], patch: { summary: '梦境改的摘要' }, expect: { summary: target.summary } }],
      { entryId: 'run_bench', by: 'dreams', at: now, isSecretChecked: false }, { store, snapshots, decisions, log: quiet })
    if (applied.groups?.some(g => g.state !== 'applied') === true) throw new Error('夹具里梦境的改动没写成')
    await store.writeSection(() => decisions.finishChangeRun('run_bench', { writes: [] }))
    now += 1000

    const deps = { decisions, snapshots }
    const ms = (n: number) => `${n.toFixed(0)} ms`
    const rows: string[] = []
    for (let round = 1; round <= 3; round++) {
      const t0 = performance.now()
      await store.readRaw(scope, { includeArchive: true })
      const t1 = performance.now()
      await decisions.listAllChecked()
      const t2 = performance.now()
      const plan = await snaps.planRestore(scope, chain, deps)
      const t3 = performance.now()
      const full = await snaps.planRestore(scope, chain, deps, 'full')
      const t4 = performance.now()
      if (plan === undefined || full === undefined) throw new Error('这一串此刻不能还原')
      rows.push(`| 第 ${round} 次 | ${ms(t1 - t0)} | ${ms(t2 - t1)} | ${ms(t3 - t2)}（${plan.items.length} 条） | ${ms(t3 - t0)} | ${ms(t4 - t3)}（${full.items.length} 条） |`)
    }
    const r0 = performance.now()
    const done = await snaps.restore(scope, chain, deps, undefined, 'full')
    const r1 = performance.now()
    if (done.kind !== 'done') throw new Error('完整还原没做成')
    now += 1000
    const undone = await snaps.undoRestore(scope, undefined)
    const r2 = performance.now()
    if (undone === undefined) throw new Error('撤回没做成')
    const written = done.record.items.filter(i => i.action !== 'skip').length
    console.log(`## 还原确认框的预览（${platform()} ${arch()}，${cpus().length} 核，Node ${process.versions.node}）\n`)
    console.log(`夹具：一个项目范围 ${memories} 条记忆（每 20 条归档 1 条）、${memories * versions} 个历史版本、30 页主题索引；拍运行前包 ${ms(packMs)}\n`)
    console.log('| 次 | 拒绝判定：整读这个范围 | 拒绝判定：整读账本 | 默认还原的清单 | 点入口到确认框出数 | 选中完整还原后它的清单 |')
    console.log('|---|---|---|---|---|---|')
    for (const row of rows) console.log(row)
    console.log('\n| 完整还原执行（重算清单、拍还原前包、写回） | 撤回完整还原 |')
    console.log('|---|---|')
    console.log(`| ${ms(r1 - r0)}（清单 ${done.record.items.length} 条，写回或移走 ${written} 条） | ${ms(r2 - r1)}（放回 ${undone.restored} 条） |`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

if (values.generate !== undefined) await generate(values.generate, Number(values.memories), Number(values.versions), values.workspace)
else if (values.writer !== undefined) writer(values.writer)
else if (values.preview) await preview()
else await main()
