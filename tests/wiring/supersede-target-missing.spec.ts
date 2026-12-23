import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { runSavePipeline, type SaveInput } from '../../src/pipeline.ts'
import { renderSaveResult } from '../../src/tools/save.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record } from '../helpers/record.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// supersedes 里有定位不到的 id：整条不保存，逐个列出找不到的 id 并附最接近的候选，其余接替目标这次都没处理。
// 测对外行为：runSavePipeline 的结果加 renderSaveResult 的最终文本；「什么都没写」用真实文件存储整棵目录前后比对。

const WS = '/proj'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const session = { id: 's1', lastSeq: 42 }

/** 旧格式（时间在前）的真实 id，和漏掉 mem_ 后第一个字符的抄错样本。 */
const RIGHT = 'mem_mxkblpwhmbkpgb'
const TYPO = 'mem_xkblpwhmbkpgb'

const NEAREST = (id: string, name: string) => `最接近的是 ${id}（${name}），如果是这条，用这个 id 重发`
const RECHECK = '请用 memory_search 或主题列表重新确认 id'
const UNTOUCHED = '其余接替目标这次都没处理'
const DROP_MISSING = '确实没有对应记忆的，从 supersedes 里去掉'
const UNREAD = '这次有记忆没读出来，没法核对最接近的 id，稍后重试或用 memory_search 确认'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-supersede-missing-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function env() {
  const store = new MemoryStore(new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable())
  const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
  const decisions = new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())
  const deps = { store, registry, workspacePath: WS as string | undefined, session, snapshots, decisions, callId: 'call-1' }
  return { store, snapshots, decisions, deps }
}

async function seed(store: MemoryStore, partial: Partial<MemoryRecord>): Promise<MemoryRecord> {
  const r = record({ scope: 'workspace', workspacePath: WS, type: 'knowledge', ...partial })
  await store.create(r)
  return r
}

/** 存储根下每个文件的相对路径和内容：主记录、历史版本、主题页都在这里，拒绝前后整棵比对。 */
async function tree(): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    out[relative(root, path)] = await readFile(path, 'utf8')
  }
  return out
}

const create = (partial: Partial<SaveInput> = {}): SaveInput => ({
  action: 'create', name: '新方案', type: 'knowledge', scope: 'workspace', content: '完全不同的新方案', summary: '新方案', tags: [], sourceMode: 'user-explicit', force: true, ...partial,
} as SaveInput)

describe('supersedes 里有定位不到的 id', () => {
  it('新建带一个有效 A 加一个不存在的 X：整条被拒，A 和文件、快照、撤销账目都没变；回执给出 X 最接近那条，说明其余目标没处理', async () => {
    const e = env()
    const a = await seed(e.store, { name: '有效的旧方案', content: '旧方案 A' })
    await seed(e.store, { id: RIGHT, name: '视频双路线', content: '视频走两条路线' })
    const before = await tree()

    const result = await runSavePipeline(create({ supersedes: [a.id, TYPO] }), e.deps)

    expect(result).toMatchObject({ kind: 'rejected', code: 'target-missing', subcode: 'supersede-target-missing' })
    const text = renderSaveResult(result)
    expect(text).toContain(TYPO)
    expect(text).toContain(NEAREST(RIGHT, '视频双路线'))
    expect(text).toContain(UNTOUCHED)
    expect(text).toContain(DROP_MISSING)
    expect(await tree()).toEqual(before)
    expect((await e.store.get(a.id))!.status).toBe('active')
    expect(await e.snapshots.list()).toEqual([])
    expect(await e.decisions.listSettled()).toEqual([])
  })
})

