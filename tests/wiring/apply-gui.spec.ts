import { mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { apply, Config } from '../../src/index.ts'
import { DIALOGUE_RECORDS_FILE } from '../../src/storage/paths.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { vectorPath } from '../../src/vector/identity.ts'
import { readUserTurn } from '../helpers/session-log.ts'
import { equalEmbeddings } from '../helpers/vector.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { record } from '../helpers/record.ts'
import { createSystemMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { GUI_CHECKUP_VIEW_FILE, GUI_PROJECTS_VIEW_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_WORKSPACE_MAP_FILE, deletedViewSchema, libraryViewSchema, pendingViewSchema, workspaceMapViewSchema, type PendingView } from '../../src/gui/contract.ts'
import { ViewWriter } from '../../src/gui/view-writer.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { hostSession } from '../helpers/host-session.ts'
import { registerPluginCleanup, mockCtx, makeTmpRoot, seedProjectMemory, sidecarAt, globalViewsWritten, startupViewsWritten, workspaceMapWritten } from '../helpers/plugin-host.ts'
import { dialogueTimer, setup, globalView, libraryIds } from '../helpers/plugin-setup.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/fs-trace.ts')).traceFs(await importOriginal()))

registerPluginCleanup()

/** GUI 半侧的服务端接线：commands 服务在时注册 /memory 命令处理器，缺席时静默跳过；加载期都不碰磁盘。模型经工具改动记忆后，视图也要跟着变。 */
describe('GUI 命令接线', () => {
  type CommandDef = { name: string; handler(inv: { rawInput: string; agent: unknown }): Promise<{ kind: string; text?: string }> }
  async function withCommands(o: { sessionQuery?: unknown } = {}) {
    const memoryRoot = await makeTmpRoot()
    const defs: CommandDef[] = []
    const ctx = mockCtx({ commands: { register: (def) => { defs.push(def as CommandDef); return () => {} } }, ...o })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    await startupViewsWritten(memoryRoot, () => ctx.listeners.get('session/created')!({ id: 'sess-x' }))
    // 借来的会话：没有 cwd（只有 global 可见），会话 id 来自 header
    const agent = { session: { header: { id: 'sess-x' }, seq: 1 } }
    const exec = async (line: string) => {
      const r = await defs[0]!.handler({ rawInput: line.slice('/memory'.length), agent })
      return { kind: r.kind, body: JSON.parse(r.text!) as Record<string, unknown> }
    }
    return { memoryRoot, defs, exec, ctx }
  }

  it('宿主有 commands：注册一条 memory 命令；第一个会话出现后不等调用就写一遍全局视图（首次打开记忆页要有内容）', async () => {
    const { memoryRoot, defs } = await withCommands()
    expect(defs.map(d => d.name)).toEqual(['memory'])
    expect(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES.pending), 'utf8'))).toMatchObject({ items: [] })
  })

  it('执行回调：info 返回配置的 memoryRoot 与该会话的视图路径', async () => {
    const { memoryRoot, exec } = await withCommands()
    const { kind, body } = await exec('/memory info')
    expect(kind).toBe('success')
    expect(body).toMatchObject({ ok: true, cmd: 'info', info: { memoryRoot, views: { session: join(memoryRoot, '.state', 'gui', 'session-sess-x.json') } } })
  })

  it('执行回调：delete-dialogue-records 在没建过对话记录库时也成功', async () => {
    const { exec } = await withCommands()
    expect((await exec('/memory delete-dialogue-records')).body).toEqual({ ok: true, cmd: 'delete-dialogue-records' })
  })

  it('删除对话记录后，已建的库文件和对话向量都消失', async () => {
    const semantic = { enabled: true, baseUrl: 'https://embed.test', model: 'test' }
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(equalEmbeddings)
    try {
      vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
      const { timer, step } = dialogueTimer()
      const t = await setup({ search: { semantic } }, { timer, sessionQuery: {
        listSessions: async () => [{ header: t.session.header, live: true }],
        readSession: async () => ({ ...await readUserTurn(), session: t.session.header }),
      } })
      await seedProjectMemory(t.memoryRoot, t.session.header.cwd!)
      const dir = localStateDir(t.memoryRoot)
      // 建库和向量回填同拍启动，第二拍回填时才能确定原话已经入库。
      await step()
      await step()
      const path = join(dir, DIALOGUE_RECORDS_FILE)
      expect((await stat(path)).size).toBeGreaterThan(0)
      const db = new DatabaseSync(vectorPath(dir, semantic), { readOnly: true })
      try {
        const count = () => db.prepare('SELECT count(*) AS n FROM segment_vectors').get()?.n
        expect(count()).toBe(1)
        expect((await t.command('/memory delete-dialogue-records')).body).toEqual({ ok: true, cmd: 'delete-dialogue-records' })
        await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
        await vi.waitFor(() => expect(count()).toBe(0))
      } finally {
        db.close()
      }
    } finally {
      fetcher.mockRestore()
      vi.useRealTimers()
    }
  })

  it('执行回调：refresh-views 写出视图文件，结果带回当前的 memoryRoot（和 info 给的一样）；改记忆的子命令落盘后也重写视图', async () => {
    const { memoryRoot, exec } = await withCommands()
    expect((await exec('/memory refresh-views')).body).toEqual({ ok: true, cmd: 'refresh-views', memoryRoot })
    expect((await exec('/memory info')).body).toMatchObject({ info: { memoryRoot } })
    const pendingPath = join(memoryRoot, '.state', 'gui', 'pending.json')
    expect(JSON.parse(await readFile(pendingPath, 'utf8'))).toMatchObject({ items: [] })

    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    await writeFile(join(memoryRoot, 'global', 'gone.md'), encodeRecord(record({ id: 'mem_gone', name: '要删的' }), {}), 'utf8')
    const forgot = await exec('/memory forget {"memoryId":"mem_gone"}')
    expect(forgot.body).toMatchObject({ ok: true, cmd: 'forget', memoryIds: ['mem_gone'] })
    const deleted = JSON.parse(await readFile(join(memoryRoot, '.state', 'gui', 'deleted.json'), 'utf8')) as { items: Array<{ memory: { id: string } }> }
    expect(deleted.items.map(i => i.memory.id)).toEqual(['mem_gone'])
  })

  describe('让模型改：经宿主 llm 服务', () => {
    // 会话带 provider/model（makeSemanticLlm 三层解析的第二层），模型才解析得到
    const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'deepseek-v4-flash' } }
    async function withMemory(o: { sessionQuery?: unknown } = {}) {
      const t = await withCommands(o)
      await mkdir(join(t.memoryRoot, 'global'), { recursive: true })
      const file = join(t.memoryRoot, 'global', 'long.md')
      await writeFile(file, encodeRecord(record({ id: 'mem_long', name: '发版流程', content: '先跑测试，再打包，再发版。', summary: '发版步骤' }), {}), 'utf8')
      const run = async (line: string, agent: unknown = routed) => {
        const r = await t.defs[0]!.handler({ rawInput: line.slice('/memory'.length), agent })
        return JSON.parse(r.text!) as Record<string, unknown>
      }
      return { ...t, file, run }
    }
    const DRAFT_LINE = '/memory draft-edit {"adviceType":"bloat","memories":[{"memoryId":"mem_long","layer":{"kind":"global"}}]}'

    it('model-info 回会话解析出的模型名；会话没有路由时 llm-unavailable，不猜默认模型', async () => {
      const t = await withMemory()
      expect(await t.run('/memory model-info')).toEqual({ ok: true, cmd: 'model-info', model: 'deepseek-v4-flash' })
      expect(await t.run('/memory model-info', { session: { header: { id: 'sess-x' }, seq: 1 } })).toMatchObject({ ok: false, code: 'llm-unavailable' })
      expect(t.ctx.llmRequests).toEqual([])
    })

    it('draft-edit 只发一次不进会话的请求（RequestUserInput：只有 role 与 content），只累加 text-delta；记忆文件不动', async () => {
      const t = await withMemory()
      const before = await readFile(t.file, 'utf8')
      t.ctx.llmScript.push([
        { type: 'reasoning-delta', index: 0, text: '先想想' },
        { type: 'text-delta', index: 1, text: '{"content":"测试、打包、发版。",' },
        { type: 'text-delta', index: 1, text: '"summary":"发版三步"}' },
        { type: 'finish', reason: { kind: 'stop' } },
      ] as StreamChunk[])
      expect(await t.run(DRAFT_LINE)).toEqual({ ok: true, cmd: 'draft-edit', draft: { content: '测试、打包、发版。', summary: '发版三步' }, model: 'deepseek-v4-flash' })
      expect(t.ctx.llmRequests).toHaveLength(1)
      const [request] = t.ctx.llmRequests
      expect(request).toMatchObject({ provider: 'deepseek', model: 'deepseek-v4-flash' })
      expect(request!.messages).toHaveLength(1)
      expect(Object.keys(request!.messages[0] as object).sort()).toEqual(['content', 'role'])
      expect(await readFile(t.file, 'utf8')).toBe(before)
    })

    it('补上建议经宿主 sessionQuery 回查两条的出处：没有会话也照常读，用户原话进提示词，建议记回查过出处', async () => {
      const reads: string[] = []
      const sessionQuery = {
        readEvent: async ({ sessionId }: { sessionId: string }) => {
          reads.push(sessionId)
          return { events: [{ type: 'user/message', seq: 1, data: { id: `u-${sessionId}`, role: 'user', content: [{ type: 'text', text: `${sessionId} 里的原话` }], source: { kind: 'user' } } }] }
        },
      }
      const t = await withMemory({ sessionQuery })
      for (const id of ['mem_pa', 'mem_pb']) {
        const r = record({ id, name: id, content: id === 'mem_pa' ? '用 pnpm' : '用 npm', source: { sessionId: `sess-${id}`, eventRange: [0, 2], sourceMode: 'user-explicit' } })
        await writeFile(join(t.memoryRoot, 'global', `${id}.md`), encodeRecord(r, {}), 'utf8')
      }
      const { entry } = await new PendingDecisionsStore(sidecarAt(t.memoryRoot).pending)
        .upsert({ memoryIds: ['mem_pa', 'mem_pb'], summary: '包管理器矛盾', workspaces: ['global', 'global'], fingerprint: 'fp' }, 1)
      t.ctx.llmScript.push([{ type: 'text-delta', index: 0, text: '{"action":"keep-a","reason":"A 是明确说过的"}' }, { type: 'finish', reason: { kind: 'stop' } }])
      expect(await t.run(`/memory suggest ${JSON.stringify({ decisionId: entry.id })}`)).toMatchObject({ ok: true, cmd: 'suggest' })
      expect(reads.sort()).toEqual(['sess-mem_pa', 'sess-mem_pb'])
      expect(JSON.stringify(t.ctx.llmRequests[0]!.messages)).toContain('sess-mem_pa 里的原话')
      expect((await new PendingDecisionsStore(sidecarAt(t.memoryRoot).pending).get(entry.id))!.suggestion).toMatchObject({ action: 'keep-a', isSourced: true })
    })

    it('流已吐出合法 JSON 却以 error 收尾：按失败返回（llm-failed），不重试', async () => {
      const t = await withMemory()
      t.ctx.llmScript.push([
        { type: 'text-delta', index: 0, text: '{"content":"短","summary":"短"}' },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED', message: 'stream ended before message_stop' } } },
      ])
      expect(await t.run(DRAFT_LINE)).toMatchObject({ ok: false, code: 'llm-failed', detail: 'stream ended before message_stop' })
      expect(t.ctx.llmRequests).toHaveLength(1)
    })
  })

  it('会话归属对照：在会话里执行 /memory 命令时，记下原始 cwd → 服务端解析出的项目（软链接、子目录都按 realpath）', async () => {
    const { memoryRoot, defs } = await withCommands()
    const real = await makeTmpRoot()
    await mkdir(join(real, 'sub'))
    const link = join(await makeTmpRoot(), 'link')
    await symlink(real, link)
    const sub = join(link, 'sub')
    await workspaceMapWritten(sub, () => defs[0]!.handler({ rawInput: ' info', agent: { session: { header: { id: 'sess-sub', cwd: sub }, seq: 1 } } }))
    const file = join(memoryRoot, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    expect(workspaceMapViewSchema.parse(JSON.parse(await readFile(file, 'utf8'))).cwds).toEqual({ [sub]: await realpath(sub) })
  })

  it('会话归属对照：第一轮开头认项目时也记下；对话刚建出来时按目录认的只是暂定，不记', async () => {
    const memoryRoot = await makeTmpRoot()
    const ctx = mockCtx({ commands: { register: () => () => {} } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const real = await makeTmpRoot()
    const link = join(await makeTmpRoot(), 'link')
    await symlink(real, link)
    const session = hostSession('sess-link', { cwd: link })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    const requested = vi.spyOn(ViewWriter.prototype, 'requestWorkspace')
    ctx.listeners.get('session/created')!(session)
    await workspaceMapWritten(link, () => ctx.listeners.get('agent/pre-step')!(
      { agent: { session }, messages: [], turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }),
    ))
    expect(requested).toHaveBeenCalledTimes(1)
    requested.mockRestore()
    const file = join(memoryRoot, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    expect(workspaceMapViewSchema.parse(JSON.parse(await readFile(file, 'utf8'))).cwds).toEqual({ [link]: await realpath(real) })
  })

  it('执行回调：未知子命令返回 error 与 invalid-args', async () => {
    const { exec } = await withCommands()
    const { kind, body } = await exec('/memory ping')
    expect(kind).toBe('error')
    expect(body).toMatchObject({ ok: false, code: 'invalid-args' })
  })

  it('插件卸载：等进行中的视图写入落完才算卸载完，之后不再有视图落盘', async () => {
    const memoryRoot = await makeTmpRoot()
    const ctx = mockCtx({ commands: { register: () => () => {} } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const guiFiles = async () => {
      const dir = join(memoryRoot, GUI_VIEW_DIR)
      const names = (await readdir(dir).catch(() => [] as string[])).sort()
      return Promise.all(names.map(async name => [name, await readFile(join(dir, name), 'utf8')]))
    }
    // 配置热生效触发的全量重写：让出一个微任务，它已开始收集（还没落盘），这时开始卸载
    const rewriting = ctx.listeners.get('loader/volatile-update')!([['governance', 'enabled']]) as Promise<void>
    await Promise.resolve()
    await ctx.dispose()
    const atDispose = await guiFiles()
    expect(atDispose.map(([name]) => name).sort()).toEqual([...Object.values(GUI_VIEW_FILES), GUI_CHECKUP_VIEW_FILE, GUI_PROJECTS_VIEW_FILE].sort())
    // 卸载后的事件不再写视图
    ctx.listeners.get('session/created')!({ header: { id: 'sess-late' } })
    await rewriting
    for (let i = 0; i < 3; i++) await new Promise<void>(resolve => setImmediate(resolve))
    expect(await guiFiles()).toEqual(atDispose)
  })

  it('宿主没有 commands（旧宿主）：apply 照常完成，不注册、不写 .state/', async () => {
    const memoryRoot = await makeTmpRoot()
    await apply(mockCtx() as never, new Config({ memoryRoot } as never))
    await expect(stat(join(memoryRoot, '.state'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('全局视图已出现时体检视图仍可能在写，刷新命令等待它收尾', async () => {
    let release!: () => void
    let entered!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const reached = new Promise<void>(resolve => { entered = resolve })
    fsTrace.hold = call => {
      if (call.startsWith('rename(') && call.includes(`${GUI_CHECKUP_VIEW_FILE}.tmp-`)) {
        entered()
        return held
      }
      return undefined
    }
    let pending: Promise<unknown> | undefined
    try {
      const t = await setup()
      await reached
      let finished = false
      pending = t.command('/memory refresh-views').then(result => { finished = true; return result })
      // 排队的命令不能越过尚未放行的文件系统调用。
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(finished).toBe(false)
      release()
      await pending
      await stat(join(t.memoryRoot, GUI_VIEW_DIR, GUI_CHECKUP_VIEW_FILE))
    } finally {
      release()
      await pending
      fsTrace.hold = undefined
    }
  })

  it('模型 memory_save 后全部记忆里就有这条：右侧栏「这次对话新记的」按会话视图的 savedIds 到全部记忆里取卡片，两边都要到位', async () => {
    const t = await setup()
    await t.withSessionView('write', t.assembleOnce)
    const saved = await globalViewsWritten(() => t.withSessionView('write', () => t.save({ type: 'project', name: '冻结到 3 月', content: 'merge freeze 到 3 月 5 日' })))
    const id = saved.record!.id
    await t.sessionView(v => expect(v.savedIds).toEqual([id]))
    const library = await globalView(t, 'library', libraryViewSchema, v => expect(libraryIds(v)).toContain(id))
    // 右侧栏的取法：savedIds 里的每个 id 都能在全部记忆里找到卡片
    const byId = new Map(library.layers.flatMap(l => l.items.map(m => [m.id, m])))
    expect(byId.get(id)).toMatchObject({ name: '冻结到 3 月', scope: 'workspace' })
  })

  it('模型 memory_forget / memory_snapshot 恢复后，全部记忆与最近删除跟着变', async () => {
    const t = await setup({ governance: { toolLoading: 'eager' } })
    const saved = await globalViewsWritten(() => t.save({ type: 'project', name: '冻结到 3 月', content: 'merge freeze 到 3 月 5 日' }))
    const id = saved.record!.id
    await globalView(t, 'library', libraryViewSchema, v => expect(libraryIds(v)).toContain(id))
    const forgot = await globalViewsWritten(() => t.tool('memory_forget').execute({ ids: [id], reason: '不再需要' }, t.exec)) as { snapshotId: string }
    await globalView(t, 'library', libraryViewSchema, v => expect(libraryIds(v)).not.toContain(id))
    await globalView(t, 'deleted', deletedViewSchema, v => expect(v.items.map(i => i.memory.id)).toEqual([id]))
    await globalViewsWritten(() => t.tool('memory_snapshot').execute({ action: 'restore', snapshotId: forgot.snapshotId, memoryIds: [id] }, t.exec))
    await globalView(t, 'library', libraryViewSchema, v => expect(libraryIds(v)).toContain(id))
    await globalView(t, 'deleted', deletedViewSchema, v => expect(v.items).toEqual([]))
  })

  it('模型 memory_scan / memory_promote / memory_confirm 后，待处理与全部记忆跟着变', async () => {
    const t = await setup({ governance: { toolLoading: 'eager' } })
    // 在项目会话里存 global：管线降级为本项目 + 提升候选
    const saved = await globalViewsWritten(() => t.save({ type: 'preference', scope: 'global', name: '都用 vitest', content: '所有项目都用 vitest' }))
    const id = saved.record!.id
    await globalViewsWritten(() => t.tool('memory_scan').execute({ layers: 'rule' }, t.exec))
    await globalView(t, 'pending', pendingViewSchema, v => expect(v.items.map(i => i.kind)).toEqual(['promote-candidate']))
    await globalViewsWritten(() => t.tool('memory_promote').execute({ ids: [id], target: 'global' }, t.exec))
    await globalView(t, 'pending', pendingViewSchema, v => expect(v.items).toEqual([]))
    await globalView(t, 'library', libraryViewSchema, v => expect(v.layers.find(l => l.layer.kind === 'global')!.items.map(m => m.id)).toEqual([id]))

    await t.putGlobal({ id: 'mem_a', content: '用 pnpm' })
    await t.putGlobal({ id: 'mem_b', content: '用 npm' })
    const { entry } = await new PendingDecisionsStore(sidecarAt(t.memoryRoot).pending)
      .upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '包管理器矛盾', fingerprint: 'fp-ab' }, 1)
    await t.command('/memory refresh-views')
    // 这两条的确认时间很早，另有「很久没确认」的建议整理，与账本无关，不看
    const ledgerKinds = (v: PendingView) => v.items.filter(i => i.kind !== 'advice').map(i => i.kind)
    await globalView(t, 'pending', pendingViewSchema, v => expect(ledgerKinds(v)).toEqual(['conflict-horizontal']))
    await globalViewsWritten(() => t.tool('memory_confirm').execute({ action: 'resolve', decisionId: entry.id, verdict: 'keep-both' }, t.exec))
    await globalView(t, 'pending', pendingViewSchema, v => expect(ledgerKinds(v)).toEqual([]))
  })
})
