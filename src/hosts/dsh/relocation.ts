import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { localStateDir, pathDigest, resolveMemoryRoot } from '../../storage/paths.ts'
import { probePath } from '../../storage/path-probe.ts'
import { isUnfinishedMove, readRelocationMarker, relocationMarkerPath, type RootPair } from '../../storage/relocation-marker.ts'
import { hasUserContent } from '../../storage/root-content.ts'
import { assertFormatSupported } from '../../storage/root-contract.ts'
import type { MemoryLogger } from '../../storage/table.ts'
import { userDir } from '../../storage/user-pointer.ts'
import { defaultDshDataDir } from './data-dir.ts'

/**
 * 启动时用哪个记忆根和哪个本机状态目录。记忆库以前缺省在 DSH 的数据目录下，现在缺省在不属于任何宿主的用户目录下；
 * 两处都可能有东西，所以按盘上的情况定，在建任何存储对象之前。
 */

/** 缺省的两对位置，都是绝对路径。legacy 固定在 ~/.dsh 下，不看 DSH_HOME；current 在用户目录下。 */
export interface RelocationPlaces {
  legacy: RootPair
  current: RootPair
}

export function relocationPlaces(): RelocationPlaces {
  const dataDir = resolve(defaultDshDataDir())
  const legacyRoot = join(dataDir, 'memories')
  const dir = userDir()
  return {
    legacy: { memoryRoot: legacyRoot, localStateDir: join(dataDir, 'plastic-memory', pathDigest(legacyRoot)) },
    current: { memoryRoot: join(dir, 'memories'), localStateDir: join(dir, 'state') },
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
 * 按盘上的情况定，只读不写。看不了（没有权限等）、标记读不出、搬到一半又定不下来时抛错，由宿主停用插件：
 * 猜错了，用户看到的是一个空的记忆库，或者两份记忆共用一份本机状态。
 */
export async function locateRoots(configured: string, log: MemoryLogger): Promise<RootPair> {
  const places = relocationPlaces()
  if (!isDefaultCase(configured)) return openCurrent(places)
  const [oldRoot, newRoot] = [places.legacy.memoryRoot, places.current.memoryRoot]
  const [oldPlace, newPlace] = [await placeOf(oldRoot), await placeOf(newRoot)]

  if (newPlace === 'directory' || newPlace === 'link') {
    // 老位置是真实目录、标记又不是没写完成，才可能是另一份记忆，要比两边有没有用户的东西
    if (oldPlace !== 'directory' || await isInterrupted(places)) return openCurrent(places)
    const isOldUsed = await hasUserContent(oldRoot)
    if (!(await hasUserContent(newRoot))) {
      if (!isOldUsed) return openCurrent(places)
      // 新位置先建出来、用户之后才把备份放回老位置：有东西的那一份才是用户的
      log.info(`[plastic-memory] 新位置还没有记过东西，这次用老位置的记忆库 ${oldRoot}；新位置 ${newRoot} 没有动`)
      return places.legacy
    }
    if (isOldUsed) log.warn(`[plastic-memory] 两个位置各有一份记忆，用的是 ${newRoot}；${oldRoot} 这一份没有用上，原样留着`)
    return openCurrent(places)
  }
  if (oldPlace === 'directory') return relocateLegacy(places)
  // 用户自己接到别处的链接
  if (oldPlace === 'link') return places.legacy
  return openCurrent(places)
}

/**
 * 记忆根在新位置时用哪个本机状态目录。平时是新位置的那一个；记忆根搬了、本机状态目录还没搬成时，先用老的那一个，
 * 不新建：新建出来的，下次会被当成搬好的，老的那一个里还没补做的操作就丢了。
 * 这时老位置要是又有了别的东西，分不清老的本机状态目录归哪一份记忆，抛错。
 */
export async function stateDirAtNewRoot(places: RelocationPlaces): Promise<string> {
  const { legacy, current } = places
  if (!(await isInterrupted(places))) return current.localStateDir
  if (await placeOf(current.localStateDir) !== 'missing' || await placeOf(legacy.localStateDir) !== 'directory') return current.localStateDir
  const oldPlace = await placeOf(legacy.memoryRoot)
  if (oldPlace === 'missing' || (oldPlace === 'link' && await realpath(legacy.memoryRoot) === await realpath(current.memoryRoot))) return legacy.localStateDir
  throw new Error(`记忆库搬到一半，老位置又有了别的东西，分不清本机状态目录归哪一份记忆：${legacy.memoryRoot}`)
}

/** 用新位置的记忆根；搬到一半的先接着做完。 */
async function openCurrent(places: RelocationPlaces): Promise<RootPair> {
  if (await isInterrupted(places)) resumeRelocation(places)
  return { memoryRoot: places.current.memoryRoot, localStateDir: await stateDirAtNewRoot(places) }
}

/** 老位置有记忆库、新位置还没有。这一版不搬，用老位置那一对。 */
function relocateLegacy({ legacy }: RelocationPlaces): RootPair {
  assertFormatSupported(legacy.memoryRoot)
  return legacy
}

/** 搬到一半。这一版不会接着做，不装配：现在用起来，就要在一对还没定的目录里选。 */
function resumeRelocation({ current }: RelocationPlaces): never {
  assertFormatSupported(current.memoryRoot)
  throw new Error(`记忆库搬到新位置只做了一半，请升级本插件：${current.memoryRoot}`)
}

/** 新位置的记忆根是不是搬到一半：标记没写完成，而且就是本机这两对。标记读不出时抛错，不猜搬到了哪一步。 */
async function isInterrupted({ legacy, current }: RelocationPlaces): Promise<boolean> {
  const marker = await readRelocationMarker(current.memoryRoot)
  if (marker.kind === 'unreadable') {
    throw new Error(`记忆库的搬家标记读不出来，请升级本插件；升级后仍然这样，请检查这个文件：${relocationMarkerPath(current.memoryRoot)}`, { cause: marker.error })
  }
  return marker.kind === 'valid' && isUnfinishedMove(marker.value, legacy, current)
}

/** 配置里没有指定记忆根，而且插件用的数据目录就是默认位置。DSH_HOME 是相对路径（空白、~ 开头的也是）时，插件用的目录跟着当前目录走，不算。 */
function isDefaultCase(configured: string): boolean {
  if (configured !== '') return false
  const dshHome = process.env.DSH_HOME
  return dshHome === undefined || (isAbsolute(dshHome) && resolve(dshHome) === resolve(defaultDshDataDir()))
}

type Place = 'missing' | 'directory' | 'link' | 'broken-link' | 'other'

/** 一个目录的位置上是什么。link 是跟得到目录的链接，other 是文件之类。看不了（「不存在」以外的错）时抛错。 */
async function placeOf(path: string): Promise<Place> {
  const probe = await probePath(path)
  if (probe.kind !== 'present') return probe.kind
  if (!probe.stats.isDirectory()) return 'other'
  return (await lstat(path)).isSymbolicLink() ? 'link' : 'directory'
}
