import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join, posix } from 'node:path'
import ts from 'typescript'
import { zh as clientZh } from '../../../client/locales.ts'

// 依赖方向守门：叶子 ← storage ← 记忆层 ← governance ← tools 执行器（含工具定义、核心装配）← GUI 层（gui/*）← tools 绑定层 ← 接线层（index.ts、宿主会话适配器、hosts/dsh/*）。
// 每层只能 import 本层及更低层（GUI 层可 import 执行器、不 import 绑定层，执行器不 import GUI 层）；框架包（@deepseek-ai/*）的运行时 import 只许绑定层与接线层
// （见 ENTRY_MODULES 与 hosts/dsh/*）碰；执行器层及以下连类型也不引，登记的例外除外。
// 静态读文件 + 正则扫描，不执行源码。

const SRC_DIR = fileURLToPath(new URL('../../../src/', import.meta.url))
const CLIENT_DIR = fileURLToPath(new URL('../../../client/', import.meta.url))

const LAYER = { leaf: 0, storage: 1, memory: 2, governance: 3, executor: 4, gui: 5, binding: 6, entry: 7 } as const
type LayerName = keyof typeof LAYER

// 共享契约（record-schema、contract-codes、kv-table、storage/table、storage/paths）归叶子
const LEAF_MODULES = new Set([
  'text', 'save-signals', 'secrets', 'record-freshness', 'validity', 'retention', 'contract-codes', 'index-line', 'errors',
  'kv-table', 'record-schema', 'output', 'storage/paths', 'storage/table', 'types',
  'search/tokenizer', 'search/jieba-segmenter', 'search/dialogue-tokenizer', 'scope', 'root-lock', 'edits', 'session-log', 'topic-index', 'topic-ops', 'json-reply', 'rename-file', 'turn-attribution',
])
// search/ranking、search/coverage、search/window、search/memory-candidates 与 store 同层：只 import 叶子，被执行器用；分词器与 jieba 切分器留在叶子（只碰 Node 内置，词典路径与日志器由调用方注入）
const MEMORY_MODULES = new Set([
  'pipeline', 'create-gate', 'store', 'snapshot', 'snapshot-index', 'snapshot-message', 'runtime', 'type-registry', 'evidence-guidance', 'search/ranking', 'search/coverage',
  'search/window', 'search/full-text-ledger', 'search/message-identity', 'search/dialogue-evidence', 'search/dialogue-candidates', 'search/host-dialogue-hits', 'search/host-dialogue-messages', 'search/host-dialogue-candidates', 'search/dialogue-rank', 'search/dialogue-windows', 'search/memory-quotes', 'search/segments', 'search/dialogue-intake', 'search/memory-candidates', 'search/dialogue-format', 'change', 'commit-change', 'merged-history', 'session-id', 'links',
  'vector/embedding', 'vector/lifecycle',
  'topic-members', 'search/topic-context', 'history-thinning', 'nearest-id',
])
// 接线层：index.ts、宿主会话适配器和它读会话对象的函数
const ENTRY_MODULES = new Set(['index', 'cordis-host-session', 'cordis-session-reads'])

const FRAMEWORK_PREFIX = '@deepseek-ai/'

/** 登记在案的例外边。`to` 是 src 下模块路径（不带 .ts）或包名。条目失效（边已消失）测试会提示删掉。 */
const ALLOWED_EXCEPTIONS: ReadonlyArray<{ from: string; to: string; reason: string }> = [
  { from: 'pipeline', to: 'governance/snapshots', reason: 'update global 前快照先行；改写、替代也先拍' },
  { from: 'pipeline', to: 'governance/decisions', reason: '模型改写、替代后记一条已结清的撤销记录' },
  { from: 'pipeline', to: 'governance/op-steps', reason: '那条撤销记录随写入登记成提交后的步骤，中断后能补记' },
  { from: 'commit-change', to: 'governance/snapshots', reason: '落盘原语改前先拍快照，中断后补留历史版本也读它（只引类型，快照表由调用方注入）' },
  { from: 'storage/table', to: 'storage/history', reason: '记忆表契约带着历史版本的读写接口（只引类型）' },
]

