import { chmod, cp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { locateRoots } from '../../src/hosts/dsh/relocation.ts'
import { checkAccess, connectRoot, createRoot, findRootsAt, revokeAccess, surveyRoots } from '../../src/root-access.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { readHostGrant, writeHostGrant } from '../../src/storage/host-grants.ts'
import { stateDirIn } from '../../src/storage/paths.ts'
import { writeRelocationMarker, type RootPair } from '../../src/storage/relocation-marker.ts'
import { listHosts, readHostDescription, writeFormatVersion, writeHostDescription, writeRegistryFile } from '../../src/storage/root-contract.ts'
import { createPointer, readPointer, writePointer, writePointerCandidate } from '../../src/storage/user-pointer.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { canDenyAccess, reportsNotDirectory } from '../helpers/platform.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { record } from '../helpers/record.ts'
import { boot, exists, markerAt, relocationHome, rememberAt, treeOf, withPlugin, type RelocationHome } from '../helpers/relocation-world.ts'
import { fakeWorkspaceHost } from '../helpers/workspace-host.ts'
import { writeFaults } from '../helpers/write-faults.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))

// DSH 以外的宿主接入同一份记忆：盘上是哪种情形、能不能用、确认后写下什么。每条用例的家目录是自己的临时目录；
// O、S 是老位置的一对，N、T 是新位置的一对。

registerPluginCleanup()

let w: RelocationHome
beforeEach(async () => { w = await relocationHome() })
afterEach(() => { writeFaults.before = undefined })

const HOST = 'antigravity'
const connecting = { host: HOST, pluginVersion: '0.3.0', settings: { template: 'general', retention: { days: 14 } } }
const quiet = { info() {}, warn() {}, error() {} }
const old = (): RootPair => ({ memoryRoot: w.O, localStateDir: w.S })
const moved = (): RootPair => ({ memoryRoot: w.N, localStateDir: w.T })
const settingsFile = (root: string) => join(root, '.state/settings/root.json')

/** 在一个记忆根里放一条全局记忆，不经插件：不写指针、自述这些。 */
async function putMemory(root: string): Promise<void> {
  await new FileTable({ root, stats: new InMemoryKvTable(), log: quiet }).create(record({ scope: 'global' }))
}

/** 一对放着一条记忆的目录。 */
async function placeRoot(root: RootPair): Promise<RootPair> {
  await putMemory(root.memoryRoot)
  await mkdir(root.localStateDir, { recursive: true })
  return root
}

/** 有指针指着的一对，已经接入。 */
async function connected(root = moved()): Promise<RootPair> {
  await placeRoot(root)
  await createPointer({ version: 1, ...root })
  expect(await connectRoot(connecting, root)).toMatchObject({ kind: 'connected' })
  return root
}

/** 用真实的插件打开一个记忆根，例行同步跑过一拍。宿主挂着登记表，会写出登记清单。 */
async function openWithDsh(memoryRoot: string): Promise<void> {
  const { ctx } = fakeWorkspaceHost('0.4.0')
  const dsh = await boot({ memoryRoot }, { services: { workspaceRegistry: ctx.get('workspaceRegistry'), environments: ctx.get('environments') } })
  await dsh.sync()
  await dsh.dispose()
}

/** 跑 work，家目录里（记忆根、用户目录都在里面）一个字节都没变。 */
async function untouched<T>(work: () => Promise<T>): Promise<T> {
  const before = await treeOf(w.home)
  const result = await work()
  expect(await treeOf(w.home)).toEqual(before)
  return result
}

const expectStopped = async (step: string, problem: string) => {
  const access = await untouched(() => checkAccess(HOST))
  expect(access).toMatchObject({ kind: 'stopped', step, problem })
  return access.kind === 'stopped' ? access.message : ''
}

describe('接入前盘上是哪种情形', () => {
  it('有指针，两个目录都在：给这一份，带条数和在用的宿主；不能新建', async () => {
    const root = await placeRoot({ memoryRoot: join(w.home, '别处/memories'), localStateDir: join(w.home, '别处/state') })
    await writeHostDescription(root.memoryRoot, 'dsh', { version: 1 })
    await createPointer({ version: 1, ...root })
    expect(await untouched(surveyRoots)).toEqual({ kind: 'pointed', options: [{ root, memories: 1, hosts: ['dsh'] }] })
    expect(await untouched(() => createRoot(connecting))).toMatchObject({ kind: 'stopped', problem: 'not-offered' })
  })

  it('有指针，目录不在了：说清找不到哪个，选不了，也不能新建', async () => {
    await createPointer({ version: 1, ...old() })
    expect(await surveyRoots()).toEqual({ kind: 'pointed', options: [{ root: old(), stop: expect.objectContaining({ step: 'directories', problem: 'missing', message: expect.stringContaining(w.O) }) }] })
    expect(await untouched(() => connectRoot(connecting, old()))).toMatchObject({ kind: 'stopped', step: 'directories' })
    expect(await untouched(() => createRoot(connecting))).toMatchObject({ kind: 'stopped' })
  })

  it('指针有候选：几份并排列出，和指针一样的不重复列；选了候选，指针换成它', async () => {
    const [pointed, other] = [await placeRoot(old()), await placeRoot(moved())]
    await createPointer({ version: 1, ...pointed })
    await writePointerCandidate('dsh', { version: 1, ...pointed })
    expect(await surveyRoots()).toMatchObject({ kind: 'pointed' })
    await writePointerCandidate('dsh', { version: 1, ...other })
    expect(await untouched(surveyRoots)).toMatchObject({ kind: 'candidates', options: [{ root: pointed }, { root: other }] })
    expect(await untouched(() => createRoot(connecting))).toMatchObject({ kind: 'stopped', problem: 'not-offered' })
    expect(await connectRoot(connecting, other)).toMatchObject({ kind: 'connected', root: other })
    expect(await readPointer()).toMatchObject({ kind: 'valid', value: other })
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready', root: other })
  })

  it.each([
    ['解析不了', '{ 坏的'],
    ['版本更高', JSON.stringify({ version: 2, memoryRoot: '/别处', localStateDir: '/别处' })],
  ])('指针%s：停下，提示升级；有候选也不让选，指针一个字节不动', async (_label, text) => {
    await placeRoot(moved())
    await writePointerCandidate('dsh', { version: 1, ...moved() })
    const file = join(w.userDir, 'pointer.json')
    await writeFile(file, text)
    for (const attempt of [surveyRoots, () => connectRoot(connecting, moved()), () => createRoot(connecting)]) {
      expect(await untouched<unknown>(attempt)).toMatchObject({ kind: 'stopped', step: 'pointer', problem: 'unreadable', message: expect.stringMatching(/升级.*pointer\.json/) })
    }
    expect(await readFile(file, 'utf8')).toBe(text)
  })

  it('有一份候选读不出：停下，不当成没有候选', async () => {
    await createPointer({ version: 1, ...await placeRoot(moved()) })
    await mkdir(join(w.userDir, 'candidates'))
    await writeFile(join(w.userDir, 'candidates/dsh.json'), '{ 坏的')
    expect(await untouched(surveyRoots)).toMatchObject({ kind: 'stopped', problem: 'unreadable', message: expect.stringContaining('dsh.json') })
  })

  it('没有指针，新位置已经有记忆：给这一份；直接调新建也被拒', async () => {
    await placeRoot(moved())
    await placeRoot(old())
    expect(await untouched(surveyRoots)).toMatchObject({ kind: 'current', options: [{ root: moved(), memories: 1 }] })
    expect(await untouched(() => createRoot(connecting))).toMatchObject({ kind: 'stopped', problem: 'not-offered' })
    expect(await connectRoot(connecting, moved())).toMatchObject({ kind: 'connected' })
    expect(await readPointer()).toEqual({ kind: 'valid', value: { version: 1, ...moved(), writtenBy: HOST } })
  })

  it.each([['新位置不在', false], ['新位置在、没记过东西', true]])('没有指针，%s，老位置有记忆：提示先升级 DSH 再回来；直接调新建、直接选默认位置都被拒', async (_label, hasEmptyRoot) => {
    await placeRoot(old())
    if (hasEmptyRoot) for (const dir of Object.values(moved())) await mkdir(dir, { recursive: true })
    expect(await untouched(surveyRoots)).toEqual({ kind: 'legacy', memoryRoot: w.O, message: expect.stringMatching(/升到 0\.2\.3.*打开一次.*再回来接入。$/) })
    for (const attempt of [() => createRoot(connecting), () => connectRoot(connecting, moved()), () => connectRoot(connecting, old())]) {
      expect(await untouched(attempt)).toMatchObject({ kind: 'stopped', problem: 'not-offered' })
    }
  })

  it('没有指针，两处都没有：可以新建；建好之后就能用', async () => {
    expect(await untouched(surveyRoots)).toEqual({ kind: 'empty', create: moved() })
    expect(await createRoot(connecting)).toEqual({ kind: 'connected', root: moved(), settings: 'created' })
    expect(await readPointer()).toEqual({ kind: 'valid', value: { version: 1, ...moved(), writtenBy: HOST } })
    expect(await untouched(() => checkAccess(HOST))).toEqual({ kind: 'ready', root: moved(), usesGlobal: true })
    expect(await createRoot(connecting)).toMatchObject({ kind: 'stopped', problem: 'not-offered' })
  })

  it('新位置没有记忆，但被更新的版本升过格式：不新建', async () => {
    await writeFormatVersion(w.N, { version: 1, read: 2, write: 2 })
    expect(await untouched(() => createRoot(connecting))).toMatchObject({ kind: 'stopped', step: 'format', problem: 'newer' })
  })

  it.skipIf(!canDenyAccess).each(['老位置', '新位置'])('%s读不了：按有内容处理，不新建', async place => {
    const root = place === '老位置' ? w.O : w.N
    await putMemory(root)
    await chmod(root, 0o000)
    try {
      expect(await surveyRoots()).toMatchObject({ kind: place === '老位置' ? 'legacy' : 'current' })
      expect(await createRoot(connecting)).toMatchObject({ kind: 'stopped' })
    } finally {
      await chmod(root, 0o755)
    }
    expect(await exists(join(w.userDir, 'pointer.json'))).toBe(false)
  })

  it('老位置是接到别处的链接，现在跟不到：同样按有内容处理', async () => {
    await mkdir(dirname(w.O), { recursive: true })
    await symlink(join(w.home, '没挂载/memories'), w.O, 'junction')
    expect(await surveyRoots()).toMatchObject({ kind: 'legacy' })
    expect(await untouched(() => createRoot(connecting))).toMatchObject({ kind: 'stopped' })
  })

  it('看的时候没有指针、写的时候别的宿主抢先建了：不换掉它，也不写授权', async () => {
    const other = await placeRoot({ memoryRoot: join(w.home, '别处/memories'), localStateDir: join(w.home, '别处/state') })
    await placeRoot(moved())
    writeFaults.before = (_op, path) => {
      if (!basename(path).startsWith('pointer.json')) return
      writeFaults.before = undefined
      return writePointer({ version: 1, ...other })
    }
    expect(await connectRoot(connecting, moved())).toMatchObject({ kind: 'stopped', problem: 'not-offered' })
    expect(await readPointer()).toMatchObject({ value: other })
    expect(await readHostGrant(HOST)).toEqual({ kind: 'missing' })
    expect(await listHosts(w.N)).toEqual([])
  })
})

describe('用户说记忆在别处', () => {
  let root: string
  beforeEach(async () => {
    root = join(w.home, '我的数据/memories')
    await putMemory(root)
  })

  /** 一个数据目录不在默认位置的 DSH 留下的登记清单，返回它的本机状态目录。 */
  async function register(instance: string, { isHere = true, owner = root } = {}): Promise<string> {
    const home = join(w.home, `数据目录-${instance}`)
    const localStateDir = stateDirIn(home, owner)
    if (isHere) await mkdir(localStateDir, { recursive: true })
    await writeRegistryFile(root, { version: 1, instance, home, localStateDir, bindsWorkspaces: false, workspaces: [] })
    return localStateDir
  }

  it('真实的 DSH 用过的：从清单里取到唯一的一对，确认后建指针', async () => {
    vi.stubEnv('DSH_HOME', join(w.home, 'dsh-data'))
    await openWithDsh(root)
    expect(await surveyRoots()).toMatchObject({ kind: 'empty' })
    const found = await untouched(() => findRootsAt(root))
    const pair = { memoryRoot: root, localStateDir: expect.stringContaining(join(w.home, 'dsh-data/plastic-memory')) }
    expect(found).toEqual({ kind: 'found', memoryRoot: root, options: [{ root: pair, memories: 1, hosts: ['dsh'] }] })
    if (found.kind !== 'found') throw new Error('没找到')
    expect(await connectRoot(connecting, found.options[0]!.root)).toMatchObject({ kind: 'connected', settings: 'kept' })
    expect(await readPointer()).toMatchObject({ kind: 'valid', value: { ...found.options[0]!.root, writtenBy: HOST } })
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready' })
  })

  it('取到两个：都列出来让用户选，清单之外的状态目录不收；别的机器留下的那份不算', async () => {
    const dirs = [await register('a'), await register('b')]
    await register('c', { isHere: false })
    expect(await untouched(() => findRootsAt(`${root}/`))).toMatchObject({ kind: 'found', memoryRoot: root, options: dirs.map(localStateDir => ({ root: { memoryRoot: root, localStateDir } })) })
    await mkdir(w.T, { recursive: true })
    expect(await untouched(() => connectRoot(connecting, { memoryRoot: root, localStateDir: w.T }))).toMatchObject({ kind: 'stopped', problem: 'not-offered' })
    expect(await connectRoot(connecting, { memoryRoot: root, localStateDir: dirs[1]! })).toMatchObject({ kind: 'connected' })
  })

  it('一个都取不到：由用户连状态目录一起给；给的目录不在就停下', async () => {
    await register('c', { isHere: false })
    expect(await untouched(() => findRootsAt(root))).toEqual({ kind: 'found', memoryRoot: root, options: [] })
    const pair = { memoryRoot: root, localStateDir: join(w.home, '我的数据/state') }
    expect(await untouched(() => connectRoot(connecting, pair))).toMatchObject({ kind: 'stopped', step: 'directories', message: expect.stringContaining(pair.localStateDir) })
    await mkdir(pair.localStateDir)
    expect(await connectRoot(connecting, pair)).toMatchObject({ kind: 'connected', root: pair })
  })

  it('整个记忆根（连 .state）复制到别处：不拿原来那份的状态目录配给它，直接选也拒；DSH 打开过一次就配得上', async () => {
    vi.stubEnv('DSH_HOME', join(w.home, 'dsh-data'))
    await openWithDsh(root)
    const copy = join(w.home, '复制出来的/memories')
    await cp(root, copy, { recursive: true })
    const original = stateDirIn(join(w.home, 'dsh-data'), root)
    expect(await exists(original)).toBe(true)
    expect(await untouched(() => findRootsAt(copy))).toEqual({ kind: 'found', memoryRoot: copy, options: [], unpaired: expect.stringContaining('DeepSeek Harness 打开这份记忆一次') })
    expect(await untouched(() => connectRoot(connecting, { memoryRoot: copy, localStateDir: original }))).toMatchObject({ kind: 'stopped', step: 'choice', problem: 'mismatch' })
    await openWithDsh(copy)
    const own = { memoryRoot: copy, localStateDir: stateDirIn(join(w.home, 'dsh-data'), copy) }
    expect(await findRootsAt(copy)).toMatchObject({ kind: 'found', options: [{ root: own }] })
    expect(await connectRoot(connecting, own)).toMatchObject({ kind: 'connected' })
  })

  describe('手填的状态目录是别的记忆根的，换了一种写法：照样拒绝', () => {
    /** copy 里的登记清单还记着 original；unrelated 里没有任何登记。 */
    let copy: string
    let unrelated: string
    let original: string
    beforeEach(async () => {
      vi.stubEnv('DSH_HOME', join(w.home, 'dsh-data'))
      await openWithDsh(root)
      copy = join(w.home, '复制出来的/memories')
      await cp(root, copy, { recursive: true })
      unrelated = join(w.home, '另一份/memories')
      await putMemory(unrelated)
      original = stateDirIn(join(w.home, 'dsh-data'), root)
    })
    const expectRefused = async (localStateDir: string, memoryRoots = [copy, unrelated]) => {
      for (const memoryRoot of memoryRoots) {
        expect(await untouched(() => connectRoot(connecting, { memoryRoot, localStateDir }))).toMatchObject({ kind: 'stopped', step: 'choice', problem: 'mismatch' })
      }
    }

    it('只改了大小写', async ctx => {
      const alias = join(w.home, 'dsh-data', 'PLASTIC-MEMORY', basename(original))
      ctx.skip(!(await exists(alias)), '这个文件系统区分大小写，换了大小写就是另一个目录')
      await expectRefused(alias)
    })

    it('经过指向它的链接', async () => {
      const alias = join(w.home, '我的状态')
      await symlink(original, alias, 'junction')
      await expectRefused(alias)
    })

    it('它本身是链接，填的是链接指向的目录', async () => {
      const real = join(w.home, '挪走的状态')
      await rename(original, real)
      await symlink(real, original, 'junction')
      await expectRefused(real, [copy])
      await expectRefused(original)
    })

    it('看不出是谁的：照旧能接入', async () => {
      const state = join(w.home, '自己建的状态')
      const alias = join(w.home, '自己建的链接')
      await mkdir(state)
      await symlink(state, alias, 'junction')
      expect(await connectRoot(connecting, { memoryRoot: copy, localStateDir: alias })).toMatchObject({ kind: 'connected', root: { memoryRoot: copy, localStateDir: alias } })
    })
  })

  it('一份配得上、一份配不上：只列配得上的，另外说明', async () => {
    const own = await register('a')
    await register('b', { owner: join(w.home, '另一份') })
    const found = await findRootsAt(root)
    expect(found).toMatchObject({ kind: 'found', options: [{ root: { localStateDir: own } }], unpaired: expect.any(String) })
    expect(found).toHaveProperty('options.length', 1)
  })

  it.each(['', '.', 'state', '~/state'])('手填的状态目录是 %j：不是完整的路径，不拿当前目录去拼', async localStateDir => {
    expect(await untouched(() => connectRoot(connecting, { memoryRoot: root, localStateDir }))).toMatchObject({ kind: 'stopped', step: 'choice', problem: 'not-offered' })
  })

  it('手填的状态目录是默认位置那一份的：拒绝', async () => {
    await mkdir(w.T, { recursive: true })
    expect(await untouched(() => connectRoot(connecting, { memoryRoot: root, localStateDir: w.T }))).toMatchObject({ kind: 'stopped', problem: 'mismatch' })
  })

  it('有一份清单读不出：停下，不当成没有那一份', async () => {
    await register('a')
    await writeFile(join(root, '.state/registries/b.json'), '{ 坏的')
    expect(await untouched(() => findRootsAt(root))).toMatchObject({ kind: 'stopped', problem: 'unreadable', message: expect.stringContaining('b.json') })
  })

  it('目录里没有记忆、目录不在、写的是相对路径：停下，不拿它当新的记忆库', async () => {
    const empty = join(w.home, '文稿')
    await mkdir(empty)
    expect(await findRootsAt(empty)).toMatchObject({ kind: 'stopped', problem: 'missing' })
    expect(await findRootsAt(join(w.home, '不在'))).toMatchObject({ kind: 'stopped', step: 'directories', problem: 'missing' })
    expect(await findRootsAt('memories')).toMatchObject({ kind: 'stopped', problem: 'not-offered' })
    expect(await untouched(() => connectRoot(connecting, { memoryRoot: empty, localStateDir: empty }))).toMatchObject({ kind: 'stopped' })
  })

  it('已经有指针：不换到别处', async () => {
    const dir = await register('a')
    await createPointer({ version: 1, ...await placeRoot(moved()) })
    expect(await untouched(() => connectRoot(connecting, { memoryRoot: root, localStateDir: dir }))).toMatchObject({ kind: 'stopped', problem: 'not-offered' })
  })
})

describe('指针或候选里的一对配不上', () => {
  it('列出来但选不了，说明原因', async () => {
    const root = await placeRoot({ memoryRoot: join(w.home, '别处/memories'), localStateDir: w.T })
    await createPointer({ version: 1, ...root })
    expect(await surveyRoots()).toMatchObject({ kind: 'pointed', options: [{ root, stop: { step: 'choice', problem: 'mismatch' } }] })
    expect(await untouched(() => connectRoot(connecting, root))).toMatchObject({ kind: 'stopped', problem: 'mismatch' })
  })
})

describe('每次用之前核一遍，不过就停，盘上不动', () => {
  it('没有指针、指针读不出：分开答', async () => {
    await expectStopped('pointer', 'missing')
    await connected()
    await writeFile(join(w.userDir, 'pointer.json'), JSON.stringify({ version: 2, ...moved() }))
    expect(await expectStopped('pointer', 'unreadable')).toContain('升级')
  })

  it.each(['memoryRoot', 'localStateDir'] as const)('%s 不在：答找不到哪个目录', async key => {
    const root = await connected()
    await rm(root[key], { recursive: true })
    expect(await expectStopped('directories', 'missing')).toContain(root[key])
  })

  it('没授权', async () => {
    await createPointer({ version: 1, ...await placeRoot(moved()) })
    await expectStopped('grant', 'missing')
  })

  it.each([
    ['版本更高', (text: string) => JSON.stringify({ ...JSON.parse(text) as object, version: 2 })],
    ['解析不了', (text: string) => text.slice(0, -3)],
  ])('授权文件%s：答读不出，不当成没授权，更不当成已授权', async (_label, damage) => {
    await connected()
    const file = join(w.userDir, 'grants', `${HOST}.json`)
    await writeFile(file, damage(await readFile(file, 'utf8')))
    expect(await expectStopped('grant', 'unreadable')).toContain(file)
  })

  it.skipIf(!canDenyAccess)('授权文件没有权限读：同样答读不出', async () => {
    await connected()
    const file = join(w.userDir, 'grants', `${HOST}.json`)
    await chmod(file, 0o000)
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'stopped', step: 'grant', problem: 'unreadable' })
  })

  it('授权里没有使用记忆那一项、只有别的宿主的授权：都按没同意', async () => {
    const root = await connected()
    await writeHostGrant({ version: 1, host: HOST, ...root })
    await expectStopped('grant', 'missing')
    expect(await checkAccess('other')).toMatchObject({ kind: 'stopped', step: 'grant', problem: 'missing' })
  })

  it.each(['memoryRoot', 'localStateDir'] as const)('授权的 %s 和指针不同：要重新接入', async key => {
    const root = await connected()
    const other = { ...root, [key]: join(w.home, '别处') }
    await placeRoot(other)
    await writePointer({ version: 1, ...other })
    await expectStopped('grant', 'mismatch')
  })

  it('DSH 搬到一半：提示打开它一次；指针还指着老位置也认得出', async () => {
    await rememberAt(w.O, '周末去海边看日出')
    expect(await connectRoot(connecting, old())).toMatchObject({ kind: 'connected' })
    let isDead = false
    writeFaults.before = (op, path, from) => {
      isDead ||= op === 'rename' && from === w.S
      if (isDead && basename(path) !== 'lock') throw Object.assign(new Error('EIO'), { code: 'EIO' })
    }
    await locateRoots('', quiet).catch(() => {})
    writeFaults.before = undefined
    expect(isDead, '走到了注入点').toBe(true)
    expect(await markerAt(w.N)).not.toHaveProperty('completedAt')
    expect(await expectStopped('relocation', 'unfinished')).toBe('DeepSeek Harness 正在搬记忆，打开它一次再试。')
    expect(await untouched(() => connectRoot(connecting, old()))).toMatchObject({ kind: 'stopped', step: 'relocation' })
  })

  it('搬家标记读不出：停下，提示升级', async () => {
    await connected()
    await writeFile(join(w.N, '.state/relocation.json'), '{ 坏的')
    expect(await expectStopped('relocation', 'unreadable')).toContain('升级')
  })

  it.each([
    ['newer', { version: 1, read: 2, write: 2 }],
    ['newer', { version: 1, read: 1, write: 2 }],
    ['unreadable', { version: 2, read: 1, write: 1 }],
  ] as const)('格式版本这一版不认识（%s）：提示升级', async (problem, format) => {
    await connected()
    await writeFile(join(w.N, '.state/format.json'), JSON.stringify(format))
    expect(await expectStopped('format', problem)).toContain('升级')
  })

  it('几样都不对时，答最先核的那一样', async () => {
    await connected()
    await revokeAccess(HOST)
    await writeFormatVersion(w.N, { version: 1, read: 2, write: 2 })
    await expectStopped('format', 'newer')
    await writeFile(join(w.N, '.state/relocation.json'), '{ 坏的')
    await expectStopped('relocation', 'unreadable')
    await rm(w.T, { recursive: true })
    await expectStopped('directories', 'missing')
  })
})

