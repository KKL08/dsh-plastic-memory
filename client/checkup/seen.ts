/**
 * 「新」和「看过这次结果」的本地记录，存在浏览器本地（localStorage）：桌面版和 web 版各存各的，同一条新条目两边各标一次。
 * 按体检标识存：这次体检新增的条目里显示过的（条目身份 pendingItemKey）、看过这次结果的范围（体检键 checkupKey）。
 * 只留体检视图里还在的那几次体检（各范围最近一次结果和「全部」那条），每次写入时清掉别的。
 * 读写都包 try/catch：存储不可用时当作什么都没看过、什么都记不下，页面照常显示（「新」和概览卡上的新增每次进来都在）。
 * 「离开再回来」：进入一个范围（换范围、重开记忆页）时读一份快照（useVisitSeen），停在这个范围期间按快照显示，
 * 页签之间来回切换不算新的一次；显示过的随即写进记录，下次进入这个范围再读就不标了。在待处理页签里看过就算看过这次结果（unseenResults）。
 */
import { useMemo, useState } from 'react'
import { z } from 'zod'
import { checkupKey, sameScope, SCOPE_KEYS, type CheckupResult, type CheckupView, type Scope } from '../../src/gui/contract.ts'
import { todoItemKey, type TodoItem } from '../pending/items.ts'

export const SEEN_STORAGE_KEY = 'dsh-plastic-memory.gui.checkupSeen'

const seenSchema = z.object({
  checkups: z.array(z.object({ id: z.string(), keys: z.array(z.string()), scopes: z.array(z.string()) })),
})
export type Seen = z.infer<typeof seenSchema>

const EMPTY: Seen = { checkups: [] }

export function readSeen(): Seen {
  try {
    const raw = localStorage.getItem(SEEN_STORAGE_KEY)
    if (raw === null) return EMPTY
    const parsed = seenSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : EMPTY
  } catch {
    return EMPTY
  }
}

/** 一条记录：这次体检里显示过的条目，和 / 或看过结果的范围。 */
export interface SeenMark { checkupId: string; keys?: readonly string[]; scope?: string }

/** 记下 marks；只留 view 里还在的体检。内容没变不写。 */
export function markSeen(view: CheckupView, marks: readonly SeenMark[]): void {
  if (marks.length === 0) return
  const live = new Set(checkupResults(view).map(r => r.result.checkupId))
  const before = readSeen()
  const byId = new Map(before.checkups.filter(c => live.has(c.id)).map(c => [c.id, { ...c }]))
  for (const mark of marks) {
    if (!live.has(mark.checkupId)) continue
    const entry = byId.get(mark.checkupId) ?? { id: mark.checkupId, keys: [], scopes: [] }
    entry.keys = [...new Set([...entry.keys, ...mark.keys ?? []])]
    if (mark.scope !== undefined && !entry.scopes.includes(mark.scope)) entry.scopes = [...entry.scopes, mark.scope]
    byId.set(mark.checkupId, entry)
  }
  const next: Seen = { checkups: [...byId.values()] }
  const text = JSON.stringify(next)
  if (text === JSON.stringify(before)) return
  try { localStorage.setItem(SEEN_STORAGE_KEY, text) } catch { /* 记不下：下次进来照旧标 */ }
}

/** hook：这次停留进入时读的记录；visitKey（范围键）变了就重读。 */
export function useVisitSeen(visitKey: string): Seen {
  const [visit, setVisit] = useState(() => ({ key: visitKey, seen: readSeen() }))
  if (visit.key === visitKey) return visit.seen
  const next = { key: visitKey, seen: readSeen() }
  setVisit(next)
  return next.seen
}

export function isResultSeen(seen: Seen, checkupId: string, scope: string): boolean {
  return seen.checkups.some(c => c.id === checkupId && c.scopes.includes(scope))
}

/** 体检视图里的全部结果：「全部」那条（范围键 all）和各范围最近一次的。 */
export function checkupResults(view: CheckupView | undefined): Array<{ scope: string; result: CheckupResult }> {
  if (view === undefined) return []
  const out: Array<{ scope: string; result: CheckupResult }> = []
  if (view.allResult !== null) out.push({ scope: SCOPE_KEYS.all, result: view.allResult })
  for (const s of view.scopes) {
    if (s.lastResult !== null) out.push({ scope: checkupKey(s.scope), result: s.lastResult })
  }
  return out
}

