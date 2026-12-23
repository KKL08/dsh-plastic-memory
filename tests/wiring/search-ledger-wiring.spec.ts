import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { apply, Config } from '../../src/index.ts'
import type { executeSearch } from '../../src/tools/search.ts'
import { fakeExec } from '../helpers/exec.ts'
import { readUserTurn, USER_TURN_BOUNDARY } from '../helpers/session-log.ts'
import { removeTree } from '../helpers/remove-tree.ts'

const dirs: string[] = []
afterEach(async () => { for (const d of dirs.splice(0)) removeTree(d) })

it('成功压缩只清本会话账本，失败压缩和单独裁剪保留账本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'search-ledger-'))
  dirs.push(root)
  const tools = new Map<string, { execute(args: unknown, exec: ToolRunContext): Promise<unknown> }>()
  const events = new Map<string, (...args: unknown[]) => unknown>()
  await apply({
    tools: { register: (def: { name: string; execute(args: unknown, exec: ToolRunContext): Promise<unknown> }) => { tools.set(def.name, def); return () => {} } },
    on: (name: string, fn: (...args: unknown[]) => unknown) => { events.set(name, fn); return () => {} },
    get: (name: string) => name === 'sessionQuery' ? { readSession: readUserTurn } : name === 'sessionProjections' ? { stateOf: () => USER_TURN_BOUNDARY } : undefined,
    inject: () => () => {}, effect: () => () => {}, logger: { info() {}, warn() {}, error() {} },
  } as never, new Config({ memoryRoot: root } as never))
  const parent = { header: { id: 'parent', cwd: root }, seq: 3, requestHeader: () => undefined }
  const child = { header: { id: 'child', cwd: root }, seq: 3, requestHeader: () => undefined }
  const exec = (session: object) => fakeExec({ agent: { session, options: { provider: 'p', model: 'm' } } as ToolRunContext['agent'] })
  const saved = await tools.get('memory_save')!.execute({ action: 'create', name: '部署规则', summary: '部署要求', content: '部署前先验证', type: 'knowledge', scope: 'workspace', sourceMode: 'user-explicit', tags: [], force: true }, exec(parent)) as { kind: string }
  expect(saved.kind).toBe('saved')
  const search = async (session: object) => (await tools.get('memory_search')!.execute({ query: '部署', source: 'memory' }, exec(session)) as Awaited<ReturnType<typeof executeSearch>>).hits[0]!.content
  expect(await search(parent)).toBe('部署前先验证')
  expect(await search(child)).toBe('部署前先验证')
  const note = '本会话前面已给过全文，内容未变；要再看，query 填这条的 id、source 传 memory。'
  expect(await search(parent)).toBe(note)
  events.get('session/event')!(parent, { type: 'compaction/prune', data: {} })
  expect(await search(parent)).toBe(note)
  events.get('session/event')!(parent, { type: 'compaction/end', data: { error: 'failed' } })
  expect(await search(parent)).toBe(note)
  events.get('session/event')!(parent, { type: 'compaction/end', time: 1000, data: {} })
  expect(await search(parent)).toBe('部署前先验证')
  expect(await search(child)).toBe(note)
})
