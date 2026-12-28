import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { answerOf, plantLog } from '../../../scripts/host-contract/session-stat.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'pm-session-stat-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function stored(home: string, file: string): string {
  const dir = join(root, home, 'sessions', 'project', 'kept')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), '')
  return join(dir, file)
}

describe('造一份日志', () => {
  it('落在同一个项目目录里，压缩方式跟着已有的日志', () => {
    const packed = plantLog(join(root, 'home'), stored('home', 'session.v4.jsonl.zstd'), 'new', 999, '{"version":999}')
    expect(readdirSync(packed)).toEqual(['session.v999.jsonl.zstd'])
    expect(zstdDecompressSync(readFileSync(join(packed, 'session.v999.jsonl.zstd'))).toString()).toBe('{"version":999}\n')
    const plain = plantLog(join(root, 'home'), stored('home', 'session.v4.jsonl'), 'other', 1, '{ 坏的')
    expect(readFileSync(join(plain, 'session.v1.jsonl'), 'utf8')).toBe('{ 坏的\n')
  })

  it('日志不在这次用的数据目录里：抛错，什么都不写', () => {
    mkdirSync(join(root, 'home'))
    expect(() => plantLog(join(root, 'home'), stored('real', 'session.jsonl'), 'new', 1, '{}')).toThrow('不造文件')
    expect(existsSync(join(root, 'real', 'sessions', 'project', 'new'))).toBe(false)
  })
})

it('宿主的三种回答分得开', async () => {
  const ask = async (stat: (id: string) => Promise<{ header: { id: string } } | undefined>) => (await answerOf({ stat }, 's1')).kind
  expect(await ask(async id => ({ header: { id } }))).toBe('present')
  expect(await ask(async () => undefined)).toBe('absent')
  expect(await ask(async () => { throw new Error('unsupported') })).toBe('threw')
})