describe('搬过家之后授权还算不算', () => {
  it('DSH 整对搬过，授权还指着老位置：照旧能用，授权文件不改写', async () => {
    await rememberAt(w.O, '周末去海边看日出')
    await connectRoot(connecting, old())
    await withPlugin({}, async t => { expect(await t.search('海边')).toHaveLength(1) })
    expect(await readPointer()).toMatchObject({ value: moved() })
    expect(await readHostGrant(HOST)).toMatchObject({ value: old() })
    expect(await untouched(() => checkAccess(HOST))).toEqual({ kind: 'ready', root: moved(), usesGlobal: true })
    await revokeAccess(HOST)
    expect(await listHosts(w.N)).toEqual(['dsh'])
  })

  it('只搬了记忆根、本机状态目录留在原处的：指着哪一处都要重新确认', async () => {
    await rememberAt(w.O, '周末去海边看日出')
    await connectRoot(connecting, old())
    // 改了名还没建链接时断掉，老位置又被旧进程写进了记忆
    await writeRelocationMarker(w.O, { version: 1, from: old(), to: moved(), startedAt: 1 })
    await rename(w.O, w.N)
    await putMemory(w.O)
    await withPlugin({}, t => t.sync())
    const marker = await markerAt(w.N)
    expect(marker).toMatchObject({ from: old(), to: moved(), completedAt: expect.any(Number) })
    expect(marker).not.toHaveProperty('stateMovedAt')
    // 指针没动，还指着老位置；自述跟着记忆根搬走了
    expect(await readPointer()).toMatchObject({ value: old() })
    await expectStopped('description', 'missing')
    expect(await surveyRoots()).toMatchObject({ kind: 'candidates', options: [{ root: old() }, { root: moved() }] })
    await writePointer({ version: 1, ...moved() })
    await expectStopped('grant', 'mismatch')
    await connectRoot(connecting, moved())
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready', root: moved() })
  })

  describe('搬家标记只差一样，授权就不沿用', () => {
    /** 授权的是 from，指针和自述在 to，标记在 to 里；marker 是标记里要换掉的部分。 */
    async function arrange(from: RootPair, to: RootPair, marker: object): Promise<void> {
      await connected(from)
      await placeRoot(to)
      await writePointer({ version: 1, ...to })
      await writeHostDescription(to.memoryRoot, HOST, { version: 1, host: HOST, usesGlobal: true })
      await writeRelocationMarker(to.memoryRoot, { version: 1, from, to, startedAt: 1, stateMovedAt: 2, completedAt: 3, ...marker })
    }

    it('一样都不差：沿用', async () => {
      await arrange(old(), moved(), {})
      expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready', root: moved() })
    })

    it.each([
      ['从哪搬的本机状态目录不同', () => ({ from: { ...old(), localStateDir: join(w.home, '别处') } })],
      ['搬到哪的本机状态目录不同', () => ({ to: { ...moved(), localStateDir: join(w.home, '别处') } })],
      ['从哪搬的记忆根不同', () => ({ from: { ...old(), memoryRoot: join(w.home, '别处') } })],
      ['搬到哪的记忆根不同', () => ({ to: { ...moved(), memoryRoot: join(w.home, '别处') } })],
      ['本机状态目录没搬', () => ({ stateMovedAt: undefined })],
    ])('%s', async (_label, marker) => {
      await arrange(old(), moved(), marker())
      await expectStopped('grant', 'mismatch')
    })

    it('没写完成：当作还在搬', async () => {
      await arrange(old(), moved(), { completedAt: undefined })
      await expectStopped('relocation', 'unfinished')
    })

    it('不是 DSH 会搬的那两处：标记写得再全也要重新接入', async () => {
      const custom = (name: string) => ({ memoryRoot: join(w.home, name, 'memories'), localStateDir: join(w.home, name, 'state') })
      await arrange(custom('甲'), custom('乙'), {})
      await expectStopped('grant', 'mismatch')
    })
  })

  it('没写完的标记里是别的机器的路径：照常能用', async () => {
    const root = await connected()
    const elsewhere = { memoryRoot: '/home/someone/.dsh/memories', localStateDir: '/home/someone/.dsh/plastic-memory/k' }
    await writeRelocationMarker(root.memoryRoot, { version: 1, from: elsewhere, to: { memoryRoot: '/home/someone/new', localStateDir: '/home/someone/state' }, startedAt: 1 })
    expect(await untouched(() => checkAccess(HOST))).toMatchObject({ kind: 'ready' })
  })

  it('老位置上留着一份没搬成的标记：DSH 照旧用老位置，这里也能用', async () => {
    const root = await connected(old())
    await writeRelocationMarker(root.memoryRoot, { version: 1, from: old(), to: moved(), startedAt: 1 })
    expect(await untouched(() => checkAccess(HOST))).toMatchObject({ kind: 'ready', root: old() })
  })
})

