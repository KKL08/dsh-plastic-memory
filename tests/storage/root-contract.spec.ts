import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import {
  createSharedSettings, deleteHostDescription, instanceId, listHosts, listRegistryFiles, readFormatVersion, readHostDescription, readRegistryFile, readSharedSettings,
  registryPresence, sharedSetting, type RegistryFile,
  writeFormatVersion, writeHostDescription, writeRegistryFile, writeSharedSettings,
} from '../../src/storage/root-contract.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 记忆根 `.state/` 下几个宿主共用的文件：真实临时目录，写进盘里再读回。

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-root-contract-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

/** 一样文件：盘上的位置、写全的内容（字面量照格式约定抄，不从代码里取）、必填项、读和写。 */
interface ContractCase {
  name: string
  file: string
  full: Record<string, unknown>
  required: string[]
  read: () => unknown
  write: (value: never) => Promise<void>
}

const cases: ContractCase[] = [
  {
    name: '格式版本',
    file: '.state/format.json',
    full: { version: 1, read: 1, write: 2 },
    required: ['version', 'read', 'write'],
    read: () => readFormatVersion(root),
    write: value => writeFormatVersion(root, value),
  },
  {
    name: '宿主自述',
    file: '.state/hosts/dsh.json',
    full: { version: 1, host: 'dsh', pluginVersion: '0.3.0' },
    required: ['version'],
    read: () => readHostDescription(root, 'dsh'),
    write: value => writeHostDescription(root, 'dsh', value),
  },
  {
    name: '共享设置',
    file: '.state/settings/root.json',
    full: {
      version: 1,
      writtenBy: { host: 'dsh', instance: '0123456789abcdef', profile: 'desktop', pluginVersion: '0.3.0' },
      values: { template: 'general', retention: { days: 14 } },
    },
    required: ['version', 'values'],
    read: () => readSharedSettings(root),
    write: value => writeSharedSettings(root, value),
  },
  {
    name: '登记清单',
    file: '.state/registries/0123456789abcdef.json',
    full: {
      version: 1,
      instance: '0123456789abcdef',
      host: 'dsh',
      pluginVersion: '0.3.0',
      home: '/home/someone/.dsh',
      localStateDir: '/home/someone/.dsh/plastic-memory/fedcba9876543210',
      bindsWorkspaces: true,
      workspaces: [{ id: 'ws-1', mainFolder: '/home/someone/项目' }, { id: 'ws-2', mainFolder: '/home/someone/项目' }],
    },
    required: ['version', 'instance', 'home', 'localStateDir', 'bindsWorkspaces', 'workspaces'],
    read: () => readRegistryFile(root, '0123456789abcdef'),
    write: value => writeRegistryFile(root, value),
  },
]

describe.each(cases)('$name', ({ file, full, required, read, write }) => {
  const path = () => join(root, file)
  /** 直接往盘上放一份，模拟别的程序写的。 */
  async function place(text: string): Promise<void> {
    await mkdir(dirname(path()), { recursive: true })
    await writeFile(path(), text)
  }

  it('写下再读回相等，写在约定的位置，旁边没有别的文件', async () => {
    await write(full as never)
    expect(JSON.parse(await readFile(path(), 'utf8'))).toEqual(full)
    expect(await readdir(dirname(path()))).toEqual([basename(path())])
    expect(await read()).toEqual({ kind: 'valid', value: full })
  })

  it('再写一份：整份换掉，不和旧的合并', async () => {
    await place(JSON.stringify({ ...full, later: true }))
    await write(full as never)
    expect(await read()).toEqual({ kind: 'valid', value: full })
  })

  it('文件不在：答没有', async () => {
    expect(await read()).toEqual({ kind: 'missing' })
  })

  it('多一个不认识的字段：读得出，原样写回之后还在', async () => {
    const extended = { ...full, later: { nested: [1, '二'] } }
    await place(JSON.stringify(extended))
    const got = await read() as { kind: string; value: unknown }
    expect(got).toEqual({ kind: 'valid', value: extended })
    await write(got.value as never)
    expect(JSON.parse(await readFile(path(), 'utf8'))).toEqual(extended)
  })

  it.each([
    ['版本更高', () => JSON.stringify({ ...full, version: 2 })],
    ['JSON 坏了', () => JSON.stringify(full).slice(0, -3)],
    ['空文件', () => ''],
    ['不是对象', () => 'null'],
  ])('%s：答读不到，带上原因', async (_label, text) => {
    await place(text())
    expect(await read()).toEqual({ kind: 'unreadable', error: expect.any(Error) })
  })

  it.each(required)('缺必填项 %s：答读不到', async key => {
    await place(JSON.stringify({ ...full, [key]: undefined }))
    expect(await read()).toMatchObject({ kind: 'unreadable' })
  })

  it('非必填的字段一个都没有：照常读出', async () => {
    const minimal = Object.fromEntries(Object.entries(full).filter(([key]) => required.includes(key)))
    await place(JSON.stringify(minimal))
    expect(await read()).toEqual({ kind: 'valid', value: minimal })
  })

  it('文件在、却读不出内容（那个位置是个目录）：答读不到，不当成没有', async () => {
    await mkdir(path(), { recursive: true })
    expect(await read()).toMatchObject({ kind: 'unreadable' })
  })

  it.skipIf(!canDenyAccess)('目录只读：写不进就抛错，目录里什么都没多', async () => {
    const dir = dirname(path())
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o555)
    try {
      await expect(write(full as never)).rejects.toThrow()
      expect(await readdir(dir)).toEqual([])
    } finally {
      await chmod(dir, 0o755)
    }
  })

  it('换到目标名上失败：抛错，写好的临时文件不留下', async () => {
    await mkdir(path(), { recursive: true })
    await expect(write(full as never)).rejects.toThrow()
    expect(await readdir(dirname(path()))).toEqual([basename(path())])
  })
})

