import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createSemanticSettings } from '../../src/gui/semantic-settings.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { env, err, ok } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'

// 设置页语义检索的三条命令：命令层把服务端的结果原样交回。接上真的服务端和这个环境的记忆库，网络用假的全局 fetch。

const fetcher = vi.fn<typeof fetch>()
let dir: string
let vectors: VectorLayer

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-semantic-commands-'))
  vectors = new VectorLayer(dir, async () => undefined)
  vi.stubGlobal('fetch', fetcher)
})

afterEach(() => {
  vectors.close()
  vi.unstubAllGlobals()
  fetcher.mockReset()
  rmSync(dir, { recursive: true, force: true })
})

it('semantic-state、semantic-test、semantic-ollama 各自交回结果，结果合契约', async () => {
  const dialogue = new DialogueRecordStore({ path: join(dir, 'dialogue-records.sqlite'), log: { info() {}, warn() {}, error() {} } })
  const e = env({
    semantic: store => createSemanticSettings({
      vectors, store, dialogue: { store: dialogue, noReview: new NoReviewList(dir), isEnabled: () => false },
      savedBaseUrl: () => '', resolveKey: async () => undefined,
    }),
  })
  await e.store.create(record({ id: 'm1' }))
  expect(ok(await e.run({ cmd: 'semantic-state' })).semanticState).toMatchObject({ memories: { embedded: 0, total: 1 }, segments: null })
  expect(ok(await e.run({ cmd: 'semantic-state', estimateDialogue: true })).semanticState?.segments).toEqual({ embedded: 0, total: 0 })
  fetcher.mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }))
  expect(ok(await e.run({ cmd: 'semantic-test', baseUrl: 'https://embed.test/v1', model: 'emb' })).semanticTest).toEqual({ status: 'ok', dimensions: 4 })
  fetcher.mockResolvedValueOnce(new Response('', { status: 400 })).mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }))
  expect(ok(await e.run({ cmd: 'semantic-test', baseUrl: 'https://embed.test/v1', model: 'emb', dimensions: 256 })).semanticTest)
    .toEqual({ status: 'ok', dimensions: 4, rejectedCode: 400 })
  vectors.configure({ enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb', dimensions: 4 })
  fetcher.mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }))
  await vectors.embed([{ kind: 'segment', text: '甲' }])
  expect(ok(await e.run({ cmd: 'semantic-state' })).semanticState?.vector).toEqual({ dimensions: 4, isRequested: true })
  fetcher.mockRejectedValueOnce(new TypeError('fetch failed'))
  expect(ok(await e.run({ cmd: 'semantic-ollama' })).ollama).toEqual({ found: false })
  dialogue.close()
})

it('没接服务端时回 failed', async () => {
  expect(err(await env().run({ cmd: 'semantic-state' })).code).toBe('failed')
})
