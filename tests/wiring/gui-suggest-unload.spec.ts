import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { apply, Config } from '../../src/index.ts'
import { conflictFingerprint, PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { createInstructionReader } from '../../src/governance/instructions.ts'
import { GUI_VIEW_DIR, GUI_VIEW_FILES, memoryCommandResultSchema, pendingViewSchema } from '../../src/gui/contract.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import type { ReadEventFn } from '../../src/tools/source.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { removeTree } from '../helpers/remove-tree.ts'

const tmpDirs: string[] = []
const liveDisposers: Array<() => Promise<void>> = []
beforeEach(async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-suggest-home-'))
  tmpDirs.push(home)
  vi.stubEnv('DSH_HOME', join(home, 'dsh'))
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  await mkdir(join(home, 'dsh'), { recursive: true })
  await writeFile(join(home, 'dsh', 'AGENTS.md'), '所有项目使用 pnpm。', 'utf8')
})
afterEach(async () => {
  await Promise.all(liveDisposers.splice(0).map(dispose => dispose()))
  vi.unstubAllEnvs()
  for (const dir of tmpDirs.splice(0)) removeTree(dir)
})

/** 在宿主服务边界挂起，收到到达通知后再卸载，不依赖计时等待。 */
function gate() {
  let release!: () => void
  const opened = new Promise<void>(resolve => { release = resolve })
  let markHeld!: () => void
  const held = new Promise<void>(resolve => { markHeld = resolve })
  return { opened, release, held, markHeld }
}

type CommandDef = { handler(inv: { rawInput: string; agent: unknown }): Promise<{ kind: string; text?: string }> }
const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'session-model' } }

/** 保留真实插件装配和卸载回调，只替换宿主服务；卸载回调按宿主语义并发执行。 */
async function boot(memoryRoot: string, stream: () => AsyncIterable<StreamChunk>, readEvent: ReadEventFn) {
  const defs: CommandDef[] = []
  const disposers: Array<() => unknown> = []
  const collect = (value: unknown) => { if (typeof value === 'function') disposers.push(value as () => unknown) }
  const ctx = {
    on: () => () => {},
    effect: (fn: () => unknown) => { collect(fn()) },
    get: (name: string) => name === 'llm' ? { stream }
      : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'deepseek', model: 'session-model' }) }
        : name === 'sessionQuery' ? { readEvent } : undefined,
    inject: (deps: string[], callback: (child: Record<string, unknown>) => unknown) => {
      if (deps.includes('commands')) collect(callback({ commands: { register: (def: CommandDef) => { defs.push(def); return () => {} } } }))
      return () => {}
    },
    tools: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  await apply(ctx as never, new Config({ memoryRoot } as never))
  let isDisposed = false
  const dispose = async () => {
    if (isDisposed) return
    isDisposed = true
    await Promise.all(disposers.splice(0).reverse().map(async fn => { await Promise.resolve(); await fn() }))
  }
  liveDisposers.push(dispose)
  const command = async (line: string) => {
    const result = await defs[0]!.handler({ rawInput: ` ${line}`, agent: routed })
    const body = memoryCommandResultSchema.parse(JSON.parse(result.text!))
    expect(result.kind).toBe(body.ok ? 'success' : 'error')
    return body
  }
  return { dispose, command }
}

async function seed(shape: 'horizontal' | 'vertical') {
  const memoryRoot = await mkdtemp(join(tmpdir(), 'pm-suggest-root-'))
  tmpDirs.push(memoryRoot)
  await mkdir(join(memoryRoot, 'global'), { recursive: true })
  const records = (shape === 'horizontal' ? ['mem_a', 'mem_b'] : ['mem_a']).map(id => record({
    id, name: id, content: id === 'mem_a' ? '用 npm' : '用 pnpm',
    source: { sessionId: `sess-${id}`, eventRange: [0, 2], sourceMode: 'user-explicit' },
  }))
  for (const r of records) await writeFile(join(memoryRoot, 'global', `${r.id}.md`), encodeRecord(r, {}), 'utf8')
  const instructions = createInstructionReader(() => import('@deepseek-ai/dsh-agent-instructions'))
  const baseline = await instructions({ kind: 'global' })
  if (baseline.kind !== 'found') throw new Error('测试指令文件没有读到')
  const sidecar = new SidecarStore({ root: memoryRoot, schemas: sidecarSchemas })
  const decisions = new PendingDecisionsStore(sidecar.pending)
  const { entry } = await decisions.upsert({
    memoryIds: records.map(r => r.id), workspaces: records.map(() => 'global'), summary: '包管理器矛盾',
    fingerprint: conflictFingerprint(records, shape === 'vertical' ? baseline.texts : undefined),
    ...(shape === 'vertical' ? { baselineRef: 'AGENTS.md：包管理器' } : {}),
  }, 1)
  // 保留非零的既有次数，取消后须逐字不变，不能只断言没有新增建议。
  await sidecar.pending.put(entry.id, { ...entry, suggestionAttempts: { fingerprint: entry.fingerprint, count: 2 } })
  const ledgerFile = join(memoryRoot, STATE_DIR, 'pending', `${entry.id}.json`)
  const before = await readFile(ledgerFile, 'utf8')
  const view = async () => pendingViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES.pending), 'utf8')))
    .items.find(item => 'decisionId' in item && item.decisionId === entry.id)
  return { memoryRoot, decisions, entry, ledgerFile, before, view }
}

