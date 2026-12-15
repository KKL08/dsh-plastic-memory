import { describe, expect, it } from 'vitest'
import { editedPages, undoTopicOps, type ParsedIndex } from '../src/governance/restore-topics.ts'
import { memberLine, UNSORTED_TITLE, type IndexFiles } from '../src/topic-index.ts'

// 撤回一次还原时主题索引的三方比对：只看产出的主题操作，落盘由存储的主题操作负责（tests/dream-restore.spec.ts 走整条路径）。

/** 一份索引：每页 [页文件名, 名字, 说明, 成员]，「未整理」另给。 */
const idx = (pages: Array<[string, string, string, string[], string[]?]>, unsorted: string[] = []): ParsedIndex => ({
  topics: pages.map(([fileName, name, about, memberIds, aliases = []]) => ({ fileName, name, about, aliases, memberIds })),
  unsorted,
})

describe('撤回时的主题操作（三方比对）', () => {
  it('此刻和还原后一样：名字、说明、归属、顺序都改回还原前', () => {
    const before = idx([['p1.md', '发布', '梦境写的', ['b', 'a', 'c']]])
    const after = idx([['p1.md', '发版', '原来的', ['a', 'b']]], ['c'])
    expect(undoTopicOps(before, after, after, new Set())).toEqual([
      { kind: 'rename', topic: '发版', name: '发布' },
      { kind: 'describe', topic: '发布', about: '梦境写的' },
      { kind: 'assign', memoryIds: ['c'], from: UNSORTED_TITLE, to: '发布', about: '梦境写的' },
      { kind: 'order-members', topic: '发布', order: ['b', 'a', 'c'] },
    ])
  })

  it('还原之后被人动过的那几处不改：改过名、改过说明、挪走的成员、调过的顺序', () => {
    const before = idx([['p1.md', '发布', '梦境写的', ['b', 'a', 'c']]])
    const after = idx([['p1.md', '发版', '原来的', ['a', 'b']]], ['c'])
    const now = idx([['p1.md', '版本', '用户写的', ['b', 'a']], ['p2.md', '别处', '', ['c']]])
    expect(undoTopicOps(before, after, now, new Set())).toEqual([])
  })

  it('改名撞上此刻别的页的名字：不改名，后面的操作按此刻的名字指这一页', () => {
    const before = idx([['p1.md', '发布', '说明', ['a', 'c']]])
    const after = idx([['p1.md', '发版', '说明', ['a']]], ['c'])
    const now = idx([['p1.md', '发版', '说明', ['a']], ['p9.md', '发布', '', []]], ['c'])
    expect(undoTopicOps(before, after, now, new Set())).toEqual([
      { kind: 'assign', memoryIds: ['c'], from: UNSORTED_TITLE, to: '发版', about: '说明' },
      { kind: 'order-members', topic: '发版', order: ['a', 'c'] },
    ])
  })

  it('还原前的页此刻不在：按还原前的名字和说明新建（assign 带说明）', () => {
    const before = idx([['p2.md', '杂项', '杂项的说明', ['e']]])
    const after = idx([], ['e'])
    expect(undoTopicOps(before, after, after, new Set())).toEqual([{ kind: 'assign', memoryIds: ['e'], from: UNSORTED_TITLE, to: '杂项', about: '杂项的说明' }])
  })

  it('还原拆出来的页，成员都挪回还原前的页：并进去，不留空页', () => {
    const before = idx([['p1.md', '发版', '说明', ['c', 'a', 'd', 'b']]])
    const after = idx([['p1.md', '发版', '说明', ['a', 'b']], ['p2.md', '工具', '工具的', ['c', 'd']]])
    expect(undoTopicOps(before, after, after, new Set())).toEqual([
      { kind: 'assign', memoryIds: ['c', 'd'], from: '工具', to: '发版', about: '说明' },
      { kind: 'merge', from: ['工具'], into: '发版' },
      { kind: 'order-members', topic: '发版', order: ['c', 'a', 'd', 'b'] },
    ])
  })

  it('两页的成员挪回同一页：挪回的放在页首、后挪的在上面，和还原前的先后对不上就排回还原前', () => {
    const before = idx([['p1.md', '发版', '说明', ['a', 'b', 'c', 'd', 'e']]])
    const after = idx([['p1.md', '发版', '说明', ['a', 'b']], ['p2.md', '工具', '工具的', ['c', 'd']], ['p3.md', '杂项', '杂项的', ['e']]])
    expect(undoTopicOps(before, after, after, new Set())).toEqual([
      { kind: 'assign', memoryIds: ['c', 'd'], from: '工具', to: '发版', about: '说明' },
      { kind: 'assign', memoryIds: ['e'], from: '杂项', to: '发版', about: '说明' },
      { kind: 'merge', from: ['工具'], into: '发版' },
      { kind: 'merge', from: ['杂项'], into: '发版' },
      { kind: 'order-members', topic: '发版', order: ['a', 'b', 'c', 'd', 'e'] },
    ])
  })

  it('两页的成员挪回同一页、还原前正好按挪回的批次排在前面：后挪的那批落在最上面，照样排回还原前', () => {
    const before = idx([['p1.md', '发版', '说明', ['c', 'd', 'e', 'a', 'b']]])
    const after = idx([['p1.md', '发版', '说明', ['a', 'b']], ['p2.md', '工具', '工具的', ['c', 'd']], ['p3.md', '杂项', '杂项的', ['e']]])
    expect(undoTopicOps(before, after, after, new Set())).toEqual([
      { kind: 'assign', memoryIds: ['c', 'd'], from: '工具', to: '发版', about: '说明' },
      { kind: 'assign', memoryIds: ['e'], from: '杂项', to: '发版', about: '说明' },
      { kind: 'merge', from: ['工具'], into: '发版' },
      { kind: 'merge', from: ['杂项'], into: '发版' },
      { kind: 'order-members', topic: '发版', order: ['c', 'd', 'e', 'a', 'b'] },
    ])
  })

  it('撤回停在挪回成员和并页之间（此刻拆出来的页已经空了）：继续撤回照样把空页并掉', () => {
    const before = idx([['p1.md', '发版', '说明', ['c', 'a', 'd', 'b']]])
    const after = idx([['p1.md', '发版', '说明', ['a', 'b']], ['p2.md', '工具', '工具的', ['c', 'd']]])
    const now = idx([['p1.md', '发版', '说明', ['a', 'b', 'c', 'd']], ['p2.md', '工具', '工具的', []]])
    expect(undoTopicOps(before, after, now, new Set())).toEqual([
      { kind: 'merge', from: ['工具'], into: '发版' },
      { kind: 'order-members', topic: '发版', order: ['c', 'a', 'd', 'b'] },
    ])
  })

  it('还原之后用户把一条还原前就有的记忆挪进拆出来的页：只挪回还原改过的那条（落在页首，正合还原前的顺序），这一页不并', () => {
    const before = idx([['p1.md', '发版', '说明', ['c', 'a', 'y']]])
    const after = idx([['p1.md', '发版', '说明', ['a', 'y']], ['p2.md', '工具', '', ['c']]])
    const now = idx([['p1.md', '发版', '说明', ['a']], ['p2.md', '工具', '', ['c', 'y']]])
    expect(undoTopicOps(before, after, now, new Set())).toEqual([
      { kind: 'assign', memoryIds: ['c'], from: '工具', to: '发版', about: '说明' },
    ])
  })

  it('还原拆出来的页里还原之后多了手写的文字（edited 里有它）：这一页连成员一起留着，不挪回、不并、不删', () => {
    const before = idx([['p1.md', '发版', '说明', ['a', 'c', 'd']]])
    const after = idx([['p1.md', '发版', '说明', ['a']], ['p2.md', '工具', '工具的', ['c', 'd']]])
    expect(undoTopicOps(before, after, after, new Set(['p2.md']))).toEqual([])
  })

  it('同一次撤回里一页写过字、一页没动：写过字的那页连成员留着，没动的那页照常挪回并掉', () => {
    const before = idx([['p1.md', '发版', '说明', ['c', 'a', 'e']]])
    const after = idx([['p1.md', '发版', '说明', ['a']], ['p2.md', '工具', '工具的', ['c']], ['p3.md', '杂项', '杂项的', ['e']]])
    expect(undoTopicOps(before, after, after, new Set(['p2.md']))).toEqual([
      { kind: 'assign', memoryIds: ['e'], from: '杂项', to: '发版', about: '说明' },
      { kind: 'merge', from: ['杂项'], into: '发版' },
      { kind: 'order-members', topic: '发版', order: ['a', 'e'] },
    ])
  })

  it('还原拆出来的页还原之后被改过名：不并', () => {
    const before = idx([['p1.md', '发版', '说明', ['a', 'c']]])
    const after = idx([['p1.md', '发版', '说明', ['a']], ['p2.md', '工具', '', ['c']]])
    const now = idx([['p1.md', '发版', '说明', ['a', 'c']], ['p2.md', '工具箱', '', []]])
    expect(undoTopicOps(before, after, now, new Set())).toEqual([])
  })

  it('改名撞上此刻别的页的曾用名：不改名，后面的操作按此刻的名字指这一页', () => {
    const before = idx([['p1.md', '发布', '梦境写的', ['a', 'c']]])
    const after = idx([['p1.md', '发版', '原来的', ['a']]], ['c'])
    const now = idx([['p1.md', '发版', '原来的', ['a']], ['p9.md', '别的', '', ['x'], ['发布']]], ['c'])
    expect(undoTopicOps(before, after, now, new Set())).toEqual([
      { kind: 'describe', topic: '发版', about: '梦境写的' },
      { kind: 'assign', memoryIds: ['c'], from: UNSORTED_TITLE, to: '发版', about: '梦境写的' },
      { kind: 'order-members', topic: '发版', order: ['a', 'c'] },
    ])
  })

  it('还原拆出来的页里还有还原之后新放进来的：不并', () => {
    const before = idx([['p1.md', '发版', '说明', ['a', 'c']]])
    const after = idx([['p1.md', '发版', '说明', ['a']], ['p2.md', '工具', '', ['c']]])
    const now = idx([['p1.md', '发版', '说明', ['a']], ['p2.md', '工具', '', ['c', 'x']]])
    expect(undoTopicOps(before, after, now, new Set())).toEqual([
      { kind: 'assign', memoryIds: ['c'], from: '工具', to: '发版', about: '说明' },
      { kind: 'order-members', topic: '发版', order: ['a', 'c'] },
    ])
  })

  it('还原之后不在用、撤回时回到在用的（此刻在「未整理」）：回到还原前的页', () => {
    const before = idx([['p1.md', '发版', '说明', ['a', 'n']]])
    const after = idx([['p1.md', '发版', '说明', ['a']]])
    const now = idx([['p1.md', '发版', '说明', ['a']]], ['n'])
    expect(undoTopicOps(before, after, now, new Set())).toEqual([
      { kind: 'assign', memoryIds: ['n'], from: UNSORTED_TITLE, to: '发版', about: '说明' },
      { kind: 'order-members', topic: '发版', order: ['a', 'n'] },
    ])
  })

  it('成员顺序只排还原前就在这一页的，还原之后新放进来的留在原位', () => {
    const before = idx([['p1.md', '发版', '', ['b', 'a']]], ['y', 'x'])
    const after = idx([['p1.md', '发版', '', ['a', 'b']]], ['x', 'y'])
    const now = idx([['p1.md', '发版', '', ['new', 'a', 'b']]], ['x', 'later', 'y'])
    expect(undoTopicOps(before, after, now, new Set())).toEqual([
      { kind: 'order-members', topic: UNSORTED_TITLE, order: ['y', 'later', 'x'] },
      { kind: 'order-members', topic: '发版', order: ['new', 'b', 'a'] },
    ])
  })

  it('还原前在「未整理」、还原后进了主题的：留在主题里（没有归进「未整理」的操作）', () => {
    const before = idx([['p1.md', '发版', '', ['a']]], ['b'])
    const after = idx([['p1.md', '发版', '', ['a', 'b']]])
    expect(undoTopicOps(before, after, after, new Set())).toEqual([])
  })
})

