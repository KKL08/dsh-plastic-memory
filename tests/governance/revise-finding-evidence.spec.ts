import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { MemoryStore } from '../../src/store.ts'
import type { AdviceIgnore, MemorySnapshot, PendingDecision, ScanCacheEntry } from '../../src/governance/schema.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { locateCopy, readCopyEvidenceForDeletion } from '../../src/tools/workspace-gate.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { DREAMS_DEFAULTS } from '../../src/governance/dreams-gate.ts'
import { tierConclusion } from '../../src/governance/dreams-tiers.ts'
import { resolveFindingsStep } from '../../src/tools/dreams-tiers.ts'
import { runDreams } from '../../src/tools/dreams-run.ts'
import type { SessionLog } from '../../src/session-log.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { scopeOfLedger } from '../../src/scope.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { record } from '../helpers/record.ts'

// 条目原子落盘后才改变真实成员文件；权限失败只注入文件系统边界。
const hook = vi.hoisted(() => ({ afterWrite: undefined as undefined | (() => Promise<void>), pendingPath: '', unreadFile: '', unreadDir: '' }))
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  const denied = () => Object.assign(new Error('读取被拒绝'), { code: 'EACCES' })
  return { ...fs,
    rename: async (...args: Parameters<typeof fs.rename>) => {
      await fs.rename(...args)
      if (String(args[1]) === hook.pendingPath) {
        const after = hook.afterWrite
        hook.afterWrite = undefined
        await after?.()
      }
    },
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]) === hook.unreadFile) throw denied()
      return fs.readFile(...args)
    },
    readdir: async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === hook.unreadDir) throw denied()
      return fs.readdir(...args)
    },
  }
})
const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL = { kind: 'global' } as const
let root: string
let sidecar: SidecarStore<MemorySnapshot, PendingDecision, ScanCacheEntry, AdviceIgnore>
let store: MemoryStore
let decisions: PendingDecisionsStore
let file: string
let original: string
const entry = { id: 'pd_x', memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '原说明', firstSeenAt: 1 }
const read = (id: string) => locateCopy(store, id, GLOBAL)
const evidence = (id: string, workspace: string | undefined) => readCopyEvidenceForDeletion(store, scopeOfLedger(workspace!), id)
const revise = (current: PendingDecision) => ({ ...current, summary: '核实后的说明' })
let warnings: string[]
const warn = (message: string) => { warnings.push(message) }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-revise-evidence-'))
  sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  store = new MemoryStore(new FileTable({ root: join(root, 'memory'), stats: sidecar.recallStats, log: quiet }), quiet, sidecar.recallStats)
  decisions = new PendingDecisionsStore(sidecar.pending)
  await store.create(record({ id: 'mem_a' }))
  await store.create(record({ id: 'mem_b' }))
  file = (await store.locate('mem_a', GLOBAL))!.filePath
  original = await readFile(file, 'utf8')
  await sidecar.pending.put(entry.id, entry)
  hook.pendingPath = join(root, STATE_DIR, 'pending', 'pd_x.json')
  warnings = []
})
afterEach(async () => {
  hook.afterWrite = undefined
  hook.unreadFile = ''
  hook.unreadDir = ''
  await rm(root, { recursive: true, force: true })
})

it.each(['空文件', '坏 frontmatter', '文件拒读', '目录拒读', '取证抛错'] as const)('写后成员出现%s时保留改写、返回 written 并告警，恢复后仍在用', async kind => {
  hook.afterWrite = async () => {
    if (kind === '文件拒读') hook.unreadFile = file
    else if (kind === '目录拒读') hook.unreadDir = dirname(file)
    else await writeFile(file, kind === '坏 frontmatter' ? original.replace(/^---\n/, '---\n: : [broken\n') : '')
  }
  const calls: string[] = []
  const result = await decisions.reviseFinding(entry.id, revise, read, async (id, workspace) => {
    calls.push(`${id}@${workspace}`)
    if (kind === '取证抛错') await readFile(join(root, 'missing-evidence'), 'utf8')
    return evidence(id, workspace)
  }, warn)
  expect.soft(result).toBe('written')
  expect.soft(await sidecar.pending.get(entry.id)).toEqual({ ...entry, summary: '核实后的说明' })
  expect.soft(warnings).toHaveLength(1)
  expect.soft(calls).toContain('mem_a@global')
  hook.unreadFile = ''
  hook.unreadDir = ''
  await writeFile(file, original)
  expect((await read('mem_a'))?.status).toBe('active')
})

