import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { lstat, mkdir, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { RootLockTimeoutError } from '../../errors.ts'
import { adviceIgnoreSchema, memorySnapshotSchema, pendingDecisionSchema, scanCacheSchema } from '../../governance/schema.ts'
import { mergeActivity } from '../../governance/session-activity.ts'
import { retryWhileOccupied } from '../../rename-file.ts'
import { userDir } from '../../storage/paths.ts'
import { probePath } from '../../storage/path-probe.ts'
import {
  isSamePair, isUnfinishedMove, readRelocationMarker, relocationMarkerPath, writeRelocationMarker, type RelocationMarker, type RootPair,
} from '../../storage/relocation-marker.ts'
import { mayHoldUserContent } from '../../storage/root-content.ts'
import { DSH_HOST, assertFormatSupported } from '../../storage/root-contract.ts'
import { createCrossProcessLock } from '../../storage/root-lock.ts'
import { SidecarStore } from '../../storage/sidecar.ts'
import { describeError, errnoCode } from '../../storage/state-files.ts'
import type { MemoryLogger } from '../../storage/table.ts'
import { createPointer, deletePointerCandidate, readPointer, readPointerCandidate, writePointer } from '../../storage/user-pointer.ts'

/**
 * 把记忆根和本机状态目录从老位置搬到新位置：改名，老位置各留一个指过去的链接，没重启的进程和以前的版本照样打得开。
 * 只改名，不复制、不改内容、不删用户的东西；唯一新写的是记忆根里的搬家标记。老位置建不了链接的不搬：没有链接，
 * 旧进程会在老位置另建一个记忆根，和新位置的共用一份本机状态，把对方待补做的操作销掉。
 *
 * 记忆根改名成功是分界点。之前哪一步不成，记忆和本机状态都没动，照旧用老的一对；之后断在哪一步，标记都留着没写完成，
 * 下次启动从 finishMove 接着做，不退回，也不另建一份本机状态。
 *
 * Windows 上走同一套，机制上只差三处：老位置留的是目录联接（linkDir）；改名之前先放开目录里的写锁（moveAway）；
 * 改名遇到文件被占用时等一会儿再试（retryWhileOccupied），一直占着就和别的改名失败一样处理。
 */

/** 缺省的两对位置，都是绝对路径。legacy 固定在 ~/.dsh 下，不看 DSH_HOME；current 在用户目录下。 */
export interface RelocationPlaces {
  legacy: RootPair
  current: RootPair
}

export type Place = 'missing' | 'directory' | 'link' | 'broken-link' | 'other'

/** 一个目录的位置上是什么。link 是跟得到目录的链接，other 是文件之类。看不了（「不存在」以外的错）时抛错。 */
export async function placeOf(path: string): Promise<Place> {
  const probe = await probePath(path)
  if (probe.kind !== 'present') return probe.kind
  if (!probe.stats.isDirectory()) return 'other'
  return (await lstat(path)).isSymbolicLink() ? 'link' : 'directory'
}

/** 这个位置上有没有目录可用，经链接跟得到的也算。 */
export const isUsable = (place: Place) => place === 'directory' || place === 'link'

/** path 是不是指向 target 的链接。 */
export async function linksTo(path: string, target: string): Promise<boolean> {
  return await placeOf(path) === 'link' && isUsable(await placeOf(target)) && await realpath(path) === await realpath(target)
}

/** 新位置的记忆根搬到一半时，它的标记：没写完成，而且就是本机这两对；不是搬到一半为 undefined。标记读不出时抛错，不猜搬到了哪一步。 */
export async function interruptedMarker({ legacy, current }: RelocationPlaces): Promise<RelocationMarker | undefined> {
  const marker = await readRelocationMarker(current.memoryRoot)
  if (marker.kind === 'unreadable') {
    throw new Error(`记忆库的搬家标记读不出来，请升级本插件；升级后仍然这样，请检查这个文件：${relocationMarkerPath(current.memoryRoot)}`, { cause: marker.error })
  }
  return marker.kind === 'valid' && isUnfinishedMove(marker.value, legacy, current) ? marker.value : undefined
}

export async function isInterrupted(places: RelocationPlaces): Promise<boolean> {
  return await interruptedMarker(places) !== undefined
}

type MoveOutcome = 'moved' | 'kept' | 'changed'

/**
 * 只有老位置有记忆库时调。
 * - moved：记忆根已经在新位置；后面的步骤可能没做完，本机状态目录用哪个要按盘上的样子定；
 * - kept：没搬，盘上照旧，用老的一对；
 * - changed：等锁的时候别的进程动过，要从头再看一遍。
 * 改名之后老位置又被重建、分不清哪一份是用户的，抛错。
 */
export async function moveLegacyRoot(places: RelocationPlaces, log: MemoryLogger): Promise<MoveOutcome> {
  const { legacy, current } = places
  const keep = (reason: string) => {
    logOnce(log, `[plastic-memory] 记忆库没有搬到新位置，照旧用 ${legacy.memoryRoot}：${reason}`)
    return 'kept' as const
  }
  const startedAt = Date.now()
  let renameError: unknown
  try {
    return await withLock(userDir(), log, async () => {
      // 老位置已经不是真实目录时不能去拿它的锁：拿锁会把它建出来
      if (!(await isOnlyLegacy(places))) return 'changed'
      // 重试从拿锁、看条件重新来：等的时候别的进程可能写了东西、开始了对话
      return retryWhileOccupied(() => moveAway<MoveOutcome>(legacy.memoryRoot, log, async () => {
        // 以前的版本不认搬家锁，等记忆根的写锁时也可能变
        if (!(await isOnlyLegacy(places))) return 'changed'
        // 等锁的时候更新的版本可能升了格式
        assertFormatSupported(legacy.memoryRoot)
        const blocker = await findBlocker(places, log).catch((err: unknown) => `检查能不能搬时出错（${describeError(err)}）`)
        if (blocker !== undefined) return keep(blocker)
        try {
          // 重试时这次写的标记还在就不重写：刚写的文件会被杀毒软件打开来看，每次都写就每次都改不了名。
          // 要看盘上那一份：等的时候老记忆根可能被换成了另一个，里面没有标记，搬过去就接不上
          const marker = await readRelocationMarker(legacy.memoryRoot)
          const isMarked = marker.kind === 'valid' && marker.value.startedAt === startedAt && isUnfinishedMove(marker.value, legacy, current)
          if (!isMarked) await writeRelocationMarker(legacy.memoryRoot, { version: 1, from: legacy, to: current, startedAt })
        } catch (err) {
          return keep(`没有改成名（${describeError(err)}）`)
        }
        return undefined
      }, async isLocked => {
        try {
          renameAndLink(legacy.memoryRoot, current.memoryRoot)
        } catch (err) {
          renameError = err
          throw err
        }
        // 锁库跟着记忆根走：还拿着的就是新位置的锁
        await (isLocked ? tryFinish(places, log) : finishLocked(places, log))
        return 'moved'
      }))
    })
  } catch (err) {
    if (err instanceof LockNotHeldError) return keep(err.message)
    if (err === renameError) return keep(`没有改成名（${describeError(err)}）`)
    throw err
  }
}

/** 搬到一半的接着做完。拿不到锁时抛错：这时用起来，就要在一对还没定的目录里选。 */
export async function resumeMove(places: RelocationPlaces, log: MemoryLogger): Promise<void> {
  try {
    await withLock(userDir(), log, () => finishLocked(places, log))
  } catch (err) {
    throw err instanceof LockNotHeldError ? unsettled(places, err) : err
  }
}

/** 拿着搬家锁时调：再拿新位置的写锁，把剩下的做完。 */
async function finishLocked(places: RelocationPlaces, log: MemoryLogger): Promise<void> {
  try {
    await withLock(places.current.memoryRoot, log, async () => {
      // 等锁的时候别的进程可能已经做完了，更新的版本也可能升了格式
      assertFormatSupported(places.current.memoryRoot)
      if (await isInterrupted(places)) await tryFinish(places, log)
    })
  } catch (err) {
    throw err instanceof LockNotHeldError ? unsettled(places, err) : err
  }
}

/** 只有老位置有记忆库，而且是真实目录。 */
async function isOnlyLegacy({ legacy, current }: RelocationPlaces): Promise<boolean> {
  return !isUsable(await placeOf(current.memoryRoot)) && await placeOf(legacy.memoryRoot) === 'directory'
}

/** 为什么现在不能搬；能搬为 undefined。两把锁都拿到之后才调。 */
async function findBlocker({ legacy, current }: RelocationPlaces, log: MemoryLogger): Promise<string | undefined> {
  // 带着一个不知道归谁的本机状态目录搬，断在半路就分不清哪一份是原来的
  if (await placeOf(current.localStateDir) !== 'missing') return `${current.localStateDir} 已经在了，不知道是哪一份记忆的；确认不要之后删掉它，下次启动会搬`
  const statePlace = await placeOf(legacy.localStateDir)
  if (!(await isInRealHome(legacy.memoryRoot))) return '它的上级目录是链接'
  if (statePlace !== 'missing' && !(statePlace === 'directory' && await isInRealHome(legacy.localStateDir))) return `本机状态目录 ${legacy.localStateDir} 是接到别处的`
  if ((await stat(legacy.memoryRoot)).dev !== (await stat(userDir())).dev) return `它和 ${userDir()} 不在同一个盘`
  if (await isAnySessionRunning(legacy.memoryRoot, log)) return '还有对话在跑'
  // 改名会把数据移出用户接过去的地方，相对路径的链接还会断
  const link = (await readdir(legacy.memoryRoot, { recursive: true, withFileTypes: true })).find(entry => entry.isSymbolicLink())
  if (link !== undefined) return `里面有链接：${join(link.parentPath, link.name)}`
  // 放在最后：前面都行才往盘上试
  for (const dir of [dirname(legacy.memoryRoot), dirname(legacy.localStateDir)]) {
    // 老的本机状态目录的上级可以不在，链接会和它一起建在 ~/.dsh 里
    if (await placeOf(dir) === 'missing') continue
    const failure = tryLinkIn(dir, log)
    if (failure !== undefined) return `${dir} 里建不了链接（${failure}）`
  }
  return undefined
}

/** 在 dir 里试建一个指向用户目录的链接，建成就删掉。建不成时返回错误码；不带报错原文，里面有每次不同的文件名。 */
function tryLinkIn(dir: string, log: MemoryLogger): string | undefined {
  const path = join(dir, `.plastic-memory-link-${process.pid}-${randomUUID()}`)
  try {
    linkDir(userDir(), path)
  } catch (err) {
    // Windows 上没建成时可能留下一个空目录
    try { removeLink(path) } catch { /* 多半是本来就没有 */ }
    return errnoCode(err) ?? describeError(err)
  }
  try {
    removeLink(path)
  } catch (err) {
    log.warn(`[plastic-memory] 试建的链接没有删掉，可以手动删：${path}`, err)
  }
  return undefined
}

/** 从家目录到 path，中间没有一级是链接。家目录自己可以是。 */
async function isInRealHome(path: string): Promise<boolean> {
  return await realpath(path) === join(await realpath(homedir()), relative(homedir(), path))
}

/** 有没有哪个进程里的对话正在跑，口径同记忆梦境的让路；读不全时按有算。 */
async function isAnySessionRunning(memoryRoot: string, log: MemoryLogger): Promise<boolean> {
  const schemas = { snapshots: memorySnapshotSchema, pending: pendingDecisionSchema, scanCache: scanCacheSchema, adviceIgnores: adviceIgnoreSchema }
  const { entries, isComplete } = await new SidecarStore({ root: memoryRoot, schemas, log }).activity.listChecked()
  return !isComplete || [...mergeActivity(entries.map(([, entry]) => entry), Date.now()).values()].some(ws => ws.isRunning)
}

/** 改名，原处紧接着建指过去的链接：两次同步调用挨着，中间不能插别的。改名不成时抛错；链接不成不抛，由后面按盘上的样子接着建。 */
function renameAndLink(from: string, to: string): void {
  renameSync(from, to)
  try {
    linkDir(to, from)
  } catch { /* 多半是正在等锁的旧进程把原处的目录重建出来了 */ }
}

/** 记忆根改名之后的步骤。哪一步不成都不退回，标记留着没写完成；只有老位置重建出来的目录拿不到锁时抛错。 */
async function tryFinish(places: RelocationPlaces, log: MemoryLogger): Promise<void> {
  try {
    await finishMove(places, log)
  } catch (err) {
    if (err instanceof LockNotHeldError) throw unsettled(places, err)
    log.warn(`[plastic-memory] 记忆库已经搬到 ${places.current.memoryRoot}，还有几步没做完，下次启动接着做`, err)
  }
}

/** 从断在的地方做到完，每一步先看盘上是什么样。拿着搬家锁和记忆根的写锁时调，这里不再拿。 */
async function finishMove(places: RelocationPlaces, log: MemoryLogger): Promise<void> {
  const { legacy, current } = places
  if (await linkOldRoot(places, log)) {
    // 老记忆根已经是链接，老的本机状态目录才一定是这份记忆的
    await moveStateDir(places, log)
    await settlePointer(places)
    await stampMarker(current.memoryRoot, 'completedAt')
    log.info(`[plastic-memory] 记忆库搬到了新位置：${legacy.memoryRoot} → ${current.memoryRoot}，老位置留了链接`)
    return
  }
  await mkdir(current.localStateDir, { recursive: true })
  await stampMarker(current.memoryRoot, 'completedAt')
}

/** 让老记忆根成为指向新位置的链接。false：老位置现在是别的东西，没有动它。 */
async function linkOldRoot({ legacy, current }: RelocationPlaces, log: MemoryLogger): Promise<boolean> {
  const [oldRoot, newRoot] = [legacy.memoryRoot, current.memoryRoot]
  const place = await placeOf(oldRoot)
  if (place === 'missing') {
    link(newRoot, oldRoot)
    return true
  }
  if (await linksTo(oldRoot, newRoot)) return true
  if (place !== 'directory') {
    log.warn(`[plastic-memory] 记忆库搬到了 ${newRoot}；${oldRoot} 现在指向别处，没有动它`)
    return false
  }
  // 改名之后被旧进程重建出来的。先不拿锁看一遍：有用户的东西就一样都不往里写
  const outcome = await mayHoldUserContent(oldRoot) ? 'kept' : await retryWhileOccupied(() => moveAway<ClearOutcome>(oldRoot, log,
    async () => (await mayHoldUserContent(oldRoot) ? 'kept' : undefined),
    () => replaceWithLink(oldRoot, newRoot, log)))
  // 没放回去：老位置现在是什么样，从头再看
  if (outcome === 'changed') return linkOldRoot({ legacy, current }, log)
  if (outcome === 'kept') log.warn(`[plastic-memory] 两个位置各有一份记忆，用的是 ${newRoot}；${oldRoot} 这一份没有用上，原样留着`)
  return outcome === 'linked'
}

/** linked：挪开了，建成链接；kept：里面有用户的东西，原样留着；changed：该放回去的没放回去。 */
type ClearOutcome = 'linked' | 'kept' | 'changed'

/**
 * 把重建出来的老记忆根挪开，原处建成链接，再看一眼挪走的那份：最后一次检查之后，旧进程可能刚写完一条（Windows 上改名前已经放了锁；
 * 标「不回看」在哪个系统上都不拿锁）。挪走之后没有人能经老路径往里写，这一眼看到的不会再变。有用户的东西就放回去。
 */
async function replaceWithLink(oldRoot: string, newRoot: string, log: MemoryLogger): Promise<ClearOutcome> {
  const stray = setAside(oldRoot, log)
  let linkError: unknown
  try {
    link(newRoot, oldRoot)
  } catch (err) {
    linkError = err
  }
  // 看不了时按有算
  if (await mayHoldUserContent(stray).catch(() => true)) return await putBack(stray, oldRoot, newRoot, log) ? 'kept' : 'changed'
  if (linkError !== undefined) throw linkError
  return 'linked'
}

/** 把挪走的放回原处，先删掉原处刚建的链接。原处又有了别的目录就不放，不盖掉它。 */
async function putBack(stray: string, oldRoot: string, newRoot: string, log: MemoryLogger): Promise<boolean> {
  try {
    if (await linksTo(oldRoot, newRoot)) removeLink(oldRoot)
    await retryWhileOccupied(() => { renameSync(stray, oldRoot) }, async () => await placeOf(oldRoot) === 'missing')
    log.info(`[plastic-memory] ${stray} 里有刚记下的内容，放回了 ${oldRoot}`)
    return true
  } catch (err) {
    log.warn(`[plastic-memory] ${stray} 里有刚记下的内容，没能放回 ${oldRoot}，留在了那里`, err)
    return false
  }
}

/**
 * 老的本机状态目录搬到新位置，原处留链接；没有就建一个空的，链接照样建。
 * 两个位置都有时哪一份是真的，只能看标记：新位置那个可能是别的进程在记忆根改名之后先建出来的。
 */
async function moveStateDir({ legacy, current }: RelocationPlaces, log: MemoryLogger): Promise<void> {
  const [oldDir, newDir] = [legacy.localStateDir, current.localStateDir]
  const isMoved = (await requireMarker(current.memoryRoot)).stateMovedAt !== undefined
  const hasNew = await placeOf(newDir) !== 'missing'
  // 新的在、老的是空的：老的里面没有要保留的本机文件，优先留新的。Windows 上建目录联接要先建空目录，断在中间就是这样
  if (!isMoved && await placeOf(oldDir) === 'directory' && !(hasNew && (await readdir(oldDir)).length === 0)) {
    if (hasNew) setAside(newDir, log)
    // 改名和建链接挨着，记标记排在后面：断在中间时老位置已经是链接，旧进程不会再建一个出来，让下次启动错认
    await retryWhileOccupied(() => {
      renameSync(oldDir, newDir)
      try {
        linkOver(newDir, oldDir, log)
      } catch { /* 先记下已经搬了，再在下面接着建 */ }
    })
  }
  await mkdir(newDir, { recursive: true })
  // 到这里真的那一份在新位置。要在等着重试建链接之前记下来：不记，老位置又被重建时，下次启动会把真的当成挡路的挪走
  if (!isMoved) await stampMarker(current.memoryRoot, 'stateMovedAt')
  const place = await placeOf(oldDir)
  if (place === 'missing' || place === 'directory') {
    await mkdir(dirname(oldDir), { recursive: true })
    await retryWhileOccupied(() => { linkOver(newDir, oldDir, log) })
  } else if (!(await linksTo(oldDir, newDir))) log.warn(`[plastic-memory] ${oldDir} 现在指向别处，没有动它`)
}

/** 指针正好指着搬走的那一对时换成新的一对，没有就补上，别的不动。这个宿主留的候选里，指着搬前搬后这几对的删掉。 */
async function settlePointer({ legacy, current }: RelocationPlaces): Promise<void> {
  const halfMoved: RootPair = { memoryRoot: current.memoryRoot, localStateDir: legacy.localStateDir }
  const pointer = await readPointer()
  // 读完之后被别的 Profile 抢先建了的，留它那一份
  if (pointer.kind === 'missing') await createPointer({ version: 1, ...current, writtenBy: DSH_HOST })
  else if (pointer.kind === 'valid' && [legacy, halfMoved].some(pair => isSamePair(pair, pointer.value))) {
    await writePointer({ ...pointer.value, ...current, writtenBy: DSH_HOST })
  }
  const candidate = await readPointerCandidate(DSH_HOST)
  if (candidate.kind === 'valid' && [legacy, halfMoved, current].some(pair => isSamePair(pair, candidate.value))) await deletePointerCandidate(DSH_HOST)
}

async function requireMarker(memoryRoot: string): Promise<RelocationMarker> {
  const marker = await readRelocationMarker(memoryRoot)
  if (marker.kind !== 'valid') throw new Error(`搬家标记不见了：${relocationMarkerPath(memoryRoot)}`)
  return marker.value
}

/** 在标记里记下这一步做完的时刻。 */
async function stampMarker(memoryRoot: string, step: 'stateMovedAt' | 'completedAt'): Promise<void> {
  await writeRelocationMarker(memoryRoot, { ...await requireMarker(memoryRoot), [step]: Date.now() })
}

/** 建指向目录的链接。类型只有 Windows 看：目录联接不要管理员权限，目录的符号链接要；target 是绝对路径。 */
const linkDir = (target: string, path: string) => { symlinkSync(target, path, 'junction') }

/** 删掉一个指向目录的链接，不动它指向的内容。Windows 上没变成联接的空目录要按目录删；里面有东西的目录两种都删不掉。 */
function removeLink(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    rmdirSync(path)
  }
}

