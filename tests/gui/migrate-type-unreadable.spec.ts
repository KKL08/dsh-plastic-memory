import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { ARCHIVE_DIR, GLOBAL_DIR, STATE_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { env, err, ok, OTHER_WS, root } from '../helpers/gui-command-env.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, clearReadFaults, corruptFile, failRead, type FailingRead } from '../helpers/read-faults.ts'

// 改名或删除一个类型时，这一类里有记忆读不出：没处理到它，不能报成全都处理完了。走界面命令，真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(() => clearReadFaults())

type Broken = 'corrupt' | 'no-content' | 'project'
const RETYPE = { cmd: 'migrate-type', from: 'client', action: 'retype', to: 'customer' } as const
const FORGET = { cmd: 'migrate-type', from: 'client', action: 'forget' } as const

/** 全局和一个项目里各有一条这一类的记忆，项目里那条按 broken 说的读不出，执行完恢复，看它还是不是原来的类型、在不在用。 */
async function migrated(command: typeof RETYPE | typeof FORGET, broken: Broken) {
  const e = env()
  const at = { kind: 'workspace', workspacePath: OTHER_WS } as const
  await e.store.create(record({ id: 'mem_g', type: 'client' }))
  await e.store.create(record({ id: 'mem_p', type: 'client', scope: 'workspace', workspacePath: OTHER_WS }))
  const path = (await e.store.locate('mem_p', at))!.filePath
  const fault = broken === 'project' ? await breakDirectory(join(root, workspaceDirName(OTHER_WS)))
    : broken === 'corrupt' ? await corruptFile(path, s => s.replace(/^summary: .*$/m, 'summary: [')) : failRead(path, Infinity)
  const isLocated = (await e.store.locate('mem_p', at)) !== undefined
  const result = await e.run(command)
  await fault.restore()
  const left = (await e.store.get('mem_p', at))!
  const done = (await e.store.get('mem_g', { kind: 'global' }))!
  return { e, path, result, isLocated, left: [left.type, left.status], done: [done.type, done.status] }
}

describe.each([['改名', RETYPE], ['删除', FORGET]] as const)('%s类型', (_what, command) => {
  describe.each([
    ['有一条解析不了', 'corrupt'],
    ['有一条连内容都读不出', 'no-content'],
    ['有一个项目的记忆目录断了', 'project'],
  ] as const)('%s', (_broken, broken) => {
    it('前提：读不到那一条，它没被处理', async () => {
      const r = await migrated(command, broken)
      expect(r.isLocated).toBe(false)
      expect(r.left).toEqual(['client', 'active'])
    })

    it('不报成功', async () => {
      expect((await migrated(command, broken)).result.ok).toBe(false)
    })

    it('说清在哪个目录、不写文件名，读得出的照做；读得出之后重试就做完', async () => {
      const r = await migrated(command, broken)
      const dir = join(root, workspaceDirName(OTHER_WS))
      expect(err(r.result)).toMatchObject({ code: 'failed', detail: `1 处没处理成功，可以重试：${broken === 'project' ? `${dir} 读不出` : `${dir} 里有 1 个文件读不出`}` })
      expect(err(r.result).detail).not.toContain(basename(r.path))
      expect(r.done).toEqual(command === RETYPE ? ['customer', 'active'] : ['client', 'deleted'])
      expect(ok(await r.e.run(command)).migrated).toBe(1)
    })
  })
})

describe('最近删除里有一条读不出', () => {
  const run = async (command: typeof RETYPE | typeof FORGET) => {
    const e = env()
    await e.store.create(record({ id: 'mem_a', type: 'client' }))
    await e.store.create(record({ id: 'mem_del', name: '删掉的', type: 'client' }))
    await e.store.softDelete({ id: 'mem_del', workspacePath: undefined }, { at: { kind: 'global' }, now: e.clock.now })
    const reads = failRead((await e.store.locate('mem_del', { kind: 'global' }))!.filePath, Infinity)
    const result = await e.run(command)
    expect(reads.failed).toBeGreaterThan(0)
    return result
  }

  it('改名也改最近删除里的：漏了它，不报成功', async () => {
    expect(err(await run(RETYPE)).detail).toContain(`${join(root, GLOBAL_DIR, ARCHIVE_DIR)} 里有 1 个文件读不出`)
  })

  it('删除只移在用的，它不挡', async () => {
    expect(ok(await run(FORGET)).migrated).toBe(1)
  })
})

it('删除类型：列出来之后有一条才读不出，不报成功', async () => {
  const e = env()
  await e.store.create(record({ id: 'mem_a', name: '甲', type: 'client' }))
  await e.store.create(record({ id: 'mem_b', name: '乙', type: 'client' }))
  const path = (await e.store.locate('mem_b', { kind: 'global' }))!.filePath
  let isListed = false
  const readRaw = e.store.readRaw.bind(e.store)
  e.store.readRaw = async (...args) => {
    const read = await readRaw(...args)
    if (!isListed) failRead(path, Infinity)
    isListed = true
    return read
  }
  expect(err(await e.run(FORGET)).detail).toBe('1 处没处理成功，可以重试：没有找到 mem_b')
  await clearReadFaults()
  expect((await e.store.get('mem_a', { kind: 'global' }))?.status).toBe('deleted')
  expect((await e.store.get('mem_b', { kind: 'global' }))?.status).toBe('active')
})

it('一个链接项目的标记读不出一次：清单里没有它，不报成功', async () => {
  const e = env()
  const outside = join(root, STATE_DIR, '项目实际在这里')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, WORKSPACE_MARKER), OTHER_WS)
  const link = join(root, '链接的项目')
  await symlink(outside, link, 'junction')
  await e.store.create(record({ id: 'mem_p', type: 'client', scope: 'workspace', workspacePath: OTHER_WS }))
  const marker = failRead(join(link, WORKSPACE_MARKER))
  expect(err(await e.run(RETYPE)).detail).toBe(`1 处没处理成功，可以重试：${link} 读不出`)
  expect(marker.failed).toBe(1)
  expect(ok(await e.run(RETYPE)).migrated).toBe(1)
})

