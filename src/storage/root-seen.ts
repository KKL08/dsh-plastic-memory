import { dirname } from 'node:path'
import { classifyRootEntries } from './root-entries.ts'
import { isIncompleteNote, type RootCensus, type WorkspaceDirListing } from './table.ts'

/**
 * 取 listing 的那一次把记忆根看全了：要拿「清单里没有这个项目」当「项目不在了」、据此清东西的地方，清之前问它。
 * 三样都满足才算：清单没有缺标记、读不了的目录；名单快照没有核实不了的路径（断掉的链接清单不列、也不出说明）；
 * 此刻认得出是项目的链接，清单里都有（取清单时标记读失败一次、现在又读得出的，漏在清单里而不在名单快照里）。
 * 只管清单全不全，不管之后按项目读文件读没读全。取不到名单快照、根目录列不出时算没看全。
 */
export async function isRootSeen(
  store: { readonly globalDir: string; census(): Promise<RootCensus | undefined> }, listing: WorkspaceDirListing,
): Promise<boolean> {
  if (listing.directoryNotes.some(isIncompleteNote)) return false
  const census = await store.census()
  if (census === undefined || census.unverified.length > 0) return false
  const listed = new Set([...listing.entries, ...(listing.unreadable ?? [])].map(e => e.dir))
  try {
    const entries = await classifyRootEntries(dirname(store.globalDir))
    return entries.every(e => e.kind !== 'unverified' && (e.kind !== 'linked-project' || listed.has(e.path)))
  } catch {
    return false
  }
}
