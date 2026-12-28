import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { extraPendingItems, pendingViewSchema } from '../../src/gui/contract.ts'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { workspaceDirName } from '../../src/storage/paths.ts'
import { env, err, memoryTree, ok, root, seedPair, type EnvOpts } from '../helpers/gui-command-env.ts'
import { breakDirectory } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { loadRelease022PendingContract } from '../helpers/release-022.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../helpers/workspace-host.ts'

// 让一个工作区改用一份没人在用的旧项目记忆：命令、待处理里的卡、给弹框的清单。工作区登记用假宿主，对照、记忆文件和视图都是真的。

const A = '/work/a'
const B = '/work/b'
const C = '/work/c'

beforeEach(() => { vi.stubEnv('DSH_HOME', join(tmpdir(), 'pm-commands-workspace-dsh')) })
afterEach(() => { vi.unstubAllEnvs() })

const forked = (folder: string, id: string) => `${folder}#${id.slice(0, 8)}`

function world({ host = fakeWorkspaceHost('0.4.0'), ...opts }: Omit<EnvOpts, 'workspaceHost'> & { host?: FakeWorkspaceHost } = {}) {
  const e = env({ ...opts, workspaceHost: host })
  const resolve = async (id: string) => (await e.bindings!.keyOf(createDshWorkspaces(host.ctx).list()!.find(w => w.id === id)!))!
  return {
    ...e, host,
    /** 新建工作区并建好对照，返回它的 id 和项目键。 */
    async open(folder: string, title?: string) {
      const id = host.createWorkspace(folder, title)
      return { id, key: await resolve(id) }
    },
    async move(id: string, folder: string) {
      host.moveMainDirectory(id, folder)
      return resolve(id)
    },
    remember: (projectKey: string, partial: Partial<MemoryRecord> = {}) => e.store.create(record({ scope: 'workspace', workspacePath: projectKey, ...partial })),
    keyOf: async (id: string) => (await e.sidecar.workspaceBindings.get(id))!.projectKey,
    switchTo: (workspaceId: string, projectKey: string) => e.run({ cmd: 'switch-project', workspaceId, projectKey }),
    dismiss: (workspaceId: string) => e.run({ cmd: 'dismiss-project-switch', workspaceId }),
  }
}
type World = ReturnType<typeof world>

/** 重写视图之后，待处理里的工作区卡。 */
async function cards(w: World) {
  ok(await w.run({ cmd: 'refresh-views' }))
  return extraPendingItems(pendingViewSchema.parse(await w.readView('pending')))
}

/** 一个目录下全部文件的内容；没有这个目录是空的。 */
async function filesIn(...path: string[]): Promise<Record<string, string>> {
  const dir = join(root, ...path)
  const names = await readdir(dir).catch(() => [])
  return Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(join(dir, name), 'utf8')] as const)))
}
const bindingFiles = () => filesIn('.state', 'workspace-bindings')

/** A 上的工作区存过两条之后删掉，又在 A 上重建、存了一条。 */
async function rebuilt(w: World) {
  const old = await w.open(A)
  await w.remember(A, { id: 'mem_old1', name: '部署前先跑迁移脚本', updatedAt: 20 })
  await w.remember(A, { id: 'mem_old2', name: '提交说明用英文', updatedAt: 30 })
  w.host.deleteWorkspace(old.id)
  const now = await w.open(A)
  await w.remember(now.key, { id: 'mem_new' })
  return now
}

/** 在 A 上存过一条，主文件夹换成 B，又换用了 B 上留下的那份：A 那份没人用了。 */
async function movedOn(w: World) {
  const workspace = await w.open(A)
  await w.remember(A, { id: 'mem_a' })
  await w.remember(B, { id: 'mem_b' })
  await w.move(workspace.id, B)
  ok(await w.switchTo(workspace.id, B))
  return workspace
}

/** 给弹框的清单。 */
const unlinked = async (w: World) => ok(await w.run({ cmd: 'list-unlinked-projects' })).unlinkedProjects

