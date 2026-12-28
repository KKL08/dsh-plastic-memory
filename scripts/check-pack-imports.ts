/**
 * 核对发布包里服务端产物引的包和清单声明的依赖：引了没声明的，用户装上后可能加载失败；声明了没引用的，白占用户的安装。
 * 查 lib/ 下除浏览器产物 lib/client.js 之外的 .js、.mjs、.cjs，声明指 dependencies、peerDependencies、optionalDependencies。
 * 只认写成字符串的 import、export … from、import() 和 require()（含 createRequire 返回的函数和它们的 resolve），模板字符串里包名写死、只有子路径插值的也认；包名放在变量里的看不到，登记在 LOADED_BY_VARIABLE 里。
 *
 * 用法：node scripts/check-pack-imports.ts <解开的包目录>（由 check-pack-whitelist.sh 调用）
 */
import { readdirSync, readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join } from 'node:path'
import ts from 'typescript'

/** 服务端只引类型的包和各自的理由：编译后不留 import，声明了没引用不报。 */
const TYPE_ONLY: Readonly<Record<string, string>> = {
  '@deepseek-ai/cordis': '插件由宿主的 cordis 加载，要声明成 peer',
}

/** 包名放在变量里、运行时才加载的包，在哪个文件里和各自的理由：算作那个文件引用了它，必须有声明。 */
const LOADED_BY_VARIABLE: Readonly<Record<string, { file: string; reason: string }>> = {
  '@node-rs/jieba': { file: 'lib/search/jieba-segmenter.js', reason: '可选依赖，没装上时退回二元切分；写成变量，类型检查才不要求装它' },
}

const isCreateRequire = (node: ts.Node): boolean =>
  ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'createRequire'

function importedSpecifiers(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest)
  const found: string[] = []
  const loaders = new Set(['require'])
  // 先收齐接收 createRequire 返回值的变量：函数体里可以用到写在后面的变量
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && isCreateRequire(node.initializer)) loaders.add(node.name.text)
    ts.forEachChild(node, collect)
  }
  const isLoader = (callee: ts.Expression): boolean => {
    const target = ts.isPropertyAccessExpression(callee) && callee.name.text === 'resolve' ? callee.expression : callee
    return isCreateRequire(target) || (ts.isIdentifier(target) && loaders.has(target.text))
  }
  const visit = (node: ts.Node): void => {
    let specifier: ts.Expression | undefined
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || isLoader(node.expression))) specifier = node.arguments[0]
    if (specifier !== undefined && ts.isStringLiteralLike(specifier)) found.push(specifier.text)
    // 插值前已经写到包名后面的斜杠，包名就是确定的
    else if (specifier !== undefined && ts.isTemplateExpression(specifier) && /^(@[^/]+\/)?[^@/]+\//.test(specifier.head.text)) found.push(specifier.head.text)
    ts.forEachChild(node, visit)
  }
  collect(source)
  visit(source)
  return found
}

const root = process.argv[2]
if (root === undefined) {
  console.error('usage: check-pack-imports.ts <package-dir>')
  process.exit(2)
}

const importers = new Map(Object.entries(LOADED_BY_VARIABLE).map(([name, { file }]) => [name, [file]]))
const files = readdirSync(join(root, 'lib'), { recursive: true, encoding: 'utf8' })
  .filter(file => /\.[cm]?js$/.test(file) && file !== 'client.js').sort()
for (const file of files) {
  for (const specifier of importedSpecifiers(join(root, 'lib', file))) {
    if (specifier.startsWith('.') || isBuiltin(specifier)) continue
    const name = specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/')
    const from = importers.get(name) ?? []
    if (!from.includes(`lib/${file}`)) importers.set(name, [...from, `lib/${file}`])
  }
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
const declared = new Map(['dependencies', 'peerDependencies', 'optionalDependencies']
  .flatMap(field => Object.keys(manifest[field] ?? {}).map(name => [name, field] as const)))

const problems = [
  ...[...importers].filter(([name]) => !declared.has(name)).map(([name, from]) => `undeclared package ${name}: imported by ${from.join(', ')}`),
  ...[...declared].filter(([name]) => !importers.has(name) && !Object.hasOwn(TYPE_ONLY, name))
    .map(([name, field]) => `unused package ${name}: listed in ${field}, imported by no server file`),
].sort()
for (const problem of problems) console.log(problem)
console.log(`imports: ${files.length} server files, ${importers.size} packages imported, ${declared.size} declared`)
if (problems.length > 0) process.exit(1)
