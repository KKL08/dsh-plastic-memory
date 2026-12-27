import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { createForgetTool } from '../../src/tools/forget-tool.ts'
import { purgeDreamPacks, type ForgetResult } from '../../src/tools/forget.ts'
import { leftoverSentences } from '../../src/tools/leftovers.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { RESTORE_FILE } from '../../src/governance/dream-snapshots.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import { DREAM_SNAPSHOTS_DIR, SNAPSHOTS_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { fakeExec } from '../helpers/exec.ts'
import { env, NOW, ok, OTHER_WS, root, SESSION_WS, setRoot } from '../helpers/gui-command-env.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { breakDirectory, corruptFile } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { writeTopicIndex } from '../helpers/topic-fixture.ts'
import { memberLine } from '../../src/topic-index.ts'

// 彻底删除之后清记忆梦境快照包里的原文，包此刻读不出、没清成：删除照常算成功，结果里要说一句没清成。真实目录、真拍包。

// 包经 node:fs 的读取流读：读 path 这个文件报 EIO，文件原样在
const fault = vi.hoisted(() => ({ path: undefined as string | undefined, failed: 0 }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    createReadStream(...args: Parameters<typeof fs.createReadStream>) {
      if (args[0] !== fault.path) return fs.createReadStream(...args)
      fault.failed++
      return new Readable({ read() { this.destroy(Object.assign(new Error(`EIO: i/o error, read '${fault.path}'`), { code: 'EIO' })) } })
    },
  }
})
afterEach(() => { fault.path = undefined; fault.failed = 0 })

const GLOBAL: Scope = { kind: 'global' }
const OTHER: Scope = { kind: 'workspace', workspacePath: OTHER_WS }
const packDir = (scope: Scope) => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update(scopeKey(scope)).digest('hex'))
const packPath = () => join(packDir(GLOBAL), 'run_1.tgz')

/** 一条记忆拍进运行前包之后，包变得读不出，再用 remove 彻底删掉这条；最后恢复可读，看包里还有没有它。 */
async function scenario<T>(partial: Partial<MemoryRecord>, remove: (e: ReturnType<typeof env>) => Promise<T>) {
  const warns: string[] = []
  const e = env({ withDreams: true, dreamSnapshots: {}, log: { info() {}, warn(message: string) { warns.push(message) }, error() {} } })
  await e.store.create(record({ id: 'mem_a', ...partial }))
  const snaps = e.dreamSnapshots!
  await e.store.writeSection(() => snaps.begin(GLOBAL, 'run_1', 'run_1'))
  await snaps.take(GLOBAL, 'run_1')
  fault.path = packPath()
  const result = await remove(e)
  const { failed } = fault
  fault.path = undefined
  const inPack = (await e.store.readScopePack(GLOBAL, packPath(), new Set(['mem_a']))).records.get('mem_a')?.record
  return { result, failed, warns, inPack, left: await e.store.copiesOf('mem_a') }
}

describe('memory_forget 硬删含密钥的记忆，运行前包读不出', () => {
  const run = () => scenario({ content: FAKE_SECRET.sk }, async (e) => {
    const tool = createForgetTool({
      store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots: e.dreamSnapshots!, now: () => e.clock.now, log: { info() {}, warn() {}, error() {} },
      host: { contextOf: async () => ({ workspacePath: SESSION_WS }) },
    })
    return await tool.execute({ ids: ['mem_a'], reason: '含密钥' }, fakeExec()) as unknown as ForgetResult
  })

  it('前提：记忆已物理删除；清包时读包失败了，包里还是明文', async () => {
    const { result, failed, inPack, left, warns } = await run()
    expect(result.hardDeleted).toEqual(['mem_a'])
    expect(left).toEqual([])
    expect(failed).toBe(1)
    expect(warns.some(m => m.includes('这份快照包里的原文这次没清成'))).toBe(true)
    expect(inPack?.content).toBe(FAKE_SECRET.sk)
  })

  // 不管整句怎么措辞：同一句里要提到梦境、又有否定，只说「已清理」不算
  it('结果说记忆梦境的快照包没清成', async () => {
    expect((await run()).result.message.split(/[。；\n]/)).toContainEqual(expect.stringMatching(/^(?=.*梦境)(?=.*(没|未|失败))/))
  })
})

