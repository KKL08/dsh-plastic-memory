import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkupEnv, CHECKUP_NOW, type CheckupEnv } from './helpers/checkup-env.ts'
import { sidecarSchemas } from './helpers/sidecar-schemas.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { PendingDecisionsStore } from '../src/governance/decisions.ts'
import { layeredInstructions, withRenderedInstructions, type LayeredFile } from './helpers/instructions.ts'
import { record } from './helpers/record.ts'
import { ruleBasisFor, type InstructionFiles } from '../src/governance/instructions.ts'
import { exceptionWorld, ruleEntryOf, settledAs } from './helpers/rule-exception-world.ts'
import { scanContentFingerprint } from '../src/governance/changeset.ts'
import type { PendingDecision } from '../src/governance/schema.ts'
import type { SemanticLlm } from '../src/governance/semantic-scan.ts'
import type { ScanInput, ScanToolResult } from '../src/tools/scan.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { scopeKey, type Scope } from '../src/scope.ts'
import { executeScan } from '../src/tools/scan.ts'
import { checkupStep } from '../src/tools/dreams-checkup.ts'
import { runCheckup, type CheckupRunDeps } from '../src/gui/checkup-run.ts'
import { fakeExec } from './helpers/exec.ts'
import { SEMANTIC_PROMPT_VERSION } from '../src/governance/semantic-scan.ts'
import { coverageText } from '../src/governance/scope-health.ts'
import { checkupEn, checkupZh } from '../client/locales/checkup.ts'

// 体检里的规则条路由：每批带哪些规则、什么时候退回全带、清账按这一批实际带出的认

const GLOBAL: Scope = { kind: 'global' }
const ws = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })

/** 和测试主题都不沾边的填充规则：每条约 1200 字节，二十条就超过路由阈值。 */
function filler(count: number): string {
  return Array.from({ length: count }, (_, i) => `${'〇'.repeat(400)}${String.fromCharCode(0x4e00 + i)}`).join('\n\n')
}

interface RuleFinding { type: 'conflict' | 'exception' | 'redundancy'; id: string; rule: string }

/** 模型桩：记下每次调用带出的规则文字；记忆 id 在这一批里、规则文字（子串）在规则段里才报。 */
interface RuleModel extends SemanticLlm {
  findings: RuleFinding[]
  /** 每次调用：发出的记忆 id 和带出的规则文字。 */
  calls: Array<{ ids: string[]; rules: string[]; user: string }>
  fail: boolean
}

function ruleModel(findings: RuleFinding[] = []): RuleModel {
  const m: RuleModel = {
    provider: 'stub', model: 'model-a', findings, calls: [], fail: false,
    complete: async (input) => {
      if (input.system.includes('多个项目（workspace）')) return '{"duplicates":[]}'
      const ids = [...input.user.matchAll(/^- id=(\S+)/gm)].map(x => x[1]!)
      const rules = [...input.user.matchAll(/^- rule=(R\d+) (.*)$/gm)].map(x => ({ id: x[1]!, text: x[2]! }))
      m.calls.push({ ids, rules: rules.map(r => r.text), user: input.user })
      if (m.fail) return '不是 JSON'
      const out = m.findings.flatMap((f) => {
        const rule = rules.find(r => r.text.includes(f.rule))
        return ids.includes(f.id) && rule !== undefined ? [{ type: f.type, memoryIds: [f.id], summary: '和规则不一致', suggestedAction: '处理', rule: rule.id }] : []
      })
      return JSON.stringify({ findings: out })
    },
  }
  return m
}

interface World {
  e: CheckupEnv
  home: string
  layers: Record<string, LayeredFile[] | 'unavailable'>
  project(name: string): Promise<string>
  file(layer: string, text: string, extra?: Partial<LayeredFile>): LayeredFile
  scan(scope: Scope | 'checkup', llm: SemanticLlm, extra?: Partial<ScanInput>): Promise<ScanToolResult>
  ruleEntries(): Promise<PendingDecision[]>
  put(partial: Partial<MemoryRecord> & { id: string }): Promise<MemoryRecord>
  pendingDir?: string
}

