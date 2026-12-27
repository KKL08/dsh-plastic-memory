import { promises as realFs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { InMemoryKvTable } from './in-memory-kv.ts'

/**
 * 让指定的文件或目录「读不出」的夹具。每种造法都针对一个路径（或内存表的一个键），返回一处故障，restore() 之后恢复可读。
 *
 *  - corruptFile：把文件写成解析不了的内容。
 *  - breakDirectory：把目录换成断掉的链接。
 *  - failRead：文件原样在，readFile 读它时报 EIO。
 *  - markUnreadable：内存表的一个键在、却读不出。
 *  - breakMidway：到了某一刻才造上面任一种故障，给「开头读得出、操作中途才读不出」的情形用。
 *
 * failRead 和 breakMidway 靠替换 node:fs/promises，测试文件里要自己挂上，不挂就不触发：
 *   vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
 * 并在 afterEach 或 afterAll 里调 clearReadFaults()。已有自己的 node:fs/promises 替身时，把替身返回的对象再交给 withReadFaults。
 * 只管本进程经 node:fs/promises 的 readFile：同步读取、open 之后读句柄、子进程里的读取都不受影响。
 *
 * breakMidway 的 make 直接抛错，可以造「进程在某次写入之后退出」：那次写入已经落盘，写的一方拿到的是错误，后面的步骤不跑。
 *   breakMidway({ written: path => path === filePath }, () => { throw new Error('进程退出') })
 *
 * 造了不等于触发了（路径没对上、内容还在缓存里就不会去读文件），用例要断言 failed、isBroken() 或读取接口确实答了读不出。
 */
export interface ReadFault {
  /** 恢复可读。被测代码已经改写、删掉或换掉了出故障的东西时抛错：盖回原样会把这次误删、误盖遮住。 */
  restore(): Promise<void>
}

export interface FailingRead extends ReadFault {
  /** 到现在让多少次读取失败了。 */
  readonly failed: number
}

export interface MidwayFault extends ReadFault {
  /** 等的那一刻到了、故障已经造出来了。 */
  isBroken(): boolean
}

/** 什么时候坏：第 nth 次读 read 这个文件之前（从造故障时数起，第一次是 1）；或第一次写成 written 认得的路径之后，写的一方拿到结果之前。 */
export type Moment = { read: string; nth: number } | { written: (path: string) => boolean }

const failing = new Set<{ path: string; left: number; failed: number }>()
const waiting = new Set<{ when: Moment; reads: number; spring: () => Promise<void> }>()
const asides = new Set<string>()

/** 把文件写成解析不了的内容。damage 由原文算出坏内容（比如留着 id 行、只弄坏别的字段），缺省整份换掉。 */
export async function corruptFile(path: string, damage: (original: string) => string = () => '{ 解析不了'): Promise<ReadFault> {
  const original = await realFs.readFile(path)
  const damaged = damage(original.toString('utf8'))
  await realFs.writeFile(path, damaged)
  return {
    restore: async () => {
      if (await realFs.readFile(path, 'utf8') !== damaged) throw new Error(`坏文件已被改写，不盖回原文：${path}`)
      await realFs.writeFile(path, original)
    },
  }
}

/** 把目录换成断掉的链接，原目录挪到记忆根之外。Windows 不许挪动里面有文件正开着的目录。 */
export async function breakDirectory(dir: string): Promise<ReadFault> {
  const aside = await realFs.mkdtemp(join(tmpdir(), 'pm-read-fault-'))
  asides.add(aside)
  await realFs.rename(dir, join(aside, 'original'))
  await realFs.symlink(join(aside, 'missing'), dir, 'junction')
  // 比系统读回来的写法：Windows 上读回的目标和传进去的不一定逐字相同
  const target = await realFs.readlink(dir)
  return {
    restore: async () => {
      if (await realFs.readlink(dir).catch(() => undefined) !== target) throw new Error(`断链已被换掉，不挪回原目录：${dir}`)
      await realFs.unlink(dir)
      await realFs.rename(join(aside, 'original'), dir)
    },
  }
}

/** 接下来 times 次 readFile 这个文件报 EIO（缺省一次，Infinity 是一直失败到 restore）。文件本身不动，目录项和 stat 照常。 */
export function failRead(path: string, times = 1): FailingRead {
  const fault = { path: resolve(path), left: times, failed: 0 }
  failing.add(fault)
  return {
    get failed() { return fault.failed },
    restore: async () => { failing.delete(fault) },
  }
}

/** 标记内存表的一个键读不出。标记一直在，盖写之后也还读不出，直到 restore。 */
export function markUnreadable(table: Pick<InMemoryKvTable<unknown>, 'unreadable'>, key: string): ReadFault {
  table.unreadable.add(key)
  return { restore: async () => { table.unreadable.delete(key) } }
}

/** 等到 when 那一刻才调 make 造故障，只造一次。restore：还没造的不再造，造了的恢复。 */
export function breakMidway(when: Moment, make: () => ReadFault | Promise<ReadFault>): MidwayFault {
  let made: ReadFault | undefined
  const trap = { when, reads: 0, spring: async () => { waiting.delete(trap); made = await make() } }
  waiting.add(trap)
  return {
    isBroken: () => made !== undefined,
    restore: async () => {
      waiting.delete(trap)
      await made?.restore()
    },
  }
}

/** 撤掉还没用完的读取失败和还没到时候的故障，清掉挪走的目录。不恢复磁盘上造的坏文件、断链：它们随临时目录一起删。 */
export async function clearReadFaults(): Promise<void> {
  failing.clear()
  waiting.clear()
  for (const aside of asides) await realFs.rm(aside, { recursive: true, force: true })
  asides.clear()
}

/** 替换 node:fs/promises 用：没有故障时原样透传。 */
export function withReadFaults<T extends object>(actual: T): T {
  const fs = actual as unknown as typeof realFs
  const readFile = async (...args: Parameters<typeof fs.readFile>) => {
    const path = typeof args[0] === 'string' ? resolve(args[0]) : undefined
    for (const trap of [...waiting]) {
      if ('read' in trap.when && resolve(trap.when.read) === path && ++trap.reads === trap.when.nth) await trap.spring()
    }
    const fault = [...failing].find(f => f.path === path && f.left > 0)
    if (fault === undefined) return fs.readFile(...args)
    fault.left--
    fault.failed++
    throw Object.assign(new Error(`EIO: i/o error, read '${path}'`), { code: 'EIO' })
  }
  /** 写成之后看有没有在等这个路径的；pathAt 是目标路径在第几个参数。 */
  const written = (name: 'writeFile' | 'rename' | 'link' | 'copyFile', pathAt: 0 | 1) => async (...args: unknown[]) => {
    const result = await (fs[name] as (...a: unknown[]) => Promise<unknown>)(...args)
    const path = args[pathAt]
    for (const trap of [...waiting]) {
      if ('written' in trap.when && typeof path === 'string' && trap.when.written(resolve(path))) await trap.spring()
    }
    return result
  }
  return {
    ...actual, readFile,
    writeFile: written('writeFile', 0), rename: written('rename', 1), link: written('link', 1), copyFile: written('copyFile', 1),
  }
}
