import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { globalConfirmCode, runSavePipeline, type SaveInput } from '../../src/pipeline.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { renderSaveResult } from '../../src/tools/save.ts'
import { createForgetTool } from '../../src/tools/forget-tool.ts'
import { executeForget, type ForgetArgs } from '../../src/tools/forget.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemorySnapshot } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record } from '../helpers/record.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { fakeExec } from '../helpers/exec.ts'

// id 抄错时，拒绝回执给出最接近的那一条：只认差一两位、只给一条，读不全时不猜。
// 测对外行为：保存看 runSavePipeline + renderSaveResult 的最终文本，忘记看 memory_forget 工具的最终回执和 executeForget 的 message。

const WS = '/proj'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const session = { id: 's1', lastSeq: 42 }
const DAY = 86_400_000
const QUIET = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }

/** 一条记忆的 id，和漏掉 mem_ 后第一个字符的抄错样本。 */
const RIGHT = 'mem_mxkblpwhmbkpgb'
const TYPO = 'mem_xkblpwhmbkpgb'

function env() {
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  const deps = { store, registry, workspacePath: WS as string | undefined, session, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()) }
  return { store, deps }
}

async function seed(store: MemoryStore, partial: Partial<MemoryRecord>): Promise<MemoryRecord> {
  const r = record({ scope: 'workspace', workspacePath: WS, ...partial })
  await store.create(r)
  return r
}

async function save(deps: ReturnType<typeof env>['deps'], input: SaveInput): Promise<string> {
  return renderSaveResult(await runSavePipeline(input, deps))
}

const NEAREST = (id: string, name: string) => `最接近的是 ${id}（${name}），如果是这条，用这个 id 重发`
const RECHECK = '请用 memory_search 或主题列表重新确认 id'
const UNREAD = '这次有记忆没读出来，没法核对最接近的 id，稍后重试或用 memory_search 确认'

/** 只改正文的整条更新，id 由调用方填。 */
const WHOLE = { action: 'update', change: 'correct', name: '视频双路线', type: 'knowledge', content: '改后', summary: '摘要', sourceMode: 'user-explicit' } as const
const wholeUpdate = (id: string): SaveInput => ({ ...WHOLE, id })

/** 抄错的 id 和距它一步、两步的几个真实 id（都是 18 位）。 */
const T = 'mem_abcdefghijklmn'
const ONE_STEP = 'mem_abcdefghijklmo'
const OTHER_ONE_STEP = 'mem_zbcdefghijklmn'
const TWO_STEPS = 'mem_abcdefghijkzzn'

describe('被修改记录的 id 抄错', () => {
  it('整条更新的 id 少一个字符：被拒，回执给出正确的完整 id 和名称；改用它重发成功', async () => {
    const { store, deps } = env()
    await seed(store, { id: RIGHT, name: '视频双路线' })
    const text = await save(deps, wholeUpdate(TYPO))
    expect(text).toContain(`更新目标不存在或已删除：${TYPO}`)
    expect(text).toContain(NEAREST(RIGHT, '视频双路线'))
    expect(await save(deps, wholeUpdate(RIGHT))).toMatch(/^已更新记忆 /)
  })
})

describe('被修改记录的 id 抄错：各个入口', () => {
  const OTHER = 'mem_qqqqqqqqqqqqqq'
  const inputs: Array<[string, (id: string) => SaveInput]> = [
    ['精确更新', id => ({ action: 'update', change: 'refine', id, sourceMode: 'user-explicit', edits: [{ oldString: '内容', newString: '内容，补一句' }] })],
    ['补证', id => ({ action: 'update', change: 'corroborate', id, sourceMode: 'user-explicit' })],
    ['只挂关联', id => ({ action: 'update', id, sourceMode: 'user-explicit', related: [OTHER] })],
    ['只改主题', id => ({ action: 'update', id, sourceMode: 'user-explicit', topic: '拍摄' })],
  ]
  it.each(inputs)('%s的 id 少一个字符：被拒，回执给出正确的完整 id 和名称；改用它重发成功', async (_name, make) => {
    const { store, deps } = env()
    await seed(store, { id: RIGHT, name: '视频双路线' })
    await seed(store, { id: OTHER, name: '别的' })
    const text = await save(deps, make(TYPO))
    expect(text).toContain(`更新目标不存在或已删除：${TYPO}`)
    expect(text).toContain(NEAREST(RIGHT, '视频双路线'))
    expect(await save(deps, make(RIGHT))).toMatch(/^已更新记忆 /)
  })
})

