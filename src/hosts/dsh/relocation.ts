import { dirname, isAbsolute, join, resolve } from 'node:path'
import { legacyMemoryRoot, localStateDir, pathDigest, resolveMemoryRoot, userDir, userMemoryRoot } from '../../storage/paths.ts'
import type { RootPair } from '../../storage/relocation-marker.ts'
import { hasUserContent } from '../../storage/root-content.ts'
import { assertFormatSupported } from '../../storage/root-contract.ts'
import type { MemoryLogger } from '../../storage/table.ts'
import { defaultDshDataDir } from './data-dir.ts'
import { interruptedMarker, isInterrupted, isUsable, linksTo, moveLegacyRoot, placeOf, resumeMove, type RelocationPlaces } from './root-move.ts'

/**
 * 启动时用哪个记忆根和哪个本机状态目录。记忆库以前缺省在 DSH 的数据目录下，现在缺省在不属于任何宿主的用户目录下；
 * 两处都可能有东西，所以按盘上的情况定，在建任何存储对象之前；老用户的就在这时搬过去（见 root-move.ts）。
 */

export function relocationPlaces(): RelocationPlaces {
  const legacyRoot = legacyMemoryRoot()
  return {
    legacy: { memoryRoot: legacyRoot, localStateDir: join(dirname(legacyRoot), 'plastic-memory', pathDigest(legacyRoot)) },
    current: { memoryRoot: userMemoryRoot(), localStateDir: join(userDir(), 'state') },
  }
}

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
  return { memoryRoot: places.current.memoryRoot, localStateDir: await stateDirAtNewRoot(places) }
}

/** 配置里没有指定记忆根，而且插件用的数据目录就是默认位置。DSH_HOME 是相对路径（空白、~ 开头的也是）时，插件用的目录跟着当前目录走，不算。 */
function isDefaultCase(configured: string): boolean {
  if (configured !== '') return false
  const dshHome = process.env.DSH_HOME
  return dshHome === undefined || (isAbsolute(dshHome) && resolve(dshHome) === resolve(defaultDshDataDir()))
}
