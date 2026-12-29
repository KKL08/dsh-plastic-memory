import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, HISTORY_DIR, INDEX_FILE, STATE_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { MemoryStore, type MemoryLogger } from '../../src/store.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { REDACTED_PLACEHOLDER, memorySnapshotSchema, type MemorySnapshot } from '../../src/governance/schema.ts'
import { runRuleScan } from '../../src/governance/rule-scan.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { executeSnapshotTool } from '../../src/tools/snapshot.ts'
import { goneCopies } from '../../src/tools/workspace-gate.ts'
import { createSaveTool } from '../../src/tools/save-tool.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import type { RejectCode, WarningCode } from '../../src/contract-codes.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record as baseRecord, candidate } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { writesDuring } from '../helpers/fs-writes.ts'
import { indexedIds, isIndexPath } from '../helpers/topic-index.ts'
import { INDEX_DIR } from '../../src/storage/index-store.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { scopeAt } from '../../src/scope.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { userTurnLog } from '../helpers/session-log.ts'

// 含密钥的记忆被遗忘时立即物理删除，所有快照里不留明文，且不破坏快照里的其他记录；
// 疑似密钥保存时被拦下确认。
// forget 场景全部用真实目录（FileTable + .state 侧表）。

// 进程边界的失败注入：写快照重写的临时文件写到一半失败、或临时文件写完后 rename 失败（只触发一次）。
// 不设故障时原样透传。写调用另由 helpers/fs-writes.ts 记录（看硬删除外有没有写别的文件）。
type FsFault = { op: 'writeFile'; when: (path: string) => boolean } | { op: 'rename'; when: (from: string, to: string) => boolean }
const { faults } = vi.hoisted(() => ({ faults: { next: undefined as FsFault | undefined } }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const injected = () => Object.assign(new Error('ENOSPC: injected failure'), { code: 'ENOSPC' })
  const writeFile = vi.fn(async (...args: Parameters<typeof actual.writeFile>) => {
    const fault = faults.next
    if (fault?.op === 'writeFile' && fault.when(String(args[0]))) {
      faults.next = undefined
      await actual.writeFile(args[0], String(args[1]).slice(0, Math.floor(String(args[1]).length / 2)), 'utf8')
      throw injected()
    }
    return actual.writeFile(...args)
  })
  const rename = vi.fn(async (...args: Parameters<typeof actual.rename>) => {
    const fault = faults.next
    if (fault?.op === 'rename' && fault.when(String(args[0]), String(args[1]))) {
      faults.next = undefined
      throw injected()
    }
    return actual.rename(...args)
  })
  return (await import('../helpers/fs-writes.ts')).recordWrites({ ...actual, writeFile, rename })
})
afterEach(() => { faults.next = undefined })

const WS = '/home/dev/proj-s1'
const SECRET_CRITICAL: RejectCode = 'secret-critical'
const SECRET_SUSPECTED_REJECT: RejectCode = 'secret-suspected'
const SECRET_SUSPECTED_WARNING: WarningCode = 'secret-suspected'
/** 疑似级（无厂商特征）的样本：只命中「通用 api_key 赋值」 */
const SUSPECTED_TEXT = 'api_key: TESTONLY0000000000000'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-secret-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const wsDir = () => join(root, workspaceDirName(WS))
const snapDir = () => join(root, STATE_DIR, 'snapshots')
const wsRec = (partial: Partial<MemoryRecord> = {}) => baseRecord({
  type: 'preference', scope: 'workspace', workspacePath: WS,
  createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, lastConfirmedAt: 1_700_000_000_000,
  ...partial,
})

function harness() {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
  const table = new FileTable({ root, stats: sidecar.recallStats })
  const store = new MemoryStore(table, undefined, sidecar.recallStats)
  // 同接线层：快照落盘后按副本复核
  const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store) })
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  return {
    store, table, snapshots, sidecar,
    forget: (ids: string[], reason = '含密钥', log?: MemoryLogger) =>
      executeForget({ ids, reason }, { workspacePath: WS }, { store, snapshots, decisions, ...(log !== undefined ? { log } : {}) }),
    snapshot: (args: Parameters<typeof executeSnapshotTool>[0]) => executeSnapshotTool(args, { workspacePath: WS }, { store, snapshots }),
  }
}

/** 记忆目录下（.state/ 除外）全部文件与目录的相对路径。 */
async function listTree(dir: string, base = dir): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (relative(base, path) === STATE_DIR) continue
    out.push(relative(base, path))
    if (entry.isDirectory()) out.push(...await listTree(path, base))
  }
  return out.sort()
}
/** 快照文件的原始 JSON（不过 schema，按落盘字节读）。 */
async function rawSnapshot(id: string): Promise<{ text: string; json: { data: Array<Record<string, unknown>> } }> {
  const text = await readFile(join(snapDir(), `${id}.json`), 'utf8')
  return { text, json: JSON.parse(text) }
}
const rawRecordJson = async (snapId: string, memId: string) =>
  JSON.stringify((await rawSnapshot(snapId)).json.data.find(r => r.id === memId))

/** 记忆目录（.state/ 除外）里所有文件文本拼起来，查明文残留用。 */
async function allMemoryText(): Promise<string> {
  const texts: string[] = []
  for (const rel of await listTree(root)) {
    if ((await stat(join(root, rel))).isFile()) texts.push(await readFile(join(root, rel), 'utf8'))
  }
  return texts.join('\n')
}