const readEvent: ReadEventFn = async ({ sessionId }) => ({ events: [
  { type: 'user/message', seq: 1, data: { id: `u-${sessionId}`, role: 'user', content: [{ type: 'text', text: '包管理器按项目约定选择。' }], source: { kind: 'user' } } },
] })

function* answer(shape: 'horizontal' | 'vertical'): Generator<StreamChunk> {
  yield { type: 'text-delta', index: 0, text: JSON.stringify({ action: shape === 'horizontal' ? 'keep-a' : 'delete', reason: '按明确约定处理' }) }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

describe.each([
  { shape: 'horizontal' as const, label: '水平冲突' },
  { shape: 'vertical' as const, label: '垂直冲突' },
])('$label补上建议', ({ shape }) => {
  it('出处读取挂起时卸载，放行后不调模型且账本不变；未卸载时照常生成并更新视图', async () => {
    // 先用相同数据验证正常路径，再验证卸载；回归失败不能由无效基线或宿主替身造成。
    for (const isUnloaded of [false, true]) {
      const e = await seed(shape)
      const g = gate()
      let calls = 0
      const plugin = await boot(e.memoryRoot, async function* () { calls++; yield* answer(shape) }, async input => {
        g.markHeld()
        await g.opened
        return readEvent(input)
      })
      await plugin.command('refresh-views')
      const pending = plugin.command(`suggest ${JSON.stringify({ decisionId: e.entry.id })}`)
      try {
        await g.held
        if (isUnloaded) await plugin.dispose()
      } finally {
        g.release()
      }
      const result = await pending
      if (isUnloaded) {
        expect.soft(calls).toBe(0)
        expect.soft(await readFile(e.ledgerFile, 'utf8')).toBe(e.before)
        expect.soft(result).toEqual({ ok: false, code: 'failed', detail: 'plugin unloaded' })
        expect.soft(await e.view()).not.toHaveProperty('suggestion')
      } else {
        expect(result).toMatchObject({ ok: true, cmd: 'suggest', decisionId: e.entry.id, model: 'session-model' })
        expect(calls).toBe(1)
        const saved = await e.decisions.get(e.entry.id)
        expect(saved?.suggestion).toMatchObject({ action: shape === 'horizontal' ? 'keep-a' : 'delete', isSourced: true })
        expect(saved).not.toHaveProperty('suggestionFailure')
        expect(saved?.suggestionAttempts?.count).toBe(2)
        expect(await e.view()).toMatchObject({ suggestion: { id: saved!.suggestion!.id } })
      }
      await plugin.dispose()
    }
  })

  it.each(['有效建议', '格式错误', '调用失败', '无法判断'] as const)('模型调用中卸载，返回%s后账本不变且命令回已取消', async resultKind => {
    const e = await seed(shape)
    const g = gate()
    let calls = 0
    const plugin = await boot(e.memoryRoot, async function* () {
      calls++
      g.markHeld()
      await g.opened
      if (resultKind === '调用失败') throw new Error('宿主模型调用失败')
      if (resultKind === '有效建议') yield* answer(shape)
      else {
        yield { type: 'text-delta', index: 0, text: resultKind === '格式错误' ? '无法解析的回复' : JSON.stringify({ action: 'unsure', reason: '需要用户确认适用范围' }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }, readEvent)
    await plugin.command('refresh-views')
    const pending = plugin.command(`suggest ${JSON.stringify({ decisionId: e.entry.id })}`)
    try {
      await g.held
      await plugin.dispose()
    } finally {
      g.release()
    }
    const result = await pending
    expect.soft(calls).toBe(1)
    expect.soft(await readFile(e.ledgerFile, 'utf8')).toBe(e.before)
    expect.soft(result).toEqual({ ok: false, code: 'failed', detail: 'plugin unloaded' })
    expect.soft(await e.view()).not.toHaveProperty('suggestion')
  })
})
