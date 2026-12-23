import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { checkupEnv, CHECKUP_NOW, type CheckupEnv } from '../helpers/checkup-env.ts'
import { layeredInstructions, withRenderedInstructions } from '../helpers/instructions.ts'
import { record } from '../helpers/record.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { packCheckupRound } from '../../src/governance/checkup-batches.ts'
import { checkupCandidates } from '../../src/governance/checkup-candidates.ts'
import { currentRuleDigests, evidenceOf } from '../../src/governance/checkup-evidence.ts'
import { findingsRows, memberCopyKey, memberScanFingerprints, modelContext, semanticKeyPrefix } from '../../src/governance/checkup-plan.ts'
import { scanLineFingerprint } from '../../src/governance/changeset.ts'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { planSemanticBatches, SEMANTIC_PROMPT_VERSION, type SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { InstructionFiles } from '../../src/governance/instructions.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'

type PrepareRoundRules = typeof import('../../src/governance/rule-routing.ts').prepareRoundRules
/** 体检调用路由时的输入批和真实结果，原样转交，不改行为。 */
const prepared = vi.hoisted(() => [] as { batches: Parameters<PrepareRoundRules>[0]['batches']; out: ReturnType<PrepareRoundRules> }[])
vi.mock('../../src/governance/rule-routing.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/governance/rule-routing.ts')>()
  return {
    ...actual,
    prepareRoundRules: (input: Parameters<PrepareRoundRules>[0]) => {
      const out = actual.prepareRoundRules(input)
      prepared.push({ batches: input.batches, out })
      return out
    },
  }
})

// 随机增删改记忆、规则和未决条目后体检，对照一份独立写的参考实现：准备阶段每批的 targets、带出的规则、清掉的条目、视图里的发现

const SEED = 20261201
const RUNS = 60
const TOP_K = 8
const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'zulu', 'yankee']
/** 记忆和规则都含这几个词之一、又一起发给了模型，模型桩就报一条矛盾。 */
const CONFLICT_WORDS = ['zulu', 'yankee']
const FILES = ['AGENTS.md', 'CLAUDE.md'] as const