describe('界面上彻底删除最近删除里的一条，运行前包读不出', () => {
  const run = () => scenario({ content: '原文' }, async (e) => {
    await e.store.softDelete({ id: 'mem_a' }, { at: GLOBAL })
    return e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: GLOBAL })
  })

  it('前提：删除算成功；清包时读包失败了，包里还是原文', async () => {
    const { result, failed, inPack, left } = await run()
    expect(result.ok).toBe(true)
    expect(left).toEqual([])
    expect(failed).toBe(1)
    expect(inPack?.content).toBe('原文')
  })

  // 删除做成了、包没清成，用命令结果里现成的「只做成一部分」报
  it('结果报只做成一部分', async () => {
    expect((await run()).result).toMatchObject({ ok: true, isPartial: true, memoryIds: ['mem_a'] })
  })
})

describe('裁决冲突，物理删掉含密钥的败方', () => {
  /** 败方拍进了一份旧快照和运行前包；broken 里的那几处在裁决时读不出。 */
  async function resolved(broken: { hasSnapshot?: true; hasPack?: true }) {
    const e = env({ withDreams: true, dreamSnapshots: {} })
    await e.store.create(record({ id: 'mem_a', name: '甲', content: '用 pnpm' }))
    await e.store.create(record({ id: 'mem_b', name: '乙', content: FAKE_SECRET.sk }))
    const snaps = e.dreamSnapshots!
    await e.store.writeSection(() => snaps.begin(GLOBAL, 'run_1', 'run_1'))
    await snaps.take(GLOBAL, 'run_1')
    const { id } = await e.snapshots.capture({ operation: 'manual', description: '旧的', records: [(await e.store.get('mem_b'))!] }, NOW - 1)
    const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '矛盾', workspaces: ['global', 'global'], fingerprint: 'fp' }, 1)
    if (broken.hasPack) fault.path = packPath()
    const snapshot = broken.hasSnapshot ? await corruptFile(join(root, STATE_DIR, SNAPSHOTS_DIR, `${id}.json`)) : undefined
    const result = await executeConfirm({ action: 'resolve', decisionId: entry.id, verdict: 'keep-left' }, { workspacePath: SESSION_WS }, {
      store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots: snaps, now: () => NOW, log: { info() {}, warn() {}, error() {} }, instructions: noInstructions,
    })
    if (result.kind !== 'resolved') throw new Error(result.message)
    await snapshot?.restore()
    expect(await e.store.copiesOf('mem_b')).toEqual([])
    return { result, sentences: result.message.split(/[。；\n]/) }
  }
  const aboutSnapshot = expect.stringMatching(/^(?=.*(?<!\d)1 份快照)(?=.*未能)(?=.*[/\\]snapshots)/)
  const aboutPack = expect.stringMatching(/^记忆梦境有 1 份(?=.*未能)(?=.*dream-snapshots)/)

  it('都处理到了：说快照里的副本已脱敏，不带「只做成一部分」', async () => {
    const { result } = await resolved({})
    expect(result).toMatchObject({ isHardDeleted: true })
    expect(result).not.toHaveProperty('isPartial')
    expect(result.message).toContain('不可恢复，快照里的副本已脱敏')
  })

  it('一份快照读不出、运行前包也没清成：不说已脱敏，两处各说一句，带「只做成一部分」', async () => {
    const { result, sentences } = await resolved({ hasSnapshot: true, hasPack: true })
    expect(result).toMatchObject({ isHardDeleted: true, isPartial: true })
    expect(result.message).not.toContain('已脱敏')
    expect(result.actions.join()).not.toContain('已脱敏')
    expect(result.message).not.toContain('不可恢复')
    expect(result.message).toContain('请轮换泄漏的凭证')
    expect(sentences).toContainEqual(aboutSnapshot)
    expect(sentences).toContainEqual(aboutPack)
  })

  it('只有一份快照读不出', async () => {
    const { result, sentences } = await resolved({ hasSnapshot: true })
    expect(result).toMatchObject({ isPartial: true })
    expect(result.message).not.toContain('已脱敏')
    expect(sentences).toContainEqual(aboutSnapshot)
    expect(result.message).not.toContain('梦境')
  })

  it('只有运行前包没清成', async () => {
    const { result, sentences } = await resolved({ hasPack: true })
    expect(result).toMatchObject({ isPartial: true })
    expect(result.message).not.toMatch(/已脱敏|不可恢复/)
    expect(sentences).toContainEqual(aboutPack)
  })
})

