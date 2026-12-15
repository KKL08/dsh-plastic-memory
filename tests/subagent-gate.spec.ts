import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Session, SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import { createSystemMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { apply, Config } from '../src/index.ts'
import type { ToolGateCode } from '../src/contract-codes.ts'
import { delegationDepthOf, subagentModeOf } from '../src/tools/subagent-gate.ts'
import { lastVisibleSnapshot } from '../src/snapshot-message.ts'
import { decodeFile } from '../src/storage/frontmatter.ts'
import { isPendingDelegated, type MemoryRecord } from '../src/record-schema.ts'
import { fakeExec } from './helpers/exec.ts'
import { writesDuring } from './helpers/fs-writes.ts'
import { readUserTurn, USER_TURN_BOUNDARY } from './helpers/session-log.ts'

// 子 agent 只读门：宿主子 agent 会话的 header 带 delegationDepth（父深度 + 1），主会话缺省。
// 经 apply() 注册后的真实工具定义走一遍，宿主对象只按最小结构伪造（进程边界）。
// 「磁盘零变化」看 node:fs/promises 的写调用记录（透传，见 helpers/fs-writes.ts），不比 mtime。
vi.mock('node:fs/promises', async importOriginal => (await import('./helpers/fs-writes.ts')).recordWrites(await importOriginal()))

const SUBAGENT_READONLY: ToolGateCode = 'subagent-readonly'
const WRITE_TOOLS = ['memory_save', 'memory_forget', 'memory_confirm', 'memory_promote', 'memory_snapshot', 'memory_scan'] as const

type ToolDef = {
  name: string
  description: string
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  output: { render(args: unknown, value: unknown): Array<{ type: string; text?: string }> }
}

const tmpDirs: string[] = []
async function makeTmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'plastic-memory-gate-'))
  tmpDirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

/** 递归列出目录项（相对路径，目录与文件都计，含 .state/）。 */
async function treeEntries(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name
    out.push(rel)
    if (entry.isDirectory()) out.push(...await treeEntries(join(dir, entry.name), `${rel}/`))
  }
  return out.sort()
}

