import { describe, expect, it, vi } from 'vitest'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { runCheckup } from '../../src/gui/checkup-run.ts'
import { checkupKey } from '../../src/gui/contract.ts'
import type { ViewWriter } from '../../src/gui/view-writer.ts'
import { record } from '../helpers/record.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { NOW, OTHER_WS, SESSION_WS, env, err, ok, registry, root } from '../helpers/gui-command-env.ts'

// 手动体检碰上插件卸载（停用或重载）：真实命令处理器、真实临时目录（FileTable + .state 侧表 + 视图文件），
// 只把宿主那一侧（模型、借来的会话）换成桩。时序靠可控的 promise，不靠计时等待。

const GLOBAL = { kind: 'global' as const }
const UNLOADED = '插件已停用或重载'

/** 同一个记忆根上的另一个宿主进程：看认领是不是放掉了。 */
const otherProcess = (e: ReturnType<typeof env>) => new SidecarStore({ root, schemas: sidecarSchemas, now: () => e.clock.now }).checkups

const unload = (controller: AbortController) => { controller.abort(new DOMException('plugin unloaded', 'AbortError')) }

/**
 * 可控的模型：记下每次调用和它收到的取消信号；gate 开了才回，回的时候不理会取消（不守契约的模型）。
 * 给了 failure 就在 gate 开了之后抛它（模型回失败）。
 */
function gatedLlm(findings: object[], failure?: Error) {
  const signals: Array<AbortSignal | undefined> = []
  let open!: () => void
  const gate = new Promise<void>(resolve => { open = resolve })
  let onCall!: () => void
  const called = new Promise<void>(resolve => { onCall = resolve })
  const llm: SemanticLlm = {
    complete: async (_input, signal) => {
      signals.push(signal)
      onCall()
      await gate
      if (failure !== undefined) throw failure
      return JSON.stringify({ findings })
    },
  }
  return { llm, signals, called, open }
}

async function seedGlobalConflict(e: ReturnType<typeof env>) {
  await e.store.create(record({ id: 'mem_a', name: '甲', content: '用 pnpm' }))
  await e.store.create(record({ id: 'mem_b', name: '乙', content: '用 npm' }))
}
const conflictAB = { type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: '包管理器矛盾', suggestedAction: '裁决' }