/** 直接往 `.state/` 下放一份，模拟别的程序写的。 */
async function placeState(name: string, content: unknown): Promise<void> {
  const path = join(root, '.state', name)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content))
}

describe('嵌在里层的内容', () => {
  const registry = {
    version: 1, instance: 'a', home: '/h', localStateDir: '/h/s', bindsWorkspaces: false,
  } as const

  it('空的登记清单是合法内容，和没有清单分得开', async () => {
    await writeRegistryFile(root, { ...registry, workspaces: [] })
    expect(await readRegistryFile(root, 'a')).toEqual({ kind: 'valid', value: { ...registry, workspaces: [] } })
    expect(await readRegistryFile(root, 'b')).toEqual({ kind: 'missing' })
  })

  it.each(['id', 'mainFolder'])('登记清单里有一个工作区缺 %s：整份答读不到', async key => {
    const good = { id: 'ws-1', mainFolder: '/a' }
    await placeState('registries/a.json', { ...registry, workspaces: [good, { ...good, [key]: undefined }] })
    expect(await readRegistryFile(root, 'a')).toMatchObject({ kind: 'unreadable' })
  })

  it.each(['home', 'localStateDir'])('登记清单的 %s 不是绝对路径：整份答读不到', async key => {
    for (const path of ['.', '', '数据/.dsh', '~/.dsh', 'C:dsh']) {
      await placeState('registries/a.json', { ...registry, workspaces: [], [key]: path })
      expect(await readRegistryFile(root, 'a'), path).toEqual({ kind: 'unreadable', error: expect.any(Error) })
    }
  })

  it('登记清单是别的系统上写的：POSIX 和 Windows 的绝对路径都读得出', async () => {
    for (const home of ['/home/a/.dsh', 'C:\\data\\a\\.dsh', 'C:/data/a/.dsh', '\\\\server\\share\\.dsh']) {
      const value = { ...registry, workspaces: [], home, localStateDir: home }
      await placeState('registries/a.json', value)
      expect(await readRegistryFile(root, 'a'), home).toEqual({ kind: 'valid', value })
    }
  })

  it('工作区、写入方、设置里多出来的字段都原样带着', async () => {
    const extended = { ...registry, workspaces: [{ id: 'ws-1', mainFolder: '/a', label: '新字段' }] }
    await placeState('registries/a.json', extended)
    expect(await readRegistryFile(root, 'a')).toEqual({ kind: 'valid', value: extended })
    const settings = { version: 1, writtenBy: { host: 'dsh', machine: '新字段' }, values: { retention: { days: 14, later: true }, later: [1] } }
    await placeState('settings/root.json', settings)
    expect(await readSharedSettings(root)).toEqual({ kind: 'valid', value: settings })
  })
})

describe('共享设置按键取值', () => {
  it('缺的那个键答读不到，别的键照给；层级用点隔开', async () => {
    await writeSharedSettings(root, { version: 1, values: { template: 'general', removedPresetTypes: [], history: { keepAllDays: 30 } } })
    const got = await readSharedSettings(root)
    if (got.kind !== 'valid') throw new Error('共享设置没读出来')
    expect(sharedSetting(got.value, 'template')).toEqual({ kind: 'valid', value: 'general' })
    expect(sharedSetting(got.value, 'removedPresetTypes')).toEqual({ kind: 'valid', value: [] })
    expect(sharedSetting(got.value, 'history.keepAllDays')).toEqual({ kind: 'valid', value: 30 })
    for (const missing of ['retention.days', 'history.mergeWindowMinutes', 'customTypes', 'template.days', 'constructor']) {
      expect(sharedSetting(got.value, missing), missing).toEqual({ kind: 'unreadable', error: expect.any(Error) })
    }
  })

  it('值是 null、false、0 的键照给，不当成缺', () => {
    const settings = { version: 1, values: { builtinDecayDays: null, governance: { enabled: false }, retention: { days: 0 } } } as const
    expect(sharedSetting(settings, 'builtinDecayDays')).toEqual({ kind: 'valid', value: null })
    expect(sharedSetting(settings, 'governance.enabled')).toEqual({ kind: 'valid', value: false })
    expect(sharedSetting(settings, 'retention.days')).toEqual({ kind: 'valid', value: 0 })
  })
})

