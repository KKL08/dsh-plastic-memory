import { afterEach, describe, expect, it } from 'vitest'
import { exceptionWorld, ruleEntryOf, settledAs, type ExceptionWorld } from '../helpers/rule-exception-world.ts'
import { EXCEPTION_NOTES, exceptionNotes, exceptionRows, type ExceptionEvidence } from '../../src/governance/rule-exceptions.ts'
import { scanContentFingerprint } from '../../src/governance/changeset.ts'
import type { BaselineTarget, PendingDecision } from '../../src/governance/schema.ts'
import type { RuleExceptionRow } from '../../src/storage/checkup-cache.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record } from '../helpers/record.ts'

// 规模：20 个项目、500 条账本条目，一次全库体检把每个项目的例外表都同步对

const PROJECTS = 20
const GLOBALS = 10
const RULES = 5
const PER_PROJECT = 25

const worlds: ExceptionWorld[] = []
afterEach(async () => { for (const w of worlds.splice(0)) await w.close() })

describe('规模', () => {
  it(`${PROJECTS} 个项目、${PROJECTS * PER_PROJECT} 条账本条目：一次全库体检后每个项目各有 ${PER_PROJECT} 行，每个项目一个写入段`, async () => {
    const w = await exceptionWorld()
    worlds.push(w)
    const rules = Array.from({ length: RULES }, (_, i) => `第 ${i} 条规则：提交前跑第 ${i} 套测试`)
    const globals: MemoryRecord[] = []
    for (let i = 0; i < GLOBALS; i++) globals.push(await w.put({ id: `mem_g${i}`, content: `全局记忆 ${i}` }))
    const projects: string[] = []
    for (let n = 0; n < PROJECTS; n++) {
      const W = await w.project(`p${n.toString().padStart(2, '0')}`)
      projects.push(W)
      w.layers[W] = [w.file(W, rules.join('\n\n'))]
      await w.put({ id: `mem_own${n}`, scope: 'workspace', workspacePath: W, content: `项目 ${n} 自己的记忆` })
      for (let k = 0; k < PER_PROJECT; k++) {
        await w.entry(ruleEntryOf('rule-conflict', globals[k % GLOBALS]!, w.target(W, rules[Math.floor(k / GLOBALS) % RULES]!), settledAs('exception')))
      }
    }
    expect((await w.e.pending.list()).length).toBe(PROJECTS * PER_PROJECT)
    // 记下每个同步写入段的持锁时长：段内第一件事之后列账本
    const holds: number[] = []
    const section = w.e.store.writeSection.bind(w.e.store)
    let isSyncSection = false
    w.e.store.writeSection = async <T>(fn: () => Promise<T>) => section(async () => {
      const started = performance.now()
      isSyncSection = false
      try {
        return await fn()
      } finally {
        if (isSyncSection) holds.push(performance.now() - started)
      }
    })
    const list = w.e.decisions.listAllChecked.bind(w.e.decisions)
    w.e.decisions.listAllChecked = async () => {
      isSyncSection = true
      return list()
    }
    await w.scan('checkup')
    for (const W of projects) expect(w.rows(W)).toHaveLength(PER_PROJECT)
    // 锁外列举项目时的那次列账本不在写入段里，不计；每个项目一个写入段，另加收尾按整张表同步「几个项目另有规定」卡的一段
    expect(holds.length).toBe(PROJECTS + 1)
  }, 60_000)
})

describe('规模：计算量随条目、行数线性', () => {
  const W = '/projects/w'
  const NOW = 1_800_000_000_000
  const g = record({ id: 'mem_g', scope: 'global', content: '注释用中文' })
  const target = (n: number): BaselineTarget => ({ layer: W, file: 'AGENTS.md', ruleId: `R${n}`, path: `${W}/AGENTS.md` })
  const evidence: ExceptionEvidence = { now: NOW, copy: () => ({ kind: 'found', record: g }), rule: () => 'valid' }

  /** n 条模型报的规则例外、n 条未决的对规则矛盾，各落在不同的规则上（2n 个关系）；数各条目的成员字段被读了几次。 */
  function rowsAndReads(n: number) {
    let reads = 0
    const counted = (e: PendingDecision) => new Proxy(e, {
      get: (t, key, receiver) => {
        if (key === 'workspaces') reads++
        return Reflect.get(t, key, receiver)
      },
    })
    const entries = Array.from({ length: n }, (_, i) => [
      ruleEntryOf('rule-exception', g, target(i)),
      ruleEntryOf('rule-conflict', g, target(n + i)),
    ]).flat().map(counted)
    return { rows: exceptionRows(W, entries, evidence), reads }
  }

  it('关系分组：成员键的计算次数随条目数线性，不按两两比较增长', () => {
    const small = rowsAndReads(100)
    const large = rowsAndReads(400)
    expect(small.rows).toHaveLength(100)
    expect(large.rows).toHaveLength(400)
    expect(large.reads).toBeLessThanOrEqual(4 * small.reads)
  })

  /**
   * n 行都指向同一条全局记忆：一半对规则、一半对项目记忆，行上的指纹按 isStale 给对或给错。
   * 数这条记忆的正文被读了几次（算一次扫描指纹读一次）、状态被读了几次（核对一次读一次）。
   */
  function notesAndReads(n: number, isStale: boolean) {
    let reads = 0
    let checks = 0
    const counted = new Proxy(g, {
      get: (t, key, receiver) => {
        if (key === 'content') reads++
        if (key === 'status') checks++
        return Reflect.get(t, key, receiver)
      },
    })
    const p = record({ id: 'mem_p', scope: 'workspace', workspacePath: W, content: '这个项目注释用英文' })
    const fp = isStale ? 'stale' : scanContentFingerprint(g)
    const rows: RuleExceptionRow[] = Array.from({ length: n }, (_, i) => ({
      workspace: W, memoryId: g.id, memoryFingerprint: fp,
      counterpart: i % 2 === 0 ? { kind: 'memory', memoryId: p.id, fingerprint: scanContentFingerprint(p) } : { kind: 'rule', file: 'AGENTS.md', ruleId: `R${i}` },
    }))
    const notes = exceptionNotes(W, rows, [counted, p], NOW)
    return { notes, reads, checks }
  }

  it('冻结核对：同一份记录的扫描指纹一次冻结只算一次，不随指向它的行数增长', () => {
    for (const isStale of [false, true]) {
      const small = notesAndReads(10, isStale)
      const large = notesAndReads(1000, isStale)
      expect(large.notes).toEqual(small.notes)
      expect(large.notes.size).toBe(isStale ? 0 : 1)
      expect(small.reads).toBe(1)
      expect(large.reads).toBe(1)
    }
  })

  it('冻结核对：一条全局记忆得到规则句之后，指向它的其余行不再核对', () => {
    const small = notesAndReads(10, false)
    const large = notesAndReads(1000, false)
    expect(large.notes).toEqual(new Map([[g.id, EXCEPTION_NOTES.rule]]))
    expect(large.checks).toBe(small.checks)
  })
})
