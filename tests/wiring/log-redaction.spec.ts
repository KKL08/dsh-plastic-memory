import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import { copyKey, scanContentFingerprint } from '../../src/governance/changeset.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import { diagnosticLogger } from '../../src/hosts/dsh/apply.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { GLOBAL_DIR, HISTORY_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { executeSave } from '../../src/tools/save.ts'
import { executeSnapshotTool } from '../../src/tools/snapshot.ts'
import { coreInputs } from '../helpers/core-inputs.ts'
import { NOW, ok, root } from '../helpers/gui-command-env.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { ruleCard } from '../helpers/rule-edit-card.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})

const raw = `读写失败 ${FAKE_SECRET.sk}\r\napi_key＝TESTONLY12345678`
const masked = '读写失败 [已隐藏] [已隐藏]'

function capture() {
  const host = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  return { host, log: diagnosticLogger(host) }
}

it('宿主日志逐项遮两级密钥，调用栈只含一次消息，无栈取消息，重复遮盖不变', () => {
  const { host, log } = capture()
  const detail = { n: 1 }
  log.info(raw, detail)
  expect(host.info).toHaveBeenCalledWith(masked, detail)
  expect(host.info.mock.calls[0]![1]).toBe(detail)
  const error = new Error(raw)
  error.stack = `Error: ${raw}\n  at read (${FAKE_SECRET.sk})`
  diagnosticLogger(log).error(raw, error)
  expect(host.error).toHaveBeenCalledWith(masked, `Error: ${masked}   at read ([已隐藏])`)
  delete error.stack
  log.warn(raw, error)
  expect(host.warn).toHaveBeenCalledWith(masked, masked)
  log.info('原因', raw)
  expect(host.info).toHaveBeenCalledWith('原因', masked)
})

// 在账本存储边界注入故障。清扫和释放认领只在写成后失败，避免干扰准备阶段。
class Ledger extends InMemoryKvTable<PendingDecision> {
  fault = ''
  written = false
  override async put(key: string, value: PendingDecision) {
    if (this.fault === '结清' || this.fault === '撤销' || (this.fault === '回执' && value.indexRun?.receipts.length)) throw new Error(raw)
    await super.put(key, value)
    this.written = true
  }
  override async list() {
    if (this.written && this.fault === '清扫') {
      this.fault = ''
      throw new Error(raw)
    }
    return super.list()
  }
  override async claim(key: string) {
    const release = await super.claim(key)
    if (release === undefined) return
    return async () => {
      await release()
      if (this.written && this.fault === '收尾') throw new Error(raw)
    }
  }
  override async delete(key: string) {
    if (this.fault === '回执') throw new Error(raw)
    return super.delete(key)
  }
}

it.each(['收尾', '清扫'])('保留全局规定后%s失败，仍返回保留成功，日志只含遮盖后的消息', async fault => {
  const { log, host } = capture()
  const table = new Ledger()
  const decisions = new PendingDecisionsStore(table, { run: fn => fn(), isExclusive: () => true })
  const g = record()
  await table.put('pd_card', {
    id: 'pd_card', kind: 'global-default', memoryIds: [g.id], summary: '另有规定', firstSeenAt: 1, fingerprint: 'fp',
    memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: g.id })]: scanContentFingerprint(g) },
  })
  table.written = false
  table.fault = fault
  const result = await decisions.keepGlobalDefault('pd_card', { cardFingerprint: 'fp', base: { updatedAt: g.updatedAt, digest: editFingerprint(g) } }, async () => g, NOW, message => log.warn(message))
  expect(result.kind).toBe('kept')
  expect(host.warn).toHaveBeenCalledWith(`保留之后${fault === '收尾' ? '收尾出错（结果已定，不受影响）' : '清扫账本出错'}：${masked}`)
})

it.each([
  ['收尾', '改指令文件那一句之后收尾出错（结果已定，不受影响）', 'applied'],
  ['清扫', '改指令文件那一句之后清扫账本出错', 'applied'],
  ['结清', '改指令文件那一句之后结清没写上', 'rolled-back'],
  ['撤销', '那一句已换回，条目没能回到未决', 'reverted-unrecorded'],
])('修改指令时%s失败，结果不变，日志只含遮盖后的消息', async (fault, reason, outcome) => {
  const { log, host } = capture()
  const table = new Ledger()
  const c = await ruleCard({ env: { log, wrapPending: () => table } })
  const credentialId = await c.prepare()
  table.written = false
  if (fault !== '撤销') table.fault = fault
  let result = ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId }))
  if (fault === '撤销') {
    table.fault = fault
    const { operationId } = result.ruleEdit as { operationId: string }
    result = ok(await c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId }))
  }
  expect(result.ruleEdit?.outcome).toBe(outcome)
  expect(host.warn).toHaveBeenCalledWith(`${fault === '撤销' ? '' : '[plastic-memory] '}${reason}：${masked}`)
})

