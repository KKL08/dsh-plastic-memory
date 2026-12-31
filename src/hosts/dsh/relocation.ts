import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'
import { isUserDirChosen, userDir } from '../../storage/paths.ts'
import type { RootPair } from '../../storage/relocation-marker.ts'
import { relocationPlaces, type RelocationPlaces } from '../../storage/relocation-places.ts'
import { hasPluginData, hasUserContent } from '../../storage/root-content.ts'
import { assertFormatSupported } from '../../storage/root-contract.ts'
import type { MemoryLogger } from '../../storage/table.ts'
import { ensureUserDir } from '../../storage/user-pointer.ts'
import { defaultDshDataDir, localStateDir, resolveMemoryRoot } from './data-dir.ts'
import { interruptedMarker, isInterrupted, isUsable, linksTo, moveLegacyRoot, placeOf, resumeMove, type Place } from './root-move.ts'

/**
 * 启动时用哪个记忆根和哪个本机状态目录。记忆库以前缺省在 DSH 的数据目录下，现在缺省在不属于任何宿主的用户目录下；
 * 两处都可能有东西，所以按盘上的情况定，在建任何存储对象之前；老用户的就在这时搬过去（见 root-move.ts）。
 * DSH 的数据目录单独在别的盘上时例外，全新安装的仍放在它下面（见 belongsWithDsh）。
 */

/**
 * 不用看盘就能定的：配置里指定了记忆根，或者 DSH 的数据目录不在默认位置。路径照旧，本机状态目录在 DSH 的数据目录下。
 * 要按盘上的情况定时返回 undefined，改调 locateRoots；记忆根就是新位置的那一个时也是，不管它是怎么来的。
 */
export function fixedRoots(configured: string): RootPair | undefined {
  if (isDefaultCase(configured)) return undefined
  const memoryRoot = resolveMemoryRoot(configured)
  if (resolve(memoryRoot) === relocationPlaces().current.memoryRoot) return undefined
  return { memoryRoot, localStateDir: localStateDir(memoryRoot) }
}

/**
 * 按盘上的情况定，能搬的先搬、搬到一半的先接着做完。看不了（没有权限等）、标记读不出、搬到一半又定不下来时抛错，由宿主停用插件：
 * 猜错了，用户看到的是一个空的记忆库，或者两份记忆共用一份本机状态。
 */
export async function locateRoots(configured: string, log: MemoryLogger): Promise<RootPair> {
  const places = relocationPlaces()
  if (!isDefaultCase(configured)) return openCurrent(places, log)
  const [oldRoot, newRoot] = [places.legacy.memoryRoot, places.current.memoryRoot]
  const [oldPlace, newPlace] = [await placeOf(oldRoot), await placeOf(newRoot)]

  if (await belongsWithDsh(places, oldPlace, newPlace)) {
    log.info(`[plastic-memory] ${dirname(oldRoot)} 和家目录不在同一个盘，新位置 ${newRoot} 还没有记过东西，记忆库用 ${oldRoot}`)
    return places.legacy
  }
  if (isUsable(newPlace)) {
    // 老位置是真实目录，或者是用户自己接到别处的链接，标记又不是没写完成，才可能是另一份记忆，要比两边有没有用户的东西
    const isSeparate = oldPlace === 'directory' || (oldPlace === 'link' && !(await linksTo(oldRoot, newRoot)))
    if (!isSeparate || await isInterrupted(places)) return openCurrent(places, log)
    const isOldUsed = await hasUserContent(oldRoot)
    if (!(await hasUserContent(newRoot))) {
      if (!isOldUsed) return openCurrent(places, log)
      // 新位置先建出来、用户之后才把备份放回老位置：有东西的那一份才是用户的
      log.info(`[plastic-memory] 新位置还没有记过东西，这次用老位置的记忆库 ${oldRoot}；新位置 ${newRoot} 没有动`)
      return places.legacy
    }
    if (isOldUsed) log.warn(`[plastic-memory] 两个位置各有一份记忆，用的是 ${newRoot}；${oldRoot} 这一份没有用上，原样留着`)
    return openCurrent(places, log)
  }
  if (oldPlace === 'directory') {
    // 要搬的记忆根，格式不认识时连锁库都不能建
    assertFormatSupported(oldRoot)
    // 拿写锁会建出 .state，下次就会把这个目录认成本插件写过的。
    if (!(await hasPluginData(oldRoot))) {
      log.info(`[plastic-memory] ${oldRoot} 里没有本插件写过的内容，没有动它，记忆放在新位置 ${newRoot}`)
      return openCurrent(places, log)
    }
    const outcome = await moveLegacyRoot(places, log)
    if (outcome === 'changed') return locateRoots(configured, log)
    if (outcome === 'moved') return pairAtNewRoot(places)
    // 没拿到锁的时候，别的进程可能正搬到一半
    return await isInterrupted(places) ? openCurrent(places, log) : places.legacy
  }
  // 用户自己接到别处的链接
  if (oldPlace === 'link') return places.legacy
  return openCurrent(places, log)
}

