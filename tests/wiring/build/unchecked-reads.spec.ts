import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// 不带完整性的读取守门。文件读不出时，`.list()` 里就没有那一条，`.get()` 答「没有」；拿它当「确实没有」去删、清、写完成标记，会丢数据。
// 新写的读取先用带完整性的 listChecked、getChecked；确实用不着的，在下面登记一行，写清读漏了会怎样。
// 扫三类调用：src 里所有的 `.list()`（`x['list']()`、`(x.list)()`、解构出来的 `list` 也算）；历史版本的列举自带 isComplete，
// 只收没用上它的（当场只取别的字段，或接住结果后只取、只解构出别的字段）；待决账本自己读一条的 `this.table.get()`。
// 扫不出的写法点名登记，只查还在不在。

const SRC_DIR = fileURLToPath(new URL('../../../src/', import.meta.url))
const LEDGER_FILE = 'governance/decisions.ts'

/** 为什么可以不带完整性。 */
type Kind =
  | 'display' // 只影响显示、给模型看的清单或生成的草稿
  | 'missed' // 漏了的这次不清、不处理，或多记一条；不会因此删掉、盖掉东西
  | 'recheck' // 动手前的重读，读不到就不动手
  | 'wrapper' // 包一层，由调用方判断；或同一次读取另有带完整性的一路
  | 'external' // 列的是宿主给的或内存里的清单，没有读不出的文件
  | 'todo' // 该带完整性，还没改

interface Allowed { file: string; fn: string; read: string; kind: Kind; why: string; times?: number }

const DECISIONS_LIST = 'deps.decisions.list'
const ledgerGet = (kind: Kind, why: string, fns: readonly string[]): Allowed[] => fns.map(fn => ({ file: LEDGER_FILE, fn, read: 'this.table.get', kind, why }))
const ledgerList = (kind: Kind, why: string, fns: readonly string[]): Allowed[] => fns.map(fn => ({ file: LEDGER_FILE, fn, read: 'this.table.list', kind, why }))

