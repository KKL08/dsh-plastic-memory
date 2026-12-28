import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { FileVersionHistory, STATE_CHANGE_VERSION } from '../../src/storage/history.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, HISTORY_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { leftoverSentences, type Leftover } from '../../src/tools/leftovers.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { goneCopies } from '../../src/tools/workspace-gate.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakDirectory, clearReadFaults, corruptFile, type ReadFault } from '../helpers/read-faults.ts'

// 遗忘含密钥的记忆是物理删除，同 id 的其余副本和以前住过的目录里的历史版本一并删。有一处读不到时，里面的明文还在，结果要说出来。真实目录。

const quiet = { info() {}, warn() {}, error() {} }
const WS = '/projects/demo'
const SECRET = { id: 'mem_s', content: FAKE_SECRET.sk }
const IN_WS = { scope: 'workspace', workspacePath: WS } as const

const roots: string[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

interface World { table: FileTable; globalDir: string; wsDir: string }
/** 造好要一并删的那一处，返回里面放明文的文件、它所在位置的目录名，和怎么让它读不到。 */
type LeftoverMaker = (w: World) => Promise<{ path: string; place: string; breaking: () => Promise<ReadFault> }>

/** 在 WS 的会话里遗忘 mem_s。leftover 那一处读不到（isHealthy 时读得到）；恢复之后看明文还在不在。 */
async function forgotten(partial: object, leftover: LeftoverMaker, isHealthy = false) {
  const root = await mkdtemp(join(tmpdir(), 'pm-forget-copy-'))
  roots.push(root)
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet })
  const store = new MemoryStore(table, quiet, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store) })
  const target = await leftover({ table, globalDir: join(root, GLOBAL_DIR), wsDir: join(root, workspaceDirName(WS)) })
  await table.create(record({ ...SECRET, ...partial }))
  const { filePath } = (await store.locate('mem_s', { workspacePath: WS }))!
  const hadSecret = (await readFile(target.path, 'utf8')).includes(FAKE_SECRET.sk)
  const fault = isHealthy ? undefined : await target.breaking()
  const result = await executeForget({ ids: ['mem_s'], reason: '用户要求' }, { workspacePath: WS }, { store, snapshots, decisions: new PendingDecisionsStore(sidecar.pending), now: () => Date.now(), log: quiet })
  const isMainLeft = await readFile(filePath, 'utf8').then(() => true, () => false)
  await fault?.restore()
  const hasSecret = await readFile(target.path, 'utf8').then(text => text.includes(FAKE_SECRET.sk), () => false)
  return { result, place: target.place, isMainLeft, hadSecret, hasSecret }
}
type Outcome = Awaited<ReturnType<typeof forgotten>>

