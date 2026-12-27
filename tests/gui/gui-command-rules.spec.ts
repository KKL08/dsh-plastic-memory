import { describe, expect, it } from 'vitest'
import { COMMAND_RULES, QUERY_COMMANDS } from '../../src/gui/commands.ts'
import { memoryCommandSchema } from '../../src/gui/contract.ts'

// 期望值在这里单独写一份，不从规则表推：表里填错一条，这里对不上。

/** 在各道门之前就返回的查询命令。 */
const QUERIES = [
  'info', 'model-info', 'list-models', 'dialogue-records-state', 'semantic-test', 'semantic-ollama', 'semantic-state', 'search-output-state',
  'memory-detail', 'read-version', 'topic-groups', 'topic-graph', 'timeline', 'list-review-sessions', 'dreams-report', 'await-job',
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
