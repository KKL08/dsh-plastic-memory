import { expect, it } from 'vitest'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import { env, err, ok, root } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'

// 采纳融合建议之后，从最近删除恢复并入的那条；在用目录里还有它解析不了的一份。走界面命令，真实目录。

it('不写回，说读不出，撤销入口留着', async () => {
  const e = env({ llm: { complete: async () => JSON.stringify({ action: 'merge', content: '融合稿', summary: '融合后的摘要', name: '融合后', tags: [], reason: '两条各有适用范围' }) } })
  await e.store.create(record({ id: 'mem_a', name: '甲', content: '用 pnpm' }))
  await e.store.create(record({ id: 'mem_b', name: '乙', content: '用 npm' }))
  const pair = [await e.store.get('mem_a'), await e.store.get('mem_b')] as MemoryRecord[]
  const { filePath } = (await e.store.locate('mem_b'))!
  const original = await readFile(filePath, 'utf8')
  const { entry } = await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '矛盾', fingerprint: conflictFingerprint(pair) }, 2)
  ok(await e.run({ cmd: 'suggest', decisionId: entry.id }))
  ok(await e.run({ cmd: 'apply-proposal', decisionId: entry.id, suggestionId: (await e.decisions.get(entry.id))!.suggestion!.id }))
  await writeFile(filePath, original.replace(/^type: .*$/m, 'type: ['))
  const files = async () => (await readdir(join(root, GLOBAL_DIR), { recursive: true })).filter(n => n.endsWith('.md')).sort()
  const before = await files()

  const result = err(await e.run({ cmd: 'restore', memoryId: 'mem_b', layer: { kind: 'global' } }))

  expect(result.code).toBe('stale')
  expect(result.detail).toContain('记忆 mem_b 现在的文件或所在目录读不出')
  expect(await files()).toEqual(before)
  expect((await e.decisions.listSettled()).map(d => d.id)).toEqual([entry.id])
})