describe('手动体检：插件卸载', () => {
  it('进入模型后卸载：模型收到的信号已取消；模型照常回一条冲突，账本、完成记录都没有新增，认领放掉，命令回失败并说明插件已停用或重载', async () => {
    const controller = new AbortController()
    const m = gatedLlm([conflictAB])
    const e = env({ llm: m.llm, signal: controller.signal })
    await seedGlobalConflict(e)
    const running = e.run({ cmd: 'scan', layer: GLOBAL })
    await m.called
    unload(controller)
    expect(m.signals[0]?.aborted).toBe(true)
    m.open()
    expect(err(await running)).toMatchObject({ code: 'failed', detail: expect.stringContaining(UNLOADED) })
    expect(await e.decisions.list()).toEqual([])
    expect(await e.checkups.list()).toEqual([])
    expect(await otherProcess(e).isClaimed(checkupKey(GLOBAL))).toBe(false)
  })

  it('卸载后模型回失败：同样不挂账、不写完成记录，认领放掉，命令回失败并说明插件已停用或重载', async () => {
    const controller = new AbortController()
    const m = gatedLlm([conflictAB], new Error('host connection closed'))
    const e = env({ llm: m.llm, signal: controller.signal })
    await seedGlobalConflict(e)
    const running = e.run({ cmd: 'scan', layer: GLOBAL })
    await m.called
    unload(controller)
    m.open()
    expect(err(await running)).toMatchObject({ code: 'failed', detail: expect.stringContaining(UNLOADED) })
    expect(await e.decisions.list()).toEqual([])
    expect(await e.checkups.list()).toEqual([])
    expect(await otherProcess(e).isClaimed(checkupKey(GLOBAL))).toBe(false)
  })

  describe.each([
    { stage: '取模型时卸载', isUnloadedEarly: false },
    { stage: '命令到达前已经卸载', isUnloadedEarly: true },
  ])('准备阶段：$stage', ({ isUnloadedEarly }) => {
    it('不认领、不调用模型，命令回失败并说明插件已停用或重载', async () => {
      const controller = new AbortController()
      if (isUnloadedEarly) unload(controller)
      let calls = 0
      const llm: SemanticLlm = { complete: async () => { calls++; return JSON.stringify({ findings: [conflictAB] }) } }
      // 认领到、放掉时都会重写体检视图（进行中）：一次都没有就是没认领
      let claimChanges = 0
      const e = env({
        signal: controller.signal,
        resolveCheckupLlm: async () => {
          if (!isUnloadedEarly) unload(controller)
          return { llm, isSelected: false, fellBack: false }
        },
        wrapViews: w => ({
          request: views => w.request(views), rewriteAll: () => w.rewriteAll(), collectViews: () => w.collectViews(),
          requestCheckups: () => { claimChanges++; return w.requestCheckups() },
        }),
      })
      await seedGlobalConflict(e)
      expect(err(await e.run({ cmd: 'scan', layer: GLOBAL }))).toMatchObject({ code: 'failed', detail: expect.stringContaining(UNLOADED) })
      expect(calls).toBe(0)
      expect(claimChanges).toBe(0)
      expect(await e.decisions.list()).toEqual([])
      expect(await e.checkups.list()).toEqual([])
    })
  })

  it('多批时第一批在途卸载：不发第二批', async () => {
    // 先用同样规模的数据确认不卸载时确实分了批，回归失败不能由无效夹具造成
    for (const isUnloaded of [false, true]) {
      const controller = new AbortController()
      const m = gatedLlm([])
      const e = env({ llm: m.llm, signal: controller.signal })
      // 每轮换一个项目、换一份内容：批结果缓存按内容记，同样的内容第二轮不会再调模型
      const workspacePath = isUnloaded ? OTHER_WS : SESSION_WS
      for (let i = 0; i < 6; i++) {
        await e.store.create(record({ id: `mem_big${i}`, name: `大${i}`, content: `${workspacePath}${'记'.repeat(10_000)}`, scope: 'workspace', workspacePath }))
      }
      const running = e.run({ cmd: 'scan', workspacePath })
      await m.called
      if (isUnloaded) unload(controller)
      m.open()
      const result = await running
      if (isUnloaded) {
        expect(err(result)).toMatchObject({ code: 'failed', detail: expect.stringContaining(UNLOADED) })
        expect(m.signals).toHaveLength(1)
      } else {
        expect(ok(result).semanticBatches).toBeGreaterThan(1)
      }
    }
  })
})

