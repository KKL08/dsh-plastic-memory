import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// 用 TypeScript 自己的语法树和模块解析取引用关系，不执行源码，也不做类型检查。
// 模块名：src 下的写成相对 src 的路径（`gui/contract`），仓库里别处的写成相对仓库根的路径（`client/nav`），都不带扩展名；声明文件和同名的源文件算同一个模块。

// 每个语法节点都要过一遍的几个函数先取出来：在 vitest 里每次写 ts.xxx 都多一层转发，全仓扫下来明显变慢。
const { forEachChild, isCallExpression, isExportDeclaration, isImportDeclaration, isImportEqualsDeclaration, isImportTypeNode, isModuleDeclaration } = ts

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SOURCE_FILE = /\.[cm]?tsx?$/
const EXTENSION = /(\.d)?\.[cm]?tsx?$/

export interface ImportEdge {
  from: string
  /** 源码里写的引用路径或包名。 */
  spec: string
  /** 解析到的仓库内模块；引的是包或 Node 内置模块、或解析不到时没有。 */
  to?: string
  /** 相对引用没解析到仓库里的模块时，照字面拼出来的路径，扩展名照写。只说明它指着哪儿，不算引到了那个模块。 */
  unresolved?: string
  isTypeOnly: boolean
  /** 引了哪几个导出名，`import * as` 和 `export *` 记作 `*`；没有这一项就是整个模块（动态引用、只为副作用的引用、类型扩充等）。 */
  names?: string[]
}

export interface SourceModule { name: string; source: ts.SourceFile; edges: ImportEdge[] }

const posixPath = (path: string) => path.replaceAll('\\', '/')
const repoPath = (file: string) => posixPath(relative(ROOT, file)).replace(/^src\//, '')
const moduleName = (file: string) => repoPath(file).replace(EXTENSION, '')

/** 只取编译选项，不列文件。配置读不到、写坏了、选项不合法都抛错，免得按默认选项接着解析。 */
export function compilerOptionsOf(file: string): ts.CompilerOptions {
  const { config, error } = ts.readConfigFile(file, ts.sys.readFile)
  const parsed = error === undefined ? ts.parseJsonConfigFileContent(config, { ...ts.sys, readDirectory: () => [] }, dirname(file), undefined, file) : undefined
  // 18003 是「没有匹配到文件」：上面故意不列文件，正常的配置也会报
  const problems = (parsed?.errors ?? [error!]).filter(problem => problem.code !== 18003)
  if (parsed === undefined || problems.length > 0) throw new Error(`${file} 用不了：${problems.map(problem => ts.flattenDiagnosticMessageText(problem.messageText, ' ')).join('；')}`)
  return parsed.options
}

/** 解析用哪份 tsconfig：client/ 有自己的，其余用根目录的。 */
function resolverFor(config: string) {
  const options = compilerOptionsOf(join(ROOT, config))
  const cache = ts.createModuleResolutionCache(ROOT, path => path, options)
  return (spec: string, from: string) => ts.resolveModuleName(spec, from, options, ts.sys, cache, undefined, ts.ModuleKind.ESNext).resolvedModule?.resolvedFileName
}
const resolveInClient = resolverFor('client/tsconfig.json')
const resolveInSource = resolverFor('tsconfig.json')

function targetOf(spec: string, from: string): Pick<ImportEdge, 'to' | 'unresolved'> {
  const resolved = (from.startsWith('client/') ? resolveInClient : resolveInSource)(spec, join(ROOT, from))
  if (resolved !== undefined && !resolved.includes('/node_modules/')) return { to: moduleName(resolved) }
  return spec.startsWith('.') ? { unresolved: repoPath(join(ROOT, dirname(from), spec)) } : {}
}

/** 剥掉不改变值的括号和类型断言（`as const`、`satisfies`）。 */
function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ? unwrap(node.expression) : node
}

const isTypeOnlyList = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>) => elements.length > 0 && elements.every(e => e.isTypeOnly)
const originalNames = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>) => elements.map(e => (e.propertyName ?? e.name).text)

type Reference = Pick<ImportEdge, 'spec' | 'isTypeOnly' | 'names'>

function importReference(node: ts.ImportDeclaration, spec: string): Reference {
  const clause = node.importClause
  if (clause === undefined) return { spec, isTypeOnly: false }
  const bindings = clause.namedBindings
  const named = bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements : undefined
  return {
    spec,
    // `{ type A, type B }` 这种每个具名项都带 type 的也算只引类型
    isTypeOnly: clause.isTypeOnly || (clause.name === undefined && named !== undefined && isTypeOnlyList(named)),
    names: [...clause.name === undefined ? [] : ['default'], ...named !== undefined ? originalNames(named) : bindings === undefined ? [] : ['*']],
  }
}

function exportReference(node: ts.ExportDeclaration, spec: string): Reference {
  const named = node.exportClause !== undefined && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : undefined
  return { spec, isTypeOnly: node.isTypeOnly || (named !== undefined && isTypeOnlyList(named)), names: named === undefined ? ['*'] : originalNames(named) }
}

function importTypeReference(node: ts.ImportTypeNode, spec: string): Reference {
  let name = node.qualifier
  while (name !== undefined && ts.isQualifiedName(name)) name = name.left
  return { spec, isTypeOnly: true, names: name && [name.text] }
}

