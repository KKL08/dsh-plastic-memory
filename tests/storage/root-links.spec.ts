import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { MemoryStore } from '../../src/store.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { resolveHealthThresholds } from '../../src/governance/health-presets.ts'
import { collectGlobalViews } from '../../src/gui/view-writer.ts'
import { SnapshotCache } from '../../src/runtime.ts'
import { COLD_START_TEXT, PARTIAL_MEMORY_TEXT } from '../../src/snapshot.ts'
import { executeHealth, type HealthArgs, type HealthToolDeps } from '../../src/tools/health.ts'
import { readDreamMarks } from '../../src/tools/dreams-run.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { scopeAt } from '../../src/scope.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { canMakeFifo } from '../helpers/platform.ts'

// 记忆根下的符号链接：清单和名单快照按同一套分类认。指向存在目录、标记读得出的链接当项目读，名单快照沿它扫；
// 断链、跟随出错、不是文件夹、指向的文件夹没有标记的条目不进清单，名单快照记它没核实。真实临时目录，不换掉文件系统。

const T0 = 1_700_000_000_000
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const GLOBAL = { kind: 'global' } as const
const P = '/proj/linked'
const Q = '/proj/healthy'
const R = '/proj/never-saved'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

let base: string
let outside: string
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-root-links-'))
  outside = await mkdtemp(join(tmpdir(), 'pm-root-links-outside-'))
})
afterEach(async () => {
  await rm(base, { recursive: true, force: true })
  await rm(outside, { recursive: true, force: true })
})

/** 记忆根放在 base 下一层、侧表另放；health 的当前会话项目由 session 给。 */
function world(memRoot = join(base, 'memories')) {
  const sidecar = new SidecarStore({ root: join(base, 'sidecar'), log: quiet, now: () => T0, schemas: sidecarSchemas })
  const table = new FileTable({ root: memRoot, stats: sidecar.recallStats, log: quiet, now: () => T0 })
  const store = new MemoryStore(table, quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  const views = async () => (await collectGlobalViews({ store, decisions, cache: sidecar.scanCache, registry, memoryRoot: memRoot, now: () => T0 })).library
  const inject = async (workspacePath?: string) => {
    const cache = new SnapshotCache({ store, registry, budget: 4000, now: () => T0, log: quiet })
    const session = {}
    cache.setWorkspacePath(session, workspacePath)
    return (await cache.assemble(session))!
  }
  const health = (args: HealthArgs, session?: string) => {
    const deps: HealthToolDeps = {
      store, registry, decisions, cache: sidecar.scanCache, thresholds: resolveHealthThresholds('normal'),
      host: { contextOf: async () => ({ workspacePath: session }) }, now: () => T0,
    }
    return executeHealth(args, deps, fakeExec())
  }
  const healthRows = async () => {
    const r = await health({ scope: 'all' })
    if (r.kind !== 'checkup') throw new Error(r.kind)
    return r.rows
  }
  const dir = (workspacePath?: string) => join(memRoot, workspacePath === undefined ? GLOBAL_DIR : workspaceDirName(workspacePath))
  return { memRoot, table, store, views, inject, health, healthRows, dir }
}
type World = ReturnType<typeof world>

const globalMemory = (content: string) => record({ type: 'preference', content, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 })
const projectMemory = (workspacePath: string, content: string) => ({ ...globalMemory(content), scope: 'workspace' as const, workspacePath })
const unverifiedOf = async (w: World) => (await w.store.census())!.unverified

/** 在根外建一个项目目录（带标记），放一条记忆，返回目录路径。 */
async function projectOutside(name: string, workspacePath: string, content: string): Promise<string> {
  const dir = join(outside, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, WORKSPACE_MARKER), `${workspacePath}\n`)
  const m = projectMemory(workspacePath, content)
  await writeFile(join(dir, `${m.id}.md`), encodeRecord(m, {}))
  return dir
}

const LINK_NAMES = [
  ['改过名的链接（标准名不存在）', 'renamed-project'],
  ['标准名的链接', workspaceDirName(P)],
] as const

