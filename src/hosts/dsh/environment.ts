import { arch, platform, release, type } from 'node:os'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import type { HostEnvironment } from '../../gui/contract.ts'

const SYSTEM_NAMES: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

/** 操作系统的常用叫法；没列的写平台原名。 */
export const systemName = (os: string): string => SYSTEM_NAMES[os] ?? os

/** 宿主版本和运行宿主的这台机器的操作系统。 */
export const readEnvironment = (): HostEnvironment => ({
  hostVersion: APP_IDENTITY.version,
  system: `${systemName(platform())} (${type()} ${release()}, ${arch()})`,
})
