import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { bigRecord, checkupEnv, CHECKUP_NOW, stubModel, type CheckupEnv } from '../helpers/checkup-env.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { layeredInstructions, withRenderedInstructions, type LayeredFile } from '../helpers/instructions.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { executeHealth, type SingleHealthResult } from '../../src/tools/health.ts'
import { resolveHealthThresholds } from '../../src/governance/health-presets.ts'
import { fakeExec } from '../helpers/exec.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { InstructionFiles } from '../../src/governance/instructions.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { ScanInput, ScanToolResult } from '../../src/tools/scan.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import { workspaceDirName } from '../../src/storage/paths.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { memberScanFingerprints, semanticKeyPrefix } from '../../src/governance/checkup-plan.ts'
import type { CheckupCacheRow } from '../../src/storage/checkup-cache.ts'
import { SEMANTIC_PROMPT_VERSION } from '../../src/governance/semantic-scan.ts'

// 对规则条的纵向账本：按（记忆副本，层，文件，规则）挂账、归属、清账
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const GLOBAL: Scope = { kind: 'global' }
const ws = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })

/** 模型桩的一条发现：记忆 id 在这一批里、规则文字（子串）在规则条段里才报，报的规则号按提示词里那一条。 */
interface RuleFinding { type: 'conflict' | 'exception' | 'redundancy'; id: string; rule: string }

interface RuleModel extends SemanticLlm {
  findings: RuleFinding[]
  /** 每次调用发出的记忆 id。 */
  calls: string[][]
  /** 每次调用回答之后执行（模拟模型调用期间别处的改动）。 */
  after: (() => void) | undefined
}

function ruleModel(findings: RuleFinding[] = []): RuleModel {
  const m: RuleModel = {
    provider: 'stub', model: 'model-a', findings, calls: [], after: undefined,
    complete: async input => {
      if (input.system.includes('多个项目（workspace）')) return '{"duplicates":[]}'
      const ids = [...input.user.matchAll(/^- id=(\S+)/gm)].map(x => x[1]!)
      m.calls.push(ids)
      const rules = [...input.user.matchAll(/^- rule=(R\d+) (.*)$/gm)].map(x => ({ id: x[1]!, text: x[2]! }))
      const out = m.findings.flatMap(f => {
        const rule = rules.find(r => r.text.includes(f.rule))
        return ids.includes(f.id) && rule !== undefined ? [{ type: f.type, memoryIds: [f.id], summary: '和规则不一致', suggestedAction: '处理', rule: rule.id }] : []
      })
      m.after?.()
      return JSON.stringify({ findings: out })
    },
  }
  return m
}

interface World {
  e: CheckupEnv
  /** 全局层指令文件所在的目录（真实目录）。 */
  home: string
  /** 每层的指令文件；'unavailable' 时整个范围取不到。 */
  layers: Record<string, LayeredFile[] | 'unavailable'>
  /** 真实存在的项目目录。 */
  project(name: string): Promise<string>
  /** 一份指令文件：路径按层放在全局目录或项目目录下。 */
  file(layer: string, text: string, extra?: Partial<LayeredFile>): LayeredFile
  scan(scope: Scope | 'checkup', llm: SemanticLlm, extra?: Partial<ScanInput>): Promise<ScanToolResult>
  /** 对规则条的未决条目：记忆 id、副本作用域、规则所在层。 */
  cells(): Promise<string[]>
  ruleEntries(): Promise<PendingDecision[]>
  put(partial: Partial<MemoryRecord> & { id: string }): Promise<MemoryRecord>
  /** 把目录设成读不了（用例结束时恢复）。 */
  lock(dir: string): Promise<void>
  /** sidecar 时：账本是真实侧表，条目文件所在的目录和表本身。 */
  pendingDir?: string
  pendingTable?: { revision?: (key: string) => Promise<string | undefined> }
}

const opened: Array<() => Promise<void>> = []
afterEach(async () => {
  await clearReadFaults()
  for (const close of opened.splice(0)) await close()
})

/** sidecar：账本用真实的侧表（每条一个 JSON 文件，读时按 schema 解析），代替内存表。 */
async function world(opts: { sidecar?: boolean } = {}): Promise<World> {
  const layers: World['layers'] = {}
  const read = withRenderedInstructions(async (scope: Scope): Promise<InstructionFiles> => {
    const keys = scope.kind === 'global' ? ['global'] : ['global', scopeKey(scope)]
    const picked = keys.map(k => layers[k] ?? [])
    if (picked.includes('unavailable')) return { kind: 'unavailable', reason: 'EACCES' }
    const files = picked.flat() as LayeredFile[]
    return files.length === 0 ? { kind: 'none' } : layeredInstructions(files)
  })
  const e = await checkupEnv({ instructions: read })
  const restore: string[] = []
  opened.push(async () => {
    for (const dir of restore) await chmod(dir, 0o755).catch(() => {})
    await e.close()
  })
  const home = join(e.root, 'home')
  await mkdir(home, { recursive: true })
  let tick = 0
  const quiet = { info() {}, warn() {}, error() {} }
  const sidecar = opts.sidecar === true ? new SidecarStore({ root: join(e.root, 'sidecar'), schemas: sidecarSchemas, log: quiet }) : undefined
  if (sidecar !== undefined) {
    const decisions = new PendingDecisionsStore(sidecar.pending, undefined, { completeCopiesOf: ids => e.store.completeCopiesOf(ids) })
    e.decisions = decisions
    e.deps.decisions = decisions
  }
  return {
    e, home, layers,
    ...(sidecar !== undefined ? { pendingDir: join(e.root, 'sidecar', '.state', 'pending'), pendingTable: sidecar.pending as World['pendingTable'] } : {}),
    project: async name => {
      const dir = join(e.root, 'projects', name)
      await mkdir(dir, { recursive: true })
      return dir
    },
    file: (layer, text, extra = {}) => ({ layer, text, path: join(layer === 'global' ? home : layer, extra.file ?? 'AGENTS.md'), ...extra }),
    scan: (scope, llm, extra = {}) => {
      e.clock.now += 1000
      return e.scan({ llm, target: scope === 'checkup' ? { kind: 'checkup' } : { kind: 'scope', scope }, startedAt: e.clock.now, ...extra })
    },
    ruleEntries: async () => (await e.decisions.list()).filter(d => d.baselineTarget !== undefined),
    cells: async () => (await e.decisions.list()).filter(d => d.baselineTarget !== undefined)
      .map(d => [d.memoryIds[0], d.workspaces![0], d.baselineTarget!.layer].join(' ')).sort(),
    lock: async dir => {
      restore.push(dir)
      await chmod(dir, 0o000)
    },
    put: async partial => {
      const r = record({ name: partial.id, updatedAt: CHECKUP_NOW + ++tick, ...partial })
      // 按副本自己的作用域定位：同 id 在全局和项目各有一份时不互相覆盖
      await e.store.put(r, r.scope === 'workspace' ? ws(r.workspacePath!) : GLOBAL)
      return r
    },
  }
}

/** 规则条的纵向条目里一条（按记忆 id 和规则层找）。 */
async function entryOf(w: World, id: string, layer: string): Promise<PendingDecision | undefined> {
  return (await w.ruleEntries()).find(d => d.memoryIds[0] === id && d.baselineTarget!.layer === layer)
}

function confirmDeps(w: World) {
  return { store: w.e.store, decisions: w.e.decisions, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), instructions: w.e.deps.instructions, now: () => w.e.clock.now }
}

