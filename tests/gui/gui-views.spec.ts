import { sidecarSchemas, createPluginEnv } from '../helpers/plugin-env.ts'
import { storeEvidence } from '../helpers/copy-evidence.ts'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { adviceFingerprint } from '../../src/governance/advice-ignores.ts'
import { defaultRootLock } from '../../src/storage/root-lock.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { GLOBAL_DIR, STATE_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { candidateFingerprint, suggestionBasis } from '../../src/governance/decisions.ts'
import { SEVERITY_BY_TYPE, type Finding, type FindingType } from '../../src/governance/schema.ts'
import { scopeCacheKey, scopeKey, type Scope } from '../../src/scope.ts'
import { resolveHealthThresholds } from '../../src/governance/health-presets.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { executeHealth } from '../../src/tools/health.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { BLOAT_THRESHOLD } from '../../src/governance/rule-scan.ts'
import { BLOAT_LIMIT_CHARS, GUI_CHECKUP_VIEW_FILE, GUI_PROJECTS_VIEW_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_VIEW_VERSION, GUI_SESSION_WORKSPACE_MAP_FILE, GUI_WORKSPACE_MAP_FILE, PENDING_ITEM_KINDS, checkupViewSchema, deletedViewSchema, healthViewSchema, checkupKey, libraryViewSchema, pendingViewSchema, sessionViewFile, sessionViewSchema, sessionWorkspaceMapViewSchema, workspaceMapViewSchema, type CheckupView, type GlobalViewName, type PendingItem } from '../../src/gui/contract.ts'
import { GLOBAL_VIEW_NAMES, buildCheckupView, buildSessionView, splitBaselineRef } from '../../src/gui/views.ts'
import { VIEW_REPLACE_GAP_MS, ViewWriter, collectGlobalViews } from '../../src/gui/view-writer.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record } from '../helpers/record.ts'
import { fakeExec } from '../helpers/exec.ts'
import { FAKE_SECRET, generatePrivateKeyPem } from '../helpers/secrets.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { canMakeFifo } from '../helpers/platform.ts'

// 进程边界：记下每次 rename 的目标路径（视图写入是 tmp + rename，一次 rename 就是一次文件替换）；
// readFailures 里的路径读时报对应的错误码（权限、I/O 这类读错）。其余原样透传。
const { renames, readFailures } = vi.hoisted(() => ({ renames: [] as string[], readFailures: new Map<string, string>() }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const rename = async (...args: Parameters<typeof actual.rename>) => { renames.push(String(args[1])); return actual.rename(...args) }
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const code = readFailures.get(String(args[0]))
    if (code !== undefined) throw Object.assign(new Error(`${code}: 读失败`), { code })
    return actual.readFile(...args)
  }) as typeof actual.readFile
  return { ...actual, rename, readFile }
})

// 视图生成：真实临时目录（FileTable + .state 侧表）+ 账本 → 五种视图 JSON。只断言视图内容，不 mock 自己的模块。

const WS = '/home/dev/proj-a'
const T0 = 1_700_000_000_000
/** 已过期的有效期：T0 之前的整分钟（有效期在文件里写到分钟，不在整分钟上的会向后取整）。 */
const EXPIRED_AT = T0 - (T0 % 60_000) - 60_000
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-gui-views-')) })
afterEach(async () => { readFailures.clear(); await rm(root, { recursive: true, force: true }) })

function harness() {
  let clock = T0
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
  const { store, decisions, snapshots } = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, now: () => clock })
  const sourceDeps = { store, decisions, cache: sidecar.scanCache, registry, memoryRoot: root, now: () => clock }
  return {
    store, decisions, snapshots, sourceDeps, cache: sidecar.scanCache,
    setClock: (t: number) => { clock = t },
    views: () => collectGlobalViews(sourceDeps),
    resolve: (decisionId: string, verdict: 'keep-left' | 'keep-right' | 'keep-both') =>
      executeConfirm({ action: 'resolve', decisionId, verdict }, { workspacePath: WS }, { instructions: noInstructions, store, decisions, snapshots, now: () => clock }),
    forget: (ids: string[]) => executeForget({ ids, reason: '测试' }, { workspacePath: WS }, { store, snapshots, decisions, now: () => clock }),
    health: () => executeHealth({}, {
      store, registry, decisions, cache: sidecar.scanCache, thresholds: resolveHealthThresholds('normal'),
      host: { contextOf: async () => ({ workspacePath: WS }) }, now: () => clock,
    }, fakeExec()),
  }
}

const g = (partial: Partial<MemoryRecord>) => record({ lastConfirmedAt: T0, createdAt: T0, updatedAt: T0, ...partial })
const w = (partial: Partial<MemoryRecord>) => g({ scope: 'workspace', workspacePath: WS, ...partial })
const wsDir = () => join(root, workspaceDirName(WS))
/** 体检挂账的四种新发现、「重要、等你定」和「几个项目另有规定」：这几条用例不造它们（它们的视图见 tests/gui/gui-commands-four-findings.spec.ts、tests/gui/gui-commands-important-pending.spec.ts、global-default-view.spec.ts）。 */
const FINDING_ITEM_KINDS: readonly string[] = ['premise-changed', 'cross-duplicate', 'missed-change', 'exception', 'important-pending', 'global-default']

describe('待处理视图', () => {
  it('五类来源按密钥 → 读不出的文件 → 冲突 → 提升候选 → 超限排序；密钥与读不出的文件派生、不入账本', async () => {
    const h = harness()
    await h.store.create(g({ id: 'mem_secret', name: '部署凭证', content: `token ${FAKE_SECRET.sk}` }))
    await h.store.create(w({ id: 'mem_a', name: 'A', content: '用 pnpm' }))
    await h.store.create(w({ id: 'mem_b', name: 'B', content: '用 npm' }))
    await h.store.create(w({ id: 'mem_v', name: 'V', content: '用 yarn' }))
    await h.store.create(w({ id: 'mem_p', name: 'P', content: '所有项目都用 vitest', globalCandidate: true }))
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: [\n---\n正文\n')
    await h.decisions.syncOverflow(WS, { mode: 'relax', tier: 2 }, 1, '超限')
    const [overflow] = await h.decisions.listOverflow()
    const promote = (await h.decisions.upsert({ kind: 'promote-candidate', memoryIds: ['mem_p'], summary: '', fingerprint: 'c' }, 2)).entry
    const vertical = (await h.decisions.upsert({ memoryIds: ['mem_v'], workspaces: [WS], baselineRef: 'AGENTS.md：包管理', summary: '与基线矛盾', fingerprint: 'v' }, 3)).entry
    const horizontal = (await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, 4)).entry

    const { pending } = await h.views()
    expect(pendingViewSchema.parse(pending)).toEqual(pending)
    expect(pending.items.map(i => i.kind)).toEqual(PENDING_ITEM_KINDS.filter(k => k !== 'advice' && k !== 'dreams-draft' && !FINDING_ITEM_KINDS.includes(k)))
    expect(pending.dot).toBe('red')
    const [secret, bad, h1, v1, p1, o1] = pending.items
    expect(secret.kind === 'secret' && secret.memory.id).toBe('mem_secret')
    expect(JSON.stringify(secret)).not.toContain(FAKE_SECRET.sk)
    expect(h1).toMatchObject({ kind: 'conflict-horizontal', decisionId: horizontal.id, firstSeenAt: 4, left: { id: 'mem_a', content: '用 pnpm' }, right: { id: 'mem_b' } })
    expect(v1).toMatchObject({ kind: 'conflict-vertical', decisionId: vertical.id, baselineRef: 'AGENTS.md：包管理', memory: { id: 'mem_v' } })
    expect(p1).toMatchObject({ kind: 'promote-candidate', decisionId: promote.id, memory: { id: 'mem_p', scope: 'workspace', workspacePath: WS } })
    expect(o1).toEqual({ kind: 'overflow', level: 'your-call', decisionId: overflow.id, firstSeenAt: 1, mode: 'relax', tier: 2, workspacePath: WS })
    expect(bad).toMatchObject({ kind: 'unreadable-file', layer: { kind: 'workspace', workspacePath: WS }, filePath: join(wsDir(), 'broken.md'), relativePath: `${workspaceDirName(WS)}/broken.md` })
    expect(bad.kind === 'unreadable-file' && bad.error.length).toBeGreaterThan(0)
    // 密钥与读不出的文件没有进账本
    expect((await h.decisions.list()).map(e => e.kind ?? 'conflict').sort()).toEqual(['conflict', 'conflict', 'overflow', 'promote-candidate'])
  })

  it('每个待处理项带级别：密钥、读不出的文件属高优问题，冲突、提升候选、超限属待你处理；高优问题排在前，视图带各级条数', async () => {
    const h = harness()
    await h.store.create(g({ id: 'mem_secret', name: '部署凭证', content: `token ${FAKE_SECRET.sk}` }))
    await h.store.create(w({ id: 'mem_a', name: 'A', content: '用 pnpm' }))
    await h.store.create(w({ id: 'mem_b', name: 'B', content: '用 npm' }))
    await h.store.create(w({ id: 'mem_v', name: 'V', content: '用 yarn' }))
    await h.store.create(w({ id: 'mem_p', name: 'P', content: '所有项目都用 vitest', globalCandidate: true }))
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: [\n---\n正文\n')
    await h.decisions.syncOverflow(WS, { mode: 'relax', tier: 2 }, 1, '超限')
    await h.decisions.upsert({ kind: 'promote-candidate', memoryIds: ['mem_p'], summary: '', fingerprint: 'c' }, 2)
    await h.decisions.upsert({ memoryIds: ['mem_v'], baselineRef: 'AGENTS.md：包管理', summary: '与基线矛盾', fingerprint: 'v' }, 3)
    await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '矛盾', fingerprint: 'h' }, 4)

    const { pending } = await h.views()
    expect(pendingViewSchema.parse(pending)).toEqual(pending)
    expect(pending.items.map(i => [i.level, i.kind])).toEqual([
      ['must-fix', 'secret'], ['your-call', 'unreadable-file'],
      ['your-call', 'conflict-horizontal'], ['your-call', 'conflict-vertical'], ['your-call', 'promote-candidate'], ['your-call', 'overflow'],
    ])
    // 三档件数由界面按条目自己数，视图不另带各档条数
    expect(pending).not.toHaveProperty('levelCounts')
  })

  it('没有待处理项：条目为空、不亮点', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A', content: '用 pnpm' }))
    const { pending } = await h.views()
    expect(pending.items).toEqual([])
    expect(pending.dot).toBe('none')
  })

  it('子 agent 写入、待确认的记忆不进待处理：不出条目、不亮点', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_sub', name: '子 agent 写的', content: '用 pnpm', delegation: { sessionId: 'sub', depth: 1, parentSessionId: 'parent' } }))
    const { pending } = await h.views()
    expect(pending.items).toEqual([])
    expect(pending.dot).toBe('none')
  })

  it('读不出的文件：显示用的相对路径遮掉文件名里的密钥，打开用的 filePath 仍是真实路径', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A', content: '用 pnpm' }))
    const broken = join(wsDir(), `deploy-${FAKE_SECRET.sk}.md`)
    await writeFile(broken, '---\nname: [\n---\n正文\n')
    const { pending } = await h.views()
    const bad = pending.items.find(i => i.kind === 'unreadable-file')
    expect(bad).toMatchObject({ filePath: broken, relativePath: `${workspaceDirName(WS)}/deploy-${SECRET_MASK}.md` })
  })

  it('PEM 私钥整块遮住：待处理的密钥条目与记忆库视图里都不出现私钥正文', async () => {
    const h = harness()
    const { pem, bodyLines } = generatePrivateKeyPem()
    await h.store.create(g({ id: 'mem_pem', name: '部署机', content: `私钥\n${pem}\n用完删掉` }))
    const { pending, library } = await h.views()
    expect(pending.items.map(i => i.kind === 'secret' && i.memory.id)).toEqual(['mem_pem'])
    const json = JSON.stringify({ pending, library })
    expect(json).toContain('用完删掉')
    for (const line of bodyLines) expect(json).not.toContain(line)
  })

  it('横向冲突带 preferredId（快照注入排序：confidence 降序 → lastConfirmedAt 降序）；一方找不到时取另一方', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_low', name: 'L', confidence: 0.5, lastConfirmedAt: T0 + 10 }))
    await h.store.create(w({ id: 'mem_high', name: 'H', confidence: 0.9, lastConfirmedAt: T0 }))
    await h.store.create(w({ id: 'mem_old', name: 'O', confidence: 0.9, lastConfirmedAt: T0 - 10 }))
    await h.decisions.upsert({ memoryIds: ['mem_low', 'mem_high'], workspaces: [WS, WS], summary: '按置信度', fingerprint: 'c' }, 1)
    await h.decisions.upsert({ memoryIds: ['mem_old', 'mem_high'], workspaces: [WS, WS], summary: '同置信度按确认时间', fingerprint: 't' }, 2)
    await h.decisions.upsert({ memoryIds: ['mem_gone', 'mem_low'], workspaces: [WS, WS], summary: '悬空', fingerprint: 'g' }, 3)
    const { pending } = await h.views()
    expect(pendingViewSchema.parse(pending)).toEqual(pending)
    expect(pending.items.map(i => i.kind === 'conflict-horizontal' && [i.summary, i.preferredId])).toEqual([
      ['按置信度', 'mem_high'], ['同置信度按确认时间', 'mem_high'], ['悬空', 'mem_low'],
    ])
  })

  it('typeLabels：当前注册表的类型和待处理里出现的类型 → 显示名，认不出的类型显示 id', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A', type: 'decision' }))
    await h.store.create(w({ id: 'mem_b', name: 'B', type: 'mystery' }))
    await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, 1)
    const { pending } = await h.views()
    expect(pending.typeLabels).toMatchObject({ preference: '行为偏好', procedure: '可复用流程', decision: '决定', mystery: 'mystery' })
  })

  it('已裁决条目不在待处理里；只有读不出的文件、只有冲突时都亮琥珀点', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    await h.store.create(w({ id: 'mem_b', name: 'B' }))
    const { entry } = await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, 1)
    expect((await h.views()).pending.dot).toBe('amber')
    await h.resolve(entry.id, 'keep-both')
    await writeFile(join(wsDir(), 'broken.md'), 'no frontmatter')
    const { pending } = await h.views()
    expect(pending.items.map(i => i.kind)).toEqual(['unreadable-file'])
    expect(pending.dot).toBe('amber')
  })
})

