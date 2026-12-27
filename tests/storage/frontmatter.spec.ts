import { describe, expect, it } from 'vitest'
import { writtenIdOf, splitFrontmatter, decodeRecord, encodeRecord } from '../../src/storage/frontmatter.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record as baseRecord } from '../helpers/record.ts'
import { FrontmatterError } from '../../src/errors.ts'
import { captureError } from '../helpers/errors.ts'
import { maskDiagnostic } from '../../src/secrets.ts'

// 本文件默认造那条"包管理用 pnpm"的 global preference（编解码/去重断言的固定样本）。
const record = (partial: Partial<MemoryRecord> = {}) => baseRecord({
  id: 'mem_abc', name: '包管理用 pnpm', type: 'preference',
  tags: ['pnpm', 'npm'], content: '这个项目的包管理一律用 pnpm', summary: '包管理选型',
  source: { sessionId: 's1', eventRange: [0, 42], sourceMode: 'user-explicit' },
  createdAt: 1787166413362, updatedAt: 1787166413362, lastConfirmedAt: 1787166413362, ...partial,
})

describe('往返', () => {
  it('encode → split → decode 逐字段相等（毫秒时间戳无损；有效期写到分钟，validTo 向上取整）', () => {
    const r = record({ scope: 'workspace', workspacePath: '/home/dev/example-project', validTo: 1754784000123 })
    const text = encodeRecord(r, {})
    const back = decodeRecord(splitFrontmatter(text), { scope: 'workspace', workspacePath: '/home/dev/example-project' })
    // 易变字段不进文件：decode 注入默认值
    expect(back.record).toEqual({ ...r, validTo: 1754784060000, recallCount: 0, lastRecalledAt: null })
    expect(back.record.updatedAt).toBe(1787166413362) // 毫秒精度是 isConflicting 的硬前提
  })

  it('content 以换行结尾时往返无损（encode 恒补一、decode 恒剥一，对称）', () => {
    const r = record({ content: '末尾带换行\n' })
    const back = decodeRecord(splitFrontmatter(encodeRecord(r, {})), { scope: 'global' })
    expect(back.record.content).toBe('末尾带换行\n')
  })

  it('content 原样保留（含内部空行与"---"行）', () => {
    const r = record({ content: '第一段\n\n---\n第二段\n' .trim() })
    const back = decodeRecord(splitFrontmatter(encodeRecord(r, {})), { scope: 'global' })
    expect(back.record.content).toBe(r.content)
  })

  it('globalCandidate 往返保留（true 进 frontmatter、缺省时键不存在）', () => {
    const withFlag = record({ scope: 'workspace', workspacePath: '/repo', globalCandidate: true })
    const text = encodeRecord(withFlag, {})
    expect(text).toContain('globalCandidate: true')
    const back = decodeRecord(splitFrontmatter(text), { scope: 'workspace', workspacePath: '/repo' })
    expect(back.record.globalCandidate).toBe(true)
    expect(encodeRecord(record({}), {})).not.toContain('globalCandidate') // 缺省时键不存在
  })
})

describe('可选键与易变字段纪律', () => {
  it('validFrom/validTo/supersedes 缺省时 frontmatter 里键整个不存在', () => {
    const text = encodeRecord(record({}), {})
    expect(text).not.toContain('validTo')
    expect(text).not.toContain('validFrom')
    expect(text).not.toContain('supersedes')
  })

  it('recallCount/lastRecalledAt/scope/workspacePath 永不出现在文件里', () => {
    const text = encodeRecord(record({ recallCount: 7, lastRecalledAt: 123, scope: 'workspace', workspacePath: '/a' }), {})
    for (const k of ['recallCount', 'lastRecalledAt', 'scope', 'workspacePath']) {
      expect(text).not.toContain(k)
    }
  })
})

