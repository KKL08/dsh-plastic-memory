import type { WorkspaceBinding } from '../../base/shapes.ts'
import type { WorkspaceProject, WorkspaceProjects } from '../../capabilities/workspace-projects.ts'
import type { RootLock } from '../../root-lock.ts'
import { folderPresence } from '../../storage/project-folder.ts'
import type { RootLockTimers } from '../../storage/root-lock.ts'
import type { WorkspaceBindingTable } from '../../storage/sidecar.ts'
import type { MemoryLogger, MemoryStore } from '../../store.ts'
import type { RegistryManifest, SyncedRegistry } from './registry-manifest.ts'
import type { DshWorkspace, DshWorkspaces } from './workspaces.ts'

/** 返回键之前最多等登记清单和对照写这么久。写锁自己能等 10 秒，快照等项目认出来只等 1.5 秒（turn-attribution.ts），留出读盘的余量。 */
const WRITE_WAIT_MS = 1000

export interface WorkspaceBindingsDeps {
  workspaces: DshWorkspaces
  /** 建对照之前先让清单落盘：别的宿主看到对照时，清单里已经有这个工作区。 */
  registryManifest: Pick<RegistryManifest, 'sync'>
  table: Pick<WorkspaceBindingTable, 'getChecked' | 'list' | 'listChecked' | 'update'>
  store: Pick<MemoryStore, 'listWorkspaceDirs' | 'ensureWorkspaceDir'>
  /** 记忆根写锁：选键和写对照在同一段里，别的工作区插不进中间。 */
  lock: RootLock
  log: MemoryLogger
  now?: () => number
  /** 只为测试注入：等清单和对照写完用的计时器。 */
  timers?: RootLockTimers
}

/** 选键和记归属要的几项。归属记录认到的工作区可能已经从宿主删掉，只剩 id：主文件夹为 undefined，对照里有的照用。 */
export type KnownWorkspace = Omit<DshWorkspace, 'title'>

/** 工作区对照：每个工作区用哪份项目记忆。只增加和更新各工作区自己的那一条，不改、不删别的工作区的。 */
export interface WorkspaceBindings extends WorkspaceProjects {
  /**
   * 这个工作区用的项目键，顺带建好或核对它的对照。对照写不进、写得慢都不耽误返回，下次再写。
   * sessionIds 里可以加上账上没有、但认到属于它的对话（子 agent 的对话宿主不挂账），一并记下。
   * 不在登记清单里的工作区（刚被删掉、清单这次写不进）只给键，不建对照。
   * 宿主不能按对话查工作区时只读：有对照用对照的，没有就是主文件夹。没有对照、宿主也没给主文件夹时为 undefined。
   */
  keyOf(workspace: KnownWorkspace): Promise<string | undefined>
  /** 给宿主登记的全部工作区建好、核对对照，并补记它们账上的对话。宿主不能按对话查工作区时什么都不做。不抛错。 */
  bindAll(): Promise<void>
  /**
   * 刚写下的清单里谁还没有对照，就给它建好；已有的不核对。每次都从头比，上次没建成的这次自然再试。
   * 宿主不能按对话查工作区时什么都不做。有写不进的，等别的都建完再抛错。
   */
  bindMissing(published: SyncedRegistry): Promise<void>
  /**
   * 一个项目键现在对应哪个文件夹；答不出为 undefined，列不出工作区也是。只查不写，还没有对照的工作区按它会用的键算。
   * 看登记着的工作区谁在用这个键：主文件夹只有一个就是它，不一样没有答案。没有谁在用时，真实路径的键就是它自己，
   * 除非那个路径现在是用着别的键的工作区的主文件夹，那里的文件属于后来的项目；另起的键不是真实路径，没有答案。
   * 名字像另起的键、但没有对照用它、又真有这个文件夹的，是真实路径。
   */
  folderOf(projectKey: string): Promise<string | undefined>
}

