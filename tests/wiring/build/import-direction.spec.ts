import { describe, expect, it } from 'vitest'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import ts from 'typescript'
import { compilerOptionsOf, cyclesIn, listSourceFiles, outgoingOf, parseDirectory, parseModule, reachableFrom, type ImportEdge, type SourceModule } from '../../helpers/import-graph.ts'
import { zh as clientZh } from '../../../client/locales.ts'

// 依赖方向守门：叶子 ← storage ← 记忆层 ← governance ← tools 执行器（含工具定义、核心装配）← GUI 层（gui/*）← tools 绑定层 ← 接线层（index.ts、hosts/dsh/*、hosts/antigravity/、entry/）。
// 每层只能 import 本层及更低层（GUI 层可 import 执行器、不 import 绑定层，执行器不 import GUI 层）；框架包（@deepseek-ai/*）的运行时 import 只许绑定层与接线层碰；执行器层及以下连类型也不引，登记的例外除外。
// 引用关系由 tests/helpers/import-graph.ts 按 TypeScript 的语法和模块解析取，全部规则共用一次解析的结果，不执行源码。

const LAYER = { leaf: 0, storage: 1, memory: 2, governance: 3, executor: 4, gui: 5, binding: 6, entry: 7 } as const
type LayerName = keyof typeof LAYER

// 共享契约（record-schema、contract-codes、kv-table、storage/table、storage/paths）归叶子
const LEAF_MODULES = new Set([
  'text', 'save-signals', 'secrets', 'record-freshness', 'validity', 'retention', 'contract-codes', 'index-line', 'errors',
  'kv-table', 'record-schema', 'output', 'storage/paths', 'storage/table', 'types',
  'search/tokenizer', 'search/jieba-segmenter', 'search/dialogue-tokenizer', 'search/search-conditions', 'scope', 'root-lock', 'edits', 'session-log', 'topic-index', 'topic-ops', 'json-reply', 'ask-model', 'rename-file', 'turn-attribution',
])
// search/ranking、search/coverage、search/window、search/memory-candidates 与 store 同层：只 import 叶子，被执行器用；分词器与 jieba 切分器留在叶子（只碰 Node 内置，词典路径与日志器由调用方注入）
const MEMORY_MODULES = new Set([
  'pipeline', 'create-gate', 'store', 'snapshot', 'snapshot-index', 'snapshot-message', 'runtime', 'type-registry', 'evidence-guidance', 'search/ranking', 'search/coverage',
  'search/window', 'search/full-text-ledger', 'search/message-identity', 'search/dialogue-evidence', 'search/dialogue-candidates', 'search/host-dialogue-hits', 'search/host-dialogue-messages', 'search/host-dialogue-candidates', 'search/keyword-candidates', 'search/dialogue-rank', 'search/dialogue-keyword-text', 'search/dialogue-windows', 'search/memory-quotes', 'search/segments', 'search/dialogue-intake', 'search/memory-candidates', 'search/dialogue-format', 'change', 'commit-change', 'merged-history', 'session-id', 'links',
  'vector/dialogue-segments', 'vector/embedding', 'vector/lifecycle',
  'topic-members', 'search/topic-context', 'history-thinning', 'nearest-id',
  'root-access',
])

const FRAMEWORK_PREFIX = '@deepseek-ai/'

/** 登记在案的例外边。`to` 是 src 下模块名或包名。条目失效（边已消失）测试会提示删掉。 */
const ALLOWED_EXCEPTIONS: ReadonlyArray<{ from: string; to: string; reason: string }> = [
  { from: 'pipeline', to: 'governance/snapshots', reason: 'update global 前快照先行；改写、替代也先拍' },
  { from: 'pipeline', to: 'governance/decisions', reason: '模型改写、替代后记一条已结清的撤销记录' },
  { from: 'pipeline', to: 'governance/op-steps', reason: '那条撤销记录随写入登记成提交后的步骤，中断后能补记' },
  { from: 'commit-change', to: 'governance/snapshots', reason: '落盘原语改前先拍快照，中断后补留历史版本也读它（只引类型，快照表由调用方注入）' },
  { from: 'storage/table', to: 'storage/history', reason: '记忆表契约带着历史版本的读写接口（只引类型）' },
]

const excludedFromDsh = (mod: string) => mod.startsWith('entry/') || mod.startsWith('hosts/antigravity/')