describe('未知键往返保留', () => {
  it('decode 收集未知键到 extras，encode 合并回去；schema 键胜出', () => {
    const text = encodeRecord(record({}), { customField: '用户手加的', priority: 5 })
    expect(text).toContain('customField')
    const back = decodeRecord(splitFrontmatter(text), { scope: 'global' })
    expect(back.extras).toEqual({ customField: '用户手加的', priority: 5 })
    // schema 键胜出：extras 里若混入 name，encode 时被忽略
    const t2 = encodeRecord(record({ name: '真名' }), { name: '假名' })
    const b2 = decodeRecord(splitFrontmatter(t2), { scope: 'global' })
    expect(b2.record.name).toBe('真名')
  })
})

describe('malformed 判定', () => {
  it.each([
    ['无围栏', '没有 frontmatter 的普通文本', 'missing-fence'],
    ['围栏未闭合', '---\nname: x\n正文没有闭合围栏', 'unclosed-fence'],
    ['坏 YAML', '---\nname: [未闭合\n---\n正文', 'yaml-parse'],
    ['顶层不是对象', '---\n- 列表\n---\n正文', 'not-object'],
  ])('%s → FrontmatterError(%s)', (_label, raw, code) => {
    const err = captureError(() => splitFrontmatter(raw))
    expect(err).toBeInstanceOf(FrontmatterError)
    expect(err).toMatchObject({ code })
  })

  it('坏 YAML 的报错只带错误名与行列，不带出错那一行的摘录：长行截掉密钥前缀后遮盖认不出，摘录本身就会漏', () => {
    // 行超过 80 字符时 yaml 把摘录截成「…」加末尾一段，sk- 前缀被截掉
    const key = 'sk-proj-' + 'TESTONLY'.padEnd(150, '7')
    const err = captureError(() => splitFrontmatter(`---\nname: x\napi: "${key}" trailing\n---\n正文`))
    expect(err).toMatchObject({ code: 'yaml-parse' })
    const message = maskDiagnostic((err as Error).message)
    expect(message).not.toContain('TESTONLY77')
    expect(message).not.toContain('7777777777')
    expect(message).toContain('第 2 行')
  })

  it('eventRange 三元组 → throw', () => {
    const bad = encodeRecord(record({}), {}).replace('- 0\n    - 42', '- 0\n    - 42\n    - 1')
    expect(() => decodeRecord(splitFrontmatter(bad), { scope: 'global' })).toThrow()
  })

  it('时间戳不可解析 → throw', () => {
    const bad = encodeRecord(record({}), {}).replace(/createdAt: \S+/, 'createdAt: 不是时间')
    expect(() => decodeRecord(splitFrontmatter(bad), { scope: 'global' })).toThrow()
  })

  it('格式合法但日期不存在的时间戳 → FrontmatterError(timestamp-parse)', () => {
    const bad = encodeRecord(record({}), {}).replace(/createdAt: \S+/, 'createdAt: 2026-13-45T00:00:00.000Z')
    const err = captureError(() => decodeRecord(splitFrontmatter(bad), { scope: 'global' }))
    expect(err).toBeInstanceOf(FrontmatterError)
    expect(err).toMatchObject({ code: 'timestamp-parse' })
  })

  it.each([
    ['deletedAt', /createdAt: \S+/, 'createdAt: 2026-08-19T00:00:00.000Z\ndeletedAt: 8640000000000001'],
    ['updatedAt', /updatedAt: \S+/, 'updatedAt: -8640000000000001'],
  ])('数字时间戳超出日期范围（%s）→ FrontmatterError(timestamp-parse)：读时就拦下，不等写回时报错', (_key, at, line) => {
    const bad = encodeRecord(record({}), {}).replace(at, line)
    const err = captureError(() => decodeRecord(splitFrontmatter(bad), { scope: 'global' }))
    expect(err).toMatchObject({ code: 'timestamp-parse' })
  })

  it('数字时间戳正好在日期范围边上：照常读入', () => {
    const text = encodeRecord(record({}), {}).replace(/updatedAt: \S+/, 'updatedAt: 8640000000000000')
    expect(decodeRecord(splitFrontmatter(text), { scope: 'global' }).record.updatedAt).toBe(8.64e15)
  })

  // 手写日期的读法：日期-only 按 UTC 零点、无时区日期时间按本地时间接受（手写文件最常见的写法）
  it('无时区的日期时间：接受并按本地时间解析', () => {
    const text = encodeRecord(record({}), {}).replace(/createdAt: \S+/, 'createdAt: 2026-08-19T10:00:00')
    expect(decodeRecord(splitFrontmatter(text), { scope: 'global' }).record.createdAt).toBe(new Date(2026, 7, 19, 10).getTime())
  })

  it('frontmatter 里手写 content/scope 等保留字段：不进 extras、不污染记录', () => {
    const encoded = encodeRecord(record({ content: '真正文' }), {})
    // 在 frontmatter 闭围栏前手动插入保留字段
    const tampered = encoded.replace('---\n\n', 'content: 假正文\nscope: workspace\nrecallCount: 99\n---\n\n')
    const back = decodeRecord(splitFrontmatter(tampered), { scope: 'global' })
    expect(back.record.content).toBe('真正文')
    expect(back.record.scope).toBe('global')
    expect(back.record.recallCount).toBe(0)
    expect(Object.keys(back.extras)).toEqual([])
  })
})