describe('supersedes 里有定位不到的 id：更新和多个 id', () => {
  it('更新带一个有效 A 加一个不存在的 X：整条被拒，目标和 A、文件、快照、撤销账目都没变；回执给出 X 最接近那条', async () => {
    const e = env()
    const target = await seed(e.store, { name: '要改的方案', content: '原内容' })
    const a = await seed(e.store, { name: '有效的旧方案', content: '旧方案 A' })
    await seed(e.store, { id: RIGHT, name: '视频双路线', content: '视频走两条路线' })
    const before = await tree()

    const result = await runSavePipeline({
      action: 'update', change: 'correct', id: target.id, name: '要改的方案', type: 'knowledge', content: '改后的内容', summary: '摘要', sourceMode: 'user-explicit', supersedes: [a.id, TYPO],
    }, e.deps)

    expect(result).toMatchObject({ kind: 'rejected', code: 'target-missing', subcode: 'supersede-target-missing' })
    const text = renderSaveResult(result)
    expect(text).toContain(TYPO)
    expect(text).toContain(NEAREST(RIGHT, '视频双路线'))
    expect(text).toContain(UNTOUCHED)
    expect(await tree()).toEqual(before)
    expect(await e.store.get(target.id)).toMatchObject({ content: '原内容', status: 'active' })
    expect((await e.store.get(a.id))!.status).toBe('active')
    expect(await e.snapshots.list()).toEqual([])
    expect(await e.decisions.listSettled()).toEqual([])
  })

  it('更新目标原来已接替 A，这次传 A 加一个不存在的 X：整条被拒，原关系、正文、历史版本、快照、撤销账目都没变', async () => {
    const e = env()
    const a = await seed(e.store, { name: '早先的方案', content: '旧方案 A', status: 'superseded' })
    const target = await seed(e.store, { name: '要改的方案', content: '原内容', supersedes: [a.id] })
    await seed(e.store, { id: RIGHT, name: '视频双路线', content: '视频走两条路线' })
    const before = await tree()

    const result = await runSavePipeline({
      action: 'update', change: 'correct', id: target.id, name: '要改的方案', type: 'knowledge', content: '改后的内容', summary: '摘要', sourceMode: 'user-explicit', supersedes: [a.id, TYPO],
    }, e.deps)

    expect(result).toMatchObject({ kind: 'rejected', code: 'target-missing', subcode: 'supersede-target-missing' })
    expect(renderSaveResult(result)).toContain(NEAREST(RIGHT, '视频双路线'))
    expect(await tree()).toEqual(before)
    expect(await e.store.get(target.id)).toMatchObject({ content: '原内容', supersedes: [a.id], status: 'active' })
    expect((await e.store.get(a.id))!.status).toBe('superseded')
    expect(await e.snapshots.list()).toEqual([])
    expect(await e.decisions.listSettled()).toEqual([])
  })

  it('两个不存在的 X、Y：各自列出，各得自己最接近的那条', async () => {
    const e = env()
    await seed(e.store, { id: 'mem_abcdefghijklmn', name: '甲方案' })
    await seed(e.store, { id: 'mem_zyxwvutsrqponm', name: '乙方案' })
    const x = 'mem_abcdefghijklm'
    const y = 'mem_zyxwvutsrqpomn'

    const text = renderSaveResult(await runSavePipeline(create({ supersedes: [x, y] }), e.deps))

    expect(text).toContain(`${x}：${NEAREST('mem_abcdefghijklmn', '甲方案')}`)
    expect(text).toContain(`${y}：${NEAREST('mem_zyxwvutsrqponm', '乙方案')}`)
  })

  it('旧格式 id 抄错作接替目标：同样拒绝并给候选；改对后重发，旧条目被接替', async () => {
    const e = env()
    await seed(e.store, { id: RIGHT, name: '视频双路线', content: '视频走两条路线' })
    const rejected = await runSavePipeline(create({ supersedes: [TYPO] }), e.deps)
    expect(rejected).toMatchObject({ kind: 'rejected', subcode: 'supersede-target-missing' })
    expect(renderSaveResult(rejected)).toContain(NEAREST(RIGHT, '视频双路线'))

    expect((await runSavePipeline(create({ supersedes: [RIGHT] }), e.deps)).kind).toBe('saved')
    expect((await e.store.get(RIGHT))!.status).toBe('superseded')
  })

  it('新建项目记忆时抄错的 id 最接近一条全局记忆：不推荐它（跨作用域本来就接替不上）', async () => {
    const e = env()
    await e.store.create(record({ id: RIGHT, name: '全局的那条', scope: 'global', type: 'knowledge' }))
    const text = renderSaveResult(await runSavePipeline(create({ supersedes: [TYPO] }), e.deps))
    expect(text).toContain(`${TYPO}：${RECHECK}`)
    expect(text).not.toContain(RIGHT)
  })

  it('更新时 supersedes 里放了目标自己 id 的抄错：整条被拒，不把目标自己推荐成候选', async () => {
    const e = env()
    await seed(e.store, { id: RIGHT, name: '视频双路线', content: '原内容' })
    const result = await runSavePipeline({
      action: 'update', change: 'correct', id: RIGHT, name: '视频双路线', type: 'knowledge', content: '改后的内容', summary: '摘要', sourceMode: 'user-explicit', supersedes: [TYPO],
    }, e.deps)
    expect(result).toMatchObject({ kind: 'rejected', subcode: 'supersede-target-missing' })
    const text = renderSaveResult(result)
    expect(text).toContain(`${TYPO}：${RECHECK}`)
    expect(text).not.toContain(NEAREST(RIGHT, '视频双路线'))
    expect(await e.store.get(RIGHT)).toMatchObject({ content: '原内容' })
  })

  it('这次有记忆没读出来：照样整条拒绝，不给候选，说明有记忆没读出来', async () => {
    const e = env()
    const a = await seed(e.store, { name: '有效的旧方案', content: '旧方案 A' })
    await seed(e.store, { id: RIGHT, name: '视频双路线', content: '视频走两条路线' })
    const projectDir = dirname(join(root, Object.keys(await tree()).find(path => path.endsWith('.md') && path.includes('视频双路线'))!))
    await writeFile(join(projectDir, '坏掉的.md'), '---\nid: [没有闭合\n---\n正文\n')

    const result = await runSavePipeline(create({ supersedes: [a.id, TYPO] }), e.deps)

    expect(result).toMatchObject({ kind: 'rejected', code: 'target-missing', subcode: 'supersede-target-missing' })
    const text = renderSaveResult(result)
    expect(text).toContain(`${TYPO}：${UNREAD}`)
    expect(text).not.toContain('最接近的是')
    expect((await e.store.get(a.id))!.status).toBe('active')
    expect(await e.snapshots.list()).toEqual([])
  })

  it('更新目标存在但没声明 change、接替 id 又不存在：先回改动性质引导', async () => {
    const e = env()
    const target = await seed(e.store, { name: '要改的方案' })
    const result = await runSavePipeline({
      action: 'update', id: target.id, name: '要改的方案', type: 'knowledge', content: '改后', summary: '摘要', sourceMode: 'user-explicit', supersedes: [TYPO],
    }, e.deps)
    expect(result).toMatchObject({ kind: 'rejected', code: 'change-kind-missing' })
  })
})

