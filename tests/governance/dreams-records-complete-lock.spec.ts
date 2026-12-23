import { afterEach, expect, it, vi } from 'vitest'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { SectionLock } from '../../src/root-lock.ts'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { DreamsLastResult } from '../../src/governance/dreams-records.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { posixPath } from '../helpers/posix-path.ts'

const hook = vi.hoisted(() => ({ afterRead: undefined as undefined | ((path: string) => Promise<void>), writes: [] as string[] }))
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rename: async (...args: Parameters<typeof fs.rename>) => {
      hook.writes.push(String(args[1]))
      return fs.rename(...args)
    },
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      const bytes = await fs.readFile(...args)
      await hook.afterRead?.(String(args[0]))
      return bytes
    },
  }
})

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL = { kind: 'global' } as const
const roots: string[] = []
afterEach(async () => {
  hook.afterRead = undefined
  hook.writes = []
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
const last = (runId: string): DreamsLastResult => ({
  runId, kind: 'completed', by: 'auto', endedAt: 300,
  steps: [{ name: 'maintain', state: 'done' }], usageTokens: 0,
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it('旧运行核对后新运行排队，旧运行先完成且最终基线属于新运行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-complete-lock-'))
  roots.push(root)
  const actual = createRootLock({ root, log: quiet })
  const context = new AsyncLocalStorage<'next'>()
  const start = deferred()
  const queued = deferred()
  let hasReadIdentity = false
  const lock: SectionLock = {
    async run(fn) {
      // 核对后的第一次拿锁是写基线；只观察锁边界，原样交给真实写入段排队。
      if (hasReadIdentity && context.getStore() !== 'next') {
        hasReadIdentity = false
        start.resolve()
        await queued.promise
      }
      const result = actual.run(fn)
      if (context.getStore() === 'next') queued.resolve()
      return result
    },
    runUnqueued: fn => actual.runUnqueued(fn),
  }
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, lock, log: quiet })
  const old = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, () => 100, lock)
  const next = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, () => 200, lock)
  await old.begin(GLOBAL, 'old', 100)
  const seen: string[] = []
  // 在旧运行调用之前挂好链，放行不会继承旧运行的写入段。
  const nextRun = start.promise.then(() => context.run('next', async () => {
    await next.begin(GLOBAL, 'next', 200)
    const previous = await sidecar.dreams.get('global')
    seen.push(previous?.completed?.runId ?? 'none')
    expect(await next.complete(GLOBAL, { runId: 'next', startedAt: 200, endedAt: 250 }, { mem_a: 'new' }, last('next'))).toBe(true)
  }))
  hook.afterRead = async path => {
    if (!posixPath(path).includes('/dreams/') || !path.endsWith('.json')) return
    hook.afterRead = undefined
    hasReadIdentity = true
  }
  const accepted = await old.complete(GLOBAL, { runId: 'old', startedAt: 100, endedAt: 300 }, { mem_a: 'old' }, last('old'))
  await nextRun
  expect.soft(accepted).toBe(true)
  expect.soft(seen).toEqual(['old'])
  const row = await sidecar.dreams.get('global')
  expect(row?.completed?.runId).toBe('next')
  expect((await sidecar.dreamMarks.get('global'))?.runId).toBe('next')
  expect(await next.baseline(GLOBAL, row?.completed?.runId)).toEqual({ kind: 'ok', marks: { mem_a: 'new' } })
})

it('新运行更早接手并完成时旧运行返回 false，记录和基线原文不变', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-complete-stale-'))
  roots.push(root)
  const lock = createRootLock({ root, log: quiet })
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, lock, log: quiet })
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, () => 100, lock)
  await dreams.begin(GLOBAL, 'old', 100)
  await dreams.begin(GLOBAL, 'next', 200)
  await dreams.complete(GLOBAL, { runId: 'next', startedAt: 200, endedAt: 250 }, { mem_a: 'new' }, last('next'))
  const paths: string[] = []
  hook.afterRead = async path => { if (path.endsWith('.json')) paths.push(path) }
  const row = await sidecar.dreams.get('global')
  await sidecar.dreamMarks.get('global')
  hook.afterRead = undefined
  const before = await Promise.all(paths.map(path => readFile(path, 'utf8')))
  hook.writes = []
  expect(await dreams.complete(GLOBAL, { runId: 'old', startedAt: 100, endedAt: 300 }, { mem_a: 'old' }, last('old'))).toBe(false)
  expect(hook.writes).toEqual([])
  expect(await Promise.all(paths.map(path => readFile(path, 'utf8')))).toEqual(before)
  expect(await dreams.baseline(GLOBAL, row?.completed?.runId)).toEqual({ kind: 'ok', marks: { mem_a: 'new' } })
})