describe('格子：每层按记忆副本和规则各挂一条', () => {
  it('同一条全局记忆对项目甲、项目乙、全局三层各挂一条，项目轮报出的（全局记忆，全局层）丢掉，全局体检不清项目那两条', async () => {
    const w = await world()
    const P = await w.project('p')
    const Q = await w.project('q')
    w.layers.global = [w.file('global', '注释用英文')]
    w.layers[P] = [w.file(P, '甲项目用 pnpm')]
    w.layers[Q] = [w.file(Q, '乙项目用 yarn')]
    await w.put({ id: 'mem_g', content: '注释用中文，包管理用 npm' })
    // 两个项目各有一条自己的记忆（项目体检要求项目里有记忆）
    await w.put({ id: 'mem_p', scope: 'workspace', workspacePath: P, content: '甲项目的部署步骤' })
    await w.put({ id: 'mem_q', scope: 'workspace', workspacePath: Q, content: '乙项目的部署步骤' })
    const m = ruleModel([
      { type: 'conflict', id: 'mem_g', rule: '注释用英文' },
      { type: 'conflict', id: 'mem_g', rule: '甲项目用 pnpm' },
      { type: 'conflict', id: 'mem_g', rule: '乙项目用 yarn' },
    ])
    await w.scan(ws(P), m)
    // 项目轮也看得见全局层的规则，但（全局记忆，全局层）归全局轮
    expect(await w.cells()).toEqual([`mem_g global ${P}`])
    await w.scan(ws(Q), m)
    await w.scan(GLOBAL, m)
    expect(await w.cells()).toEqual([`mem_g global ${P}`, `mem_g global ${Q}`, 'mem_g global global'])
    // 全局层加了一条别的规则，全局轮重查：项目那两条不是它的格子，照旧留着
    w.layers.global = [w.file('global', '注释用英文\n\n提交信息用英文')]
    await w.scan(GLOBAL, m)
    expect(await w.cells()).toEqual([`mem_g global ${P}`, `mem_g global ${Q}`, 'mem_g global global'])
  })

  it('裁成确实不冲突之后：文件别处改了不重报，那条规则改了字重报，记忆改了也重报', async () => {
    const w = await world()
    const P = await w.project('p')
    w.layers[P] = [w.file(P, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: P, content: '前端目录用 yarn' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
    await w.scan(ws(P), m)
    const first = (await entryOf(w, 'mem_w', P))!
    expect((await executeConfirm({ action: 'resolve', decisionId: first.id, verdict: 'not-conflict' }, { workspacePath: P }, confirmDeps(w))).kind).toBe('resolved')

    w.layers[P] = [w.file(P, '统一用 pnpm\n\n提交前跑测试')]
    await w.scan(ws(P), m)
    expect(await w.ruleEntries()).toEqual([])

    w.layers[P] = [w.file(P, '统一用 pnpm 9\n\n提交前跑测试')]
    await w.scan(ws(P), m)
    expect((await w.ruleEntries()).map(d => d.baselineRef)).toEqual([expect.stringContaining('统一用 pnpm 9')])

    const w2 = await world()
    const P2 = await w2.project('p')
    w2.layers[P2] = [w2.file(P2, '统一用 pnpm')]
    await w2.put({ id: 'mem_w', scope: 'workspace', workspacePath: P2, content: '前端目录用 yarn' })
    await w2.scan(ws(P2), m)
    const settled = (await entryOf(w2, 'mem_w', P2))!
    await executeConfirm({ action: 'resolve', decisionId: settled.id, verdict: 'exception' }, { workspacePath: P2 }, confirmDeps(w2))
    await w2.put({ id: 'mem_w', scope: 'workspace', workspacePath: P2, content: '前端目录和脚本都用 yarn' })
    await w2.scan(ws(P2), m)
    expect(await w2.cells()).toEqual([`mem_w ${P2} ${P2}`])
  })
})

describe('同 id 的两份副本', () => {
  it('全局副本和项目副本对同一条全局规则各挂一条，裁决只动条目记的那一份', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers.global = [w.file('global', '注释用英文')]
    await w.put({ id: 'mem_s', content: '注释用中文' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_s', rule: '注释用英文' }])
    await w.scan(GLOBAL, m)
    // 项目副本更新时间不早于全局副本：查 W 时预读选中 W 那一份
    await w.put({ id: 'mem_s', scope: 'workspace', workspacePath: W, content: '这个项目注释用中文' })
    await w.scan(ws(W), m)
    expect(await w.cells()).toEqual([`mem_s ${W} global`, 'mem_s global global'])

    const projectEntry = (await w.ruleEntries()).find(d => d.workspaces![0] === W)!
    const r = await executeConfirm({ action: 'resolve', decisionId: projectEntry.id, verdict: 'keep-right', allowCrossWorkspace: true }, { workspacePath: W }, confirmDeps(w))
    expect(r.kind).toBe('resolved')
    expect((await w.e.store.get('mem_s', ws(W)))?.status).not.toBe('active')
    expect((await w.e.store.get('mem_s', GLOBAL))?.status).toBe('active')
    expect(await w.cells()).toEqual(['mem_s global global'])
  })

  it('两份副本对同一条项目规则各挂一条，规则删掉后清账只清这一轮输入里那份副本的条目', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '项目里另一条' })
    await w.put({ id: 'mem_s', content: '包管理用 npm' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_s', rule: '统一用 pnpm' }])
    await w.scan(ws(W), m)
    // 项目副本更新时间不早于全局副本：再查 W 时预读选中 W 那一份
    await w.put({ id: 'mem_s', scope: 'workspace', workspacePath: W, content: '这个项目也用 npm' })
    await w.scan(ws(W), m)
    expect(await w.cells()).toEqual([`mem_s ${W} ${W}`, `mem_s global ${W}`])

    w.layers[W] = [w.file(W, '统一用 yarn')]
    await w.scan(ws(W), m)
    expect(await w.cells()).toEqual([`mem_s global ${W}`])
  })

  it('项目副本更旧、预读选中全局那份时，项目轮不把条目挂到项目副本上', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers.global = [w.file('global', '注释用英文')]
    await w.put({ id: 'mem_s', scope: 'workspace', workspacePath: W, content: '这个项目注释用中文', updatedAt: CHECKUP_NOW - 10_000 })
    await w.put({ id: 'mem_s', content: '注释用中文' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_s', rule: '注释用英文' }])
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).filter(d => d.workspaces![0] === W)).toEqual([])
  })
})

/** 一个项目 W，项目记忆 mem_w 和 W 的指令文件里「统一用 pnpm」矛盾，已经挂上一条。 */
async function projectWorld(files?: (w: World, W: string) => LayeredFile[]) {
  const w = await world()
  const W = await w.project('w')
  w.layers[W] = files?.(w, W) ?? [w.file(W, '统一用 pnpm')]
  await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
  const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
  await w.scan(ws(W), m)
  const entry = (await w.ruleEntries())[0]!
  expect(entry).toMatchObject({ kind: 'rule-conflict', workspaces: [W] })
  return { w, W, m, entry }
}

const LONG_RULE = '长'.repeat(30_000)

describe('体检清掉已不成立的规则条冲突', () => {
  it('那条规则从文件里删掉了：清掉', async () => {
    const { w, W, m } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toEqual([])
  })

  it('文件确实不在了（上级目录还在）：清掉', async () => {
    const { w, W, m } = await projectWorld()
    w.layers[W] = []
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toEqual([])
  })

  it('记忆改过、和那条规则一起重新检查过、没再报：清掉', async () => {
    const { w, W, m } = await projectWorld()
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录也用 pnpm' })
    m.findings = []
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toEqual([])
  })

  it('目标文件变成和另一份内容相同、被去重：那一份和记忆一起检查过，原条目清掉，改挂到留下的那一份', async () => {
    const { w, W, m, entry } = await projectWorld((w, W) => [w.file(W, '统一用 pnpm', { file: 'CLAUDE.md' })])
    expect(entry.baselineTarget!.file).toBe('CLAUDE.md')
    w.layers[W] = [w.file(W, '统一用 pnpm'), w.file(W, '统一用 pnpm', { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.baselineTarget!.file)).toEqual(['AGENTS.md'])
  })

  it('被去重的那一份上已结清的裁决不沿用到留下的那一份', async () => {
    const { w, W, m, entry } = await projectWorld((w, W) => [w.file(W, '统一用 pnpm', { file: 'CLAUDE.md' })])
    await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict: 'not-conflict' }, { workspacePath: W }, confirmDeps(w))
    w.layers[W] = [w.file(W, '统一用 pnpm'), w.file(W, '统一用 pnpm', { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.baselineTarget!.file)).toEqual(['AGENTS.md'])
    expect((await w.e.decisions.listSettled()).map(d => d.id)).toEqual([entry.id])
  })
})

describe('不够证据时留着', () => {
  it('这一层取不到：规则删了、记忆也改了，照样留着', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers.global = 'unavailable'
    w.layers[W] = [w.file(W, '统一用 yarn')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录也用 pnpm' })
    m.findings = []
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('目标文件读不出（unread）：不能当规则删了的证据，也不能当一起检查过的证据', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn', { read: 'unread' })]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录也用 pnpm' })
    m.findings = []
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('目标文件读全了、规则不在了：不管这一轮带出了多少规则都清掉', async () => {
    const { w, W, m } = await projectWorld()
    w.layers[W] = [w.file(W, `统一用 yarn\n\n${LONG_RULE}`)]
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toEqual([])
  })

  it('目标文件没全部发出、但目标规则发出了：记忆改过、一起检查过、没再报，照样清掉', async () => {
    const { w, W, m } = await projectWorld()
    w.layers[W] = [w.file(W, `统一用 pnpm\n\n${LONG_RULE}`)]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录也用 pnpm' })
    m.findings = []
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toEqual([])
  })

  it('目标规则这一轮没发出：记忆改过、没再报，也不算一起检查过', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, `${LONG_RULE}\n\n统一用 pnpm`)]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录也用 pnpm' })
    m.findings = []
    // 全部重查按全带装：超长规则挡住了这条链，目标规则没发出
    await w.scan(ws(W), m, { isFullRecheck: true })
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it.skipIf(!canDenyAccess)('文件不在发现结果里、但上级目录读不了：不算文件不在了', async () => {
    const { w, W, m, entry } = await projectWorld((w, W) => [w.file(W, '统一用 pnpm', { path: join(W, 'sub', 'AGENTS.md') })])
    await mkdir(join(W, 'sub'))
    await w.lock(join(W, 'sub'))
    w.layers[W] = []
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('条目记的那份记忆不在这一轮的输入里（文件被手动删掉）：规则删了也留着，用户可以忽略它', async () => {
    const { w, W, m, entry } = await projectWorld()
    await w.put({ id: 'mem_keep', scope: 'workspace', workspacePath: W, content: '项目里另一条记忆' })
    await rm(await memoryFileOf(w, 'mem_w'))
    w.layers[W] = [w.file(W, '统一用 yarn')]
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
    expect((await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict: 'dismiss' }, { workspacePath: W }, confirmDeps(w))).kind).toBe('resolved')
    expect(await w.ruleEntries()).toEqual([])
  })

  it('这一轮再报这一对时撞上认领被跳过：记忆改过、看起来没再报，也不清', async () => {
    const { w, W, m, entry } = await projectWorld()
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录和脚本都用 yarn' })
    busyOnce(w, isPairKey)
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('这一轮内容检查没做完（模型输出解析不了）：规则删了也不清', async () => {
    const { w, W, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    await w.scan(ws(W), { provider: 'stub', model: 'model-a', complete: async () => '不是 JSON' })
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it.each([
    ['留下的那一份这一轮再报时被跳过', 'skipped'],
    ['留下的那一份的规则没发出', 'not-sent'],
  ] as const)('去重：%s，原条目不清', async (_, kind) => {
    const { w, W, m, entry } = await projectWorld((w, W) => [w.file(W, '统一用 pnpm', { file: 'CLAUDE.md' })])
    const kept = kind === 'not-sent' ? `${LONG_RULE}\n\n统一用 pnpm` : '统一用 pnpm'
    w.layers[W] = [w.file(W, kept), w.file(W, kept, { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
    if (kind === 'skipped') busyOnce(w, isPairKey)
    // not-sent 按全带装（全部重查）：超长规则挡住了这条链，留下那一份上的目标规则没发出
    await w.scan(ws(W), m, kind === 'not-sent' ? { isFullRecheck: true } : {})
    expect((await w.ruleEntries()).map(d => d.id)).toContain(entry.id)
  })

  it('去重：留下的那一份没全部发出、但它上面的目标规则和记忆一起发出了：原条目清掉', async () => {
    const { w, W, m, entry } = await projectWorld((w, W) => [w.file(W, '统一用 pnpm', { file: 'CLAUDE.md' })])
    const kept = `统一用 pnpm\n\n${LONG_RULE}`
    w.layers[W] = [w.file(W, kept), w.file(W, kept, { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).not.toContain(entry.id)
  })

  it('去重：清之前去重关系变了（锁内现读不再是同一份），原条目不清', async () => {
    const { w, W, m, entry } = await projectWorld((w, W) => [w.file(W, '统一用 pnpm', { file: 'CLAUDE.md' })])
    w.layers[W] = [w.file(W, '统一用 pnpm'), w.file(W, '统一用 pnpm', { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
    m.after = () => { w.layers[W] = [w.file(W, '统一用 pnpm'), w.file(W, '统一用 pnpm\n\n另一条', { file: 'CLAUDE.md' })] }
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toContain(entry.id)
  })
})

/** 记忆根下这条记忆的文件。 */
async function memoryFileOf(w: World, id: string): Promise<string> {
  for (const name of await readdir(w.e.memoryRoot, { recursive: true })) {
    const path = join(w.e.memoryRoot, name)
    if (name.endsWith('.md') && (await readFile(path, 'utf8')).includes(`id: ${id}`)) return path
  }
  throw new Error(`找不到 ${id} 的文件`)
}

/** 挂账、清账认领一对冲突身份用的键（条目认领是条目 id）。 */
const isPairKey = (key: string) => key.startsWith('pair_')

/** 账本表的认领：第一次碰到 isBusy 认的键时当作别处正占着（返回认领不到），之后照常。 */
function busyOnce(w: World, isBusy: (key: string) => boolean): void {
  const claim = w.e.pending.claim.bind(w.e.pending)
  let isUsed = false
  w.e.pending.claim = async key => {
    if (!isUsed && isBusy(key)) {
      isUsed = true
      return undefined
    }
    return claim(key)
  }
}

/** 第一次认领 isAt 认的键之前先跑 fn（模拟别处在列出候选和进锁之间做的事）。 */
function beforeClaim(w: World, isAt: (key: string) => boolean, fn: () => Promise<void>): void {
  const claim = w.e.pending.claim.bind(w.e.pending)
  let isUsed = false
  w.e.pending.claim = async key => {
    if (!isUsed && isAt(key)) {
      isUsed = true
      await fn()
    }
    return claim(key)
  }
}

describe('清账在锁内重新核实', () => {
  it('列出候选之后别的扫描只改了条目上的扫描指纹（事实时间变了）：不删', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    beforeClaim(w, key => key === entry.id, async () => {
      const cur = (await w.e.pending.get(entry.id))!
      await w.e.pending.put(entry.id, { ...cur, memberScanFingerprints: { [`${W}|mem_w`]: '事实时间改过之后的扫描指纹' } })
    })
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('列出候选之后同样内容又落了一次盘（修订号变了）：不删', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    beforeClaim(w, key => key === entry.id, async () => {
      await w.e.pending.put(entry.id, structuredClone((await w.e.pending.get(entry.id))!))
    })
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('读候选和读修订号之间有一次内容相同的再报：不删', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    const get = w.e.pending.get.bind(w.e.pending)
    let isUsed = false
    w.e.pending.get = async key => {
      const value = await get(key)
      if (!isUsed && key === entry.id && value !== undefined) {
        isUsed = true
        await w.e.pending.put(key, structuredClone(value))
      }
      return value
    }
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('进锁之前那条规则又回来了：锁内不带缓存地重读整层，不删', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    beforeClaim(w, key => key === entry.id, async () => { w.layers[W] = [w.file(W, '统一用 pnpm')] })
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('进锁之前规则所在的文件变成读不出：锁内重读整层，不删', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    beforeClaim(w, key => key === entry.id, async () => { w.layers[W] = [w.file(W, '统一用 yarn', { read: 'unread' })] })
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('进锁之前文件又出现了：不删', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = []
    beforeClaim(w, key => key === entry.id, async () => { await writeFile(join(W, 'AGENTS.md'), '统一用 pnpm') })
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('进锁之前记忆又被改了（扫描指纹和这一轮发出的不一样）：一起检查过的证据不成立，不删', async () => {
    const { w, W, m, entry } = await projectWorld()
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录也用 pnpm' })
    m.findings = []
    beforeClaim(w, key => key === entry.id, async () => { await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录又改回 yarn' }) })
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it('进锁之前记忆所在的目录里多了一个读不出的记忆文件：按副本严格读取读不全，一起检查过的证据不成立，不删', async () => {
    const { w, W, m, entry } = await projectWorld()
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录也用 pnpm' })
    m.findings = []
    const file = await memoryFileOf(w, 'mem_w')
    beforeClaim(w, key => key === entry.id, async () => { await writeFile(join(dirname(file), 'broken.md'), '---\nid: [没有闭合\n---\n正文') })
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })

  it.each([['配对认领', isPairKey], ['条目认领', (key: string) => key.startsWith('pd_')]] as const)('清的时候%s被别处占着：不删，下一轮再清', async (_, isBusy) => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    busyOnce(w, isBusy)
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
    w.layers[W] = [w.file(W, '统一用 yarn\n\n提交前跑测试')]
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toEqual([])
  })
})

describe('拿不到「期间没被改过」的证据就不清', () => {
  it.each([
    ['账本表没有修订号能力', 'none'],
    ['修订号读到一次空', 'once'],
    ['修订号两次都读不到', 'always'],
  ] as const)('%s：规则删了也不清', async (_, mode) => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    const table = w.e.pending as unknown as { revision?: (key: string) => Promise<string | undefined> }
    const revision = table.revision!.bind(w.e.pending)
    let calls = 0
    if (mode === 'none') table.revision = undefined
    else table.revision = async key => (mode === 'always' || ++calls === 2 ? undefined : revision(key))
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
  })
})

describe('清账途中叫停', () => {
  /** 一个项目里两条记忆各对着一条规则挂上，然后两条规则都删掉。 */
  async function twoClearable() {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm\n\n缩进两格')]
    await w.put({ id: 'mem_a', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
    await w.put({ id: 'mem_b', scope: 'workspace', workspacePath: W, content: '缩进四格' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_a', rule: '统一用 pnpm' }, { type: 'conflict', id: 'mem_b', rule: '缩进两格' }])
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toHaveLength(2)
    w.layers[W] = [w.file(W, '统一用 yarn')]
    return { w, W, m }
  }

  it.each(['让路', '取消'] as const)('第一条删掉之后%s：第二条不删，第一条不回滚', async how => {
    const { w, W, m } = await twoClearable()
    const del = w.e.pending.delete.bind(w.e.pending)
    let deleted = 0
    const controller = new AbortController()
    w.e.pending.delete = async key => {
      const ok = await del(key)
      if (ok && ++deleted === 1 && how === '取消') controller.abort()
      return ok
    }
    const r = await w.scan(ws(W), m, how === '让路' ? { shouldStop: () => deleted > 0 } : { signal: controller.signal }).catch((err: unknown) => err)
    expect(r).toMatchObject({ name: 'AbortError' })
    expect(deleted).toBe(1)
    expect(await w.ruleEntries()).toHaveLength(1)
  })
})

describe('清账出错', () => {
  it('删除时账本表报错：体检照常完成，条目留着，只记一条警告；下一轮再清', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    const del = w.e.pending.delete.bind(w.e.pending)
    w.e.pending.delete = async () => { throw new Error('磁盘写不进去') }
    const before = w.e.logs.length
    expect((await w.scan(ws(W), m)).kind).not.toBe('error')
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
    expect(w.e.logs.slice(before).filter(l => l.includes('清掉已不成立的规则条冲突失败'))).toHaveLength(1)
    w.e.pending.delete = del
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toEqual([])
  })
})

describe('项目不在了：全库体检清掉归属这个项目的规则条冲突', () => {
  /** 项目 W：（W 的记忆，全局层）、（全局记忆，W 层）各挂一条；W 下面还有一个不相干的项目 V 作对照。 */
  async function goneWorld(opts: { link?: boolean } = {}) {
    const w = await world()
    const real = await w.project('w-real')
    const W = opts.link === true ? join(w.e.root, 'projects', 'w') : await w.project('w')
    if (opts.link === true) await symlink(real, W)
    w.layers.global = [w.file('global', '注释用英文')]
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '注释用中文' })
    await w.put({ id: 'mem_g', content: '包管理用 npm' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '注释用英文' }, { type: 'conflict', id: 'mem_g', rule: '统一用 pnpm' }])
    await w.scan(ws(W), m)
    expect(await w.cells()).toEqual([`mem_g global ${W}`, `mem_w ${W} global`])
    /** 删掉项目目录和它在记忆根下的目录。 */
    const remove = async () => {
      await rm(opts.link === true ? real : W, { recursive: true, force: true })
      await rm(join(w.e.memoryRoot, workspaceDirName(W)), { recursive: true, force: true })
    }
    return { w, W, m, remove }
  }

  it('项目目录和记忆目录都没了：（项目记忆，全局层）和（全局记忆，项目层）都清掉', async () => {
    const { w, m, remove } = await goneWorld()
    await remove()
    await w.scan('checkup', m)
    expect(await w.cells()).toEqual([])
  })

  it('项目目录是有效的目录链接：按目标判还在，不清；目标没了的失效链接判为不在，清掉', async () => {
    const { w, W, m, remove } = await goneWorld({ link: true })
    await rm(join(w.e.memoryRoot, workspaceDirName(W)), { recursive: true, force: true })
    await w.scan('checkup', m)
    expect(await w.cells()).toHaveLength(2)
    await remove()
    await w.scan('checkup', m)
    expect(await w.cells()).toEqual([])
  })

  /** 项目不在了、目录清单有盲区时的这一条（kind 是盲区的造法）。 */
  const keptWithBlindSpot = async (kind: 'marker' | 'unreadable' | 'symlink') => {
    const { w, m, remove } = await goneWorld()
    await remove()
    const other = join(w.e.memoryRoot, 'other-12345678')
    if (kind === 'symlink') await symlink(w.e.root, join(w.e.memoryRoot, 'linked'))
    else {
      await mkdir(other)
      await writeFile(join(other, 'note.md'), '---\nid: mem_x\n---\n正文')
      if (kind === 'unreadable') {
        await writeFile(join(other, '.workspace'), '/somewhere/else\n')
        await w.lock(other)
      }
    }
    await w.scan('checkup', m)
    expect(await w.cells()).toHaveLength(2)
  }
  it.each([
    ['记忆根下有缺标记的目录', 'marker'],
    ['记忆根下有符号链接', 'symlink'],
  ] as const)('%s：目录清单有盲区，不清', (_, kind) => keptWithBlindSpot(kind))
  it.skipIf(!canDenyAccess)('记忆根下有读不了的项目目录：目录清单有盲区，不清', () => keptWithBlindSpot('unreadable'))

  it('扫描开始时目录清单里有缺标记的目录、模型返回时它没了：按开始时的清单判有盲区，不清', async () => {
    const { w, m, remove } = await goneWorld()
    await remove()
    const other = join(w.e.memoryRoot, 'other-12345678')
    await mkdir(other)
    await writeFile(join(other, 'note.md'), '---\nid: mem_x\n---\n正文')
    m.after = () => { rmSync(other, { recursive: true, force: true }) }
    await w.scan('checkup', m)
    expect(existsSync(other)).toBe(false)
    expect(await w.cells()).toHaveLength(2)
  })

  it.each(Array.from({ length: 12 }, (_, i) => i + 1))('项目目录没了、记忆目录是自己起名的链接，体检途中只有第 %i 次读它的标记失败：不清', async (nth) => {
    const { w, W, m } = await goneWorld()
    const marker = join(await linkProjectOutside(w.e.memoryRoot, join(w.e.root, 'volume'), W, 'my-project'), '.workspace')
    await rm(W, { recursive: true, force: true })
    let fault: FailingRead | undefined
    breakMidway({ read: marker, nth }, () => (fault = failRead(marker)))
    await w.scan('checkup', m)
    expect(fault?.failed).toBe(1)
    expect(await w.cells()).toHaveLength(2)
  })

  it('项目目录没了、但记忆目录还在（只剩归档也算）：不清', async () => {
    const { w, W, m } = await goneWorld()
    const dir = join(w.e.memoryRoot, workspaceDirName(W))
    await mkdir(join(dir, '.archive'), { recursive: true })
    for (const name of await readdir(dir)) if (name.endsWith('.md')) await rm(join(dir, name))
    await rm(W, { recursive: true, force: true })
    await w.scan('checkup', m)
    expect(await w.cells()).toHaveLength(2)
  })

  it('清之前项目目录又出现了：锁内重新判一次，不清', async () => {
    const { w, W, m, remove } = await goneWorld()
    await remove()
    beforeClaim(w, key => key.startsWith('pd_'), async () => { await mkdir(W, { recursive: true }) })
    await w.scan('checkup', m)
    expect(await w.cells()).toHaveLength(2)
  })

  it('清之前根下多了一条断掉的链接：锁内按新取的清单重新判一次，不清', async () => {
    const { w, m, remove } = await goneWorld()
    await remove()
    beforeClaim(w, key => key.startsWith('pd_'), () => symlink(join(w.e.root, 'nowhere'), join(w.e.memoryRoot, 'linked')).catch(() => {}))
    const before = w.e.logs.length
    await w.scan('checkup', m)
    expect(await w.cells()).toHaveLength(2)
    expect(w.e.logs.slice(before).filter(l => l.includes('规则条冲突没处理，先留着'))).toHaveLength(1)
  })

  it('第一条删掉之后取消：第二条不删，第一条不回滚', async () => {
    const { w, m, remove } = await goneWorld()
    await remove()
    const del = w.e.pending.delete.bind(w.e.pending)
    const controller = new AbortController()
    w.e.pending.delete = async key => {
      const ok = await del(key)
      if (ok) controller.abort()
      return ok
    }
    await expect(w.scan('checkup', m, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(await w.cells()).toHaveLength(1)
  })
})

describe('挂账和清账撞上并发改动', () => {
  it('挂账之前那条规则被删了：这一条跳过，本轮也不按「一起检查过」清它', async () => {
    const { w, W, m, entry } = await projectWorld()
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录和脚本都用 yarn' })
    m.after = () => { w.layers[W] = [w.file(W, '统一用 yarn')] }
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry.id])
    expect((await w.ruleEntries())[0]!.fingerprint).toBe(entry.fingerprint)
  })

  it('挂账之前文件别处改了：目标规则还在，照常挂账', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
    m.after = () => { w.layers[W] = [w.file(W, '统一用 pnpm\n\n提交前跑测试')] }
    await w.scan(ws(W), m)
    expect(await w.cells()).toEqual([`mem_w ${W} ${W}`])
  })

  it.each([['配对认领', isPairKey], ['条目认领', (key: string) => key.startsWith('pd_')]] as const)('再报时%s被占着：跳过、本轮不清，认领放开后的下一轮补挂', async (_, isBusy) => {
    const { w, W, m, entry } = await projectWorld()
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录和脚本都用 yarn' })
    busyOnce(w, isBusy)
    await w.scan(ws(W), m)
    expect((await w.ruleEntries())[0]).toMatchObject({ id: entry.id, fingerprint: entry.fingerprint })
    w.layers[W] = [w.file(W, '统一用 pnpm\n\n提交前跑测试')]
    await w.scan(ws(W), m)
    const [again] = await w.ruleEntries()
    expect(again!.id).toBe(entry.id)
    expect(again!.fingerprint).not.toBe(entry.fingerprint)
  })

  it('新挂时配对认领被占（另一个版本正在挂同一条记忆的纵向冲突）：这一轮不挂，放开后补挂', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
    busyOnce(w, isPairKey)
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toEqual([])
    w.layers[W] = [w.file(W, '统一用 pnpm\n\n提交前跑测试')]
    await w.scan(ws(W), m)
    expect(await w.cells()).toEqual([`mem_w ${W} ${W}`])
  })

  it('清的时候撞上用户刚裁决：不删，裁决留着', async () => {
    const { w, W, m, entry } = await projectWorld()
    w.layers[W] = [w.file(W, '统一用 yarn')]
    beforeClaim(w, key => key === entry.id, async () => { await w.e.decisions.settle(entry.id, 'not-conflict', w.e.clock.now) })
    await w.scan(ws(W), m)
    expect((await w.e.decisions.listSettled()).map(d => d.id)).toEqual([entry.id])
  })
})

describe('随机交错', () => {
  const POOL = ['统一用 pnpm', '缩进两格', '提交前跑测试', '注释用英文'] as const
  /** 记忆的几个版本各和哪几条规则矛盾。 */
  const CONFLICTS: readonly (readonly string[])[] = [['统一用 pnpm', '缩进两格'], ['缩进两格', '注释用英文'], []]
  const stepArb = fc.record({
    rules: fc.subarray([...POOL]),
    variant: fc.integer({ min: 0, max: 2 }),
    isFileGone: fc.boolean(),
    isUnavailable: fc.boolean(),
    isBusy: fc.boolean(),
    midRemove: fc.option(fc.constantFrom(...POOL), { nil: undefined }),
  })

  it('种子 20261115、60 轮：挂上的配对在挂的那一刻成立，删掉的条目在删的那一刻满足清账证据之一，被跳过的配对这一轮不删', async () => {
    const totals = { deleted: 0, skipped: 0, ledgered: 0 }
    await fc.assert(fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 4 }), async steps => {
      const w = await world()
      const W = await w.project('w')
      const text = (rules: readonly string[]) => rules.join('\n\n')
      w.layers[W] = [w.file(W, text(POOL))]
      let variant = 0
      const content = (v: number) => `记忆第 ${v} 版`
      await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: content(0) })
      const m = ruleModel()
      const findingsOf = (v: number) => CONFLICTS[v]!.map(rule => ({ type: 'conflict' as const, id: 'mem_w', rule }))
      m.findings = findingsOf(0)
      await w.scan(ws(W), m)
      let reported = new Set<string>()
      const complete = m.complete.bind(m)
      m.complete = async input => {
        const out = await complete(input)
        for (const f of (JSON.parse(out) as { findings: { rule: string }[] }).findings ?? []) reported.add(f.rule)
        return out
      }
      const ruleTextsNow = () => {
        const layer = w.layers[W]
        return layer === 'unavailable' || layer === undefined || layer.length === 0 ? undefined : layer[0]!.text.split('\n\n')
      }
      let isUnavailable = false
      const del = w.e.pending.delete.bind(w.e.pending)
      w.e.pending.delete = async key => {
        const entry = await w.e.pending.get(key)
        if (entry?.baselineTarget !== undefined) {
          const rules = ruleTextsNow()
          const rule = POOL.find(r => ruleId(r) === entry.baselineTarget!.ruleId)!
          const current = (await w.e.store.get('mem_w', ws(W)))!
          const isMemChanged = Object.values(entry.memberScanFingerprints ?? {})[0] !== Object.values(memberScanFingerprints([current]))[0]
          const isRuleGone = rules === undefined || !rules.includes(rule)
          expect(isUnavailable).toBe(false)
          expect(isRuleGone || (isMemChanged && !reported.has(rule))).toBe(true)
          totals.deleted++
        }
        return del(key)
      }
      for (const step of steps) {
        const before = new Map((await w.ruleEntries()).map(e => [e.id, JSON.stringify(e)]))
        isUnavailable = step.isUnavailable && step.rules.length % 2 === 0
        w.layers.global = isUnavailable ? 'unavailable' : []
        w.layers[W] = step.isFileGone ? [] : [w.file(W, text(step.rules))]
        if (step.variant !== variant) {
          variant = step.variant
          await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: content(variant) })
        }
        m.findings = findingsOf(variant)
        reported = new Set()
        if (step.isBusy) { busyOnce(w, isPairKey); totals.skipped++ }
        const mid = step.midRemove
        m.after = mid === undefined ? undefined : () => {
          const rules = ruleTextsNow()
          if (rules !== undefined) w.layers[W] = [w.file(W, text(rules.filter(r => r !== mid)))]
        }
        // 模型桩记下的是规则号：换回规则文字
        const ids = new Map<string, string>()
        const prompt = m.complete
        m.complete = async input => {
          for (const [, id, body] of input.user.matchAll(/^- rule=(R\d+) (.*)$/gm)) ids.set(id!, POOL.find(r => body!.includes(r))!)
          const out = await prompt(input)
          reported = new Set([...reported].map(r => ids.get(r) ?? r))
          return out
        }
        await w.scan(ws(W), m)
        m.complete = prompt
        // 这一轮写过的条目：目标规则此刻在文件里、记忆此刻的版本和它矛盾
        for (const e of await w.ruleEntries()) {
          if (before.get(e.id) === JSON.stringify(e)) continue
          totals.ledgered++
          const rule = POOL.find(r => ruleId(r) === e.baselineTarget!.ruleId)!
          expect(ruleTextsNow()).toContain(rule)
          expect(CONFLICTS[variant]).toContain(rule)
        }
      }
    }), { seed: 20261115, numRuns: 60 })
    expect(totals.deleted).toBeGreaterThan(0)
    expect(totals.skipped).toBeGreaterThan(0)
    expect(totals.ledgered).toBeGreaterThan(0)
  }, 120_000)
})

async function healthOf(w: World, scope: Scope): Promise<SingleHealthResult> {
  const r = await executeHealth(scope.kind === 'global' ? {} : { scope: scope.workspacePath }, {
    store: w.e.store, registry: w.e.deps.registry, decisions: w.e.decisions, cache: w.e.views, checkups: w.e.checkups,
    thresholds: resolveHealthThresholds('normal'), host: { contextOf: async () => ({ workspacePath: undefined }) }, now: () => w.e.clock.now,
  }, fakeExec())
  if (r.kind !== 'single') throw new Error(r.kind)
  return r
}

describe('（全局记忆，项目层）的格子在哪个范围算', () => {
  /** 全局记忆 mem_g 和 W 的指令文件矛盾，挂在 W。 */
  async function globalOnProject() {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '项目里另一条' })
    await w.put({ id: 'mem_g', content: '包管理用 npm' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_g', rule: '统一用 pnpm' }])
    await w.scan(GLOBAL, m)
    await w.scan(ws(W), m)
    expect(await w.cells()).toEqual([`mem_g global ${W}`])
    return { w, W, m }
  }

  it('健康分：这条冲突计进 W，不计进全局', async () => {
    const { w, W } = await globalOnProject()
    expect((await healthOf(w, ws(W))).breakdown.semanticLayer.conflict).toBe(1)
    expect((await healthOf(w, GLOBAL)).breakdown.semanticLayer.conflict).toBe(0)
  })

  it('健康工具的待决数：全局范围不计，W 计', async () => {
    const { w, W } = await globalOnProject()
    const [entry] = await w.ruleEntries()
    expect((await healthOf(w, ws(W))).pendingDecisions.items.map(i => i.id)).toEqual([entry!.id])
    expect((await healthOf(w, GLOBAL)).pendingDecisions.items).toEqual([])
  })

  it('规则条的例外不计进待决数', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '脚本目录用 npm' })
    await w.scan(ws(W), ruleModel([{ type: 'exception', id: 'mem_w', rule: '统一用 pnpm' }]))
    expect((await w.ruleEntries()).map(d => d.kind)).toEqual(['rule-exception'])
    expect((await healthOf(w, ws(W))).pendingDecisions.items).toEqual([])
  })
})

describe('纵向冗余', () => {
  it('全局记忆和项目层规则重复的不出现；项目记忆和规则重复的照旧按记忆报', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '统一用 pnpm' })
    await w.put({ id: 'mem_g', content: '统一用 pnpm' })
    await w.scan(ws(W), ruleModel([{ type: 'redundancy', id: 'mem_w', rule: '统一用 pnpm' }, { type: 'redundancy', id: 'mem_g', rule: '统一用 pnpm' }]))
    const findings = (await w.e.view(ws(W)))!.findings.filter(f => f.type === 'redundancy')
    expect(findings.map(f => f.memoryIds)).toEqual([['mem_w']])
    expect(await w.e.decisions.list()).toEqual([])
  })
})

describe('新版本不再写旧形状的纵向条目', () => {
  it('对规则条的发现都按规则条挂账，账本里没有新写的、没有规则目标的纵向条目', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers.global = [w.file('global', '注释用英文')]
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '注释用中文，用 yarn' })
    await w.put({ id: 'mem_g', content: '用 npm' })
    const m = ruleModel([
      { type: 'conflict', id: 'mem_w', rule: '注释用英文' }, { type: 'exception', id: 'mem_w', rule: '统一用 pnpm' },
      { type: 'conflict', id: 'mem_g', rule: '统一用 pnpm' }, { type: 'conflict', id: 'mem_g', rule: '注释用英文' },
    ])
    await w.scan('checkup', m)
    const vertical = (await w.e.decisions.list()).filter(d => d.baselineRef !== undefined)
    expect(vertical.length).toBe(4)
    expect(vertical.every(d => d.baselineTarget !== undefined && (d.kind === 'rule-conflict' || d.kind === 'rule-exception'))).toBe(true)
  })
})

/** 库里一行结论里的发现（原样，不过校验）。 */
const findingsOf = (row: CheckupCacheRow) => (row.result as { findings: Array<Record<string, unknown>> }).findings
/** 把库里一行结论里的发现换掉，模型上下文和规则清单照旧：模拟外部改写库里的发现。 */
const withFindings = (row: CheckupCacheRow, findings: unknown[]) => ({ ...(row.result as object), findings })

describe('提示词版本 5 写下的批结果不再用', () => {
  /** 全局记忆 mem_g 和 W 的规则矛盾；W 有自己的一条记忆。第一次体检后把 W 那一轮的行改写成上一个版本写下的样子（键没有版本前缀、结果按旧规则滤掉了纵向发现）。 */
  async function withV5Row(result: unknown[] = []) {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '项目里另一条' })
    await w.put({ id: 'mem_g', content: '包管理用 npm' })
    await w.scan(ws(W), ruleModel())
    const [row] = w.e.db.readRound(W)!.rows
    expect(row!.key.startsWith(semanticKeyPrefix(SEMANTIC_PROMPT_VERSION))).toBe(true)
    const old = row!.key.slice(semanticKeyPrefix(SEMANTIC_PROMPT_VERSION).length)
    w.e.db.write(W, { ...row!, key: old, result: withFindings(row!, result) })
    w.e.db.prune(W, new Set([old]), 0)
    expect(w.e.db.readRound(W)!.rows.map(r => r.key)).toEqual([old])
    return { w, W, row: row! }
  }

  it('升级后第一次体检重新检查，挂出（全局记忆，项目层）的条目', async () => {
    const { w, W } = await withV5Row()
    const m = ruleModel([{ type: 'conflict', id: 'mem_g', rule: '统一用 pnpm' }])
    await w.scan(ws(W), m)
    expect(m.calls).toHaveLength(1)
    expect(await w.cells()).toEqual([`mem_g global ${W}`])
  })

  it('这一轮模型失败、版本 5 的旧行不沿用；同版本的旧行照常沿用', async () => {
    const finding = { type: 'redundancy', layer: 'semantic', severity: 'info', memoryIds: ['mem_g', 'mem_w'], summary: '旧行里的重复', suggestedAction: '合并' }
    const { w, W, row } = await withV5Row([finding])
    w.layers[W] = [w.file(W, '统一用 pnpm\n\n提交前跑测试')]
    const failing: SemanticLlm = { provider: 'stub', model: 'model-a', complete: async () => '不是 JSON' }
    await w.scan(ws(W), failing)
    expect((await w.e.view(ws(W)))!.findings.map(f => f.summary)).not.toContain('旧行里的重复')

    w.e.db.write(W, { ...row, result: withFindings(row, [finding]) })
    w.layers[W] = [w.file(W, '统一用 pnpm\n\n提交前跑测试\n\n缩进两格')]
    await w.scan(ws(W), failing)
    expect((await w.e.view(ws(W)))!.findings.map(f => f.summary)).toContain('旧行里的重复')
  })
})

describe('发现说的记忆副本和预读里那一份对不上', () => {
  it('不挂到任何一份上；预读里实际那一份同一目标的条目这一轮不清（即使文件确实不在了）', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm'), w.file(W, '缩进两格', { file: 'CLAUDE.md' })]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '缩进四格' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '缩进两格' }])
    await w.scan(ws(W), m)
    const [entry] = await w.ruleEntries()
    const reported = findingsOf(w.e.db.readRound(W)!.rows[0]!)[0]!
    expect(reported).toMatchObject({ memoryScope: W, baselineTarget: { file: 'CLAUDE.md' } })
    // CLAUDE.md 删掉了；这一轮账本表暂时给不出修订号，没有清
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    const table = w.e.pending as unknown as { revision?: (key: string) => Promise<string | undefined> }
    const revision = table.revision
    table.revision = undefined
    await w.scan(ws(W), m)
    table.revision = revision
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry!.id])
    // 这一轮的批结论里塞进一条说 mem_w 是全局副本、对着 CLAUDE.md 那条规则的发现（库是外部可写的）
    const [row] = w.e.db.readRound(W)!.rows
    w.e.db.write(W, { ...row!, result: withFindings(row!, [{ ...reported, memoryScope: 'global' }]) })
    await w.scan(ws(W), m)
    expect(m.calls).toHaveLength(2)
    expect((await w.ruleEntries()).map(d => [d.id, d.workspaces])).toEqual([[entry!.id, [W]]])
  })
})

