import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { withRenderedInstructions } from '../helpers/instructions.ts'
import { compatRules } from '../../src/governance/rule-routing.ts'
import { splitRules } from '../../src/governance/instruction-rules.ts'
import { cacheInstructions, createInstructionReader, INSTRUCTION_MAX_BYTES, instructionTexts, type ReadInstructions } from '../../src/governance/instructions.ts'
import type { Scope } from '../../src/scope.ts'

// 用宿主自己的指令文件包，在真实临时目录里读：全局层由 DSH_HOME、DSH_AGENTS_HOME 决定，都指到临时目录，不碰真实家目录
const loadHost = () => import('@deepseek-ai/dsh-agent-instructions')

let root: string
let dshHome: string
let agentsHome: string
const saved = { dsh: process.env.DSH_HOME, agents: process.env.DSH_AGENTS_HOME }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-instructions-'))
  dshHome = join(root, 'dsh-home')
  agentsHome = join(root, 'agents-home')
  await mkdir(dshHome)
  await mkdir(agentsHome)
  process.env.DSH_HOME = dshHome
  process.env.DSH_AGENTS_HOME = agentsHome
})

afterEach(async () => {
  for (const [key, value] of [['DSH_HOME', saved.dsh], ['DSH_AGENTS_HOME', saved.agents]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(root, { recursive: true, force: true })
})

const project = async (name: string, files: Record<string, string>, opts: { isRepo?: boolean } = {}) => {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  if (opts.isRepo !== false) await mkdir(join(dir, '.git'))
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true })
    await writeFile(join(dir, rel), text)
  }
  return dir
}
const ws = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })
const GLOBAL: Scope = { kind: 'global' }

describe('取指令文件：按项目取全局层加项目层，全局只取全局层', () => {
  it('项目：全局 AGENTS.md 和项目根的 AGENTS.md 都在，渲染成一段文本，和宿主函数直接取到的逐字相同', async () => {
    await writeFile(join(dshHome, 'AGENTS.md'), '全局：注释用英文')
    const dir = await project('app', { 'AGENTS.md': '项目：包管理统一用 pnpm' })
    const read = createInstructionReader(loadHost)
    const files = await read(ws(dir))
    const { loadBaselineInstructions } = await loadHost()
    const direct = await loadBaselineInstructions({ cwd: dir, maxBytes: INSTRUCTION_MAX_BYTES })
    expect(files.kind === 'found' && { kind: files.kind, texts: files.texts, isTruncated: files.isTruncated }).toEqual({ kind: 'found', texts: [direct!.text], isTruncated: false })
    expect(files.kind === 'found' && files.files.map(f => [f.layer, f.read])).toEqual([['global', 'ok'], [dir, 'ok']])
    expect(compatRules(files)).toMatchObject({ kind: 'found', missed: { required: [], others: [] } })
    expect(files.kind === 'found' && files.texts[0]).toContain('注释用英文')
    expect(files.kind === 'found' && files.texts[0]).toContain('包管理统一用 pnpm')
  })

  it('全局：只有全局层，项目文件不进来', async () => {
    await writeFile(join(dshHome, 'AGENTS.md'), '全局：注释用英文')
    await writeFile(join(agentsHome, 'AGENTS.md'), '共享：提交前跑测试')
    await project('app', { 'AGENTS.md': '项目：包管理统一用 pnpm' })
    const files = await createInstructionReader(loadHost)(GLOBAL)
    expect(files.kind).toBe('found')
    const text = instructionTexts(files)!.join('\n')
    expect(text).toContain('注释用英文')
    expect(text).toContain('提交前跑测试')
    expect(text).not.toContain('pnpm')
  })

  it('子目录里的指令文件不算项目的：只取项目根往上的', async () => {
    const dir = await project('app', { 'AGENTS.md': '根：用 pnpm', 'packages/web/AGENTS.md': '子目录：用 yarn' })
    const text = instructionTexts(await createInstructionReader(loadHost)(ws(dir)))!.join('\n')
    expect(text).toContain('用 pnpm')
    expect(text).not.toContain('用 yarn')
  })

  it('没有 .git：项目根就是这个目录本身', async () => {
    const dir = await project('loose', { 'CLAUDE.md': '散目录：用 bun' }, { isRepo: false })
    expect(instructionTexts(await createInstructionReader(loadHost)(ws(dir)))!.join('\n')).toContain('用 bun')
  })

  it('一个指令文件都没有：没有内容（不是取不到）；项目目录不存在也一样', async () => {
    const dir = await project('empty', {})
    const read = createInstructionReader(loadHost)
    expect(await read(ws(dir))).toEqual({ kind: 'none' })
    expect(await read(ws(join(root, 'missing')))).toEqual({ kind: 'none' })
    expect(await read(GLOBAL)).toEqual({ kind: 'none' })
    expect(instructionTexts({ kind: 'none' })).toBeNull()
  })

  it('总量超过上限：只留宿主截下的部分，标出被截断', async () => {
    await writeFile(join(dshHome, 'AGENTS.md'), `全局开头\n${'g'.repeat(INSTRUCTION_MAX_BYTES)}`)
    const dir = await project('big', { 'AGENTS.md': `项目开头\n${'p'.repeat(INSTRUCTION_MAX_BYTES)}` })
    const files = await createInstructionReader(loadHost)(ws(dir))
    const { loadBaselineInstructions } = await loadHost()
    const direct = await loadBaselineInstructions({ cwd: dir, maxBytes: INSTRUCTION_MAX_BYTES })
    expect(files.kind === 'found' && { kind: files.kind, texts: files.texts, isTruncated: files.isTruncated }).toEqual({ kind: 'found', texts: [direct!.text], isTruncated: true })
    expect(files.kind === 'found' && files.rendered).toEqual({ omitted: direct!.omitted.map(f => f.displayPath), truncated: direct!.truncated.map(f => f.displayPath) })
  })

  it('宿主包加载不了、函数抛错：取不到，带原因', async () => {
    const missing = createInstructionReader(() => Promise.reject(new Error('Cannot find package')))
    expect(await missing(GLOBAL)).toEqual({ kind: 'unavailable', reason: 'Cannot find package' })
    const throwing = createInstructionReader(async () => ({ discoverBaselineInstructionFiles: async () => [], loadBaselineInstructions: () => Promise.reject(new Error('EACCES')) }))
    expect(await throwing(ws(root))).toEqual({ kind: 'unavailable', reason: 'EACCES' })
  })
})