describe('待处理视图：体检关闭', () => {
  async function seedAll(h: ReturnType<typeof harness>, withSecret: boolean) {
    if (withSecret) await h.store.create(g({ id: 'mem_secret', name: '部署凭证', content: `token ${FAKE_SECRET.sk}` }))
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    await h.store.create(w({ id: 'mem_b', name: 'B' }))
    await h.store.create(w({ id: 'mem_p', name: 'P', globalCandidate: true }))
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: [\n---\n正文\n')
    await h.decisions.syncOverflow(WS, { mode: 'relax', tier: 1 }, 1, '超限')
    await h.decisions.upsert({ kind: 'promote-candidate', memoryIds: ['mem_p'], summary: '', workspaces: [WS], fingerprint: 'c' }, 2)
    await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '矛盾', fingerprint: 'h' }, 3)
  }

  it('只剩不靠模型的条目：密钥、超限提醒、读不出的文件；有密钥亮红点', async () => {
    const h = harness()
    await seedAll(h, true)
    const off = await collectGlobalViews({ ...h.sourceDeps, isGovernanceEnabled: () => false })
    expect(pendingViewSchema.parse(off.pending)).toEqual(off.pending)
    expect(off.pending.items.map(i => i.kind)).toEqual(['secret', 'unreadable-file', 'overflow'])
    expect(off.pending.items.map(i => i.level)).toEqual(['must-fix', 'your-call', 'your-call'])
    expect(off.pending.dot).toBe('red')
    // 账本没动：打开体检后冲突、候选都回来
    expect((await h.views()).pending.items.map(i => i.kind)).toEqual(PENDING_ITEM_KINDS.filter(k => k !== 'conflict-vertical' && k !== 'advice' && k !== 'dreams-draft' && !FINDING_ITEM_KINDS.includes(k)))
  })

  it('没有密钥时按剩下的条目亮点：超限提醒、读不出的文件都亮琥珀', async () => {
    const h = harness()
    await seedAll(h, false)
    const off = await collectGlobalViews({ ...h.sourceDeps, isGovernanceEnabled: () => false })
    expect(off.pending.items.map(i => i.kind)).toEqual(['unreadable-file', 'overflow'])
    expect(off.pending.dot).toBe('amber')
    await h.decisions.syncOverflow(WS, undefined, 4, '超限')
    const calm = await collectGlobalViews({ ...h.sourceDeps, isGovernanceEnabled: () => false })
    expect(calm.pending.items.map(i => i.kind)).toEqual(['unreadable-file'])
    expect(calm.pending.dot).toBe('amber')
  })
})

describe('待处理视图：断掉的链接、不是普通文件的路径', () => {
  /** 项目目录里放一个记忆文件链接，指向记忆根外面一个现在不在的文件（相对目标）。返回链接路径和目标的绝对路径。 */
  async function brokenLink(h: ReturnType<typeof harness>) {
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    const link = join(wsDir(), 'linked.md')
    await symlink(`../../${basename(root)}-outside/linked.md`, link)
    // 原因里的目标按链接所在目录的真实位置算（临时目录本身可能经过符号链接）
    const outside = `${await realpath(root)}-outside`
    return { link, outside, target: join(outside, 'linked.md') }
  }
  const unreadableItems = (pending: { items: PendingItem[] }) => pending.items.filter(i => i.kind === 'unreadable-file')

  it('记忆文件是断链：出一张读不出的文件卡，原因写完整路径和目标；视图标出有读不出的文件；链接修好后卡消失', async () => {
    const h = harness()
    const { link, outside, target } = await brokenLink(h)
    const { pending, library } = await h.views()
    expect(unreadableItems(pending)).toEqual([{
      kind: 'unreadable-file', level: 'your-call', layer: { kind: 'workspace', workspacePath: WS }, filePath: link,
      relativePath: `${workspaceDirName(WS)}/linked.md`,
      error: `符号链接指向的文件不在 / Symbolic link target is missing：${link} → ${target}`,
    }])
    expect(library.hasUnreadFiles).toBe(true)

    await mkdir(outside)
    try {
      await writeFile(target, encodeRecord(w({ id: 'mem_linked', name: '链接那头' }), {}))
      const fixed = await h.views()
      expect(unreadableItems(fixed.pending)).toEqual([])
      expect(fixed.library.hasUnreadFiles).toBe(false)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('体检关闭时断链的卡照样出', async () => {
    const h = harness()
    const { link } = await brokenLink(h)
    const off = await collectGlobalViews({ ...h.sourceDeps, isGovernanceEnabled: () => false })
    expect(unreadableItems(off.pending).map(i => i.kind === 'unreadable-file' && i.filePath)).toEqual([link])
  })

  it.skipIf(!canMakeFifo)('命名管道、指向命名管道的链接：各出一张卡，原因是「不是普通文件」', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    const pipe = join(wsDir(), 'pipe.md')
    const pipeLink = join(wsDir(), 'pipe-link.md')
    execFileSync('mkfifo', [pipe])
    await symlink('pipe.md', pipeLink)
    const { pending } = await h.views()
    // 卡的先后跟读目录的次序走，不是要比的东西：按路径排好再比
    expect(unreadableItems(pending).map(i => i.kind === 'unreadable-file' && [i.filePath, i.error]).sort()).toEqual([
      [pipeLink, `不是普通文件 / Not a regular file：${pipeLink}`],
      [pipe, `不是普通文件 / Not a regular file：${pipe}`],
    ])
  })

  it.each([
    ['列出之后、预读复查之前被删掉', (link: string) => rm(link)],
    ['列出之后、预读复查之前换回正常的记忆文件', async (link: string) => {
      await rm(link)
      await writeFile(link, encodeRecord(w({ id: 'mem_back', name: '换回来的' }), {}))
    }],
  ])('断链%s：不出卡，视图不标读不出的文件', async (_name, change) => {
    const h = harness()
    const { link } = await brokenLink(h)
    const readRaw = h.store.readRaw.bind(h.store)
    let isChanged = false
    h.store.readRaw = async (scope, opts) => {
      const read = await readRaw(scope, opts)
      if (!isChanged && read.listedUnread?.includes(link) === true) {
        isChanged = true
        await change(link)
      }
      return read
    }
    const { pending, library } = await h.views()
    // 前提：读取时确实列出了它、没读成，返回之前才变
    expect(isChanged).toBe(true)
    expect(unreadableItems(pending)).toEqual([])
    expect(library.hasUnreadFiles).toBe(false)
  })

  it('链接成环：读文件时就报错，照旧是一张读不出的文件卡，原因是系统原话', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    const loop = join(wsDir(), 'loop.md')
    await symlink('loop.md', loop)
    const [item] = unreadableItems((await h.views()).pending)
    expect(item).toMatchObject({ kind: 'unreadable-file', filePath: loop })
    expect(item!.kind === 'unreadable-file' && item!.error).toMatch(/^ELOOP: /)
  })
})

describe('待处理视图：提升候选', () => {
  it('记忆已不是本项目候选（模型直接 memory_promote 了、标记被清、记忆没了）：账本里的旧条目不显示、不亮点，等下次体检清掉', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_live', name: 'L', globalCandidate: true }))
    await h.store.create(w({ id: 'mem_cleared', name: 'C' }))
    await h.store.create(g({ id: 'mem_promoted', name: 'G' }))
    for (const [id, t] of [['mem_live', 1], ['mem_cleared', 2], ['mem_promoted', 3], ['mem_gone', 4]] as const) {
      await h.decisions.upsert({ kind: 'promote-candidate', memoryIds: [id], summary: '', workspaces: [WS], fingerprint: id }, t)
    }
    const { pending } = await h.views()
    expect(pending.items.map(i => i.kind === 'promote-candidate' && i.memory?.id)).toEqual(['mem_live'])

    const { globalCandidate: _flag, ...cleared } = (await h.store.get('mem_live'))!
    await h.store.put(cleared)
    const after = (await h.views()).pending
    expect(after.items).toEqual([])
    expect(after.dot).toBe('none')
  })
})

describe('待处理视图：建议整理', () => {
  const DAY = 86_400_000
  /** 四类各一条：已过有效期、内容过长、指向的旧记忆已不在、很久没确认（project 类型衰退期 30 天）。 */
  async function seedAdvice(h: ReturnType<typeof harness>) {
    await h.store.create(w({ id: 'mem_expired', name: '冻结期', validTo: EXPIRED_AT }))
    await h.store.create(w({ id: 'mem_bloat', name: '长文', content: 'x'.repeat(2001) }))
    await h.store.create(g({ id: 'mem_orphan', name: '新规则', supersedes: ['mem_gone'] }))
    await h.store.create(w({ id: 'mem_stale', name: '里程碑', type: 'project', lastConfirmedAt: T0 - 31 * DAY }))
    await h.store.create(w({ id: 'mem_fine', name: '没问题', type: 'project' }))
  }
  const adviceOf = (pending: { items: readonly PendingItem[] }) =>
    pending.items.flatMap(i => i.kind === 'advice' ? [[i.type, i.memories.map(m => m.id)] as const] : [])

  it('四类按身份（类型 + 记忆 id）各出一项，属建议整理、排在最后，视图带建议条数；不亮左栏圆点、不进账本', async () => {
    const h = harness()
    await seedAdvice(h)
    const { pending } = await h.views()
    expect(pendingViewSchema.parse(pending)).toEqual(pending)
    expect(adviceOf(pending)).toEqual([
      ['expired', ['mem_expired']], ['bloat', ['mem_bloat']], ['orphan', ['mem_orphan']], ['stale', ['mem_stale']],
    ])
    expect(pending.items.every(i => i.level === 'advice')).toBe(true)
    expect(pending.items[0]).toMatchObject({ kind: 'advice', level: 'advice', type: 'expired', memories: [{ id: 'mem_expired', validTo: EXPIRED_AT, filePath: expect.stringContaining(workspaceDirName(WS)) }] })
    expect(pending.dot).toBe('none')
    expect(await h.decisions.list()).toEqual([])
  })

  it('和健康视图同口径：每层已过有效期、内容过长、旧记忆已不在的建议条数 = 该层这几类的扣分条数；有没有很久没确认的与新鲜度扣分一致', async () => {
    const h = harness()
    await seedAdvice(h)
    const { pending, health } = await h.views()
    for (const entry of health.layers) {
      const inScope = pending.items.filter(i => i.kind === 'advice' && (entry.layer.kind === 'global'
        ? i.memories[0]!.scope === 'global' : i.memories[0]!.workspacePath === entry.layer.workspacePath))
      const ruleCount = entry.issues.filter(x => ['expired', 'bloat', 'orphan'].includes(x.type)).reduce((s, x) => s + x.count, 0)
      expect(inScope.filter(i => i.kind === 'advice' && i.type !== 'stale')).toHaveLength(ruleCount)
      expect(inScope.some(i => i.kind === 'advice' && i.type === 'stale')).toBe(entry.deductions.freshness.types.includes('stale'))
    }
  })

  it('改好后下一次生成视图即消失：延长有效期、精简内容、去掉失效引用、确认仍然有效', async () => {
    const h = harness()
    await seedAdvice(h)
    expect(adviceOf((await h.views()).pending)).toHaveLength(4)
    const fix = async (id: string, patch: Partial<MemoryRecord>) => { await h.store.put({ ...(await h.store.get(id))!, ...patch }) }
    await fix('mem_expired', { validTo: T0 + DAY })
    await fix('mem_bloat', { content: '精简后' })
    await fix('mem_orphan', { supersedes: [] })
    const refreshed = await executeConfirm({ action: 'refresh', memoryId: 'mem_stale' }, { workspacePath: WS }, { instructions: noInstructions, store: h.store, decisions: h.decisions, snapshots: h.snapshots, now: () => T0 })
    expect(refreshed.kind).toBe('refreshed')
    const { pending } = await h.views()
    expect(pending.items).toEqual([])
  })

  it('记忆不再 active（删除、被取代）：对应的建议不显示', async () => {
    const h = harness()
    await seedAdvice(h)
    await h.forget(['mem_expired', 'mem_bloat'])
    await h.store.put({ ...(await h.store.get('mem_stale'))!, status: 'superseded' })
    expect(adviceOf((await h.views()).pending)).toEqual([['orphan', ['mem_orphan']]])
  })

  it('同 id 在全局和本项目各一份：按实际在用的那份出一项，不重复', async () => {
    const h = harness()
    await h.store.create(g({ id: 'mem_dup', name: '全局那份', validTo: EXPIRED_AT }))
    await h.store.create(w({ id: 'mem_dup', name: '本项目那份', validTo: EXPIRED_AT, updatedAt: T0 + 1 }))
    const advice = (await h.views()).pending.items.filter(i => i.kind === 'advice')
    expect(advice).toHaveLength(1)
  })

  it('体检关闭时四类照常显示（不靠模型）', async () => {
    const h = harness()
    await seedAdvice(h)
    const off = await collectGlobalViews({ ...h.sourceDeps, isGovernanceEnabled: () => false })
    expect(adviceOf(off.pending)).toEqual(adviceOf((await h.views()).pending))
    expect(adviceOf(off.pending)).toHaveLength(4)
  })

  it('密钥仍亮红点、冲突仍亮琥珀点，建议整理不改变圆点', async () => {
    const h = harness()
    await seedAdvice(h)
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    await h.store.create(w({ id: 'mem_b', name: 'B' }))
    await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '矛盾', fingerprint: 'h' }, 1)
    expect((await h.views()).pending.dot).toBe('amber')
  })
})

