import { expect, it as test, vi } from 'vitest'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { newWriteOp } from '../../src/storage/table.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'

// 补做遇到的边角：中断之后、补做之前，文件被人动过或一时读不出，以及日志里有读不懂的行。
// 在进程边界注入：指定路径的删除失败、指定路径读不出。

const context = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  return new AsyncLocalStorage<{
    fault: { failRemove: string; unreadable: string; isTmpStuck: boolean }
    root: string
    base: string
    journals: OpJournal[]
  }>()
})
const scope = () => context.getStore()!
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rm: async (...args: Parameters<typeof fs.rm>) => {
      if (String(args[0]) === scope().fault.failRemove || (scope().fault.isTmpStuck && String(args[0]).includes('.md.tmp-'))) throw new Error('删不掉')
      return fs.rm(...args)
    },
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]) === scope().fault.unreadable) throw Object.assign(new Error('读不出'), { code: 'EACCES' })
      return fs.readFile(...args)
    },
  }
})

const quiet = { info() {}, warn() {}, error() {} }
const global = { kind: 'global' } as const
const STEP = 'test-step'
/** 正文完全结束后才复位故障、关库和删目录；超时不会提前回收资源。 */
async function withRecoveryCase(fn: () => Promise<void>): Promise<void> {
  await context.run({ fault: { failRemove: '', unreadable: '', isTmpStuck: false }, root: '', base: '', journals: [] }, async () => {
    scope().base = await mkdtemp(join(tmpdir(), 'pm-recovery-edges-'))
    scope().root = join(scope().base, 'memories')
    try { await fn() } finally {
      Object.assign(scope().fault, { failRemove: '', unreadable: '', isTmpStuck: false })
      for (const journal of scope().journals.splice(0)) journal.close()
      await rm(scope().base, { recursive: true, force: true })
    }
  })
}

const it = (name: string, fn: () => Promise<void>) => test(name, () => withRecoveryCase(fn))

/** 一个「进程」：自己的锁、自己的日志连接、自己的步骤记录。 */
function open() {
  const journal = new OpJournal({ path: join(scope().base, 'op-journal.sqlite'), log: quiet })
  scope().journals.push(journal)
  const table = new FileTable({ root: scope().root, journal, log: quiet, stats: new InMemoryKvTable<RecallStats>(), lock: createRootLock({ root: scope().root, log: quiet }) })
  const ran: Array<{ content: string | undefined; isIntact: boolean }> = []
  table.registerStep(STEP, async (_step, ctx) => { ran.push({ content: ctx.record?.content, isIntact: ctx.isIntact }) })
  /** 进一次写入段，触发补做。 */
  const enter = () => table.maintain([])
  return { table, journal, ran, enter }
}

async function seed() {
  const p = open()
  await p.table.create(record({ id: 'mem_a', name: '甲', content: '第一版' }))
  return { ...p, path: (await p.table.locate('mem_a', global))!.filePath }
}

/** 带一个步骤把正文改成第二版，不结这次操作：留下一行待完成。 */
async function seedCommitted() {
  const p = await seed()
  const op = newWriteOp({ steps: [{ kind: STEP }] })
  await p.table.update('mem_a', global, r => ({ ...r, content: '第二版' }), op)
  return { ...p, op }
}

it('彻底删除没删成、文件随后被人改了名又改了内容：补做不删它', async () => {
  const p = await seed()
  scope().fault.failRemove = p.path
  await expect(p.table.delete('mem_a', global)).rejects.toThrow('删不掉')
  scope().fault.failRemove = ''
  const renamed = join(dirname(p.path), '手改的名字.md')
  await rename(p.path, renamed)
  await writeFile(renamed, (await readFile(renamed, 'utf8')).replace('第一版', '用户改过的正文'))

  const next = open()
  await next.enter()
  expect((await next.table.locate('mem_a', global))?.record.content).toBe('用户改过的正文')
  expect(next.journal.pending()).toEqual([])
})

it('写成之后、补做之前文件被人改了：步骤拿到改后的内容，同时知道它不是这次写下的原样', async () => {
  const p = await seedCommitted()
  await writeFile(p.path, (await readFile(p.path, 'utf8')).replace('第二版', '用户改过的正文'))
  const next = open()
  await next.enter()
  expect(next.ran).toEqual([{ content: '用户改过的正文', isIntact: false }])
})

it('写成之后、补做之前文件被人整个换过（提交标记也没了）：仍算写成了，步骤拿到现在的内容并知道不是原样', async () => {
  const p = await seedCommitted()
  const text = await readFile(p.path, 'utf8')
  expect(text).toContain(p.op.id)
  await writeFile(p.path, text.split('\n').filter(line => !line.includes(p.op.id)).join('\n').replace('第二版', '用户改过的正文'))
  const next = open()
  await next.enter()
  expect(next.ran).toEqual([{ content: '用户改过的正文', isIntact: false }])
  expect(next.journal.pending()).toEqual([])
})

it('写成之后、补做之前文件被人删了：仍算写成了，步骤照补，拿不到记录', async () => {
  const p = await seedCommitted()
  await rm(p.path)
  const next = open()
  await next.enter()
  expect(next.ran).toEqual([{ content: undefined, isIntact: false }])
  expect(next.journal.pending()).toEqual([])
})

it('写成了的文件一时读不出：这一行留着，读得出之后再补做', async () => {
  const p = await seedCommitted()
  scope().fault.unreadable = p.path
  const next = open()
  await next.enter()
  expect(next.ran).toEqual([])
  expect(next.journal.pending().map(row => row.op)).toEqual([p.op.id])
  scope().fault.unreadable = ''
  await next.enter()
  expect(next.ran).toEqual([{ content: '第二版', isIntact: true }])
  expect(next.journal.pending()).toEqual([])
})

