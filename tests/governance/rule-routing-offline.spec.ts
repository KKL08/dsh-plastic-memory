import { afterEach, describe, expect, it, vi } from 'vitest'
import { layeredInstructions } from '../helpers/instructions.ts'
import { record } from '../helpers/record.ts'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import { scanLineFingerprint } from '../../src/governance/changeset.ts'
import { prepareRoundRules } from '../../src/governance/rule-routing.ts'
import { resetJieba } from '../../src/search/jieba-segmenter.ts'

// 挑选和装包是纯计算：这段调用期间碰到磁盘或加载分词词典就当场失败

const disk = vi.hoisted(() => ({ isArmed: false, touched: [] as string[] }))

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const guard = <F extends (...args: never[]) => unknown>(name: string, f: F) => ((...args: Parameters<F>) => {
    if (disk.isArmed) disk.touched.push(name)
    return f(...args)
  }) as F
  return { ...fs, default: fs, readFileSync: guard('readFileSync', fs.readFileSync), readFile: guard('readFile', fs.readFile), statSync: guard('statSync', fs.statSync), existsSync: guard('existsSync', fs.existsSync) }
})
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  const guard = <F extends (...args: never[]) => unknown>(name: string, f: F) => ((...args: Parameters<F>) => {
    if (disk.isArmed) disk.touched.push(name)
    return f(...args)
  }) as F
  return { ...fs, default: fs, readFile: guard('readFile', fs.readFile), stat: guard('stat', fs.stat), open: guard('open', fs.open) }
})

afterEach(() => {
  disk.isArmed = false
  resetJieba()
})

describe('挑选规则不读盘、不加载分词词典', () => {
  it('规则多、要路由时，准备整轮的规则条只做计算', () => {
    const filler = Array.from({ length: 20 }, (_, i) => `${'〇'.repeat(400)}${String.fromCharCode(0x4e00 + i)}`).join('\n\n')
    const files = layeredInstructions([{ layer: 'global', text: `统一用 pnpm\n\n${filler}`, path: '/fixture-home/.dsh/AGENTS.md' }])
    const records = [record({ id: 'm1', name: 'm1', summary: '', content: '前端目录用 pnpm' })]
    const jieba = vi.fn(() => { throw new Error('不该加载分词词典') })
    resetJieba({ importJieba: async () => jieba(), readMainDictionary: () => jieba() })
    disk.isArmed = true
    const out = prepareRoundRules({
      files, scope: { kind: 'global' }, batches: [records], isRouteAllowed: true, entries: [], history: [],
      current: new Map(records.map(r => [memberCopyKey(r), scanLineFingerprint(r)])),
    })
    disk.isArmed = false
    expect(out.fallback).toBeUndefined()
    expect(out.batches[0]!.kind === 'found' && out.batches[0]!.prompt.targets.map(t => t.rule.text)).toEqual(['统一用 pnpm'])
    expect(disk.touched).toEqual([])
    expect(jieba).not.toHaveBeenCalled()
  })
})
