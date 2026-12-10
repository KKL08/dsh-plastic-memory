import { orderedPages, type IndexFiles } from '../topic-index.ts'
import { emptyTopicRemoval, emptyTopicThreshold } from '../topic-ops.ts'
import { readIndexFiles, writeIndexFiles } from './index-store.ts'
import type { MemoryLogger } from './table.ts'

/**
 * 主题数快到上限时去掉空主题：读索引、数主题数、判线、算要删的页、写回、同步派生库，都在这一个函数里。
 * 调用方负责把它放进写入段。不写操作日志、不写回执：判定只看磁盘现状，中途断了下次重判就能补上。
 */

export interface EmptyTopicDeps {
  /** 整份替换一个文件（先写临时文件再改名）。 */
  write: (filePath: string, text: string) => Promise<void>
  /** 落盘前遮一遍手写文字里的密钥，和别的索引写回同一套规则。 */
  mask: (files: IndexFiles) => IndexFiles
  /** 写回之后把这一份索引记进派生库。 */
  record: (files: IndexFiles) => Promise<void>
  log: Pick<MemoryLogger, 'warn'>
}

/**
 * 这个记忆目录的主题数（「未整理」不算，空页算）到了 emptyTopicThreshold(maxTopics) 时，去掉所有空主题页和入口里它们的节
 * （判定见 emptyTopicRemoval），返回去掉的页；没到线、没有空页、没有索引时返回 undefined。
 *
 * - 数和判在同一次读取上做：数用原文，判在遮过的那份上算；写回时 before 传原文（writeIndexFiles 拿它和盘上逐字比），
 *   next 是遮过的那份。
 * - 失败（读不出索引、写回比对失败、派生库没同步成等）：记一行日志，不抛，返回 undefined，下次再判。
 */
export async function removeEmptyTopicPages(dir: string, maxTopics: number, deps: EmptyTopicDeps): Promise<string[] | undefined> {
  try {
    const raw = await readIndexFiles(dir)
    if (raw === undefined || orderedPages(raw).length < emptyTopicThreshold(maxTopics)) return undefined
    const removal = emptyTopicRemoval(deps.mask(raw))
    if (removal.deleted.length === 0) return undefined
    await writeIndexFiles(dir, raw, removal.files, deps.write, removal.deleted)
    await deps.record(removal.files)
    return removal.deleted
  } catch (err) {
    // 错误信息里可能带着主题页的路径（文件名取自主题名），日志只留错误种类
    const kind = (err as NodeJS.ErrnoException).code ?? (err as Error).name
    deps.log.warn(`[plastic-memory] 这次没去掉空主题，下次梦境运行再判（${kind}）`)
  }
  return undefined
}
