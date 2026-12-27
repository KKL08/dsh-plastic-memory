import { expect, onTestFinished } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conflictFingerprint, suggestionBasis } from '../../../../src/governance/decisions.ts'
import type { PendingDecision } from '../../../../src/governance/schema.ts'
import type { MemoryCommandResult } from '../../../../src/gui/contract.ts'
import { premiseDigest } from '../../../../src/links.ts'
import type { MemoryRecord } from '../../../../src/record-schema.ts'
import type { Scope } from '../../../../src/scope.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, STATE_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../../../src/storage/paths.ts'
import { refOf } from '../../../helpers/gui-command-edits.ts'
import { OTHER_WS, SESSION_WS, env, err, ok, root, seedPair } from '../../../helpers/gui-command-env.ts'
import { storeEvidence } from '../../../helpers/copy-evidence.ts'
import { linkProjectOutside } from '../../../helpers/linked-project.ts'
import { record } from '../../../helpers/record.ts'
import { breakDirectory, breakMidway, clearReadFaults, corruptFile, failRead, type FailingRead } from '../../../helpers/read-faults.ts'
import type { UnreadableEntry } from './entry.ts'

// 处理待处理的卡、换作用域、撤销：据「那里没有它」「没有别的记忆依据它」「回执都齐了」去写、去清、去放行的入口。

const GLOBAL: Scope = { kind: 'global' }
const IN_WS: Scope = { kind: 'workspace', workspacePath: SESSION_WS }
type Env = ReturnType<typeof env>
const expectLogged = (logged: string[], text: string) => { expect(logged).toContainEqual(expect.stringContaining(text)) }
const inScope = (scope: Scope) => (scope.kind === 'global' ? {} : { scope: 'workspace' as const, workspacePath: scope.workspacePath })
const corruptKeepingId = (path: string) => corruptFile(path, s => s.replace(/^type: .*$/m, 'type: ['))
const contentOf = async (e: Env, id: string) => e.store.get(id).then(r => [r?.content, r?.status])

/** 换作用域的三个入口：from 是动手前在哪，to 是要搬去哪；prepare 做完前面的步骤，返回动手的那一下。 */
const MOVES: Array<{ what: string; from: Scope; to: Scope; prepare: (e: Env) => Promise<() => Promise<MemoryCommandResult>> }> = [
  { what: '提升为全局', from: IN_WS, to: GLOBAL, prepare: async e => () => e.run({ cmd: 'promote-memory', memoryId: 'mem_x', layer: IN_WS }) },
  { what: '移到项目', from: GLOBAL, to: IN_WS, prepare: async e => () => e.run({ cmd: 'move-memory', memoryId: 'mem_x', workspacePath: SESSION_WS }) },
  {
    what: '撤销移到项目', from: IN_WS, to: GLOBAL,
    prepare: async (e) => {
      const { decisionId } = ok(await e.run({ cmd: 'move-memory', memoryId: 'mem_x', workspacePath: SESSION_WS }))
      return () => e.run({ cmd: 'undo', decisionId: decisionId! })
    },
  },
]
/** 撤销移动要先移过去：种在全局。 */
const seedScope = (move: (typeof MOVES)[number]) => (move.what === '撤销移到项目' ? GLOBAL : move.from)

const moveRows = MOVES.flatMap((move): UnreadableEntry[] => [
  {
    entry: `${move.what}，写进目标处`, fault: '目标处的最近删除列不出，看不出有没有同一条',
    async run() {
      const e = env()
      await e.store.create(record({ id: 'mem_x', ...inScope(seedScope(move)) }))
      await e.store.create(record({ id: 'mem_gone', name: '删掉的', status: 'deleted', deletedAt: 1, ...inScope(move.to) }))
      const act = await move.prepare(e)
      const fault = await breakDirectory(join(root, move.to.kind === 'global' ? GLOBAL_DIR : workspaceDirName(move.to.workspacePath), ARCHIVE_DIR))
      const isHit = !(await e.store.locateChecked('mem_x', move.to)).isReadable
      const result = await act()
      await fault.restore()
      return {
        isHit,
        expectKept: async () => { expect(await e.store.copiesOf('mem_x')).toEqual([move.from]) },
        expectReported: () => { expect(err(result).detail).toContain('读不出') },
        after: { redone: async () => {
          ok(await act())
          expect(await e.store.copiesOf('mem_x')).toEqual([move.to])
        } },
      }
    },
  },
  {
    entry: `${move.what}，去掉够不着的关联和前提`, fault: '被关联的那条在够得着的地方解析不了',
    async run() {
      const e = env()
      await e.store.create(record({ id: 'mem_g', name: '全局事实' }))
      await e.store.create(record({ id: 'mem_g', name: '别的项目里的', scope: 'workspace', workspacePath: OTHER_WS }))
      await e.store.create(record({ id: 'mem_x', name: '要搬的', related: ['mem_g'], premises: [{ id: 'mem_g', digest: 'dg_g' }], ...inScope(seedScope(move)) }))
      const act = await move.prepare(e)
      const fault = await corruptKeepingId((await e.store.locate('mem_g', GLOBAL))!.filePath)
      const isHit = !(await e.store.locateChecked('mem_g', GLOBAL)).isReadable
      const result = ok(await act())
      await fault.restore()
      const moved = async () => (await e.store.locate('mem_x', move.to))?.record
      return {
        isHit,
        expectKept: async () => { expect(await moved()).toMatchObject({ related: ['mem_g'], premises: [{ id: 'mem_g' }] }) },
        // 搬家本身做全了，关联和前提也都在：结果里没有去掉过东西的说法
        expectReported: () => { expect(result).not.toHaveProperty('droppedLinks') },
        after: { rest: async () => { expect(await e.store.copiesOf('mem_x')).toEqual([move.to]) } },
      }
    },
  },
])

