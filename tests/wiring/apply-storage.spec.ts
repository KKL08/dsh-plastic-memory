import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import { hostSession } from '../helpers/host-session.ts'
import { apply, Config } from '../../src/index.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { indexedIds, isIndexPath } from '../helpers/topic-index.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { record } from '../helpers/record.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { encodeMemoryCommand } from '../../src/gui/contract.ts'
import { fireUntilSettled, manualTimers } from '../helpers/manual-timers.ts'
import { openUserTurn } from '../helpers/session-log.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { registerPluginCleanup, mockCtx, makeTmpRoot, sidecarAt } from '../helpers/plugin-host.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/fs-trace.ts')).traceFs(await importOriginal()))

registerPluginCleanup()

/**
 * 侧表落文件：apply 期间 .state/ 不出现。
 */
describe('侧表接线', () => {
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
  function withTools(base: ReturnType<typeof mockCtx>) {
    const defs = new Map<string, ToolDef>()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    return { ctx, defs }
  }
  it('加载期零侧表 I/O：apply 返回时 .state/ 不存在（即使已有记忆文件）', async () => {
    const memoryRoot = await makeTmpRoot()
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    await writeFile(join(memoryRoot, 'global', 'a.md'), encodeRecord(record({ id: 'mem_a' }), {}), 'utf8')
    await apply(withTools(mockCtx()).ctx as never, new Config({ memoryRoot } as never))
    await expect(stat(join(memoryRoot, STATE_DIR))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('memory_search 命中只写 .state/recall-stats.json', async () => {
    const memoryRoot = await makeTmpRoot()
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    await writeFile(join(memoryRoot, 'global', 'a.md'), encodeRecord(record({ id: 'mem_a', content: '斑马 zebra' }), {}), 'utf8')
    const { ctx, defs } = withTools(mockCtx())
    await apply(ctx as never, new Config({ memoryRoot } as never))
    await defs.get('memory_search')!.execute({ query: 'zebra' }, fakeExec())
    expect(await sidecarAt(memoryRoot).recallStats.get('mem_a')).toMatchObject({ recallCount: 1 })
  })
})

/**
 * 写锁的接线：插件实例在接线层建一把写锁，注入文件表、侧表、待决账本。在文件系统边界把某次写入挂住，
 * 再用同一记忆根上另一个写锁实例去拿锁：拿不到（挂上退避计时器）就说明挂住的那次写入在写锁内。
 */
describe('写锁接线', () => {
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }

  /** 另一个写锁实例此刻拿不到锁；返回它的那次 run，用例最后推进计时器让它拿到。 */
  async function expectLockHeld(memoryRoot: string) {
    const timers = manualTimers()
    const probe = createRootLock({ root: memoryRoot, log: { info() {}, warn() {}, error() {} }, timers })
    const probed = probe.run(async () => {})
    await timers.scheduled()
    return () => fireUntilSettled(probed, timers).then(() => probed)
  }

  it('接线层：旧实例卸载时还有没写完的写入，新实例同时写入：每次写入都在写锁内，新旧实例互斥，结果和串行一致', async () => {
    const memoryRoot = await makeTmpRoot()
    const config = new Config({ memoryRoot, governance: { enabled: false, onWrite: false } } as never)
    const cwd = await realpath(await makeTmpRoot())
    const boot = async () => {
      const defs = new Map<string, ToolDef>()
      const ctx = { ...mockCtx(), tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } }, logger: { info() {}, warn() {}, error() {} } }
      await apply(ctx as never, config)
      const save = (name: string) => defs.get('memory_save')!.execute(
        { action: 'create', scope: 'workspace', type: 'preference', name, content: `${name} 的正文`, summary: name, sourceMode: 'user-explicit' },
        fakeExec({ agent: { session: openUserTurn(hostSession(`sess-${name}`, { cwd })), options: {} } } as never)) as Promise<{ kind: string; record?: { id: string } }>
      return { ctx, save }
    }
    // 挂住每一次记忆文件的写入（写临时文件那一步，主题索引和 MEMORY.md 不算），按到达顺序排队；另记下拿写锁时建锁库目录的调用（每次尝试拿锁都会建一次）
    const memoryDir = join(memoryRoot, workspaceDirName(cwd))
    const prefix = `writeFile(${memoryDir}${sep}`
    const lockDir = join(memoryRoot, STATE_DIR, 'lock')
    const arrivals: Array<{ name: string; release: () => void }> = []
    let lockAttempts = 0
    let onLockAttempt: (() => void) | undefined
    let onArrive: (() => void) | undefined
    fsTrace.hold = call => {
      if (call === `mkdir(${lockDir})`) {
        lockAttempts++
        onLockAttempt?.()
      }
      if (!call.startsWith(prefix) || !call.includes('.md.tmp-') || isIndexPath(call.slice('writeFile('.length).split('.tmp-')[0]!)) return undefined
      return new Promise<void>(release => {
        arrivals.push({ name: call.slice(prefix.length).split('.md.tmp-')[0]!, release })
        onArrive?.()
      })
    }
    const nextArrival = async (n: number) => { while (arrivals.length < n) await new Promise<void>(resolve => { onArrive = resolve }) }
    const lockAttemptsReach = async (n: number) => { while (lockAttempts < n) await new Promise<void>(resolve => { onLockAttempt = resolve }) }

    const old = await boot()
    const alpha = old.save('alpha')
    const beta = old.save('beta')
    // 先到文件表的那次写入挂在锁里，另一次排在它后面，卸载时都还没写完
    await nextArrival(1)
    const first = arrivals[0]!.name
    expect(['alpha', 'beta']).toContain(first)
    const probes = [await expectLockHeld(memoryRoot)]

    await old.ctx.dispose()
    const fresh = await boot()
    const attemptsBefore = lockAttempts
    const gamma = fresh.save('gamma')
    // 新实例拿锁撞上旧实例正持着的锁、退避后又试了一次；这期间它的写入没有落盘
    await lockAttemptsReach(attemptsBefore + 2)
    expect(lockAttempts - attemptsBefore).toBeGreaterThanOrEqual(2)
    expect(arrivals.map(a => a.name)).toEqual([first])

    for (let n = 1; n <= 3; n++) {
      await nextArrival(n)
      if (n > 1) probes.push(await expectLockHeld(memoryRoot))
      arrivals[n - 1]!.release()
    }
    const saved = await Promise.all([alpha, beta, gamma])
    expect(saved.map(r => r.kind)).toEqual(['saved', 'saved', 'saved'])
    expect(arrivals.map(a => a.name).sort()).toEqual(['alpha', 'beta', 'gamma'])
    fsTrace.hold = undefined
    for (const probe of probes) await probe()

    const files = (await readdir(memoryDir)).sort()
    expect(files).toEqual([WORKSPACE_MARKER, 'alpha.md', 'beta.md', 'gamma.md'])
    // 维护一次，索引收敛到磁盘上的三条
    await new FileTable({ root: memoryRoot, stats: new SidecarStore({ root: memoryRoot, schemas: sidecarSchemas }).recallStats }).maintain([memoryDir])
    expect((await indexedIds(memoryDir)).sort()).toEqual(saved.map(r => r.record!.id).sort())
  })

  it('接线层：界面裁决命令认领之后整段在写锁内', async () => {
    const memoryRoot = await makeTmpRoot()
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ kind: string; text?: string }> }> = []
    const ctx = mockCtx({ commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const { entry } = await new PendingDecisionsStore(sidecarAt(memoryRoot).pending).upsert({ kind: 'overflow', memoryIds: [], summary: '超出上限', fingerprint: '1' }, 1)
    // 认领文件建好之后，裁决段里第一次读这条待决项时挂住
    const pendingDir = join(memoryRoot, STATE_DIR, 'pending')
    let isClaimed = false
    let release!: () => void
    let markHeld!: () => void
    const held = new Promise<void>(resolve => { markHeld = resolve })
    fsTrace.hold = call => {
      if (call.startsWith(`writeFile(${join(pendingDir, `${entry.id}.claim`)}`)) isClaimed = true
      else if (isClaimed && call === `readFile(${join(pendingDir, `${entry.id}.json`)})`) {
        fsTrace.hold = undefined
        markHeld()
        return new Promise<void>(resolve => { release = resolve })
      }
      return undefined
    }
    const agent = { session: { header: { id: 'sess-x' }, seq: 1 } }
    const ran = defs[0]!.handler({ rawInput: encodeMemoryCommand({ cmd: 'dismiss-overflow', decisionId: entry.id }).slice('/memory'.length), agent })
    await held
    const probe = await expectLockHeld(memoryRoot)
    release()
    expect(JSON.parse((await ran).text!)).toMatchObject({ ok: true, cmd: 'dismiss-overflow', decisionId: entry.id })
    await probe()
  })
})
