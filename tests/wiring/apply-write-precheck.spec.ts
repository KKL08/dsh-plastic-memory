import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { RootLockUnavailableError } from '../../src/errors.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { setup } from '../helpers/plugin-setup.ts'

// 运行中的插件不许写这个记忆根时：保存失败并说明原因，记忆文件和侧表一个字节不动，带入和检索照常；原因消失后保存恢复。

registerPluginCleanup()

type Plugin = Awaited<ReturnType<typeof setup>>

/** 记忆根下记忆文件和侧表的内容。锁库不存数据、界面视图不经写入段，不比。 */
async function contents(memoryRoot: string): Promise<Record<string, string>> {
  const files = (await readdir(memoryRoot, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => !/[\\/]\.state[\\/](lock|gui)[\\/]/.test(path))
    .sort()
  return Object.fromEntries(await Promise.all(files.map(async path => [path, await readFile(path, 'latin1')] as const)))
}

/** 运行中写不了的两种情形：各自怎么造出来、怎么消掉、保存时抛什么。 */
const REFUSALS = [
  {
    name: '格式被更新的版本升级',
    async begin(memoryRoot: string) {
      await writeFile(join(memoryRoot, '.state', 'format.json'), JSON.stringify({ version: 1, read: 1, write: 2 }), 'utf8')
    },
    end: (memoryRoot: string) => rm(join(memoryRoot, '.state', 'format.json')),
    error: '这个记忆库已经被更新版本的插件升级，这次没有保存。请重启 DeepSeek Harness 并升级本插件。',
  },
  {
    name: '另有别的宿主、锁库坏了',
    async begin(memoryRoot: string) {
      await mkdir(join(memoryRoot, '.state', 'hosts'), { recursive: true })
      await writeFile(join(memoryRoot, '.state', 'hosts', 'another-host.json'), '{"version":1}', 'utf8')
      await writeFile(join(memoryRoot, '.state', 'lock', 'write-lock.sqlite'), 'this is not a sqlite database\n'.repeat(200), 'utf8')
    },
    end: (memoryRoot: string) => rm(join(memoryRoot, '.state', 'lock', 'write-lock.sqlite')),
    error: RootLockUnavailableError,
  },
]

describe.each(REFUSALS.map(r => [r.name, r] as const))('运行中不许写：%s', (_name, { begin, end, error }) => {
  /** 存好一条记忆，再让写入进入被拒的状态。 */
  async function refused(): Promise<Plugin> {
    const t = await setup()
    await t.save({ name: '回答风格', type: 'preference', content: '回答先给结论。' })
    await begin(t.memoryRoot)
    return t
  }

  it('保存失败、说明原因，记忆文件和侧表不变；原因消失后保存恢复', async () => {
    const t = await refused()
    const before = await contents(t.memoryRoot)
    await expect(t.save({ name: '提交习惯', type: 'preference', content: '提交前先跑测试。' })).rejects.toThrow(error)
    expect(await contents(t.memoryRoot)).toEqual(before)
    await end(t.memoryRoot)
    expect(await t.save({ name: '提交习惯', type: 'preference', content: '提交前先跑测试。' })).toMatchObject({ kind: 'saved' })
  })

  it('带入和检索照常，也不改盘上的东西', async () => {
    const t = await refused()
    const before = await contents(t.memoryRoot)
    expect(await t.assembleOnce()).toContain('回答先给结论。')
    expect(await t.tool('memory_search').execute({ query: '结论' }, t.exec)).toMatchObject({ hits: [{ summary: '摘要' }] })
    expect(await contents(t.memoryRoot)).toEqual(before)
  })
})
