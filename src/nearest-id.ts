import { isMemoryIdShaped, type MemoryRecord } from './record-schema.ts'
import { guideName } from './secrets.ts'
import { isCompleteRead } from './storage/table.ts'
import type { MemoryStore, QueryScope } from './store.ts'

/**
 * 抄错的 id 最多差几步还推荐：只认差一两位的。模拟 500、5,000 条按秒建的记忆、各种抄错样本，距离 2 以内并列 0、误配 0；
 * 再放宽就容易指到另一条真实记忆。
 */
const NEAREST_MAX_DISTANCE = 2

/**
 * 受限 Damerau–Levenshtein（OSA）距离：插入、删除、替换、相邻两字符对调各算 1，同一段不重复编辑。
 * 抄 id 时最常见的是漏一位、多一位、错一位、两位颠倒，对调按一步算才不会把「颠倒」看得比「错两位」还远。
 */
function osaDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0]![j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let best = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, d[i - 2]![j - 2]! + 1)
      d[i]![j] = best
    }
  }
  return d[a.length]![b.length]!
}

/** 距离最近、且最近处只有一条的记录；最近处并列或都超出阈值时为 undefined，不替模型猜。 */
function nearestOf(id: string, records: readonly MemoryRecord[]): MemoryRecord | undefined {
  let best: MemoryRecord | undefined
  let bestDistance = NEAREST_MAX_DISTANCE + 1
  let isTied = false
  for (const r of records) {
    // 长度差就是距离的下限：差得多的不用算
    if (Math.abs(r.id.length - id.length) > NEAREST_MAX_DISTANCE) continue
    const distance = osaDistance(id, r.id)
    if (distance < bestDistance) {
      best = r
      bestDistance = distance
      isTied = false
    } else if (distance === bestDistance) isTied = true
  }
  return isTied ? undefined : best
}

/**
 * 给定位不到的 id 配一句提示（不带句末标点，接在调用方原有的原因后面）：最近处只有一条时点名它的完整 id 和名称，
 * 并列或没有时请模型重新确认；这次读不全时不推荐（没读出来的那条可能才是对的），说明有记忆没读出来。
 * 候选范围是 scope 里在用的记忆，含已过期和未生效的（这里只核对 id，不按有效期筛）；exclude 里的不推荐，
 * id 不合入口形状校验的（手建带空白这类）也不推荐：照着重发会在入口被拒。
 * 返回的函数第一次用到时才读一次存储，同一次调用里几个 id 共用这次读数。只给提示，不自动改用候选。
 */
export function nearestIdHint(store: MemoryStore, scope: QueryScope, exclude: ReadonlySet<string> = new Set()): (id: string) => Promise<string> {
  let read: ReturnType<MemoryStore['queryScope']> | undefined
  return async (id) => {
    read ??= store.queryScope({ scope, status: ['active'] })
    const result = await read
    if (!isCompleteRead(result)) return '这次有记忆没读出来，没法核对最接近的 id，稍后重试或用 memory_search 确认'
    const nearest = nearestOf(id, result.records.filter(r => !exclude.has(r.id) && isMemoryIdShaped(r.id)))
    return nearest === undefined ? '请用 memory_search 或主题列表重新确认 id' : `最接近的是 ${nearest.id}（${guideName(nearest)}），如果是这条，用这个 id 重发`
  }
}
