import { maskDiagnostic } from '../secrets.ts'
import { absoluteLinkTarget, probePath, type PathProbe } from './path-probe.ts'
import type { QuarantineEntry, ScopeReadResult } from './table.ts'

/** 一个作用域这次读取里读不出的文件：解析失败的坏文件，加列得出、没读成的（classifyListedUnread）。待处理卡和搁置核对同一口径。 */
export async function unreadableFilesOf(read: Pick<ScopeReadResult, 'quarantined' | 'listedUnread'>): Promise<QuarantineEntry[]> {
  return [...read.quarantined, ...await classifyListedUnread(read.listedUnread ?? [])]
}

/**
 * 读取时列得出、却没读成的路径（ScopeReadResult.listedUnread）逐条再探测一次，挑出要当成「读不出的文件」提示用户的，
 * 形状同解析失败的文件（QuarantineEntry），调用方并进同一份清单。预读和注入计数都调它，卡片张数和注入里的条数同一口径。
 * - 已经不在（列出之后被删）、恢复成普通文件或目录：丢掉，下次读取照常。
 * - 断掉的符号链接：记成断链，原因写完整路径和目标；相对目标按链接所在目录的真实位置换成绝对路径，readlink 读不出写「?」。
 * - 存在、既不是普通文件也不是目录（命名管道、套接字，或指向它们的链接）：记成「不是普通文件」。
 * - 探测本身报错（读完之后权限变了、链接改成了环）：按坏文件记系统原话，同读文件出错时的写法。
 * 原因先中英并写，再写路径事实；整句过 maskDiagnostic，路径和目标都来自磁盘上的名字。读文件和这次探测之间状态可能变，不加锁。
 */
export async function classifyListedUnread(paths: readonly string[]): Promise<QuarantineEntry[]> {
  const entries: QuarantineEntry[] = []
  for (const path of paths) {
    let probe: PathProbe
    try {
      probe = await probePath(path)
    } catch (err) {
      entries.push({ path, stage: 'read', error: maskDiagnostic(err instanceof Error ? err.message : String(err)) })
      continue
    }
    if (probe.kind === 'broken-link') {
      const target = probe.target === undefined ? '?' : await absoluteLinkTarget(path, probe.target)
      entries.push({ path, stage: 'read', error: maskDiagnostic(`符号链接指向的文件不在 / Symbolic link target is missing：${path} → ${target}`) })
    } else if (probe.kind === 'present' && !probe.stats.isFile() && !probe.stats.isDirectory()) {
      entries.push({ path, stage: 'read', error: maskDiagnostic(`不是普通文件 / Not a regular file：${path}`) })
    }
  }
  return entries
}