describe('接入写下什么', () => {
  it('授权、自述、共享设置各在约定的位置，宿主名都是传进来的', async () => {
    const before = Date.now()
    const root = await connected()
    const grant = JSON.parse(await readFile(join(w.userDir, 'grants', `${HOST}.json`), 'utf8')) as { memory: { grantedAt: number } }
    expect(grant).toEqual({ version: 1, host: HOST, ...root, memory: { grantedAt: expect.any(Number) } })
    expect(grant.memory.grantedAt).toBeGreaterThanOrEqual(before)
    expect(await readHostDescription(root.memoryRoot, HOST)).toEqual({ kind: 'valid', value: { version: 1, host: HOST, pluginVersion: '0.3.0', usesGlobal: true } })
    expect(JSON.parse(await readFile(settingsFile(root.memoryRoot), 'utf8'))).toEqual({ version: 1, writtenBy: { host: HOST }, values: connecting.settings })
  })

  it.each([
    ['版本更高', JSON.stringify({ version: 2, values: {} }), 'needs-upgrade'],
    ['解析不了', '{ 坏的', 'needs-upgrade'],
    ['读得出', JSON.stringify({ version: 1, writtenBy: { host: 'dsh' }, values: { template: 'coding' } }), 'kept'],
  ])('已经有共享设置（%s）：一个字节不动', async (_label, text, settings) => {
    const root = await placeRoot(moved())
    await mkdir(dirname(settingsFile(root.memoryRoot)), { recursive: true })
    await writeFile(settingsFile(root.memoryRoot), text)
    expect(await connectRoot(connecting, root)).toEqual({ kind: 'connected', root, settings })
    expect(await readFile(settingsFile(root.memoryRoot), 'utf8')).toBe(text)
  })

  it.each(['{"version":1}', '{ 坏的'])('没有共享设置、有 DSH 的自述（%s）：不补写，等 DSH 写', async description => {
    const root = await placeRoot(moved())
    await mkdir(join(root.memoryRoot, '.state/hosts'), { recursive: true })
    await writeFile(join(root.memoryRoot, '.state/hosts/dsh.json'), description)
    expect(await connectRoot(connecting, root)).toMatchObject({ kind: 'connected', settings: 'needs-dsh' })
    expect(await exists(settingsFile(root.memoryRoot))).toBe(false)
  })
})

