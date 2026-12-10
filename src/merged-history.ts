import type { MergedInto } from './record-schema.ts'
import { GLOBAL_SCOPE_KEY, scopeOfLedger } from './scope.ts'
import { byVersionEnd, freeVersionId, layerOf, versionOfMerged, versionToPlace, type HistoryVersion, type VersionListing } from './storage/history.ts'
import { isCompleteRead, type LocatedRecord } from './storage/table.ts'
import type { MemoryStore } from './store.ts'


/**
 * 一条记忆的历史版本，连同会留到它名下的那些版本。读历史的地方（历史模式、历史界面、时间线）都用它。
 * 自己目录里的版本全列（含以前物理放过来、搬过来的）；另外虚拟列出「并成了这条的版本、还在最近删除里」的那些记录各自那一版：
 * 它们物理删除时只有这一版会放到这条名下（carryMergedHistory），所以只列这一版，不列它们自己的历史；去向是「合并」的、
 * 含密钥的一版都不放，也就不列（同一个判定 versionToPlace，判这次读到的内容）。并进来的版本带 mergedFrom（原记忆 id）：列表里标「并入自」，时间线不画成这条自己的段。
 * 编号：这条自己目录里的版本先占号，并进来的每条按删除先后（同一时刻的按作用域键、id）各占一个号，撞了按 freeVersionId 往后找，
 * 和物理放的时候按实际文件名占名是同一规则（FileVersionHistory.place）。只有一条待放、这条自己的版本期间没变时，清扫前列出的号就是清扫后的文件名。
 * 不承诺号不变的情形：几条撞号、实际放的先后和上面的排法不同；清扫前这条自己的版本变了（疏化删掉一版、撤销撤回一版、新留一版）；
 * 这条自己的历史里有读不出的版本文件（它也占着名字，这里不知道）。
 * isComplete：自己这份读全，且找待放记录的那次全库读取满足 isCompleteRead。
 */
export async function historyWithMerged(store: Pick<MemoryStore, 'history' | 'readRaw' | 'get'>, found: Pick<LocatedRecord, 'dir' | 'record'>): Promise<VersionListing> {
  const own = await store.history.list(layerOf(found), found.record.id)
  const ownKey = found.record.scope === 'global' ? GLOBAL_SCOPE_KEY : found.record.workspacePath ?? ''
  // 还在最近删除里、并成了这条的版本的：全局和各项目都看（项目记忆可以并进全局的）。认法和物理删除时找去向那条的一样：
  // 按记下的作用域认；这条在全局、记下的作用域里已经没有这个 id（并进来之后被提升了）也算
  const isHere = async (into: MergedInto) => into.id === found.record.id && (into.scopeKey === ownKey
    || (ownKey === GLOBAL_SCOPE_KEY && (await store.get(into.id, scopeOfLedger(into.scopeKey))) === undefined))
  const pending: LocatedRecord[] = []
  const read = await store.readRaw(undefined, { includeArchive: true })
  for (const r of read.records) {
    const into = r.record.status === 'deleted' ? versionToPlace(r.record) : undefined
    if (into !== undefined && await isHere(into)) pending.push(r)
  }
  const taken = new Set(own.versions.map(v => v.versionId))
  pending.sort((a, b) => (a.record.deletedAt ?? 0) - (b.record.deletedAt ?? 0) || scopeKeyOf(a).localeCompare(scopeKeyOf(b)) || a.record.id.localeCompare(b.record.id))
  const merged = pending.map(({ record }) => {
    const version = versionOfMerged(record)
    return { ...version, versionId: claimVersionId(version.versionId, taken) }
  })
  return { versions: [...own.versions, ...merged].sort(byVersionEnd), isComplete: own.isComplete && isCompleteRead(read) }
}

const scopeKeyOf = (found: Pick<LocatedRecord, 'record'>) => (found.record.scope === 'global' ? GLOBAL_SCOPE_KEY : found.record.workspacePath ?? '')

/** 物理删除时放那一版的占名（FileVersionHistory.place）：想要的号被占了，按 freeVersionId 往后找，试过的都算占着。 */
function claimVersionId(wanted: string, taken: Set<string>): string {
  const tried: string[] = []
  let candidate = wanted
  while (taken.has(candidate)) {
    tried.push(candidate)
    candidate = freeVersionId(wanted, tried)
  }
  taken.add(candidate)
  return candidate
}

/**
 * 按版本标识读一版：先读这条自己目录里的那一版，没有再到并进来的版本里找（被替代方物理删除前，那一版只在它自己的记录里），
 * 并进来的按 historyWithMerged 编的号认（撞号的带序号，和物理删除之后放过来的文件名相同）。
 * found 读到了；unreadable 文件在、读不出或解析不了；missing 没找到，isComplete 为假时历史还有读不出的部分，不能断定它已经不在。
 * versionId 由调用方先按 VERSION_ID_PATTERN 校验过。
 */
export async function readHistoryVersion(
  store: Pick<MemoryStore, 'history' | 'readRaw' | 'get'>, found: Pick<LocatedRecord, 'dir' | 'record'>, versionId: string,
): Promise<{ kind: 'found'; version: HistoryVersion } | { kind: 'unreadable' } | { kind: 'missing'; isComplete: boolean }> {
  const read = await store.history.read(layerOf(found), found.record.id, versionId)
  if (read.kind !== 'missing') return read
  const listing = await historyWithMerged(store, found)
  const merged = listing.versions.find(v => v.versionId === versionId && v.mergedFrom !== undefined)
  return merged !== undefined ? { kind: 'found', version: merged } : { kind: 'missing', isComplete: listing.isComplete }
}
