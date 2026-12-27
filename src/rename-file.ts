import { rename, stat } from 'node:fs/promises'

/** Windows 上文件正被别的程序打开时，改名报这几个码。 */
const OCCUPIED_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])
const RETRY_LIMIT = 8
const RETRY_MIN_MS = 20
const RETRY_MAX_MS = 200

/**
 * 文件级改名都走这里（写好的临时文件换到目标名上）。Windows 上目标或临时文件正被同步盘、杀毒软件、另一个 dsh 打开时改名会失败，
 * 多半一瞬间就放开：隔一会儿再试，合计最多等 1.1 秒，次数和间隔同宿主的 atomic-write。别的平台只改一次。
 * 调用方在改名前刚核对过目标没被手改，等待会把这段空档拉长：目标和第一次改名前相比变了（多半是用户的编辑器刚存盘）就不再试，
 * 抛改名的原错误，不盖掉别人写的。
 * 历史目录改名不走这里：目录里有文件被占用时等不出结果，由操作日志补做。
 */
export async function renameFile(from: string, to: string): Promise<void> {
  if (process.platform !== 'win32') return rename(from, to)
  const before = await signatureOf(to)
  return retryWhileOccupied(() => rename(from, to), async () => await signatureOf(to) === before)
}

/** Windows 上 work 因为文件被占用而失败时，隔一会儿从头再跑一遍，次数和间隔见 renameFile；等完先问 canRetry，答否就抛原来的错。别的平台只跑一次。 */
export async function retryWhileOccupied<T>(work: () => T | Promise<T>, canRetry: () => Promise<boolean> = async () => true): Promise<T> {
  let delayMs = RETRY_MIN_MS
  for (let retries = 0; ; retries++) {
    try {
      return await work()
    } catch (err) {
      const isOccupied = process.platform === 'win32' && OCCUPIED_CODES.has((err as NodeJS.ErrnoException).code ?? '')
      if (!isOccupied || retries >= RETRY_LIMIT) throw err
      await new Promise<void>(resolve => { setTimeout(resolve, delayMs) })
      if (!(await canRetry())) throw err
    }
    delayMs = Math.min(delayMs * 2, RETRY_MAX_MS)
  }
}

/** 目标此刻的样子：换了文件、改了大小或修改时间都不同；不在、看不了时为空串。 */
async function signatureOf(path: string): Promise<string> {
  return stat(path).then(s => `${s.ino}:${s.size}:${s.mtimeMs}`, () => '')
}
