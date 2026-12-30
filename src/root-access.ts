import { mkdir } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { deleteHostGrant, hostGrantPath, readHostGrant, writeHostGrant } from './storage/host-grants.ts'
import { isSamePath, probePath } from './storage/path-probe.ts'
import { isCompletedMove, isSamePair, isUnfinishedMove, readRelocationMarker, relocationMarkerPath, type RootPair } from './storage/relocation-marker.ts'
import { relocationPlaces } from './storage/relocation-places.ts'
import { countMemories, hasUserContent } from './storage/root-content.ts'
import { pairingOf } from './storage/root-pairing.ts'
import {
  DSH_HOST, assertFormatSupported, createSharedSettings, deleteHostDescription, hostDescriptionPath, listHosts, listRegistryFiles, readFormatVersion, readHostDescription,
  readSharedSettings, registryPresence, writeHostDescription, type SharedSettings,
} from './storage/root-contract.ts'
import { describeError } from './storage/state-files.ts'
import { createPointer, ensureUserDir, listPointerCandidates, pointerPath, readPointer, writePointer } from './storage/user-pointer.ts'

/**
 * DSH 以外的宿主用哪个记忆根、能不能用。用哪个看路径指针，能不能用看用户的授权；接入、新建、撤销都要用户在本机确认之后才调。
 * 根一律按一对目录算：记忆根和它的本机状态目录。认不准就停下说明原因，不猜，也不另建一份记忆。
 */

/** 停在哪一步：前六步是每次用之前按顺序核的，choice 是用户选的根用不了。 */
type Step = 'pointer' | 'directories' | 'relocation' | 'format' | 'grant' | 'description' | 'choice'
/** 为什么停。missing 是确实没有，unreadable 是有、但读不出或不认识；mismatch 是和授权的那一对、或和记忆根对不上；not-offered 是现在不能这么选。 */
type Problem = 'missing' | 'unreadable' | 'unfinished' | 'newer' | 'mismatch' | 'not-offered'

/** message 说明原因和怎么办，可以直接给用户看。 */
export interface Stopped {
  kind: 'stopped'
  step: Step
  problem: Problem
  message: string
}

const stopped = (step: Step, problem: Problem, message: string): Stopped => ({ kind: 'stopped', step, problem, message })

export interface ReadyRoot {
  kind: 'ready'
  /** 路径原样来自指针：几个宿主落盘的路径才是同一种写法。 */
  root: RootPair
  /** 用不用全局记忆：自述里明写了要用才用，自述读不出时也不用。 */
  usesGlobal: boolean
}

/** 这个宿主有没有接入、目录和格式能不能用。每次操作前都问，只读。不看共享设置读不读得到，那个要另外核。 */
export async function checkAccess(host: string): Promise<ReadyRoot | Stopped> {
  const pointer = await readPointer()
  if (pointer.kind === 'missing') return stopped('pointer', 'missing', '还没有接入记忆库，请先接入。')
  if (pointer.kind === 'unreadable') return pointerUnreadable()
  const root = pairOf(pointer.value)
  const stop = await checkRoot(root) ?? await checkGrant(host, root)
  if (stop !== undefined) return stop
  const description = await readHostDescription(root.memoryRoot, host)
  if (description.kind === 'missing') return stopped('description', 'missing', '记忆库里没有这个应用的登记，请重新接入。')
  // 确定在、只是内容坏了的，算登记过；连在不在都看不了的不算
  const path = hostDescriptionPath(root.memoryRoot, host)
  if (description.kind === 'unreadable' && !(await isPresent(path))) {
    return stopped('description', 'unreadable', `看不了记忆库里有没有这个应用的登记，请检查它所在的目录：${path}`)
  }
  return { kind: 'ready', root, usesGlobal: description.kind === 'valid' && description.value.usesGlobal === true }
}

/** 这个位置上确定有东西；看不了的不算。 */
async function isPresent(path: string): Promise<boolean> {
  try {
    return (await probePath(path)).kind === 'present'
  } catch {
    return false
  }
}

const pairOf = ({ memoryRoot, localStateDir }: RootPair): RootPair => ({ memoryRoot, localStateDir })

