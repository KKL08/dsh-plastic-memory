import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { link, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { makeTmpRoot, registerPluginCleanup, sidecarAt } from '../helpers/plugin-host.ts'

// 侧表认领在不支持硬链接的卷上：两个实例共用一个真临时目录。
// 文件系统是进程边界：只把 link 换成可控的桩，其余 fs 函数保持真实。
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, link: vi.fn(actual.link) }
})

registerPluginCleanup()

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: operation failed, link`), { code })
}

let root: string
beforeEach(async () => { root = await makeTmpRoot() })
afterEach(() => { vi.mocked(link).mockReset() })

const claimFiles = () => readdir(join(root, '.state/pending'))

describe('侧表认领：link 报错时', () => {
  it.each(['ENOTSUP', 'EPERM', 'ENOSYS'])('卷不支持硬链接（%s）：两个实例互斥，释放后能再认领，不留文件', async code => {
    const a = sidecarAt(root)
    const b = sidecarAt(root)
    vi.mocked(link).mockRejectedValue(fsError(code))
    const release = await a.pending.claim('pd_a')
    expect(release).toBeDefined()
    expect(await b.pending.claim('pd_a')).toBeUndefined()
    expect(await claimFiles()).toEqual(['pd_a.claim'])
    await release!()
    const releaseAgain = await b.pending.claim('pd_a')
    expect(releaseAgain).toBeDefined()
    await releaseAgain!()
    expect(await claimFiles()).toEqual([])
  })

  it('没有权限（EACCES）：抛错，不留临时文件', async () => {
    vi.mocked(link).mockRejectedValue(fsError('EACCES'))
    await expect(sidecarAt(root).pending.claim('pd_a')).rejects.toMatchObject({ code: 'EACCES' })
    expect(await claimFiles()).toEqual([])
  })
})
