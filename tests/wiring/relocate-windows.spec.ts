import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { lstat, readdir, readFile, readlink, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { locateRoots } from '../../src/hosts/dsh/relocation.ts'
import { createCrossProcessLock } from '../../src/storage/root-lock.ts'
import { stubPlatform } from '../helpers/platform.ts'
import { registerPluginCleanup, sidecarAt } from '../helpers/plugin-host.ts'
import { exists, expectMovedIn, markerAt, relocationHome, rememberAt, treeOf, withPlugin, type RelocationHome } from '../helpers/relocation-world.ts'
import { writeFaults } from '../helpers/write-faults.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))

// 把记忆库从 ~/.dsh 下（O 和 S）搬到用户目录下（N 和 T），Windows 上和别的系统不同的几处：里面有文件开着的目录改不了名，
// 老位置留的是目录联接。前一半在哪个系统上都跑：平台名换成 win32，改名照 Windows 的规矩拒绝；后一半只在 Windows 上跑，用真实的文件系统。
// 和系统无关的（什么时候搬、断在半路怎么接）在 relocate.spec.ts，那边的用例在 Windows 上同样跑。

registerPluginCleanup()

let w: RelocationHome
beforeEach(async () => { w = await relocationHome() })
afterEach(() => {
  writeFaults.before = undefined
  writeFaults.refusesOpenDirs = false
  vi.unstubAllGlobals()
})

const text = '周末去海边看日出'
const otherText = '下周去山里拍星空'
const LOCK = '.state/lock/write-lock.sqlite'
const quiet = { info() {}, warn() {}, error() {} }
const pair = (memoryRoot: string, localStateDir: string) => ({ memoryRoot, localStateDir })
const occupied = (code: string) => Object.assign(new Error(`${code}: 用例注入的`), { code })
const strays = () => readdir(join(w.userDir, 'stray')).catch(() => [] as string[])

/** 只定位置（要搬就搬），不装配；reasons 是没搬时记的原因。 */
async function locate() {
  const reasons: string[] = []
  const roots = await locateRoots('', { ...quiet, info: message => { if (message.includes('没有搬到新位置')) reasons.push(message) } })
  return { roots, reasons }
}

/** 没搬：老位置还是原来那两个真实目录，新位置什么都没有。锁库和没用上的标记不算。 */
async function expectUntouched(root: Record<string, string>, state: Record<string, string>) {
  const own = (tree: Record<string, string>) => Object.fromEntries(Object.entries(tree).filter(([path]) => !/^\.state\/(lock|relocation\.json)/.test(path)))
  expect((await lstat(w.O)).isDirectory()).toBe(true)
  expect((await lstat(w.S)).isDirectory()).toBe(true)
  expect(own(await treeOf(w.O))).toEqual(own(root))
  expect(await treeOf(w.S)).toEqual(state)
  expect(await exists(w.N)).toBe(false)
  expect(await exists(w.T)).toBe(false)
}

/** 缺省启动，这几条都读得到，能接着记。 */
const expectUsable = (...ids: string[]) => withPlugin({}, async t => {
  const hits = [...await t.search('海边'), ...await t.search('星空')].map(hit => hit.id)
  expect(hits).toEqual(expect.arrayContaining(ids))
  await t.remember('搬完之后记的')
})

describe('照 Windows 的规矩改名', () => {
  beforeEach(() => {
    stubPlatform('win32')
    writeFaults.refusesOpenDirs = true
  })

  /** 前几次给 path 改名（或改名成 path）时先跑 work，它可以抛错。 */
  function onRename(path: string, times: number, work: (nth: number) => void) {
    let count = 0
    writeFaults.before = (op, to, from) => { if (op === 'rename' && (to === path || from === path) && count < times) work(++count) }
    return () => count
  }

  it('照样搬：改名之前自己的锁库已经关上，两个链接都是目录联接，紧接着改名建', async () => {
    const id = await rememberAt(w.O, text)
    const [root, state] = [await treeOf(w.O), await treeOf(w.S)]
    const writes: string[] = []
    writeFaults.before = (op, path, _from, args) => { writes.push(op === 'symlink' ? `symlink ${path} ${String(args[2])}` : `${op} ${path}`) }
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    for (const [to, from] of [[w.N, w.O], [w.T, w.S]]) expect(writes[writes.indexOf(`rename ${to}`) + 1]).toBe(`symlink ${from} junction`)
    await expectMovedIn(w)
    const { '.state/relocation.json': _marker, ...moved } = await treeOf(w.N)
    expect(moved).toEqual(root)
    expect(await treeOf(w.T)).toEqual(state)
    expect(await strays()).toEqual([])
    await expectUsable(id)
  })

  it.each([
    ['记忆根', () => w.N],
    ['本机状态目录', () => w.T],
  ])('%s里有文件被占用一会儿（刚写的文件正被杀毒软件看）：放开之后这次启动就搬成', async (_label, target) => {
    const id = await rememberAt(w.O, text)
    const attempts = onRename(target(), 3, nth => { throw occupied(['EPERM', 'EBUSY', 'EACCES'][nth - 1]!) })
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(attempts()).toBe(3)
    await expectMovedIn(w)
    await expectUsable(id)
  })

  it('重试时不重写标记：新写的文件会再被看一遍', async () => {
    await rememberAt(w.O, text)
    let written = 0
    let failed = 0
    writeFaults.before = (op, path) => {
      if (op === 'writeFile' && path.startsWith(join(w.O, '.state/relocation.json'))) written++
      if (op === 'rename' && path === w.N && failed++ < 2) throw occupied('EPERM')
    }
    await locate()
    await expectMovedIn(w)
    expect(written).toBe(1)
  })

  it('重试的间隙里用户把老记忆根换成了另一个：给新的这个重写标记，搬过去之后接得上', async () => {
    await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    onRename(w.N, 1, () => {
      renameSync(w.O, join(w.home, '用户拿走的'))
      mkdirSync(join(w.O, 'global'), { recursive: true })
      writeFileSync(join(w.O, 'global/旧进程记的.md'), '正文')
      throw occupied('EPERM')
    })
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(await readFile(join(w.N, 'global/旧进程记的.md'), 'utf8')).toBe('正文')
    expect(await treeOf(w.T)).toEqual(state)
    await expectMovedIn(w)
  })

  it('改了名、重新去拿新位置的写锁，锁被别的进程占着：不启动，本机状态目录没动；放开之后做完', async () => {
    const id = await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    let holder: DatabaseSync | undefined
    writeFaults.before = (op, path) => {
      if (op !== 'symlink' || path !== w.O || holder !== undefined) return
      holder = new DatabaseSync(join(w.N, LOCK))
      holder.exec('BEGIN IMMEDIATE')
      // 等锁的退避不真的等
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => setImmediate(fn)) as never)
    }
    try {
      await expect(locate()).rejects.toThrow(w.N)
    } finally {
      vi.restoreAllMocks()
    }
    expect(await exists(w.T)).toBe(false)
    expect(await treeOf(w.S)).toEqual(state)
    expect(await markerAt(w.N)).not.toHaveProperty('stateMovedAt')
    holder!.close()
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    await expectMovedIn(w)
    await expectUsable(id)
  })

  it('记忆根里一直有文件开着：原样不动，用老位置；关上之后下次启动搬', async () => {
    const id = await rememberAt(w.O, text)
    const [root, state] = [await treeOf(w.O), await treeOf(w.S)]
    const db = new DatabaseSync(join(w.O, 'global/别的程序.sqlite'))
    db.exec('PRAGMA user_version')
    const { roots, reasons } = await locate()
    expect(roots).toEqual(pair(w.O, w.S))
    expect(reasons).toEqual([expect.stringContaining('EPERM')])
    db.close()
    await rm(join(w.O, 'global/别的程序.sqlite'))
    await expectUntouched(root, state)
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    await expectMovedIn(w)
    await expectUsable(id)
  })

  it('放了锁、还没改名时别的进程拿到了锁：等它写完再搬，它写的一起搬过去', async () => {
    const id = await rememberAt(w.O, text)
    const attempts = onRename(w.N, 1, () => {
      const db = new DatabaseSync(join(w.O, LOCK))
      db.exec('BEGIN IMMEDIATE')
      setTimeout(() => {
        writeFileSync(join(w.O, 'global/刚写的.txt'), '别的进程写的')
        db.close()
      }, 60)
    })
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(attempts()).toBe(1)
    expect(await readFile(join(w.N, 'global/刚写的.txt'), 'utf8')).toBe('别的进程写的')
    await expectMovedIn(w)
    await expectUsable(id)
  })

  it('等占用放开的时候有对话跑起来了：重新看一遍条件，这次不搬', async () => {
    await rememberAt(w.O, text)
    const dir = join(w.O, '.state/activity')
    const others = await readdir(dir).catch(() => [] as string[])
    await sidecarAt(w.O).activity.put('proc_other', { id: 'proc_other', at: Date.now(), workspaces: { '/work/app': { isRunning: true, lastActiveAt: Date.now() } } })
    const name = (await readdir(dir)).find(file => !others.includes(file))!
    const running = await readFile(join(dir, name))
    await rm(join(dir, name))
    onRename(w.N, 1, () => {
      writeFileSync(join(dir, name), running)
      throw occupied('EPERM')
    })
    const { roots, reasons } = await locate()
    expect(roots).toEqual(pair(w.O, w.S))
    expect(reasons).toEqual([expect.stringContaining('还有对话在跑')])
    expect(await exists(w.N)).toBe(false)
  })

  it('本机状态目录里的库被另一个进程开着：用搬过去的记忆根和老的本机状态，没有另建；关上之后下次启动做完', async () => {
    const id = await rememberAt(w.O, text)
    const db = new DatabaseSync(join(w.S, 'op-journal.sqlite'))
    db.exec('PRAGMA user_version')
    expect((await locate()).roots).toEqual(pair(w.N, w.S))
    expect(await markerAt(w.N)).not.toHaveProperty('stateMovedAt')
    expect(await exists(w.T)).toBe(false)
    expect(await realpath(w.O)).toBe(w.N)
    await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
    db.close()
    const state = await treeOf(w.S)
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(await treeOf(w.T)).toEqual(state)
    await expectMovedIn(w)
    await expectUsable(id)
  })

  it('本机状态目录改了名，原处当场被重建、又一直被占着：用搬过来的那一份；下次启动把重建的挪开', async () => {
    const id = await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    let db: DatabaseSync | undefined
    writeFaults.before = (op, path) => {
      if (op !== 'symlink' || path !== w.S || db !== undefined) return
      mkdirSync(w.S)
      db = new DatabaseSync(join(w.S, '重建的.sqlite'))
      db.exec('CREATE TABLE t(x)')
    }
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(await treeOf(w.T)).toEqual(state)
    expect(await markerAt(w.N)).toMatchObject({ stateMovedAt: expect.any(Number) })
    expect(await markerAt(w.N)).not.toHaveProperty('completedAt')
    db!.close()
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(await treeOf(w.T)).toEqual(state)
    await expectMovedIn(w)
    const [stray, ...rest] = await strays()
    expect(rest).toEqual([])
    expect(await readdir(join(w.userDir, 'stray', stray!))).toEqual(['重建的.sqlite'])
    await expectUsable(id)
  })

  it('本机状态目录改了名、联接第一次没建成：先记下已经搬了，再等着重试', async () => {
    await rememberAt(w.O, text)
    const stamped: boolean[] = []
    writeFaults.before = (op, path) => {
      if (op !== 'symlink' || path !== w.S) return
      stamped.push('stateMovedAt' in (JSON.parse(readFileSync(join(w.N, '.state/relocation.json'), 'utf8')) as object))
      if (stamped.length <= 2) throw occupied('EPERM')
    }
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(stamped).toEqual([false, true, true])
    await expectMovedIn(w)
  })

  // 建目录联接是先建一个空目录、再把它变成联接，进程可能死在中间
  it.each([
    ['老记忆根', () => w.O, /-memories$/],
    ['老本机状态目录', () => w.S, /-[0-9a-f]{16}$/],
  ])('建%s的联接建到一半进程没了，原处剩一个空目录：下次启动挪开它，用搬过来的那一份', async (_label, path, strayName) => {
    const id = await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    let isDead = false
    writeFaults.before = (op, at) => {
      if (op === 'symlink' && at === path() && !isDead) {
        mkdirSync(path())
        isDead = true
      }
      if (isDead && ['rename', 'symlink', 'writeFile'].includes(op)) throw occupied('EIO')
    }
    await locate().catch(() => {})
    expect(isDead).toBe(true)
    writeFaults.before = undefined
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(await treeOf(w.T)).toEqual(state)
    await expectMovedIn(w)
    expect(await strays()).toEqual([expect.stringMatching(strayName)])
    await expectUsable(id)
  })

  it('老记忆根在改名之后被重建：锁库关上了才挪，挪到一边，建成链接', async () => {
    const id = await rememberAt(w.O, text)
    let rebuilt = 0
    writeFaults.before = (op, path) => { if (op === 'symlink' && path === w.O && rebuilt++ === 0) mkdirSync(join(w.O, '.state/lock'), { recursive: true }) }
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    await expectMovedIn(w)
    expect(await strays()).toEqual([expect.stringMatching(/-memories$/)])
    await expectUsable(id)
  })

  /** 老记忆根在改名之后被重建；要挪走它的时候，旧进程抢先拿锁记了一条、放了锁，改名照样成功。 */
  function writeBeforeSetAside(whenPutBack = () => {}) {
    let rebuilt = 0
    let written = 0
    writeFaults.before = (op, path, from) => {
      if (op === 'symlink' && path === w.O && rebuilt++ === 0) mkdirSync(join(w.O, '.state/lock'), { recursive: true })
      if (op === 'rename' && path === w.O) whenPutBack()
      if (op !== 'rename' || from !== w.O || path === w.N || written++ > 0) return
      const db = new DatabaseSync(join(w.O, LOCK))
      db.exec('BEGIN IMMEDIATE')
      mkdirSync(join(w.O, 'global'))
      writeFileSync(join(w.O, 'global/旧进程记的.md'), '正文')
      db.close()
    }
  }

  it('重建出来的老记忆根，在放锁之后、挪走之前被旧进程记了一条：放回原处，两份各用各的', async () => {
    const id = await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    writeBeforeSetAside()
    const warnings: string[] = []
    expect(await locateRoots('', { ...quiet, warn: message => { warnings.push(message) } })).toEqual(pair(w.N, w.T))
    writeFaults.before = undefined
    expect(warnings).toEqual([expect.stringContaining('两个位置各有一份记忆')])
    expect((await lstat(w.O)).isDirectory()).toBe(true)
    expect(await readFile(join(w.O, 'global/旧进程记的.md'), 'utf8')).toBe('正文')
    expect(await treeOf(w.S)).toEqual(state)
    expect(await strays()).toEqual([])
    expect(await markerAt(w.N)).toMatchObject({ completedAt: expect.any(Number) })
    // 再启动也不去动它
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(await readFile(join(w.O, 'global/旧进程记的.md'), 'utf8')).toBe('正文')
    await expectUsable(id)
  })

  it('要放回去的时候原处又有了别的东西：不盖掉它，留在一边，日志里说在哪', async () => {
    const id = await rememberAt(w.O, text)
    let attempts = 0
    writeBeforeSetAside(() => {
      attempts++
      mkdirSync(join(w.O, 'global'), { recursive: true })
      writeFileSync(join(w.O, 'global/又记的.md'), '正文二')
      // Windows 上目标已经在时报的是这个，和被占用分不开
      throw occupied('EPERM')
    })
    const warnings: string[] = []
    expect(await locateRoots('', { ...quiet, warn: message => { warnings.push(message) } })).toEqual(pair(w.N, w.T))
    writeFaults.before = undefined
    const [stray, ...rest] = await strays()
    expect(rest).toEqual([])
    expect(attempts).toBe(1)
    const kept = join(w.userDir, 'stray', stray!)
    expect(await readFile(join(kept, 'global/旧进程记的.md'), 'utf8')).toBe('正文')
    expect(await readFile(join(w.O, 'global/又记的.md'), 'utf8')).toBe('正文二')
    expect(warnings).toEqual([expect.stringContaining(kept), expect.stringContaining('两个位置各有一份记忆')])
    await expectUsable(id)
  })

  it('重建出来的老记忆根要挪走时被占着，放开时里面已经记了东西：不挪，原样留着', async () => {
    const id = await rememberAt(w.O, text)
    let rebuilt = 0
    let refused = 0
    writeFaults.before = (op, path, from) => {
      if (op === 'symlink' && path === w.O && rebuilt++ === 0) mkdirSync(join(w.O, 'global'), { recursive: true })
      if (op === 'rename' && from === w.O && path !== w.N && refused++ === 0) {
        writeFileSync(join(w.O, 'global/旧进程记的.md'), '正文')
        throw occupied('EPERM')
      }
    }
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    expect(refused).toBe(1)
    expect(await strays()).toEqual([])
    expect((await lstat(w.O)).isDirectory()).toBe(true)
    expect(await readFile(join(w.O, 'global/旧进程记的.md'), 'utf8')).toBe('正文')
    await expectUsable(id)
  })
})

