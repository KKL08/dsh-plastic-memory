/**
 * 运行前快照的拍包基准：在临时目录生成一个全局范围（N 条在用记忆、每条若干历史版本、一部分归档、几页主题索引），
 * 用插件自己的打包（storage/scope-pack.ts）和写锁拍一份包，同时另起一个进程不停地在写锁里写记忆文件，量：
 *   - 锁外复制字节的耗时；
 *   - 等写锁、锁内 stat 复核（含对不上的重读）的耗时；
 *   - 锁内复核之后重写包的耗时（另一进程在复制期间改过文件时才有）；
 *   - 拍包期间进程峰值（process.resourceUsage().maxRSS）比起步多多少；
 *   - 另一进程等写锁最长等了多久、有没有超时（写锁跨进程最多等 10 秒）。
 * 生成夹具放在子进程里做，不抬高本进程的峰值；跑完删除临时目录。另一进程有写入超时、或峰值增量超过 200MB 时退出码非 0。
 *
 * 用法：
 *   node scripts/bench-dream-snapshots.ts                              默认 1 万条记忆、每条 5 个历史版本（共 5 万个）
 *   node scripts/bench-dream-snapshots.ts --memories 10000 --versions 1   1 万条、1 万个历史版本
 */
import { execFileSync, fork } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir, cpus, platform, arch } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { encodeRecord } from '../src/storage/frontmatter.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, HISTORY_DIR } from '../src/storage/paths.ts'
import { INDEX_DIR, INDEX_ENTRY_FILE, INDEX_TOPICS_DIR } from '../src/storage/index-store.ts'
import { createRootLock } from '../src/storage/root-lock.ts'
import { packScopeDirs } from '../src/storage/scope-pack.ts'
import { CONFIDENCE_BY_SOURCE, type MemoryRecord } from '../src/record-schema.ts'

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
    writer: { type: 'string' },
  },
})

/** 一条记忆：正文约 800 字，接近真实记忆文件的大小。 */
function memoryOf(i: number, isArchived: boolean): MemoryRecord {
  return {
    id: `mem_${i}`, name: `基准记忆 ${i}`, type: 'knowledge', scope: 'global', tags: ['基准'],
    content: `第 ${i} 条记忆的正文。`.repeat(60), summary: `第 ${i} 条记忆的摘要`,
    source: { sessionId: 'bench', eventRange: [0, 1], sourceMode: 'user-explicit' },
    createdAt: T0, updatedAt: T0 + i, lastConfirmedAt: T0, lastRecalledAt: null, recallCount: 0,
    status: isArchived ? 'deleted' : 'active', confidence: CONFIDENCE_BY_SOURCE['user-explicit'],
    ...(isArchived ? { deletedAt: T0 + i } : {}),
  } as MemoryRecord
}

/** 子进程里生成夹具：顶层记忆、每 20 条归档 1 条、每条若干历史版本、30 页主题索引。 */
async function generate(dir: string, memories: number, versions: number): Promise<void> {
  for (const sub of [ARCHIVE_DIR, HISTORY_DIR, join(INDEX_DIR, INDEX_TOPICS_DIR)]) await mkdir(join(dir, sub), { recursive: true })
  const jobs: Array<() => Promise<void>> = []
  for (let i = 0; i < memories; i++) {
    const isArchived = i % 20 === 0
    const text = encodeRecord(memoryOf(i, isArchived), {})
    jobs.push(() => writeFile(join(dir, isArchived ? ARCHIVE_DIR : '', `基准记忆-${i}.md`), text))
    jobs.push(async () => {
      const history = join(dir, HISTORY_DIR, `mem_${i}`)
      await mkdir(history, { recursive: true })
      for (let v = 0; v < versions; v++) await writeFile(join(history, `2026010${v % 9 + 1}T00000000${v % 10}Z.md`), text)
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
    let copyEnd = 0
    let lockIn = 0
    let lockOut = 0
    const { count } = await packScopeDirs([dir], dest, async (fn) => {
      copyEnd = performance.now()
      return lock.run(async () => {
        lockIn = performance.now()
        try {
          return await fn()
        } finally {
          lockOut = performance.now()
        }
      })
    })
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
    console.log(`| 锁内复核之后重写包 | ${ms(end - lockOut)} |`)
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

if (values.generate !== undefined) await generate(values.generate, Number(values.memories), Number(values.versions))
else if (values.writer !== undefined) writer(values.writer)
else await main()