describe('用不用全局记忆', () => {
  const descriptionFile = () => join(w.N, '.state/hosts', `${HOST}.json`)

  it.each([
    ['写坏了', '{ 坏的'],
    ['版本更高', JSON.stringify({ version: 2, usesGlobal: true })],
    ['没有这一项', JSON.stringify({ version: 1, host: HOST })],
    ['写的是不用', JSON.stringify({ version: 1, host: HOST, usesGlobal: false })],
  ])('自述%s：不用全局，也不补写', async (_label, text) => {
    await connected()
    await writeFile(descriptionFile(), text)
    expect(await untouched(() => checkAccess(HOST))).toEqual({ kind: 'ready', root: moved(), usesGlobal: false })
  })

  it('接入写到一半、自述还没写进去就断了：不能用，重新接入一次就好', async () => {
    const root = await placeRoot(moved())
    writeFaults.before = (_op, path) => { if (path.includes(HOST) && path.includes('hosts')) throw new Error('断在这里') }
    await expect(connectRoot(connecting, root)).rejects.toThrow('断在这里')
    writeFaults.before = undefined
    await expectStopped('description', 'missing')
    expect(await connectRoot(connecting, root)).toMatchObject({ kind: 'connected' })
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready' })
  })

  it.skipIf(!canDenyAccess)('自述在、没有权限读内容：确定在，算登记过，不用全局', async () => {
    await connected()
    await chmod(descriptionFile(), 0o000)
    expect(await checkAccess(HOST)).toEqual({ kind: 'ready', root: moved(), usesGlobal: false })
  })

  it.skipIf(!canDenyAccess)('放自述的目录列得出、进不去：确认不了自述在不在，停下', async () => {
    await connected()
    await chmod(dirname(descriptionFile()), 0o444)
    try {
      expect(await checkAccess(HOST)).toMatchObject({ kind: 'stopped', step: 'description', problem: 'unreadable', message: expect.stringContaining(descriptionFile()) })
    } finally {
      await chmod(dirname(descriptionFile()), 0o755)
    }
  })

  it.skipIf(!reportsNotDirectory)('放自述的位置被普通文件占着：接入写不进自述，之后答停下，不答能用', async () => {
    const root = await placeRoot(moved())
    await mkdir(join(w.N, '.state'), { recursive: true })
    await writeFile(join(w.N, '.state/hosts'), '')
    await expect(connectRoot(connecting, root)).rejects.toThrow()
    expect(await readHostGrant(HOST)).toMatchObject({ kind: 'valid' })
    await expectStopped('description', 'unreadable')
  })

  it('自述被删：停下，要重新接入，不补写', async () => {
    await connected()
    await rm(descriptionFile())
    await expectStopped('description', 'missing')
  })
})

