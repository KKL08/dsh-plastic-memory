/**
 * 原话检索在真实宿主上走哪条路：插件的关键词索引建完后优先用它，建完前可用宿主搜索。三趟启动共用一个数据目录：
 * 第一趟按宿主本来的配置，查路线、治理链路、按项目放行、删除、归档、服务晚就绪；第二趟停用宿主的搜索服务；第三趟让宿主的索引建不完。
 * 后两趟只在 0.4.0 起的宿主上有，前一趟的结果经交接文件传给后一趟。不调模型。
 *
 * 只用可擦除的 TypeScript 语法，由宿主进程直接加载（同 verify-plugin.ts）。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { DIALOGUE_INCOMPLETE_NOTES, DIALOGUE_NO_HIT, QUOTE_SESSION_GONE } from '../../src/search/dialogue-format.ts'
import { RANGE_NO_HIT } from '../../src/search/search-conditions.ts'
import {
  clip, DialogueStage, headingOf, longText, pause, RecordsProbe, refsOf, sessionOrder, setDisabled, timesOf, verdict, type DialogueCaseDeps, type HostLoader, type Talk,
} from './dialogue-stage.ts'
import { isAtLeast04, quotedSessions, type HostRegistry } from './workspaces.ts'

export const HOST_SEARCH_PHASES = ['host-search', 'host-search-off', 'host-search-partial'] as const
export type HostSearchPhase = typeof HOST_SEARCH_PHASES[number]

export interface HostSearchDeps extends DialogueCaseDeps {
  phase: HostSearchPhase
  /** 宿主的数据目录（DSH_HOME）。 */
  dataHome: string
  handoffPath: string
}

/** 第一趟留给第二趟的：一条存好的记忆、它的原话出处，和那时记录库的样子。 */
interface Handoff {
  folder: string
  /** 说过原话的会话、那句话、它的引用、按引用读到的正文。 */
  sessionId: string; said: string; ref: string; readByRef: string
  memoryId: string
  /** 从记忆回查出处读到的正文。 */
  readByMemory: string
  segmentIds: number[]
  generations: string
  /** 第一趟就没起来的宿主配置项。 */
  notActive: string[]
}

type Progress = { state: string; counts?: { indexed: number; total: number } }
type SearchFrame = { type: 'matches'; items: ReadonlyArray<{ sessionId: string }> } | { type: 'done'; complete: boolean; progress?: Progress }
interface HostSearch {
  capabilities(): { enabled: boolean; indexedFields: readonly string[] }
  stream(query: { query: string; limit: number; includeSessionIds?: readonly string[]; fields?: readonly string[] }, options?: { continuation?: boolean }): AsyncIterable<SearchFrame>
}
type Registry = HostRegistry & {
  archiveSession(id: string): Promise<void>
  /** 0.4.0 起才有。 */
  deleteSession(id: string): Promise<readonly string[]>
}
type SourceValue = { kind: string; reason?: string; lines?: string[]; anchors?: Array<{ index: number; quoteRef?: string; isSelected: boolean }> }

const SERVICE_ENTRY = 'session-search-sqlite'
const PLUGIN_ENTRY = 'plastic-memory'
const FIBER_ACTIVE = 2

/** 第一趟说过原话的词、那条记忆里的词。 */
const QUOTE_WORD = 'governancequoteprobe'
const MEMORY_WORD = 'governancememoryprobe'

/** 直接问宿主的搜索服务：命中了哪些会话，结束时报的进度。 */
export async function askHost(service: HostSearch, word: string, options: { sessionIds?: readonly string[]; fields?: readonly string[] } = {}) {
  const sessions: string[] = []
  const query = { query: `"${word}"`, limit: 20, ...options.sessionIds && { includeSessionIds: options.sessionIds }, ...options.fields && { fields: options.fields } }
  for await (const frame of service.stream(query, { continuation: true })) {
    if (frame.type === 'done') return { sessions, isComplete: frame.complete, progress: frame.progress }
    sessions.push(...frame.items.map(item => item.sessionId))
  }
  throw new Error('宿主的查询没有结束帧')
}

/** 结束帧说明索引还在建。没有命中时，带不带计数，走宿主那条路都会提示没建完。 */
export const isIndexing = (progress: Progress | undefined): boolean => progress?.state === 'indexing'