const opened: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of opened.splice(0)) await close()
})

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
  opened.push(() => e.close())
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
    ...(sidecar !== undefined ? { pendingDir: join(e.root, 'sidecar', '.state', 'pending') } : {}),
    project: async (name) => {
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
    put: async (partial) => {
      const r = record({ name: partial.id, summary: '', updatedAt: CHECKUP_NOW + ++tick, ...partial })
      await e.store.put(r, r.scope === 'workspace' ? ws(r.workspacePath!) : GLOBAL)
      return r
    },
  }
}

/** 一个项目 W：指令文件里「统一用 pnpm」加一批无关的长规则（超过路由阈值），项目记忆 mem_w 和「统一用 pnpm」矛盾、已经挂上。 */
async function routedProject(extra: string[] = []) {
  const w = await world()
  const W = await w.project('w')
  w.layers[W] = [w.file(W, ['统一用 pnpm', ...extra, filler(20)].join('\n\n'))]
  await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn 管理，不用 pnpm' })
  const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
  await w.scan(ws(W), m)
  const [entry] = await w.ruleEntries()
  expect(entry).toMatchObject({ kind: 'rule-conflict', workspaces: [W] })
  return { w, W, m, entry: entry! }
}

describe('体检按批带规则', () => {
  it('规则多的时候，每批只带和这一批记忆相关的规则；规则少的时候照旧全带', async () => {
    const { m } = await routedProject()
    expect(m.calls.at(-1)!.rules).toEqual(['统一用 pnpm'])

    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '统一用 pnpm\n\n缩进两格')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
    const small = ruleModel()
    await w.scan(ws(W), small)
    expect(small.calls.at(-1)!.rules).toEqual(['统一用 pnpm', '缩进两格'])
  })
})

describe('一批为空的两种情形', () => {
  it('文件里本来没有规则，换成一批和记忆无关的规则：提示词多了「没有挑出」的说明，不命中上次的结论', async () => {
    const w = await world()
    w.layers.global = [w.file('global', '# 只有标题')]
    await w.put({ id: 'mem_g', content: '前端目录用 pnpm' })
    const m = ruleModel()
    await w.scan(GLOBAL, m)
    w.layers.global = [w.file('global', filler(20))]
    await w.scan(GLOBAL, m)
    expect(m.calls).toHaveLength(2)
    expect(m.calls[1]!.user).toContain('这一批没有挑出相关的规则条')
  })
})

describe('退回全带', () => {
  it('账本里有一个读不出的条目文件：必带算不出来，整轮全带，记一条日志', async () => {
    const w = await world({ sidecar: true })
    const W = await w.project('w')
    w.layers[W] = [w.file(W, `统一用 pnpm\n\n${filler(20)}`)]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 pnpm' })
    await mkdir(w.pendingDir!, { recursive: true })
    await writeFile(join(w.pendingDir!, 'pd_broken.json'), '{ 不是 JSON')
    expect((await w.e.decisions.listAllChecked()).isComplete).toBe(false)
    const m = ruleModel()
    const before = w.e.logs.length
    await w.scan(ws(W), m)
    expect(m.calls.at(-1)!.rules).toHaveLength(21)
    expect(w.e.logs.slice(before).filter(l => l.includes('规则条这次全带'))).toHaveLength(1)
  })

  it('账本读取抛错、体检结果库读不出：同样整轮全带', async () => {
    const { w, W } = await routedProject()
    const list = w.e.decisions.listAllChecked.bind(w.e.decisions)
    w.e.decisions.listAllChecked = async () => { throw new Error('账本读不了') }
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录也用 pnpm 了' })
    const m = ruleModel()
    await w.scan(ws(W), m)
    expect(m.calls.at(-1)!.rules).toHaveLength(21)
    w.e.decisions.listAllChecked = list
    const readRound = w.e.db.readRound.bind(w.e.db)
    w.e.db.readRound = () => undefined
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录还是用 pnpm' })
    await w.scan(ws(W), m)
    expect(m.calls.at(-1)!.rules).toHaveLength(21)
    w.e.db.readRound = readRound
  })
})

/** 全局几条大记忆各成一批；全局层规则里有一条常规规则、一批无关的长规则，longRule 给出时再加一条单条就超过上限的规则。 */
async function twoBatches(opts: { longRule?: string; ids?: string[] } = {}) {
  const w = await world()
  w.layers.global = [w.file('global', ['统一用 pnpm', ...(opts.longRule !== undefined ? [opts.longRule] : []), filler(20)].join('\n\n'))]
  for (const [i, id] of (opts.ids ?? ['mem_b1', 'mem_b2']).entries()) {
    await w.e.store.put(record({ id, name: id, summary: '', content: `${id}：${'记'.repeat(27_000)}`, createdAt: i + 1 }))
  }
  return { w, m: ruleModel() }
}