it('日志里有一行形状读不懂：留着它，后面的行照常补做', async () => {
  await seedCommitted()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(scope().base, 'op-journal.sqlite'))
  db.prepare('INSERT INTO ops(seq, op, at, body) VALUES (-1, ?, ?, ?)').run('op_unknown', 0, JSON.stringify({ steps: [], target: null }))
  db.close()
  const next = open()
  await next.enter()
  await next.enter()
  expect(next.ran).toEqual([{ content: '第二版', isIntact: true }])
  expect(next.journal.pending().map(row => row.op)).toEqual(['op_unknown'])
})

it('目录里另一个不相干的文件读不出：写成了的那份照样找得到、步骤补做', async () => {
  const p = await seedCommitted()
  const blocker = join(dirname(p.path), '0-读不出.md')
  await writeFile(blocker, '---\nid: mem_blocker\n---\n')
  scope().fault.unreadable = blocker
  const next = open()
  await next.enter()
  expect(next.ran).toEqual([{ content: '第二版', isIntact: true }])
  expect(next.journal.pending()).toEqual([])
})

it('彻底删除删掉了选中的那份、同 id 还剩一份：算删成了，步骤补做，剩下那份不动', async () => {
  const p = await seed()
  const twin = join(dirname(p.path), '另一份.md')
  await writeFile(twin, await readFile(p.path, 'utf8'))
  scope().fault.failRemove = twin
  const op = newWriteOp({ steps: [{ kind: STEP }] })
  await p.table.delete('mem_a', global, undefined, op).catch(() => {})
  scope().fault.failRemove = ''
  const survivors = [p.path, twin].filter(path => path !== twin)
  const next = open()
  await next.enter()
  // 选中的那份没了才算提交；没删成（两份都在）时这一行作废
  const isGone = await readFile(survivors[0]!, 'utf8').then(() => false, () => true)
  expect(next.ran).toHaveLength(isGone ? 1 : 0)
  expect(await readFile(twin, 'utf8')).toContain('第一版')
  expect(next.journal.pending()).toEqual([])
})

it('日志里有一行目标种类认识、字段不全：留着它，不当成没提交作废', async () => {
  const p = await seedCommitted()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(scope().base, 'op-journal.sqlite'))
  db.prepare('INSERT INTO ops(seq, op, at, body) VALUES (-1, ?, ?, ?)').run('op_partial', 0, JSON.stringify({ steps: [], target: { kind: 'write', dir: dirname(p.path) } }))
  db.close()
  const next = open()
  await next.enter()
  expect(next.journal.pending().map(row => row.op)).toEqual(['op_partial'])
})

it('调用方结操作时有一步没人会做：这一行留在日志里，认识的步骤也不先做', async () => {
  const p = await seed()
  const op = newWriteOp({ steps: [{ kind: STEP }, { kind: 'step-nobody-registered' }] })
  const written = await p.table.update('mem_a', global, r => ({ ...r, content: '第二版' }), op)
  await p.table.finishOp(op, written)
  expect(p.ran).toEqual([])
  expect(p.journal.pending().map(row => row.op)).toEqual([op.id])
})

it('改名的写入：新文件落下了、旧文件删不掉，随后新文件被人整个换过（提交标记也没了）：仍算写成了，步骤照补', async () => {
  const p = await seed()
  scope().fault.failRemove = p.path
  const op = newWriteOp({ steps: [{ kind: STEP }] })
  await expect(p.table.update('mem_a', global, r => ({ ...r, name: '乙', content: '第二版' }), op)).rejects.toThrow('删不掉')
  scope().fault.failRemove = ''
  const renamed = join(dirname(p.path), '乙.md')
  const text = await readFile(renamed, 'utf8')
  expect(text).toContain(op.id)
  await writeFile(renamed, text.split('\n').filter(line => !line.includes(op.id)).join('\n').replace('第二版', '别人换的正文'))
  const next = open()
  await next.enter()
  expect(next.journal.pending()).toEqual([])
  expect(next.ran).toEqual([{ content: '别人换的正文', isIntact: false }])
})

it('改名的写入：新文件落下了、临时文件清不掉：写入照常算成，步骤照做', async () => {
  const p = await seed()
  scope().fault.isTmpStuck = true
  const op = newWriteOp({ steps: [{ kind: STEP }] })
  const written = await p.table.update('mem_a', global, r => ({ ...r, name: '乙', content: '第二版' }), op)
  await p.table.finishOp(op, written)
  expect(p.ran).toEqual([{ content: '第二版', isIntact: true }])
  expect(p.journal.pending()).toEqual([])
})

it('按操作 id 查落没落盘：提交了、文件这一刻读不出时报错，不答「没写」；读得出就找得到；没写过的答没有', async () => {
  const p = await seedCommitted()
  scope().fault.unreadable = p.path
  await expect(p.table.locateWrittenBy('mem_a', global, p.op.id)).rejects.toThrow('已经提交')
  // 日志里没有这个操作已提交的记号时同样分不出来：写下之后、记上之前就出了错的也是这样
  await expect(p.table.locateWrittenBy('mem_a', global, 'op_never')).rejects.toThrow('写成了没有')
  scope().fault.unreadable = ''
  expect((await p.table.locateWrittenBy('mem_a', global, p.op.id))?.record.content).toBe('第二版')
  expect(await p.table.locateWrittenBy('mem_a', global, 'op_never')).toBeUndefined()
})
