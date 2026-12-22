import { describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeAt, type Scope } from '../../src/scope.ts'
import { INDEX_DIR, INDEX_TOPICS_DIR } from '../../src/storage/index-store.ts'
import { GLOBAL_DIR } from '../../src/storage/paths.ts'
import { memberLine, UNSORTED_PAGE } from '../../src/topic-index.ts'
import { readDetailTopic } from '../../src/gui/topic-groups.ts'
import type { IndexOp } from '../../src/topic-ops.ts'
import { env, err, ok, root, SESSION_WS } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { canDenyAccess } from '../helpers/platform.ts'

// 记忆查看「按主题」的两条只读命令：topic-groups 读一个范围的主题分组，topic-graph 读一个主题里成员之间的链接；
// memory-detail 另带这条记忆所在的主题。真实临时目录上的文件表和侧表，宿主那一侧换成测试桩。

const GLOBAL: Scope = { kind: 'global' }
type Env = ReturnType<typeof env>

const g = (partial: Partial<MemoryRecord>) => record({ scope: 'global', workspacePath: undefined, ...partial })

async function op(e: Env, scope: Scope, indexOp: IndexOp) {
  const r = await e.store.applyIndexOp(scope, indexOp, { maxTopics: 30 })
  expect(r.kind).toBe('applied')
}

/** 全局三条：发版两条归「发版」，回复语言在「未整理」。 */
async function seedGlobal(e: Env) {
  await e.store.create(g({ id: 'mem_tag', name: '打标签', summary: '发版打 tag' }))
  await e.store.create(g({ id: 'mem_steps', name: '发版步骤', summary: '怎么发版' }))
  await e.store.create(g({ id: 'mem_lang', name: '回复语言', summary: '用中文回复' }))
  await e.store.maintain(GLOBAL)
  await op(e, GLOBAL, { kind: 'assign', memoryIds: ['mem_steps', 'mem_tag'], from: '未整理', to: '发版', about: '发版的步骤和约定。' })
}

const groupsOf = async (e: Env, layer: Scope) => {
  const topics = ok(await e.run({ cmd: 'topic-groups', layer })).topics!
  if (topics.status !== 'ready') throw new Error(JSON.stringify(topics))
  return topics
}

