import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { resolveSessionReview } from '../../src/governance/session-review.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 写记忆梦境的开关时，开关表查过一遍是全的，之后有一次没读出某一条：不能照样答写下了。真实侧表，读取失败造在文件系统边界上。
// gone 是此刻看不见的目录：列它、查它都报不存在，查过一次就回来（放它的盘短暂断开）。
const gone = vi.hoisted(() => ({ dir: undefined as string | undefined }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const missing = () => Object.assign(new Error('注入的不存在'), { code: 'ENOENT' })
  const readdir = async (...args: Parameters<typeof actual.readdir>) => {
    if (String(args[0]) === gone.dir) throw missing()
    return actual.readdir(...args)
  }
  const lstat = async (...args: Parameters<typeof actual.lstat>) => {
    if (String(args[0]) !== gone.dir) return actual.lstat(...args)
    gone.dir = undefined
    throw missing()
  }
  return (await import('../helpers/read-faults.ts')).withReadFaults({ ...actual, readdir, lstat })
})

const quiet = { info() {}, warn() {}, error() {} }
const WS = { kind: 'workspace', workspacePath: '/proj/a' } as const
const KEY = '/proj/a'
const roots: string[] = []
afterEach(async () => {
  gone.dir = undefined
  await clearReadFaults()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'pm-dreams-switch-'))
  roots.push(root)
  const clock = { now: 100 }
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  const store = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, () => clock.now, sidecar.lock)
  /** 从此刻起，这一条的文件第 nth 次读时失败一次。 */
  const failNth = (key: string, nth: number) => {
    let read: FailingRead | undefined
    const path = join(root, STATE_DIR, 'dreams', `${createHash('sha1').update(key).digest('hex')}.json`)
    breakMidway({ read: path, nth }, () => (read = failRead(path)))
    return () => read?.failed ?? 0
  }
  const review = async () => resolveSessionReview(await store.read(), WS)
  const reviewOf = async (workspacePath: string) => resolveSessionReview(await store.read(), { kind: 'workspace', workspacePath })
  return { root, sidecar, store, clock, failNth, review, reviewOf }
}

it('改默认开关，逐个推进项目时有一个项目的记录没读出来：答有项目没完成；再写一次就对齐，关着的那段不算进开启期', async () => {
  const w = await world()
  await w.store.setEnabled('all', true)
  await w.store.setSessionReview(WS, true)
  expect(await w.review()).toEqual({ isOn: true, gen: 1, since: 100 })
  const failed = w.failNth(KEY, 2)
  w.clock.now = 200
  const outcome = await w.store.setEnabled('all', false)
  expect(failed()).toBe(1)
  expect(outcome).toMatchObject({ kind: 'partial', failures: [{ key: KEY }] })
  w.clock.now = 300
  expect(await w.store.setEnabled('all', false)).toBe('written')
  expect((await w.sidecar.dreams.get(KEY))?.reviewEpoch).toMatchObject({ isOn: false, allRev: 2 })
  w.clock.now = 400
  await w.store.setEnabled('all', true)
  expect(await w.review()).toEqual({ isOn: true, gen: 2, since: 400 })
})

it('改一个项目的开关时默认开关的记录没读出来：答不知道，什么都没写；恢复可读后再写就生效', async () => {
  const w = await world()
  await w.store.setEnabled('all', true)
  const failed = w.failNth('all', 2)
  expect(await w.store.setSessionReview(WS, true)).toBe('unknown')
  expect(failed()).toBe(1)
  expect(await w.sidecar.dreams.get(KEY)).toBeUndefined()
  expect(await w.store.setSessionReview(WS, true)).toBe('written')
  expect(await w.review()).toEqual({ isOn: true, gen: 1, since: 100 })
})

it('改默认开关时它自己的记录没读出来：答不知道，默认开关和项目都没动', async () => {
  const w = await world()
  await w.store.setEnabled('all', true)
  await w.store.setSessionReview(WS, true)
  const before = await w.sidecar.dreams.list()
  const failed = w.failNth('all', 2)
  expect(await w.store.setEnabled('all', false)).toBe('unknown')
  expect(failed()).toBe(1)
  expect(await w.sidecar.dreams.list()).toEqual(before)
})

it('改默认开关时一个项目的记录没读出来：其他项目照常推进，一直开着的项目重试后仍从原来的时刻算起', async () => {
  const w = await world()
  const projects = ['/proj/a', '/proj/b', '/proj/c']
  await w.store.setSessionReview('all', true)
  for (const workspacePath of projects) await w.store.setEnabled({ kind: 'workspace', workspacePath }, true)
  // 侧表按文件名逐条推进：让排在中间的那个读不出，它后面的不能跟着落下
  const [first, middle, last] = (await w.sidecar.dreams.list()).map(([key]) => key).filter(key => key !== 'all')
  const failed = w.failNth(middle!, 2)
  w.clock.now = 200
  expect(await w.store.setEnabled('all', false)).toMatchObject({ kind: 'partial', failures: [{ key: middle }] })
  expect(failed()).toBe(1)
  for (const key of [first!, last!]) expect(await w.reviewOf(key)).toEqual({ isOn: true, gen: 1, since: 100 })
  expect(await w.reviewOf(middle!)).toEqual({ isOn: false })
  w.clock.now = 300
  expect(await w.store.setEnabled('all', false)).toBe('written')
  for (const key of [first!, last!]) expect(await w.reviewOf(key)).toEqual({ isOn: true, gen: 1, since: 100 })
  expect(await w.reviewOf(middle!)).toEqual({ isOn: true, gen: 2, since: 300 })
})

it('列开关表时整张表短暂看不见，随后又读到了默认开关：答不知道，什么都没写；恢复后再写就生效', async () => {
  const w = await world()
  await w.store.setEnabled('all', true)
  await w.store.setSessionReview(WS, true)
  await w.store.setEnabled('all', false)
  const before = await w.sidecar.dreams.list()
  gone.dir = join(w.root, STATE_DIR, 'dreams')
  w.clock.now = 200
  expect(await w.store.setEnabled('all', true)).toBe('unknown')
  expect(gone.dir).toBeUndefined()
  expect(await w.sidecar.dreams.list()).toEqual(before)
  expect(await w.store.setEnabled('all', true)).toBe('written')
  expect(await w.review()).toEqual({ isOn: true, gen: 2, since: 200 })
})
