/**
 * 撤回一次还原时主题索引怎么改回：三方比对还原前包里的索引（before）、还原做完那一刻的索引（after）、此刻的索引（now），
 * 只把「此刻仍等于还原后的样子」的那几处改回还原前；还原之后被人动过的按现状留着。先执行主题操作，再核对并删除指定空页。
 * 主题页按页文件名认（改名不换页），记忆按所在的页认。
 */
import { readIndex, topicsNamed, UNSORTED_TITLE, type IndexFiles, type Topic } from '../topic-index.ts'
import { bodyDigest, entrySectionDigest, type IndexOp } from '../topic-ops.ts'

/** 读出来的一份索引（同 readIndex 的结果）。 */
export interface ParsedIndex { topics: Topic[]; unsorted: string[] }

/** 记忆在「未整理」里，或不在索引里（不在用）。带 \u0000 开头，和任何页文件名都撞不上。 */
const UNSORTED = '\u0000unsorted'

/** 每条记忆所在的页（一条记在多页时取第一页）。 */
function pageOfMemory(index: ParsedIndex): Map<string, string> {
  const out = new Map<string, string>()
  for (const topic of index.topics) for (const id of topic.memberIds) if (!out.has(id)) out.set(id, topic.fileName)
  return out
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

/**
 * 按先后执行的主题操作。edited 是还原之后写过字的页（见 editedPages）：用户给这一页写了字就是动过这一页，按现状整页留着，
 * 页不并、不删，此刻在这一页上的成员也不挪走（只挪成员会剩下一个有说明没成员的空页）。
 * 1. 名字、说明：页在三份里都在，此刻仍等于还原后、还原后不同于还原前的，改回还原前（改名撞上此刻别的页的名字或曾用名时不改）。
 * 2. 归属：还原前在某个主题里的记忆，此刻所在的页仍等于还原后所在的页、又不是还原前那一页、也不是写过字的页的，挪回还原前那一页；
 *    那一页此刻不在就按还原前的名字和说明新建。还原后不在用的记忆当作在「未整理」（撤回让它回到在用后，维护把它放进「未整理」）。
 *    还原前在「未整理」的最后归回，「未整理」不能作为并页目标。
 * 3. 空出来的页：还原前没有、名字仍等于还原后、不是写过字的页、此刻成员都是还原后就在的
 *    且在第 2 步全被挪回别处的页（中途停下时可能已经空了），并进它成员挪去的第一页（已经空了的，并进它还原后的成员在还原前所在的页）。没有并入目标的列入待删空页。
 * 4. 成员顺序（「未整理」也算一页）：页在三份里都在，此刻和还原后都在这一页的成员先后没变过的，把还原前就在这一页的成员（含第 2 步挪回来的）
 *    按还原前的先后排进它们占着的位置，别的成员（还原之后新放进来的）留在原位。
 * 5. 主题顺序：三份共有的页相对先后没变过的，按还原前的先后排回原位，其他页不动。
 */
export function undoTopicOps(before: ParsedIndex, after: ParsedIndex, now: ParsedIndex, edited: ReadonlySet<string>): { ops: IndexOp[]; removePages: Set<string> } {
  const ops: IndexOp[] = []
  const was = new Map(before.topics.map(t => [t.fileName, t]))
  const then = new Map(after.topics.map(t => [t.fileName, t]))
  const cur = new Map(now.topics.map(t => [t.fileName, t]))
  // 页此刻的名字，随改名更新：后面的操作按它指页
  const nameOf = new Map(now.topics.map(t => [t.fileName, t.name]))

  for (const [page, b] of was) {
    const a = then.get(page)
    const n = cur.get(page)
    if (a === undefined || n === undefined) continue
    const isNameTaken = topicsNamed(now.topics.filter(t => t.fileName !== page), b.name).length > 0
    if (n.name === a.name && a.name !== b.name && !isNameTaken) {
      ops.push({ kind: 'rename', topic: n.name, name: b.name })
      nameOf.set(page, b.name)
    }
    if (n.about === a.about && a.about !== b.about) ops.push({ kind: 'describe', topic: nameOf.get(page)!, about: b.about })
  }

  const wasAt = pageOfMemory(before)
  const thenAt = pageOfMemory(after)
  const nowAt = pageOfMemory(now)
  const nowUnsorted = new Set(now.unsorted)
  const moves = new Map<string, { from: string; to: string; about: string; memoryIds: string[] }>()
  // 每页成员挪去的第一页：空出来的页并进去
  const movedTo = new Map<string, string>()
  const unsorted = { fileName: UNSORTED, name: UNSORTED_TITLE, about: '', memberIds: before.unsorted }
  for (const b of [...before.topics, unsorted]) {
    for (const id of b.memberIds) {
      if ((wasAt.get(id) ?? UNSORTED) !== b.fileName) continue
      const nowPage = nowAt.get(id) ?? (nowUnsorted.has(id) ? UNSORTED : undefined)
      if (nowPage === undefined || nowPage === b.fileName || nowPage !== (thenAt.get(id) ?? UNSORTED)) continue
      if (edited.has(nowPage)) continue
      const from = nowPage === UNSORTED ? UNSORTED_TITLE : nameOf.get(nowPage)!
      const to = nameOf.get(b.fileName) ?? b.name
      const key = `${from}\n${to}`
      const move = moves.get(key) ?? { from, to, about: b.about, memoryIds: [] }
      move.memoryIds.push(id)
      moves.set(key, move)
      if (b !== unsorted && nowPage !== UNSORTED && !movedTo.has(nowPage)) movedTo.set(nowPage, to)
    }
  }
  for (const { from, to, about, memoryIds } of moves.values()) ops.push({ kind: 'assign', memoryIds, from, to, about })

  const removePages = new Set<string>()
  const leaving = new Set([...moves.values()].flatMap(m => m.memoryIds))
  for (const [page, a] of then) {
    const n = cur.get(page)
    if (was.has(page) || n === undefined || n.name !== a.name || edited.has(page)) continue
    // 此刻的成员都是还原后就在的、挪回之后一条不剩：这一页空了（中途停下时可能已经是空页）
    if (!n.memberIds.every(id => a.memberIds.includes(id) && leaving.has(id))) continue
    const home = a.memberIds.map(id => wasAt.get(id)).find(p => p !== undefined && nameOf.has(p))
    const into = movedTo.get(page) ?? (home === undefined ? undefined : nameOf.get(home))
    if (into !== undefined) ops.push({ kind: 'merge', from: [n.name], into })
    else removePages.add(page)
    // 并掉的页名会成为目标页的曾用名，排序时不能再用它指页。
    cur.delete(page)
  }

  // 三份里都在的页（含「未整理」）：页、此刻的名字，和三份里各自的成员
  const pages: Array<{ name: string; b: readonly string[]; a: readonly string[]; n: readonly string[] }> = [
    { name: UNSORTED_TITLE, b: before.unsorted, a: after.unsorted, n: now.unsorted },
  ]
  for (const [page, topic] of was) {
    const a = then.get(page)
    const n = cur.get(page)
    if (a !== undefined && n !== undefined) pages.push({ name: nameOf.get(page)!, b: topic.memberIds, a: a.memberIds, n: n.memberIds })
  }
  for (const { name, b, a, n } of pages) {
    const inAfter = new Set(a)
    const inNow = new Set(n)
    if (!sameList(n.filter(id => inAfter.has(id)), a.filter(id => inNow.has(id)))) continue
    // 挪完之后这一页的成员：挪走的去掉，挪回来的放在页首（同 assign 落位），后挪的那批在上面
    const arriving = [...moves.values()].filter(m => m.to === name).reverse().flatMap(m => m.memoryIds)
    const projected = [...arriving, ...n.filter(id => !leaving.has(id))]
    const wasHere = new Set(b)
    const queue = b.filter(id => projected.includes(id))
    const order = projected.map(id => (wasHere.has(id) ? queue.shift()! : id))
    if (!sameList(order, projected)) ops.push({ kind: 'order-members', topic: name, order })
  }

  const common = (page: string) => was.has(page) && then.has(page) && cur.has(page)
  const current = [...cur.keys()]
  if (sameList(current.filter(common), [...then.keys()].filter(common))) {
    const queue = [...was.keys()].filter(common)
    const ordered = current.map(page => common(page) ? queue.shift()! : page)
    if (!sameList(ordered, current)) ops.push({ kind: 'order-topics', order: ordered.map(page => nameOf.get(page)!) })
  }
  return { ops, removePages }
}

/**
 * 还原之后写过字的页：还原做完那一刻（after）和此刻（now）都在的主题，主题页里成员行之外的文字（标题、曾用名、手写的备注）
 * 或入口里这一页那一节的文字（标题、说明、说明之外另写的段落）不一样的页文件名。比法同并页前的删页核对：成员行、空行、行尾的 \r 不算。
 */
export function editedPages(after: IndexFiles, now: IndexFiles): Set<string> {
  const nowNames = new Map(readIndex(now).topics.map(t => [t.fileName, t.name]))
  return new Set(readIndex(after).topics.filter(({ fileName: page, name }) => {
    const nowName = nowNames.get(page)
    return nowName !== undefined && (bodyDigest(now.pages[page]!) !== bodyDigest(after.pages[page]!)
      || entrySectionDigest(now.entry, page, nowName) !== entrySectionDigest(after.entry, page, name))
  }).map(t => t.fileName))
}