it('两条规则单独装得下、同批挤掉一条时，自身都算查过，零调用仍报截断', async () => {
  const w = await world()
  w.layers.global = [w.file('global', `apple ${'x'.repeat(36_000)}\n\norange ${'y'.repeat(36_000)}`)]
  await w.put({ id: 'mem_a', content: 'apple' })
  await w.put({ id: 'mem_b', content: 'orange' })
  await w.put({ id: 'mem_pad', content: '垫'.repeat(51_000) })
  const m = ruleModel()
  for (let i = 0; i < 2; i++) {
    const result = await w.scan(GLOBAL, m)
    expect(m.calls).toHaveLength(2)
    expect(m.calls.find(c => c.ids.includes('mem_a'))!.rules).toHaveLength(1)
    expect(result.kind === 'single' && result.rounds![0]!.coverage).toMatchObject({
      baseline: 'truncated', checkedNow: i === 0 ? 3 : 0, never: 0, changed: 0, awaiting: 0, stopped: 'done',
    })
    expect(result.kind === 'single' && result.notes.map(n => n.code)).toContain('baseline-truncated')
  }
})

describe('全部重查做完之前不路由', () => {
  it('那一次全带；被上限打断后下一次普通体检仍全带、已查完的批命中、不重记水位；全部查完后的下一次恢复路由', async () => {
    const { w, m } = await twoBatches({ ids: ['mem_b1', 'mem_b2', 'mem_b3'] })
    w.e.tokenCap.value = 1
    await w.scan(GLOBAL, m, { isFullRecheck: true })
    expect(m.calls.map(c => [c.ids[0], c.rules.length])).toEqual([['mem_b1', 21]])
    const mark = w.e.db.readRound('global')!.recheckBefore
    expect(mark).toBeGreaterThan(0)

    await w.scan(GLOBAL, m)
    expect(m.calls.slice(1).map(c => [c.ids[0], c.rules.length])).toEqual([['mem_b2', 21]])
    expect(w.e.db.readRound('global')!.recheckBefore).toBe(mark)

    await w.scan(GLOBAL, m)
    expect(m.calls.slice(2).map(c => [c.ids[0], c.rules.length])).toEqual([['mem_b3', 21]])

    w.e.tokenCap.value = undefined
    await w.scan(GLOBAL, m)
    // 全带行已经覆盖路由所需的全部规则。改动一条后只重发它，验证已经恢复路由。
    expect(m.calls).toHaveLength(3)
    expect(w.e.db.readRound('global')!.recheckBefore).toBe(0)
    const b1 = (await w.e.store.get('mem_b1', GLOBAL))!
    await w.e.store.put({ ...b1, content: `${b1.content}改` })
    await w.scan(GLOBAL, m)
    expect(m.calls.slice(3).map(c => [c.ids[0], c.rules.length])).toEqual([['mem_b1', 0]])
    expect(m.calls.at(-1)!.user).toContain('这一批没有挑出相关的规则条')
  })

  it('全部重查做完后恢复路由，挑出的正好是全部规则：最终输入和全带一样，命中、不重发', async () => {
    const w = await world()
    w.layers.global = [w.file('global', `统一用 pnpm\n\n${filler(20)}`)]
    // 「〇〇」和每条填充规则都有共同词（同分取齐，全部入选），「pnpm」挑出剩下那条
    await w.put({ id: 'mem_g', content: '〇〇 pnpm' })
    const m = ruleModel()
    await w.scan(GLOBAL, m, { isFullRecheck: true })
    expect(m.calls.map(c => c.rules.length)).toEqual([21])
    await w.scan(GLOBAL, m)
    expect(m.calls).toHaveLength(1)
  })

  it('没有重查水位时不预先按全带装各批；有水位时才按全带算一遍', async () => {
    const { w, m } = await twoBatches()
    const inner = w.e.deps.instructions
    let compatReads = 0
    // 全带的规则段由读取器准备好放在 prompt 上：读它就是在按全带装
    w.e.deps.instructions = Object.assign(async (scope: Scope) => {
      const files = await inner(scope)
      if (files.kind !== 'found') return files
      const { prompt, ...rest } = files
      return Object.defineProperty({ ...rest }, 'prompt', { get: () => { compatReads++; return prompt }, enumerable: true }) as InstructionFiles
    }, { readRendered: inner.readRendered })
    await w.scan(GLOBAL, m)
    expect(m.calls.map(c => c.rules.length)).toEqual([0, 0])
    expect(compatReads).toBe(0)
    w.e.tokenCap.value = 1
    await w.scan(GLOBAL, m, { isFullRecheck: true })
    expect(compatReads).toBeGreaterThan(0)
  })

  it('水位记不下来时那一次照样全带', async () => {
    const { w, m } = await twoBatches()
    w.e.db.markRecheck = () => false
    await w.scan(GLOBAL, m, { isFullRecheck: true })
    expect(m.calls.map(c => c.rules.length)).toEqual([21, 21])
  })

  it('规则长期超过上限时，必查做完就清水位，恢复路由后改一条只按路由重查它', async () => {
    // 这条超长规则和两条记忆都有共同词：入选了却装不下，路由时覆盖照样只查了一部分，但不挡清水位
    const { w, m } = await twoBatches({ longRule: `记记 ${'x'.repeat(70_000)}` })
    w.e.tokenCap.value = 1
    await w.scan(GLOBAL, m, { isFullRecheck: true })
    expect(w.e.db.readRound('global')!.recheckBefore).toBeGreaterThan(0)
    await w.scan(GLOBAL, m)
    expect(w.e.db.readRound('global')!.recheckBefore).toBe(0)
    expect(m.calls.map(c => c.ids[0])).toEqual(['mem_b1', 'mem_b2'])
    w.e.tokenCap.value = undefined
    const r = await w.scan(GLOBAL, m)
    // 超长规则入选却装不下。自身检查已经有证据，零调用时仍要报截断。
    expect(m.calls.slice(2)).toEqual([])
    expect(r.kind === 'single' && r.rounds![0]!.coverage.baseline).toBe('truncated')
    expect(w.e.db.readRound('global')!.recheckBefore).toBe(0)
    // 按全带会多发前面的规则；改成一条匹配记忆但仍被超长规则挡住的新规则，只有路由能带出来。
    w.layers.global = [w.file('global', `统一用 pnpm\n\n记记 ${'x'.repeat(70_000)}\n\n记记缩进\n\n${filler(20)}`)]
    await w.scan(GLOBAL, m)
    expect(m.calls.slice(2).map(c => c.rules)).toEqual([['记记缩进'], ['记记缩进']])
    await w.scan(GLOBAL, m)
    expect(m.calls).toHaveLength(4)
    // 水位已清，改动只触发路由选中的规则。
    const b1 = (await w.e.store.get('mem_b1', GLOBAL))!
    await w.e.store.put({ ...b1, content: `${b1.content}改` })
    await w.scan(GLOBAL, m)
    expect(m.calls.slice(4).map(c => [c.ids[0], c.rules])).toEqual([['mem_b1', ['记记缩进']]])
  })
})