const ALLOWED: Allowed[] = [
  // 待决账本：列整张表
  ...ledgerList('wrapper', '给显示和找候选用；要读全的用 listAllChecked、listSettledChecked', ['list', 'listSettled', 'listOverflow']),
  ...ledgerList('missed', '过期的这次没清，下次再清', ['sweep']),
  ...ledgerList('missed', '指向被删记忆的条目多留一条，读得到之后由体检或过期清掉', ['removeByMemoryIds', 'dropResolvedFinding']),
  ...ledgerList('missed', '缺作用域的旧条目这次没补上，下次挂账再补', ['fillLegacyScopes']),
  ...ledgerList('missed', '不作清账候选，条目留着', ['ruleEntrySnapshots']),
  ...ledgerList('missed', '超限提醒多挂一条，下次冻结收成一条', ['syncOverflow']),
  ...ledgerList('missed', '这条候选这次不动，下次体检再同步；动手时另有三值定位', ['syncPromoteCandidates']),
  ...ledgerList('missed', '同一对的重复条目多留一条，下次挂账再收', ['unsettle']),
  { file: LEDGER_FILE, fn: 'dropFixedPremiseChanges', read: 'this.list', kind: 'missed', why: '修好的依据已变多挂着一条，下次体检再收' },

  // 待决账本：自己读一条
  ...ledgerGet('wrapper', '给显示和裁决前的查找用；分得开读不出的是 getChecked', ['get', 'getIncludingSettled']),
  ...ledgerGet('recheck', '认领之后重读，读不到就不写、不删', [
    'fillLegacyScopes', 'dropDuplicates', 'dropIf', 'syncGlobalDefaultClaimed', 'syncOverflow', 'syncPromoteCandidates', 'ruleEntrySnapshots', 'dropRuleEntry', 'dropFixedPremiseChanges',
    'keepGlobalDefault', 'keepGlobalDefaultLocked', 'applyRuleEdit', 'applyRuleEditLocked', 'undoRuleEdit', 'undoRuleEditLocked',
  ]),
  { file: LEDGER_FILE, fn: 'upsertClaimed', read: 'this.table.get', times: 2, kind: 'missed', why: '认领之后重读，读不到时不动它，最多另挂一条' },
  { file: LEDGER_FILE, fn: 'writeSuggestion', read: 'this.table.get', times: 3, kind: 'recheck', why: '读不到时丢掉这份建议，条目不动' },
  ...ledgerGet('recheck', '读不到时回 gone，稿不动', ['dismissReviewDraft', 'dismissDrillProposal']),
  ...ledgerGet('recheck', '读不到时返回 false，梦境按条目不在停下、按出错收', ['appendReviewReport', 'appendDreamsResult']),
  ...ledgerGet('missed', '条目没回到待处理，记忆已经还原；还成立的矛盾下次体检重新挂出', ['unsettle']),
  ...ledgerGet('missed', '没标上已撤销，再撤一次由内容指纹挡住', ['markUndone']),
  ...ledgerGet('missed', '空的运行条目多留一条', ['removeEmptyRun']),
  ...ledgerGet('missed', '回执多留一条，下次确认那一版不在了再拿掉', ['dropRecoveredVersion']),

  // 别处列待决账本
  { file: 'governance/dream-snapshots.ts', fn: 'dropReraised', read: 'this.opts.decisions.list', kind: 'missed', why: '重新挂出的矛盾多留一张卡' },
  { file: 'gui/checkup-suggestions.ts', fn: 'follow', read: DECISIONS_LIST, kind: 'missed', why: '这一条这次不生成建议' },
  { file: 'gui/commands-pending.ts', fn: 'onCandidateEntry', read: DECISIONS_LIST, times: 2, kind: 'missed', why: '认不出已有的候选条目时另记一条已结清的' },
  { file: 'tools/dreams-drill.ts', fn: 'run', read: DECISIONS_LIST, kind: 'missed', why: '少认出一处缺口，这次不补' },
  { file: 'tools/dreams-investigate.ts', fn: 'createInvestigation', read: DECISIONS_LIST, kind: 'missed', why: '漏掉的线索这次不处理，下次再来' },
  { file: 'tools/dreams-tiers.ts', fn: 'run', read: DECISIONS_LIST, kind: 'missed', why: '这一条这次不处理，下次再来' },
  { file: 'tools/related-recheck.ts', fn: 'withdrawRelatedRechecks', read: 'decisions.list', kind: 'missed', why: '复查提醒多留一条' },
  { file: 'tools/related-recheck.ts', fn: 'dropRelatedRechecks', read: 'decisions.list', kind: 'missed', why: '复查提醒多留一条，下次体检再删' },
  { file: 'tools/scan.ts', fn: 'runScan', read: DECISIONS_LIST, times: 2, kind: 'missed', why: '少聚合一条、少收一张卡；收卡前另查成员读没读全' },
  { file: 'tools/scope-preread.ts', fn: 'prereadScopes', read: DECISIONS_LIST, kind: 'display', why: '只用于评分和跨项目聚合' },

  // 别的侧表
  { file: 'governance/advice-ignores.ts', fn: 'list', read: 'this.table.list', kind: 'wrapper', why: '只供体检过滤已忽略的建议，读漏了多提示一次' },
  { file: 'governance/pending-holds.ts', fn: 'list', read: 'this.table.list', kind: 'wrapper', why: '只供体检显示暂存项' },
  { file: 'governance/auto-checkups.ts', fn: 'read', read: 'this.table.list', kind: 'display', why: '读漏的按没设显示；判断到不到期用 listChecked' },
  { file: 'governance/checkup-records.ts', fn: 'list', read: 'this.table.list', kind: 'wrapper', why: '给显示和评分用' },
  { file: 'governance/checkup-records.ts', fn: 'removeMissingWorkspaces', read: 'this.list', kind: 'missed', why: '已删项目的记录多留一条，下次再清' },
  { file: 'governance/session-activity.ts', fn: 'prune', read: 'this.deps.table.list', kind: 'missed', why: '旧的活动记录多留一条，下次启动再清' },
  { file: 'governance/snapshots.ts', fn: 'list', read: 'this.table.list', kind: 'wrapper', why: '给显示和找恢复来源用；脱敏、彻底删除用 listChecked' },
  { file: 'governance/snapshots.ts', fn: 'sweep', read: 'this.table.list', kind: 'missed', why: '过期快照这次没清，下次再清' },
  { file: 'gui/commands-query.ts', fn: 'topicGroups', read: 'deps.checkups.list', kind: 'display', why: '只显示上次整理的时间' },
  { file: 'storage/file-table.ts', fn: 'readDirs', read: 'this.opts.stats.list', kind: 'display', why: '召回次数这次按没有算；记次数时整张表另读，读不出不写' },
  { file: 'storage/file-table.ts', fn: 'scanForId', read: 'this.opts.stats.list', kind: 'display', why: '召回次数这次按没有算；记次数时整张表另读，读不出不写' },
  { file: 'storage/sidecar.ts', fn: 'list', read: 'table.list', kind: 'wrapper', why: '工作区对照包一层；建对照用 listChecked' },
  { file: 'tools/scope-preread.ts', fn: 'prereadScopes', read: 'deps.cache.list', kind: 'missed', why: '体检缓存读漏了就重查' },
  { file: 'tools/scope-preread.ts', fn: 'prereadScopes', read: 'deps.ignores?.list', kind: 'missed', why: '已忽略的建议多提示一次；清理忽略记录另看读没读全' },
  { file: 'tools/scope-preread.ts', fn: 'prereadScopes', read: 'deps.checkups?.list', kind: 'display', why: '只用于评分和显示上次体检' },
  { file: 'tools/scope-preread.ts', fn: 'prereadScopes', read: 'deps.holds?.list', kind: 'display', why: '只显示暂存项' },
  { file: 'tools/snapshot.ts', fn: 'executeSnapshotTool', read: 'deps.snapshots.list', kind: 'display', why: '列给模型看的快照清单' },
  { file: 'tools/undo.ts', fn: 'restoreDeleted', read: 'deps.snapshots.list', kind: 'missed', why: '找不到裁决时的快照就只恢复这一条，那次裁决不动' },

  // 历史版本，丢掉了 isComplete
  { file: 'commit-change.ts', fn: '[HISTORY_STEP]', read: 'store.history.list', kind: 'missed', why: '认不出上次补做写下的那一版时多写一份，不盖已有的' },
  { file: 'governance/dream-snapshots.ts', fn: 'applyDefault', read: 'store.history.list', times: 2, kind: 'todo', why: '要撤掉的那一版读不出时留着没撤，这次还原仍记成做完' },
  { file: 'governance/dream-snapshots.ts', fn: 'dropOtherVersions', read: 'this.opts.store.history.list', kind: 'todo', why: '要撤掉的那一版读不出时留着没撤，这次还原、撤回仍记成做完' },
  { file: 'governance/dream-snapshots.ts', fn: 'planFull', read: 'store.history.list', kind: 'missed', why: '对不上就列进要还原的清单，照备份补回' },
  { file: 'tools/source.ts', fn: 'locateAnchor', read: 'deps.store.history.list', kind: 'display', why: '少列几处来源，当前这一版的照常能查' },

  // 宿主给的清单
  { file: 'hosts/dsh/cordis-host-session.ts', fn: 'sessionLogSizes', read: 'persistence.list', kind: 'external', why: '宿主的会话' },
  { file: 'governance/session-activity.ts', fn: 'reconcile', read: 'this.deps.source.list', kind: 'external', why: '宿主此刻的对话' },
  { file: 'hosts/dsh/dream-session.ts', fn: 'installDreamSessionIsolation', read: 'child.agents.list', kind: 'external', why: '宿主进程里现有的 agent' },
  { file: 'hosts/dsh/apply.ts', fn: 'list', read: 'agents?.list', kind: 'external', why: '宿主此刻的对话' },
  { file: 'hosts/dsh/registry-manifest.ts', fn: 'readRegistry', read: 'source.list', kind: 'external', why: '宿主登记的工作区' },
  { file: 'hosts/dsh/workspaces.ts', fn: 'list', read: 'registry?.list', kind: 'external', why: '宿主登记的工作区' },
  { file: 'hosts/dsh/attribution.ts', fn: 'createProjectLookup', read: 'workspaces.list', kind: 'external', why: '宿主登记的工作区' },
  ...['plan', 'write', 'bindAll', 'bindMissing', 'folderOf', 'listChecked', 'switchProject'].map((fn): Allowed => ({ file: 'hosts/dsh/workspace-bindings.ts', fn, read: 'workspaces.list', kind: 'external', why: '宿主登记的工作区' })),

  // 工作区对照
  { file: 'hosts/dsh/workspace-bindings.ts', fn: 'keyOf', read: 'table.list', kind: 'todo', why: '自己或别的对照读不出时现算一个项目键，可能和记下的不同；不写进对照，但这次按它归属' },
  { file: 'hosts/dsh/workspace-bindings.ts', fn: 'folderOf', read: 'table.list', times: 2, kind: 'todo', why: '对照读不出时可能答错项目现在的文件夹' },
  { file: 'hosts/dsh/attribution.ts', fn: 'createProjectLookup', read: 'table.list', kind: 'todo', why: '对照读不出时，搬走的工作区会按路径答成现在在那里的项目' },
]

