import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  exceptionWorld, GLOBAL, pairEntryOf, ruleEntryOf, settledAs, worldModel, ws, type ExceptionWorld,
} from '../helpers/rule-exception-world.ts'
import { CHECKUP_NOW } from '../helpers/checkup-env.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { ScanStopped } from '../../src/tools/scan.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { canDenyAccess, canNameWithNewline } from '../helpers/platform.ts'
import { memberScanFingerprints } from '../../src/governance/checkup-plan.ts'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { scanContentFingerprint } from '../../src/governance/changeset.ts'
import { EXCEPTION_NOTES } from '../../src/governance/rule-exceptions.ts'
import { workspaceDirName } from '../../src/storage/paths.ts'
import type { RuleExceptionRow } from '../../src/storage/checkup-cache.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'

// 体检收尾在写锁内按账本和当时的证据整体重算各项目的例外行

const worlds: ExceptionWorld[] = []
afterEach(async () => { for (const w of worlds.splice(0)) await w.close() })

async function setup(opts: { rule?: string } = {}) {
  const w = await exceptionWorld()
  worlds.push(w)
  const W = await w.project('w')
  const rule = opts.rule ?? '注释用英文'
  w.layers[W] = [w.file(W, rule)]
  const g = await w.put({ id: 'mem_g', content: '注释用中文' })
  const p = await w.put({ id: 'mem_p', scope: 'workspace', workspacePath: W, content: '这个项目注释也用中文' })
  return { w, W, g, p, target: w.target(W, rule) }
}

const ruleRow = (W: string, g: MemoryRecord, ruleId: string, file = 'AGENTS.md'): RuleExceptionRow =>
  ({ workspace: W, memoryId: g.id, memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'rule', file, ruleId } })
const memoryRow = (W: string, g: MemoryRecord, p: MemoryRecord): RuleExceptionRow =>
  ({ workspace: W, memoryId: g.id, memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'memory', memoryId: p.id, fingerprint: scanContentFingerprint(p) } })

describe('模型报出的例外', () => {
  it('模型报出规则例外和横向例外：这次体检收尾同步后有行；忽略之后行还在', async () => {
    const { w, W, g, p, target } = await setup()
    const m = worldModel([{ type: 'exception', ids: ['mem_g'], rule: '注释用英文' }, { type: 'exception', ids: ['mem_g', 'mem_p'] }])
    await w.scan(ws(W), m)
    expect(w.rows(W)).toEqual(expect.arrayContaining([ruleRow(W, g, target.ruleId), memoryRow(W, g, p)]))
    expect(w.rows(W)).toHaveLength(2)
    for (const e of await w.e.decisions.list()) {
      expect((await executeConfirm({ action: 'resolve', decisionId: e.id, verdict: 'dismiss' }, { workspacePath: W }, w.confirmDeps())).kind).toBe('resolved')
    }
    await w.scan(ws(W), m)
    expect(w.rows(W)).toHaveLength(2)
  })
})