describe('topic-groups', () => {
  it('按索引列出主题：名称、说明、曾用名、成员按主题页里的先后；「未整理」在最后；还没整理过时整理时间为空', async () => {
    const e = env()
    await seedGlobal(e)
    await op(e, GLOBAL, { kind: 'rename', topic: '发版', name: '发布' })
    const topics = await groupsOf(e, GLOBAL)
    expect(topics.isComplete).toBe(true)
    expect(topics.organizedAt).toBeNull()
    expect(topics.groups.map(gr => [gr.name, gr.about, gr.aliases, gr.isUnsorted, gr.members.map(m => m.id)])).toEqual([
      // 改名时说明后面接上曾用名（索引操作的写法）
      ['发布', '发版的步骤和约定。（曾用名：发版）', ['发版'], false, ['mem_steps', 'mem_tag']],
      ['未整理', '', [], true, ['mem_lang']],
    ])
    expect(topics.groups.at(-1)!.fileName).toBe(UNSORTED_PAGE)
  })

  it('空主题（主题页里一行都没有）照样列出，成员为空', async () => {
    const e = env()
    await seedGlobal(e)
    await op(e, GLOBAL, { kind: 'assign', memoryIds: ['mem_steps', 'mem_tag'], from: '发版', to: '上线' })
    const topics = await groupsOf(e, GLOBAL)
    expect(topics.groups.map(gr => [gr.name, gr.isUnsorted, gr.members])).toEqual([
      ['发版', false, []],
      ['上线', false, [{ id: 'mem_steps' }, { id: 'mem_tag' }]],
      ['未整理', true, [{ id: 'mem_lang' }]],
    ])
  })

  it('整理过一次后带上次整理的时间', async () => {
    const e = env()
    await seedGlobal(e)
    await e.checkups.recordOrganized(GLOBAL, e.clock.now - 5_000)
    expect((await groupsOf(e, GLOBAL)).organizedAt).toBe(e.clock.now - 5_000)
  })

  it('还没有索引文件：全部记忆按名称列在「未整理」里', async () => {
    const e = env()
    await e.store.create(g({ id: 'mem_b', name: '乙' }))
    await e.store.create(g({ id: 'mem_a', name: '甲' }))
    await rmIndex()
    const topics = await groupsOf(e, GLOBAL)
    // 名称按码位排：「乙」在「甲」前面
    expect(topics.groups.map(gr => [gr.isUnsorted, gr.members.map(m => m.id)])).toEqual([[true, ['mem_b', 'mem_a']]])
  })

  it.skipIf(!canDenyAccess)('索引目录读不出：回「读不到」，不回分组', async () => {
    const e = env()
    await seedGlobal(e)
    const topicsDir = join(root, GLOBAL_DIR, INDEX_DIR, INDEX_TOPICS_DIR)
    await chmod(topicsDir, 0o000)
    try {
      expect(ok(await e.run({ cmd: 'topic-groups', layer: GLOBAL })).topics).toEqual({ status: 'unreadable' })
    } finally {
      await chmod(topicsDir, 0o755)
    }
  })

  it('主题里有一条记忆文件读不出：那一行标读不到，整份标没读全', async () => {
    const e = env()
    await seedGlobal(e)
    await writeFile(join(root, GLOBAL_DIR, '发版步骤.md'), '---\nid: [坏的\n---\n正文')
    const topics = await groupsOf(e, GLOBAL)
    expect(topics.isComplete).toBe(false)
    expect(topics.groups[0]!.members).toEqual([{ id: 'mem_steps', isUnreadable: true, label: 'mem_steps' }, { id: 'mem_tag' }])
  })

  it('目录都读全时，行指向的记忆已经不在：这一行不列', async () => {
    const e = env()
    await seedGlobal(e)
    await e.store.softDeleteUnlessSecret((await e.store.get('mem_tag', GLOBAL))!, { at: GLOBAL, now: e.clock.now, isSecret: () => false })
    const topics = await groupsOf(e, GLOBAL)
    expect(topics.isComplete).toBe(true)
    expect(topics.groups[0]!.members).toEqual([{ id: 'mem_steps' }])
  })

  it('主题名、说明里手写的密钥遮盖后才给界面', async () => {
    const e = env()
    await seedGlobal(e)
    const entry = join(root, GLOBAL_DIR, INDEX_DIR, 'index.md')
    await writeFile(entry, (await readFile(entry, 'utf8')).replace('发版的步骤和约定。', `发版的步骤，token ${FAKE_SECRET.github}`))
    const about = (await groupsOf(e, GLOBAL)).groups[0]!.about
    expect(about).not.toContain(FAKE_SECRET.github)
    expect(about).toMatch(/^发版的步骤，token /)
  })

  it('项目范围只列这个项目的主题；子 agent 会话也能读', async () => {
    const e = env({ delegationDepth: 1 })
    const ws = scopeAt(SESSION_WS)
    await e.store.create(record({ id: 'mem_w', name: '项目约定', scope: 'workspace', workspacePath: SESSION_WS }))
    await seedGlobal(e)
    await e.store.maintain(ws)
    const topics = await groupsOf(e, ws)
    expect(topics.groups.map(gr => gr.members.map(m => m.id))).toEqual([['mem_w']])
  })

  it('主题页没有标题、主题名取自文件名时，文件名里的密钥同样遮盖', async () => {
    const e = env()
    await seedGlobal(e)
    const topicsDir = join(root, GLOBAL_DIR, INDEX_DIR, INDEX_TOPICS_DIR)
    await rm(topicsDir, { recursive: true, force: true })
    await mkdir(topicsDir)
    await writeFile(join(topicsDir, `${FAKE_SECRET.github}.md`), memberLine({ id: 'mem_tag', name: '打标签', summary: '发版', fileName: '打标签.md' }))
    const topics = await groupsOf(e, GLOBAL)
    const named = topics.groups.find(gr => gr.members.some(m => m.id === 'mem_tag'))!
    const graph = ok(await e.run({ cmd: 'topic-graph', layer: GLOBAL, topic: named.fileName })).topicGraph!
    const detail = ok(await e.run({ cmd: 'memory-detail', layer: GLOBAL, memoryId: 'mem_tag' })).detail!
    const detailName = detail.topic?.status === 'member' ? detail.topic.name : ''
    for (const name of [named.name, graph.name, detailName]) {
      expect(name).not.toContain(FAKE_SECRET.github)
      expect(name).not.toBe('')
    }
  })

  it('读不到的行：id 原样给（同记忆查看视图里的 id，界面拿它对应列表卡片），显示用的文字遮盖密钥；同一条在两个主题页里各写了一行时只列一次', async () => {
    const e = env()
    await seedGlobal(e)
    const page = (await readdir(join(root, GLOBAL_DIR, INDEX_DIR, INDEX_TOPICS_DIR)))[0]!
    const pagePath = join(root, GLOBAL_DIR, INDEX_DIR, INDEX_TOPICS_DIR, page)
    const ghost = FAKE_SECRET.github
    const ghostLine = memberLine({ id: ghost, name: '不在了', summary: '', fileName: '不在了.md' })
    await writeFile(pagePath, `${await readFile(pagePath, 'utf8')}\n${ghostLine}\n`)
    await writeFile(join(root, GLOBAL_DIR, INDEX_DIR, INDEX_TOPICS_DIR, '另一页.md'), `# 另一页\n\n${ghostLine}\n`)
    // 有一条读不出，作用域没读全，指向不在的记忆的行才列成读不到
    await writeFile(join(root, GLOBAL_DIR, '坏文件.md'), '---\nid: [坏的\n---\n正文')
    const topics = await groupsOf(e, GLOBAL)
    const unreadable = topics.groups.flatMap(gr => gr.members.filter(m => m.isUnreadable === true))
    expect(unreadable).toHaveLength(1)
    expect(unreadable[0]!.id).toBe(ghost)
    expect(unreadable[0]!.label).toBeDefined()
    expect(unreadable[0]!.label).not.toContain(FAKE_SECRET.github)
  })
})

