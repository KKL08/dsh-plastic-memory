/**
 * 老用户升级：记忆库原来在 ~/.dsh 下，这个版本在真实宿主里第一次启动时把它搬到用户目录，老位置留链接；重启之后照旧。不调模型。
 * 假家目录里的老库由已发布的 0.2.2 的存储代码写出来（`node relocation.ts seed <交接文件> <项目文件夹>`），之后起两趟宿主：
 * 第一趟查搬成了没有、工具照不照常，并保存一条；第二趟查没有再搬一次、那条还在。
 * 预期的路径在这里另算一遍，不用插件自己的函数：插件算错了，这里要红。
 *
 * 只用可擦除的 TypeScript 语法，由宿主进程直接加载（同 verify-plugin.ts）。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { Exec } from './verify-plugin.ts'

/** 几条记忆共用的词，一次检索就都列得出来。 */
const WORD = 'relocationprobe'
/** 等例行同步写出登记清单的上限：它每 5 秒一拍。 */
const SYNC_WAIT_MS = 60_000
const SYNC_POLL_MS = 500

interface KnownMemory { id: string; content: string }
/** 造老库那一步写，两趟宿主读；第一趟往里补上自己存的和搬家的时刻。 */
export interface RelocationHandoff {
  home: string
  userDir: string
  projectDir: string
  memories: KnownMemory[]
  /** 搬之前记忆根、本机状态目录、操作日志库的 inode：改名之后不变，另建或复制的会变。 */
  inodes: { root: number; state: number; journal: number }
  marker?: Marker
}
interface Pair { memoryRoot: string; localStateDir: string }
interface Marker { from: Pair; to: Pair; startedAt: number; stateMovedAt?: number; completedAt?: number }

/** 家目录下的两对位置：搬之前的和搬之后的。 */
export function expectedPlaces(home: string, userDir: string): { before: Pair; after: Pair } {
  const oldRoot = join(home, '.dsh', 'memories')
  const digest = createHash('sha256').update(oldRoot).digest('hex').slice(0, 16)
  return {
    before: { memoryRoot: oldRoot, localStateDir: join(home, '.dsh', 'plastic-memory', digest) },
    after: { memoryRoot: join(userDir, 'memories'), localStateDir: join(userDir, 'state') },
  }
}

const JOURNAL = 'op-journal.sqlite'
const inodesAt = ({ memoryRoot, localStateDir }: Pair) => ({
  root: statSync(memoryRoot).ino, state: statSync(localStateDir).ino, journal: statSync(join(localStateDir, JOURNAL)).ino,
})

/** 在这个进程的家目录里造一个老用户的记忆库：一条全局记忆、一条改过一次的项目记忆。 */
export async function seedOldLibrary(projectDir: string): Promise<RelocationHandoff> {
  const [home, userDir] = [homedir(), process.env.PLASTIC_MEMORY_HOME ?? '']
  if (process.env.DSH_HOME !== undefined || userDir === '') throw new Error('造老库时不能设 DSH_HOME，要设 PLASTIC_MEMORY_HOME')
  const { before } = expectedPlaces(home, userDir)
  // 只有造库这一步要发布包，宿主进程加载这个文件时不碰它
  const [{ openRelease022Storage }, { record }] = await Promise.all([import('../../tests/helpers/release-022.ts'), import('../../tests/helpers/record.ts')])
  mkdirSync(projectDir, { recursive: true })
  const workspacePath = realpathSync(projectDir)
  const scope = { kind: 'workspace', workspacePath } as const
  const at = Date.now()
  const memory = (id: string, content: string, rest: Partial<MemoryRecord> = {}) =>
    record({ id, name: content, summary: content, content, createdAt: at, updatedAt: at, lastConfirmedAt: at, ...rest })
  const shared = memory('mem_relocation_global', `${WORD} 全局的一条`)
  const own = memory('mem_relocation_project', `${WORD} 项目里改之前的一条`, { scope: 'workspace', workspacePath })
  const changed = `${WORD} 项目里改过的一条`
  const old = await openRelease022Storage(before.memoryRoot)
  try {
    await old.store.create(shared)
    await old.store.create(own)
    const result = await old.commitChange(
      { target: own, scope, kind: 'state-change', fields: { name: changed, summary: changed, content: changed }, by: 'main', sessionId: 'sess-before', at },
      { store: old.store, snapshots: old.snapshots },
    )
    if (result.kind !== 'written') throw new Error(`0.2.2 没改成：${result.kind}`)
  } finally {
    old.close()
  }
  return { home, userDir, projectDir: workspacePath, memories: [{ id: shared.id, content: shared.content }, { id: own.id, content: changed }], inodes: inodesAt(before) }
}

