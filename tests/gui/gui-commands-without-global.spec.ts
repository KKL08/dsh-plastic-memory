import { describe, expect, it } from 'vitest'
import type { Scope } from '../../src/scope.ts'
import { refOf, wsScope } from '../helpers/gui-command-edits.ts'
import { env, err, ok, SESSION_WS } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'

// 借来的会话不用全局记忆时，界面里改全局记忆、撤销提升，缺省拒绝，带放行才动。

const GLOBAL: Scope = { kind: 'global' }

describe('借来的会话不用全局记忆', () => {
  it('改一条全局记忆：缺省被拒，带放行才改', async () => {
    const e = env({ usesGlobal: false })
    await e.store.create(record({ id: 'mem_g', name: '全局事实' }))
    const edit = { cmd: 'edit-memory' as const, ...await refOf(e, 'mem_g', GLOBAL), content: '新正文', name: '新名称', summary: '新摘要', tags: [] }
    expect(err(await e.run(edit))).toMatchObject({ code: 'cross-workspace', rejected: [{ id: 'mem_g', workspacePath: 'global' }] })
    expect((await e.store.get('mem_g', GLOBAL))?.content).toBe('内容')
    ok(await e.run({ ...edit, allowCrossWorkspace: true }))
    expect((await e.store.get('mem_g', GLOBAL))?.content).toBe('新正文')
  })

  it('撤销用全局的会话做的提升：带放行能撤，全局那份没有了，项目那份在用', async () => {
    const promoter = env()
    await promoter.store.create(record({ id: 'mem_m', name: '要提升的', scope: 'workspace', workspacePath: SESSION_WS }))
    const { decisionId } = ok(await promoter.run({ cmd: 'promote-memory', memoryId: 'mem_m', layer: wsScope }))
    expect((await promoter.store.get('mem_m', GLOBAL))?.scope).toBe('global')

    const e = env({ usesGlobal: false })
    expect(err(await e.run({ cmd: 'undo', decisionId: decisionId! })).code).toBe('cross-workspace')
    ok(await e.run({ cmd: 'undo', decisionId: decisionId!, allowCrossWorkspace: true }))
    expect(await e.store.copiesOf('mem_m')).toEqual([wsScope])
    expect(await e.store.get('mem_m', wsScope)).toMatchObject({ status: 'active', scope: 'workspace', workspacePath: SESSION_WS })
  })

  it('全局记忆移到本项目：原来指向另一条全局记忆的关联还在', async () => {
    const e = env({ usesGlobal: false })
    await e.store.create(record({ id: 'mem_other', name: '另一条全局' }))
    await e.store.create(record({ id: 'mem_g', name: '要移走的', related: ['mem_other'] }))
    const moved = ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_g', workspacePath: SESSION_WS }))
    expect(moved).not.toHaveProperty('droppedLinks')
    expect((await e.store.get('mem_g', wsScope))?.related).toEqual(['mem_other'])
  })
})
