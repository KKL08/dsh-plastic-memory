import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createForgetTool } from '../../src/tools/forget-tool.ts'
import type { ForgetResult } from '../../src/tools/forget.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import { DREAM_SNAPSHOTS_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { fakeExec } from '../helpers/exec.ts'
import { env, root, SESSION_WS } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 彻底删除之后清记忆梦境快照包里的原文，包此刻读不出、没清成：删除照常算成功，结果里要说一句没清成。真实目录、真拍包。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。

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
const packPath = () => join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update(scopeKey(GLOBAL)).digest('hex'), 'run_1.tgz')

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
  it.fails('结果说记忆梦境的快照包没清成', async () => {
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
  it.fails('结果报只做成一部分', async () => {
    expect((await run()).result).toMatchObject({ ok: true, isPartial: true, memoryIds: ['mem_a'] })
  })
})