describe('清账按这一批实际带出的认', () => {
  it('项目轮把全局记忆交给全局轮后，改全局规则只重发全局轮，项目照常清旧账', async () => {
    const { w, W, m } = await routedProject()
    await w.put({ id: 'mem_global', content: '全'.repeat(51_000), summary: '', source: undefined })
    w.layers.global = [w.file('global', '全全规则')]
    await w.scan('checkup', m)
    expect(await w.ruleEntries()).toHaveLength(1)
    const from = m.calls.length
    w.layers.global = [w.file('global', '全全新规则')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 pnpm' })
    m.findings = []
    const result = await w.scan('checkup', m)
    expect(m.calls.slice(from).map(c => c.ids).sort()).toEqual([['mem_global'], ['mem_w']])
    expect(result.kind === 'checkup' && result.rounds!.find(x => x.scope.kind === 'workspace')).toMatchObject({
      closing: 'complete', coverage: { total: 2, globalTotal: 1, checkedNow: 1, never: 0, changed: 0, awaiting: 0 },
    })
    expect(await w.ruleEntries()).toEqual([])
    w.layers.global = [w.file('global', '全全又改')]
    await w.scan('checkup', m)
    expect(m.calls.slice(from + 2).map(c => c.ids)).toEqual([['mem_global']])
  })

  it('项目轮自己查过的全局记忆，只改全局层规则不重发它', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '本项目采用两格缩进')]
    w.layers.global = [w.file('global', '全局指令')]
    await w.put({ id: 'mem_global', content: '全'.repeat(27_000) })
    await w.put({ id: 'mem_local', content: '本'.repeat(27_000), scope: 'workspace', workspacePath: W })
    const m = ruleModel()
    await w.scan(ws(W), m)
    expect(m.calls.flatMap(c => c.ids).sort()).toEqual(['mem_global', 'mem_local'])
    w.layers.global = [w.file('global', '改过的全局指令')]
    await w.scan(ws(W), m)
    expect(m.calls.slice(2).map(c => c.ids)).toEqual([['mem_local']])
  })

  it('已挂账的规则必带：记忆改得和规则毫无共同词、模型没再报 → 清；模型又报 → 留', async () => {
    const { w, W, m } = await routedProject()
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
    await w.scan(ws(W), m)
    expect(m.calls.at(-1)!.rules).toEqual(['统一用 pnpm'])
    expect((await w.ruleEntries()).map(e => e.id)).toHaveLength(1)

    const again = await routedProject()
    await again.w.put({ id: 'mem_w', scope: 'workspace', workspacePath: again.W, content: '前端目录用 yarn' })
    again.m.findings = []
    await again.w.scan(ws(again.W), again.m)
    expect(again.m.calls.at(-1)!.rules).toEqual(['统一用 pnpm'])
    expect(await again.w.ruleEntries()).toEqual([])
  })

  it('读全的文件里规则没了就清，和这一轮带出了什么无关；别的批没查完时不清（整轮门）', async () => {
    const { w, W, m } = await routedProject()
    w.layers[W] = [w.file(W, `统一用 yarn\n\n${filler(20)}`)]
    await w.scan(ws(W), m)
    expect(await w.ruleEntries()).toEqual([])

    const cut = await routedProject()
    for (const [i, id] of ['mem_x1', 'mem_x2'].entries()) {
      await cut.w.put({ id, scope: 'workspace', workspacePath: cut.W, content: `${id}：${'记'.repeat(27_000)}`, createdAt: i + 10 })
    }
    cut.w.layers[cut.W] = [cut.w.file(cut.W, `统一用 yarn\n\n${filler(20)}`)]
    cut.w.e.tokenCap.value = 1
    await cut.w.scan(ws(cut.W), cut.m)
    expect((await cut.w.ruleEntries()).map(e => e.id)).toEqual([cut.entry.id])
  })

  it('目标文件变成被去重的那份、规则又不在它里面：不按「规则没了」清', async () => {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, `统一用 pnpm\n\n${filler(20)}`, { file: 'CLAUDE.md' })]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn 管理，不用 pnpm' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
    await w.scan(ws(W), m)
    const [entry] = await w.ruleEntries()
    expect(entry!.baselineTarget!.file).toBe('CLAUDE.md')
    m.findings = []
    const other = `统一用 yarn\n\n${filler(20)}`
    w.layers[W] = [w.file(W, other), w.file(W, other, { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
    await w.scan(ws(W), m)
    expect((await w.ruleEntries()).map(e => e.id)).toEqual([entry!.id])
  })

  it('目标文件被去重：留下的那一份上同一条规则和记忆一起查过才清', async () => {
    const w = await world()
    const W = await w.project('w')
    const text = `统一用 pnpm\n\n${filler(20)}`
    w.layers[W] = [w.file(W, text, { file: 'CLAUDE.md' })]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn 管理，不用 pnpm' })
    const m = ruleModel([{ type: 'conflict', id: 'mem_w', rule: '统一用 pnpm' }])
    await w.scan(ws(W), m)
    const [entry] = await w.ruleEntries()
    w.layers[W] = [w.file(W, text), w.file(W, text, { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
    m.findings = []
    await w.scan(ws(W), m)
    expect(m.calls.at(-1)!.rules).toEqual(['统一用 pnpm'])
    expect((await w.ruleEntries()).map(e => e.id)).not.toContain(entry!.id)
  })

  it('准备之后新挂的条目：它的规则这一轮没和那份副本同批带出，不清（即使别的批带出了这条规则）', async () => {
    const w = await world()
    w.layers.global = [w.file('global', `统一用 pnpm\n\n${filler(20)}`)]
    await w.put({ id: 'mem_b1', content: `${'记'.repeat(27_000)} pnpm`, createdAt: 1 })
    await w.put({ id: 'mem_b2', content: `${'记'.repeat(27_000)} pnpm 也行`, createdAt: 2 })
    const m = ruleModel([{ type: 'conflict', id: 'mem_b2', rule: '统一用 pnpm' }])
    await w.scan(GLOBAL, m)
    const [entry] = await w.ruleEntries()
    expect(entry!.memoryIds).toEqual(['mem_b2'])
    // 条目先拿掉，b2 改得和规则没有共同词；调用模型时（准备之后）条目又挂回来。b1 没变、命中，它那一批带着这条规则
    await w.e.pending.delete(entry!.id)
    await w.put({ id: 'mem_b2', content: `${'记'.repeat(27_000)} 改了`, createdAt: 2 })
    m.findings = []
    const complete = m.complete
    m.complete = async (input) => {
      await w.e.pending.put(entry!.id, entry!)
      return complete(input)
    }
    await w.scan(GLOBAL, m)
    expect(m.calls.slice(2).map(c => [c.ids[0], c.rules])).toEqual([['mem_b2', []]])
    expect((await w.ruleEntries()).map(e => e.id)).toEqual([entry!.id])
  })

  it('命中的批（这次没重发）也是一起查过的证据', async () => {
    const { w, W, m, entry } = await routedProject()
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn' })
    m.findings = []
    // 这一轮账本给不出修订号，没清；批结论记下了
    const table = w.e.pending as unknown as { revision?: (key: string) => Promise<string | undefined> }
    const revision = table.revision
    table.revision = undefined
    await w.scan(ws(W), m)
    table.revision = revision
    expect((await w.ruleEntries()).map(e => e.id)).toEqual([entry.id])
    const calls = m.calls.length
    await w.scan(ws(W), m)
    expect(m.calls).toHaveLength(calls)
    expect(await w.ruleEntries()).toEqual([])
  })

  it('这一轮再报时撞上认领被跳过的配对不清；进锁前条目被改过不清', async () => {
    const { w, W, m, entry } = await routedProject()
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: '前端目录用 yarn，还是不用 pnpm' })
    const claim = w.e.pending.claim.bind(w.e.pending)
    let isUsed = false
    w.e.pending.claim = async (key) => {
      if (!isUsed && key.startsWith('pair_')) { isUsed = true; return undefined }
      return claim(key)
    }
    await w.scan(ws(W), m)
    w.e.pending.claim = claim
    expect((await w.ruleEntries()).map(e => e.id)).toEqual([entry.id])

    const next = await routedProject()
    await next.w.put({ id: 'mem_w', scope: 'workspace', workspacePath: next.W, content: '前端目录用 yarn' })
    next.m.findings = []
    const nextClaim = next.w.e.pending.claim.bind(next.w.e.pending)
    next.w.e.pending.claim = async (key) => {
      if (key === next.entry.id) await next.w.e.pending.put(key, structuredClone((await next.w.e.pending.get(key))!))
      return nextClaim(key)
    }
    await next.w.scan(ws(next.W), next.m)
    expect((await next.w.ruleEntries()).map(e => e.id)).toEqual([next.entry.id])
  })
})