describe('清记忆梦境的快照，报没清成的地方', () => {
  const quiet = { warn() {} }
  /** 全局和另一个项目各有 mem_a 和一份运行前包；全局那份已彻底删除，再在 fail 之后清包。 */
  async function purged(fail: (e: ReturnType<typeof env>) => Promise<unknown>, restoredRecord?: string) {
    const e = env({ withDreams: true, dreamSnapshots: {}, log: { info() {}, warn() {}, error() {} } })
    const snaps = e.dreamSnapshots!
    await e.store.create(record({ id: 'mem_a', content: '原文' }))
    await e.store.create(record({ id: 'mem_a', content: '原文', scope: 'workspace', workspacePath: OTHER_WS }))
    for (const [scope, run] of [[GLOBAL, 'run_1'], [OTHER, 'run_2']] as const) {
      await e.store.writeSection(() => snaps.begin(scope, run, run))
      await snaps.take(scope, run)
    }
    if (restoredRecord !== undefined) await writeFile(join(packDir(GLOBAL), 'restore.json'), restoredRecord)
    await e.store.hardDelete({ id: 'mem_a' }, { at: GLOBAL })
    await fail(e)
    return purgeDreamPacks({ store: e.store, dreamSnapshots: snaps, log: quiet }, new Set(['mem_a']), [{ id: 'mem_a', scope: GLOBAL }])
  }

  it('都清掉了：为空；另一个项目自己的那份还在用，不算没清成', async () => {
    expect(await purged(async () => {})).toEqual([])
  })

  it('还原记录解析不了：报这个文件', async () => {
    expect(await purged(async () => {}, '{ 解析不了')).toEqual([{ what: 'dream-pack', path: join(packDir(GLOBAL), 'restore.json'), dir: packDir(GLOBAL) }])
  })

  it('另一个项目的目录读不到，分不清那里的同 id 还在不在用：那边包里有这条的，报这份包，包原样留着', async () => {
    let before: Buffer | undefined
    const left = await purged(async (e) => {
      before = await readFile(join(packDir(OTHER), 'run_2.tgz'))
      await breakDirectory((await e.store.scopeDirs(OTHER))[0]!)
    })
    expect(left).toEqual([{ what: 'dream-pack', path: join(packDir(OTHER), 'run_2.tgz'), dir: packDir(OTHER) }])
    expect(await readFile(join(packDir(OTHER), 'run_2.tgz'))).toEqual(before)
  })

  /** 另一个项目的还原记录：上次还原做完了，主题索引和挂回的卡照 kept 写。 */
  const writeRecord = (kept: Record<string, unknown>) => writeFile(join(packDir(OTHER), RESTORE_FILE), JSON.stringify({
    formatVersion: 1, scopeKey: scopeKey(OTHER), option: 'default', chains: ['run_2'], startedAt: NOW, state: 'completed', completedAt: NOW,
    items: [], dreamOps: [], indexUndo: [], recovered: [], ...kept,
  }))
  const memberOf = (id: string) => memberLine({ id, name: FAKE_SECRET.sk, summary: '摘要', fileName: `${id}.md` })
  const indexOf = (id: string) => ({ entry: '# 记忆索引\n', pages: { 't0.md': `# 发版\n\n${memberOf(id)}\n` } })
  const findingOf = (id: string) => [{ kind: 'conflict', summary: `说法矛盾 ${FAKE_SECRET.sk}`, memoryIds: [id, 'mem_other'] }]

  it.each([
    ['要挂回的卡里有这条', { findings: findingOf('mem_a') }],
    ['主题索引里有这条', { afterIndex: indexOf('mem_a') }],
  ])('分不清另一个项目里的同 id 还在不在用，那边的包里没有这条、还原记录的%s：报还原记录，原样留着', async (_what, kept) => {
    let before: string | undefined
    const left = await purged(async (e) => {
      await rm(join(packDir(OTHER), 'run_2.tgz'))
      await writeRecord(kept)
      before = await readFile(join(packDir(OTHER), RESTORE_FILE), 'utf8')
      await breakDirectory((await e.store.scopeDirs(OTHER))[0]!)
    })
    expect(left).toEqual([{ what: 'dream-pack', path: join(packDir(OTHER), RESTORE_FILE), dir: packDir(OTHER) }])
    expect(await readFile(join(packDir(OTHER), RESTORE_FILE), 'utf8')).toBe(before)
  })

  it('分不清另一个项目里的同 id 还在不在用，那边的还原记录里只有别的记忆：不报', async () => {
    expect(await purged(async (e) => {
      await rm(join(packDir(OTHER), 'run_2.tgz'))
      await writeRecord({ findings: findingOf('mem_b'), afterIndex: indexOf('mem_b') })
      await breakDirectory((await e.store.scopeDirs(OTHER))[0]!)
    })).toEqual([])
  })

  it('分不清另一个项目里的同 id 还在不在用，那边的还原记录解析不了：报还原记录', async () => {
    const left = await purged(async (e) => {
      await rm(join(packDir(OTHER), 'run_2.tgz'))
      await writeFile(join(packDir(OTHER), RESTORE_FILE), '{ 解析不了')
      await breakDirectory((await e.store.scopeDirs(OTHER))[0]!)
    })
    expect(left).toEqual([{ what: 'dream-pack', path: join(packDir(OTHER), RESTORE_FILE), dir: packDir(OTHER) }])
  })

  it('分不清另一个项目里的同 id 还在不在用，那边的包里只剩主题页上它的那一行：报这份包', async () => {
    const left = await purged(async (e) => {
      const dir = (await e.store.scopeDirs(OTHER))[0]!
      await e.store.hardDelete({ id: 'mem_a' }, { at: OTHER })
      await writeTopicIndex(dir, [{ name: '发版', members: ['mem_a'] }])
      await rm(join(packDir(OTHER), 'run_2.tgz'))
      await e.dreamSnapshots!.take(OTHER, 'run_2')
      await breakDirectory(dir)
    })
    expect(left).toEqual([{ what: 'dream-pack', path: join(packDir(OTHER), 'run_2.tgz'), dir: packDir(OTHER) }])
  })

  it('有一个范围的说明读不出、认不出是哪个范围，里面有包：报这个目录', async () => {
    const left = await purged(async () => { await writeFile(join(packDir(OTHER), 'run_2.json'), '{ 解析不了') })
    expect(left).toEqual([{ what: 'dream-dir', path: packDir(OTHER), dir: packDir(OTHER) }])
    expect(leftoverSentences(left)).toEqual([`记忆梦境的快照没有查全，里面可能还有原文，在 ${packDir(OTHER)}`])
  })

  it('另一个范围的快照目录是断掉的链接，看不到里面有没有包：报这个目录', async () => {
    expect(await purged(() => breakDirectory(packDir(OTHER)))).toEqual([{ what: 'dream-dir', path: packDir(OTHER), dir: packDir(OTHER) }])
  })

  it('认不出范围、里面也没有包的目录，和系统自己放的文件：不报', async () => {
    expect(await purged(async () => {
      await mkdir(join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, 'f'.repeat(40)))
      await writeFile(join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, '.DS_Store'), '')
    })).toEqual([])
  })

  it.each(['整个目录', '删掉的那个范围的目录'])('%s是断掉的链接：报没有查全', async (which) => {
    const dir = which === '整个目录' ? join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR) : packDir(GLOBAL)
    expect((await purged(() => breakDirectory(dir))).map(l => l.what)).toEqual(['dream-dir'])
  })
})