describe('怎么算最接近', () => {
  const cases: Array<[string, string]> = [
    ['相邻两位对调', 'mem_xmkblpwhmbkpgb'],
    ['替换一位', 'mem_mxkblpwhmbkpgc'],
    ['多一位', 'mem_mxkblpwhmbkpgbq'],
    ['两处独立替换', 'mem_axkblpwhmbkpgc'],
    ['一次相邻对调加一次替换（普通编辑距离算 3）', 'mem_mkxblpwhmbkpgc'],
  ]
  it.each(cases)('%s：给出候选', async (_name, typo) => {
    const { store, deps } = env()
    await seed(store, { id: RIGHT, name: '视频双路线' })
    expect(await save(deps, wholeUpdate(typo))).toContain(NEAREST(RIGHT, '视频双路线'))
  })

  it('差 3 处：不给候选，请模型重新确认', async () => {
    const { store, deps } = env()
    await seed(store, { id: RIGHT, name: '视频双路线' })
    const text = await save(deps, wholeUpdate('mem_axkblpwhmbkpzc'))
    expect(text).toContain(RECHECK)
    expect(text).not.toContain('最接近')
  })

  it('距离 1 和距离 2 各有一条，不论存储顺序都推荐距离 1 那条', async () => {
    for (const order of [[ONE_STEP, TWO_STEPS], [TWO_STEPS, ONE_STEP]]) {
      const { store, deps } = env()
      for (const id of order) await seed(store, { id, name: id === ONE_STEP ? '近的' : '远的' })
      expect(await save(deps, wholeUpdate(T))).toContain(NEAREST(ONE_STEP, '近的'))
    }
  })

  it('两条距离相同：一条都不给，请模型重新确认', async () => {
    const { store, deps } = env()
    await seed(store, { id: ONE_STEP, name: '甲' })
    await seed(store, { id: OTHER_ONE_STEP, name: '乙' })
    await seed(store, { id: TWO_STEPS, name: '丙' })
    const text = await save(deps, wholeUpdate(T))
    expect(text).toBe(`未保存：更新目标不存在或已删除：${T}。${RECHECK}。`)
  })

  it('旧格式（时间在前）的 id 抄错，照样给候选', async () => {
    const { store, deps } = env()
    await seed(store, { id: 'mem_mj3k9x2a7fq1zp', name: '旧记忆' })
    expect(await save(deps, wholeUpdate('mem_mj3k9x2a7fq1p'))).toContain(NEAREST('mem_mj3k9x2a7fq1zp', '旧记忆'))
  })

  it('候选名称里的密钥照样遮盖', async () => {
    const { store, deps } = env()
    await seed(store, { id: RIGHT, name: `密钥 ${FAKE_SECRET.sk}` })
    const text = await save(deps, wholeUpdate(TYPO))
    expect(text).toContain(`最接近的是 ${RIGHT}（`)
    expect(text).not.toContain(FAKE_SECRET.sk)
  })
})

describe('候选范围', () => {
  it('别的项目里有更近的记录：不推荐它，推荐本会话看得到的那条', async () => {
    const { store, deps } = env()
    await seed(store, { id: ONE_STEP, name: '别的项目', workspacePath: '/other' })
    await seed(store, { id: TWO_STEPS, name: '全局的', scope: 'global', workspacePath: undefined })
    const text = await save(deps, wholeUpdate(T))
    expect(text).toContain(NEAREST(TWO_STEPS, '全局的'))
    expect(text).not.toContain(ONE_STEP)
  })

  it('已删除、已被取代、别的项目的目标：回执和以前一样，不出现最接近', async () => {
    const { store, deps } = env()
    await seed(store, { id: ONE_STEP, name: '近的' })
    await seed(store, { id: T, name: '删了的', status: 'deleted' })
    expect(await save(deps, wholeUpdate(T))).toBe(`未保存：更新目标不存在或已删除：${T}`)

    const replaced = 'mem_abcdefghijklmx'
    await seed(store, { id: replaced, name: '被取代的', status: 'superseded' })
    expect(await save(deps, wholeUpdate(replaced)))
      .toBe(`未保存：记忆 ${replaced} 已被取代，不再使用。先用 memory_search 找到在用的那条，再对它重发这次 update。`)

    const elsewhere = 'mem_abcdefghijklmy'
    await seed(store, { id: elsewhere, name: '别处的', workspacePath: '/other' })
    expect(await save(deps, wholeUpdate(elsewhere)))
      .toBe(`未保存：不能跨项目修改其他 workspace 的记忆：目标属于 /other，当前会话在 ${WS}。请在该项目的会话里更新。`)
  })

  it('已过期、还没生效的在用记忆也是候选', async () => {
    const { store, deps } = env()
    const now = Date.now()
    await seed(store, { id: RIGHT, name: '已过期', validFrom: now - 2 * DAY, validTo: now - DAY })
    await seed(store, { id: ONE_STEP, name: '还没生效', validFrom: now + DAY })
    expect(await save(deps, wholeUpdate(TYPO))).toContain(NEAREST(RIGHT, '已过期'))
    expect(await save(deps, wholeUpdate(T))).toContain(NEAREST(ONE_STEP, '还没生效'))
  })
})