/** 主文件夹的路径已被别的工作区用过时另起的键：路径后面接 `#` 和工作区 id 的前 8 位。 */
const forkedKey = (mainFolder: string, workspaceId: string) => `${mainFolder}#${workspaceId.slice(0, 8)}`
/** 这个键是不是某个工作区在这个主文件夹上另起的。宿主的工作区 id 是 uuid。 */
const isForkedFrom = (mainFolder: string, key: string) => key.startsWith(mainFolder) && /^#[0-9a-f]{8}$/.test(key.slice(mainFolder.length))

/** 对照跟上工作区现在的样子：换了主文件夹就加一组使用记录，账上没记过的对话补上。都没变为 undefined。 */
function reconcile(bound: WorkspaceBinding, { mainDirectory, sessionIds }: KnownWorkspace, at: number): WorkspaceBinding | undefined {
  const mainFolder = mainDirectory ?? bound.mainFolder
  const recorded = new Set(bound.sessions.map(s => s.sessionId))
  const added = sessionIds.filter(id => !recorded.has(id))
  if (mainFolder === bound.mainFolder && added.length === 0) return undefined
  return {
    ...bound, mainFolder, updatedAt: at,
    usage: [...bound.usage, { projectKey: bound.projectKey, mainFolder }],
    sessions: [...bound.sessions, ...added.map(sessionId => ({ sessionId, recordedAt: at }))],
  }
}

/** 宿主此刻登记的这个工作区：手里这份可能是换主文件夹之前查的。已经删掉的按手里这份。手里这份的对话都算上。 */
function latest(workspace: KnownWorkspace, registered: readonly DshWorkspace[]): KnownWorkspace {
  const current = registered.find(w => w.id === workspace.id) ?? workspace
  return { ...current, sessionIds: [...new Set([...current.sessionIds, ...workspace.sessionIds])] }
}

/** 给没有对照的工作区选键。登记着的工作区一律看宿主现在的主文件夹：对照里记的可能还没跟上。 */
function chooseKey(id: string, mainFolder: string, rows: readonly WorkspaceBinding[], registered: readonly DshWorkspace[]) {
  const isShared = rows.some(row => row.projectKey === mainFolder && registered.some(w => w.id === row.id && w.mainDirectory === mainFolder))
  const isUsed = rows.some(row => [row, ...row.usage].some(({ projectKey }) => projectKey === mainFolder))
  return { isShared, projectKey: isShared || !isUsed ? mainFolder : forkedKey(mainFolder, id) }
}