describe('待处理视图：建议整理的语义类', () => {
  const finding = (type: FindingType, memoryIds: string[], extra: Partial<Finding> = {}): Finding =>
    ({ type, layer: 'semantic', severity: SEVERITY_BY_TYPE[type], memoryIds, summary: '模型的说明', suggestedAction: '', ...extra })
  /** 写入一个作用域的上次语义体检缓存（体检写的就是这一份）。 */
  async function cacheScope(h: ReturnType<typeof harness>, scope: Scope, findings: Finding[]) {
    const key = scopeCacheKey(scope)
    await h.cache.put(key, { id: key, scannedAt: T0, scope: scopeKey(scope), findings })
  }
  const adviceOf = (pending: { items: readonly PendingItem[] }) =>
    pending.items.flatMap(i => i.kind === 'advice' ? [[i.type, i.memories.map(m => m.id)] as const] : [])

  /** 本项目：一对内容重复、一条和指令文件重复、一条该放全局、一条表述不清、一对冲突；全局：一条该放项目。 */
  async function seedSemantic(h: ReturnType<typeof harness>) {
    await h.store.create(w({ id: 'mem_r2', name: 'R 甲' }))
    await h.store.create(w({ id: 'mem_r1', name: 'R 乙' }))
    await h.store.create(w({ id: 'mem_rb', name: 'S 基线' }))
    await h.store.create(w({ id: 'mem_m', name: '该放全局' }))
    await h.store.create(w({ id: 'mem_u', name: '含糊' }))
    await h.store.create(g({ id: 'mem_gm', name: '该放项目' }))
    await cacheScope(h, { kind: 'workspace', workspacePath: WS }, [
      finding('redundancy', ['mem_r2', 'mem_r1']),
      finding('redundancy', ['mem_rb'], { baselineRef: 'AGENTS.md：包管理' }),
      finding('misplaced', ['mem_m']),
      finding('unclear', ['mem_u']),
      finding('conflict', ['mem_r1', 'mem_u']),
    ])
    await cacheScope(h, { kind: 'global' }, [finding('misplaced', ['mem_gm'])])
  }

  it('内容重复、放错层、表述不清从该层上次语义体检的缓存来，按身份各出一项：成对的内容重复一张卡（id 排序）；冲突不进建议整理', async () => {
    const h = harness()
    await seedSemantic(h)
    const { pending } = await h.views()
    expect(pendingViewSchema.parse(pending)).toEqual(pending)
    expect(adviceOf(pending)).toEqual([
      ['redundancy', ['mem_r1', 'mem_r2']], ['redundancy', ['mem_rb']],
      ['misplaced', ['mem_gm']], ['misplaced', ['mem_m']],
      ['unclear', ['mem_u']],
    ])
    expect(pending.items.every(i => i.level === 'advice')).toBe(true)
    expect(pending.dot).toBe('none')
    expect(await h.decisions.list()).toEqual([])
  })

  it('该层从没做过语义体检（没有缓存）：不出语义类', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    await cacheScope(h, { kind: 'global' }, [finding('unclear', ['mem_a'])])
    expect(adviceOf((await h.views()).pending)).toEqual([])
  })

  it('体检关闭时语义类不显示，规则类照常显示', async () => {
    const h = harness()
    await seedSemantic(h)
    await h.store.create(w({ id: 'mem_expired', name: '冻结期', validTo: EXPIRED_AT }))
    const off = await collectGlobalViews({ ...h.sourceDeps, isGovernanceEnabled: () => false })
    expect(adviceOf(off.pending)).toEqual([['expired', ['mem_expired']]])
  })

  it('缓存里的发现指向已删、已取代或已不在这一层的记忆：不显示', async () => {
    const h = harness()
    await seedSemantic(h)
    await h.forget(['mem_r2'])
    await h.store.put({ ...(await h.store.get('mem_u'))!, status: 'superseded' })
    // 体检之后这条被提升到全局：本项目的缓存还记着它放错层，但它已不在本项目，全局的缓存里也没有它
    const { workspacePath: _ws, ...moved } = (await h.store.get('mem_m'))!
    await h.store.put({ ...moved, scope: 'global' }, { workspacePath: WS })
    expect((await h.store.get('mem_m'))!.scope).toBe('global')
    expect(adviceOf((await h.views()).pending)).toEqual([['redundancy', ['mem_rb']], ['misplaced', ['mem_gm']]])
  })

  it('语义类带上命中那条发现的说明作理由；规则类和很久没确认不带', async () => {
    const h = harness()
    await seedSemantic(h)
    await h.store.create(w({ id: 'mem_expired', name: '冻结期', validTo: EXPIRED_AT }))
    await h.store.create(w({ id: 'mem_bloat', name: '长文', content: 'x'.repeat(2001) }))
    await cacheScope(h, { kind: 'workspace', workspacePath: WS }, [
      finding('redundancy', ['mem_r2', 'mem_r1'], { summary: '「R 甲」和「R 乙」都写了测试数据库' }),
      finding('misplaced', ['mem_m'], { summary: '「该放全局」对所有项目都适用' }),
      finding('unclear', ['mem_u'], { summary: '没写清「那个超时」指什么' }),
    ])
    const { pending } = await h.views()
    expect(pendingViewSchema.parse(pending)).toEqual(pending)
    const reasons = pending.items.flatMap(i => (i.kind === 'advice' ? [[i.type, i.memories[0]!.id, i.reason]] : []))
    expect(reasons).toEqual([
      ['expired', 'mem_expired', undefined],
      ['bloat', 'mem_bloat', undefined],
      ['redundancy', 'mem_r1', '「R 甲」和「R 乙」都写了测试数据库'],
      ['misplaced', 'mem_gm', '模型的说明'],
      ['misplaced', 'mem_m', '「该放全局」对所有项目都适用'],
      ['unclear', 'mem_u', '没写清「那个超时」指什么'],
    ])
  })

  it('和指令文件重复的一条带上指令文件那一句（拆好的）；发现里没有出处串时不带', async () => {
    const h = harness()
    await seedSemantic(h)
    await h.store.create(w({ id: 'mem_rb2', name: 'S 基线二' }))
    await cacheScope(h, { kind: 'workspace', workspacePath: WS }, [
      finding('redundancy', ['mem_rb'], { baselineRef: 'AGENTS.md：用 pnpm 装依赖', baselineTarget: { layer: WS, file: 'AGENTS.md', ruleId: 'r1' }, memoryScope: WS }),
      finding('redundancy', ['mem_rb2']),
      finding('redundancy', ['mem_r2', 'mem_r1']),
    ])
    const { pending } = await h.views()
    expect(pendingViewSchema.parse(pending)).toEqual(pending)
    const lines = pending.items.flatMap(i => (i.kind === 'advice' ? [[i.memories.map(m => m.id), i.baseline]] : []))
    expect(lines).toEqual([
      [['mem_r1', 'mem_r2'], undefined],
      [['mem_rb'], { file: 'AGENTS.md', text: '用 pnpm 装依赖' }],
      [['mem_rb2'], undefined],
      [['mem_gm'], undefined],
    ])
  })

  it('同一身份在两层的缓存里都出现：理由取先命中的那条发现', async () => {
    const h = harness()
    await seedSemantic(h)
    await cacheScope(h, { kind: 'global' }, [finding('misplaced', ['mem_gm'], { summary: '全局那次的说明' })])
    await cacheScope(h, { kind: 'workspace', workspacePath: WS }, [finding('misplaced', ['mem_gm', 'mem_m'], { summary: '项目那次的说明' })])
    const reasons = (await h.views()).pending.items.flatMap(i => (i.kind === 'advice' ? [[i.memories[0]!.id, i.reason]] : []))
    expect(reasons).toEqual([['mem_gm', '全局那次的说明'], ['mem_m', '项目那次的说明']])
  })

  it('同一身份在两层的缓存里都出现：只出一项', async () => {
    const h = harness()
    await seedSemantic(h)
    await cacheScope(h, { kind: 'workspace', workspacePath: WS }, [finding('misplaced', ['mem_gm', 'mem_m'])])
    expect(adviceOf((await h.views()).pending)).toEqual([['misplaced', ['mem_gm']], ['misplaced', ['mem_m']]])
  })
})

describe('全部记忆视图', () => {
  it('按层列 active 记忆（global 在前），带存储目录；目录问题（同 id 副本、被忽略字段）列出', async () => {
    const h = harness()
    await h.store.create(g({ id: 'mem_g', name: '全局一条' }))
    await h.store.create(w({ id: 'mem_w2', name: '乙' }))
    await h.store.create(w({ id: 'mem_w1', name: '甲' }))
    await h.store.create(w({ id: 'mem_gone', name: '删掉的' }))
    await h.forget(['mem_gone'])
    const dup = join(wsDir(), 'dup.md')
    await writeFile(dup, encodeRecord(w({ id: 'mem_g', name: '全局一条', updatedAt: T0 - 1 }), {}))
    const reserved = join(wsDir(), 'reserved.md')
    await writeFile(reserved, '---\nname: 保留键\ntype: preference\nrecallCount: 3\n---\n\n正文\n')

    const { library } = await h.views()
    expect(libraryViewSchema.parse(library)).toEqual(library)
    expect(library.memoryRoot).toBe(root)
    expect(library.layers.map(l => [l.layer, l.items.map(i => i.name)])).toEqual([
      [{ kind: 'global' }, ['全局一条']],
      [{ kind: 'workspace', workspacePath: WS }, ['乙', '保留键', '甲'].sort()],
    ])
    expect(library.layers[0].items[0].filePath).toBe(join(root, GLOBAL_DIR, '全局一条.md'))
    expect(library.directoryIssues.map(i => [i.code, i.path])).toEqual(expect.arrayContaining([['duplicate-id', dup], ['reserved-keys', reserved]]))
    // 同 id 副本：path 是没用上的那份，keptPath 是在用的那份
    expect(library.directoryIssues.find(i => i.code === 'duplicate-id')).toEqual({ code: 'duplicate-id', path: dup, keptPath: join(root, GLOBAL_DIR, '全局一条.md') })
  })

  it('删掉同目录另一条记忆之后，被忽略字段的目录问题还在，手写文件原样不动', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_other', name: '无关的' }))
    const reserved = join(wsDir(), 'reserved.md')
    const raw = '---\nname: 保留键\ntype: preference\nscope: global\n---\n\n正文\n'
    await writeFile(reserved, raw)
    expect((await h.views()).library.directoryIssues.map(i => [i.code, i.path])).toContainEqual(['reserved-keys', reserved])

    await h.forget(['mem_other'])
    expect(await readFile(reserved, 'utf8')).toBe(raw)
    expect((await h.views()).library.directoryIssues.map(i => [i.code, i.path])).toContainEqual(['reserved-keys', reserved])
  })

  it('hasSecret 只标高危密钥：用户确认存下的疑似密钥照原文显示，不标（不挡就地编辑）', async () => {
    const h = harness()
    await h.store.create(g({ id: 'mem_crit', name: '部署凭证', content: `token ${FAKE_SECRET.sk}` }))
    await h.store.create(g({ id: 'mem_sus', name: '测试库', content: '测试库 api_key: TESTONLY0000000000000000' }))
    const { library } = await h.views()
    const items = library.layers[0].items
    expect(items.find(i => i.id === 'mem_crit')!.hasSecret).toBe(true)
    expect(items.find(i => i.id === 'mem_sus')).toMatchObject({ content: '测试库 api_key: TESTONLY0000000000000000' })
    expect(items.find(i => i.id === 'mem_sus')!.hasSecret).toBeUndefined()
  })

  it('库里只有疑似密钥：待处理里没有密钥项、「必须处理」为 0，健康不判红；同库加一条高危密钥才进必须处理、判红', async () => {
    const h = harness()
    await h.store.create(g({ id: 'mem_pwd', name: '测试库', content: '测试库 password: Hunter2-2026' }))
    await h.store.create(w({ id: 'mem_key', name: '沙箱', content: '沙箱 api_key: TESTONLY0000000000000000' }))

    const { pending, health, library } = await h.views()
    expect(pending.items.filter(i => i.level === 'must-fix')).toEqual([])
    expect(pending.dot).not.toBe('red')
    expect(library.layers.flatMap(l => l.items).filter(i => i.hasSecret === true)).toEqual([])
    expect(health.layers.map(l => [l.tier, l.gate.secret])).toEqual([['green', false], ['green', false]])
    const tool = await h.health()
    expect(tool).toMatchObject({ kind: 'single', gate: { secret: false } })
    expect(tool.kind === 'single' && [tool.tier, tool.globalSecretAlert, tool.recommendationKinds.filter(k => k.includes('secret'))]).toEqual(['green', 0, []])

    await h.store.create(w({ id: 'mem_crit', name: '部署凭证', content: `token ${FAKE_SECRET.sk}` }))
    const after = await h.views()
    expect(after.pending.items.filter(i => i.level === 'must-fix').map(i => i.kind === 'secret' && i.memory.id)).toEqual(['mem_crit'])
    expect(after.pending.dot).toBe('red')
    expect(after.health.layers.map(l => [l.tier, l.gate.secret])).toEqual([['green', false], ['red', true]])
    expect(await h.health()).toMatchObject({ gate: { secret: true }, tier: 'red' })
  })

  it('读不出的文件名里带高危密钥：待处理项的相对路径和报错里遮成占位', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A', content: '用 pnpm' }))
    await writeFile(join(wsDir(), `部署 ${FAKE_SECRET.sk}.md`), '---\nname: [\n---\n正文\n')
    const { pending } = await h.views()
    const bad = pending.items.find(i => i.kind === 'unreadable-file')
    expect(bad).toMatchObject({ relativePath: `${workspaceDirName(WS)}/部署 ${SECRET_MASK}.md` })
    expect(bad!.kind === 'unreadable-file' && bad!.error).not.toContain(FAKE_SECRET.sk)
  })

  it('同 id 在 global 与本项目各一份：删掉 global 那份后本项目这份照常列出；删掉的那份进最近删除，不算同 id 副本', async () => {
    const h = harness()
    await h.store.create(g({ id: 'mem_same', name: '全局那份' }))
    await h.store.create(w({ id: 'mem_same', name: '本项目那份' }))
    h.setClock(T0 + 5000)
    expect(await h.store.softDelete({ id: 'mem_same' }, { at: { kind: 'global' } })).toBe(true)

    const { library, deleted } = await h.views()
    expect(library.layers.map(l => [l.layer, l.items.map(i => [i.id, i.name, i.filePath])])).toEqual([
      [{ kind: 'global' }, []],
      [{ kind: 'workspace', workspacePath: WS }, [['mem_same', '本项目那份', join(wsDir(), '本项目那份.md')]]],
    ])
    expect(library.directoryIssues).toEqual([])
    expect(deleted.items.map(i => [i.memory.id, i.memory.name, i.memory.scope, i.memory.filePath])).toEqual([
      ['mem_same', '全局那份', 'global', join(root, GLOBAL_DIR, '.archive', '全局那份.md')],
    ])
  })

  it('判彻底删除的正面信号：读到但不在用的 id（已取代、已删）列在 inactiveIds；有读不出的文件时 hasUnreadFiles', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_live', name: '在用' }))
    await h.store.create(w({ id: 'mem_old', name: '被取代', status: 'superseded' }))
    await h.store.create(g({ id: 'mem_gone', name: '删掉的' }))
    await h.forget(['mem_gone'])
    const clean = (await h.views()).library
    expect(libraryViewSchema.parse(clean)).toEqual(clean)
    expect([...clean.inactiveIds!].sort()).toEqual(['mem_gone', 'mem_old'])
    expect(clean.hasUnreadFiles).toBe(false)

    await writeFile(join(wsDir(), 'broken.md'), '---\nname: [\n---\n正文\n')
    expect((await h.views()).library.hasUnreadFiles).toBe(true)
  })

  it('提升状态：本项目的提升候选标 candidate，「留在本项目」过的标 kept-local（候选标记又回来、内容变了算 candidate，内容没变仍算 kept-local）；体检关闭时候选不标', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_cand', name: '候选', globalCandidate: true }))
    await h.store.create(w({ id: 'mem_kept', name: '留下的' }))
    await h.store.create(w({ id: 'mem_again', name: '又标了', globalCandidate: true }))
    await h.store.create(w({ id: 'mem_plain', name: '普通' }))
    await h.store.create(g({ id: 'mem_g', name: '全局' }))
    // 留下后模型又把同样的内容标成候选：体检按指纹不再提，这里也还是留下了
    const same = w({ id: 'mem_same', name: '同样内容又标了', globalCandidate: true })
    await h.store.create(same)
    for (const [id, fingerprint] of [['mem_kept', 'mem_kept'], ['mem_again', 'mem_again'], ['mem_same', candidateFingerprint(same)]]) {
      const { entry } = await h.decisions.upsert({ kind: 'promote-candidate', memoryIds: [id!], summary: '', workspaces: [WS], fingerprint }, 1)
      await h.decisions.settle(entry.id, 'keep-local', 2)
    }
    const promotions = (library: Awaited<ReturnType<typeof h.views>>['library']) =>
      Object.fromEntries(library.layers.flatMap(l => l.items.map(i => [i.id, i.promotion])))

    const { library } = await h.views()
    expect(libraryViewSchema.parse(library)).toEqual(library)
    expect(promotions(library)).toEqual({ mem_cand: 'candidate', mem_kept: 'kept-local', mem_again: 'candidate', mem_same: 'kept-local', mem_plain: undefined, mem_g: undefined })

    const off = await collectGlobalViews({ ...h.sourceDeps, isGovernanceEnabled: () => false })
    expect(promotions(off.library)).toEqual({ mem_cand: undefined, mem_kept: 'kept-local', mem_again: undefined, mem_same: 'kept-local', mem_plain: undefined, mem_g: undefined })
  })

  it('子 agent 写入的记忆：卡片带层数和升档来源（待确认不带 reviewed），普通记忆不带 delegation', async () => {
    const h = harness()
    const delegation = { sessionId: 'sub', depth: 2, parentSessionId: 'parent', rootSessionId: 'root' }
    await h.store.create(w({ id: 'mem_pending', name: '待确认', delegation }))
    await h.store.create(w({ id: 'mem_main', name: '主会话接受', delegation: { ...delegation, depth: 1, reviewed: { by: 'main', at: T0 } } }))
    await h.store.create(w({ id: 'mem_user', name: '用户改过', delegation: { ...delegation, reviewed: { by: 'user', at: T0 } } }))
    await h.store.create(w({ id: 'mem_plain', name: '普通' }))
    const { library } = await h.views()
    expect(libraryViewSchema.parse(library)).toEqual(library)
    const items = Object.fromEntries(library.layers.flatMap(l => l.items.map(i => [i.id, i])))
    expect(items.mem_pending!.delegation).toEqual({ depth: 2 })
    expect(items.mem_main!.delegation).toEqual({ depth: 1, reviewed: 'main' })
    expect(items.mem_user!.delegation).toEqual({ depth: 2, reviewed: 'user' })
    expect(items.mem_plain).not.toHaveProperty('delegation')
  })

  it('typeLabels：注册表的类型和本视图记忆卡里出现的类型 → 显示名，认不出的类型显示 id', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A', type: 'decision' }))
    await h.store.create(g({ id: 'mem_b', name: 'B', type: 'mystery' }))
    const { library } = await h.views()
    expect(libraryViewSchema.parse(library)).toEqual(library)
    expect(library.typeLabels).toMatchObject({ preference: '行为偏好', decision: '决定', mystery: 'mystery' })
  })

  it('typeOrder：当前场景的类型按注册表顺序在前，本视图里出现的其他类型（退役、切场景前的、认不出的）按 id 排在后面', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A', type: 'procedure' }))
    await h.store.create(w({ id: 'mem_b', name: 'B', type: 'person' }))
    await h.store.create(g({ id: 'mem_c', name: 'C', type: 'mystery' }))
    await h.store.create(g({ id: 'mem_d', name: 'D', type: 'decision' }))
    const { library } = await h.views()
    expect(libraryViewSchema.parse(library)).toEqual(library)
    expect(library.typeOrder).toEqual(['profile', 'preference', 'knowledge', 'project', 'reference', 'procedure', 'decision', 'mystery', 'person'])
  })
})

