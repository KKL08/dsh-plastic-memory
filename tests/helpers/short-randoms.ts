import { vi } from 'vitest'

/**
 * 让 Math.random 依次返回 1/1024、2/1024……1023/1024 再循环：每个值的 36 进制小数都不到 6 位（检验新记忆 id 的随机段补齐），
 * 又各不相同，一整次梦境运行里其他用到随机数的地方（操作 id、临时文件名、修订号）不会撞。用例结束时要 vi.restoreAllMocks()。
 * 单独成文件不放 ids.ts：双进程用例的子进程会加载 ids.ts，子进程里引不了 vitest。
 */
export function useShortRandoms(): void {
  let k = 0
  vi.spyOn(Math, 'random').mockImplementation(() => (k++ % 1023 + 1) / 1024)
}