it.each(['已删', '不在用'] as const)('写后严格证据确认成员%s时删除条目并返回 gone', async kind => {
  hook.afterWrite = () => kind === '已删' ? rm(file) : writeFile(file, original.replace('status: active', 'status: deleted'))
  const calls: string[] = []
  const result = await decisions.reviseFinding(entry.id, revise, read, async (id, workspace) => {
    const found = await evidence(id, workspace)
    calls.push(found.kind === 'found' ? found.record.status : found.kind)
    return found
  }, warn)
  expect(result).toBe('gone')
  expect(await sidecar.pending.get(entry.id)).toBeUndefined()
  expect(calls).toEqual([kind === '已删' ? 'absent' : 'deleted'])
  expect(warnings).toEqual([])
})

it('复读时读不出但严格取证时成员已恢复在用，保留改写且不告警', async () => {
  hook.afterWrite = () => writeFile(file, '')
  expect(await decisions.reviseFinding(entry.id, revise, read, async (id, workspace) => {
    await writeFile(file, original)
    return evidence(id, workspace)
  }, warn)).toBe('written')
  expect(await sidecar.pending.get(entry.id)).toEqual({ ...entry, summary: '核实后的说明' })
  expect(warnings).toEqual([])
})

it('一个成员读不全但另一成员确认已删时仍删除条目', async () => {
  const other = (await store.locate('mem_b', GLOBAL))!.filePath
  // 两份成员在不同作用域，读不全的一份不能遮住另一份的删除证据。
  await store.create(record({ id: 'mem_b', scope: 'workspace', workspacePath: '/project' }))
  const projectFile = (await store.locate('mem_b', { kind: 'workspace', workspacePath: '/project' }))!.filePath
  await rm(other)
  await sidecar.pending.put(entry.id, { ...entry, workspaces: ['global', '/project'] })
  hook.afterWrite = async () => { await writeFile(file, ''); await rm(projectFile) }
  const readMember = (id: string) => locateCopy(store, id, scopeOfLedger(id === 'mem_a' ? 'global' : '/project'))
  const calls: string[] = []
  expect(await decisions.reviseFinding(entry.id, revise, readMember, async (id, workspace) => {
    calls.push(`${id}@${workspace}`)
    return evidence(id, workspace)
  }, warn)).toBe('gone')
  expect(calls).toEqual(['mem_a@global', 'mem_b@/project'])
  expect(await sidecar.pending.get(entry.id)).toBeUndefined()
  expect(warnings).toEqual([])
})

it('成员持续在用时保留改写且不取严格证据', async () => {
  const strict = vi.fn(evidence)
  expect(await decisions.reviseFinding(entry.id, revise, read, strict, warn)).toBe('written')
  expect(await sidecar.pending.get(entry.id)).toEqual({ ...entry, summary: '核实后的说明' })
  expect(strict).not.toHaveBeenCalled()
  expect(warnings).toEqual([])
})

it.each(['stale', 'claimed', '条目不在', '已结清', '种类不符'] as const)('%s 路径不写条目也不取证', async kind => {
  if (kind === '条目不在') await sidecar.pending.delete(entry.id)
  if (kind === '已结清') await sidecar.pending.put(entry.id, { ...entry, settled: { verdict: 'dismiss', at: 2 } })
  if (kind === '种类不符') await sidecar.pending.put(entry.id, { ...entry, kind: 'overflow' })
  const release = kind === 'claimed' ? await sidecar.pending.claim(entry.id) : undefined
  const before = await sidecar.pending.get(entry.id)
  const strict = vi.fn(evidence)
  const change = vi.fn(() => undefined)
  try {
    expect(await decisions.reviseFinding(entry.id, change, read, strict, warn)).toBe(kind === 'stale' || kind === 'claimed' ? kind : 'gone')
    expect(await sidecar.pending.get(entry.id)).toEqual(before)
    expect(change).toHaveBeenCalledTimes(kind === 'stale' ? 1 : 0)
    expect(strict).not.toHaveBeenCalled()
    expect(warnings).toEqual([])
  } finally { await release?.() }
})

it.each(['解锁恢复', '交给用户', '锁定通知', '重要方案'] as const)('梦境%s入口按条目作用域取证，确认删除后不保留条目', async route => {
  await runEntry(route, '已删')
})
it.each(['解锁恢复', '交给用户', '锁定通知', '重要方案'] as const)('梦境%s入口保留读不全的改写并告警', async route => {
  await runEntry(route, '读不全')
})