function layerOf(mod: string): LayerName | undefined {
  if (mod === 'vector/identity') return 'leaf'
  if (mod === 'vector/store') return 'storage'
  // 回填和体检预读一样，协调作用域读取、准入规则和派生库。
  if (mod === 'vector/backfill') return 'executor'
  if (LEAF_MODULES.has(mod)) return 'leaf'
  if (MEMORY_MODULES.has(mod)) return 'memory'
  if (ENTRY_MODULES.has(mod)) return 'entry'
  if (/^hosts\/dsh\/[^/]+$/.test(mod)) return 'entry'
  if (/^(base|capabilities)\/[^/]+$/.test(mod)) return 'leaf'
  if (/^storage\/[^/]+$/.test(mod)) return 'storage'
  if (/^governance\/[^/]+$/.test(mod)) return 'governance'
  if (/^gui\/[^/]+$/.test(mod)) return 'gui'
  if (/^tools\/[^/]+-tool$/.test(mod)) return 'binding'
  if (/^(tools|tool-defs|assembly)\/[^/]+$/.test(mod)) return 'executor'
  return undefined
}

function listSourceModules(dir = SRC_DIR, prefix = '', exts: readonly string[] = ['.ts']): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name
    if (entry.isDirectory()) out.push(...listSourceModules(`${dir}${entry.name}/`, `${rel}/`, exts))
    else if (exts.some(ext => entry.name.endsWith(ext)) && !entry.name.endsWith('.d.ts')) out.push(rel)
  }
  return out.sort()
}

/** clause 是 import 与 from 之间的原文；动态 import、副作用 import 没有。 */
interface ImportEdge { from: string; spec: string; isTypeOnly: boolean; clause?: string }

