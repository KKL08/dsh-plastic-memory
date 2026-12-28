import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RegistryManifest } from '../../src/hosts/dsh/registry-manifest.ts'
import { createWorkspaceBindings } from '../../src/hosts/dsh/workspace-bindings.ts'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import { createProjectGoneCheck } from '../../src/storage/project-folder.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../helpers/workspace-host.ts'

// 项目是不是真的删掉了：真实的文件夹、真实的对照表，工作区登记用假宿主。问的项目在记忆根下都没有目录，另写明的除外。

const log = { info() {}, warn() {}, error() {} }
let dir: string
let a: string
let b: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'pm-project-gone-')));
  [a, b] = [join(dir, 'a'), join(dir, 'b')]
  await mkdir(a)
  vi.stubEnv('DSH_HOME', join(dir, 'dsh'))
})
afterEach(() => { vi.unstubAllEnvs(); removeTree(dir) })

function world(host: FakeWorkspaceHost = fakeWorkspaceHost('0.4.0')) {
  const w = { ctx: host.ctx }
  const root = join(dir, 'memories')
  const lock = createRootLock({ root, log })
  const sidecar = new SidecarStore({ root, lock, log, schemas: sidecarSchemas })
  const { store } = createPluginEnv(sidecar, { root, lock, log, stats: sidecar.recallStats }, { log })
  const workspaces = createDshWorkspaces({ get: name => w.ctx.get(name) })
  const registryManifest = new RegistryManifest({ memoryRoot: root, localStateDir: localStateDir(root), workspaces })
  const bindings = createWorkspaceBindings({ workspaces, registryManifest, table: sidecar.workspaceBindings, store, lock, log })
  const check = createProjectGoneCheck(sidecar.workspaceBindings, bindings.folderOf)
  return Object.assign(w, {
    host, keyOf: (id: string) => bindings.keyOf(workspaces.list()!.find(x => x.id === id)!),
    /** listed：记忆根下有目录的项目。 */
    isGone: (projectKey: string, listed: string[] = []) => check(new Set(listed), projectKey),
  })
}

it('项目搬走、键的路径已不存在：工作区现在的主文件夹还在，不算删掉', async () => {
  const w = world()
  const id = w.host.createWorkspace(a)
  expect(await w.keyOf(id)).toBe(a)
  await rename(a, b)
  w.host.moveMainDirectory(id, b)
  expect(await w.isGone(a)).toBe(false)
})

it('几个工作区共用一个键、主文件夹不同：不算删掉', async () => {
  const w = world()
  await mkdir(b)
  const first = w.host.createWorkspace(a)
  const second = w.host.createWorkspace(b)
  await w.keyOf(first)
  w.host.moveMainDirectory(second, a)
  expect(await w.keyOf(second)).toBe(a)
  await rename(a, join(dir, 'moved'))
  w.host.moveMainDirectory(first, join(dir, 'moved'))
  w.host.moveMainDirectory(second, b)
  expect(await w.isGone(a)).toBe(false)
})

it('工作区用另起的键、对照还没写成：没有对照占着，主文件夹在就不算删掉', async () => {
  const w = world()
  const former = w.host.createWorkspace(a)
  await w.keyOf(former)
  w.host.deleteWorkspace(former)
  const id = w.host.createWorkspace(a)
  const key = `${a}#${id.slice(0, 8)}`
  expect(await w.isGone(key)).toBe(false)
  await rm(a, { recursive: true })
  expect(await w.isGone(key)).toBe(true)
})

it('答不出现在在哪个文件夹：没有工作区在用的另起的键、路径已归用别的键的工作区，都不算删掉', async () => {
  const w = world()
  expect(await w.isGone(`${a}#0123abcd`)).toBe(false)
  const id = w.host.createWorkspace(a)
  expect(await w.keyOf(id)).toBe(a)
  w.host.moveMainDirectory(id, b)
  expect(await w.isGone(b)).toBe(false)
})

it('列不出工作区：项目在哪不知道，不算删掉；列得出之后照常判', async () => {
  const w = world()
  const gone = join(dir, 'gone')
  w.ctx = { get: name => (name === 'workspaceRegistry' ? { list: () => { throw new Error('登记表坏了') }, resolveBySession: () => undefined } : undefined) }
  expect(await w.isGone(gone)).toBe(false)
  w.ctx = w.host.ctx
  expect(await w.isGone(gone)).toBe(true)
})

it('记忆根下还有它的目录：文件夹不在了也不算删掉', async () => {
  const w = world()
  const gone = join(dir, 'gone')
  expect(await w.isGone(gone, [gone])).toBe(false)
  expect(await w.isGone(gone, [a])).toBe(true)
})

it.each(['legacy', 'unmounted'] as const)('宿主不建对照（%s）：真实路径的键照旧看这个路径在不在', async (shape) => {
  const w = world(fakeWorkspaceHost(shape))
  expect(await w.isGone(a)).toBe(false)
  await rm(a, { recursive: true })
  expect(await w.isGone(a)).toBe(true)
})