describe('最近删除视图', () => {
  it('裁决删掉的标来源（verdict + 对方 id + 快照）；普通遗忘不标；带物理清除时刻', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    await h.store.create(w({ id: 'mem_b', name: 'B' }))
    await h.store.create(w({ id: 'mem_x', name: 'X' }))
    const { entry } = await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, 1)
    await h.resolve(entry.id, 'keep-left')
    h.setClock(T0 + 5000)
    await h.forget(['mem_x'])

    const { deleted } = await h.views()
    expect(deletedViewSchema.parse(deleted)).toEqual(deleted)
    const [snap] = (await h.snapshots.list()).filter(s => s.memoryIds.includes('mem_b'))
    expect(deleted.items.map(i => [i.memory.id, i.deletedAt, i.purgeAt, i.cause])).toEqual([
      ['mem_x', T0 + 5000, T0 + 5000 + RETENTION_MS, undefined],
      ['mem_b', T0, T0 + RETENTION_MS, { decisionId: entry.id, verdict: 'keep-left', counterpartId: 'mem_a', snapshotId: snap.id }],
    ])
  })

  it('typeLabels：注册表的类型、删掉的记忆和裁决对方的类型 → 显示名，认不出的类型显示 id', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A', type: 'legacy-a' }))
    await h.store.create(w({ id: 'mem_b', name: 'B', type: 'legacy-b' }))
    const { entry } = await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, 1)
    await h.resolve(entry.id, 'keep-left')
    const { deleted } = await h.views()
    expect(deletedViewSchema.parse(deleted)).toEqual(deleted)
    expect(deleted.typeLabels).toMatchObject({ procedure: '可复用流程', 'legacy-a': 'legacy-a', 'legacy-b': 'legacy-b' })
  })

  it('垂直冲突以基线为准删掉的：来源写基线出处', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_v', name: 'V' }))
    const { entry } = await h.decisions.upsert({ memoryIds: ['mem_v'], workspaces: [WS], baselineRef: 'AGENTS.md：包管理', summary: '矛盾', fingerprint: 'v' }, 1)
    await h.resolve(entry.id, 'keep-right')
    const { deleted } = await h.views()
    expect(deleted.items[0].cause).toMatchObject({ verdict: 'keep-right', baselineRef: 'AGENTS.md：包管理' })
    expect(deleted.items[0].cause?.counterpartId).toBeUndefined()
  })
})

describe('视图生成时刻', () => {
  it('全部记忆、最近删除带 generatedAt：同一次收集同一个时刻；没有这个字段的旧视图文件照样能解析', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    h.setClock(T0 + 7000)
    const { library, deleted } = await h.views()
    expect(library.generatedAt).toBe(T0 + 7000)
    expect(deleted.generatedAt).toBe(T0 + 7000)
    expect(libraryViewSchema.parse(library)).toEqual(library)
    expect(deletedViewSchema.parse(deleted)).toEqual(deleted)
    const { generatedAt: _l, ...oldLibrary } = library
    const { generatedAt: _d, ...oldDeleted } = deleted
    expect(libraryViewSchema.parse(oldLibrary)).not.toHaveProperty('generatedAt')
    expect(deletedViewSchema.parse(oldDeleted)).not.toHaveProperty('generatedAt')
  })
})

describe('健康视图', () => {
  it('超限不扣分：已忽略的不在待处理里；memory_health 照样报出', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    const before = await h.health()
    if (before.kind !== 'single') throw new Error(before.kind)
    expect(before.recommendationKinds).not.toContain('budget-overflow')

    await h.decisions.syncOverflow(WS, { mode: 'relax', tier: 1 }, T0, '带入记忆约 4100 token，超出上限 4000，已自动放宽到 5000')
    const [entry] = await h.decisions.listOverflow()
    await h.decisions.settle(entry.id, 'dismiss', T0)

    const { health, pending } = await h.views()
    expect(healthViewSchema.parse(health)).toEqual(health)
    expect(pending.items).toEqual([])
    const ws = health.layers.find(l => l.layer.kind === 'workspace')!

    const tool = await h.health()
    if (tool.kind !== 'single') throw new Error(tool.kind)
    expect(tool.score).toBe(before.score)
    expect(ws.score).toBe(before.score)
    expect(tool.overflow).toEqual({ mode: 'relax', tier: 1, summary: '带入记忆约 4100 token，超出上限 4000，已自动放宽到 5000' })
    expect(tool.recommendationKinds).toContain('budget-overflow')
    expect(tool.message).toContain('超出上限')
  })

  it('复用治理评分：与 memory_health 同分；从没体检过 lastCheckupAt 为 null；有密钥的层不打分', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    await h.store.create(w({ id: 'mem_old', name: '过期', validTo: EXPIRED_AT }))
    await h.store.create(g({ id: 'mem_s', name: '凭证', content: FAKE_SECRET.github }))

    const { health } = await h.views()
    expect(healthViewSchema.parse(health)).toEqual(health)
    const tool = await h.health()
    if (tool.kind !== 'single') throw new Error(tool.kind)
    const ws = health.layers.find(l => l.layer.kind === 'workspace')!
    expect(ws).toMatchObject({ layer: { kind: 'workspace', workspacePath: WS }, totalMemories: 2, score: tool.score, lastCheckupAt: null })
    expect(ws.issues).toEqual([{ type: 'expired', count: 1 }])
    const global = health.layers.find(l => l.layer.kind === 'global')!
    expect(global).toMatchObject({ score: null, gate: { secret: true }, issues: [{ type: 'secret', count: 1 }] })
  })
  it('上次体检后改过的条数：数本作用域自己在用的记忆里更新时间晚于上次体检的（新建的也算，另给新建了几条；手改文件不动更新时间的不算）；从没体检过不给', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_before', updatedAt: T0 - 1 }))
    await h.store.create(w({ id: 'mem_edited', createdAt: T0 - 5, updatedAt: T0 + 1 }))
    await h.store.create(w({ id: 'mem_new', createdAt: T0 + 2, updatedAt: T0 + 2 }))
    await h.store.create(w({ id: 'mem_hand', name: '手改过', updatedAt: T0 - 2 }))
    await h.store.create(g({ id: 'mem_global', updatedAt: T0 + 3 }))
    const never = (await h.views()).health.layers.find(l => l.layer.kind === 'workspace')!
    expect(never).not.toHaveProperty('changedSinceCheckup')
    expect(never).not.toHaveProperty('createdSinceCheckup')
    const key = scopeCacheKey({ kind: 'workspace', workspacePath: WS })
    // 体检时记下的指纹和现在不同（体检后有人直接改了文件，更新时间没动）：这个数只看更新时间，不算它
    const hand = (await h.store.get('mem_hand'))!
    await h.cache.put(key, { id: key, scannedAt: T0, scope: WS, findings: [], fingerprints: { mem_hand: adviceFingerprint({ ...hand, content: '改之前' }) } })
    const { health } = await h.views()
    expect(healthViewSchema.parse(health)).toEqual(health)
    const ws = health.layers.find(l => l.layer.kind === 'workspace')!
    expect(ws).toMatchObject({ lastCheckupAt: T0, totalMemories: 4, changedSinceCheckup: 2, createdSinceCheckup: 1 })
  })
  /** 本项目每类扣分原因各至少一条：密钥、过期、读不出的文件、冲突（缓存 + 账本）、内容重复、放错层、表述不清。 */
  async function seedEveryIssue(h: ReturnType<typeof harness>, { withSecret = true } = {}) {
    if (withSecret) await h.store.create(w({ id: 'mem_s', name: '凭证', content: FAKE_SECRET.github }))
    await h.store.create(w({ id: 'mem_old', name: '过期', validTo: EXPIRED_AT }))
    await h.store.create(w({ id: 'mem_r1', name: 'R 甲' }))
    await h.store.create(w({ id: 'mem_r2', name: 'R 乙' }))
    await h.store.create(w({ id: 'mem_u', name: '含糊' }))
    await h.store.create(w({ id: 'mem_m', name: '该放全局' }))
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: [\n---\n正文\n')
    const semantic = (type: FindingType, memoryIds: string[]): Finding =>
      ({ type, layer: 'semantic', severity: SEVERITY_BY_TYPE[type], memoryIds, summary: 's', suggestedAction: '' })
    const key = scopeCacheKey({ kind: 'workspace', workspacePath: WS })
    await h.cache.put(key, { id: key, scannedAt: T0, scope: WS, findings: [
      semantic('conflict', ['mem_r1', 'mem_u']), semantic('redundancy', ['mem_r1', 'mem_r2']),
      semantic('misplaced', ['mem_m']), semantic('unclear', ['mem_u']),
    ] })
    // 冲突还须仍在待决账本里才计
    await h.decisions.upsert({ memoryIds: ['mem_r1', 'mem_u'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, 1)
  }
  it('扣分来源：每层带规则检查、内容检查、新鲜度三项扣分和各项此刻有的问题类型；三项相加正好是 100 减分数，分数与 memory_health 相同', async () => {
    const h = harness()
    // 不放密钥（有密钥不打分），另加一条超过衰退期没确认的
    await seedEveryIssue(h, { withSecret: false })
    await h.store.create(w({ id: 'mem_stale', name: '很久没确认', lastConfirmedAt: T0 - 100 * 86_400_000 }))
    const { health } = await h.views()
    expect(healthViewSchema.parse(health)).toEqual(health)
    const ws = health.layers.find(l => l.layer.kind === 'workspace')!
    expect(ws.gate.secret).toBe(false)
    expect(Object.fromEntries(Object.entries(ws.deductions).map(([k, d]) => [k, d.types]))).toEqual({
      rule: ['expired', 'malformed'],
      content: ['conflict', 'redundancy', 'misplaced', 'unclear'],
      freshness: ['stale'],
    })
    for (const d of Object.values(ws.deductions)) expect(d.points).toBeGreaterThan(0)
    const total = ws.deductions.rule.points + ws.deductions.content.points + ws.deductions.freshness.points
    expect(100 - total).toBeCloseTo(ws.score!, 1)
    const tool = await h.health()
    if (tool.kind !== 'single') throw new Error(tool.kind)
    expect(ws.score).toBe(tool.score)
    // 没有扣分的层：三项都是 0，没有问题类型
    const global = health.layers.find(l => l.layer.kind === 'global')!
    expect(global.deductions).toEqual({ rule: { points: 0, types: [] }, content: { points: 0, types: [] }, freshness: { points: 0, types: [] } })
  })

  it('带体检开关：缺省开启，关闭时 governanceEnabled 为 false（层照常列出）', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    expect((await h.views()).health.governanceEnabled).toBe(true)
    const off = await collectGlobalViews({ ...h.sourceDeps, isGovernanceEnabled: () => false })
    expect(healthViewSchema.parse(off.health)).toEqual(off.health)
    expect(off.health.governanceEnabled).toBe(false)
    expect(off.health.layers.map(l => l.layer.kind)).toEqual(['global', 'workspace'])
  })
  it('带插件启动时刻：给了就写进健康视图（右侧栏据此判断冻结快照是否在重启前），不给就不出现', async () => {
    const h = harness()
    const withBoot = await collectGlobalViews({ ...h.sourceDeps, bootedAt: 1_700_000_000_000 })
    expect(healthViewSchema.parse(withBoot.health)).toEqual(withBoot.health)
    expect(withBoot.health.bootedAt).toBe(1_700_000_000_000)
    expect((await h.views()).health).not.toHaveProperty('bootedAt')
  })
})

