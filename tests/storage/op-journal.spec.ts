import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { OpJournal, type OpJournalOptions, type PendingOp } from '../../src/storage/op-journal.ts'
import { canDenyAccess, canDenyFileWrite } from '../helpers/platform.ts'

// 操作日志库：真 node:sqlite、临时目录。「另一个进程」用同一路径上的第二个实例模拟（各有自己的连接）。

let dir: string
let journals: OpJournal[] = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-op-journal-')) })
afterEach(async () => {
  for (const journal of journals.splice(0)) journal.close()
  await rm(dir, { recursive: true, force: true })
})

const journalPath = () => join(dir, 'nested', 'op-journal.sqlite')

function open(extra: Partial<OpJournalOptions> = {}) {
  const warnings: string[] = []
  const log = { info: () => {}, warn: (m: string) => { warnings.push(m) }, error: (m: string) => { warnings.push(m) } }
  const journal = new OpJournal({ path: journalPath(), log, ...extra })
  journals.push(journal)
  return { journal, warnings }
}

function op(id: string, extra: Partial<PendingOp> = {}): PendingOp {
  return {
    op: id, at: 1_700_000_000_000,
    target: { kind: 'write', memoryId: 'mem_a', dir: '/root/global', fields: ['content'], after: 'f2' },
    steps: [],
    ...extra,
  }
}

