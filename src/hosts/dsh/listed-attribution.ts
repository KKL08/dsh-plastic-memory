import type { ProjectAttribution, ProjectAttributor } from '../../capabilities/project-attribution.ts'
import { errorLogLine } from '../../secrets.ts'
import type { WorkspaceBindingTable } from '../../storage/sidecar.ts'
import { createSessionAttribution, type SessionAttributionDeps } from './session-attribution.ts'
import type { KnownWorkspace } from './workspace-bindings.ts'

export interface ListedAttributionDeps extends Omit<SessionAttributionDeps, 'records' | 'turnAttributionOf'> {
  records: Pick<WorkspaceBindingTable, 'ownerOf' | 'ownersOf'>
}

/**
 * 列出来的一批对话各归哪个项目：逐场走和单场对话同样的几步，一批共用读盘。
 * 对照文件整批只重读一遍；按目录认的，同一个目录只解析一次；同一个工作区的键只取一次，新认到属于它的对话攒到最后一起记。
 * 有一场认的时候出错，那场按没有项目算，不连累其余各场；一批只记一条日志。
 * 不看各场对话这一轮已经定下的归属：结果只用于这一次判断，每次都按现在的登记和对照认。
 */
export function createListedAttribution({ bindings, records, ofDirectory, headerOf, ...deps }: ListedAttributionDeps): ProjectAttributor['ofListed'] {
  return async listed => {
    const ids = new Set(listed.flatMap(({ id, parentSessionId }) => (parentSessionId === undefined ? [id] : [id, parentSessionId])))
    const owners = await records.ownersOf([...ids])
    const headers = new Map(listed.map(({ id, parentSessionId, delegationDepth }) => [id, { id, delegationDepth, parentSession: parentSessionId }]))
    const byDirectory = new Map<string | undefined, Promise<ProjectAttribution>>()
    const known = new Map<string, { workspace: KnownWorkspace; key: Promise<string | undefined>; members: Set<string> }>()

    let current = ''
    const ofSession = createSessionAttribution({
      ...deps,
      records: { ownerOf: async id => (ids.has(id) ? owners.get(id) : records.ownerOf(id)) },
      headerOf: async id => headers.get(id) ?? headerOf(id),
      ofDirectory: dir => {
        let found = byDirectory.get(dir)
        if (found === undefined) byDirectory.set(dir, found = ofDirectory(dir))
        return found
      },
      bindings: {
        keyOf: async workspace => {
          // 凭归属记录认到的没有主文件夹，和凭账认到的分开取：后者还要核对主文件夹
          const id = JSON.stringify([workspace.id, workspace.mainDirectory])
          let entry = known.get(id)
          if (entry === undefined) known.set(id, entry = { workspace, key: bindings.keyOf(workspace), members: new Set() })
          else entry.members.add(current)
          return entry.key
        },
        // 只要项目键，不问项目现在的文件夹：每问一次都要把对照文件重读一遍
        folderOf: async () => undefined,
      },
      turnAttributionOf: () => undefined,
    })

    const keys: Array<string | undefined> = []
    const failures: unknown[] = []
    for (const { id, cwd, parentSessionId, delegationDepth } of listed) {
      current = id
      try {
        keys.push((await ofSession({ sessionId: id, cwd, parentSessionId, delegationDepth })).projectKey)
      } catch (err) {
        keys.push(undefined)
        failures.push(err)
      }
    }
    if (failures.length > 0) deps.log.warn(`[plastic-memory] ${failures.length} 场对话没认出归哪个项目，这次按没有项目算：${errorLogLine(failures[0])}`)
    await Promise.all([...known.values()].filter(({ members }) => members.size > 0)
      .map(({ workspace, members }) => bindings.keyOf({ ...workspace, sessionIds: [...workspace.sessionIds, ...members] })))
    return keys
  }
}