describe('指向存在目录、标记对得上的链接：当项目读', () => {
  it.each(LINK_NAMES)('%s：进清单，视图、全库体检、当前会话体检、注入、梦境基线都看得到，名单快照不记它没核实', async (_name, linkName) => {
    const w = world()
    await w.store.create(globalMemory('全局回答约定'))
    const target = await projectOutside('p-real', P, 'P 的约定')
    const link = join(w.memRoot, linkName)
    await symlink(target, link)

    const listing = await w.table.listWorkspaceDirs()
    expect(listing.entries).toEqual([{ workspacePath: P, dir: link, hasActiveTopLevel: true }])
    expect(listing.directoryNotes).toEqual([])
    const library = await w.views()
    expect(library.layers.find(l => l.layer.kind === 'workspace')?.items.map(m => m.content)).toEqual(['P 的约定'])
    expect(library.directoryIssues).toEqual([])
    expect((await w.healthRows()).map(r => [r.workspacePath ?? 'global', r.totalMemories, r.isReadComplete])).toEqual([['global', 1, undefined], [P, 1, undefined]])
    const own = await w.health({}, P)
    if (own.kind !== 'single') throw new Error(own.kind)
    expect([own.workspacePath, own.totalMemories, own.directoryNotes]).toEqual([P, 1, []])
    expect(await w.inject(P)).toContain('P 的约定')
    expect(Object.keys((await readDreamMarks(w.store, scopeAt(P)))!)).toHaveLength(1)
    expect(await unverifiedOf(w)).toEqual([])
  })

  it.each(LINK_NAMES)('%s里没写 id 的文件：全库读取派生出的 id 和按项目读时相同', async (_name, linkName) => {
    const w = world()
    const target = await projectOutside('p-real', P, 'P 的约定')
    await writeFile(join(target, 'hand.md'), '---\nname: 手写的\ntype: preference\n---\n\n手写正文\n')
    await mkdir(w.memRoot, { recursive: true })
    await symlink(target, join(w.memRoot, linkName))
    const idIn = async (scope: Parameters<MemoryStore['readRaw']>[0]) =>
      (await w.store.readRaw(scope)).records.filter(l => l.record.content === '手写正文').map(l => l.record.id)
    const byProject = await idIn(scopeAt(P))
    expect(byProject).toHaveLength(1)
    expect(await idIn(undefined)).toEqual(byProject)
  })

  it('名单快照沿链接扫：伴生文件形态、以开围栏起头的文件按链接路径记下', async () => {
    const w = world()
    const target = await projectOutside('p-real', P, 'P 的约定')
    await writeFile(join(target, '._companion.md'), '---\n')
    await mkdir(w.memRoot, { recursive: true })
    const link = join(w.memRoot, 'renamed-project')
    await symlink(target, link)
    const census = (await w.store.census())!
    expect(census.unverified).toEqual([])
    expect(census.fencedCompanions).toEqual([join(link, '._companion.md')])
  })
})

/** 根下造一个核实不了的条目，返回条目路径。 */
type Make = (w: World) => Promise<string>

const cases: Array<[string, Make]> = [
  ['断链', async (w) => {
    const path = join(w.memRoot, 'stray-link')
    await symlink(join(outside, 'nowhere'), path)
    return path
  }],
  ['链接成环（ELOOP）', async (w) => {
    const path = join(w.memRoot, 'loop')
    await symlink(path, path)
    return path
  }],
  ['链接要穿过没有权限的目录（EACCES）', async (w) => {
    const locked = join(outside, 'locked')
    await mkdir(join(locked, 'inner'), { recursive: true })
    await chmod(locked, 0o000)
    const path = join(w.memRoot, 'locked-link')
    await symlink(join(locked, 'inner'), path)
    return path
  }],
  ['链接指向普通文件', async (w) => {
    await writeFile(join(outside, 'plain'), '')
    const path = join(w.memRoot, 'to-file')
    await symlink(join(outside, 'plain'), path)
    return path
  }],
  ['链接指向没有标记的文件夹', async (w) => {
    await mkdir(join(outside, 'bare'))
    const path = join(w.memRoot, 'to-bare')
    await symlink(join(outside, 'bare'), path)
    return path
  }],
  ['链接指向的文件夹标记为空', async (w) => {
    await mkdir(join(outside, 'empty-marker'))
    await writeFile(join(outside, 'empty-marker', WORKSPACE_MARKER), '  \n')
    const path = join(w.memRoot, 'to-empty-marker')
    await symlink(join(outside, 'empty-marker'), path)
    return path
  }],
  ['链接指向的文件夹标记读不出（标记是个目录）', async (w) => {
    await mkdir(join(outside, 'odd-marker', WORKSPACE_MARKER), { recursive: true })
    const path = join(w.memRoot, 'to-odd-marker')
    await symlink(join(outside, 'odd-marker'), path)
    return path
  }],
  ['点开头的断链', async (w) => {
    const path = join(w.memRoot, '.hidden-link')
    await symlink(join(outside, 'nowhere'), path)
    return path
  }],
]
const fifoCase: [string, Make] = ['命名管道', async (w) => {
  const path = join(w.memRoot, 'pipe')
  execFileSync('mkfifo', [path])
  return path
}]