function link(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  linkDir(target, path)
}

/** 在 path 建指向 target 的链接；那里已经有目录，就是搬走之后被重建出来的，挪开再建。同步做完。 */
function linkOver(target: string, path: string, log: MemoryLogger): void {
  try {
    linkDir(target, path)
  } catch (err) {
    if (errnoCode(err) !== 'EEXIST') throw err
    setAside(path, log)
    linkDir(target, path)
  }
}

/** 搬家途中被别的进程建出来的目录，挪进 `<用户目录>/stray/`，返回挪到了哪。没有代码删它。 */
function setAside(path: string, log: MemoryLogger): string {
  const stray = join(userDir(), 'stray', `${new Date().toISOString().replace(/[:.]/g, '-')}-${basename(path)}`)
  mkdirSync(dirname(stray), { recursive: true })
  renameSync(path, stray)
  log.info(`[plastic-memory] ${path} 是搬家途中被别的进程建出来的，挪到了 ${stray}`)
  return stray
}

/** 没真正拿到锁：等到了上限，或者锁库用不了。写入点的锁这时会无锁照跑，搬家不行。 */
class LockNotHeldError extends Error {}

/** 真拿到 root 的跨进程锁才跑 work，否则抛 LockNotHeldError。锁用完就放，不留连接。 */
async function withLock<T>(root: string, log: MemoryLogger, work: () => Promise<T>): Promise<T> {
  const lock = createCrossProcessLock({ root, log })
  try {
    return await lock.run(async () => {
      if (!lock.isExclusive()) throw new LockNotHeldError(`${root} 的锁用不了`)
      return work()
    })
  } catch (err) {
    throw err instanceof RootLockTimeoutError ? new LockNotHeldError(`等不到 ${root} 的锁，别的进程正占着`, { cause: err }) : err
  }
}