describe('覆盖：同一关系上的矛盾', () => {
  it('已忽略的规则例外之后同一关系挂出未决的矛盾，同步删行；横向的同理（矛盾条目省略种类字段）', async () => {
    const { w, W, g, p, target } = await setup()
    await w.entry(ruleEntryOf('rule-exception', g, target, settledAs('dismiss')))
    await w.entry(pairEntryOf('exception', g, p, settledAs('dismiss')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(2)
    await w.entry(ruleEntryOf('rule-conflict', g, target))
    const conflict = pairEntryOf(undefined, g, p)
    expect(conflict.kind).toBeUndefined()
    await w.entry(conflict)
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })

  it('矛盾裁成删一方、按方案处理、采纳梦境方案，以及原是矛盾的未决重要等你定：模型来源没有行；裁成不冲突、忽略、两条都留：有行', async () => {
    for (const verdict of ['keep-left', 'keep-right', 'plan-applied', 'adopt', 'pending-important'] as const) {
      const { w, W, g, p } = await setup()
      await w.entry(pairEntryOf('exception', g, p))
      await w.entry(verdict === 'pending-important'
        ? pairEntryOf('important-pending', g, p, { dreamsHold: { runId: 'r', at: 1, cause: 'locked', fromKind: 'conflict', conclusion: 'c' } })
        : pairEntryOf(undefined, g, p, settledAs(verdict)))
      await w.scan(ws(W))
      expect(w.rows(W), verdict).toEqual([])
    }
    for (const verdict of ['not-conflict', 'dismiss', 'keep-both'] as const) {
      const { w, W, g, p } = await setup()
      await w.entry(pairEntryOf('exception', g, p))
      await w.entry(pairEntryOf(undefined, g, p, settledAs(verdict)))
      await w.scan(ws(W))
      expect(w.rows(W), verdict).toEqual([memoryRow(W, g, p)])
    }
  })

  it('矛盾 → 忽略 → 例外 → 忽略 → 撤销旧矛盾 → 再报矛盾：没有行', async () => {
    const { w, W, g, target } = await setup()
    const report = (kind: 'rule-conflict' | 'rule-exception') => w.e.decisions.upsert({
      kind, memoryIds: [g.id], workspaces: ['global'], baselineRef: 'AGENTS.md', baselineTarget: target, summary: kind,
      fingerprint: conflictFingerprint([g], [target.ruleId]), memberScanFingerprints: memberScanFingerprints([g]),
    }, w.e.clock.now++)
    const conflict = (await report('rule-conflict')).entry
    await w.e.decisions.settle(conflict.id, 'dismiss', w.e.clock.now++)
    const exception = (await report('rule-exception')).entry
    expect(exception.id).not.toBe(conflict.id)
    await w.e.decisions.settle(exception.id, 'dismiss', w.e.clock.now++)
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
    await w.e.decisions.unsettle(conflict.id)
    expect((await report('rule-conflict')).entry.id).toBe(conflict.id)
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })

  it('例外 → 忽略 → 矛盾 → 撤销例外 → 再报例外，矛盾还在：没有行', async () => {
    const { w, W, g, target } = await setup()
    const exception = await w.entry(ruleEntryOf('rule-exception', g, target, { firstSeenAt: CHECKUP_NOW }))
    await w.e.decisions.settle(exception.id, 'dismiss', CHECKUP_NOW + 1)
    const conflict = await w.entry(ruleEntryOf('rule-conflict', g, target, { firstSeenAt: CHECKUP_NOW + 2 }))
    await w.e.decisions.unsettle(exception.id)
    // 再报：例外条目原地更新说明
    await w.e.pending.put(exception.id, { ...(await w.e.pending.get(exception.id))!, summary: '再报' })
    expect((await w.e.decisions.list()).map(e => e.id).sort()).toEqual([exception.id, conflict.id].sort())
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })

  it('矛盾挂账之后全局记忆被改，模型按新指纹再报例外：矛盾已失效，有行', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target))
    const changed = await w.put({ ...g, content: '注释用中文，变量名用英文' })
    await w.entry(ruleEntryOf('rule-exception', changed, target))
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([ruleRow(W, changed, target.ruleId)])
  })

  it('用户裁成的例外有同关系的矛盾时照样有行', async () => {
    const { w, W, g, p, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.entry(ruleEntryOf('rule-conflict', g, target))
    await w.entry(pairEntryOf(undefined, g, p, settledAs('exception')))
    await w.entry(pairEntryOf(undefined, g, p))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(2)
  })

  it('失效的旧用户来源和有效的新模型来源共存：写模型那一行', async () => {
    const { w, W, g, p } = await setup()
    await w.entry(pairEntryOf(undefined, { ...g, content: '旧内容' }, p, settledAs('exception')))
    await w.entry(pairEntryOf('exception', g, p))
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([memoryRow(W, g, p)])
  })
})