/** 扫不出的写法：读没读全和取数据分两次读，点名登记，只查这两次读取都还在。 */
const NAMED: Array<{ file: string; fn: string; read: string; why: string }> = [
  { file: 'gui/memory-detail.ts', fn: 'sourceScopes', read: 'store.listWorkspaceDirs', why: '只取条目，认不出目录时来源按全局显示；读没读全由 linksTo 另给' },
  { file: 'gui/memory-detail.ts', fn: 'centerMiss', read: 'isFullyRead', why: '没找到之后另读一次判断是不是读不出，只影响显示哪句话' },
]

interface Call { file: string; fn: string; read: string }
const keyOf = ({ file, fn, read }: Call) => `${file} | ${fn} | ${read}`

function sourceFiles(dir = SRC_DIR, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix + entry.name
    if (entry.isDirectory()) return sourceFiles(`${dir}${entry.name}/`, `${rel}/`)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [rel] : []
  })
}

/** 调用所在的最近一个有名字的函数、方法。 */
function enclosingName(node: ts.Node, source: ts.SourceFile): string {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if ((ts.isMethodDeclaration(at) || ts.isFunctionDeclaration(at)) && at.name !== undefined) return at.name.getText(source)
    const isValue = ts.isArrowFunction(at) || ts.isFunctionExpression(at)
    if (isValue && (ts.isVariableDeclaration(at.parent) || ts.isPropertyAssignment(at.parent) || ts.isPropertyDeclaration(at.parent))) return at.parent.name.getText(source)
  }
  return '（顶层）'
}

