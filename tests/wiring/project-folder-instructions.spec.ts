import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { createInstructionReader } from '../../src/governance/instructions.ts'
import { locateRuleLine, locateUndoLine } from '../../src/governance/rule-edit.ts'
import { RegistryManifest } from '../../src/hosts/dsh/registry-manifest.ts'
import { createWorkspaceBindings } from '../../src/hosts/dsh/workspace-bindings.ts'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import type { Scope } from '../../src/scope.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { checkupEnv, type CheckupEnv } from '../helpers/checkup-env.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../helpers/workspace-host.ts'

// 指令文件按项目现在的文件夹读：真实目录、宿主自己的指令发现、真实的体检和待决账本，工作区登记用假宿主。
// 全局层由 DSH_HOME、DSH_AGENTS_HOME 决定，都指到空的临时目录。

const RULE = '统一用 pnpm'
const OTHER_RULE = '统一用 yarn'

let root: string
/** 项目原来的文件夹、搬去的文件夹、不相干的文件夹；只有 a 一开始就在。 */
let a: string
let b: string
let c: string
let env: CheckupEnv | undefined
const saved = { dsh: process.env.DSH_HOME, agents: process.env.DSH_AGENTS_HOME }

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pm-project-folder-')));
  [a, b, c] = [join(root, 'app'), join(root, 'moved'), join(root, 'other')]
  for (const name of ['app', 'dsh-home', 'agents-home']) await mkdir(join(root, name))
  process.env.DSH_HOME = join(root, 'dsh-home')
  process.env.DSH_AGENTS_HOME = join(root, 'agents-home')
})
afterEach(async () => {
  await env?.close()
  env = undefined
  for (const [key, value] of [['DSH_HOME', saved.dsh], ['DSH_AGENTS_HOME', saved.agents]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(root, { recursive: true, force: true })
})

const writeRule = (dir: string, rule: string) => writeFile(join(dir, 'AGENTS.md'), `${rule}\n`)
const scopeOf = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })

/** 装好的一套插件，宿主可以中途换成另一个（共用同一个记忆根）。 */
async function world() {
  // 记忆表、账本、对照表用同一把写锁，和装配一样
  const log = { info() {}, warn() {}, error() {} }
  const lock = createRootLock({ root: join(root, 'memory'), log })
  const e = env = await checkupEnv({ root, lock })
  const sidecar = new SidecarStore({ root: e.memoryRoot, lock, log, schemas: sidecarSchemas })
  const ledger = new PendingDecisionsStore(sidecar.pending, lock, { completeCopiesOf: ids => e.store.completeCopiesOf(ids) })
  e.deps.decisions = ledger
  const w = {
    host: fakeWorkspaceHost('0.4.0') as FakeWorkspaceHost,
    /** 交给宿主指令发现的目录，按先后。 */
    cwds: [] as string[],
  }
  const workspaces = createDshWorkspaces({ get: name => w.host.ctx.get(name) })
  const registryManifest = new RegistryManifest({ memoryRoot: e.memoryRoot, localStateDir: localStateDir(e.memoryRoot), workspaces })
  const bindings = createWorkspaceBindings({ workspaces, registryManifest, table: sidecar.workspaceBindings, store: e.store, lock, log })
  const read = e.deps.instructions = createInstructionReader(async () => {
    const host = await import('@deepseek-ai/dsh-agent-instructions')
    return {
      ...host,
      discoverBaselineInstructionFiles: options => { w.cwds.push(options.cwd); return host.discoverBaselineInstructionFiles(options) },
    }
  }, bindings.folderOf)
  return Object.assign(w, {
    read, ledger, table: sidecar.workspaceBindings,
    /** 在这个文件夹建工作区，建好对照，返回 id 和项目键。 */
    async open(dir: string) {
      const id = w.host.createWorkspace(dir)
      return { id, key: (await bindings.keyOf(workspaces.list()!.find(x => x.id === id)!))! }
    },
    /** 完整体检这个项目，返回未决的规则冲突条数。模型看到「统一用 pnpm」就报它和项目里的那条记忆冲突。 */
    async checkup(key: string) {
      e.clock.now += 1000
      const result = await e.scan({
        target: { kind: 'scope', scope: scopeOf(key) }, isFullRecheck: true,
        llm: { provider: 'stub', model: 'model-a', complete: async ({ user }) => {
          const rule = user.match(/^- rule=(R\d+) .*统一用 pnpm/m)?.[1]
          return JSON.stringify({ findings: rule === undefined ? [] : [{ type: 'conflict', memoryIds: ['mem_w'], summary: '和规则不一致', suggestedAction: '处理', rule }] })
        } },
      })
      if (result.kind === 'error') throw new Error(result.message)
      return (await ledger.list()).filter(d => d.kind === 'rule-conflict').length
    },
  })
}