describe.runIf(process.platform === 'win32')('Windows 的真实文件系统', () => {
  /** 另起一个 Node 进程跑一段脚本，它打印一行之后才返回；stop 杀掉它，等它退出。 */
  async function otherProcess(script: string, ...args: string[]) {
    const child = spawn(process.execPath, ['-e', script, ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
    await once(child.stdout, 'data')
    return {
      stop: async () => {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      },
    }
  }
  /** 另一个进程一直开着这个文件。 */
  const holdOpen = (path: string) => otherProcess("require('node:fs').openSync(process.argv[1], 'r'); console.log('开着'); setInterval(() => {}, 1000)", path)

  const move = async () => {
    const id = await rememberAt(w.O, text)
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    await expectMovedIn(w)
    return id
  }

  it('老位置是目录联接：认得出是链接，读到的目标就是新位置的路径，经它读写的是新位置', async () => {
    const id = await move()
    for (const [from, to] of [[w.O, w.N], [w.S, w.T]] as const) {
      expect((await lstat(from)).isSymbolicLink()).toBe(true)
      expect(await readlink(from)).toBe(to)
      expect(await realpath(from)).toBe(to)
      expect((await readdir(dirname(from), { withFileTypes: true })).find(entry => entry.name === basename(from))?.isSymbolicLink()).toBe(true)
    }
    // 目录联接，不是要权限的目录符号链接
    expect(execFileSync('cmd', ['/c', 'dir', '/AL', dirname(w.O)], { encoding: 'utf8' })).toContain('<JUNCTION>')
    const added = await withPlugin({ memoryRoot: w.O }, async t => {
      expect(await t.search('海边')).toMatchObject([{ id }])
      return t.remember(otherText)
    })
    expect(Object.keys(await treeOf(w.N)).filter(path => path.endsWith('.md') && !/MEMORY\.md$|_index\//.test(path))).toHaveLength(2)
    await expectUsable(id, added)
  })

  it('一个从新位置、一个从老位置：写锁互斥', async () => {
    await move()
    const [mine, other] = [w.N, w.O].map(root => createCrossProcessLock({ root, log: quiet }))
    const order: string[] = []
    let entered!: () => void
    const isIn = new Promise<void>(resolve => { entered = resolve })
    const first = mine!.run(async () => {
      entered()
      await new Promise(resolve => { setTimeout(resolve, 100) })
      order.push('先拿到的做完')
    })
    await isIn
    await Promise.all([first, other!.run(async () => { order.push('后来的') })])
    expect(order).toEqual(['先拿到的做完', '后来的'])
  })

  it('记忆根里有文件被另一个进程开着：改不了名，原样不动；那个进程退出后，下次启动搬成', async () => {
    const id = await rememberAt(w.O, text)
    const [root, state] = [await treeOf(w.O), await treeOf(w.S)]
    const holder = await holdOpen(join(w.O, 'global/MEMORY.md'))
    try {
      const { roots, reasons } = await locate()
      expect(roots).toEqual(pair(w.O, w.S))
      expect(reasons).toEqual([expect.stringMatching(/EPERM|EBUSY|EACCES/)])
      await expectUntouched(root, state)
    } finally {
      await holder.stop()
    }
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    await expectMovedIn(w)
    await expectUsable(id)
  })

  it('本机状态目录里的库被另一个进程开着：先用老的本机状态，没有另建；那个进程退出后，下次启动做完', async () => {
    const id = await rememberAt(w.O, text)
    const holder = await holdOpen(join(w.S, 'op-journal.sqlite'))
    try {
      expect((await locate()).roots).toEqual(pair(w.N, w.S))
      expect(await exists(w.T)).toBe(false)
      expect((await lstat(w.S)).isDirectory()).toBe(true)
      await withPlugin({}, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
    } finally {
      await holder.stop()
    }
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    await expectMovedIn(w)
    await expectUsable(id)
  })

  it('写到一半的进程被杀，它占着的写锁和文件由系统放开：下次启动搬成', async () => {
    const id = await rememberAt(w.O, text)
    const holder = await otherProcess("const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]); db.exec('BEGIN IMMEDIATE'); console.log('占着'); setInterval(() => {}, 1000)", join(w.O, LOCK))
    await holder.stop()
    expect((await locate()).roots).toEqual(pair(w.N, w.T))
    await expectMovedIn(w)
    await expectUsable(id)
  })

  const cmd = (...args: string[]) => execFileSync('cmd', ['/c', ...args])
  /** 用给定的 PowerShell 跑一段脚本。不带 PSModulePath：从 PowerShell 7 里起的 5.1 会照它去加载 7 的模块。 */
  const runPowerShell = (shell: string, script: string) => execFileSync(shell, ['-NoProfile', '-Command', script], {
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath')),
  })
  const removeItem = (shell: string) => (path: string) => runPowerShell(shell, `$ErrorActionPreference = 'Stop'; Remove-Item -Recurse -Force -LiteralPath '${path}'`)

  it.each([
    ['rmdir', (link: string) => cmd('rmdir', link)],
    ['rmdir /s /q', (link: string) => cmd('rmdir', '/s', '/q', link)],
    ['rmdir /s /q 上级目录', (link: string) => cmd('rmdir', '/s', '/q', dirname(link))],
    ['rmdir /s /q 上级目录（路径末尾带反斜杠）', (link: string) => cmd('rmdir', '/s', '/q', `${dirname(link)}\\`)],
    ['Windows PowerShell 的 Remove-Item -Recurse', removeItem('powershell')],
    ['PowerShell 7 的 Remove-Item -Recurse', removeItem('pwsh')],
    ['Node 的 rm', (link: string) => rm(link, { recursive: true })],
  ])('用户用 %s 删掉老位置的联接：新位置的内容一样没少，插件照常用', async (_label, remove) => {
    const id = await move()
    const [root, state] = [await treeOf(w.N), await treeOf(w.T)]
    await remove(w.O)
    expect(await lstat(w.O).then(() => true, () => false)).toBe(false)
    expect([await treeOf(w.N), await treeOf(w.T)]).toEqual([root, state])
    await expectUsable(id)
  }, 60_000)

  it('用户用 rmdir /s /q 删老位置，路径末尾带反斜杠：cmd 顺着联接删掉新位置里的记忆；之后照常启动，能接着记', async () => {
    await move()
    cmd('rmdir', '/s', '/q', `${w.O}\\`)
    expect(Object.keys(await treeOf(w.N)).filter(path => path.endsWith('.md'))).toEqual([])
    const id = await withPlugin({}, t => t.remember(otherText))
    await withPlugin({}, async t => { expect(await t.search('星空')).toMatchObject([{ id }]) })
  }, 60_000)

  it.each([
    ['Windows PowerShell 的 Remove-Item -Recurse', removeItem('powershell')],
    ['PowerShell 7 的 Remove-Item -Recurse', removeItem('pwsh')],
  ])('用户用 %s 删老位置，路径末尾带反斜杠：删没删成联接都行，新位置的内容一样没少', async (_label, remove) => {
    await move()
    const root = await treeOf(w.N)
    try {
      remove(`${w.O}\\`)
    } catch (err) {
      // 命令不认这种写法、报错不要紧；命令本身不在就什么都没验到
      expect(err).not.toMatchObject({ code: 'ENOENT' })
    }
    expect(await treeOf(w.N)).toEqual(root)
  }, 60_000)

  it.each(['powershell', 'pwsh'])('卸载 DeepSeek Harness 之后照它的文档清理数据（%s 递归删除整个 .dsh）：记忆和本机状态都在，插件照常用', async shell => {
    const id = await move()
    const [root, state] = [await treeOf(w.N), await treeOf(w.T)]
    runPowerShell(shell, `
$ErrorActionPreference = 'Stop'
@(
    (Join-Path $env:USERPROFILE '.dsh')
) | ForEach-Object {
    if (Test-Path -LiteralPath $_) {
        Remove-Item -LiteralPath $_ -Recurse -Force
    }
}`)
    expect(await exists(join(w.home, '.dsh'))).toBe(false)
    expect([await treeOf(w.N), await treeOf(w.T)]).toEqual([root, state])
    await expectUsable(id)
  }, 60_000)
})