const pointerUnreadable = () => stopped('pointer', 'unreadable', `记忆库的位置记录读不出来，请升级本插件；升级后仍然这样，请检查这个文件：${pointerPath()}`)

/** 这一对目录本身能不能用，不看授权。 */
async function checkRoot(root: RootPair): Promise<Stopped | undefined> {
  return await checkDirectory('记忆库', root.memoryRoot) ?? await checkDirectory('记忆库的本机状态目录', root.localStateDir)
    ?? await checkRelocation(root.memoryRoot) ?? checkFormat(root.memoryRoot)
}

async function checkDirectory(name: string, path: string): Promise<Stopped | undefined> {
  try {
    const probe = await probePath(path)
    if (probe.kind === 'present' && probe.stats.isDirectory()) return undefined
  } catch (err) {
    return stopped('directories', 'unreadable', `${name}读不了（${describeError(err)}），请检查这个目录的权限：${path}`)
  }
  return stopped('directories', 'missing', `找不到${name}：${path}`)
}

/**
 * 有没有搬到一半，和 DSH 看同一份标记：标记跟着记忆根走，指着老位置时要看新位置的。老位置上留着的那份是没搬成的，不算。
 */
async function checkRelocation(memoryRoot: string): Promise<Stopped | undefined> {
  const { legacy, current } = relocationPlaces()
  const markedRoot = memoryRoot === legacy.memoryRoot ? current.memoryRoot : memoryRoot
  const marker = await readRelocationMarker(markedRoot)
  if (marker.kind === 'unreadable') {
    return stopped('relocation', 'unreadable', `记忆库的搬家标记读不出来，请升级本插件；升级后仍然这样，请检查这个文件：${relocationMarkerPath(markedRoot)}`)
  }
  if (marker.kind === 'valid' && markedRoot === current.memoryRoot && isUnfinishedMove(marker.value, legacy, current)) {
    return stopped('relocation', 'unfinished', 'DeepSeek Harness 正在搬记忆，打开它一次再试。')
  }
  return undefined
}

function checkFormat(memoryRoot: string): Stopped | undefined {
  try {
    assertFormatSupported(memoryRoot)
    return undefined
  } catch (err) {
    return stopped('format', readFormatVersion(memoryRoot).kind === 'unreadable' ? 'unreadable' : 'newer', describeError(err))
  }
}

async function checkGrant(host: string, root: RootPair): Promise<Stopped | undefined> {
  const grant = await readHostGrant(host)
  if (grant.kind === 'unreadable') {
    return stopped('grant', 'unreadable', `使用记忆的授权读不出来，请升级本插件；升级后仍然这样，请重新接入：${hostGrantPath(host)}`)
  }
  if (grant.kind === 'missing' || grant.value.memory === undefined) return stopped('grant', 'missing', '还没有同意使用这份记忆，请先接入。')
  if (isSamePair(grant.value, root) || await isMovedFrom(grant.value, root)) return undefined
  return stopped('grant', 'mismatch', `同意使用的是另一个位置的记忆（${grant.value.memoryRoot}，本机状态目录 ${grant.value.localStateDir}），请重新接入。`)
}

/** DSH 自己把授权的那一对整对搬成了 root，授权照旧有效。它只会从默认的老位置搬到新位置，别的位置变化都要重新确认。 */
async function isMovedFrom(granted: RootPair, root: RootPair): Promise<boolean> {
  const { legacy, current } = relocationPlaces()
  if (!isSamePair(granted, legacy) || !isSamePair(root, current)) return false
  const marker = await readRelocationMarker(root.memoryRoot)
  return marker.kind === 'valid' && isCompletedMove(marker.value, legacy, current)
}

/** 给用户选的一份记忆。stop 是它现在为什么用不了，有它就不能选。条数、宿主名数不准或读不出时不给。 */
export interface RootOption {
  root: RootPair
  stop?: Stopped
  memories?: number
  hosts?: string[]
}

/**
 * 接入前盘上是哪一种情形：
 * - pointed：指针指着一份；candidates：不止指针那一份，并排列出让用户选；current：没有指针，新位置已经有用户的东西；
 * - legacy：没有指针，新位置没有东西，老位置有。要等 DSH 先搬，这时替用户新建，他升级之后会以为原来的记忆不见了；
 * - empty：两处都没有，可以新建，只有这一种可以。
 * 没有指针也没有候选时，用户还可以说记忆在别处，见 findRootsAt。
 */
