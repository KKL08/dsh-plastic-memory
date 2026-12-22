import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { z, type ZodType } from 'zod'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { dreamsRecordSchema } from '../../src/storage/schema.ts'
import { pendingDecisionSchema } from '../../src/governance/schema.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { dreamsRunReportSchema, scopeDreamsSchema } from '../../src/gui/contract.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 梦境报告、梦境记录、账本条目上的新字段：新版读写得到，旧版读到丢掉，写坏一处只丢那一处

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..')
const BETA1_TAG = 'v0.2.1-beta.1'
const NOW = 1_800_000_000_000
const quiet = { info() {}, warn() {}, error() {} }

const CAUSE = { step: 'organize-index', kind: 'model-error', hostCode: 'AUTH' }
const LAST_RESULT = { runId: 'run_1', kind: 'model-unavailable', by: 'auto', endedAt: NOW, steps: [{ name: 'organize-index', state: 'failed' }], usageTokens: 0 }
const RECEIPT = {
  id: 'op_1', op: 'chg_1', memoryId: 'mem_a', kind: 'edit', fields: ['name'], after: { name: '新名' }, status: 'active',
  scopeKey: 'global', isContent: false, trail: 't', confirmedAt: NOW,
}
const UNDONE = { id: 'op_2', op: 'chg_2', memoryId: 'mem_b', scopeKey: 'global', kind: 'edit', group: 'g_1', at: NOW + 10 }
const DREAMS_END = { state: 'partial', at: NOW + 5, reason: 'failed', cause: { step: 'tidy', kind: 'error', code: 'review-failed' } }
const ENTRY = {
  id: 'run_1', kind: 'brewing-dreams-run', memoryIds: ['mem_a'], summary: '记忆梦境', firstSeenAt: NOW, workspaces: ['global'],
  changes: [RECEIPT], settled: { verdict: 'batch-edited', at: NOW },
}
const RUN_REPORT = {
  entryId: 'run_1', scope: { kind: 'global' }, at: NOW, state: 'partial', stopReason: 'failed', stopCause: CAUSE, names: {}, indexOps: 0,
  changes: [],
  results: [{
    group: 'g_1', op: 'chg_3', fromKind: 'conflict', change: 'correct', newer: 'mem_new', older: 'mem_old', reason: '新的说法更准', excerpts: [],
    details: [{ memoryId: 'mem_old', kind: 'edit', fields: ['content'], before: { content: '旧' }, after: { content: '新' } }], targets: ['mem_old'],
  }],
  undoneChanges: [{ op: 'chg_2', ops: ['chg_2'], memoryId: 'mem_b', kind: 'edit', group: 'g_2' }],
}
const VIEW_RUN = { enabled: true, isOwn: false, run: { state: 'model-unavailable', at: NOW, failureCount: 1, cause: CAUSE } }

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** 侧表放在临时根里，按文件直接摆梦境记录、账本条目（模拟以后版本写下的或手改坏的）。 */
async function sidecarWorld() {
  const root = await tempDir('pm-dreams-shapes-')
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  const writeJson = async (dir: string, name: string, value: unknown) => {
    await mkdir(join(root, STATE_DIR, dir), { recursive: true })
    await writeFile(join(root, STATE_DIR, dir, `${name}.json`), JSON.stringify(value), 'utf8')
  }
  return {
    dreams: new DreamsStore(sidecar.dreams, sidecar.dreamMarks),
    decisions: new PendingDecisionsStore(sidecar.pending, sidecar.lock),
    writeRecord: (value: { id: string; [key: string]: unknown }) => writeJson('dreams', createHash('sha1').update(value.id).digest('hex'), value),
    writeEntry: (value: { id: string; [key: string]: unknown }) => writeJson('pending', value.id, value),
  }
}