describe('证据：全局记忆', () => {
  it('改内容：新的冻结立刻不标，同步删行', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.notes(W, [g])).toEqual(new Map([['mem_g', EXCEPTION_NOTES.rule]]))
    const changed = await w.put({ ...g, content: '改了' })
    expect(w.notes(W, [changed]).size).toBe(0)
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })

  it('软删、物理删除各删行', async () => {
    for (const how of ['soft', 'hard'] as const) {
      const { w, W, g, target } = await setup()
      await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
      await w.scan(ws(W))
      expect(w.rows(W)).toHaveLength(1)
      if (how === 'soft') await w.e.store.softDelete(g, { at: GLOBAL })
      else await w.e.store.hardDelete(g, { at: GLOBAL })
      await w.scan(ws(W))
      expect(w.rows(W), how).toEqual([])
    }
  })

  it('标成已取代、进了归档：删行', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    await w.put({ ...g, status: 'superseded' })
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })

  it('全局作用域有一个坏文件：同步后没有行，修好后下一次同步补回', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    const broken = join(w.e.memoryRoot, 'global', 'broken.md')
    await writeFile(broken, '---\n坏的')
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
    await rm(broken)
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
  })
})

describe('证据：项目记忆', () => {
  async function withRow() {
    const s = await setup()
    await s.w.entry(pairEntryOf(undefined, s.g, s.p, settledAs('exception')))
    await s.w.scan(ws(s.W))
    expect(s.w.rows(s.W)).toEqual([memoryRow(s.W, s.g, s.p)])
    return s
  }

  it('插件删除、进归档各删行', async () => {
    const a = await withRow()
    await a.w.e.store.softDelete(a.p, { at: ws(a.W) })
    await a.w.scan(ws(a.W))
    expect(a.w.rows(a.W)).toEqual([])
    const b = await withRow()
    await b.w.put({ ...b.p, status: 'superseded' })
    await b.w.scan(ws(b.W))
    expect(b.w.rows(b.W)).toEqual([])
  })

  it('手工删掉项目记忆文件（记忆目录、身份标记都在、作用域读全）：删行', async () => {
    const { w, W, p } = await withRow()
    await w.put({ id: 'mem_q', scope: 'workspace', workspacePath: W, content: '留着一条，目录不空' })
    const dir = join(w.e.memoryRoot, workspaceDirName(W))
    const { readdir } = await import('node:fs/promises')
    const file = (await readdir(dir)).find(n => n.includes(p.id) || n.startsWith(p.name))
    expect(file).toBeDefined()
    await rm(join(dir, file!))
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })

  it('项目作用域有坏文件：没有行', async () => {
    const { w, W } = await withRow()
    await writeFile(join(w.e.memoryRoot, workspaceDirName(W), 'broken.md'), '---\n坏的')
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })

  it('项目的记忆目录整体删掉、项目文件夹还在：没有记忆行，冻结也不标', async () => {
    const { w, W, g, p, target } = await withRow()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(2)
    await rm(join(w.e.memoryRoot, workspaceDirName(W)), { recursive: true })
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([ruleRow(W, g, target.ruleId)])
    expect(w.notes(W, [g])).toEqual(new Map([['mem_g', EXCEPTION_NOTES.rule]]))
    expect(w.notes(W, [g, p]).get('mem_g')).toBe(EXCEPTION_NOTES.rule)
  })

  it.skipIf(!canDenyAccess)('全局记忆有效而项目记忆不知道（项目目录读不了）：没有行', async () => {
    const { w, W } = await withRow()
    await w.lock(join(w.e.memoryRoot, workspaceDirName(W)))
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })
})