export type RootSurvey =
  | { kind: 'pointed' | 'candidates' | 'current'; options: RootOption[] }
  | { kind: 'legacy'; memoryRoot: string; message: string }
  | { kind: 'empty'; create: RootPair }
  | Stopped

/** 看一遍盘上，只读。 */
export async function surveyRoots(): Promise<RootSurvey> {
  const pointer = await readPointer()
  // 读不出的指针可能是更新的版本写的：有候选也不让选，免得把它换掉
  if (pointer.kind === 'unreadable') return pointerUnreadable()
  const { candidates, unreadable } = await listPointerCandidates()
  if (unreadable.length > 0) {
    return stopped('pointer', 'unreadable', `有别的位置的记录读不出来，请升级本插件；升级后仍然这样，请检查这些文件：${unreadable.join('、')}`)
  }
  const pointed = pointer.kind === 'valid' ? [pairOf(pointer.value)] : []
  const roots = [...pointed, ...candidates.map(pairOf)].filter((root, i, all) => all.findIndex(other => isSamePair(other, root)) === i)
  if (roots.length > pointed.length) return { kind: 'candidates', options: await Promise.all(roots.map(describeRoot)) }
  if (pointer.kind === 'valid') return { kind: 'pointed', options: await Promise.all(roots.map(describeRoot)) }

  const { legacy, current } = relocationPlaces()
  if (await mayBeUsed(current.memoryRoot)) return { kind: 'current', options: [await describeRoot(current)] }
  if (await mayBeUsed(legacy.memoryRoot)) {
    return {
      kind: 'legacy', memoryRoot: legacy.memoryRoot,
      message: `DeepSeek Harness 里已经有记忆（${legacy.memoryRoot}）。请先把那里的插件升到 0.2.3，打开一次，再回来接入。`,
    }
  }
  return await checkRelocation(current.memoryRoot) ?? checkFormat(current.memoryRoot) ?? { kind: 'empty', create: current }
}

/** 有没有用户的东西，看不了的按有算；接到别处、现在跟不到的也是。 */
async function mayBeUsed(memoryRoot: string): Promise<boolean> {
  try {
    return (await probePath(memoryRoot)).kind === 'broken-link' || await hasUserContent(memoryRoot)
  } catch {
    return true
  }
}

const UNPAIRED = '请先用 DeepSeek Harness 打开这份记忆一次，再回来接入；路径的写法要和 DeepSeek Harness 里设的一样。'

/** 这一对能不能给用户选：目录本身能用，两个目录又确实是一对。看不出是不是一对的照给。 */
async function checkOffer(root: RootPair): Promise<Stopped | undefined> {
  const stop = await checkRoot(root)
  if (stop !== undefined || await pairingOf(root) !== 'mismatch') return stop
  return stateDirMismatch(root)
}

const stateDirMismatch = (root: RootPair) => stopped('choice', 'mismatch', `这个本机状态目录不是这份记忆的：${root.localStateDir}。${UNPAIRED}`)

/** 和登记清单里已知属于别的记忆根的那一个是同一处：那一个可能是链接，用户填的是链接指向的目录，光看名字看不出来。 */
async function isKnownElsewhere(root: RootPair): Promise<boolean> {
  for (const { localStateDir } of (await listRegistryFiles(root.memoryRoot)).registries) {
    if (await isSamePath(localStateDir, root.localStateDir) && await pairingOf({ ...root, localStateDir }) === 'mismatch') return true
  }
  return false
}

async function describeRoot(root: RootPair): Promise<RootOption> {
  const stop = await checkOffer(root)
  if (stop !== undefined) return { root, stop }
  const memories = await countMemories(root.memoryRoot).catch(() => undefined)
  const hosts = await listHosts(root.memoryRoot).catch(() => undefined)
  return { root, memories, hosts }
}

/**
 * 用户说的那个记忆根在本机能配成哪几对。一对都没有时，要用户连本机状态目录一起给。
 * unpaired：有登记在本机的状态目录，但不能确定是这份记忆的，没有列出来；内容是给用户看的说明。
 */
export interface FoundRoots {
  kind: 'found'
  memoryRoot: string
  options: RootOption[]
  unpaired?: string
}

