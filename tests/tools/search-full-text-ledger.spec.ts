import { describe, expect, it } from 'vitest'
import { FullTextLedger } from '../../src/search/full-text-ledger.ts'
import { segmentKey } from '../../src/search/dialogue-rank.ts'
import { executeSearch, renderSearchResult, IN_SNAPSHOT_NOTE, type SearchArgs, type SearchToolDeps } from '../../src/tools/search.ts'
import { MemoryStore } from '../../src/store.ts'
import { SnapshotCache } from '../../src/runtime.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { layerOf, newVersionId, STATE_CHANGE_VERSION } from '../../src/storage/history.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { fakeExec } from '../helpers/exec.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

const NOTE = '本会话前面已给过全文，内容未变；要再看，query 填这条的 id、source 传 memory。'
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
function setup() {
  const table = new InMemoryTable()
  const store = new MemoryStore(table, undefined, new InMemoryBatchKvTable())
  const ledger = new FullTextLedger()
  const cache = new SnapshotCache({ store, registry, budget: 4000 })
  const state: { handle?: object; workspacePath?: string; service: unknown; throws: boolean } = { handle: {}, service: undefined, throws: false }
  const deps: SearchToolDeps = {
    store, registry, fullTextLedger: ledger, sessionRecall: cache, now: () => 1000,
    host: {
      contextOf: async () => ({ workspacePath: state.workspacePath, session: { id: 's', lastSeq: 0, handle: state.handle } }),
      toolResultPrunerOf: () => { if (state.throws) throw new Error('unavailable'); return state.service },
    },
  }
  return { table, store, ledger, cache, state, deps, search: (args: SearchArgs) => executeSearch(args, fakeExec(), deps) }
}

const memory = (id: string, content = 'needle 正文') => record({ id, name: id, content })