function mulberry32(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 和测试词表不沾边的填充规则（二十条，超过路由阈值；加上测试规则也远低于一条链的上限）。 */
const FILLER = Array.from({ length: 20 }, (_, i) => `${'〇'.repeat(400)}${String.fromCharCode(0x4e00 + i)}`)

interface Model { rules: Record<(typeof FILES)[number], string[]>; memories: Map<string, MemoryRecord> }

const words = (text: string) => new Set(text.toLowerCase().split(/\s+/).filter(w => WORDS.includes(w)))
const memoryText = (r: MemoryRecord) => [r.name, r.summary, r.tags.join(' '), r.content].join('\n')
const isConflict = (r: MemoryRecord, rule: string) => CONFLICT_WORDS.some(w => words(memoryText(r)).has(w) && words(rule).has(w))

/** 一条规则在整轮里的位置：文件按发现顺序、文件内按出现顺序；规则号按这个顺序从 R1 编起。 */
interface RefRule { id: string; file: (typeof FILES)[number]; index: number; text: string; ruleId: string }

function refRules(m: Model): RefRule[] {
  return FILES.flatMap(file => [...m.rules[file], ...(file === 'AGENTS.md' ? FILLER : [])].map((text, index) => ({ file, index, text, ruleId: ruleId(text) })))
    .map((rule, n) => ({ ...rule, id: `R${n + 1}` }))
}

/** 一条带出的规则在比较时的样子：规则号、文件、正文。 */
const shown = (id: string, file: string, text: string) => `${id} ${file} ${text}`

/** 参考实现：一份记忆挑出的规则（必带的不参与排名；其余交集计数、前 K 条、与第 K 条同分的一并带上）。 */
function refSelected(r: MemoryRecord, rules: readonly RefRule[], required: ReadonlySet<RefRule> = new Set()): RefRule[] {
  const own = words(memoryText(r))
  const scored = rules.filter(rule => !required.has(rule)).map(rule => ({ rule, score: [...words(rule.text)].filter(w => own.has(w)).length })).filter(x => x.score > 0)
  scored.sort((a, b) => b.score - a.score || FILES.indexOf(a.rule.file) - FILES.indexOf(b.rule.file) || a.rule.index - b.rule.index)
  if (scored.length <= TOP_K) return scored.map(x => x.rule)
  const cut = scored[TOP_K - 1]!.score
  return scored.filter((x, i) => i < TOP_K || x.score === cut).map(x => x.rule)
}

const sameRule = (rule: RefRule, t: { file: string; ruleId: string }) => rule.file === t.file && rule.ruleId === t.ruleId

interface RefRow { members: (readonly [string, string])[]; result: { findings: { memoryIds: string[]; baselineTarget?: { file: string; ruleId: string } }[] } }

/** 参考实现：一批带出的规则（挑出的和必带的合起来，按文件、文件内顺序；不会超过上限）。 */
function refBatch(batch: readonly MemoryRecord[], rules: readonly RefRule[], entries: readonly PendingDecision[], history: readonly RefRow[]): RefRule[] {
  const picked = new Set<RefRule>()
  for (const r of batch) {
    const required = refRequired(r, rules, entries, history)
    for (const rule of required) picked.add(rule)
    for (const rule of refSelected(r, rules, required)) picked.add(rule)
  }
  return rules.filter(rule => picked.has(rule))
}

/** 参考实现：一份记忆的必带（未决条目指向的、库里旧行里这份记忆没变时发现指向的，规则还在的）。 */
function refRequired(r: MemoryRecord, rules: readonly RefRule[], entries: readonly PendingDecision[], history: readonly RefRow[]): Set<RefRule> {
  const required = new Set<RefRule>()
  const copy = memberCopyKey(r)
  for (const e of entries) {
    if (e.memoryIds[0] !== r.id) continue
    for (const rule of rules) if (sameRule(rule, e.baselineTarget!)) required.add(rule)
  }
  for (const row of history) {
    if (row.members.find(([c]) => c === copy)?.[1] !== scanLineFingerprint(r)) continue
    for (const f of row.result.findings) {
      if (f.baselineTarget === undefined || f.memoryIds[0] !== r.id) continue
      for (const rule of rules) if (sameRule(rule, f.baselineTarget)) required.add(rule)
    }
  }
  return required
}

const opened: CheckupEnv[] = []
afterEach(async () => { for (const e of opened.splice(0)) await e.close() })

describe('随机序列对照参考实现', () => {
  it(`种子 ${SEED}、${RUNS} 轮：准备阶段每批的 targets、发出的规则（规则号、文件、正文）、清掉的条目、视图里的发现都和参考实现一致`, async () => {
    const rand = mulberry32(SEED)
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!
    const model: Model = { rules: { 'AGENTS.md': [], 'CLAUDE.md': [] }, memories: new Map() }
    const home = '/fixture-home/.dsh'
    const read = withRenderedInstructions(async (): Promise<InstructionFiles> => layeredInstructions(FILES.map(file => ({
      layer: 'global', file, path: join(home, file), text: [...model.rules[file], ...(file === 'AGENTS.md' ? FILLER : [])].join('\n\n'),
    }))))
    const e = await checkupEnv({ instructions: read })
    opened.push(e)
    const calls: Array<{ ids: string[]; rules: string[] }> = []
    const llm: SemanticLlm = {
      provider: 'stub', model: 'model-a',
      complete: async (input) => {
        const ids = [...input.user.matchAll(/^- id=(\S+)/gm)].map(x => x[1]!)
        const rules: Array<{ id: string; text: string; file: string }> = []
        let file = ''
        for (const line of input.user.split('\n')) {
          const header = /^文件：(.*)$/.exec(line)
          if (header !== null) file = header[1]!
          const rule = /^- rule=(R\d+) (.*)$/.exec(line)
          if (rule !== null) rules.push({ id: rule[1]!, text: rule[2]!, file })
        }
        calls.push({ ids, rules: rules.map(r => shown(r.id, r.file, r.text)) })
        const findings = ids.flatMap(id => rules.filter(rule => isConflict(model.memories.get(id)!, rule.text))
          .map(rule => ({ type: 'conflict', memoryIds: [id], rule: rule.id, summary: '矛盾', suggestedAction: '处理' })))
        return JSON.stringify({ findings })
      },
    }
    let seq = 0
    let entrySeq = 0
    const phrase = () => Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(WORDS)).join(' ')
    const uniqueRule = (file: (typeof FILES)[number]) => {
      for (;;) {
        const text = `${phrase()} ${pick(WORDS)}`
        if (!model.rules[file].some(r => ruleId(r) === ruleId(text))) return text
      }
    }
    const putMemory = async (r: MemoryRecord) => {
      model.memories.set(r.id, r)
      await e.store.put(r, { kind: 'global' })
    }
    const unresolved = async () => (await e.decisions.list()).filter(d => d.baselineTarget !== undefined && d.settled === undefined)
    const pairOf = (d: PendingDecision) => `${d.memoryIds[0]}|${d.baselineTarget!.file}|${d.baselineTarget!.ruleId}`
    /** 每组成员（按 id 排序）上一次发给模型时带出的规则。 */
    const lastSent = new Map<string, string[]>()
    const stats = { hits: 0, cleared: 0, requiredOnly: 0 }

    for (let run = 0; run < RUNS; run++) {
      e.clock.now = CHECKUP_NOW + (run + 1) * 1000
      for (let op = 0, ops = 1 + Math.floor(rand() * 3); op < ops; op++) {
        const roll = rand()
        const ids = [...model.memories.keys()]
        const ruleFiles = FILES.filter(f => model.rules[f].length > 0)
        if (roll < 0.25 || ids.length === 0) {
          const id = `mem${seq++}`
          // 约五分之一是大记忆：凑出多批
          const big = rand() < 0.2 ? ` ${'记'.repeat(27_000)}` : ''
          await putMemory(record({ id, name: id, summary: '', tags: [], content: `${phrase()}${big}`, createdAt: CHECKUP_NOW + seq, updatedAt: e.clock.now }))
        } else if (roll < 0.4) {
          const old = model.memories.get(pick(ids))!
          const big = old.content.includes('记') ? ` ${'记'.repeat(27_000)}` : ''
          await putMemory({ ...old, content: `${phrase()}${big}`, updatedAt: e.clock.now })
        } else if (roll < 0.47 && ids.length > 1) {
          const id = pick(ids)
          model.memories.delete(id)
          await e.store.softDelete({ id })
        } else if (roll < 0.65 || ruleFiles.length === 0) {
          const file = pick(FILES)
          model.rules[file].splice(Math.floor(rand() * (model.rules[file].length + 1)), 0, uniqueRule(file))
        } else if (roll < 0.75) {
          const file = pick(ruleFiles)
          model.rules[file][Math.floor(rand() * model.rules[file].length)] = uniqueRule(file)
        } else if (roll < 0.82) {
          const file = pick(ruleFiles)
          model.rules[file].splice(Math.floor(rand() * model.rules[file].length), 1)
        } else if (roll < 0.9) {
          // 挂一条未决条目：任一份记忆对任一条规则（不一定真矛盾），指纹按当前内容记
          const r = model.memories.get(pick(ids))!
          const file = pick(ruleFiles)
          const target = { layer: 'global', file, ruleId: ruleId(pick(model.rules[file])), path: join(home, file) }
          const d: PendingDecision = {
            id: `pd_rand${(++entrySeq).toString().padStart(4, '0')}`, kind: 'rule-conflict', memoryIds: [r.id], workspaces: ['global'],
            summary: 's', firstSeenAt: e.clock.now, baselineRef: file, baselineTarget: target,
            memberScanFingerprints: memberScanFingerprints([r]), fingerprint: conflictFingerprint([r], [target.ruleId]),
          }
          await e.pending.put(d.id, d)
        } else if (roll < 0.95) {
          // 改一条已有的未决条目：指纹换成过时的，或按当前内容刷新
          const entries = (await unresolved()).filter(d => model.memories.has(d.memoryIds[0]!))
          if (entries.length > 0) {
            const d = pick(entries)
            const r = model.memories.get(d.memoryIds[0]!)!
            await e.pending.put(d.id, rand() < 0.5
              ? { ...d, fingerprint: 'stale', summary: '改过' }
              : { ...d, fingerprint: conflictFingerprint([r], [d.baselineTarget!.ruleId]), memberScanFingerprints: memberScanFingerprints([r]) })
          }
        } else {
          const entries = await unresolved()
          if (entries.length > 0) await e.pending.delete(pick(entries).id)
        }
      }

      // 参考实现的输入：体检开头的记忆、规则、未决条目和库里这个提示词版本写下的批结论
      const scope = { kind: 'global' } as const
      const records = (await e.store.readRaw(scope)).records.map(({ record }) => model.memories.get(record.id)!)
      const rules = refRules(model)
      const before = (await unresolved()).filter(d => model.memories.has(d.memoryIds[0]!))
      const prefix = semanticKeyPrefix(SEMANTIC_PROMPT_VERSION)
      const history = findingsRows(e.db.readRound('global')!.rows.filter(row => row.key.startsWith(prefix)))
      const original = planSemanticBatches(records)
      const multi = original.length > 1
      // 这里只测带哪些规则。多批按候选计划给出成员，逐条试装和整批配规则均用独立的挑选结果对照。
      const singles = records.map(r => ({ batch: [r], rules: refBatch([r], rules, before, history) }))
      const carry = new Map(singles.map(({ batch, rules }) => {
        const fit = rules.map(({ file, ruleId }) => ({ layer: 'global', file, ruleId }))
        return [memberCopyKey(batch[0]), { fit, due: fit }]
      }))
      const evidence = evidenceOf({
        rows: history, model: modelContext(SEMANTIC_PROMPT_VERSION, llm), recheckBefore: 0, carry,
        current: new Map(records.map(r => [memberCopyKey(r), scanLineFingerprint(r)])), rules: currentRuleDigests(await read(scope)),
      })
      const planned = multi ? packCheckupRound({
        records, evidence, now: e.clock.now,
        candidates: checkupCandidates({ records, scope, index: { entry: '', pages: {} }, pending: [], findings: [] }),
      }).map(b => b.records) : original
      const batches = planned.map(batch => ({ batch, rules: refBatch(batch, rules, before, history) }))
      for (const { batch, rules: carried } of batches) {
        stats.requiredOnly += carried.filter(rule => !batch.some(r => refSelected(r, rules, refRequired(r, rules, before, history)).includes(rule))).length
      }
      // 没重发的记忆仍有现行发现。这里没有截断，真矛盾有共同词，逐条对照也应找全。
      const expectedFindings = (multi ? [...singles, ...batches] : batches).flatMap(({ batch, rules: carried }) => batch.flatMap(r => carried.filter(rule => isConflict(r, rule.text))
        .map(rule => `${r.id}|${rule.file}|${rule.ruleId}`)))
      const carriedPair = (d: PendingDecision) => batches.some(({ batch, rules: carried }) => batch.some(r => r.id === d.memoryIds[0]) && carried.some(rule => sameRule(rule, d.baselineTarget!)))
      const isStale = (d: PendingDecision) => {
        const r = model.memories.get(d.memoryIds[0]!)!
        return conflictFingerprint([r], [d.baselineTarget!.ruleId]) !== d.fingerprint || memberScanFingerprints([r])[memberCopyKey(r)] !== d.memberScanFingerprints?.[memberCopyKey(r)]
      }
      const reported = new Set(expectedFindings)
      const cleared = before.filter(d => {
        if (reported.has(pairOf(d))) return false
        if (!rules.some(rule => sameRule(rule, d.baselineTarget!))) return true
        return carriedPair(d) && isStale(d)
      })
      const expectedEntries = new Set([...before.filter(d => !cleared.includes(d)).map(pairOf), ...reported])

      const key = (ids: readonly string[]) => [...ids].sort().join(',')
      const callsBefore = calls.length
      await e.scan({ llm, target: { kind: 'scope', scope: { kind: 'global' } }, startedAt: e.clock.now })
      const sent = calls.slice(callsBefore)
      const label = `第 ${run} 轮`

      // 这次体检准备阶段真实给出的每批 targets（规则号、层、文件、规则身份及顺序）和参考实现一致
      const rounds = prepared.splice(0)
      expect(rounds.length, label).toBe(multi ? 2 : 1)
      if (multi) {
        const trial = rounds[0]
        expect(trial.out.fallback, label).toBeUndefined()
        expect(trial.batches.map(rs => rs.map(r => r.id)), label).toEqual(records.map(r => [r.id]))
        expect(trial.out.batches.map(b => b.kind === 'found' && b.prompt.targets.map(t => t.id)), label)
          .toEqual(singles.map(s => s.rules.map(rule => rule.id)))
      }
      const round = rounds.at(-1)!
      expect(round!.out.fallback, label).toBeUndefined()
      const targetsBy = new Map(round!.batches.map((records, i) => {
        const rules = round!.out.batches[i]!
        return [key(records.map(r => r.id)), rules.kind === 'found' ? rules.prompt.targets.map(t => [t.id, t.source.layer, t.source.file, t.rule.ruleId]) : rules.kind]
      }))
      expect(targetsBy.size, label).toBe(batches.length)
      for (const { batch, rules: carried } of batches) {
        const k = key(batch.map(r => r.id))
        expect(targetsBy.get(k), `${label} 批 ${k} 的 targets`).toEqual(carried.map(rule => [rule.id, 'global', rule.file, rule.ruleId]))
      }

      // 每批带出的规则：发出的批逐一对上；没发的批（命中）参考实现给出的和上次发出时一样
      const sentBy = new Map(sent.map(c => [key(c.ids), c.rules]))
      for (const { batch, rules: carried } of batches) {
        const k = key(batch.map(r => r.id))
        const texts = carried.map(rule => shown(rule.id, rule.file, rule.text))
        if (sentBy.has(k)) expect(sentBy.get(k), `${label} 批 ${k}`).toEqual(texts)
        else expect(lastSent.get(k), `${label} 命中的批 ${k}`).toEqual(texts)
      }
      expect(sent.length, label).toBeLessThanOrEqual(batches.length)
      if (multi) expect(sent.map(c => key(c.ids)), label).toEqual(planned.map(batch => key(batch.map(r => r.id))))
      for (const c of sent) lastSent.set(key(c.ids), c.rules)
      stats.hits += batches.length - sent.length
      stats.cleared += cleared.length

      const after = (await unresolved()).filter(d => model.memories.has(d.memoryIds[0]!))
      expect(new Set(after.map(pairOf)), `${label} 条目`).toEqual(expectedEntries)
      const view = await e.view({ kind: 'global' })
      const viewed = (view?.findings ?? []).filter(f => f.baselineTarget !== undefined).map(f => `${f.memoryIds[0]}|${f.baselineTarget!.file}|${f.baselineTarget!.ruleId}`)
      expect(new Set(viewed), `${label} 视图里的发现`).toEqual(new Set(expectedFindings))
    }
    // 序列确实走到了：有多批、有命中、有清账、有只因必带才带上的规则
    expect(lastSent.size).toBeGreaterThan(5)
    expect(stats.hits).toBeGreaterThan(0)
    expect(stats.cleared).toBeGreaterThan(0)
    expect(stats.requiredOnly).toBeGreaterThan(0)
  }, 120_000)
})