describe('对规则条的矛盾按冲突裁决', () => {
  it('memory_confirm 裁 keep-right 删掉记忆、撤销恢复；裁并成版本退回；例外只能忽略', async () => {
    const { w, W, entry } = await projectWorld()
    const ctx = { workspacePath: W }
    expect(await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict: 'as-versions', current: 'mem_w' }, ctx, confirmDeps(w))).toMatchObject({ kind: 'error', code: 'invalid-args' })
    const deps = confirmDeps(w)
    expect(await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict: 'keep-right' }, ctx, deps)).toMatchObject({ kind: 'resolved' })
    expect((await w.e.store.get('mem_w', ws(W)))?.status).toBe('deleted')
    w.e.clock.now += 1000
    expect(await executeUndo({ decisionId: entry.id }, ctx, { ...deps, ignores: { unignoreIfSame: async () => false }, now: () => w.e.clock.now })).toMatchObject({ kind: 'undone' })
    expect((await w.e.store.get('mem_w', ws(W)))?.status).toBe('active')
    expect((await w.e.decisions.get(entry.id))?.kind).toBe('rule-conflict')

    for (const verdict of ['keep-left', 'not-conflict', 'exception', 'dismiss'] as const) {
      const { w: v, W: VW, entry: e } = await projectWorld()
      expect(await executeConfirm({ action: 'resolve', decisionId: e.id, verdict }, { workspacePath: VW }, confirmDeps(v)), verdict).toMatchObject({ kind: 'resolved' })
      expect((await v.e.store.get('mem_w', ws(VW)))?.status).toBe('active')
    }

    const x = await world()
    const XW = await x.project('w')
    x.layers[XW] = [x.file(XW, '统一用 pnpm')]
    await x.put({ id: 'mem_w', scope: 'workspace', workspacePath: XW, content: '脚本目录用 npm' })
    await x.scan(ws(XW), ruleModel([{ type: 'exception', id: 'mem_w', rule: '统一用 pnpm' }]))
    const [exception] = await x.ruleEntries()
    expect(await executeConfirm({ action: 'resolve', decisionId: exception!.id, verdict: 'keep-right' }, { workspacePath: XW }, confirmDeps(x))).toMatchObject({ kind: 'error', code: 'invalid-args' })
    expect(await executeConfirm({ action: 'resolve', decisionId: exception!.id, verdict: 'dismiss' }, { workspacePath: XW }, confirmDeps(x))).toMatchObject({ kind: 'resolved' })
  })
})

