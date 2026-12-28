import { realpath } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { isSamePath } from './path-probe.ts'
import { stateDirIn } from './paths.ts'
import type { RootPair } from './relocation-marker.ts'
import { relocationPlaces } from './relocation-places.ts'

/**
 * 一个本机状态目录是不是这个记忆根的。配错了，两份记忆会共用一份操作日志，把对方待补做的操作销掉；
 * 记忆根整个复制到别处时，里面的登记清单还写着原来那份的状态目录。
 * - match：是；mismatch：是别的记忆根的，或者记忆根的写法和 DSH 用的不同；unknown：不是 DSH 起的目录名，看不出来。
 * 本机状态目录按实际位置认：换了大小写、经过链接，结论不变。记忆根只看写法，两个默认位置除外。
 */
export async function pairingOf({ memoryRoot, localStateDir }: RootPair): Promise<'match' | 'mismatch' | 'unknown'> {
  // DSH 按记忆根的路径写法给状态目录起名。整对搬家之后，两个默认位置指的是同一份，哪种写法的都算
  const spellings = [memoryRoot]
  let isOwnedByDefault = false
  for (const place of Object.values(relocationPlaces())) {
    const isPlace = await isSamePath(place.memoryRoot, memoryRoot)
    if (isPlace) spellings.push(place.memoryRoot)
    if (!(await isSamePath(place.localStateDir, localStateDir))) continue
    if (isPlace) return 'match'
    isOwnedByDefault = true
  }
  if (isOwnedByDefault) return 'mismatch'
  const written = resolve(localStateDir)
  const verdict = pairingByName(spellings, await realpath(written).catch(() => written))
  // DSH 起名的目录可以整个挪到别处、原地留链接，实际位置的名字看不出来时再看写法
  return verdict === 'unknown' ? pairingByName(spellings, written) : verdict
}

/** 只看目录名：是不是按 spellings 里某一种记忆根的写法起的。 */
function pairingByName(spellings: string[], localStateDir: string): 'match' | 'mismatch' | 'unknown' {
  const parent = dirname(localStateDir)
  if (spellings.some(root => stateDirIn(dirname(parent), root) === localStateDir)) return 'match'
  return basename(parent) === 'plastic-memory' && /^[0-9a-f]{16}$/.test(basename(localStateDir)) ? 'mismatch' : 'unknown'
}
