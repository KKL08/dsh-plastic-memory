import { resolve } from 'node:path'
import type { CoreSettings } from '../../assembly/settings.ts'
import { isSamePair } from '../../storage/relocation-marker.ts'
import { relocationPlaces } from '../../storage/relocation-places.ts'
import { DSH_HOST, assertFormatSupported, instanceId, writeHostDescription, writeSharedSettings } from '../../storage/root-contract.ts'
import { describeError, errnoCode } from '../../storage/state-files.ts'
import type { MemoryLogger } from '../../storage/table.ts'
import {
  createPointer, deletePointerCandidate, readPointer, readPointerCandidate, writePointerCandidate, type MemoryPointer,
} from '../../storage/user-pointer.ts'
import type { TypeRegistryConfig } from '../../type-registry.ts'
import { defaultDshDataDir, dshDataDir } from './data-dir.ts'
import { readPluginVersion } from './plugin-version.ts'
import type { RegistryManifest, SyncedRegistry } from './registry-manifest.ts'
import { isInterrupted, linksTo } from './root-move.ts'
import type { WorkspaceBindings } from './workspace-bindings.ts'

export interface RootSyncDeps {
  memoryRoot: string
  localStateDir: string
  settings: Pick<CoreSettings, 'retention' | 'history' | 'governance' | 'index'>
  /** 最近一次成功建类型表用的那六项设置：用户把类型配置改坏时，插件沿用原来的类型表，发出去的也要是原来的。 */
  typeSettings(): TypeRegistryConfig
  /** 宿主的 Profile 名；宿主没给时不写这一项。 */
  profileName(): string | undefined
  /** 登记清单由它自己写，这里每一拍调一次；卸载时由接线等它。 */
  registryManifest: Pick<RegistryManifest, 'sync' | 'readError'>
  /** 清单写好的那一拍，给清单里还没有对照的工作区建对照。 */
  bindings: Pick<WorkspaceBindings, 'bindMissing'>
  log: MemoryLogger
}

/**
 * 根的例行同步：把别的宿主要读的几样写到位，由接线挂在五秒计时器上，加载时不写。
 * 每样各自接住自己的错：一样写不进不挡别的，也不影响插件的其他功能，下一拍再试。
 */
export class RootSync {
  private readonly deps: RootSyncDeps
  private readonly dataDir = dshDataDir()
  /** DSH_HOME 是空白或以 ~ 开头：宿主认成的目录和插件实际用的不是一回事。 */
  private readonly isHomeUnresolved = /^(\s*$|~)/.test(process.env.DSH_HOME ?? defaultDshDataDir())
  /** 自己这一份指针：插件这次实际打开的记忆根和本机状态目录。 */
  private readonly pointer: MemoryPointer
  private isPointerSettled = false
  private running: Promise<void> | undefined
  private pluginVersion: string | undefined
  /** 各样这个进程上次写下的内容。只和自己写过的比，不读盘：几个 Profile 共用一个根时不会来回覆盖。 */
  private readonly written = new Map<string, string>()
  /** 各样从上次成功以来记过日志的错。 */
  private readonly logged = new Map<string, Set<string>>()

  constructor(deps: RootSyncDeps) {
    this.deps = deps
    const { memoryRoot, localStateDir } = deps
    this.pointer = { version: 1, memoryRoot: resolve(memoryRoot), localStateDir: resolve(localStateDir), writtenBy: DSH_HOST }
  }

  /** 对一遍，把变了的写下。不抛错；上一遍还没完时不另起，返回那一遍。 */
  run(): Promise<void> {
    this.running ??= this.syncAll().finally(() => { this.running = undefined })
    return this.running
  }

  /** 等在途的那一遍写完。先停计时器再调；不等的话，旧实例迟到的写会盖掉重载后新实例写的。 */
  async dispose(): Promise<void> {
    await this.running
  }

  private async syncAll(): Promise<void> {
    if (!await this.attempt('看格式版本', () => { assertFormatSupported(this.deps.memoryRoot) })) return
    await this.attempt('写宿主自述', () => this.syncHostDescription())
    await this.attempt('写共享设置', () => this.syncSettings())
    let published: SyncedRegistry | undefined
    await this.attempt('写登记清单', async () => { published = await this.syncRegistryManifest() })
    if (!this.isPointerSettled) await this.attempt('写路径指针', async () => { this.isPointerSettled = await this.settlePointer() })
    // 只有这一样要等写锁，放在最后，不拖住别的
    await this.attempt('建工作区对照', async () => { if (published !== undefined) await this.deps.bindings.bindMissing(published) })
  }

  /** 做一样，返回做没做成。同一种错只记第一次，做成之后再出错重新记。 */
  private async attempt(step: string, work: () => void | Promise<void>): Promise<boolean> {
    try {
      await work()
      this.logged.delete(step)
      return true
    } catch (err) {
      const seen = this.logged.get(step) ?? new Set()
      this.logged.set(step, seen)
      // 文件系统的错按错误码分：报错文字里带临时文件名，每次都不一样
      const kind = errnoCode(err) ?? describeError(err)
      if (!seen.has(kind)) this.deps.log.warn(`[plastic-memory] 例行同步${step}失败，下一次再试`, err)
      seen.add(kind)
      return false
    }
  }

