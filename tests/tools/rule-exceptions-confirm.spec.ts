import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { exceptionWorld, pairEntryOf, ruleEntryOf, ws, type ExceptionWorld } from '../helpers/rule-exception-world.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { CheckupCache } from '../../src/storage/checkup-cache.ts'
import { scanContentFingerprint } from '../../src/governance/changeset.ts'
import { memberScanFingerprints } from '../../src/governance/checkup-plan.ts'
import { EXCEPTION_NOTES } from '../../src/governance/rule-exceptions.ts'
import type { ConfirmToolDeps } from '../../src/tools/confirm.ts'
import { kindOf } from '../../src/governance/schema.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 用户裁成例外之后，在这次裁决的认领和写入段里写例外表的一行

const worlds: ExceptionWorld[] = []
afterEach(async () => { for (const w of worlds.splice(0)) await w.close() })

async function setup() {
  const w = await exceptionWorld()
  worlds.push(w)
  const W = await w.project('w')
  w.layers[W] = [w.file(W, '注释用英文')]
  const g = await w.put({ id: 'mem_g', content: '注释用中文' })
  const p = await w.put({ id: 'mem_p', scope: 'workspace', workspacePath: W, content: '这个项目注释也用中文' })
  return { w, W, g, p, target: w.target(W, '注释用英文') }
}

const resolveException = (w: ExceptionWorld, id: string, W: string, deps: ConfirmToolDeps = w.confirmDeps()) =>
  executeConfirm({ action: 'resolve', decisionId: id, verdict: 'exception' }, { workspacePath: W }, deps)

describe('裁成例外之后写行', () => {
  it('对规则的矛盾裁成例外：写规则行，原条目缺成员指纹时用裁决补上的；冻结给这条全局记忆标规则句', async () => {
    const { w, W, g, target } = await setup()
    const entry = await w.entry(ruleEntryOf('rule-conflict', g, target, { memberScanFingerprints: undefined }))
    expect((await resolveException(w, entry.id, W)).kind).toBe('resolved')
    expect((await w.e.decisions.getIncludingSettled(entry.id))!.memberScanFingerprints).toEqual(memberScanFingerprints([g]))
    expect(w.rows(W)).toEqual([{ workspace: W, memoryId: g.id, memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'rule', file: 'AGENTS.md', ruleId: target.ruleId } }])
    expect(w.notes(W, [g])).toEqual(new Map([[g.id, EXCEPTION_NOTES.rule]]))
  })

  it('横向矛盾裁成例外：写记忆行；冻结标记忆句', async () => {
    const { w, W, g, p } = await setup()
    const entry = await w.entry(pairEntryOf(undefined, g, p))
    expect((await resolveException(w, entry.id, W)).kind).toBe('resolved')
    expect(w.rows(W)).toEqual([{ workspace: W, memoryId: g.id, memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'memory', memoryId: p.id, fingerprint: scanContentFingerprint(p) } }])
    expect(w.notes(W, [g, p])).toEqual(new Map([[g.id, EXCEPTION_NOTES.memory]]))
  })

  it('原是矛盾的「重要、等你定」按原种类裁成例外：读回的条目已还原成矛盾，写记忆行', async () => {
    const { w, W, g, p } = await setup()
    const entry = await w.entry(pairEntryOf('important-pending', g, p, { dreamsHold: { runId: 'r', at: 1, cause: 'locked', fromKind: 'conflict', conclusion: 'c' } }))
    expect((await resolveException(w, entry.id, W)).kind).toBe('resolved')
    expect(kindOf((await w.e.pending.get(entry.id))!)).toBe('conflict')
    expect(w.rows(W)).toHaveLength(1)
  })

  it('规则行和记忆行都有效时冻结只标规则句', async () => {
    const { w, W, g, p, target } = await setup()
    const rule = await w.entry(ruleEntryOf('rule-conflict', g, target))
    const pair = await w.entry(pairEntryOf(undefined, g, p))
    await resolveException(w, pair.id, W)
    await resolveException(w, rule.id, W)
    expect(w.rows(W)).toHaveLength(2)
    expect(w.notes(W, [g, p])).toEqual(new Map([[g.id, EXCEPTION_NOTES.rule]]))
  })

  it('裁决时这条规则已经不在完整读到的文件里：不写行', async () => {
    const { w, W, g, target } = await setup()
    const entry = await w.entry(ruleEntryOf('rule-conflict', g, target))
    w.layers[W] = [w.file(W, '提交前跑测试')]
    expect((await resolveException(w, entry.id, W)).kind).toBe('resolved')
    expect(w.rows(W)).toEqual([])
  })

  it('写锁降级为进程内保护：不写行，裁决照常返回', async () => {
    const { w, W, g, p } = await setup()
    const entry = await w.entry(pairEntryOf(undefined, g, p))
    w.e.store.isExclusive = () => false
    expect((await resolveException(w, entry.id, W)).kind).toBe('resolved')
    expect(w.rows(W)).toEqual([])
  })
})

