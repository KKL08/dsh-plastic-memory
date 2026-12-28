import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_WS, env as openEnv, ok, root } from '../helpers/gui-command-env.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { breakDirectory, clearReadFaults } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'

// 项目的记忆目录是用户自己起名的链接。用户把一条提升候选定为「留在本项目」之后链接断了，单独体检这个项目：
// 结论要留着，链接恢复后照样能撤销。真实的命令、账本文件和记忆目录。

let outside: string
beforeEach(async () => {
  outside = await mkdtemp(join(tmpdir(), 'pm-keep-local-'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  await clearReadFaults()
  await rm(outside, { recursive: true, force: true })
})

/** 新开一个进程那样：各有各的记忆表，盘上的东西是同一份。 */
const env = () => openEnv({ llm: { complete: async () => '{"findings":[]}' } })
const IN_WS = { kind: 'workspace', workspacePath: SESSION_WS } as const

async function keptLocal() {
  const e = env()
  await e.store.create(record({ id: 'mem_c', name: '戊', scope: 'workspace', workspacePath: SESSION_WS, globalCandidate: true }))
  const link = await linkProjectOutside(root, outside, SESSION_WS, 'my-project')
  ok(await e.run({ cmd: 'scan', workspacePath: SESSION_WS }))
  const [open] = await e.decisions.list()
  ok(await e.run({ cmd: 'keep-local', decisionId: open!.id }))
  return { e, link, decisionId: open!.id }
}

it.each([['同一个进程里认出过它', false], ['进程刚启动、还没认出过它', true]])('链接断着的时候体检（%s）：结论还在，恢复后能撤销', async (_name, isRestarted) => {
  const { e: before, link, decisionId } = await keptLocal()
  const fault = await breakDirectory(link)
  const e = isRestarted ? env() : before
  ok(await e.run({ cmd: 'scan', workspacePath: SESSION_WS }))
  expect((await e.decisions.listSettled()).map(d => [d.id, d.settled?.verdict])).toEqual([[decisionId, 'keep-local']])
  await fault.restore()
  expect(ok(await e.run({ cmd: 'undo', decisionId })).memoryIds).toEqual(['mem_c'])
  expect((await e.store.get('mem_c', IN_WS))?.globalCandidate).toBe(true)
})

it.each([['清空了', ''], ['删掉了', undefined]])('改过名的目录认出过之后，标记被%s：体检时结论留着，标记放回后能撤销', async (_name, damaged) => {
  const e = env()
  await e.store.create(record({ id: 'mem_c', name: '戊', scope: 'workspace', workspacePath: SESSION_WS, globalCandidate: true }))
  const [renamed, away] = [join(root, 'my-project'), join(outside, 'away')]
  await rename(join(root, workspaceDirName(SESSION_WS)), renamed)
  // 改名目录一时不在，这期间存的新记忆落在另建的标准目录里
  await rename(renamed, away)
  await e.store.create(record({ id: 'mem_new', name: '己', scope: 'workspace', workspacePath: SESSION_WS }))
  await rename(away, renamed)
  ok(await e.run({ cmd: 'scan', workspacePath: SESSION_WS }))
  const [open] = await e.decisions.list()
  ok(await e.run({ cmd: 'keep-local', decisionId: open!.id }))

  const marker = join(renamed, WORKSPACE_MARKER)
  const text = await readFile(marker, 'utf8')
  await (damaged === undefined ? rm(marker) : writeFile(marker, damaged))
  ok(await e.run({ cmd: 'scan', workspacePath: SESSION_WS }))
  expect((await e.decisions.listSettled()).map(d => [d.id, d.settled?.verdict])).toEqual([[open!.id, 'keep-local']])
  await writeFile(marker, text)
  expect(ok(await e.run({ cmd: 'undo', decisionId: open!.id })).memoryIds).toEqual(['mem_c'])
})

it('项目的目录认得出、根下另有一条不相干的断链：记忆确实不在了，结论照常去掉', async () => {
  const { decisionId } = await keptLocal()
  await symlink(join(outside, 'nowhere'), join(root, 'stray'))
  const e = env()
  expect((await e.decisions.listSettled()).map(d => d.id)).toEqual([decisionId])
  await e.store.softDelete({ id: 'mem_c', workspacePath: SESSION_WS }, { at: IN_WS })
  ok(await e.run({ cmd: 'scan', workspacePath: SESSION_WS }))
  expect(await e.decisions.listSettled()).toEqual([])
})
