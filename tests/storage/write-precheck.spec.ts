import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { makeTmpRoot, registerPluginCleanup } from '../helpers/plugin-host.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/fs-trace.ts')).traceFs(await importOriginal()))

// 写入段进入前的检查：每个顶层段拿到锁之后、进入钩子之前，先看记忆根还能不能由这一版写。被拒时钩子和正文都不跑。
// 真 node:sqlite、真临时目录；路径是跨宿主的约定，这里写死，不从实现取。

registerPluginCleanup()

let root: string
beforeEach(async () => {
  root = await makeTmpRoot()
  await mkdir(join(root, '.state'))
})
afterEach(() => { fsTrace.on = false })

const formatFile = () => join(root, '.state', 'format.json')
const writeFormat = (content: string) => writeFile(formatFile(), content, 'utf8')

const lockFile = () => join(root, '.state', 'lock', 'write-lock.sqlite')

/** 跨进程写锁此刻是不是真被持着：另一条连接开写事务，报忙就是持着。 */
function isLockHeld(): boolean {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(lockFile())
  try {
    db.exec('BEGIN IMMEDIATE')
    return false
  } catch (err) {
    if ((err as { errcode?: number }).errcode === 5) return true
    throw err
  } finally {
    db.close()
  }
}

/** 一把写入段的锁，ran 记下进入钩子和正文跑没跑。 */
function newSection() {
  const ran: string[] = []
  const lock = createRootLock({ root, log: { info() {}, warn() {}, error() {} } })
  lock.onEnter(async () => { ran.push('钩子') })
  const write = () => lock.run(async () => { ran.push('正文') })
  return { lock, ran, write }
}

/** 这次写入被拒：返回抛出的错。 */
const refusal = (write: Promise<unknown>) => write.then(() => { throw new Error('写入照常做了') }, (err: Error) => err)

/** 跑 fn，数这期间对某个路径的读（只问它在不在的不算）。 */
async function readsOf(path: string, fn: () => Promise<unknown>): Promise<number> {
  fsTrace.calls = []
  fsTrace.on = true
  try { await fn() } finally { fsTrace.on = false }
  return fsTrace.calls.filter(call => /^fs(\/promises)?\.read/.test(call) && call.endsWith(`(${path})`)).length
}

describe('写入段进入前：格式版本', () => {
  it('没有格式版本文件：照常写，也不建这个文件', async () => {
    const { ran, write } = newSection()
    await write()
    expect(ran).toEqual(['钩子', '正文'])
    expect(await readdir(join(root, '.state'))).toEqual(['lock'])
  })

  it('要求的写版本比这一版认识的新：钩子和正文都不跑，提示重启并升级；删掉文件后恢复', async () => {
    const { ran, write } = newSection()
    await writeFormat(JSON.stringify({ version: 1, read: 1, write: 2 }))
    const error = await refusal(write())
    expect(error.message).toBe('这个记忆库已经被更新版本的插件升级，这次没有保存。请重启 DeepSeek Harness 并升级本插件。')
    expect((error.cause as Error).message).toContain(formatFile())
    expect(ran).toEqual([])
    await rm(formatFile())
    await write()
    expect(ran).toEqual(['钩子', '正文'])
  })

  it.each([
    ['不是合法的 JSON', () => writeFormat('{ "version": 1, "read"')],
    ['自己的版本更高', () => writeFormat(JSON.stringify({ version: 2, read: 1, write: 1 }))],
    ['在、磁盘上读不出来', () => mkdir(formatFile())],
    ['是软链接、指向的东西不在', () => symlink(join(root, '不在'), formatFile(), 'junction')],
  ])('文件%s：不写，提示先升级并给出文件路径，原错误带在 cause 里', async (_case, prepare) => {
    await prepare()
    const { ran, write } = newSection()
    const error = await refusal(write())
    expect(error.message).toBe(`记忆库的格式版本文件读不出来，这次没有保存。请升级本插件；升级后仍然这样，请检查这个文件的读取权限：${formatFile()}`)
    expect(error.cause).toBeInstanceOf(Error)
    expect(ran).toEqual([])
  })

  it('只看写版本：要求的读版本更高、写版本认识，照常写', async () => {
    await writeFormat(JSON.stringify({ version: 1, read: 2, write: 1 }))
    const { ran, write } = newSection()
    await write()
    expect(ran).toEqual(['钩子', '正文'])
  })

  it('每个顶层段各看一次，段内再进不看；钩子里的写入也算段内', async () => {
    const { lock } = newSection()
    lock.onEnter(() => lock.run(async () => {}))
    const nested = () => lock.run(() => lock.run(async () => {}))
    expect(await readsOf(formatFile(), nested)).toBe(1)
    expect(await readsOf(formatFile(), async () => { await nested(); await nested() })).toBe(2)
  })

  it('被拒时锁照常放：别处接着就能拿到', async () => {
    const mine = newSection()
    await writeFormat(JSON.stringify({ version: 1, read: 1, write: 2 }))
    await refusal(mine.write())
    expect(isLockHeld()).toBe(false)
  })

  it('不排队的入口（旧 KV 导入用）不做这个检查', async () => {
    await writeFormat(JSON.stringify({ version: 1, read: 1, write: 2 }))
    await expect(newSection().lock.runUnqueued(async () => '照常')).resolves.toBe('照常')
  })
})
