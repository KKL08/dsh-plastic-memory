import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isCompletedMove, isUnfinishedMove, readRelocationMarker, writeRelocationMarker, type RelocationMarker } from '../../src/storage/relocation-marker.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 搬家标记：记忆根里的 `.state/relocation.json`。真实临时目录，写进盘里再读回。

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-relocation-marker-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const file = () => join(root, '.state/relocation.json')
const from = { memoryRoot: '/home/someone/.dsh/memories', localStateDir: '/home/someone/.dsh/plastic-memory/k' }
const to = { memoryRoot: '/home/someone/.lightcone/plastic-memory/memories', localStateDir: '/home/someone/.lightcone/plastic-memory/state' }
const started: RelocationMarker = { version: 1, from, to, startedAt: 100 }

async function place(text: string) {
  await mkdir(dirname(file()), { recursive: true })
  await writeFile(file(), text)
}

describe('读写', () => {
  it('没有这个文件：missing', async () => {
    expect(await readRelocationMarker(root)).toEqual({ kind: 'missing' })
  })

  it('写下、读回、补上完成时刻后整份替换，不留临时文件', async () => {
    await writeRelocationMarker(root, started)
    expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual(started)
    expect(await readRelocationMarker(root)).toEqual({ kind: 'valid', value: started })
    await writeRelocationMarker(root, { ...started, stateMovedAt: 150, completedAt: 200 })
    expect(await readRelocationMarker(root)).toEqual({ kind: 'valid', value: { ...started, stateMovedAt: 150, completedAt: 200 } })
    expect(await readdir(dirname(file()))).toEqual(['relocation.json'])
  })

  it('不认识的字段原样带着', async () => {
    const value = { ...started, later: 1, from: { ...from, later: 2 } }
    await place(JSON.stringify(value))
    expect(await readRelocationMarker(root)).toEqual({ kind: 'valid', value })
  })

  it.each([
    ['JSON 坏了', '{ 坏的'],
    ['版本更高', JSON.stringify({ ...started, version: 2 })],
    ['缺了从哪搬来', JSON.stringify({ ...started, from: undefined })],
    ['缺了开始时刻', JSON.stringify({ ...started, startedAt: undefined })],
    ['路径不是绝对路径', JSON.stringify({ ...started, to: { ...to, localStateDir: 'state' } })],
  ])('%s：读不出，不当作没有', async (_label, text) => {
    await place(text)
    expect(await readRelocationMarker(root)).toMatchObject({ kind: 'unreadable', error: expect.any(Error) })
  })

  it('文件是断掉的软链接：读不出，不当作没有', async () => {
    await mkdir(dirname(file()))
    await symlink(join(root, '不在'), file(), 'junction')
    expect(await readRelocationMarker(root)).toMatchObject({ kind: 'unreadable', error: expect.any(Error) })
  })

  it.skipIf(!canDenyAccess)('没有权限读：读不出', async () => {
    await writeRelocationMarker(root, started)
    await chmod(file(), 0)
    expect(await readRelocationMarker(root)).toMatchObject({ kind: 'unreadable', error: { code: 'EACCES' } })
  })
})

describe('是不是搬到一半', () => {
  it('没写完成、四个路径都对得上才是', () => {
    expect(isUnfinishedMove(started, from, to)).toBe(true)
    expect(isUnfinishedMove({ ...started, completedAt: 200 }, from, to)).toBe(false)
  })

  it.each([
    ['老记忆根', { from: { ...from, memoryRoot: '/别处' } }],
    ['老本机状态目录', { from: { ...from, localStateDir: '/别处' } }],
    ['新记忆根', { to: { ...to, memoryRoot: '/别处' } }],
    ['新本机状态目录', { to: { ...to, localStateDir: '/别处' } }],
  ])('%s对不上：是别的机器带来的，不算', (_label, other) => {
    expect(isUnfinishedMove({ ...started, ...other }, from, to)).toBe(false)
  })
})

describe('是不是整对搬完了', () => {
  const done = { ...started, stateMovedAt: 150, completedAt: 200 }

  it('四个路径都对得上、本机状态目录也搬了、写了完成才是', () => {
    expect(isCompletedMove(done, from, to)).toBe(true)
  })

  it.each([
    ['没写完成', { completedAt: undefined }],
    ['只搬了记忆根', { stateMovedAt: undefined }],
    ['老记忆根对不上', { from: { ...from, memoryRoot: '/别处' } }],
    ['老本机状态目录对不上', { from: { ...from, localStateDir: '/别处' } }],
    ['新记忆根对不上', { to: { ...to, memoryRoot: '/别处' } }],
    ['新本机状态目录对不上', { to: { ...to, localStateDir: '/别处' } }],
  ])('%s：不是', (_label, other) => {
    expect(isCompletedMove({ ...done, ...other }, from, to)).toBe(false)
  })
})