describe('手动体检：照常做完或回 busy 的情形', () => {
  it('不卸载、正常跑完：冲突进账本，写完成记录和最近一次结果，认领放掉', async () => {
    const controller = new AbortController()
    const m = gatedLlm([conflictAB])
    m.open()
    const e = env({ llm: m.llm, signal: controller.signal })
    await seedGlobalConflict(e)
    ok(await e.run({ cmd: 'scan', layer: GLOBAL }))
    expect((await e.decisions.list()).map(d => d.memoryIds)).toEqual([['mem_a', 'mem_b']])
    const rec = (await e.checkups.list()).find(r => r.id === checkupKey(GLOBAL))
    expect(rec?.completed).toMatchObject({ by: 'manual' })
    expect(rec?.lastResult).toMatchObject({ by: 'manual', added: { pending: 1 } })
    expect(await otherProcess(e).isClaimed(checkupKey(GLOBAL))).toBe(false)
  })

  it('认领中途被别的进程接手：仍回 busy「被别的进程接手」', async () => {
    const beats: Array<() => void> = []
    const heartbeat = (callback: () => void) => { beats.push(callback); return () => {} }
    const controller = new AbortController()
    const m = gatedLlm([conflictAB])
    const infos: string[] = []
    const e = env({ llm: m.llm, signal: controller.signal, heartbeat, log: { info: (msg: string) => { infos.push(msg) }, warn() {}, error() {} } })
    await seedGlobalConflict(e)
    const running = e.run({ cmd: 'scan', layer: GLOBAL })
    await m.called
    // 别的进程把它当残留清掉、接手了；心跳发现认领丢了
    const claimDir = join(root, STATE_DIR, 'checkups')
    const claims = (await readdir(claimDir)).filter(name => name.endsWith('.claim'))
    expect(claims).toHaveLength(1)
    await rm(join(claimDir, claims[0]!))
    const taker = await otherProcess(e).claimRefreshable(checkupKey(GLOBAL))
    expect(taker).toBeDefined()
    beats[0]!()
    await vi.waitFor(() => { expect(infos.some(msg => msg.includes('被别的进程接手'))).toBe(true) })
    m.open()
    expect(err(await running)).toMatchObject({ code: 'busy', detail: expect.stringContaining('被别的进程接手') })
    expect(await e.decisions.list()).toEqual([])
    expect(await e.cache.list()).toEqual([])
    expect(await e.checkups.list()).toEqual([])
    // 接手者的认领没被旧持有者删掉
    expect(await otherProcess(e).isClaimed(checkupKey(GLOBAL))).toBe(true)
    await taker!.release()
  })

  it('核心提交之后才卸载：算做完，完成记录在，不写最近一次结果', async () => {
    const controller = new AbortController()
    const m = gatedLlm([conflictAB])
    m.open()
    let isArmed = false
    const e = env({
      llm: m.llm, signal: controller.signal,
      // 体检提交之后立刻重写视图：在这里卸载
      wrapViews: w => ({
        request: views => w.request(views), collectViews: () => w.collectViews(), requestCheckups: () => w.requestCheckups(),
        rewriteAll: () => { if (isArmed) unload(controller); return w.rewriteAll() },
      }),
    })
    await seedGlobalConflict(e)
    isArmed = true
    ok(await e.run({ cmd: 'scan', layer: GLOBAL }))
    expect(controller.signal.aborted).toBe(true)
    const rec = (await e.checkups.list()).find(r => r.id === checkupKey(GLOBAL))
    expect(rec?.completed).toMatchObject({ by: 'manual' })
    expect(rec?.lastResult).toBeUndefined()
    expect(await otherProcess(e).isClaimed(checkupKey(GLOBAL))).toBe(false)
  })
})

describe('自动体检：认领前已取消', () => {
  it('调度器传来的信号在认领前已取消：不认领、不调用模型、不再确认是否到期，算取消', async () => {
    let writer!: ViewWriter
    const e = env({ wrapViews: w => { writer = w; return w } })
    await seedGlobalConflict(e)
    let calls = 0
    const llm: SemanticLlm = { complete: async () => { calls++; return JSON.stringify({ findings: [conflictAB] }) } }
    let claimChanges = 0
    let confirms = 0
    const controller = new AbortController()
    unload(controller)
    const r = await runCheckup({
      target: GLOBAL, by: 'auto', llm, signal: controller.signal,
      confirmHeld: async () => { confirms++; return true },
    }, {
      scan: { store: e.store, registry, decisions: e.decisions, cache: e.cache, ignores: new AdviceIgnoreStore(e.sidecar.adviceIgnores), instructions: noInstructions },
      checkups: e.checkups, views: writer,
      interval: () => () => {},
      onClaimChanged: () => { claimChanges++ },
      now: () => NOW, log: { info() {}, warn() {}, error() {} },
    })
    expect(r).toEqual({ kind: 'cancelled' })
    expect([calls, claimChanges, confirms]).toEqual([0, 0, 0])
    expect(await e.checkups.list()).toEqual([])
  })
})
