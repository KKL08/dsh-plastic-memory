import { dirname, join } from 'node:path'
import { legacyMemoryRoot, stateDirIn, userDir, userMemoryRoot } from './paths.ts'
import type { RootPair } from './relocation-marker.ts'

/** 缺省的两对位置，都是绝对路径。legacy 固定在 ~/.dsh 下，不看 DSH_HOME；current 在用户目录下。 */
export interface RelocationPlaces {
  legacy: RootPair
  current: RootPair
}

export function relocationPlaces(): RelocationPlaces {
  const legacyRoot = legacyMemoryRoot()
  return {
    legacy: { memoryRoot: legacyRoot, localStateDir: stateDirIn(dirname(legacyRoot), legacyRoot) },
    current: { memoryRoot: userMemoryRoot(), localStateDir: join(userDir(), 'state') },
  }
}