describe('还原之后写过字的页（editedPages）', () => {
  const row = (id: string) => memberLine({ id, name: id, summary: id, fileName: `${id}.md` })
  /** 一份索引的原文：入口两节（发版、工具），两个主题页。 */
  const files = (entry: string, tools = `# 工具\n\n${row('c')}\n${row('d')}\n`): IndexFiles => ({
    entry, pages: { 'p1.md': `# 发版\n\n${row('a')}\n`, 'p2.md': tools },
  })
  const ENTRY = '# 记忆索引\n\n## [发版](topics/p1.md)\n说明\n\n## [工具](topics/p2.md)\n工具的\n'
  const after = files(ENTRY)

  it('没人动过：一页都不算', () => {
    expect(editedPages(after, files(ENTRY))).toEqual(new Set())
  })

  it('入口里这一页的说明改了：算这一页', () => {
    expect(editedPages(after, files(ENTRY.replace('工具的', '用户后来写的')))).toEqual(new Set(['p2.md']))
  })

  it('入口里这一页的说明下面空一行另写一段（不算说明）：算这一页', () => {
    expect(editedPages(after, files(ENTRY.replace('工具的\n', '工具的\n\n入口里手写的第二段\n')))).toEqual(new Set(['p2.md']))
  })

  it('主题页里成员行之外多了一行备注：算这一页', () => {
    expect(editedPages(after, files(ENTRY, `# 工具\n\n${row('c')}\n${row('d')}\n\n生产发布必须保留这一行\n`))).toEqual(new Set(['p2.md']))
  })

  it('只是换成 CRLF、多了空行、成员行变了：一页都不算', () => {
    const crlf = (text: string) => text.replace(/\n/g, '\r\n') + '\r\n\r\n'
    expect(editedPages(after, files(crlf(ENTRY.replace('工具的\n', '\n\n工具的\n')), crlf(`# 工具\n\n${row('d')}\n${row('x')}\n`)))).toEqual(new Set())
  })
})
