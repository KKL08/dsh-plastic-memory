import { describe, expect, it, vi } from 'vitest'
import { createReadStream } from 'node:fs'
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'
import { DREAM_SNAPSHOTS_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { tarEntries } from '../../src/storage/tar-stream.ts'
import { decodeFile } from '../../src/storage/frontmatter.ts'
import { memberKeys } from '../../src/topic-index.ts'
import { STATE_CHANGE_VERSION, type HistoryVersion } from '../../src/storage/history.ts'
import { RESTORE_PACK_FILE } from '../../src/governance/dream-snapshots.ts'
import type { ForgetResult } from '../../src/tools/forget.ts'
import { createForgetTool } from '../../src/tools/forget-tool.ts'
import { fakeExec } from '../helpers/exec.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { env, ok, root, SESSION_WS } from '../helpers/gui-command-env.ts'
import type { ViewWriter } from '../../src/gui/view-writer.ts'
import { record } from '../helpers/record.ts'
import { writeTopicIndex } from '../helpers/topic-fixture.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 彻底删除、密钥硬删之后清运行前包和还原前包里的原文：走界面命令和执行器，真实临时目录、真拍包。

const G: Scope = { kind: 'global' }
const W: Scope = { kind: 'workspace', workspacePath: SESSION_WS }
type Env = ReturnType<typeof env>

const world = (opts: Omit<Parameters<typeof env>[0], 'withDreams' | 'dreamSnapshots'> = {}) => env({ withDreams: true, dreamSnapshots: {}, ...opts })
const dirOf = (scope: Scope) => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update(scopeKey(scope)).digest('hex'))
const at = (scope: Scope) => (scope.kind === 'global' ? {} : { scope: 'workspace' as const, workspacePath: scope.workspacePath })
const versionOf = (r: MemoryRecord, versionId: string): HistoryVersion => ({ versionId, record: r, extras: {}, startedAt: r.createdAt, endedAt: r.updatedAt + 1, kind: STATE_CHANGE_VERSION, writes: [] })

/** 一个范围里的甲（带一个历史版本）、乙，都在主题「发版」里。 */
async function seed(e: Env, scope: Scope, extra: Partial<MemoryRecord> = {}) {
  for (const [id, name] of [['mem_a', '甲'], ['mem_b', '乙']] as const) {
    await e.store.create(record({ id, name, summary: `${name}的摘要`, content: `${name}的原文。`, ...at(scope), ...(id === 'mem_a' ? extra : {}) }))
  }
  const dir = (await e.store.scopeDirs(scope))[0]!
  const a = (await e.store.get('mem_a', scope))!
  await e.store.history.write({ dir, loc: scope.kind === 'global' ? { scope: 'global' } : { scope: 'workspace', workspacePath: scope.workspacePath } }, versionOf(a, '20261101T000000000Z'))
  await writeTopicIndex(dir, [{ name: '发版', members: ['mem_a', 'mem_b'] }])
}

/** 给这个范围拍一份运行前包（自成一串）和一份还原前包。 */
async function packs(e: Env, scope: Scope, runId = 'run_1') {
  const snaps = e.dreamSnapshots!
  await e.store.writeSection(() => snaps.begin(scope, runId, runId))
  await snaps.take(scope, runId)
  await e.store.packScope(scope, join(dirOf(scope), RESTORE_PACK_FILE))
}

/** 一份包里和这条记忆有关的东西：解析出这个 id 的记忆文件、它的历史版本、主题页里它的成员行（各按路径列出）。 */
async function traces(path: string, id: string): Promise<string[]> {
  const out: string[] = []
  for await (const entry of tarEntries(createReadStream(path).pipe(createGunzip()))) {
    const text = entry.data.toString('utf8')
    const decoded = decodeFile(text, { path: entry.path, loc: { scope: 'global' } })
    if (decoded.ok && decoded.record.id === id) out.push(`file:${entry.path}`)
    else if (entry.path.includes(`/.history/${id}/`)) out.push(`history:${entry.path}`)
    else if (entry.path.includes('/_index/') && memberKeys(text).includes(id)) out.push(`member:${entry.path}`)
  }
  return out
}
const packFiles = async (scope: Scope) => (await readdir(dirOf(scope))).filter(n => n.endsWith('.tgz')).sort()

