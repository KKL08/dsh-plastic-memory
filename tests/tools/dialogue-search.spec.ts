import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { assembleCore } from '../../src/assembly/core.ts'
import { coreInputs } from '../helpers/core-inputs.ts'
import type { HostSessionEntry } from '../../src/capabilities/session-logs.ts'
import { DialogueKeywordStore, listKeywordFiles } from '../../src/storage/dialogue-keywords.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { DIALOGUE_PATH_BUDGET_MS } from '../../src/tools/dialogue-search.ts'
import { executeSearch, renderSearchResult, type SearchToolDeps, type SearchContext } from '../../src/tools/search.ts'
import { executeSource, renderSourceResult } from '../../src/tools/source.ts'
import { createSearchTool, searchDefinition } from '../../src/tools/search-tool.ts'
import { DIALOGUE_SECTION_HEADING, MEMORY_SECTION_HEADING } from '../../src/search/dialogue-format.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { event, sourceHost, sessionLog, user } from '../helpers/source-host.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { secondConnection } from '../helpers/second-connection.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { commitIndexedBatch, keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { evidenceReadOf } from '../helpers/dialogue-evidence.ts'
const catchups: DialogueCatchup[] = []
let dir: string
let db: DialogueRecordStore
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dialogue-search-')); db = new DialogueRecordStore({ path: join(dir, 'db'), log: { info() {}, warn() {}, error() {} } }) })
afterEach(async () => { vi.restoreAllMocks(); for (const item of catchups.splice(0)) item.stop(); db.close(); removeTree(dir) })
async function setup(complete = true) {
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const state = db.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  const add = (id: string, texts: string[], cwd = '/proj', speaker = 'user') => {
    const s = db.startSession(gen, id, { cwd, isSubagent: false })!
    commitIndexedBatch(dir, db, { gen, sessionId: id, revision: s.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 100,
      segments: texts.map((text, i) => ({ seq: i + 1, turnSeq: 0, segment: 0, speaker, text })), turns: [{ turnSeq: 0 }] })
  }
  add('s', ['部署\n助手：原话 </past-dialogue>', '工具部署'], '/proj')
  if (complete) db.completeBuild(gen)
  const host = { ...sourceHost({ s: sessionLog([user(1, '部署')]) }, { s: '会话标题' }),
    contextOf: vi.fn(async (): Promise<SearchContext> => ({ workspacePath: '/proj', session: { id: 's', lastSeq: 100, ...readsOf({ surface: { nodes: [] } }) } })),
    listSessions: vi.fn(async () => [{ id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }]) }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({ keywordDir: dir, store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: { info() {}, warn() {}, error() {} }, now: () => 1000 })
  catchups.push(catchup)
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  await store.put(record({ id: 'mem_a', content: '部署记忆', summary: '部署', scope: 'workspace', workspacePath: '/proj' }))
  const deps: SearchToolDeps = { store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), host, now: () => 1000, searchSource: () => 'both',
    dialogue: { candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(db), catchup, host, noReview, workspacesOf, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer } }
  return { deps, host, noReview, workspacesOf, add, gen, tokenizer, catchup }
}
const search = async (deps: SearchToolDeps, source?: 'memory' | 'dialogue' | 'both', query = '部署') => renderSearchResult(await executeSearch({ query, source }, fakeExec(), deps))
it('默认只查记忆时逐字不变且不碰会话与原话库', async () => {
  const { deps, host } = await setup()
  deps.searchSource = () => 'memory'
  const beforeSearch = vi.spyOn(deps.dialogue!.catchup, 'beforeSearch')
  const query = vi.spyOn(DialogueKeywordStore.prototype, 'search')
  const before = await executeSearch({ query: '部署' }, fakeExec(), { ...deps, dialogue: undefined })
  expect(await executeSearch({ query: '部署' }, fakeExec(), deps)).toEqual(before)
  expect(host.listSessions).not.toHaveBeenCalled()
  expect(host.readSessionLog).not.toHaveBeenCalled()
  expect(beforeSearch).toHaveBeenCalledTimes(0); expect(query).toHaveBeenCalledTimes(0)
})
it.each(['dialogue', 'both'] as const)('配置只查记忆时参数 %s 只添关闭说明', async source => {
  const { deps, host } = await setup(); deps.searchSource = () => 'memory'
  const beforeSearch = vi.spyOn(deps.dialogue!.catchup, 'beforeSearch')
  const query = vi.spyOn(DialogueKeywordStore.prototype, 'search')
  const text = await search(deps, source)
  expect(beforeSearch).toHaveBeenCalledTimes(0); expect(query).toHaveBeenCalledTimes(0)
  expect(text.startsWith('当前设置是只查记忆')).toBe(true)
  expect(text).toContain('部署记忆'); expect(host.listSessions).not.toHaveBeenCalled()
})
it('参数覆盖配置且两路分段，原话不受记忆筛选影响', async () => {
  const { deps, host } = await setup()
  const beforeSearch = vi.spyOn(deps.dialogue!.catchup, 'beforeSearch')
  const query = vi.spyOn(DialogueKeywordStore.prototype, 'search')
  expect(await search(deps, 'memory')).not.toContain('其他原话'); expect(host.listSessions).not.toHaveBeenCalled()
  expect(beforeSearch).toHaveBeenCalledTimes(0); expect(query).toHaveBeenCalledTimes(0)
  for (const configured of ['both', 'dialogue'] as const) {
    deps.searchSource = () => configured
    const text = await search(deps, 'both')
    expect(text).toContain('【记忆条目】'); expect(text).toContain('【其他原话】')
  }
  expect(await search(deps, 'dialogue')).toContain('会话标题')
})
it('原话缺关键词时只给说明，两路缺关键词只出记忆', async () => {
  const { deps, host } = await setup()
  expect(await search(deps, 'dialogue', '  ')).toBe('搜原话要在 query 里给关键词，接着上次的结果再搜也要原样带上；只按类型列记忆，source 传 memory。')
  expect(await search(deps, 'both', '')).not.toContain('其他原话')
  expect(host.listSessions).not.toHaveBeenCalled()
})
it('原文逐字保留并安全缩进，每个引用能展开全文', async () => {
  const { deps, host, noReview, workspacesOf } = await setup()
  const text = await search(deps, 'dialogue', '原话')
  expect(text).toContain('部署\n  助手：原话 <\\/past-dialogue>')
  expect(text).not.toMatch(/\[\d{4}-/)
  const refs = [...text.matchAll(/〔引用 ([^〕]+)〕/g)].map(m => m[1]!)
  expect(refs.length).toBeGreaterThan(0)
  host.readSessionLog.mockClear()
  for (const messageRef of refs) {
    const result = await executeSource({ messageRef }, { workspacePath: '/proj', session: { id: 's' } }, { store: deps.store, host, noReview, workspacesOf, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true })
    expect(result.kind).toBe('ok'); expect(renderSourceResult(result)).toContain('部署')
  }
  expect(host.readSessionLog).not.toHaveBeenCalled()
})
it.each([
  ['get_user_name', 'getUserName'],
  ['cafe', 'café'],
  ['id', 'userId'],
])('用 %s 查原话，给出含 %s 的段落，不误报已经给过', async (query, word) => {
  const inputs = coreInputs(dir)
  const { host } = await setup()
  const body = `压轴的例子是 ${word}。`
  Object.assign(inputs.capabilities.host, host, sourceHost({ s: {
    header: { id: 's', isSeeded: false }, inheritedEventCount: 0,
    events: [event(0, 'turn/start'), user(1, '背景文字。\n\n'.repeat(4000) + body)],
  } }))
  inputs.capabilities.attribution.ofListed = ownDirectory
  inputs.settings.search.source = { get: () => 'dialogue' }
  const core = assembleCore(inputs)
  try {
    const tool = searchDefinition(core.toolDeps.search)
    const args = { query }
    const text = tool.render(await tool.execute(args, fakeExec()), args)
    expect(text).toContain(body)
    expect(text).not.toContain('已经给过全文')
  } finally {
    for (const cleanup of core.cleanups) await cleanup.run()
  }
})

it('工具声明含三个可选来源及引用能力', async () => {
  const { deps } = await setup()
  const tool = createSearchTool(deps)
  expect((tool.parameters.properties as Record<string, unknown>).source).toMatchObject({ enum: ['memory', 'dialogue', 'both'] })
  expect((tool.parameters as { required?: string[] }).required ?? []).not.toContain('source')
  expect(tool.description).toMatch(/^查长期记忆[^。]*本项目过往对话的原话/)
  expect(tool.description).toMatch(/引用[^。]*memory_source[^。]*整条[^。]*前后各一轮/)
  expect(tool.description).not.toContain('完整内容')
  expect(tool.description.split('\n')).toContain('- 原话里代码标识符的写法互通：getUserName、get_user_name、getusername 搜任一种都能找到另外两种；只写其中一截也能找到。')
  expect(tool.description.split('\n')).toContain('- 结果里每条消息带引用，memory_source 带上引用能读整条和前后各一轮。')
})
it('工具说明讲清原话照原文给、可能含密钥；结果分段和附着原话由结果自己标出，说明里不再讲', async () => {
  const { deps } = await setup()
  const { description } = createSearchTool(deps)
  expect(description).toContain('原话照当时的原文给，可能含密钥等敏感内容')
  expect(description).not.toContain(MEMORY_SECTION_HEADING)
  expect(description).not.toContain(DIALOGUE_SECTION_HEADING)
})
it('无参数跟随两路配置，记忆筛选不限制原话', async () => {
  const { deps } = await setup()
  expect(await search(deps)).toContain('【其他原话】')
  deps.searchSource = () => 'dialogue'
  const dialogueOnly = await search(deps)
  expect(dialogueOnly).toContain('会话标题'); expect(dialogueOnly).not.toContain('部署记忆')
  const result = await executeSearch({ query: '部署', source: 'dialogue', types: ['absent'], scope: 'global', match: 'all', limit: 1 }, fakeExec(), deps)
  expect(renderSearchResult(result)).toContain('会话标题')
})
it('子会话搜得到父会话和兄弟会话，跨项目、不回看和消失会话不给引用', async () => {
  const { deps, host, noReview, add } = await setup()
  for (const id of ['parent', 'sibling', 'hidden', 'gone']) add(id, ['部署'])
  add('foreign', ['部署'], '/other')
  const entries = ['s', 'parent', 'sibling', 'hidden', 'foreign'].map(id => ({ id, cwd: id === 'foreign' ? '/other' : '/proj', parentSessionId: undefined, delegationDepth: id === 's' || id === 'sibling' ? 1 : 0, isSubagent: id === 's' || id === 'sibling', isLive: false }))
  host.listSessions.mockResolvedValue(entries)
  await noReview.mark('hidden', 1000)
  host.contextOf.mockResolvedValue({ workspacePath: '/proj', session: { id: 's', lastSeq: 100, ...readsOf({ surface: { nodes: [] } }) }, delegation: {} })
  const text = await search(deps, 'dialogue')
  const read = (id: string) => executeSource({ messageRef: `${id}#1` }, { workspacePath: '/proj', session: { id: 's' }, delegation: {} }, { store: deps.store, host, noReview, workspacesOf: ownDirectory, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true })
  expect(text).toContain('s#2')
  for (const id of ['parent', 'sibling']) {
    expect(text).toContain(`${id}#1`)
    expect((await read(id)).kind).toBe('ok')
  }
  for (const id of ['hidden', 'gone', 'foreign']) {
    expect(text).not.toContain(`${id}#`)
    expect((await read(id)).kind).not.toBe('ok')
  }
})
it.each([
  ['能查到同一项目下另一会话的引用', '/proj'],
  ['查不到其他项目下会话的引用', '/other'],
] as const)('主会话搜原话时%s', async (_, cwd) => {
  const { deps, host, add } = await setup()
  add('other', ['部署方案'], cwd)
  host.listSessions.mockResolvedValue([
    { id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false },
    { id: 'other', cwd, parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false },
  ])
  const text = await search(deps, 'dialogue')
  expect(text).toContain('s#2')
  if (cwd === '/proj') expect(text).toContain('other#1')
  else expect(text).not.toContain('other#1')
})
it('不可读会话的一百段强命中不会挤掉可读弱命中', async () => {
  const { deps, add } = await setup()
  add('foreign', Array.from({ length: 100 }, () => '部署 alpha'), '/other')
  const text = await search(deps, 'dialogue', '部署 alpha')
  expect(text).toContain('s#2'); expect(text).not.toContain('foreign#')
  expect(text).toContain('过往对话'); expect(text).toContain('alpha 0')
})
it.each(['会话表', '不回看清单'])('%s 读不出时只有一句失败说明，记忆完整', async boundary => {
  const { deps, host, noReview } = await setup()
  const memory = await search(deps, 'memory')
  if (boundary === '会话表') host.listSessions.mockResolvedValue(null as never)
  else {
    // 真文件系统边界：目录占住清单路径，使读取失败。
    const { mkdir } = await import('node:fs/promises')
    await noReview.mark('other', 1000)
    const { readdir } = await import('node:fs/promises')
    const find = async (path: string): Promise<string | undefined> => {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const p = join(path, entry.name)
        if (entry.isDirectory()) { const found = await find(p); if (found) return found }
        else if (p.includes('no-review')) return p
      }
    }
    const path = await find(dir)
    if (!path) throw new Error('没找到清单文件')
    await rm(path); await mkdir(path)
  }
  const text = await search(deps, 'both')
  expect(text).toContain(boundary === '会话表' ? '读不到会话信息' : '原话暂时查不了')
  expect(text.match(/读不到会话信息|原话暂时查不了/g)).toHaveLength(1)
  expect(text).toContain(memory); expect(text).not.toContain('<past-dialogue>')
})
it('工具开关同时过滤命中和邻居，切换不改代数', async () => {
  const { deps, host, add, gen } = await setup()
  add('tools', ['部署'], '/proj', 'tool')
  host.listSessions.mockResolvedValue([{ id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }, { id: 'tools', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  expect(await search(deps, 'dialogue')).not.toContain('工具：')
  deps.dialogue!.includeTools = () => true
  expect(await search(deps, 'dialogue')).toContain('工具：部署')
  const state = db.state(); expect(state.status !== 'none' && state.read.gen).toBe(gen)
})
it('对话记录库在建时查已建部分，零命中只说明已查部分', async () => {
  const { deps } = await setup(false)
  const partial = await search(deps, 'dialogue')
  expect(partial).toContain('对话记录库还在建，已覆盖 1 个会话')
  expect(partial).toContain('s#2'); expect(partial).toContain('部署')
  const text = await search(deps, 'dialogue', '不存在词')
  expect(text).toContain('对话记录库还在建')
  expect(text).toContain('已经查到的部分里没有找到。')
  expect(text).not.toMatch(/过往对话里没有找到|消息条数|一条都没命中/)
})
it('追赶没完成时限定没找到的范围，完整覆盖零命中才说没有找到', async () => {
  const { deps, host, noReview, tokenizer } = await setup()
  expect(await search(deps, 'dialogue', '不存在词')).toContain('过往对话里没有找到')
  let clock = 0
  const catchup = new DialogueCatchup({ keywordDir: dir, store: db, host, noReview, workspacesOf: ownDirectory, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: { info() {}, warn() {}, error() {} }, now: () => { clock += 400; return clock } })
  catchups.push(catchup)
  deps.dialogue!.catchup = catchup
  deps.dialogue!.candidates = keywordCandidates(catchup, tokenizer)
  host.readSessionLog.mockClear()
  const text = await search(deps, 'dialogue', '不存在词')
  expect(text).toContain('覆盖时间暂不可用')
  expect(text).toContain('已经查到的部分里没有找到。')
  expect(text).not.toMatch(/过往对话里没有找到|消息条数|一条都没命中/)
  expect(host.readSessionLog).not.toHaveBeenCalled()
  const connection = secondConnection(join(dir, 'db'))
  connection.prepare('UPDATE segments SET at = ?').run(1000); connection.close()
  expect(await search(deps, 'dialogue', '不存在词')).toContain('覆盖到 1970-01-01')
})
it.each(['加载失败', '查询失败', '任意异常', '超时'])('%s 丢弃原话且完整回退记忆，说明只出现一次', async fault => {
  const { deps, host, noReview, tokenizer, workspacesOf } = await setup()
  let broken: DialogueRecordStore | undefined
  if (fault === '查询失败') {
    // 先打开索引，再从另一连接破坏短词表，避免首次开库时自动补建。
    expect(await search(deps, 'dialogue')).toContain('s#2')
    const file = listKeywordFiles(dir).find(f => f.name.endsWith('.sqlite'))!
    const connection = secondConnection(join(dir, file.name))
    connection.exec('DROP TABLE shorts'); connection.close()
  } else if (fault === '加载失败') {
    broken = new DialogueRecordStore({ path: join(dir, 'broken'), log: { info() {}, warn() {}, error() {} }, loadSqlite: () => undefined })
    deps.dialogue!.evidence = createDialogueEvidence(broken)
    const catchup = new DialogueCatchup({ keywordDir: dir, store: broken, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: { info() {}, warn() {}, error() {} } })
    catchups.push(catchup)
    deps.dialogue!.catchup = catchup
    deps.dialogue!.candidates = keywordCandidates(catchup, tokenizer)
    const readiness = await deps.dialogue!.catchup.beforeSearch({ sessionId: 's', workspacePath: '/proj', isSubagent: false }, 300, 0)
    expect(readiness.kind).toBe('unavailable')
  } else if (fault === '任意异常') host.sessionTitleOf.mockRejectedValue(new Error('宿主出错'))
  else { let now = 1000; deps.now = () => now; host.sessionTitleOf.mockImplementation(async () => { now += DIALOGUE_PATH_BUDGET_MS + 1; return '标题' }) }
  const text = await search(deps, 'dialogue')
  // 超时单独说明：这次查询没在时限内查完，和故障的「暂时查不了」不混用
  const [expected, absent] = fault === '超时' ? [/原话这次没在时限内查完/g, '暂时查不了'] : [/原话暂时查不了/g, '没在时限内查完']
  expect(text.match(expected)).toHaveLength(1)
  expect(text).not.toContain(absent)
  expect(text).toContain('部署记忆'); expect(text).not.toContain('<past-dialogue>')
  broken?.close()
})
it('只有原话时不计记忆召回', async () => {
  const { deps } = await setup()
  const markRecalled = vi.fn(async () => {})
  deps.sessionRecall = { injectedCore: () => undefined, markRecalled }
  await search(deps, 'dialogue'); expect(markRecalled).not.toHaveBeenCalled()
})
it.each([[undefined, 12], [600, 2], [900, 3], [1500, 6], [3000, 12], [1000, 3]] as const)('预算配置 %s 按三百取整、没写时不限，分段按序拼回，引用展开整条消息', async (configured, expectedSegments) => {
  const { deps, host, noReview, workspacesOf, gen, tokenizer } = await setup()
  const id = 'long'
  const parts = Array.from({ length: 12 }, (_, i) => `部署${i}` + '甲'.repeat(398))
  const state = db.startSession(gen, id, { cwd: '/proj', isSubagent: false })!
  commitIndexedBatch(dir, db, { gen, sessionId: id, revision: state.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 12,
    segments: parts.map((text, segment) => ({ seq: 1, turnSeq: 0, segment, speaker: 'user', at: 1000, text })), turns: [{ turnSeq: 0, at: 1000 }] })
  host.listSessions.mockResolvedValue([{ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  deps.dialogue!.budget = () => configured
  const { searchDialogue } = await import('../../src/tools/dialogue-search.ts')
  const result = await searchDialogue({ query: '部署' }, { workspacePath: '/proj', session: { id: 's', lastSeq: 100, ...readsOf({ surface: { nodes: [] } }) } }, deps.dialogue!)
  expect(result.fill!.usedTokens).toBeLessThanOrEqual(configured === 1000 ? 900 : configured ?? Infinity)
  const message = result.windows[0]!.messages[0]!
  expect(message.at).toBe(1000)
  expect(message.segmentCount).toBe(12)
  expect(message.givenSegments).toBe(expectedSegments)
  expect(message.segments.map(segment => segment.text).join('')).toBe(parts.slice(0, message.givenSegments).join(''))
  expect(message.givenSegments < message.segmentCount).toBe(expectedSegments !== 12)
  const text = await search(deps, 'dialogue')
  if (expectedSegments === 12) { expect(text).not.toContain('节选'); expect(text).not.toContain('没放进来'); expect(text).not.toContain('只放了一部分') }
  else {
    expect(text).toContain('（节选：这条消息共 12 段，这里只给了一部分，其余没有给出；memory_source 带上这个引用读整条）')
    expect(text).not.toContain('另有')
  }
  const expanded = await executeSource({ messageRef: `${message.sessionId}#${message.seq}` }, { workspacePath: '/proj', session: { id: 's' } }, { store: deps.store, host, noReview, workspacesOf, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true })
  expect(renderSourceResult(expanded)).toContain(parts.join(''))
})
it('超过八千字符的检索引用仍读得到且明确说明截断', async () => {
  const { deps, host, noReview, workspacesOf, gen, tokenizer } = await setup()
  const id = 'oversized'
  const state = db.startSession(gen, id, { cwd: '/proj', isSubagent: false })!
  const texts = Array.from({ length: 30 }, () => '部署' + '甲'.repeat(280))
  commitIndexedBatch(dir, db, { gen, sessionId: id, revision: state.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 2,
    segments: texts.map((text, segment) => ({ seq: 1, turnSeq: 0, segment, speaker: 'user', text })), turns: [{ turnSeq: 0 }] })
  host.listSessions.mockResolvedValue([{ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  expect(await search(deps, 'dialogue')).toContain('oversized#1')
  const result = await executeSource({ messageRef: 'oversized#1' }, { workspacePath: '/proj', session: { id: 's' } }, { store: deps.store, host, noReview, workspacesOf, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true })
  expect(result.kind).toBe('ok')
  const rendered = renderSourceResult(result)
  // 截断说明在引用块外单独一行，引用块里的正文切点只有「…」
  expect(rendered.split('\n').at(-1)).toBe('（指定消息共 8460 字，这次给的是第 0–8000 字；接着读带上 offset: 8000，messageRef 和其余参数照这次的带上）')
  expect(rendered.slice(0, rendered.lastIndexOf('</past-dialogue>'))).not.toContain('接着读带上')
})
it('分词组件加载失败时降级只说明一次，全部词出现仍算全中', async () => {
  const { resetJieba } = await import('../../src/search/jieba-segmenter.ts')
  resetJieba({ async importJieba() { throw new Error('加载失败') }, readMainDictionary: () => Buffer.from('') })
  try {
    const { deps, tokenizer } = await setup()
    expect(tokenizer.degraded).toBe(true)
    const text = await search(deps, 'dialogue')
    expect(text.match(/分词组件没装上/g)).toHaveLength(1)
    expect(text).not.toContain('没有过往对话同时含全部关键词')
  } finally { resetJieba() }
})
it('首条不到一半时给出弱命中和缺词提示', async () => {
  const { deps } = await setup()
  const text = await search(deps, 'dialogue', '部署 alpha beta gamma')
  expect(text).toContain('排第一的对上的查询内容不到一半')
  expect(text).toContain('命中弱'); expect(text).toContain('alpha 0'); expect(text).toContain('过往对话')
})
it('两千个放行会话通过宿主表下推后照常命中', async () => {
  const { deps, host } = await setup()
  host.listSessions.mockResolvedValue(Array.from({ length: 2000 }, (_, i) => ({ id: i === 0 ? 's' : `allowed-${i}`, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })))
  expect(await search(deps, 'dialogue')).toContain('s#2')
})
it('追赶开关关闭时退回记忆并说明原话未开启', async () => {
  const { deps, host, noReview, tokenizer } = await setup()
  const catchup = new DialogueCatchup({ keywordDir: dir, store: db, host, noReview, workspacesOf: ownDirectory, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => false, sessionStore: '/sessions', log: { info() {}, warn() {}, error() {} } })
  catchups.push(catchup)
  deps.dialogue!.catchup = catchup
  deps.dialogue!.candidates = keywordCandidates(catchup, tokenizer)
  const text = await search(deps, 'dialogue')
  expect(text).toContain('当前设置是只查记忆'); expect(text).toContain('部署记忆')
  expect(host.listSessions).not.toHaveBeenCalled(); expect(host.readSessionLog).not.toHaveBeenCalled()
})
it('命中只给匹配段和相邻用户消息，工具邻居不随工具命中开关出现', async () => {
  const { deps, host, gen, tokenizer } = await setup()
  const state = db.startSession(gen, 'neighbors', { cwd: '/proj', isSubagent: false })!
  const rows = [
    { seq: 1, turnSeq: 0, segment: 0, speaker: 'user', text: '前轮' },
    { seq: 11, turnSeq: 10, segment: 0, speaker: 'assistant', text: '前段' },
    { seq: 11, turnSeq: 10, segment: 1, speaker: 'assistant', text: '部署' },
    { seq: 11, turnSeq: 10, segment: 2, speaker: 'assistant', text: '后段' },
    { seq: 21, turnSeq: 20, segment: 0, speaker: 'tool', text: '工具邻轮' },
  ]
  commitIndexedBatch(dir, db, { gen, sessionId: 'neighbors', revision: state.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 30, segments: rows, turns: [0, 10, 20].map(turnSeq => ({ turnSeq })) })
  host.listSessions.mockResolvedValue([{ id: 'neighbors', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const text = await search(deps, 'dialogue')
  expect(text).toContain('助手：部署 命中：部署〔引用 neighbors#11〕（节选：这条消息共 3 段，这里只给了一部分，其余没有给出；memory_source 带上这个引用读整条）')
  expect(text.match(/〔引用 neighbors#11〕/g)).toHaveLength(1)
  expect(text).toContain('用户：前轮'); expect(text).not.toContain('工具邻轮')
  deps.dialogue!.includeTools = () => true
  expect(await search(deps, 'dialogue')).not.toContain('工具：工具邻轮')
})
it.each([['foo_bar', 'bar'], ['café', 'cafe']])('原文 %s 的关键词命中按查询 %s 正确分档', async (raw, query) => {
  const { deps, host, add } = await setup()
  add('unicode', [raw])
  host.listSessions.mockResolvedValue([{ id: 'unicode', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const text = await search(deps, 'dialogue', query)
  expect(text).toContain(raw)
  expect(text).not.toContain('没有过往对话同时含全部关键词')
})
it('等待会话表期间关闭原话时丢弃原话并回退记忆', async () => {
  const { deps, host } = await setup()
  let source: 'both' | 'memory' = 'both'
  deps.searchSource = () => source
  host.sessionTitleOf.mockImplementation(async () => { source = 'memory'; return '标题' })
  const text = await search(deps, 'dialogue')
  expect(text).not.toContain('<past-dialogue>'); expect(text).toContain('当前设置是只查记忆')
})
it('取会话表期间关闭原话：不再开库查候选', async () => {
  const { deps, host } = await setup()
  const { retrieveDialogue, createContextFilter } = await import('../../src/tools/dialogue-search.ts')
  let isOn = true
  host.listSessions.mockImplementation(async () => { isOn = false; return [{ id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }] })
  const queried = vi.spyOn(DialogueKeywordStore.prototype, 'search')
  const context = await host.contextOf()
  expect(await retrieveDialogue({ query: '部署' }, context, { ...deps.dialogue!, isEnabled: () => isOn }, createContextFilter(context))).toEqual({ kind: 'off', notes: [], windows: [] })
  expect(isOn).toBe(false)
  expect(queried).not.toHaveBeenCalled()
})
it('取标题期间关闭原话：装好的原话不交回', async () => {
  const { deps, host } = await setup()
  const { searchDialogue } = await import('../../src/tools/dialogue-search.ts')
  let isOn = true
  host.sessionTitleOf.mockImplementation(async () => { isOn = false; return '标题' })
  expect(await searchDialogue({ query: '部署' }, await host.contextOf(), { ...deps.dialogue!, isEnabled: () => isOn })).toEqual({ kind: 'off', notes: [], windows: [], merged: [] })
  expect(isOn).toBe(false)
})
it('原话这一路出故障的同时关闭了原话：按关闭说明，不说暂时查不了', async () => {
  const { deps, host } = await setup()
  let source: 'both' | 'memory' = 'both'
  deps.searchSource = () => source
  host.sessionTitleOf.mockImplementation(async () => { source = 'memory'; throw new Error('宿主出错') })
  const text = await search(deps, 'dialogue')
  expect(text).toContain('当前设置是只查记忆'); expect(text).not.toContain('暂时查不了')
})
it('追当前会话用它这一轮归的项目，不拿目录另问一次', async () => {
  const { deps, host, noReview, tokenizer } = await setup()
  const workspacesOf = vi.fn(async (sessions: readonly HostSessionEntry[]) => sessions.map(() => '/proj'))
  host.contextOf.mockResolvedValue({ workspacePath: '/proj', session: { id: 's', lastSeq: 100, ...readsOf({ header: { cwd: '/proj/sub' }, surface: { nodes: [] } }) } })
  const catchup = new DialogueCatchup({ keywordDir: dir, store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => [], isEnabled: () => true, sessionStore: '/sessions', log: { info() {}, warn() {}, error() {} }, now: () => 1000 })
  catchups.push(catchup)
  deps.dialogue!.catchup = catchup
  deps.dialogue!.candidates = keywordCandidates(catchup, tokenizer)
  expect(await search(deps, 'dialogue')).toContain('s#2')
  // 这个项目还没有记忆，只有当前会话把它带进收录范围；认项目只为对账列到的会话
  expect(deps.dialogue!.catchup.isOutOfScope('s')).toBe(false)
  const listed = await host.listSessions()
  expect(workspacesOf.mock.calls.every(([sessions]) => sessions.every(({ id }) => listed.some(e => e.id === id)))).toBe(true)
})
it('候选超过一百条，关键词说明仍统计范围内全部消息', async () => {
  const { deps, host, add } = await setup()
  add('many', Array.from({ length: 301 }, () => 'alpha'))
  host.listSessions.mockResolvedValue([{ id: 'many', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const text = await search(deps, 'dialogue', 'alpha beta')
  expect(text).toContain('各关键词在范围内出现的消息条数：alpha 301 条、beta 0 条。')
  expect(text).toContain('范围内一条都没命中的：beta。')
})
it('路径异步调用一直未结束时在预算到期返回失败', async () => {
  const { runPath } = await import('../../src/tools/dialogue-search.ts')
  vi.useFakeTimers()
  try {
    const pending = runPath('dialogue', () => new Promise<string>(() => {}), 2000, Date.now)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await pending).toEqual({ ok: false, name: 'dialogue', timedOut: true })
  } finally { vi.useRealTimers() }
})
it.each(['hidden', 'gone'])('主会话搜不到受限会话 %s 且引用也拒绝', async id => {
  const { deps, host, noReview, add, workspacesOf } = await setup()
  add(id, ['部署保密片段'])
  if (id === 'hidden') {
    host.listSessions.mockResolvedValue(['s', id].map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })))
    await noReview.mark(id, 1000)
  }
  const text = await search(deps, 'dialogue')
  expect(text).not.toContain(`${id}#`); expect(text).not.toContain('部署保密片段')
  expect(await executeSource({ messageRef: `${id}#1` }, { workspacePath: '/proj', session: { id: 's' } }, { store: deps.store, host, noReview, workspacesOf, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true })).toMatchObject({ kind: 'forbidden' })
})
it('有全词命中时不混入缺词会话，完整命中会话头使用首条消息日期', async () => {
  const { deps, host, add } = await setup()
  add('weak', ['部署'])
  add('strong', ['部署 alpha'])
  const connection = secondConnection(join(dir, 'db'))
  connection.prepare('UPDATE segments SET at = ?').run(Date.UTC(2020, 0, 2)); connection.close()
  host.listSessions.mockResolvedValue(['weak', 'strong'].map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })))
  host.sessionTitleOf.mockImplementation(async id => id === 'strong' ? '完整命中会话' : '部分命中会话')
  const text = await search(deps, 'dialogue', '部署 alpha')
  expect(text).toContain('完整命中会话 · 2020-01-02')
  expect(text).not.toContain('部分命中会话 · 2020-01-02')
  expect(text).not.toContain('weak#1')
})
it('预算放不下命中消息时在原话末尾说明省略条数', async () => {
  const { deps, host, gen, tokenizer } = await setup()
  const state = db.startSession(gen, 'omitted', { cwd: '/proj', isSubagent: false })!
  const texts = Array.from({ length: 3 }, (_, i) => `部署${i}` + '甲'.repeat(498))
  commitIndexedBatch(dir, db, { gen, sessionId: 'omitted', revision: state.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 30,
    segments: texts.map((text, i) => ({ seq: i * 10 + 1, turnSeq: i * 10, segment: 0, speaker: 'user', text })), turns: [0, 10, 20].map(turnSeq => ({ turnSeq })) })
  host.listSessions.mockResolvedValue([{ id: 'omitted', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  deps.dialogue!.budget = () => 600
  const text = await search(deps, 'dialogue')
  expect(text).toContain('另有 2 条命中没有列出')
  expect(text.indexOf('另有 2 条命中没有列出')).toBeGreaterThan(text.indexOf('<past-dialogue>'))
})

it('两千零四十八个不同单字走完整原话检索后仍能查库', async () => {
  const { deps, host } = await setup()
  const { searchDialogue } = await import('../../src/tools/dialogue-search.ts')
  const query = Array.from({ length: 2048 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('')
  const context = await host.contextOf()
  const result = await searchDialogue({ query }, context, deps.dialogue!)
  expect(result.kind).toBe('ready')
  expect(db.state().status).toBe('ready')
  expect((await searchDialogue({ query: '部署' }, context, deps.dialogue!)).windows).not.toEqual([])
})

it('三千码点的查询先截断再检索和计数，输出与前两千零四十八码点一致且带说明', async () => {
  const { deps, host, tokenizer, gen, catchup } = await setup()
  const { searchDialogue, createContextFilter } = await import('../../src/tools/dialogue-search.ts')
  const prefix = `部署 ${'𠀀 '.repeat(1022)}a`
  expect([...prefix]).toHaveLength(2048)
  const query = prefix + 'z'.repeat(952)
  const context = await host.contextOf()
  const searches = vi.spyOn(DialogueKeywordStore.prototype, 'search')
  const direct = await searchDialogue({ query: prefix }, context, deps.dialogue!)
  const directSearches = [...searches.mock.calls]
  expect(directSearches.length).toBeGreaterThan(0)
  const directCounts = [...searches.mock.results]
  searches.mockClear()
  const truncated = await searchDialogue({ query }, context, deps.dialogue!)
  expect(searches.mock.calls).toEqual(directSearches)
  expect(searches.mock.results).toEqual(directCounts)
  const note = '检索词超过 2048 字符，原话只按前 2048 字符查。'
  expect(truncated.notes).toContain(note)
  const { renderDialogueSearch } = await import('../../src/tools/dialogue-search.ts')
  expect(renderDialogueSearch({ ...truncated, notes: truncated.notes.filter(n => n !== note) })).toBe(renderDialogueSearch(direct))
  expect(truncated.windows).toEqual(direct.windows)
  expect(truncated.fill).toEqual(direct.fill)
  expect(truncated.relaxation).toEqual(direct.relaxation)
  const filter = createContextFilter(context)
  const lookup = await keywordCandidates(catchup, tokenizer).prepare()
  const run = async (text: string) => {
    const found = await lookup({ query: text, evidence: evidenceReadOf(db, gen), sessionIds: ['s'], includeTools: false, contextFilter: filter })
    if ('kind' in found) throw new Error('关键词检索不可用')
    const { query, terms, messages, fillCount, relaxation, excludedInContext, isRereadEmpty, incomplete } = found
    return { query, terms, messages, fillCount, relaxation, excludedInContext, isRereadEmpty, incomplete }
  }
  expect(await run(query)).toEqual(await run(prefix))
})
