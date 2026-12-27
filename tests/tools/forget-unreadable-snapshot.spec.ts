import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { SNAPSHOTS_DIR } from '../../src/storage/paths.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { REDACTED_PLACEHOLDER, type MemorySnapshot } from '../../src/governance/schema.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { MemoryStore } from '../../src/store.ts'
import { executeForget, type ForgetResult } from '../../src/tools/forget.ts'
import { goneCopies } from '../../src/tools/workspace-gate.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { corruptFile } from '../helpers/read-faults.ts'

// 遗忘含密钥的记忆时有一份快照读不出：读得出的照样脱敏、记忆照删，结果要说清还有一份没处理。真实目录。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。

const quiet = { info() {}, warn() {}, error() {} }

describe('遗忘含密钥的记忆时，两份旧快照里有一份读不出', () => {
  let root: string
  let isCompleteBefore: boolean
  let result: ForgetResult
  let isMemoryLeft: boolean
  let readableSnapshot: MemorySnapshot | undefined
  let unreadableSnapshot: MemorySnapshot | undefined
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'pm-forget-unreadable-'))
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet }), quiet, sidecar.recallStats)
    const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store) })
    const decisions = new PendingDecisionsStore(sidecar.pending)
    const memory = record({ id: 'mem_s', content: FAKE_SECRET.sk })
    await store.create(memory)
    const capture = (description: string) => snapshots.capture({ operation: 'manual', description, records: [memory] }, 100)
    const readable = await capture('读得出的')
    const unreadable = await capture('读不出的')
    const fault = await corruptFile(join(root, STATE_DIR, SNAPSHOTS_DIR, `${unreadable.id}.json`))
    isCompleteBefore = (await snapshots.listChecked()).isComplete
    result = await executeForget({ ids: ['mem_s'], reason: '用户要求' }, { workspacePath: undefined }, { store, snapshots, decisions, now: () => 200, log: quiet })
    isMemoryLeft = (await store.get('mem_s')) !== undefined
    readableSnapshot = await snapshots.get(readable.id)
    await fault.restore()
    unreadableSnapshot = await snapshots.get(unreadable.id)
  })
  afterAll(async () => { await rm(root, { recursive: true, force: true }) })

  it('前提：遗忘时快照没读全，读不出的那份恢复后里面还是明文', () => {
    expect(isCompleteBefore).toBe(false)
    expect(unreadableSnapshot?.data[0]?.content).toBe(FAKE_SECRET.sk)
  })

  it('读得出的那份已脱敏，记忆已物理删除', () => {
    expect(readableSnapshot?.data[0]).toMatchObject({ redacted: true, content: REDACTED_PLACEHOLDER })
    expect(result.hardDeleted).toEqual(['mem_s'])
    expect(isMemoryLeft).toBe(false)
  })

  it.fails('结果不说快照里的副本已脱敏', () => {
    expect(result.message).not.toContain('快照里的副本已脱敏')
  })

  // 不管整句怎么措辞：同一句里要有份数和否定，只说「1 份已处理」不算
  it.fails('结果说有 1 份没处理', () => {
    expect(result.message.split(/[。；\n]/)).toContainEqual(expect.stringMatching(/^(?=.*(?<!\d)1 份)(?=.*(没|未|失败))/))
  })

  it.fails('结果说没处理的在哪个目录', () => {
    expect(result.message).toContain(SNAPSHOTS_DIR)
  })
})
