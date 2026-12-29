import { describe, expect, it } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { executeSave, renderSaveResult, type SaveToolDeps } from '../../src/tools/save.ts'
import { createSaveTool } from '../../src/tools/save-tool.ts'
import { globalConfirmCode, globalUpdateGuide } from '../../src/pipeline.ts'
import { confirmCodeOf } from '../helpers/global-confirm.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { userTurnLog } from '../helpers/session-log.ts'

const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

function makeDeps(store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())): SaveToolDeps {
  return {
    store,
    registry,
    snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()),
    host: { saveContextOf: async () => ({ workspacePath: '/proj', session: { id: 's1', lastSeq: 3 } }), readSessionLog: userTurnLog },
  }
}

const base = {
  action: 'create' as const,
  type: 'preference',
  scope: 'global' as const,
  sourceMode: 'user-explicit' as const,
  tags: [] as string[],
}

describe('executeSave', () => {
  it('create 走管线返回 saved，store 多一条', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const result = await executeSave(
      { ...base, name: 'commit 语言', content: 'commit 信息用英文', summary: 'commit 英文' },
      fakeExec(),
      makeDeps(store),
    )
    expect(result.kind).toBe('saved')
    expect((await store.query({})).length).toBe(1)
  })

  it('tags 缺省时归一化为空数组仍能保存', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const result = await executeSave(
      // 故意不传 tags，验证 executeSave 里的归一化
      { action: 'create', type: 'preference', scope: 'global', sourceMode: 'user-explicit', name: '标题', content: '内容', summary: '摘要' },
      fakeExec(),
      makeDeps(store),
    )
    if (result.kind !== 'saved') throw new Error(result.kind)
    expect(result.record.tags).toEqual([])
  })

  it('同实体但不同说法的记忆照常保存', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const deps = makeDeps(store)
    await executeSave({ ...base, name: '认证位置', content: '认证逻辑在 `src/auth.ts`', summary: 'auth 位置' }, fakeExec(), deps)
    const dup = await executeSave({ ...base, name: '认证位置改', content: '`src/auth.ts` 负责认证', summary: 'auth 位置改' }, fakeExec(), deps)
    expect(dup.kind).toBe('saved')
  })

  it('保存上下文无 workspacePath（无 cwd 会话）时 create 拒存', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const deps: SaveToolDeps = {
      ...makeDeps(store),
      host: { saveContextOf: async () => ({ workspacePath: undefined, session: { id: 's1', lastSeq: 3 } }), readSessionLog: userTurnLog },
    }
    const result = await executeSave(
      { ...base, scope: 'workspace', name: '项目规则', content: '本项目用 pnpm', summary: 'pnpm' },
      fakeExec(), deps,
    )
    if (result.kind !== 'rejected') throw new Error(result.kind)
    expect(result).toMatchObject({ kind: 'rejected', code: 'no-workspace' })
  })

  // 回归：executeSave 必须无条件把 workspacePath 传给管线，否则 scope=global 时管线看不到
  // workspace 上下文，降级永不触发（真机实测发现的 bug——单测直调 runSavePipeline 会漏掉这层）。
  it('scope=global 且有 workspace 上下文时，executeSave 降级 workspace + globalCandidate', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const deps: SaveToolDeps = {
      ...makeDeps(store),
      host: { saveContextOf: async () => ({ workspacePath: '/proj', session: { id: 's1', lastSeq: 3 } }), readSessionLog: userTurnLog },
    }
    const result = await executeSave(
      { ...base, scope: 'global', name: '全局偏好', content: '所有项目用 pnpm', summary: 'pnpm' },
      fakeExec(), deps,
    )
    if (result.kind !== 'saved') throw new Error(result.kind)
    expect(result.record.scope).toBe('workspace')
    expect(result.record.workspacePath).toBe('/proj')
    expect(result.record.globalCandidate).toBe(true)
  })

  // 接线：executeSave 把 snapshots dep 透传给管线，update global 目标时拍快照
  it('update global 目标时经 snapshots dep 拍 pre-update 快照', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
    const deps: SaveToolDeps = { ...makeDeps(store), snapshots }
    const created = await executeSave(
      { ...base, name: '全局偏好', content: '旧全局内容', summary: 'pref' }, fakeExec(), deps)
    if (created.kind !== 'saved') throw new Error(created.kind)
    // 降级成了 workspace 候选，手工提到 global 模拟 promote 后
    await store.put({ ...created.record, scope: 'global', workspacePath: undefined } as never)
    const update = { ...base, action: 'update' as const, change: 'correct' as const, id: created.record.id, name: '全局偏好', content: '新全局内容', summary: 'pref' }
    const guided = await executeSave(update, fakeExec(), deps) // 第一次回引导，带确认码
    const updated = await executeSave({ ...update, confirmGlobal: confirmCodeOf(guided) }, fakeExec(), deps)
    if (updated.kind !== 'updated') throw new Error(updated.kind)
    const list = await snapshots.list()
    expect(list).toHaveLength(1)
    expect(list[0].operation).toBe('pre-update')
    expect(list[0].data[0].content).toBe('旧全局内容')
  })

  // 项目会话里改全局记忆：引导要真的回到模型面前。确认码在引导里给出、按会话和这条记忆的当前内容现算，预先填的猜不中
  describe('改写全局记忆先回引导', () => {
    async function globalMemory(deps: SaveToolDeps, name = '提交规范') {
      const created = await executeSave({ ...base, name, content: `${name}：提交信息用英文`, summary: name }, fakeExec(), deps)
      if (created.kind !== 'saved') throw new Error(created.kind)
      await deps.store.put({ ...created.record, scope: 'global', workspacePath: undefined } as never)
      return { ...base, action: 'update' as const, change: 'correct' as const, id: created.record.id, name, content: `${name}：提交信息用英文，不加类型前缀`, summary: name }
    }
    const contentOf = async (deps: SaveToolDeps, id: string) => (await deps.store.get(id))?.content

    it('引导点名这条记忆、给出确认码；带码重发才写', async () => {
      const deps = makeDeps()
      const update = await globalMemory(deps)
      const first = await executeSave(update, fakeExec(), deps)
      expect(first).toMatchObject({ kind: 'rejected', code: 'global-update-unconfirmed' })
      const text = renderSaveResult(first)
      expect(text).toContain(`「提交规范」（${update.id}）是全局记忆`)
      expect(text).toMatch(/confirmGlobal: "\d{4}"/)
      expect(await contentOf(deps, update.id)).toBe('提交规范：提交信息用英文')
      expect(await executeSave({ ...update, confirmGlobal: confirmCodeOf(first) }, fakeExec(), deps)).toMatchObject({ kind: 'updated' })
      expect(await contentOf(deps, update.id)).toBe('提交规范：提交信息用英文，不加类型前缀')
    })

    it('第一次就预填确认：填 "true" 或猜错的码照样回引导，引导里说明码不对、给出现在的码', async () => {
      const deps = makeDeps()
      const update = await globalMemory(deps)
      const code = globalConfirmCode('s1', (await deps.store.get(update.id))!)
      const wrong = String((Number(code) + 1) % 10000).padStart(4, '0')
      for (const guess of ['true', 'yes', wrong, '', `${code}0`]) {
        const r = await executeSave({ ...update, confirmGlobal: guess }, fakeExec(), deps)
        expect(r).toMatchObject({ kind: 'rejected', code: 'global-update-unconfirmed' })
        expect(renderSaveResult(r)).toContain(`确认码 ${JSON.stringify(guess)} 不是这条记忆现在的码`)
        expect(confirmCodeOf(r)).toBe(code)
      }
      expect(await contentOf(deps, update.id)).toBe('提交规范：提交信息用英文')
    })

    it('不足四位的码按补零算："7" 等同 "0007"', async () => {
      const deps = makeDeps()
      const update = await globalMemory(deps)
      const code = globalConfirmCode('s1', (await deps.store.get(update.id))!)
      const given = code.replace(/^0+(?=\d)/, '')
      expect(await executeSave({ ...update, confirmGlobal: ` ${given} ` }, fakeExec(), deps)).toMatchObject({ kind: 'updated' })
    })

    it('补零只补到四位：五位数不认，哪怕去掉开头的 0 和码相同', async () => {
      const deps = makeDeps()
      const update = await globalMemory(deps)
      const code = globalConfirmCode('s1', (await deps.store.get(update.id))!)
      const r = await executeSave({ ...update, confirmGlobal: `0${code}` }, fakeExec(), deps)
      expect(r).toMatchObject({ kind: 'rejected', code: 'global-update-unconfirmed' })
    })

    it('同一轮改几条全局记忆：各回各的码，按各自的码重发全都写进去', async () => {
      const deps = makeDeps()
      const updates = [await globalMemory(deps, '提交规范'), await globalMemory(deps, '回复语言'), await globalMemory(deps, '代码风格')]
      const guided = []
      for (const u of updates) guided.push(await executeSave(u, fakeExec(), deps))
      for (const [i, u] of updates.entries()) {
        expect(renderSaveResult(guided[i]!)).toContain(`「${u.name}」（${u.id}）`)
        expect(await executeSave({ ...u, confirmGlobal: confirmCodeOf(guided[i]!) }, fakeExec(), deps)).toMatchObject({ kind: 'updated' })
      }
    })

    it('引导之后隔了别的保存、隔了用户的下一轮：码不变，带码重发照样写', async () => {
      const deps = makeDeps()
      const update = await globalMemory(deps)
      const guided = await executeSave(update, fakeExec(), deps)
      expect(await executeSave({ ...base, scope: 'workspace', name: '本仓库提交不加前缀', content: '这个仓库的提交不加类型前缀', summary: '本仓库提交规范' }, fakeExec(), deps)).toMatchObject({ kind: 'saved' })
      const nextTurn: SaveToolDeps = { ...deps, host: { saveContextOf: async () => ({ workspacePath: '/proj', session: { id: 's1', lastSeq: 9, turnStartSeq: 8 } }), readSessionLog: userTurnLog } }
      expect(await executeSave({ ...update, confirmGlobal: confirmCodeOf(guided) }, fakeExec(), nextTurn)).toMatchObject({ kind: 'updated' })
    })

    it('召回统计变了码不变；写成后同一条再改要新码，旧码不再管用', async () => {
      const deps = makeDeps()
      const update = await globalMemory(deps)
      const guided = await executeSave(update, fakeExec(), deps)
      const current = (await deps.store.get(update.id))!
      await deps.store.put({ ...current, recallCount: current.recallCount + 3, lastRecalledAt: current.updatedAt + 1 })
      const oldCode = confirmCodeOf(guided)
      expect(await executeSave({ ...update, confirmGlobal: oldCode }, fakeExec(), deps)).toMatchObject({ kind: 'updated' })
      const again = { ...update, content: '提交规范：提交信息用英文祈使句' }
      const newCode = globalConfirmCode('s1', (await deps.store.get(update.id))!)
      // 码会偶然撞：撞上时旧码恰好仍对，这个例子只在不撞时断言旧码失效
      if (newCode !== oldCode) {
        const stale = await executeSave({ ...again, confirmGlobal: oldCode }, fakeExec(), deps)
        expect(stale).toMatchObject({ kind: 'rejected', code: 'global-update-unconfirmed' })
        expect(confirmCodeOf(stale)).toBe(newCode)
      }
      expect(await executeSave({ ...again, confirmGlobal: newCode }, fakeExec(), deps)).toMatchObject({ kind: 'updated' })
    })

    it('码绑会话：同一条记忆在两个会话里的码按会话各算', async () => {
      const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
      const shared = makeDeps(store)
      const inSession = (id: string): SaveToolDeps => ({ ...shared, host: { saveContextOf: async () => ({ workspacePath: '/proj', session: { id, lastSeq: 3 } }), readSessionLog: userTurnLog } })
      const update = await globalMemory(inSession('a'))
      const target = (await store.get(update.id))!
      // 找一对码不同的会话 id（码会偶然撞，固定挑不撞的）
      const other = ['b', 'c', 'd', 'e', 'f'].find(id => globalConfirmCode(id, target) !== globalConfirmCode('a', target))!
      const guidedA = await executeSave(update, fakeExec(), inSession('a'))
      expect(await executeSave({ ...update, confirmGlobal: confirmCodeOf(guidedA) }, fakeExec(), inSession(other))).toMatchObject({ kind: 'rejected', code: 'global-update-unconfirmed' })
      expect(await contentOf(shared, update.id)).toBe('提交规范：提交信息用英文')
    })

    it('同一会话里只改全局记忆的正文，更新时间不变，确认码也会变', async () => {
      const deps = makeDeps()
      const target = record({ id: 'mem_commit', type: 'preference', name: '提交规范', content: '提交信息用英文' })
      const update = { ...base, action: 'update' as const, change: 'correct' as const, id: target.id, name: target.name, summary: target.summary, content: '提交信息用英文祈使句' }
      await deps.store.put(target)
      const before = confirmCodeOf(await executeSave(update, fakeExec(), deps))
      await deps.store.put({ ...target, content: '提交信息用中文' })
      expect(confirmCodeOf(await executeSave(update, fakeExec(), deps))).not.toBe(before)
    })

    it('引导和重发之间被手改过：多回一次引导，用新码重发就写', async () => {
      const deps = makeDeps()
      const update = await globalMemory(deps)
      const guided = await executeSave(update, fakeExec(), deps)
      const current = (await deps.store.get(update.id))!
      await deps.store.put({ ...current, content: '提交规范：提交信息用英文（手改）', updatedAt: current.updatedAt + 1000 })
      const newCode = globalConfirmCode('s1', (await deps.store.get(update.id))!)
      let result = await executeSave({ ...update, confirmGlobal: confirmCodeOf(guided) }, fakeExec(), deps)
      if (newCode !== confirmCodeOf(guided)) {
        expect(result).toMatchObject({ kind: 'rejected', code: 'global-update-unconfirmed' })
        expect(confirmCodeOf(result)).toBe(newCode)
        result = await executeSave({ ...update, confirmGlobal: newCode }, fakeExec(), deps)
      }
      expect(result).toMatchObject({ kind: 'updated' })
    })

    it('没有工作目录的会话改全局记忆不用确认', async () => {
      const deps = makeDeps()
      const update = await globalMemory(deps)
      const noWorkspace: SaveToolDeps = { ...deps, host: { saveContextOf: async () => ({ workspacePath: undefined, session: { id: 's1', lastSeq: 3 } }), readSessionLog: userTurnLog } }
      expect(await executeSave(update, fakeExec(), noWorkspace)).toMatchObject({ kind: 'updated' })
    })
  })

  it('改写记下撤销记录：会话取上下文、调用 id 取这次工具调用', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
    const decisions = new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())
    const deps: SaveToolDeps = { ...makeDeps(store), snapshots, decisions }
    const created = await executeSave({ ...base, scope: 'workspace', name: '偏好', content: '旧内容', summary: 'pref' }, fakeExec(), deps)
    if (created.kind !== 'saved') throw new Error(created.kind)
    expect(await decisions.listSettled()).toEqual([])
    await executeSave(
      { ...base, scope: 'workspace', action: 'update', change: 'correct', id: created.record.id, name: '偏好', content: '新内容', summary: 'pref' },
      fakeExec({ callId: 'call-9' } as never), deps)
    expect((await decisions.listSettled())[0]).toMatchObject({ kind: 'rewrite', origin: { sessionId: 's1', callId: 'call-9' } })
  })
})