describe('supersedes 里有定位不到的 id：和判重的先后', () => {
  const port = (n: number) => ({ name: '部署端口', content: `服务部署在 deploy.sh 指定的 ${n} 端口`, summary: '生产部署端口' })
  const OLD = port(3000)
  const NEXT = port(8080)
  const OTHER = port(9090)

  /** 经保存管线存下的在用记忆（判重认的是管线存下的记录）。 */
  async function saved(e: ReturnType<typeof env>, partial: Partial<SaveInput>): Promise<MemoryRecord> {
    const r = await runSavePipeline(create(partial), e.deps)
    if (r.kind !== 'saved') throw new Error(r.kind)
    return r.record
  }

  it('新内容和抄错前对应的旧条目几乎相同、不带 force：回接替目标不存在，不报疑似重复；改对 id 重发就保存、旧条目被接替；再换成和另一条在用记忆几乎相同的内容：照常回疑似重复', async () => {
    const e = env()
    const old = await saved(e, OLD)
    const typo = old.id.slice(0, 4) + old.id.slice(5)   // 漏掉 mem_ 后第一个字符
    const typoed = await runSavePipeline(create({ ...NEXT, force: undefined, supersedes: [typo] }), e.deps)
    expect(typoed).toMatchObject({ kind: 'rejected', subcode: 'supersede-target-missing' })
    expect(renderSaveResult(typoed)).toContain(NEAREST(old.id, '部署端口'))

    const fixed = await runSavePipeline(create({ ...NEXT, force: undefined, supersedes: [old.id] }), e.deps)
    if (fixed.kind !== 'saved') throw new Error(fixed.kind)
    expect((await e.store.get(old.id))!.status).toBe('superseded')

    const again = await runSavePipeline(create({ ...OTHER, force: undefined, supersedes: [old.id] }), e.deps)
    expect(again).toMatchObject({ kind: 'duplicate-suspected', existing: { id: fixed.record.id } })
  })

  it('不带 supersedes 的近重复新建：照常回疑似重复', async () => {
    const e = env()
    const old = await saved(e, OLD)
    const result = await runSavePipeline(create({ ...NEXT, force: undefined }), e.deps)
    expect(result).toMatchObject({ kind: 'duplicate-suspected', existing: { id: old.id } })
  })
})

describe('supersedes 里有定位不到的 id：密钥', () => {
  it('参数里误填高危密钥：仍先回 secret-critical', async () => {
    const e = env()
    expect(await runSavePipeline(create({ supersedes: [FAKE_SECRET.sk] }), e.deps)).toMatchObject({ kind: 'rejected', code: 'secret-critical' })
  })

  it('疑似值加 allowSecret、目标不存在：整条被拒，回执不含原值，找不到的每一项都只报第几项（同批干净的抄错 id 也不回显）', async () => {
    const e = env()
    const a = await seed(e.store, { name: '有效的旧方案' })
    const result = await runSavePipeline(create({ supersedes: [a.id, TYPO, 'password=hunter2hunter2'], allowSecret: true }), e.deps)
    expect(result).toMatchObject({ kind: 'rejected', subcode: 'supersede-target-missing' })
    const text = renderSaveResult(result)
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain(TYPO)
    expect(text).not.toContain(a.id)
    expect(text).toContain('第 2 项')
    expect(text).toContain('第 3 项')
    expect((await e.store.get(a.id))!.status).toBe('active')
  })

  it('疑似凭据拆在两个数组项里（单看不命中、拼起来命中）：同样不回显原值', async () => {
    const e = env()
    const result = await runSavePipeline(create({ supersedes: ['api_key:', 'testOnlyExample1234567890'], allowSecret: true }), e.deps)
    expect(result).toMatchObject({ kind: 'rejected', subcode: 'supersede-target-missing' })
    const text = renderSaveResult(result)
    expect(text).not.toContain('api_key')
    expect(text).not.toContain('testOnlyExample1234567890')
    expect(text).toContain('第 1 项')
    expect(text).toContain('第 2 项')
  })
})