it.each([
  ['插件起的', workspaceDirName(OTHER_WS), 2],
  ['自己起的', '我的项目', 1],
])('列出项目之后，链接（名字是%s）的标记才读不出：不当成空项目，不报成功', async (_what, name, misses) => {
  const e = env()
  await e.store.create(record({ id: 'mem_p', type: 'client', scope: 'workspace', workspacePath: OTHER_WS }))
  const link = await linkProjectOutside(root, join(root, STATE_DIR, '项目实际在这里'), OTHER_WS, name)
  const list = e.store.listWorkspaceDirs.bind(e.store)
  let marker: FailingRead | undefined
  e.store.listWorkspaceDirs = async () => {
    const listing = await list()
    marker ??= failRead(join(link, WORKSPACE_MARKER), misses)
    return listing
  }
  expect(err(await e.run(RETYPE)).detail).toBe(`1 处没处理成功，可以重试：${link} 读不出`)
  expect(marker!.failed).toBe(misses)
  expect(ok(await e.run(RETYPE)).migrated).toBe(1)
})

it('一个项目目录的标记文件不见了：认不出是哪个项目，不报成功', async () => {
  const e = env()
  await e.store.create(record({ id: 'mem_p', type: 'client', scope: 'workspace', workspacePath: OTHER_WS }))
  const dir = join(root, workspaceDirName(OTHER_WS))
  await rm(join(dir, WORKSPACE_MARKER))
  expect(err(await e.run(RETYPE)).detail).toBe(`1 处没处理成功，可以重试：${dir} 读不出`)
  await writeFile(join(dir, WORKSPACE_MARKER), OTHER_WS)
  expect(ok(await e.run(RETYPE)).migrated).toBe(1)
})

it('根下有一个指向普通文件的链接：它不是项目目录，不挡', async () => {
  const e = env()
  await e.store.create(record({ id: 'mem_a', type: 'client' }))
  await writeFile(join(root, '一个文件'), '')
  await symlink(join(root, '一个文件'), join(root, '链接到文件'), 'file')
  expect(ok(await e.run(RETYPE)).migrated).toBe(1)
})