describe('使用全角分隔符的疑似密钥', () => {
  const value = 'TESTONLY12345678'
  const content = `access_token＝"${value}"`

  it('保存前要求确认，未确认时不落盘', async () => {
    const { store, snapshots } = harness()
    const deps = { store, snapshots, registry, workspacePath: WS, session: { id: 's', lastSeq: 1 } }
    const result = await runSavePipeline(candidate({ scope: 'workspace', content }), deps)
    expect(result).toMatchObject({ kind: 'rejected', code: SECRET_SUSPECTED_REJECT })
    expect(await store.query({ scope: scopeAt(WS) })).toHaveLength(0)
  })

  it('确认后保存原文并保留疑似密钥警告', async () => {
    const { store, snapshots } = harness()
    const deps = { store, snapshots, registry, workspacePath: WS, session: { id: 's', lastSeq: 1 } }
    const result = await runSavePipeline(candidate({ scope: 'workspace', content, allowSecret: true }), deps)
    if (result.kind !== 'saved') throw new Error(result.kind)
    expect(result.warnings?.map(w => w.code)).toEqual([SECRET_SUSPECTED_WARNING])
    expect((await store.get(result.record.id, scopeAt(WS)))?.content).toBe(content)
  })

  it('工具遗忘已有条目时物理删除文件，归档里也不留副本', async () => {
    const h = harness()
    await h.store.create(wsRec({ id: 'mem_key', name: '部署凭证', content }))
    expect((await h.forget(['mem_key'])).hardDeleted).toEqual(['mem_key'])
    expect((await listTree(wsDir())).filter(p => p.endsWith('.md') && !isIndexPath(join(wsDir(), p)))).toEqual([])
  })

  it('工具遗忘时，既有快照和本次快照里的疑似密钥都脱敏', async () => {
    const h = harness()
    await h.store.create(wsRec({ id: 'mem_key', content: `api_key：${value}` }))
    const manual = await h.snapshot({ action: 'create', memoryIds: ['mem_key'] })
    if (manual.kind !== 'created') throw new Error(manual.kind)
    expect((await rawSnapshot(manual.snapshotId)).text).toContain(value)

    const result = await h.forget(['mem_key'])
    for (const id of [manual.snapshotId, result.snapshotId!]) {
      const { text, json } = await rawSnapshot(id)
      expect(text).not.toContain(value)
      expect(json.data[0]).toMatchObject({ id: 'mem_key', redacted: true, content: REDACTED_PLACEHOLDER })
    }
  })
})