describe('库里旧发现指向的规则必带', () => {
  /** 一条项目记忆和规则「alpha 一」重复（纵向冗余，不进账本，只在批结论里）。 */
  async function redundant() {
    const w = await world()
    const W = await w.project('w')
    w.layers[W] = [w.file(W, `alpha 一\n\n${filler(20)}`)]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W, content: 'alpha bravo charlie' })
    const m = ruleModel([{ type: 'redundancy', id: 'mem_w', rule: 'alpha 一' }])
    await w.scan(ws(W), m)
    expect((await w.e.view(ws(W)))!.findings.map(f => f.type)).toEqual(['redundancy'])
    return { w, W, m }
  }
  const crowded = `alpha 一\n\n${Array.from({ length: 8 }, (_, i) => `alpha bravo charlie ${'abcdefgh'[i]}x`).join('\n\n')}\n\n${filler(20)}`

  it('别的规则改了、它被挤出前 K：那份副本没变，这条规则照样带', async () => {
    const { w, W, m } = await redundant()
    w.layers[W] = [w.file(W, crowded)]
    await w.scan(ws(W), m)
    expect(m.calls.at(-1)!.rules).toContain('alpha 一')
  })

  it('旧前缀（上一版提示词）写下的行不算必带来源', async () => {
    const { w, W, m } = await redundant()
    const [row] = w.e.db.readRound(W)!.rows
    const prefix = `semantic-v${SEMANTIC_PROMPT_VERSION}:`
    w.e.db.write(W, { ...row!, key: `semantic-v${SEMANTIC_PROMPT_VERSION - 1}:${row!.key.slice(prefix.length)}` })
    w.e.db.prune(W, new Set([`semantic-v${SEMANTIC_PROMPT_VERSION - 1}:${row!.key.slice(prefix.length)}`]), 0)
    w.layers[W] = [w.file(W, crowded)]
    await w.scan(ws(W), m)
    expect(m.calls.at(-1)!.rules).not.toContain('alpha 一')
  })
})