  /** 和这个进程上次写下的一样就不写。 */
  private async writeChanged<T extends object>(name: string, value: T, write: (value: T) => Promise<void>): Promise<void> {
    const text = JSON.stringify(value)
    if (this.written.get(name) === text) return
    await write(value)
    this.written.set(name, text)
  }

  private async versionOnce(): Promise<string> {
    this.pluginVersion ??= await readPluginVersion()
    return this.pluginVersion
  }

  /** 每次启动第一拍写一次，不和盘上的比。内容在一个进程里不变，写成之后不再写。 */
  private async syncHostDescription(): Promise<void> {
    await this.writeChanged('host', { version: 1 as const, host: DSH_HOST, pluginVersion: await this.versionOnce() }, value => writeHostDescription(this.deps.memoryRoot, DSH_HOST, value))
  }

  /** 读登记表抛错时 sync 不抛，在这里抛出去，好记进日志。 */
  private async syncRegistryManifest(): Promise<SyncedRegistry | undefined> {
    const { registryManifest } = this.deps
    const published = await registryManifest.sync()
    if (registryManifest.readError !== undefined) throw registryManifest.readError
    return published
  }

  /** 只发别的宿主存记忆、做带入时决定落盘内容或清理范围的几组。写插件读到的原值，不规整。 */
  private async syncSettings(): Promise<void> {
    const { memoryRoot, settings: { retention, history, governance, index } } = this.deps
    await this.writeChanged('settings', {
      version: 1 as const,
      writtenBy: { host: DSH_HOST, instance: instanceId(this.dataDir), profile: this.deps.profileName(), pluginVersion: await this.versionOnce() },
      values: {
        ...this.deps.typeSettings(),
        retention: { days: retention.days.get() },
        history: {
          cleanupOldVersions: history.cleanupOldVersions.get(), keepAllDays: history.keepAllDays.get(), mergeWindowMinutes: history.mergeWindowMinutes.get(),
        },
        governance: { enabled: governance.enabled.get(), relatedRecheck: governance.relatedRecheck.get() },
        index: { maxTopics: index.maxTopics.get() },
      },
    }, value => writeSharedSettings(memoryRoot, value))
  }

  /**
   * 路径指针做成一次就不再碰，返回做没做成；记忆库搬到一半时不写，下一拍再看。只补空缺，不改已有的指针：指着别处或读不出来时，把自己这一份放进候选等用户选。
   * 数据目录不在默认位置的多是开发、演示、测试用的实例，不碰用户目录，免得别的宿主跟着指到用完就删的目录。
   */
  private async settlePointer(): Promise<boolean> {
    const { dataDir, pointer } = this
    if (dataDir !== defaultDshDataDir()) return true
    // 宿主会展开 ~、把空白当没设，插件直接用 DSH_HOME 的原文：这样写时插件的目录跟着启动时的当前目录走，不能当作默认位置的发出去
    if (this.isHomeUnresolved) {
      this.deps.log.warn(`[plastic-memory] 例行同步没有写路径指针：DSH_HOME 是空白或以 ~ 开头，插件用的目录是 ${pointer.localStateDir}，换个目录启动就不同；请写成绝对路径`)
      return true
    }
    const { legacy, current: relocated } = relocationPlaces()
    // 记忆根搬了、本机状态目录还没搬成时装配的：这一对是临时的，别的进程之后把搬家做完了也不能写出去
    if (isSamePair(pointer, { memoryRoot: relocated.memoryRoot, localStateDir: legacy.localStateDir })) return true
    if ([legacy, relocated].some(pair => pair.memoryRoot === pointer.memoryRoot) && await isInterrupted({ legacy, current: relocated })) return false
    // 没重启的旧进程经老位置的链接打开的是同一份，它留的候选不是另一个选择
    if (isSamePair(pointer, relocated) && await linksTo(legacy.memoryRoot, relocated.memoryRoot)) {
      const candidate = await readPointerCandidate(DSH_HOST)
      if (candidate.kind === 'valid' && isSamePair(candidate.value, legacy)) await deletePointerCandidate(DSH_HOST)
    }
    const current = await readPointer()
    // 刚读完就被别的宿主抢先写下的，下一拍再比
    if (current.kind === 'missing') return createPointer(pointer)
    if (current.kind === 'valid' && isSamePair(current.value, pointer)) {
      // 路径不同的候选留着：可能是另一个 Profile 写的，删了用户就看不到那一份
      const candidate = await readPointerCandidate(DSH_HOST)
      if (candidate.kind === 'valid' && isSamePair(candidate.value, pointer)) await deletePointerCandidate(DSH_HOST)
    } else {
      await writePointerCandidate(DSH_HOST, pointer)
    }
    return true
  }
}