/** 被调用的那一段原文：空白收成一个，去掉外面的括号，`x['list']` 写成 `x.list`。 */
function calleeText(callee: ts.Expression, source: ts.SourceFile): string {
  let at = callee
  while (ts.isParenthesizedExpression(at) || ts.isNonNullExpression(at) || ts.isAsExpression(at)) at = at.expression
  const flat = (node: ts.Node) => node.getText(source).replace(/\s+/g, ' ').replace(/ ?(\??\.) ?/g, '$1')
  if (ts.isElementAccessExpression(at) && ts.isStringLiteralLike(at.argumentExpression)) return `${flat(at.expression)}${at.questionDotToken ? '?.' : '.'}${at.argumentExpression.text}`
  return flat(at)
}

/** 一个文件里全部的调用，read 是被调用的那一段；从对象里解构出 `list` 的也算一处（read 记成 `{ list }`）。 */
function callsIn(file: string, text: string): Array<Call & { node: ts.Node }> {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const out: Array<Call & { node: ts.Node }> = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) out.push({ file, fn: enclosingName(node, source), read: calleeText(node.expression, source), node })
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && (node.propertyName ?? node.name).getText(source) === 'list') out.push({ file, fn: enclosingName(node, source), read: '{ list }', node })
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

/**
 * 列举的结果没用上 isComplete：当场只取了别的字段（`(await x.list()).versions`、`const { versions } = await x.list()`），
 * 或接住之后只取别的字段（`const r = await x.list(); use(r.versions)`）。整个交出去的（返回、当参数）不算，由接手的一方判断。
 */