/** 一个位置上是什么，写进报告：链接带上目标。 */
function describePlace(path: string): string {
  if (!lstatSync(path, { throwIfNoEntry: false })) return '不存在'
  return lstatSync(path).isSymbolicLink() ? `链接→${readlinkSync(path)}` : lstatSync(path).isDirectory() ? '真实目录' : '文件'
}

const readJson = <T>(path: string): T | undefined => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : undefined)
const markerAt = (memoryRoot: string) => readJson<Marker>(join(memoryRoot, '.state', 'relocation.json'))
const showPair = (pair: Pair | undefined) => (pair === undefined ? '（无）' : `${pair.memoryRoot} + ${pair.localStateDir}`)
const isPair = (actual: Pair | undefined, expected: Pair) => actual?.memoryRoot === expected.memoryRoot && actual.localStateDir === expected.localStateDir

/** 盘上不像搬完的地方，空数组即通过。 */
export function moveProblems({ home, userDir, inodes, marker: earlier }: RelocationHandoff): string[] {
  const { before, after } = expectedPlaces(home, userDir)
  const problems: string[] = []
  const expectPlace = (path: string, expected: string) => {
    const actual = describePlace(path)
    if (actual !== expected) problems.push(`${path} 是${actual}，应是${expected}`)
  }
  expectPlace(after.memoryRoot, '真实目录')
  expectPlace(after.localStateDir, '真实目录')
  expectPlace(before.memoryRoot, `链接→${after.memoryRoot}`)
  expectPlace(before.localStateDir, `链接→${after.localStateDir}`)
  if (problems.length > 0) return problems
  const moved = existsSync(join(after.localStateDir, JOURNAL)) ? inodesAt(after) : undefined
  if (JSON.stringify(moved) !== JSON.stringify(inodes)) problems.push(`新位置的不是搬过来的那一份：inode ${JSON.stringify(moved)}，搬之前 ${JSON.stringify(inodes)}`)
  const marker = markerAt(after.memoryRoot)
  if (marker === undefined) problems.push('没有搬家标记')
  else {
    if (!isPair(marker.from, before) || !isPair(marker.to, after)) problems.push(`标记写的是从 ${showPair(marker.from)} 到 ${showPair(marker.to)}`)
    if (marker.stateMovedAt === undefined || marker.completedAt === undefined) problems.push(`标记没写完成：stateMovedAt=${marker.stateMovedAt} completedAt=${marker.completedAt}`)
    if (earlier !== undefined && JSON.stringify(marker) !== JSON.stringify(earlier)) problems.push(`标记变了，又搬了一次：原来 ${JSON.stringify(earlier)}，现在 ${JSON.stringify(marker)}`)
  }
  const pointer = readJson<Pair>(join(userDir, 'pointer.json'))
  if (!isPair(pointer, after)) problems.push(`路径指针是 ${showPair(pointer)}`)
  const stray = join(userDir, 'stray')
  if (existsSync(stray)) problems.push(`有挪到一边的目录：${readdirSync(stray).join('、')}`)
  return problems
}

export interface RelocationCaseDeps {
  call(tool: string, args: unknown, exec: Exec): Promise<unknown>
  attempt(id: string, fn: () => Promise<{ ok: boolean; detail: string }>): Promise<void>
  mkExec(cwd: string): Exec
  /** 经宿主的命令服务跑一行 `/memory …`，返回结果的 JSON；没跑成时抛错。 */
  runCommand(cwd: string, line: string): Promise<unknown>
  handoffPath: string
}

