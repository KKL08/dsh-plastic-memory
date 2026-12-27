import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'

// 测试进程的家目录隔离：根配置的 globalSetup（本文件默认导出）在任何测试文件导入前建本轮隔离根，把家目录那组变量都指进去，
// worker 继承；每个 project 的第一个 setup（home-guard.setup.ts）再核一遍，不在根内就让这个文件一条都不跑。
// 只设 DSH_HOME 时 HOME、XDG_* 还是真的：哪条用例漏了 DSH_HOME、回落到 homedir()，就写进真实家目录。

/** 本轮隔离根所在的环境变量：globalSetup 建根后写进去，worker 继承，守卫和 dsh-home.setup.ts 从它取根。 */
export const ISOLATION_ROOT_ENV = 'PM_TEST_ISOLATION_ROOT'

/** 守卫核对的家目录变量：dsh 和插件、宿主、包管理器找家目录时读的几项，加上插件自己的用户目录 PLASTIC_MEMORY_HOME。USERPROFILE 是 Windows 上 os.homedir() 看的那一项。 */
export const HOME_VARS = [
  'HOME', 'USERPROFILE', 'CFFIXED_USER_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'DSH_AGENTS_HOME', 'DSH_HOME',
  'PLASTIC_MEMORY_HOME',
] as const

/**
 * 隔离根里的布局：HOME 在 `<根>/home`，XDG_* 按惯例在它下面；DSH_HOME、DSH_AGENTS_HOME、PLASTIC_MEMORY_HOME 在根下另开目录，
 * 合法写入都不落在 `HOME/.dsh`、`HOME/.agents`、`HOME/.lightcone` 下，结束检查只要那三处有东西就是漏设了变量。
 */
export function isolatedEnv(root: string): Record<(typeof HOME_VARS)[number], string> {
  const home = join(root, 'home')
  return {
    HOME: home,
    USERPROFILE: home,
    CFFIXED_USER_HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    DSH_AGENTS_HOME: join(root, 'agents'),
    DSH_HOME: join(root, 'dsh'),
    PLASTIC_MEMORY_HOME: join(root, 'plastic-memory'),
  }
}

/** 本轮隔离根：globalSetup 没跑过（环境里没有）就抛错。 */
export function isolationRoot(env: NodeJS.ProcessEnv = process.env): string {
  const root = env[ISOLATION_ROOT_ENV]
  if (root === undefined) throw new Error(`家目录守卫：没有本轮隔离根（${ISOLATION_ROOT_ENV} 未设置），根配置的 globalSetup 没有跑`)
  return root
}

/** 路径的 realpath；路径还不存在时取最近已存在的父目录的 realpath，再接上不存在的那几级。 */
function realpathOfNearest(path: string): string {
  const absolute = resolve(path)
  for (let p = absolute; ; p = dirname(p)) {
    try {
      return join(realpathSync(p), relative(p, absolute))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

/** path 在 dir 之内（含 dir 本身）：两边 realpath 后按路径分隔符边界比，`/T/pm-abcd` 不算在 `/T/pm-abc` 之内。 */
export function isWithin(path: string, dir: string): boolean {
  const real = realpathOfNearest(path)
  const base = realpathOfNearest(dir)
  return real === base || real.startsWith(base + sep)
}

/**
 * 测试文件导入前的核对：HOME_VARS 每一项都设了、realpath 都在本轮隔离根之内，否则抛错并列出不合格的变量。
 * 抛错时 Vitest 把这个测试文件判失败，文件本身不导入。
 */
export function assertIsolated(env: NodeJS.ProcessEnv = process.env): void {
  const root = isolationRoot(env)
  const outside = HOME_VARS.filter(name => env[name] === undefined || !isWithin(env[name], root))
  if (outside.length > 0) {
    throw new Error(`家目录守卫：这些变量不在本轮隔离根 ${root} 之内，测试文件不跑：\n${outside.map(name => `  ${name}=${env[name] ?? '（未设置）'}`).join('\n')}`)
  }
}

/** 假家目录 `.dsh`、`.agents`、`.lightcone` 下的全部条目（绝对路径）；没有这三个目录就是空。 */
function homeLeftovers(home: string): string[] {
  return ['.dsh', '.agents', '.lightcone'].flatMap(name => {
    const dir = join(home, name)
    return existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(entry => join(dir, entry)).sort() : []
  })
}

/**
 * 同一进程里建过的隔离根记在 globalThis 上，不看继承来的环境变量：多 project 配置下根配置的 globalSetup 每个 project 加根各跑一遍，
 * 只第一次建根；测试里起的嵌套 Vitest 是新进程，看不到这个标记，会建自己的根，不沿用外层的。
 * teardown 清掉标记：watch 模式改了配置会先跑 teardown 再重新 globalSetup，那一轮要建新根，不能指着已删掉的旧根。
 */
const CREATED_ROOT = Symbol.for('dsh-plastic-memory.test-isolation-root')

/**
 * 根配置的 globalSetup：第一次调用时在系统临时目录建本轮隔离根（mkdtemp，权限 700），把 HOME_VARS 和 ISOLATION_ROOT_ENV
 * 无条件写进 process.env（不管外层原来设没设），之后的调用什么都不做。
 * 只有建根那次返回 teardown：先清掉进程内标记，假家目录 `.dsh`、`.agents`、`.lightcone` 下有东西就抛错列出、保留隔离根；没有就删掉隔离根。
 */
export default function setup(): (() => void) | undefined {
  const marker = globalThis as { [CREATED_ROOT]?: string }
  if (marker[CREATED_ROOT] !== undefined) return undefined
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pm-test-root-')))
  marker[CREATED_ROOT] = root
  const env = isolatedEnv(root)
  for (const dir of [env.HOME, env.DSH_AGENTS_HOME, env.DSH_HOME]) mkdirSync(dir)
  Object.assign(process.env, env, { [ISOLATION_ROOT_ENV]: root })
  return () => {
    delete marker[CREATED_ROOT]
    const leftovers = homeLeftovers(env.HOME)
    if (leftovers.length > 0) {
      throw new Error(`家目录守卫：测试往假家目录写了东西（有用例漏设 DSH_HOME、DSH_AGENTS_HOME 或 PLASTIC_MEMORY_HOME，回落到了家目录），隔离根保留在 ${root}：\n${leftovers.map(path => `  ${path}`).join('\n')}`)
    }
    rmSync(root, { recursive: true, force: true })
  }
}
