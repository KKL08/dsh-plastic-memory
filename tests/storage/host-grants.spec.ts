import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { deleteHostGrant, readHostGrant, writeHostGrant } from '../../src/storage/host-grants.ts'

// 用户给各宿主的授权，在用户目录下：每条用例把 PLASTIC_MEMORY_HOME 指到自己的临时目录。

let userDir: string
beforeEach(async () => {
  userDir = await mkdtemp(join(tmpdir(), 'pm-host-grants-'))
  vi.stubEnv('PLASTIC_MEMORY_HOME', userDir)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(userDir, { recursive: true, force: true })
})

/** 照格式约定抄的字面量，不从代码里取。 */
const full = {
  version: 1, host: 'antigravity',
  memoryRoot: '/home/someone/.lightcone/plastic-memory/memories', localStateDir: '/home/someone/.lightcone/plastic-memory/state',
  memory: { grantedAt: 1_700_000_000_000 },
} as const
const path = () => join(userDir, 'grants/antigravity.json')
async function place(text: string): Promise<void> {
  await mkdir(dirname(path()), { recursive: true })
  await writeFile(path(), text)
}

describe('授权文件', () => {
  it('写在 grants/<宿主名>.json，键和取值照约定，旁边没有别的文件；读回来相等', async () => {
    await writeHostGrant(full)
    expect(JSON.parse(await readFile(path(), 'utf8'))).toEqual(full)
    expect(await readdir(dirname(path()))).toEqual(['antigravity.json'])
    expect(await readHostGrant('antigravity')).toEqual({ kind: 'valid', value: full })
  })

  it('文件不在：答没有；别的宿主的授权不算自己的', async () => {
    await writeHostGrant({ ...full, host: 'other' })
    expect(await readHostGrant('antigravity')).toEqual({ kind: 'missing' })
  })

  it.each([
    ['版本更高', JSON.stringify({ ...full, version: 2 })],
    ['JSON 坏了', JSON.stringify(full).slice(0, -3)],
    ['空文件', ''],
    ['缺版本', JSON.stringify({ ...full, version: undefined })],
    ['缺宿主名', JSON.stringify({ ...full, host: undefined })],
    ['写的是别的宿主', JSON.stringify({ ...full, host: 'other' })],
    ['缺记忆根', JSON.stringify({ ...full, memoryRoot: undefined })],
    ['缺本机状态目录', JSON.stringify({ ...full, localStateDir: undefined })],
    ['记忆根不是绝对路径', JSON.stringify({ ...full, memoryRoot: 'memories' })],
    ['授权那一项没有时间', JSON.stringify({ ...full, memory: {} })],
    ['授权时间是负数', JSON.stringify({ ...full, memory: { grantedAt: -1 } })],
    ['授权时间是小数', JSON.stringify({ ...full, memory: { grantedAt: 0.5 } })],
    ['授权时间大得不是日期', JSON.stringify({ ...full, memory: { grantedAt: 8.64e15 + 1 } })],
    ['授权时间远超整数范围', JSON.stringify({ ...full, memory: { grantedAt: 1e100 } })],
  ])('%s：答读不到，带上原因，不当成没有', async (_label, text) => {
    await place(text)
    expect(await readHostGrant('antigravity')).toEqual({ kind: 'unreadable', error: expect.any(Error) })
  })

  it('文件在、却读不出内容（那个位置是个目录）：答读不到', async () => {
    await mkdir(path(), { recursive: true })
    expect(await readHostGrant('antigravity')).toMatchObject({ kind: 'unreadable' })
  })

  it('不认识的字段原样带着；没有使用记忆那一项的照常读出', async () => {
    const { memory: _, ...rest } = full
    const other = { ...rest, later: { grantedAt: 1 } }
    await place(JSON.stringify(other))
    expect(await readHostGrant('antigravity')).toEqual({ kind: 'valid', value: other })
  })

  it('再写一份整份换掉，不和旧的合并', async () => {
    await place(JSON.stringify({ ...full, later: true }))
    await writeHostGrant({ ...full, memoryRoot: '/别处' })
    expect(await readHostGrant('antigravity')).toEqual({ kind: 'valid', value: { ...full, memoryRoot: '/别处' } })
  })

  it('同时写几份：留下的是其中完整的一份，没有临时文件', async () => {
    const grants = Array.from({ length: 8 }, (_, i) => ({ ...full, memory: { grantedAt: i } }))
    await Promise.all(grants.map(writeHostGrant))
    const read = await readHostGrant('antigravity')
    expect(grants).toContainEqual(read.kind === 'valid' ? read.value : undefined)
    expect(await readdir(dirname(path()))).toEqual(['antigravity.json'])
  })

  it('写到一半进程没了，只留下临时文件：答没有', async () => {
    await place('')
    await rm(path())
    await writeFile(`${path()}.tmp-1-abc`, JSON.stringify(full).slice(0, 20))
    expect(await readHostGrant('antigravity')).toEqual({ kind: 'missing' })
  })

  it('删掉只删这个宿主的；本来就没有不报错', async () => {
    await writeHostGrant(full)
    await writeHostGrant({ ...full, host: 'other' })
    await deleteHostGrant('antigravity')
    await deleteHostGrant('antigravity')
    expect(await readdir(join(userDir, 'grants'))).toEqual(['other.json'])
  })
})
