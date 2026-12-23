import { describe, expect, it } from 'vitest'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { isCompleteRead } from '../../src/storage/table.ts'
import type { SnapshotRecord } from '../../src/governance/schema.ts'
import { copyHistory, locateCopy } from '../../src/tools/workspace-gate.ts'
import { scopeAt } from '../../src/scope.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { NOW, SESSION_WS, OTHER_WS, root, env, ok } from '../helpers/gui-command-env.ts'

// 在项目 P 里彻底删除 mem_a 时，项目 Q 名下同 id 那份的快照算不算这条记忆的历史：
// 定位不到时把 Q 整读一次要证据，Q 在目录清单里、读全了、含归档都没有这个 id 才算历史；其余说不准，
// 快照记录原样留着，含不含密钥都一样。经真实命令处理器、真实文件表和侧表。

type Env = ReturnType<typeof env>
const P = scopeAt(SESSION_WS)
const Q = scopeAt(OTHER_WS)
const own = { kind: 'workspace', workspacePath: SESSION_WS } as const
const qDir = () => join(root, workspaceDirName(OTHER_WS))
/** 疑似级（suspected）密钥：确定是历史时，两级都认的实现才会脱敏它。 */
const SUSPECTED = 'password: TESTONLY99'
const BROKEN_YAML = '---\nname: [\n---\n\n坏掉的手改\n'

/**
 * 两个入口：最近删除里的一条彻底删除（P 先软删，历史整条抹掉），在用的密钥记忆彻底删除（P 含高危密钥，历史脱敏）。
 * 两个入口都带 layer，走按副本的那条路。
 */
const ENTRANCES = ['最近删除彻底删除', '在用密钥彻底删除'] as const
type Entrance = typeof ENTRANCES[number]

async function seedP(e: Env, entrance: Entrance) {
  const content = entrance === '在用密钥彻底删除' ? `token ${FAKE_SECRET.sk}` : '普通内容'
  await e.store.create(record({ id: 'mem_a', name: 'P 那份', content, scope: 'workspace', workspacePath: SESSION_WS }))
  if (entrance === '最近删除彻底删除') ok(await e.run({ cmd: 'forget', memoryId: 'mem_a', layer: own }))
}

async function hardDeleteP(e: Env) {
  ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: own }))
  expect(await locateCopy(e.store, 'mem_a', P)).toBeUndefined()
}

/** Q 的 mem_a 建好并拍两份快照：一份原样、一份更早的版本含疑似级密钥。返回两条快照记录（按此顺序）。 */
async function seedQWithSnapshots(e: Env): Promise<{ plain: SnapshotRecord; secret: SnapshotRecord; snapshotIds: string[] }> {
  await e.store.create(record({ id: 'mem_q_other', name: 'Q 的别的记忆', scope: 'workspace', workspacePath: OTHER_WS }))
  await e.store.create(record({ id: 'mem_a', name: 'Q 那份', content: 'Q 的正文', scope: 'workspace', workspacePath: OTHER_WS }))
  const plain = (await locateCopy(e.store, 'mem_a', Q))!
  const secret: SnapshotRecord = { ...plain, content: SUSPECTED, updatedAt: plain.updatedAt - 1 }
  const older = await e.snapshots.capture({ operation: 'manual', description: 'Q 的旧版本', records: [secret] }, NOW - 2)
  const newer = await e.snapshots.capture({ operation: 'manual', description: 'Q 的现版本', records: [plain] }, NOW - 1)
  return { plain, secret, snapshotIds: [older.id, newer.id] }
}

const qFilePath = async (e: Env) => (await e.store.locate('mem_a', { workspacePath: OTHER_WS }))!.filePath

/** 快照里记在 Q 名下的 mem_a，按 updatedAt 升序（含密钥的旧版本在前）。 */
const qSnapshotRecords = async (e: Env) => (await e.snapshots.list())
  .flatMap(s => s.data.filter(r => r.id === 'mem_a' && r.workspacePath === OTHER_WS))
  .sort((a, b) => a.updatedAt - b.updatedAt)