/** 账本目录里每个条目文件都能按 schema 读出来（读不出的条目文件数为 0）。 */
async function unreadableEntryFiles(w: World): Promise<number> {
  const files = (await readdir(w.pendingDir!)).filter(f => f.endsWith('.json'))
  return files.length - (await w.e.decisions.list()).length - (await w.e.decisions.listSettled()).length
}

/** 改写账本目录里一条条目的文件，返回改写后的原文。 */
async function tamperEntry(w: World, id: string, fn: (raw: Record<string, unknown>) => Record<string, unknown>): Promise<{ path: string; text: string }> {
  const name = (await readdir(w.pendingDir!)).find(f => f.endsWith('.json') && f.includes(id))!
  const path = join(w.pendingDir!, name)
  const text = JSON.stringify(fn(JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>))
  await writeFile(path, text)
  return { path, text }
}

describe('账本里手改坏了的条目', () => {
  it.each([['空字符串', ''], ['未知项目的占位', '(未知项目)'], ['相对路径', 'foo']] as const)('目标层改成%s：全库体检后原文件原样还在，条目不显示', async (_, layer) => {
    const w = await world({ sidecar: true })
    await w.project('w')
    w.layers.global = [w.file('global', '注释用英文')]
    await w.put({ id: 'mem_g', content: '注释用中文' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_g', rule: '注释用英文' }])
    await w.scan(GLOBAL, m)
    const [entry] = await w.ruleEntries()
    const tampered = await tamperEntry(w, entry!.id, raw => ({ ...raw, baselineTarget: { ...(raw.baselineTarget as object), layer } }))
    m.findings = []
    await w.scan('checkup', m)
    expect(await readFile(tampered.path, 'utf8')).toBe(tampered.text)
    expect((await w.e.decisions.list()).map(d => d.id)).not.toContain(entry!.id)
  })
})

describe('账本里带规则目标、种类却不是对规则条的条目', () => {
  /** 正常扫描挂出一条全局记忆对全局层规则的条目，返回它和账本文件。 */
  async function ruleWorld() {
    const w = await world({ sidecar: true })
    w.layers.global = [w.file('global', '注释用英文')]
    await w.put({ id: 'mem_g', content: '注释用中文' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_g', rule: '注释用英文' }])
    await w.scan(GLOBAL, m)
    const [entry] = await w.ruleEntries()
    return { w, m, entry: entry! }
  }

  it.each([['改成冲突', 'conflict'], ['删掉', undefined]] as const)('种类%s、作用域删掉：读账本时跳过，原文件原样还在，健康检查照常', async (_, kind) => {
    const { w, entry } = await ruleWorld()
    const tampered = await tamperEntry(w, entry.id, ({ kind: _k, workspaces: _w, ...raw }) => (kind === undefined ? raw : { ...raw, kind }))
    await healthOf(w, GLOBAL)
    expect((await w.e.decisions.list()).map(d => d.id)).not.toContain(entry.id)
    expect(await readFile(tampered.path, 'utf8')).toBe(tampered.text)
  })

  it('种类改成冲突、目标层改成空字符串：按记忆 id 清理之后原文件原样还在', async () => {
    const { w, entry } = await ruleWorld()
    const tampered = await tamperEntry(w, entry.id, raw => ({ ...raw, kind: 'conflict', baselineTarget: { ...(raw.baselineTarget as object), layer: '' } }))
    await w.e.decisions.removeByMemoryIds(['mem_g'])
    expect(await readFile(tampered.path, 'utf8')).toBe(tampered.text)
  })
})

describe('批缓存里结构坏了的规则条发现', () => {
  it.each([
    ['发现改成两个成员', (f: Record<string, unknown>) => ({ ...f, memoryIds: ['mem_w', 'mem_x'] })],
    ['发现删掉了出处描述', ({ baselineRef: _, ...f }: Record<string, unknown>) => f],
    ['发现的记忆作用域改成相对路径、规则层改成全局', (f: Record<string, unknown>) => ({ ...f, memoryScope: 'projects/w', baselineTarget: { ...(f.baselineTarget as object), layer: 'global' } })],
    ['同一行里一条合格的发现、一条删掉了出处描述的规则条发现', ({ baselineRef: _, ...f }: Record<string, unknown>) => [
      { type: 'unclear', layer: 'semantic', severity: 'info', memoryIds: ['mem_x'], summary: '说法含糊', suggestedAction: '补充' }, f,
    ]],
  ] as const)('%s：这一批重新调用模型，不写出读不了的条目，原有的未决条目不被清掉', async (_, tamper) => {
    const w = await world({ sidecar: true })
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
    await w.put({ id: 'mem_x', scope: 'workspace', workspacePath: W, content: '缩进两格' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
    await w.scan(ws(W), m)
    const [entry] = await w.ruleEntries()
    const reported = findingsOf(w.e.db.readRound(W)!.rows[0]!)[0]!
    expect(reported).toMatchObject({ memoryIds: ['mem_w'], baselineRef: expect.any(String) })
    // 记忆改过，这一轮没再报；账本表这一轮给不出修订号，旧条目留着，批结论记下了这一版记忆
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录还是用 yarn' })
    m.findings = []
    const revision = w.pendingTable!.revision
    w.pendingTable!.revision = undefined
    await w.scan(ws(W), m)
    w.pendingTable!.revision = revision
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry!.id])
    // 库是外部可写的：这一批的结论换成结构不对的发现
    const [row] = w.e.db.readRound(W)!.rows
    w.e.db.write(W, { ...row!, result: withFindings(row!, [tamper(reported)].flat()) })
    m.findings = [{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }]
    const calls = m.calls.length
    await w.scan(ws(W), m)
    expect(m.calls.length).toBe(calls + 1)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry!.id])
    expect(await unreadableEntryFiles(w)).toBe(0)
  })
})

describe('同一批里有一条身份不明的规则条发现', () => {
  /**
   * W 的指令文件里有规则甲「统一用 pnpm」、乙「缩进两格」；mem_w 对甲挂过一条。change 之后再查一轮、没再报，
   * 账本表这一轮给不出修订号，甲的旧条目留着；返回这一轮的批结论行和第一轮那条发现的样子。
   */
  async function staleWorld(files: (w: World, W: string) => LayeredFile[], change: (w: World, W: string) => Promise<void>) {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = files(w, W)
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
    await w.scan(ws(W), m)
    const [entry] = await w.ruleEntries()
    const reported = findingsOf(w.e.db.readRound(W)!.rows[0]!)[0]!
    await change(w, W)
    m.findings = []
    const table = w.e.pending as unknown as { revision?: (key: string) => Promise<string | undefined> }
    const revision = table.revision
    table.revision = undefined
    await w.scan(ws(W), m)
    table.revision = revision
    expect(m.calls).toHaveLength(2)
    expect((await w.ruleEntries()).map(d => d.id)).toEqual([entry!.id])
    return { w, W, m, entry: entry!, reported, row: w.e.db.readRound(W)!.rows[0]! }
  }
  /** 对乙那条规则、说 mem_w 是全局副本的发现（预读里 mem_w 是 W 的那一份）。 */
  const unknownOn = (reported: Record<string, unknown>, W: string, file: string) => ({
    ...reported, memoryScope: 'global', baselineRef: `${file}：缩进两格`,
    baselineTarget: { layer: W, file, ruleId: ruleId('缩进两格'), path: join(W, file) },
  })

  it('甲的旧条目本可按「记忆改过、一起检查过、没再报」清掉：这一批不算可靠的证据，甲不清', async () => {
    const { w, W, m, entry, reported, row } = await staleWorld(
      (w, W) => [w.file(W, '统一用 pnpm\n\n缩进两格')],
      async (w, W) => { await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录还是用 yarn' }) },
    )
    w.e.db.write(W, { ...row, result: withFindings(row, [unknownOn(reported, W, 'AGENTS.md')]) })
    await w.scan(ws(W), m)
    expect(m.calls).toHaveLength(2)
    expect((await w.ruleEntries()).map(d => d.id)).toContain(entry.id)
  })

  it('甲的旧条目在去重掉的文件上、本可由留下的那一份作证清掉：这一批不算可靠的证据，甲不清', async () => {
    const { w, W, m, entry, reported, row } = await staleWorld(
      (w, W) => [w.file(W, '统一用 pnpm\n\n缩进两格', { file: 'CLAUDE.md' })],
      async (w, W) => { w.layers[W] = [w.file(W, '统一用 pnpm\n\n缩进两格'), w.file(W, '统一用 pnpm\n\n缩进两格', { file: 'CLAUDE.md', keeper: 'AGENTS.md' })] },
    )
    expect(entry.baselineTarget!.file).toBe('CLAUDE.md')
    w.e.db.write(W, { ...row, result: withFindings(row, [unknownOn(reported, W, 'AGENTS.md')]) })
    await w.scan(ws(W), m)
    expect(m.calls).toHaveLength(2)
    expect((await w.ruleEntries()).map(d => d.id)).toContain(entry.id)
  })
})

describe('上一版提示词写下的批结果', () => {
  /** 全局三条大记忆各成一批；mem_b2 那一批的行改写成上一版写下的样子（键没有版本前缀），结论里有一条关于 mem_b2 的发现。 */
  async function withOldRow() {
    const w = await world()
    for (const id of ['mem_b1', 'mem_b2', 'mem_b3']) await w.e.store.put(bigRecord({ id, createdAt: Number(id.at(-1)) }))
    const m = stubModel({ findings: [{ type: 'unclear', ids: ['mem_b2'] }] })
    await w.scan(GLOBAL, m)
    const row = w.e.db.readRound('global')!.rows.find(r => r.members?.some(([c]) => c.includes('"mem_b2"')))!
    const old = row.key.slice(semanticKeyPrefix(SEMANTIC_PROMPT_VERSION).length)
    w.e.db.write('global', { ...row, key: old })
    w.e.db.prune('global', new Set(w.e.db.readRound('global')!.rows.map(r => r.key).filter(k => k !== row.key)), 0)
    expect(w.e.db.readRound('global')!.rows.map(r => r.key)).toContain(old)
    return { w, m }
  }
  const summariesOf = async (w: World) => (await w.e.view(GLOBAL))!.findings.filter(f => f.memoryIds.includes('mem_b2')).map(f => f.type)

  it('这一轮到了 token 上限、那一批没发出：旧版的行不沿用', async () => {
    const { w, m } = await withOldRow()
    const b1 = (await w.e.store.get('mem_b1', GLOBAL))!
    await w.e.store.put({ ...b1, content: `${b1.content}改` })
    w.e.tokenCap.value = 1
    const from = m.calls.length
    await w.scan(GLOBAL, m)
    expect(m.calls.slice(from).map(c => c[0])).toEqual(['mem_b1'])
    expect(await summariesOf(w)).toEqual([])
  })

  it('这一轮范围没读全：旧版的行不沿用', async () => {
    const { w, m } = await withOldRow()
    await w.e.store.hardDelete((await w.e.store.get('mem_b2', GLOBAL))!)
    writeFileSync(join(w.e.memoryRoot, 'global', '.archive'), '')
    await w.scan(GLOBAL, m)
    expect(await summariesOf(w)).toEqual([])
  })
})


it.each(['conflict', 'exception'] as const)('项目标记变成相对路径后，新的%s规则发现不写入读不出的账本文件', async type => {
  const w = await world({ sidecar: true })
  const W = await w.project('w')
  await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '注释用中文' })
  w.layers.global = [w.file('global', '注释用英文')]
  await mkdir(w.pendingDir!, { recursive: true })
  await writeFile(join(w.e.memoryRoot, workspaceDirName(W), '.workspace'), 'projects/w')
  const m = ruleModel([{ type, id: 'mem_w', rule: '注释用英文' }])
  await w.scan('checkup', m)
  expect(m.calls.flat()).toContain('mem_w')
  expect(await unreadableEntryFiles(w)).toBe(0)
  expect((await readdir(w.pendingDir!)).filter(f => f.endsWith('.json'))).toEqual([])
  expect(await w.ruleEntries()).toEqual([])
})

it('结构不合格的规则条发现记进这一轮的跳过，同一配对已挂的条目这一轮不清', async () => {
  const w = await world()
  const W = await w.project('w')
  w.layers[W] = [w.file(W, '统一用 pnpm')]
  await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
  const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
  await w.scan(ws(W), m)
  expect(await w.cells()).toEqual([`mem_w ${W} ${W}`])
  // 记忆改了字、这一轮一起检查过：没被跳过的话，这一条按「一起检查过、没有再报」清掉
  await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录和脚本都用 yarn' })
  w.layers[W] = [w.file(W, '统一用 pnpm', { path: 'AGENTS.md' })]
  await w.scan(ws(W), m)
  expect(m.calls.at(-1)).toContain('mem_w')
  expect(await w.cells()).toEqual([`mem_w ${W} ${W}`])
})