function layerOf(mod: string): LayerName | undefined {
  if (mod === 'vector/identity') return 'leaf'
  if (mod === 'vector/store') return 'storage'
  // 回填和体检预读一样，协调作用域读取、准入规则和派生库。
  if (mod === 'vector/backfill') return 'executor'
  if (LEAF_MODULES.has(mod)) return 'leaf'
  if (MEMORY_MODULES.has(mod)) return 'memory'
  if (excludedFromDsh(mod)) return 'entry'
  if (mod === 'index' || /^hosts\/dsh\/[^/]+$/.test(mod)) return 'entry'
  if (/^(base|capabilities)\/[^/]+$/.test(mod)) return 'leaf'
  if (/^storage\/[^/]+$/.test(mod)) return 'storage'
  if (/^governance\/[^/]+$/.test(mod)) return 'governance'
  if (/^gui\/[^/]+$/.test(mod)) return 'gui'
  if (/^tools\/[^/]+-tool$/.test(mod)) return 'binding'
  if (/^(tools|tool-defs|assembly)\/[^/]+$/.test(mod)) return 'executor'
  return undefined
}

function isException(from: string, to: string): boolean {
  return ALLOWED_EXCEPTIONS.some(e => e.from === from && e.to === to)
}

const srcModules = parseDirectory('src')
const modules = srcModules.map(m => m.name)
const edges = srcModules.flatMap(m => m.edges)
/** 指着仓库里的哪个位置，没解析到的照字面算。只用来判断往哪个目录引和写进违规清单，查有没有引到某个模块用 `to`。 */
const pointsTo = (e: ImportEdge) => e.to ?? e.unresolved
/** 违规清单里的一条：引的是仓库内的模块就写模块名，引的是包就写包名。 */
const describeEdge = (e: ImportEdge) => `${e.from} → ${pointsTo(e) ?? e.spec}`

// 浏览器半侧 client/*：独立编译，只许 import 本目录、src/gui/contract（视图与命令的契约），以及宿主
// 浏览器模块表提供的运行时（react、cordis 等，构建时 external）；src/ 任何模块不许 import client/。
const clientModules = parseDirectory('client')
const clientEdges = clientModules.flatMap(m => m.edges)
const CLIENT_ALLOWED_SRC = new Set(['gui/contract'])

// 界面分两半：壳是挂到 DSH 上的那一半（网关实现、挂载入口、只有 DSH 才有的插槽），其余是内核，换宿主时照用。
// 内核的产品文件不引壳；内核的测试搭环境时可以引。
/** 壳的文件：以斜杠结尾的是整个目录，其余是模块名。client/index 只转出壳的入口，也算壳。 */
const CLIENT_SHELL = ['client/hosts/dsh/', 'client/index']
const isInShellEntry = (mod: string, entry: string) => entry.endsWith('/') ? mod.startsWith(entry) : mod === entry
const isShell = (mod: string) => CLIENT_SHELL.some(entry => isInShellEntry(mod, entry))
/** 测试和只给测试用的辅助文件（*.spec、*.fake、test-*）。 */
const isClientTestFile = (mod: string) => /(\.(spec|fake)|\/test-[^/]+)$/.test(mod)

/** 内核的产品文件引壳的边，类型也算。 */
function kernelToShell(imports: readonly ImportEdge[]): string[] {
  return imports.filter((e) => {
    const to = pointsTo(e)
    return to !== undefined && isShell(to) && !isShell(e.from) && !isClientTestFile(e.from)
  }).map(describeEdge)
}