const expectRedacted = (r: SnapshotRecord | undefined) => {
  expect(r?.redacted).toBe(true)
  expect(JSON.stringify(r)).not.toContain('TESTONLY99')
}

/** 两份 Q 快照都按「确定是历史」处理之后的样子：最近删除入口整条抹掉，在用密钥入口脱敏。 */
async function expectTreatedAsHistory(e: Env, entrance: Entrance) {
  const left = await qSnapshotRecords(e)
  if (entrance === '最近删除彻底删除') expect(left).toEqual([])
  else {
    expect(left).toHaveLength(2)
    for (const r of left) expectRedacted(r)
  }
}

/** 说不准时：两份都原样留着（含疑似密钥的那份也不脱敏），哪个入口都不整条抹掉。 */
async function expectUncertainKept(e: Env, seeded: { plain: SnapshotRecord; secret: SnapshotRecord }) {
  expect(await qSnapshotRecords(e)).toEqual([seeded.secret, seeded.plain])
}

describe('别的项目那份读不出：快照按说不准处理', () => {
  it('最近删除里彻底删除 P：Q 的文件解析不了，Q 的快照原样留着，修好 Q 后照常读得到', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: 'P 那份', scope: 'workspace', workspacePath: SESSION_WS }))
    await e.store.create(record({ id: 'mem_a', name: 'Q 那份', content: 'Q 的正文', scope: 'workspace', workspacePath: OTHER_WS }))
    const q = (await locateCopy(e.store, 'mem_a', Q))!
    await e.snapshots.capture({ operation: 'manual', description: 'Q 的快照', records: [q] }, NOW - 1)
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_a', layer: own }))
    const path = await qFilePath(e)
    const original = await readFile(path, 'utf8')
    await writeFile(path, BROKEN_YAML)
    expect(await locateCopy(e.store, 'mem_a', Q)).toBeUndefined()

    await hardDeleteP(e)
    expect(await qSnapshotRecords(e)).toEqual([q])

    await writeFile(path, original)
    expect(await locateCopy(e.store, 'mem_a', Q)).toMatchObject({ name: 'Q 那份', content: 'Q 的正文', status: 'active' })
  })

  it('在用的含密钥 P 带 layer 彻底删除：Q 普通且读不出，Q 的快照记录不被脱敏', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: 'P 那份', content: `token ${FAKE_SECRET.sk}`, scope: 'workspace', workspacePath: SESSION_WS }))
    await e.store.create(record({ id: 'mem_a', name: 'Q 那份', content: 'Q 的正文', scope: 'workspace', workspacePath: OTHER_WS }))
    const q = (await locateCopy(e.store, 'mem_a', Q))!
    await e.snapshots.capture({ operation: 'manual', description: 'Q 的快照', records: [q] }, NOW - 1)
    await writeFile(await qFilePath(e), BROKEN_YAML)

    await hardDeleteP(e)
    expect(await qSnapshotRecords(e)).toEqual([q])
  })

  it.each(ENTRANCES)('%s：Q 读不出，Q 的两份快照都原样留着，含疑似密钥的那份也不脱敏、不整条抹掉', async (entrance) => {
    const e = env()
    const seeded = await seedQWithSnapshots(e)
    await seedP(e, entrance)
    await writeFile(await qFilePath(e), BROKEN_YAML)

    await hardDeleteP(e)
    expect(await qSnapshotRecords(e)).toHaveLength(2)
    await expectUncertainKept(e, seeded)
  })

  it.each(ENTRANCES)('%s：Q 项目缺 .workspace 标记，Q 名下的快照原样留着，含密钥的也不脱敏', async (entrance) => {
    const e = env()
    const seeded = await seedQWithSnapshots(e)
    await seedP(e, entrance)
    await rm(join(qDir(), WORKSPACE_MARKER))
    expect(await locateCopy(e.store, 'mem_a', Q)).toBeUndefined()

    await hardDeleteP(e)
    await expectUncertainKept(e, seeded)
  })
})

