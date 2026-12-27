/**
 * 装上宿主官方的会话工具，查两件事：它给过模型的整条原话，memory_search 不再给第二遍；设置页问开没开时答得对。
 * 官方工具都经宿主的 ctx.tools 执行，宿主照常派发定稿后的结果。同一趟里开着工具输出检索，顺带查工具输出搜不搜得到。不调模型。
 *
 * 只用可擦除的 TypeScript 语法，由宿主进程直接加载（同 verify-plugin.ts）。
 */
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createAssistantMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { clip, DialogueStage, longText, RecordsProbe, setDisabled, timesOf, verdict, type CaseResult, type DialogueCaseDeps, type Found, type Talk } from './dialogue-stage.ts'
import { askHost } from './host-search.ts'
import type { Exec } from './verify-plugin.ts'
import { isAtLeast04, quotedSessions, type TurnContext } from './workspaces.ts'

export interface SessionToolsDeps extends DialogueCaseDeps {
  ctx: TurnContext & {
    on(name: 'tools/result', listener: (exec: { name: string; parent?: unknown }, result: ToolResult) => void): () => void
    plugin(plugin: unknown, config?: unknown): { await(): Promise<unknown>; dispose(): Promise<void> }
  }
  dataHome: string
}

interface ToolResult { content: ReadonlyArray<{ type: string; text?: string }>; value?: unknown; isError?: boolean; error?: { message?: string } }
interface HostTools {
  get(name: string, scope?: unknown): unknown
  execute(input: {
    calls: Array<{ type: 'tool-call'; id: string; name: string; arguments: string }>; signal: AbortSignal; agent: unknown; log?: { turn: number; step: number }
  }): Promise<{ results: Array<{ result: ToolResult }> }>
}
interface Prepared { kind: string; exec: unknown }
interface Pipeline { prepare(input: unknown): Promise<Prepared>; dispatch(exec: unknown): Promise<unknown>; complete(exec: unknown, outcome: unknown): Promise<ToolResult> }

/** 补丁里装官方工具用的配置项 id，run.sh 写的是同一个。 */
const TOOLS_ENTRY = 'host-session-tools'
/** 宿主的程序调用模式：两个工具根只能开一个。 */
const [NATIVE_ROOT, PROGRAM_ROOT] = ['tool-registry-native', 'tool-registry-ptc']
const TOOLS_PACKAGE = '@deepseek-ai/dsh-tool-session-query'
/**
 * 宿主把超过 12500 token 的工具结果转存、只给模型头尾两段（dsh-base 的 spill-policy），不分文字种类都按 4 个字符 1 token 估，
 * 所以要超过五万字才会触发。0.2.2 到 0.4.0 的上限和估法都一样。
 */
const OVERLONG_CHARS = 60_000
/** 照宿主的样子记一次工具调用时，写在模型回答上的来源。 */
const MODEL_SOURCE = { provider: 'host-contract', model: 'host-contract' }

const textOf = ({ content }: ToolResult) => content.map(block => block.text ?? '').join('')

/** 从宿主自己的安装里取一个包，和宿主用的是同一份。 */
async function importFromHost(name: string): Promise<Record<string, unknown>> {
  return await import(pathToFileURL(createRequire(realpathSync(process.argv[1]!)).resolve(name)).href) as Record<string, unknown>
}

/** 官方工具给过整条之后：正文里没有原文，只有它的引用。 */
export const isOnlyReferenced = (text: string, said: string, ref: string): boolean => timesOf(text, said) === 0 && text.includes(ref)

/** 官方工具定稿后的结果是什么样：给模型的内容和工具返回的原文同不同、各多长。 */
export function describeResult({ content, value, isError }: ToolResult): string {
  const text = content.map(block => block.text ?? '').join('')
  return `isError=${isError === true} content块=${content.map(block => block.type).join(',')} content字数=${text.length} value=${typeof value === 'string' ? `字数${value.length}` : typeof value} 逐字相同=${text === value}`
}

