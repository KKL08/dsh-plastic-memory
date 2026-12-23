import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VectorStore, VectorStoreUnavailable } from '../../src/vector/store.ts'
import { vectorPath } from '../../src/vector/identity.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { secondConnection } from '../helpers/second-connection.ts'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, statSync: vi.fn(fs.statSync), rmSync: vi.fn(fs.rmSync) }
})

const source = { baseUrl: 'https://embed.test', model: 'test' }
const mode = { dimensions: 2, sendDimensions: false }
let dir: string
let path: string
let store: VectorStore
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-vector-'))
  path = vectorPath(dir, source)
  store = new VectorStore(dir, source)
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

it('第一次用才建库，重开能读到实测维度和请求方式，结构版本不符重建', () => {
  expect(existsSync(path)).toBe(false)
  expect(store.mode()).toBeUndefined()
  store.setMode(mode)
  store.close()
  expect(store.mode()).toEqual(mode)
  store.close()
  const db = secondConnection(path)
  try {
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name))
      .toEqual(['memory_vectors', 'meta', 'segment_refs', 'segment_sessions', 'segment_vectors', 'skipped', 'status'])
    db.exec('UPDATE meta SET version = 99')
  } finally { db.close() }
  expect(store.mode()).toBeUndefined()
})

it('失败原因是 JSON 但不符合契约时保留时间，类别为其他', () => {
  store.begin()
  const db = secondConnection(path)
  try {
    db.prepare('INSERT INTO status VALUES (?, ?)').run(JSON.stringify({ kind: 'auth', code: '401' }), 123456)
  } finally { db.close() }
  expect(store.lastFailure()).toStrictEqual({ kind: 'other', at: 123456 })
})

it('库忙只让这次不可用，释放锁后原数据还在', () => {
  store.setMode(mode)
  const db = secondConnection(path)
  try {
    db.exec('BEGIN EXCLUSIVE')
    expect(() => store.mode()).toThrow(VectorStoreUnavailable)
  } finally { db.close() }
  expect(store.mode()).toEqual(mode)
})

it('损坏的库本次不可用，下次按空库打开', () => {
  writeFileSync(path, '损坏的库文件')
  expect(() => store.mode()).toThrow(VectorStoreUnavailable)
  expect(store.mode()).toBeUndefined()
})

it('复核在途批次时路径不可读，按本次库不可用处理', () => {
  const ticket = store.begin()
  const stat = vi.mocked(statSync).mockImplementationOnce(() => { throw new Error('无法访问文件') })
  try {
    expect(() => store.isCurrent(ticket)).toThrow(VectorStoreUnavailable)
  } finally { stat.mockRestore() }
})

it('损坏的库无法删除时仍按库不可用处理', () => {
  writeFileSync(path, '损坏的库文件')
  const remove = vi.mocked(rmSync).mockImplementationOnce(() => { throw new Error('无法删除文件') })
  try {
    expect(() => store.mode()).toThrow(VectorStoreUnavailable)
    expect(existsSync(path)).toBe(true)
  } finally { remove.mockRestore() }
})

it('换模型时旧文件删不掉：新来源照样生效', () => {
  const layer = new VectorLayer(dir, async () => undefined)
  layer.configure({ enabled: true, ...source })
  const remove = vi.mocked(rmSync).mockImplementation(() => { throw new Error('无法删除文件') })
  try {
    expect(() => layer.configure({ enabled: true, ...source, model: 'other' })).toThrow()
    expect(layer.isEnabled).toBe(true)
  } finally {
    remove.mockRestore()
    layer.close()
  }
})

it('已有旧表但结构版本为零时也重建', () => {
  const db = secondConnection(path)
  try {
    db.exec('CREATE TABLE meta (version INTEGER); INSERT INTO meta VALUES (0)')
  } finally { db.close() }
  expect(store.mode()).toBeUndefined()
  store.setMode(mode)
  expect(store.mode()).toEqual(mode)
})

it('删掉对话记录时只清原话的向量、引用、进度和跳过记录，记忆向量留着', async () => {
  const layer = new VectorLayer(dir, async () => undefined)
  layer.configure({ ...source, enabled: true })
  const v = new Float32Array([1, 0])
  store.setMode(mode)
  store.write([{ kind: 'memory', copyKey: 'm1', key: 'fp1' }, { kind: 'segment', key: 'h1' }], [v, v])
  store.appendReferences(1, 's', 1, 3, true, [{ seq: 1, segment: 0, hash: 'h1' }])
  store.skip({ kind: 'segment', key: 'h2' }, 413)
  store.skip({ kind: 'memory', copyKey: 'm2', key: 'fp2' }, 413)
  store.close()
  await layer.removeDialogue()
  layer.close()
  expect(store.segmentSessions()).toEqual([])
  expect(store.embeddedSegments(1, [{ sessionId: 's', revision: 1 }])).toBe(0)
  expect(store.memories([{ copyKey: 'm1', fingerprint: 'fp1' }]).size).toBe(1)
  expect(store.skippedCount()).toBe(1)
  const db = secondConnection(path)
  try {
    expect(db.prepare('SELECT COUNT(*) AS n FROM segment_vectors').get()!.n).toBe(0)
  } finally { db.close() }
})