describe('切换', () => {
  it('换给自己已有记忆的工作区：没有记忆文件被动过，两份都在，还能换回来', async () => {
    const w = world()
    const { id, key } = await rebuilt(w)
    expect(key).toBe(forked(A, id))
    const before = await memoryTree()
    expect(ok(await w.switchTo(id, A))).toEqual({ ok: true, cmd: 'switch-project' })
    expect(await w.keyOf(id)).toBe(A)
    expect(ok(await w.switchTo(id, key))).toMatchObject({ ok: true })
    expect(await w.keyOf(id)).toBe(key)
    expect(await memoryTree()).toEqual(before)
  })

  it('换成了才报换下、换上的是哪两份；拒绝的、换下的那份还有别的工作区在用的都不报', async () => {
    const replaced: Array<[from: string, to: string, sessionIds: readonly string[]]> = []
    const w = world({ onProjectReplaced: (from, to, sessionIds) => { replaced.push([from, to, sessionIds]) } })
    const { id, key } = await rebuilt(w)
    w.host.createSession('s1')
    w.host.attachSession(id, 's1')
    await w.move(id, A)
    err(await w.switchTo(id, C))
    expect(replaced).toEqual([])
    ok(await w.switchTo(id, A))
    // 只带这个工作区账上的对话：别的对话也可能认着换下的那份
    expect(replaced).toEqual([[key, A, ['s1']]])

    // 另一个工作区也用着 A：认 A 的对话分不出是谁的
    const other = w.host.createWorkspace(B)
    await w.sidecar.workspaceBindings.update(other, () => ({ id: other, projectKey: A, mainFolder: B, usage: [], sessions: [], updatedAt: 1 }))
    ok(await w.switchTo(id, key))
    expect(await w.keyOf(id)).toBe(key)
    expect(replaced).toHaveLength(1)
  })

  it('选中的项目有登记着的工作区在用：拒绝，对照不变', async () => {
    const w = world()
    const first = await w.open(A)
    await w.remember(A)
    await w.move(first.id, B)
    const { id } = await w.open(A)
    const before = await bindingFiles()
    expect(err(await w.switchTo(id, A)).code).toBe('stale')
    expect(await bindingFiles()).toEqual(before)
  })

  it('别的工作区的对照读不出，它可能正用着这份：不出卡、清单不列，命令拒绝，对照不变', async () => {
    const w = world()
    const { id } = await rebuilt(w)
    const other = w.host.createWorkspace(B)
    await w.sidecar.workspaceBindings.update(other, () => ({ id: other, projectKey: A, mainFolder: B, usage: [], sessions: [], updatedAt: 1 }))
    await writeFile(join(root, '.state', 'workspace-bindings', `${createHash('sha1').update(other).digest('hex')}.json`), '{"id":')
    const before = await bindingFiles()
    expect(await cards(w)).toEqual([])
    expect(ok(await w.run({ cmd: 'list-unlinked-projects' })).unlinkedProjects).toEqual([])
    expect(err(await w.switchTo(id, A))).toMatchObject({ code: 'failed', detail: '有工作区的记录读不出，没有切换' })
    expect(await bindingFiles()).toEqual(before)
  })

  it('刚登记、还没建对照的工作区会用这份记忆：也算在用', async () => {
    const w = world()
    await w.remember(A)
    const { id } = await w.open(B)
    w.host.createWorkspace(A)
    expect(err(await w.switchTo(id, A)).code).toBe('stale')
  })

  it('别的文件夹上的工作区：自己还没有记忆的能换，已经有的拒绝', async () => {
    const w = world()
    await w.remember(A)
    const [empty, used] = [await w.open(B), await w.open(C)]
    await w.remember(C)
    expect(err(await w.switchTo(used.id, A)).code).toBe('stale')
    expect(await w.keyOf(used.id)).toBe(C)
    ok(await w.switchTo(empty.id, A))
    expect(await w.keyOf(empty.id)).toBe(A)
  })

  it('搬过文件夹、换用了新文件夹留下的那份：原来那份的清单里列出它，标成用过，能换回去', async () => {
    const w = world()
    const { id } = await w.open(A)
    await w.remember(A)
    for (const memory of ['mem_b1', 'mem_b2']) await w.remember(B, { id: memory })
    await w.move(id, B)
    ok(await w.switchTo(id, B))
    expect(await unlinked(w)).toEqual([{
      projectKey: A, memoryCount: 1,
      workspaces: [{ workspaceId: id, title: 'a', folder: B, projectKey: B, memoryCount: 2, isSameFolder: false, hasUsed: true, isShared: false }],
    }])
    ok(await w.switchTo(id, A))
    expect(await w.keyOf(id)).toBe(A)
    expect((await unlinked(w))!.map(p => p.projectKey)).toEqual([B])
  })

  it('先后用过三份：前两份的清单都列出它，能直接换回最早的，再换到中间那份', async () => {
    const w = world()
    const { id } = await w.open(A)
    await w.remember(A)
    for (const folder of [B, C]) {
      await w.remember(folder)
      await w.move(id, folder)
      ok(await w.switchTo(id, folder))
    }
    const listed = (await unlinked(w))!
    expect(listed.map(p => p.projectKey).sort()).toEqual([A, B])
    for (const { workspaces } of listed) expect(workspaces).toMatchObject([{ workspaceId: id, hasUsed: true }])
    for (const projectKey of [A, B]) {
      ok(await w.switchTo(id, projectKey))
      expect(await w.keyOf(id)).toBe(projectKey)
    }
  })

  it('用过的那份现在有别的工作区在用：清单里没有这份，命令拒绝，对照不变', async () => {
    const w = world()
    const { id } = await movedOn(w)
    const other = await w.open('/work/d')
    ok(await w.switchTo(other.id, A))
    const before = await bindingFiles()
    expect(await unlinked(w)).toEqual([])
    expect(err(await w.switchTo(id, A)).code).toBe('stale')
    expect(await bindingFiles()).toEqual(before)
  })

  it('用过的那份里已经没有在用的记忆：命令拒绝', async () => {
    const w = world()
    const { id } = await movedOn(w)
    await w.store.softDelete({ id: 'mem_a', workspacePath: A })
    expect(err(await w.switchTo(id, A)).code).toBe('stale')
    expect(await w.keyOf(id)).toBe(B)
  })

  it('工作区现在用的那份记忆文件读不出：用过的那份照样列出它，能换回去', async () => {
    const w = world()
    const { id } = await movedOn(w)
    const dir = join(root, workspaceDirName(B))
    for (const name of (await readdir(dir)).filter(n => n.endsWith('.md') && !n.startsWith('MEMORY'))) await writeFile(join(dir, name), '不是记忆')
    expect(await unlinked(w)).toMatchObject([{ projectKey: A, workspaces: [{ workspaceId: id, hasUsed: true }] }])
    ok(await w.switchTo(id, A))
    expect(await w.keyOf(id)).toBe(A)
  })

  it('别的文件夹上的工作区，自己的记忆文件读不出：不当成还没有记忆，清单不列它，命令拒绝', async () => {
    const w = world()
    await w.remember(A)
    const used = await w.open(B)
    await w.remember(B)
    const dir = join(root, workspaceDirName(B))
    for (const name of (await readdir(dir)).filter(n => n.endsWith('.md') && !n.startsWith('MEMORY'))) await writeFile(join(dir, name), '不是记忆')
    expect(ok(await w.run({ cmd: 'list-unlinked-projects' })).unlinkedProjects).toEqual([{ projectKey: A, memoryCount: 1, workspaces: [] }])
    expect(err(await w.switchTo(used.id, A)).code).toBe('stale')
    expect(await w.keyOf(used.id)).toBe(B)
  })

  it('选中的项目没有读得出的记忆、或没有这个项目；工作区已经删掉、还没有对照：都拒绝', async () => {
    const w = world()
    const { id, key } = await rebuilt(w)
    await w.remember(C, { id: 'mem_c' })
    await w.store.softDelete({ id: 'mem_c', workspacePath: C })
    const empty = await w.open(B)
    for (const projectKey of [C, '/work/none']) expect(err(await w.switchTo(empty.id, projectKey)).code).toBe('stale')
    const unbound = w.host.createWorkspace('/work/d')
    w.host.deleteWorkspace(id)
    for (const workspaceId of [id, unbound]) expect(err(await w.switchTo(workspaceId, A)).code).toBe('stale')
    expect(await w.keyOf(id)).toBe(key)
    expect(await w.sidecar.workspaceBindings.get(unbound)).toBeUndefined()
  })
})

