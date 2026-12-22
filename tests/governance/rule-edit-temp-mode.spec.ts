import { chmod, chown, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, expect, it, vi } from 'vitest'
import { composeRuleEdit, locateRuleLine, replaceRuleLine } from '../../src/governance/rule-edit.ts'
import { projectFile } from '../helpers/rule-edit-world.ts'
import { hasFileModes } from '../helpers/platform.ts'

/** 文件系统是进程边界：照常调真实的 open，只记下新建临时文件那一次的参数、刚建好时的权限位，以及之后改组、改权限位的先后。 */
const created: Array<{ flags: unknown; mode: unknown; createdMode: number }> = []
const calls: string[] = []
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...real,
    open: async (path: string, flags?: unknown, mode?: unknown) => {
      const handle = await real.open(path, flags as never, mode as never)
      if (!String(path).endsWith('.tmp')) return handle
      created.push({ flags, mode, createdMode: (await handle.stat()).mode & 0o7777 })
      const chmodOf = handle.chmod.bind(handle)
      const chownOf = handle.chown.bind(handle)
      handle.chmod = async (m) => { calls.push('chmod'); return chmodOf(m) }
      handle.chown = async (u, g) => { calls.push(`chown@${((await handle.stat()).mode & 0o7777).toString(8)}`); return chownOf(u, g) }
      return handle
    },
  }
})

beforeEach(() => { created.length = 0; calls.length = 0 })

it('临时文件独占创建，刚建好时权限是 0600，替换后权限位随原文件', async () => {
  const w = await projectFile('- 用 npm 安装依赖\n')
  const line = await locateRuleLine(w.read, w.target('- 用 npm 安装依赖'))
  if ('ok' in line) throw new Error(line.reason)
  const e = composeRuleEdit(line, '用 pnpm 安装依赖')
  if ('ok' in e) throw new Error(e.reason)
  expect(await replaceRuleLine(e.read, e.lines, e.hasBom, e.lineIndex, e.afterLine)).toEqual({ ok: true })
  const { constants } = await import('node:fs')
  expect(created).toHaveLength(1)
  expect(created[0]!.mode).toBe(0o600)
  if (hasFileModes) expect(created[0]!.createdMode).toBe(0o600)
  expect(Number(created[0]!.flags) & constants.O_EXCL).toBe(constants.O_EXCL)
  expect(await readFile(w.path, 'utf8')).toBe('- 用 pnpm 安装依赖\n')
})

const groups = [...new Set(process.getgroups?.() ?? [])]
// 原文件要换到当前用户所属的另一个组，用户只属于一个组时造不出组的差异
it.skipIf(groups.length < 2)('原文件的组和临时文件默认的组不同：先在 0600 下改组，再设成原文件的权限位', async () => {
  const w = await projectFile('- 用 npm 安装依赖\n')
  const probe = join(w.project, 'probe')
  await writeFile(probe, '')
  const fallback = (await stat(probe)).gid
  await chown(w.path, process.getuid!(), groups.find(g => g !== fallback)!)
  await chmod(w.path, 0o640)
  const line = await locateRuleLine(w.read, w.target('- 用 npm 安装依赖'))
  if ('ok' in line) throw new Error(line.reason)
  const e = composeRuleEdit(line, '用 pnpm 安装依赖')
  if ('ok' in e) throw new Error(e.reason)
  expect(await replaceRuleLine(e.read, e.lines, e.hasBom, e.lineIndex, e.afterLine)).toEqual({ ok: true })
  expect(calls).toEqual(['chown@600', 'chmod'])
  expect((await stat(w.path)).mode & 0o7777).toBe(0o640)
})