describe('renderSaveResult', () => {
  it('saved 文案含 id、类型、scope', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const result = await executeSave(
      { ...base, name: 'commit 语言', content: 'commit 信息用英文', summary: 'commit 英文' },
      fakeExec(),
      makeDeps(store),
    )
    if (result.kind !== 'saved') throw new Error(result.kind)
    const text = renderSaveResult(result)
    expect(text).toContain(result.record.id)
    expect(text).toContain('preference')
    expect(text).toContain('workspace') // scope=global 在有 workspace 时降级为候选
  })

  it('子 agent 存下的待确认记录：文案写明待确认、不进主会话注入，含 id 与摘要，并叫它在回复里报给委派方', () => {
    const pending = record({ id: 'mem_sub', type: 'knowledge', scope: 'workspace', summary: 'main 上 pnpm test 会挂', delegation: { sessionId: 's-child', depth: 1, parentSessionId: 's-main' } })
    const text = renderSaveResult({ kind: 'saved', record: pending })
    expect(text).toContain('mem_sub')
    expect(text).toContain('main 上 pnpm test 会挂')
    expect(text).toContain('待确认')
    expect(text).toContain('不进主会话注入')
    expect(text).toContain('在回复里报给委派方')
    expect(text).toContain('接受、改写或丢弃')
    expect(text).not.toContain('界面已向用户展示这次保存')
    // 主会话的保存照旧：不提委派方
    expect(renderSaveResult({ kind: 'saved', record: record({ id: 'mem_main' }) })).not.toContain('委派方')
  })

  it('待确认文案把摘要嵌进句子：摘要自带句末句号时不拼出「。。」', () => {
    const pending = record({ id: 'mem_sub', type: 'knowledge', scope: 'workspace', summary: '端口 3000 被占用。', delegation: { sessionId: 's-child', depth: 1, parentSessionId: 's-main' } })
    const text = renderSaveResult({ kind: 'saved', record: pending })
    expect(text).toContain('已存为待确认：端口 3000 被占用。不进主会话注入')
    expect(text).not.toContain('。。')
  })

  it('子 agent 改写自己的待确认记录：文案写明仍待确认，含 id 与摘要，叫它报给委派方', () => {
    const pending = record({ id: 'mem_sub', type: 'knowledge', scope: 'workspace', summary: 'main 上 pnpm test 会挂', delegation: { sessionId: 's-child', depth: 1, parentSessionId: 's-main' } })
    const text = renderSaveResult({ kind: 'updated', record: pending })
    expect(text.startsWith('已更新记忆 mem_sub')).toBe(true)
    expect(text).toContain('main 上 pnpm test 会挂')
    expect(text).toContain('仍待确认')
    expect(text).toContain('在回复里报给委派方')
    expect(text).not.toContain('界面已向用户展示这次保存')
    // 主会话改写照旧
    expect(renderSaveResult({ kind: 'updated', record: record({ id: 'mem_main' }) })).not.toContain('委派方')
  })

  it('updated 文案含 id', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const deps = makeDeps(store)
    const created = await executeSave(
      { ...base, name: 'commit 语言', content: 'commit 信息用英文', summary: 'commit 英文' },
      fakeExec(),
      deps,
    )
    if (created.kind !== 'saved') throw new Error(created.kind)
    const updated = await executeSave(
      { ...base, action: 'update', change: 'correct', id: created.record.id, name: 'commit 语言', content: '改用中文', summary: 'commit 中文' },
      fakeExec(),
      deps,
    )
    if (updated.kind !== 'updated') throw new Error(updated.kind)
    expect(renderSaveResult(updated)).toContain(updated.record.id)
  })

  it('duplicate-suspected 提示改用 update 且含命中 id', () => {
    const text = renderSaveResult({ kind: 'duplicate-suspected', existing: { id: 'mem_1', name: '已有', summary: '已有', scope: 'workspace' } })
    expect(text).toContain('mem_1')
    expect(text).toContain('update')
  })

  it('rejected 文案含原因', () => {
    const text = renderSaveResult({ kind: 'rejected', code: 'unknown-type', reason: '未知类型 "ghost"' })
    expect(text).toContain('未保存')
    expect(text).toContain('ghost')
  })

  it('saved 含 warnings 时渲染显示警告行', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const result = await executeSave(
      { ...base, name: '密钥记录', content: '内部约定 api_key: 1234567890abcdefghij', summary: 'key', allowSecret: true },
      fakeExec(),
      makeDeps(store),
    )
    if (result.kind !== 'saved') throw new Error(result.kind)
    const text = renderSaveResult(result)
    expect(text).toContain('⚠️')
    const warning = result.warnings?.[0]
    expect(text).toContain(warning!.text)
  })

  it('updated 含 warnings 时渲染显示警告行', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const deps = makeDeps(store)
    const created = await executeSave(
      { ...base, name: 'title', content: '普通内容', summary: '摘要' },
      fakeExec(),
      deps,
    )
    if (created.kind !== 'saved') throw new Error(created.kind)
    const updated = await executeSave(
      { ...base, action: 'update', change: 'correct', id: created.record.id, name: 'title', content: '密码:TESTONLYpassw0rd', summary: 'summary', allowSecret: true },
      fakeExec(),
      deps,
    )
    if (updated.kind !== 'updated') throw new Error(updated.kind)
    const text = renderSaveResult(updated)
    expect(text).toContain('⚠️')
    const warning = updated.warnings?.[0]
    expect(text).toContain(warning!.text)
  })

  it('saved/updated 告诉模型界面已展示这次保存；拒存、疑似重复不带', () => {
    const saved = record({ id: 'mem_1' })
    const quiet = '界面已向用户展示这次保存。'
    expect(renderSaveResult({ kind: 'saved', record: saved })).toContain(quiet)
    expect(renderSaveResult({ kind: 'updated', record: saved })).toContain(quiet)
    expect(renderSaveResult({ kind: 'rejected', code: 'unknown-type', reason: '未知类型' })).not.toContain(quiet)
    expect(renderSaveResult({ kind: 'duplicate-suspected', existing: { id: 'mem_1', name: '已有', summary: '已有', scope: 'workspace' } })).not.toContain(quiet)
  })

  it('saved/updated 无 warnings 时渲染文案不改变', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const result = await executeSave(
      { ...base, scope: 'workspace', name: 'clean content', content: 'just regular text', summary: 'summary' },
      fakeExec(),
      makeDeps(store),
    )
    if (result.kind !== 'saved') throw new Error(result.kind)
    const text = renderSaveResult(result)
    expect(text).not.toContain('⚠️')
  })
})