/** 开着却没起来的宿主配置项，写成「id:状态」。 */
export const notActiveEntries = (loader: HostLoader): string[] =>
  [...loader.entries()].filter(({ options, fiber }) => !options.disabled && fiber?.state !== FIBER_ACTIVE).map(({ options, fiber }) => `${options.id}:${fiber?.state ?? '没有实例'}`).sort()

export async function runHostSearchCases(deps: HostSearchDeps): Promise<void> {
  const { ctx, call, observe, mkFolder, loader, hostVersion, phase, handoffPath } = deps
  const stage = new DialogueStage(deps)
  const records = new RecordsProbe(deps.dataHome)
  const service = () => ctx.get('sessionSearch') as HostSearch | undefined
  const registry = ctx.get('workspaceRegistry') as Registry
  const hasService = service()?.capabilities().enabled === true

  /** 按记忆 id 回查那条原话出处；第一次选中的不是它时照列出的编号再查。 */
  const readSource = (talk: Talk, memoryId: string, ref: string): Promise<{ kind: string; text: string }> => talk.turn('这条出自哪里', async ({ exec }) => {
    let value = await call('memory_source', { memoryId }, exec) as SourceValue
    const anchor = value.anchors?.find(({ quoteRef }) => quoteRef === ref)
    if (anchor?.isSelected === false) value = await call('memory_source', { memoryId, anchor: anchor.index }, exec) as SourceValue
    return { kind: value.kind, text: value.lines?.join('\n') ?? value.reason ?? JSON.stringify(value) }
  })
  const readRef = (talk: Talk, messageRef: string): Promise<{ kind: string; text: string }> => talk.turn('把那条原话读出来', async ({ exec }) => {
    const value = await call('memory_source', { messageRef }, exec) as SourceValue
    return { kind: value.kind, text: value.lines?.join('\n') ?? value.reason ?? JSON.stringify(value) }
  })
  /** 带着原话的引用存一条项目记忆，返回记忆 id。 */
  const saveFrom = (talk: Talk, messageRef: string, content: string): Promise<string> => talk.turn('按上次说的记一下', async ({ exec }) => {
    const value = await call('memory_save', {
      action: 'create', name: content, summary: content, content, type: 'knowledge', scope: 'workspace', sourceMode: 'user-explicit', tags: [], messageRef, force: true,
    }, exec) as { kind: string; record?: { id: string } }
    if (value.kind !== 'saved' || value.record === undefined) throw new Error(`没存下：${JSON.stringify(value).slice(0, 400)}`)
    return value.record.id
  })
  /** 头尾各放一个不同的词，分别验证长消息两端都能命中。 */
  const longMessage = async (folder: string, label: string) => {
    const [head, tail] = [`${label}headprobe`, `${label}tailprobe`]
    const speaker = await stage.talk(folder)
    await speaker.say(longText(`${head} 写在长消息的开头`, `${tail} 写在长消息的末尾`))
    return { speaker, head, tail }
  }

  if (phase === 'host-search') {
    observe('HOST-SEARCH-STARTUP', `没起来的配置项=${JSON.stringify(notActiveEntries(loader))}`)
    await stage.run('HOST-SEARCH-ROUTE', async () => {
      const isExpected = hasService === isAtLeast04(hostVersion)
      const folder = mkFolder('route')
      const { speaker, head, tail } = await longMessage(folder, 'route')
      const waited = await stage.waitForTalk(folder, head, speaker)
      const byTail = await (await stage.talk(folder)).search(tail)
      const rows = records.session(speaker.id)
      // 没查全时不会说范围外有没有，先等记录库和关键词索引都追平
      const ready = await stage.waitFor(folder, tail, ({ text }) => quotedSessions(text).includes(speaker.id) && records.isReady())
      const seeker = await stage.talk(folder)
      const { within, earlier } = await seeker.turn('以前说过什么', async ({ exec }) => ({
        within: await seeker.searchNow(tail, 'dialogue', exec, { after: '1h', before: new Date(Date.now() + 3_600_000).toISOString(), role: 'user' }),
        earlier: await seeker.searchNow(tail, 'dialogue', exec, { before: '1h' }),
      }))
      return verdict([
        ['宿主有没有搜索服务和版本相符', isExpected, `host=${hostVersion} enabled=${hasService}`],
        ['长消息开头搜得到', waited.isFound, `搜了 ${waited.tries} 次 ${clip(waited.text)}`],
        ['长消息末尾搜得到', quotedSessions(byTail.text).includes(speaker.id) && byTail.text.includes(tail), clip(byTail.text)],
        ['记录库和关键词索引追平', ready.isFound, `搜了 ${ready.tries} 次 ${clip(ready.text)}`],
        ['限定最近一小时、用户说的，搜得到', quotedSessions(within.text).includes(speaker.id) && within.text.includes(tail), clip(within.text)],
        ['限定一小时以前，搜不到，说明范围外有', earlier.text.includes(RANGE_NO_HIT) && !quotedSessions(earlier.text).includes(speaker.id) && earlier.text.includes('范围外有同时含全部关键词的原话'), clip(earlier.text)],
        ['长消息写进自己的关键词索引', rows.segmentIds.length > 1 && rows.indexed > 0, `段=${rows.segmentIds.length} 消息=${rows.indexed}`],
      ])
    })
    if (!hasService) return
    const handoff: { value?: Handoff } = {}

    await stage.run('HOST-SEARCH-GOVERNANCE', async () => {
      const folder = mkFolder('governance')
      const said = `${QUOTE_WORD} 用户说过发布前要先跑一遍冒烟`
      const speaker = await stage.talk(folder)
      const saidRef = await speaker.say(said)
      const waited = await stage.waitForTalk(folder, QUOTE_WORD, speaker)
      const ref = refsOf(waited.text, speaker.id)[0]
      if (ref === undefined) return { ok: false, detail: `搜了 ${waited.tries} 次没有给出引用：${clip(waited.text)}` }
      const saver = await stage.talk(folder)
      const memoryId = await saveFrom(saver, ref, `${MEMORY_WORD} 发布前跑冒烟`)
      const [byMemory, byRef] = [await readSource(saver, memoryId, ref), await readRef(saver, ref)]
      const rows = records.session(speaker.id)
      handoff.value = {
        folder, sessionId: speaker.id, said, ref, readByRef: byRef.text, memoryId, readByMemory: byMemory.text,
        segmentIds: rows.segmentIds, generations: records.generations(), notActive: notActiveEntries(loader),
      }
      return verdict([
        ['原话已写进自己的关键词索引', rows.segmentIds.length > 0 && rows.indexed > 0, `段=${rows.segmentIds.length} 消息=${rows.indexed}`],
        ['给的引用是那句话', ref === saidRef, `${ref}，应是 ${saidRef}`],
        ['从记忆回查到那句话', byMemory.kind === 'ok' && byMemory.text.includes(said), `${byMemory.kind} ${clip(byMemory.text)}`],
        ['按引用读到那句话', byRef.kind === 'ok' && byRef.text.includes(said), `${byRef.kind} ${clip(byRef.text)}`],
      ])
    })

    await stage.run('HOST-SEARCH-BY-PROJECT', async () => {
      const [shared, moved, extra] = [mkFolder('project-shared'), mkFolder('project-moved'), mkFolder('project-extra')]
      const word = 'projectscopeprobe'
      const setFolders = (workspace: { defaultEnvironmentId?: string }, ...folders: string[]) =>
        registry.environments!.setResources(workspace.defaultEnvironmentId!, folders.map(path => ({ kind: 'dir', path })))
      const one = await registry.create(shared)
      const foreign = await stage.talk(shared, { workspace: one })
      await foreign.say(`${word} 第一个项目里说的`)
      // 第一个工作区搬走，同一个文件夹给了第二个工作区；第二个工作区有两个文件夹
      await setFolders(one, moved)
      const two = await registry.create(shared)
      await setFolders(two, shared, extra)
      const own = await stage.talk(shared, { workspace: two })
      await own.say(`${word} 第二个项目的主文件夹里说的`)
      const beside = await stage.talk(extra, { workspace: two })
      await beside.say(`${word} 第二个项目的另一个文件夹里说的`)
      const all = [foreign.id, own.id, beside.id]
      const expected = [own.id, beside.id].sort()
      const waited = await stage.waitFor(shared, word, ({ text }) => expected.every(id => quotedSessions(text).includes(id)), { workspace: two })
      const fromHost = await askHost(service()!, word, { sessionIds: all })
      const label = (ids: readonly string[]) => ids.map(id => ({ [foreign.id]: '第一个项目', [own.id]: '第二个项目主文件夹', [beside.id]: '第二个项目另一个文件夹' })[id] ?? id).join('、')
      return verdict([
        ['宿主自己搜得到三场', all.every(id => fromHost.sessions.includes(id)), label(fromHost.sessions)],
        ['插件只给本项目的两场', JSON.stringify(quotedSessions(waited.text)) === JSON.stringify(expected), `搜了 ${waited.tries} 次，给了 ${label(quotedSessions(waited.text))} ${clip(waited.text)}`],
      ])
    })

    await stage.run('HOST-SEARCH-SESSION-DELETED', async () => {
      const folder = mkFolder('deleted')
      const word = 'deletedquoteprobe'
      const speaker = await stage.talk(folder)
      const ref = await speaker.say(`${word} 这场对话等会儿要删掉`)
      const waited = await stage.waitForTalk(folder, word, speaker)
      if (!waited.isFound) return { ok: false, detail: `删之前就搜不到：${clip(waited.text)}` }
      const keeper = await stage.talk(folder)
      const memoryId = await saveFrom(keeper, ref, '出处的会话会被删掉的记忆')
      const before = records.session(speaker.id)
      await speaker.close()
      const deleted = await registry.deleteSession(speaker.id)
      // 宿主删完才通知，插件收到通知就清
      const startedAt = Date.now()
      let after = records.session(speaker.id)
      while (after.segmentIds.length > 0 && Date.now() - startedAt < 5_000) {
        await pause(100)
        after = records.session(speaker.id)
      }
      const source = await readSource(keeper, memoryId, ref)
      const found = await (await stage.talk(folder)).search(word)
      return verdict([
        ['宿主删掉了会话', deleted.includes(speaker.id), JSON.stringify(deleted)],
        ['记录库里的段清掉了', before.segmentIds.length > 0 && after.segmentIds.length === 0, `删前 ${before.segmentIds.length} 段，等 ${Date.now() - startedAt} 毫秒后 ${after.segmentIds.length} 段`],
        ['回查说会话已不在', source.text.includes(QUOTE_SESSION_GONE), `${source.kind} ${clip(source.text)}`],
        ['再搜搜不到', !quotedSessions(found.text).includes(speaker.id), clip(found.text)],
      ])
    })

    await stage.run('HOST-SEARCH-SESSION-ARCHIVED', async () => {
      const folder = mkFolder('archived')
      const [word, memoryWord] = ['archivedquoteprobe', 'archivedmemoryprobe']
      const filler = '这一段讲别的安排，只是把这一轮撑长。'.repeat(18)
      const paragraphs = (label: string, times: number) => Array.from({ length: 12 }, (_, i) => i >= 12 - times ? `${word} ${label}说的第 ${i} 段` : `${label}第 ${i} 段 ${filler}`).join('\n\n')
      const kept = await stage.talk(folder)
      const keptRef = await kept.say(paragraphs('留着的会话', 1))
      const archived = await stage.talk(folder)
      const archivedRef = await archived.say(paragraphs('要归档的会话', 4))
      const both = [kept.id, archived.id]
      const isBoth = ({ text }: { text: string }) => both.every(id => quotedSessions(text).includes(id))
      const before = await stage.waitFor(folder, word, isBoth)
      const saver = await stage.talk(folder)
      // 只有含全部查询词的记忆才附原话，所以记忆里也带上原话的词
      const memories = [await saveFrom(saver, keptRef, `${memoryWord} ${word} 出自留着的会话`), await saveFrom(saver, archivedRef, `${memoryWord} ${word} 出自归档的会话`)]
      const quotes = async () => {
        const { hits, text } = await (await stage.talk(folder)).search(`${memoryWord} ${word}`, 'both')
        return { text, quotes: memories.map(id => hits.find(hit => hit.id === id)?.quote ?? '') }
      }
      const quotesBefore = await quotes()
      await registry.archiveSession(archived.id)
      const after = await stage.waitFor(folder, word, isBoth)
      const quotesAfter = await quotes()
      const heading = { kept: headingOf(after.text, kept.id), archived: headingOf(after.text, archived.id) }
      const named = (text: string) => sessionOrder(text).map(id => id === kept.id ? '留着的' : id === archived.id ? '归档的' : id).join('、')
      return verdict([
        ['归档之前要归档的排在前面（否则看不出挪没挪）', sessionOrder(before.text)[0] === archived.id, `${named(before.text)} ${clip(before.text)}`],
        ['归档之后排到后面', JSON.stringify(sessionOrder(after.text)) === JSON.stringify(both), `${named(after.text)} ${clip(after.text)}`],
        ['归档的标了出来', heading.archived?.includes('已归档') === true, String(heading.archived)],
        ['没归档的不标', heading.kept !== undefined && !heading.kept.includes('已归档'), String(heading.kept)],
        ['两条记忆都附了原话', quotesBefore.quotes.every(quote => quote.includes('说的第')), clip(quotesBefore.text, 1500)],
        ['记忆附的原话不受归档影响', JSON.stringify(quotesAfter.quotes) === JSON.stringify(quotesBefore.quotes), `归档前 ${clip(quotesBefore.quotes.join('\n---\n'), 1200)} 归档后 ${clip(quotesAfter.quotes.join('\n---\n'), 1200)}`],
      ])
    })

    // 插件先起来、宿主的搜索服务后起来。改了运行中的配置，放在最后
    await stage.run('HOST-SEARCH-SERVICE-LATE', async () => {
      await setDisabled(loader, SERVICE_ENTRY, true)
      await setDisabled(loader, PLUGIN_ENTRY, true)
      await setDisabled(loader, PLUGIN_ENTRY, false)
      const hadService = service() !== undefined
      const early = mkFolder('late-before')
      const first = await stage.talk(early)
      await first.say('latebeforeprobe 服务起来之前说的')
      const withoutService = await stage.waitForTalk(early, 'latebeforeprobe', first)
      const earlyRows = records.session(first.id)
      await setDisabled(loader, SERVICE_ENTRY, false)
      const isReady = service()?.capabilities().enabled === true
      const byOldWord = await (await stage.talk(early)).search('latebeforeprobe')
      const later = mkFolder('late-after')
      const { speaker, tail } = await longMessage(later, 'lateafter')
      const withService = await stage.waitForTalk(later, tail, speaker)
      const rows = records.session(speaker.id)
      return verdict([
        ['插件起来时没有搜索服务', !hadService, '服务还在'],
        ['没有服务时照样搜得到', withoutService.isFound, `搜了 ${withoutService.tries} 次 ${clip(withoutService.text)}`],
        ['服务启动前已写进自己的关键词索引', earlyRows.segmentIds.length > 0 && earlyRows.indexed > 0, `段=${earlyRows.segmentIds.length} 消息=${earlyRows.indexed}`],
        ['服务重新起来了', isReady, '服务不可用'],
        ['服务启动后仍搜得到之前的原话', quotedSessions(byOldWord.text).includes(first.id) && byOldWord.text.includes('latebeforeprobe'), clip(byOldWord.text)],
        ['服务启动后搜得到新消息末尾', withService.isFound && withService.text.includes(tail), `搜了 ${withService.tries} 次 ${clip(withService.text)}`],
        ['服务启动后仍写进自己的关键词索引', rows.segmentIds.length > 1 && rows.indexed > 0, `段=${rows.segmentIds.length} 消息=${rows.indexed}`],
      ])
    })

    // 给第三趟留够没收进索引的会话
    const seeds = mkFolder('partial-seeds')
    for (let i = 0; i < 40; i++) {
      const talk = await stage.talk(seeds)
      for (let j = 0; j < 3; j++) await talk.say(`第 ${i} 场对话的第 ${j} 句`)
      await talk.close()
    }
    writeFileSync(handoffPath, JSON.stringify(handoff.value ?? null))
    return
  }

  const before = JSON.parse(readFileSync(handoffPath, 'utf8')) as Handoff | null

  if (phase === 'host-search-off') {
    const notActive = notActiveEntries(loader)
    observe('HOST-SEARCH-OFF-SIDEBAR', `sessionController=${ctx.get('sessionController') !== undefined}（侧栏搜索在它里面，host 这个 profile 没装它时无从验证）`)
    await stage.run('HOST-SEARCH-OFF-STARTUP', async () => verdict([
      ['搜索服务停用了', service() === undefined, '服务还在'],
      ['没有别的配置项因此起不来', before !== null && notActive.every(entry => before.notActive.includes(entry)), `停用前 ${JSON.stringify(before?.notActive)}，停用后 ${JSON.stringify(notActive)}`],
    ]))
    await stage.run('HOST-SEARCH-OFF-SAME-LIBRARY', async () => {
      if (before === null) return { ok: false, detail: '第一趟的治理链路没走通，没有留下原话' }
      const { folder, sessionId, ref, said, memoryId } = before
      const fresh = await stage.talk(folder)
      await fresh.say('offfreshprobe 停用搜索服务之后说的')
      const waited = await stage.waitForTalk(folder, 'offfreshprobe', fresh)
      const { speaker, head, tail } = await longMessage(mkFolder('off-long'), 'off')
      const cwd = (speaker.agent.session.header as { cwd: string }).cwd
      const byHead = await stage.waitForTalk(cwd, head, speaker)
      const byTail = await (await stage.talk(cwd)).search(tail)
      const reader = await stage.talk(folder)
      const [byMemory, byRef] = [await readSource(reader, memoryId, ref), await readRef(reader, ref)]
      const byWord = await reader.search(QUOTE_WORD)
      const withQuote = await (await stage.talk(folder)).search(MEMORY_WORD, 'both')
      const quote = withQuote.hits.find(hit => hit.id === memoryId)?.quote
      const rows = records.session(sessionId)
      const generations = records.generations()
      return verdict([
        ['没有换代', generations === before.generations, `之前 ${before.generations}，现在 ${generations}`],
        ['没有重收旧会话', JSON.stringify(rows.segmentIds) === JSON.stringify(before.segmentIds), `之前 ${before.segmentIds}，现在 ${rows.segmentIds}`],
        ['从记忆回查到同一段正文', byMemory.text === before.readByMemory && byMemory.text.includes(said), `${byMemory.kind} 之前 ${clip(before.readByMemory)}，现在 ${clip(byMemory.text)}`],
        ['按引用读到同一段正文', byRef.text === before.readByRef && byRef.text.includes(said), `${byRef.kind} 之前 ${clip(before.readByRef)}，现在 ${clip(byRef.text)}`],
        ['记忆带着原话', quote?.includes(said) === true, clip(withQuote.text)],
        ['停用前的原话仍能按关键词找到', refsOf(byWord.text, sessionId).includes(ref) && timesOf(byWord.text, said) === 1, clip(byWord.text)],
        ['停用后收的搜得到', waited.isFound, `搜了 ${waited.tries} 次 ${clip(waited.text)}`],
        ['长消息的前半段搜得到', byHead.isFound, `搜了 ${byHead.tries} 次 ${clip(byHead.text)}`],
        ['长消息的后半段搜得到', quotedSessions(byTail.text).includes(speaker.id) && byTail.text.includes(tail), clip(byTail.text)],
      ])
    })
    return
  }

  await stage.run('HOST-SEARCH-INDEX-INCOMPLETE', async () => {
    const folder = mkFolder('partial')
    const other = await stage.talk(folder)
    await other.say('partialreadyprobe 这场对话说的是别的事')
    // 同一数据目录重启后先让记录库追平，再用宿主的前后两次进度夹住待测查询。
    const ready = await stage.waitFor(folder, 'partialreadyprobe', ({ text }) => quotedSessions(text).includes(other.id) && records.isReady())
    const searcher = await stage.talk(folder)
    const { first, found, last } = await searcher.turn('以前说过什么', async ({ exec }) => {
      await searcher.flush()
      const first = await askHost(service()!, 'partialmissingprobe')
      const found = await searcher.searchNow('partialmissingprobe', 'dialogue', exec)
      return { first, found, last: await askHost(service()!, 'partialmissingprobe') }
    })
    return verdict([
      ['检索前后宿主都报没建完', isIndexing(first.progress) && isIndexing(last.progress), `前 ${JSON.stringify(first.progress)} 后 ${JSON.stringify(last.progress)}`],
      ['自己的索引已收录同项目的原话', ready.isFound && records.session(other.id).indexed > 0, clip(ready.text)],
      ['不提示宿主索引没建完', !found.text.includes(DIALOGUE_INCOMPLETE_NOTES['index-incomplete']), clip(found.text)],
      ['自己的索引已查全，明确说没有找到', found.text.includes(DIALOGUE_NO_HIT), clip(found.text)],
    ])
  })
}