function assembled() {
  const { host, log } = capture()
  const inputs = coreInputs(root)
  const core = assembleCore({ ...inputs, log })
  onTestFinished(async () => { for (const { run } of [...core.cleanups].reverse()) await run() })
  return { ...core, host, memoryRoot: inputs.environment.memoryRoot }
}

it('只换主题时记回执和收尾都失败，仍返回更新成功和跳过提示，两条异常都走宿主日志', async () => {
  const { store, toolDeps, host } = assembled()
  const table = new Ledger()
  table.fault = '回执'
  const m = record()
  await store.create(m)
  await store.maintain({ kind: 'global' })
  const before = await store.get(m.id)
  const index = await store.readIndex({ kind: 'global' })
  const result = await executeSave({ action: 'update', id: m.id, topic: '发版', sourceMode: 'user-explicit' }, {}, {
    ...toolDeps.save, decisions: new PendingDecisionsStore(table),
  })
  expect(result).toMatchObject({ kind: 'updated', warnings: [{ code: 'topic-skipped' }] })
  expect(result.kind === 'updated' && result.record).toEqual(before)
  expect(await store.readIndex({ kind: 'global' })).toEqual(index)
  expect(host.warn).toHaveBeenCalledTimes(2)
  expect(host.warn).toHaveBeenCalledWith('[plastic-memory] 换主题没有做：这一步的回执没记上', expect.stringMatching(/^IndexReceiptUnrecorded: 整理记录 .*没有接着改 +at [^\r\n]+$/))
  expect(host.warn).toHaveBeenCalledWith('[plastic-memory] 换主题的记录没收尾', expect.stringMatching(/^Error: 读写失败 \[已隐藏\] \[已隐藏\] +at [^\r\n]+$/))
})

it('恢复快照时历史读不全，撤版本的警告走宿主日志并遮盖记忆标识', async () => {
  const { store, snapshots, toolDeps, host, memoryRoot } = assembled()
  const m = record({ id: FAKE_SECRET.sk })
  await store.create(m)
  const snap = await snapshots.capture({ operation: 'manual', description: '备份', records: [m] }, NOW)
  const dir = join(memoryRoot, GLOBAL_DIR, HISTORY_DIR, m.id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, '19990101T000000000Z.md'), '损坏')
  const result = await executeSnapshotTool({ action: 'restore', snapshotId: snap.id, overwriteChanged: true }, { workspacePath: undefined }, { ...toolDeps.snapshot, now: () => NOW })
  expect(result).toMatchObject({ kind: 'restored', restored: [m.id] })
  expect(host.warn).toHaveBeenCalledWith(`历史读不全，未找到待撤销版本：记忆 [已隐藏]，快照 ${snap.id}`)
})

it('补做时目录标记读失败，日志遮盖并折行，目录诊断保留原话且没有调用栈', async () => {
  const { log, host } = capture()
  const journal = new OpJournal({ path: join(root, 'journal.sqlite'), log })
  onTestFinished(() => journal.close())
  const table = new FileTable({ root, stats: new InMemoryKvTable(), log, journal })
  const dir = join(root, workspaceDirName('/projects/demo'))
  await mkdir(dir)
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(readFile).mockImplementation(async (path, options) => {
    if (path === join(dir, WORKSPACE_MARKER)) throw new Error(raw)
    return fs.readFile(path, options)
  })
  onTestFinished(() => { vi.mocked(readFile).mockReset() })
  const target = { kind: 'write' as const, memoryId: 'mem_a', dir, fields: ['content'], after: 'f2' }
  journal.begin({ op: 'op_a', at: NOW, target, steps: [] })
  await table.inSection(async () => {})
  const { directoryNotes } = await table.readScope([dir])
  expect(directoryNotes[0]?.text).toBe(`目录读取失败：${dir}（${raw}）`)
  expect(host.warn).toHaveBeenCalledWith(`[plastic-memory] 补做被打断的操作 op_a 失败，下次写入时再试（目录读取失败：${dir}（${masked}））`)
})