/** 一对全局记忆挂着的一张「漏记的变化」卡。 */
async function missedChange(e: Env) {
  await e.decisions.remove((await seedPair(e)).id)
  const pair = [await e.store.get('mem_a'), await e.store.get('mem_b')] as MemoryRecord[]
  const { entry } = await e.decisions.upsert({ kind: 'missed-change', memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '改用 npm 了', fingerprint: conflictFingerprint(pair) }, 2)
  return entry.id
}
const entryPath = (id: string) => join(root, STATE_DIR, 'pending', `${id}.json`)
const entryAt = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as PendingDecision

export const RULING_AND_MOVE_ENTRIES: UnreadableEntry[] = [
  ...moveRows,
  {
    entry: '采纳融合建议结清之后，清掉指向已不在的记忆的账', fault: '刚写下的融合稿读取失败',
    async run(logged) {
      const e = env({ llm: { complete: async () => JSON.stringify({ action: 'merge', content: '融合稿', summary: '融合后的摘要', name: '融合后', tags: [], reason: '两条各有适用范围' }) } })
      const { id: cardId } = await seedPair(e)
      const pair = [await e.store.get('mem_a'), await e.store.get('mem_b')] as MemoryRecord[]
      expect((await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 2)).entry.id).toBe(cardId)
      ok(await e.run({ cmd: 'suggest', decisionId: cardId }))
      const suggestionId = (await e.decisions.get(cardId))!.suggestion!.id
      let reads: FailingRead | undefined
      breakMidway({ written: path => path === entryPath(cardId) && entryAt(path).settled?.verdict === 'plan-applied' }, async () =>
        (reads = failRead((await e.store.locate('mem_a', GLOBAL))!.filePath, Infinity)))
      const result = await e.run({ cmd: 'apply-proposal', decisionId: cardId, suggestionId })
      const isHit = (reads?.failed ?? 0) > 0
      await clearReadFaults()
      return {
        isHit,
        expectKept: async () => { expect((await e.decisions.listSettled()).map(d => d.id)).toEqual([cardId]) },
        expectReported: () => expectLogged(logged(), '无法确认记忆 mem_a 是否已彻底删除'),
        after: { rest: async () => {
          expect(ok(result)).toMatchObject({ decisionId: cardId })
          ok(await e.run({ cmd: 'undo', decisionId: cardId }))
          expect([await contentOf(e, 'mem_a'), await contentOf(e, 'mem_b')]).toEqual([['用 pnpm', 'active'], ['用 npm', 'active']])
        } },
      }
    },
  },
  {
    entry: '用新的替换旧的，删掉旧的之后结清卡', fault: '卡读取失败',
    async run() {
      const e = env()
      const cardId = await missedChange(e)
      let reads: FailingRead | undefined
      breakMidway({ written: path => path === entryPath(cardId) && entryAt(path).changes?.length === 1 }, () => (reads = failRead(entryPath(cardId), Infinity)))
      const act = () => e.run({ cmd: 'resolve', decisionId: cardId, verdict: 'as-versions', current: 'mem_b' })
      const result = await act()
      const isHit = (reads?.failed ?? 0) > 0
      await clearReadFaults()
      return {
        isHit,
        // 没结清的一组还带着标记和回执：撤得回去
        expectKept: async () => { expect(await e.decisions.get(cardId)).toMatchObject({ openGroups: [cardId], changes: [{ memoryId: 'mem_a' }] }) },
        expectReported: () => { expect(err(result).detail).toContain('处理结果没有记上') },
        after: { redone: async () => {
          ok(await act())
          expect(await contentOf(e, 'mem_a')).toEqual(['用 pnpm', 'deleted'])
          expect((await e.decisions.listSettled()).find(d => d.id === cardId)?.changes).toHaveLength(1)
        } },
      }
    },
  },
  {
    entry: '撤销一次修改，没有记忆依据现在这一版才放行', fault: '一条依据它的记忆解析不了',
    async run() {
      const e = env()
      await e.store.create(record({ id: 'mem_x', content: '旧正文' }))
      const op = { kind: 'edit' as const, ...await refOf(e, 'mem_x', GLOBAL), content: '新正文', name: '新名', summary: '新摘要', tags: [] }
      const { decisionId } = ok(await e.run({ cmd: 'apply-edits', ops: [op], keep: [] }))
      await e.store.create(record({ id: 'mem_y', name: '依据它的决定', premises: [{ id: 'mem_x', digest: premiseDigest((await e.store.get('mem_x', GLOBAL))!) }] }))
      const path = (await e.store.locate('mem_y', GLOBAL))!.filePath
      const fault = await corruptKeepingId(path)
      const isHit = !(await e.store.locateChecked('mem_y', GLOBAL)).isReadable
      const act = () => e.run({ cmd: 'undo', decisionId: decisionId! })
      const result = await act()
      await fault.restore()
      return {
        isHit,
        expectKept: async () => { expect(await contentOf(e, 'mem_x')).toEqual(['新正文', 'active']) },
        expectReported: () => { expect(err(result)).toMatchObject({ detail: expect.stringContaining('读不出'), undoBlock: { reason: 'unreadable' } }) },
        after: { redone: async () => {
          await e.store.softDelete({ id: 'mem_y' }, { at: GLOBAL })
          ok(await act())
          expect(await contentOf(e, 'mem_x')).toEqual(['旧正文', 'active'])
        } },
      }
    },
  },
  {
    entry: '撤销一次修改，没有记忆依据现在这一版才放行', fault: '依据它的记忆所在的项目是自己起名的链接，断了',
    async run() {
      const e = env()
      await e.store.create(record({ id: 'mem_x', content: '旧正文' }))
      const op = { kind: 'edit' as const, ...await refOf(e, 'mem_x', GLOBAL), content: '新正文', name: '新名', summary: '新摘要', tags: [] }
      const { decisionId } = ok(await e.run({ cmd: 'apply-edits', ops: [op], keep: [] }))
      const premises = [{ id: 'mem_x', digest: premiseDigest((await e.store.get('mem_x', GLOBAL))!) }]
      await e.store.create(record({ id: 'mem_y', name: '依据它的决定', premises, ...inScope(IN_WS) }))
      const outside = await mkdtemp(join(tmpdir(), 'pm-linked-'))
      onTestFinished(() => rm(outside, { recursive: true, force: true }))
      const link = await linkProjectOutside(root, outside, SESSION_WS, 'my-project')
      await e.store.listWorkspaceDirs()
      const fault = await breakDirectory(link)
      const act = () => e.run({ cmd: 'undo', decisionId: decisionId! })
      const result = await act()
      return {
        isHit: (await e.store.listWorkspaceDirs()).entries.length === 0,
        expectKept: async () => { expect(await contentOf(e, 'mem_x')).toEqual(['新正文', 'active']) },
        expectReported: () => { expect(err(result)).toMatchObject({ detail: expect.stringContaining('读不出'), undoBlock: { reason: 'unreadable', path: link } }) },
        after: { redone: async () => {
          await fault.restore()
          await e.store.softDelete({ id: 'mem_y' }, { at: IN_WS })
          ok(await act())
          expect(await contentOf(e, 'mem_x')).toEqual(['旧正文', 'active'])
        } },
      }
    },
  },
  {
    entry: '写完处理建议再读一遍成员，有成员不在了就去掉这张卡', fault: '成员所在的项目是自己起名的链接，标记读取失败',
    async run(logged) {
      const e = env()
      const pair = [record({ id: 'mem_a', name: '甲', ...inScope(IN_WS) }), record({ id: 'mem_b', name: '乙', ...inScope(IN_WS) })]
      for (const r of pair) await e.store.create(r)
      const outside = await mkdtemp(join(tmpdir(), 'pm-linked-'))
      onTestFinished(() => rm(outside, { recursive: true, force: true }))
      const marker = join(await linkProjectOutside(root, outside, SESSION_WS, 'my-project'), WORKSPACE_MARKER)
      const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: [SESSION_WS, SESSION_WS], summary: '说法不一', fingerprint: 'fp' }, 1)
      const members = await Promise.all(pair.map(r => e.store.get(r.id, IN_WS)))
      const basis = suggestionBasis(entry, members.map(r => r!))
      const write = (at: number) => e.decisions.writeSuggestion(
        entry.id, { failure: { basis, cause: { kind: 'unparseable' }, at } }, id => e.store.get(id, IN_WS), storeEvidence(e.store), { warn: message => console.warn(message) },
      )
      // 写下卡之后才读不出：写之前核对过两条都在
      const cards = e.sidecar.pending
      const put = cards.put.bind(cards)
      let fault: FailingRead | undefined
      cards.put = async (key, value) => {
        await put(key, value)
        fault ??= failRead(marker, Infinity)
      }
      await write(1)
      return {
        isHit: (fault?.failed ?? 0) > 0,
        expectKept: async () => { expect(await e.decisions.get(entry.id)).toMatchObject({ memoryIds: ['mem_a', 'mem_b'] }) },
        expectReported: () => expectLogged(logged(), '有成员读不全，条目和这次写入都留着'),
        after: { redone: async () => {
          await fault!.restore()
          cards.put = async (key, value) => {
            await put(key, value)
            await e.store.hardDelete({ id: 'mem_b' }, { at: IN_WS })
          }
          expect(await write(2)).toBe('gone')
          expect(await e.decisions.get(entry.id)).toBeUndefined()
        } },
      }
    },
  },
]
