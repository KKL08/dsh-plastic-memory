import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { createMemoryCommand } from '../../src/gui/commands.ts'
import {
  GUI_VIEW_DIR, GUI_VIEW_FILES, MEMORY_COMMAND_NAME, encodeMemoryCommand, memoryCommandResultSchema, pendingItemKey, pendingViewSchema, type MemoryCommand, type PendingItem,
} from '../../src/gui/contract.ts'
import { ViewWriter, collectGlobalViews } from '../../src/gui/view-writer.ts'
import { checkupResults } from '../../src/gui/views.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { isNewItem, newItemIndex } from '../../client/checkup/seen.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { movedHome, type MovedHome } from '../helpers/moved-root.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { record } from '../helpers/record.ts'

// 读不出的文件：「暂不处理」的记录和卡的身份里都有这个文件的路径。记忆根换了位置，点过的不该再冒出来、看过的不该又标「新」；
// 从新位置和从老位置（指过来的链接）打开的进程认的是同一份。真实装配、真实文件和命令入口，宿主那一侧是桩。

const NOW = 1_700_000_000_000
const GLOBAL = { kind: 'global' } as const
type UnreadableItem = Extract<PendingItem, { kind: 'unreadable-file' }>

let home: MovedHome
beforeEach(() => { home = movedHome() })
afterEach(async () => { await home.remove() })

/** 一个「进程」：存储加上视图和界面命令。 */
function open(memoryRoot: string) {
  const core = home.open(memoryRoot)
  const { store, decisions, snapshots, scanCache: cache, checkups, autoCheckups, selections, ignores, holds, registry, agentsMd } = core
  const views = new ViewWriter({
    memoryRoot, now: () => NOW, sleep: async () => {}, lock: core.sidecar.lock,
    collect: () => collectGlobalViews({ store, decisions, cache, ignores, holds, registry, memoryRoot, now: () => NOW }),
  })
  const command = createMemoryCommand({
    memoryRoot, store, decisions, snapshots, cache, checkups, autoCheckups, selections, ignores, holds, registry, agentsMd, views, instructions: noInstructions, now: () => NOW,
    resolveCheckupLlm: async () => ({ llm: null, isSelected: false, fellBack: false }),
    host: { commandContextOf: async () => ({ workspacePath: undefined, delegationDepth: 0, session: { id: 'sess-1' } }), llmOf: () => null },
  })
  const run = async (c: MemoryCommand) =>
    memoryCommandResultSchema.parse(JSON.parse((await command.handler({ rawInput: encodeMemoryCommand(c).slice(`/${MEMORY_COMMAND_NAME}`.length), agent: {} })).text!))
  const pending = async () => pendingViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES.pending), 'utf8')))
  /** 重写视图，再读出读不出的文件那几张卡。 */
  const cards = async () => {
    expect((await run({ cmd: 'refresh-views' })).ok).toBe(true)
    return (await pending()).items.filter((i): i is UnreadableItem => i.kind === 'unreadable-file')
  }
  return { ...core, run, pending, cards }
}
type Process = ReturnType<typeof open>

const holdOf = (card: UnreadableItem): MemoryCommand => ({ cmd: 'hold-unreadable', layer: card.layer, filePath: card.filePath, error: card.error })
const holdFiles = async (root: string) => {
  const dir = join(root, STATE_DIR, 'pending-holds')
  const names = await readdir(dir).catch(() => [] as string[])
  return Promise.all(names.filter(n => n.endsWith('.json')).map(async name => ({ name, text: await readFile(join(dir, name), 'utf8') })))
}

/** 两种读不出：解析不了、报错里带文件自己的绝对路径。 */
const KINDS = [
  { name: '解析不了的文件', isSkipped: false, seed: (dir: string) => writeFile(join(dir, 'broken.md'), '---\nname: [\n---\n正文\n') },
  { name: '没有权限读的文件（报错里带路径）', isSkipped: !canDenyAccess, seed: async (dir: string) => { await writeFile(join(dir, 'broken.md'), '正文'); await chmod(join(dir, 'broken.md'), 0o000) } },
] as const