describe('彻底删除含密钥的记忆，运行前包里有解析不了的同 id 副本', () => {
  /** 拍包时记忆目录里另有一个 ._ 开头的文件，内容照 damage 从原文算；拍完就没有了。 */
  async function removed(damage: (original: string) => string) {
    const e = env({ withDreams: true, dreamSnapshots: {} })
    await e.store.create(record({ id: 'mem_a', name: '甲', content: FAKE_SECRET.sk }))
    await e.store.create(record({ id: 'mem_b', name: '乙', content: '乙的原文' }))
    const { filePath } = (await e.store.locate('mem_a', GLOBAL))!
    const companion = join(dirname(filePath), `._${basename(filePath)}`)
    await writeFile(companion, damage(await readFile(filePath, 'utf8')))
    const snaps = e.dreamSnapshots!
    await e.store.writeSection(() => snaps.begin(GLOBAL, 'run_1', 'run_1'))
    await snaps.take(GLOBAL, 'run_1')
    await rm(companion)
    await e.store.softDelete({ id: 'mem_a' }, { at: GLOBAL })
    const result = ok(await e.run({ cmd: 'hard-delete', memoryId: 'mem_a', layer: GLOBAL }))
    const { records } = await e.store.readScopePack(GLOBAL, packPath(), new Set(['mem_a', 'mem_b']))
    return { result, inPack: [...records.keys()] }
  }

  it('报只做成一部分；读得出的那份照常清掉，别的记忆留着', async () => {
    const { result, inPack } = await removed(s => s.replace(/^type: .*$/m, 'type: ['))
    expect(result).toMatchObject({ isPartial: true })
    expect(inPack).toEqual(['mem_b'])
  })

  it('那个文件是系统自己放的，里面没有这条：不算没清成', async () => {
    const { result } = await removed(() => '\0\u0005\u0016\u0007 Mac OS X')
    expect(result).not.toHaveProperty('isPartial')
  })
})