/**
 * 用户说记忆在别处：DSH 的数据目录不在默认位置时，它不写指针也不写候选。本机状态目录从这个根的登记清单里取，只取本机有效的，只读。
 * 两个默认位置不从这里接：那里有没有、能不能用，由 surveyRoots 答。
 */
export async function findRootsAt(memoryRoot: string): Promise<FoundRoots | Stopped> {
  if (!isAbsolute(memoryRoot)) return stopped('choice', 'not-offered', `请给出完整的路径：${memoryRoot}`)
  const root = resolve(memoryRoot)
  const { legacy, current } = relocationPlaces()
  if ([legacy, current].some(pair => pair.memoryRoot === root)) return stopped('choice', 'not-offered', `这是默认位置，不用另外指定：${root}`)
  const stop = await checkDirectory('记忆库', root)
  if (stop !== undefined) return stop
  const { registries, unreadable } = await listRegistryFiles(root)
  if (unreadable.length > 0) {
    return stopped('choice', 'unreadable', `这个记忆库里有登记清单读不出来，请升级本插件；升级后仍然这样，请检查这些文件：${unreadable.join('、')}`)
  }
  const stateDirs = new Set<string>()
  let hasUnpaired = false
  for (const registry of registries) {
    if (await registryPresence(registry) !== 'valid') continue
    if (await pairingOf({ memoryRoot: root, localStateDir: registry.localStateDir }) === 'match') stateDirs.add(registry.localStateDir)
    else hasUnpaired = true
  }
  if (stateDirs.size === 0 && !(await hasUserContent(root))) return stopped('choice', 'missing', `这个目录里没有记忆：${root}`)
  const options = await Promise.all([...stateDirs].map(localStateDir => describeRoot({ memoryRoot: root, localStateDir })))
  return { kind: 'found', memoryRoot: root, options, ...(hasUnpaired ? { unpaired: `登记在这份记忆里的本机状态目录有的确认不了是它自己的，可能是从别处复制来的。${UNPAIRED}` } : {}) }
}

/** 接入的是哪个宿主。settings 是记忆根上还没有共享设置、也没有 DSH 来写时，要写下的那一份。 */
export interface ConnectingHost {
  host: string
  pluginVersion: string
  settings: SharedSettings['values']
}

export interface Connected {
  kind: 'connected'
  root: RootPair
  /** 共享设置怎么样了：新写了一份；本来就有；有、但读不出，要升级插件；没有，要打开一次 DSH 由它写。后两种都没有动它。 */
  settings: 'created' | 'kept' | 'needs-upgrade' | 'needs-dsh'
}

/**
 * 用户确认使用这一份记忆之后调。先照盘上现在的样子重新核一遍，这一份已经不能选的，什么都不写。
 * 指针、授权、自述、共享设置按顺序写：断在写完自述之前，checkAccess 仍答不能用；断在共享设置之前，checkAccess 答能用，但设置还没有。重新接入一次就补齐。
 */
export async function connectRoot(connecting: ConnectingHost, root: RootPair): Promise<Connected | Stopped> {
  const survey = await surveyRoots()
  if (survey.kind === 'stopped') return survey
  if ('options' in survey) {
    const option = survey.options.find(offered => isSamePair(offered.root, root))
    if (option !== undefined) return option.stop ?? connect(connecting, option.root, survey.kind === 'candidates')
    // 已经有指针或候选的，只能从里面选
    if (survey.kind !== 'current') return notOffered()
  }
  if (!isAbsolute(root.localStateDir)) return stopped('choice', 'not-offered', `请给出本机状态目录的完整路径：${root.localStateDir}`)
  const elsewhere = { memoryRoot: resolve(root.memoryRoot), localStateDir: resolve(root.localStateDir) }
  const found = await findRootsAt(root.memoryRoot)
  if (found.kind === 'stopped') return found
  if (found.options.length > 0 && !found.options.some(offered => isSamePair(offered.root, elsewhere))) return notOffered()
  const stop = await checkOffer(elsewhere)
  if (stop !== undefined) return stop
  if (await isKnownElsewhere(elsewhere)) return stateDirMismatch(elsewhere)
  return connect(connecting, elsewhere, false)
}