/** 项目里有一条和指令文件冲突的记忆，体检已经挂了账。 */
async function conflicted(w: Awaited<ReturnType<typeof world>>, key: string) {
  await env!.store.put(record({ id: 'mem_w', scope: 'workspace', workspacePath: key, content: '前端目录用 yarn' }), scopeOf(key))
  await writeRule(a, RULE)
  expect(await w.checkup(key)).toBe(1)
}

/** 先建再删一个工作区，让 a 的路径被用过，再建的工作区用另起的键。 */
async function openForked(w: Awaited<ReturnType<typeof world>>) {
  w.host.deleteWorkspace((await w.open(a)).id)
  const opened = await w.open(a)
  expect(opened.key).toMatch(/#[0-9a-f]{8}$/)
  return opened
}

it('项目搬走、原来的文件夹已不存在：指令文件从现在的主文件夹读，仍算这个项目的', async () => {
  const w = await world()
  const { id, key } = await w.open(a)
  await writeRule(a, RULE)
  await rename(a, b)
  w.host.moveMainDirectory(id, b)
  expect(await w.read(scopeOf(key))).toMatchObject({ kind: 'found', files: [{ layer: a, path: join(b, 'AGENTS.md'), read: 'ok' }] })
  expect((await w.read.readRendered(scopeOf(key)))![0]).toContain(RULE)
})

it('项目搬走、原来的文件夹放了别的项目的指令文件：完整体检后未决的规则冲突还在；现在的文件夹里规则改掉了才清', async () => {
  const w = await world()
  const { id, key } = await w.open(a)
  await conflicted(w, key)
  await rename(a, b)
  w.host.moveMainDirectory(id, b)
  await mkdir(a)
  await writeRule(a, OTHER_RULE)
  expect(await w.checkup(key)).toBe(1)
  await writeRule(b, OTHER_RULE)
  expect(await w.checkup(key)).toBe(0)
})

it('另起键的项目搬走、工作区已删、原来的文件夹又建了空的：取不到指令文件，完整体检后未决的规则冲突还在', async () => {
  const w = await world()
  const { id, key } = await openForked(w)
  await conflicted(w, key)
  await rename(a, b)
  w.host.moveMainDirectory(id, b)
  w.host.deleteWorkspace(id)
  await mkdir(a)
  expect(await w.checkup(key)).toBe(1)
  expect(await w.read(scopeOf(key))).toMatchObject({ kind: 'unavailable' })
  expect(await w.read.readRendered(scopeOf(key))).toBeNull()
})

it('旧宿主上项目键是另起的：不拿这个键当目录去读，完整体检后未决的规则冲突还在', async () => {
  const w = await world()
  const { key } = await openForked(w)
  await conflicted(w, key)
  await rename(a, b)
  await mkdir(a)
  w.host = fakeWorkspaceHost('legacy')
  w.host.createWorkspace(a)
  w.cwds.length = 0
  expect(await w.checkup(key)).toBe(1)
  expect(await w.read(scopeOf(key))).toMatchObject({ kind: 'unavailable' })
  expect(w.cwds.filter(cwd => cwd.includes('#'))).toEqual([])
})

it('几个工作区共用一份项目记忆、主文件夹不同：不读指令文件，未决的规则冲突还在', async () => {
  const w = await world()
  const { key } = await w.open(a)
  await mkdir(c)
  const second = w.host.createWorkspace(c)
  w.host.moveMainDirectory(second, a)
  expect(await w.open(a)).toMatchObject({ key })
  await conflicted(w, key)
  w.host.moveMainDirectory(second, c)
  await writeRule(a, OTHER_RULE)
  await writeRule(c, OTHER_RULE)
  expect(await w.checkup(key)).toBe(1)
  expect(await w.read(scopeOf(key))).toMatchObject({ kind: 'unavailable' })
})

it('原来的工作区删了、它的文件夹现在归另一个工作区：不读那里的指令文件，未决的规则冲突还在', async () => {
  const w = await world()
  const { id, key } = await w.open(a)
  await conflicted(w, key)
  w.host.deleteWorkspace(id)
  const later = await w.open(a)
  expect(later.key).not.toBe(key)
  await writeRule(a, OTHER_RULE)
  expect(await w.checkup(key)).toBe(1)
  expect(await w.read(scopeOf(key))).toMatchObject({ kind: 'unavailable' })
  expect(await w.read(scopeOf(later.key))).toMatchObject({ kind: 'found', files: [{ layer: later.key }] })
})

it('采纳和撤销规则修改：在项目现在的文件夹里找那一句，答不出文件夹时不改', async () => {
  const w = await world()
  const { id, key } = await openForked(w)
  await writeRule(a, RULE)
  await rename(a, b)
  w.host.moveMainDirectory(id, b)
  await mkdir(a)
  const path = join(b, 'AGENTS.md')
  const target = { layer: key, file: 'AGENTS.md', ruleId: ruleId(RULE), path }
  const receipt = { layer: key, file: 'AGENTS.md', discoveredPath: path, realPath: path, beforeLine: RULE, afterLine: OTHER_RULE, headings: [] }
  expect(await locateRuleLine(w.read, target)).toMatchObject({ realPath: path, beforeLine: RULE })
  await writeRule(b, OTHER_RULE)
  expect(await locateUndoLine(w.read, receipt, target)).toMatchObject({ lineIndex: 0 })

  w.host.deleteWorkspace(id)
  const unavailable = { ok: false, reason: 'source-unavailable' }
  expect(await locateUndoLine(w.read, receipt, target)).toEqual(unavailable)
  await writeRule(b, RULE)
  expect(await locateRuleLine(w.read, target)).toEqual(unavailable)
})

describe('真实的文件夹名恰好像另起的键', () => {
  /** 原来的文件夹改成这样的名字，里面有指令文件。 */
  async function renamed(shape: 'legacy' | 'unmounted') {
    const w = await world()
    w.host = fakeWorkspaceHost(shape)
    const folder = `${a}#deadbeef`
    await rename(a, folder)
    await writeRule(folder, RULE)
    return { ...w, folder }
  }

  it.each(['legacy', 'unmounted'] as const)('没有对照用它当键（%s）：照常读到里面的指令文件', async shape => {
    const { read, folder } = await renamed(shape)
    expect(await read(scopeOf(folder))).toMatchObject({ kind: 'found', files: [{ layer: folder, path: join(folder, 'AGENTS.md'), read: 'ok' }] })
  })

  it.each(['legacy', 'unmounted'] as const)('别的宿主留下的对照在用这个键（%s）：是另起的键，不读这个文件夹', async shape => {
    const { read, folder, table } = await renamed(shape)
    const [id, pair] = ['deadbeef-0000-4000-8000-000000000000', { projectKey: folder, mainFolder: a }]
    await table.update(id, () => ({ id, ...pair, usage: [pair], sessions: [], updatedAt: 1 }))
    expect(await read(scopeOf(folder))).toMatchObject({ kind: 'unavailable' })
  })
})
