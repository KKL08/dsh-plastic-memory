import { afterEach, describe, expect, it, vi } from 'vitest'
import { TMP_STALE_MS, isAbandonedTmp, pidState } from '../../src/storage/stale-tmp.ts'
import { exitedPid } from '../helpers/pids.ts'

// 原子写临时文件能不能删的判定：锁跨进程有效、写入进程确认已不在、放了超过 60 秒，三条同时成立才删。
// process.kill 是进程边界：探活的几种结果用 spy 造；真实进程只用本进程和一个已经跑完退出的子进程。

afterEach(() => { vi.restoreAllMocks() })

const NOW = 10_000_000
const errno = (code: string) => Object.assign(new Error(code), { code })
const tmpOf = (pid: number | string) => `a.md.tmp-${pid}-abc123`

describe('写入进程在不在', () => {
  it('探活不抛错算活着，EPERM 算活着，ESRCH 算不在，其他错误算判不出', () => {
    const kill = vi.spyOn(process, 'kill')
    kill.mockImplementationOnce(() => true)
    expect(pidState(4242)).toBe('alive')
    kill.mockImplementationOnce(() => { throw errno('EPERM') })
    expect(pidState(4242)).toBe('alive')
    kill.mockImplementationOnce(() => { throw errno('ESRCH') })
    expect(pidState(4242)).toBe('gone')
    kill.mockImplementationOnce(() => { throw errno('ERR_INVALID_ARG_TYPE') })
    expect(pidState(4242)).toBe('unknown')
    expect(kill).toHaveBeenCalledTimes(4)
  })

  it('pid 为 0、超过 2147483647、不是整数时判不出，也不去探活', () => {
    const kill = vi.spyOn(process, 'kill')
    for (const pid of [0, 2147483648, 1.5, -3]) expect(pidState(pid)).toBe('unknown')
    expect(kill).not.toHaveBeenCalled()
  })

  it('真实进程：本进程活着，跑完退出的子进程不在', () => {
    expect(pidState(process.pid)).toBe('alive')
    expect(pidState(exitedPid())).toBe('gone')
  })
})

describe('遗弃的临时文件', () => {
  it('写入进程活着或判不出时不删，哪怕放了很久', () => {
    const kill = vi.spyOn(process, 'kill')
    const old = NOW - 10 * TMP_STALE_MS
    kill.mockImplementationOnce(() => true)
    expect(isAbandonedTmp(tmpOf(4242), old, true, NOW)).toBe(false)
    kill.mockImplementationOnce(() => { throw errno('EPERM') })
    expect(isAbandonedTmp(tmpOf(4242), old, true, NOW)).toBe(false)
    kill.mockImplementationOnce(() => { throw errno('EINVAL') })
    expect(isAbandonedTmp(tmpOf(4242), old, true, NOW)).toBe(false)
    kill.mockImplementation(() => { throw errno('ESRCH') })
    for (const pid of ['0', '2147483648', '99999999999999999999']) expect(isAbandonedTmp(tmpOf(pid), old, true, NOW)).toBe(false)
  })

  it('写入进程不在、锁正常：放了 59 秒不删，61 秒删', () => {
    const pid = exitedPid()
    expect(isAbandonedTmp(tmpOf(pid), NOW - 59_000, true, NOW)).toBe(false)
    expect(isAbandonedTmp(tmpOf(pid), NOW - 61_000, true, NOW)).toBe(true)
  })

  it('锁只在进程内有效时不删：写入进程不在、放了超过 60 秒也留着', () => {
    expect(isAbandonedTmp(tmpOf(exitedPid()), NOW - 61_000, false, NOW)).toBe(false)
  })

  it('本进程写的临时文件不删：锁正常、放了超过 60 秒也留着', () => {
    expect(isAbandonedTmp(tmpOf(process.pid), NOW - 61_000, true, NOW)).toBe(false)
  })

  it('名字不是临时文件的不删', () => {
    const pid = exitedPid()
    for (const name of ['a.md', `cache.tmp-${pid}-notes.md`, `a.md.tmp-x${pid}-abc`]) expect(isAbandonedTmp(name, NOW - 61_000, true, NOW)).toBe(false)
  })
})
