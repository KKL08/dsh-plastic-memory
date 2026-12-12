import { sidecarSchemas, createPluginEnv } from './helpers/plugin-env.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { ModelSelectionStore } from '../src/governance/background-llm.ts'
import { STATE_DIR, workspaceDirName } from '../src/storage/paths.ts'
import { createAgentsMdWriter } from '../src/storage/agents-md.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import { CheckupRecordStore } from '../src/governance/checkup-records.ts'
import { AutoCheckupSettingStore } from '../src/governance/auto-checkups.ts'
import { RETENTION_MS } from '../src/retention.ts'
import { ViewWriter, collectGlobalViews } from '../src/gui/view-writer.ts'
import { createMemoryCommand } from '../src/gui/commands.ts'
import { GUI_VIEW_DIR, GUI_VIEW_FILES, MEMORY_COMMAND_NAME, encodeMemoryCommand, healthViewSchema, memoryCommandResultSchema, pendingViewSchema, type MemoryCommand, type MemoryCommandResult, type PendingItem } from '../src/gui/contract.ts'
import { record } from './helpers/record.ts'
import { noInstructions } from './helpers/instructions.ts'

// 待处理的搁置：真实临时目录（FileTable + .state 侧表 + 视图文件），宿主那一侧（借来的会话）换成测试桩。
// 断言命令结果、写出的视图、搁置表的终态。

const NOW = 10 * RETENTION_MS
const WS = '/tmp/pm-holds-ws'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-pending-holds-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function env() {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
  const { store, decisions, snapshots, ignores, holds } = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, now: () => NOW })
  const cache = sidecar.scanCache
  const views = new ViewWriter({ memoryRoot: root, collect: () => collectGlobalViews({ store, decisions, cache, ignores, holds, registry, memoryRoot: root, now: () => NOW }), now: () => NOW, sleep: async () => {}, lock: sidecar.lock })
  const command = createMemoryCommand({
    selections: new ModelSelectionStore(sidecar.modelSelections),
    resolveCheckupLlm: async () => ({ llm: null, isSelected: false, fellBack: false }),
    memoryRoot: root, store, decisions, snapshots, cache, checkups: new CheckupRecordStore(sidecar.checkups), autoCheckups: new AutoCheckupSettingStore(sidecar.autoCheckups), ignores, holds, registry, views,
    agentsMd: createAgentsMdWriter(join(root, 'AGENTS.md')),
    host: { contextOf: async () => ({ workspacePath: WS, delegationDepth: 0, session: { id: 'sess-1' } }), llmOf: () => null },
    instructions: noInstructions, now: () => NOW,
  })
  const run = async (c: MemoryCommand): Promise<MemoryCommandResult> =>
    memoryCommandResultSchema.parse(JSON.parse((await command.handler({ rawInput: encodeMemoryCommand(c).slice(`/${MEMORY_COMMAND_NAME}`.length), agent: {} })).text!))
  const readView = async (name: keyof typeof GUI_VIEW_FILES) => JSON.parse(await readFile(join(root, GUI_VIEW_DIR, GUI_VIEW_FILES[name]), 'utf8')) as unknown
  const pending = async () => pendingViewSchema.parse(await readView('pending'))
  const health = async () => healthViewSchema.parse(await readView('health'))
  return { store, run, pending, health }
}

type Ok = Extract<MemoryCommandResult, { ok: true }>
type Err = Extract<MemoryCommandResult, { ok: false }>
const ok = (r: MemoryCommandResult): Ok => { expect(r.ok, JSON.stringify(r)).toBe(true); return r as Ok }
const err = (r: MemoryCommandResult): Err => { expect(r.ok, JSON.stringify(r)).toBe(false); return r as Err }

const wsDir = () => join(root, workspaceDirName(WS))
const holdFiles = async () => (await readdir(join(root, STATE_DIR, 'pending-holds')).catch(() => [] as string[])).filter(n => n.endsWith('.json'))
const wsHealthOf = async (e: ReturnType<typeof env>) => (await e.health()).layers.find(l => l.layer.kind === 'workspace' && l.layer.workspacePath === WS)!
const unreadableOf = async (e: ReturnType<typeof env>) => (await e.pending()).items.filter((i): i is Extract<PendingItem, { kind: 'unreadable-file' }> => i.kind === 'unreadable-file')

describe('读不出的文件：暂不处理', () => {
  /** 项目里一条正常的记忆和一个读不出的文件。 */
  async function seedBroken(e: ReturnType<typeof env>) {
    await e.store.create(record({ id: 'mem_ok', name: '正常的', content: '短', scope: 'workspace', workspacePath: WS }))
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: [\n---\n正文\n')
    ok(await e.run({ cmd: 'refresh-views' }))
    const [card] = await unreadableOf(e)
    return card!
  }
  const holdOf = (card: Extract<PendingItem, { kind: 'unreadable-file' }>): Extract<MemoryCommand, { cmd: 'hold-unreadable' }> => ({ cmd: 'hold-unreadable', layer: card.layer, filePath: card.filePath, error: card.error })

  it('搁置后卡消失、件数减一；这个项目照旧按读不全扣分，文件里的记忆仍不带入对话', async () => {
    const e = env()
    const card = await seedBroken(e)
    const before = await wsHealthOf(e)
    expect(before.issues).toContainEqual({ type: 'malformed', count: 1 })
    const items = (await e.pending()).items.length

    expect(ok(await e.run(holdOf(card)))).toMatchObject({ cmd: 'hold-unreadable' })
    expect(await unreadableOf(e)).toEqual([])
    expect((await e.pending()).items).toHaveLength(items - 1)
    expect(await wsHealthOf(e)).toEqual(before)
    expect((await e.store.readRaw({ kind: 'workspace', workspacePath: WS })).records.map(l => l.record.id)).toEqual(['mem_ok'])
    expect(await readFile(join(wsDir(), 'broken.md'), 'utf8')).toBe('---\nname: [\n---\n正文\n')
    expect(await holdFiles()).toHaveLength(1)
  })

  it('报错原文变了，卡重新出现', async () => {
    const e = env()
    const card = await seedBroken(e)
    ok(await e.run(holdOf(card)))
    expect(await unreadableOf(e)).toEqual([])
    await writeFile(join(wsDir(), 'broken.md'), '---\nname: ok\nsummary: [x\n---\n正文\n')
    ok(await e.run({ cmd: 'refresh-views' }))
    const [again] = await unreadableOf(e)
    expect(again?.filePath).toBe(card.filePath)
    expect(again?.error).not.toBe(card.error)
  })

  it('卡上的报错原文和文件此刻的对不上回 stale；文件已不是读不出的回 not-found；都不写搁置表', async () => {
    const e = env()
    const card = await seedBroken(e)
    expect(err(await e.run({ ...holdOf(card), error: '另一个报错' }))).toMatchObject({ code: 'stale' })
    expect(err(await e.run({ ...holdOf(card), filePath: join(wsDir(), 'missing.md') }))).toMatchObject({ code: 'not-found' })
    expect(err(await e.run({ ...holdOf(card), layer: { kind: 'global' } }))).toMatchObject({ code: 'not-found' })
    expect(await holdFiles()).toEqual([])
    expect(await unreadableOf(e)).toHaveLength(1)
  })
})