describe('别的项目那份读得出，或确定已不在', () => {
  it.each(ENTRANCES)('%s：Q 读得出、有这个 id，Q 的快照都不动', async (entrance) => {
    const e = env()
    const seeded = await seedQWithSnapshots(e)
    await seedP(e, entrance)

    await hardDeleteP(e)
    expect(await qSnapshotRecords(e)).toEqual([seeded.secret, seeded.plain])
  })

  it.each(ENTRANCES)('%s：Q 读全了、已没有这个 id，Q 名下的快照照旧算这条记忆的历史', async (entrance) => {
    const e = env()
    await seedQWithSnapshots(e)
    await rm(await qFilePath(e))
    await seedP(e, entrance)

    await hardDeleteP(e)
    await expectTreatedAsHistory(e, entrance)
  })

  it.each(ENTRANCES)('%s：Q 另有一个无关的坏文件、Q 的 mem_a 读得出，Q 的快照都留着（含密钥的也不脱敏）', async (entrance) => {
    const e = env()
    const seeded = await seedQWithSnapshots(e)
    await seedP(e, entrance)
    await writeFile(join(qDir(), 'broken.md'), BROKEN_YAML)

    await hardDeleteP(e)
    expect(await qSnapshotRecords(e)).toEqual([seeded.secret, seeded.plain])
  })

  it.each(ENTRANCES)('%s：Q 已没有 mem_a，Q 另有一个带保留键、读得出的文件，Q 名下的快照照样按历史清掉', async (entrance) => {
    const e = env()
    await seedQWithSnapshots(e)
    await rm(await qFilePath(e))
    const reserved = encodeRecord(record({ id: 'mem_reserved', name: '手写保留键', scope: 'workspace', workspacePath: OTHER_WS }), {})
      .replace(/^---\n/, '---\nworkspacePath: /elsewhere\n')
    await writeFile(join(qDir(), 'reserved.md'), reserved)
    const read = await e.store.readRaw(Q, { includeArchive: true })
    expect(read.directoryNotes.map(n => n.code)).toContain('reserved-keys')
    expect(isCompleteRead(read)).toBe(true)
    await seedP(e, entrance)

    await hardDeleteP(e)
    await expectTreatedAsHistory(e, entrance)
  })

  it.each(ENTRANCES)('%s：Q 已没有 mem_a，Q 另有一个无关的坏文件，Q 名下的快照原样留着，含密钥的也不脱敏', async (entrance) => {
    const e = env()
    const seeded = await seedQWithSnapshots(e)
    await rm(await qFilePath(e))
    await writeFile(join(qDir(), 'broken.md'), BROKEN_YAML)
    await seedP(e, entrance)

    await hardDeleteP(e)
    await expectUncertainKept(e, seeded)
  })
})

describe('依赖 Q 那份快照的账本条目', () => {
  const settleOn = async (e: Env, snapshotId: string) =>
    (await e.decisions.addSettled({ kind: 'rewrite', memoryIds: ['mem_a'], summary: 'Q 改写过', workspaces: [OTHER_WS], fingerprint: `fp-${snapshotId}` }, 'rewritten', NOW - 1, { snapshotId })).id
  const settledIds = async (e: Env) => (await e.decisions.listSettled()).map(d => d.id).sort()

  it('最近删除里彻底删除 P 之后：Q 读不出、快照不含密钥，依赖这份快照的条目还在', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: 'Q 那份', scope: 'workspace', workspacePath: OTHER_WS }))
    const q = (await locateCopy(e.store, 'mem_a', Q))!
    const snap = await e.snapshots.capture({ operation: 'pre-update', description: 'Q 改写前', records: [q] }, NOW - 1)
    const entryId = await settleOn(e, snap.id)
    await seedP(e, '最近删除彻底删除')
    await writeFile(await qFilePath(e), BROKEN_YAML)

    await hardDeleteP(e)
    expect(await settledIds(e)).toEqual([entryId])
  })

  it('最近删除里彻底删除 P、Q 读不出、快照有含密钥的一份之后：说不准的快照原样留着，依赖它的条目还在', async () => {
    const e = env()
    const seeded = await seedQWithSnapshots(e)
    const entryIds = [await settleOn(e, seeded.snapshotIds[0]!), await settleOn(e, seeded.snapshotIds[1]!)].sort()
    await seedP(e, '最近删除彻底删除')
    await writeFile(await qFilePath(e), BROKEN_YAML)

    await hardDeleteP(e)
    await expectUncertainKept(e, seeded)
    expect(await settledIds(e)).toEqual(entryIds)
  })
})

