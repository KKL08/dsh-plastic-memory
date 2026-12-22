import { describe, expect, it } from 'vitest'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DREAM_SNAPSHOTS_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { basisOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { env, ok, root } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'

// 快照目录里的文件改动（换上新包、删包、写和删说明、还原记录）都在写入段里：拍包、还原、撤回、彻底删除后清包、清扫走一遍，
// 顶层写入段每次进出时记下目录里各文件的签名，两段之间、开头到第一段、最后一段到结尾都不许有变化（临时文件不算）。
// 真实临时目录、真拍包；写入段只包一层记录进出，照常执行。

const G: Scope = { kind: 'global' }
const quiet = { info() {}, warn() {}, error() {} }
type Env = ReturnType<typeof env>
const world = () => env({ withDreams: true, dreamSnapshots: {} })
const snapshotsDir = () => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR)

/** 快照目录里各文件（不含临时文件）的路径和签名，排好序拼成一段文字。 */
async function census(): Promise<string> {
  const names = (await readdir(snapshotsDir(), { recursive: true }).catch(() => [] as string[])).filter(n => !n.includes('.tmp-')).sort()
  const rows: string[] = []
  for (const name of names) {
    const s = await stat(join(snapshotsDir(), name))
    if (s.isFile()) rows.push(`${name} ${s.ino} ${s.size} ${s.mtimeMs}`)
  }
  return rows.join('\n')
}

/** 记下段外的改动：顶层写入段进段时和上一次出段（或开始盯的那一刻）比，对不上就是两段之间有段外的改动。 */
async function watchSections(e: Env) {
  const real = e.store.writeSection.bind(e.store)
  const outside: string[] = []
  let depth = 0
  let last = await census()
  e.store.writeSection = <T>(fn: () => Promise<T>) => real(async () => {
    if (depth++ === 0) {
      const now = await census()
      if (now !== last) outside.push(`段外改了：\n${last}\n→\n${now}`)
    }
    try {
      return await fn()
    } finally {
      if (--depth === 0) last = await census()
    }
  })
  return {
    outside,
    /** 盯到最后：最后一段出段之后也不许再有改动。 */
    async finish() {
      const now = await census()
      if (now !== last) outside.push(`最后一段之后改了：\n${last}\n→\n${now}`)
      return outside
    },
  }
}

const editOp = (r: MemoryRecord, id: string, patch: Record<string, unknown>): ChangeOp => ({
  id, kind: 'edit', memoryId: r.id, scopeKey: scopeKey(G), basis: [basisOf(r)], patch,
  expect: Object.fromEntries(Object.keys(patch).map(k => [k, (r as unknown as Record<string, unknown>)[k] ?? null])),
})

/** 一次梦境运行（自成一串）：开串、拍包、建批次条目，改一下甲的摘要，结账。返回串 id。 */
async function dream(e: Env, runId: string): Promise<string> {
  const snaps = e.dreamSnapshots!
  const chain = await e.store.writeSection(() => snaps.begin(G, runId, runId))
  await snaps.take(G, chain!)
  await e.decisions.addDreamsRun(runId, { summary: '记忆梦境', workspace: 'global' }, e.clock.now)
  const a = (await e.store.get('mem_a', G))!
  const r = await applyChangeset([editOp(a, `o-${runId}`, { summary: `${runId} 改的摘要` })], { entryId: runId, by: 'dreams', at: e.clock.now, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  expect(r.groups?.every(g => g.state === 'applied') ?? true, JSON.stringify(r)).toBe(true)
  await e.store.writeSection(() => e.decisions.finishChangeRun(runId, { writes: [] }))
  e.clock.now += 1000
  return chain!
}

describe('快照目录的文件改动都在写入段里', () => {
  it('拍包、还原、撤回、再还原、过了保留期再拍包和还原、彻底删除后清包、过期清扫：段外没有一次改动', async () => {
    const e = world()
    for (const [id, name] of [['mem_a', '甲'], ['mem_b', '乙']] as const) {
      await e.store.create(record({ id, name, summary: `${name}的摘要`, content: `${name}的正文。`, createdAt: e.clock.now - 10, updatedAt: e.clock.now - 10 }))
    }
    const watch = await watchSections(e)
    const first = await dream(e, 'run_1')
    ok(await e.run({ cmd: 'restore-dreams-run', scope: G, chain: first }))
    ok(await e.run({ cmd: 'undo-dreams-restore', scope: G }))
    ok(await e.run({ cmd: 'restore-dreams-run', scope: G, chain: first }))
    // 过了保留期再跑一次：拍包前先清掉过期的运行前包；还原时上一次做完的还原记录先删掉、再拍新的还原前包
    e.clock.now += RETENTION_MS + 1
    ok(await e.run({ cmd: 'restore-dreams-run', scope: G, chain: await dream(e, 'run_2') }))
    await e.store.softDelete({ id: 'mem_b' }, { at: G })
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_b', layer: G }))
    e.clock.now += RETENTION_MS + 1
    await e.dreamSnapshots!.sweep(e.clock.now)
    expect(await census()).toBe('')
    expect(await watch.finish()).toEqual([])
  })
})
