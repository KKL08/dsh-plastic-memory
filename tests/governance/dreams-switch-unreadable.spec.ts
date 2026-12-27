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
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const WS = { kind: 'workspace', workspacePath: '/proj/a' } as const
const KEY = '/proj/a'
const roots: string[] = []
afterEach(async () => {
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
  return { sidecar, store, clock, failNth, review }
}

it('改默认开关，逐个推进项目时有一个项目的记录没读出来：不答写下了；再写一次就对齐，关着的那段不算进开启期', async () => {
  const w = await world()
  await w.store.setEnabled('all', true)
  await w.store.setSessionReview(WS, true)
  expect(await w.review()).toEqual({ isOn: true, gen: 1, since: 100 })
  const failed = w.failNth(KEY, 2)
  w.clock.now = 200
  const outcome = await w.store.setEnabled('all', false).catch((error: unknown) => String(error))
  expect(failed()).toBe(1)
  expect(outcome).not.toBe('written')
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