describe('topic-graph', () => {
  it('成员之间的依据、相关连成边；指到主题外的不算；成员按主题页里的先后，名称遮盖过', async () => {
    const e = env()
    await e.store.create(g({ id: 'mem_out', name: '主题外' }))
    await e.store.create(g({ id: 'mem_a', name: `甲 ${FAKE_SECRET.github}` }))
    await e.store.create(g({ id: 'mem_b', name: '乙', related: ['mem_a', 'mem_out'] }))
    await e.store.create(g({ id: 'mem_c', name: '丙' }))
    await e.store.maintain(GLOBAL)
    await op(e, GLOBAL, { kind: 'assign', memoryIds: ['mem_a', 'mem_b', 'mem_c'], from: '未整理', to: '发版' })
    const fileName = (await groupsOf(e, GLOBAL)).groups[0]!.fileName
    const graph = ok(await e.run({ cmd: 'topic-graph', layer: GLOBAL, topic: fileName })).topicGraph!
    expect(graph.name).toBe('发版')
    expect(graph.isComplete).toBe(true)
    expect(graph.members.map(m => m.id)).toEqual(['mem_a', 'mem_b', 'mem_c'])
    expect(graph.members[0]!.name).not.toContain(FAKE_SECRET.github)
    expect(graph.edges).toEqual([{ from: 'mem_b', to: 'mem_a', kind: 'related' }])
  })

  it('有成员读不出：读到的照样列，整份标可能不全', async () => {
    const e = env()
    await seedGlobal(e)
    await writeFile(join(root, GLOBAL_DIR, '发版步骤.md'), '---\nid: [坏的\n---\n正文')
    const fileName = (await groupsOf(e, GLOBAL)).groups[0]!.fileName
    const graph = ok(await e.run({ cmd: 'topic-graph', layer: GLOBAL, topic: fileName })).topicGraph!
    expect(graph.isComplete).toBe(false)
    expect(graph.members.map(m => m.id)).toEqual(['mem_tag'])
  })

  it('没有这个主题（「未整理」也不算）：回 not-found', async () => {
    const e = env()
    await seedGlobal(e)
    expect(err(await e.run({ cmd: 'topic-graph', layer: GLOBAL, topic: 'nope.md' })).code).toBe('not-found')
    expect(err(await e.run({ cmd: 'topic-graph', layer: GLOBAL, topic: UNSORTED_PAGE })).code).toBe('not-found')
  })

  it.skipIf(!canDenyAccess)('索引读不出时要一个没有的主题：回 failed，不说没有', async () => {
    const e = env()
    await seedGlobal(e)
    const topicsDir = join(root, GLOBAL_DIR, INDEX_DIR, INDEX_TOPICS_DIR)
    await chmod(topicsDir, 0o000)
    try {
      expect(err(await e.run({ cmd: 'topic-graph', layer: GLOBAL, topic: 'nope.md' })).code).toBe('failed')
    } finally {
      await chmod(topicsDir, 0o755)
    }
  })
})

