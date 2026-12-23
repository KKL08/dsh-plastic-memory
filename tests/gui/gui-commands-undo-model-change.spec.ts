import { describe, expect, it } from 'vitest'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { ARCHIVE_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { libraryViewSchema } from '../../src/gui/contract.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import { scopeAt } from '../../src/scope.ts'
import { candidate, record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { NOW, SESSION_WS, registry, root, env, ok, err } from '../helpers/gui-command-env.ts'

describe('撤销模型改写、替代（对话卡片、右侧栏「这次新写入的」）', () => {
  const seedMemory = (e: ReturnType<typeof env>, id: string, content: string) =>
    e.store.create(record({ id, name: `名-${id}`, content, scope: 'workspace', workspacePath: SESSION_WS }))
  /** 模型在借来的会话里调 memory_save（与生产同一条管线，带快照与账本）。 */
  /** isOnTestClock：按测试时钟（e.clock）记时刻和拍快照，缺省按真实时间。 */
  const save = (e: ReturnType<typeof env>, partial: object, isOnTestClock = false) => runSavePipeline(
    candidate({ scope: 'workspace', force: true, ...partial }),
    {
      store: e.store, registry, workspacePath: SESSION_WS, session: { id: 'sess-1', lastSeq: 1 }, snapshots: e.snapshots, decisions: e.decisions, callId: 'call-1',
      ...(isOnTestClock ? { now: () => e.clock.now } : {}),
    },
  )
  const changeOf = async (e: ReturnType<typeof env>) => (await e.decisions.listSettled()).find(d => d.kind === 'rewrite' || d.kind === 'supersede')!
  const modelChanges = async (e: ReturnType<typeof env>) => {
    await e.run({ cmd: 'refresh-views' })
    return libraryViewSchema.parse(await e.readView('library')).modelChanges
  }

  it('改写旧版本写的记忆（有效期是不在整分钟上的 UTC 毫秒 ISO）：撤销照常可撤，恢复出取整后的有效期', async () => {
    const e = env()
    const raw = { validFrom: Date.parse('2099-01-01T09:30:45.000Z'), validTo: Date.parse('2099-02-01T18:00:00.123Z') }
    await seedMemory(e, 'mem_v', '改前的内容')
    const dir = join(root, workspaceDirName(SESSION_WS))
    const path = join(dir, (await readdir(dir)).find(n => n.startsWith('名-mem_v'))!)
    const legacy = encodeRecord({ ...(await e.store.get('mem_v', { workspacePath: SESSION_WS }))!, ...raw }, {})
      .replace(/^validFrom: .*$/m, `validFrom: ${new Date(raw.validFrom).toISOString()}`)
      .replace(/^validTo: .*$/m, `validTo: ${new Date(raw.validTo).toISOString()}`)
    await writeFile(path, legacy)
    expect((await save(e, { action: 'update', change: 'correct', id: 'mem_v', name: '名-mem_v', content: '模型改写后的' })).kind).toBe('updated')
    const entry = await changeOf(e)
    expect(await modelChanges(e)).toEqual([expect.objectContaining({ decisionId: entry.id, state: 'undoable' })])

    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    const back = (await e.store.get('mem_v', { workspacePath: SESSION_WS }))!
    expect(back).toMatchObject({ content: '改前的内容', validFrom: Date.parse('2099-01-01T09:30:00.000Z'), validTo: Date.parse('2099-02-01T18:01:00.000Z') })
    expect((await e.decisions.listSettled()).find(d => d.id === entry.id)?.settled?.isUndone).toBe(true)
  })

  it('撤销改写：按改前快照恢复，条目标已撤销留着，视图显示 undone；再撤一次什么都不动', async () => {
    const e = env()
    await seedMemory(e, 'mem_r', '改前的内容')
    expect((await save(e, { action: 'update', change: 'correct', id: 'mem_r', name: '名-mem_r', content: '模型改写后的' })).kind).toBe('updated')
    const entry = await changeOf(e)
    expect(await modelChanges(e)).toEqual([expect.objectContaining({
      decisionId: entry.id, kind: 'rewrite', memoryId: 'mem_r', sessionId: 'sess-1', callId: 'call-1', state: 'undoable',
      before: expect.objectContaining({ id: 'mem_r', content: '改前的内容', workspacePath: SESSION_WS }),
    })])

    const undone = ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect(undone.memoryIds).toEqual(['mem_r'])
    expect((await e.store.get('mem_r', { workspacePath: SESSION_WS }))!.content).toBe('改前的内容')
    expect((await e.decisions.listSettled()).find(d => d.id === entry.id)?.settled?.isUndone).toBe(true)
    expect((await modelChanges(e))?.map(c => c.state)).toEqual(['undone'])
    expect(err(await e.run({ cmd: 'undo', decisionId: entry.id })).code).toBe('not-found')
    expect((await e.store.get('mem_r', { workspacePath: SESSION_WS }))!.content).toBe('改前的内容')
  })

  it.each([
    ['用户手改', async (e: ReturnType<typeof env>) => { await e.store.update({ id: 'mem_r', workspacePath: SESSION_WS }, r => ({ ...r, content: '用户又改的' })) }],
    ['模型再改', async (e: ReturnType<typeof env>) => { await save(e, { action: 'update', change: 'correct', id: 'mem_r', name: '名-mem_r', content: '用户又改的' }) }],
  ] as const)('改写之后又被改过（%s）：不覆盖，回 stale，视图显示 changed', async (_label, changeAgain) => {
    const e = env()
    await seedMemory(e, 'mem_r', '改前的内容')
    await save(e, { action: 'update', change: 'correct', id: 'mem_r', name: '名-mem_r', content: '模型改写后的' })
    const entry = (await e.decisions.listSettled())[0]!
    await changeAgain(e)
    expect(err(await e.run({ cmd: 'undo', decisionId: entry.id })).code).toBe('stale')
    expect((await e.store.get('mem_r', { workspacePath: SESSION_WS }))!.content).toBe('用户又改的')
    expect((await modelChanges(e))?.find(c => c.decisionId === entry.id)?.state).toBe('changed')
  })

  it.each([
    ['改写', async (e: ReturnType<typeof env>) => { await seedMemory(e, 'mem_x', '改前的内容'); await save(e, { action: 'update', change: 'correct', id: 'mem_x', name: '名-mem_x', content: '模型改写后的' }, true) }],
    ['替代', async (e: ReturnType<typeof env>) => { await seedMemory(e, 'mem_x', '旧说法'); await save(e, { name: '新说法', content: '完全不同的新说法', supersedes: ['mem_x'] }, true) }],
  ] as const)('%s的那条进了最近删除：视图标 deleted（不说之后又改过），和点撤销给的原因一致；恢复后回到 undoable、能撤', async (_label, write) => {
    const e = env()
    await write(e)
    const entry = await changeOf(e)
    // 删除晚于改写：恢复取最近一份快照，同一时刻分不出先后
    e.clock.now = NOW + 1000
    ok(await e.run({ cmd: 'forget', memoryId: 'mem_x', layer: scopeAt(SESSION_WS) }))
    expect((await modelChanges(e))?.find(c => c.decisionId === entry.id)?.state).toBe('deleted')
    expect(err(await e.run({ cmd: 'undo', decisionId: entry.id })).undoBlock).toMatchObject({ memoryId: 'mem_x', reason: 'deleted' })

    ok(await e.run({ cmd: 'restore', memoryId: 'mem_x', layer: scopeAt(SESSION_WS) }))
    expect((await modelChanges(e))?.find(c => c.decisionId === entry.id)?.state).toBe('undoable')
    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
  })

  it('撤销替代：旧记忆恢复成有效，新的那条保留', async () => {
    const e = env()
    await seedMemory(e, 'mem_old', '旧说法')
    const saved = await save(e, { name: '新说法', content: '完全不同的新说法', supersedes: ['mem_old'] })
    if (saved.kind !== 'saved') throw new Error(saved.kind)
    expect((await e.store.get('mem_old', { workspacePath: SESSION_WS }))!.status).toBe('superseded')
    const entry = await changeOf(e)
    expect(await modelChanges(e)).toEqual([expect.objectContaining({
      kind: 'supersede', memoryId: 'mem_old', by: saved.record.id, state: 'undoable', before: expect.objectContaining({ content: '旧说法' }),
    })])

    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect((await e.store.get('mem_old', { workspacePath: SESSION_WS }))!.status).toBe('active')
    expect((await e.store.get(saved.record.id, { workspacePath: SESSION_WS }))!.status).toBe('active')
    expect((await modelChanges(e))?.map(c => c.state)).toEqual(['undone'])
  })

  it('别层有同 id 的在用副本：视图不拿那份判状态（仍可撤），撤销只动被替代的那一层', async () => {
    const e = env()
    await seedMemory(e, 'mem_old', '旧说法')
    await save(e, { name: '新说法', content: '完全不同的新说法', supersedes: ['mem_old'] })
    await e.store.create(record({ id: 'mem_old', name: '全局那份', content: '全局的另一份', scope: 'global' }))
    const entry = await changeOf(e)
    expect((await modelChanges(e))?.map(c => c.state)).toEqual(['undoable'])
    ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect((await e.store.get('mem_old', { kind: 'workspace', workspacePath: SESSION_WS }))!.status).toBe('active')
    expect((await e.store.get('mem_old', { kind: 'global' }))!.content).toBe('全局的另一份')
  })

  it.each([
    ['之后又被手改', (e: ReturnType<typeof env>) => e.store.update({ id: 'mem_old', workspacePath: SESSION_WS }, r => ({ ...r, content: '之后手改的' }), scopeAt(SESSION_WS))],
    ['之后被彻底删除', (e: ReturnType<typeof env>) => e.store.hardDelete({ id: 'mem_old', workspacePath: SESSION_WS }, { at: scopeAt(SESSION_WS) })],
  ] as const)('别层有同 id 的在用副本，被替代的那层%s：视图按那一层判 changed，撤销回 stale', async (_label, changeAgain) => {
    const e = env()
    await seedMemory(e, 'mem_old', '旧说法')
    await save(e, { name: '新说法', content: '完全不同的新说法', supersedes: ['mem_old'] })
    await e.store.create(record({ id: 'mem_old', name: '全局那份', content: '全局的另一份', scope: 'global' }))
    const entry = await changeOf(e)
    await changeAgain(e)
    expect((await modelChanges(e))?.map(c => c.state)).toEqual(['changed'])
    expect(err(await e.run({ cmd: 'undo', decisionId: entry.id })).code).toBe('stale')
    expect((await e.store.get('mem_old', { kind: 'global' }))!.content).toBe('全局的另一份')
  })

  it('替代之后旧记忆又被改过或删了：不复活，回 stale', async () => {
    const e = env()
    await seedMemory(e, 'mem_old', '旧说法')
    await save(e, { name: '新说法', content: '完全不同的新说法', supersedes: ['mem_old'] })
    const entry = await changeOf(e)
    await e.store.update({ id: 'mem_old', workspacePath: SESSION_WS }, r => ({ ...r, content: '之后手改的' }))
    expect(err(await e.run({ cmd: 'undo', decisionId: entry.id })).code).toBe('stale')
    expect((await e.store.get('mem_old', { workspacePath: SESSION_WS }))!.status).toBe('superseded')
    expect((await modelChanges(e))?.[0]?.state).toBe('changed')
  })

  it('别层有同 id 的在用副本，改写的那层文件被手工挪进 .archive/（仍写着 active）：视图按位置算已删、判 deleted，撤销回 stale、原因同样是在最近删除里', async () => {
    const e = env()
    await seedMemory(e, 'mem_r', '改前的内容')
    await save(e, { action: 'update', change: 'correct', id: 'mem_r', name: '名-mem_r', content: '模型改写后的' })
    await e.store.create(record({ id: 'mem_r', name: '全局那份', content: '全局的另一份', scope: 'global' }))
    const entry = await changeOf(e)
    const dir = join(root, workspaceDirName(SESSION_WS))
    const name = (await readdir(dir)).find(n => n.startsWith('名-mem_r'))!
    await mkdir(join(dir, ARCHIVE_DIR), { recursive: true })
    await writeFile(join(dir, ARCHIVE_DIR, name), await readFile(join(dir, name), 'utf8'))
    await rm(join(dir, name))
    expect((await modelChanges(e))?.map(c => c.state)).toEqual(['deleted'])
    const blocked = err(await e.run({ cmd: 'undo', decisionId: entry.id }))
    expect(blocked.code).toBe('stale')
    expect(blocked.undoBlock).toMatchObject({ memoryId: 'mem_r', reason: 'deleted' })
  })

  it('改前快照已过保留窗口：撤销回 not-found，视图不再列它', async () => {
    const e = env()
    await seedMemory(e, 'mem_r', '改前的内容')
    await save(e, { action: 'update', change: 'correct', id: 'mem_r', name: '名-mem_r', content: '模型改写后的' })
    const entry = await changeOf(e)
    e.clock.now = Date.now() + RETENTION_MS + 1000
    expect(await modelChanges(e)).toEqual([])
    expect(err(await e.run({ cmd: 'undo', decisionId: entry.id })).code).toBe('not-found')
    expect((await e.store.get('mem_r', { workspacePath: SESSION_WS }))!.content).toBe('模型改写后的')
  })

  it('体检关闭也能撤销（撤的是模型的写入，不是治理动作）', async () => {
    const e = env({ governanceEnabled: false })
    await seedMemory(e, 'mem_r', '改前的内容')
    await save(e, { action: 'update', change: 'correct', id: 'mem_r', name: '名-mem_r', content: '模型改写后的' })
    ok(await e.run({ cmd: 'undo', decisionId: (await changeOf(e)).id }))
    expect((await e.store.get('mem_r', { workspacePath: SESSION_WS }))!.content).toBe('改前的内容')
  })

  it('改前内容在视图里遮盖密钥', async () => {
    const e = env()
    await seedMemory(e, 'mem_r', `凭证 ${FAKE_SECRET.github}`)
    await save(e, { action: 'update', change: 'correct', id: 'mem_r', name: '名-mem_r', content: '换成了指针' })
    expect(JSON.stringify(await modelChanges(e))).not.toContain(FAKE_SECRET.github)
  })
})
