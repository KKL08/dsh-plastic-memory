import { describe, expect, it } from 'vitest'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { UNSORTED_TITLE, readIndex } from '../../src/topic-index.ts'
import { env, ok, err, NOW, SESSION_WS } from '../helpers/gui-command-env.ts'
import { indexReceiptStep, ledgerSteps } from '../../src/governance/op-steps.ts'
import { record } from '../helpers/record.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { basisOf } from '../../src/governance/changeset.ts'

// organize-index 命令：借会话的模型整理一个范围的主题索引，结果交给 undo 整批撤销。模型换成按顺序回复的桩，其余是真的。

const global = { kind: 'global' } as const

function modelOf(replies: unknown[][]): SemanticLlm {
  let calls = 0
  return { model: 'stub', complete: async () => JSON.stringify({ operations: replies[calls++] ?? [] }) }
}

async function seed(e: ReturnType<typeof env>) {
  await e.store.create(record({ id: 'mem_a', name: '发版步骤', summary: '怎么发版', content: '发版的正文' }))
  await e.store.create(record({ id: 'mem_b', name: '回复语言', summary: '用中文回复', content: '回复语言的正文' }))
}
const topics = async (e: ReturnType<typeof env>) => {
  const { topics, unsorted } = readIndex((await e.store.readIndex(global))!)
  return { ...Object.fromEntries(topics.map(t => [t.name, t.memberIds])), [UNSORTED_TITLE]: [...unsorted].sort() }
}
const ASSIGN = { op: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版', about: '发版的步骤。' }

describe('organize-index', () => {
  it('整理全局的索引：回做成和跳过的个数、这次整理的记录；再发 undo 整批撤回', async () => {
    const e = env({ llm: modelOf([[ASSIGN, { op: 'rename', topic: '没有的', name: '新名' }]]) })
    await seed(e)
    const r = ok(await e.run({ cmd: 'organize-index', scope: global }))
    expect(r.organized).toEqual({ applied: 1, skipped: 1 })
    expect(r.isPartial).toBeUndefined()
    expect(await topics(e)).toEqual({ 发版: ['mem_a'], [UNSORTED_TITLE]: ['mem_b'] })
    const undone = ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect(undone.undoSkipped).toBeUndefined()
    expect(await topics(e)).toEqual({ [UNSORTED_TITLE]: ['mem_a', 'mem_b'] })
    expect(await e.decisions.listSettled()).toEqual([])
  })

  it('模型什么都不改：成功，没有可撤的记录', async () => {
    const e = env({ llm: modelOf([]) })
    await seed(e)
    const r = ok(await e.run({ cmd: 'organize-index', scope: global }))
    expect(r.organized).toEqual({ applied: 0, skipped: 0 })
    expect(r.decisionId).toBeUndefined()
  })

  it('体检关着也能整理、也能撤', async () => {
    const e = env({ llm: modelOf([[ASSIGN]]), governanceEnabled: false })
    await seed(e)
    const r = ok(await e.run({ cmd: 'organize-index', scope: global }))
    expect(r.organized).toEqual({ applied: 1, skipped: 0 })
    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
    expect(await topics(e)).toEqual({ [UNSORTED_TITLE]: ['mem_a', 'mem_b'] })
  })

  it('借来的会话拿不到模型、是子 agent 会话、项目路径不是绝对路径：各回各的错误，什么都不动', async () => {
    const noModel = env()
    await seed(noModel)
    expect(err(await noModel.run({ cmd: 'organize-index', scope: global })).code).toBe('llm-unavailable')
    const sub = env({ llm: modelOf([[ASSIGN]]), delegationDepth: 1 })
    expect(err(await sub.run({ cmd: 'organize-index', scope: global })).code).toBe('subagent-readonly')
    const relative = env({ llm: modelOf([]) })
    expect(err(await relative.run({ cmd: 'organize-index', scope: { kind: 'workspace', workspacePath: 'relative/path' } })).code).toBe('invalid-args')
  })

  it('这个范围正在体检：回忙；整理期间它的记录也撤不了', async () => {
    const e = env({ llm: modelOf([[ASSIGN]]) })
    await seed(e)
    const r = ok(await e.run({ cmd: 'organize-index', scope: global }))
    const held = await e.checkups.claim([global])
    expect(err(await e.run({ cmd: 'organize-index', scope: global })).code).toBe('busy')
    expect(err(await e.run({ cmd: 'undo', decisionId: r.decisionId! })).code).toBe('busy')
    if ('claims' in held) for (const c of held.claims) await c.release()
    ok(await e.run({ cmd: 'undo', decisionId: r.decisionId! }))
  })

  it('整理进行中：体检视图里这个范围「进行中」、占用者是整理，别的范围不受影响；做完两样都收起', async () => {
    const claimedOf = async () => (await e.readCheckupView()).scopes.map(s => [s.scope.kind, s.isInProgress, s.claimedBy])
    const during: unknown[] = []
    const e = env({ llm: { complete: async () => { during.push(await claimedOf()); return JSON.stringify({ operations: [] }) } } })
    await seed(e)
    await e.store.create(record({ id: 'mem_w', name: '分支命名', summary: '分支怎么起名', content: '分支命名的正文', scope: 'workspace', workspacePath: SESSION_WS }))
    ok(await e.run({ cmd: 'organize-index', scope: global }))
    expect(during[0]).toEqual([['global', true, 'organize'], ['workspace', false, undefined]])
    expect(await claimedOf()).toEqual([['global', false, undefined], ['workspace', false, undefined]])
  })

  it('整理一个项目的索引：只动这个项目的，全局的不动', async () => {
    const e = env({ llm: modelOf([[{ op: 'assign', memoryIds: ['mem_w'], from: UNSORTED_TITLE, to: '项目约定', about: '这个项目的约定。' }]]) })
    await seed(e)
    await e.store.create(record({ id: 'mem_w', name: '分支命名', summary: '分支怎么起名', content: '分支命名的正文', scope: 'workspace', workspacePath: SESSION_WS }))
    const r = ok(await e.run({ cmd: 'organize-index', scope: { kind: 'workspace', workspacePath: SESSION_WS } }))
    expect(r.organized).toEqual({ applied: 1, skipped: 0 })
    const project = readIndex((await e.store.readIndex({ kind: 'workspace', workspacePath: SESSION_WS }))!)
    expect(project.topics.map(t => [t.name, t.memberIds])).toEqual([['项目约定', ['mem_w']]])
    expect((await e.decisions.listSettled())[0]!.workspaces).toEqual([SESSION_WS])
    expect((await e.store.readIndex(global)) === undefined || readIndex((await e.store.readIndex(global))!).topics.length === 0).toBe(true)
  })
})

describe('撤销记忆梦境的批次', () => {
  /**
   * 记一条梦境批次：刷新乙的摘要、把甲归进「发版」，回执记在批次上。返回刷新摘要那条回执的 op，
   * 已标成采纳稿留下的（撤销只收采纳稿的回执，梦境自动的那条按 op 撤会回参数不合法）。
   */
  async function dreamEntry(e: ReturnType<typeof env>): Promise<string> {
    e.store.registerSteps(ledgerSteps(e.decisions))
    await e.decisions.addDreamsRun('run_1', { summary: '记忆梦境', workspace: 'global' }, 1)
    const b = (await e.store.get('mem_b', {}))!
    await applyChangeset([{ id: 'o1', kind: 'edit', memoryId: 'mem_b', scopeKey: 'global', basis: [basisOf(b)], patch: { summary: '梦境写的摘要' }, expect: { summary: b.summary } }],
      { entryId: 'run_1', by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: { info() {}, warn() {}, error() {} } })
    const r = await e.store.writeSection(() => e.store.applyIndexOp(global, { kind: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版', about: '发版的步骤。' }, {
      maxTopics: 30,
      prepare: async (op, plan) => { await e.decisions.appendIndexReceipt('run_1', { op, plan }); return [indexReceiptStep('run_1')] },
    }))
    expect(r.kind).toBe('applied')
    await e.store.writeSection(() => e.decisions.finishChangeRun('run_1', { writes: [] }))
    const op = (await e.decisions.listSettled()).find(d => d.id === 'run_1')!.changes![0]!.op
    await markAdopted(e.decisions, 'run_1', [op])
    return op
  }

  it('治理升级的总开关关着：梦境批次上采纳稿留下的回执照样能撤', async () => {
    const e = env({ governanceEnabled: false })
    await seed(e)
    await e.store.maintain(global)
    const op = await dreamEntry(e)
    ok(await e.run({ cmd: 'undo', decisionId: 'run_1', op }))
    expect((await e.store.get('mem_b', {}))?.summary).toBe('用中文回复')
    // 主题整理不随撤销还原
    expect(await topics(e)).toEqual({ 发版: ['mem_a'], [UNSORTED_TITLE]: ['mem_b'] })
  })

  it('这个范围正在整理、体检或做梦：回忙，什么都不动；放开之后能撤', async () => {
    const e = env()
    await seed(e)
    await e.store.maintain(global)
    const op = await dreamEntry(e)
    const held = await e.checkups.claim([global])
    expect(err(await e.run({ cmd: 'undo', decisionId: 'run_1', op })).code).toBe('busy')
    expect((await e.store.get('mem_b', {}))?.summary).toBe('梦境写的摘要')
    if ('claims' in held) for (const c of held.claims) await c.release()
    ok(await e.run({ cmd: 'undo', decisionId: 'run_1', op }))
    expect((await e.store.get('mem_b', {}))?.summary).toBe('用中文回复')
  })
})
