import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { renameFile } from '../../src/rename-file.ts'
import { MemoryStore } from '../../src/store.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { stubPlatform } from '../helpers/platform.ts'

// 进程边界：文件系统的 rename、平台名、计时器。failures 是接下来几次改名各报什么错（用完就真改名），beforeRetry 在每次等待时先跑。
const fsPlan = vi.hoisted(() => ({ failures: [] as string[], attempts: 0, duringRename: undefined as undefined | (() => Promise<void>) }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      fsPlan.attempts++
      await fsPlan.duringRename?.()
      const code = fsPlan.failures.shift()
      if (code !== undefined) throw Object.assign(new Error(`${code}: injected failure, rename '${from}' -> '${to}'`), { code })
      return actual.rename(from, to)
    },
  }
})

let dir: string
let from: string
let to: string
let delays: number[]
let duringWait: undefined | (() => Promise<void>)
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pm-rename-file-'))
  from = join(dir, 'new.tmp')
  to = join(dir, 'a.md')
  await writeFile(from, '新内容')
  await writeFile(to, '旧内容')
  fsPlan.failures = []
  fsPlan.attempts = 0
  fsPlan.duringRename = undefined
  delays = []
  duringWait = undefined
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms: number) => {
    delays.push(ms)
    void (duringWait?.() ?? Promise.resolve()).then(fn)
  }) as never)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

describe('Windows 上替换文件时目标被占用', () => {
  beforeEach(() => { stubPlatform('win32') })

  it.each(['EACCES', 'EBUSY', 'EPERM'])('%s 两次后放开：替换成功', async (code) => {
    fsPlan.failures = [code, code]
    await renameFile(from, to)
    expect(await readFile(to, 'utf8')).toBe('新内容')
    expect(await readdir(dir)).toEqual(['a.md'])
    expect(delays).toEqual([20, 40])
  })

  it('一直被占用：重试 8 次、合计等 1.1 秒后抛原来的错误，两份文件都不动', async () => {
    fsPlan.failures = Array<string>(20).fill('EBUSY')
    await expect(renameFile(from, to)).rejects.toMatchObject({ code: 'EBUSY' })
    expect(fsPlan.attempts).toBe(9)
    expect(delays).toEqual([20, 40, 80, 160, 200, 200, 200, 200])
    expect([await readFile(from, 'utf8'), await readFile(to, 'utf8')]).toEqual(['新内容', '旧内容'])
  })

  it('第一次改名还没返回时目标就被改了：不再重试，抛原来的错误，别人写的留着', async () => {
    fsPlan.failures = ['EBUSY']
    fsPlan.duringRename = async () => {
      fsPlan.duringRename = undefined
      await writeFile(to, '编辑器刚存的内容')
    }
    await expect(renameFile(from, to)).rejects.toMatchObject({ code: 'EBUSY' })
    expect(fsPlan.attempts).toBe(1)
    expect(await readFile(to, 'utf8')).toBe('编辑器刚存的内容')
  })

  it('不是占用的错误（目录不在）：不重试', async () => {
    await expect(renameFile(join(dir, '没有的文件'), to)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(fsPlan.attempts).toBe(1)
  })

  it('等待期间用户改了目标文件：不再重试，抛原来的错误，用户改的留着', async () => {
    fsPlan.failures = ['EBUSY']
    duringWait = () => writeFile(to, '用户刚存的内容')
    await expect(renameFile(from, to)).rejects.toMatchObject({ code: 'EBUSY' })
    expect(await readFile(to, 'utf8')).toBe('用户刚存的内容')
  })

  it('等待期间目标被改成一样长的内容：同样不再重试', async () => {
    fsPlan.failures = ['EPERM']
    duringWait = async () => {
      await writeFile(to, '手改了')
      await utimes(to, new Date(), new Date(Date.now() + 5_000))
    }
    await expect(renameFile(from, to)).rejects.toMatchObject({ code: 'EPERM' })
    expect(await readFile(to, 'utf8')).toBe('手改了')
  })

  it('目标原来没有、等待期间别人放下了同名文件：不盖掉它', async () => {
    await rm(to)
    fsPlan.failures = ['EPERM']
    duringWait = () => writeFile(to, '别人刚放的')
    await expect(renameFile(from, to)).rejects.toMatchObject({ code: 'EPERM' })
    expect(await readFile(to, 'utf8')).toBe('别人刚放的')
  })

  it('目标原来没有、临时文件一时被占用：放开后改名成功', async () => {
    await rm(to)
    fsPlan.failures = ['EPERM']
    await renameFile(from, to)
    expect(await readFile(to, 'utf8')).toBe('新内容')
  })

  it('改一条记忆时文件被占用两次：照样存成', async () => {
    const log = { info() {}, warn() {}, error() {} }
    const stats = new InMemoryBatchKvTable<RecallStats>()
    const store = new MemoryStore(new FileTable({ root: join(dir, 'memories'), stats, log, now: () => 1_800_000_000_000 }), log, stats)
    await store.create(record({ id: 'mem_a', name: '甲', content: '改前' }))
    fsPlan.failures = ['EPERM', 'EBUSY']
    await store.update({ id: 'mem_a' }, r => ({ ...r, content: '改后' }))
    expect((await store.get('mem_a'))?.content).toBe('改后')
    expect(fsPlan.failures).toEqual([])
  })
})

it('不是 Windows：只改名一次，报错照原样抛', async () => {
  stubPlatform('darwin')
  fsPlan.failures = ['EPERM']
  await expect(renameFile(from, to)).rejects.toMatchObject({ code: 'EPERM' })
  expect(fsPlan.attempts).toBe(1)
  expect(delays).toEqual([])
})

it('src 里直接用 rename 的只有共用函数自己和搬历史目录那两处', async () => {
  const src = join(import.meta.dirname, '../../src')
  const files = (await readdir(src, { recursive: true })).filter(name => name.endsWith('.ts'))
  const direct = await Promise.all(files.map(async name => (/^import \{[^}]*\brename\b[^}]*\} from 'node:fs(\/promises)?'/m.test(await readFile(join(src, name), 'utf8')) ? [basename(name)] : [])))
  expect(direct.flat().sort()).toEqual(['history.ts', 'rename-file.ts'])
  expect((await readFile(join(src, 'storage/history.ts'), 'utf8')).match(/\bawait rename\(/g)).toHaveLength(2)
})