const copyInGlobal: LeftoverMaker = async ({ table }) => {
  await table.create(record({ ...SECRET, name: '全局的那份' }))
  const { filePath } = (await table.locate('mem_s', { kind: 'global' }))!
  return { path: filePath, place: GLOBAL_DIR, breaking: () => corruptFile(filePath, s => s.replace(/^type: .*$/m, 'type: [')) }
}
const copyInArchive: LeftoverMaker = async ({ table, globalDir }) => {
  await table.create(record({ ...SECRET, name: '最近删除里的那份', status: 'deleted', deletedAt: Date.now() }))
  const { filePath } = (await table.locate('mem_s', { kind: 'global' }))!
  const archive = join(globalDir, ARCHIVE_DIR)
  if (dirname(filePath) !== archive) throw new Error('已删的那份该在归档目录里')
  return { path: filePath, place: ARCHIVE_DIR, breaking: () => breakDirectory(archive) }
}
const historyInProject: LeftoverMaker = async ({ table, wsDir }) => {
  // 目录和标记由项目里的另一条记忆建出来；mem_s 以前住过这里，搬走时历史留下了
  await table.create(record({ id: 'mem_b', ...IN_WS }))
  const versionId = '20231114T221320000Z'
  await new FileVersionHistory().write({ dir: wsDir, loc: { ...IN_WS } }, {
    versionId, record: record({ ...SECRET, ...IN_WS }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [],
  })
  return { path: join(wsDir, HISTORY_DIR, 'mem_s', `${versionId}.md`), place: basename(wsDir), breaking: () => breakDirectory(wsDir) }
}

describe.each<[string, object, LeftoverMaker]>([
  ['全局的同 id 副本解析不了', IN_WS, copyInGlobal],
  ['全局的归档目录列不出，里面有同 id 的已删副本', IN_WS, copyInArchive],
  ['以前住过的项目目录是断掉的链接，里面有历史版本', {}, historyInProject],
])('%s', (_name, partial, leftover) => {
  let broken: Outcome
  let healthy: Outcome
  beforeAll(async () => {
    broken = await forgotten(partial, leftover)
    healthy = await forgotten(partial, leftover, true)
  })

  it('前提：工具正常返回，要删的那份删掉了；读不到的那一处恢复后明文还在', () => {
    expect(broken).toMatchObject({ result: { ok: true, hardDeleted: ['mem_s'] }, isMainLeft: false, hadSecret: true, hasSecret: true })
  })

  it('读得到时那一处一并删掉', () => {
    expect(healthy).toMatchObject({ isMainLeft: false, hadSecret: true, hasSecret: false })
  })

  // 不管整句怎么措辞：同一句里要有数量和否定，只说「全部处理成功」不算
  it('结果说有 1 处没处理', () => {
    expect(broken.result.message.split(/[。；\n]/)).toContainEqual(expect.stringMatching(/^(?=.*(?<!\d)1(?!\d))(?=.*(没|未|失败))/))
  })

  it('结果说没处理的在哪个目录', () => {
    expect(broken.result.message).toContain(broken.place)
  })
})

describe('没处理到的目录名里带着密钥', () => {
  const history = (path: string) => ({ what: 'history', path, dir: path }) as const

  it('记忆根下有名字含密钥的断链：结果说有这一处，目录名里的密钥遮掉', async () => {
    const { result } = await forgotten({}, async (w) => {
      const place = await historyInProject(w)
      return { ...place, breaking: async () => {
        await symlink(join(dirname(w.wsDir), 'nowhere'), join(dirname(w.wsDir), `demo-${FAKE_SECRET.github}`))
        return { restore: async () => {} }
      } }
    })
    expect(result.leftovers.map(l => basename(l.dir))).toContain(`demo-${FAKE_SECRET.github}`)
    expect(result.message).toContain('有 1 个位置的历史版本')
    expect(result.message).toContain(SECRET_MASK)
    expect(result.message).not.toContain(FAKE_SECRET.github)
  })

  it('两个目录遮完一样：仍按 2 处数', () => {
    const [text] = leftoverSentences([history(`/r/demo-${FAKE_SECRET.github}`), history(`/r/demo-${FAKE_SECRET.github}1`)])
    expect(text).toContain('2 ')
    expect(text).not.toContain(FAKE_SECRET.github)
  })

  it('目录名里有换行：折成一行，日志里伪造不出新的一行', () => {
    expect(leftoverSentences([history('/r/a\n[plastic-memory] 假的一行')]).join('')).not.toContain('\n')
  })
})

it('每类没处理到的地方各说一句：分不清归属的不说成没脱敏，还原记录不说成快照', () => {
  const at = (what: Leftover['what'], path: string) => ({ what, path, dir: `/r/${what}` })
  expect(leftoverSentences([
    at('snapshot', '1'), at('snapshot', '2'), at('snapshot-dir', '3'), at('copy', '4'), at('history', '5'), at('dream-pack', '6'), at('dream-dir', '7'),
  ])).toEqual([
    '有 2 份快照未能确认脱敏，里面可能还有原文，在 /r/snapshot',
    '快照目录列不出，里面的快照没能确认脱敏，在 /r/snapshot-dir',
    '有 1 处读不出，可能还有同 id 的副本未删除，在 /r/copy',
    '有 1 个位置的历史版本未能核实或清理，在 /r/history',
    '记忆梦境有 1 份快照或还原记录未能清理，里面可能还有原文，在 /r/dream-pack',
    '记忆梦境的快照没有查全，里面可能还有原文，在 /r/dream-dir',
  ])
})
