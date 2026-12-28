import { basename, dirname } from 'node:path'
import type { MemoryRecord } from '../record-schema.ts'
import type { MemoryStore } from '../store.ts'
import { premiseDigest, reachableScopes } from '../links.ts'
import { ARCHIVE_DIR } from '../storage/paths.ts'
import { isIncompleteNote, type LinkRef } from '../storage/table.ts'
import { maskDiagnostic, maskSecretSurface } from '../secrets.ts'
import { sameScope, scopeAt, scopeOfMemory, type Scope } from '../scope.ts'

// 撤销的「记成前提也算动过」只有这一份：撤销会让一条记忆现在这一版对不上，而有在用的记忆把这一版记成了依据，就挡住。
// 快照引擎和回执引擎在预检和写入段里都问这里。按撤销的效果判，不按处理种类列举。

/** 挡住时点名几条依赖方：界面一句话写得下的名字数，其余只报总数。 */
export const PREMISE_DEPENDENTS_SHOWN = 3

/**
 * 撤销被前提挡住的原因。premise：有在用的记忆把 memoryId 现在这一版记成了依据，撤销后对不上或够不着；dependents 是点名的前几条，
 * dependentCount 是总数。unreadable：反向查询读不全，或查到的依赖方此刻定位不到在用的、它那一层又有读不出的文件（只在归档里的不算），查不清有没有依赖方；
 * dir 是读不出的那个目录、或读不出的文件所在的目录（查的时候又读得出了就没有）：会显示给人看，文件名来自记忆名、不带，目录名里的密钥遮掉。
 */
export type PremiseBlock =
  | { reason: 'premise'; memoryId: string; dependents: Array<{ id: string; name: string }>; dependentCount: number }
  | { reason: 'unreadable'; memoryId: string; dir?: string }

type PremiseStore = Pick<MemoryStore, 'globalDir' | 'indexedLinksTo' | 'listWorkspaceDirs' | 'locateChecked' | 'readRaw'>

/**
 * 把 now（这条记忆此刻的样子）撤成 after 会不会挡住。三种效果才查依赖方：前提指纹（premiseDigest）变了、从在用变成不在用、
 * 搬到项目里（有的依赖方可能够不着）；都不是就不查，直接放行。依赖方要在用（归档里的不算）、记的摘要等于 now 的，
 * 并且撤销后对不上（前两种效果）或从它的作用域够不着 after。
 * 反向查询按派生库的目标索引查（MemoryStore.indexedLinksTo，进写锁）：在写入段里调就是段内复核。手改文件加的前提要等下次整份核对才看得到。
 * 反向查询读不全时回 unreadable：全局记忆任何一个项目目录读不了，都会挡住改它内容的撤销，直到修好。
 * now 为 undefined（此刻不在）时没有「现在这一版」，不挡。
 */
export async function premiseBlockOf(store: PremiseStore, now: MemoryRecord | undefined, after: MemoryRecord): Promise<PremiseBlock | undefined> {
  if (now === undefined) return undefined
  const nowScope = scopeOfMemory(now)!
  const afterScope = scopeOfMemory(after)!
  const digest = premiseDigest(now)
  const isMismatched = premiseDigest(after) !== digest || (now.status === 'active' && after.status !== 'active')
  const isMovedIntoProject = afterScope.kind === 'workspace' && !sameScope(nowScope, afterScope)
  if (!isMismatched && !isMovedIntoProject) return undefined
  const found = await store.indexedLinksTo(now.id, nowScope)
  if (!found.isComplete) {
    return unreadableBlock(now.id, await unreadableDir(store, nowScope))
  }
  const refs = found.refs.filter(r => r.kind === 'premise' && r.isArchived !== true && r.digest === digest)
  if (refs.length === 0) return undefined
  const scopeOf = await sourceScopes(store, nowScope)
  const dependents: Array<{ id: string; name: string }> = []
  for (const ref of refs) {
    const source = scopeOf(ref)
    if (source === undefined) return unreadableBlock(now.id, ref.sourceDir)
    if (!isMismatched && reachableScopes(source).some(s => sameScope(s, afterScope))) continue
    // 确认没有的不再依赖它：预检不在写入段里，反向查询之后可能被删掉、搬走；派生库里也可能还留着手删文件的行，要等下次整份核对才清。
    // 它那一层有读不出的文件时确认不了（读不出的可能就是它），挡住；归档里找到一份、在用的那份读不出，同样确认不了。
    // 只有归档里读不出的不挡：归档里的不在用，藏不了在用的依赖方
    const located = await store.locateChecked(ref.sourceId, source)
    const unread = located.unread.find(u => basename(u.dir) !== ARCHIVE_DIR)
    if (unread !== undefined) return unreadableBlock(now.id, unread.dir)
    // 名称会进界面和对话里的命令摘要，和界面其余给出记忆名称的地方一样遮密钥
    if (located.value !== undefined) dependents.push({ id: ref.sourceId, name: maskSecretSurface(located.value.record).name })
  }
  if (dependents.length === 0) return undefined
  return { reason: 'premise', memoryId: now.id, dependents: dependents.slice(0, PREMISE_DEPENDENTS_SHOWN), dependentCount: dependents.length }
}

/**
 * 依赖方在哪个作用域（按来源目录还原）：项目记忆的反向查询只看本项目，来源都在本项目；全局记忆的看全局和各项目，
 * 来源目录是哪个项目的就是哪个项目。反向查询刚列着的目录，这一次清单里没有，认不出是哪个项目的：为 undefined。
 */
async function sourceScopes(store: PremiseStore, scope: Scope): Promise<(ref: LinkRef) => Scope | undefined> {
  if (scope.kind === 'workspace') return () => scope
  const projects = new Map((await store.listWorkspaceDirs()).entries.map(e => [e.dir, e.workspacePath]))
  return ({ sourceDir }) => {
    if (sourceDir === undefined || sourceDir === store.globalDir) return scope
    const workspacePath = projects.get(sourceDir)
    return workspacePath === undefined ? undefined : scopeAt(workspacePath)
  }
}

const unreadableBlock = (memoryId: string, dir: string | undefined): PremiseBlock =>
  ({ reason: 'unreadable', memoryId, ...(dir !== undefined ? { dir: maskDiagnostic(dir) } : {}) })

/** 反向查询读不全时，读不出的是哪个目录、哪个目录里的文件：和反向查询同一批目录（全局记忆是全局加各项目），连同归档读一遍。 */
async function unreadableDir(store: PremiseStore, scope: Scope): Promise<string | undefined> {
  const read = await store.readRaw(scope.kind === 'global' ? undefined : scope, { includeArchive: true })
  const file = read.quarantined[0]?.path ?? read.listedUnread?.[0]
  const dir = read.directoryNotes.find(isIncompleteNote)?.path ?? (file === undefined ? undefined : dirname(file))
  return dir ?? (scope.kind === 'global' ? (await store.listWorkspaceDirs()).unverifiedProjects?.[0]?.dir : undefined)
}
