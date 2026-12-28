import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, symlink, lstat, writeFile, readFile, readlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakDirectory, clearReadFaults } from '../helpers/read-faults.ts'

const fault = vi.hoisted(() => ({ path: '' }))
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, lstat: async (...args: Parameters<typeof fs.lstat>) => {
    if (String(args[0]) === fault.path) throw Object.assign(new Error('无法查询目录项'), { code: 'EACCES' })
    return fs.lstat(...args)
  } }
})
const quiet = { info() {}, warn() {}, error() {} }
const roots: string[] = []
afterEach(async () => {
  fault.path = ''
  await clearReadFaults()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'pm-sidecar-update-'))
  roots.push(root)
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  const dir = join(root, STATE_DIR, 'dreams')
  await mkdir(dir, { recursive: true })
  return { root, sidecar, path: join(dir, createHash('sha1').update('global').digest('hex') + '.json') }
}

it.each(['update', 'begin'] as const)('%s 遇到悬空链接时拒绝写入并保留链接', async entry => {
  const { root, sidecar, path } = await setup()
  const target = join(root, 'missing.json')
  await symlink(target, path)
  const action = entry === 'update'
    ? sidecar.dreams.update('global', () => ({ id: 'global', enabled: true }))
    : new DreamsStore(sidecar.dreams, sidecar.dreamMarks).begin({ kind: 'global' }, 'run', 100)
  await expect.soft(action).rejects.toThrow('侧表条目读不出，不覆盖')
  expect.soft((await lstat(path)).isSymbolicLink()).toBe(true)
  if ((await lstat(path)).isSymbolicLink()) expect(await readlink(path)).toBe(target)
  await expect(readFile(target, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('整个表目录是断掉的链接时拒绝更新，不当成没有这条记录', async () => {
  const { sidecar, path } = await setup()
  await writeFile(path, JSON.stringify({ id: 'global', enabled: true }))
  const fault = await breakDirectory(dirname(path))
  const revise = vi.fn(() => ({ id: 'global' }))
  await expect(sidecar.dreams.update('global', revise)).rejects.toThrow('侧表条目读不出，不覆盖')
  expect(revise).not.toHaveBeenCalled()
  await fault.restore()
  expect(await sidecar.dreams.get('global')).toEqual({ id: 'global', enabled: true })
})

it('坏 JSON 拒绝更新并保留原文，不调用更新函数', async () => {
  const { sidecar, path } = await setup()
  await writeFile(path, '{ broken')
  const revise = vi.fn(() => ({ id: 'global' }))
  await expect(sidecar.dreams.update('global', revise)).rejects.toThrow('侧表条目读不出，不覆盖')
  expect(revise).not.toHaveBeenCalled()
  expect(await readFile(path, 'utf8')).toBe('{ broken')
})

it('文件不存在时照常创建记录', async () => {
  const { sidecar } = await setup()
  expect(await sidecar.dreams.update('global', cur => { expect(cur).toBeUndefined(); return { id: 'global', enabled: false } })).toBe(true)
  expect(await sidecar.dreams.get('global')).toEqual({ id: 'global', enabled: false })
})

it('有效链接读取原记录后替换目录项，保留目标原文', async () => {
  const { root, sidecar, path } = await setup()
  const target = join(root, 'record.json')
  const value = { id: 'global', enabled: false, undoneMerges: [{ key: 'k1', at: 1 }] }
  const original = JSON.stringify(value)
  await writeFile(target, original)
  await symlink(target, path)
  expect(await sidecar.dreams.update('global', cur => { expect(cur).toEqual(value); return { ...cur!, enabled: true } })).toBe(true)
  expect((await lstat(path)).isSymbolicLink()).toBe(false)
  expect(await sidecar.dreams.get('global')).toEqual({ ...value, enabled: true })
  expect(await readFile(target, 'utf8')).toBe(original)
})

it('读不到记录且目录项也查不出时拒绝覆盖', async () => {
  const { sidecar, path } = await setup()
  fault.path = path
  const revise = vi.fn(() => ({ id: 'global' }))
  await expect(sidecar.dreams.update('global', revise)).rejects.toThrow('侧表条目读不出，不覆盖')
  expect(revise).not.toHaveBeenCalled()
  await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})
