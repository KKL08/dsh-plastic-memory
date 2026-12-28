import { mkdir, symlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { stateDirIn } from '../../src/storage/paths.ts'
import { pairingOf } from '../../src/storage/root-pairing.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { exists, relocationHome, type RelocationHome } from '../helpers/relocation-world.ts'

// 一个本机状态目录是不是这个记忆根的。O、S 是老位置的一对，N、T 是新位置的一对。

registerPluginCleanup()

let w: RelocationHome
let dataDir: string
let custom: string
beforeEach(async () => {
  w = await relocationHome()
  dataDir = join(w.home, 'dsh-data')
  custom = join(w.home, '我的数据/memories')
})

const pairing = (memoryRoot: string, localStateDir: string) => pairingOf({ memoryRoot, localStateDir })

/** 整对搬完的样子：两个真实目录在新位置，老位置是链接。 */
async function moveBoth(): Promise<void> {
  for (const [from, to] of [[w.O, w.N], [w.S, w.T]] as const) {
    await mkdir(to, { recursive: true })
    await mkdir(dirname(from), { recursive: true })
    await symlink(to, from, 'junction')
  }
}

describe('本机状态目录配不配得上记忆根', () => {
  it('两个默认位置各是固定的一对，交叉配不上', async () => {
    expect(await pairing(w.N, w.T)).toBe('match')
    expect(await pairing(w.O, w.S)).toBe('match')
    expect(await pairing(w.O, w.T)).toBe('mismatch')
    expect(await pairing(w.N, w.S)).toBe('mismatch')
  })

  it('自定义的记忆根：目录名是它的路径摘要才配得上，在哪个数据目录下都行', async () => {
    expect(await pairing(custom, stateDirIn(dataDir, custom))).toBe('match')
    expect(await pairing(custom, stateDirIn(join(w.home, '.dsh'), custom))).toBe('match')
    expect(await pairing(custom, stateDirIn(dataDir, `${custom}-复制`))).toBe('mismatch')
  })

  it('默认位置的本机状态目录配给别的记忆根：配不上', async () => {
    expect(await pairing(custom, w.T)).toBe('mismatch')
    expect(await pairing(custom, w.S)).toBe('mismatch')
  })

  it('整对搬完之后：老写法、新写法指的是同一份，都配得上；配给别的记忆根仍配不上', async () => {
    await moveBoth()
    for (const root of [w.O, w.N]) for (const state of [w.S, w.T, stateDirIn(dataDir, w.O)]) expect(await pairing(root, state)).toBe('match')
    for (const state of [w.S, w.T]) expect(await pairing(custom, state)).toBe('mismatch')
  })

  it('状态目录按实际位置认：经过链接、改了大小写，结论不变', async ctx => {
    const other = stateDirIn(dataDir, `${custom}-复制`)
    const own = stateDirIn(dataDir, custom)
    for (const [index, dir] of [other, own].entries()) {
      await mkdir(dir, { recursive: true })
      await symlink(dir, join(w.home, `链接${index}`), 'junction')
    }
    expect(await pairing(custom, join(w.home, '链接0'))).toBe('mismatch')
    expect(await pairing(custom, join(w.home, '链接1'))).toBe('match')
    const upper = (dir: string) => join(dataDir, 'PLASTIC-MEMORY', basename(dir))
    ctx.skip(!(await exists(upper(own))), '这个文件系统区分大小写，换了大小写就是另一个目录')
    expect(await pairing(custom, upper(other))).toBe('mismatch')
    expect(await pairing(custom, upper(own))).toBe('match')
  })

  it('DSH 起名的目录本身是链接、指向别的名字：按 DSH 起的名字认', async () => {
    const target = join(w.home, '外接盘/state')
    await mkdir(target, { recursive: true })
    for (const [root, verdict] of [[custom, 'match'], [`${custom}-复制`, 'mismatch']] as const) {
      const dir = stateDirIn(dataDir, root)
      await mkdir(dirname(dir), { recursive: true })
      await symlink(target, dir, 'junction')
      expect(await pairing(custom, dir)).toBe(verdict)
    }
  })

  it('DSH 起名的目录是链接、指向别的记忆根的：按指向的那一份认', async () => {
    const other = stateDirIn(dataDir, `${custom}-复制`)
    await mkdir(other, { recursive: true })
    await symlink(other, stateDirIn(dataDir, custom), 'junction')
    expect(await pairing(custom, stateDirIn(dataDir, custom))).toBe('mismatch')
  })

  it('不是 DSH 起的目录名：判断不了', async () => {
    expect(await pairing(custom, join(w.home, '我的数据/state'))).toBe('unknown')
    expect(await pairing(custom, join(w.home, '0123456789abcdef'))).toBe('unknown')
  })
})