describe('会话内全文账本', () => {
  it('第二次和 A→B→A 都给说明句，正文改过重新给全文，按 id 始终给全文', async () => {
    const e = setup()
    await e.store.put(memory('mem_a', 'alpha 正文'))
    await e.store.put(memory('mem_b', 'bravo 正文'))
    expect((await e.search({ query: 'alpha' })).hits[0]!.content).toBe('alpha 正文')
    expect((await e.search({ query: 'alpha' })).hits[0]!.content).toBe(NOTE)
    await e.search({ query: 'bravo' })
    expect((await e.search({ query: 'alpha' })).hits[0]!.content).toBe(NOTE)
    expect((await e.search({ query: 'mem_a' })).hits[0]!.content).toBe('alpha 正文')
    await e.store.put(memory('mem_a', 'alpha 改过'))
    expect((await e.search({ query: 'alpha' })).hits[0]!.content).toBe('alpha 改过')
    expect((await e.search({ query: 'alpha' })).hits[0]!.content).toBe(NOTE)
  })

  it('父子会话各记各的，没有 handle 的调用既不登记也不去重', async () => {
    const e = setup()
    await e.store.put(memory('mem_a'))
    const parent = e.state.handle
    await e.search({ query: 'needle' })
    e.state.handle = {}
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe('needle 正文')
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(NOTE)
    e.state.handle = undefined
    for (let i = 0; i < 2; i++) expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe('needle 正文')
    e.state.handle = parent
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(NOTE)
  })

  it('同 id 的全局和两个项目各自登记，身份不靠正文区分', async () => {
    const e = setup()
    for (const workspacePath of [undefined, '/project-a', '/project-b']) {
      e.state.workspacePath = workspacePath
      const dir = workspacePath === undefined ? e.table.globalDir : (await e.table.workspaceDirs(workspacePath)).dirs[0]!
      e.table.seedFile({ dir, fileName: 'shared.md', record: { ...memory('mem_shared'), scope: workspacePath === undefined ? 'global' : 'workspace', ...(workspacePath === undefined ? {} : { workspacePath }) } })
      const args = { query: 'needle', scope: workspacePath === undefined ? 'global' : 'workspace' } as const
      expect((await e.search(args)).hits[0]!.content).toBe('needle 正文')
      expect((await e.search(args)).hits[0]!.content).toBe(NOTE)
    }
    expect((await e.search({ query: 'needle', scope: 'global' })).hits[0]!.content).toBe(NOTE)
  })

  it('账本按遮盖前正文比较，遮盖后相同也不视作未改', async () => {
    const e = setup()
    await e.store.put(memory('mem_a', `needle ${FAKE_SECRET.sk}`))
    const first = await e.search({ query: 'needle' })
    await e.store.put(memory('mem_a', `needle ${FAKE_SECRET.sk}x`))
    const changed = await e.search({ query: 'needle' })
    expect(changed.hits[0]!.content).toBe(first.hits[0]!.content)
    expect(changed.hits[0]!.content).not.toBe(NOTE)
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(NOTE)
  })

  it('去重不把旧规则的节选升级为全文，节选没有登记', async () => {
    const e = setup()
    for (let i = 0; i < 8; i++) await e.store.put({ ...memory(`mem_${i}`, `needle ${'甲'.repeat(1490)}`), lastConfirmedAt: 100 - i })
    delete e.deps.host.toolResultPrunerOf
    const first = await e.search({ types: ['knowledge'] })
    expect(first.hits.map(h => h.isExcerpt === true)).toEqual([false, false, false, false, false, true, true, true])
    const second = await e.search({ types: ['knowledge'] })
    expect(second.hits.slice(0, 5).map(h => h.content)).toEqual(Array(5).fill(NOTE))
    expect(second.hits.slice(5).map(h => h.content)).toEqual(first.hits.slice(5).map(h => h.content))
    expect((await e.search({ query: 'mem_5' })).hits[0]!.content).toBe(`needle ${'甲'.repeat(1490)}`)
    expect((await e.search({ types: ['knowledge'] })).hits[5]!.content).toBe(NOTE)
  })

  it('只登记最终全文，预算降成节选、头行或截掉的下次照常给', async () => {
    const e = setup()
    for (let i = 0; i < 12; i++) await e.store.put({ ...memory(`mem_${i}`, `needle ${'甲'.repeat(1490)}`), summary: '摘'.repeat(350), lastConfirmedAt: 100 - i })
    e.state.service = { config: { thresholdChars: 3000 } }
    const first = await e.search({ types: ['knowledge'], limit: 12 })
    expect(first.hits.some(h => h.isHeadOnly)).toBe(true)
    expect(first.hits.length).toBeLessThan(12)
    e.state.service = undefined
    for (const i of [0, 5, 11]) {
      const result = await e.search({ query: `mem_${i}` })
      expect(result.hits[0]!.content).toBe(`needle ${'甲'.repeat(1490)}`)
    }
    // 再开一个会话，只让预算降级发生一次；随后解除预算，未给过全文的都应恢复旧规则。
    e.state.handle = {}
    e.state.service = { config: { thresholdChars: 3000 } }
    const limited = await e.search({ types: ['knowledge'], limit: 12 })
    delete e.deps.host.toolResultPrunerOf
    const plain = await e.search({ types: ['knowledge'], limit: 12 })
    for (let i = 0; i < 5; i++) {
      expect(limited.hits[i]?.isHeadOnly ?? true).toBe(true)
      expect(plain.hits[i]!.content).toBe(`needle ${'甲'.repeat(1490)}`)
    }
    expect((await e.search({ types: ['knowledge'] })).hits[0]!.content).toBe(NOTE)
  })

  it('注入说明句不登记，清账本不改注入快照或召回记录', async () => {
    const e = setup()
    await e.store.put({ ...memory('mem_core'), type: 'preference' })
    e.cache.setWorkspacePath(e.state.handle!, undefined)
    await e.cache.assemble(e.state.handle!)
    const injected = e.cache.injectedCore(e.state.handle!)
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(IN_SNAPSHOT_NOTE)
    delete e.deps.sessionRecall
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe('needle 正文')
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(NOTE)
    const recalled = await e.store.get('mem_core')
    e.ledger.clear(e.state.handle!)
    expect(e.cache.injectedCore(e.state.handle!)).toBe(injected)
    expect(await e.store.get('mem_core')).toEqual(recalled)
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe('needle 正文')
  })

  it('历史版本即使与当前正文相同也不登记，按版本始终给全文', async () => {
    const e = setup()
    const m = memory('mem_a')
    await e.store.put(m)
    const versionId = newVersionId(100, [])
    const layer = layerOf((await e.store.locate(m.id, { workspacePath: undefined }))!)
    await e.store.history.write(layer, { versionId, record: m, extras: {}, startedAt: 1, endedAt: 100, kind: STATE_CHANGE_VERSION, writes: [{ op: 'update', at: 100, reason: '修订' }] })
    expect((await e.search({ id: m.id, version: versionId })).hits[0]!.content).toBe(m.content)
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(m.content)
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(NOTE)
    expect((await e.search({ id: m.id, version: versionId })).hits[0]!.content).toBe(m.content)
  })

  it('总输出长度按码点登记，阈值等于旧总长可去重，低一字不可去重', async () => {
    const e = setup()
    await e.store.put(memory('mem_a', `needle ${'😀'.repeat(300)}`))
    const first = await e.search({ query: 'needle' })
    const length = [...renderSearchResult(first)].length
    expect(renderSearchResult(first).length).toBeGreaterThan(length)
    e.state.service = { config: { thresholdChars: length } }
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(NOTE)
    e.state.service = { config: { thresholdChars: length - 1 } }
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(`needle ${'😀'.repeat(300)}`)
  })

  it.each([0, 1.5, '8192', undefined])('阈值未知 %s 时不去重，未知时给的全文在已知安全阈值下可复用', async value => {
    const e = setup()
    await e.store.put(memory('mem_a'))
    await e.search({ query: 'needle' })
    e.state.service = { config: { thresholdChars: value } }
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe('needle 正文')
    e.state.service = { config: { thresholdChars: 8192 } }
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(NOTE)
  })

  it('取服务抛错不去重，每次检索只读一次当前服务', async () => {
    const e = setup()
    await e.store.put(memory('mem_a'))
    await e.search({ query: 'needle' })
    e.state.throws = true
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe('needle 正文')
    let reads = 0
    e.deps.host.toolResultPrunerOf = () => { reads++; return reads === 1 ? undefined : { config: { thresholdChars: 1 } } }
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(NOTE)
    expect(reads).toBe(1)
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe('needle 正文')
    expect(reads).toBe(2)
  })

  it.each([8192, 20000, undefined, 0])('例外全文超过阈值不登记，后续阈值为 %s 时仍按长度规则节选', async thresholdChars => {
    const e = setup()
    const content = `needle ${'甲'.repeat(9000)}`
    const m = memory('mem_a', content)
    await e.store.put(m)
    e.state.service = { config: { thresholdChars: 8192 } }
    const first = await e.search({ query: 'mem_a' })
    expect(first.hits[0]!.content).toBe(content)
    expect([...renderSearchResult(first)].length).toBeGreaterThan(8192)
    expect(e.ledger.has(e.state.handle!, m, Infinity)).toBe(false)
    expect((await e.search({ query: 'needle' })).hits[0]!.isExcerpt).toBe(true)
    e.state.service = thresholdChars === undefined ? undefined : { config: { thresholdChars } }
    const next = await e.search({ query: 'needle' })
    expect(next.hits[0]!.isExcerpt).toBe(true)
    expect(next.hits[0]!.content).toContain('needle')
    expect(next.hits[0]!.content).not.toBe(NOTE)
    expect(e.ledger.has(e.state.handle!, m, Infinity)).toBe(false)
  })

  it.each([1000, 900, 8192, undefined, 0])('总输出超过已知阈值但未超预算时不登记，后续阈值为 %s 时再次给全文', async thresholdChars => {
    const e = setup()
    const m = memory('mem_a', `needle ${'甲'.repeat(1490)}`)
    await e.store.put(m)
    e.state.service = { config: { thresholdChars: 1000 } }
    const first = await e.search({ query: 'mem_a' })
    expect(first.hits[0]!.content).toBe(m.content)
    expect([...renderSearchResult(first)].length).toBeGreaterThan(1000)
    expect([...renderSearchResult(first)].length).toBeLessThan(3000)
    expect(e.ledger.has(e.state.handle!, m, Infinity)).toBe(false)
    e.state.service = thresholdChars === undefined ? undefined : { config: { thresholdChars } }
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(m.content)
  })

  it.each([0, 1.5, '8192', undefined])('首次阈值未知 %s 时登记全文，阈值不足不复用，回到安全阈值后复用', async value => {
    const e = setup()
    const m = memory('mem_a', `needle ${'😀'.repeat(300)}`)
    await e.store.put(m)
    e.state.service = { config: { thresholdChars: value } }
    const first = await e.search({ query: 'needle' })
    const length = [...renderSearchResult(first)].length
    expect(first.hits[0]!.content).toBe(m.content)
    expect(e.ledger.has(e.state.handle!, m, length)).toBe(true)
    e.state.service = { config: { thresholdChars: length - 1 } }
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(m.content)
    e.state.service = { config: { thresholdChars: length } }
    expect((await e.search({ query: 'needle' })).hits[0]!.content).toBe(NOTE)
  })
})