describe('密钥硬删', () => {
  it('forget 对每条目标跑密钥检测，命中任一级 → 物理删除文件（顶层与 .archive/ 都没有），结果注明硬删条目', async () => {
    const h = harness()
    const inContent = wsRec({ id: 'mem_c', name: '正文带密钥', content: `部署用 ${FAKE_SECRET.sk}` })
    const inName = wsRec({ id: 'mem_n', name: FAKE_SECRET.github, content: '干净正文' })
    const inSummary = wsRec({ id: 'mem_s', name: '摘要带疑似密钥', summary: SUSPECTED_TEXT })
    const inTags = wsRec({ id: 'mem_t', name: '标签带密钥', tags: [FAKE_SECRET.aws] })
    const clean = wsRec({ id: 'mem_clean', name: '干净条目', content: '用 pnpm 管理依赖' })
    for (const r of [inContent, inName, inSummary, inTags, clean]) await h.store.create(r)

    const result = await h.forget(['mem_c', 'mem_n', 'mem_s', 'mem_t', 'mem_clean'])

    expect(result.ok).toBe(true)
    expect([...result.hardDeleted].sort()).toEqual(['mem_c', 'mem_n', 'mem_s', 'mem_t'])
    expect([...result.forgotten].sort()).toEqual(['mem_c', 'mem_clean', 'mem_n', 'mem_s', 'mem_t'])
    for (const id of result.hardDeleted) {
      expect(result.message).toContain(id)
      expect(await h.store.get(id, { workspacePath: WS })).toBeUndefined()
    }
    // 顶层与 .archive/ 只剩软删的干净条目
    const tree = await listTree(wsDir())
    expect(tree.filter(p => p.endsWith('.md') && !isIndexPath(join(wsDir(), p)))).toEqual([join(ARCHIVE_DIR, '干净条目.md')])
    expect((await h.store.get('mem_clean', { workspacePath: WS }))?.status).toBe('deleted')
    const text = await allMemoryText()
    for (const secret of [FAKE_SECRET.sk, FAKE_SECRET.github, FAKE_SECRET.aws, SUSPECTED_TEXT]) expect(text).not.toContain(secret)
  })

  it('本次快照与 .state/snapshots/ 里所有含该 id 的既有快照：命中字段替换为占位文本，其余字段与其他记录一字不动，仍过 schema，tmp + rename 原子重写', async () => {
    const h = harness()
    const secret = wsRec({ id: 'mem_key', name: '部署凭证', summary: '部署脚本的凭证', tags: ['deploy'], content: `token 是 ${FAKE_SECRET.sk}` })
    const other = wsRec({ id: 'mem_other', name: '包管理', content: '用 pnpm' })
    await h.store.create(secret)
    await h.store.create(other)
    const withBoth = await h.snapshot({ action: 'create', memoryIds: ['mem_key', 'mem_other'] })
    const onlyOther = await h.snapshot({ action: 'create', memoryIds: ['mem_other'] })
    if (withBoth.kind !== 'created' || onlyOther.kind !== 'created') throw new Error('snapshot create failed')
    const otherBefore = await rawRecordJson(withBoth.snapshotId, 'mem_other')
    const untouchedBefore = await rawSnapshot(onlyOther.snapshotId)
    const inoBefore = (await stat(join(snapDir(), `${withBoth.snapshotId}.json`))).ino
    const untouchedIno = (await stat(join(snapDir(), `${onlyOther.snapshotId}.json`))).ino

    const result = await h.forget(['mem_key'])
    expect(result.hardDeleted).toEqual(['mem_key'])

    for (const snapId of [withBoth.snapshotId, result.snapshotId!]) {
      const { text, json } = await rawSnapshot(snapId)
      expect(text).not.toContain(FAKE_SECRET.sk)
      expect(memorySnapshotSchema.safeParse(json).success).toBe(true)
      const redacted = json.data.find(r => r.id === 'mem_key')!
      expect(redacted.redacted).toBe(true)
      expect(redacted.content).toBe(REDACTED_PLACEHOLDER)
      // 未命中的字段原样保留
      expect(redacted).toMatchObject({ name: '部署凭证', summary: '部署脚本的凭证', tags: ['deploy'], createdAt: secret.createdAt })
    }
    // 同快照里的其他记录字节级不变
    expect(await rawRecordJson(withBoth.snapshotId, 'mem_other')).toBe(otherBefore)
    // 不含该 id 的快照不重写
    expect((await rawSnapshot(onlyOther.snapshotId)).text).toBe(untouchedBefore.text)
    expect((await stat(join(snapDir(), `${onlyOther.snapshotId}.json`))).ino).toBe(untouchedIno)
    // 原子路径：重写换了 inode（tmp + rename，不是原地覆盖），不留 tmp
    expect((await stat(join(snapDir(), `${withBoth.snapshotId}.json`))).ino).not.toBe(inoBefore)
    expect((await readdir(snapDir())).filter(n => n.includes('.tmp-'))).toEqual([])
  })

  it('验收场景：含三条记录的手动快照，硬删其中一条后另两条字节级不变、show 与 diff 正常、restore 恢复另两条并把脱敏那条计入 skipped 且说明已硬删；除被删文件、这一层的主题索引与 MEMORY.md 外记忆目录没有写调用、目录项不变；重写中途失败（临时文件写到一半、rename 失败）快照文件仍是完整旧版', async () => {
    const h = harness()
    await h.store.create(wsRec({ id: 'mem_x', name: '测试框架', content: '用 vitest' }))
    await h.store.create(wsRec({ id: 'mem_y', name: '提交语言', content: 'commit 用英文' }))
    await h.store.create(wsRec({ id: 'mem_z', name: '数据库口令', summary: `连接串 ${SUSPECTED_TEXT}`, content: '库在 staging' }))
    // 先建好这一层的主题索引：彻底删除只核对已有的索引，没有 _index/ 的目录不借删除新建
    await h.table.maintain([wsDir()])
    expect((await indexedIds(wsDir())).sort()).toEqual(['mem_x', 'mem_y', 'mem_z'])
    const manual = await h.snapshot({ action: 'create', memoryIds: ['mem_x', 'mem_y', 'mem_z'] })
    if (manual.kind !== 'created') throw new Error(manual.kind)
    const xBefore = await rawRecordJson(manual.snapshotId, 'mem_x')
    const yBefore = await rawRecordJson(manual.snapshotId, 'mem_y')
    const zFile = join(workspaceDirName(WS), '数据库口令.md')
    const before = await listTree(root)
    expect(before).toContain(zFile)
    const inoBefore = (await stat(join(snapDir(), `${manual.snapshotId}.json`))).ino

    // 重写中途失败：临时文件写到一半失败、临时文件写完后 rename 失败。forget 报错，快照文件逐字节仍是完整旧版，
    // 被删文件也还在（先脱敏、后删文件），重跑 forget 即可
    const snapPath = join(snapDir(), `${manual.snapshotId}.json`)
    const oldBytes = await readFile(snapPath)
    const midwayFaults: FsFault[] = [
      { op: 'writeFile', when: path => path.startsWith(`${snapPath}.tmp-`) },
      { op: 'rename', when: (_from, to) => to === snapPath },
    ]
    for (const fault of midwayFaults) {
      faults.next = fault
      await expect(h.forget(['mem_z'])).rejects.toThrow('injected failure')
      expect(faults.next).toBeUndefined() // 故障确实在重写这份快照时触发
      expect(await readFile(snapPath)).toEqual(oldBytes)
      expect((await h.store.get('mem_z', { workspacePath: WS }))?.status).toBe('active')
    }
    // 两次失败都不留临时文件（写失败时当场删掉），快照目录里只有完整的旧版
    expect((await readdir(snapDir())).filter(n => n.includes('.tmp-'))).toEqual([])
    expect((await h.snapshots.list()).find(s => s.id === manual.snapshotId)?.data.map(r => r.id)).toEqual(['mem_x', 'mem_y', 'mem_z'])

    let forgot: Awaited<ReturnType<typeof h.forget>> | undefined
    const writes = await writesDuring(async () => { forgot = await h.forget(['mem_z']) })
    expect(forgot!.hardDeleted).toEqual(['mem_z'])

    // 记忆目录（.state/ 除外）只写这几处，都是删除的必然结果：删掉被删文件和它的历史版本目录、核对这一层的主题索引并重写 MEMORY.md
    // （索引必须去掉被删条目那一行）。其余文件没有写调用，主题索引之外的目录项只少了被删文件。
    const touched = [join(root, zFile), join(wsDir(), INDEX_FILE), join(wsDir(), INDEX_DIR), join(wsDir(), HISTORY_DIR, 'mem_z')]
    expect(writes.some(c => c.includes(touched[0]!))).toBe(true)
    expect(writes.filter(c => !c.includes(join(root, STATE_DIR)) && !touched.some(p => c.includes(p)))).toEqual([])
    const isOwnIndex = (rel: string) => join(root, rel).startsWith(wsDir() + sep) && isIndexPath(join(root, rel))
    expect((await listTree(root)).filter(rel => !isOwnIndex(rel))).toEqual(before.filter(rel => rel !== zFile && !isOwnIndex(rel)))
    expect((await indexedIds(wsDir())).sort()).toEqual(['mem_x', 'mem_y'])
    expect(await allMemoryText()).not.toContain(SUSPECTED_TEXT)

    // 另两条字节级不变；快照仍过 schema，经原子路径重写
    expect(await rawRecordJson(manual.snapshotId, 'mem_x')).toBe(xBefore)
    expect(await rawRecordJson(manual.snapshotId, 'mem_y')).toBe(yBefore)
    expect(memorySnapshotSchema.safeParse((await rawSnapshot(manual.snapshotId)).json).success).toBe(true)
    expect((await stat(join(snapDir(), `${manual.snapshotId}.json`))).ino).not.toBe(inoBefore)
    expect((await readdir(snapDir())).filter(n => n.includes('.tmp-'))).toEqual([])

    // show / diff 正常
    const shown = await h.snapshot({ action: 'show', snapshotId: manual.snapshotId })
    if (shown.kind !== 'shown') throw new Error(shown.kind)
    expect(shown.entries.map(e => e.id)).toEqual(['mem_x', 'mem_y', 'mem_z'])
    expect(shown.entries.filter(e => e.changedAfterSnapshot)).toEqual([])
    expect(shown.entries.find(e => e.id === 'mem_z')!.current).toBeUndefined()
    expect(shown.message).toContain('mem_z')

    // 先把另两条软删（搬进 .archive/），restore 才是真的写回
    const soft = await h.forget(['mem_x', 'mem_y'], '误删')
    expect(soft.forgotten).toEqual(['mem_x', 'mem_y'])
    expect(soft.hardDeleted).toEqual([])
    for (const id of ['mem_x', 'mem_y']) expect((await h.store.get(id, { workspacePath: WS }))?.status).toBe('deleted')

    // restore：恢复另两条，脱敏那条计入 skipped 且说明已硬删，不把占位文本恢复成记忆
    const restored = await h.snapshot({ action: 'restore', snapshotId: manual.snapshotId })
    if (restored.kind !== 'restored') throw new Error(restored.kind)
    expect(restored.restored).toEqual(['mem_x', 'mem_y'])
    expect(restored.skipped).toEqual(['mem_z'])
    expect(restored.redacted).toEqual(['mem_z'])
    expect(restored.message).toContain('mem_z')
    expect(await h.store.get('mem_z', { workspacePath: WS })).toBeUndefined()
    expect(await allMemoryText()).not.toContain(REDACTED_PLACEHOLDER)
    // 换一个新的存储实例回读：正文、状态与快照里一致，文件回到 workspace 顶层，.archive/ 里没有留副本
    const fresh = harness()
    expect(await fresh.store.get('mem_x', { workspacePath: WS })).toMatchObject({ name: '测试框架', content: '用 vitest', status: 'active' })
    expect(await fresh.store.get('mem_y', { workspacePath: WS })).toMatchObject({ name: '提交语言', content: 'commit 用英文', status: 'active' })
    expect((await listTree(wsDir())).filter(p => p.endsWith('.md') && !isIndexPath(join(wsDir(), p)))).toEqual(['提交语言.md', '测试框架.md'])
    // overwriteChanged 也不恢复脱敏记录
    const forced = await h.snapshot({ action: 'restore', snapshotId: manual.snapshotId, overwriteChanged: true })
    if (forced.kind !== 'restored') throw new Error(forced.kind)
    expect(forced.redacted).toEqual(['mem_z'])
    expect(await h.store.get('mem_z', { workspacePath: WS })).toBeUndefined()
  })

  it('save：critical 仍拒绝；suspected 拒绝并返回 secret-suspected，allowSecret: true 放行并保留警告；allowSecret 的参数说明写明疑似密钥被拦下、用户确认后才带', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const deps = { store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), workspacePath: WS, session: { id: 's', lastSeq: 1 } }

    const critical = await runSavePipeline(candidate({ scope: 'workspace', content: `密钥 ${FAKE_SECRET.sk}` }), deps)
    expect(critical).toMatchObject({ kind: 'rejected', code: SECRET_CRITICAL })
    const criticalForced = await runSavePipeline(candidate({ scope: 'workspace', content: `密钥 ${FAKE_SECRET.sk}`, allowSecret: true }), deps)
    expect(criticalForced).toMatchObject({ kind: 'rejected', code: SECRET_CRITICAL })
    // 明确厂商特征的密钥带 allowSecret 也拦，拒绝原因里教模型改写成指针
    expect((criticalForced as { reason: string }).reason).toContain('改写成不含密钥的指针')

    const suspected = await runSavePipeline(candidate({ scope: 'workspace', content: `内部约定 ${SUSPECTED_TEXT}` }), deps)
    expect(suspected).toMatchObject({ kind: 'rejected', code: SECRET_SUSPECTED_REJECT })
    expect(await store.query({})).toHaveLength(0)

    const allowSecretd = await runSavePipeline(candidate({ scope: 'workspace', content: `内部约定 ${SUSPECTED_TEXT}`, allowSecret: true }), deps)
    if (allowSecretd.kind !== 'saved') throw new Error(allowSecretd.kind)
    expect(allowSecretd.warnings?.map(w => w.code)).toEqual([SECRET_SUSPECTED_WARNING])

    // update 同样拦截，allowSecret 放行
    const update = { action: 'update' as const, change: 'correct' as const, id: allowSecretd.record.id, scope: 'workspace' as const, content: '密码:TESTONLYpassw0rd' }
    expect(await runSavePipeline(candidate(update), deps)).toMatchObject({ kind: 'rejected', code: SECRET_SUSPECTED_REJECT })
    const updated = await runSavePipeline(candidate({ ...update, allowSecret: true }), deps)
    if (updated.kind !== 'updated') throw new Error(updated.kind)
    expect(updated.warnings?.map(w => w.code)).toEqual([SECRET_SUSPECTED_WARNING])

    const tool = createSaveTool({ store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), host: { saveContextOf: async () => ({ workspacePath: WS, session: { id: 's', lastSeq: 1 } }), readSessionLog: userTurnLog } })
    const params = (tool.parameters as unknown as { properties: Record<string, { description?: string }> }).properties
    expect(params.allowSecret.description).not.toContain('重复')
    expect(params.allowSecret.description).toMatch(/疑似密钥被拦下、用户确认不是密钥后，带 true 重发/)
  })

  it('规则层 secret finding 建议文案改为「memory_forget 会立即物理删除，不进最近删除，并轮换凭证」', () => {
    const findings = runRuleScan([baseRecord({ id: 'mem_s', content: `密钥 ${FAKE_SECRET.sk}` })], () => undefined, 1)
    const secret = findings.find(f => f.type === 'secret')!
    expect(secret.suggestedAction).toContain('memory_forget 会立即物理删除，不进最近删除')
    expect(secret.suggestedAction).toContain('轮换')
  })

  it('稳定码进 contract-codes，测试断常量不断文案', async () => {
    // RejectCode / WarningCode 两边都收 secret-suspected：不带 allowSecret 是拒绝码，带 allowSecret 是警告码
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const deps = { store, registry, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), workspacePath: WS, session: { id: 's', lastSeq: 1 } }
    const rejected = await runSavePipeline(candidate({ scope: 'workspace', summary: SUSPECTED_TEXT }), deps)
    if (rejected.kind !== 'rejected') throw new Error(rejected.kind)
    expect(rejected.code).toBe(SECRET_SUSPECTED_REJECT)
    const saved = await runSavePipeline(candidate({ scope: 'workspace', summary: SUSPECTED_TEXT, allowSecret: true }), deps)
    if (saved.kind !== 'saved') throw new Error(saved.kind)
    expect(saved.warnings?.[0].code).toBe(SECRET_SUSPECTED_WARNING)
  })
})

