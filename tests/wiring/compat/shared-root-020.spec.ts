import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { GUI_VIEW_DIR, GUI_VIEW_FILES } from '../../../src/gui/contract.ts'
import { RegistryManifest } from '../../../src/hosts/dsh/registry-manifest.ts'
import { GLOBAL_DIR, SNAPSHOTS_DIR, STATE_DIR } from '../../../src/storage/paths.ts'
import { localStateDir } from '../../../src/hosts/dsh/data-dir.ts'
import { DSH_HOST, formatVersionPath, instanceId, writeHostDescription, writeSharedSettings } from '../../../src/storage/root-contract.ts'
import { tmpPathFor } from '../../../src/storage/state-files.ts'
import { writePointer } from '../../../src/storage/user-pointer.ts'
import { DAY, NOW } from '../../helpers/clock.ts'
import { record } from '../../helpers/record.ts'
import { openRelease020Runtime } from '../../helpers/release-020.ts'

it('0.2.0 在已有共享文件的记忆根上读写和清扫，不改动这些文件，也不报目录异常', async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), 'pm-shared-root-020-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })
  const root = join(home, 'memories')
  const dataDir = join(home, '.dsh')
  const userDir = join(home, 'plastic-memory')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('DSH_HOME', dataDir)
  vi.stubEnv('PLASTIC_MEMORY_HOME', userDir)

  await writeHostDescription(root, DSH_HOST, { version: 1, host: DSH_HOST })
  await writeSharedSettings(root, { version: 1, values: { template: 'coding' } })
  const manifest = new RegistryManifest({ memoryRoot: root, localStateDir: localStateDir(root), workspaces: { list: () => [], tracksSessions: () => true } })
  await manifest.sync()
  await writePointer({ version: 1, memoryRoot: root, localStateDir: localStateDir(root), writtenBy: DSH_HOST })

  const state = join(root, STATE_DIR)
  const format = formatVersionPath(root)
  const other = join(state, 'hosts', 'other.json')
  const leftover = tmpPathFor(join(state, 'settings', 'root.json'))
  await writeFile(format, JSON.stringify({ version: 1, read: 1, write: 1 }))
  await writeFile(other, JSON.stringify({ version: 1, host: 'other' }))
  await writeFile(leftover, '{"version":')
  const files = [
    format, other, leftover,
    join(state, 'hosts', `${DSH_HOST}.json`),
    join(state, 'settings', 'root.json'),
    join(state, 'registries', `${instanceId(dataDir)}.json`),
    join(userDir, 'pointer.json'),
  ]
  const before = await Promise.all(files.map(path => readFile(path)))

  const warnings: string[] = []
  const old = await openRelease020Runtime({ root, now: () => NOW, warnings })
  const memory = record({ createdAt: NOW, updatedAt: NOW, lastConfirmedAt: NOW })
  await old.table.create(memory)
  await old.table.maintain([join(root, GLOBAL_DIR)])
  await old.snapshots.capture({ operation: 'pre-update', description: '更新前', records: [memory] }, NOW)
  expect((await old.checkupGlobal()).kind).toBe('single')
  await old.views.rewriteAll()
  // 0.2.0 的快照留 14 天：过了保留期再清，真的删掉东西
  const snapshots = join(state, SNAPSHOTS_DIR)
  expect(await readdir(snapshots)).toHaveLength(1)
  await old.snapshots.sweep(NOW + 15 * DAY)
  expect(await readdir(snapshots)).toEqual([])
  await old.decisions.sweep(NOW)

  for (const [i, path] of files.entries()) expect(await readFile(path), path).toEqual(before[i])
  expect(warnings).toEqual([])
  const gui = join(root, GUI_VIEW_DIR)
  const health = JSON.parse(await readFile(join(gui, GUI_VIEW_FILES.health), 'utf8'))
  expect(health.layers).toMatchObject([{ layer: { kind: 'global' }, totalMemories: 1, lastCheckupAt: NOW }])
  // 0.2.0 把缺标记的目录和读不全的标志写在「全部记忆」视图里。
  const library = JSON.parse(await readFile(join(gui, GUI_VIEW_FILES.library), 'utf8'))
  expect(library).toMatchObject({ directoryIssues: [], hasUnreadFiles: false })
})