describe('覆盖：只查了一部分', () => {
  it('入选或必带的规则装不下：覆盖算只查了一部分、带说明；没入选的规则不算', async () => {
    const { w, W, m } = await routedProject()
    const r = await w.scan(ws(W), m)
    expect(r.kind === 'single' && r.rounds![0]!.coverage.baseline).toBe('read')
    w.layers[W] = [w.file(W, `统一用 pnpm\n\n${filler(20)}\n\n前端 ${'x'.repeat(70_000)}`)]
    const cut = await w.scan(ws(W), m)
    expect(cut.kind === 'single' && cut.rounds![0]!.coverage.baseline).toBe('truncated')
    expect(cut.kind === 'single' && cut.notes.map(n => n.code)).toContain('baseline-truncated')
  })
})

describe('只跑规则层', () => {
  it('layers 为 rule 时不调模型', async () => {
    const { w, m } = await routedProject()
    const calls = m.calls.length
    await w.scan('checkup', m, { layers: 'rule' })
    expect(m.calls).toHaveLength(calls)
  })
})

describe('覆盖文字', () => {
  it('只查了一部分时说清是没读全或超过发送上限；界面中英文对应句同样改过', () => {
    const c = { isReadComplete: true, baseline: 'truncated' as const, total: 1, checkedNow: 1, never: 0, changed: 0, awaiting: 0, oldestCheckedAt: null, stopped: 'not-reached' as const }
    expect(coverageText(c)).toContain('指令文件未读全或规则超过发送上限，只对照了其中一部分')
    expect(coverageText(c)).not.toContain('太长被截断')
    const zh = '指令文件未读全或规则超过发送上限，只对照了其中一部分'
    const en = 'Some instruction files could not be read in full, or rules exceeded the send limit; only part of the rules was compared.'
    expect(checkupZh['checkup.status.coverage.baselineTruncated']).toBe(zh)
    expect(checkupZh['checkup.result.note.baselineTruncated']).toBe(`${zh}。`)
    expect(checkupEn['checkup.status.coverage.baselineTruncated']).toBe(en)
    expect(checkupEn['checkup.result.note.baselineTruncated']).toBe(en)
  })
})

