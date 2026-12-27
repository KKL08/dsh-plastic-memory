import { afterEach, describe, expect, it, vi } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { MemoryCommandResult } from '../../src/gui/contract.ts'
import type { Scope } from '../../src/scope.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { env, err, ok, root, SESSION_WS } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'

// 提升为全局、移到项目、撤销移动：目标处已有同 id 的一份、此刻读不出。认得出是它的（id 行还在）不能当成没有、再写出第二份；
// 连内容都读不出的认不出是谁的，不挡这次操作，只是不碰那个文件。走界面命令，真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(() => clearReadFaults())

const G: Scope = { kind: 'global' }
const WS: Scope = { kind: 'workspace', workspacePath: SESSION_WS }
type Env = ReturnType<typeof env>
const inScope = (scope: Scope) => (scope.kind === 'global' ? {} : { scope: 'workspace' as const, workspacePath: scope.workspacePath })
const dirOf = (scope: Scope) => join(root, scope.kind === 'global' ? GLOBAL_DIR : workspaceDirName(scope.workspacePath))

/** 一个作用域里（连同归档）记着 mem_x 的文件。 */
async function copiesIn(scope: Scope): Promise<string[]> {
  const found: string[] = []
  for (const dir of [dirOf(scope), join(dirOf(scope), ARCHIVE_DIR)]) {
    for (const name of (await readdir(dir).catch(() => [])).filter(n => n.endsWith('.md'))) {
      if (/^id: mem_x$/m.test(await readFile(join(dir, name), 'utf8'))) found.push(join(dir, name))
    }
  }
  return found
}

/** 三个入口：from 是动手前在哪、to 是要搬去哪；prepare 做完前面的步骤，返回动手的那一下。 */
const ENTRANCES: Array<{ what: string; from: Scope; to: Scope; prepare: (e: Env) => Promise<() => Promise<MemoryCommandResult>> }> = [
  { what: '提升为全局', from: WS, to: G, prepare: async e => () => e.run({ cmd: 'promote-memory', memoryId: 'mem_x', layer: WS }) },
  { what: '移到项目', from: G, to: WS, prepare: async e => () => e.run({ cmd: 'move-memory', memoryId: 'mem_x', workspacePath: SESSION_WS }) },
  {
    what: '撤销移到项目', from: G, to: G,
    prepare: async (e) => {
      const { decisionId } = ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_x', workspacePath: SESSION_WS }))
      return () => e.run({ cmd: 'undo', decisionId: decisionId! })
    },
  },
]

/** 目标处那一份长什么样，id 行还读不读得出。 */
interface Target { what: string; other: Partial<MemoryRecord>; isIdLeft: boolean }
const TAKEN: Target[] = [
  { what: '文件名不同', other: { name: '另一个名字' }, isIdLeft: true },
  { what: '文件名相同、在最近删除里', other: { name: '要搬的', status: 'deleted', deletedAt: 1 }, isIdLeft: true },
]
const SAME_PLACE: Target = { what: '同名同层', other: { name: '要搬的' }, isIdLeft: true }
const UNKNOWN: Target = { what: '认不出', other: { name: '另一个名字' }, isIdLeft: false }

async function run({ from, to, prepare }: (typeof ENTRANCES)[number], { other, isIdLeft }: Target) {
  const e = env()
  await e.store.create(record({ id: 'mem_x', name: '要搬的', content: '要搬的正文', ...inScope(from) }))
  const act = await prepare(e)
  const own = (await e.store.locate('mem_x', from.kind === to.kind ? WS : from))!.filePath
  await e.store.create(record({ id: 'mem_x', content: '目标处原来那份的正文', ...inScope(to), ...other }))
  const [target] = await copiesIn(to)
  const fault = isIdLeft ? await corruptFile(target!, s => s.replace(/^type: .*$/m, 'type: [')) : failRead(target!, Infinity)
  const found = await e.store.locate('mem_x', to)
  const result = await act()
  await fault.restore()
  return {
    result, found, targetText: await readFile(target!, 'utf8'),
    copies: (await copiesIn(to)).length, isOwnLeft: await readFile(own, 'utf8').then(() => true, () => false),
  }
}

