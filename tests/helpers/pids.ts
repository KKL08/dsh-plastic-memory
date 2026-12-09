import { spawnSync } from 'node:child_process'

/** 一个确认已退出的子进程的 pid：spawnSync 返回时它已经跑完。不假定某个固定的 pid 一定不存在。 */
export const exitedPid = (): number => spawnSync(process.execPath, ['-e', '']).pid!

/** 一个确认活着、又不是本进程的 pid：父进程在本进程退出前一直在。 */
export const livePid = (): number => process.ppid