/** memory_forget 工具和执行器，建在给定的存储上。 */
function forgetEnvOf(store: MemoryStore) {
  const forgetDeps = {
    store, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()),
  }
  const tool = createForgetTool({ ...forgetDeps, host: { contextOf: async () => ({ workspacePath: WS }) } })
  /** memory_forget 交给模型的最终回执。 */
  const forget = async (args: ForgetArgs) => tool.output.render(args as never, await tool.execute(args as never, fakeExec()) as never)
    .map(block => (block as { text: string }).text).join('')
  /** 同样的输入走执行器（记忆页删除直接显示它的 message）。 */
  const message = async (args: ForgetArgs) => (await executeForget(args, { workspacePath: WS }, forgetDeps)).message
  return { store, forget, message }
}

describe('这次读不全', () => {
  let root: string
  let outside: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'pm-nearest-id-'))
    outside = await mkdtemp(join(tmpdir(), 'pm-nearest-id-outside-'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  async function fileEnv() {
    const store = new MemoryStore(new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() }), QUIET, new InMemoryBatchKvTable())
    await seed(store, { id: RIGHT, name: '视频双路线' })
    await mkdir(join(root, GLOBAL_DIR), { recursive: true })
    return { store, deps: { ...env().deps, store } }
  }

  it('读全时照常给候选（对照）', async () => {
    const { deps } = await fileEnv()
    expect(await save(deps, wholeUpdate(TYPO))).toContain(NEAREST(RIGHT, '视频双路线'))
  })

  it('有解析不了的文件进了隔离区：不给候选，说明有记忆没读出来', async () => {
    const { deps } = await fileEnv()
    await writeFile(join(root, GLOBAL_DIR, '坏掉的.md'), '---\nid: [没有闭合\n---\n正文\n')
    const text = await save(deps, wholeUpdate(TYPO))
    expect(text).toBe(`未保存：更新目标不存在或已删除：${TYPO}。${UNREAD}。`)
  })

  it('有列得出、读不成的文件：不给候选，说明有记忆没读出来', async () => {
    const { deps } = await fileEnv()
    await symlink(join(outside, 'gone.md'), join(root, GLOBAL_DIR, '断链.md'))
    const text = await save(deps, wholeUpdate(TYPO))
    expect(text).toBe(`未保存：更新目标不存在或已删除：${TYPO}。${UNREAD}。`)
  })

  const unreadable: Array<[string, () => Promise<void>]> = [
    ['有解析不了的文件进了隔离区', () => writeFile(join(root, GLOBAL_DIR, '坏掉的.md'), '---\nid: [没有闭合\n---\n正文\n')],
    ['有列得出、读不成的文件', () => symlink(join(outside, 'gone.md'), join(root, GLOBAL_DIR, '断链.md'))],
  ]
  it.each(unreadable)('忘记时%s：定位不到的 id 不给候选，说明有记忆没读出来', async (_name, breakOne) => {
    const { store } = await fileEnv()
    await breakOne()
    const text = await forgetEnvOf(store).forget({ ids: [TYPO], reason: '过时' })
    expect(text).toBe(`没有找到可遗忘的记忆（${TYPO}），可能 id 有误或已删除。${TYPO}：${UNREAD}。`)
    expect((await store.get(RIGHT))?.status).toBe('active')
  })
})

