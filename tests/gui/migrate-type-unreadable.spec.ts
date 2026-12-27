import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { workspaceDirName } from '../../src/storage/paths.ts'
import { env, OTHER_WS, root } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'

// 改名或删除一个类型时，这一类里有记忆读不出：没处理到它，不能报成全都处理完了。走界面命令，真实目录。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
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
  return { result, isLocated, left: [left.type, left.status] }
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

    it.fails('不报成功', async () => {
      expect((await migrated(command, broken)).result.ok).toBe(false)
    })
  })
})
