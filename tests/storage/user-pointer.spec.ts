import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  createPointer, deletePointerCandidate, listPointerCandidates, readPointer, readPointerCandidate, userDir, writePointer, writePointerCandidate,
} from '../../src/storage/user-pointer.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 用户目录下的路径指针：每条用例把 PLASTIC_MEMORY_HOME 指到自己的临时目录，不碰真实家目录。

let scratch: string
let home: string
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'pm-user-pointer-'))
  home = join(scratch, 'user-dir')
  vi.stubEnv('PLASTIC_MEMORY_HOME', home)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(scratch, { recursive: true, force: true })
})

const full = { version: 1, memoryRoot: '/home/someone/.dsh/memories', localStateDir: '/home/someone/.dsh/plastic-memory/k', writtenBy: 'dsh' } as const

describe.each([
  { name: '路径指针', file: 'pointer.json', read: () => readPointer(), write: (value: never) => writePointer(value) },
  {
    name: '路径指针的候选', file: 'candidates/dsh.json',
    read: () => readPointerCandidate('dsh'), write: (value: never) => writePointerCandidate('dsh', value),
  },
])('$name', ({ file, read, write }) => {
  const path = () => join(home, file)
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

  it('文件不在：答没有', async () => {
    expect(await read()).toEqual({ kind: 'missing' })
  })

  it('多一个不认识的字段：读得出，原样写回之后还在', async () => {
    const extended = { ...full, later: { nested: [1, '二'] } }
    await place(JSON.stringify(extended))
    const got = await read()
    expect(got).toEqual({ kind: 'valid', value: extended })
    if (got.kind === 'valid') await write(got.value as never)
    expect(JSON.parse(await readFile(path(), 'utf8'))).toEqual(extended)
  })

  it.each([
    ['版本更高', JSON.stringify({ ...full, version: 2 })],
    ['JSON 坏了', JSON.stringify(full).slice(0, -3)],
    ['缺版本', JSON.stringify({ ...full, version: undefined })],
    ['缺记忆根', JSON.stringify({ ...full, memoryRoot: undefined })],
    ['缺本机状态目录', JSON.stringify({ ...full, localStateDir: undefined })],
    ['记忆根不是绝对路径', JSON.stringify({ ...full, memoryRoot: '.' })],
    ['本机状态目录不是绝对路径', JSON.stringify({ ...full, localStateDir: '~/.dsh/plastic-memory/k' })],
  ])('%s：答读不到，带上原因', async (_label, text) => {
    await place(text)
    expect(await read()).toEqual({ kind: 'unreadable', error: expect.any(Error) })
  })

  it('Windows 写法的绝对路径：照常读出', async () => {
    const windows = { ...full, memoryRoot: 'C:\\data\\a\\.dsh\\memories', localStateDir: 'C:/data/a/.dsh/plastic-memory/k' }
    await place(JSON.stringify(windows))
    expect(await read()).toEqual({ kind: 'valid', value: windows })
  })

  it('没写是谁写的：照常读出', async () => {
    const { writtenBy: _, ...minimal } = full
    await place(JSON.stringify(minimal))
    expect(await read()).toEqual({ kind: 'valid', value: minimal })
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
})

describe('只创建、不覆盖地写指针', () => {
  it('没有指针：建出来，答建成了', async () => {
    expect(await createPointer(full)).toBe(true)
    expect(await readPointer()).toEqual({ kind: 'valid', value: full })
    expect(await readdir(home)).toEqual(['pointer.json'])
  })

  it.each([
    ['好的', JSON.stringify({ ...full, memoryRoot: '/别处' })],
    ['坏的', '{ 坏的'],
  ])('已经有一份（%s）：一个字节不动，答没建', async (_label, existing) => {
    await mkdir(home, { recursive: true })
    await writeFile(join(home, 'pointer.json'), existing)
    expect(await createPointer(full)).toBe(false)
    expect(await readFile(join(home, 'pointer.json'), 'utf8')).toBe(existing)
    expect(await readdir(home)).toEqual(['pointer.json'])
  })

  it.skipIf(!canDenyAccess)('目录只读：抛错，目录里什么都没多', async () => {
    await mkdir(home, { recursive: true })
    await chmod(home, 0o555)
    try {
      await expect(createPointer(full)).rejects.toThrow()
      expect(await readdir(home)).toEqual([])
    } finally {
      await chmod(home, 0o755)
    }
  })
})

describe('列出全部候选', () => {
  it('不管是哪个宿主放的都给，读不出的另列路径；一份都没有是空的', async () => {
    expect(await listPointerCandidates()).toEqual({ candidates: [], unreadable: [] })
    await writePointerCandidate('dsh', full)
    await writePointerCandidate('x', { ...full, memoryRoot: '/别处' })
    await writeFile(join(home, 'candidates', 'y.json'), '{ 坏的')
    await writeFile(join(home, 'candidates', 'z.json.tmp-1-abc'), '{')
    const listed = await listPointerCandidates()
    expect(listed.candidates.map(c => c.memoryRoot).sort()).toEqual([full.memoryRoot, '/别处'].sort())
    expect(listed.unreadable).toEqual([join(home, 'candidates', 'y.json')])
  })
})

describe('删自己的候选', () => {
  it('只删这个宿主的一份，别的宿主的留着；本来就没有不报错', async () => {
    await writePointerCandidate('dsh', full)
    await writePointerCandidate('x', full)
    await deletePointerCandidate('dsh')
    expect(await readdir(join(home, 'candidates'))).toEqual(['x.json'])
    await deletePointerCandidate('dsh')
  })
})

describe('用户目录在哪', () => {
  it('PLASTIC_MEMORY_HOME 指的就是里层这个目录', () => {
    expect(userDir()).toBe(home)
  })

  it.each(['', '  ', '\t'])('PLASTIC_MEMORY_HOME 是空白（%j）时当没设', blank => {
    vi.stubEnv('PLASTIC_MEMORY_HOME', blank)
    expect(userDir()).toBe(join(homedir(), '.lightcone', 'plastic-memory'))
  })

  it.each([
    ['~', []],
    ['~/别处/记忆', ['别处', '记忆']],
    ['~\\别处', ['别处']],
  ])('PLASTIC_MEMORY_HOME 以 ~ 开头（%s）时展开成家目录', (raw, below) => {
    vi.stubEnv('PLASTIC_MEMORY_HOME', raw)
    expect(userDir()).toBe(join(homedir(), ...below))
  })

  it('没设时是家目录下的 .lightcone/plastic-memory；外层有别的东西时只多出自己这一层', async () => {
    vi.stubEnv('PLASTIC_MEMORY_HOME', undefined)
    vi.stubEnv('HOME', scratch)
    vi.stubEnv('USERPROFILE', scratch)
    // 家目录没换成就停下，不往别处写
    if (homedir() !== scratch) throw new Error('家目录没指到临时目录')
    const outer = join(scratch, '.lightcone')
    expect(userDir()).toBe(join(outer, 'plastic-memory'))
    await mkdir(outer)
    await writeFile(join(outer, 'other.json'), '别的程序的')
    await writePointer(full)
    expect((await readdir(outer)).sort()).toEqual(['other.json', 'plastic-memory'])
    expect(await readFile(join(outer, 'other.json'), 'utf8')).toBe('别的程序的')
    expect(await readdir(join(outer, 'plastic-memory'))).toEqual(['pointer.json'])
  })

  it('外层不在：一起建出来', async () => {
    vi.stubEnv('PLASTIC_MEMORY_HOME', undefined)
    vi.stubEnv('HOME', scratch)
    vi.stubEnv('USERPROFILE', scratch)
    if (homedir() !== scratch) throw new Error('家目录没指到临时目录')
    expect(await createPointer(full)).toBe(true)
    expect(await readdir(join(scratch, '.lightcone'))).toEqual(['plastic-memory'])
  })
})