describe('操作日志库', () => {
  it('没写过时不建库：查待完成是空的', () => {
    const { journal } = open()
    expect(journal.hasPending()).toBe(false)
    expect(journal.pending()).toEqual([])
  })

  it('插一行待完成后查得到，标完成后查不到', () => {
    const { journal } = open()
    const row = op('op_1', { initiator: 'main', batch: 'batch_1', steps: [{ kind: 'ledger-settled', entryId: 'pd_1' }] })
    journal.begin(row)
    expect(journal.hasPending()).toBe(true)
    expect(journal.pending()).toEqual([row])
    journal.done('op_1')
    expect(journal.hasPending()).toBe(false)
    expect(journal.pending()).toEqual([])
  })

  it('没给路径写法时，库里存的就是交进来的那份，逐字节相同', () => {
    const { journal } = open()
    const row = op('op_1', {
      steps: [{ kind: 'history-move', memoryId: 'mem_a', from: '/root/global', to: '/root/app' }, { kind: 'index-row', memoryId: 'mem_a', dirs: ['/root/app', '/root/global'] }],
      target: { kind: 'write', memoryId: 'mem_a', source: { nameHash: 'h', dir: '/root/global' }, dir: '/root/app', fields: ['scope'], after: 'f2' }, initiator: 'main',
    })
    journal.begin(row)
    journal.close()
    const { op: _op, at: _at, ...body } = row
    const db = new DatabaseSync(journalPath())
    try { expect(db.prepare('SELECT body FROM ops').get()).toEqual({ body: JSON.stringify(body) }) } finally { db.close() }
  })

  it('记忆目录的路径按给的写法存、读回来换回去；交进来的那份不改，不是路径的字段原样', () => {
    const paths = {
      store: (path: string) => path.replace(/^\/new\//, '/old/'), load: (path: string) => path.replace(/^\/old\//, '/new/'), storeText: (text: string) => text,
    }
    const { journal } = open({ paths })
    const rows = [
      op('op_1', {
        target: { kind: 'write', memoryId: '/new/id', dir: '/new/global', fields: ['content'], after: 'f2', source: { dir: '/new/app', nameHash: 'h' } },
        steps: [{ kind: 'index-row', memoryId: 'mem_a', dirs: ['/new/global', '/new/app'], topic: { kind: 'choose', name: '/new/topic', about: '在 /new/global 下', maxTopics: 3 } }, { kind: 'history-move', memoryId: 'mem_a', from: '/new/app', to: '/new/global' }],
      }),
      op('op_2', {
        target: { kind: 'delete', memoryId: 'mem_a', dir: '/new/app/.archive', nameHash: 'h', before: 'f1', scopeDir: '/new/app', isOwnDirOnly: true },
        steps: [{ kind: 'index-write', dir: '/new/app', writes: [{ file: 'entry', before: null, text: '/new/global' }], deletes: [] }],
      }),
      op('op_3', { target: { kind: 'index', dir: '/new/global', file: 'entry' }, steps: [{ kind: 'index-plan', dir: '/new/global', plan: { kind: 'describe', page: 'a.md', about: '/new/global', before: '' } }] }),
      // 更新的版本记的：形状不认识，照样存得下、读得回
      op('op_4', { target: null as never, steps: [null, { kind: 'step-from-newer-version', dir: '/new/global' }] as never }),
      op('op_5', { steps: 'later' as never }),
    ]
    const given = structuredClone(rows)
    for (const row of rows) journal.begin(row)
    expect(rows).toEqual(given)
    expect(journal.pending()).toEqual(given)

    journal.markCommitted('op_1')
    const raw = open().journal.pending()
    expect(raw.map(row => row.target)).toEqual([
      { ...given[0]!.target, dir: '/old/global', source: { dir: '/old/app', nameHash: 'h' } }, { ...given[1]!.target, dir: '/old/app/.archive', scopeDir: '/old/app' },
      { ...given[2]!.target, dir: '/old/global' }, null, given[4]!.target,
    ])
    expect(raw[0]).toMatchObject({ isCommitted: true, steps: [{ ...given[0]!.steps[0], dirs: ['/old/global', '/old/app'] }, { ...given[0]!.steps[1], from: '/old/app', to: '/old/global' }] })
    expect(raw[1]!.steps).toEqual([{ ...given[1]!.steps[0], dir: '/old/app' }])
    expect(raw[2]!.steps).toEqual([{ ...given[2]!.steps[0], dir: '/old/global' }])
    expect(raw[3]!.steps).toEqual(given[3]!.steps)
  })

  it('待完成的行按插入先后返回', () => {
    const { journal } = open()
    journal.begin(op('op_b'))
    journal.begin(op('op_a'))
    expect(journal.pending().map(row => row.op)).toEqual(['op_b', 'op_a'])
  })

  it('同一个操作再插一次是替换：重来的那一轮换了目标位置', () => {
    const { journal } = open()
    journal.begin(op('op_1'))
    const retried = op('op_1', { target: { kind: 'write', memoryId: 'mem_a', dir: '/root/global/.archive', fields: ['status'], after: 'f3' } })
    journal.begin(retried)
    expect(journal.pending()).toEqual([retried])
  })

  it('进程退出后行还在：另一个实例看得到，也能替它标完成', () => {
    const { journal: crashed } = open()
    crashed.begin(op('op_1'))
    const { journal: next } = open()
    expect(next.pending().map(row => row.op)).toEqual(['op_1'])
    next.done('op_1')
    expect(crashed.hasPending()).toBe(false)
  })

  it('标完成一个不存在的操作不报错', () => {
    const { journal } = open()
    expect(() => { journal.done('op_missing') }).not.toThrow()
  })

  describe('不可用时退化', () => {
    it('node:sqlite 加载不到：写入照常不报错，什么都不记，只警告一次', () => {
      const { journal, warnings } = open({ loadSqlite: () => undefined })
      journal.begin(op('op_1'))
      journal.begin(op('op_2'))
      expect(journal.isAvailable()).toBe(false)
      expect(journal.hasPending()).toBe(false)
      expect(journal.pending()).toEqual([])
      expect(() => { journal.done('op_1') }).not.toThrow()
      expect(warnings).toHaveLength(1)
      expect(existsSync(journalPath())).toBe(false)
    })

    it('库正被别的连接占着：不删库，这一次不记，下次打开照常，原来的待完成行还在', async () => {
      const { journal: first } = open()
      first.begin(op('op_1'))
      first.close()
      const sqlite = await import('node:sqlite')
      let isBusy = true
      class BusyOnce extends sqlite.DatabaseSync {
        constructor(path: string) {
          super(path)
          if (!isBusy) return
          this.close()
          throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
        }
      }
      const { journal, warnings } = open({ loadSqlite: () => ({ ...sqlite, DatabaseSync: BusyOnce }) })
      journal.begin(op('op_2'))
      expect(warnings).toHaveLength(1)
      isBusy = false
      expect(journal.pending().map(p => p.op)).toEqual(['op_1'])
      journal.begin(op('op_3'))
      expect(journal.pending().map(p => p.op)).toEqual(['op_1', 'op_3'])
    })

    it('库文件损坏：换一个新库接着用，丢掉的只是原来的待完成行', async () => {
      const { journal: first } = open()
      first.begin(op('op_1'))
      first.close()
      await writeFile(journalPath(), 'not a database, not even close '.repeat(200))
      await rm(`${journalPath()}-wal`, { force: true })
      await rm(`${journalPath()}-shm`, { force: true })

      const { journal, warnings } = open()
      expect(journal.pending()).toEqual([])
      journal.begin(op('op_2'))
      expect(journal.pending().map(row => row.op)).toEqual(['op_2'])
      expect(journal.isAvailable()).toBe(true)
      expect(warnings).toHaveLength(1)
    })

    /** 打开时按 failure 抛出带 SQLite 错误码的错误（库文件本身不动）；failure 为 undefined 时照常打开。 */
    async function failingSqlite() {
      const sqlite = await import('node:sqlite')
      const control: { failure: { errcode: number; message: string } | undefined } = { failure: undefined }
      class FailingOpen extends sqlite.DatabaseSync {
        constructor(path: string) {
          super(path)
          const failure = control.failure
          if (failure === undefined) return
          control.failure = undefined
          this.close()
          throw Object.assign(new Error(failure.message), { code: 'ERR_SQLITE_ERROR', errcode: failure.errcode })
        }
      }
      return { control, loadSqlite: () => ({ ...sqlite, DatabaseSync: FailingOpen }) }
    }

    describe('库文件或附属文件本进程读写不了', () => {
      const sidecars = () => [`${journalPath()}-wal`, `${journalPath()}-shm`]
      const unwritableWarnings = (warnings: string[]) => warnings.filter(w => w.includes('本进程读写不了'))
      afterEach(async () => {
        for (const file of [journalPath(), ...sidecars()]) if (existsSync(file)) await chmod(file, 0o644)
      })

      /** 建一个结构齐全的 WAL 库：一条待完成、global 一行改动、一条使用信号；关掉连接（附属文件随之删掉）。 */
      function seed() {
        const { journal } = open()
        journal.begin(op('op_1'))
        journal.recordChange({ op: 'op_c1', scope: 'global', memoryId: 'mem_a', change: 'content', at: 1 })
        journal.recordUsage({ scope: 'global', memoryId: 'mem_a', kind: 'confirm', key: 'k1', at: 1 })
        journal.close()
        expect(sidecars().some(existsSync)).toBe(false)
      }

      it.skipIf(!canDenyFileWrite)('结构齐全的 WAL 库、主库文件只读：两条打开路径都不打开它，不多出附属文件；改回后记一条读得出', async () => {
        seed()
        await chmod(journalPath(), 0o444)
        const { journal } = open()
        expect(journal.latestChangeSeq()).toBeUndefined()
        expect(journal.readUsage('global', ['mem_a'])).toBeUndefined()
        expect(journal.isAvailable()).toBe(false)
        expect(sidecars().some(existsSync)).toBe(false)

        await chmod(journalPath(), 0o644)
        journal.begin(op('op_2'))
        expect(journal.pending().map(row => row.op)).toEqual(['op_2'])
        expect(journal.changesSince(['global'], 0)!.rows.map(row => row.memoryId)).toEqual(['mem_a'])
      })

      it.skipIf(!canDenyFileWrite)('跳过打开期间库里留着一条待完成：恢复后第一次打开把它销掉，告警写明条数，读待完成得到空', async () => {
        seed()
        await chmod(journalPath(), 0o444)
        const { journal, warnings } = open()
        expect(journal.hasPending()).toBe(false)
        await chmod(journalPath(), 0o644)
        // 写锁内的补做入口先问「有没有待补做」
        expect(journal.hasPending()).toBe(false)
        expect(journal.pending()).toEqual([])
        expect(warnings.filter(w => w.includes('1 条'))).toHaveLength(1)
        const { journal: other } = open()
        expect(other.pending()).toEqual([])
      })

      it.skipIf(!canDenyFileWrite)('跳过打开期间两个范围的改动没记进去：恢复后这两个范围的清理序号等于当前最大序号，并越过了跳过前读到的位置；别的范围不变', async () => {
        seed()
        const { journal } = open()
        journal.recordChange({ op: 'op_c2', scope: 'ws-b', memoryId: 'mem_b', change: 'content', at: 2 })
        const before = journal.changesSince(['global', 'ws-a', 'ws-b'], 0)!
        journal.close()
        await chmod(journalPath(), 0o444)
        journal.recordChange({ op: 'op_c3', scope: 'global', memoryId: 'mem_a', change: 'deleted', at: 3 })
        journal.recordChange({ op: 'op_c4', scope: 'ws-a', memoryId: 'mem_c', change: 'content', at: 4 })
        await chmod(journalPath(), 0o644)

        expect(journal.isAvailable()).toBe(true)
        const after = journal.changesSince(['global', 'ws-a', 'ws-b'], before.latestSeq)!
        expect(after.rows).toEqual([])
        expect(after.prunedThrough).toEqual({ global: after.latestSeq, 'ws-a': after.latestSeq, 'ws-b': before.prunedThrough['ws-b'] })
        // 对话的起点停在跳过前读到的最大序号：清理序号越过它，才会提示「另有改动未列出」
        expect(after.latestSeq).toBeGreaterThan(before.latestSeq)
        journal.recordChange({ op: 'op_c5', scope: 'ws-a', memoryId: 'mem_c', change: 'content', at: 5 })
        expect(journal.changesSince(['ws-a'], after.latestSeq)!.rows.map(row => row.memoryId)).toEqual(['mem_c'])
      })

      it.skipIf(!canDenyFileWrite)('主库文件不可读：不可用，库文件还在；恢复权限后同一个实例重新可用，记一条读得出；原来那条待完成被销掉，变化通知和使用信号还在', async () => {
        seed()
        await chmod(journalPath(), 0o000)
        const { journal, warnings } = open()
        expect(journal.isAvailable()).toBe(false)
        expect(existsSync(journalPath())).toBe(true)

        await chmod(journalPath(), 0o644)
        journal.begin(op('op_2'))
        expect(journal.pending().map(row => row.op)).toEqual(['op_2'])
        expect(warnings.filter(w => w.includes('1 条'))).toHaveLength(1)
        expect(journal.changesSince(['global'], 0)!.rows.map(row => row.memoryId)).toEqual(['mem_a'])
        expect(journal.readUsage('global', ['mem_a'])!.get('mem_a')!.confirms).toBe(1)
      })

      it.skipIf(!canDenyFileWrite)('WAL 模式、缺一张后加的表、主库文件只读：不可用，库文件还在，不多出附属文件；只把主库文件改回可写后重新可用，记一条读得出', async () => {
        seed()
        const { DatabaseSync } = await import('node:sqlite')
        const db = new DatabaseSync(journalPath())
        expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal')
        db.exec('DROP TABLE recent_change_floors')
        db.close()
        expect(sidecars().some(existsSync)).toBe(false)
        await chmod(journalPath(), 0o444)
        const { journal, warnings } = open()
        expect(journal.isAvailable()).toBe(false)
        expect(journal.latestChangeSeq()).toBeUndefined()
        expect(existsSync(journalPath())).toBe(true)
        expect(sidecars().some(existsSync)).toBe(false)

        await chmod(journalPath(), 0o644)
        journal.begin(op('op_2'))
        expect(journal.pending().map(row => row.op)).toEqual(['op_2'])
        expect(warnings.filter(w => w.includes('1 条'))).toHaveLength(1)
        expect(journal.changesSince(['global'], 0)!.rows.map(row => row.memoryId)).toEqual(['mem_a'])
        expect(journal.readUsage('global', ['mem_a'])!.get('mem_a')!.confirms).toBe(1)
      })

      it.skipIf(!canDenyFileWrite)('主库文件可写、一个附属文件只读：不可用，库不动，告警里点名这个附属文件', async () => {
        // 另一个实例开着连接，附属文件一直在
        const { journal: holder } = open()
        holder.begin(op('op_1'))
        const [wal] = sidecars()
        expect(existsSync(wal!)).toBe(true)
        await chmod(wal!, 0o444)
        const { journal, warnings } = open()
        expect(journal.isAvailable()).toBe(false)
        expect(journal.latestChangeSeq()).toBeUndefined()
        expect(unwritableWarnings(warnings)).toHaveLength(1)
        expect(unwritableWarnings(warnings)[0]).toContain(wal)
        expect(holder.pending().map(row => row.op)).toEqual(['op_1'])
      })

      it.skipIf(!canDenyFileWrite)('既读写不了又是垃圾内容：按读写不了处理，不删库、不换新库', async () => {
        const garbage = Buffer.alloc(8192, 'x')
        await mkdir(dirname(journalPath()), { recursive: true })
        await writeFile(journalPath(), garbage)
        await chmod(journalPath(), 0o444)
        const { journal, warnings } = open()
        expect(journal.isAvailable()).toBe(false)
        expect(journal.latestChangeSeq()).toBeUndefined()
        expect((await readFile(journalPath())).equals(garbage)).toBe(true)
        expect(warnings.some(w => w.includes('已换新库'))).toBe(false)
      })

      it.skipIf(!canDenyFileWrite)('同一个原因连续打开失败只告警一次，两条路径交替也只一次；原因变了再告警；锁外路径打开成功之后同一原因再告警一次', async () => {
        const { journal: holder } = open()
        holder.begin(op('op_1'))
        const [wal] = sidecars()
        const { journal, warnings } = open()

        await chmod(journalPath(), 0o444)
        expect(journal.isAvailable()).toBe(false)
        expect(journal.latestChangeSeq()).toBeUndefined()
        expect(journal.hasPending()).toBe(false)
        expect(journal.changesSince(['global'], 0)).toBeUndefined()
        journal.begin(op('op_2'))
        expect(unwritableWarnings(warnings)).toHaveLength(1)

        await chmod(journalPath(), 0o644)
        await chmod(wal!, 0o444)
        expect(journal.latestChangeSeq()).toBeUndefined()
        expect(journal.isAvailable()).toBe(false)
        expect(unwritableWarnings(warnings)).toHaveLength(2)
        expect(unwritableWarnings(warnings)[1]).toContain(wal)

        await chmod(wal!, 0o644)
        expect(journal.latestChangeSeq()).toBe(0)
        journal.close()
        await chmod(wal!, 0o444)
        expect(journal.isAvailable()).toBe(false)
        expect(journal.latestChangeSeq()).toBeUndefined()
        expect(unwritableWarnings(warnings)).toHaveLength(3)

        // 写锁内的打开成功也清空：同一原因再出现，再告警一次
        await chmod(wal!, 0o644)
        expect(journal.isAvailable()).toBe(true)
        journal.close()
        await chmod(wal!, 0o444)
        expect(journal.isAvailable()).toBe(false)
        expect(unwritableWarnings(warnings)).toHaveLength(4)
      })

      it.skipIf(!canDenyFileWrite)('写锁内跳过、权限恢复之后，先读待完成（锁外也会这样问）：回空，不做恢复清理；之后问「有没有待补做」或记一条时才清理', async () => {
        seed()
        await chmod(journalPath(), 0o444)
        const { journal, warnings } = open()
        expect(journal.hasPending()).toBe(false)
        await chmod(journalPath(), 0o644)
        const { journal: other } = open()

        expect(journal.pending()).toEqual([])
        expect(other.pending().map(row => row.op)).toEqual(['op_1'])
        expect(warnings.some(w => w.includes('已作废'))).toBe(false)

        expect(journal.hasPending()).toBe(false)
        expect(other.pending()).toEqual([])
        expect(warnings.filter(w => w.includes('1 条'))).toHaveLength(1)
      })

      it.skipIf(!canDenyAccess)('主库文件可写不可读：按读写不了处理，不删库；恢复后原来的变化通知还在', async () => {
        seed()
        await chmod(journalPath(), 0o200)
        const { journal, warnings } = open()
        expect(journal.isAvailable()).toBe(false)
        expect(journal.latestChangeSeq()).toBeUndefined()
        expect(unwritableWarnings(warnings)).toHaveLength(1)
        await chmod(journalPath(), 0o644)
        expect(journal.changesSince(['global'], 0)!.rows.map(row => row.memoryId)).toEqual(['mem_a'])
      })

      it.skipIf(!canDenyFileWrite)('跳过期间漏记了改动、库里没有待完成行：恢复后清理序号照样提上去', async () => {
        const { journal } = open()
        journal.recordChange({ op: 'op_c1', scope: 'global', memoryId: 'mem_a', change: 'content', at: 1 })
        const before = journal.latestChangeSeq()!
        journal.close()
        await chmod(journalPath(), 0o444)
        journal.recordChange({ op: 'op_c2', scope: 'global', memoryId: 'mem_a', change: 'deleted', at: 2 })
        await chmod(journalPath(), 0o644)
        expect(journal.hasPending()).toBe(false)
        const after = journal.changesSince(['global'], before)!
        expect(after.latestSeq).toBeGreaterThan(before)
        expect(after.prunedThrough.global).toBe(after.latestSeq)
      })

      it.skipIf(!canDenyFileWrite)('恢复清理没做成：这一次不可用、有告警，待完成行原样留着；下一次打开完成清理', async () => {
        const sqlite = await import('node:sqlite')
        const control = { isSettleFailing: false }
        class FailingSettle extends sqlite.DatabaseSync {
          override prepare(sql: string) {
            if (control.isSettleFailing && sql === 'DELETE FROM ops') throw new Error('disk I/O error')
            return super.prepare(sql)
          }
        }
        seed()
        await chmod(journalPath(), 0o444)
        const { journal, warnings } = open({ loadSqlite: () => ({ ...sqlite, DatabaseSync: FailingSettle }) })
        expect(journal.hasPending()).toBe(false)
        await chmod(journalPath(), 0o644)
        const { journal: other } = open()

        control.isSettleFailing = true
        expect(journal.isAvailable()).toBe(false)
        expect(warnings.filter(w => w.includes('清理没做成'))).toHaveLength(1)
        expect(other.pending().map(row => row.op)).toEqual(['op_1'])

        control.isSettleFailing = false
        expect(journal.isAvailable()).toBe(true)
        expect(other.pending()).toEqual([])
        expect(warnings.filter(w => w.includes('1 条'))).toHaveLength(1)
      })

      it.skipIf(!canDenyFileWrite)('只在锁外的打开跳过过一次：恢复后写锁内打开，库里原有的待完成行还在，没有作废告警', async () => {
        seed()
        await chmod(journalPath(), 0o444)
        const { journal, warnings } = open()
        expect(journal.latestChangeSeq()).toBeUndefined()
        expect(unwritableWarnings(warnings)).toHaveLength(1)
        await chmod(journalPath(), 0o644)
        expect(journal.hasPending()).toBe(true)
        expect(journal.pending().map(row => row.op)).toEqual(['op_1'])
        expect(warnings.some(w => w.includes('已作废'))).toBe(false)
      })

      it.skipIf(!canDenyFileWrite)('写锁内的打开因读写不了跳过之后，实例没有放弃：恢复后锁外的读取照常读得出', async () => {
        seed()
        await chmod(journalPath(), 0o000)
        const { journal } = open()
        expect(journal.isAvailable()).toBe(false)
        await chmod(journalPath(), 0o644)
        expect(journal.latestChangeSeq()).toBe(1)
        expect(journal.readUsage('global', ['mem_a'])!.get('mem_a')!.confirms).toBe(1)
      })
    })

    it('路径里有一段是普通文件（路径走不通，不是权限问题）：照原流程放弃，不当成读写不了跳过再试', async () => {
      const blocker = join(dir, 'blocker')
      await writeFile(blocker, 'not a directory')
      const { journal, warnings } = open({ path: join(blocker, 'op-journal.sqlite') })
      expect(journal.isAvailable()).toBe(false)
      expect(journal.latestChangeSeq()).toBeUndefined()
      expect(warnings.some(w => w.includes('本进程读写不了'))).toBe(false)
      expect(warnings.filter(w => w.includes('不再补做记账'))).toHaveLength(1)
    })

    it('其余打开错误（注入一个不属于忙、版本更新、读写不了的错误）：照旧换新库，之后可用', async () => {
      const { journal: first } = open()
      first.begin(op('op_1'))
      first.close()
      const { control, loadSqlite } = await failingSqlite()
      const { journal, warnings } = open({ loadSqlite })
      control.failure = { errcode: 1, message: 'SQL logic error' }
      expect(journal.isAvailable()).toBe(true)
      expect(journal.pending()).toEqual([])
      journal.begin(op('op_2'))
      expect(journal.pending().map(row => row.op)).toEqual(['op_2'])
      expect(warnings.filter(w => w.includes('已换新库'))).toHaveLength(1)
    })

    it('库是更新的版本建的：不用也不动它', async () => {
      const { journal: first } = open()
      first.begin(op('op_1'))
      first.close()
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(journalPath())
      db.exec('PRAGMA user_version = 99')
      db.close()
      const before = await readFile(journalPath())

      const { journal, warnings } = open()
      journal.begin(op('op_2'))
      expect(journal.isAvailable()).toBe(false)
      expect(journal.pending()).toEqual([])
      expect(warnings).toHaveLength(1)
      journal.close()
      expect((await readFile(journalPath())).equals(before)).toBe(true)
    })

    it('一行读不懂（更新的版本写的）：跳过它，别的行照常返回', async () => {
      const { journal } = open()
      journal.begin(op('op_1'))
      journal.begin(op('op_2'))
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(journalPath())
      db.prepare('UPDATE ops SET body = ? WHERE op = ?').run('{broken', 'op_1')
      db.close()
      expect(journal.pending().map(row => row.op)).toEqual(['op_2'])
    })
  })
})
