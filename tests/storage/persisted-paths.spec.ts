import { homedir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { legacyMemoryRoot, persistedPathsOf, userMemoryRoot } from '../../src/storage/paths.ts'

// 记忆根下的绝对路径在落盘数据里的写法：记忆根在用户目录下的缺省位置时按老位置写，别的根原样。只算字符串，不碰磁盘。

const HOME = resolve(sep, 'home', 'u')
const NEW = join(HOME, '.lightcone', 'plastic-memory', 'memories')
const OLD = join(HOME, '.dsh', 'memories')

beforeEach(() => {
  vi.stubEnv('HOME', HOME)
  vi.stubEnv('USERPROFILE', HOME)
  vi.stubEnv('PLASTIC_MEMORY_HOME', undefined)
})
afterEach(() => { vi.unstubAllEnvs() })

describe('两个固定位置', () => {
  it('新位置在用户目录下，跟着 PLASTIC_MEMORY_HOME 走；老位置在家目录的 .dsh 下，不看 DSH_HOME', () => {
    expect(homedir()).toBe(HOME)
    expect(userMemoryRoot()).toBe(NEW)
    vi.stubEnv('PLASTIC_MEMORY_HOME', resolve(sep, 'other'))
    expect(userMemoryRoot()).toBe(resolve(sep, 'other', 'memories'))
    vi.stubEnv('DSH_HOME', join(sep, 'elsewhere'))
    expect(legacyMemoryRoot()).toBe(OLD)
  })
})

describe('记忆根是新位置', () => {
  it.each([
    ['绝对路径', () => NEW],
    ['末尾带斜杠', () => NEW + sep],
    ['相对当前目录', () => relative(process.cwd(), NEW)],
    ['相对写法末尾带斜杠', () => relative(process.cwd(), NEW) + sep],
  ])('%s：写盘用老位置的前缀，读回来是这个进程自己的写法', (_label, rootOf) => {
    const root = rootOf()
    const paths = persistedPathsOf(root)
    for (const rest of [['global'], ['global', '.archive'], ['app-1a2b3c4d', 'a.md']]) {
      expect(paths.store(join(root, ...rest))).toBe(join(OLD, ...rest))
      expect(paths.load(join(OLD, ...rest))).toBe(join(root, ...rest))
    }
    expect(paths.store(NEW)).toBe(OLD)
    expect(paths.storeText(`EACCES: permission denied, open '${join(root, 'global', 'a.md')}'`)).toBe(`EACCES: permission denied, open '${join(OLD, 'global', 'a.md')}'`)
  })

  it('不在记忆根下的路径两个方向都原样，同名前缀的别的目录也一样', () => {
    const paths = persistedPathsOf(NEW)
    for (const path of [`${NEW}-backup${sep}a.md`, join(HOME, '.lightcone'), resolve(sep, 'projects', 'app')]) expect(paths.store(path)).toBe(path)
    for (const path of [`${OLD}-backup${sep}a.md`, join(HOME, '.dsh'), join(NEW, 'global')]) expect(paths.load(path)).toBe(path)
  })

  it('文字里只换记忆根的前缀：同名前缀的目录、更长路径的中间一段、已经是老写法的都不动', () => {
    const paths = persistedPathsOf(NEW)
    const kept = `${NEW}-backup${sep}a.md 和 ${join(sep, 'mnt')}${NEW}${sep}a.md 和 ${join(OLD, 'a.md')}`
    expect(paths.storeText(kept)).toBe(kept)
    expect(paths.storeText(`${join(NEW, 'a.md')} → ${join(NEW, 'b.md')}`)).toBe(`${join(OLD, 'a.md')} → ${join(OLD, 'b.md')}`)
  })

  it('路径里有 $ 也照原样换', () => {
    vi.stubEnv('HOME', resolve(sep, 'home', "$'$&"))
    vi.stubEnv('USERPROFILE', resolve(sep, 'home', "$'$&"))
    expect(persistedPathsOf(userMemoryRoot()).storeText(join(userMemoryRoot(), 'a.md'))).toBe(join(legacyMemoryRoot(), 'a.md'))
  })
})

it.each([
  ['老位置', () => OLD],
  ['自定义的根', () => resolve(sep, 'data', 'memories')],
  ['新位置下面的一层', () => join(NEW, 'inner')],
])('记忆根是%s：都原样，文字里的新位置前缀也不换', (_label, rootOf) => {
  const root = rootOf()
  const paths = persistedPathsOf(root)
  for (const path of [join(root, 'global'), join(NEW, 'global'), join(OLD, 'global')]) {
    expect(paths.store(path)).toBe(path)
    expect(paths.load(path)).toBe(path)
    expect(paths.storeText(path)).toBe(path)
  }
})