describe.each(ENTRANCES.map(e => [e.what, e] as const))('%s，目标处已有同 id 的一份、此刻读不出', (_what, entrance) => {
  describe.each(TAKEN.map(t => [t.what, t] as const))('%s，id 行还在', (_target, target) => {
    it('前提：目标处那一份定位不到，原文没被动过', async () => {
      const r = await run(entrance, target)
      expect(r.found).toBeUndefined()
      expect(r.targetText).toContain('目标处原来那份的正文')
    })

    it('不搬过去：目标处还是只有原来那一份，要搬的留在原处', async () => {
      const { copies, isOwnLeft, result } = await run(entrance, target)
      expect({ copies, isOwnLeft }).toEqual({ copies: 1, isOwnLeft: true })
      expect(err(result).code).toBe('target-taken')
    })
  })

  // 占名时读得出 id 行：同一个 id、却不是动手前读到的那份，不覆盖也不换名（file-table.ts 的 claimAndWrite 抛 StaleReadError）
  it('和要写的文件同名同层，id 行还在：没搬过去，目标处还是只有原来那一份', async () => {
    const r = await run(entrance, SAME_PLACE)
    expect(r.found).toBeUndefined()
    expect(r.result.ok).toBe(false)
    expect(r).toMatchObject({ copies: 1, isOwnLeft: true })
    expect(r.targetText).toContain('目标处原来那份的正文')
  })

  it('连内容都读不出、认不出是谁的：照常搬，那个文件原样留着', async () => {
    const r = await run(entrance, UNKNOWN)
    expect(r.found).toBeUndefined()
    ok(r.result)
    expect(r).toMatchObject({ copies: 2, isOwnLeft: false })
    expect(r.targetText).toContain('目标处原来那份的正文')
  })

  it('同一层里别的记忆的文件解析不了：照常搬，那个文件原样留着', async () => {
    const e = env()
    const { from, to, prepare } = entrance
    await e.store.create(record({ id: 'mem_x', name: '要搬的', content: '要搬的正文', ...inScope(from) }))
    await e.store.create(record({ id: 'mem_other', name: '不相干的', ...inScope(to) }))
    const act = await prepare(e)
    const path = (await e.store.locate('mem_other', to))!.filePath
    await corruptFile(path, s => s.replace(/^type: .*$/m, 'type: ['))
    const broken = await readFile(path, 'utf8')
    ok(await act())
    expect(await copiesIn(to)).toHaveLength(1)
    expect(await readFile(path, 'utf8')).toBe(broken)
  })

  it('目标处的最近删除列不出、看不出有没有同一条：不搬，要搬的留在原处；列得出之后照常搬', async () => {
    const e = env()
    const { from, to, prepare } = entrance
    await e.store.create(record({ id: 'mem_x', name: '要搬的', content: '要搬的正文', ...inScope(from) }))
    await e.store.create(record({ id: 'mem_gone', name: '删掉的', status: 'deleted', deletedAt: 1, ...inScope(to) }))
    const act = await prepare(e)
    const own = (await e.store.locate('mem_x', from.kind === to.kind ? WS : from))!.filePath
    const fault = await breakDirectory(join(dirOf(to), ARCHIVE_DIR))
    const result = err(await act())
    expect(result.code).not.toBe('target-taken')
    expect(result.detail).toContain('读不出')
    expect(await copiesIn(to)).toEqual([])
    expect(await readFile(own, 'utf8')).toContain('要搬的正文')
    await fault.restore()
    ok(await act())
    expect(await copiesIn(to)).toHaveLength(1)
  })
})

it('撤销移到项目，全局的最近删除列不出：说的是全局那里，不说这条读不出、也不说依据它的记忆', async () => {
  const e = env()
  const { to, prepare } = ENTRANCES.find(entrance => entrance.what === '撤销移到项目')!
  await e.store.create(record({ id: 'mem_x', name: '要搬的' }))
  await e.store.create(record({ id: 'mem_gone', name: '删掉的', status: 'deleted', deletedAt: 1 }))
  const act = await prepare(e)
  await breakDirectory(join(dirOf(to), ARCHIVE_DIR))
  const result = err(await act())
  expect(result).toMatchObject({ code: 'failed', detail: '全局记忆的目录读不出，看不出那里有没有记忆 mem_x，未做任何改动' })
  expect(result).not.toHaveProperty('undoBlock')
})