/** 条目身份 → 把它算作新增的那几次体检（项目体检顺带发现的全局新增也算）。 */
export function newItemIndex(view: CheckupView | undefined): Map<string, string[]> {
  const index = new Map<string, string[]>()
  for (const { result } of checkupResults(view)) {
    for (const key of [...result.added.keys, ...result.globalAdded?.keys ?? []]) {
      const ids = index.get(key) ?? []
      if (!ids.includes(result.checkupId)) index.set(key, [...ids, result.checkupId])
    }
  }
  return index
}

/** 这一趟里条目算不算「新」：有哪次体检把它算作新增、而进入时的记录里它在那次体检下还没显示过。 */
export function isNewItem(index: ReadonlyMap<string, readonly string[]>, seen: Seen, key: string): boolean {
  return (index.get(key) ?? []).some(id => !seen.checkups.some(c => c.id === id && c.keys.includes(key)))
}

/**
 * hook：待处理卡上的「新」，待处理页和「需要你决策的事」共用。isNew 判一条算不算新；newFirst 把带「新」的排在前面
 * （各档按级别分开画，整体稳定排序即可）；onShownNew 把列表显示出来的「新」条目随即记下。体检视图没读到时什么都不记。
 */
export function useNewItems(checkups: CheckupView | undefined, seen: Seen): {
  isNew: (item: TodoItem) => boolean
  newFirst: <T extends TodoItem>(items: readonly T[]) => T[]
  onShownNew: (keys: readonly string[]) => void
} {
  const index = useMemo(() => newItemIndex(checkups), [checkups])
  const isNew = (item: TodoItem) => isNewItem(index, seen, todoItemKey(item))
  return {
    isNew,
    newFirst: items => items.map(item => ({ item, isNew: isNew(item) })).sort((a, b) => Number(b.isNew) - Number(a.isNew)).map(({ item }) => item),
    onShownNew: (keys) => {
      if (checkups === undefined) return
      markSeen(checkups, keys.flatMap(key => (index.get(key) ?? []).map(checkupId => ({ checkupId, keys: [key] }))))
    },
  }
}

/**
 * 这个范围的概览卡此刻显示的、还没看过的结果，记成「看过」要写的几条。项目和全局：这个范围最近一次结果；
 * 「全部」：「全部」那次体检的结果，和合计那一行里的各次自动体检（有新增才出那一行）。
 */
export function unseenResults(scope: Scope | { kind: 'all' }, seen: Seen, view: CheckupView): SeenMark[] {
  const key = checkupKey(scope)
  if (scope.kind !== 'all') {
    const last = view.scopes.find(s => sameScope(s.scope, scope))?.lastResult ?? null
    return last !== null && !isResultSeen(seen, last.checkupId, key) ? [{ checkupId: last.checkupId, scope: key }] : []
  }
  const marks: SeenMark[] = []
  if (view.allResult !== null && !isResultSeen(seen, view.allResult.checkupId, key)) marks.push({ checkupId: view.allResult.checkupId, scope: key })
  const autos = unseenAutoResults(view, seen)
  if (autos.some(r => addedCount(r) > 0)) for (const result of autos) marks.push({ checkupId: result.checkupId, scope: key })
  return marks
}

/** 「全部」合计那一行要算的自动体检结果：各范围最近一次的，在那个范围、在「全部」都还没看过。 */
export function unseenAutoResults(view: CheckupView | undefined, seen: Seen): CheckupResult[] {
  return checkupResults(view).filter(({ scope, result }) => scope !== SCOPE_KEYS.all && result.by === 'auto'
    && !isResultSeen(seen, result.checkupId, scope) && !isResultSeen(seen, result.checkupId, SCOPE_KEYS.all)).map(({ result }) => result)
}

/** 一次结果新增的件数（含全局里新增的）。 */
function addedCount(result: CheckupResult): number {
  return result.added.pending + result.added.advice + (result.globalAdded?.pending ?? 0) + (result.globalAdded?.advice ?? 0)
}