describe('体检视图：没有活跃记忆的项目', () => {
  it('照样列出（单独设置、上次体检照旧），但标成不可体检：不到期、没有下次时间，旧的失败和「模型用不了」不再写', () => {
    const empty = { kind: 'workspace' as const, workspacePath: WS }
    const cause = { kind: 'model-error' as const }
    const view = buildCheckupView({
      now: T0, governanceEnabled: true, settings: new Map([[checkupKey(empty), 1]]), scopes: [{ kind: 'global' }, empty],
      isCheckable: scope => scope.kind === 'global',
      lastCheckupAt: scope => scope.kind === 'global' ? null : T0 - 3 * 86_400_000, claim: () => undefined,
      record: scope => scope.kind === 'global' ? undefined : { id: checkupKey(empty), failure: { count: 1, failedAt: T0 - 1000, cause }, modelUnavailable: cause },
      allRecord: undefined, selections: { checkup: null, expansion: null },
    })
    expect(checkupViewSchema.parse(view)).toEqual(view)
    expect(view.scopes.map(s => [s.scope.kind, s.isCheckable])).toEqual([['global', true], ['workspace', false]])
    expect(view.scopes[1]).toMatchObject({
      frequency: 1, isOwn: true, lastCheckupAt: T0 - 3 * 86_400_000, isDue: false, nextCheckupAt: null, failure: null, modelUnavailable: null,
    })
  })
})

describe('会话视图', () => {
  it('带 frozenAt、来历与三段用量，只存时间戳', () => {
    const view = buildSessionView({
      sessionId: 's1', workspacePath: WS, frozenAt: T0, origin: 'compacted', compactedAt: T0 - 1, budget: 4000, overflowMode: 'strict',
      tokens: { workspace: 120, global: 80, fixed: 40 }, usedTokens: 210, injectedIds: ['mem_a', 'mem_b'], coreIds: ['mem_a'], titleOnlyIds: [], omittedCount: 3, savedIds: [],
    })
    expect(sessionViewSchema.parse(view)).toEqual(view)
    expect(view.frozenAt).toBe(T0)
    expect(sessionViewSchema.safeParse({ ...view, origin: 'reloaded' }).success).toBe(false)
  })
})