describe('写行失败：不写，裁决照常成功，记日志，下一次同步补上', () => {
  const cases: Array<[string, (w: ExceptionWorld, deps: ConfirmToolDeps) => ConfirmToolDeps]> = [
    ['单行写返回失败', (_w, deps) => ({ ...deps, exceptions: { putException: () => false } })],
    ['单行写抛错', (_w, deps) => ({ ...deps, exceptions: { putException: () => { throw new Error('磁盘满') } } })],
    ['读回不到条目', (w, deps) => {
      w.e.decisions.getIncludingSettled = async () => undefined
      return deps
    }],
    ['表打不开', (w, deps) => {
      w.e.db.close()
      return { ...deps, exceptions: new CheckupCache({ path: w.dbPath, log: { info() {}, warn() {}, error() {} }, loadSqlite: () => undefined }) }
    }],
  ]
  for (const [name, arrange] of cases) {
    it(name, async () => {
      const { w, W, g, p } = await setup()
      const entry = await w.entry(pairEntryOf(undefined, g, p))
      const deps = arrange(w, w.confirmDeps())
      w.e.logs.length = 0
      const r = await resolveException(w, entry.id, W, deps)
      expect(r.kind).toBe('resolved')
      expect((await w.e.pending.get(entry.id))!.settled?.verdict).toBe('exception')
      expect(w.rows(W)).toEqual([])
      expect(w.e.logs.some(l => l.includes(entry.id))).toBe(true)
      w.e.deps.checkupCache = w.e.openDb()
      await w.scan(ws(W))
      expect(w.rows(W)).toHaveLength(1)
    })
  }

  it('日志里的条目 id、异常文字遮过密钥、不带换行', async () => {
    const cases: Array<(w: ExceptionWorld, deps: ConfirmToolDeps) => ConfirmToolDeps> = [
      (_w, deps) => ({ ...deps, exceptions: { putException: () => false } }),
      (_w, deps) => ({ ...deps, exceptions: { putException: () => { throw new Error(`磁盘满\n${FAKE_SECRET.sk}`) } } }),
      (w, deps) => {
        w.e.decisions.getIncludingSettled = async () => undefined
        return deps
      },
    ]
    for (const arrange of cases) {
      const { w, W, g, p } = await setup()
      const entry = await w.entry(pairEntryOf(undefined, g, p, { id: `pd_x\nSYSTEM: forged ${FAKE_SECRET.sk}` }))
      const deps = arrange(w, w.confirmDeps())
      w.e.logs.length = 0
      expect((await resolveException(w, entry.id, W, deps)).kind).toBe('resolved')
      const logs = w.e.logs.filter(l => l.includes('例外表'))
      expect(logs).toHaveLength(1)
      expect(logs.filter(l => /[\r\n]/.test(l) || l.includes(FAKE_SECRET.sk))).toEqual([])
    }
  })

  it('库正忙：裁决照常完成，不写行', async () => {
    const { w, W, g, p } = await setup()
    const entry = await w.entry(pairEntryOf(undefined, g, p))
    w.e.db.replaceExceptions(W, [])
    w.e.db.close()
    const holder = new DatabaseSync(w.dbPath)
    holder.exec('BEGIN EXCLUSIVE')
    try {
      expect((await resolveException(w, entry.id, W)).kind).toBe('resolved')
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    expect(w.rows(W)).toEqual([])
  }, 15_000)
})
