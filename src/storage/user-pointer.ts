import { mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { absolutePath, createContractFile, readContractDir, readContractFile, writeContractFile, type ContractRead } from './contract-file.ts'
import { defaultUserDir, userDir } from './paths.ts'

/**
 * 用户目录和里面的路径指针：这台机器上的几个宿主靠它找到同一个记忆根。位置和格式发出去之后就难改。
 */

export { userDir }

/**
 * 用户目录不在就建，只有本人能打开：里面有对话原文。要在用户目录里建东西之前先调，不然它会按系统默认的权限建出来。
 * 已经在的不改权限。缺省位置的外层 `.lightcone/` 也由我们建，同样处理；环境变量指到别处时，缺的上级不是我们的，按系统默认。
 * 建不了不在这里报错：接着写的那一步自己会报，或者退回老位置。
 */
export async function ensureUserDir(): Promise<void> {
  const dir = userDir()
  try {
    if (dir !== defaultUserDir()) await mkdir(dirname(dir), { recursive: true })
    await mkdir(dir, { recursive: true, mode: 0o700 })
  } catch { /* 见上 */ }
}

const POINTER_FILE = 'pointer.json'
const CANDIDATES_DIR = 'candidates'

/**
 * 路径指针（`<用户目录>/pointer.json`）：用哪个记忆根、哪个本机状态目录，都是绝对路径。两样都要记：
 * 只对上记忆根、本机状态目录不同，操作日志会分成两份。writtenBy 是写它的宿主。
 */
const pointerSchema = z.looseObject({
  version: z.literal(1),
  memoryRoot: absolutePath,
  localStateDir: absolutePath,
  writtenBy: z.string().optional(),
})
export type MemoryPointer = z.infer<typeof pointerSchema>

/** 指针文件的位置：报错文案里要给出它。 */
export const pointerPath = () => join(userDir(), POINTER_FILE)

export async function readPointer(): Promise<ContractRead<MemoryPointer>> {
  return readContractFile(pointerPath(), pointerSchema)
}

/** 整份替换。只给用户确认过要换的场合用，另加一种：自动搬家时，指针正好指着搬走的那一对。自动补写用 createPointer。 */
export async function writePointer(value: MemoryPointer): Promise<void> {
  await ensureUserDir()
  await writeContractFile(pointerPath(), value)
}

/** 只创建、不覆盖：已经有一份（哪怕坏了）就一个字节不动，返回 false。 */
export async function createPointer(value: MemoryPointer): Promise<boolean> {
  await ensureUserDir()
  return createContractFile(pointerPath(), value)
}

/**
 * 路径指针的候选（`<用户目录>/candidates/<宿主名>.json`，内容同指针）：指针已经指着别处、或者读不到时，宿主把自己的位置放在这里等用户选。
 */
const pointerCandidatePath = (host: string) => join(userDir(), CANDIDATES_DIR, `${host}.json`)

export async function readPointerCandidate(host: string): Promise<ContractRead<MemoryPointer>> {
  return readContractFile(pointerCandidatePath(host), pointerSchema)
}

/** 各宿主放的候选，读不出的单列路径。 */
export async function listPointerCandidates(): Promise<{ candidates: MemoryPointer[]; unreadable: string[] }> {
  const { values, unreadable } = await readContractDir(join(userDir(), CANDIDATES_DIR), pointerSchema)
  return { candidates: values, unreadable }
}

export async function writePointerCandidate(host: string, value: MemoryPointer): Promise<void> {
  await ensureUserDir()
  await writeContractFile(pointerCandidatePath(host), value)
}

/** 删掉这个宿主的候选；本来就没有也算删成。 */
export async function deletePointerCandidate(host: string): Promise<void> {
  await rm(pointerCandidatePath(host), { force: true })
}