describe('不受路由影响的读取', () => {
  it('两批先后装包：读到的指令文件和每份文件的规则数组在体检前后不变', async () => {
    const w = await world()
    w.layers.global = [w.file('global', `统一用 pnpm\n\n缩进两格\n\n${filler(20)}`)]
    await w.e.store.put(record({ id: 'mem_b1', name: 'b1', summary: '', content: `pnpm ${'记'.repeat(27_000)}`, createdAt: 1 }))
    await w.e.store.put(record({ id: 'mem_b2', name: 'b2', summary: '', content: `缩进 ${'记'.repeat(27_000)}`, createdAt: 2 }))
    const inner = w.e.deps.instructions
    const seen: InstructionFiles[] = []
    w.e.deps.instructions = Object.assign(async (scope: Scope) => {
      const files = await inner(scope)
      seen.push(files)
      return files
    }, { readRendered: inner.readRendered })
    const m = ruleModel()
    let snapshot: string | undefined
    const complete = m.complete
    m.complete = async (input) => {
      snapshot ??= JSON.stringify(seen)
      return complete(input)
    }
    await w.scan(GLOBAL, m)
    expect(m.calls.map(c => c.rules)).toEqual([['统一用 pnpm'], ['缩进两格']])
    expect(JSON.stringify(seen)).toBe(snapshot)
    const [files] = seen
    expect(files!.kind === 'found' && files!.files[0]!.rules.length).toBe(22)
  })

  it('建议和草稿的依据仍拿到同一层的全部规则，包括这一轮没挑出的', async () => {
    const { w, entry } = await routedProject(['缩进两格'])
    const basis = (await ruleBasisFor(w.e.deps.instructions, { baselineTarget: entry.baselineTarget! }))!
    expect(basis.text).toContain('统一用 pnpm')
    expect(basis.text).toContain('缩进两格')
    expect(basis.text).toContain('〇'.repeat(400))
  })

  it('例外表同步：已忽略的规则例外指向一条没被任何批选中的规则，行照样产生', async () => {
    const x = await exceptionWorld()
    opened.push(() => x.close())
    const W = await x.project('w')
    x.layers[W] = [x.file(W, `注释用英文\n\n${filler(20)}`)]
    const g = await x.put({ id: 'mem_g', content: '数据库连接池默认二十' })
    const target = x.target(W, '注释用英文')
    await x.entry(ruleEntryOf('rule-exception', g, target, settledAs('dismiss')))
    const m = ruleModel()
    await x.scan(ws(W), m)
    expect(m.calls.every(c => !c.rules.includes('注释用英文'))).toBe(true)
    expect(x.rows(W)).toEqual([{ workspace: W, memoryId: g.id, memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'rule', file: 'AGENTS.md', ruleId: target.ruleId } }])
  })
})