describe('forget 读过之后另一个会话才写进密钥', () => {
  it('锁内看到密钥就改走硬删：本次快照与其他快照里的副本都脱敏，.archive/ 不留明文', async () => {
    const h = harness()
    const rec = wsRec({ id: 'mem_late', name: '部署说明', content: '用 CI 部署' })
    await h.store.create(rec)
    const capture = h.snapshots.capture.bind(h.snapshots)
    let otherSnapId: string | undefined
    h.snapshots.capture = async (input, now) => {
      const snap = await capture(input, now)
      // 快照落盘之后、删除之前：另一个会话贴进密钥，还留了一份含密钥的手动快照
      const edited = await h.store.update(rec, r => ({ ...r, content: `用 CI 部署，token ${FAKE_SECRET.sk}` }))
      otherSnapId = (await capture({ operation: 'manual', description: '另一个会话', records: [edited] }, now)).id
      return snap
    }

    const result = await h.forget(['mem_late'])

    expect(result.forgotten).toEqual(['mem_late'])
    expect(result.hardDeleted).toEqual(['mem_late'])
    expect(result.message).toContain('物理删除')
    expect(await h.store.get('mem_late', { workspacePath: WS })).toBeUndefined()
    expect(await allMemoryText()).not.toContain(FAKE_SECRET.sk)
    for (const snapId of [result.snapshotId!, otherSnapId!]) {
      const { text, json } = await rawSnapshot(snapId)
      expect(text).not.toContain(FAKE_SECRET.sk)
      expect(json.data.find(r => r.id === 'mem_late')!.redacted).toBe(true)
    }
  })
})