describe('视图写入', () => {
  it('视图目录在侧表目录下（契约里的相对路径与存储布局一致）', () => {
    expect(GUI_VIEW_DIR).toBe(`${STATE_DIR}/gui`)
  })

  async function readView(name: GlobalViewName) {
    return JSON.parse(await readFile(join(root, GUI_VIEW_DIR, GUI_VIEW_FILES[name]), 'utf8'))
  }
  /** 写入器用的写锁：和 harness 的侧表、文件表同一把（同一进程同一记忆根共用的那把）。 */
  const viewLock = () => defaultRootLock(root, console)
  /** 替换间隔按固定时钟算、不真等；专测节流的那一例自己注入 now 与 sleep。lock 用 getter：展开时才取当前用例的记忆根。 */
  const noWait = { now: () => T0, sleep: async () => {}, get lock() { return viewLock() } }

  it('同一 tick 内多次触发只收集、只写一遍；之后再触发再写', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    let collects = 0
    const writer = new ViewWriter({ memoryRoot: root, collect: () => { collects++; return collectGlobalViews(h.sourceDeps) }, ...noWait })
    renames.length = 0
    await Promise.all([writer.request(['pending']), writer.request(['library']), writer.request(['pending'])])
    expect(collects).toBe(1)
    // 文件系统边界：两个受影响的文件各替换一次，项目名视图还没有、跟着写一次，没受影响的不写
    const viewPath = (name: GlobalViewName) => join(root, GUI_VIEW_DIR, GUI_VIEW_FILES[name])
    expect(renames.filter(p => p.startsWith(join(root, GUI_VIEW_DIR))).sort()).toEqual([viewPath('library'), viewPath('pending'), join(root, GUI_VIEW_DIR, GUI_PROJECTS_VIEW_FILE)].sort())
    expect(pendingViewSchema.parse(await readView('pending')).items).toEqual([])
    expect(libraryViewSchema.parse(await readView('library')).layers[1].items.map((i: { id: string }) => i.id)).toEqual(['mem_a'])
    await expect(readFile(join(root, GUI_VIEW_DIR, GUI_VIEW_FILES.health), 'utf8')).rejects.toThrow()

    await h.store.create(w({ id: 'mem_b', name: 'B' }))
    await writer.request(['library'])
    expect(collects).toBe(2)
    expect((await readView('library')).layers[1].items.map((i: { id: string }) => i.id)).toEqual(['mem_a', 'mem_b'])
  })

  it('同一个视图文件两次替换至少隔开 VIEW_REPLACE_GAP_MS（宿主的文件观察会丢掉约 50ms 内的第二次变更通知）：挨得太近就等够再替换，别的文件不等', async () => {
    expect(VIEW_REPLACE_GAP_MS).toBe(150)
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    let t = 1_000
    const sleeps: number[] = []
    let wake!: () => void
    const sleep = (ms: number) => { sleeps.push(ms); return new Promise<void>(resolve => { wake = resolve }) }
    const writer = new ViewWriter({ memoryRoot: root, collect: () => collectGlobalViews(h.sourceDeps), now: () => t, sleep, lock: viewLock() })
    const libraryIds = async () => (await readView('library')).layers[1].items.map((i: { id: string }) => i.id)

    await writer.request(['library'])
    expect(sleeps).toEqual([])

    // 40ms 后又要写：library 等到离上次满 150ms 才替换，等的期间磁盘上还是上一版；pending 没写过，不等
    t += 40
    await h.store.create(w({ id: 'mem_b', name: 'B' }))
    const second = writer.request(['pending', 'library'])
    await vi.waitFor(() => { expect(sleeps).toEqual([110]) })
    expect(pendingViewSchema.safeParse(await readView('pending')).success).toBe(true)
    expect(await libraryIds()).toEqual(['mem_a'])
    t += 110
    wake()
    await second
    expect(await libraryIds()).toEqual(['mem_a', 'mem_b'])

    // 隔够了就直接写
    t += VIEW_REPLACE_GAP_MS
    await writer.request(['library'])
    expect(sleeps).toEqual([110])
  })

  it('别的进程刚替换过同一个视图文件（按盘上的修改时刻）：同样等够 VIEW_REPLACE_GAP_MS 再替换；等的时候它又替换了，再等一轮', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    const path = join(root, GUI_VIEW_DIR, GUI_VIEW_FILES.library)
    await mkdir(join(root, GUI_VIEW_DIR), { recursive: true })
    await writeFile(path, '{}')
    // 进程边界：另一个进程的替换只留下盘上的修改时刻（秒为单位，取整秒免得浮点误差）
    const replacedByOther = (at: number) => utimes(path, at / 1000, at / 1000)
    let t = 5_040
    await replacedByOther(5_000)
    const sleeps: number[] = []
    let wake!: () => void
    const sleep = (ms: number) => { sleeps.push(ms); return new Promise<void>(resolve => { wake = resolve }) }
    const writer = new ViewWriter({ memoryRoot: root, collect: () => collectGlobalViews(h.sourceDeps), now: () => t, sleep, lock: viewLock() })

    // 这个写入器自己没写过 library，也要等到离那次替换满 150ms
    const done = writer.request(['library'])
    await vi.waitFor(() => { expect(sleeps).toEqual([110]) })
    // 等的时候那个进程又替换了一次：拿到锁后看出来，不替换，再等一轮
    t = 6_000
    await replacedByOther(6_000)
    wake()
    await vi.waitFor(() => { expect(sleeps).toEqual([110, 150]) })
    expect(await readFile(path, 'utf8')).toBe('{}')
    t = 6_150
    wake()
    await done
    expect((await readView('library')).layers[1].items.map((i: { id: string }) => i.id)).toEqual(['mem_a'])
  })

  it('盘上修改时刻带亚毫秒（同一毫秒里刚替换）：不当成时钟往回调，照样等够 VIEW_REPLACE_GAP_MS', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    const path = join(root, GUI_VIEW_DIR, GUI_VIEW_FILES.library)
    await mkdir(join(root, GUI_VIEW_DIR), { recursive: true })
    await writeFile(path, '{}')
    // 文件系统记到亚毫秒，Date.now() 只到整毫秒：另一个进程 5000.4ms 替换，这边此刻读出来是 5000
    await utimes(path, 5.0004, 5.0004)
    let t = 5_000
    const sleeps: number[] = []
    const sleep = async (ms: number) => { sleeps.push(ms); t += ms }
    const writer = new ViewWriter({ memoryRoot: root, collect: () => collectGlobalViews(h.sourceDeps), now: () => t, sleep, lock: viewLock() })
    await writer.request(['library'])
    expect(sleeps).toEqual([VIEW_REPLACE_GAP_MS])
    expect((await readView('library')).layers[1].items.map((i: { id: string }) => i.id)).toEqual(['mem_a'])
  })

  it('等的时候别的进程写了更新的同一视图：拿到锁直接放弃，不再多等一轮', async () => {
    const h = harness()
    await h.store.create(w({ id: 'mem_a', name: 'A' }))
    const path = join(root, GUI_VIEW_DIR, GUI_VIEW_FILES.library)
    await mkdir(join(root, GUI_VIEW_DIR), { recursive: true })
    await writeFile(path, '{}')
    await utimes(path, 5, 5)
    let t = 5_040
    const sleeps: number[] = []
    let wake!: () => void
    const sleep = (ms: number) => { sleeps.push(ms); return new Promise<void>(resolve => { wake = resolve }) }
    const writer = new ViewWriter({ memoryRoot: root, collect: () => collectGlobalViews(h.sourceDeps), now: () => t, sleep, lock: viewLock() })

    // 这边 5040 收集，等到 5150；期间别的进程在 5100 写了一份 5100 生成的
    h.setClock(5_040)
    const done = writer.request(['library'])
    await vi.waitFor(() => { expect(sleeps).toEqual([110]) })
    const newer = JSON.stringify({ version: GUI_VIEW_VERSION, generatedAt: 5_100 })
    await writeFile(path, newer)
    await utimes(path, 5.1, 5.1)
    t = 5_150
    wake()
    await done
    expect(sleeps).toEqual([110])
    expect(await readFile(path, 'utf8')).toBe(newer)
  })

  it('全量重写写出四个全局视图，内容合契约', async () => {
    const h = harness()
    await h.store.create(g({ id: 'mem_g', name: 'G' }))
    const writer = new ViewWriter({ memoryRoot: root, collect: () => collectGlobalViews(h.sourceDeps), ...noWait })
    await writer.rewriteAll()
    expect(pendingViewSchema.safeParse(await readView('pending')).success).toBe(true)
    expect(healthViewSchema.safeParse(await readView('health')).success).toBe(true)
    expect(libraryViewSchema.safeParse(await readView('library')).success).toBe(true)
    expect(deletedViewSchema.safeParse(await readView('deleted')).success).toBe(true)
  })

  it('会话归属对照：同一 tick 的多笔合成一次写；新写入器接着磁盘上已有的对照往里添，同一 cwd 以最新为准', async () => {
    const mapPath = join(root, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    const readMap = async () => workspaceMapViewSchema.parse(JSON.parse(await readFile(mapPath, 'utf8')))
    const first = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait })
    await Promise.all([first.requestWorkspace('/link/app', '/w/app'), first.requestWorkspace('/w/app/sub', '/w/app')])
    expect(await readMap()).toEqual({ version: GUI_VIEW_VERSION, cwds: { '/link/app': '/w/app', '/w/app/sub': '/w/app' } })

    // 插件重载：新写入器先读回旧对照再合并，不把之前见过的会话丢掉
    const second = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait })
    await second.requestWorkspace('/w/app/pkg', '/w/app/pkg')
    await second.requestWorkspace('/w/app/sub', '/w/app/sub')
    expect((await readMap()).cwds).toEqual({ '/link/app': '/w/app', '/w/app/sub': '/w/app/sub', '/w/app/pkg': '/w/app/pkg' })
  })

  it('会话归属对照：视图版本升级后，旧版本号的对照照样读回，写新条目时旧条目还在、按当前版本写出', async () => {
    const mapPath = join(root, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    await mkdir(join(root, GUI_VIEW_DIR), { recursive: true })
    await writeFile(mapPath, JSON.stringify({ version: GUI_VIEW_VERSION - 1, cwds: { '/w/app/sub': '/w/app' } }), 'utf8')
    const writer = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait })
    await writer.requestWorkspace('/w/blog', '/w/blog')
    expect(workspaceMapViewSchema.parse(JSON.parse(await readFile(mapPath, 'utf8')))).toEqual({
      version: GUI_VIEW_VERSION, cwds: { '/w/app/sub': '/w/app', '/w/blog': '/w/blog' },
    })
  })

  it('会话归属对照：旧版本号的对照里已有同样的条目，也按当前版本重写一次（客户端按版本认，不重写就一直退回原始 cwd）', async () => {
    const mapPath = join(root, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    await mkdir(join(root, GUI_VIEW_DIR), { recursive: true })
    await writeFile(mapPath, JSON.stringify({ version: GUI_VIEW_VERSION - 1, cwds: { '/w/app/sub': '/w/app' } }), 'utf8')
    const writer = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait })
    await writer.requestWorkspace('/w/app/sub', '/w/app')
    expect(workspaceMapViewSchema.parse(JSON.parse(await readFile(mapPath, 'utf8')))).toEqual({ version: GUI_VIEW_VERSION, cwds: { '/w/app/sub': '/w/app' } })
  })

  it('会话归属对照：磁盘上的旧文件读不懂（坏 JSON、形状不对）就从空表重来', async () => {
    const mapPath = join(root, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    await mkdir(join(root, GUI_VIEW_DIR), { recursive: true })
    await writeFile(mapPath, '{not json', 'utf8')
    const writer = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait })
    await writer.requestWorkspace('/w/app', '/w/app')
    expect(workspaceMapViewSchema.parse(JSON.parse(await readFile(mapPath, 'utf8'))).cwds).toEqual({ '/w/app': '/w/app' })
  })

  it('会话视图：同一 tick 内同一会话多次写入合并为最后一份', async () => {
    const writer = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait })
    const base = {
      sessionId: 's/1', frozenAt: T0, origin: 'start' as const, budget: 4000, overflowMode: 'relax' as const,
      tokens: { workspace: 1, global: 2, fixed: 3 }, usedTokens: 3, injectedIds: ['mem_a'], coreIds: [], titleOnlyIds: [], omittedCount: 0,
    }
    await Promise.all([
      writer.requestSession(buildSessionView({ ...base, savedIds: [] })),
      writer.requestSession(buildSessionView({ ...base, savedIds: ['mem_n'] })),
    ])
    const view = sessionViewSchema.parse(JSON.parse(await readFile(join(root, GUI_VIEW_DIR, sessionViewFile('s/1')), 'utf8')))
    expect(view.savedIds).toEqual(['mem_n'])
  })

  const sessionBase = {
    sessionId: 's/1', frozenAt: T0, origin: 'start' as const, budget: 4000, overflowMode: 'relax' as const,
    tokens: { workspace: 1, global: 2, fixed: 3 }, usedTokens: 3, injectedIds: [], coreIds: [], titleOnlyIds: [], omittedCount: 0, savedIds: [],
  }
  const listViews = () => readdir(join(root, GUI_VIEW_DIR)).catch(() => [] as string[])
  const nextTicks = async () => { for (let i = 0; i < 3; i++) await new Promise<void>(resolve => setImmediate(resolve)) }

  it('卸载：等进行中的写入落完才返回；排队未开始的丢弃，之后的请求不再写', async () => {
    const h = harness()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let collects = 0
    const writer = new ViewWriter({ memoryRoot: root, collect: async () => { collects++; await gate; return collectGlobalViews(h.sourceDeps) }, ...noWait })
    const inFlight = writer.rewriteAll()
    // 排在进行中那次之后：一次节流写、一次全量重写
    void writer.request(['pending'])
    void writer.rewriteAll()
    await nextTicks()
    expect(collects).toBe(1)

    let disposed = false
    const disposing = writer.dispose().then(() => { disposed = true })
    await nextTicks()
    expect(disposed).toBe(false)
    release()
    await disposing
    await inFlight
    expect((await listViews()).sort()).toEqual([...Object.values(GUI_VIEW_FILES), GUI_PROJECTS_VIEW_FILE].sort())

    await expect(writer.requestSession(buildSessionView(sessionBase))).resolves.toBeUndefined()
    await expect(writer.requestWorkspace('/w/app', '/w/app')).resolves.toBeUndefined()
    await expect(writer.request()).resolves.toBeUndefined()
    await expect(writer.rewriteAll()).resolves.toBeUndefined()
    await nextTicks()
    expect(collects).toBe(1)
    expect((await listViews()).sort()).toEqual([...Object.values(GUI_VIEW_FILES), GUI_PROJECTS_VIEW_FILE].sort())
  })

  /** 一个只写体检视图的写入器：收集交给调用方（先采集好的视图），时钟与间隔等待可注入。 */
  const checkupOnly = (view: () => CheckupView, opts: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) =>
    new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, collectCheckups: async () => view(), ...noWait, ...opts })
  const checkupAt = (now: number, governanceEnabled = true): CheckupView => buildCheckupView({
    now, governanceEnabled, settings: new Map(), scopes: [{ kind: 'global' }], isCheckable: () => true,
    lastCheckupAt: () => null, claim: () => undefined, record: () => undefined, allRecord: undefined, selections: { checkup: null, expansion: null },
  })
  const readCheckup = async () => checkupViewSchema.parse(JSON.parse(await readFile(join(root, GUI_VIEW_DIR, GUI_CHECKUP_VIEW_FILE), 'utf8')))
  const tmpLeft = async () => (await listViews()).filter(n => n.includes('.tmp-'))
  /** 写入器的时钟晚于两次采集（盘上的 generatedAt 不算「晚于当前时刻」）。 */
  const afterBoth = { now: () => T0 + 1000, sleep: async () => {}, get lock() { return viewLock() } }

  it('两个写入器：早采集的晚写时不覆盖晚采集的，四个全局视图都留晚的那份，不留临时文件', async () => {
    const h = harness()
    const early = await h.views()
    h.setClock(T0 + 10)
    await h.store.create(w({ id: 'mem_late', name: '晚来的' }))
    const late = await h.views()
    expect([early.library.generatedAt, late.library.generatedAt]).toEqual([T0, T0 + 10])

    await new ViewWriter({ memoryRoot: root, collect: async () => late, ...afterBoth }).rewriteAll()
    await new ViewWriter({ memoryRoot: root, collect: async () => early, ...afterBoth }).rewriteAll()
    for (const name of GLOBAL_VIEW_NAMES) expect((await readView(name)).generatedAt, name).toBe(T0 + 10)
    expect((await readView('library')).layers[1].items.map((i: { id: string }) => i.id)).toEqual(['mem_late'])
    expect(await tmpLeft()).toEqual([])
  })

  it('体检视图同样不回退：早采集的晚写时不覆盖', async () => {
    await checkupOnly(() => checkupAt(T0 + 10, false), afterBoth).requestCheckups()
    await checkupOnly(() => checkupAt(T0, true), afterBoth).requestCheckups()
    expect(await readCheckup()).toMatchObject({ generatedAt: T0 + 10, governanceEnabled: false })
    expect(await tmpLeft()).toEqual([])
  })

  it('盘上的旧文件缺 generatedAt：照常被覆盖', async () => {
    const h = harness()
    const views = await h.views()
    await mkdir(join(root, GUI_VIEW_DIR), { recursive: true })
    const { generatedAt: _, ...old } = views.library
    await writeFile(join(root, GUI_VIEW_DIR, GUI_VIEW_FILES.library), JSON.stringify(old), 'utf8')
    await writeFile(join(root, GUI_VIEW_DIR, GUI_CHECKUP_VIEW_FILE), JSON.stringify({ ...checkupAt(T0, false), generatedAt: undefined }), 'utf8')
    await new ViewWriter({ memoryRoot: root, collect: async () => views, ...noWait }).request(['library'])
    await checkupOnly(() => checkupAt(T0, true)).requestCheckups()
    expect((await readView('library')).generatedAt).toBe(T0)
    expect(await readCheckup()).toMatchObject({ generatedAt: T0, governanceEnabled: true })
  })

  it('等待替换间隔期间另一个写入器写入更晚的视图：本次等完不覆盖', async () => {
    let t = T0
    let wake!: () => void
    const sleeps: number[] = []
    const sleep = (ms: number) => { sleeps.push(ms); return new Promise<void>(resolve => { wake = resolve }) }
    let next = checkupAt(T0, true)
    const a = checkupOnly(() => next, { now: () => t, sleep })
    await a.requestCheckups()
    t += 40
    next = checkupAt(t, false)
    const waiting = a.requestCheckups()
    await vi.waitFor(() => { expect(sleeps).toEqual([110]) })
    await checkupOnly(() => checkupAt(t + 5, false)).requestCheckups()   // 另一个进程采集得更晚、先写完
    t += 110
    wake()
    await waiting
    expect((await readCheckup()).generatedAt).toBe(T0 + 45)
    expect(await tmpLeft()).toEqual([])
  })

  it('盘上视图的 generatedAt 晚于当前时刻（时钟往回调过）：新采集的照常写入', async () => {
    const h = harness()
    h.setClock(T0 + 60_000)
    const future = await h.views()
    await new ViewWriter({ memoryRoot: root, collect: async () => future, ...noWait }).request(['library'])
    await checkupOnly(() => checkupAt(T0 + 60_000, false)).requestCheckups()
    h.setClock(T0)
    await h.store.create(w({ id: 'mem_after', name: '回调之后' }))
    const now = await h.views()
    await new ViewWriter({ memoryRoot: root, collect: async () => now, ...noWait }).request(['library'])
    await checkupOnly(() => checkupAt(T0, true)).requestCheckups()
    expect((await readView('library')).generatedAt).toBe(T0)
    expect((await readView('library')).layers[1].items.map((i: { id: string }) => i.id)).toEqual(['mem_after'])
    expect(await readCheckup()).toMatchObject({ generatedAt: T0, governanceEnabled: true })
  })

  it('时钟往回调过：下一次替换的等待不超过替换间隔', async () => {
    let t = T0
    const sleeps: number[] = []
    let next = checkupAt(T0, true)
    const writer = checkupOnly(() => next, { now: () => t, sleep: async ms => { sleeps.push(ms) } })
    await writer.requestCheckups()
    t = T0 - 60_000
    next = checkupAt(t, false)
    await writer.requestCheckups()
    expect(sleeps.length).toBe(1)
    expect(sleeps[0]).toBeLessThanOrEqual(VIEW_REPLACE_GAP_MS)
    expect(await readCheckup()).toMatchObject({ governanceEnabled: false })
  })

  it('全局视图等待替换间隔期间另一个写入器写入更晚的视图：本次等完不覆盖', async () => {
    const h = harness()
    let t = T0
    let wake!: () => void
    const sleeps: number[] = []
    const sleep = (ms: number) => { sleeps.push(ms); return new Promise<void>(resolve => { wake = resolve }) }
    let next = await h.views()
    const a = new ViewWriter({ memoryRoot: root, collect: async () => next, now: () => t, sleep, lock: viewLock() })
    await a.request(['library'])
    t += 40
    h.setClock(t)
    next = await h.views()
    const waiting = a.request(['library'])
    await vi.waitFor(() => { expect(sleeps).toEqual([110]) })
    h.setClock(t + 5)
    await h.store.create(w({ id: 'mem_other', name: '另一个进程写的' }))
    const other = await h.views()
    await new ViewWriter({ memoryRoot: root, collect: async () => other, ...afterBoth }).request(['library'])
    t += 110
    wake()
    await waiting
    expect((await readView('library')).generatedAt).toBe(T0 + 45)
    expect((await readView('library')).layers[1].items.map((i: { id: string }) => i.id)).toEqual(['mem_other'])
    expect(await tmpLeft()).toEqual([])
  })

  it('盘上是旧版本号的视图：生成时刻再晚也照常被新版本覆盖', async () => {
    const h = harness()
    const views = await h.views()
    await mkdir(join(root, GUI_VIEW_DIR), { recursive: true })
    await writeFile(join(root, GUI_VIEW_DIR, GUI_VIEW_FILES.library), JSON.stringify({ ...views.library, version: GUI_VIEW_VERSION - 1, generatedAt: T0 + 500 }), 'utf8')
    await new ViewWriter({ memoryRoot: root, collect: async () => views, ...afterBoth }).request(['library'])
    expect(await readView('library')).toMatchObject({ version: GUI_VIEW_VERSION, generatedAt: T0 })
  })

  it('体检视图内容只差 generatedAt：不重写', async () => {
    const path = join(root, GUI_VIEW_DIR, GUI_CHECKUP_VIEW_FILE)
    await checkupOnly(() => checkupAt(T0)).requestCheckups()
    renames.length = 0
    await checkupOnly(() => checkupAt(T0 + 1000)).requestCheckups()
    expect(renames.filter(p => p === path)).toEqual([])
    expect((await readCheckup()).generatedAt).toBe(T0)
  })

  it('两个写入器各自记会话归属：A 写过一条之后 B 再写自己的一条，盘上两条都在', async () => {
    const mapPath = join(root, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    const readMap = async () => workspaceMapViewSchema.parse(JSON.parse(await readFile(mapPath, 'utf8'))).cwds
    const a = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait })
    const b = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait })
    await b.requestWorkspace('/w/b1', '/w/b1')   // B 先写过一次，手里有一份旧对照
    await a.requestWorkspace('/w/a', '/w/a')
    await b.requestWorkspace('/w/b2', '/w/b2')
    expect(await readMap()).toEqual({ '/w/b1': '/w/b1', '/w/a': '/w/a', '/w/b2': '/w/b2' })
  })

  it('等待替换间隔期间另一个写入器记下一条会话归属：本次等完再读盘合并，两条都在', async () => {
    const mapPath = join(root, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    const readMap = async () => workspaceMapViewSchema.parse(JSON.parse(await readFile(mapPath, 'utf8'))).cwds
    let t = T0
    let wake!: () => void
    const sleeps: number[] = []
    const sleep = (ms: number) => { sleeps.push(ms); return new Promise<void>(resolve => { wake = resolve }) }
    const a = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, now: () => t, sleep, lock: viewLock() })
    await a.requestWorkspace('/w/a1', '/w/a1')
    t += 40
    const waiting = a.requestWorkspace('/w/a2', '/w/a2')
    await vi.waitFor(() => { expect(sleeps).toEqual([110]) })
    await new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait }).requestWorkspace('/w/b', '/w/b')
    t += 110
    wake()
    await waiting
    expect(await readMap()).toEqual({ '/w/a1': '/w/a1', '/w/b': '/w/b', '/w/a2': '/w/a2' })
    expect(await tmpLeft()).toEqual([])
  })

  it('会话归属对照读盘遇到权限或 I/O 错误：本次不写、不清空盘上的对照，读得到之后照常合并', async () => {
    const mapPath = join(root, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    const readMap = async () => workspaceMapViewSchema.parse(JSON.parse(await readFile(mapPath, 'utf8'))).cwds
    const warn = vi.fn()
    const writer = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, log: { ...console, warn }, ...noWait })
    await new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait }).requestWorkspace('/w/old', '/w/old')
    readFailures.set(mapPath, 'EACCES')
    await writer.requestWorkspace('/w/new', '/w/new')
    expect(warn).toHaveBeenCalledTimes(1)
    readFailures.clear()
    expect(await readMap()).toEqual({ '/w/old': '/w/old' })
    await writer.requestWorkspace('/w/new', '/w/new')
    expect(await readMap()).toEqual({ '/w/old': '/w/old', '/w/new': '/w/new' })
  })

  describe('按对话 id 的归属对照', () => {
    const mapPath = () => join(root, GUI_VIEW_DIR, GUI_SESSION_WORKSPACE_MAP_FILE)
    const readMap = async () => sessionWorkspaceMapViewSchema.parse(JSON.parse(await readFile(mapPath(), 'utf8')))
    const mapWriter = (opts: Partial<ConstructorParameters<typeof ViewWriter>[0]> = {}) =>
      new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait, ...opts })

    it('同一个目录的两场对话各记各的项目；目录对照的格式不变、不带对话 id', async () => {
      const writer = mapWriter()
      await Promise.all([
        writer.requestSessionWorkspace('s1', '/w/app'), writer.requestWorkspace('/w/app', '/w/app'),
        writer.requestSessionWorkspace('s2', '/w/app#0a1b2c3d'), writer.requestWorkspace('/w/app', '/w/app#0a1b2c3d'),
      ])
      expect(await readMap()).toEqual({ version: GUI_VIEW_VERSION, sessions: { s1: '/w/app', s2: '/w/app#0a1b2c3d' } })
      expect(JSON.parse(await readFile(join(root, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE), 'utf8'))).toEqual({ version: GUI_VIEW_VERSION, cwds: { '/w/app': '/w/app#0a1b2c3d' } })
    })

    it('一场对话换了项目：改写它那一条，别的对话不动；和盘上一样的不重写', async () => {
      const writer = mapWriter()
      await writer.requestSessionWorkspace('s1', '/w/app')
      await writer.requestSessionWorkspace('s2', '/w/app')
      await writer.requestSessionWorkspace('s1', '/w/app#0a1b2c3d')
      expect((await readMap()).sessions).toEqual({ s1: '/w/app#0a1b2c3d', s2: '/w/app' })
      renames.length = 0
      await writer.requestSessionWorkspace('s1', '/w/app#0a1b2c3d')
      await mapWriter().requestSessionWorkspace('s2', '/w/app')
      expect(renames).toEqual([])
    })

    it('几个写入器交替写：写前重读磁盘再合并，各自记下的都在', async () => {
      const [a, b] = [mapWriter(), mapWriter()]
      await b.requestSessionWorkspace('b1', '/w/b')
      await a.requestSessionWorkspace('a1', '/w/a')
      await b.requestSessionWorkspace('b2', '/w/b')
      expect((await readMap()).sessions).toEqual({ b1: '/w/b', a1: '/w/a', b2: '/w/b' })
    })

    it('读盘出错时这次不写、留日志，盘上的不清空；读得到之后照常合并', async () => {
      await mapWriter().requestSessionWorkspace('old', '/w/old')
      const warn = vi.fn()
      const writer = mapWriter({ log: { ...console, warn } })
      readFailures.set(mapPath(), 'EACCES')
      await writer.requestSessionWorkspace('new', '/w/new')
      expect(warn).toHaveBeenCalledTimes(1)
      readFailures.clear()
      expect((await readMap()).sessions).toEqual({ old: '/w/old' })
      await writer.requestSessionWorkspace('new', '/w/new')
      expect((await readMap()).sessions).toEqual({ old: '/w/old', new: '/w/new' })
    })
  })

  describe('一个工作区换了项目：两份对照里认旧项目的改认新的', () => {
    const paths = { sessions: () => join(root, GUI_VIEW_DIR, GUI_SESSION_WORKSPACE_MAP_FILE), cwds: () => join(root, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE) }
    const onDisk = async () => ({
      sessions: sessionWorkspaceMapViewSchema.parse(JSON.parse(await readFile(paths.sessions(), 'utf8'))).sessions,
      cwds: workspaceMapViewSchema.parse(JSON.parse(await readFile(paths.cwds(), 'utf8'))).cwds,
    })
    const mapWriter = (opts: Partial<ConstructorParameters<typeof ViewWriter>[0]> = {}) =>
      new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait, ...opts })
    const [OLD, NEW] = ['/w/app#0a1b2c3d', '/w/app']
    const seeded = async () => {
      const other = mapWriter()
      await Promise.all([other.requestSessionWorkspace('s1', OLD), other.requestSessionWorkspace('s-other', '/w/b'), other.requestWorkspace(NEW, OLD), other.requestWorkspace('/w/b', '/w/b')])
    }

    it('别的进程记下的也改；认别的项目的不动', async () => {
      await seeded()
      await mapWriter().replaceProject(OLD, NEW, ['s1'])
      expect(await onDisk()).toEqual({ sessions: { s1: NEW, 's-other': '/w/b' }, cwds: { [NEW]: NEW, '/w/b': '/w/b' } })
    })

    it('不在这个工作区账上的对话也认着旧项目：按对话 id 的那份不改它，排着没写的也不改', async () => {
      await seeded()
      const writer = mapWriter()
      await writer.requestSessionWorkspace('gone-on-disk', OLD)
      void writer.requestSessionWorkspace('gone-queued', OLD)
      await writer.replaceProject(OLD, NEW, ['s1'])
      expect((await onDisk()).sessions).toEqual({ s1: NEW, 's-other': '/w/b', 'gone-on-disk': OLD, 'gone-queued': OLD })
    })

    it('换之前排着还没写的一起改，换之后才记的照记；连换两次按先后算', async () => {
      const writer = mapWriter()
      void writer.requestSessionWorkspace('before', OLD)
      void writer.replaceProject(OLD, NEW, ['before'])
      void writer.requestSessionWorkspace('after', OLD)
      await writer.requestWorkspace(NEW, NEW)
      expect((await onDisk()).sessions).toEqual({ before: NEW, after: OLD })
      void writer.replaceProject(OLD, NEW, ['before', 'after'])
      await writer.replaceProject(NEW, OLD, ['before', 'after'])
      expect(await onDisk()).toEqual({ sessions: { before: OLD, after: OLD }, cwds: { [NEW]: OLD } })
    })

    it('还没写盘就又记回旧项目：不当成和盘上一样而漏记', async () => {
      const writer = mapWriter()
      await writer.requestSessionWorkspace('s1', OLD)
      void writer.replaceProject(OLD, NEW, ['s1'])
      await writer.requestSessionWorkspace('s1', OLD)
      expect(sessionWorkspaceMapViewSchema.parse(JSON.parse(await readFile(paths.sessions(), 'utf8'))).sessions).toEqual({ s1: OLD })
    })

    it('正在写盘时又记回旧项目：排到下一次写，不漏记', async () => {
      let gate: Promise<void> | undefined
      let reached!: () => void
      const writer = mapWriter({ lock: { run: async fn => { if (gate !== undefined) { reached(); await gate } return fn() } } })
      await writer.requestSessionWorkspace('s1', OLD)
      let open!: () => void
      gate = new Promise(resolve => { open = resolve })
      const writing = new Promise<void>(resolve => { reached = resolve })
      const replaced = writer.replaceProject(OLD, NEW, ['s1'])
      await writing
      const back = writer.requestSessionWorkspace('s1', OLD)
      open()
      await Promise.all([replaced, back])
      expect(sessionWorkspaceMapViewSchema.parse(JSON.parse(await readFile(paths.sessions(), 'utf8'))).sessions).toEqual({ s1: OLD })
    })

    it('没有认旧项目的、还没有对照文件：不写', async () => {
      const writer = mapWriter()
      await writer.replaceProject(OLD, NEW, ['s1'])
      expect(await listViews()).toEqual([])
      await seeded()
      renames.length = 0
      await writer.replaceProject('/w/none', NEW, ['s1'])
      expect(renames).toEqual([])
    })

    it.each(['sessions', 'cwds'] as const)('%s 那份读盘出错：它这次不写、留日志，盘上的不清空，另一份照改', async broken => {
      await seeded()
      const before = await onDisk()
      const warn = vi.fn()
      readFailures.set(paths[broken](), 'EACCES')
      await mapWriter({ log: { ...console, warn } }).replaceProject(OLD, NEW, ['s1'])
      readFailures.clear()
      expect(warn).toHaveBeenCalledTimes(1)
      const replaced = { sessions: { s1: NEW, 's-other': '/w/b' }, cwds: { [NEW]: NEW, '/w/b': '/w/b' } }
      expect(await onDisk()).toEqual({ ...replaced, [broken]: before[broken] })
    })
  })

  it('视图版本为 27，健康视图不含健康页拆掉后的残留字段', async () => {
    expect(GUI_VIEW_VERSION).toBe(27)
    const h = harness()
    await h.store.create(w({ id: 'mem_old', name: '过期', validTo: EXPIRED_AT }))
    await h.decisions.syncOverflow(WS, { mode: 'relax', tier: 1 }, T0, '超限')
    await new ViewWriter({ memoryRoot: root, collect: () => collectGlobalViews(h.sourceDeps), ...noWait }).rewriteAll()
    const health = await readView('health')
    expect(health).not.toHaveProperty('overflowOnlyLayers')
    for (const layer of health.layers) {
      expect(Object.keys(layer).sort()).toEqual(['checkupDuty', 'deductions', 'gate', 'ignored', 'issues', 'lastCheckupAt', 'layer', 'score', 'tier', 'totalMemories'])
      for (const issue of layer.issues) expect(Object.keys(issue).sort()).toEqual(['count', 'type'])
    }
  })

  it('卸载：同一 tick 内刚请求、还没开始的写入整批丢弃', async () => {
    const writer = new ViewWriter({ memoryRoot: root, collect: () => { throw new Error('不该收集全局视图') }, ...noWait })
    void writer.request(['library'])
    void writer.requestSession(buildSessionView(sessionBase))
    void writer.requestWorkspace('/w/app', '/w/app')
    void writer.requestSessionWorkspace('s1', '/w/app')
    await writer.dispose()
    await nextTicks()
    expect(await listViews()).toEqual([])
  })
})