/** 两趟宿主各跑一遍；isRestart 是第二趟。 */
export async function runRelocationCases({ call, attempt, mkExec, runCommand, handoffPath }: RelocationCaseDeps, isRestart: boolean): Promise<void> {
  const handoff = JSON.parse(readFileSync(handoffPath, 'utf8')) as RelocationHandoff
  const { home, userDir, projectDir } = handoff
  const { after, before } = expectedPlaces(home, userDir)
  const prefix = isRestart ? 'RELOCATION-RESTART' : 'RELOCATION'
  const exec = mkExec(projectDir)

  await attempt(`${prefix}-HOME`, async () => {
    const { DSH_HOME: dshHome, PLASTIC_MEMORY_HOME: envUserDir } = process.env
    return {
      ok: homedir() === home && dshHome === undefined && envUserDir === userDir,
      detail: `home=${homedir()} DSH_HOME=${dshHome ?? '（没设）'} PLASTIC_MEMORY_HOME=${envUserDir ?? '（没设）'}，应是 home=${home} PLASTIC_MEMORY_HOME=${userDir}`,
    }
  })

  // 插件这次实际用的一对：记忆根由界面命令给，本机状态目录由它发给别的宿主的登记清单给
  await attempt(`${prefix}-ROOTS`, async () => {
    const { info } = await runCommand(projectDir, '/memory info') as { info?: { memoryRoot: string } }
    const dir = join(after.memoryRoot, '.state', 'registries')
    // 清单由例行同步写，重启后内容没变也会重写一次；第二趟等这一次的，不把上一趟留下的当成这趟的
    const startedAt = Date.now() - process.uptime() * 1000
    const manifestOf = () => (existsSync(dir) ? readdirSync(dir) : []).map(name => join(dir, name))
      .filter(path => path.endsWith('.json') && statSync(path).mtimeMs >= startedAt).map(path => readJson<{ localStateDir: string }>(path))[0]
    const deadline = Date.now() + SYNC_WAIT_MS
    while (manifestOf() === undefined && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, SYNC_POLL_MS))
    const used = { memoryRoot: info?.memoryRoot ?? '（命令没给）', localStateDir: manifestOf()?.localStateDir ?? `（${SYNC_WAIT_MS / 1000} 秒内没写出登记清单）` }
    return { ok: isPair(used, after), detail: `用的是 ${showPair(used)}，应是 ${showPair(after)}` }
  })

  await attempt(`${prefix}-MOVED`, async () => {
    const problems = moveProblems(handoff)
    return { ok: problems.length === 0, detail: problems.length > 0 ? problems.join('；') : `${showPair(before)} → ${showPair(after)}，老位置是两个链接，标记写了完成` }
  })

  /** 该有的几条有没有检索到、给的路径在不在新位置下、从老位置的链接读不读得到同一个文件。正文看文件：同一场对话里给过的全文不再给第二次。 */
  const searchProblems = async (known: readonly KnownMemory[]): Promise<string[]> => {
    const { hits = [] } = await call('memory_search', { query: WORD }, exec) as { hits?: Array<{ id: string; path?: string }> }
    return known.flatMap(({ id, content }) => {
      const hit = hits.find(h => h.id === id)
      if (hit === undefined) return [`没搜到 ${id}，搜到的是 ${hits.map(h => h.id).join('、') || '（空）'}`]
      const path = hit.path ?? '（无）'
      if (!path.startsWith(`${after.memoryRoot}${sep}`)) return [`${id} 的路径是 ${path}`]
      const viaLink = join(before.memoryRoot, relative(after.memoryRoot, path))
      const text = existsSync(viaLink) ? readFileSync(viaLink, 'utf8') : undefined
      return text?.includes(content) ? [] : [`从老位置读 ${viaLink}，${text === undefined ? '文件不在' : `里面没有「${content}」：${JSON.stringify(text.slice(-200))}`}`]
    })
  }

  if (isRestart) {
    await attempt(`${prefix}-TOOLS`, async () => {
      const problems = await searchProblems(handoff.memories)
      return { ok: problems.length === 0, detail: problems.join('；') || `重启后 ${handoff.memories.length} 条都在：${handoff.memories.map(m => m.id).join('、')}` }
    })
    return
  }
  await attempt(`${prefix}-TOOLS`, async () => {
    const problems = await searchProblems(handoff.memories)
    const save = async (args: object, kind: string, content: string) => {
      const result = await call('memory_save', { type: 'knowledge', sourceMode: 'user-explicit', name: content, summary: content, content, ...args }, exec) as { kind: string; record?: { id: string } }
      if (result.kind !== kind || result.record === undefined) problems.push(`保存回的是 ${JSON.stringify(result).slice(0, 200)}，应是 ${kind}`)
      return result.record?.id
    }
    const [shared, own] = handoff.memories
    const added = `${WORD} 搬完之后新存的一条`
    const again = `${WORD} 搬完之后又改了一次的一条`
    const addedId = await save({ action: 'create', scope: 'workspace', tags: [], force: true }, 'saved', added)
    await save({ action: 'update', id: own!.id, change: 'state-change' }, 'updated', again)
    const memories = [shared!, { id: own!.id, content: again }, ...(addedId === undefined ? [] : [{ id: addedId, content: added }])]
    problems.push(...await searchProblems(memories))
    writeFileSync(handoffPath, JSON.stringify({ ...handoff, memories, marker: markerAt(after.memoryRoot) } satisfies RelocationHandoff))
    return { ok: problems.length === 0, detail: problems.join('；') || `搬之前的两条都搜得到，改了一条、存了一条（${addedId}）` }
  })
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, handoffPath, projectDir] = process.argv.slice(2)
  if (command !== 'seed' || handoffPath === undefined || projectDir === undefined) throw new Error('用法：relocation.ts seed <交接文件> <项目文件夹>')
  writeFileSync(handoffPath, JSON.stringify(await seedOldLibrary(projectDir)))
}
