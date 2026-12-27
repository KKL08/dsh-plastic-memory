import { mkdir, readdir, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { apply, Config } from '../../src/index.ts'
import { MemoryStore } from '../../src/store.ts'
import { makeTmpRoot, mockCtx, registerPluginCleanup } from '../helpers/plugin-host.ts'

// 启动时认格式版本：记忆根的格式比这一版认识的新、或者格式版本文件读不出来，插件整个不装配，盘上什么都不动。

registerPluginCleanup()

const services = () => ({
  commands: { register: () => () => {} },
  timer: { timeout: () => () => {}, interval: () => () => {} },
})

const ALL_TOOLS = ['memory_save', 'memory_search', 'memory_forget', 'memory_source', 'memory_confirm', 'memory_load_tools']

const boot = (memoryRoot: string) => {
  const ctx = { ...mockCtx(services()), logger: { info() {}, warn() {}, error() {} } }
  return { ctx, applied: apply(ctx as never, new Config({ memoryRoot } as never)) }
}

/** 建一个记忆根，里面只有给定内容的格式版本文件；返回根和文件路径。 */
async function rootWithFormat(content: string): Promise<{ memoryRoot: string; file: string }> {
  const memoryRoot = await makeTmpRoot()
  const file = join(memoryRoot, '.state', 'format.json')
  await mkdir(join(memoryRoot, '.state'))
  await writeFile(file, content, 'utf8')
  return { memoryRoot, file }
}

/** 启动被拒：抛错，核心没装配、什么都没注册，记忆根里还是原来那几样，本机数据目录没有建出来。返回抛出的错。 */
async function expectRefused(memoryRoot: string): Promise<Error> {
  const before = await readdir(memoryRoot, { recursive: true })
  const registerSteps = vi.spyOn(MemoryStore.prototype, 'registerSteps')
  const { ctx, applied } = boot(memoryRoot)
  const error = await applied.then(() => new Error('插件照常启动了'), (err: Error) => err)
  const assembled = registerSteps.mock.calls.length
  registerSteps.mockRestore()
  expect(assembled).toBe(0)
  expect(ctx.registered).toEqual([])
  expect([...ctx.listeners.keys()]).toEqual([])
  expect(await readdir(memoryRoot, { recursive: true })).toEqual(before)
  // 本机状态目录在 DSH_HOME 下：连它的上级都没有建
  await expect(stat(process.env.DSH_HOME!)).rejects.toMatchObject({ code: 'ENOENT' })
  return error
}

describe('启动时认格式版本', () => {
  it.each([
    ['write', { version: 1, read: 1, write: 2 }],
    ['read', { version: 1, read: 2, write: 1 }],
  ])('%s 比这一版认识的新：不装配，提示升级插件，文件路径带在 cause 里', async (_field, content) => {
    const { memoryRoot, file } = await rootWithFormat(JSON.stringify(content))
    const error = await expectRefused(memoryRoot)
    expect(error.message).toBe('这个记忆库已经被更新版本的插件升级，请升级本插件。')
    expect((error.cause as Error).message).toContain(file)
  })

  /** 读不出来时的整句文案：更新的版本写的也读不出来，所以先让用户升级。 */
  const unreadable = (file: string) => `记忆库的格式版本文件读不出来，请升级本插件；升级后仍然这样，请检查这个文件的读取权限：${file}`

  it.each([
    ['不是合法的 JSON', '{ "version": 1, "read"'],
    ['自己的版本更高', JSON.stringify({ version: 2, read: 1, write: 1 })],
    ['缺了 write', JSON.stringify({ version: 1, read: 1 })],
  ])('文件%s：不装配，提示先升级并给出文件路径，原错误带在 cause 里', async (_case, content) => {
    const { memoryRoot, file } = await rootWithFormat(content)
    const error = await expectRefused(memoryRoot)
    expect(error.message).toBe(unreadable(file))
    expect(error.cause).toBeInstanceOf(Error)
  })

  it('文件在、磁盘上读不出来：不装配，不当作没有这个文件', async () => {
    const memoryRoot = await makeTmpRoot()
    const file = join(memoryRoot, '.state', 'format.json')
    await mkdir(file, { recursive: true })
    expect((await expectRefused(memoryRoot)).message).toBe(unreadable(file))
  })

  it('文件是软链接、指向的东西不在：不装配，不当作没有这个文件', async () => {
    const memoryRoot = await makeTmpRoot()
    const file = join(memoryRoot, '.state', 'format.json')
    await mkdir(join(memoryRoot, '.state'))
    await symlink(join(memoryRoot, '不在'), file, 'junction')
    expect((await expectRefused(memoryRoot)).message).toBe(unreadable(file))
  })

  it('没有格式版本文件：照常装配，也不写这个文件', async () => {
    const memoryRoot = await makeTmpRoot()
    const { ctx, applied } = boot(memoryRoot)
    await applied
    expect(ctx.registered).toEqual(ALL_TOOLS)
    expect(await readdir(memoryRoot)).toEqual([])
  })

  it('格式正是这一版认识的：照常装配', async () => {
    const { memoryRoot } = await rootWithFormat(JSON.stringify({ version: 1, read: 1, write: 1 }))
    const { ctx, applied } = boot(memoryRoot)
    await applied
    expect(ctx.registered).toEqual(ALL_TOOLS)
  })
})