describe('renderSaveDescription（memory_save 工具描述来源）', () => {
  it('含通用引导层与各类型记什么、什么时候记', () => {
    const description = registry.renderSaveDescription()
    expect(description).toContain('各类型记什么、什么时候记')
    expect(description).toContain('preference')
  })

  it('不再交代手改保护：改写用户改过的记忆不用先问', () => {
    expect(registry.renderSaveDescription()).not.toContain('手改')
  })

  it('更新全局记忆的边界由未确认时的引导讲：只对本项目成立的另存项目记忆，全局那条保持原样', () => {
    const guide = globalUpdateGuide(record({ id: 'mem_g', scope: 'global', name: '提交规范' }), 'abc', undefined)
    expect(guide).toMatch(/只适用于本项目的内容[^；]*action=create、scope=workspace[^；]*全局这条保持原样/)
    expect(guide).toMatch(/确认仍适用于所有项目[^。]*confirmGlobal/)
  })

  it('存下的记忆交给界面展示，回复里不用再提，也不用说 id 和类型', () => {
    const description = registry.renderSaveDescription()
    expect(description).toMatch(/界面会把存下的记忆展示给用户[^。]*回复里不用再提[^。]*不用说 id 和类型/)
  })

  it('update 与 supersedes 分工：更新带 id、除只添加关联或换主题外都带改动性质、状态变化时旧正文存成历史版本；supersedes 接替的旧记忆搜不到', () => {
    const description = registry.renderSaveDescription()
    expect(description).toMatch(/更新：action=update，带 id/)
    expect(description).toMatch(/只添加 related、premises 或只换 topic 时，不带 change；其他更新都要带/)
    expect(description).toMatch(/用 state-change，正文写成现在的样子，旧正文存成历史版本/)
    const tool = createSaveTool({ registry } as unknown as SaveToolDeps)
    const { supersedes } = (tool.parameters as { properties: Record<string, { description: string }> }).properties
    expect(supersedes!.description).toMatch(/整个接替的旧记忆[^]*失效，搜不到/)
  })

  it('用户要求记住时按最贴合的类型记下内容，写入经过不进正文', () => {
    const description = registry.renderSaveDescription()
    expect(description).toContain('都按最贴合的类型记')
    expect(description).toMatch(/记下的时间和经过由插件记录，也不写/)
  })

  it('相对时间换成具体日期；确定不了的保留原来的精度，不编日期', () => {
    const description = registry.renderSaveDescription()
    expect(description).toContain('相对时间换成具体日期')
    expect(description).toContain('确定不了的保留原精度')
    expect(description).toContain('不编日期')
  })
})