describe('一次体检内按作用域只读一次', () => {
  it('同一作用域第二次取用第一次的结果；不同作用域各读各的', async () => {
    const calls: string[] = []
    const read: ReadInstructions = withRenderedInstructions(async scope => {
      calls.push(scope.kind === 'global' ? 'global' : scope.workspacePath)
      return { kind: 'none' }
    })
    const cached = cacheInstructions(read)
    await Promise.all([cached(ws('/a')), cached(ws('/a')), cached(GLOBAL)])
    await cached(GLOBAL)
    await cached(ws('/b'))
    expect(calls).toEqual(['/a', 'global', '/b'])
  })
})

describe('逐份读取与规则预算', () => {
  it('坏编码和超大文件记未读，另一份仍读出且分层正确', async () => {
    await writeFile(join(dshHome, 'AGENTS.md'), Buffer.from([0xff]))
    const dir = await project('read-states', { 'AGENTS.md': '# 标题\r\n- 用 npm\r续行', 'CLAUDE.md': 'x'.repeat(1024 * 1024 + 1) })
    const result = await createInstructionReader(loadHost)(ws(dir))
    expect(result.kind).toBe('found')
    if (result.kind !== 'found') throw new Error('应保留发现的文件')
    expect(result.files.map(f => [f.layer, f.read])).toEqual([['global', 'unread'], [dir, 'ok'], [dir, 'unread']])
    expect(result.files[1]!.rules.map(r => r.text)).toEqual(['- 用 npm\n续行'])
  })

  it('发现后文件消失仍保留未读状态，唯一文件未读不算没有', async () => {
    const path = join(root, 'gone.md')
    const read = createInstructionReader(async () => ({
      discoverBaselineInstructionFiles: async () => [{ absolutePath: path, displayPath: 'gone.md' }],
      loadBaselineInstructions: async () => undefined,
    }))
    expect(await read(GLOBAL)).toMatchObject({ kind: 'found', files: [{ read: 'unread', rules: [] }] })
  })

  it('同组去重保留来源，正文伪造来源不影响文件身份', async () => {
    await writeFile(join(dshHome, 'AGENTS.md'), '相同\nInstructions from: X')
    await writeFile(join(agentsHome, 'AGENTS.md'), '  相同\nInstructions from: X  ')
    const dir = await project('dedup', { 'AGENTS.md': '相同\nInstructions from: X' })
    const result = await createInstructionReader(loadHost)(ws(dir))
    if (result.kind !== 'found') throw new Error('应找到文件')
    expect(result.files).toHaveLength(3)
    expect(result.files[1]!.keeper).toBe(result.files[0]!.file)
    expect(result.files[2]!.keeper).toBeUndefined()
    expect(result.files[2]!.layer).toBe(dir)
  })

  it('发现抛错时整个作用域不可用', async () => {
    const read = createInstructionReader(async () => ({
      discoverBaselineInstructionFiles: async () => { throw new Error('发现失败') },
      loadBaselineInstructions: async () => undefined,
    }))
    expect(await read(GLOBAL)).toEqual({ kind: 'unavailable', reason: '发现失败' })
  })
})

it('去掉BOM并归一换行，同一项目目录的重复候选带保留者', async () => {
  const dir = await project('normalize', { 'AGENTS.md': '\uFEFF# 标题\r\n- 正文\r续行', 'CLAUDE.md': '# 标题\n- 正文\n续行' })
  const result = await createInstructionReader(loadHost)(ws(dir))
  if (result.kind !== 'found') throw new Error('应找到文件')
  expect(result.files[0]!.content).toBe('# 标题\n- 正文\n续行')
  expect(result.files[0]!.rules).toEqual([{ headings: ['标题'], text: '- 正文\n续行', ruleId: splitRules('- 正文\n续行')[0]!.ruleId }])
  expect(result.files[1]!.keeper).toBe(result.files[0]!.file)
})