/** 本地克隆有这个 tag 才从它取旧版源码；CI 的浅克隆没有 tag。只有 tag 不存在（rev-parse 退出码 1）算没有，其余 git 出错照常抛。 */
function hasTag(tag: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${tag}^{commit}`], { cwd: REPO, stdio: 'ignore' })
    return true
  } catch (err) {
    if ((err as { status?: number }).status === 1) return false
    throw err
  }
}

type OldSchemas = { record: ZodType; entry: ZodType; runReport: ZodType; scopeDreams: ZodType }

/** 上一个发布版（beta.1）的 schema：从 tag 取那一版的源码解到临时目录里导入。 */
async function beta1Schemas(): Promise<OldSchemas> {
  const dir = await tempDir('pm-beta1-src-')
  const tar = join(dir, 'src.tar')
  execFileSync('git', ['archive', '--format=tar', '-o', tar, BETA1_TAG, 'src'], { cwd: REPO })
  execFileSync('tar', ['-xf', tar, '-C', dir])
  await symlink(join(REPO, 'node_modules'), join(dir, 'node_modules'))
  const storage = await import(join(dir, 'src/storage/schema.ts'))
  const governance = await import(join(dir, 'src/governance/schema.ts'))
  const contract = await import(join(dir, 'src/gui/contract.ts'))
  return { record: storage.dreamsRecordSchema, entry: governance.pendingDecisionSchema, runReport: contract.dreamsRunReportSchema, scopeDreams: contract.scopeDreamsSchema }
}

/** 现在的 schema 去掉这次新加的字段：代表不认识这些键的旧版。CI 的浅克隆没有 tag，只跑这一条。 */
function strippedSchemas(): OldSchemas {
  const lastResult = dreamsRecordSchema.shape.lastResult.unwrap()
  const { dreamsEnd: _end, undoneChanges: _undone, ...entryShape } = pendingDecisionSchema.out.shape
  const { stopCause: _stop, undoneChanges: _rows, results, ...reportShape } = dreamsRunReportSchema.shape
  const { details: _details, targets: _targets, ...resultShape } = results.element.shape
  const { cause: _cause, ...runShape } = scopeDreamsSchema.shape.run.shape
  return {
    record: dreamsRecordSchema.extend({ lastResult: lastResult.omit({ cause: true }).optional() }),
    entry: z.object(entryShape),
    runReport: z.object({ ...reportShape, results: z.array(z.object(resultShape)) }),
    scopeDreams: scopeDreamsSchema.extend({ run: z.object(runShape) }),
  }
}

/** 不认识新字段的 schema 读新版写下的四样：都能解析，新字段丢掉，其余原样。 */
function expectOldReadsNew(old: OldSchemas): void {
  const record = old.record.safeParse(dreamsRecordSchema.parse({ id: 'global', lastResult: { ...LAST_RESULT, cause: CAUSE } }))
  expect(record.success).toBe(true)
  expect(record.data).toEqual({ id: 'global', lastResult: LAST_RESULT })

  const entry = old.entry.safeParse(pendingDecisionSchema.parse({ ...ENTRY, dreamsEnd: DREAMS_END, undoneChanges: [UNDONE] }))
  expect(entry.success).toBe(true)
  expect(entry.data).not.toHaveProperty('dreamsEnd')
  expect(entry.data).not.toHaveProperty('undoneChanges')
  expect(entry.data).toMatchObject({ id: 'run_1', changes: [RECEIPT] })

  const report = old.runReport.safeParse(dreamsRunReportSchema.parse(RUN_REPORT))
  expect(report.success).toBe(true)
  expect(report.data).not.toHaveProperty('stopCause')
  expect(report.data).not.toHaveProperty('undoneChanges')
  expect((report.data as { results: object[] }).results[0]).not.toHaveProperty('details')
  expect((report.data as { results: object[] }).results[0]).not.toHaveProperty('targets')

  const view = old.scopeDreams.safeParse(scopeDreamsSchema.parse(VIEW_RUN))
  expect(view.success).toBe(true)
  expect((view.data as { run: object }).run).not.toHaveProperty('cause')
}

describe('新字段在新版里读得到', () => {
  it('梦境记录带原因、账本条目带结局和撤过的项、报告和视图带新字段：解析后都还在', () => {
    expect(dreamsRecordSchema.parse({ id: 'global', lastResult: { ...LAST_RESULT, cause: CAUSE } }).lastResult?.cause).toEqual(CAUSE)
    const entry = pendingDecisionSchema.parse({ ...ENTRY, dreamsEnd: DREAMS_END, undoneChanges: [UNDONE] })
    expect(entry.dreamsEnd).toEqual(DREAMS_END)
    expect(entry.undoneChanges).toEqual([UNDONE])
    const report = dreamsRunReportSchema.parse(RUN_REPORT)
    expect(report.stopCause).toEqual(CAUSE)
    expect(report.results[0]?.details).toEqual(RUN_REPORT.results[0]!.details)
    expect(report.results[0]?.targets).toEqual(['mem_old'])
    expect(report.undoneChanges).toEqual(RUN_REPORT.undoneChanges)
    expect(scopeDreamsSchema.parse(VIEW_RUN).run.cause).toEqual(CAUSE)
  })

  it('原因、结局、撤过的项的取值是开放的：以后版本写的 kind、state、reason 照样读进来', () => {
    const futureCause = { kind: 'future-kind', code: 'future-code' }
    expect(dreamsRecordSchema.parse({ id: 'global', lastResult: { ...LAST_RESULT, cause: futureCause } }).lastResult?.cause).toEqual(futureCause)
    const futureEnd = { state: 'future-state', at: NOW, reason: 'future-reason', cause: futureCause }
    const futureUndone = { ...UNDONE, id: 'op_9', kind: 'future-kind' }
    const entry = pendingDecisionSchema.parse({ ...ENTRY, dreamsEnd: futureEnd, undoneChanges: [UNDONE, futureUndone] })
    expect(entry.dreamsEnd).toEqual(futureEnd)
    expect(entry.undoneChanges).toEqual([UNDONE, futureUndone])
    expect(dreamsRunReportSchema.parse({ ...RUN_REPORT, stopCause: futureCause }).stopCause).toEqual(futureCause)
    expect(scopeDreamsSchema.parse({ ...VIEW_RUN, run: { ...VIEW_RUN.run, cause: futureCause } }).run.cause).toEqual(futureCause)
  })

  it('以后版本给原因多加了字段：记录、账本、报告、视图四处都照常解析，原因的已知字段还在', () => {
    const widerCause = { kind: 'model-error', hostCode: 'AUTH', futureField: 'x' }
    const known = { kind: 'model-error', hostCode: 'AUTH' }
    expect(dreamsRecordSchema.parse({ id: 'global', lastResult: { ...LAST_RESULT, cause: widerCause } }).lastResult?.cause).toEqual(known)
    expect(pendingDecisionSchema.parse({ ...ENTRY, dreamsEnd: { ...DREAMS_END, cause: widerCause } }).dreamsEnd?.cause).toEqual(known)
    expect(dreamsRunReportSchema.parse({ ...RUN_REPORT, stopCause: widerCause }).stopCause).toEqual(known)
    expect(scopeDreamsSchema.parse({ ...VIEW_RUN, run: { ...VIEW_RUN.run, cause: widerCause } }).run.cause).toEqual(known)
  })

  it('做完的运行结局只有 state 和 at、不带停止原因：照常读进来', () => {
    const finished = { state: 'finished', at: NOW + 5 }
    expect(pendingDecisionSchema.parse({ ...ENTRY, dreamsEnd: finished }).dreamsEnd).toEqual(finished)
  })
})

describe('版本共存', () => {
  it.skipIf(!hasTag(BETA1_TAG))('beta.1（取自 tag）的 schema 读新写的梦境记录、账本条目、报告和视图：都能解析，新字段丢掉', { timeout: 30_000 }, async () => {
    expectOldReadsNew(await beta1Schemas())
  })

  it('现有 schema 去掉新字段的副本读新写的梦境记录、账本条目、报告和视图：都能解析，新字段丢掉', () => {
    expectOldReadsNew(strippedSchemas())
  })

  it('梦境记录里的原因写坏了（kind 是数字）：整条照常读，原因当成没有，梦境表仍算读全，lastResult 其余字段都在', async () => {
    const w = await sidecarWorld()
    await w.writeRecord({ id: 'all', enabled: true })
    await w.writeRecord({ id: 'global', lastResult: { ...LAST_RESULT, cause: { kind: 3 } }, failure: { count: 1, failedAt: NOW } })
    const state = await w.dreams.read()
    expect(state.isComplete).toBe(true)
    expect(state.settings.get('all')).toBe(true)
    const lastResult = state.records.get('global')?.lastResult
    expect(lastResult?.cause).toBeUndefined()
    expect(lastResult).toEqual(LAST_RESULT)
    expect(state.records.get('global')?.failure).toEqual({ count: 1, failedAt: NOW })
  })

  it('梦境记录里的原因整个是字符串：同样只丢原因', async () => {
    const w = await sidecarWorld()
    await w.writeRecord({ id: 'global', lastResult: { ...LAST_RESULT, cause: 'AUTH' } })
    const state = await w.dreams.read()
    expect(state.isComplete).toBe(true)
    expect(state.records.get('global')?.lastResult?.cause).toBeUndefined()
    expect(state.records.get('global')?.lastResult).toEqual(LAST_RESULT)
  })

  it.each([
    ['不是数组', 'basis-changed'],
    ['处数是 0', [{ step: 'edit', reason: 'basis-changed', n: 0 }]],
    ['少了原因', [{ step: 'edit', n: 2 }]],
  ])('梦境记录里跳过的按原因处数写坏了（%s）：整条照常读，只丢处数，总数和明细还在，梦境表仍算读全', async (_name, counts) => {
    const w = await sidecarWorld()
    const skipped = { items: [{ step: 'edit', kind: 'edit', target: 'mem_a', reason: 'basis-changed' }], total: 4 }
    await w.writeRecord({ id: 'global', lastResult: { ...LAST_RESULT, skipped: { ...skipped, counts } } })
    const state = await w.dreams.read()
    expect(state.isComplete).toBe(true)
    expect(state.records.get('global')?.lastResult).toEqual({ ...LAST_RESULT, skipped })
  })

  it('账本条目里撤过的项写坏了：条目照常读，撤过的项当成没有，回执和结局都在', async () => {
    const w = await sidecarWorld()
    await w.writeEntry({ ...ENTRY, dreamsEnd: DREAMS_END, undoneChanges: [UNDONE, { id: 'op_3', op: 7 }] })
    const listing = await w.decisions.listSettledChecked()
    expect(listing.isComplete).toBe(true)
    expect(listing.entries).toHaveLength(1)
    const entry = listing.entries[0]!
    expect(entry.undoneChanges).toBeUndefined()
    expect(entry.changes).toEqual([RECEIPT])
    expect(entry.dreamsEnd).toEqual(DREAMS_END)
  })

  it('账本条目里结局的原因写坏了：只丢原因，结局的 state、reason、at 还在', async () => {
    const w = await sidecarWorld()
    await w.writeEntry({ ...ENTRY, dreamsEnd: { ...DREAMS_END, cause: { kind: 3 } }, undoneChanges: [UNDONE] })
    const listing = await w.decisions.listSettledChecked()
    expect(listing.isComplete).toBe(true)
    const { cause: _cause, ...endWithoutCause } = DREAMS_END
    expect(listing.entries[0]!.dreamsEnd).toEqual(endWithoutCause)
    expect(listing.entries[0]!.undoneChanges).toEqual([UNDONE])
  })

  it('账本条目里整个结局写坏了：条目照常读，结局当成没有，其余不受影响', async () => {
    const w = await sidecarWorld()
    await w.writeEntry({ ...ENTRY, dreamsEnd: { state: 'partial' }, undoneChanges: [UNDONE] })
    const listing = await w.decisions.listSettledChecked()
    expect(listing.isComplete).toBe(true)
    const entry = listing.entries[0]!
    expect(entry.dreamsEnd).toBeUndefined()
    expect(entry.changes).toEqual([RECEIPT])
    expect(entry.undoneChanges).toEqual([UNDONE])
  })
})