describe('登记了哪些宿主', () => {
  it('只认 .json 结尾的文件，解析不了的也算一个宿主，临时文件不算', async () => {
    await writeHostDescription(root, 'dsh', { version: 1, host: 'dsh' })
    await placeState('hosts/x.json', '{ 坏的')
    await placeState('hosts/y.json.tmp-123-abc', '{}')
    await placeState('hosts/z.tmp', '{}')
    expect((await listHosts(root)).sort()).toEqual(['dsh', 'x'])
  })

  it('目录不在：一个都没有', async () => {
    expect(await listHosts(root)).toEqual([])
  })
})

describe('删宿主自述', () => {
  it('只删这个宿主的一份；本来就没有不报错', async () => {
    await writeHostDescription(root, 'dsh', { version: 1 })
    await writeHostDescription(root, 'x', { version: 1, usesGlobal: true })
    await deleteHostDescription(root, 'x')
    await deleteHostDescription(root, 'x')
    expect(await listHosts(root)).toEqual(['dsh'])
  })
})

describe('只创建、不覆盖地写共享设置', () => {
  it('没有就建出来；已经有一份（哪怕坏了）一个字节不动，答没建', async () => {
    const mine = { version: 1, writtenBy: { host: 'x' }, values: { retention: { days: 14 } } } as const
    expect(await createSharedSettings(root, mine)).toBe(true)
    expect(await readSharedSettings(root)).toEqual({ kind: 'valid', value: mine })
    await placeState('settings/root.json', '{ 坏的')
    expect(await createSharedSettings(root, mine)).toBe(false)
    expect(await readFile(join(root, '.state/settings/root.json'), 'utf8')).toBe('{ 坏的')
  })
})

describe('列出全部登记清单', () => {
  const registry: RegistryFile = { version: 1, instance: 'a', home: '/h', localStateDir: '/h/s', bindsWorkspaces: false, workspaces: [] }

  it('读得出的都给，读不出的另列路径；临时文件不算', async () => {
    await writeRegistryFile(root, { ...registry, instance: 'b' })
    await writeRegistryFile(root, registry)
    await placeState('registries/c.json', { ...registry, version: 2 })
    await placeState('registries/d.json.tmp-1-abc', '{')
    const listed = await listRegistryFiles(root)
    expect(listed.registries.map(r => r.instance).sort()).toEqual(['a', 'b'])
    expect(listed.unreadable).toEqual([join(root, '.state/registries/c.json')])
  })

  it('目录不在：一份都没有', async () => {
    expect(await listRegistryFiles(root)).toEqual({ registries: [], unreadable: [] })
  })
})

describe('实例标识', () => {
  it('同一个数据目录总是同一个标识，算法和本机状态目录的键一样', () => {
    const home = join(root, 'dsh')
    expect(instanceId(home)).toMatch(/^[0-9a-f]{16}$/)
    expect(instanceId(home)).toBe(basename(localStateDir(home)))
    expect(instanceId(`${home}/`)).toBe(instanceId(home))
    expect(instanceId(join(root, 'other'))).not.toBe(instanceId(home))
  })

  // 绝对路径带盘符的系统上摘要不同，只在 POSIX 路径上钉死
  it.skipIf(process.platform === 'win32')('取路径 SHA-256 的前 16 位', () => {
    expect(instanceId('/home/someone/.dsh')).toBe('186e9197aca214a8')
  })
})

describe('一份登记清单在本机算不算有效', () => {
  const presence = (home: string, state = join(home, 'plastic-memory', 'k')) => registryPresence({ home, localStateDir: state })

  it('数据目录和本机状态目录都在：有效', async () => {
    const home = join(root, 'dsh')
    await mkdir(join(home, 'plastic-memory', 'k'), { recursive: true })
    expect(await presence(home)).toBe('valid')
  })

  it('数据目录不在、它的上级在：算不存在', async () => {
    expect(await presence(join(root, 'dsh'))).toBe('missing')
  })

  it.each([
    ['连同上一级都没有', '.'],
    ['只缺最后一级', 'plastic-memory'],
  ])('数据目录在、本机状态目录不在（%s）：算不存在', async (_label, present) => {
    const home = join(root, 'dsh')
    await mkdir(join(home, present), { recursive: true })
    expect(await presence(home)).toBe('missing')
  })

  it('数据目录的上级也不在：可能没挂载', async () => {
    expect(await presence(join(root, 'volume', 'dsh'))).toBe('unmounted')
  })

  it('数据目录的位置上是个普通文件：算不存在', async () => {
    await writeFile(join(root, 'dsh'), '')
    expect(await presence(join(root, 'dsh'))).toBe('missing')
  })
})