/** 按作用域找一个名字的声明。绑定一个文件要些时间，用到了才建。 */
function scopeOf(source: ts.SourceFile) {
  let checker: ts.TypeChecker | undefined
  return (name: ts.Identifier) => {
    if (checker === undefined) {
      const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] }
      const host = { ...ts.createCompilerHost(options), getSourceFile: (file: string) => file === source.fileName ? source : undefined }
      checker = ts.createProgram([source.fileName], options, host).getTypeChecker()
    }
    return checker.getSymbolAtLocation(name)?.valueDeclaration
  }
}

/** 源码里引用模块的每一处：静态、再导出、动态、`import('…')` 类型、`declare module`、`require`、reference 指令。注释和普通文字不算。动态引用的参数写成同文件的字符串常量也认（按作用域认，同名的别的变量不算），别的表达式不认。 */
function referencesIn(source: ts.SourceFile): Reference[] {
  const references: Reference[] = [
    ...source.typeReferenceDirectives.map(ref => ({ spec: ref.fileName, isTypeOnly: true })),
    ...source.referencedFiles.map(ref => ({ spec: ref.fileName.startsWith('.') ? ref.fileName : `./${ref.fileName}`, isTypeOnly: true })),
  ]
  const declarationOf = scopeOf(source)
  const textOf = (node: ts.Node | undefined) => node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined
  /** 名字指着的字符串常量。 */
  const constantText = (name: ts.Identifier) => {
    const declaration = declarationOf(name)
    if (declaration === undefined || !ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) return undefined
    return (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) === 0 ? undefined : textOf(unwrap(declaration.initializer))
  }
  const add = (spec: string | undefined, describe: (spec: string) => Reference) => { if (spec !== undefined) references.push(describe(spec)) }
  const visit = (node: ts.Node) => {
    if (isImportDeclaration(node)) add(textOf(node.moduleSpecifier), spec => importReference(node, spec))
    else if (isExportDeclaration(node)) add(textOf(node.moduleSpecifier), spec => exportReference(node, spec))
    else if (isImportTypeNode(node)) add(ts.isLiteralTypeNode(node.argument) ? textOf(node.argument.literal) : undefined, spec => importTypeReference(node, spec))
    else if (isModuleDeclaration(node)) add(textOf(node.name), spec => ({ spec, isTypeOnly: true }))
    else if (isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) add(textOf(node.moduleReference.expression), spec => ({ spec, isTypeOnly: node.isTypeOnly }))
    } else if (isCallExpression(node)) {
      if (node.arguments[0] !== undefined && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        const argument = unwrap(node.arguments[0])
        add(ts.isIdentifier(argument) ? constantText(argument) : textOf(argument), spec => ({ spec, isTypeOnly: false }))
      }
    }
    forEachChild(node, visit)
  }
  visit(source)
  return references
}

/** 解析一个文件。`file` 是相对仓库根的路径，决定相对引用从哪算起；给了 `text` 就不读盘，这个文件不必真的存在。 */
export function parseModule(file: string, text = readFileSync(join(ROOT, file), 'utf8')): SourceModule {
  const source = ts.createSourceFile(file, text, { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone })
  const name = moduleName(join(ROOT, file))
  return { name, source, edges: referencesIn(source).map(reference => ({ from: name, ...targetOf(reference.spec, file), ...reference })) }
}

/** 目录下的全部 TypeScript 文件，路径相对这个目录。声明文件也在内：类型扩充不用谁引它就生效。 */
export function listSourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(posixPath).filter(file => SOURCE_FILE.test(file)).sort()
}

/** 仓库里一个目录（`src`、`client`）下的全部模块。 */
export const parseDirectory = (dir: string): SourceModule[] => listSourceFiles(join(ROOT, dir)).map(file => parseModule(`${dir}/${file}`))

/** 按出发模块归拢引用，沿引用走的时候查。 */
export type Outgoing = ReadonlyMap<string, readonly ImportEdge[]>
export function outgoingOf(edges: readonly ImportEdge[]): Outgoing {
  const outgoing = new Map<string, ImportEdge[]>()
  for (const edge of edges) {
    const own = outgoing.get(edge.from)
    if (own === undefined) outgoing.set(edge.from, [edge])
    else own.push(edge)
  }
  return outgoing
}

/** 从几个模块出发沿引用（类型也算）走到底，能到的全部模块，含出发的那几个。 */
export function reachableFrom(starts: readonly string[], outgoing: Outgoing): Set<string> {
  const reached = new Set(starts)
  for (const mod of reached) for (const { to } of outgoing.get(mod) ?? []) if (to !== undefined) reached.add(to)
  return reached
}

/** 绕得回来的引用（类型也算）：每个模块一行，写它引了环里的哪几个。 */
export function cyclesIn(edges: readonly ImportEdge[]): string[] {
  const outgoing = outgoingOf(edges)
  const reachable = new Map([...outgoing.keys()].map(mod => [mod, reachableFrom([mod], outgoing)]))
  return [...outgoing].flatMap(([from, own]) => {
    const looping = new Set(own.map(e => e.to).filter(to => to !== undefined && reachable.get(to)?.has(from) === true))
    return looping.size === 0 ? [] : [`${from} → ${[...looping].sort().join('、')}`]
  }).sort()
}