export async function runSessionToolCases(deps: SessionToolsDeps): Promise<void> {
  const { ctx, observe, mkFolder, loader, hostVersion } = deps
  const stage = new DialogueStage(deps)
  const records = new RecordsProbe(deps.dataHome)
  const tools = ctx.get('tools') as HostTools
  const hasHostSearch = isAtLeast04(hostVersion)

  /** 设置页问检索输出上限时一并交回的：官方工具开没开。没带这一项时为 undefined。 */
  const readState = async (talk: Talk): Promise<{ ok: boolean; isOn: boolean | undefined; raw: string }> => {
    const commands = ctx.get('commands') as { execute(agent: unknown, line: string, attachments: readonly unknown[], signal: AbortSignal): Promise<{ result: { text?: string } } | undefined> }
    const raw = (await commands.execute(talk.agent, '/memory search-output-state {}', [], new AbortController().signal))?.result.text ?? '命令没有结果'
    const value = JSON.parse(raw) as { ok: boolean; hasHostSessionTools?: boolean }
    return { ok: value.ok, isOn: value.hasHostSessionTools, raw }
  }

  if (/^0\.[0-2]\./.test(hostVersion)) {
    await stage.run('SESSION-TOOLS-STATE', async () => {
      const { ok, isOn, raw } = await readState(await stage.talk(mkFolder('state')))
      return verdict([['判断不了开没开，不带这一项', ok && isOn === undefined, raw]])
    })
    await stage.run('SESSION-TOOLS-QUOTES', async () => ({ ok: true, skipped: true, detail: '官方工具给过的原话只在 0.3.0 起的宿主上查' }))
    return
  }

  observe('SESSION-TOOLS-INSTALL', `进程入口=${process.argv[1]} 装上=${tools.get('session_event_read') !== undefined} 宿主索引收的字段=${JSON.stringify((ctx.get('sessionSearch') as { capabilities(): { indexedFields: unknown } } | undefined)?.capabilities().indexedFields)}`)
  const heard: string[] = []
  ctx.on('tools/result', (exec, result) => { heard.push(`${exec.name} 程序里调用=${exec.parent !== undefined} ${describeResult(result)}`) })

  /**
   * 模型直接调用一个工具。isLogged：调用和结果照宿主的样子记进会话日志，前面先记模型要求这次调用的那条回答。
   * 缺了那条回答，宿主读这份日志时整份拒收，它的索引里就没有这场对话。
   */
  const useTool = async (talk: Talk, exec: Exec, name: string, args: unknown, isLogged = false): Promise<ToolResult> => {
    const call = { type: 'tool-call' as const, id: randomUUID() as ToolCallId, name, arguments: JSON.stringify(args) }
    if (isLogged) {
      const message = createAssistantMessage({ content: [call], source: MODEL_SOURCE })
      talk.agent.session.append('assistant/message', { ...talk.position, message, stream: [] }, { surfaceOp: 'append' })
    }
    const { results } = await tools.execute({ calls: [call], signal: exec.signal, agent: talk.agent, ...isLogged && { log: talk.position } })
    return results[0]!.result
  }
  /** 程序里调用一个工具，和宿主的程序调用走同一条执行管线。 */
  const useToolInProgram = async (talk: Talk, exec: Exec, name: string, args: unknown): Promise<ToolResult> => {
    const { ToolExecutionPipeline } = await importFromHost('@deepseek-ai/dsh-tools/pipeline') as unknown as { ToolExecutionPipeline: new (ctx: unknown, source: unknown) => Pipeline }
    const pipeline = new ToolExecutionPipeline(ctx, { get: (tool: string, scope: unknown) => tools.get(tool, scope) })
    const prepared = await pipeline.prepare({ callId: randomUUID(), name, arguments: args, agent: talk.agent, signal: exec.signal, parent: { token: Symbol('program'), host: undefined } })
    return pipeline.complete(prepared.exec, prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared)
  }

  /** 一次官方工具调用之后在同一轮里搜一次原话。 */
  const readThenSearch = (folder: string, word: string, use: (talk: Talk, exec: Exec) => Promise<ToolResult>) => async (): Promise<{ result: ToolResult; found: Found; heard: string }> => {
    const reader = await stage.talk(folder)
    return reader.turn('先看原文再搜', async ({ exec }) => {
      heard.length = 0
      const result = await use(reader, exec)
      const listened = heard.join('；') || '没有收到'
      return { result, found: await reader.searchNow(word, 'dialogue', exec), heard: listened }
    })
  }
  const seqOf = (ref: string) => Number(ref.slice(ref.lastIndexOf('#') + 1))
  const read = (ref: string, more: { before?: number; after?: number } = {}) => ({ session_id: ref.slice(0, ref.lastIndexOf('#')), seq: seqOf(ref), ...more })

  /** 开一场对话，先说一句无关的：宿主拿第一句话当标题，要数的原文不能再出现在标题里。 */
  const greeted = async (folder: string): Promise<Talk> => {
    const talk = await stage.talk(folder)
    await talk.say('先打个招呼')
    return talk
  }
  /** 一场对话说过一句带词的话，已经搜得到。 */
  const spoken = async (label: string, said: string, word: string) => {
    const folder = mkFolder(label)
    const speaker = await greeted(folder)
    const ref = await speaker.say(said)
    const waited = await stage.waitForTalk(folder, word, speaker)
    if (timesOf(waited.text, said) !== 1) throw new Error(`没用官方工具时就没给出那句原话，搜了 ${waited.tries} 次：${clip(waited.text)}`)
    return { folder, speaker, ref }
  }

  /** 官方工具给了整条之后只给引用。 */
  const onlyReferenced = async (word: string, said: string, ref: string, outcome: Awaited<ReturnType<ReturnType<typeof readThenSearch>>>): Promise<CaseResult> => verdict([
    ['官方工具给了整条', outcome.result.isError !== true && textOf(outcome.result).includes(word), clip(textOf(outcome.result))],
    ['再搜只给引用', isOnlyReferenced(outcome.found.text, said, ref), `原文出现 ${timesOf(outcome.found.text, said)} 次 ${clip(outcome.found.text)}；定稿结果 ${outcome.heard}`],
  ])

  await stage.run('SESSION-TOOLS-READ', async () => {
    const [word, said] = ['toolreadprobe', 'toolreadprobe 用官方工具读过的一句话']
    const { folder, ref } = await spoken('tool-read', said, word)
    return onlyReferenced(word, said, ref, await readThenSearch(folder, word, (talk, exec) => useTool(talk, exec, 'session_event_read', read(ref)))())
  })

  await stage.run('SESSION-TOOLS-READ-NEIGHBORS', async () => {
    const word = 'toolneighborprobe'
    const folder = mkFolder('tool-neighbors')
    // 第一轮带着快照这类长消息，不在要读的范围里
    const speaker = await greeted(folder)
    const said = [`${word} 前面一句`, `${word} 中间一句`, `${word} 后面一句`]
    const refs: string[] = []
    for (const text of said) refs.push(await speaker.say(text))
    const isAll = ({ text }: Found) => said.every(line => timesOf(text, line) === 1)
    const waited = await stage.waitFor(folder, word, isAll)
    const [first, middle, last] = refs.map(seqOf) as [number, number, number]
    const outcome = await readThenSearch(folder, word, (talk, exec) => useTool(talk, exec, 'session_event_read', read(refs[1]!, { before: middle - first, after: last - middle })))()
    return verdict([
      ['没用官方工具时三句都给', waited.isFound, clip(waited.text)],
      ['官方工具给了三句', said.every(line => textOf(outcome.result).includes(line)), clip(textOf(outcome.result), 1500)],
      ['再搜三句都只给引用', said.every((line, i) => isOnlyReferenced(outcome.found.text, line, refs[i]!)), `各出现 ${said.map(line => timesOf(outcome.found.text, line))} 次 ${clip(outcome.found.text)}；定稿结果 ${outcome.heard}`],
    ])
  })

  await stage.run('SESSION-TOOLS-SEARCH-SNIPPET', async () => {
    const [word, said] = ['toolsnippetprobe', 'toolsnippetprobe 短得整条都在节选里']
    const { folder, ref } = await spoken('tool-snippet', said, word)
    return onlyReferenced(word, said, ref, await readThenSearch(folder, word, (talk, exec) => useTool(talk, exec, 'session_search', { query: word }))())
  })

  await stage.run('SESSION-TOOLS-EVENT-SEARCH-SNIPPET', async () => {
    const [word, said] = ['tooleventprobe', 'tooleventprobe 在一场对话里搜到的短句']
    const { folder, speaker, ref } = await spoken('tool-event-snippet', said, word)
    return onlyReferenced(word, said, ref, await readThenSearch(folder, word, (talk, exec) => useTool(talk, exec, 'session_event_search', { session_id: speaker.id, query: word }))())
  })

  await stage.run('SESSION-TOOLS-FAILED-CALL', async () => {
    const [word, said] = ['toolfailedprobe', 'toolfailedprobe 没读成的一句话']
    const { folder, ref } = await spoken('tool-failed', said, word)
    const { result, found, heard } = await readThenSearch(folder, word, (talk, exec) => useTool(talk, exec, 'session_event_read', { ...read(ref), seq: 999_999 }))()
    return verdict([
      ['官方工具报错', result.isError === true, clip(textOf(result))],
      ['再搜照常给全文', timesOf(found.text, said) === 1, `${clip(found.text)}；定稿结果 ${heard}`],
    ])
  })

  await stage.run('SESSION-TOOLS-OVERLONG-RESULT', async () => {
    const [word, said] = ['tooloverlongprobe', 'tooloverlongprobe 排在超长消息后面的一句话']
    const folder = mkFolder('tool-overlong')
    const speaker = await stage.talk(folder)
    const longRef = await speaker.say(longText('超长消息的开头', '超长消息的末尾', OVERLONG_CHARS))
    const ref = await speaker.say(said)
    const waited = await stage.waitForTalk(folder, word, speaker)
    const outcome = await readThenSearch(folder, word, (talk, exec) => useTool(talk, exec, 'session_event_read', read(longRef, { after: seqOf(ref) - seqOf(longRef) })))()
    const { result, found } = outcome
    observe('SESSION-TOOLS-OVERLONG-SHAPE', `${outcome.heard} 给模型的结尾=${clip(textOf(result).slice(-400))}`)
    return verdict([
      ['没用官方工具时给全文', timesOf(waited.text, said) === 1, clip(waited.text)],
      ['宿主截短了：给模型的和工具返回的不同，工具返回的里有那句话', typeof result.value === 'string' && result.value.includes(said) && textOf(result) !== result.value, outcome.heard],
      ['再搜照常给全文', timesOf(found.text, said) === 1, clip(found.text)],
    ])
  })

  await stage.run('SESSION-TOOLS-PROGRAM-CALL', async () => {
    const [word, said] = ['toolprogramprobe', 'toolprogramprobe 只有程序看到的一句话']
    const { folder, ref } = await spoken('tool-program', said, word)
    const { result, found, heard } = await readThenSearch(folder, word, (talk, exec) => useToolInProgram(talk, exec, 'session_event_read', read(ref)))()
    return verdict([
      ['官方工具给了程序整条', result.isError !== true && textOf(result).includes(said), clip(textOf(result))],
      ['宿主按程序里的调用派发了结果', heard.includes('程序里调用=true'), heard],
      ['再搜照常给全文', timesOf(found.text, said) === 1, clip(found.text)],
    ])
  })

  await stage.run('SESSION-TOOLS-NOT-RECORDED', async () => {
    const [word, said] = ['toolunrecordedprobe', 'toolunrecordedprobe 读的时候还没收进记录库的一句话']
    // 这个目录还没有对话来搜过，插件还没收这里的会话
    const folder = mkFolder('tool-unrecorded')
    const speaker = await greeted(folder)
    const ref = await speaker.say(said)
    const reader = await stage.talk(folder)
    const { result, rows } = await reader.turn('先看原文', async ({ exec }) => {
      const result = await useTool(reader, exec, 'session_event_read', read(ref))
      return { result, rows: records.session(speaker.id).segmentIds.length }
    })
    let found = await reader.search(word)
    for (let tries = 1; tries < 20 && !found.text.includes(ref); tries++) found = await reader.search(word)
    return verdict([
      ['读的时候记录库里还没有那句话', rows === 0, `已有 ${rows} 段`],
      ['官方工具给了整条', textOf(result).includes(said), clip(textOf(result))],
      ['再搜照常给全文', timesOf(found.text, said) === 1, clip(found.text)],
    ])
  })

  if (!hasHostSearch) {
    await stage.run('SESSION-TOOLS-STATE', async () => {
      const { ok, isOn, raw } = await readState(await stage.talk(mkFolder('state')))
      return verdict([['判断不了开没开，不带这一项', ok && isOn === undefined, raw]])
    })
    return
  }

  /** 临时装一个和会话无关的工具，用完卸下。 */
  const { defineTool } = await import('@deepseek-ai/dsh-tools') as unknown as { defineTool(definition: unknown): unknown }
  const mountEcho = async (output: string) => {
    const fiber = ctx.plugin({
      name: 'host-contract-echo', inject: ['tools'],
      apply: (scope: { tools: { register(tool: unknown): unknown } }) => {
        scope.tools.register(defineTool({
          name: 'host_contract_echo', description: 'Return a fixed text.', parameters: {},
          output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
          execute: async () => output,
        }))
      },
    })
    await fiber.await()
    return fiber
  }

  await stage.run('TOOL-OUTPUT-SHORT', async () => {
    const word = 'shortoutputprobe'
    const output = `${word} 命令打印出来的一行`
    const folder = mkFolder('output-short')
    const speaker = await stage.talk(folder)
    const echo = await mountEcho(output)
    try {
      const result = await speaker.turn('跑一下命令', ({ exec }) => useTool(speaker, exec, 'host_contract_echo', {}, true))
      const waited = await stage.waitForTalk(folder, word, speaker)
      const fromHost = await askHost(ctx.get('sessionSearch') as never, word, { fields: ['tool-result'] })
      return verdict([
        ['工具给出了输出', textOf(result) === output, clip(textOf(result))],
        ['宿主的索引收了工具输出', fromHost.sessions.includes(speaker.id), JSON.stringify(fromHost)],
        ['搜得到这条工具输出', timesOf(waited.text, output) === 1, `搜了 ${waited.tries} 次 ${clip(waited.text)}`],
      ])
    } finally {
      await echo.dispose()
    }
  })

  await stage.run('TOOL-OUTPUT-OF-SESSION-TOOLS', async () => {
    const [word, said] = ['copiedoutputprobe', 'copiedoutputprobe 被另一场对话读过的一句话']
    const { folder, speaker, ref } = await spoken('output-copied', said, word)
    const reader = await stage.talk(folder)
    await reader.turn('读一下那句话', ({ exec }) => useTool(reader, exec, 'session_event_read', read(ref), true))
    // 同一场对话里再说一句，等它搜得到，那份工具输出也已经过了收录
    await reader.say('copiedmarkerprobe 读完之后说的')
    const marked = await stage.waitForTalk(folder, 'copiedmarkerprobe', reader)
    const fromHost = await askHost(ctx.get('sessionSearch') as never, word, { fields: ['tool-result'] })
    const found = await (await stage.talk(folder)).search(word)
    return verdict([
      ['读过的那场对话收进来了', marked.isFound, clip(marked.text)],
      ['宿主的索引里有那份工具输出', fromHost.sessions.includes(reader.id), JSON.stringify(fromHost)],
      ['只给原来那场对话的原话', JSON.stringify(quotedSessions(found.text)) === JSON.stringify([speaker.id]) && timesOf(found.text, said) === 1, clip(found.text)],
    ])
  })

  // 下面几条改运行中的配置，放在最后
  await stage.run('SESSION-TOOLS-STATE', async () => {
    const folder = mkFolder('state')
    const talk = await stage.talk(folder)
    const installed = await readState(talk)
    // 前面的用例调用过官方工具，去掉之后也要变回没开
    await setDisabled(loader, TOOLS_ENTRY, true)
    const removed = await readState(talk)
    const missing = tools.get('session_event_read') === undefined
    const official = await importFromHost(TOOLS_PACKAGE)
    const scoped = await stage.talk(folder, {
      setup: async agentCtx => { await (agentCtx as SessionToolsDeps['ctx']).plugin(official, {}).await() },
    })
    const [inScope, elsewhere] = [await readState(scoped), await readState(talk)]
    const used = await scoped.turn('读一下自己', ({ exec, saidSeq }) => useTool(scoped, exec, 'session_event_read', { seq: saidSeq }))
    const afterUse = await readState(talk)
    const unrelated = await mountEcho('无关的工具')
    await unrelated.dispose()
    const afterUnrelated = await readState(talk)
    await scoped.close()
    const echo = await mountEcho('无关的工具')
    await echo.dispose()
    const afterClose = await readState(talk)
    observe('SESSION-TOOLS-STATE-AFTER-AGENT-CLOSED', `唯一装着官方工具的 agent 卸下、工具又变动过之后=${afterClose.isOn}`)
    await setDisabled(loader, TOOLS_ENTRY, false)
    const restored = await readState(talk)
    return verdict([
      ['装上时是开着', installed.isOn === true, installed.raw],
      ['去掉后变回没开', missing && removed.isOn === false, `工具还在=${!missing} ${removed.raw}`],
      ['只装给一个 agent，在它那里问是开着', inScope.isOn === true, inScope.raw],
      ['没人用过时，在别的 agent 那里问是没开', elsewhere.isOn === false, elsewhere.raw],
      ['用过之后，在别的 agent 那里问也是开着', used.isError !== true && afterUse.isOn === true, `${clip(textOf(used))} ${afterUse.raw}`],
      ['无关的工具来去不影响', afterUnrelated.isOn === true, afterUnrelated.raw],
      ['重新装上又是开着', restored.isOn === true, restored.raw],
    ])
  })

  await stage.run('SESSION-TOOLS-STATE-PROGRAM-MODE', async () => {
    const talk = await stage.talk(mkFolder('state-program'))
    await setDisabled(loader, NATIVE_ROOT, true)
    await setDisabled(loader, PROGRAM_ROOT, false)
    try {
      const entry = tools.get('run_code') !== undefined
      const { isOn, raw } = await readState(talk)
      return verdict([['宿主换成了程序调用模式', entry, '没有 run_code'], ['仍答开着', isOn === true, raw]])
    } finally {
      await setDisabled(loader, PROGRAM_ROOT, true)
      await setDisabled(loader, NATIVE_ROOT, false)
    }
  })
}