/**
 * 拿着 root 的写锁跑 check，没有拦下（返回 undefined）就跑 move，由它给 root 改名；isLocked 是 move 跑的时候锁还拿不拿着。
 * Windows 不许给里面有文件开着的目录改名，锁库就开在 root 里，所以在那里先放锁、紧接着跑 move：
 * 这时别的进程拿到了锁，锁库就是开着的，改名会失败，一样挡得住。
 */
async function moveAway<T>(root: string, log: MemoryLogger, check: () => Promise<T | undefined>, move: (isLocked: boolean) => Promise<T>): Promise<T> {
  const isLockInTheWay = process.platform === 'win32'
  const settled = await withLock(root, log, async () => await check() ?? (isLockInTheWay ? undefined : await move(true)))
  return settled ?? move(false)
}

const unsettled = ({ current }: RelocationPlaces, cause: LockNotHeldError) =>
  new Error(`记忆库搬到新位置只做了一半，这次接不上，没有启动；请关掉别的 DeepSeek Harness 再重启：${current.memoryRoot}（${cause.message}）`, { cause })

/** 这个进程已经记过的「为什么没搬」：插件会重载，同一种原因不反复记。 */
const logged = new Set<string>()

function logOnce(log: MemoryLogger, message: string): void {
  if (!logged.has(message)) log.info(message)
  logged.add(message)
}
