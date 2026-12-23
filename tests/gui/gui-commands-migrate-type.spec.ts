import { describe, expect, it } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { ARCHIVE_DIR, GLOBAL_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { deletedViewSchema, libraryViewSchema } from '../../src/gui/contract.ts'
import { scopeAt } from '../../src/scope.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { NOW, SESSION_WS, OTHER_WS, root, env, ok, err } from '../helpers/gui-command-env.ts'

describe('migrate-type', () => {
  const OTHER = { scope: 'workspace' as const, workspacePath: OTHER_WS }
  const SESSION = { scope: 'workspace' as const, workspacePath: SESSION_WS }
  const typeOf = async (e: ReturnType<typeof env>, id: string, workspacePath?: string) =>
    (await e.store.get(id, scopeAt(workspacePath)))?.type

  it('retype：全局和所有项目里这一类的记忆（含最近删除里的）都改成新名字，别的类型不动；重跑只处理剩下的', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_g', type: 'domain-term' }))
    await e.store.create(record({ id: 'mem_s', type: 'domain-term', ...SESSION }))
    await e.store.create(record({ id: 'mem_o', type: 'domain-term', ...OTHER }))
    await e.store.create(record({ id: 'mem_del', type: 'domain-term', ...OTHER }))
    expect(await e.store.softDelete({ id: 'mem_del', workspacePath: OTHER_WS }, { at: scopeAt(OTHER_WS), now: NOW })).toBe(true)
    await e.store.create(record({ id: 'mem_k', type: 'knowledge' }))

    const body = ok(await e.run({ cmd: 'migrate-type', from: 'domain-term', action: 'retype', to: 'glossary' }))
    expect(body.migrated).toBe(4)
    for (const [id, ws] of [['mem_g'], ['mem_s', SESSION_WS], ['mem_o', OTHER_WS], ['mem_del', OTHER_WS]] as const) {
      expect(await typeOf(e, id, ws)).toBe('glossary')
    }
    expect((await e.store.get('mem_del', { kind: 'workspace', workspacePath: OTHER_WS }))?.status).toBe('deleted')
    expect(await typeOf(e, 'mem_k')).toBe('knowledge')
    const library = libraryViewSchema.parse(await e.readView('library'))
    expect(library.layers.flatMap(l => l.items).filter(m => m.type === 'glossary')).toHaveLength(3)

    expect(ok(await e.run({ cmd: 'migrate-type', from: 'domain-term', action: 'retype', to: 'glossary' })).migrated).toBe(0)
  })

  it('retype 不刷新确认时间和更新时间（不改衰退计时）', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_t', type: 'domain-term', updatedAt: 5, lastConfirmedAt: 7 }))
    ok(await e.run({ cmd: 'migrate-type', from: 'domain-term', action: 'retype', to: 'glossary' }))
    expect(await e.store.get('mem_t')).toMatchObject({ type: 'glossary', updatedAt: 5, lastConfirmedAt: 7 })
  })

  it('forget：在用的这一类记忆移到最近删除（跨项目也动），含密钥的不动并计数，别的类型不动', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_g', type: 'client' }))
    await e.store.create(record({ id: 'mem_o', type: 'client', ...OTHER }))
    await e.store.create(record({ id: 'mem_sec', type: 'client', content: `连接串 ${FAKE_SECRET.sk}` }))
    await e.store.create(record({ id: 'mem_k', type: 'knowledge' }))

    const body = ok(await e.run({ cmd: 'migrate-type', from: 'client', action: 'forget' }))
    expect(body.migrated).toBe(2)
    expect(body.skippedSecrets).toBe(1)
    expect((await e.store.get('mem_g', { kind: 'global' }))?.status).toBe('deleted')
    expect((await e.store.get('mem_o', { kind: 'workspace', workspacePath: OTHER_WS }))?.status).toBe('deleted')
    expect((await e.store.get('mem_sec'))?.status).toBe('active')
    expect((await e.store.get('mem_k'))?.status).toBe('active')
    const deleted = deletedViewSchema.parse(await e.readView('deleted'))
    expect(deleted.items.map(i => i.memory.id).sort()).toEqual(['mem_g', 'mem_o'])
  })

  it('forget：含密钥的这一类记忆（高危、疑似两级，全局和别的项目）不移到最近删除，文件原样留在原处', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_crit', name: '部署凭证', type: 'client', content: `连接串 ${FAKE_SECRET.sk}` }))
    await e.store.create(record({ id: 'mem_sus', name: '测试库', type: 'client', content: '测试库 password: Hunter2-2026', ...OTHER }))
    await e.store.create(record({ id: 'mem_plain', name: '客户', type: 'client' }))
    const paths = {
      crit: (await e.store.locate('mem_crit', {}))!.filePath,
      sus: (await e.store.locate('mem_sus', { workspacePath: OTHER_WS }))!.filePath,
    }
    const before = { crit: await readFile(paths.crit, 'utf8'), sus: await readFile(paths.sus, 'utf8') }

    const body = ok(await e.run({ cmd: 'migrate-type', from: 'client', action: 'forget' }))
    expect(body).toMatchObject({ migrated: 1, skippedSecrets: 2 })
    expect({ crit: await readFile(paths.crit, 'utf8'), sus: await readFile(paths.sus, 'utf8') }).toEqual(before)
    for (const dir of [join(root, GLOBAL_DIR, ARCHIVE_DIR), join(root, workspaceDirName(OTHER_WS), ARCHIVE_DIR)]) {
      const archived = await readdir(dir).catch(() => [] as string[])
      expect(archived.filter(f => f.includes('部署') || f.includes('测试库'))).toEqual([])
    }
    expect(deletedViewSchema.parse(await e.readView('deleted')).items.map(i => i.memory.id)).toEqual(['mem_plain'])
  })

  it('forget：收集完要删的 id 之后其中一条被改成别的类型：这条不被软删，其余照删', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', type: 'client' }))
    await e.store.create(record({ id: 'mem_b', type: 'client' }))
    // 删到 mem_b 时（锁外的定位已经做完），另一个会话先把它改成别的类型
    const softDelete = e.store.softDeleteUnlessSecret.bind(e.store)
    e.store.softDeleteUnlessSecret = (async (r, ...rest) => {
      if (r.id === 'mem_b') await e.store.update(r, cur => ({ ...cur, type: 'knowledge' }))
      return softDelete(r, ...rest)
    }) as typeof e.store.softDeleteUnlessSecret

    const body = ok(await e.run({ cmd: 'migrate-type', from: 'client', action: 'forget' }))

    expect(body.migrated).toBe(1)
    expect((await e.store.get('mem_a'))?.status).toBe('deleted')
    expect(await e.store.get('mem_b')).toMatchObject({ status: 'active', type: 'knowledge' })
  })

  it('部分记忆没改成时回 failed，已改的照样重写视图', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', type: 'domain-term' }))
    await e.store.create(record({ id: 'mem_b', type: 'domain-term' }))
    const update = e.store.update.bind(e.store)
    e.store.update = (async (r, ...rest) => {
      if (r.id === 'mem_b') throw new Error('磁盘满了')
      return update(r, ...rest)
    }) as typeof e.store.update
    expect(err(await e.run({ cmd: 'migrate-type', from: 'domain-term', action: 'retype', to: 'glossary' })).code).toBe('failed')
    const library = libraryViewSchema.parse(await e.readView('library'))
    expect(library.layers.flatMap(l => l.items).map(m => [m.id, m.type]).sort()).toEqual([['mem_a', 'glossary'], ['mem_b', 'domain-term']])
  })

  it('配置文件里手写的类型名（不合设置页格式）也能迁走；新名字仍按格式校验', async () => {
    const e = env()
    await e.store.create(record({ id: 'mem_n', type: 'meeting_note' }))
    expect(ok(await e.run({ cmd: 'migrate-type', from: 'meeting_note', action: 'retype', to: 'meeting-note' })).migrated).toBe(1)
    expect(err(await e.runRaw(' migrate-type {"from":"meeting-note","action":"retype","to":"Meeting Note"}')).code).toBe('invalid-args')
  })

  it('参数：retype 要带 to；子 agent 会话只读', async () => {
    const e = env()
    expect(err(await e.runRaw(' migrate-type {"from":"domain-term","action":"retype"}')).code).toBe('invalid-args')
    const sub = env({ delegationDepth: 1 })
    expect(err(await sub.run({ cmd: 'migrate-type', from: 'domain-term', action: 'forget' })).code).toBe('subagent-readonly')
  })
})