function dropsCompleteness(node: ts.Node): boolean {
  let at = node.parent
  while (ts.isAwaitExpression(at) || ts.isParenthesizedExpression(at)) at = at.parent
  if (ts.isPropertyAccessExpression(at)) return at.name.text !== 'isComplete'
  if (!ts.isVariableDeclaration(at)) return false
  if (ts.isObjectBindingPattern(at.name)) return !at.name.elements.some(e => (e.propertyName ?? e.name).getText() === 'isComplete' || e.dotDotDotToken !== undefined)
  if (!ts.isIdentifier(at.name)) return false
  const held = at.name
  let scope: ts.Node = at
  while (scope.parent !== undefined && !ts.isFunctionLike(scope)) scope = scope.parent
  /** 这一处用到接住的结果时取的是哪个字段；整个交出去的回 undefined。 */
  const fieldsAt = (use: ts.Identifier): string[] | undefined => {
    const at = use.parent
    if (ts.isPropertyAccessExpression(at) && at.expression === use) return [at.name.text]
    if (ts.isElementAccessExpression(at) && at.expression === use && ts.isStringLiteralLike(at.argumentExpression)) return [at.argumentExpression.text]
    if (ts.isVariableDeclaration(at) && at.initializer === use && ts.isObjectBindingPattern(at.name) && !at.name.elements.some(e => e.dotDotDotToken !== undefined)) {
      return at.name.elements.map(e => (e.propertyName ?? e.name).getText())
    }
    return undefined
  }
  let isOnlyPicked = true
  const visit = (n: ts.Node) => {
    // 里层函数的同名参数是另一个东西
    if (n !== scope && ts.isFunctionLike(n) && n.parameters.some(p => ts.isIdentifier(p.name) && p.name.text === held.text)) return
    if (ts.isIdentifier(n) && n !== held && n.text === held.text) {
      const fields = fieldsAt(n)
      if (fields === undefined || fields.includes('isComplete')) isOnlyPicked = false
    }
    ts.forEachChild(n, visit)
  }
  visit(scope)
  return isOnlyPicked
}

function uncheckedReads(file: string, text: string): Call[] {
  return callsIn(file, text).filter(({ read, node }) => {
    if (file === LEDGER_FILE && read === 'this.table.get') return true
    if (read === '{ list }') return true
    if (!/\.list$/.test(read)) return false
    return !/\bhistory\??\.list$/.test(read) || dropsCompleteness(node)
  })
}

const countOf = (keys: readonly string[]) => {
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  return counts
}

/** 登记表和代码对账：没登记的、登记了却已经不在的（或次数对不上的）。 */
function compare(found: readonly Call[], allowed: readonly Allowed[]) {
  const inCode = countOf(found.map(keyOf))
  const listed = new Map(allowed.map(e => [keyOf(e), e.times ?? 1]))
  return {
    unlisted: [...inCode].filter(([key, n]) => n > (listed.get(key) ?? 0)).map(([key, n]) => `${key} ×${n}`),
    stale: [...listed].filter(([key, n]) => (inCode.get(key) ?? 0) < n).map(([key, n]) => `${key} ×${n}`),
  }
}

const texts = new Map(sourceFiles().map(file => [file, readFileSync(SRC_DIR + file, 'utf8')]))
const reads = [...texts].flatMap(([file, text]) => uncheckedReads(file, text))