describe('不再提醒', () => {
  it('卡消失，用的还是现在那份；再叉一次按已处理过回', async () => {
    const w = world()
    const { id, key } = await rebuilt(w)
    expect(await cards(w)).toHaveLength(1)
    expect(ok(await w.dismiss(id))).toEqual({ ok: true, cmd: 'dismiss-project-switch' })
    expect(extraPendingItems(pendingViewSchema.parse(await w.readView('pending')))).toEqual([])
    expect(await w.keyOf(id)).toBe(key)
    expect(err(await w.dismiss(id)).code).toBe('not-found')
  })

  it('叉掉之后仍能从清单换过去', async () => {
    const w = world()
    const { id } = await rebuilt(w)
    ok(await w.dismiss(id))
    ok(await w.switchTo(id, A))
    expect(await w.keyOf(id)).toBe(A)
    expect(await cards(w)).toEqual([])
  })
})

describe('待处理里的工作区卡', () => {
  it('删掉后在同一个文件夹重建：一张卡，带现在用的条数和旧的那份（条数、更新时间、最近更新的两条的名称，密钥遮掉）', async () => {
    const w = world()
    const { id, key } = await rebuilt(w)
    await w.remember(A, { id: 'mem_old3', name: `密钥 ${'sk-' + 'TESTONLY'.padEnd(24, 'a')}`, updatedAt: 40 })
    const [card, ...rest] = await cards(w)
    expect(rest).toEqual([])
    expect(card).toMatchObject({
      kind: 'project-switch', level: 'your-call', workspaceId: id, title: 'a', projectKey: key, memoryCount: 1, isShared: false,
      candidates: [{ projectKey: A, memoryCount: 3, updatedAt: 40, latestNames: [expect.stringContaining('密钥'), '提交说明用英文'] }],
    })
    expect(JSON.stringify(card)).not.toContain('TESTONLY')
  })

  it('反复删掉重建，留下几份：最近更新过的在前；没写过记忆的键不列', async () => {
    const w = world()
    const first = await w.open(A)
    await w.remember(A, { updatedAt: 10 })
    w.host.deleteWorkspace(first.id)
    const second = await w.open(A)
    await w.remember(second.key, { updatedAt: 20 })
    w.host.deleteWorkspace(second.id)
    w.host.deleteWorkspace((await w.open(A)).id)
    await w.open(A)
    const [card] = await cards(w)
    expect(card).toMatchObject({ memoryCount: 0, candidates: [{ projectKey: second.key }, { projectKey: A }] })
  })

  it('搬过文件夹的工作区删掉后：在最后的文件夹重建不出卡，在原来的文件夹重建出卡', async () => {
    const w = world()
    const old = await w.open(A)
    await w.remember(A)
    await w.move(old.id, B)
    w.host.deleteWorkspace(old.id)
    await w.open(B)
    expect(await cards(w)).toEqual([])
    const { id } = await w.open(A)
    expect(await cards(w)).toMatchObject([{ workspaceId: id, candidates: [{ projectKey: A }] }])
  })

  it('搬走又搬回来的工作区删掉后，在这里重建：出卡', async () => {
    const w = world()
    const old = await w.open(A)
    await w.remember(A)
    await w.move(old.id, B)
    await w.move(old.id, A)
    w.host.deleteWorkspace(old.id)
    const { id } = await w.open(A)
    expect(await cards(w)).toMatchObject([{ workspaceId: id }])
  })

  it('原来的工作区换用了别的记忆、又搬走了，还登记着；在原来的文件夹新建：出卡', async () => {
    const w = world()
    const first = await w.open(A)
    await w.remember(C)
    ok(await w.switchTo(first.id, C))
    await w.remember(A)
    await w.move(first.id, B)
    const { id } = await w.open(A)
    expect(await cards(w)).toMatchObject([{ workspaceId: id, candidates: [{ projectKey: A }] }])
  })

  it('两个宿主共用一个记忆根：工作区登记也共用时不出卡；各自独立时后建的那边出卡，先建的不出', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    const first = world({ host })
    await first.open(A)
    await first.remember(A)
    const same = world({ host })
    await same.open(A)
    expect(await cards(same)).toEqual([])
    const other = world({ host: fakeWorkspaceHost('0.4.0', { idsFrom: 50 }) })
    const { id } = await other.open(A)
    expect(await cards(other)).toMatchObject([{ workspaceId: id, candidates: [{ projectKey: A }] }])
    expect(await cards(first)).toEqual([])
    ok(await other.switchTo(id, A))
    expect(await other.keyOf(id)).toBe(A)
  })

  it('旧的那份被别的工作区接走、只剩读不出的文件：不出卡，提示的状态不动', async () => {
    const w = world()
    const { id } = await rebuilt(w)
    const elsewhere = await w.open(B)
    ok(await w.switchTo(elsewhere.id, A))
    expect(await cards(w)).toEqual([])
    w.host.deleteWorkspace(elsewhere.id)
    expect(await cards(w)).toHaveLength(1)
    const dir = join(root, workspaceDirName(A))
    for (const name of (await readdir(dir)).filter(n => n.endsWith('.md') && !n.startsWith('MEMORY'))) await writeFile(join(dir, name), '不是记忆')
    expect(await cards(w)).toEqual([])
    expect((await w.sidecar.workspaceBindings.get(id))!.reconnect).toEqual({ status: 'pending' })
  })

  it.each(['switch', 'dismiss'] as const)('%s 之后不再出现，重启、换一个进程也不出现', async how => {
    const w = world()
    const { id } = await rebuilt(w)
    expect(await cards(w)).toHaveLength(1)
    ok(how === 'switch' ? await w.switchTo(id, A) : await w.dismiss(id))
    expect(extraPendingItems(pendingViewSchema.parse(await w.readView('pending')))).toEqual([])
    expect(await cards(world({ host: w.host }))).toEqual([])
  })

  it('一个工作区叉掉之后，别的工作区出卡时它也不跟着回来', async () => {
    const w = world()
    ok(await w.dismiss((await rebuilt(w)).id))
    const old = await w.open(B)
    await w.remember(B)
    w.host.deleteWorkspace(old.id)
    const { id } = await w.open(B)
    expect(await cards(w)).toMatchObject([{ workspaceId: id }])
  })

  it('现在这份还有别的工作区在用：标成共用', async () => {
    const w = world()
    const { id } = await rebuilt(w)
    const other = w.host.createWorkspace(B)
    await w.sidecar.workspaceBindings.update(other, () => ({ id: other, projectKey: forked(A, id), mainFolder: B, usage: [], sessions: [], updatedAt: 1 }))
    expect(await cards(w)).toMatchObject([{ workspaceId: id, isShared: true }])
    expect(ok(await w.run({ cmd: 'list-unlinked-projects' })).unlinkedProjects).toMatchObject([{ projectKey: A, workspaces: [{ workspaceId: id, isShared: true }] }])
  })

  it('没有卡时视图里没有这个成员；有卡时只多这个成员，圆点、原有的卡和版本号都一样', async () => {
    const w = world()
    await seedPair(w)
    const { id } = await rebuilt(w)
    await cards(w)
    const { extraItems, ...withCard } = await w.readView('pending') as Record<string, unknown>
    expect(extraItems).toHaveLength(1)
    ok(await w.dismiss(id))
    const without = await w.readView('pending')
    expect(without).not.toHaveProperty('extraItems')
    expect(withCard).toEqual(without)
    expect(without).toMatchObject({ version: 27, dot: 'amber' })
  })

  it('0.2.2 的界面读带工作区卡的视图：照常读出，原有的卡和圆点不变', async () => {
    const w = world()
    await seedPair(w)
    await rebuilt(w)
    expect(await cards(w)).toHaveLength(1)
    const view = await w.readView('pending') as { items: unknown[]; dot: string }
    expect(view.items.length).toBeGreaterThan(0)
    const read = (await loadRelease022PendingContract()).pendingViewSchema.safeParse(view)
    expect(read.error).toBeUndefined()
    expect(read.data).toMatchObject({ items: view.items, dot: view.dot })
  })

  it('混进认不出的卡：跳过它，工作区卡和原有的卡照常读出', async () => {
    const w = world()
    await seedPair(w)
    await rebuilt(w)
    const [card] = await cards(w)
    const view = await w.readView('pending') as { items: unknown[]; extraItems: unknown[] }
    const read = pendingViewSchema.parse({ ...view, extraItems: [{ kind: 'from-a-later-version' }, '不是对象', { ...card, candidates: [] }, ...view.extraItems] })
    expect(extraPendingItems(read)).toEqual([card])
    expect(read.items).toEqual(view.items)
  })

  it('体检关着：卡照常出现，两条命令照常执行', async () => {
    const w = world({ governanceEnabled: false })
    const { id } = await rebuilt(w)
    expect(await cards(w)).toHaveLength(1)
    ok(await w.dismiss(id))
    ok(await w.switchTo(id, A))
  })

  it('出卡、切换、不再提醒都不碰待决账本', async () => {
    const w = world()
    await w.decisions.upsert({ memoryIds: ['mem_x', 'mem_y'], summary: '矛盾', workspaces: ['global', 'global'], fingerprint: 'fp' }, 1)
    const { id } = await rebuilt(w)
    const before = await filesIn('.state', 'pending')
    expect(Object.keys(before)).toHaveLength(1)
    expect(await cards(w)).toHaveLength(1)
    ok(await w.dismiss(id))
    ok(await w.switchTo(id, A))
    expect(await filesIn('.state', 'pending')).toEqual(before)
  })

  it('列工作区时宿主抛错：不出卡、记日志，视图的其余部分照写', async () => {
    const host = fakeWorkspaceHost('0.4.0')
    let isBroken = false
    const get = (name: string) => {
      if (isBroken) throw new Error('登记表没打开')
      return host.ctx.get(name)
    }
    const warnings: string[] = []
    const w = world({ host: { ...host, ctx: { get } }, log: { info() {}, warn: (message: string) => { warnings.push(message) }, error() {} } })
    await rebuilt(w)
    isBroken = true
    expect(await cards(w)).toEqual([])
    expect(warnings).toEqual([expect.stringContaining('工作区')])
  })
})