/** 起插件：最小宿主 ctx（工具注册、事件、llm 与 sessionQuery 服务），留住注册后的工具定义。governance 缺省开启。 */
async function boot(opts: { governance?: boolean } = {}) {
  const defs = new Map<string, ToolDef>()
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const llm = {
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: '{"findings":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const sessionQuery = { readEvent: async () => ({ events: [], startSeq: 0, endSeq: 0 }), readSession: readUserTurn }
  // 当轮起点读宿主 turnBoundary 投影：指到 readSession 读回的那个 turn/start
  const turnProjection = { stateOf: (_s: object, key: string) => (key === 'turnBoundary' ? USER_TURN_BOUNDARY : undefined) }
  const ctx = {
    // 同名重复注册在宿主里直接抛错：重注册必须先注销
    tools: {
      register: (def: ToolDef) => {
        if (defs.has(def.name)) throw new Error(`tool "${def.name}" already registered`)
        defs.set(def.name, def)
        return () => { defs.delete(def.name) }
      },
    },
    on: (event: string, fn: (...args: unknown[]) => unknown) => { listeners.set(event, fn); return () => {} },
    get: (name: string) => (name === 'llm' ? llm : name === 'sessionQuery' ? sessionQuery : name === 'sessionProjections' ? turnProjection : undefined),
    inject: () => () => {},
    effect: () => () => {},
    logger: { info() {}, warn() {}, error() {} },
  }
  const memoryRoot = await makeTmp()
  const cwd = await makeTmp() // resolveWorkspacePath 走 realpath，cwd 必须真实存在
  const config = new Config({ memoryRoot, governance: { enabled: opts.governance ?? true, toolLoading: 'eager' } } as never)
  await apply(ctx as never, config)

  // 子会话的 parentSession 指向上一层（深度 1 的父会话是 sess-main）
  const parentOf = (depth: number) => (depth <= 1 ? 'sess-main' : `sess-d${depth - 1}`)
  const session = (delegationDepth?: number) => ({
    header: {
      id: delegationDepth === undefined ? 'sess-main' : `sess-d${delegationDepth}`, cwd,
      ...(delegationDepth === undefined ? {} : { delegationDepth, ...(delegationDepth >= 1 ? { parentSession: parentOf(delegationDepth) } : {}) }),
    },
    seq: 3,
    requestHeader: () => undefined,
  })
  const execAt = (delegationDepth?: number) =>
    fakeExec({ agent: { session: session(delegationDepth), options: { provider: 'p', model: 'm' } } as unknown as ToolRunContext['agent'] })
  const call = (tool: string, args: unknown, delegationDepth?: number) => defs.get(tool)!.execute(args, execAt(delegationDepth))
  /** 宿主真会话走一次第 2 步的 pre-step（空决定），取会话里最后一份可见快照。 */
  const assemble = async (delegationDepth?: number) => {
    const id = (delegationDepth === undefined ? 'sess-main' : `sess-d${delegationDepth}`) as SessionId
    const hostSession = Session.create(id, [], {
      version: SESSION_FORMAT_VERSION, id, createdAt: 0, isSeeded: false, cwd, ...(delegationDepth === undefined ? {} : { delegationDepth }),
    })
    hostSession.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    const payload = { agent: { session: hostSession }, messages: [], turn: 1, step: 2, signal: new AbortController().signal }
    await listeners.get('agent/pre-step')!(payload, async () => ({ kind: 'enter', messages: [] }))
    return lastVisibleSnapshot(hostSession.deriveMessages()) ?? ''
  }
  /** 治理开关热切换：Loader 写入新值后发 loader/volatile-update（同宿主），等监听器跑完。 */
  const setGovernance = async (enabled: boolean) => {
    const ref = config.governance.enabled as unknown as Record<symbol, (v: unknown) => void>
    ref[Symbol.for('cosmokit.volatile.write')]!(enabled)
    await listeners.get('loader/volatile-update')!([['governance', 'enabled']])
  }
  /** 子会话新建配额热更新：同上，写入新值后发 loader/volatile-update。 */
  const setMaxSaves = async (n: number) => {
    const ref = config.subagent.maxSavesPerSession as unknown as Record<symbol, (v: unknown) => void>
    ref[Symbol.for('cosmokit.volatile.write')]!(n)
    await listeners.get('loader/volatile-update')!([['subagent', 'maxSavesPerSession']])
  }
  return { defs, memoryRoot, call, assemble, setGovernance, setMaxSaves }
}

/** 从磁盘读回一条记录（不经插件内存）：在 memoryRoot 下按 id 找文件并解码，返回记录与所在目录。 */
async function readBack(memoryRoot: string, id: string): Promise<{ record: MemoryRecord; dir: string }> {
  for (const dir of await readdir(memoryRoot)) {
    if (dir.startsWith('.')) continue
    for (const file of await readdir(join(memoryRoot, dir))) {
      if (!file.endsWith('.md') || file === 'MEMORY.md') continue
      const path = join(memoryRoot, dir, file)
      const decoded = decodeFile(await readFile(path, 'utf8'), { path, loc: dir === 'global' ? { scope: 'global' } : { scope: 'workspace', workspacePath: '/ws' } })
      if (decoded.ok && decoded.record.id === id) return { record: decoded.record, dir }
    }
  }
  throw new Error(`记录 ${id} 不在磁盘上`)
}

const saveArgs = (name: string, content: string) => ({
  action: 'create', name, summary: name, content, type: 'knowledge', scope: 'workspace', sourceMode: 'user-explicit', tags: [], force: true,
})
/** 子 agent 能存的形状：依据是观察所得、不带 force（写入约束见 tests/pipeline.spec.ts）。 */
const childSaveArgs = (name: string, content: string) => ({ ...saveArgs(name, content), sourceMode: 'environment-observed', force: false })
type Saved = { kind: string; record: { id: string } }
type Gated = { kind: string; code: string; message: string }

/** 主会话先存一条记忆、拍一张快照——给子 agent 的每个写工具一个真实目标。 */
async function seed(h: Awaited<ReturnType<typeof boot>>) {
  const saved = await h.call('memory_save', saveArgs('子代理门探针', '只读门探针正文 zebra')) as Saved
  expect(saved.kind).toBe('saved')
  const snap = await h.call('memory_snapshot', { action: 'create', description: 'seed' }) as { kind: string; snapshotId: string }
  expect(snap.kind).toBe('created')
  return { id: saved.record.id, snapshotId: snap.snapshotId }
}

describe('子 agent 只读门', () => {
  it('执行上下文随 workspace 一起解析 delegationDepth（主会话 0 或缺省）', () => {
    expect(delegationDepthOf(undefined)).toBe(0)
    expect(delegationDepthOf({ header: {} })).toBe(0)
    expect(delegationDepthOf({ header: { delegationDepth: 0 } })).toBe(0)
    expect(delegationDepthOf({ header: { delegationDepth: 1 } })).toBe(1)
    expect(delegationDepthOf({ header: { delegationDepth: 2 } })).toBe(2)
  })

  it('一次性 / 持久型现读宿主 subagent 投影的 identity.mode；读不到按一次性并说明原因', () => {
    const session = Session.create('sess-d1' as SessionId, [], { version: SESSION_FORMAT_VERSION, id: 'sess-d1' as SessionId, createdAt: 0, isSeeded: false, delegationDepth: 1 })
    const registry = (state: unknown) => ({ stateOf: (_s: unknown, key: string) => (key === 'subagent' ? state : undefined) }) as never
    expect(subagentModeOf(registry({ identity: { mode: 'continuable', label: 'reviewer', seq: 0 } }), session)).toEqual({ mode: 'continuable' })
    expect(subagentModeOf(registry({ identity: { mode: 'one-shot', seq: 0 } }), session)).toEqual({ mode: 'one-shot' })
    // 没有有效描述符：宿主给 {}，是正常状态，不算退化
    expect(subagentModeOf(registry({}), session)).toEqual({ mode: 'one-shot' })
    expect(subagentModeOf(registry(undefined), session)).toEqual({ mode: 'one-shot', fallback: 'subagent projection is not registered' })
    expect(subagentModeOf(undefined, session)).toEqual({ mode: 'one-shot', fallback: 'sessionProjections service is absent' })
    const throwing = { stateOf: () => { throw new Error('projection exploded') } } as never
    expect(subagentModeOf(throwing, session).fallback).toContain('projection exploded')
  })

  it('depth 为 1 时 memory_save 以外的写工具返回 subagent-readonly，磁盘零变化；search、source、快照组装不经这道门', async () => {
    const h = await boot()
    const { id, snapshotId } = await seed(h)
    const before = await treeEntries(h.memoryRoot)

    const attempts: Array<[string, unknown]> = [
      ['memory_forget', { ids: [id], reason: '子代理想删' }],
      ['memory_confirm', { action: 'refresh', memoryId: id }],
      ['memory_promote', { ids: [id] }],
      ['memory_snapshot', { action: 'restore', snapshotId }],
      ['memory_snapshot', { action: 'create', description: '子代理快照' }],
      ['memory_scan', {}],
    ]
    const writes = await writesDuring(async () => {
      for (const [tool, args] of attempts) {
        const out = await h.call(tool, args, 1) as Gated
        expect(out, tool).toMatchObject({ kind: 'rejected', code: SUBAGENT_READONLY })
      }
      // 更深的子 agent 同样拒
      expect(await h.call('memory_forget', { ids: [id], reason: '孙代理想删' }, 2)).toMatchObject({ code: SUBAGENT_READONLY })
    })
    expect(writes).toEqual([])
    expect(await treeEntries(h.memoryRoot)).toEqual(before)

    const search = await h.call('memory_search', { query: 'zebra' }, 1) as { hits: Array<{ id: string }> }
    expect(search.hits.map(x => x.id)).toEqual([id])
    // source 不经只读门；出处在主会话的记录由溯源自己的会话限制拒绝（委派信息经宿主会话适配器带到）
    expect(await h.call('memory_source', { memoryId: id }, 1)).toMatchObject({ kind: 'rejected', code: 'subagent-restricted', memoryId: id })
    expect(await h.call('memory_source', { memoryId: id })).toMatchObject({ kind: 'ok', memoryId: id })
    expect(await h.call('memory_health', {}, 1)).not.toMatchObject({ code: SUBAGENT_READONLY })
    expect(await h.assemble(1)).toContain(`[${id}] 子代理门探针`)
  })

  it('主会话不受影响；稳定码进 contract-codes', async () => {
    for (const depth of [undefined, 0]) {
      const h = await boot()
      const saved = await h.call('memory_save', saveArgs('主会话', '主会话的事实'), depth) as Saved
      expect(saved.kind).toBe('saved')
      expect(await h.call('memory_confirm', { action: 'refresh', memoryId: saved.record.id }, depth)).not.toMatchObject({ code: SUBAGENT_READONLY })
      expect(await h.call('memory_forget', { ids: [saved.record.id], reason: '不要了' }, depth)).not.toMatchObject({ code: SUBAGENT_READONLY })
      expect(await h.call('memory_snapshot', { action: 'list' }, depth)).not.toMatchObject({ code: SUBAGENT_READONLY })
      expect(await h.call('memory_scan', { layers: 'rule' }, depth)).not.toMatchObject({ code: SUBAGENT_READONLY })
    }
  })

  it('工具说明或拒绝消息提示「把要记的事实或治理动作带回主会话」', async () => {
    // memory_save 只在治理关闭时封住，单独在关闭的实例上查
    const cases: Array<[Awaited<ReturnType<typeof boot>>, readonly string[]]> = [
      [await boot(), WRITE_TOOLS.filter(t => t !== 'memory_save')],
      [await boot({ governance: false }), ['memory_save', 'memory_forget', 'memory_snapshot']],
    ]
    for (const [h, tools] of cases) {
      for (const tool of tools) {
        const def = h.defs.get(tool)!
        expect(def.description, tool).toContain('带回主会话')
        const out = await h.call(tool, {}, 1) as Gated
        expect(out.message, tool).toContain('把要记的事实或治理动作带回主会话')
        expect(def.output.render({}, out)[0]!.text, tool).toBe(out.message)
      }
      for (const tool of ['memory_search', 'memory_source', 'memory_health'].filter(t => h.defs.has(t))) {
        expect(h.defs.get(tool)!.description, tool).not.toContain('带回主会话')
      }
    }
  })
})

/** memory_save 说明里的子 agent 规则段：能写哪两类、project 只记观察到的状态、有配额（实际上限由超额时的拒绝原因给）、存入即待确认、回复里报出来。 */
function expectSubagentRules(description: string) {
  expect(description).toContain('子 agent 会话里')
  expect(description).toMatch(/knowledge.*project/)
  expect(description).toContain('不记决定和目标')
  expect(description).toContain('新建条数有上限')
  expect(description).toContain('待确认')
  expect(description).toContain('在回复里报')
}

describe('memory_save 的子 agent 规则段', () => {
  it('治理开启：说明带规则段，不再写「不可用」；治理关闭：写「不可用」、不带规则段；热切换后说明跟着换', async () => {
    const h = await boot()
    const on = h.defs.get('memory_save')!.description
    expectSubagentRules(on)
    expect(on).not.toContain(SUBAGENT_READONLY)

    await h.setGovernance(false)
    const off = h.defs.get('memory_save')!.description
    expect(off).toContain(`子 agent 会话里不可用（返回 ${SUBAGENT_READONLY}）`)
    expect(off).not.toContain('不记决定和目标')

    await h.setGovernance(true)
    expect(h.defs.get('memory_save')!.description).toBe(on)
  })
})

describe('子 agent 写入随治理开关', () => {
  it('治理开启：子会话新建一条，落当前项目目录，文件带 delegation，读回仍是待确认', async () => {
    const h = await boot()
    const out = await h.call('memory_save', childSaveArgs('子代理观察', '子代理看到 main 上 pnpm test 会挂'), 1) as Saved
    expect(out.kind).toBe('saved')
    const { record, dir } = await readBack(h.memoryRoot, out.record.id)
    expect(dir).not.toBe('global')
    expect(record.scope).toBe('workspace')
    expect(record.delegation).toEqual({ sessionId: 'sess-d1', depth: 1, parentSessionId: 'sess-main' })
    expect(isPendingDelegated(record)).toBe(true)
    // 模型看到的结果：id、摘要、待确认、报给委派方
    const text = h.defs.get('memory_save')!.output.render({}, out)[0]!.text!
    for (const part of [out.record.id, '子代理观察', '待确认', '在回复里报给委派方']) expect(text).toContain(part)
  })

  it('主会话（深度 0 或缺省）保存不带 delegation', async () => {
    for (const depth of [undefined, 0]) {
      const h = await boot()
      const out = await h.call('memory_save', saveArgs('主会话', '主会话的事实'), depth) as Saved
      expect((await readBack(h.memoryRoot, out.record.id)).record.delegation).toBeUndefined()
    }
  })

  it('治理关闭：子会话 memory_save 回 subagent-readonly、磁盘不动；开启后下一次调用放行，再关闭又封住', async () => {
    const h = await boot({ governance: false })
    await h.call('memory_save', saveArgs('主会话垫底', '先让目录存在')) // 主会话照常
    const before = await treeEntries(h.memoryRoot)
    const writes = await writesDuring(async () => {
      expect(await h.call('memory_save', childSaveArgs('子代理想存的', '子代理的新事实'), 1)).toMatchObject({ kind: 'rejected', code: SUBAGENT_READONLY })
    })
    expect(writes).toEqual([])
    expect(await treeEntries(h.memoryRoot)).toEqual(before)

    await h.setGovernance(true)
    const out = await h.call('memory_save', childSaveArgs('子代理想存的', '子代理的新事实'), 1) as Saved
    expect(out.kind).toBe('saved')
    expect(isPendingDelegated((await readBack(h.memoryRoot, out.record.id)).record)).toBe(true)

    await h.setGovernance(false)
    expect(await h.call('memory_save', childSaveArgs('又想存的', '子代理的另一条事实'), 1)).toMatchObject({ code: SUBAGENT_READONLY })
  })

  it('新建配额按配置现读：改成 1 后下一次调用即生效，工具说明不变', async () => {
    const h = await boot()
    const description = h.defs.get('memory_save')!.description
    await h.setMaxSaves(1)
    expect((await h.call('memory_save', childSaveArgs('第一条', '子代理看到「第一条」'), 1) as Saved).kind).toBe('saved')
    const over = await h.call('memory_save', childSaveArgs('第二条', '子代理看到「第二条」'), 1) as Gated & { reason: string }
    expect(over).toMatchObject({ kind: 'rejected', code: 'subagent-restricted' })
    expect(over.reason).toContain('本会话已存 1 条')
    expect(h.defs.get('memory_save')!.description).toBe(description)
    await h.setMaxSaves(2)
    expect((await h.call('memory_save', childSaveArgs('第二条', '子代理看到「第二条」'), 1) as Saved).kind).toBe('saved')
  })

  it('治理开启时其余写工具在子会话里仍 subagent-readonly（深度 1、2）', async () => {
    const h = await boot()
    const { id, snapshotId } = await seed(h)
    const attempts: Array<[string, unknown]> = [
      ['memory_forget', { ids: [id], reason: '子代理想删' }],
      ['memory_snapshot', { action: 'restore', snapshotId }],
      ['memory_confirm', { action: 'refresh', memoryId: id }],
      ['memory_scan', {}],
      ['memory_promote', { ids: [id] }],
    ]
    for (const [tool, args] of attempts) {
      for (const depth of [1, 2]) expect(await h.call(tool, args, depth), `${tool}@${depth}`).toMatchObject({ code: SUBAGENT_READONLY })
    }
  })
})

describe('memory_confirm accept-subagent 经注册处', () => {
  /** 子会话存一条待确认记录，返回它的 id。 */
  async function childSaved(h: Awaited<ReturnType<typeof boot>>) {
    const out = await h.call('memory_save', childSaveArgs('子代理观察', '子代理看到 `vitest` 跑得动'), 1) as Saved
    expect(out.kind).toBe('saved')
    return out.record.id
  }

  it('子会话（深度 1、2）调 accept-subagent 回 subagent-readonly，磁盘不动', async () => {
    const h = await boot()
    const id = await childSaved(h)
    const before = await treeEntries(h.memoryRoot)
    const writes = await writesDuring(async () => {
      for (const depth of [1, 2]) {
        expect(await h.call('memory_confirm', { action: 'accept-subagent', memoryId: id }, depth), `depth ${depth}`).toMatchObject({ kind: 'rejected', code: SUBAGENT_READONLY })
      }
    })
    expect(writes).toEqual([])
    expect(await treeEntries(h.memoryRoot)).toEqual(before)
    expect(isPendingDelegated((await readBack(h.memoryRoot, id)).record)).toBe(true)
  })

  it('主会话接受后文件里 reviewed 记 main、创建者不变；再 update scope global 照旧进提升候选', async () => {
    const h = await boot()
    const id = await childSaved(h)
    const accepted = await h.call('memory_confirm', { action: 'accept-subagent', memoryId: id }) as { kind: string; message: string }
    expect(accepted.kind).toBe('accepted')
    expect(h.defs.get('memory_confirm')!.output.render({}, accepted)[0]!.text).toBe(accepted.message)
    const { record } = await readBack(h.memoryRoot, id)
    expect(record.delegation).toMatchObject({ sessionId: 'sess-d1', depth: 1, parentSessionId: 'sess-main', reviewed: { by: 'main' } })
    expect(isPendingDelegated(record)).toBe(false)

    const updated = await h.call('memory_save', { ...saveArgs('子代理观察', '子代理看到 `vitest` 跑得动'), action: 'update', change: 'correct', id, scope: 'global', force: false }) as Saved & { warnings?: Array<{ code: string }> }
    expect(updated.kind).toBe('updated')
    expect(updated.warnings?.map(w => w.code)).toEqual(['update-global-candidate'])
    const after = (await readBack(h.memoryRoot, id)).record
    expect(after).toMatchObject({ scope: 'workspace', globalCandidate: true })
    expect(after.delegation).toEqual(record.delegation)
  })

  it('工具说明三个动作各一句，action 枚举含 accept-subagent', async () => {
    const h = await boot()
    const def = h.defs.get('memory_confirm')! as ToolDef & { parameters: { properties: { action: { enum: string[] }; decisionId: { description: string } } } }
    expect(def.parameters.properties.action.enum).toEqual(['refresh', 'resolve', 'accept-subagent'])
    expect(def.description).toContain('action=refresh：确认某条记忆仍然准确')
    expect(def.description).toContain('action=resolve：裁决待处理发现')
    expect(def.parameters.properties.decisionId.description).toContain('pd_ 开头')
    expect(def.description).toContain('action=accept-subagent：接受子 agent 存的待确认记忆，接受后和其他记忆一样带入、检索')
  })
})