/** 目录下全部文件（含索引、侧表、派生文件）的相对路径和内容。 */
async function tree(dir: string, prefix = ''): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = []
  for (const name of (await readdir(dir)).sort()) {
    const path = join(dir, name)
    if ((await stat(path)).isDirectory()) out.push([`${prefix}${name}/`, ''], ...await tree(path, `${prefix}${name}/`))
    else out.push([`${prefix}${name}`, (await readFile(path)).toString('base64')])
  }
  return out
}

describe('只读', () => {
  it('三条读取都不写盘：索引缺着、有新记忆还没进索引时，目录下的文件名和内容前后一样', async () => {
    const e = env()
    await seedGlobal(e)
    await e.store.create(g({ id: 'mem_new', name: '新记的', summary: '还没进索引' }))
    const fileName = (await groupsOf(e, GLOBAL)).groups[0]!.fileName
    // 记忆详情读账本：侧表第一次被读时做一次性的旧 KV 导入、写下导入标记，这里先让它做完，比的是三条读取本身写没写盘
    await e.decisions.listSettled()
    const before = await tree(root)
    await groupsOf(e, GLOBAL)
    ok(await e.run({ cmd: 'topic-graph', layer: GLOBAL, topic: fileName }))
    ok(await e.run({ cmd: 'memory-detail', memoryId: 'mem_new', layer: GLOBAL }))
    expect(await tree(root)).toEqual(before)
    await rm(join(root, GLOBAL_DIR, INDEX_DIR), { recursive: true, force: true })
    const noIndex = await tree(root)
    await groupsOf(e, GLOBAL)
    expect(err(await e.run({ cmd: 'topic-graph', layer: GLOBAL, topic: fileName })).code).toBe('not-found')
    ok(await e.run({ cmd: 'memory-detail', memoryId: 'mem_tag', layer: GLOBAL }))
    expect(await tree(root)).toEqual(noIndex)
  })
})

describe('memory-detail：所在的主题', () => {
  it('在主题里：带主题页、名称和这个主题的条数；在「未整理」里不带', async () => {
    const e = env()
    await seedGlobal(e)
    const detail = ok(await e.run({ cmd: 'memory-detail', memoryId: 'mem_tag', layer: GLOBAL })).detail!
    const fileName = (await groupsOf(e, GLOBAL)).groups[0]!.fileName
    expect(detail.topic).toEqual({ status: 'member', fileName, name: '发版', count: 2 })
    expect(ok(await e.run({ cmd: 'memory-detail', memoryId: 'mem_lang', layer: GLOBAL })).detail!.topic).toBeUndefined()
  })

  it('还没有索引文件：不带主题', async () => {
    const e = env()
    await seedGlobal(e)
    await rm(join(root, GLOBAL_DIR, INDEX_DIR), { recursive: true, force: true })
    expect(ok(await e.run({ cmd: 'memory-detail', memoryId: 'mem_tag', layer: GLOBAL })).detail!.topic).toBeUndefined()
  })

  it('定位主题只读索引，不读记忆文件：有索引、没有索引都一样', async () => {
    const e = env()
    await seedGlobal(e)
    const record = (await e.store.get('mem_tag', GLOBAL))!
    const readRaw = vi.spyOn(e.store, 'readRaw')
    expect(await readDetailTopic(e.store, GLOBAL, record)).toMatchObject({ status: 'member', name: '发版' })
    await rm(join(root, GLOBAL_DIR, INDEX_DIR), { recursive: true, force: true })
    expect(await readDetailTopic(e.store, GLOBAL, record)).toBeUndefined()
    expect(readRaw).not.toHaveBeenCalled()
  })

  it.skipIf(!canDenyAccess)('索引读不出：标主题读不到', async () => {
    const e = env()
    await seedGlobal(e)
    const topicsDir = join(root, GLOBAL_DIR, INDEX_DIR, INDEX_TOPICS_DIR)
    await chmod(topicsDir, 0o000)
    try {
      expect(ok(await e.run({ cmd: 'memory-detail', memoryId: 'mem_tag', layer: GLOBAL })).detail!.topic).toEqual({ status: 'unreadable' })
    } finally {
      await chmod(topicsDir, 0o755)
    }
  })
})

async function rmIndex() {
  await rm(join(root, GLOBAL_DIR, INDEX_DIR), { recursive: true, force: true })
  await mkdir(join(root, GLOBAL_DIR), { recursive: true })
}