describe('原话段账本', () => {
  const segment = { sessionId: 'past', seq: 11, segment: 0, text: '写锁要在提交前拿' }
  const entry = { key: segmentKey(segment), text: segment.text }

  it('登记过、正文相同、当时输出不超过这次的阈值才算给过', () => {
    const ledger = new FullTextLedger()
    const session = {}
    expect(ledger.hasSegment(session, segment, Infinity)).toBe(false)
    ledger.recordSegments(session, [entry], 500)
    expect(ledger.hasSegment(session, segment, 500)).toBe(true)
    expect(ledger.hasSegment(session, segment, Infinity)).toBe(true)
    // 阈值调小到当时的输出放不下：那份输出会被裁，不算给过
    expect(ledger.hasSegment(session, segment, 499)).toBe(false)
  })

  it('同一段的正文变了算没给过，身份相同正文不同的覆盖旧项', () => {
    const ledger = new FullTextLedger()
    const session = {}
    ledger.recordSegments(session, [entry], 100)
    expect(ledger.hasSegment(session, { ...segment, text: '写锁要在提交后拿' }, Infinity)).toBe(false)
    ledger.recordSegments(session, [{ key: entry.key, text: '写锁要在提交后拿' }], 100)
    expect(ledger.hasSegment(session, { ...segment, text: '写锁要在提交后拿' }, Infinity)).toBe(true)
    expect(ledger.hasSegment(session, segment, Infinity)).toBe(false)
  })

  it('身份按会话、序号、段号区分，正文相同的别的段不算给过', () => {
    const ledger = new FullTextLedger()
    const session = {}
    ledger.recordSegments(session, [entry], 100)
    for (const other of [{ ...segment, segment: 1 }, { ...segment, seq: 12 }, { ...segment, sessionId: 'other' }]) {
      expect(ledger.hasSegment(session, other, Infinity)).toBe(false)
    }
  })

  it('清空时记忆条目和原话段两张表一起清，别的会话不受影响', () => {
    const ledger = new FullTextLedger()
    const session = {}
    const other = {}
    const m = record({ id: 'mem_a', content: 'needle 正文' })
    for (const s of [session, other]) {
      ledger.record(s, [m], 100)
      ledger.recordSegments(s, [entry], 100)
    }
    ledger.clear(session)
    expect(ledger.has(session, m, Infinity)).toBe(false)
    expect(ledger.hasSegment(session, segment, Infinity)).toBe(false)
    expect(ledger.has(other, m, Infinity)).toBe(true)
    expect(ledger.hasSegment(other, segment, Infinity)).toBe(true)
  })

  it('只登记原话段不影响记忆条目的判定，反之亦然', () => {
    const ledger = new FullTextLedger()
    const session = {}
    const m = record({ id: 'mem_a', content: 'needle 正文' })
    ledger.recordSegments(session, [entry], 100)
    expect(ledger.has(session, m, Infinity)).toBe(false)
    const fresh = {}
    ledger.record(fresh, [m], 100)
    expect(ledger.hasSegment(fresh, segment, Infinity)).toBe(false)
  })
})