describe('不能换的场合', () => {
  it('借的是子 agent 的会话：两条命令都拒绝，对照不变', async () => {
    const w = world()
    const { id } = await rebuilt(w)
    const before = await bindingFiles()
    const child = world({ host: w.host, delegationDepth: 1 })
    expect(err(await child.switchTo(id, A)).code).toBe('subagent-readonly')
    expect(err(await child.dismiss(id)).code).toBe('subagent-readonly')
    expect(await bindingFiles()).toEqual(before)
  })

  it.each(['legacy', 'unmounted'] as const)('宿主不能按对话查工作区（%s）：不出卡，两条命令都拒绝，清单是空的，别的宿主写的对照字节不变', async shape => {
    const w = world()
    const { id } = await rebuilt(w)
    const before = await bindingFiles()
    const host = fakeWorkspaceHost(shape)
    if (shape === 'legacy') host.createWorkspace(A)
    const old = world({ host })
    expect(await cards(old)).toEqual([])
    expect(err(await old.switchTo(id, A)).code).toBe('failed')
    expect(err(await old.dismiss(id)).code).toBe('failed')
    expect(ok(await old.run({ cmd: 'list-unlinked-projects' })).unlinkedProjects).toEqual([])
    expect(await bindingFiles()).toEqual(before)
  })
})