describe('取引用的办法：各种写法都认得，规则才不会漏', () => {
  const toKvTable = (isTypeOnly: boolean, names?: string[], spec = '../kv-table.ts') => ({ spec, to: 'kv-table', isTypeOnly, names })
  it.each<[string, string, Omit<ImportEdge, 'from'>[]]>([
    ['具名引用，按原名记', `import { a as b } from '../kv-table.ts'`, [toKvTable(false, ['a'])]],
    ['整个引进来', `import * as all from '../kv-table.ts'`, [toKvTable(false, ['*'])]],
    ['只为副作用', `import '../kv-table.ts'`, [toKvTable(false)]],
    ['只引类型', `import type { A } from '../kv-table.ts'`, [toKvTable(true, ['A'])]],
    ['每一项都标了 type', `import { type A, type B } from '../kv-table.ts'`, [toKvTable(true, ['A', 'B'])]],
    ['有一项没标 type', `import { type A, b } from '../kv-table.ts'`, [toKvTable(false, ['A', 'b'])]],
    ['再导出，前面紧跟着类型声明', `export type A = string\n\nexport { b, type C } from '../kv-table.ts'`, [toKvTable(false, ['b', 'C'])]],
    ['全部再导出', `export * from '../kv-table.ts'`, [toKvTable(false, ['*'])]],
    ['只再导出类型', `export type { A } from '../kv-table.ts'`, [toKvTable(true, ['A'])]],
    ['内联类型', `let a: import('../kv-table.ts').A.B`, [toKvTable(true, ['A'])]],
    ['整个模块的类型', `let a: typeof import('../kv-table.ts')`, [toKvTable(true)]],
    ['动态引用', `await import('../kv-table.ts')`, [toKvTable(false)]],
    ['动态引用，路径写在常量里', `const path = '../kv-table.ts' as const\nawait import(path)`, [toKvTable(false)]],
    ['动态引用，常量写在后面', `const load = () => import(path)\nconst path = '../kv-table.ts'`, [toKvTable(false)]],
    ['动态引用，只认自己作用域里的常量', `function f() { const path = 'node:fs'; return import(path) }\nfunction g() { const path = '../gui/contract.ts'; return path }`, [{ spec: 'node:fs', isTypeOnly: false }]],
    ['动态引用，里层的常量盖住外层的', `const path = '../gui/contract.ts'\nfunction f() { const path = '../kv-table.ts'; return import(path) }`, [toKvTable(false)]],
    ['动态引用，参数盖住同名常量', `const path = '../gui/contract.ts'\nconst load = (path: string) => import(path)`, []],
    ['require', `require('../kv-table.ts')`, [toKvTable(false)]],
    ['import 等号', `import type all = require('../kv-table.ts')`, [toKvTable(true)]],
    ['类型扩充', `declare module '../kv-table.ts' { interface A { b: 1 } }`, [toKvTable(true)]],
    ['reference 指令', `/// <reference path="../kv-table.ts" />`, [toKvTable(true)]],
    ['扩展名写成 .js', `import { a } from '../kv-table.js'`, [toKvTable(false, ['a'], '../kv-table.js')]],
    ['按本包的名字引自己', `import { apply } from 'dsh-plastic-memory'`, [{ spec: 'dsh-plastic-memory', to: 'index', isTypeOnly: false, names: ['apply'] }]],
    ['引到界面', `import { a } from '../../client/nav.ts'`, [{ spec: '../../client/nav.ts', to: 'client/nav', isTypeOnly: false, names: ['a'] }]],
    ['引的文件不存在，只照字面记路径', `import { a } from './missing.ts'`, [{ spec: './missing.ts', unresolved: 'base/missing.ts', isTypeOnly: false, names: ['a'] }]],
    ['有同名文件但扩展名不对，不算引到它', `import '../scope.mts'`, [{ spec: '../scope.mts', unresolved: 'scope.mts', isTypeOnly: false }]],
    ['没写扩展名，不算引到它', `import '../scope'`, [{ spec: '../scope', unresolved: 'scope', isTypeOnly: false }]],
    ['包和内置模块', `import { z } from 'zod'\nimport { join } from 'node:path'`, [{ spec: 'zod', isTypeOnly: false, names: ['z'] }, { spec: 'node:path', isTypeOnly: false, names: ['join'] }]],
    ['注释和字符串里的不算', `// import { a } from '../kv-table.ts'\nconst text = \`\nimport { a } from '../kv-table.ts'\n\``, []],
  ])('%s', (_, text, expected) => {
    expect(parseModule('src/base/probe.ts', text).edges).toEqual(expected.map(e => ({ from: 'base/probe', ...e })))
  })

  it('界面引契约，按界面自己的解析配置找到同一个模块', () => {
    expect(parseModule('client/ui/probe.tsx', `import type { A } from '../../src/gui/contract.ts'`).edges.map(describeEdge)).toEqual(['client/ui/probe → gui/contract'])
  })

  it.each([
    ['文件不存在', undefined],
    ['JSON 写坏了', `{ "compilerOptions": { `],
    ['选项的值不合法', `{ "compilerOptions": { "moduleResolution": "oops" } }`],
    ['继承的配置不存在', `{ "extends": "./missing.json" }`],
  ])('tsconfig 用不了就报错，不按默认选项接着查：%s', (_, text) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-import-direction-'))
    try {
      if (text !== undefined) writeFileSync(join(dir, 'tsconfig.json'), text)
      expect(() => compilerOptionsOf(join(dir, 'tsconfig.json'))).toThrow('tsconfig.json')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('子目录里的声明文件和 .tsx 都扫，别的文件不扫', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-import-direction-'))
    try {
      mkdirSync(join(dir, 'base'))
      for (const file of ['base/host.d.ts', 'page.tsx', 'notes.md']) writeFileSync(join(dir, file), '')
      expect(listSourceFiles(dir)).toEqual(['base/host.d.ts', 'page.tsx'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('发布隔离', () => {
  // src/entry 和 src/hosts/antigravity 不进 DSH 的包。构建配置里的 exclude 只是不主动收它们，
  // 被别的模块引用时仍会编进去，所以要有这条规则。各宿主的接线互不引用。
  const hostOf = (mod: string): string | undefined => /^hosts\/([^/]+)\//.exec(mod)?.[1]
  function releaseViolations(graph: readonly ImportEdge[]): string[] {
    return graph.filter(e => {
      const to = pointsTo(e)
      if (to === undefined) return false
      if (e.from.startsWith('entry/')) return to.startsWith('hosts/')
      const [fromHost, toHost] = [hostOf(e.from), hostOf(to)]
      if (fromHost !== undefined && toHost !== undefined && fromHost !== toHost) return true
      return !excludedFromDsh(e.from) && excludedFromDsh(to)
    }).map(describeEdge)
  }

  it.each(['entry/setup/page', 'entry/mcp/server', 'entry/hook/main', 'hosts/antigravity/session'])('%s 归接线层', mod => {
    expect(layerOf(mod)).toBe('entry')
  })

  it('宿主构建范围内的模块不引被排除的目录，entry 不引 hosts，各宿主的接线互不引用，类型引用也算', () => {
    expect(releaseViolations(edges)).toEqual([])
  })

  it.each(['entry/setup/probe', 'hosts/antigravity/probe'])('反例会报核心引 %s，接线层只引类型也会报', mod => {
    const core = parseModule('src/assembly/probe.ts', `import '../${mod}.ts'`)
    const host = parseModule('src/hosts/dsh/probe.ts', `import type { A } from '../../${mod}.ts'`)
    const raw = [...core.edges, ...host.edges]
    // 假模块不落盘，引用解析不到；目录建起来之后解析得到。两种边都要报。
    expect(releaseViolations(raw)).toEqual([`assembly/probe → ${mod}.ts`, `hosts/dsh/probe → ${mod}.ts`])
    const resolved = raw.map(e => ({ ...e, to: mod, unresolved: undefined }))
    expect(releaseViolations(resolved)).toEqual([
      `assembly/probe → ${mod}`, `hosts/dsh/probe → ${mod}`,
    ])
  })

  it('反例会报入口引任一宿主，适配层引入口和入口引同层模块不报', () => {
    const entry = parseModule('src/entry/mcp/probe.ts', `import type { A } from '../../hosts/dsh/config.ts'
import '../../hosts/antigravity/probe.ts'
import '../setup/probe.ts'`)
    const host = parseModule('src/hosts/antigravity/probe.ts', `import '../../entry/mcp/probe.ts'`)
    expect(releaseViolations([...entry.edges, ...host.edges])).toEqual([
      'entry/mcp/probe → hosts/dsh/config', 'entry/mcp/probe → hosts/antigravity/probe.ts',
    ])
  })

  it('反例会报一个宿主的接线引另一个宿主的，只引类型也会报', () => {
    const other = parseModule('src/hosts/antigravity/probe.ts', `import type { A } from '../dsh/config.ts'
import './session.ts'`)
    expect(releaseViolations(other.edges)).toEqual(['hosts/antigravity/probe → hosts/dsh/config'])
  })

  it('类型检查包含入口和两套宿主接线，构建只产出 DSH 接线', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-build-'))
    try {
      const sources = ['entry/setup', 'hosts/antigravity', 'hosts/dsh']
      for (const path of sources) {
        mkdirSync(join(dir, 'src', path), { recursive: true })
        writeFileSync(join(dir, 'src', path, 'probe.ts'), 'export {}')
      }
      const config = (name: string) => {
        const file = join(dir, name)
        copyFileSync(name, file)
        const { config } = ts.readConfigFile(file, ts.sys.readFile)
        const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dir, undefined, file)
        expect(parsed.errors).toEqual([])
        return parsed
      }
      expect(config('tsconfig.json').fileNames.map(normalize).sort()).toEqual(sources.map(path => join(dir, 'src', path, 'probe.ts')))
      const { fileNames, options } = config('tsconfig.build.json')
      const emitted: string[] = []
      ts.createProgram(fileNames, options).emit(undefined, file => emitted.push(normalize(file)))
      expect(emitted).toEqual([join(dir, 'lib/hosts/dsh/probe.js')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('import 方向', () => {
  it('src 下每个模块都归入某一层', () => {
    expect(modules.length).toBeGreaterThan(0)
    expect(modules.filter(m => layerOf(m) === undefined)).toEqual([])
  })

  /** 相对引用里没有解析到 src 内已知模块的。 */
  function unknownTargets(graph: readonly ImportEdge[]): string[] {
    const known = new Set(modules)
    return graph.filter(e => e.unresolved !== undefined || (e.to !== undefined && !known.has(e.to))).map(e => `${e.from} → ${e.spec}`)
  }

  it('相对 import 都解析到 src 内已知模块', () => {
    expect(unknownTargets(edges)).toEqual([])
  })

  it('反例会报：引的文件不存在，哪怕有个只差扩展名的同名文件；引到 src 外面', () => {
    const { edges: wrong } = parseModule('src/base/probe.ts', `import '../scope.ts'\nimport '../scope.mts'\nimport './missing.ts'\nimport '../../client/nav.ts'`)
    expect(unknownTargets(wrong)).toEqual(['base/probe → ../scope.mts', 'base/probe → ./missing.ts', 'base/probe → ../../client/nav.ts'])
  })

  it('每层只 import 本层及更低层（登记例外除外）', () => {
    const violations: string[] = []
    for (const e of edges) {
      const to = e.to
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
      .filter(e => e.to === 'runtime' && (e.names === undefined || e.names.some(name => name === 'resolveWorkspacePath' || name === '*')))
      .map(e => e.from)
    expect(users).toEqual(['hosts/dsh/attribution'])
  })

  it('例外表没有失效条目', () => {
    const present = new Set(edges.map(describeEdge))
    const stale = ALLOWED_EXCEPTIONS
      .map(e => `${e.from} → ${e.to}`)
      .filter(key => !present.has(key))
    expect(stale).toEqual([])
  })
})

/** 登记在案的循环引用，一组是缠在一起的几个文件，每行写一个文件引了组里的谁。只许删：切断了一条就从这里拿掉，不加新的。 */
const KNOWN_CYCLES: readonly (readonly string[])[] = [
  [
    'client/library/MemoryDetail → client/library/RecentActions',
    'client/library/RecentActions → client/library/MemoryDetail',
  ],
  [
    'client/pending/model-edit → client/pending/unified',
    'client/pending/rule-edit → client/pending/model-edit、client/pending/suggestion',
    'client/pending/suggestion → client/pending/model-edit、client/pending/rule-edit',
    'client/pending/unified → client/pending/model-edit、client/pending/suggestion',
  ],
  [
    'governance/decisions → governance/instructions、governance/rule-edit',
    'governance/instructions → governance/decisions',
    'governance/rule-edit → governance/instructions',
  ],
  [
    'governance/dreams-gate → governance/dreams-records',
    'governance/dreams-records → governance/dreams-gate、governance/session-review',
    'governance/session-review → governance/dreams-gate',
  ],
  [
    'search/dialogue-candidates → search/host-dialogue-hits',
    'search/host-dialogue-hits → search/dialogue-candidates',
  ],
  [
    'search/memory-candidates → search/topic-context',
    'search/topic-context → search/memory-candidates',
  ],
  [
    'storage/frontmatter → storage/table',
    'storage/history → storage/frontmatter、storage/table',
    'storage/table → storage/history',
  ],
  [
    'storage/project-folder → storage/sidecar',
    'storage/root-contract → storage/project-folder',
    'storage/root-lock → storage/root-contract',
    'storage/sidecar → storage/root-lock',
  ],
  [
    'tools/dialogue-search → tools/search',
    'tools/memory-quotes → tools/dialogue-search、tools/search',
    'tools/search → tools/dialogue-search、tools/memory-quotes、tools/search-budget、tools/search-history',
    'tools/search-budget → tools/dialogue-search、tools/memory-quotes、tools/search、tools/search-history',
    'tools/search-history → tools/search',
  ],
  [
    'tools/dreams-drill → tools/dreams-review',
    'tools/dreams-review → tools/dreams-drill',
  ],
]

describe('循环引用只减不增', () => {
  it('绕得回来的引用只有登记的这些，类型引用也算', () => {
    expect(cyclesIn([...edges, ...clientEdges])).toEqual(KNOWN_CYCLES.flat().sort())
  })

  it('两个文件互引、绕一圈回来、已有的环里又多一条、引自己，都会报；单向的不报', () => {
    const edge = (from: string, to: string): ImportEdge => ({ from, to, spec: to, isTypeOnly: true })
    const known = [edge('base/a', 'base/b'), edge('base/b', 'base/c'), edge('base/c', 'base/a'), edge('base/c', 'base/leaf')]
    expect(cyclesIn(known)).toEqual(['base/a → base/b', 'base/b → base/c', 'base/c → base/a'])
    expect(cyclesIn([...known, edge('base/b', 'base/a')])).toEqual(['base/a → base/b', 'base/b → base/a、base/c', 'base/c → base/a'])
    expect(cyclesIn([edge('base/self', 'base/self')])).toEqual(['base/self → base/self'])
  })
})

/** 界面、宿主接线和工具绑定：换个宿主就用不上的那几层。 */
const HOST_SIDE = /^(gui\/|hosts\/|tools\/[^/]+-tool$)/

/** 从一个目录的模块沿引用（类型也算）走到底，列出踏进界面、宿主接线、工具绑定的那几条引用。 */
function hostSideEdges(dir: string, graph: readonly ImportEdge[]): string[] {
  const reached = reachableFrom(graph.map(e => e.from).filter(m => m.startsWith(dir)), outgoingOf(graph))
  return graph.filter(e => reached.has(e.from) && !HOST_SIDE.test(e.from) && e.to !== undefined && HOST_SIDE.test(e.to)).map(describeEdge)
}

describe.each([['工具定义', 'tool-defs/'], ['核心装配', 'assembly/']])('%s的依赖方向', (subject, dir) => {
  const imports = edges.filter(e => e.from.startsWith(dir))

  it(`${subject}沿引用走到底碰不到界面、工具绑定和宿主接线，类型引用也算`, () => {
    expect(imports.length).toBeGreaterThan(0)
    expect(hostSideEdges(dir, edges)).toEqual([])
  })

  it(`反例会报：${subject}直接引的，和隔着几层引到的`, () => {
    const added = [
      parseModule(`src/${dir}probe.ts`, `import type { A } from '../tools/save-tool.ts'`),
      parseModule('src/scope.ts', `import type { A } from './gui/contract.ts'\nlet b: import('./hosts/dsh/config.ts').B`),
    ].flatMap(m => m.edges)
    expect(hostSideEdges(dir, [...edges, ...added])).toEqual(expect.arrayContaining([`${dir}probe → tools/save-tool`, 'scope → gui/contract', 'scope → hosts/dsh/config']))
  })

  it(`${subject}不引宿主包，类型也不引`, () => {
    expect(imports.filter(e => e.spec.startsWith(FRAMEWORK_PREFIX)).map(describeEdge)).toEqual([])
  })
})

/** 代码里（注释不算）提到环境变量 DSH_HOME：写成属性名或字符串都算。 */
function readsDshHome({ source }: SourceModule): boolean {
  if (!source.text.includes('DSH_HOME')) return false
  let isFound = false
  const visit = (node: ts.Node) => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'DSH_HOME') isFound = true
    else ts.forEachChild(node, visit)
  }
  visit(source)
  return isFound
}

describe('DSH 的目录在哪只有几处自己认', () => {
  it('读 DSH_HOME 的只有 hosts/dsh/*；别处要的位置由接线算好给', () => {
    const readers = srcModules.filter(readsDshHome).map(m => m.name)
    expect(readers.filter(m => !m.startsWith('hosts/dsh/'))).toEqual([])
    expect(readers).toContain('hosts/dsh/data-dir')
  })

  it.each([
    ['取属性', `const home = process.env.DSH_HOME`, true],
    ['下标取', `const home = process.env['DSH_HOME']`, true],
    ['解构', `const { DSH_HOME: home } = process.env`, true],
    ['只在注释里提到', `// 默认看 DSH_HOME\nconst home = ''`, false],
    ['只在一句话里提到', `const advice = '检查 DSH_HOME 的设置'`, false],
  ])('%s：该报的报，不该报的不报', (_, text, isReported) => {
    expect(readsDshHome(parseModule('src/base/probe.ts', text))).toBe(isReported)
  })
})

describe('读会话日志的一层', () => {
  it('session-log 只 import 叶子，连 type-only 也不引执行器、存储和宿主包', () => {
    const own = edges.filter(e => e.from === 'session-log')
    expect(own.filter(e => e.spec.startsWith(FRAMEWORK_PREFIX)).map(e => e.spec)).toEqual([])
    expect(own.map(e => e.to).filter(to => to !== undefined && layerOf(to) !== 'leaf')).toEqual([])
  })

  it('tools/source 的事件类型从 session-log 导入，不自己再定义一份', () => {
    expect(edges.some(e => e.from === 'tools/source' && e.to === 'session-log')).toBe(true)
    expect(srcModules.find(m => m.name === 'tools/source')!.source.text).not.toMatch(/interface RawEvent\b/)
  })
})

describe('import 方向：GUI 两条边', () => {
  it('执行器不 import GUI 层；GUI 层不 import 绑定层', () => {
    const violations = edges
      .filter(e => e.to !== undefined && ((layerOf(e.from) === 'executor' && layerOf(e.to) === 'gui')
        || (layerOf(e.from) === 'gui' && layerOf(e.to) === 'binding')))
      .map(describeEdge)
    expect(violations).toEqual([])
  })

  it('src/ 不 import client/', () => {
    const violations = edges
      .filter(e => e.to?.startsWith('client/') === true)
      .map(e => `${e.from} → ${e.spec}`)
    expect(violations).toEqual([])
  })

  it('client/ 只 import 本目录与 src/gui/contract；包清单只有设置页能引，而且只引版本号', () => {
    // 整个引进来会把清单全文打进界面
    const isPluginVersion = (e: ImportEdge) =>
      e.from === 'client/hosts/dsh/settings/SettingsPage' && pointsTo(e) === 'package.json' && e.names?.join() === 'version'
    // 裸包名由构建的 external 白名单与工厂格式测试把关
    const violations = clientEdges
      .filter((e) => {
        const to = pointsTo(e)
        return to !== undefined && !to.startsWith('client/') && !CLIENT_ALLOWED_SRC.has(to) && !isPluginVersion(e)
      })
      .map(e => `${e.from} → ${e.spec}`)
    expect(violations).toEqual([])
  })

  it('界面里只有入口 client/hosts/dsh/index.tsx 引网关的 DSH 实现，别的产品代码只认 client/gateway 的接口', () => {
    const importers = clientEdges
      .filter(e => !e.from.endsWith('.spec') && e.from !== 'client/test-utils')
      .filter(e => e.to === 'client/hosts/dsh/gateway-dsh')
      .map(e => e.from)
    expect(importers).toEqual(['client/hosts/dsh/index'])
  })
})

describe('界面契约能在浏览器里运行', () => {
  const isContract = (mod: string) => /^gui\/contract(-[a-z-]+)?$/.test(mod)

  /** 从全部契约文件沿引用（含类型）走到底，列出不该碰到的边：叶子和契约文件以外的模块，zod 以外的包（含 node:*）。 */
  function contractViolations(graph: readonly ImportEdge[]): string[] {
    const reached = reachableFrom(modules.filter(isContract), outgoingOf(graph))
    return graph.filter(e => reached.has(e.from) && (e.to === undefined ? e.spec !== 'zod' : !isContract(e.to) && layerOf(e.to) !== 'leaf')).map(describeEdge)
  }

  it('契约文件沿引用走到底只有叶子模块和 zod，类型引用也算', () => {
    expect(modules.filter(isContract).length).toBeGreaterThan(1)
    expect(contractViolations(edges)).toEqual([])
  })

  it('契约只引存储的一个类型也会报：沿着它能走到 node:*', () => {
    const { edges: typeOnly } = parseModule('src/gui/contract-detail.ts', `import type { MemoryTable } from '../storage/table.ts'`)
    expect(contractViolations([...edges, ...typeOnly])).toContain('storage/table → node:path')
  })
})

describe('界面内核不引壳', () => {
  it('内核的产品文件不 import 壳的文件，类型也不引', () => {
    expect(kernelToShell(clientEdges)).toEqual([])
  })

  it('引目录里的、引根下单个文件的、只引类型的都会报；壳引壳、壳引内核、内核的测试引壳不报', () => {
    const edgesOf = (file: string, spec: string, isTypeOnly = false) => parseModule(file, `import ${isTypeOnly ? 'type ' : ''}{ a } from '${spec}'`).edges
    expect(kernelToShell([
      ...edgesOf('client/locales.ts', './hosts/dsh/settings/config.ts'),
      ...edgesOf('client/library/timeline.tsx', '../hosts/dsh/host.ts', true),
      ...edgesOf('client/hosts/dsh/chat/index.tsx', '../host.ts', true),
      ...edgesOf('client/index.tsx', './hosts/dsh/index.tsx'),
      ...edgesOf('client/hosts/dsh/index.tsx', '../../gateway.ts'),
      ...edgesOf('client/library/LibraryTab.spec.tsx', '../hosts/dsh/host.ts', true),
      ...edgesOf('client/test-utils.tsx', './hosts/dsh/gateway-dsh.ts'),
      ...edgesOf('client/gateway.ts', './session-pick.ts'),
      ...edgesOf('client/gateway.ts', './index.tsx'),
    ])).toEqual(['client/locales → client/hosts/dsh/settings/config', 'client/library/timeline → client/hosts/dsh/host', 'client/gateway → client/index'])
  })

  it('壳的清单没有失效条目', () => {
    expect(CLIENT_SHELL.filter(entry => !clientModules.some(m => isInShellEntry(m.name, entry)))).toEqual([])
  })
})

describe('治理层只经 KvTable 接口用侧表', () => {
  it('governance/* 不 import 存储实现（sidecar、file-table）；对 storage/* 的引用全是 type-only，换存储后端只换实现', () => {
    const violations = edges
      .filter(e => layerOf(e.from) === 'governance' && e.to?.startsWith('storage/') === true)
      .filter(e => e.to === 'storage/sidecar' || e.to === 'storage/file-table' || !e.isTypeOnly)
      .map(e => `${describeEdge(e)}${e.isTypeOnly ? '（type）' : ''}`)
    expect(violations).toEqual([])
    // 忽略表就是这样接进来的：只认 kv-table 的接口
    expect(edges.filter(e => e.from === 'governance/advice-ignores').map(e => e.to ?? e.spec)
      .filter(to => to.startsWith('storage/') || to === 'kv-table')).toEqual(['kv-table'])
  })
})

describe('client/ 不留无引用的代码与文案', () => {
  const isSpec = (mod: string) => mod.endsWith('.spec')
  const productModules = clientModules.filter(m => !isSpec(m.name) && !m.name.startsWith('client/locales'))
  /** 构建入口（scripts/build-client.ts）与测试配置（vitest.config.ts 的 setupFiles）直接引用、不经 import 的文件。 */
  const ROOTS = new Set(['client/index', 'client/test-setup'])

  /** 没人引用的模块。声明文件不算：全局声明不用谁引它就生效。 */
  function unreferenced(sources: readonly SourceModule[]): string[] {
    const importedBy = (keep: (from: string) => boolean) => new Set(sources.flatMap(m => m.edges).filter(e => keep(e.from)).map(e => e.to))
    const byProduct = importedBy(from => !isSpec(from))
    const bySpec = importedBy(isSpec)
    const isTestHelper = (mod: string) => /(\.fake|\/test-[^/]+)$/.test(mod)
    return sources.filter(m => !m.source.isDeclarationFile).map(m => m.name)
      .filter(mod => !isSpec(mod) && !ROOTS.has(mod))
      .filter(mod => !byProduct.has(mod) && !(isTestHelper(mod) && bySpec.has(mod)))
  }

  it('每个非测试模块都被别的产品代码 import；测试辅助（*.fake、test-*）都被某个测试用到', () => {
    expect(unreferenced(clientModules)).toEqual([])
  })

  it('没人引的模块会报，没人引的全局声明不报；声明文件的方向照查', () => {
    const declaration = parseModule('client/global.d.ts', `interface Window { demo: import('./hosts/dsh/host.ts').Host }`)
    expect(unreferenced([...clientModules, declaration, parseModule('client/lonely.ts', '')])).toEqual(['client/lonely'])
    expect(kernelToShell(declaration.edges)).toEqual(['client/global → client/hosts/dsh/host'])
  })

  it('视图没就绪的提示只有一个组件（ViewMessage）：别处不另写一份', () => {
    const owners = productModules.filter(m => m.source.text.includes("'view.error'")).map(m => m.name)
    expect(owners).toEqual(['client/library/shared'])
  })

  it('每条界面文案键都有引用：字面出现，或由带前缀的模板串拼出（如 `budget.part.${key}`）', () => {
    const source = productModules.map(m => m.source.text).join('\n')
    const isReferenced = (key: string) => ["'", '"', '`'].some(q => source.includes(`${q}${key}${q}`))
      || [...key.matchAll(/\./g)].some(m => source.includes(`\`${key.slice(0, m.index + 1)}\${`))
    expect(Object.keys(clientZh).length).toBeGreaterThan(0)
    expect(Object.keys(clientZh).filter(key => !isReferenced(key))).toEqual([])
  })
})

describe('核心不认识 DSH：宿主的包只在 hosts/dsh/* 和绑定层', () => {
  const mayTouchHost = (mod: string) => mod.startsWith('hosts/dsh/') || layerOf(mod) === 'binding'
  const violationsIn = (graph: readonly ImportEdge[]) => graph.filter(e => e.spec.startsWith(FRAMEWORK_PREFIX) && !mayTouchHost(e.from)).map(describeEdge)
  const violationsOf = (text: string) => violationsIn(parseModule('src/base/probe.ts', text).edges)

  it('别的模块不引宿主的包，类型也不引', () => {
    expect(violationsIn(edges)).toEqual([])
  })

  it('反例会报：声明文件引宿主类型、扩充宿主类型表；hosts/dsh/* 的声明文件可以', () => {
    const text = `import type { ContextFormed } from '@deepseek-ai/dsh-llm'\ndeclare module '@deepseek-ai/dsh-llm/types' { interface A { b: ContextFormed } }`
    const declarations = ['src/base/host.d.ts', 'src/hosts/dsh/host.d.ts'].flatMap(file => parseModule(file, text).edges)
    expect(violationsIn(declarations)).toEqual(['base/host → @deepseek-ai/dsh-llm', 'base/host → @deepseek-ai/dsh-llm/types'])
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
  ])('反例会报：%s', (_, text, pkg) => {
    expect(violationsOf(text)).toEqual([`base/probe → ${pkg}`])
  })

  it('常量里是别的包，或常量没拿去引用，不算', () => {
    expect(violationsOf(`const pkg = '@node-rs/jieba'\nconst m = await import(pkg)\nconst name = '@deepseek-ai/dsh-llm'`)).toEqual([])
  })

  it('注释和普通文字里提到不算', () => {
    expect(violationsOf(`// 见 @deepseek-ai/dsh-llm\nconst advice = '调 @deepseek-ai/dsh-llm 的设置'`)).toEqual([])
  })
})
