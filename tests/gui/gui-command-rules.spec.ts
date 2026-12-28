import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, it, vi } from 'vitest'
import { COMMAND_RULES, QUERY_COMMANDS } from '../../src/gui/commands.ts'
import { memoryCommandSchema } from '../../src/gui/contract.ts'
import { env, err, ok } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'

// 期望值在这里单独写一份，不从规则表推：表里填错一条，这里对不上。

/** 在各道门之前就返回的查询命令。 */
const QUERIES = [
  'info', 'model-info', 'list-models', 'dialogue-records-state', 'semantic-test', 'semantic-ollama', 'semantic-state', 'search-output-state',
  'memory-detail', 'read-version', 'topic-groups', 'topic-graph', 'timeline', 'list-review-sessions', 'dreams-report', 'list-unlinked-projects', 'await-job',
]

/** 体检关闭时拒绝的命令。 */
const GOVERNANCE = new Set<string>([
  'resolve', 'apply-proposal', 'undo', 'promote', 'promote-memory', 'move-memory', 'keep-local', 'keep-local-memory', 'scan', 'suggest', 'draft-proposal', 'prepare-rule-edit', 'apply-rule-edit', 'raise-conflict',
])
/** 先认领待决项再执行的命令。 */
const CLAIMED = new Set<string>(['promote', 'keep-local', 'dismiss-overflow'])
/** 整条在一个写入段里的命令。 */
const SECTION = new Set<string>([
  'restore', 'promote-memory', 'keep-local-memory', 'move-memory', 'forget', 'hard-delete', 'confirm', 'edit-memory', 'merge-memories',
  'switch-project', 'dismiss-project-switch',
])
/** 不写任何东西的命令。 */
const READ_ONLY = new Set<string>(['draft-edit', 'plan-edits', 'draft-plan', 'draft-proposal', 'prepare-rule-edit'])
/** 自己写视图的命令。 */
const SELF_WRITING = new Set<string>(['scan', 'refresh-views', 'set-auto-checkup', 'set-model-selection', 'set-dreams', 'set-session-review'])

const ALL = memoryCommandSchema.options.map(o => o.shape.cmd.value)
const ACTIONS = ALL.filter(cmd => !QUERIES.includes(cmd))

describe('命令规则表', () => {
  it('查询命令和规则表合起来正好是全部命令，没有一条两边都在', () => {
    expect([...QUERY_COMMANDS].sort()).toEqual([...QUERIES].sort())
    expect([...QUERY_COMMANDS, ...Object.keys(COMMAND_RULES)].sort()).toEqual([...ALL].sort())
  })

  it.each(ACTIONS)('%s：受不受体检开关管、怎么执行、成功后重不重写视图', (cmd) => {
    expect((COMMAND_RULES as Record<string, unknown>)[cmd]).toEqual({
      needsGovernance: GOVERNANCE.has(cmd),
      run: CLAIMED.has(cmd) ? 'claim' : SECTION.has(cmd) ? 'section' : 'plain',
      views: READ_ONLY.has(cmd) ? 'none' : SELF_WRITING.has(cmd) ? 'self' : 'all',
    })
  })
})

describe('按规则表执行', () => {
  const layer = { kind: 'global' as const }

  /** 建好 mem_a，并让命令第一次读它时先跑 onRead。forget 从命令之外发起一次删除，和命令抢写入段。 */
  async function withRival(onRead: (read: () => Promise<unknown>, forget: () => Promise<unknown>) => Promise<void>) {
    const e = env()
    const mem = record({ id: 'mem_a', name: '甲', content: '用 pnpm' })
    await e.store.create(mem)
    // 在命令的异步上下文之外发起，才算另一个写入，不算命令段内的再进
    const outside = AsyncLocalStorage.snapshot()
    const forget = () => outside(() => e.store.writeSection(() => e.store.softDelete(mem)))
    const get = e.store.get.bind(e.store)
    vi.spyOn(e.store, 'get').mockImplementationOnce(async (...args) => {
      let found: Awaited<ReturnType<typeof get>>
      await onRead(async () => { found = await get(...args) }, forget)
      return found
    })
    return e
  }

  it('登记成 section 的整条占着写入段：读到之后才来的删除排在它后面，确认照样做成', async () => {
    expect(COMMAND_RULES.confirm.run).toBe('section')
    let forgotten: Promise<unknown> | undefined
    const e = await withRival(async (read, forget) => {
      await read()
      forgotten = forget()
    })
    expect(ok(await e.run({ cmd: 'confirm', memoryId: 'mem_a', layer })).memoryIds).toEqual(['mem_a'])
    expect(await forgotten).toBe(true)
  })

  it('登记成 plain 的不占写入段：执行到一半别处的删除照样做得完，它读到的是删掉之后的', async () => {
    expect(COMMAND_RULES['ignore-advice'].run).toBe('plain')
    // 占着写入段的话，这里会一直等到超时
    const e = await withRival(async (read, forget) => {
      expect(await forget()).toBe(true)
      await read()
    })
    const r = await e.run({ cmd: 'ignore-advice', type: 'bloat', memories: [{ memoryId: 'mem_a', layer, base: { updatedAt: 1, digest: 'd' } }] })
    expect(err(r).code).toBe('not-found')
  })
})