async function runEntry(route: '解锁恢复' | '交给用户' | '锁定通知' | '重要方案', condition: '已删' | '读不全') {
  const scope = { kind: 'workspace', workspacePath: '/project' } as const
  const sessions = new Map<string, SessionLog>()
  const times = [Date.UTC(2025, 2, 1), Date.UTC(2025, 5, 1)]
  for (const [i, id] of ['mem_old', 'mem_new'].entries()) {
    const text = i === 0 ? '项目用 npm 管依赖' : '从今天起改用 pnpm'
    const at = times[i]!
    sessions.set(id, { header: { isSeeded: false }, inheritedEventCount: 0,
      events: [{ type: 'turn/start', seq: 0, time: at }, messageFrom('user', 1, text, at)] })
    const { source: _source, ...memory } = record({ id, scope: 'workspace', workspacePath: scope.workspacePath, type: 'decision',
      content: text, factTime: i === 0 ? '2025-03-01' : '2025-06-01',
      ...(route === '锁定通知' && i === 0 ? { locked: true } : {}),
      sourceTrail: [{ sessionId: id, eventRange: [1, 1], sourceMode: 'user-explicit', at, change: 'create', by: 'main' }],
    })
    await store.create(memory)
    // 同 id 的全局副本不能代替条目记录的项目副本。
    await store.create(record({ id, status: condition === '已删' ? 'active' : 'deleted' }))
  }
  const pair = await Promise.all(['mem_old', 'mem_new'].map(async id => (await locateCopy(store, id, scope))!))
  const conclusion = tierConclusion(pair as [typeof pair[number], typeof pair[number]])
  const saved: PendingDecision = { ...entry, memoryIds: ['mem_old', 'mem_new'], workspaces: ['/project', '/project'],
    ...(route === '解锁恢复' ? { kind: 'important-pending', dreamsHold: {
      runId: 'prior', at: 1, cause: 'locked', fromKind: 'conflict', conclusion,
    } } : {}),
  }
  await sidecar.pending.put(entry.id, saved)
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, () => 100, sidecar.lock)
  if (route === '交给用户') await dreams.noteUndoneMerges(scope, [conclusion], 1)
  const memberFile = (await store.locate('mem_old', scope))!.filePath
  let writes = 0
  hook.afterWrite = async () => {
    writes++
    if (condition === '已删') await rm(memberFile)
    else await writeFile(memberFile, '')
  }
  const onConsole = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const logged: string[] = []
  try {
    const result = await runDreams(scope, { by: 'manual' }, {
      store, decisions, dreams, snapshots: new SnapshotStore(sidecar.snapshots), log: quiet,
      claimScope: async () => ({ release: async () => {} }),
      activity: async () => ({ isComplete: true, workspaces: new Map() }),
      resolveLlm: async () => ({ isSelected: true, fellBack: false, llm: { model: 'stub', complete: async prompt => {
        const number = /\[#(\d+)\][^\n]*改用 pnpm/.exec(prompt.user)
        if (number === null) throw new Error('未读到用户原话')
        return JSON.stringify({ ids: ['mem_old', 'mem_new'], newer: 'mem_new', subject: '包管理器', dimension: '用哪个',
          compatible: false, change: 'state-change', uncertain: false, evidence: [Number(number[1])], reason: '用户明确改用 pnpm' })
      } } }),
      config: () => ({ ...DREAMS_DEFAULTS, minChanges: 0, maxChangeRatio: 1 }),
      isGovernanceEnabled: () => true, interval: () => () => {}, now: () => 100, newRunId: () => 'run',
      plan: [resolveFindingsStep({ store, decisions, dreams, isRunRestored: async () => false, memoryRoot: root, now: () => 100,
        log: { ...quiet, warn: (message: string) => { logged.push(message) } },
        tier: () => 'gatekeep', focusTypes: () => ['decision'], noReview: { isMarkedNoReview: async () => false },
        host: {
          readSessionLog: async id => sessions.get(id) ?? null,
          listSessions: async () => [...sessions.keys()].map(id => ({ id, cwd: undefined, parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })),
          archivedSessionIds: async () => new Set<string>(),
        },
      })],
    })
    expect.soft(result.kind).toBe('completed')
    expect(writes, JSON.stringify(await sidecar.dreams.get('/project'))).toBe(1)
    const after = await sidecar.pending.get(entry.id)
    if (condition === '已删') {
      expect(after).toBeUndefined()
      expect(logged).toEqual([])
    } else {
      expect(after).toBeDefined()
      if (route === '解锁恢复') { expect(after?.kind).toBe('conflict'); expect(after?.dreamsHold).toBeUndefined() }
      if (route === '交给用户') expect(after?.dreamsReview?.outcome).toBe('undone-before')
      if (route === '锁定通知') expect(after?.dreamsHold?.cause).toBe('locked')
      if (route === '重要方案') expect(after?.dreamsHold?.proposal?.newer).toBe('mem_new')
      expect(logged).toEqual([expect.stringMatching(/^\[plastic-memory\] /)])
      expect(logged[0]).toContain(entry.id)
    }
    expect(onConsole).not.toHaveBeenCalled()
    expect((await locateCopy(store, 'mem_old', GLOBAL))?.status).toBe(condition === '已删' ? 'active' : 'deleted')
  } finally { onConsole.mockRestore() }
}
