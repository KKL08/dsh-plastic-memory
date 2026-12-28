import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { collectGlobalViews } from '../../../src/gui/view-writer.ts'
import { RegistryManifest } from '../../../src/hosts/dsh/registry-manifest.ts'
import { createWorkspaceBindings } from '../../../src/hosts/dsh/workspace-bindings.ts'
import { createDshWorkspaces } from '../../../src/hosts/dsh/workspaces.ts'
import type { Scope } from '../../../src/scope.ts'
import { workspaceDirName } from '../../../src/storage/paths.ts'
import { localStateDir } from '../../../src/hosts/dsh/data-dir.ts'
import { createProjectGoneCheck } from '../../../src/storage/project-folder.ts'
import { createRootLock } from '../../../src/storage/root-lock.ts'
import { SidecarStore } from '../../../src/storage/sidecar.ts'
import { buildTypeRegistry } from '../../../src/type-registry.ts'
import { release022ProjectCleanup } from '../../fixtures/release-022/project-cleanup.ts'
import { InMemoryKvTable } from '../../helpers/in-memory-kv.ts'
import { createPluginEnv, sidecarSchemas } from '../../helpers/plugin-env.ts'
import { record } from '../../helpers/record.ts'
import { openRelease020Table } from '../../helpers/release-020.ts'
import { removeTree } from '../../helpers/remove-tree.ts'
import { fakeWorkspaceHost } from '../../helpers/workspace-host.ts'

// 新旧版本共用一个记忆根：旧版本不认工作区对照，写下的记忆也没有对照。项目文件夹都是真实目录。

const log = { info() {}, warn() {}, error() {} }

let dir: string
let root: string
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'pm-bindings-compat-')))
  root = join(dir, 'memories')
  vi.stubEnv('DSH_HOME', join(dir, 'dsh'))
})
afterEach(() => { vi.unstubAllEnvs(); removeTree(dir) })

function plugin() {
  const lock = createRootLock({ root, log })
  const sidecar = new SidecarStore({ root, lock, log, schemas: sidecarSchemas })
  return { ...createPluginEnv(sidecar, { root, lock, log, stats: sidecar.recallStats }, { log }), lock, sidecar }
}

/** 一个真实的项目文件夹。 */
async function folder(name: string): Promise<string> {
  await mkdir(join(dir, name), { recursive: true })
  return join(dir, name)
}

function hosted(env: ReturnType<typeof plugin>, host = fakeWorkspaceHost('0.4.0')) {
  const workspaces = createDshWorkspaces(host.ctx)
  const registryManifest = new RegistryManifest({ memoryRoot: root, localStateDir: localStateDir(root), workspaces })
  const bindings = createWorkspaceBindings({ workspaces, registryManifest, table: env.sidecar.workspaceBindings, store: env.store, lock: env.lock, log })
  return { host, bindings, keyOf: (id: string) => bindings.keyOf(workspaces.list()!.find(w => w.id === id)!) }
}

describe('另起键、还没存过记忆的项目', () => {
  const scopeOf = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })

  /** 给一个另起的键设好自动体检、放一条体检记录。 */
  async function forkedProject() {
    const env = plugin()
    const { host, bindings, keyOf } = hosted(env)
    const app = await folder('app')
    const old = host.createWorkspace(app)
    await keyOf(old)
    host.deleteWorkspace(old)
    const key = (await keyOf(host.createWorkspace(app)))!
    expect(key).not.toBe(app)
    await env.autoCheckups.set(scopeOf(key), 1)
    await env.checkups.complete([scopeOf(key)], { startedAt: 1, completedAt: 2, by: 'manual' })
    const kept = async () => ({ settings: [...(await env.autoCheckups.read()).keys()], checkups: (await env.checkups.list()).map(r => r.id) })
    return { env, bindings, key, kept, removeDir: () => rm(join(root, workspaceDirName(key)), { recursive: true }) }
  }

  it('0.2.2 刷新视图：有预先建好的目录和标记，设置和记录都在；只有对照没有目录时会被清掉', async () => {
    const { env, key, kept, removeDir } = await forkedProject()
    const refresh022 = async () => release022ProjectCleanup({ listing: await env.store.listWorkspaceDirs(), checkups: env.checkups, autoCheckups: env.autoCheckups })
    await refresh022()
    expect(await kept()).toEqual({ settings: [key], checkups: [key] })
    await removeDir()
    await refresh022()
    expect(await kept()).toEqual({ settings: [], checkups: [] })
  })

  it('这个版本刷新视图：有没有目录都不清；旧宿主上的实例不建对照，读得到就一样不清', async () => {
    const { env, bindings, key, kept, removeDir } = await forkedProject()
    const legacy = plugin()
    const refreshes = [[env, bindings], [legacy, hosted(legacy, fakeWorkspaceHost('legacy')).bindings]] as const
    const refresh = ([from, { folderOf }]: typeof refreshes[number]) => collectGlobalViews({
      ...from, memoryRoot: root, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), log, isProjectGone: createProjectGoneCheck(from.sidecar.workspaceBindings, folderOf),
    })
    for (const from of refreshes) await refresh(from)
    expect(await kept()).toEqual({ settings: [key], checkups: [key] })
    await removeDir()
    for (const from of refreshes) await refresh(from)
    expect(await kept()).toEqual({ settings: [key], checkups: [key] })
  })
})

describe('旧版本写的记忆根', () => {
  it('升级后插件一启动就建对照：之后先换主文件夹再解析，用的还是原来那份记忆', async () => {
    const [app, moved] = [await folder('app'), await folder('moved')]
    const env = plugin()
    const release = await openRelease020Table({ root, stats: new InMemoryKvTable() })
    await release.create(record({ id: 'mem_old', scope: 'workspace', workspacePath: app }))
    const { host, bindings, keyOf } = hosted(env)
    const id = host.createWorkspace(app)
    await bindings.bindAll()
    host.moveMainDirectory(id, moved)
    expect(await keyOf(id)).toBe(app)
    expect((await env.store.get('mem_old', { kind: 'workspace', workspacePath: app }))?.id).toBe('mem_old')
  })
})