describe('待处理视图：冲突的处理建议', () => {
  async function seeded(h: ReturnType<typeof harness>, contentA = '用 pnpm') {
    await h.store.create(w({ id: 'mem_a', name: 'A', content: contentA }))
    await h.store.create(w({ id: 'mem_b', name: 'B', content: '用 npm' }))
    const { entry } = await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, 4)
    const records = async () => Promise.all(['mem_a', 'mem_b'].map(id => h.store.get(id, { workspacePath: WS })))
    const read = (id: string) => h.store.get(id, { workspacePath: WS })
    return { entry, records, read }
  }
  const horizontal = async (h: ReturnType<typeof harness>) => {
    const item = (await h.views()).pending.items.find(i => i.kind === 'conflict-horizontal')
    if (item?.kind !== 'conflict-horizontal') throw new Error('没有横向冲突项')
    return item
  }
  const suggestionOf = (basis: ReturnType<typeof suggestionBasis>) => ({
    id: 'sg_1', action: 'merge' as const, reason: '各有场景',
    ops: [{ kind: 'edit' as const, memoryId: 'mem_a', content: '前端 pnpm，脚本 npm', name: 'A', summary: '按仓库选', tags: [] }, { kind: 'forget' as const, memoryId: 'mem_b' }],
    basis, isSourced: false, generatedAt: T0,
  })

  it('还没生成：原因码 not-generated', async () => {
    const h = harness()
    await seeded(h)
    expect(await horizontal(h)).toMatchObject({ noSuggestion: { code: 'not-generated' } })
    expect((await horizontal(h)).suggestion).toBeUndefined()
  })

  it('三条都成立才进视图：条目未决、冲突指纹一致、每条记忆的完整内容指纹一致', async () => {
    const h = harness()
    const { entry, records, read } = await seeded(h)
    const [a, b] = await records()
    expect(await h.decisions.writeSuggestion(entry.id, { suggestion: suggestionOf(suggestionBasis(entry, [a!, b!])) }, read, storeEvidence(h.store))).toBe('written')
    const item = await horizontal(h)
    expect(item.suggestion).toEqual({
      id: 'sg_1', action: 'merge', reason: '各有场景', isSourced: false,
      ops: [{ kind: 'edit', memoryId: 'mem_a', content: '前端 pnpm，脚本 npm', name: 'A', summary: '按仓库选', tags: [] }, { kind: 'forget', memoryId: 'mem_b' }],
    })
    expect(item.noSuggestion).toBeUndefined()
    expect(pendingViewSchema.parse((await h.views()).pending).items).toHaveLength(1)

    // 冲突指纹变了（同一对再报、内容变了）：建议不算数
    await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h2' }, 5)
    expect(await horizontal(h)).toMatchObject({ noSuggestion: { code: 'not-generated' } })
    await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, 6)
    expect((await horizontal(h)).suggestion?.id).toBe('sg_1')

    // 任一条只改了标签：完整内容指纹变了，建议不算数
    await h.store.update({ id: 'mem_b', workspacePath: WS }, r => ({ ...r, tags: ['新标签'] }))
    expect((await horizontal(h)).suggestion).toBeUndefined()
    expect((await horizontal(h)).noSuggestion).toEqual({ code: 'not-generated' })

    // 条目结清了：不在待处理里
    await h.resolve(entry.id, 'keep-both')
    expect((await h.views()).pending.items.filter(i => i.kind === 'conflict-horizontal')).toEqual([])
  })

  it('生成后一条被提升为全局（内容没变）：建议不再进视图；卡上那一方不拿全局那份顶替，标出要重新体检', async () => {
    const h = harness()
    const { entry, records, read } = await seeded(h)
    const [a, b] = await records()
    expect(await h.decisions.writeSuggestion(entry.id, { suggestion: suggestionOf(suggestionBasis(entry, [a!, b!])) }, read, storeEvidence(h.store))).toBe('written')
    expect((await horizontal(h)).suggestion?.id).toBe('sg_1')
    await h.store.put({ ...b!, scope: 'global', workspacePath: undefined }, { workspacePath: WS })
    const item = await horizontal(h)
    expect(item.right).toBeNull()
    expect(item.isMemberUnlocated).toBe(true)
    expect(item.suggestion).toBeUndefined()
    expect(item.noSuggestion).toBeUndefined()
  })

  it('有范围开着梦境时按账本成员认副本：一条被提升为全局后那一方认不出，标出要重新体检，摘要不变', async () => {
    const h = harness()
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
    const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
    await dreams.setEnabled({ kind: 'global' }, true)
    const views = () => collectGlobalViews({ ...h.sourceDeps, dreams })
    await h.store.create(w({ id: 'mem_a', name: 'A', content: '用 pnpm' }))
    await h.store.create(w({ id: 'mem_b', name: 'B', content: '用 npm' }))
    const { entry } = await h.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, 4)
    const [a, b] = await Promise.all(['mem_a', 'mem_b'].map(id => h.store.get(id, { workspacePath: WS })))
    expect(await h.decisions.writeSuggestion(entry.id, { suggestion: suggestionOf(suggestionBasis(entry, [a!, b!])) }, id => h.store.get(id, { workspacePath: WS }), storeEvidence(h.store))).toBe('written')
    const before = (await views()).pending.items.find(i => i.kind === 'conflict-horizontal')
    expect(before).toMatchObject({ summary: '矛盾', suggestion: { id: 'sg_1' } })
    expect(before).not.toHaveProperty('isMemberUnlocated')
    await h.store.put({ ...b!, scope: 'global', workspacePath: undefined }, { workspacePath: WS })
    const item = (await views()).pending.items.find(i => i.kind === 'conflict-horizontal')
    expect(pendingViewSchema.parse((await views()).pending).items).toContainEqual(item)
    expect(item).toMatchObject({ summary: '矛盾', right: null, isMemberUnlocated: true })
    expect(item).not.toHaveProperty('suggestion')
    expect(item).not.toHaveProperty('noSuggestion')
  })

  it('模型判断不了哪条对：原因码 undecided 带理由，不算生成失败', async () => {
    const h = harness()
    const { entry, records, read } = await seeded(h)
    const [a, b] = await records()
    const cause = { kind: 'undecided' as const, reason: '两条都没写适用场景，需要你确认这个项目用哪个' }
    await h.decisions.writeSuggestion(entry.id, { failure: { basis: suggestionBasis(entry, [a!, b!]), cause, at: T0 } }, read, storeEvidence(h.store))
    const item = await horizontal(h)
    expect(item.noSuggestion).toEqual({ code: 'undecided', reason: cause.reason })
    expect(pendingViewSchema.parse((await h.views()).pending).items).toHaveLength(1)
  })

  it('自动体检的建议名额用完、没轮到：原因码 quota-exhausted，不算生成失败；两条被改过后回到 not-generated', async () => {
    const h = harness()
    const { entry, records, read } = await seeded(h)
    const [a, b] = await records()
    await h.decisions.writeSuggestion(entry.id, { failure: { basis: suggestionBasis(entry, [a!, b!]), cause: { kind: 'quota-exhausted' }, at: T0 } }, read, storeEvidence(h.store))
    expect((await horizontal(h)).noSuggestion).toEqual({ code: 'quota-exhausted' })
    expect(pendingViewSchema.parse((await h.views()).pending).items).toHaveLength(1)
    await h.store.update({ id: 'mem_a', workspacePath: WS }, r => ({ ...r, content: '用 pnpm 9' }))
    expect((await horizontal(h)).noSuggestion).toEqual({ code: 'not-generated' })
  })

  it('「正在生成」标记：本进程正在给它生成建议时带上（进程内状态，由收集视图时给出），和没有建议的原因并存', async () => {
    const h = harness()
    const { entry } = await seeded(h)
    expect(await horizontal(h)).not.toHaveProperty('isGeneratingSuggestion')
    const generating = new Set([entry.id])
    const views = await collectGlobalViews({ ...h.sourceDeps, generatingSuggestions: () => generating })
    const item = pendingViewSchema.parse(views.pending).items.find(i => i.kind === 'conflict-horizontal')
    expect(item).toMatchObject({ isGeneratingSuggestion: true, noSuggestion: { code: 'not-generated' } })
    generating.clear()
    const cleared = (await collectGlobalViews({ ...h.sourceDeps, generatingSuggestions: () => generating })).pending.items.find(i => i.kind === 'conflict-horizontal')
    expect(cleared).not.toHaveProperty('isGeneratingSuggestion')
  })

  it('任一条含高危密钥：原因码 has-secret', async () => {
    const h = harness()
    await seeded(h, `用 pnpm，token ${FAKE_SECRET.github}`)
    expect((await horizontal(h)).noSuggestion).toEqual({ code: 'has-secret' })
  })

  it('最近一次生成失败：原因码 failed 带原因；两条被改过后失败不算数，回到 not-generated', async () => {
    const h = harness()
    const { entry, records, read } = await seeded(h)
    const [a, b] = await records()
    const cause = { kind: 'model-error' as const, hostCode: 'RATE_LIMIT', message: '太快了' }
    await h.decisions.writeSuggestion(entry.id, { failure: { basis: suggestionBasis(entry, [a!, b!]), cause, at: T0 } }, read, storeEvidence(h.store))
    expect((await horizontal(h)).noSuggestion).toEqual({ code: 'failed', cause })
    await h.store.update({ id: 'mem_a', workspacePath: WS }, r => ({ ...r, content: '用 pnpm 9' }))
    expect((await horizontal(h)).noSuggestion).toEqual({ code: 'not-generated' })
  })

  it('给界面的内容过长上限和规则检查用的是同一个数', () => {
    expect(BLOAT_LIMIT_CHARS).toBe(BLOAT_THRESHOLD)
  })

  describe('指令文件那一句：出处串拆成文件和原文', () => {
    const target = { layer: WS, file: 'AGENTS.md', ruleId: 'r1' }
    it('有规则目标、出处以「文件：」开头：前面是文件，后面是原文（原文里的冒号不再拆）', () => {
      expect(splitBaselineRef('AGENTS.md：包管理：用 pnpm', target)).toEqual({ file: 'AGENTS.md', text: '包管理：用 pnpm' })
    })
    it('规则目标带着文件的绝对路径：一并给出，界面按它打开文件', () => {
      expect(splitBaselineRef('AGENTS.md：用 pnpm', { ...target, path: '/w/app/AGENTS.md' })).toEqual({ file: 'AGENTS.md', text: '用 pnpm', path: '/w/app/AGENTS.md' })
      expect(splitBaselineRef('CLAUDE.md：用 pnpm', { ...target, path: '/w/app/AGENTS.md' })).toEqual({ file: '', text: 'CLAUDE.md：用 pnpm' })
    })
    it('没有规则目标（旧条目）、或开头对不上文件：整串当原文，文件为空', () => {
      expect(splitBaselineRef('AGENTS.md：包管理', undefined)).toEqual({ file: '', text: 'AGENTS.md：包管理' })
      expect(splitBaselineRef('CLAUDE.md：包管理', target)).toEqual({ file: '', text: 'CLAUDE.md：包管理' })
    })
    it('垂直冲突项带上拆好的那一句；旧条目整串当原文', async () => {
      const h = harness()
      await h.store.create(w({ id: 'mem_v', name: 'V', content: '用 npm' }))
      await h.store.create(w({ id: 'mem_old', name: 'O', content: '用 yarn' }))
      await h.decisions.upsert({ kind: 'rule-conflict', memoryIds: ['mem_v'], workspaces: [WS], baselineRef: 'AGENTS.md：包管理用 pnpm', baselineTarget: target, summary: '矛盾', fingerprint: 'v' }, 3)
      await h.decisions.upsert({ memoryIds: ['mem_old'], workspaces: [WS], baselineRef: 'AGENTS.md：包管理', summary: '旧的', fingerprint: 'o' }, 4)
      const { pending } = await h.views()
      expect(pendingViewSchema.parse(pending)).toEqual(pending)
      const lines = pending.items.flatMap(i => (i.kind === 'conflict-vertical' ? [[i.memory?.id, i.baseline]] : []))
      expect(lines).toEqual([['mem_v', { file: 'AGENTS.md', text: '包管理用 pnpm' }], ['mem_old', { file: '', text: 'AGENTS.md：包管理' }]])
    })
  })

  describe('垂直冲突', () => {
    async function seededVertical(h: ReturnType<typeof harness>, content = '用 npm') {
      await h.store.create(w({ id: 'mem_v', name: 'V', content }))
      const { entry } = await h.decisions.upsert({ memoryIds: ['mem_v'], workspaces: [WS], baselineRef: 'AGENTS.md：包管理', summary: '和 AGENTS.md 矛盾', fingerprint: 'v' }, 4)
      const read = (id: string) => h.store.get(id, { workspacePath: WS })
      return { entry, memory: (await read('mem_v'))!, read }
    }
    const vertical = async (h: ReturnType<typeof harness>) => {
      const item = (await h.views()).pending.items.find(i => i.kind === 'conflict-vertical')
      if (item?.kind !== 'conflict-vertical') throw new Error('没有垂直冲突项')
      return item
    }
    const baseline = { workspace: WS, fingerprint: 'bfp' }

    it('有建议：只核对记忆那一半，带上基线所属的项目；记忆改过后不算数，回到 not-generated', async () => {
      const h = harness()
      const { entry, memory, read } = await seededVertical(h)
      const suggestion = {
        id: 'sg_v', action: 'rewrite' as const, reason: '记忆管脚本仓，文件管前端',
        ops: [{ kind: 'edit' as const, memoryId: 'mem_v', content: '脚本仓用 npm', name: 'V', summary: '脚本仓', tags: [] }],
        basis: suggestionBasis(entry, [memory], baseline), isSourced: false, generatedAt: T0,
      }
      expect(await h.decisions.writeSuggestion(entry.id, { suggestion }, read, storeEvidence(h.store))).toBe('written')
      const item = await vertical(h)
      expect(item.suggestion).toEqual({ id: 'sg_v', action: 'rewrite', reason: suggestion.reason, ops: suggestion.ops, isSourced: false, baselineWorkspace: WS })
      expect(item.noSuggestion).toBeUndefined()
      expect(pendingViewSchema.parse((await h.views()).pending).items).toHaveLength(1)
      await h.store.update({ id: 'mem_v', workspacePath: WS }, r => ({ ...r, content: '用 npm 10' }))
      expect(await vertical(h)).toMatchObject({ noSuggestion: { code: 'not-generated' } })
      expect((await vertical(h)).suggestion).toBeUndefined()
    })

    it('缺基线：原因码 no-baseline，不算生成失败；「正在生成」标记同横向', async () => {
      const h = harness()
      const { entry, memory, read } = await seededVertical(h)
      expect(await vertical(h)).toMatchObject({ noSuggestion: { code: 'not-generated' } })
      await h.decisions.writeSuggestion(entry.id, { failure: { basis: suggestionBasis(entry, [memory]), cause: { kind: 'no-baseline' }, at: T0 } }, read, storeEvidence(h.store))
      expect((await vertical(h)).noSuggestion).toEqual({ code: 'no-baseline' })
      expect(pendingViewSchema.parse((await h.views()).pending).items).toHaveLength(1)
      const views = await collectGlobalViews({ ...h.sourceDeps, generatingSuggestions: () => new Set([entry.id]) })
      expect(views.pending.items.find(i => i.kind === 'conflict-vertical')).toMatchObject({ isGeneratingSuggestion: true })
    })

    it('记忆含高危密钥：原因码 has-secret', async () => {
      const h = harness()
      await seededVertical(h, `用 npm，token ${FAKE_SECRET.github}`)
      expect((await vertical(h)).noSuggestion).toEqual({ code: 'has-secret' })
    })
  })
})
