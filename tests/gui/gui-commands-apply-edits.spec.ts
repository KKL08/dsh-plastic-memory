import { describe, expect, it } from 'vitest'
import { readFile, writeFile } from 'node:fs/promises'
import type { PendingTable } from '../../src/governance/decisions.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import { deletedViewSchema, libraryViewSchema, type MemoryCommand, type MemoryCommandResult } from '../../src/gui/contract.ts'
import { scopeAt, type Scope } from '../../src/scope.ts'
import { basisOf } from '../../src/governance/changeset.ts'
import { settledAt, usableDates } from '../../src/governance/memory-timeline.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { locateCopy } from '../../src/tools/workspace-gate.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { NOW, SESSION_WS, OTHER_WS, env, ok, err, allEntries } from '../helpers/gui-command-env.ts'
import { memoryText } from '../helpers/memory-text.ts'
import { wsScope, refOf } from '../helpers/gui-command-edits.ts'

describe('apply-edits（整理所选：应用全部）', () => {
  const LATER = NOW + 1000
  type ApplyCommand = Extract<MemoryCommand, { cmd: 'apply-edits' }>
  type Ref = { memoryId: string; layer: Scope; base: { updatedAt: number; digest: string } }
  const SEED = [
    { id: 'mem_p', name: '格式化用 prettier', content: '代码格式化统一用 prettier。' },
    { id: 'mem_c', name: '提交前检查', content: '提交前依次跑 pnpm lint && prettier --write .' },
    { id: 'mem_e', name: '编辑器设置', content: 'VS Code 装 prettier 扩展。' },
    { id: 'mem_b', name: '格式化改用 biome', content: '11 月起格式化改用 biome。' },
  ] as const

  async function seed(e: ReturnType<typeof env>, workspacePath = SESSION_WS) {
    for (const m of SEED) await e.store.create(record({ ...m, tags: ['格式化'], scope: 'workspace', workspacePath }))
  }
  const edit = async (e: ReturnType<typeof env>, id: string, fields: object = {}, layer?: Scope) =>
    ({ kind: 'edit' as const, ...await refOf(e, id, layer), content: `${id} 改写后`, name: `${id} 新名`, summary: `${id} 新摘要`, tags: ['biome'], ...fields })
  const forget = async (e: ReturnType<typeof env>, id: string, into?: string, layer?: Scope) =>
    ({ kind: 'forget' as const, ...await refOf(e, id, layer), ...(into !== undefined ? { into } : {}) })
  const apply = (e: ReturnType<typeof env>, fields: Omit<ApplyCommand, 'cmd'>) => e.run({ cmd: 'apply-edits', ...fields })
  const files = async (e: ReturnType<typeof env>, workspacePath = SESSION_WS) =>
    Promise.all(SEED.map(async m => { const at = await e.store.locate(m.id, scopeAt(workspacePath)); return at === undefined ? undefined : [at.filePath, await memoryText(at.filePath)] }))
  const statusOf = async (e: ReturnType<typeof env>, id: string) => (await locateCopy(e.store, id, wsScope))?.status

  it('界面改过的内容算改的那一刻，梦境接着整理后，时间不变，旧的事实时间仍不能比先后', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_c', scope: 'workspace', workspacePath: SESSION_WS, content: '保留 30 天', factTime: '2020-01' }))
    const now = async () => (await locateCopy(e.store, 'mem_c', wsScope))!
    e.clock.now = LATER
    ok(await apply(e, { ops: [await edit(e, 'mem_c', { content: '保留 15 天' })], keep: [] }))
    const time = { from: LATER, to: LATER, isGui: true }
    expect(settledAt(await now())).toEqual(time)
    expect(usableDates(await now())).toEqual({})

    const read = await now()
    await e.decisions.addChangeRun('run', { kind: 'edit', summary: '补原因', workspaces: [SESSION_WS], memoryIds: [] }, 'batch-edited', LATER + 1)
    const result = await applyChangeset([{ id: 'reason', kind: 'edit', scopeKey: SESSION_WS, memoryId: read.id, basis: [basisOf(read)],
      expect: { content: read.content }, patch: { content: '保留 15 天，因为磁盘不够' } }],
    { entryId: 'run', by: 'dreams', at: LATER + 1000, isSecretChecked: true }, e)
    expect(result.outcomes[0]?.kind).toBe('applied')
    expect((await now()).updatedAt).toBe(LATER + 1000)
    expect(settledAt(await now())).toEqual(time)
    expect(usableDates(await now())).toEqual({})
  })

  it('混合批次：按计划顺序逐项写，每项各拍一份改前快照，删除项进最近删除并清掉指向它们的账本条目，记一条带逐项回执的 batch-edited', async () => {
    const e = env()
    await seed(e)
    const stale = await e.decisions.upsert({ memoryIds: ['mem_p', 'mem_x'], summary: '旧冲突', fingerprint: 'fp' }, 1)
    const command = { ops: [await forget(e, 'mem_p', 'mem_c'), await edit(e, 'mem_c'), await edit(e, 'mem_e'), await forget(e, 'mem_b', 'mem_k')], keep: [] as Ref[] }
    // 承接到 keep 的删除：被承接的那条只核对版本，不写
    await e.store.create(record({ id: 'mem_k', name: '承接', content: '只核对', scope: 'workspace', workspacePath: SESSION_WS }))
    command.keep.push(await refOf(e, 'mem_k'))
    const keptFile = await readFile((await e.store.locate('mem_k', scopeAt(SESSION_WS)))!.filePath, 'utf8')
    e.clock.now = LATER
    const body = ok(await apply(e, command))

    expect(body.memoryIds).toEqual(['mem_p', 'mem_c', 'mem_e', 'mem_b'])
    const after = async (id: string) => (await locateCopy(e.store, id, wsScope))!
    expect(await after('mem_c')).toMatchObject({ status: 'active', content: 'mem_c 改写后', name: 'mem_c 新名', summary: 'mem_c 新摘要', tags: ['biome'], updatedAt: LATER, lastConfirmedAt: LATER })
    expect(await after('mem_e')).toMatchObject({ status: 'active', content: 'mem_e 改写后' })
    expect([(await after('mem_p')).status, (await after('mem_b')).status]).toEqual(['deleted', 'deleted'])
    expect([(await after('mem_p')).deletedAt, (await after('mem_p')).content]).toEqual([LATER, '代码格式化统一用 prettier。'])
    // 删除项的承接记成去向：改写项和只核对的那条都可以承接
    expect([(await after('mem_p')).mergedInto, (await after('mem_b')).mergedInto]).toEqual([{ id: 'mem_c', scopeKey: SESSION_WS, as: 'merge' }, { id: 'mem_k', scopeKey: SESSION_WS, as: 'merge' }])
    expect(await readFile((await e.store.locate('mem_k', scopeAt(SESSION_WS)))!.filePath, 'utf8')).toBe(keptFile)
    expect(deletedViewSchema.parse(await e.readView('deleted')).items.map(i => i.memory.id).sort()).toEqual(['mem_b', 'mem_p'])

    const snaps = await e.snapshots.list()
    expect(snaps.map(s => [s.operation, s.memoryIds]).sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual([
      ['pre-forget', ['mem_b']], ['pre-update', ['mem_c']], ['pre-update', ['mem_e']], ['pre-forget', ['mem_p']],
    ])
    expect(snaps.find(s => s.memoryIds.includes('mem_c'))!.data[0]?.content).toBe('提交前依次跑 pnpm lint && prettier --write .')
    // 结果里带的是第一项的快照
    expect(snaps.find(s => s.memoryIds.includes('mem_p'))!.id).toBe(body.snapshotId)

    const entries = await allEntries(e)
    expect(entries.map(d => d.id)).toEqual([body.decisionId])
    expect(entries.some(d => d.id === stale.entry.id)).toBe(false)
    const entry = entries[0]!
    expect(entry).toMatchObject({ kind: 'edit', memoryIds: ['mem_p', 'mem_c', 'mem_e', 'mem_b'], settled: { verdict: 'batch-edited', at: LATER, snapshotId: body.snapshotId } })
    expect(entry.receipts).toEqual(await Promise.all([['mem_p', 'forget'], ['mem_c', 'edit'], ['mem_e', 'edit'], ['mem_b', 'forget']].map(async ([id, op]) => ({
      memoryId: id, op, fingerprint: editFingerprint(await after(id!)), expectedStatus: op === 'edit' ? 'active' : 'deleted',
    }))))
    // 视图已重写：改写的内容出现在全部记忆里
    expect(libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items).find(m => m.id === 'mem_c')?.content).toBe('mem_c 改写后')
  })

  it('只改一条的摘要：修改时间和最近一次内容改动照旧更新，这一批照旧能撤销', async () => {
    const e = env()
    await seed(e)
    const read = (await locateCopy(e.store, 'mem_c', wsScope))!
    e.clock.now = LATER
    const body = ok(await apply(e, { ops: [await edit(e, 'mem_c', { content: read.content, name: read.name, tags: read.tags, summary: '只改摘要' })] }))
    const written = (await locateCopy(e.store, 'mem_c', wsScope))!
    expect(written).toMatchObject({ summary: '只改摘要', content: read.content, updatedAt: LATER, lastChange: { kind: 'refine', by: 'gui', at: LATER } })
    const [receipt] = (await allEntries(e)).find(d => d.id === body.decisionId)!.changes!
    expect(receipt).toMatchObject({ fields: ['summary'], isContent: true })
    ok(await e.run({ cmd: 'undo', decisionId: body.decisionId! }))
    const back = (await locateCopy(e.store, 'mem_c', wsScope))!
    expect([back.summary, back.updatedAt, back.lastChange]).toEqual([read.summary, read.updatedAt, read.lastChange])
  })

  it('待确认的子 agent 记忆被改写：算用户升档（同直接改）', async () => {
    const e = env()
    await seed(e)
    const creator = { sessionId: 'sess-sub', depth: 1, parentSessionId: 'sess-1' }
    await e.store.update({ id: 'mem_c', workspacePath: SESSION_WS }, r => ({ ...r, delegation: creator }), scopeAt(SESSION_WS))
    e.clock.now = LATER
    ok(await apply(e, { ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c')] }))
    expect((await locateCopy(e.store, 'mem_c', wsScope))!.delegation).toEqual({ ...creator, reviewed: { by: 'user', at: LATER } })
  })

  describe('输入校验：invalid-args，不拍快照、什么都不写', () => {
    it.each([
      ['同一条既改又删', async (e: ReturnType<typeof env>) => ({ ops: [await edit(e, 'mem_c'), await forget(e, 'mem_c')] })],
      ['同一条改两次', async (e: ReturnType<typeof env>) => ({ ops: [await edit(e, 'mem_c'), await edit(e, 'mem_c')] })],
      ['改动项又列进 keep', async (e: ReturnType<typeof env>) => ({ ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c')], keep: [await refOf(e, 'mem_c')] })],
      ['删除的承接指向本批以外', async (e: ReturnType<typeof env>) => ({ ops: [await forget(e, 'mem_p', 'mem_b')] })],
      ['删除的承接指向另一个删除项', async (e: ReturnType<typeof env>) => ({ ops: [await forget(e, 'mem_p', 'mem_b'), await forget(e, 'mem_b')] })],
      ['删除的承接指向自己', async (e: ReturnType<typeof env>) => ({ ops: [await forget(e, 'mem_p', 'mem_p')] })],
      ['命令里写的作用域不是同一个', async (e: ReturnType<typeof env>) => ({ ops: [await edit(e, 'mem_c'), await edit(e, 'mem_g', {}, { kind: 'global' })] })],
      ['没写作用域、定位后不在同一个作用域', async (e: ReturnType<typeof env>) => {
        const { layer: _l1, ...c } = await edit(e, 'mem_c')
        const { layer: _l2, ...g } = await edit(e, 'mem_g', {}, { kind: 'global' })
        return { ops: [c, g] }
      }],
    ] as const)('%s', async (_label, build) => {
      const e = env()
      await seed(e)
      await e.store.create(record({ id: 'mem_g', content: '全局那条' }))
      const before = await files(e)
      const body = err(await apply(e, await build(e) as Omit<ApplyCommand, 'cmd'>))
      expect(body.code).toBe('invalid-args')
      expect(await files(e)).toEqual(before)
      expect(await e.snapshots.list()).toEqual([])
      expect(await allEntries(e)).toEqual([])
    })
  })

  it('任一条不在用：not-found，什么都不写', async () => {
    const e = env()
    await seed(e)
    const command = { ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c')] }
    await e.store.softDelete({ id: 'mem_p', workspacePath: SESSION_WS }, { at: scopeAt(SESSION_WS), now: NOW })
    const before = await files(e)
    expect(err(await apply(e, command))).toMatchObject({ code: 'not-found', memoryIds: ['mem_p'] })
    expect(await files(e)).toEqual(before)
    expect(await e.snapshots.list()).toEqual([])
  })

  it('任一条在卡片加载后被改过：stale，什么都不写', async () => {
    const e = env()
    await seed(e)
    const command = { ops: [await edit(e, 'mem_c'), await edit(e, 'mem_e')] }
    await e.store.update({ id: 'mem_e', workspacePath: SESSION_WS }, r => ({ ...r, content: '别处改了', updatedAt: NOW + 5 }), scopeAt(SESSION_WS))
    const before = await files(e)
    expect(err(await apply(e, command))).toMatchObject({ code: 'stale', memoryIds: ['mem_e'] })
    expect(await files(e)).toEqual(before)
    expect(await e.snapshots.list()).toEqual([])
    expect(await allEntries(e)).toEqual([])
  })

  it.each([
    ['改写的目标含高危密钥', { mem_c: `token ${FAKE_SECRET.sk}` }, async (e: ReturnType<typeof env>) => ({ ops: [await edit(e, 'mem_c')] })],
    ['删除的目标含疑似密钥（软删不了）', { mem_p: '内部约定 api_key: TESTONLY0000000000000' }, async (e: ReturnType<typeof env>) => ({ ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c')] })],
  ] as const)('%s：has-secret，什么都不写', async (_label, contents, build) => {
    const e = env()
    await seed(e)
    for (const [id, content] of Object.entries(contents)) await e.store.update({ id, workspacePath: SESSION_WS }, r => ({ ...r, content }), scopeAt(SESSION_WS))
    const before = await files(e)
    expect(err(await apply(e, await build(e))).code).toBe('has-secret')
    expect(await files(e)).toEqual(before)
    expect(await e.snapshots.list()).toEqual([])
  })

  it.each(['content', 'name', 'summary', 'tags'] as const)('改写项的 %s 含高危密钥：secret-critical，什么都不写', async (field) => {
    const e = env()
    await seed(e)
    const secret = `token ${FAKE_SECRET.sk}`
    const before = await files(e)
    const body = err(await apply(e, { ops: [await edit(e, 'mem_c'), await edit(e, 'mem_e', { [field]: field === 'tags' ? [secret] : secret })] }))
    expect(body.code).toBe('secret-critical')
    expect(await files(e)).toEqual(before)
    expect(await e.snapshots.list()).toEqual([])
  })

  it('改写项含疑似密钥：先回 secret-suspected 什么都不写；确认后带 allowSecret 重发写入', async () => {
    const e = env()
    await seed(e)
    const command = { ops: [await edit(e, 'mem_c', { content: '测试库 api_key: TESTONLY0000000000000000' }), await forget(e, 'mem_p', 'mem_c')] }
    const before = await files(e)
    expect(err(await apply(e, command)).code).toBe('secret-suspected')
    expect(await files(e)).toEqual(before)
    ok(await apply(e, { ...command, allowSecret: true }))
    expect((await locateCopy(e.store, 'mem_c', wsScope))!.content).toBe('测试库 api_key: TESTONLY0000000000000000')
    expect(await statusOf(e, 'mem_p')).toBe('deleted')
  })

  it('其他项目的记忆：过跨项目门，先回 cross-workspace 什么都不写；带 allowCrossWorkspace 后成功', async () => {
    const e = env()
    await seed(e, OTHER_WS)
    const other = { kind: 'workspace', workspacePath: OTHER_WS } as const
    const command = { ops: [await edit(e, 'mem_c', {}, other), await forget(e, 'mem_p', 'mem_c', other)] }
    const before = await files(e, OTHER_WS)
    const body = err(await apply(e, command))
    expect(body.code).toBe('cross-workspace')
    expect(body.rejected?.[0]?.workspacePath).toBe(OTHER_WS)
    expect(await files(e, OTHER_WS)).toEqual(before)
    expect(await e.snapshots.list()).toEqual([])
    ok(await apply(e, { ...command, allowCrossWorkspace: true }))
    expect((await locateCopy(e.store, 'mem_p', other))!.status).toBe('deleted')
  })

  it('核对项（keep）在卡片加载后被改过：stale；已删：not-found；memoryIds 列出它，什么都不写', async () => {
    const e = env()
    await seed(e)
    const command = { ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_b')], keep: [await refOf(e, 'mem_b')] }
    await e.store.update({ id: 'mem_b', workspacePath: SESSION_WS }, r => ({ ...r, content: '别处改了' }), scopeAt(SESSION_WS))
    const before = await files(e)
    expect(err(await apply(e, command))).toMatchObject({ code: 'stale', memoryIds: ['mem_b'] })
    expect(await files(e)).toEqual(before)
    await e.store.softDelete({ id: 'mem_b', workspacePath: SESSION_WS }, { at: scopeAt(SESSION_WS), now: NOW })
    expect(err(await apply(e, command))).toMatchObject({ code: 'not-found', memoryIds: ['mem_b'] })
    expect(await e.snapshots.list()).toEqual([])
    expect(await allEntries(e)).toEqual([])
  })

  describe('应用中途失败：已写的退回（故障在进程边界注入：另一个会话改磁盘、写盘报错）', () => {
    type Method = 'softDeleteUnlessSecret' | 'put'
    /**
     * 包一层 store 的写方法：调用前后插入别的动作。call 是原来的调用，nth 是这条记忆第几次走到这个方法（从 1 起）。
     * 改写和退回都走 put：一条记忆的第 1 次是应用，第 2 次是退回。
     */
    function intercept(e: ReturnType<typeof env>, method: Method, around: (id: string, call: () => Promise<unknown>, nth: number) => Promise<unknown>) {
      const original = (e.store[method] as (...args: unknown[]) => Promise<unknown>).bind(e.store)
      const seen = new Map<string, number>()
      e.store[method] = ((r: { id: string }, ...rest: unknown[]) => {
        const nth = (seen.get(r.id) ?? 0) + 1
        seen.set(r.id, nth)
        return around(r.id, () => original(r, ...rest), nth)
      }) as never
    }
    /** 别处（另一个会话、外部编辑器）直接改磁盘：绕过包装。 */
    function elsewhereOf(e: ReturnType<typeof env>) {
      const update = e.store.update.bind(e.store)
      return (id: string, content: string) => update({ id, workspacePath: SESSION_WS }, r => ({ ...r, content }), scopeAt(SESSION_WS))
    }
    const contentOf = async (e: ReturnType<typeof env>, id: string) => (await locateCopy(e.store, id, wsScope))!.content
    // SEED 顺序：files() 的下标 0 mem_p、1 mem_c、2 mem_e、3 mem_b
    const P = 0, C = 1, B = 3

    it('锁内第 k 条被别处改过：停在那一条，已写的按回执退回、文件逐字节复原，整批 stale 且 memoryIds 列出那一条，不记账', async () => {
      const e = env()
      await seed(e)
      const elsewhere = elsewhereOf(e)
      const command = { ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c'), await edit(e, 'mem_e'), await edit(e, 'mem_b')] }
      const before = await files(e)
      intercept(e, 'put', async (id, call, nth) => { if (id === 'mem_e' && nth === 1) await elsewhere('mem_e', '别处刚改的'); return call() })
      e.clock.now = LATER
      expect(err(await apply(e, command))).toMatchObject({ code: 'stale', memoryIds: ['mem_e'] })
      const after = await files(e)
      expect([after[P], after[C], after[B]]).toEqual([before[P], before[C], before[B]])
      expect(await contentOf(e, 'mem_e')).toBe('别处刚改的')
      expect(await allEntries(e)).toEqual([])
      // 退回的几项当没发生过：各自的改前快照也不留
      expect(await e.snapshots.list()).toEqual([])
      expect(deletedViewSchema.parse(await e.readView('deleted')).items).toEqual([])
    })

    it('软删时标签刚被改成密钥：判陈旧，已写的退回', async () => {
      const e = env()
      await seed(e)
      const command = { ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c')] }
      const before = await files(e)
      intercept(e, 'softDeleteUnlessSecret', async (id, call) => {
        if (id === 'mem_p') await e.store.update({ id, workspacePath: SESSION_WS }, r => ({ ...r, tags: [`token ${FAKE_SECRET.sk}`] }), scopeAt(SESSION_WS))
        return call()
      })
      expect(err(await apply(e, command)).code).toBe('stale')
      expect((await files(e))[C]).toEqual(before[C])
      expect(await allEntries(e)).toEqual([])
    })

    it('回退时一条又被别处接着改过、一条写盘报错：都不覆盖，其余照样退回；回 isPartial，只为仍是本批写下的那条结账，别处改过的列进 unrecordedIds', async () => {
      const e = env()
      await seed(e)
      const elsewhere = elsewhereOf(e)
      const command = { ops: [await edit(e, 'mem_c'), await edit(e, 'mem_b'), await forget(e, 'mem_p', 'mem_c'), await edit(e, 'mem_e')] }
      const before = await files(e)
      intercept(e, 'put', async (id, call, nth) => {
        if (id === 'mem_e' && nth === 1) await elsewhere('mem_e', '别处刚改的')
        // 回退之前，别处在本批写下的版本上接着改
        if (id === 'mem_c' && nth === 2) await elsewhere('mem_c', '别处接着改的')
        if (id === 'mem_b' && nth === 2) throw new Error('磁盘满了')
        return call()
      })
      e.clock.now = LATER
      const body = ok(await apply(e, command))
      expect(body).toMatchObject({ isPartial: true, memoryIds: ['mem_b'], unrecordedIds: ['mem_c'] })
      expect(await contentOf(e, 'mem_c')).toBe('别处接着改的')
      expect(await contentOf(e, 'mem_b')).toBe('mem_b 改写后')
      expect((await files(e))[P]).toEqual(before[P])
      const entries = await allEntries(e)
      expect(entries.map(d => d.id)).toEqual([body.decisionId])
      expect(entries[0]).toMatchObject({ memoryIds: ['mem_b'], settled: { verdict: 'batch-edited', snapshotId: body.snapshotId } })
      expect(entries[0]!.receipts!.map(r => r.memoryId)).toEqual(['mem_b'])
      // 撤销全部只撤留下的那条，别处改过的不动
      ok(await e.run({ cmd: 'undo', decisionId: body.decisionId! }))
      expect((await files(e))[B]).toEqual(before[B])
      expect(await contentOf(e, 'mem_c')).toBe('别处接着改的')
    })

    it('回退时全都被别处接着改过：回 isPartial，不记账，没有可撤销的条目', async () => {
      const e = env()
      await seed(e)
      const elsewhere = elsewhereOf(e)
      const command = { ops: [await edit(e, 'mem_c'), await edit(e, 'mem_e')] }
      intercept(e, 'put', async (id, call, nth) => {
        if (id === 'mem_e' && nth === 1) await elsewhere('mem_e', '别处刚改的')
        if (id === 'mem_c' && nth === 2) await elsewhere('mem_c', '别处接着改的')
        return call()
      })
      const body = ok(await apply(e, command))
      expect(body).toMatchObject({ isPartial: true, memoryIds: [], unrecordedIds: ['mem_c'] })
      expect(body.decisionId).toBeUndefined()
      expect(await allEntries(e)).toEqual([])
    })

    it('回退写盘后抛错：按 id 重读已是改前版本，算退回；整批照常回 stale', async () => {
      const e = env()
      await seed(e)
      const elsewhere = elsewhereOf(e)
      const command = { ops: [await edit(e, 'mem_c'), await edit(e, 'mem_b'), await edit(e, 'mem_e')] }
      const before = await files(e)
      intercept(e, 'put', async (id, call, nth) => {
        if (id === 'mem_e' && nth === 1) await elsewhere('mem_e', '别处刚改的')
        const r = await call()
        if (id === 'mem_c' && nth === 2) throw new Error('写完报错')
        return r
      })
      expect(err(await apply(e, command))).toMatchObject({ code: 'stale', memoryIds: ['mem_e'] })
      const after = await files(e)
      expect([after[C], after[B]]).toEqual([before[C], before[B]])
      expect(await allEntries(e)).toEqual([])
    })

    it.each([
      ['改写', 'put', 'mem_e'],
      ['删除', 'softDeleteUnlessSecret', 'mem_b'],
    ] as const)('%s项写盘后抛错（写完维护目录时报错）：重读确认已落盘，这一项也退回，其余照样退回，错误照常报出', async (_label, method, failing) => {
      const e = env()
      await seed(e)
      const command = { ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c'), await edit(e, 'mem_e'), await forget(e, 'mem_b')] }
      const before = await files(e)
      intercept(e, method, async (id, call, nth) => { const r = await call(); if (id === failing && nth === 1) throw new Error('维护目录失败'); return r })
      e.clock.now = LATER
      expect(err(await apply(e, command))).toMatchObject({ code: 'failed', detail: '维护目录失败' })
      expect(await files(e)).toEqual(before)
      expect(await allEntries(e)).toEqual([])
    })

    /** 包一层账本侧表：写进新的整批条目时出错（写进去之前、或写进去之后）。 */
    const ledgerFailing = (when: 'before' | 'after-create' | 'after-finish', fault = { isFired: false }) => (table: PendingTable): PendingTable => ({
      get: k => table.get(k), list: () => table.list(), listChecked: () => table.listChecked(), getChecked: k => table.getChecked(k), delete: k => table.delete(k), deleteIf: (k, isStill) => table.deleteIf(k, isStill), claim: k => table.claim(k),
      put: async (k, v) => {
        const isBatch = v.settled?.verdict === 'batch-edited'
        if (isBatch && when === 'before') throw new Error('账本写不进去')
        await table.put(k, v)
        // 整批的条目动手前先建、每项写成后往上记回执、最后收尾：建条目那一次、收尾那一次（带逐项回执）各试一遍，只出一次错
        const isHit = when === 'after-create' ? v.changes === undefined || v.changes.length === 0 : when === 'after-finish' && v.receipts !== undefined
        if (isBatch && isHit && !fault.isFired) { fault.isFired = true; throw new Error('写完之后清理报错') }
      },
    })

    it.each(['after-create', 'after-finish'] as const)('记账写进去之后才报错（%s）：重读账本，条目在就算成功', async (when) => {
      const e = env({ wrapPending: ledgerFailing(when) })
      await seed(e)
      const before = await files(e)
      e.clock.now = LATER
      const body = ok(await apply(e, { ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c')] }))
      expect(body.isPartial).toBeUndefined()
      expect((await allEntries(e)).map(d => d.id)).toEqual([body.decisionId])
      expect(await files(e)).not.toEqual(before)
      ok(await e.run({ cmd: 'undo', decisionId: body.decisionId! }))
      expect(await files(e)).toEqual(before)
    })

    it('记账没写进去：已写的全部退回，错误照常报出', async () => {
      const e = env({ wrapPending: ledgerFailing('before') })
      await seed(e)
      const before = await files(e)
      e.clock.now = LATER
      expect(err(await apply(e, { ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c')] }))).toMatchObject({ code: 'failed', detail: '账本写不进去' })
      expect(await files(e)).toEqual(before)
      expect(await allEntries(e)).toEqual([])
    })

    it('一项写成之后记账报错、这时文件又被手改（提交标记还在）：退回不盖掉手改，这一项列进没记上账的', async () => {
      const fault = { isFired: false }
      const e: ReturnType<typeof env> = env({ wrapPending: table => ({
        get: k => table.get(k), list: () => table.list(), listChecked: () => table.listChecked(), getChecked: k => table.getChecked(k), delete: k => table.delete(k), deleteIf: (k, isStill) => table.deleteIf(k, isStill), claim: k => table.claim(k),
        put: async (k, v) => {
          if (v.changes?.length === 1 && !fault.isFired) {
            fault.isFired = true
            const path = (await e.store.locate('mem_c', wsScope))!.filePath
            await writeFile(path, (await readFile(path, 'utf8')).replace('mem_c 改写后', '手改的正文'))
            throw new Error('账本写不进去')
          }
          await table.put(k, v)
        },
      }) })
      await seed(e)
      e.clock.now = LATER
      const body = ok(await apply(e, { ops: [await edit(e, 'mem_c'), await edit(e, 'mem_e')] }))
      expect(fault.isFired).toBe(true)
      expect((await locateCopy(e.store, 'mem_c', wsScope))?.content).toBe('手改的正文')
      expect(body).toMatchObject({ isPartial: true, unrecordedIds: ['mem_c'], memoryIds: [] })
      expect((await locateCopy(e.store, 'mem_e', wsScope))?.content).toBe('VS Code 装 prettier 扩展。')
    })

    it('版本核对过了、第一项还没写，别的会话给其中一条补了证：和进来之前补的一样按被改过算，什么都不写', async () => {
      const fault = { isFired: false }
      const e: ReturnType<typeof env> = env({ wrapPending: table => ({
        get: k => table.get(k), list: () => table.list(), listChecked: () => table.listChecked(), getChecked: k => table.getChecked(k), delete: k => table.delete(k), deleteIf: (k, isStill) => table.deleteIf(k, isStill), claim: k => table.claim(k),
        put: async (k, v) => {
          await table.put(k, v)
          if (v.changes?.length === 0 && !fault.isFired) {
            fault.isFired = true
            const r = (await locateCopy(e.store, 'mem_e', wsScope))!
            await e.store.update(r, c => ({ ...c, source: { ...c.source!, sessionId: '别的会话' }, lastConfirmedAt: LATER + 5 }))
          }
        },
      }) })
      await seed(e)
      e.clock.now = LATER
      const ops = [await edit(e, 'mem_c'), await edit(e, 'mem_e')]
      expect(err(await apply(e, { ops }))).toMatchObject({ code: 'stale', memoryIds: ['mem_e'] })
      expect(fault.isFired).toBe(true)
      expect((await locateCopy(e.store, 'mem_c', wsScope))?.content).toBe('提交前依次跑 pnpm lint && prettier --write .')
      expect(await allEntries(e)).toEqual([])
      expect(await e.snapshots.list()).toEqual([])
    })

    it('一批还在逐项写，另一个标签页这时撤销它：撤销不动，说正在处理；写完之后照常能撤', async () => {
      let undoing: Promise<MemoryCommandResult> | undefined
      const e: ReturnType<typeof env> = env({ wrapPending: table => ({
        get: k => table.get(k), list: () => table.list(), listChecked: () => table.listChecked(), getChecked: k => table.getChecked(k), delete: k => table.delete(k), deleteIf: (k, isStill) => table.deleteIf(k, isStill), claim: k => table.claim(k),
        put: async (k, v) => {
          await table.put(k, v)
          if (v.changes?.length === 1 && undoing === undefined) undoing = e.run({ cmd: 'undo', decisionId: k })
        },
      }) })
      await seed(e)
      const before = await files(e)
      e.clock.now = LATER
      const body = ok(await apply(e, { ops: [await edit(e, 'mem_p'), await edit(e, 'mem_c'), await edit(e, 'mem_e'), await edit(e, 'mem_b')] }))
      expect(err(await undoing!)).toMatchObject({ code: 'claimed' })
      expect((await allEntries(e)).map(d => [d.id, d.changes?.length])).toEqual([[body.decisionId, 4]])
      ok(await e.run({ cmd: 'undo', decisionId: body.decisionId! }))
      expect(await files(e)).toEqual(before)
    })
  })

  describe('撤销全部（undo batch-edited）', () => {
    it.each([
      ['多条改写', async (e: ReturnType<typeof env>) => [await edit(e, 'mem_c'), await edit(e, 'mem_e'), await edit(e, 'mem_b')]],
      ['全是删除', async (e: ReturnType<typeof env>) => [await forget(e, 'mem_p'), await forget(e, 'mem_e')]],
      ['改写和删除混合', async (e: ReturnType<typeof env>) => [await forget(e, 'mem_p', 'mem_c'), await edit(e, 'mem_c'), await forget(e, 'mem_e')]],
    ] as const)('%s：一次恢复整批，文件逐字节复原，最近删除清空，条目移出账本', async (_label, build) => {
      const e = env()
      await seed(e)
      const before = await files(e)
      const ops = await build(e)
      e.clock.now = LATER
      const body = ok(await apply(e, { ops }))
      expect(await files(e)).not.toEqual(before)

      const undone = ok(await e.run({ cmd: 'undo', decisionId: body.decisionId! }))
      expect([...undone.memoryIds!].sort()).toEqual(ops.map(op => op.memoryId).sort())
      expect(await files(e)).toEqual(before)
      expect(deletedViewSchema.parse(await e.readView('deleted')).items).toEqual([])
      expect(await allEntries(e)).toEqual([])
    })

    it('上一个版本记下的整批条目（整批一份快照、只有逐项回执）：照旧一次恢复整批', async () => {
      const e = env()
      await seed(e)
      const before = await files(e)
      const [c, p] = [(await locateCopy(e.store, 'mem_c', wsScope))!, (await locateCopy(e.store, 'mem_p', wsScope))!]
      const snapshot = await e.snapshots.capture({ operation: 'pre-update', description: '整理所选 2 条前', records: [c, p] }, NOW)
      const edited = await e.store.update(c, r => ({ ...r, content: '旧版本改写的', updatedAt: LATER }), scopeAt(SESSION_WS))
      await e.store.softDelete(p, { at: scopeAt(SESSION_WS), now: LATER })
      const deleted = (await locateCopy(e.store, 'mem_p', wsScope))!
      const entry = await e.decisions.addSettled({
        kind: 'edit', memoryIds: ['mem_c', 'mem_p'], summary: '整理所选 2 条', workspaces: [SESSION_WS, SESSION_WS],
        receipts: [
          { memoryId: 'mem_c', op: 'edit', fingerprint: editFingerprint(edited), expectedStatus: 'active' },
          { memoryId: 'mem_p', op: 'forget', fingerprint: editFingerprint(deleted), expectedStatus: 'deleted' },
        ],
      }, 'batch-edited', LATER, { snapshotId: snapshot.id })
      e.clock.now = LATER + 1000

      const undone = ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
      expect([...undone.memoryIds!].sort()).toEqual(['mem_c', 'mem_p'])
      expect(await files(e)).toEqual(before)
      expect(await allEntries(e)).toEqual([])
    })

    it('体检关闭时也能撤（同直接改）', async () => {
      const e = env({ governanceEnabled: false })
      await seed(e)
      const before = await files(e)
      const body = ok(await apply(e, { ops: [await edit(e, 'mem_c'), await forget(e, 'mem_p', 'mem_c')] }))
      ok(await e.run({ cmd: 'undo', decisionId: body.decisionId! }))
      expect(await files(e)).toEqual(before)
    })

    it('其中一条之后又被改过：stale，整批不动（改写的留着、删除的仍在最近删除），条目留着', async () => {
      const e = env()
      await seed(e)
      const body = ok(await apply(e, { ops: [await forget(e, 'mem_p', 'mem_c'), await edit(e, 'mem_c'), await edit(e, 'mem_e')] }))
      await e.store.update({ id: 'mem_e', workspacePath: SESSION_WS }, r => ({ ...r, content: '用户又改的' }), scopeAt(SESSION_WS))
      const before = await files(e)
      expect(err(await e.run({ cmd: 'undo', decisionId: body.decisionId! })).code).toBe('stale')
      expect(await files(e)).toEqual(before)
      expect(await statusOf(e, 'mem_p')).toBe('deleted')
      expect((await allEntries(e)).map(d => d.id)).toEqual([body.decisionId])
    })

    it('删掉的那条先在最近删除里单独恢复了：stale，整批不动', async () => {
      const e = env()
      await seed(e)
      const body = ok(await apply(e, { ops: [await forget(e, 'mem_p', 'mem_c'), await edit(e, 'mem_c')] }))
      ok(await e.run({ cmd: 'restore', memoryId: 'mem_p', layer: wsScope }))
      expect(await statusOf(e, 'mem_p')).toBe('active')
      const before = await files(e)
      expect(err(await e.run({ cmd: 'undo', decisionId: body.decisionId! })).code).toBe('stale')
      expect(await files(e)).toEqual(before)
      expect((await locateCopy(e.store, 'mem_c', wsScope))!.content).toBe('mem_c 改写后')
      expect((await allEntries(e)).map(d => d.id)).toEqual([body.decisionId])
    })

    it('第二项写回后才抛错（写完维护目录时报错）：已写回的算撤了，错误照常报出，条目带着剩下的回执留着，修好后接着撤完', async () => {
      const e = env()
      await seed(e)
      const before = await files(e)
      const body = ok(await apply(e, { ops: [await forget(e, 'mem_p', 'mem_c'), await edit(e, 'mem_c'), await edit(e, 'mem_e')] }))
      const applied = await files(e)
      // 撤销按回执倒着来：mem_e、mem_c、mem_p。mem_c 的还原写下之后抛错
      const put = e.store.put.bind(e.store)
      e.store.put = (async (...args: Parameters<typeof put>) => {
        const r = await put(...args)
        if (args[0].id === 'mem_c') throw new Error('维护目录失败')
        return r
      }) as typeof put
      expect(err(await e.run({ cmd: 'undo', decisionId: body.decisionId! }))).toMatchObject({ code: 'failed', detail: '维护目录失败' })
      const half = await files(e)
      expect([half[1], half[2]]).toEqual([before[1], before[2]])
      expect(half[0]).toEqual(applied[0])
      const [entry] = await allEntries(e)
      expect(entry).toMatchObject({ id: body.decisionId })
      expect(entry!.changes!.map(c => c.memoryId)).toEqual(['mem_p'])

      e.store.put = put
      ok(await e.run({ cmd: 'undo', decisionId: body.decisionId! }))
      expect(await files(e)).toEqual(before)
      expect(await allEntries(e)).toEqual([])
    })

    it('改前快照缺了其中一项（已清掉）：撤不了（not-found，过期），整批不动', async () => {
      const e = env()
      await seed(e)
      const body = ok(await apply(e, { ops: [await forget(e, 'mem_p', 'mem_c'), await edit(e, 'mem_c')] }))
      await e.snapshots.purge(r => r.id === 'mem_p')
      const before = await files(e)
      expect(err(await e.run({ cmd: 'undo', decisionId: body.decisionId! })).code).toBe('not-found')
      expect(await files(e)).toEqual(before)
    })
  })
})