describe('记忆根的目录名里带着密钥：残留报告和日志里都遮掉', () => {
  /** 模型调用 memory_forget 硬删含密钥的一条，动手之前先用 damage 造残留；给出工具结果和全部日志。 */
  async function forgotten(damage: (e: ReturnType<typeof env>) => Promise<void>) {
    const base = root
    setRoot(join(base, FAKE_SECRET.github))
    try {
      await mkdir(root)
      const logged: unknown[][] = []
      const log = { info(...args: unknown[]) { logged.push(args) }, warn(...args: unknown[]) { logged.push(args) }, error(...args: unknown[]) { logged.push(args) } }
      const e = env({ withDreams: true, dreamSnapshots: {}, log })
      await e.store.create(record({ id: 'mem_a', name: '甲', content: FAKE_SECRET.sk }))
      const { filePath } = (await e.store.locate('mem_a', GLOBAL))!
      const companion = join(dirname(filePath), `._${basename(filePath)}`)
      await writeFile(companion, (await readFile(filePath, 'utf8')).replace(/^type: .*$/m, 'type: ['))
      const snaps = e.dreamSnapshots!
      await e.store.writeSection(() => snaps.begin(GLOBAL, 'run_1', 'run_1'))
      await snaps.take(GLOBAL, 'run_1')
      await rm(companion)
      await damage(e)
      const tool = createForgetTool({
        store: e.store, snapshots: e.snapshots, decisions: e.decisions, dreamSnapshots: snaps, now: () => e.clock.now, log,
        host: { contextOf: async () => ({ workspacePath: SESSION_WS }) },
      })
      const result = await tool.execute({ ids: ['mem_a'], reason: '含密钥' }, fakeExec()) as unknown as ForgetResult
      const text = logged.map(args => args.map(a => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' ')).join('\n')
      return { result, text }
    } finally {
      fault.path = undefined
      setRoot(base)
    }
  }

  it.each([
    ['包里有解析不了的同 id 副本', async () => {}, '分不清是不是要删的'],
    ['包读不出', async () => { fault.path = packPath() }, '这份快照包里的原文这次没清成'],
    ['还原记录是个目录，读不出', async () => { await mkdir(join(packDir(GLOBAL), RESTORE_FILE)) }, '还原记录里的原文这次没清成'],
    ['另一个范围的说明解析不了', async () => {
      await mkdir(packDir(OTHER), { recursive: true })
      await writeFile(join(packDir(OTHER), 'run_2.tgz'), '')
      await writeFile(join(packDir(OTHER), 'run_2.json'), '{ 解析不了')
    }, '运行前快照的说明文件读不出'],
    ['另一个范围只剩解析不了的还原记录', async () => {
      await mkdir(packDir(OTHER), { recursive: true })
      await writeFile(join(packDir(OTHER), RESTORE_FILE), '{ 解析不了')
    }, '认不出这个快照目录属于哪个范围'],
  ])('%s', async (_what, damage, warned) => {
    const { result, text } = await forgotten(damage)
    expect(result.hardDeleted).toEqual(['mem_a'])
    expect(result.message).toMatch(/记忆梦境.*在 .*dream-snapshots/)
    expect(result.message).not.toContain(FAKE_SECRET.github)
    expect(text).toContain(warned)
    expect(text).not.toContain(FAKE_SECRET.github)
  })
})