it.each([true, false])('内容时间段有起点为 %s 时，各层时间都按 ISO 写入并原样读回', hasFrom => {
  const asOf = { ...(hasFrom ? { from: 11 } : {}), to: 12, by: 'gui' as const }
  const r = record({
    sourceTrail: [{ ...record().source!, change: 'create', at: 1, saidAt: 2 }],
    lastChange: { kind: 'refine', at: 13, op: 'op', by: 'dreams', asOf },
    isFactTimeStale: true, ruledAt: [14, 15],
  })
  const parsed = splitFrontmatter(encodeRecord(r, {}))
  const iso = (ms: number) => new Date(ms).toISOString()
  expect(parsed.data).toMatchObject({
    sourceTrail: [{ saidAt: iso(2) }], isFactTimeStale: true, ruledAt: [iso(14), iso(15)],
    lastChange: { asOf: { ...(hasFrom ? { from: iso(11) } : {}), to: iso(12), by: 'gui' } },
  })
  expect(decodeRecord(parsed, { scope: 'global' }).record).toEqual(r)
})

describe('writtenIdOf：不管整份解析得了解析不了，id 行写的是谁', () => {
  const inFile = (...lines: string[]) => writtenIdOf(`---\n${lines.join('\n')}\ntype: [\n---\n\nid: mem_body\n`)

  it.each([
    ['id: mem_a', 'mem_a'],
    ['id: mem_a   ', 'mem_a'],
    ['id: "mem_a"', 'mem_a'],
    ["id:   'mem_a'  # 说明", 'mem_a'],
    ['id: mem_a # 说明', 'mem_a'],
    ['id: mem_a#1', 'mem_a#1'],
    ['id: mem a', 'mem a'],
    ['"id": mem_a', 'mem_a'],
    ['id : mem_a', 'mem_a'],
    ['id: "mem\\u005fa"', 'mem_a'],
    ['id:\n  mem_a', 'mem_a'],
  ])('%s', (line, id) => { expect(inFile(line)).toBe(id) })

  it.each(['id: [mem_a', 'id: "mem a', 'id: 123', 'id: *mem_a', 'id: mem_a\n  name: 甲'])('%s：解释不了', line => { expect(inFile(line)).toBeNull() })

  it('没有 id 行、id 是空的：没写；正文里的 id: 不算', () => {
    expect(inFile('name: 甲')).toBeUndefined()
    expect(inFile('id:')).toBeUndefined()
    expect(inFile('id: ""')).toBeUndefined()
  })

  it('写了两行：一样的算它，不一样的解释不了', () => {
    expect(inFile('id: mem_a', 'id: mem_a # 说明')).toBe('mem_a')
    expect(inFile('id: mem_a', 'id: mem_b')).toBeNull()
  })

  it('CRLF、文件开头的 BOM、没有闭围栏：照样认', () => {
    expect(writtenIdOf('\uFEFF---\r\nid: mem_a # 说明\r\ntype: [\r\n---\r\n\r\nid: mem_b\r\n')).toBe('mem_a')
    expect(writtenIdOf('---\nid: mem_a\ntype: [')).toBe('mem_a')
  })
})