export function createWorkspaceBindings({ workspaces, registryManifest, table, store, lock, log, now = Date.now, timers = { setTimeout: (fn, ms) => setTimeout(fn, ms).unref() } }: WorkspaceBindingsDeps): WorkspaceBindings {
  /** 给没有对照的工作区定一条，只算不写。rows 是现有的全部对照；按宿主此刻的登记算。 */
  async function plan(workspace: KnownWorkspace, rows: readonly WorkspaceBinding[]): Promise<WorkspaceBinding | undefined> {
    const registered = workspaces.list() ?? []
    const { id, mainDirectory: mainFolder, sessionIds } = latest(workspace, registered)
    if (mainFolder === undefined) return undefined
    const { projectKey, isShared } = chooseKey(id, mainFolder, rows, registered)
    /** 有没有属于这个文件夹、留着记忆、现在没有登记着的工作区在用的旧项目：有就要问用户接不接。只看键：搬来这里用过、键是别的文件夹的不算。 */
    const hasFormerProject = async () => {
      const inUse = new Set([projectKey, ...rows.filter(row => registered.some(w => w.id === row.id)).map(row => row.projectKey)])
      return (await store.listWorkspaceDirs()).entries.some(({ workspacePath: key, hasActiveTopLevel }) =>
        hasActiveTopLevel && !inUse.has(key) && (key === mainFolder || isForkedFrom(mainFolder, key)))
    }
    const at = now()
    return {
      id, projectKey, mainFolder, usage: [{ projectKey, mainFolder }], sessions: sessionIds.map(sessionId => ({ sessionId, recordedAt: at })),
      ...(!isShared && await hasFormerProject() ? { reconnect: { status: 'pending' as const } } : {}),
      updatedAt: at,
    }
  }

  /** 在写锁里按此刻的登记和对照重新算一遍再写，返回写下的键。没有对照的，调之前先确认它在登记清单里。 */
  function write(workspace: KnownWorkspace): Promise<string | undefined> {
    return lock.run(async () => {
      const { value: bound } = await table.getChecked(workspace.id)
      if (bound !== undefined) {
        // 等锁期间主文件夹可能又换过
        const current = latest(workspace, workspaces.list() ?? [])
        await table.update(workspace.id, row => row && reconcile(row, current, now()))
        return bound.projectKey
      }
      const { entries, isComplete } = await table.listChecked()
      // 有对照读不出时，不知道它用没用过这个文件夹的键。写下的键以后一直用，所以这次不建，读得全了再建
      if (!isComplete) return undefined
      const row = await plan(workspace, entries.map(([, other]) => other))
      if (row === undefined) return undefined
      // 共用记忆根的 0.2.2 及以前版本不认对照：没有目录、路径又不存在的项目它当成已删除，会清掉体检设置，所以目录和标记先建好
      if (row.projectKey !== row.mainFolder) await store.ensureWorkspaceDir(row.projectKey)
      await table.update(row.id, () => row)
      return row.projectKey
    })
  }

  /** 同 write；写不进只记日志，返回 undefined。 */
  async function save(workspace: KnownWorkspace): Promise<string | undefined> {
    try {
      return await write(workspace)
    } catch (err) {
      log.warn(`[plastic-memory] 工作区 ${workspace.id} 的对照没写成，下次再写`, err)
      return undefined
    }
  }

  /** 先让登记清单落盘，返回清单里全部工作区的 id，只有它们可以建对照。拿不到登记表、清单写不进时是空的。不在写锁里等。 */
  async function publishedIds(): Promise<ReadonlySet<string>> {
    try {
      return new Set((await registryManifest.sync())?.workspaces.map(w => w.id))
    } catch (err) {
      log.warn('[plastic-memory] 登记清单没写成，这次不建工作区对照，下次再建', err)
      return new Set()
    }
  }

  /** 读这个工作区的对照，看要不要写。文件在但读不出的不写：重建会丢掉只加不删的使用记录和归属记录。 */
  async function check(workspace: KnownWorkspace) {
    const { value: bound, isReadable } = await table.getChecked(workspace.id)
    return { bound, needsWrite: isReadable && (bound === undefined || reconcile(bound, workspace, 0) !== undefined) }
  }

  return {
    async keyOf(workspace) {
      const { bound, needsWrite } = await check(workspace)
      if (!workspaces.tracksSessions()) return bound?.projectKey ?? workspace.mainDirectory
      const key = bound?.projectKey ?? (await plan(workspace, (await table.list()).map(([, row]) => row)))?.projectKey
      if (!needsWrite || key === undefined) return key
      const waited = Symbol('waited')
      const saving = async () => (bound !== undefined || (await publishedIds()).has(workspace.id) ? save(workspace) : undefined)
      const saved = await Promise.race([saving(), new Promise<typeof waited>(resolve => { timers.setTimeout(() => { resolve(waited) }, WRITE_WAIT_MS) })])
      if (saved !== waited) return saved ?? key
      log.warn(`[plastic-memory] 工作区 ${workspace.id} 的对照还没写好，先用算出来的项目键`)
      return key
    },
    async bindAll() {
      if (!workspaces.tracksSessions()) return
      let registered: DshWorkspace[]
      try {
        registered = workspaces.list() ?? []
      } catch (err) {
        log.warn('[plastic-memory] 列不出宿主的工作区，这次不建对照，解析到再建', err)
        return
      }
      // 清单一批只等一次，都有对照时不用等
      let published: Promise<ReadonlySet<string>> | undefined
      await Promise.all(registered.map(async workspace => {
        const { bound, needsWrite } = await check(workspace)
        if (needsWrite && (bound !== undefined || (await (published ??= publishedIds())).has(workspace.id))) await save(workspace)
      }))
    },
    async bindMissing(published) {
      if (!workspaces.tracksSessions()) return
      const ids = new Set(published.workspaces.map(w => w.id))
      const results = await Promise.allSettled((workspaces.list() ?? []).filter(w => ids.has(w.id)).map(async workspace => {
        const { bound, needsWrite } = await check(workspace)
        if (needsWrite && bound === undefined) await write(workspace)
      }))
      const failed = results.find(result => result.status === 'rejected')
      if (failed !== undefined) throw failed.reason
    },
    async folderOf(projectKey) {
      let registered: DshWorkspace[]
      try {
        registered = workspaces.list() ?? []
      } catch (err) {
        log.warn('[plastic-memory] 列不出宿主的工作区，这次答不出项目现在的文件夹', err)
        return undefined
      }
      // 不建对照的宿主上，对话都按路径认：工作区用的键就是它的路径，别的宿主留下的对照不算
      const rows = workspaces.tracksSessions() ? (await table.list()).map(([, row]) => row) : []
      const keyNow = ({ id, mainDirectory }: DshWorkspace) => rows.find(row => row.id === id)?.projectKey
        ?? (mainDirectory === undefined ? undefined : chooseKey(id, mainDirectory, rows, registered).projectKey)
      const users = registered.filter(workspace => keyNow(workspace) === projectKey)
      if (users.length > 0) {
        const folders = new Set(users.map(w => w.mainDirectory))
        return folders.size === 1 ? users[0]!.mainDirectory : undefined
      }
      if (registered.some(w => w.mainDirectory === projectKey)) return undefined
      if (!isForkedFrom(projectKey.slice(0, projectKey.lastIndexOf('#')), projectKey)) return projectKey
      // 真实的文件夹也会叫这样的名字。不建对照的宿主上也要看整张表：共用记忆根的别的宿主会留下另起的键
      const isBound = (await table.list()).some(([, row]) => row.projectKey === projectKey)
      return !isBound && await folderPresence(projectKey) === 'present' ? projectKey : undefined
    },
    async listChecked() {
      if (!workspaces.tracksSessions()) return undefined
      const registered = workspaces.list()
      if (registered === undefined) return undefined
      const { entries, isComplete } = await table.listChecked()
      const rows = entries.map(([, row]) => row)
      const listed = registered.map(({ id, title, mainDirectory }): WorkspaceProject => {
        const bound = rows.find(row => row.id === id)
        return bound === undefined
          ? { workspaceId: id, title, isBound: false, projectKey: mainDirectory === undefined ? undefined : chooseKey(id, mainDirectory, rows, registered).projectKey }
          : {
              workspaceId: id, title, isBound: true, folder: mainDirectory ?? bound.mainFolder, projectKey: bound.projectKey,
              usedProjectKeys: [...new Set(bound.usage.map(used => used.projectKey))], isSwitchOffered: bound.reconnect?.status === 'pending',
            }
      })
      return { workspaces: listed, isComplete }
    },
    isFromFolder: (projectKey, folder) => projectKey === folder || isForkedFrom(folder, projectKey),
    async switchProject(workspaceId, projectKey) {
      const workspace = workspaces.list()?.find(w => w.id === workspaceId)
      const at = now()
      let sessionIds: string[] = []
      await table.update(workspaceId, row => {
        if (row === undefined) return undefined
        const current = (workspace && reconcile(row, workspace, at)) ?? row
        sessionIds = current.sessions.map(s => s.sessionId)
        return {
          ...current, projectKey, usage: [...current.usage, { projectKey, mainFolder: current.mainFolder }],
          reconnect: { status: 'answered', projectKey, answeredAt: at }, updatedAt: at,
        }
      })
      return sessionIds
    },
    async declineSwitch(workspaceId) {
      const at = now()
      await table.update(workspaceId, row => row && { ...row, reconnect: { status: 'answered', projectKey: null, answeredAt: at }, updatedAt: at })
    },
  }
}