describe('换接另一份', () => {
  const customRoot = () => join(w.home, '另一份/memories')
  const other = (): RootPair => ({ memoryRoot: customRoot(), localStateDir: stateDirIn(join(w.home, '.dsh'), customRoot()) })
  /** 删这个宿主在 root 上的自述时出错。 */
  const failToDeleteAt = (root: string) => {
    writeFaults.before = (op, path) => { if (op === 'rm' && path === join(root, '.state/hosts', `${HOST}.json`)) throw new Error('删不掉') }
  }

  /** 两个正常配置的 DSH 各开过一份，已经接入前一份；后一份在候选里。 */
  async function connectedWithCandidate(): Promise<void> {
    await openWithDsh(w.N)
    expect(await connectRoot(connecting, moved())).toMatchObject({ kind: 'connected' })
    await openWithDsh(customRoot())
    expect(await surveyRoots()).toMatchObject({ kind: 'candidates', options: [{ root: moved() }, { root: other() }] })
  }

  it('旧的那一份上不留自述；之后撤销，两份上都没有', async () => {
    await connectedWithCandidate()
    expect(await connectRoot(connecting, other())).toMatchObject({ kind: 'connected' })
    expect(await listHosts(w.N)).toEqual(['dsh'])
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready', root: other() })
    await revokeAccess(HOST)
    expect(await listHosts(w.N)).toEqual(['dsh'])
    expect(await listHosts(customRoot())).toEqual(['dsh'])
  })

  it('旧的那一份上的自述删不掉：不换，授权、指针都没变，原来那一份照常能用', async () => {
    await connectedWithCandidate()
    failToDeleteAt(w.N)
    await untouched(() => expect(connectRoot(connecting, other())).rejects.toThrow('删不掉'))
    writeFaults.before = undefined
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready', root: moved() })
    expect(await connectRoot(connecting, other())).toMatchObject({ kind: 'connected' })
    expect(await listHosts(w.N)).toEqual(['dsh'])
  })

  it('DSH 搬过家，授权还记着老位置：重新接入时不经老位置的链接删掉新位置的自述', async () => {
    await rememberAt(w.O, '周末去海边看日出')
    await connectRoot(connecting, old())
    await withPlugin({}, async () => {})
    const deleted: string[] = []
    writeFaults.before = (op, path) => { if (op === 'rm' && path.endsWith(`${HOST}.json`)) deleted.push(path) }
    expect(await connectRoot(connecting, moved())).toMatchObject({ kind: 'connected' })
    expect(deleted).toEqual([])
    expect(await readHostGrant(HOST)).toMatchObject({ value: moved() })
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready', root: moved() })
  })

  it('记忆根没换、只换了本机状态目录：不删自述', async () => {
    const root = await connected({ memoryRoot: customRoot(), localStateDir: join(w.home, '另一份/state') })
    const switched = { ...root, localStateDir: join(w.home, '另一份/state2') }
    await mkdir(switched.localStateDir)
    await writePointerCandidate('dsh', { version: 1, ...switched })
    failToDeleteAt(root.memoryRoot)
    expect(await connectRoot(connecting, switched)).toMatchObject({ kind: 'connected' })
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready', root: switched })
  })

  it('撤销时自述删不掉：授权立刻失效、位置还记着，指针换到了别处也能接着删', async () => {
    await connectedWithCandidate()
    await writePointer({ version: 1, ...other() })
    failToDeleteAt(w.N)
    await expect(revokeAccess(HOST)).rejects.toThrow('删不掉')
    writeFaults.before = undefined
    const grant = await readHostGrant(HOST)
    expect(grant).toEqual({ kind: 'valid', value: { version: 1, host: HOST, ...moved() } })
    await writePointer({ version: 1, ...moved() })
    await expectStopped('grant', 'missing')
    await writePointer({ version: 1, ...other() })
    await revokeAccess(HOST)
    expect(await listHosts(w.N)).toEqual(['dsh'])
    expect(await readHostGrant(HOST)).toEqual({ kind: 'missing' })
  })
})

describe('撤销', () => {
  it('授权文件和自己的自述都不在，别的都留着；再撤销一次不报错，之后还能重新接入', async () => {
    const root = await connected()
    await writeHostDescription(root.memoryRoot, 'dsh', { version: 1 })
    await revokeAccess(HOST)
    expect(await readdir(join(w.userDir, 'grants'))).toEqual([])
    expect(await listHosts(root.memoryRoot)).toEqual(['dsh'])
    expect(await readPointer()).toMatchObject({ value: root })
    await expectStopped('grant', 'missing')
    await untouched(() => revokeAccess(HOST))
    await connectRoot(connecting, root)
    expect(await checkAccess(HOST)).toMatchObject({ kind: 'ready' })
  })

  it('授权文件坏了也撤得掉', async () => {
    const root = await connected()
    await writeFile(join(w.userDir, 'grants', `${HOST}.json`), '{ 坏的')
    await revokeAccess(HOST)
    expect(await readHostGrant(HOST)).toEqual({ kind: 'missing' })
    expect(await listHosts(root.memoryRoot)).toEqual([])
  })
})
