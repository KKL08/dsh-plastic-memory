import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { Scope } from '../../src/scope.ts'
import type { ScopeReadResult } from '../../src/storage/table.ts'
import { checkupEnv, stubModel, type CheckupEnv } from '../helpers/checkup-env.ts'
import { record } from '../helpers/record.ts'
import { corruptFile } from '../helpers/read-faults.ts'

// 用户把一条提升候选定为「留在本项目」之后，体检时它的记忆文件读不出：不能当成记忆不在了，把结论删掉。真实目录。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。

const P = '/proj/a'
const SCOPE: Scope = { kind: 'workspace', workspacePath: P }
const candidate = (id: string) => record({ id, name: id, content: `${id} 的正文`, scope: 'workspace', workspacePath: P, globalCandidate: true })

describe('体检时，定为「留在本项目」的那条记忆的文件解析不了', () => {
  let e: CheckupEnv
  let kept: PendingDecision | undefined
  let whileBroken: ScopeReadResult
  let ledger: PendingDecision[]
  let isCompleted: boolean
  beforeAll(async () => {
    e = await checkupEnv()
    await e.store.create(candidate('mem_kept'))
    await e.scan({ target: { kind: 'scope', scope: SCOPE }, llm: stubModel() })
    await e.decisions.settle((await e.decisions.list())[0]!.id, 'keep-local', e.clock.now)
    kept = (await e.decisions.listSettled())[0]
    await e.store.create(candidate('mem_new'))
    // id 行还在，认得出是谁，只是解析不了
    const { filePath } = (await e.store.locate('mem_kept', SCOPE))!
    const fault = await corruptFile(filePath, text => text.replace(/^type: .*$/m, 'type: ['))
    whileBroken = await e.store.readRaw(SCOPE)
    e.clock.now += 1
    await e.scan({ target: { kind: 'scope', scope: SCOPE }, llm: stubModel() })
    ledger = (await e.decisions.listAllChecked()).entries
    isCompleted = (await e.checkups.list()).some(r => r.completed?.startedAt === e.clock.now)
    await fault.restore()
  })
  afterAll(async () => { await e.close() })

  it('前提：结论记下了；体检时这个项目读得出目录、读不出那一条', () => {
    expect(kept?.settled?.verdict).toBe('keep-local')
    expect(whileBroken.records.map(r => r.record.id)).toEqual(['mem_new'])
    expect(whileBroken.directoryNotes.some(n => n.code === 'dir-unreadable')).toBe(false)
    expect(whileBroken.quarantined).toHaveLength(1)
  })

  it('同一个项目里别的记忆的新候选照常登记，这次体检照常算做完', () => {
    expect(ledger.filter(d => d.settled === undefined).map(d => d.memoryIds)).toEqual([['mem_new']])
    expect(isCompleted).toBe(true)
  })

  it.fails('「留在本项目」的结论还在', () => {
    expect(ledger.find(d => d.id === kept?.id)?.settled?.verdict).toBe('keep-local')
  })
})
