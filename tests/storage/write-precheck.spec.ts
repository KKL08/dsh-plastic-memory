import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RootLockTimeoutError, RootLockUnavailableError } from '../../src/errors.ts'
import { createRootLock, type RootLockOptions } from '../../src/storage/root-lock.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { fireUntilSettled, manualTimers } from '../helpers/manual-timers.ts'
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
const GARBAGE = 'this is not a sqlite database\n'.repeat(200)
/** 锁库坏掉：打得开，报「不是数据库」。 */
async function breakLock() {
  await mkdir(join(root, '.state', 'lock'), { recursive: true })
  await writeFile(lockFile(), GARBAGE, 'utf8')
}
const repairLock = () => rm(lockFile())
/** 登记一个宿主。 */
async function registerHost(name: string, content = JSON.stringify({ version: 1, host: name })) {
  await mkdir(join(root, '.state', 'hosts'), { recursive: true })
  await writeFile(join(root, '.state', 'hosts', `${name}.json`), content, 'utf8')
}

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

function gate() {
  let open!: () => void
  const opened = new Promise<void>(resolve => { open = resolve })
  return { open, opened }
}

/** 一把写入段的锁，ran 记下进入钩子和正文跑没跑，warnings 是它记的警告。 */
function newSection(extra: Partial<RootLockOptions> = {}) {
  const ran: string[] = []
  const warnings: string[] = []
  const lock = createRootLock({ root, log: { info() {}, warn: (message: string) => { warnings.push(message) }, error() {} }, ...extra })
  lock.onEnter(async () => { ran.push('钩子') })
  const write = () => lock.run(async () => { ran.push('正文') })
  return { lock, ran, warnings, write }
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

describe('写入段进入前：别的程序也在写、这次没拿到写锁', () => {
  it.each([
    ['一个宿主都没登记', async () => {}],
    ['只登记了 dsh', () => registerHost('dsh')],
  ])('%s，锁坏了：照旧无锁写，不反复去开锁，只告警一次', async (_case, register) => {
    await register()
    await breakLock()
    const { lock, ran, warnings, write } = newSection()
    await write()
    await repairLock()
    await write()
    expect(ran).toEqual(['钩子', '正文', '钩子', '正文'])
    expect(lock.isExclusive()).toBe(false)
    expect(warnings).toHaveLength(1)
    expect(await readdir(join(root, '.state', 'lock'))).toEqual([])
  })

  it('另有别的宿主，锁坏了：钩子和正文都不跑，抛带类型的错，说明原因', async () => {
    await registerHost('dsh')
    await registerHost('another-host')
    await breakLock()
    const { ran, write } = newSection()
    const error = await refusal(write())
    expect(error).toBeInstanceOf(RootLockUnavailableError)
    expect(error).toMatchObject({ name: 'RootLockUnavailableError', code: 'root-lock-unavailable' })
    expect(error.message).toBe('记忆库正被别的程序使用，这次没有保存，请稍后再试。')
    // 锁库路径和 SQLite 的原始错误带在 cause 里
    expect((error.cause as Error).message).toContain(lockFile())
    expect((error.cause as Error).cause).toMatchObject({ message: 'file is not a database' })
    expect(ran).toEqual([])
  })

  it('一个宿主的文件解析不了：照样算有别的程序在写', async () => {
    await registerHost('x', '{ "version"')
    await breakLock()
    const { ran, write } = newSection()
    expect(await refusal(write())).toBeInstanceOf(RootLockUnavailableError)
    expect(ran).toEqual([])
  })

  it('被拒之后锁好了：下一次写入真拿到锁并写成；没好就还是被拒', async () => {
    await registerHost('another-host')
    await breakLock()
    const { lock, ran, write } = newSection()
    expect(await refusal(write())).toBeInstanceOf(RootLockUnavailableError)
    expect(await refusal(write())).toBeInstanceOf(RootLockUnavailableError)
    await repairLock()
    let held: boolean | undefined
    await lock.run(async () => { held = isLockHeld() })
    expect(held).toBe(true)
    expect(ran).toEqual(['钩子'])
  })

  it('锁一直坏、连着被拒三次：只告警一次，照实说这次没有写；换一种原因再记一条', async () => {
    await registerHost('another-host')
    await breakLock()
    const { warnings, write } = newSection()
    for (let i = 0; i < 3; i++) await refusal(write())
    expect(warnings).toEqual([expect.stringContaining('这次没有写')])
    expect(warnings[0]).toContain(`${lockFile()}（file is not a database）`)

    await repairLock()
    await mkdir(lockFile())
    for (let i = 0; i < 2; i++) await refusal(write())
    expect(warnings).toHaveLength(2)
    expect(warnings[1]).toContain('unable to open database file')
  })

  it('被拒之后锁好了、写成过，又因同样的原因坏掉：重新告警', async () => {
    await registerHost('another-host')
    await breakLock()
    const { warnings, write } = newSection()
    await refusal(write())
    await repairLock()
    await write()
    await breakLock()
    await refusal(write())
    expect(warnings).toHaveLength(2)
    expect(warnings[1]).toBe(warnings[0])
  })

  it('先退回了无锁、后来登记了别的宿主：退回和被拒各告警一次', async () => {
    await breakLock()
    const { warnings, write } = newSection()
    await write()
    await registerHost('another-host')
    for (let i = 0; i < 3; i++) await refusal(write())
    expect(warnings).toEqual([expect.stringContaining('退回进程内保护'), expect.stringContaining('这次没有写')])
  })

  it('先是只有 dsh 时退回了无锁，后来登记了别的宿主：下一次写入被拒，再下一次重新拿锁', async () => {
    await breakLock()
    const { ran, write } = newSection()
    await write()
    await registerHost('another-host')
    await repairLock()
    expect(await refusal(write())).toBeInstanceOf(RootLockUnavailableError)
    await write()
    expect(ran).toEqual(['钩子', '正文', '钩子', '正文'])
  })

  it('另有别的宿主，锁正常：照常写', async () => {
    await registerHost('another-host')
    const { ran, warnings, write } = newSection()
    await write()
    expect(ran).toEqual(['钩子', '正文'])
    expect(warnings).toEqual([])
  })

  it.each([
    ['被拒一次之后，旧 KV 导入才开始', async (refuse: () => Promise<void>, startImport: () => Promise<void>) => { await refuse(); await startImport() }],
    ['旧 KV 导入开始之后被拒一次', async (refuse: () => Promise<void>, startImport: () => Promise<void>) => { await startImport(); await refuse() }],
  ])('%s、正拿着没上锁的获取：锁好了再写仍被拒，导入做完才重新拿锁', async (_case, prepare) => {
    await registerHost('another-host')
    await breakLock()
    const { lock, ran, write } = newSection()
    const refuse = async () => { expect(await refusal(write())).toBeInstanceOf(RootLockUnavailableError) }
    const importing = gate()
    let imported: Promise<void> | undefined
    await prepare(refuse, async () => {
      const entered = gate()
      imported = lock.runUnqueued(async () => { entered.open(); await importing.opened })
      await entered.opened
    })
    await repairLock()
    await refuse()
    expect(lock.isExclusive()).toBe(false)
    await refuse()
    expect(ran).toEqual([])
    importing.open()
    await imported
    let held: boolean | undefined
    await lock.run(async () => { held = isLockHeld() })
    expect(held).toBe(true)
  })

  it('锁坏了的每个顶层段只读一次宿主目录，段内再进不读', async () => {
    await registerHost('dsh')
    await breakLock()
    const { lock } = newSection()
    lock.onEnter(() => lock.run(async () => {}))
    const hosts = join(root, '.state', 'hosts')
    const nested = () => lock.run(() => lock.run(async () => {}))
    expect(await readsOf(hosts, nested)).toBe(1)
    expect(await readsOf(hosts, async () => { await nested(); await nested() })).toBe(2)
  })

  it('锁一直忙到上限：抛的仍是等锁超时的错，文案不变', async () => {
    await registerHost('another-host')
    const other = newSection()
    const release = gate()
    const entered = gate()
    const holding = other.lock.run(async () => { entered.open(); await release.opened })
    await entered.opened
    const timers = manualTimers()
    const { ran, write } = newSection({ timers })
    const waiting = refusal(write())
    await fireUntilSettled(waiting, timers)
    const error = await waiting
    expect(error).toBeInstanceOf(RootLockTimeoutError)
    expect(error.message).toBe('等待记忆根写锁 10 秒仍未拿到（别的进程正在写），本次写入未执行；稍后重试')
    expect(ran).toEqual([])
    release.open()
    await holding
  })
})
