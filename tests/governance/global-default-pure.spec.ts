import { describe, expect, it } from 'vitest'
import { globalDefaultFingerprint, globalDefaults, ruleQuote, snapshotText } from '../../src/governance/rule-exceptions.ts'
import { isStillKept } from '../../src/governance/decisions.ts'
import { instructionPrompt, instructionText } from '../../src/governance/instructions.ts'
import { parseSemanticFindings } from '../../src/governance/semantic-scan.ts'
import { layeredInstructions } from '../helpers/instructions.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { RuleExceptionRow } from '../../src/storage/checkup-cache.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 「几个项目另有规定」卡的几个判定：项目集合、卡指纹、快照净化、规则原话、保留是否仍有效

const A = '/projects/a'
const B = '/projects/b'
const C = '/projects/c'
const rule = (workspace: string, memoryId = 'mem_g', fp = 'fp-g', file = 'AGENTS.md', ruleId = 'r1'): RuleExceptionRow =>
  ({ workspace, memoryId, memoryFingerprint: fp, counterpart: { kind: 'rule', file, ruleId } })
const memory = (workspace: string, memoryId = 'mem_g', fp = 'fp-g', other = 'mem_p'): RuleExceptionRow =>
  ({ workspace, memoryId, memoryFingerprint: fp, counterpart: { kind: 'memory', memoryId: other, fingerprint: 'fp-p' } })

describe('按全局记忆聚合项目', () => {
  it('规则来源和记忆来源都算；同一个项目几行只算一个；项目排序去重', () => {
    const rows = [rule(B), memory(A), rule(A, 'mem_g', 'fp-g', 'CLAUDE.md'), memory(C, 'mem_h', 'fp-h')]
    const agg = globalDefaults(rows)
    expect(agg.get('mem_g')).toEqual({ kind: 'ok', memoryFingerprint: 'fp-g', workspaces: [A, B], rows: [rows[0], rows[1], rows[2]] })
    expect(agg.get('mem_h')).toEqual({ kind: 'ok', memoryFingerprint: 'fp-h', workspaces: [C], rows: [rows[3]] })
  })

  it('同一条全局记忆的行上指纹不一致：算混杂，不给项目集合', () => {
    const agg = globalDefaults([rule(A), memory(B, 'mem_g', 'fp-g2')])
    expect(agg.get('mem_g')).toEqual({ kind: 'mixed' })
  })

  it('没有行：没有这条全局记忆', () => {
    expect(globalDefaults([]).size).toBe(0)
  })
})

describe('卡指纹', () => {
  it('项目的先后和重复不影响；全局记忆的指纹、换一个项目都会变', () => {
    const base = globalDefaultFingerprint('fp-g', [A, B])
    expect(globalDefaultFingerprint('fp-g', [B, A, A])).toBe(base)
    expect(globalDefaultFingerprint('fp-g2', [A, B])).not.toBe(base)
    expect(globalDefaultFingerprint('fp-g', [A, C])).not.toBe(base)
    expect(base).toMatch(/^[0-9a-f]{40}$/)
  })
})

describe('快照文字净化', () => {
  it('高危密钥遮盖、空白和换行折成一个空格、去首尾空白', () => {
    expect(snapshotText(`  用这个 key\n\n  ${FAKE_SECRET.sk}\t结束  `)).toBe(`用这个 key ${SECRET_MASK} 结束`)
  })

  it('超过 120 个码点：截到前 119 个再接「…」，总长 120（按码点数，不拆开代理对）；再过一遍不变', () => {
    const out = snapshotText('𠀀'.repeat(130))
    expect(out).toBe(`${'𠀀'.repeat(119)}…`)
    expect([...out]).toHaveLength(120)
    expect(snapshotText(out)).toBe(out)
  })

  it('没超过 120 个码点：原样，不加「…」', () => {
    expect(snapshotText('𠀀'.repeat(120))).toBe('𠀀'.repeat(120))
    expect(snapshotText('短的一句。')).toBe('短的一句。')
  })

  it('先遮盖再截断：密钥跨过第 120 个码点时仍被遮住', () => {
    const text = `${'字'.repeat(110)}${FAKE_SECRET.github}`
    const out = snapshotText(text)
    expect(out).not.toContain(FAKE_SECRET.github.slice(0, 10))
    expect(out.startsWith('字'.repeat(110))).toBe(true)
  })
})