describe('根下核实不了的条目', () => {
  afterEach(async () => {
    await chmod(join(outside, 'locked'), 0o700).catch(() => {})
  })

  /** 别的项目这一侧能看到的：清单、全库读取的目录说明、注入、梦境基线、当前会话体检、全库体检各行。 */
  async function othersOf(w: World) {
    const single = async (workspacePath: string) => {
      const r = await w.health({}, workspacePath)
      if (r.kind !== 'single') throw new Error(r.kind)
      return r
    }
    // 核实不了的条目另外列出、另外说这次没看全，不算在别的项目的清单里
    const { unverifiedDirs: _unverified, isRootSeen: _seen, ...listing } = await w.table.listWorkspaceDirs()
    return {
      listing, notes: (await w.store.readRaw(undefined)).directoryNotes,
      injectQ: await w.inject(Q), injectR: await w.inject(R),
      marksQ: await readDreamMarks(w.store, scopeAt(Q)), marksR: await readDreamMarks(w.store, scopeAt(R)),
      healthQ: await single(Q), healthR: await single(R), rows: await w.healthRows(),
    }
  }

  const expectIsolated = async (name: string, make: Make) => {
    const w = world()
    await w.store.create(projectMemory(Q, 'Q 的约定'))
    const before = await othersOf(w)
    const path = await make(w)

    expect((await w.table.listWorkspaceDirs()).entries.map(e => e.workspacePath)).toEqual([Q])
    expect(await unverifiedOf(w)).toEqual([path])
    // 清单另外列出可能是项目目录的；普通文件、管道不会是
    expect((await w.table.listWorkspaceDirs()).unverifiedDirs).toEqual(['链接指向普通文件', '命名管道'].includes(name) ? undefined : [path])
    expect(await othersOf(w)).toEqual(before)
    expect((await w.table.listWorkspaceDirs()).isRootSeen).toBe(false)
    expect(before.injectQ.split('\n')).not.toContain(PARTIAL_MEMORY_TEXT)
    expect(before.injectR).toContain(COLD_START_TEXT)
    expect(before.marksR).toBeDefined()
  }
  it.each(cases)('%s：不进清单，名单快照记它没核实；别的项目和全新项目照常', expectIsolated)
  it.skipIf(!canMakeFifo).each([fifoCase])('%s：不进清单，名单快照记它没核实；别的项目和全新项目照常', expectIsolated)
})

describe('global、.archive 是链接', () => {
  it('global 是指向存在目录的链接：照全局读，名单快照沿它扫、不算没核实', async () => {
    const w = world()
    await w.store.create(globalMemory('全局回答约定'))
    await rename(w.dir(), join(outside, 'global-real'))
    await symlink(join(outside, 'global-real'), w.dir())
    expect((await w.store.readRaw(GLOBAL)).records.map(l => l.record.content)).toEqual(['全局回答约定'])
    const before = (await w.store.census())!
    expect(before.unverified).toEqual([])
    const m = globalMemory('再加一条')
    await writeFile(join(outside, 'global-real', `${m.id}.md`), encodeRecord(m, {}))
    expect((await w.store.census())!.fingerprint).not.toBe(before.fingerprint)
  })

  it('global 是断链：名单快照记它没核实', async () => {
    const w = world()
    await mkdir(w.memRoot, { recursive: true })
    await symlink(join(outside, 'gone-global'), w.dir())
    expect(await unverifiedOf(w)).toEqual([w.dir()])
  })

  it('根下的 .archive 是指向存在目录的链接：不进清单；名单快照沿它扫，缺标记却放着记忆时记它没核实', async () => {
    const w = world()
    const target = join(outside, 'archive-real')
    await mkdir(target)
    await mkdir(w.memRoot, { recursive: true })
    await symlink(target, join(w.memRoot, ARCHIVE_DIR))
    expect(await w.table.listWorkspaceDirs()).toEqual({ entries: [], directoryNotes: [], isRootSeen: true })
    expect(await unverifiedOf(w)).toEqual([])
    await writeFile(join(target, 'stray.md'), encodeRecord(globalMemory('放错地方的'), {}))
    expect(await unverifiedOf(w)).toEqual([join(w.memRoot, ARCHIVE_DIR)])
  })

  it('根下的 .archive 是断链：不进清单，名单快照记它没核实', async () => {
    const w = world()
    await mkdir(w.memRoot, { recursive: true })
    await symlink(join(outside, 'gone-archive'), join(w.memRoot, ARCHIVE_DIR))
    expect(await w.table.listWorkspaceDirs()).toEqual({ entries: [], directoryNotes: [], isRootSeen: false })
    expect(await unverifiedOf(w)).toEqual([join(w.memRoot, ARCHIVE_DIR)])
  })
})