describe('彻底删除后清包', () => {
  it('最近删除里的一条彻底删除：本范围的运行前包和还原前包里没有它的文件、历史版本和主题行，别的那条还在', async () => {
    const e = world()
    await seed(e, G)
    await packs(e, G)
    for (const name of await packFiles(G)) expect((await traces(join(dirOf(G), name), 'mem_a')).length).toBe(3)
    await e.store.softDelete({ id: 'mem_a' }, { at: G })
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G }))
    expect(await packFiles(G)).toEqual([RESTORE_PACK_FILE, 'run_1.tgz'])
    for (const name of await packFiles(G)) {
      expect(await traces(join(dirOf(G), name), 'mem_a')).toEqual([])
      expect((await traces(join(dirOf(G), name), 'mem_b')).length).toBe(2)
    }
  })

  it('在用的密钥条目彻底删除：包里没有它的原文', async () => {
    const e = world()
    await seed(e, G, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await packs(e, G)
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G }))
    for (const name of await packFiles(G)) {
      expect(await traces(join(dirOf(G), name), 'mem_a')).toEqual([])
      expect((await readFile(join(dirOf(G), name))).length).toBeGreaterThan(0)
    }
  })

  it('换了范围之后彻底删除：旧范围的包也清掉', async () => {
    const e = world()
    await seed(e, G)
    await packs(e, G)
    ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_a', workspacePath: SESSION_WS }))
    await packs(e, W, 'run_2')
    await e.store.softDelete({ id: 'mem_a' }, { at: W })
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: W }))
    for (const scope of [G, W]) {
      for (const name of await packFiles(scope)) expect(await traces(join(dirOf(scope), name), 'mem_a')).toEqual([])
    }
  })

  it('别的范围里同 id 的副本还在用：那个范围的包不动', async () => {
    const e = world()
    await seed(e, G)
    await seed(e, W)
    await packs(e, G)
    await packs(e, W, 'run_2')
    const before = await Promise.all((await packFiles(W)).map(name => readFile(join(dirOf(W), name))))
    await e.store.softDelete({ id: 'mem_a' }, { at: G })
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G }))
    for (const name of await packFiles(G)) expect(await traces(join(dirOf(G), name), 'mem_a')).toEqual([])
    expect(await Promise.all((await packFiles(W)).map(name => readFile(join(dirOf(W), name))))).toEqual(before)
  })

  it('有一份包读不出：删掉那份，别的包照清，彻底删除照常完成', async () => {
    const e = world()
    await seed(e, G)
    await packs(e, G)
    await writeFile(join(dirOf(G), 'run_1.tgz'), '读不出的包')
    await e.store.softDelete({ id: 'mem_a' }, { at: G })
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G }))
    expect(await e.store.copiesOf('mem_a')).toEqual([])
    expect(await packFiles(G)).toEqual([RESTORE_PACK_FILE])
    expect(await traces(join(dirOf(G), RESTORE_PACK_FILE), 'mem_a')).toEqual([])
  })

  it('裁决冲突删掉含高危密钥的败方：包里没有它的原文', async () => {
    const e = world()
    await seed(e, G, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await packs(e, G)
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_b', 'mem_a'], summary: '矛盾', workspaces: ['global', 'global'], fingerprint: 'fp-ba' }, 1)
    expect(ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left' })).isHardDeleted).toBe(true)
    for (const name of await packFiles(G)) expect(await traces(join(dirOf(G), name), 'mem_a')).toEqual([])
  })

  it('模型的 memory_forget 硬删了一条含密钥的记忆（没指明副本）：各范围包里的它都清掉，别的那条还在', async () => {
    const e = world()
    await seed(e, G)
    await seed(e, W, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await packs(e, G)
    await packs(e, W, 'run_2')
    const tool = createForgetTool({
      store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots: e.dreamSnapshots!, now: () => e.clock.now,
      host: { contextOf: async () => ({ workspacePath: SESSION_WS }) },
    })
    const result = await tool.execute({ ids: ['mem_a'], reason: '含密钥' }, fakeExec()) as unknown as ForgetResult
    expect(result.hardDeleted).toEqual(['mem_a'])
    for (const scope of [G, W]) {
      for (const name of await packFiles(scope)) {
        expect(await traces(join(dirOf(scope), name), 'mem_a')).toEqual([])
        expect((await traces(join(dirOf(scope), name), 'mem_b')).length).toBe(2)
      }
    }
  })

  it('memory_forget 没指明副本：本项目删掉的那条从包里清掉；另一个项目里同 id、还在用的那条，那个项目的包原样留着', async () => {
    const OTHER: Scope = { kind: 'workspace', workspacePath: '/proj/other' }
    const e = world()
    await seed(e, W, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await seed(e, OTHER)
    await packs(e, W)
    await packs(e, OTHER, 'run_2')
    const before = await Promise.all((await packFiles(OTHER)).map(name => readFile(join(dirOf(OTHER), name))))
    const tool = createForgetTool({
      store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots: e.dreamSnapshots!, now: () => e.clock.now,
      host: { contextOf: async () => ({ workspacePath: SESSION_WS }) },
    })
    const result = await tool.execute({ ids: ['mem_a'], reason: '含密钥' }, fakeExec()) as unknown as ForgetResult
    expect(result.hardDeleted).toEqual(['mem_a'])
    expect((await e.store.get('mem_a', OTHER))?.status).toBe('active')
    for (const name of await packFiles(W)) expect(await traces(join(dirOf(W), name), 'mem_a')).toEqual([])
    expect(await Promise.all((await packFiles(OTHER)).map(name => readFile(join(dirOf(OTHER), name))))).toEqual(before)
  })
})

describe('刚删掉这条的范围此刻读不全', () => {
  const OTHER: Scope = { kind: 'workspace', workspacePath: '/proj/other' }
  const entries: Array<[string, (e: Env) => Promise<void>]> = [
    ['模型的 memory_forget', async (e) => {
      const tool = createForgetTool({
        store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots: e.dreamSnapshots!, now: () => e.clock.now,
        host: { contextOf: async () => ({ workspacePath: SESSION_WS }) },
      })
      expect((await tool.execute({ ids: ['mem_a'], reason: '含密钥' }, fakeExec()) as unknown as ForgetResult).hardDeleted).toEqual(['mem_a'])
    }],
    ['界面上彻底删除', async (e) => { ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: W })) }],
    ['裁决冲突删掉含高危密钥的败方', async (e) => {
      const { entry } = await e.decisions.upsert({ memoryIds: ['mem_b', 'mem_a'], summary: '矛盾', workspaces: [SESSION_WS, SESSION_WS], fingerprint: 'fp-ba' }, 1)
      expect(ok(await e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left' })).isHardDeleted).toBe(true)
    }],
  ]
  it('模型的 memory_forget 连带删掉了全局那份同 id 的副本、全局此刻读不全：全局的包照样清掉', async () => {
    const e = world()
    await seed(e, G)
    await seed(e, W, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await packs(e, G)
    await packs(e, W, 'run_2')
    await writeFile(join((await e.store.scopeDirs(G))[0]!, '坏.md'), '没有 frontmatter')
    await entries[0]![1](e)
    expect(await e.store.copiesOf('mem_a')).toEqual([])
    for (const scope of [G, W]) {
      for (const name of await packFiles(scope)) expect(await traces(join(dirOf(scope), name), 'mem_a')).toEqual([])
    }
  })

  it('实际删掉副本的范围（本项目、连带删掉的全局）不为判「找不到」整读一遍', async () => {
    const e = world()
    await seed(e, G)
    await seed(e, W, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await seed(e, OTHER)
    for (const [scope, run] of [[G, 'run_1'], [W, 'run_2'], [OTHER, 'run_3']] as const) await packs(e, scope, run)
    const read = vi.spyOn(e.store, 'readRaw')
    await entries[0]![1](e)
    expect(read.mock.calls).toEqual([])
    for (const scope of [G, W]) {
      for (const name of await packFiles(scope)) expect(await traces(join(dirOf(scope), name), 'mem_a')).toEqual([])
    }
  })

  it('最近删除里的一条彻底删除、这个范围有读不出的记忆文件：它的包照样清掉', async () => {
    const e = world()
    await seed(e, W)
    await packs(e, W)
    await writeFile(join((await e.store.scopeDirs(W))[0]!, '坏.md'), '没有 frontmatter')
    await e.store.softDelete({ id: 'mem_a' }, { at: W })
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: W }))
    for (const name of await packFiles(W)) expect(await traces(join(dirOf(W), name), 'mem_a')).toEqual([])
  })

  for (const [what, remove] of entries) {
    it(`${what}：这个范围有读不出的记忆文件，它的包照样清掉；另一个项目里同 id、还在用的那条，那个项目的包原样留着`, async () => {
      const e = world()
      await seed(e, W, { content: `甲的原文 ${FAKE_SECRET.sk}` })
      await seed(e, OTHER)
      await packs(e, W)
      await packs(e, OTHER, 'run_2')
      await writeFile(join((await e.store.scopeDirs(W))[0]!, '坏.md'), '没有 frontmatter')
      const before = await Promise.all((await packFiles(OTHER)).map(name => readFile(join(dirOf(OTHER), name))))
      await remove(e)
      expect((await e.store.get('mem_a', OTHER))?.status).toBe('active')
      for (const name of await packFiles(W)) expect(await traces(join(dirOf(W), name), 'mem_a')).toEqual([])
      expect(await Promise.all((await packFiles(OTHER)).map(name => readFile(join(dirOf(OTHER), name))))).toEqual(before)
    })
  }
})

