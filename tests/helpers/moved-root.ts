import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { vi } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { coreInputs } from './core-inputs.ts'
import { removeTree } from './remove-tree.ts'

/**
 * 一个临时家目录，家目录和用户目录的环境变量都指进去：记忆根的新位置（用户目录下）和老位置（.dsh 下）都在里面。
 * 用完调 remove，它把环境变量还原、删掉整个家目录。
 */
export function movedHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pm-moved-root-')))
  const userDir = join(home, '.lightcone', 'plastic-memory')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('DSH_HOME', undefined)
  vi.stubEnv('PLASTIC_MEMORY_HOME', userDir)
  if (homedir() !== home) throw new Error('家目录没指到临时目录')
  const newRoot = join(userDir, 'memories')
  const oldRoot = join(home, '.dsh', 'memories')
  // 本机状态目录：新位置的在用户目录下，别的记忆根照旧按路径算
  const [newState, oldState] = [join(userDir, 'state'), localStateDir(oldRoot)]
  const stateOf = (memoryRoot: string) => resolve(memoryRoot) === newRoot ? newState : localStateDir(memoryRoot)
  const cleanups: Array<() => void | Promise<void>> = []
  /** 目录链接：Windows 上用目录联接，不要权限。 */
  const link = (target: string, path: string) => {
    mkdirSync(dirname(path), { recursive: true })
    symlinkSync(target, path, 'junction')
  }
  return {
    home, newRoot, oldRoot,
    /** 用这个路径打开记忆根的进程，本机状态目录在哪。 */
    stateOf,
    /** 老位置做成指向新位置的链接；两边的本机状态目录是同一个。 */
    linkOld(): void {
      mkdirSync(newRoot, { recursive: true })
      link(newRoot, oldRoot)
      mkdirSync(newState, { recursive: true })
      link(newState, oldState)
    },
    /** 老位置的记忆根和本机状态目录改名到新位置，原处留链接。改之前先关掉开着的库。 */
    moveToNew(): void {
      mkdirSync(dirname(newRoot), { recursive: true })
      renameSync(oldRoot, newRoot)
      link(newRoot, oldRoot)
      renameSync(oldState, newState)
      link(newState, oldState)
    },
    /** 用户删掉了老位置的链接。 */
    unlinkOld(): void { rmSync(oldRoot, { force: true }) },
    /** 一个「进程」：核心装配建出来的整套存储，记忆根写成 memoryRoot。 */
    open(memoryRoot: string) {
      const inputs = coreInputs(home)
      const core = assembleCore({ ...inputs, environment: { ...inputs.environment, memoryRoot, localStateDir: stateOf(memoryRoot), homeDir: home } })
      const close = async () => { for (const { run } of [...core.cleanups].reverse()) await run() }
      cleanups.push(close)
      return { ...core, close }
    },
    async remove(): Promise<void> {
      for (const cleanup of cleanups.splice(0)) await cleanup()
      vi.unstubAllEnvs()
      removeTree(home)
    },
  }
}
export type MovedHome = ReturnType<typeof movedHome>
