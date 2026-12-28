import { mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, join, posix, win32 } from 'node:path'
import { z } from 'zod'
import { atomicWrite, createExclusive, errnoCode } from './state-files.ts'

/**
 * 几个宿主、几个版本的插件共用的小文件，读写都走这里（各文件的格式见 root-contract.ts、user-pointer.ts）。
 * 一个文件只有一个写入方，整份替换，不拿写锁、不读了再合并。schema 一律用 looseObject：
 * 新版本多写的字段旧版本认不得，也要原样带着，不能读了再写就丢掉。
 */

/**
 * 读一份的结果。missing 是文件不在；unreadable 是文件在、但用不了：版本更高、JSON 坏了、缺必填项、磁盘上读不出来。
 * 两种分开答，由使用方各按自己保守的一边处理，不能都当成没有。
 */
export type ContractRead<T> =
  | { kind: 'valid'; value: T }
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: Error }

/** 约定写绝对路径的字段。文件可能是在另一种系统上写的，POSIX 和 Windows 的写法都认。 */
export const absolutePath = z.string().refine(path => posix.isAbsolute(path) || win32.isAbsolute(path), '不是绝对路径')

export async function readContractFile<S extends z.ZodType>(path: string, schema: S): Promise<ContractRead<z.output<S>>> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (err) {
    return readFailure(err)
  }
  return parseContract(text, schema)
}

/** 一个目录里同一种格式的文件（一个 .json 一份），全部读一遍。读不出的单列路径，不能当成没有。目录不在就是一份都没有。 */
export async function readContractDir<S extends z.ZodType>(dir: string, schema: S): Promise<{ values: z.output<S>[]; unreadable: string[] }> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { values: [], unreadable: [] }
    throw err
  }
  const values: z.output<S>[] = []
  const unreadable: string[] = []
  for (const path of names.filter(name => name.endsWith('.json')).sort().map(name => join(dir, name))) {
    const read = await readContractFile(path, schema)
    if (read.kind === 'valid') values.push(read.value)
    else if (read.kind === 'unreadable') unreadable.push(path)
  }
  return { values, unreadable }
}

/** 文件内容按格式解析。 */
export function parseContract<S extends z.ZodType>(text: string, schema: S): ContractRead<z.output<S>> {
  try {
    return { kind: 'valid', value: schema.parse(JSON.parse(text)) }
  } catch (err) {
    return { kind: 'unreadable', error: err as Error }
  }
}

/** 读文件抛的错归成哪一种：只有确认文件不在才算没有。 */
export function readFailure(err: unknown): { kind: 'missing' } | { kind: 'unreadable'; error: Error } {
  return errnoCode(err) === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable', error: err as Error }
}

/** 整份写下，目录不在就建。写不进时抛错，不留临时文件。 */
export async function writeContractFile(path: string, value: object): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await atomicWrite(path, JSON.stringify(value))
}

/** 只创建、不覆盖：已经有一份就不动它，返回 false。其余同 writeContractFile。 */
export async function createContractFile(path: string, value: object): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true })
  return createExclusive(path, JSON.stringify(value))
}