describe('拍快照与彻底删除同一条含密钥的记忆交错', () => {
  const secret = () => wsRec({ id: 'mem_key', name: '部署凭证', content: `token ${FAKE_SECRET.sk}` })

  it('手动快照读完记录、落盘之前，另一个进程彻底删除了这条：落盘后的快照里它已脱敏，不能恢复出明文', async () => {
    const a = harness()
    const b = harness()   // 同一目录上的另一个进程
    await a.store.create(secret())
    const capture = a.snapshots.capture.bind(a.snapshots)
    a.snapshots.capture = async (input, now) => {
      // 记录已读完、还没落盘：对方先脱敏盘上所有快照（这份还不在）、再删文件
      expect((await b.forget(['mem_key'])).hardDeleted).toEqual(['mem_key'])
      return capture(input, now)
    }

    const created = await a.snapshot({ action: 'create', memoryIds: ['mem_key'] })
    if (created.kind !== 'created') throw new Error(created.kind)

    const { text, json } = await rawSnapshot(created.snapshotId)
    expect(text).not.toContain(FAKE_SECRET.sk)
    expect(json.data.find(r => r.id === 'mem_key')!.redacted).toBe(true)
    const restored = await a.snapshot({ action: 'restore', snapshotId: created.snapshotId })
    if (restored.kind !== 'restored') throw new Error(restored.kind)
    expect(restored.redacted).toEqual(['mem_key'])
    expect(await a.store.get('mem_key', { workspacePath: WS })).toBeUndefined()
  })

  it('同一作用域里另有一个读不出的文件，快照落盘前另一个进程彻底删除了含密钥的这条：照样脱敏', async () => {
    const a = harness()
    const b = harness()
    await a.store.create(secret())
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: [没闭合\n---\n')
    const capture = a.snapshots.capture.bind(a.snapshots)
    a.snapshots.capture = async (input, now) => {
      expect((await b.forget(['mem_key'])).hardDeleted).toEqual(['mem_key'])
      return capture(input, now)
    }

    const created = await a.snapshot({ action: 'create', memoryIds: ['mem_key'] })
    if (created.kind !== 'created') throw new Error(created.kind)

    const { text } = await rawSnapshot(created.snapshotId)
    expect(text).not.toContain(FAKE_SECRET.sk)
  })

  it('同一作用域里另有一个读不出的文件，快照落盘前另一个进程彻底删除了含疑似密钥的这条：照样脱敏，恢复不出明文', async () => {
    const a = harness()
    const b = harness()
    await a.store.create(wsRec({ id: 'mem_pw', name: '测试账号', content: 'password: Test123456' }))
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: [没闭合\n---\n')
    const capture = a.snapshots.capture.bind(a.snapshots)
    a.snapshots.capture = async (input, now) => {
      expect((await b.forget(['mem_pw'])).hardDeleted).toEqual(['mem_pw'])
      return capture(input, now)
    }

    const created = await a.snapshot({ action: 'create', memoryIds: ['mem_pw'] })
    if (created.kind !== 'created') throw new Error(created.kind)

    const { text, json } = await rawSnapshot(created.snapshotId)
    expect(text).not.toContain('Test123456')
    expect(json.data.find(r => r.id === 'mem_pw')!.redacted).toBe(true)
    const restored = await a.snapshot({ action: 'restore', snapshotId: created.snapshotId })
    if (restored.kind !== 'restored') throw new Error(restored.kind)
    expect(restored.redacted).toEqual(['mem_pw'])
    expect(await a.store.get('mem_pw', { workspacePath: WS })).toBeUndefined()
  })

  it('快照落盘复核时全局目录一时读不出（权限）：不算已删除，快照里这份不脱敏', async () => {
    const a = harness()
    await a.store.create(baseRecord({ id: 'mem_plain', name: '构建命令', content: '用 pnpm build' }))
    const globalDir = join(root, GLOBAL_DIR)
    const capture = a.snapshots.capture.bind(a.snapshots)
    a.snapshots.capture = async (input, now) => {
      await chmod(globalDir, 0o000)
      return capture(input, now)
    }

    try {
      const created = await a.snapshot({ action: 'create', memoryIds: ['mem_plain'] })
      if (created.kind !== 'created') throw new Error(created.kind)
      const { json } = await rawSnapshot(created.snapshotId)
      expect(json.data.find(r => r.id === 'mem_plain')!.redacted).toBeUndefined()
    } finally {
      await chmod(globalDir, 0o700)
    }
  })

  it('快照落盘复核时这条的文件一时读不出（frontmatter 写坏了）：不算已删除，快照里这份不脱敏', async () => {
    const a = harness()
    await a.store.create(wsRec({ id: 'mem_plain', name: '构建命令', content: '用 pnpm build' }))
    const [file] = (await readdir(wsDir())).filter(f => f.endsWith('.md') && f !== INDEX_FILE)
    const capture = a.snapshots.capture.bind(a.snapshots)
    a.snapshots.capture = async (input, now) => {
      await writeFile(join(wsDir(), file!), '---\nname: [没闭合\n---\n')
      return capture(input, now)
    }

    const created = await a.snapshot({ action: 'create', memoryIds: ['mem_plain'] })
    if (created.kind !== 'created') throw new Error(created.kind)

    const { json } = await rawSnapshot(created.snapshotId)
    expect(json.data.find(r => r.id === 'mem_plain')!.redacted).toBeUndefined()
  })

  it('对方扫快照在这份落盘之前、删文件在这边复核之后：对方删完再扫一遍，这份也脱敏', async () => {
    const a = harness()
    const b = harness()
    await a.store.create(secret())
    // 对方脱敏完、删文件之前停住，等这边拍完（落盘、复核时记录还在）再放行
    let reachDelete!: () => void
    const reached = new Promise<void>(resolve => { reachDelete = resolve })
    let releaseDelete!: () => void
    const released = new Promise<void>(resolve => { releaseDelete = resolve })
    const hardDelete = b.store.hardDelete.bind(b.store)
    b.store.hardDelete = async (...args) => {
      reachDelete()
      await released
      return hardDelete(...args)
    }
    let forgetting: ReturnType<typeof b.forget> | undefined
    const capture = a.snapshots.capture.bind(a.snapshots)
    a.snapshots.capture = async (input, now) => {
      forgetting = b.forget(['mem_key'])
      await reached
      return capture(input, now)
    }

    const created = await a.snapshot({ action: 'create', memoryIds: ['mem_key'] })
    if (created.kind !== 'created') throw new Error(created.kind)
    expect((await rawSnapshot(created.snapshotId)).text).toContain(FAKE_SECRET.sk)   // 复核时记录还在
    releaseDelete()
    expect((await forgetting!).hardDeleted).toEqual(['mem_key'])

    const { text, json } = await rawSnapshot(created.snapshotId)
    expect(text).not.toContain(FAKE_SECRET.sk)
    expect(json.data.find(r => r.id === 'mem_key')!.redacted).toBe(true)
  })

  it('复核算完、写回之前，另一个进程彻底删除了同一份快照里另一条含密钥的：写回之后再查一遍，那条也脱敏', async () => {
    const a = harness()
    const b = harness()
    await a.store.create(wsRec({ id: 'mem_plain', name: '部署说明', content: '用 CI 部署' }))
    await a.store.create(secret())
    // 复核第一次：mem_plain 已被彻底删除；算完要脱敏的、写回之前，对方把 mem_key 也彻底删除（脱敏盘上的快照、删文件）
    const findGone = goneCopies(a.store)
    let isFirst = true
    const snapshots = new SnapshotStore(a.sidecar.snapshots, {
      findGone: async records => {
        if (!isFirst) return findGone(records)
        isFirst = false
        expect(await b.store.hardDelete({ id: 'mem_plain', workspacePath: WS })).toBe(true)
        const gone = await findGone(records)
        expect((await b.forget(['mem_key'])).hardDeleted).toEqual(['mem_key'])
        return gone
      },
    })

    const created = await executeSnapshotTool({ action: 'create', memoryIds: ['mem_plain', 'mem_key'] }, { workspacePath: WS }, { store: a.store, snapshots })
    if (created.kind !== 'created') throw new Error(created.kind)

    const { text, json } = await rawSnapshot(created.snapshotId)
    expect(text).not.toContain(FAKE_SECRET.sk)
    expect(json.data.map(r => [r.id, r.redacted])).toEqual([['mem_plain', true], ['mem_key', true]])
  })

  it('forget 拍的快照同样复核：读完要遗忘的记录之后另一个进程把其中一条彻底删除，落盘后的快照里它已脱敏', async () => {
    const a = harness()
    const b = harness()
    // 读的时候不含密钥：这边按软删走、快照里存原文；对方随后贴进密钥并彻底删除
    await a.store.create(wsRec({ id: 'mem_late', name: '部署说明', content: '用 CI 部署' }))
    const capture = a.snapshots.capture.bind(a.snapshots)
    a.snapshots.capture = async (input, now) => {
      const edited = await b.store.update({ id: 'mem_late', workspacePath: WS }, r => ({ ...r, content: `用 CI 部署，token ${FAKE_SECRET.sk}` }))
      expect(edited.content).toContain(FAKE_SECRET.sk)
      expect((await b.forget(['mem_late'])).hardDeleted).toEqual(['mem_late'])
      return capture(input, now)
    }

    const result = await a.forget(['mem_late'])

    expect(result.forgotten).toEqual([])
    expect(result.missing).toEqual([])
    expect((await rawSnapshot(result.snapshotId!)).json.data.find(r => r.id === 'mem_late')!.redacted).toBe(true)
  })
})

describe('一个字段自己命中、另一份密钥横跨两个字段', () => {
  it('彻底删除后快照里两份都已脱敏，没命中的字段原样', async () => {
    const h = harness()
    // 正文自己命中 sk-；summary 末尾的 Bearer 和第一个标签拼起来才命中
    const rec = wsRec({ id: 'mem_two', name: '网关', summary: '认证头 Bearer', tags: ['TESTONLYabcdefghijklmnop', '运维'], content: `key ${FAKE_SECRET.sk}` })
    await h.store.create(rec)
    const manual = await h.snapshot({ action: 'create', memoryIds: ['mem_two'] })
    if (manual.kind !== 'created') throw new Error(manual.kind)

    expect((await h.forget(['mem_two'])).hardDeleted).toEqual(['mem_two'])

    const { text, json } = await rawSnapshot(manual.snapshotId)
    expect(text).not.toContain(FAKE_SECRET.sk)
    expect(text).not.toContain('TESTONLYabcdefghijklmnop')
    expect(json.data.find(r => r.id === 'mem_two')).toMatchObject({
      redacted: true, name: '网关', content: REDACTED_PLACEHOLDER, summary: REDACTED_PLACEHOLDER, tags: [REDACTED_PLACEHOLDER],
    })
  })
})

describe('agent 写的说明文字里引用了密钥', () => {
  const plain = () => wsRec({ id: 'mem_plain', name: '旧约定', content: '用 npm' })

  it('forget 的原因：日志与本次快照的说明里两级密钥都换成占位，其余文字保留', async () => {
    const h = harness()
    await h.store.create(plain())
    const lines: string[] = []
    const log: MemoryLogger = { info: m => lines.push(m), warn: m => lines.push(m), error: m => lines.push(m) }
    const result = await h.forget(['mem_plain'], `用户贴了 ${FAKE_SECRET.sk} 和 ${SUSPECTED_TEXT}，顺手清掉旧约定`, log)
    expect(result.forgotten).toEqual(['mem_plain'])
    for (const out of [lines.join('\n'), (await rawSnapshot(result.snapshotId!)).text]) {
      expect(out).not.toContain(FAKE_SECRET.sk)
      expect(out).not.toContain('TESTONLY0000000000000')
      expect(out).toContain('顺手清掉旧约定')
    }
  })

  it('手动快照的说明同样遮住', async () => {
    const h = harness()
    await h.store.create(plain())
    const created = await h.snapshot({ action: 'create', memoryIds: ['mem_plain'], description: `换 key 前 ${FAKE_SECRET.github}` })
    if (created.kind !== 'created') throw new Error(created.kind)
    expect((await rawSnapshot(created.snapshotId)).text).not.toContain(FAKE_SECRET.github)
  })

  it('硬删密钥时，含该记录的既有快照说明里的密钥一并遮住', async () => {
    const h = harness()
    const secret = wsRec({ id: 'mem_key', name: '部署凭证', content: `token ${FAKE_SECRET.sk}` })
    await h.store.create(secret)
    // 早先留下的快照：说明里原样带着密钥
    await h.sidecar.snapshots.put('snap_old', {
      id: 'snap_old', createdAt: Date.now(), operation: 'manual', description: `备份 ${FAKE_SECRET.sk}`, memoryIds: ['mem_key'], data: [secret],
    })
    expect((await h.forget(['mem_key'])).hardDeleted).toEqual(['mem_key'])
    const { text } = await rawSnapshot('snap_old')
    expect(text).not.toContain(FAKE_SECRET.sk)
    expect((await h.snapshots.get('snap_old'))!.description).toBe(`备份 ${SECRET_MASK}`)
  })
})

describe('SnapshotStore.redact', () => {
  it('旧版本里没有命中的字段不动，仍打脱敏标记；重复调用不重写', async () => {
    const table = new InMemoryKvTable<MemorySnapshot>()
    const snapshots = new SnapshotStore(table)
    const old = baseRecord({ id: 'mem_v', content: '旧版本还没贴密钥' })
    const snap = await snapshots.capture({ operation: 'manual', description: 'm', records: [old] }, Date.now())
    await snapshots.redact(new Set(['mem_v']))
    const once = await snapshots.get(snap.id)
    expect(once!.data[0]).toEqual({ ...old, redacted: true })
    let writes = 0
    const put = table.put.bind(table)
    table.put = async (k, v) => { writes++; return put(k, v) }
    await snapshots.redact(new Set(['mem_v']))
    expect(writes).toBe(0)
  })
})

describe('goneCopies：快照复核先按 id 查，少量记录不整读作用域', () => {
  /** 给 store 包一层：readRaw 每次调用记下读的是哪个作用域。 */
  function counted(store: MemoryStore) {
    const reads: string[] = []
    const wrapped: Pick<MemoryStore, 'get' | 'readRaw' | 'copiesOf'> = {
      get: (...args) => store.get(...args),
      copiesOf: id => store.copiesOf(id),
      readRaw: (scope, opts) => { reads.push(JSON.stringify(scope)); return store.readRaw(scope, opts) },
    }
    return { findGone: goneCopies(wrapped), reads }
  }
  const ids = (set: ReadonlySet<MemoryRecord>) => [...set].map(r => `${r.id}@${r.scope}`)

  it('一条在盘上的记录：不整读作用域，判还在', async () => {
    const h = harness()
    const rec = wsRec({ id: 'mem_here', name: '构建命令', content: '用 pnpm build' })
    await h.store.create(rec)
    const { findGone, reads } = counted(h.store)
    expect(ids(await findGone([rec]))).toEqual([])
    expect(reads).toEqual([])
  })

  it('两条在盘上、分属全局和项目：都不整读作用域', async () => {
    const h = harness()
    const g = baseRecord({ id: 'mem_g', name: '全局约定', content: '回复用中文' })
    const w = wsRec({ id: 'mem_w', name: '构建命令', content: '用 pnpm build' })
    await h.store.create(g)
    await h.store.create(w)
    const { findGone, reads } = counted(h.store)
    expect(ids(await findGone([g, w]))).toEqual([])
    expect(reads).toEqual([])
  })

  it('正好八条、都在盘上：还在逐条定位的上限内，不整读作用域', async () => {
    const h = harness()
    const records = [
      ...Array.from({ length: 3 }, (_, i) => baseRecord({ id: `mem_g${i}`, name: `全局 ${i}`, content: `全局内容 ${i}` })),
      ...Array.from({ length: 5 }, (_, i) => wsRec({ id: `mem_w${i}`, name: `项目 ${i}`, content: `项目内容 ${i}` })),
    ]
    for (const r of records) await h.store.create(r)
    const { findGone, reads } = counted(h.store)
    expect(ids(await findGone(records))).toEqual([])
    expect(reads).toEqual([])
  })

  it('一条软删进本作用域归档的记录：先查就找得到，判还在，不整读作用域', async () => {
    const h = harness()
    const rec = wsRec({ id: 'mem_archived', name: '构建命令', content: '用 pnpm build' })
    await h.store.create(rec)
    expect(await h.store.softDelete(rec)).toBe(true)
    expect((await readdir(join(wsDir(), ARCHIVE_DIR))).some(f => f.endsWith('.md'))).toBe(true)
    const { findGone, reads } = counted(h.store)
    expect(ids(await findGone([rec]))).toEqual([])
    expect(reads).toEqual([])
  })

  it('九条记录：超过逐条定位的上限，每个作用域整读一次', async () => {
    const h = harness()
    const records = [
      ...Array.from({ length: 4 }, (_, i) => baseRecord({ id: `mem_g${i}`, name: `全局 ${i}`, content: `全局内容 ${i}` })),
      ...Array.from({ length: 5 }, (_, i) => wsRec({ id: `mem_w${i}`, name: `项目 ${i}`, content: `项目内容 ${i}` })),
    ]
    for (const r of records) await h.store.create(r)
    const { findGone, reads } = counted(h.store)
    expect(ids(await findGone(records))).toEqual([])
    expect(reads).toHaveLength(2)
    expect(new Set(reads).size).toBe(2)
  })

  it('一条已被彻底删除：先查没找到，回到整读作用域，判不在', async () => {
    const h = harness()
    const rec = wsRec({ id: 'mem_gone', name: '构建命令', content: '用 pnpm build' })
    await h.store.create(rec)
    expect(await h.store.hardDelete(rec)).toBe(true)
    const { findGone, reads } = counted(h.store)
    expect(ids(await findGone([rec]))).toEqual(['mem_gone@workspace'])
    expect(reads).toHaveLength(1)
  })

  describe('同 id 在全局和项目各一份、只删了项目那份，快照里是项目那份', () => {
    async function setup(projectContent: string, globalContent: string) {
      const h = harness()
      // 两份除内容、所在作用域外都一样：内容相同时就是「换作用域搬过去」的样子
      const { workspacePath: _ws, ...global } = wsRec({ id: 'mem_dup', name: '部署说明', content: globalContent })
      await h.store.create({ ...global, scope: 'global' })
      await h.store.create(wsRec({ id: 'mem_dup', name: '部署说明', content: projectContent }))
      const snapped = (await h.store.get('mem_dup', scopeAt(WS)))!
      expect(snapped.scope).toBe('workspace')
      expect(await h.store.hardDelete(snapped, { at: scopeAt(WS) })).toBe(true)
      return { h, snapped }
    }

    it('内容不同：全局那份不让它豁免，判不在', async () => {
      const { h, snapped } = await setup('用 CI 部署', '手动部署')
      expect(ids(await counted(h.store).findGone([snapped]))).toEqual(['mem_dup@workspace'])
    })

    it('内容相同、不含密钥：当作搬去了全局，判还在', async () => {
      const { h, snapped } = await setup('用 CI 部署', '用 CI 部署')
      expect(ids(await counted(h.store).findGone([snapped]))).toEqual([])
    })

    it('内容相同、含密钥：不认搬家豁免，判不在', async () => {
      const text = `token ${FAKE_SECRET.sk}`
      const { h, snapped } = await setup(text, text)
      expect(ids(await counted(h.store).findGone([snapped]))).toEqual(['mem_dup@workspace'])
    })
  })

  it('作用域里有读不出的文件、记录没找到、不含密钥：说不准，不判不在', async () => {
    const h = harness()
    const rec = wsRec({ id: 'mem_gone', name: '构建命令', content: '用 pnpm build' })
    await h.store.create(rec)
    await h.store.create(wsRec({ id: 'mem_other', name: '测试命令', content: '用 pnpm test' }))
    expect(await h.store.hardDelete(rec)).toBe(true)
    await writeFile(join(wsDir(), 'bad.md'), '---\nname: [没闭合\n---\n')
    const { findGone, reads } = counted(h.store)
    expect(ids(await findGone([rec]))).toEqual([])
    expect(reads).toHaveLength(1)
  })
})
