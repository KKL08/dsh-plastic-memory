import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { Scope } from '../../src/scope.ts'
import { SNAPSHOTS_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { NOW, OTHER_WS, env, ok, root, seedPair } from '../helpers/gui-command-env.ts'
import { breakDirectory, clearReadFaults, corruptFile, failRead, type ReadFault } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 界面上彻底删除一条：记忆删掉了，但有一处读不出、没处理到，结果要报只做成一部分；都处理到了不报。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(clearReadFaults)

const GLOBAL: Scope = { kind: 'global' }
const IN_OTHER = { scope: 'workspace', workspacePath: OTHER_WS } as const
type Env = ReturnType<typeof env>
const snapshotsDir = () => join(root, STATE_DIR, SNAPSHOTS_DIR)

const breakSnapshot = async (e: Env) => corruptFile(join(snapshotsDir(), `${(await e.snapshots.list())[0]!.id}.json`))
/** 待处理账本里另有一条条目解析不了：认不出它指着谁。 */
const breakLedger = async (e: Env) => {
  const { entry } = await e.decisions.upsert({ kind: 'overflow', memoryIds: [], summary: '超出上限', fingerprint: '1' }, 1)
  return corruptFile(join(root, STATE_DIR, 'pending', `${entry.id}.json`))
}
/** 同一条记忆在另一个项目的那一份（也拍进了快照），那个项目的目录读不到：分不清快照里那份历史是谁的。 */
const breakOtherProject = async (e: Env) => breakDirectory((await e.store.scopeDirs({ kind: 'workspace', workspacePath: OTHER_WS }))[0]!)

/** 全局的 mem_a，拍过一份快照；prepare 再加别的，break 之后彻底删除。 */
async function deleted(partial: Partial<MemoryRecord>, isArchived: boolean, broken?: (e: Env) => Promise<ReadFault>, prepare?: (e: Env) => Promise<unknown>) {
  const e = env()
  await e.store.create(record({ id: 'mem_a', ...partial }))
  await prepare?.(e)
  const records = [(await e.store.get('mem_a', GLOBAL))!]
  const elsewhere = await e.store.get('mem_a', { kind: 'workspace', workspacePath: OTHER_WS })
  if (elsewhere !== undefined) records.push(elsewhere)
  await e.snapshots.capture({ operation: 'manual', description: '拍过的', records }, NOW - 1)
  if (isArchived) await e.store.softDelete({ id: 'mem_a' }, { at: GLOBAL })
  const fault = await broken?.(e)
  const result = ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: GLOBAL }))
  const isLeft = (await e.store.get('mem_a', GLOBAL)) !== undefined
  await fault?.restore()
  return { e, result, isLeft }
}

