import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { newWriteOp } from '../../src/storage/table.ts'
import { MemoryStore } from '../../src/store.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { corruptFile } from '../helpers/read-faults.ts'

// 召回统计按 id 一行，几个作用域里的同 id 副本共用。全局那份物理删掉时，项目里的另一份解析不了，不能当它不在而把统计行删掉。
// 物理删掉的三条路各测一遍：彻底删除、补做被打断的彻底删除、维护清到期的已删记忆。真实目录、真操作日志。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL = { kind: 'global' } as const
const WS = '/projects/demo'
const IN_WS = { kind: 'workspace', workspacePath: WS } as const

const roots: string[] = []
const journals: OpJournal[] = []
afterAll(async () => {
  for (const journal of journals) journal.close()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

function open(root: string) {
  const journal = new OpJournal({ path: join(root, 'journal', 'op-journal.sqlite'), log: quiet })
  journals.push(journal)
  const memories = join(root, 'memories')
  const lock = createRootLock({ root: memories, log: quiet })
  const sidecar = new SidecarStore({ root: memories, schemas: sidecarSchemas, log: quiet, lock })
  const table = new FileTable({ root: memories, stats: sidecar.recallStats, log: quiet, lock, journal })
  return { table, stats: sidecar.recallStats, store: new MemoryStore(table, quiet, sidecar.recallStats), globalDir: join(memories, GLOBAL_DIR) }
}
type World = ReturnType<typeof open>

interface Outcome { isGlobalLeft: boolean; isOtherSeen: boolean; before: RecallStats | undefined; after: RecallStats | undefined }

/** 全局和项目里各有一份 mem_a，召回过一次；弄坏项目那份之后做 remove，看统计行。remove 之前先做 prepare（项目那份还好着）。 */
async function run(remove: (w: World, reopen: () => World) => Promise<unknown>, opts: { isExpired?: boolean; prepare?: (w: World) => Promise<unknown>; isHealthy?: boolean } = {}): Promise<Outcome> {
  const root = await mkdtemp(join(tmpdir(), 'pm-stats-copy-'))
  roots.push(root)
  const w = open(root)
  await w.table.create(record({ id: 'mem_a', scope: 'workspace', workspacePath: WS, content: '项目里的那份' }))
  await w.table.create(record({ id: 'mem_a', content: '全局的那份', ...(opts.isExpired === true ? { status: 'deleted', deletedAt: 1 } : {}) }))
  await w.table.create(record({ id: 'mem_other', name: '旁观' }))
  await w.store.markRecalled(['mem_a'], 100)
  await opts.prepare?.(w)
  const other = (await w.table.locate('mem_a', IN_WS))!.filePath
  const fault = opts.isHealthy === true ? undefined : await corruptFile(other, s => s.replace(/^type: .*$/m, 'type: ['))
  const before = await w.stats.get('mem_a')
  const isOtherSeen = (await w.table.locate('mem_a', IN_WS)) !== undefined
  await remove(w, () => open(root))
  const isGlobalLeft = (await w.table.locate('mem_a', GLOBAL)) !== undefined
  await fault?.restore()
  if ((await w.table.locate('mem_a', IN_WS)) === undefined) throw new Error('项目里的那份不该被动')
  return { isGlobalLeft, isOtherSeen, before, after: await open(root).stats.get('mem_a') }
}

const ROW = { id: 'mem_a', recallCount: 1, lastRecalledAt: 100 }
const paths: Array<[string, Parameters<typeof run>]> = [
  ['彻底删除全局那份', [w => w.table.delete('mem_a', GLOBAL)]],
  // 给了操作的彻底删除由调用方收尾；没收尾就留在日志里，下一个进程进写入段时补做
  ['补做被打断的彻底删除', [
    (_w, reopen) => reopen().table.update('mem_other', GLOBAL, r => ({ ...r, summary: '改一下' })),
    { prepare: w => w.table.delete('mem_a', GLOBAL, undefined, newWriteOp()) },
  ]],
  ['维护清掉到期的全局那份', [w => w.table.maintain([w.globalDir]), { isExpired: true }]],
]

describe.each(paths)('%s时，项目里的同 id 副本解析不了', (_name, [remove, opts]) => {
  let broken: Outcome
  let healthy: Outcome
  beforeAll(async () => {
    broken = await run(remove, opts)
    healthy = await run(remove, { ...opts, isHealthy: true })
  })

  it('前提：动手前统计行在、项目那份确实读不出，全局那份删掉了', () => {
    expect(broken).toMatchObject({ before: ROW, isOtherSeen: false, isGlobalLeft: false })
  })

  it('项目那份读得出时统计行留着', () => {
    expect(healthy).toEqual({ before: ROW, after: ROW, isOtherSeen: true, isGlobalLeft: false })
  })

  it.fails('统计行还在', () => {
    expect(broken.after).toEqual(ROW)
  })
})