describe('copyHistory 直接判：锁内没见过的键、Q 那份整读出来记在别的项目名下、整读出错', () => {
  const MOVED_WS = '/tmp/pm-cmd-moved'
  const THIRD_WS = '/tmp/pm-cmd-third'
  const ids = new Set(['mem_a'])
  /** Q 名下的 mem_a 快照记录：一份不含密钥、一份含疑似级密钥。 */
  const qVersions = (q: SnapshotRecord) => ({ plain: q, secret: { ...q, content: SUSPECTED, updatedAt: q.updatedAt - 1 } })

  it('证据读完之后才出现的「作用域 + id」（别的项目名下的同 id 记录）算历史，不算说不准', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: 'Q 那份', scope: 'workspace', workspacePath: OTHER_WS }))
    const q = (await locateCopy(e.store, 'mem_a', Q))!
    const isHistory = await copyHistory(e.store, [q], ids, P)
    const unseen: SnapshotRecord = { ...q, workspacePath: THIRD_WS, content: SUSPECTED }

    expect(isHistory(unseen)).toBe(true)
    expect(isHistory(q)).toBe(false)
  })

  it('Q 读全了、有这个 id，但整读出来记在别的项目名下，按说不准处理：两份都不算历史', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: 'Q 那份', scope: 'workspace', workspacePath: OTHER_WS }))
    const { plain, secret } = qVersions((await locateCopy(e.store, 'mem_a', Q))!)
    // 存储边界的桩：定位之后、整读当中 Q 的目录标记被改到 MOVED_WS 名下，按 id 定位落空，整读出来的记录记在 MOVED_WS 名下
    const store: Parameters<typeof copyHistory>[0] = {
      get: async () => undefined,
      listWorkspaceDirs: () => e.store.listWorkspaceDirs(),
      readRaw: async (scope, opts) => {
        const raw = await e.store.readRaw(scope, opts)
        return { ...raw, records: raw.records.map(l => ({ ...l, record: { ...l.record, workspacePath: MOVED_WS } })) }
      },
    }
    const read = await store.readRaw(Q, { includeArchive: true })
    expect(isCompleteRead(read)).toBe(true)
    expect(read.records.map(l => l.record.id)).toContain('mem_a')

    const isHistory = await copyHistory(store, [secret, plain], ids, P)
    expect([isHistory(plain), isHistory(secret)]).toEqual([false, false])
  })

  it('整读 Q 抛错：按说不准处理，含不含密钥的两份都不算历史', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', name: 'Q 那份', scope: 'workspace', workspacePath: OTHER_WS }))
    const { plain, secret } = qVersions((await locateCopy(e.store, 'mem_a', Q))!)
    await rm(await qFilePath(e))
    expect(await locateCopy(e.store, 'mem_a', Q)).toBeUndefined()
    const store: Parameters<typeof copyHistory>[0] = {
      get: (...args) => e.store.get(...args),
      listWorkspaceDirs: () => e.store.listWorkspaceDirs(),
      readRaw: async () => { throw new Error('EIO: 整读失败') },
    }

    const isHistory = await copyHistory(store, [secret, plain], ids, P)
    expect([isHistory(plain), isHistory(secret)]).toEqual([false, false])
  })
})