describe('规则原话', () => {
  it('完整前缀匹配时取出后文', () => {
    const ref = instructionText('AGENTS.md：注释用英文')
    expect(ruleQuote(ref, 'AGENTS.md')).toBe('注释用英文')
  })

  it('文件名本身含全角冒号也取得出', () => {
    const ref = instructionText('团队：约定.md：提交前跑测试')
    expect(ruleQuote(ref, '团队：约定.md')).toBe('提交前跑测试')
  })

  it('前缀被截断、或实际前缀和文件名对不上：空串', () => {
    const longName = `${'目'.repeat(130)}.md`
    const truncated = [...instructionText(`${longName}：规则`)].slice(0, 120).join('')
    expect(ruleQuote(truncated, longName)).toBe('')
    expect(ruleQuote(instructionText('docs/AGENTS.md：注释用英文'), 'AGENTS.md')).toBe('')
    expect(ruleQuote('AGENTS.md 注释用英文', 'AGENTS.md')).toBe('')
  })

  it('文件名里的尖括号、空白按整理后的写法比对', () => {
    const ref = instructionText('a <b>  c.md：规则正文')
    expect(ruleQuote(ref, 'a <b>  c.md')).toBe('规则正文')
  })

  it('体检解析出的出处被截断：卡上的原话取得出，以「…」结尾；文件名含连续空白、尖括号也一样', () => {
    const file = '团队  <规则>.md'
    const ruleText = `提交前${'跑测试'.repeat(50)}`
    const targets = instructionPrompt(layeredInstructions([{ layer: 'global', file, text: ruleText }]))!.targets
    const raw = JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['mem_g'], rule: targets[0]!.id, summary: 's', suggestedAction: 'a' }] })
    const ref = parseSemanticFindings(raw, new Set(['mem_g']), { targets, scopes: new Map([['mem_g', 'global']]) })![0]!.baselineRef!
    // 文件名整理后是「团队 ＜规则＞.md」，连同冒号占 11 个码点，规则原文留前 108 个。
    expect(snapshotText(ruleQuote(ref, file))).toBe(`提交前${'跑测试'.repeat(35)}…`)
  })
})

describe('保留是否仍有效', () => {
  const kept = (extra: Partial<NonNullable<PendingDecision['settled']>> = {}): PendingDecision => ({
    id: 'pd_card', kind: 'global-default', memoryIds: ['mem_g'], summary: 's', firstSeenAt: 1, workspaces: ['global'],
    settled: { verdict: 'dismiss', at: 2, kept: { workspaces: [A, B, C], fingerprint: 'fp-g', keepId: 'k1' }, ...extra },
  })
  it('全局记忆指纹没变、现在的项目都在保留时的集合里：仍有效', () => {
    expect(isStillKept(kept(), 'fp-g', [A, B, C])).toBe(true)
    expect(isStillKept(kept(), 'fp-g', [A, B])).toBe(true)
    expect(isStillKept(kept(), 'fp-g', [])).toBe(true)
  })
  it('多了不在集合里的项目、指纹变了、没有保留信息、未决：不算', () => {
    expect(isStillKept(kept(), 'fp-g', [A, '/projects/d'])).toBe(false)
    expect(isStillKept(kept(), 'fp-g2', [A, B])).toBe(false)
    expect(isStillKept({ ...kept(), settled: { verdict: 'dismiss', at: 2 } }, 'fp-g', [A, B])).toBe(false)
    const { settled: _settled, ...rest } = kept()
    const open: PendingDecision = rest
    expect(isStillKept(open, 'fp-g', [A, B])).toBe(false)
  })
  it('项目按字符串原样比：末尾多一个分隔符算另一个项目', () => {
    expect(isStillKept(kept(), 'fp-g', [`${A}/`, B])).toBe(false)
  })
})