/**
 * 用户确认新建之后调。只有两个默认位置都没有用户的东西时才建。
 * 先建目录再写指针，指针才不会指着不存在的目录；指针没写成时，会留下两个空目录，下次新建接着用。
 */
export async function createRoot(connecting: ConnectingHost): Promise<Connected | Stopped> {
  const survey = await surveyRoots()
  if (survey.kind === 'stopped') return survey
  if (survey.kind === 'legacy') return stopped('choice', 'not-offered', survey.message)
  if (survey.kind !== 'empty') return stopped('choice', 'not-offered', '这台机器上已经有记忆库了，没有新建，请选用已有的那一份。')
  await ensureUserDir()
  await mkdir(survey.create.memoryRoot, { recursive: true })
  await mkdir(survey.create.localStateDir, { recursive: true })
  return connect(connecting, survey.create, false)
}

const notOffered = () => stopped('choice', 'not-offered', '记忆库的情况变了，这一份现在不能选，请重新看一遍再选。')

/** isReplacing：用户在几份里选的，指针指着另一份时换掉它。 */
async function connect({ host, pluginVersion, settings }: ConnectingHost, root: RootPair, isReplacing: boolean): Promise<Connected | Stopped> {
  // 换接另一份：旧的那一份上的自述趁位置还记着先删，删不掉就抛错，什么都没换。DSH 搬家后老路径是指向新位置的链接，不算另一份
  const previous = await readHostGrant(host)
  if (previous.kind === 'valid' && !(await isSamePath(previous.value.memoryRoot, root.memoryRoot))) {
    await deleteHostDescription(previous.value.memoryRoot, host)
  }
  if (!(await pointAt(host, root, isReplacing))) return notOffered()
  await writeHostGrant({ version: 1, host, ...root, memory: { grantedAt: Date.now() } })
  await writeHostDescription(root.memoryRoot, host, { version: 1, host, pluginVersion, usesGlobal: true })
  return { kind: 'connected', root, settings: await settleSettings(host, root.memoryRoot, settings) }
}

/** 让指针指着这一份，返回做没做成：读不出的不动，指着别处的只在允许换时才换。 */
async function pointAt(host: string, root: RootPair, isReplacing: boolean): Promise<boolean> {
  const pointer = await readPointer()
  if (pointer.kind === 'valid' && isSamePair(pointer.value, root)) return true
  if (pointer.kind === 'missing') return createPointer({ version: 1, ...root, writtenBy: host })
  if (pointer.kind === 'unreadable' || !isReplacing) return false
  await writePointer({ ...pointer.value, ...root, writtenBy: host })
  return true
}

/** 共享设置只在确实没有、又没有 DSH 来写时建一份；别的情形都不动它。 */
async function settleSettings(host: string, memoryRoot: string, values: SharedSettings['values']): Promise<Connected['settings']> {
  let existing = await readSharedSettings(memoryRoot)
  if (existing.kind === 'missing') {
    if ((await listHosts(memoryRoot)).includes(DSH_HOST)) return 'needs-dsh'
    if (await createSharedSettings(memoryRoot, { version: 1, writtenBy: { host }, values })) return 'created'
    // 读的时候没有、写的时候有了：别的进程刚写下的，再读一遍
    existing = await readSharedSettings(memoryRoot)
  }
  return existing.kind === 'valid' ? 'kept' : 'needs-upgrade'
}

/**
 * 用户撤销之后调：删掉授权和这个宿主的自述。自述不删，DSH 会一直当还有别的宿主在写，拿不到写锁时就拒绝保存。
 * 先把授权改写成没有 memory 那一项：立刻不能用，位置还记着。自述删不掉时抛错，再撤销一次从记着的位置接着删，删完才删授权文件。
 */
export async function revokeAccess(host: string): Promise<void> {
  const [grant, pointer] = [await readHostGrant(host), await readPointer()]
  if (grant.kind === 'valid') {
    const { memory: _, ...rest } = grant.value
    await writeHostGrant(rest)
  }
  const roots = new Set([grant, pointer].flatMap(read => (read.kind === 'valid' ? [read.value.memoryRoot] : [])))
  for (const memoryRoot of roots) await deleteHostDescription(memoryRoot, host)
  await deleteHostGrant(host)
}