describe('证据：有效期', () => {
  it('时钟越过项目记忆的截止时间（内容不变）：冻结立刻不标，同步删行', async () => {
    const { w, W, g } = await setup()
    const p = await w.put({ id: 'mem_p', scope: 'workspace', workspacePath: W, content: '这个项目注释也用中文', validTo: CHECKUP_NOW + 60_000 })
    await w.entry(pairEntryOf(undefined, g, p, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.notes(W, [g, p]).size).toBe(1)
    w.e.clock.now = CHECKUP_NOW + 120_000
    expect(w.notes(W, [g, p]).size).toBe(0)
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })

  it('项目记忆的生效时间在未来时没有行，生效后下一次同步有行', async () => {
    const { w, W, g } = await setup()
    const p = await w.put({ id: 'mem_p', scope: 'workspace', workspacePath: W, content: '这个项目注释也用中文', validFrom: CHECKUP_NOW + 60_000 })
    await w.entry(pairEntryOf(undefined, g, p, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
    w.e.clock.now = CHECKUP_NOW + 120_000
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([memoryRow(W, g, p)])
  })
})

describe('证据：规则一方', () => {
  it('完整读到且有这条规则：有行（含只发出一部分的、去重掉的那份）', async () => {
    const { w, W, g, target } = await setup()
    w.layers[W] = [w.file(W, `注释用英文\n\n${'长'.repeat(70_000)}`)]
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([ruleRow(W, g, target.ruleId)])
    w.layers[W] = [w.file(W, '注释用英文'), w.file(W, '注释用英文', { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(W, '注释用英文', 'CLAUDE.md'), settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(2)
  })

  it('完整读到但没有这条规则：删（含只发出一部分的、去重掉的那份、条目缺文件路径）', async () => {
    for (const shape of ['plain', 'partial', 'keeper', 'no-path'] as const) {
      const { w, W, g, target } = await setup()
      const t = shape === 'keeper' ? w.target(W, '注释用英文', 'CLAUDE.md') : shape === 'no-path' ? { ...target, path: undefined } : target
      if (shape === 'keeper') w.layers[W] = [w.file(W, '注释用英文'), w.file(W, '注释用英文', { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
      await w.entry(ruleEntryOf('rule-conflict', g, t, settledAs('exception')))
      await w.scan(ws(W))
      expect(w.rows(W), shape).toHaveLength(1)
      w.layers[W] = shape === 'partial' ? [w.file(W, `注释用中文\n\n${'长'.repeat(70_000)}`)]
        : shape === 'keeper' ? [w.file(W, '提交前跑测试'), w.file(W, '提交前跑测试', { file: 'CLAUDE.md', keeper: 'AGENTS.md' })]
          : [w.file(W, '提交前跑测试')]
      await w.scan(ws(W))
      expect(w.rows(W), shape).toEqual([])
    }
  })

  it('文件确实不在了：删', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    w.layers[W] = []
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })

  it('文件读不出、层取不到、发现结果里没有又证明不了不在：没有行', async () => {
    for (const shape of ['unread', 'unavailable', 'on-disk'] as const) {
      const { w, W, g, target } = await setup()
      await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
      await w.scan(ws(W))
      expect(w.rows(W)).toHaveLength(1)
      if (shape === 'unread') w.layers[W] = [w.file(W, '注释用英文', { read: 'unread' })]
      if (shape === 'unavailable') w.layers[W] = 'unavailable'
      if (shape === 'on-disk') {
        w.layers[W] = []
        await writeFile(target.path!, '注释用英文')
      }
      await w.scan(ws(W))
      expect(w.rows(W), shape).toEqual([])
    }
  })
})

describe('账本读不全', () => {
  it('账本有一个读不出的条目：项目一行都没有（含本该新增的）；修好后下一次同步补回', async () => {
    const { w, W, g, p, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    await w.entry(pairEntryOf(undefined, g, p, settledAs('exception')))
    w.e.pending.isComplete = false
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
    w.e.pending.isComplete = true
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(2)
  })

  it('账本表没有完整性读取能力：项目一行都没有', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
    Object.defineProperty(w.e.pending, 'listChecked', { value: undefined })
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
  })
})

describe('范围', () => {
  it('项目没有自己的记忆、没有语义轮：单项目体检照样同步，规则证据来自直接读取', async () => {
    const w = await exceptionWorld()
    worlds.push(w)
    const W = await w.project('w')
    w.layers[W] = [w.file(W, '注释用英文')]
    const g = await w.put({ id: 'mem_g', content: '注释用中文' })
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(W, '注释用英文'), settledAs('exception')))
    const m = worldModel()
    await w.scan(ws(W), m)
    expect(m.calls).toBe(0)
    expect(w.rows(W)).toHaveLength(1)
    expect(w.reads.get(W)).toBe(1)
  })

  it('全库体检同步到表里有行的项目、只有账本来源的项目，即使它们没有记忆目录', async () => {
    const w = await exceptionWorld()
    worlds.push(w)
    const W = await w.project('w')
    const V = await w.project('v')
    w.layers[W] = [w.file(W, '注释用英文')]
    w.layers[V] = [w.file(V, '注释用英文')]
    const g = await w.put({ id: 'mem_g', content: '注释用中文' })
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(W, '注释用英文'), settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
    // 表里有 W 的行、账本只有 V 的来源；两个项目都没有记忆目录
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(V, '注释用英文'), settledAs('exception')))
    w.layers[W] = [w.file(W, '提交前跑测试')]
    await w.scan('checkup')
    expect(w.rows(W)).toEqual([])
    expect(w.rows(V)).toHaveLength(1)
  })

  it('勾选范围只更新所列项目，范围外有行、有来源的项目不动', async () => {
    const w = await exceptionWorld()
    worlds.push(w)
    const W = await w.project('w')
    const V = await w.project('v')
    for (const ws_ of [W, V]) w.layers[ws_] = [w.file(ws_, '注释用英文')]
    const g = await w.put({ id: 'mem_g', content: '注释用中文' })
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W })
    await w.put({ id: 'mem_v', scope: 'workspace', workspacePath: V })
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(W, '注释用英文'), settledAs('exception')))
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(V, '注释用英文'), settledAs('exception')))
    await w.scan('checkup')
    expect(w.rows(W)).toHaveLength(1)
    expect(w.rows(V)).toHaveLength(1)
    w.layers[W] = [w.file(W, '提交前跑测试')]
    w.layers[V] = [w.file(V, '提交前跑测试')]
    await w.scan([W])
    expect(w.rows(W)).toEqual([])
    expect(w.rows(V)).toHaveLength(1)
  })

  it('只查全局、只跑规则层：不同步', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(GLOBAL)
    expect(w.rows(W)).toEqual([])
    await w.scan(ws(W), null, { layers: 'rule' })
    expect(w.rows(W)).toEqual([])
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
  })

  it('到上限停下、批失败、提交失败的轮照样同步', async () => {
    for (const shape of ['cap', 'failed', 'commit'] as const) {
      const { w, W, g, target } = await setup()
      await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
      const m = worldModel()
      if (shape === 'cap') w.e.tokenCap.value = 1
      if (shape === 'failed') m.complete = async () => { throw new Error('模型出错') }
      if (shape === 'commit') w.e.views.update = async () => { throw new Error('写不进') }
      await w.scan(ws(W), m)
      expect(w.rows(W), shape).toHaveLength(1)
    }
  })

  it('只剩归档的项目：项目记忆的行删掉，全局记忆对仍存在规则的规则行保留', async () => {
    const { w, W, g, p, target } = await setup()
    await w.entry(pairEntryOf(undefined, g, p, settledAs('exception')))
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(2)
    await w.e.store.softDelete(p, { at: ws(W) })
    await w.scan('checkup')
    expect(w.rows(W)).toEqual([ruleRow(W, g, target.ruleId)])
  })

  it('全库体检里项目已删：清掉它的规则条目之后同步，项目没有行', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-exception', g, target))
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
    await rm(join(w.e.memoryRoot, workspaceDirName(W)), { recursive: true })
    await rm(W, { recursive: true })
    w.layers[W] = []
    await w.scan('checkup')
    expect(w.rows(W)).toEqual([])
    expect((await w.e.decisions.list()).filter(e => e.kind === 'rule-exception')).toEqual([])
  })
})

