import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { agentsMdPath } from '../../src/hosts/dsh/data-dir.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { WriteSection } from '../../src/storage/write-section.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { setup } from '../helpers/plugin-setup.ts'
import { posixPath } from '../helpers/posix-path.ts'
import { record } from '../helpers/record.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))

// 记忆文件、侧表、待处理、体检记录、梦境开关、视图、AGENTS.md 的写入都要在同一把写锁里。
// 从外面看互斥分不出「同一把」和「各自一把」：后者落到同一个锁库，照样互斥，只是段内再进会死等、多步操作中间能被插进来。
// 所以在写文件的那一刻看持着哪几层锁。

registerPluginCleanup()

/** 一次写文件：路径相对记忆根，held 是那一刻由外到里持着的锁。 */
interface Write { path: string; held: readonly WriteSection[] }

const holding = new AsyncLocalStorage<readonly WriteSection[]>()
const writes: Write[] = []

beforeEach(() => {
  writes.length = 0
  const run = WriteSection.prototype.run
  vi.spyOn(WriteSection.prototype, 'run').mockImplementation(function <T>(this: WriteSection, fn: () => Promise<T>) {
    return run.call(this, () => holding.run([...holding.getStore() ?? [], this], fn)) as Promise<T>
  })
})
afterEach(() => { vi.restoreAllMocks() })

it('存记忆、改设置、体检、裁决、重写视图、写 AGENTS.md：每次写文件都持着同一把写锁，读改写分几步的操作整段在锁里', async () => {
  const t = await setup({ governance: { toolLoading: 'eager' } }, { agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) } })
  const workspacePath = t.session.header.cwd!
  const projectDir = workspaceDirName(workspacePath)
  await mkdir(join(t.memoryRoot, projectDir), { recursive: true })
  await writeFile(join(t.memoryRoot, projectDir, WORKSPACE_MARKER), `${workspacePath}\n`)
  await writeFile(join(t.memoryRoot, projectDir, 'mem_candidate.md'), encodeRecord(record({ id: 'mem_candidate', scope: 'workspace', workspacePath, globalCandidate: true }), {}), 'utf8')

  fsTrace.hold = (call) => {
    const [, op, target] = /^(\w+)\((.*)\)$/s.exec(call)!
    // 写入都是先写临时文件再改名（新建用硬链接）；认领文件靠排他创建占住，本来就不在锁里建
    if (['rename', 'link'].includes(op!) && !target!.includes('.claim')) writes.push({ path: posixPath(relative(t.memoryRoot, target!)), held: holding.getStore() ?? [] })
    return undefined
  }
  /** 写过这类文件的各次写入，持着几层锁。 */
  const depths = (prefix: string) => writes.filter(w => w.path.startsWith(prefix)).map(w => w.held.length)
  const isInOuterSection = (n: number) => n >= 2
  const command = async (name: string, args: object = {}) => {
    expect((await t.command(`/memory ${name} ${JSON.stringify(args)}`)).body).toMatchObject({ ok: true })
  }
  const saved = await t.save({ name: '回答风格', type: 'preference', content: '回答先给结论。' })
  await command('set-auto-checkup', { scope: { kind: 'all' }, frequency: 7 })
  await command('set-dreams', { scope: { kind: 'all' }, enabled: true })
  await command('scan', { workspacePath })
  // 体检把提升候选挂进待处理：认领之后先读账本再定写什么，侧表写入自己的那一层之外，整段还包着一层
  expect(depths('.state/pending/').every(isInOuterSection)).toBe(true)
  expect(depths('.state/pending/')).not.toEqual([])
  await command('keep-local-memory', { memoryId: 'mem_candidate', layer: { kind: 'workspace', workspacePath } })
  expect(await t.tool('memory_promote').execute({ ids: [saved.record!.id], target: 'agents-md' }, t.exec)).toMatchObject({ promoted: [{ id: saved.record!.id }] })
  await command('refresh-views')
  fsTrace.hold = undefined

  expect(depths(`${projectDir}/`)).not.toEqual([])
  expect(depths('.state/auto-checkups/')).not.toEqual([])
  expect(depths('.state/gui/')).not.toEqual([])
  expect(depths(posixPath(relative(t.memoryRoot, agentsMdPath())))).not.toEqual([])
  // 同样先读再写的开关和体检记录
  expect(depths('.state/dreams/').some(isInOuterSection)).toBe(true)
  expect(depths('.state/checkups/').some(isInOuterSection)).toBe(true)

  expect(writes.filter(w => w.held.length === 0).map(w => w.path)).toEqual([])
  expect(new Set(writes.flatMap(w => w.held)).size).toBe(1)
})
