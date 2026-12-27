import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { runSavePipeline } from '../../src/pipeline.ts'
import { layerOf } from '../../src/storage/history.ts'
import { SNAPSHOTS_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { NOW, SESSION_WS, env, ok, registry, root } from '../helpers/gui-command-env.ts'
import { breakMidway, clearReadFaults, failRead } from '../helpers/read-faults.ts'
import { candidate, record } from '../helpers/record.ts'

// 撤销模型按对话做的一次状态变化：正文写回之后，收尾要再读一次改前快照。这一次读不出时说不准恢复算不算数，
// 改前那一版历史（连同当时写下的原因）要留着。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(clearReadFaults)

/** 模型把一条记忆改成新状态，再在记忆页撤销；isBroken：正文写回之后改前快照读取失败。 */
async function undone(isBroken: boolean) {
  const e = env()
  await e.store.create(record({ id: 'mem_s', name: '名-mem_s', content: '第一版', scope: 'workspace', workspacePath: SESSION_WS }))
  const saved = await runSavePipeline(
    candidate({ scope: 'workspace', force: true, action: 'update', change: 'state-change', id: 'mem_s', name: '名-mem_s', content: '第二版', reason: '换了做法' }),
    { store: e.store, registry, workspacePath: SESSION_WS, session: { id: 'sess-1', lastSeq: 1 }, snapshots: e.snapshots, decisions: e.decisions, callId: 'call-1', now: () => NOW },
  )
  expect(saved.kind).toBe('updated')
  const found = (await e.store.locate('mem_s', { workspacePath: SESSION_WS }))!
  const versions = async () => (await e.store.history.list(layerOf(found), 'mem_s')).versions.map(v => v.record.content)
  expect(await versions()).toEqual(['第一版'])
  const entry = (await e.decisions.listSettled()).find(d => d.kind === 'rewrite' || d.kind === 'supersede')!
  const [snapshot] = await e.snapshots.list()
  const midway = isBroken
    ? breakMidway({ written: path => path === found.filePath }, () => failRead(join(root, STATE_DIR, SNAPSHOTS_DIR, `${snapshot!.id}.json`), Infinity))
    : undefined
  ok(await e.run({ cmd: 'undo', decisionId: entry.id }))
  expect(midway?.isBroken()).toBe(isBroken ? true : undefined)
  await clearReadFaults()
  return { content: (await e.store.get('mem_s', { workspacePath: SESSION_WS }))?.content, versions: await versions() }
}

describe('撤销模型做的一次状态变化', () => {
  it('收尾读得出快照：正文回到改前，改前那一版历史撤掉', async () => {
    expect(await undone(false)).toEqual({ content: '第一版', versions: [] })
  })

  it('收尾读不出快照：正文回到改前，改前那一版历史留着', async () => {
    expect(await undone(true)).toEqual({ content: '第一版', versions: ['第一版'] })
  })
})