describe.each<[string, Partial<MemoryRecord>, boolean]>([
  ['最近删除里的一条', { content: '原文' }, true],
  ['在用、含密钥的一条', { content: FAKE_SECRET.sk }, false],
])('彻底删除%s', (_name, partial, isArchived) => {
  it('都处理到了：不带「只做成一部分」', async () => {
    const { result, isLeft } = await deleted(partial, isArchived)
    expect(isLeft).toBe(false)
    expect(result).not.toHaveProperty('isPartial')
  })

  it('都处理到了：不记警告', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await deleted(partial, isArchived)
    expect(warn.mock.calls.map(c => String(c[0])).filter(m => m.includes('没处理到'))).toEqual([])
    warn.mockRestore()
  })

  it('一份快照读不出：记忆删掉了，报只做成一部分，没处理到的地方记一行警告', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { e, result, isLeft } = await deleted(partial, isArchived, breakSnapshot)
    const warned = warn.mock.calls.map(c => String(c[0])).filter(m => m.includes('没处理到'))
    warn.mockRestore()
    expect(isLeft).toBe(false)
    expect(result).toMatchObject({ memoryIds: ['mem_a'], isPartial: true })
    expect(warned).toHaveLength(1)
    expect(warned[0]).toContain('快照未能确认脱敏')
    expect(warned[0]).not.toContain(FAKE_SECRET.sk)
    expect((await e.snapshots.list()).flatMap(s => s.data.map(r => r.content))).toContain(partial.content)
  })

  it('待处理账本有一条读不出：记忆删掉了，报只做成一部分，记一行警告，读不出的那条留着', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { e, result, isLeft } = await deleted(partial, isArchived, breakLedger)
    const warned = warn.mock.calls.map(c => String(c[0])).filter(m => m.includes('彻底删除有地方没处理到'))
    warn.mockRestore()
    expect(isLeft).toBe(false)
    expect(result).toMatchObject({ memoryIds: ['mem_a'], isPartial: true })
    expect(warned).toEqual([expect.stringContaining('待处理账本有条目读不出')])
    expect((await e.decisions.list()).map(d => d.kind)).toEqual(['overflow'])
  })

  it('快照里有另一个项目的同 id 历史，那个项目读不到、分不清是谁的：原样留着，报只做成一部分', async () => {
    const { e, result, isLeft } = await deleted(partial, isArchived, breakOtherProject, w => w.store.create(record({ id: 'mem_a', ...partial, ...IN_OTHER })))
    expect(isLeft).toBe(false)
    expect(result).toMatchObject({ isPartial: true })
    expect((await e.snapshots.list()).flatMap(s => s.data).find(r => r.scope === 'workspace')).toMatchObject({ content: partial.content })
  })

  it('快照里有另一个项目的同 id 历史，那个项目的目录已经不在了、说不准搬去了哪里：同样留着、报只做成一部分', async () => {
    const { e, result } = await deleted(partial, isArchived, async (w) => {
      await rm((await w.store.scopeDirs({ kind: 'workspace', workspacePath: OTHER_WS }))[0]!, { recursive: true })
      return { restore: async () => {} }
    }, w => w.store.create(record({ id: 'mem_a', ...partial, ...IN_OTHER })))
    expect(result).toMatchObject({ isPartial: true })
    expect((await e.snapshots.list()).flatMap(s => s.data).find(r => r.scope === 'workspace')).toMatchObject({ content: partial.content })
  })

  it('一份快照改过文件名，按 id 改不到它：报只做成一部分', async () => {
    const { result } = await deleted(partial, isArchived, async (e) => {
      const { id } = (await e.snapshots.list())[0]!
      await copyFile(join(snapshotsDir(), `${id}.json`), join(snapshotsDir(), `${id} 2.json`))
      return { restore: async () => { expect(await readFile(join(snapshotsDir(), `${id} 2.json`), 'utf8')).toContain(partial.content) } }
    })
    expect(result).toMatchObject({ isPartial: true })
  })

  it('全局目录里有一个文件连内容都读不出，可能是同 id 的副本：报只做成一部分', async () => {
    const { result, isLeft } = await deleted(partial, isArchived, async e => failRead((await e.store.locate('mem_b', GLOBAL))!.filePath, Infinity), e => e.store.create(record({ id: 'mem_b', name: '另一条' })))
    expect(isLeft).toBe(false)
    expect(result).toMatchObject({ memoryIds: ['mem_a'], isPartial: true })
  })
})

it('最近删除里的一条彻底删除时，快照目录是断掉的链接：记忆删掉了，报只做成一部分', async () => {
  const { e, result, isLeft } = await deleted({ content: '原文' }, true, () => breakDirectory(snapshotsDir()))
  expect(isLeft).toBe(false)
  expect(result).toMatchObject({ memoryIds: ['mem_a'], isPartial: true })
  expect((await e.snapshots.list()).flatMap(s => s.data.map(r => r.content))).toEqual(['原文'])
})

describe('处理冲突时删掉含密钥的一方', () => {
  /** 留下 mem_a、彻底删除含密钥的 mem_b；mem_b 拍过一份快照。 */
  async function resolved(broken?: (e: Env) => Promise<ReadFault>) {
    const e = env()
    await seedPair(e)
    await e.store.put({ ...(await e.store.get('mem_b', GLOBAL))!, content: FAKE_SECRET.sk }, GLOBAL)
    const pair = [(await e.store.get('mem_a', GLOBAL))!, (await e.store.get('mem_b', GLOBAL))!]
    await e.snapshots.capture({ operation: 'manual', description: '拍过的', records: [pair[1]!] }, NOW - 1)
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '包管理器矛盾', workspaces: ['global', 'global'], fingerprint: conflictFingerprint(pair) }, 2)
    const fault = await broken?.(e)
    const result = ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left' }))
    expect(await e.store.get('mem_b', GLOBAL)).toBeUndefined()
    await fault?.restore()
    return { e, result }
  }

  it('都处理到了：不带「只做成一部分」', async () => {
    const { result } = await resolved()
    expect(result.isHardDeleted).toBe(true)
    expect(result).not.toHaveProperty('isPartial')
  })

  it('一份快照读不出：记忆删掉了，报只做成一部分', async () => {
    const { e, result } = await resolved(breakSnapshot)
    expect(result).toMatchObject({ isHardDeleted: true, isPartial: true })
    expect((await e.snapshots.list()).flatMap(s => s.data.map(r => r.content))).toContain(FAKE_SECRET.sk)
  })

  it('待处理账本有一条读不出：记忆删掉了，报只做成一部分', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { result } = await resolved(breakLedger)
    const warned = warn.mock.calls.map(c => String(c[0]))
    warn.mockRestore()
    expect(result).toMatchObject({ isHardDeleted: true, isPartial: true })
    expect(warned).toContainEqual(expect.stringContaining('待处理账本有条目读不出，指向记忆 mem_b 的条目可能没清掉'))
  })
})