/**
 * 该不该用老位置：~/.dsh 单独在别的盘上，新位置还没有用户的东西，老位置又能用。容器多半只把 ~/.dsh 存在外面，
 * 新位置跟着家目录，重建容器就没了。老位置里有没有记忆都一样：不同的盘本来就不搬，照旧用它。
 * 每次启动都重新看，没记过东西的也要一直选同一处。
 */
async function belongsWithDsh(places: RelocationPlaces, oldPlace: Place, newPlace: Place): Promise<boolean> {
  const [oldRoot, newRoot] = [places.legacy.memoryRoot, places.current.memoryRoot]
  if (!(await isDshOnOwnDisk(dirname(oldRoot)))) return false
  // 断链和文件照旧处理：链接指的地方可能只是这次没接上
  if (![oldPlace, newPlace].every(place => place === 'missing' || isUsable(place))) return false
  // 以前搬过家的，本机状态目录是通向新位置的链接，那边没带过来时是断的，用不了
  if (['link', 'broken-link'].includes(await placeOf(places.legacy.localStateDir))) return false
  if (await linksTo(oldRoot, newRoot) || await isInterrupted(places) || await hasUserContent(newRoot)) return false
  // 别的程序的目录不混进去
  return oldPlace === 'missing' || await hasPluginData(oldRoot) || (await readdir(oldRoot)).length === 0
}

/** ~/.dsh 和家目录不在同一个盘，而缺省的用户目录和家目录在同一个盘。用户自己指定了用户目录的不算。 */
async function isDshOnOwnDisk(dshDir: string): Promise<boolean> {
  if (isUserDirChosen()) return false
  const [dshDisk, homeDisk] = [await diskOf(dshDir), await diskOf(homedir())]
  if (dshDisk === undefined || dshDisk === homeDisk) return false
  // 用户目录还没建时，看它会建在哪个盘上
  let dir = userDir()
  while (await placeOf(dir) === 'missing') dir = dirname(dir)
  return await diskOf(dir) === homeDisk
}

/** 一个目录的盘号；没有目录可用时为 undefined。 */
async function diskOf(dir: string): Promise<number | undefined> {
  return isUsable(await placeOf(dir)) ? (await stat(dir)).dev : undefined
}

/**
 * 记忆根在新位置时用哪个本机状态目录。平时是新位置的那一个；记忆根搬了、本机状态目录还没搬成时，先用老的那一个，
 * 不新建，新位置已经有的也不用：那是别的进程建出来的，还没补做的操作都在老的那一个里。
 * 这时老位置要是又有了别的东西，分不清老的本机状态目录归哪一份记忆，抛错。
 */
export async function stateDirAtNewRoot(places: RelocationPlaces): Promise<string> {
  const { legacy, current } = places
  const marker = await interruptedMarker(places)
  if (marker === undefined || marker.stateMovedAt !== undefined || await placeOf(legacy.localStateDir) !== 'directory') return current.localStateDir
  if (await placeOf(legacy.memoryRoot) === 'missing' || await linksTo(legacy.memoryRoot, current.memoryRoot)) return legacy.localStateDir
  throw new Error(`记忆库搬到一半，老位置又有了别的东西，分不清本机状态目录归哪一份记忆：${legacy.memoryRoot}`)
}

/** 用新位置的记忆根；搬到一半的先接着做完。 */
async function openCurrent(places: RelocationPlaces, log: MemoryLogger): Promise<RootPair> {
  if (await isInterrupted(places)) {
    assertFormatSupported(places.current.memoryRoot)
    await resumeMove(places, log)
  }
  return pairAtNewRoot(places)
}

async function pairAtNewRoot(places: RelocationPlaces): Promise<RootPair> {
  const localStateDir = await stateDirAtNewRoot(places)
  // 之后各个存储对象都往里面建东西
  await ensureUserDir()
  return { memoryRoot: places.current.memoryRoot, localStateDir }
}

/** 配置里没有指定记忆根，而且插件用的数据目录就是默认位置。DSH_HOME 是相对路径（空白、~ 开头的也是）时，插件用的目录跟着当前目录走，不算。 */
function isDefaultCase(configured: string): boolean {
  if (configured !== '') return false
  const dshHome = process.env.DSH_HOME
  return dshHome === undefined || (isAbsolute(dshHome) && resolve(dshHome) === resolve(defaultDshDataDir()))
}
