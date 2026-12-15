/**
 * 彻底删除后清快照包的基准：在临时目录生成一个全局范围（N 条记忆、每条若干历史版本、一部分归档、30 页主题索引，生成用
 * scripts/bench-dream-snapshots.ts 的夹具），拍成一份包再复制成 6 份（每个范围最多 5 份运行前包加 1 份还原前包），
 * 然后像彻底删除之后那样，一份一份串行地从 6 份包里去掉同一条记忆（storage/scope-pack.ts 的 purgeScopePack），量：
 *   - 每份、合计的耗时；
 *   - 清包期间进程峰值（process.resourceUsage().maxRSS）比起步多多少。
 * 生成夹具、拍包在子进程里做，不抬高本进程的峰值；跑完删除临时目录。峰值增量超过 200MB、或清完之后包里还有这条的痕迹时退出码非 0。
 *
 * 用法：
 *   node scripts/bench-dream-snapshot-purge.ts                                  默认 3 万条记忆、每条 2 个历史版本
 *   node scripts/bench-dream-snapshot-purge.ts --memories 10000 --versions 5
 */
import { execFileSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir, cpus, platform, arch } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createGunzip } from 'node:zlib'
import { GLOBAL_DIR } from '../src/storage/paths.ts'
import { packScopeDirs, purgeScopePack } from '../src/storage/scope-pack.ts'
import { tarEntries } from '../src/storage/tar-stream.ts'

const SCRIPT = fileURLToPath(import.meta.url)
const FIXTURE_SCRIPT = fileURLToPath(new URL('./bench-dream-snapshots.ts', import.meta.url))
const MB = 1024 * 1024
/**
 * 内存预算：3 万条、6 份包，默认 Node 参数下峰值比起步多不超过 200MB。流式清包的峰值不随包大小涨，
 * 但解压、打包缓冲的周转什么时候被回收说不准，同一份夹具上的读数在 90–160MB 之间跳。
 */
const RSS_LIMIT_MB = 200
/** 一个范围最多 5 份运行前包，加 1 份还原前包。 */
const PACKS = 6

const { values } = parseArgs({
  options: {
    memories: { type: 'string', default: '30000' },
    versions: { type: 'string', default: '2' },
    prepare: { type: 'string' },
  },
})

/** 子进程里：生成夹具、拍一份包、复制成 6 份（文件名同运行前包和还原前包），另留一份不清的（orig.tgz）给清完之后对照。 */
async function prepare(root: string, memories: number, versions: number): Promise<void> {
  const dir = join(root, GLOBAL_DIR)
  execFileSync(process.execPath, [FIXTURE_SCRIPT, '--generate', dir, '--memories', String(memories), '--versions', String(versions)], { stdio: 'inherit' })
  const first = join(root, 'run_0.tgz')
  await packScopeDirs([dir], first, { scope: 'global' }, fn => fn())
  for (let i = 1; i < PACKS - 1; i++) await copyFile(first, join(root, `run_${i}.tgz`))
  await copyFile(first, join(root, 'restore.tgz'))
  await copyFile(first, join(root, 'orig.tgz'))
}

/** 一份包里和这条记忆有关的条目数：它的记忆文件（夹具里文件名带序号）和历史版本目录。 */
async function traces(path: string, index: number): Promise<number> {
  let n = 0
  for await (const entry of tarEntries(createReadStream(path).pipe(createGunzip()))) {
    if (entry.path.endsWith(`基准记忆-${index}.md`) || entry.path.includes(`/mem_${index}/`)) n++
  }
  return n
}

async function main(): Promise<void> {
  const memories = Number(values.memories)
  const versions = Number(values.versions)
  const root = await mkdtemp(join(tmpdir(), 'pm-bench-dream-purge-'))
  try {
    const prepStart = performance.now()
    execFileSync(process.execPath, [SCRIPT, '--prepare', root, '--memories', String(memories), '--versions', String(versions)], { stdio: 'inherit' })
    const prepMs = performance.now() - prepStart
    const packs = [...Array.from({ length: PACKS - 1 }, (_, i) => `run_${i}.tgz`), 'restore.tgz'].map(name => join(root, name))
    const size = (await stat(packs[0]!)).size
    // 删掉中间那一条（不在归档里：序号不是 20 的倍数）
    const target = Math.floor(memories / 2) + 1

    const rssStart = process.resourceUsage().maxRSS
    const each: number[] = []
    const t0 = performance.now()
    for (const path of packs) {
      const start = performance.now()
      await purgeScopePack(path, new Set([`mem_${target}`]), { scope: 'global' }, fn => fn())
      each.push(performance.now() - start)
    }
    const total = performance.now() - t0
    const rssEnd = process.resourceUsage().maxRSS
    // maxRSS 单位是 KB
    const rssDeltaMb = (rssEnd - rssStart) / 1024
    // 量完再读包核对：读包本身的分配不算进清包的峰值
    const before = await traces(join(root, 'orig.tgz'), target)
    let left = 0
    for (const pack of packs) left += await traces(pack, target)

    const ms = (n: number) => `${n.toFixed(0)} ms`
    console.log(`## 彻底删除后清快照包基准（${platform()} ${arch()}，${cpus().length} 核，Node ${process.versions.node}）\n`)
    console.log(`夹具：${memories} 条记忆（每 20 条归档 1 条）、${memories * versions} 个历史版本、30 页主题索引；每份包 ${(size / MB).toFixed(1)} MB、${PACKS} 份；生成和拍包 ${ms(prepMs)}（子进程）\n`)
    console.log('| 项 | 读数 |')
    console.log('|---|---|')
    console.log(`| 每份耗时 | ${each.map(ms).join('、')} |`)
    console.log(`| ${PACKS} 份串行合计 | ${ms(total)} |`)
    console.log(`| 进程峰值增量（maxRSS） | ${rssDeltaMb.toFixed(0)} MB（起步 ${(rssStart / 1024).toFixed(0)} MB，上限 +${RSS_LIMIT_MB} MB） |`)
    console.log(`| 这条的痕迹（清之前一份包 → 清之后各份包合计） | ${before} → ${left} |`)
    if (rssDeltaMb > RSS_LIMIT_MB || before === 0 || left > 0) process.exitCode = 1
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

if (values.prepare !== undefined) await prepare(values.prepare, Number(values.memories), Number(values.versions))
else await main()