async function seed(core: Process, root: string, write: (dir: string) => Promise<unknown>): Promise<void> {
  await core.store.create(record({ id: 'mem_ok', name: '正常的', content: '短' }))
  await write(join(root, 'global'))
}

for (const kind of KINDS) {
  describe.skipIf(kind.isSkipped)(kind.name, () => {
    it('搬之前点过「暂不处理」：从新位置打开，卡不再出现', async () => {
      const before = open(home.oldRoot)
      await seed(before, home.oldRoot, kind.seed)
      const [card] = await before.cards()
      expect((await before.run(holdOf(card!))).ok).toBe(true)
      expect(await before.cards()).toEqual([])
      await before.close()
      home.moveToNew()

      expect(await open(home.newRoot).cards()).toEqual([])
    })

    it('从新位置点「暂不处理」：从老位置的链接打开也不再出现；记录里是老位置的写法，文件名仍对得上里面的 id', async () => {
      home.linkOld()
      const next = open(home.newRoot)
      await seed(next, home.newRoot, kind.seed)
      const old = open(home.oldRoot)
      const [oldCard] = await old.cards()
      const [card] = await next.cards()
      expect(card!.filePath).toBe(join(home.newRoot, 'global', 'broken.md'))
      expect((await next.run(holdOf(card!))).ok).toBe(true)

      expect(await next.cards()).toEqual([])
      expect(await old.cards()).toEqual([])
      const files = await holdFiles(home.newRoot)
      expect(files).toHaveLength(1)
      expect(files[0]!.text).not.toContain(home.newRoot)
      expect(JSON.parse(files[0]!.text)).toMatchObject({ id: `unreadable-hold:${oldCard!.filePath}`, filePath: oldCard!.filePath, error: oldCard!.error })
      expect(await next.sidecar.pendingHolds.get(`unreadable-hold:${oldCard!.filePath}`)).toEqual(JSON.parse(files[0]!.text))
      // 老位置那边再点一次，还是同一份记录
      expect((await old.run(holdOf(oldCard!))).ok).toBe(true)
      expect((await holdFiles(home.newRoot)).map(f => f.name)).toEqual(files.map(f => f.name))
    })

    it('页面上是老位置的进程写的卡，新位置的进程处理「暂不处理」：成功；反过来报错变了的照样挡住', async () => {
      home.linkOld()
      const old = open(home.oldRoot)
      await seed(old, home.oldRoot, kind.seed)
      const [card] = await old.cards()
      const next = open(home.newRoot)
      expect(await next.run({ ...holdOf(card!), error: `${card!.error}。` } as MemoryCommand)).toMatchObject({ ok: false, code: 'stale' })
      expect(await next.run({ ...holdOf(card!), filePath: join(home.oldRoot, 'global', 'other.md') } as MemoryCommand)).toMatchObject({ ok: false, code: 'not-found' })
      expect((await next.run(holdOf(card!))).ok).toBe(true)
      expect(await next.cards()).toEqual([])
    })

    it('页面上是新位置的进程写的卡，老位置的进程处理「暂不处理」：成功；报错变了的照样挡住', async () => {
      home.linkOld()
      const next = open(home.newRoot)
      await seed(next, home.newRoot, kind.seed)
      const [card] = await next.cards()
      const old = open(home.oldRoot)
      expect(await old.run({ ...holdOf(card!), error: `${card!.error}。` } as MemoryCommand)).toMatchObject({ ok: false, code: 'stale' })
      expect((await old.run(holdOf(card!))).ok).toBe(true)
      expect(await old.cards()).toEqual([])
      expect(await next.cards()).toEqual([])
    })

    it('卡的身份从哪边打开算都一样；显示和打开文件用的仍是当前的路径，体检记下的新增和浏览器里看过的都对得上', async () => {
      home.linkOld()
      const old = open(home.oldRoot)
      await old.store.create(record({ id: 'mem_ok', name: '正常的', content: '短' }))
      await old.cards()
      const before = await old.pending()
      await kind.seed(join(home.oldRoot, 'global'))
      const [oldCard] = await old.cards()
      const next = open(home.newRoot)
      const [card] = await next.cards()
      expect(card!.filePath).toBe(join(home.newRoot, 'global', 'broken.md'))
      expect(card!.relativePath).toBe('global/broken.md')
      expect(pendingItemKey(card!)).toBe(pendingItemKey(oldCard!))
      expect(pendingItemKey(card!)).toBe(`unreadable-file:${join(home.oldRoot, 'global', 'broken.md')}`)

      // 新位置的进程做完体检，记下的新增里是同一个身份
      const after = await next.pending()
      const [{ result }] = checkupResults(before, after, { target: GLOBAL, checkupId: 'c1', by: 'manual', completedAt: NOW, notes: [] }) as [ReturnType<typeof checkupResults>[number]]
      expect(result.added.keys).toEqual([pendingItemKey(oldCard!)])
      const index = newItemIndex({ allResult: null, scopes: [{ scope: GLOBAL, lastResult: result }] } as never)
      expect(isNewItem(index, { checkups: [] }, pendingItemKey(card!))).toBe(true)
      expect(isNewItem(index, { checkups: [{ id: 'c1', keys: [pendingItemKey(oldCard!)], scopes: [] }] }, pendingItemKey(card!))).toBe(false)
      // 老位置的进程先写的视图、新位置的进程后写的视图比新增：同一个文件不算新增
      const again = checkupResults(await old.pending(), after, { target: GLOBAL, checkupId: 'c2', by: 'manual', completedAt: NOW, notes: [] })
      expect(again[0]!.result.added.keys).toEqual([])
    })
  })
}