describe('清包失败', () => {
  /** 记下告警和视图重写的次数。 */
  const watching = () => {
    const warns: string[] = []
    const views = { value: 0 }
    const log = { info() {}, warn(message: string) { warns.push(message) }, error() {}, debug() {} }
    const wrapViews = (writer: ViewWriter) => ({
      request: (...a: Parameters<ViewWriter['request']>) => { views.value++; return writer.request(...a) },
      rewriteAll: () => { views.value++; return writer.rewriteAll() },
      collectViews: () => writer.collectViews(),
      requestCheckups: () => writer.requestCheckups(),
    })
    return { warns, views, log, wrapViews }
  }
  const packWarns = (warns: readonly string[]) => warns.filter(m => m.includes('这份快照包里的原文这次没清成'))

  /** 把 path 的权限改成 mode 做完 fn，再改回 back。 */
  async function withMode<T>(path: string, mode: number, back: number, fn: () => Promise<T>): Promise<T> {
    await chmod(path, mode)
    try {
      return await fn()
    } finally {
      await chmod(path, back)
    }
  }
  /** 快照目录只读：清包写不进临时文件。 */
  const readOnly = <T>(scope: Scope, fn: () => Promise<T>) => withMode(dirOf(scope), 0o555, 0o755, fn)

  it.skipIf(!canDenyAccess)('界面上彻底删除、清包写不进去：删除照常报成功，视图照常重写，每份包各写一条告警', async () => {
    const w = watching()
    const e = world({ log: w.log, wrapViews: w.wrapViews })
    await seed(e, G)
    await packs(e, G)
    await e.store.softDelete({ id: 'mem_a' }, { at: G })
    const before = w.views.value
    ok(await readOnly(G, () => e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G })))
    expect(await e.store.copiesOf('mem_a')).toEqual([])
    expect(w.views.value).toBeGreaterThan(before)
    expect(packWarns(w.warns)).toHaveLength(2)
  })

  it.skipIf(!canDenyAccess)('裁决删掉含高危密钥的败方、清包写不进去：裁决照常报成功，每份包各写一条告警', async () => {
    const w = watching()
    const e = world({ log: w.log })
    await seed(e, G, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await packs(e, G)
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_b', 'mem_a'], summary: '矛盾', workspaces: ['global', 'global'], fingerprint: 'fp-ba' }, 1)
    expect(ok(await readOnly(G, () => e.run({ cmd: 'resolve', decisionId: entry.id, verdict: 'keep-left' }))).isHardDeleted).toBe(true)
    expect(packWarns(w.warns)).toHaveLength(2)
  })

  it.skipIf(!canDenyAccess)('memory_forget 硬删、一个范围的包清不成：照常返回硬删结果，告警，别的范围的包照清', async () => {
    const w = watching()
    const e = world({ log: w.log })
    await seed(e, G, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await seed(e, W, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await packs(e, G)
    await packs(e, W, 'run_2')
    const tool = createForgetTool({
      store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots: e.dreamSnapshots!, log: w.log, now: () => e.clock.now,
      host: { contextOf: async () => ({ workspacePath: SESSION_WS }) },
    })
    const result = await readOnly(G, () => tool.execute({ ids: ['mem_a'], reason: '含密钥' }, fakeExec())) as unknown as ForgetResult
    expect(result.hardDeleted).toEqual(['mem_a'])
    expect(packWarns(w.warns)).toHaveLength(2)
    for (const name of await packFiles(W)) expect(await traces(join(dirOf(W), name), 'mem_a')).toEqual([])
  })

  it('一份包没有读权限（文件系统层面读不出）：这份不删、原样留着，告警，同范围的别的包照清', async () => {
    const w = watching()
    const e = world({ log: w.log })
    await seed(e, G)
    await packs(e, G)
    // 按文件名排在前面的那份读不出：后面那份照清
    const locked = join(dirOf(G), RESTORE_PACK_FILE)
    const bytes = await readFile(locked)
    await e.store.softDelete({ id: 'mem_a' }, { at: G })
    ok(await withMode(locked, 0o000, 0o644, () => e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G })))
    expect(await packFiles(G)).toEqual([RESTORE_PACK_FILE, 'run_1.tgz'])
    expect(await readFile(locked)).toEqual(bytes)
    expect(await traces(join(dirOf(G), 'run_1.tgz'), 'mem_a')).toEqual([])
    expect(packWarns(w.warns)).toHaveLength(1)
  })

  it('一个范围的还原记录读不出、也没有说明：那个范围这次不清并告警，别的范围照清', async () => {
    const w = watching()
    const e = world({ log: w.log })
    await seed(e, G)
    await seed(e, W)
    await packs(e, W, 'run_2')
    await mkdir(dirOf(G), { recursive: true })
    await writeFile(join(dirOf(G), 'restore.json'), '{坏的')
    const tool = createForgetTool({
      store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots: e.dreamSnapshots!, log: w.log, now: () => e.clock.now,
      host: { contextOf: async () => ({ workspacePath: SESSION_WS }) },
    })
    await e.store.update({ id: 'mem_a', workspacePath: SESSION_WS }, r => ({ ...r, content: `甲的原文 ${FAKE_SECRET.sk}` }), W)
    const result = await tool.execute({ ids: ['mem_a'], reason: '含密钥' }, fakeExec()) as unknown as ForgetResult
    expect(result.hardDeleted).toContain('mem_a')
    expect(w.warns.filter(m => m.includes('认不出这个快照目录属于哪个范围'))).toHaveLength(1)
    for (const name of await packFiles(W)) expect(await traces(join(dirOf(W), name), 'mem_a')).toEqual([])
  })

  it('实际删掉了副本的范围、唯一的说明读不出（也没有还原记录）：这个范围的包照样清掉', async () => {
    const e = world()
    await seed(e, G, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    const snaps = e.dreamSnapshots!
    await e.store.writeSection(() => snaps.begin(G, 'run_1', 'run_1'))
    await snaps.take(G, 'run_1')
    await writeFile(join(dirOf(G), 'run_1.json'), '{')
    expect(await traces(join(dirOf(G), 'run_1.tgz'), 'mem_a')).not.toEqual([])
    ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G }))
    expect(await e.store.get('mem_a', G)).toBeUndefined()
    expect(await traces(join(dirOf(G), 'run_1.tgz'), 'mem_a')).toEqual([])
  })

  it.skipIf(!canDenyAccess)('一个范围的快照目录列不出：那个范围这次不清并告警，别的范围照清', async () => {
    const w = watching()
    const e = world({ log: w.log })
    await seed(e, G, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await seed(e, W, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await packs(e, G)
    await packs(e, W, 'run_2')
    const tool = createForgetTool({
      store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots: e.dreamSnapshots!, log: w.log, now: () => e.clock.now,
      host: { contextOf: async () => ({ workspacePath: SESSION_WS }) },
    })
    const result = await withMode(dirOf(G), 0o000, 0o755, () => tool.execute({ ids: ['mem_a'], reason: '含密钥' }, fakeExec())) as unknown as ForgetResult
    expect(result.hardDeleted).toEqual(['mem_a'])
    expect(w.warns.filter(m => m.includes('认不出这个快照目录属于哪个范围'))).toHaveLength(1)
    for (const name of await packFiles(W)) expect(await traces(join(dirOf(W), name), 'mem_a')).toEqual([])
  })

  it.skipIf(!canDenyAccess)('一个范围的快照目录在找到范围之后才变得列不出：那个范围这次不清并告警，接着清别的范围', async () => {
    const w = watching()
    const e = world({ log: w.log })
    await seed(e, G, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await seed(e, W, { content: `甲的原文 ${FAKE_SECRET.sk}` })
    await packs(e, G)
    await packs(e, W, 'run_2')
    const snaps = e.dreamSnapshots!
    // 清全局那个范围的包之前，它的目录正好变得列不出（列范围时还好好的）：各个方法都交给真的运行前快照，只在文件系统这一层制造故障
    const dreamSnapshots = {
      packScopes: (known?: readonly Scope[]) => snaps.packScopes(known),
      packsWith: (scope: Scope, ids: ReadonlySet<string>) => snaps.packsWith(scope, ids),
      purge: (scope: Scope, ids: ReadonlySet<string>) => scope.kind === 'global' ? withMode(dirOf(G), 0o000, 0o755, () => snaps.purge(scope, ids)) : snaps.purge(scope, ids),
    }
    const tool = createForgetTool({
      store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots, log: w.log, now: () => e.clock.now,
      host: { contextOf: async () => ({ workspacePath: SESSION_WS }) },
    })
    const result = await tool.execute({ ids: ['mem_a'], reason: '含密钥' }, fakeExec()) as unknown as ForgetResult
    expect(result.hardDeleted).toEqual(['mem_a'])
    expect(w.warns.filter(m => m.includes('这个范围的记忆梦境快照包这次没清'))).toHaveLength(1)
    for (const name of await packFiles(W)) expect(await traces(join(dirOf(W), name), 'mem_a')).toEqual([])
  })

  it.skipIf(!canDenyAccess)('快照目录整个列不出：删除照常报成功，写一条告警', async () => {
    const w = watching()
    const e = world({ log: w.log })
    await seed(e, G)
    await packs(e, G)
    await e.store.softDelete({ id: 'mem_a' }, { at: G })
    const snapshots = join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR)
    ok(await withMode(snapshots, 0o000, 0o755, () => e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: G })))
    expect(await e.store.copiesOf('mem_a')).toEqual([])
    expect(w.warns.filter(m => m.includes('记忆梦境快照包里的原文没清成'))).toHaveLength(1)
  })
})
