import { join } from 'node:path'
import { z } from 'zod'
import { absolutePath, readContractFile, writeContractFile, type ContractRead } from './contract-file.ts'
import { STATE_DIR } from './paths.ts'
import { probePath } from './path-probe.ts'

/**
 * 搬家标记（`<记忆根>/.state/relocation.json`）：这份记忆从哪一对目录搬到哪一对。它在记忆根里面，记忆根改名时跟着走，
 * 所以标记在哪，就说明改名做没做；有没有 stateMovedAt，说明本机状态目录搬没搬；有没有 completedAt，说明后面的步骤做没做完。搬完一直留着，是「从哪搬来」的记录。
 */

const RELOCATION_FILE = 'relocation.json'

/** 记忆根和它的本机状态目录，按一对处理：拆开配，两份记忆会共用一个操作日志。 */
const rootPairSchema = z.looseObject({ memoryRoot: absolutePath, localStateDir: absolutePath })
export type RootPair = Pick<z.infer<typeof rootPairSchema>, 'memoryRoot' | 'localStateDir'>

/** 三个时间都是毫秒时刻。没有 stateMovedAt 时本机状态以老位置那一份为准，没有 completedAt 就是没写完成。 */
const relocationMarkerSchema = z.looseObject({
  version: z.literal(1),
  from: rootPairSchema,
  to: rootPairSchema,
  startedAt: z.number(),
  stateMovedAt: z.number().optional(),
  completedAt: z.number().optional(),
})
export type RelocationMarker = z.infer<typeof relocationMarkerSchema>

/** 标记文件的位置：报错文案里要给出它。 */
export const relocationMarkerPath = (memoryRoot: string) => join(memoryRoot, STATE_DIR, RELOCATION_FILE)

export async function readRelocationMarker(memoryRoot: string): Promise<ContractRead<RelocationMarker>> {
  const path = relocationMarkerPath(memoryRoot)
  const read = await readContractFile(path, relocationMarkerSchema)
  // 软链接指向的东西不在时也报 ENOENT：链接还在，不能当成没有标记
  if (read.kind === 'missing' && (await probePath(path)).kind !== 'missing') return { kind: 'unreadable', error: new Error(`搬家标记是断掉的链接：${path}`) }
  return read
}

export async function writeRelocationMarker(memoryRoot: string, value: RelocationMarker): Promise<void> {
  await writeContractFile(relocationMarkerPath(memoryRoot), value)
}

/** 从 from 搬到 to、搬到一半。四个路径有一个对不上就不算：备份会把别的机器的标记一起带来。 */
export function isUnfinishedMove(marker: RelocationMarker, from: RootPair, to: RootPair): boolean {
  return marker.completedAt === undefined && isSamePair(marker.from, from) && isSamePair(marker.to, to)
}

/** 从 from 整对搬到了 to，而且搬完了。只搬了记忆根、本机状态目录留在原处的不算：那种也有 completedAt，但没有 stateMovedAt。 */
export function isCompletedMove(marker: RelocationMarker, from: RootPair, to: RootPair): boolean {
  return marker.completedAt !== undefined && marker.stateMovedAt !== undefined && isSamePair(marker.from, from) && isSamePair(marker.to, to)
}

/** 两对路径写得一样；路径都是解析过的绝对路径，不看盘。 */
export function isSamePair(a: RootPair, b: RootPair): boolean {
  return a.memoryRoot === b.memoryRoot && a.localStateDir === b.localStateDir
}