describe('要挂的关联、前提抄错', () => {
  it('related、premises 各有一项抄错：逐项给候选', async () => {
    const { store, deps } = env()
    await seed(store, { id: RIGHT, name: '视频双路线' })
    await seed(store, { id: ONE_STEP, name: '拍摄排期' })
    const result = await runSavePipeline({ ...WHOLE, action: 'create', scope: 'workspace', related: [TYPO], premises: [T] }, deps)
    expect(result).toMatchObject({ kind: 'rejected', code: 'link-invalid' })
    const text = renderSaveResult(result)
    expect(text).toContain(`related 第 1 项查不到记忆，${NEAREST(RIGHT, '视频双路线')}`)
    expect(text).toContain(`premises 第 1 项查不到记忆，${NEAREST(ONE_STEP, '拍摄排期')}`)
  })

  it('查不到的项没有候选时请模型重新确认', async () => {
    const { store, deps } = env()
    const target = await seed(store, { id: RIGHT, name: '视频双路线' })
    const text = await save(deps, { action: 'update', id: target.id, sourceMode: 'user-explicit', related: [T] })
    expect(text).toContain(`related 第 1 项查不到记忆，${RECHECK}`)
  })

  it('手建的在用记忆 id 带空格（入口不收这种 id）：related 抄成 mem_note1 时不推荐它，请模型重新确认', async () => {
    const { store, deps } = env()
    const target = await seed(store, { id: RIGHT, name: '视频双路线' })
    await seed(store, { id: 'mem_note 1', name: '手建的笔记' })
    const text = await save(deps, { action: 'update', id: target.id, sourceMode: 'user-explicit', related: ['mem_note1'] })
    expect(text).toContain(`related 第 1 项查不到记忆，${RECHECK}`)
    expect(text).not.toContain('mem_note 1')
  })

  it('全局记忆挂关联：不推荐项目记忆，推荐能挂上的全局记忆；也不推荐它自己', async () => {
    const { store, deps } = env()
    await seed(store, { id: ONE_STEP, name: '项目的' })
    await seed(store, { id: TWO_STEPS, name: '全局的', scope: 'global', workspacePath: undefined })
    const owner = await seed(store, { id: OTHER_ONE_STEP, name: '全局主条', scope: 'global', workspacePath: undefined })
    const confirmGlobal = globalConfirmCode(session.id, owner)
    const text = await save(deps, { action: 'update', id: owner.id, sourceMode: 'user-explicit', related: [T], confirmGlobal })
    expect(text).toContain(`related 第 1 项查不到记忆，${NEAREST(TWO_STEPS, '全局的')}`)
    expect(text).not.toContain(ONE_STEP)
  })
})

describe('忘记时 id 抄错', () => {
  function forgetEnv() {
    return forgetEnvOf(env().store)
  }

  it('全部抄错：回执逐项附候选', async () => {
    const { store, forget } = forgetEnv()
    await seed(store, { id: RIGHT, name: '视频双路线' })
    await seed(store, { id: ONE_STEP, name: '拍摄排期' })
    const text = await forget({ ids: [TYPO, T], reason: '过时' })
    expect(text).toContain(`没有找到可遗忘的记忆（${TYPO}、${T}）`)
    expect(text).toContain(`${TYPO}：${NEAREST(RIGHT, '视频双路线')}。`)
    expect(text).toContain(`${T}：${NEAREST(ONE_STEP, '拍摄排期')}。`)
    expect((await store.get(RIGHT))?.status).toBe('active')
  })

  it('一对一错：对的那条忘了，抄错那条对应的记忆仍在，回执附候选', async () => {
    const { store, forget } = forgetEnv()
    await seed(store, { id: RIGHT, name: '视频双路线' })
    await seed(store, { id: ONE_STEP, name: '拍摄排期' })
    const text = await forget({ ids: [RIGHT, T], reason: '过时' })
    expect(text).toContain('已遗忘 1 条记忆；未找到：')
    expect(text).toContain(`${T}：${NEAREST(ONE_STEP, '拍摄排期')}。`)
    expect((await store.get(RIGHT))?.status).toBe('deleted')
    expect((await store.get(ONE_STEP))?.status).toBe('active')
  })

  it('候选不含本批已遗忘的', async () => {
    const { store, forget } = forgetEnv()
    await seed(store, { id: RIGHT, name: '视频双路线' })
    const text = await forget({ ids: [RIGHT, TYPO], reason: '过时' })
    expect(text).toContain(`${TYPO}：${RECHECK}。`)
    expect(text).not.toContain('最接近')
  })

  it('已删除的照旧只列未找到，不附提示', async () => {
    const { store, forget } = forgetEnv()
    await seed(store, { id: ONE_STEP, name: '近的' })
    await seed(store, { id: T, name: '删了的', status: 'deleted' })
    expect(await forget({ ids: [T], reason: '过时' })).toBe(`没有找到可遗忘的记忆（${T}），可能 id 有误或已删除。`)
  })

  it('同样的输入走记忆页删除：界面拿到的 message 不含候选', async () => {
    for (const ids of [[TYPO], [ONE_STEP, TYPO]]) {
      const { store, message } = forgetEnv()
      await seed(store, { id: RIGHT, name: '视频双路线' })
      await seed(store, { id: ONE_STEP, name: '拍摄排期' })
      const text = await message({ ids, reason: '用户在记忆页删除' })
      expect(text).not.toContain('最接近')
      expect(text).not.toContain('重发')
    }
  })
})