describe('弹框的清单', () => {
  it('只列没人在用、有记忆的项目；没用过它们的工作区只列同一个文件夹的（在前）和还没有记忆的', async () => {
    const w = world()
    const { id, key } = await rebuilt(w)
    const used = await w.open(B, '在用的')
    await w.remember(used.key)
    const empty = await w.open(C, '空的')
    await w.remember('/work/gone')
    const target = { workspaceId: id, title: 'a', folder: A, projectKey: key, memoryCount: 1, hasUsed: false, isShared: false }
    const emptyTarget = { workspaceId: empty.id, title: '空的', folder: C, projectKey: C, memoryCount: 0, isSameFolder: false, hasUsed: false, isShared: false }
    const listed = await unlinked(w)
    expect(listed).toHaveLength(2)
    expect(listed).toEqual(expect.arrayContaining([
      { projectKey: A, memoryCount: 2, workspaces: [{ ...target, isSameFolder: true }, emptyTarget] },
      { projectKey: '/work/gone', memoryCount: 1, workspaces: [emptyTarget] },
    ]))
    ok(await w.switchTo(id, A))
    expect((await unlinked(w))!.map(p => p.projectKey).sort()).toEqual([key, '/work/gone'].sort())
  })

  it('三种工作区都能换时：同一个文件夹的在前，再是用过的，最后是还没有记忆的', async () => {
    const w = world()
    // 宿主把新建的排在前面，所以按要列的顺序建，登记的顺序就和它相反
    const same = await w.open('/work/d')
    await w.remember(same.key)
    const { id: used } = await movedOn(w)
    await w.move(same.id, A)
    const empty = await w.open('/work/e')
    expect(await unlinked(w)).toMatchObject([{
      projectKey: A,
      workspaces: [
        { workspaceId: same.id, isSameFolder: true, hasUsed: false },
        { workspaceId: used, isSameFolder: false, hasUsed: true },
        { workspaceId: empty.id, isSameFolder: false, hasUsed: false },
      ],
    }])
  })

  it('工作区自己的项目目录核实不了：不当成还没有记忆，不列它', async () => {
    const w = world()
    await w.remember(A)
    const used = await w.open(B)
    await w.remember(used.key)
    expect((await unlinked(w))![0]!.workspaces).toEqual([])
    const fault = await breakDirectory(join(root, workspaceDirName(B)))
    try {
      expect(await unlinked(w)).toEqual([{ projectKey: A, memoryCount: 1, workspaces: [] }])
    } finally {
      await fault.restore()
    }
  })

  it('工作区的标题是空的：写它的文件夹名', async () => {
    const w = world()
    await w.remember(A)
    await w.open(B, ' ')
    expect(await unlinked(w)).toMatchObject([{ projectKey: A, workspaces: [{ title: 'b', folder: B }] }])
  })

  it('另起的键按去掉后缀的路径认同一个文件夹；还没有对照的工作区不列', async () => {
    const w = world()
    const { id, key } = await rebuilt(w)
    ok(await w.switchTo(id, A))
    w.host.createWorkspace(B)
    expect(await unlinked(w)).toEqual([{ projectKey: key, memoryCount: 1, workspaces: [expect.objectContaining({ workspaceId: id, isSameFolder: true, memoryCount: 2 })] }])
  })
})