describe('名单快照的指纹认得出链接和标记的变化', () => {
  async function linked(w: World) {
    const a = await projectOutside('a', P, 'A 里的')
    const b = await projectOutside('b', P, 'B 里的')
    await w.store.create(projectMemory(Q, 'Q 的约定'))
    const link = join(w.memRoot, 'renamed-project')
    await symlink(a, link)
    return { a, b, link }
  }
  const fingerprint = async (w: World) => (await w.store.census())!.fingerprint

  it('什么都没改：两次取的指纹相同', async () => {
    const w = world()
    await linked(w)
    expect(await fingerprint(w)).toBe(await fingerprint(w))
  })

  it('链接改指向：指纹变', async () => {
    const w = world()
    const { b, link } = await linked(w)
    const before = await fingerprint(w)
    await unlink(link)
    await symlink(b, link)
    expect(await fingerprint(w)).not.toBe(before)
  })

  it('链接指向的文件夹里标记改了内容：指纹变', async () => {
    const w = world()
    const { a } = await linked(w)
    const before = await fingerprint(w)
    await writeFile(join(a, WORKSPACE_MARKER), '/proj/other\n')
    expect(await fingerprint(w)).not.toBe(before)
  })

  it('实体项目目录的标记改了内容：指纹变', async () => {
    const w = world()
    await linked(w)
    const before = await fingerprint(w)
    await writeFile(join(w.dir(Q), WORKSPACE_MARKER), '/proj/other\n')
    expect(await fingerprint(w)).not.toBe(before)
  })

  it('链接删掉再照原样建回（目标、标记都没变）：指纹变', async () => {
    const w = world()
    const { a, link } = await linked(w)
    const before = await fingerprint(w)
    await unlink(link)
    await symlink(a, link)
    expect(await fingerprint(w)).not.toBe(before)
  })

  it('链接从有效变断开：指纹变', async () => {
    const w = world()
    const { a } = await linked(w)
    const before = await fingerprint(w)
    await rename(a, `${a}.away`)
    expect(await fingerprint(w)).not.toBe(before)
  })
})

it('记忆根本身是链接、项目标准目录是相对目标的断链：读取说明里的目标是系统实际解析到的位置', async () => {
  const realRoot = join(outside, 'real-root')
  await mkdir(realRoot)
  const memRoot = join(base, 'memories')
  await symlink(realRoot, memRoot)
  const w = world(memRoot)
  await symlink('../gone', join(realRoot, workspaceDirName(P)))
  const notes = (await w.store.readRaw(scopeAt(P))).directoryNotes.filter(n => n.code === 'dir-unreadable')
  expect(notes.map(n => n.text)).toEqual([`目录是断掉的符号链接：${w.dir(P)} → ${join(await realpath(outside), 'gone')}`])
})

// junction 只有 Windows 有；其余平台跳过
describe.runIf(process.platform === 'win32')('Windows junction', () => {
  it('指向存在、带标记的目录：当项目读', async () => {
    const w = world()
    const target = await projectOutside('p-real', P, 'P 的约定')
    await mkdir(w.memRoot, { recursive: true })
    const link = join(w.memRoot, 'renamed-project')
    await symlink(target, link, 'junction')
    expect((await w.table.listWorkspaceDirs()).entries.map(e => e.dir)).toEqual([link])
    expect(await unverifiedOf(w)).toEqual([])
  })

  it('目标不在：不进清单，名单快照记它没核实', async () => {
    const w = world()
    const target = await projectOutside('p-real', P, 'P 的约定')
    await mkdir(w.memRoot, { recursive: true })
    const link = join(w.memRoot, 'renamed-project')
    await symlink(target, link, 'junction')
    await rm(target, { recursive: true })
    expect((await w.table.listWorkspaceDirs()).entries).toEqual([])
    expect(await unverifiedOf(w)).toEqual([link])
  })
})