describe('不带完整性的读取都登记过', () => {
  it('没有没登记的：先改用 listChecked、getChecked，确实用不着的在登记表里写清读漏了会怎样', () => {
    expect(compare(reads, ALLOWED).unlisted).toEqual([])
  })

  it('登记表没有失效的条目', () => {
    expect(compare(reads, ALLOWED).stale).toEqual([])
  })

  it('同一处只登记一行', () => {
    expect([...countOf(ALLOWED.map(keyOf))].filter(([, n]) => n > 1)).toEqual([])
  })

  it('点名登记的读取都还在', () => {
    const calls = new Set([...new Set(NAMED.map(e => e.file))].flatMap(file => callsIn(file, texts.get(file) ?? '').map(keyOf)))
    expect(NAMED.map(keyOf).filter(key => !calls.has(key))).toEqual([])
  })
})

describe('扫描认得出这些写法', () => {
  const scan = (text: string, file = 'x.ts') => uncheckedReads(file, text).map(c => `${c.fn} | ${c.read}`)

  it('方法、函数、箭头函数里的 .list()，带可选链、换行的也算；listChecked 不算', () => {
    expect(scan(`
      class A { async clean() { for (const x of await this.table.list()) drop(x) } }
      const go = async () => (await deps.ignores?.list()) ?? []
      async function run() { return await deps
        .decisions
        .list() }
      async function safe() { return await table.listChecked() }
    `)).toEqual(['clean | this.table.list', 'go | deps.ignores?.list', 'run | deps.decisions.list'])
  })

  it('历史版本的列举：丢掉 isComplete 的才算', () => {
    expect(scan(`
      async function a() { return (await store.history.list(l, id)).versions }
      async function b() { const { versions } = await store.history.list(l, id) }
      async function c() { const { versions, isComplete } = await store.history.list(l, id) }
      async function d() { const listing = await store.history.list(l, id); if (!listing.isComplete) return; use(listing.versions) }
      async function e() { const listing = await store.history.list(l, id); use(listing.versions) }
      async function f() { const listing = await store.history.list(l, id); return check(listing) }
      const g = (id) => store.history.list(l, id)
      async function h() { const listing = await store.history.list(l, id); const { versions } = listing; use(versions) }
      async function i() { const listing = await store.history.list(l, id); use(listing['versions']) }
      async function j() { const listing = await store.history.list(l, id); use(listing.versions.filter(listing => listing.ok)) }
      async function k() { const listing = await store.history.list(l, id); const { versions, isComplete } = listing; if (isComplete) use(versions) }
    `)).toEqual(['a | store.history.list', 'b | store.history.list', 'e | store.history.list', 'h | store.history.list', 'i | store.history.list', 'j | store.history.list'])
  })

  it('换个写法的 .list() 也算：下标取、带括号、先解构出来', () => {
    expect(scan(`
      async function a() { return await table['list']() }
      async function b() { return await (table.list)() }
      async function c() { const { list } = table; return await list() }
      async function d({ list: all }) { return await all() }
    `)).toEqual(['a | table.list', 'b | table.list', 'c | { list }', 'd | { list }'])
  })

  it('账本自己读一条只在账本文件里算', () => {
    const text = 'class S { async mark(id) { const e = await this.table.get(id) } }'
    expect([scan(text, LEDGER_FILE), scan(text)]).toEqual([['mark | this.table.get'], []])
  })

  it('多出一处报没登记，登记的不在了或次数少了报失效', () => {
    const entry = (fn: string, times?: number): Allowed => ({ file: 'x.ts', fn, read: 't.list', kind: 'missed', why: '', ...(times !== undefined ? { times } : {}) })
    const call = (fn: string): Call => ({ file: 'x.ts', fn, read: 't.list' })
    expect(compare([call('a'), call('a'), call('b')], [entry('a'), entry('b', 2), entry('c')])).toEqual({
      unlisted: ['x.ts | a | t.list ×2'], stale: ['x.ts | b | t.list ×2', 'x.ts | c | t.list ×1'],
    })
  })
})
