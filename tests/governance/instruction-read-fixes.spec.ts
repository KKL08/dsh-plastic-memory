import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { baselineFor, createInstructionReader, instructionPrompt, splitInstructionFile, SPLIT_CACHE_MAX, type ReadInstructions } from '../../src/governance/instructions.ts'
import { isFullyCovered } from '../../src/gui/contract.ts'
import { checkupEnv, CHECKUP_NOW, stubModel, type CheckupEnv } from '../helpers/checkup-env.ts'
import { memberScanFingerprints } from '../../src/governance/checkup-plan.ts'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { record } from '../helpers/record.ts'
import { instructionFixture } from '../helpers/instructions.ts'
import { compatRules } from '../../src/governance/rule-routing.ts'
import type { Scope } from '../../src/scope.ts'

const loadHost = () => import('@deepseek-ai/dsh-agent-instructions')
const saved = { dsh: process.env.DSH_HOME, agents: process.env.DSH_AGENTS_HOME }
let root: string
let home: string
let shared: string
let project: string
let env: CheckupEnv | undefined
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'instruction-read-fixes-')))
  home = join(root, 'home'); shared = join(root, 'shared'); project = join(root, 'project')
  for (const path of [home, shared, join(project, '.git')]) await mkdir(path, { recursive: true })
  process.env.DSH_HOME = home; process.env.DSH_AGENTS_HOME = shared
})
afterEach(async () => {
  await env?.close(); env = undefined
  for (const [key, value] of [['DSH_HOME', saved.dsh], ['DSH_AGENTS_HOME', saved.agents]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value
  }
  await rm(root, { recursive: true, force: true })
})

it.each([['CRLF', '# 规则\r\n用 npm\r\n'], ['BOM', '\uFEFF# 规则\n用 npm\n']])('%s经真实读取后能挂账且覆盖完整', async (_, text) => {
  await writeFile(join(project, 'AGENTS.md'), text!)
  env = await checkupEnv({ instructions: createInstructionReader(loadHost) })
  await env.store.put(record({ id: 'mem_rule', scope: 'workspace', workspacePath: project, content: '用 pnpm' }))
  const result = await env.scan({ target: { kind: 'scope', scope: { kind: 'workspace', workspacePath: project } }, llm: stubModel({ findings: [{ type: 'conflict', ids: ['mem_rule'], rule: 'R1' }] }) })
  if (result.kind === 'error') throw new Error(result.message)
  expect(await env.decisions.list()).toHaveLength(1)
  expect(result.rounds![0]!.coverage.baseline).toBe('read')
  expect(isFullyCovered(result.rounds![0]!.coverage)).toBe(true)
  expect(result.notes.map(n => n.code)).not.toContain('baseline-truncated')
})

it('宿主真实渲染保留CRLF和BOM时，整份文本原样留给旧条目，规则条按现读内容切且不带CRLF和BOM', async () => {
  await writeFile(join(project, 'AGENTS.md'), '# 标题\r\n规则甲\r\n')
  await writeFile(join(project, 'CLAUDE.md'), '\uFEFF规则乙\n')
  const host = await loadHost()
  const rendered = await host.loadBaselineInstructions({ cwd: project, maxBytes: 65536 })
  expect(rendered!.text).toContain('\r\n')
  expect(rendered!.text).toContain('\uFEFF')
  const files = await createInstructionReader(loadHost)({ kind: 'workspace', workspacePath: project })
  if (files.kind !== 'found') throw new Error('应找到文件')
  expect(files.texts).toEqual([rendered!.text])
  expect(files.files.map(source => source.read)).toEqual(['ok', 'ok'])
  const ruleTexts = files.files.flatMap(source => source.rules.map(r => r.text))
  expect(ruleTexts).toEqual(['规则甲', '规则乙'])
})

it.each(['项目符号链接', '两个全局根'] as const)('%s去重后仍覆盖完整且没有读不全说明', async kind => {
  if (kind === '项目符号链接') {
    await writeFile(join(project, 'AGENTS.md'), '用 npm')
    await symlink('AGENTS.md', join(project, 'CLAUDE.md'))
  } else {
    await writeFile(join(home, 'AGENTS.md'), '用 npm')
    await writeFile(join(shared, 'AGENTS.md'), '用 npm')
  }
  const read = createInstructionReader(loadHost)
  const target = kind === '项目符号链接' ? { kind: 'workspace' as const, workspacePath: project } : { kind: 'global' as const }
  const files = await read(target)
  if (files.kind !== 'found') throw new Error('应找到文件')
  expect(files.files[1]!.keeper).toBe(files.files[0]!.file)
  expect(compatRules(files)).toMatchObject({ kind: 'found', missed: { required: [], others: [] } })
  env = await checkupEnv({ instructions: read })
  await env.store.put(record({ id: 'mem_rule', ...(target.kind === 'workspace' ? { scope: 'workspace', workspacePath: project } : {}) }))
  const result = await env.scan({ target: { kind: 'scope', scope: target }, llm: stubModel() })
  if (result.kind === 'error') throw new Error(result.message)
  expect(isFullyCovered(result.rounds![0]!.coverage)).toBe(true)
  expect(result.notes.map(n => n.code)).not.toContain('baseline-truncated')
})

it('读取器只准备一次规则段，之后读取不改文件发送状态', async () => {
  await writeFile(join(home, 'AGENTS.md'), '用 npm')
  const files = await createInstructionReader(loadHost)({ kind: 'global' })
  if (files.kind !== 'found') throw new Error('应找到文件')
  const prompt = instructionPrompt(files)
  for (const source of files.files) Object.freeze(source)
  expect(instructionPrompt(files)).toBe(prompt)
  expect(instructionPrompt(files)).toBe(prompt)
})

it('挂账复核不带缓存地把指令文件整读一遍，核对目标规则还在', async () => {
  await writeFile(join(home, 'AGENTS.md'), '用 npm')
  const host = await loadHost()
  let discoveries = 0; let renders = 0
  const read = createInstructionReader(async () => ({
    discoverBaselineInstructionFiles: async options => { discoveries++; return host.discoverBaselineInstructionFiles(options) },
    loadBaselineInstructions: async options => { renders++; return host.loadBaselineInstructions(options) },
  }))
  env = await checkupEnv({ instructions: read })
  await env.store.put(record({ id: 'mem_rule', content: '用 pnpm' }))
  await env.scan({ target: { kind: 'scope', scope: { kind: 'global' } }, llm: stubModel({ findings: [{ type: 'conflict', ids: ['mem_rule'], rule: 'R1' }] }) })
  expect(await env.decisions.list()).toHaveLength(1)
  // 体检开头读一遍，挂账复核再读一遍；每次整读里宿主渲染各调一次
  expect(discoveries).toBe(2)
  expect(renders).toBe(2)
})

it('发现文件但宿主没有渲染结果时基线为null', async () => {
  await writeFile(join(home, 'AGENTS.md'), 'x'.repeat(1024 * 1024 + 1))
  const read = createInstructionReader(loadHost)
  expect(await read({ kind: 'global' })).toMatchObject({ kind: 'found', texts: [] })
  expect(await baselineFor(read, { scope: 'global' })).toBeNull()
})

it.each([
  ['全局', { scope: 'global' as const }, { kind: 'global' }],
  ['项目', { scope: 'workspace' as const, workspacePath: '/project' }, { kind: 'workspace', workspacePath: '/project' }],
  ['缺项目路径', { scope: 'workspace' as const }, { kind: 'global' }],
])('%s基线只调用轻量接口并原样返回整份文本', async (_, memory, scope) => {
  const texts = ['整份宿主渲染文本\r\n末尾']
  let fullReads = 0
  const renderedScopes: Scope[] = []
  const read: ReadInstructions = Object.assign(async () => {
    fullReads++
    return instructionFixture('整份宿主渲染文本')
  }, { readRendered: async (scope: Scope) => { renderedScopes.push(scope); return texts } })
  expect(await baselineFor(read, memory)).toBe(texts)
  expect(fullReads).toBe(0)
  expect(renderedScopes).toEqual([scope])
})

it.each(['空文本', '渲染失败', '加载失败'] as const)('%s时轻量基线保持空值语义', async state => {
  const read = createInstructionReader(async () => {
    if (state === '加载失败') throw new Error('无法加载')
    return {
      discoverBaselineInstructionFiles: async () => [],
      loadBaselineInstructions: async () => {
        if (state === '渲染失败') throw new Error('无法渲染')
        return { text: '', omitted: [], truncated: [] }
      },
    }
  })
  expect(await read.readRendered({ kind: 'global' })).toBeNull()
  expect(await baselineFor(read, { scope: 'global' })).toBeNull()
})

it('正常基线与真实宿主整份渲染逐字相同，缺文件时为null', async () => {
  const read = createInstructionReader(loadHost)
  expect(await baselineFor(read, { scope: 'global' })).toBeNull()
  await writeFile(join(project, 'AGENTS.md'), '\uFEFF# 标题\r\n用 npm\r\n')
  const host = await loadHost()
  const rendered = await host.loadBaselineInstructions({ cwd: project, maxBytes: 65536 })
  expect(await baselineFor(read, { scope: 'workspace', workspacePath: project })).toEqual([rendered!.text])
})

describe('真实读取下的切分缓存', () => {
  const read = (scope: Scope = { kind: 'workspace', workspacePath: project }) => createInstructionReader(loadHost)(scope)
  const found = async (scope?: Scope) => {
    const files = await read(scope)
    if (files.kind !== 'found') throw new Error('应找到文件')
    return files
  }

  it.each([0, 1, 2])('开头有 %i 个 BOM、后面跟带缩进的标题：读出的标题路径、规则文字、规则身份都和不带 BOM 的一样', async (boms) => {
    await writeFile(join(project, 'AGENTS.md'), `${'\uFEFF'.repeat(boms)}   # Build\nPrefer pnpm\n`)
    const [source] = (await found()).files
    expect(source!.rules).toEqual([{ ruleId: 'aefcb1f0bef1', text: 'Prefer pnpm', headings: ['Build'] }])
  })

  it('开头两个 BOM 的文件挂了账之后再体检、模型不报：条目不被当成规则没了而清掉', async () => {
    await writeFile(join(project, 'AGENTS.md'), '\uFEFF\uFEFF   # Build\nPrefer pnpm\n')
    const [source] = (await found()).files
    env = await checkupEnv({ instructions: createInstructionReader(loadHost) })
    const r = record({ id: 'mem_rule', scope: 'workspace', workspacePath: project, content: '用 yarn' })
    await env.store.put(r)
    const target = { layer: source!.layer, file: source!.file, path: source!.path, ruleId: 'aefcb1f0bef1' }
    await env.pending.put('pd_bom', {
      id: 'pd_bom', kind: 'rule-conflict', memoryIds: [r.id], workspaces: [project], summary: '矛盾', firstSeenAt: CHECKUP_NOW,
      baselineRef: target.file, baselineTarget: target,
      memberScanFingerprints: memberScanFingerprints([r]), fingerprint: conflictFingerprint([r], [target.ruleId]),
    })
    const result = await env.scan({ target: { kind: 'scope', scope: { kind: 'workspace', workspacePath: project } }, llm: stubModel() })
    if (result.kind === 'error') throw new Error(result.message)
    expect((await env.decisions.list()).map(d => d.id)).toEqual(['pd_bom'])
  })

  it('同内容、不同路径的文件共用一份切分，层和文件身份各是各的；同一路径改了内容就重切', async () => {
    await writeFile(join(home, 'AGENTS.md'), '统一用 pnpm\n')
    await writeFile(join(project, 'AGENTS.md'), '统一用 pnpm\n')
    const files = await found()
    expect(files.files.map(f => [f.layer, f.path])).toEqual([['global', join(home, 'AGENTS.md')], [project, join(project, 'AGENTS.md')]])
    expect(files.files[0]!.rules).toBe(files.files[1]!.rules)
    // 两条规则各指向自己那份来源
    expect(files.prompt.targets.map(t => t.source)).toEqual(files.files)
    expect(files.prompt.targets[0]!.source).toBe(files.files[0])
    expect(files.prompt.targets[1]!.source).toBe(files.files[1])
    await writeFile(join(project, 'AGENTS.md'), '统一用 yarn\n')
    const changed = await found()
    expect(changed.files.map(f => f.rules.map(r => r.text))).toEqual([['统一用 pnpm'], ['统一用 yarn']])
  })

  it('读不出的文件不占缓存：缓存满时读一份读不出的文件，最早放进去的那份还在', async () => {
    const first = splitInstructionFile('最早放进去的一份')
    for (let i = 1; i < SPLIT_CACHE_MAX; i++) splitInstructionFile(`填满缓存 ${i}`)
    await writeFile(join(project, 'AGENTS.md'), Buffer.from([0xff, 0xfe, 0xfd, 0x0a]))
    const files = await found()
    expect(files.files.map(f => f.read)).toEqual(['unread'])
    expect(splitInstructionFile('最早放进去的一份')).toBe(first)
  })
})