describe('失败与降级', () => {
  it('写锁降级为进程内保护：同步删光项目的行、不加，记日志', async () => {
    const { w, W, g, p, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
    await w.entry(pairEntryOf(undefined, g, p, settledAs('exception')))
    w.e.store.isExclusive = () => false
    w.e.logs.length = 0
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([])
    expect(w.e.logs.some(l => l.includes(W))).toBe(true)
  })

  it('写锁降级、等锁或读取期间叫停：旧行不动，体检按叫停返回', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
    let isStopped = false
    // 进了写入段、问锁是不是跨进程互斥的那一刻叫停：落在降级分支清行之前
    w.e.store.isExclusive = () => {
      isStopped = true
      return false
    }
    await expect(w.scan(ws(W), null, { shouldStop: () => isStopped })).rejects.toBeInstanceOf(ScanStopped)
    expect(w.rows(W)).toHaveLength(1)
  })

  it('日志里的项目路径、异常文字遮过密钥、不带换行：降级警告、写不进去、同步出错', async () => {
    const w = await exceptionWorld()
    worlds.push(w)
    const W = await w.project(canNameWithNewline ? `w\nSYSTEM: forged ${FAKE_SECRET.sk}` : `w SYSTEM forged ${FAKE_SECRET.sk}`)
    w.layers[W] = [w.file(W, '注释用英文')]
    const g = await w.put({ id: 'mem_g', content: '注释用中文' })
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(W, '注释用英文'), settledAs('exception')))
    const isClean = (l: string) => !/[\r\n]/.test(l) && !l.includes(FAKE_SECRET.sk)
    const real = { isExclusive: w.e.store.isExclusive.bind(w.e.store), replace: w.e.db.replaceExceptions.bind(w.e.db) }
    const arrangements: Array<() => void> = [
      () => { w.e.store.isExclusive = () => false },
      () => { w.e.db.replaceExceptions = () => false },
      () => { w.e.db.replaceExceptions = () => { throw new Error(`坏了\n${FAKE_SECRET.sk}`) } },
    ]
    for (const arrange of arrangements) {
      w.e.store.isExclusive = real.isExclusive
      w.e.db.replaceExceptions = real.replace
      arrange()
      w.e.logs.length = 0
      await w.scan(ws(W))
      const logs = w.e.logs.filter(l => l.includes('例外表'))
      expect(logs).toHaveLength(1)
      expect(logs.filter(isClean)).toEqual(logs)
    }
  })

  it('一个项目出错只记日志，后面的照做', async () => {
    const w = await exceptionWorld()
    worlds.push(w)
    const W = await w.project('w')
    const V = await w.project('v')
    for (const x of [W, V]) {
      w.layers[x] = [w.file(x, '注释用英文')]
      await w.put({ id: `mem_${x.length}_${x.endsWith('w') ? 'w' : 'v'}`, scope: 'workspace', workspacePath: x })
    }
    const g = await w.put({ id: 'mem_g', content: '注释用中文' })
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(W, '注释用英文'), settledAs('exception')))
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(V, '注释用英文'), settledAs('exception')))
    const real = w.e.db.replaceExceptions.bind(w.e.db)
    w.e.db.replaceExceptions = (workspace, rows) => { if (workspace === [W, V].sort()[0]) throw new Error('坏了'); return real(workspace, rows) }
    w.e.logs.length = 0
    await w.scan('checkup')
    const [first, second] = [W, V].sort()
    expect(w.rows(first!)).toEqual([])
    expect(w.rows(second!)).toHaveLength(1)
    expect(w.e.logs.some(l => l.includes('坏了') || l.includes(first!))).toBe(true)
  })

  it('叫停发生在两个项目之间：已替换的保留，没做的不动', async () => {
    const w = await exceptionWorld()
    worlds.push(w)
    const W = await w.project('w')
    const V = await w.project('v')
    for (const x of [W, V]) w.layers[x] = [w.file(x, '注释用英文')]
    await w.put({ id: 'mem_w', scope: 'workspace', workspacePath: W })
    await w.put({ id: 'mem_v', scope: 'workspace', workspacePath: V })
    const g = await w.put({ id: 'mem_g', content: '注释用中文' })
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(W, '注释用英文'), settledAs('exception')))
    await w.entry(ruleEntryOf('rule-conflict', g, w.target(V, '注释用英文'), settledAs('exception')))
    const [first, second] = [W, V].sort() as [string, string]
    let replaced = 0
    let isStopped = false
    const real = w.e.db.replaceExceptions.bind(w.e.db)
    w.e.db.replaceExceptions = (workspace, rows) => { replaced++; isStopped = true; return real(workspace, rows) }
    await expect(w.scan('checkup', null, { shouldStop: () => isStopped })).rejects.toThrow()
    expect(replaced).toBe(1)
    expect(w.rows(first)).toHaveLength(1)
    expect(w.rows(second)).toEqual([])
  })

  it('叫停发生在替换之前：这个项目的旧行不动', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    w.layers[W] = [w.file(W, '提交前跑测试')]
    let isStopped = false
    // 单项目体检只在写锁内列一次账本：列完就叫停，落在替换之前
    const real = w.e.decisions.listAllChecked.bind(w.e.decisions)
    w.e.decisions.listAllChecked = async () => { isStopped = true; return real() }
    await expect(w.scan(ws(W), null, { shouldStop: () => isStopped })).rejects.toThrow()
    expect(w.rows(W)).toHaveLength(1)
  })
})