it('断掉的链接，搬之前点过「暂不处理」：从新位置打开，卡不再出现', async () => {
  const before = open(home.oldRoot)
  await seed(before, home.oldRoot, async (dir) => { await mkdir(dir, { recursive: true }); await symlink('gone.md', join(dir, 'broken.md')) })
  const [card] = await before.cards()
  expect(card!.error).toContain(join(home.oldRoot, 'global', 'gone.md'))
  expect((await before.run(holdOf(card!))).ok).toBe(true)
  await before.close()
  home.moveToNew()
  expect(await open(home.newRoot).cards()).toEqual([])
})

it('记忆根写成相对路径、末尾带斜杠，指的是新位置：搁置记录和身份的写法一样', async () => {
  home.linkOld()
  const root = `${relative(process.cwd(), home.newRoot)}/`
  const core = open(root)
  await seed(core, root, KINDS[canDenyAccess ? 1 : 0].seed)
  const [card] = await core.cards()
  const [oldCard] = await open(home.oldRoot).cards()
  expect(pendingItemKey(card!)).toBe(pendingItemKey(oldCard!))
  expect((await core.run(holdOf(card!))).ok).toBe(true)
  expect(JSON.parse((await holdFiles(home.newRoot))[0]!.text)).toMatchObject({ filePath: oldCard!.filePath, error: oldCard!.error })
  expect(await open(home.oldRoot).cards()).toEqual([])
})

it('记忆根是自定义的路径：卡里没有多出来的字段，搁置记录照原样存', async () => {
  const root = join(home.home, 'custom')
  const core = open(root)
  await seed(core, root, KINDS[0].seed)
  const [card] = await core.cards()
  expect(Object.keys(card!).sort()).toEqual(['error', 'filePath', 'kind', 'layer', 'level', 'relativePath'])
  expect((await core.run(holdOf(card!))).ok).toBe(true)
  const path = join(root, 'global', 'broken.md')
  expect(JSON.parse((await holdFiles(root))[0]!.text)).toMatchObject({ id: `unreadable-hold:${path}`, filePath: path, error: card!.error })
})
