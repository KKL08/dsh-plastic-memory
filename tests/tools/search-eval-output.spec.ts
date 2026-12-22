import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { executeSearch, renderSearchResult, type SearchToolDeps } from '../../src/tools/search.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { defaultJiebaLoader } from '../../src/search/jieba-segmenter.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import { fakeExec } from '../helpers/exec.ts'
import { EVAL_QUERIES, EVAL_RECORDS } from '../fixtures/search-eval.ts'
import { posixPath } from '../helpers/posix-path.ts'

// 没有变化记录时，检索最终返回给模型的文字和加变化记录之前逐字相同：评估集 120 个查询，固定语料、时钟、时区和检索参数，
// 每个查询的渲染文本（临时记忆根换成 <root>）和基准文件 tests/fixtures/search-eval-output.txt 逐条比对。
// 基准文件由加变化记录之前的 main（合并 PR #305 的那个提交）生成：在临时 worktree 里检出那个提交，把本文件复制进去，跑
// `vitest run tests/tools/search-eval-output.spec.ts -u` 写出基准文件，再复制回来；临时 worktree 用完删掉。

const NOW = 1_700_000_000_000
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const hasRealJieba = await defaultJiebaLoader.importJieba().then(() => true, () => false)

const savedTz = process.env.TZ
beforeAll(() => { process.env.TZ = 'Asia/Singapore' })
afterAll(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-search-eval-output-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it.skipIf(!hasRealJieba)('评估集的 120 个查询（记忆都没有变化记录）：返回给模型的文字和基准文件逐条相同', async () => {
  expect(EVAL_QUERIES).toHaveLength(120)
  expect(EVAL_RECORDS.every(r => r.changeTrail === undefined)).toBe(true)
  await mkdir(join(root, GLOBAL_DIR))
  await Promise.all(EVAL_RECORDS.map(r => writeFile(join(root, GLOBAL_DIR, `${r.id}.md`), encodeRecord(r, {}), 'utf8')))
  const now = () => NOW
  const sidecar = new SidecarStore({ root, log: quiet, now, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now }), quiet, sidecar.recallStats)
  const deps: SearchToolDeps = {
    store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), now,
    host: { contextOf: async () => ({ workspacePath: '/tmp/pm-search-eval-output', session: { id: 's1', lastSeq: 1 } }) },
  }
  const blocks: string[] = []
  for (const { query } of EVAL_QUERIES) {
    const text = renderSearchResult(await executeSearch({ query, scope: 'global' }, fakeExec(), deps))
    blocks.push(`### ${query}\n${text.replaceAll(root, '<root>').replace(/<root>\S*/g, posixPath)}`)
  }
  await expect(`${blocks.join('\n\n')}\n`).toMatchFileSnapshot('../fixtures/search-eval-output.txt')
}, 60_000)