describe('三个入口都走到按批带规则', () => {
  /** 全局层：「统一用 pnpm」加一批无关的长规则；一条全局记忆和它相关。 */
  async function globalWorld() {
    const w = await world()
    w.layers.global = [w.file('global', `统一用 pnpm\n\n${filler(20)}`)]
    await w.put({ id: 'mem_g', content: '前端目录用 pnpm' })
    return { w, m: ruleModel() }
  }
  const quiet = { info() {}, warn() {}, error() {} }

  it('agent 的 memory_scan', async () => {
    const { w, m } = await globalWorld()
    await executeScan({}, { ...w.e.deps, host: { contextOf: async () => ({ workspacePath: undefined }), llmOf: () => m } }, fakeExec())
    expect(m.calls.map(c => c.rules)).toEqual([['统一用 pnpm']])
  })

  it('界面的体检；界面的全部重查参数传到准备阶段，那一次全带', async () => {
    const { w, m } = await globalWorld()
    const deps: CheckupRunDeps = {
      scan: w.e.deps, checkups: w.e.checkups,
      views: { collectViews: async () => undefined, rewriteAll: async () => undefined } as unknown as CheckupRunDeps['views'],
      interval: () => () => {}, now: () => w.e.clock.now, log: quiet,
    }
    expect((await runCheckup({ target: GLOBAL, by: 'manual', llm: m }, deps)).kind).toBe('done')
    expect(m.calls.map(c => c.rules)).toEqual([['统一用 pnpm']])
    w.e.clock.now += 1000
    expect((await runCheckup({ target: GLOBAL, by: 'manual', llm: m, isFullRecheck: true }, deps)).kind).toBe('done')
    expect(m.calls.slice(1).map(c => c.rules.length)).toEqual([21])
  })

  it('记忆梦境里的体检一步', async () => {
    const { w, m } = await globalWorld()
    // 梦境开关全关：这里只看规则怎么选
    const dreams = { read: async () => ({ isComplete: true, settings: new Map<string, boolean>(), records: new Map(), usageRuns: [] }) }
    const step = checkupStep({ scan: { ...w.e.deps, dreams } })
    const ctx = { scope: GLOBAL, runId: 'run_1', llm: async () => m, skip: () => {}, shouldStop: () => false, addUsage: async () => {} }
    await step.run(ctx as unknown as Parameters<typeof step.run>[0])
    expect(m.calls.map(c => c.rules)).toEqual([['统一用 pnpm']])
  })
})
