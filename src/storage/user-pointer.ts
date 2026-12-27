import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { absolutePath, createContractFile, readContractFile, writeContractFile, type ContractRead } from './contract-file.ts'
import { resolveEnvDir } from './paths.ts'

/**
 * 用户目录和里面的路径指针：这台机器上的几个宿主靠它找到同一个记忆根。位置和格式发出去之后就难改。
 */

/** 指定用户目录的环境变量，指的是里层 `plastic-memory/` 这个目录本身。 */
const USER_DIR_ENV = 'PLASTIC_MEMORY_HOME'
/** 缺省位置。外层 `.lightcone/` 可能有别的程序的东西：只建它和自己这一层，里面别的一概不读不写不删。 */
const DEFAULT_USER_DIR = ['.lightcone', 'plastic-memory'] as const

const POINTER_FILE = 'pointer.json'
const CANDIDATES_DIR = 'candidates'

/** 用户目录的绝对路径，每次现取。环境变量是空白时当没设，开头的 ~ 展开成家目录。 */
export function userDir(): string {
  return resolveEnvDir(process.env[USER_DIR_ENV], join(homedir(), ...DEFAULT_USER_DIR))
}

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

const pointerPath = () => join(userDir(), POINTER_FILE)

export async function readPointer(): Promise<ContractRead<MemoryPointer>> {
  return readContractFile(pointerPath(), pointerSchema)
}

/** 整份替换。只给用户确认过要换的场合用；自动补写用 createPointer。 */
export async function writePointer(value: MemoryPointer): Promise<void> {
  await writeContractFile(pointerPath(), value)
}

/** 只创建、不覆盖：已经有一份（哪怕坏了）就一个字节不动，返回 false。 */
export async function createPointer(value: MemoryPointer): Promise<boolean> {
  return createContractFile(pointerPath(), value)
}

/**
 * 路径指针的候选（`<用户目录>/candidates/<宿主名>.json`，内容同指针）：指针已经指着别处、或者读不到时，宿主把自己的位置放在这里等用户选。
 */
const pointerCandidatePath = (host: string) => join(userDir(), CANDIDATES_DIR, `${host}.json`)

export async function readPointerCandidate(host: string): Promise<ContractRead<MemoryPointer>> {
  return readContractFile(pointerCandidatePath(host), pointerSchema)
}

export async function writePointerCandidate(host: string, value: MemoryPointer): Promise<void> {
  await writeContractFile(pointerCandidatePath(host), value)
}

/** 删掉这个宿主的候选；本来就没有也算删成。 */
export async function deletePointerCandidate(host: string): Promise<void> {
  await rm(pointerCandidatePath(host), { force: true })
}