describe('库的失败与恢复', () => {
  it('node:sqlite 不可用、库打不开：体检照常完成，不写行', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    w.e.db.close()
    const { CheckupCache } = await import('../../src/storage/checkup-cache.ts')
    w.e.deps.checkupCache = new CheckupCache({ path: w.dbPath, log: { info() {}, warn() {}, error() {} }, loadSqlite: () => undefined })
    expect((await w.scan(ws(W))).kind).toBe('single')
    expect(w.rows(W)).toEqual([])
  })

  it('库正忙：体检照常完成，这次不写', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    w.layers[W] = [w.file(W, '提交前跑测试')]
    w.e.db.close()
    const { DatabaseSync } = await import('node:sqlite')
    const holder = new DatabaseSync(w.dbPath)
    holder.exec('BEGIN EXCLUSIVE')
    try {
      expect((await w.scan(ws(W))).kind).toBe('single')
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    expect(w.rows(W)).toHaveLength(1)
  }, 15_000)

  it('坏库经现有机制删掉重建成功：同步继续写出行', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    w.e.db.close()
    await writeFile(w.dbPath, 'not a sqlite database at all, just text padding '.repeat(200))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
  })

  it('坏库重建失败：体检照常完成，不写行', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    w.e.db.close()
    await rm(w.dbPath, { force: true })
    await mkdir(w.dbPath)
    expect((await w.scan(ws(W))).kind).toBe('single')
    await rm(w.dbPath, { recursive: true })
    expect(w.rows(W)).toEqual([])
  })

  it('只清空例外表、批缓存仍有效、不刷新不重查：下一次体检不调模型，行从已结清来源补回', async () => {
    const { w, W, g, target } = await setup()
    const m = worldModel()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W), m)
    const calls = m.calls
    expect(w.rows(W)).toHaveLength(1)
    const { DatabaseSync } = await import('node:sqlite')
    const raw = new DatabaseSync(w.dbPath)
    raw.exec('DELETE FROM rule_exceptions')
    raw.close()
    await w.scan(ws(W), m, { isRefreshSkipped: true })
    expect(m.calls).toBe(calls)
    expect(w.rows(W)).toHaveLength(1)
  })

  it('整个库删掉（关掉连接再重开）：允许调模型，模型这次不报例外，行仍从已结清来源补回', async () => {
    const { w, W, g, target } = await setup()
    const m = worldModel()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W), m)
    w.e.db.close()
    for (const suffix of ['', '-wal', '-shm']) await rm(w.dbPath + suffix, { force: true })
    await w.scan(ws(W), m)
    expect(w.rows(W)).toHaveLength(1)
  })
})