// import/export ... from '...'、副作用 import '...'（可跨行）；动态 import('...')；/// <reference types="..." />。
// declare module 增广本身是纯类型，不扫。
const STATIC_RE = /^\s*(import|export)\s+(type\s+)?(?:([^'";]*?)\s+from\s+)?['"]([^'"]+)['"]/gm
const DYNAMIC_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g
const REFERENCE_RE = /^\/\/\/\s*<reference\s+types=["']([^"']+)["']/gm

function scanImports(mod: string, file = `${SRC_DIR}${mod}.ts`): ImportEdge[] {
  const source = readFileSync(file, 'utf8')
  const edges: ImportEdge[] = []
  for (const m of source.matchAll(STATIC_RE)) {
    edges.push({ from: mod, spec: m[4]!, isTypeOnly: m[2] !== undefined || isTypeOnlyClause(m[3]), clause: m[3] })
  }
  for (const m of source.matchAll(DYNAMIC_RE)) edges.push({ from: mod, spec: m[1]!, isTypeOnly: false })
  for (const m of source.matchAll(REFERENCE_RE)) edges.push({ from: mod, spec: m[1]!, isTypeOnly: true })
  return edges
}

/** `{ type A, type B }` 这种每个具名项都带 type 的子句也是 type-only；副作用 import（无子句）算运行时。 */
function isTypeOnlyClause(clause: string | undefined): boolean {
  const named = clause?.trim().match(/^\{([\s\S]*)\}$/)
  if (!named) return false
  const items = named[1]!.split(',').map(s => s.trim()).filter(s => s !== '')
  return items.length > 0 && items.every(s => s.startsWith('type '))
}

/** 相对路径解析成 src 下模块名；非相对返回 undefined。 */
function resolveRelative(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined
  return posix.normalize(posix.join(posix.dirname(from), spec)).replace(/\.ts$/, '')
}

function isException(from: string, to: string): boolean {
  return ALLOWED_EXCEPTIONS.some(e => e.from === from && e.to === to)
}

const modules = listSourceModules().map(f => f.slice(0, -'.ts'.length))
const edges = modules.flatMap(m => scanImports(m))

// 浏览器半侧 client/*：独立编译，只许 import 本目录、src/gui/contract（视图与命令的契约），以及宿主
// 浏览器模块表提供的运行时（react、cordis 等，构建时 external）；src/ 任何模块不许 import client/。
const CLIENT_FILES = listSourceModules(CLIENT_DIR, '', ['.ts', '.tsx'])
const clientEdges = CLIENT_FILES.flatMap(f => scanImports(`client/${f}`, `${CLIENT_DIR}${f}`))
const CLIENT_ALLOWED_SRC = new Set(['src/gui/contract'])

// 界面分两半：壳是挂到 DSH 上的那一半（网关实现、挂载入口、只有 DSH 才有的插槽），其余是内核，换宿主时照用。
// 内核的产品文件不引壳；内核的测试搭环境时可以引。
/** 壳的文件：以斜杠结尾的是整个目录，其余是不带扩展名的模块路径。client/index 只转出壳的入口，也算壳。 */
const CLIENT_SHELL = ['client/hosts/dsh/', 'client/index']
const isInShellEntry = (mod: string, entry: string) => entry.endsWith('/') ? mod.startsWith(entry) : mod === entry
const isShell = (mod: string) => CLIENT_SHELL.some(entry => isInShellEntry(mod, entry))
/** 测试和只给测试用的辅助文件（*.spec、*.fake、test-*）。 */
const isClientTestFile = (file: string) => /(\.(spec|fake)\.tsx?|\/test-[^/]+\.tsx?)$/.test(file)

/** 内核的产品文件引壳的边，类型也算。 */
function kernelToShell(imports: readonly ImportEdge[]): string[] {
  return imports.flatMap((e) => {
    const to = resolveRelative(e.from, e.spec)?.replace(/\.tsx?$/, '')
    if (to === undefined || !isShell(to) || isShell(e.from.replace(/\.tsx?$/, '')) || isClientTestFile(e.from)) return []
    return [`${e.from} → ${to}`]
  })
}

describe('import 方向', () => {
  it('src 下每个模块都归入某一层', () => {
    expect(modules.length).toBeGreaterThan(0)
    expect(modules.filter(m => layerOf(m) === undefined)).toEqual([])
  })

  it('相对 import 都解析到 src 内已知模块', () => {
    const known = new Set(modules)
    const unresolved = edges
      .map(e => ({ ...e, to: resolveRelative(e.from, e.spec) }))
      .filter(e => e.to !== undefined && !known.has(e.to))
      .map(e => `${e.from} → ${e.spec}`)
    expect(unresolved).toEqual([])
  })

  it('每层只 import 本层及更低层（登记例外除外）', () => {
    const violations: string[] = []
    for (const e of edges) {
      const to = resolveRelative(e.from, e.spec)
      if (to === undefined) continue
      const fromLayer = layerOf(e.from)!
      const toLayer = layerOf(to)
      if (toLayer === undefined) continue // 上一条用例负责报未解析
      if (LAYER[toLayer] > LAYER[fromLayer] && !isException(e.from, to)) {
        violations.push(`${e.from}（${fromLayer}）→ ${to}（${toLayer}）`)
      }
    }
    expect(violations).toEqual([])
  })

  it('框架包的运行时 import 只在绑定层与接线层出现', () => {
    const violations: string[] = []
    for (const e of edges) {
      if (!e.spec.startsWith(FRAMEWORK_PREFIX) || e.isTypeOnly) continue
      const fromLayer = layerOf(e.from)
      if (fromLayer === 'binding' || fromLayer === 'entry') continue
      violations.push(`${e.from} → ${e.spec}`)
    }
    expect(violations).toEqual([])
  })

  it('执行器层及以下不 import 框架包，类型也不引（登记例外除外）', () => {
    const violations = edges
      .filter(e => e.spec.startsWith(FRAMEWORK_PREFIX) && LAYER[layerOf(e.from)!] <= LAYER.executor && !isException(e.from, e.spec))
      .map(e => `${e.from} → ${e.spec}`)
    expect(violations).toEqual([])
  })

  it('按目录认项目的函数只有项目归属的 DSH 实现在用，别处都经归属接口', () => {
    // 整个模块引进来（* 或动态 import）也算，那样能拿到里面的任何函数
    const users = edges
      .filter(e => resolveRelative(e.from, e.spec) === 'runtime' && (e.clause === undefined || /\bresolveWorkspacePath\b|\*/.test(e.clause)))
      .map(e => e.from)
    expect(users).toEqual(['hosts/dsh/attribution'])
  })

  it('例外表没有失效条目', () => {
    const present = new Set(edges.map(e => `${e.from} → ${resolveRelative(e.from, e.spec) ?? e.spec}`))
    const stale = ALLOWED_EXCEPTIONS
      .map(e => `${e.from} → ${e.to}`)
      .filter(key => !present.has(key))
    expect(stale).toEqual([])
  })
})

describe.each([['工具定义', 'tool-defs/'], ['核心装配', 'assembly/']])('%s的依赖方向', (subject, dir) => {
  const imports = edges.filter(e => e.from.startsWith(dir))

  it(`${subject}不引界面、工具绑定和宿主接线`, () => {
    const violations = imports
      .map(e => ({ from: e.from, to: resolveRelative(e.from, e.spec) }))
      .filter(e => e.to !== undefined && /^(gui\/|tools\/[^/]+-tool$|hosts\/)/.test(e.to))
      .map(e => `${e.from} → ${e.to}`)
    expect(violations).toEqual([])
  })

  it(`${subject}不引宿主包，类型也不引`, () => {
    expect(imports.filter(e => e.spec.startsWith(FRAMEWORK_PREFIX)).map(e => `${e.from} → ${e.spec}`)).toEqual([])
  })
})

describe('DSH 的目录在哪只有几处自己认', () => {
  /** 代码里（注释不算）提到环境变量 DSH_HOME：写成属性名或字符串都算。 */
  function readsDshHome(mod: string): boolean {
    const text = readFileSync(`${SRC_DIR}${mod}.ts`, 'utf8')
    if (!text.includes('DSH_HOME')) return false
    let isFound = false
    const visit = (node: ts.Node) => {
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'DSH_HOME') isFound = true
      else ts.forEachChild(node, visit)
    }
    visit(ts.createSourceFile(`${mod}.ts`, text, ts.ScriptTarget.Latest))
    return isFound
  }

  it('读 DSH_HOME 的只有 hosts/dsh/*；别处要的位置由接线算好给', () => {
    const readers = modules.filter(m => readsDshHome(m))
    expect(readers.filter(m => !m.startsWith('hosts/dsh/'))).toEqual([])
    expect(readers).toContain('hosts/dsh/data-dir')
  })
})

describe('读会话日志的一层', () => {
  it('session-log 只 import 叶子，连 type-only 也不引执行器、存储和宿主包', () => {
    const own = edges.filter(e => e.from === 'session-log')
    expect(own.filter(e => e.spec.startsWith(FRAMEWORK_PREFIX)).map(e => e.spec)).toEqual([])
    expect(own.map(e => resolveRelative(e.from, e.spec)).filter(to => to !== undefined && layerOf(to) !== 'leaf')).toEqual([])
  })

  it('tools/source 的事件类型从 session-log 导入，不自己再定义一份', () => {
    expect(edges.some(e => e.from === 'tools/source' && resolveRelative(e.from, e.spec) === 'session-log')).toBe(true)
    expect(readFileSync(`${SRC_DIR}tools/source.ts`, 'utf8')).not.toMatch(/interface RawEvent\b/)
  })
})

describe('import 方向：GUI 两条边', () => {
  it('执行器不 import GUI 层；GUI 层不 import 绑定层', () => {
    const violations = edges
      .map(e => ({ from: e.from, to: resolveRelative(e.from, e.spec) }))
      .filter((e): e is { from: string; to: string } => e.to !== undefined)
      .filter(e => (layerOf(e.from) === 'executor' && layerOf(e.to) === 'gui')
        || (layerOf(e.from) === 'gui' && layerOf(e.to) === 'binding'))
      .map(e => `${e.from} → ${e.to}`)
    expect(violations).toEqual([])
  })

  it('src/ 不 import client/', () => {
    const violations = edges
      .filter(e => resolveRelative(e.from, e.spec)?.startsWith('../client/') === true)
      .map(e => `${e.from} → ${e.spec}`)
    expect(violations).toEqual([])
  })

  it('client/ 只 import 本目录与 src/gui/contract', () => {
    const violations: string[] = []
    for (const e of clientEdges) {
      const to = resolveRelative(e.from, e.spec)?.replace(/\.tsx?$/, '')
      if (to === undefined) continue // 裸包名由构建的 external 白名单与工厂格式测试把关
      if (to.startsWith('client/') || CLIENT_ALLOWED_SRC.has(to)) continue
      violations.push(`${e.from} → ${e.spec}`)
    }
    expect(violations).toEqual([])
  })

  it('界面里只有入口 client/hosts/dsh/index.tsx 引网关的 DSH 实现，别的产品代码只认 client/gateway 的接口', () => {
    const importers = clientEdges
      .filter(e => !/\.spec\.tsx?$/.test(e.from) && e.from !== 'client/test-utils.tsx')
      .filter(e => resolveRelative(e.from, e.spec)?.replace(/\.tsx?$/, '') === 'client/hosts/dsh/gateway-dsh')
      .map(e => e.from)
    expect(importers).toEqual(['client/hosts/dsh/index.tsx'])
  })
})

describe('界面契约能在浏览器里运行', () => {
  const isContract = (mod: string) => /^gui\/contract(-[a-z-]+)?$/.test(mod)

  /** 从全部契约文件沿引用（含类型）走到底，列出不该碰到的边：叶子和契约文件以外的模块，zod 以外的包（含 node:*）。 */
  function contractViolations(graph: readonly ImportEdge[]): string[] {
    const violations: string[] = []
    const reached = new Set(modules.filter(isContract))
    for (const mod of reached) {
      for (const e of graph.filter(edge => edge.from === mod)) {
        const to = resolveRelative(e.from, e.spec)
        if (to === undefined ? e.spec !== 'zod' : !isContract(to) && layerOf(to) !== 'leaf') violations.push(`${e.from} → ${to ?? e.spec}`)
        if (to !== undefined) reached.add(to)
      }
    }
    return violations
  }

  it('契约文件沿引用走到底只有叶子模块和 zod，类型引用也算', () => {
    expect(modules.filter(isContract).length).toBeGreaterThan(1)
    expect(contractViolations(edges)).toEqual([])
  })

  it('契约只引存储的一个类型也会报：沿着它能走到 node:*', () => {
    const typeOnly: ImportEdge = { from: 'gui/contract-detail', spec: '../storage/table.ts', isTypeOnly: true }
    expect(contractViolations([...edges, typeOnly])).toContain('storage/table → node:path')
  })
})

describe('界面内核不引壳', () => {
  it('内核的产品文件不 import 壳的文件，类型也不引', () => {
    expect(kernelToShell(clientEdges)).toEqual([])
  })

  it('引目录里的、引根下单个文件的、只引类型的都会报；壳引壳、壳引内核、内核的测试引壳不报', () => {
    const edge = (from: string, spec: string, isTypeOnly = false): ImportEdge => ({ from, spec, isTypeOnly })
    expect(kernelToShell([
      edge('client/locales.ts', './hosts/dsh/settings/config.ts'),
      edge('client/library/timeline.tsx', '../hosts/dsh/host.ts', true),
      edge('client/hosts/dsh/chat/index.tsx', '../host.ts', true),
      edge('client/index.tsx', './hosts/dsh/index.tsx'),
      edge('client/hosts/dsh/index.tsx', '../../gateway.ts'),
      edge('client/library/LibraryTab.spec.tsx', '../hosts/dsh/host.ts', true),
      edge('client/test-utils.tsx', './hosts/dsh/gateway-dsh.ts'),
      edge('client/gateway.ts', './session-pick.ts'),
      edge('client/gateway.ts', './index.tsx'),
    ])).toEqual(['client/locales.ts → client/hosts/dsh/settings/config', 'client/library/timeline.tsx → client/hosts/dsh/host', 'client/gateway.ts → client/index'])
  })

  it('壳的清单没有失效条目', () => {
    const mods = CLIENT_FILES.map(f => `client/${f.replace(/\.tsx?$/, '')}`)
    expect(CLIENT_SHELL.filter(entry => !mods.some(mod => isInShellEntry(mod, entry)))).toEqual([])
  })
})

describe('治理层只经 KvTable 接口用侧表', () => {
  it('governance/* 不 import 存储实现（sidecar、file-table）；对 storage/* 的引用全是 type-only，换存储后端只换实现', () => {
    const violations = edges
      .map(e => ({ ...e, to: resolveRelative(e.from, e.spec) }))
      .filter(e => layerOf(e.from) === 'governance' && e.to !== undefined && e.to.startsWith('storage/'))
      .filter(e => e.to === 'storage/sidecar' || e.to === 'storage/file-table' || !e.isTypeOnly)
      .map(e => `${e.from} → ${e.to}${e.isTypeOnly ? '（type）' : ''}`)
    expect(violations).toEqual([])
    // 忽略表就是这样接进来的：只认 kv-table 的接口
    expect(edges.filter(e => e.from === 'governance/advice-ignores').map(e => resolveRelative(e.from, e.spec) ?? e.spec)
      .filter(to => to.startsWith('storage/') || to === 'kv-table')).toEqual(['kv-table'])
  })
})

describe('client/ 不留无引用的代码与文案', () => {
  const isSpec = (f: string) => /\.spec\.tsx?$/.test(f)
  /** 构建入口（scripts/build-client.ts）与测试配置（vitest.config.ts 的 setupFiles）直接引用、不经 import 的文件。 */
  const ROOTS = new Set(['client/index.tsx', 'client/test-setup.ts'])
  const importedBy = (keep: (from: string) => boolean) => new Set(clientEdges
    .filter(e => keep(e.from))
    .map(e => resolveRelative(e.from, e.spec)?.replace(/\.tsx?$/, ''))
    .filter((to): to is string => to !== undefined && to.startsWith('client/')))

  it('每个非测试模块都被别的产品代码 import；测试辅助（*.fake、test-*）都被某个测试用到', () => {
    const byProduct = importedBy(from => !isSpec(from))
    const bySpec = importedBy(isSpec)
    const isTestHelper = (f: string) => /(\.fake\.tsx?|\/test-[^/]+\.tsx?)$/.test(f)
    const orphans = CLIENT_FILES.map(f => `client/${f}`)
      .filter(f => !isSpec(f) && !ROOTS.has(f))
      .filter(f => {
        const mod = f.replace(/\.tsx?$/, '')
        return isTestHelper(f) ? !bySpec.has(mod) && !byProduct.has(mod) : !byProduct.has(mod)
      })
    expect(orphans).toEqual([])
  })

  it('视图没就绪的提示只有一个组件（ViewMessage）：别处不另写一份', () => {
    const owners = CLIENT_FILES.filter(f => !isSpec(f) && !f.startsWith('locales'))
      .filter(f => readFileSync(`${CLIENT_DIR}${f}`, 'utf8').includes("'view.error'"))
    expect(owners).toEqual(['library/shared.tsx'])
  })

  it('每条界面文案键都有引用：字面出现，或由带前缀的模板串拼出（如 `budget.part.${key}`）', () => {
    const source = CLIENT_FILES.filter(f => !isSpec(f) && !f.startsWith('locales'))
      .map(f => readFileSync(`${CLIENT_DIR}${f}`, 'utf8')).join('\n')
    const isReferenced = (key: string) => ["'", '"', '`'].some(q => source.includes(`${q}${key}${q}`))
      || [...key.matchAll(/\./g)].some(m => source.includes(`\`${key.slice(0, m.index + 1)}\${`))
    expect(Object.keys(clientZh).length).toBeGreaterThan(0)
    expect(Object.keys(clientZh).filter(key => !isReferenced(key))).toEqual([])
  })
})

describe('核心不认识 DSH：DSH 的包只在 hosts/dsh/* 和绑定层，DSH_HOME 只在 hosts/dsh/*', () => {
  /** 源码里和宿主的牵连：引到的宿主包（静态、动态、import('…') 类型、类型扩充、reference 指令都算），和提到的 DSH_HOME。注释不算。动态引用的包名写成同文件的字符串常量也认，别的表达式不认。 */
  function hostTies(text: string): string[] {
    const source = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true)
    const ties = source.typeReferenceDirectives.map(ref => ref.fileName)
    const constants: { name: string; text: string }[] = []
    const importedNames: string[] = []
    /** 引用模块的那个字符串：写在哪种语法里就从哪种语法里取。 */
    const specifierOf = (node: ts.Node): ts.Node | undefined => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier
      if (ts.isImportTypeNode(node)) return ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined
      if (ts.isModuleDeclaration(node)) return node.name
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return node.arguments[0]
      return undefined
    }
    const visit = (node: ts.Node) => {
      const specifier = specifierOf(node)
      if (specifier !== undefined && ts.isStringLiteralLike(specifier)) ties.push(specifier.text)
      if (specifier !== undefined && ts.isCallExpression(node) && ts.isIdentifier(specifier)) importedNames.push(specifier.text)
      if (ts.isVariableDeclaration(node) && (node.parent.flags & ts.NodeFlags.Const) !== 0 && ts.isIdentifier(node.name)
        && node.initializer !== undefined && ts.isStringLiteralLike(node.initializer)) constants.push({ name: node.name.text, text: node.initializer.text })
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'DSH_HOME') ties.push('DSH_HOME')
      ts.forEachChild(node, visit)
    }
    visit(source)
    ties.push(...constants.filter(c => importedNames.includes(c.name)).map(c => c.text))
    return ties.filter(tie => tie === 'DSH_HOME' || tie.startsWith(FRAMEWORK_PREFIX))
  }
  const mayTouchHost = (mod: string) => mod.startsWith('hosts/dsh/') || layerOf(mod) === 'binding'

  /** 目录下的全部 .ts，声明文件也在内：类型扩充不用谁引它就生效。 */
  const sourceFiles = (dir: string) => readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map(file => file.replaceAll('\\', '/')).filter(file => file.endsWith('.ts')).sort()
  const violationsIn = (dir: string) => sourceFiles(dir)
    .filter(file => !mayTouchHost(file.replace(/(\.d)?\.ts$/, '')))
    .flatMap(file => hostTies(readFileSync(`${dir}${file}`, 'utf8')).map(tie => `${file} → ${tie}`))

  it('别的模块不引宿主的包，类型也不引；不读 DSH_HOME', () => {
    expect(violationsIn(SRC_DIR)).toEqual([])
  })

  it('反例会报：声明文件引宿主类型、扩充宿主类型表；hosts/dsh/* 的声明文件可以', () => {
    const dir = `${mkdtempSync(join(tmpdir(), 'dsh-import-direction-'))}/`
    try {
      const text = `import type { ContextFormed } from '@deepseek-ai/dsh-llm'\ndeclare module '@deepseek-ai/dsh-llm/types' { interface A { b: ContextFormed } }`
      for (const sub of ['base', 'hosts/dsh']) {
        mkdirSync(`${dir}${sub}`, { recursive: true })
        writeFileSync(`${dir}${sub}/host.d.ts`, text)
      }
      expect(violationsIn(dir)).toEqual(['base/host.d.ts → @deepseek-ai/dsh-llm', 'base/host.d.ts → @deepseek-ai/dsh-llm/types'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['具名引用', `import { createUserMessage } from '@deepseek-ai/dsh-llm'`, '@deepseek-ai/dsh-llm'],
    ['只引类型', `import type { Message } from '@deepseek-ai/dsh-llm'`, '@deepseek-ai/dsh-llm'],
    ['再导出', `export type { Message } from '@deepseek-ai/dsh-llm'`, '@deepseek-ai/dsh-llm'],
    ['内联类型', `let m: import('@deepseek-ai/dsh-llm').Message`, '@deepseek-ai/dsh-llm'],
    ['动态引用', `const m = await import('@deepseek-ai/dsh-llm')`, '@deepseek-ai/dsh-llm'],
    ['动态引用，包名写在常量里', `const pkg: string = '@deepseek-ai/dsh-llm'\nconst m = await import(pkg)`, '@deepseek-ai/dsh-llm'],
    ['类型扩充', `declare module '@deepseek-ai/dsh-llm/types' { interface A { b: 1 } }`, '@deepseek-ai/dsh-llm/types'],
    ['reference 指令', `/// <reference types="@deepseek-ai/dsh-llm" />`, '@deepseek-ai/dsh-llm'],
    ['环境变量', `const home = process.env.DSH_HOME`, 'DSH_HOME'],
    ['下标取环境变量', `const home = process.env['DSH_HOME']`, 'DSH_HOME'],
  ])('反例会报：%s', (_, text, tie) => {
    expect(hostTies(text)).toEqual([tie])
  })

  it('常量里是别的包，或常量没拿去引用，不算', () => {
    expect(hostTies(`const pkg = '@node-rs/jieba'\nconst m = await import(pkg)\nconst name = '@deepseek-ai/dsh-llm'`)).toEqual([])
  })

  it('注释和普通文字里提到不算', () => {
    expect(hostTies(`// 见 @deepseek-ai/dsh-llm，DSH_HOME\nconst advice = '调 @deepseek-ai/dsh-llm 的设置'`)).toEqual([])
  })
})
