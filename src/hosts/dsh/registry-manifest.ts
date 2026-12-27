import { mkdir, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { localStateDir } from '../../storage/paths.ts'
import { DSH_HOST, assertFormatSupported, instanceId, writeRegistryFile, type RegistryFile } from '../../storage/root-contract.ts'
import { dshDataDir } from './data-dir.ts'
import { readPluginVersion } from './plugin-version.ts'
import type { DshWorkspaces } from './workspaces.ts'

export interface RegistryManifestDeps {
  memoryRoot: string
  workspaces: Pick<DshWorkspaces, 'list' | 'tracksSessions'>
}

/** 一次对完之后，盘上那份清单里的全部工作区。 */
export interface SyncedRegistry {
  workspaces: readonly { id: string; mainFolder: string }[]
}

/** 清单里会变的部分；别的几项一个进程里不变。 */
type RegistryContent = Pick<RegistryFile, 'bindsWorkspaces' | 'workspaces'>

/**
 * 登记清单的生成：把宿主登记的工作区写成一份清单，给别的宿主认项目用。例行同步每一拍调一次 sync，别处要等清单落盘时也可以随时调。
 * 不经写入段，拿不拿得到写锁都照写。
 */
export class RegistryManifest {
  private readonly deps: RegistryManifestDeps
  private readonly home = dshDataDir()
  /** 插件这次实际用的本机状态目录。 */
  private readonly localStateDir: string
  private running: Promise<SyncedRegistry | undefined> | undefined
  /** 排在 running 后面、还没开始的那一次。 */
  private queued: Promise<SyncedRegistry | undefined> | undefined
  /** 这个进程上次写下的内容。只和自己写过的比，不读盘。 */
  private written: string | undefined
  private lastReadError: unknown

  constructor(deps: RegistryManifestDeps) {
    this.deps = deps
    this.localStateDir = resolve(localStateDir(deps.memoryRoot))
  }

  /**
   * 对一遍登记表，和上次写下的不同就重写，写完才返回这次落在盘上的全部工作区。
   * 拿不到登记表时什么都不写，返回 undefined；写不进、格式版本不认识时抛错，下次调用再试。
   * 正在跑时再调，等它结束后重新对一次：它读登记表时，调用方刚登记的工作区可能还不在里面。这期间的几个调用合并成这一次。
   */
  sync(): Promise<SyncedRegistry | undefined> {
    if (this.queued !== undefined) return this.queued
    if (this.running === undefined) return this.start()
    const next = () => {
      this.queued = undefined
      return this.start()
    }
    this.queued = this.running.then(next, next)
    return this.queued
  }

  /** 最近一次读登记表抛的错，读成了就清掉。sync 把它按拿不到登记表处理、不抛，要留日志的一方从这里取。 */
  get readError(): unknown {
    return this.lastReadError
  }

  /** 等在途的和排着的都结束。不等的话，旧实例迟到的写会盖掉重载后新实例写的。写失败由调 sync 的一方处理，这里不抛。 */
  async dispose(): Promise<void> {
    await Promise.allSettled([this.running, this.queued])
  }

  private start(): Promise<SyncedRegistry | undefined> {
    this.running = this.reconcile().finally(() => { this.running = undefined })
    return this.running
  }

  private async reconcile(): Promise<SyncedRegistry | undefined> {
    const content = await this.readRegistry()
    if (content === undefined) return undefined
    const { memoryRoot } = this.deps
    assertFormatSupported(memoryRoot)
    const text = JSON.stringify(content)
    if (this.written !== text) {
      const { home } = this
      const pluginVersion = await readPluginVersion()
      // 读的一方靠这个目录在不在认清单是不是本机的，清单写出去时它要已经在
      await mkdir(this.localStateDir, { recursive: true })
      await writeRegistryFile(memoryRoot, {
        version: 1, instance: instanceId(home), host: DSH_HOST, pluginVersion, home, localStateDir: this.localStateDir, ...content,
      })
      this.written = text
    }
    return { workspaces: content.workspaces }
  }

  /**
   * 读宿主的登记表。没有登记表、读它抛错、有工作区却都取不到主文件夹，都是 undefined：
   * 后两种多半是登记表没准备好或宿主的形状变了，写成空清单，别的宿主会把记忆写进错的项目。
   */
  private async readRegistry(): Promise<RegistryContent | undefined> {
    const { workspaces: source } = this.deps
    let listed: ReturnType<DshWorkspaces['list']>
    let bindsWorkspaces: boolean
    try {
      listed = source.list()
      bindsWorkspaces = source.tracksSessions()
      this.lastReadError = undefined
    } catch (err) {
      this.lastReadError = err
      return undefined
    }
    if (listed === undefined) return undefined
    const located = listed.flatMap(({ id, mainDirectory }) => (mainDirectory === undefined ? [] : [{ id, mainDirectory }]))
    if (listed.length > 0 && located.length === 0) return undefined
    const workspaces = await Promise.all(located.map(async ({ id, mainDirectory }) => ({ id, mainFolder: await resolveLinks(mainDirectory) })))
    return { bindsWorkspaces, workspaces }
  }
}

/** 解析软链接后的路径，别的宿主按它比；目录不在、解析不了时是原样。 */
async function resolveLinks(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return path
  }
}
