import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import config from '../../../vitest.config.ts'
import setup, { assertIsolated, HOME_VARS, ISOLATION_ROOT_ENV, isolatedEnv, isolationRoot, isWithin } from '../../home-guard.ts'

// 测试进程的家目录隔离：根配置的 globalSetup 建本轮隔离根，每个 project 第一个 setup 复核，结束时查假家目录。
// 嵌套跑 Vitest 的用例里，子进程的 HOME 一律先指到临时探针目录：守卫没生效时写进探针目录，不碰外层的家目录。

const REPO = fileURLToPath(new URL('../../..', import.meta.url))
const GLOBAL_SETUP = join(REPO, 'tests', 'home-guard.ts')
const GUARD_SETUP = join(REPO, 'tests', 'home-guard.setup.ts')
const DSH_HOME_SETUP = join(REPO, 'tests', 'dsh-home.setup.ts')

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})
async function scratch(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pm-home-guard-')))
  dirs.push(dir)
  return dir
}

/**
 * 在 dir 里嵌套跑一轮 Vitest：写好配置和探针 spec，子进程的 TMPDIR 指到 dir/tmp（隔离根建在这里，跑完看得到剩没剩），
 * 家目录那组变量先按隔离布局指到 dir/probe-home 下（extraEnv 可以再覆盖）。返回退出码和合并的输出。
 */
async function nestedRun(dir: string, configBody: string, specs: Record<string, string>, extraEnv: Record<string, string> = {}) {
  const probeHome = join(dir, 'probe-home')
  await mkdir(join(dir, 'tmp'))
  await mkdir(probeHome)
  await symlink(join(REPO, 'node_modules'), join(dir, 'node_modules'), 'junction')
  await writeFile(join(dir, 'vitest.config.mts'), `export default ${configBody}\n`)
  for (const [name, body] of Object.entries(specs)) await writeFile(join(dir, name), body)
  const env = { ...process.env, ...isolatedEnv(probeHome), TMPDIR: join(dir, 'tmp'), TEMP: join(dir, 'tmp'), TMP: join(dir, 'tmp'), ...extraEnv }
  const run = spawnSync(process.execPath, [join(REPO, 'node_modules/vitest/vitest.mjs'), 'run', '--config', join(dir, 'vitest.config.mts')], {
    cwd: dir, env, encoding: 'utf8', timeout: 50_000,
  })
  return { status: run.status, output: `${run.stdout}\n${run.stderr}`, probeHome, tmp: join(dir, 'tmp') }
}

describe('启动前门禁', () => {
  it('node 项目里家目录那组变量都在本轮隔离根内，os.homedir() 跟着指进去', () => {
    const root = isolationRoot()
    const home = join(root, 'home')
    expect({
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      CFFIXED_USER_HOME: process.env.CFFIXED_USER_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME,
      PLASTIC_MEMORY_HOME: process.env.PLASTIC_MEMORY_HOME,
    }).toEqual({
      HOME: home,
      USERPROFILE: home,
      CFFIXED_USER_HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      DSH_AGENTS_HOME: join(root, 'agents'),
      PLASTIC_MEMORY_HOME: join(root, 'plastic-memory'),
    })
    // node 项目的 dsh-home.setup.ts 给每个测试文件在根里另开一个 DSH_HOME
    expect(process.env.DSH_HOME!.startsWith(join(root, 'dsh-'))).toBe(true)
    expect(homedir()).toBe(home)
    expect(isWithin(root, tmpdir())).toBe(true)
    expect(isWithin(root, userInfo().homedir)).toBe(false)
  })

  it('漏设 DSH_HOME 的用例装配插件写进假家目录：这一轮非零退出、列出 .dsh/plastic-memory 下的路径，外层假家目录不受影响', async () => {
    const dir = await scratch()
    const probe = `
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { apply, Config } from ${JSON.stringify(join(REPO, 'src', 'index.ts'))}
it('漏设 DSH_HOME 后装配插件、写一条记忆', async () => {
  delete process.env.DSH_HOME
  const tools = new Map()
  const ctx = {
    tools: { register: (def) => { tools.set(def.name, def); return () => {} } },
    on: () => () => {},
    get: () => undefined,
    inject: () => () => {},
    effect: () => () => {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  const cwd = mkdtempSync(join(tmpdir(), 'probe-cwd-'))
  await apply(ctx as never, new Config({ memoryRoot: mkdtempSync(join(tmpdir(), 'probe-memory-')) } as never))
  const exec = { signal: new AbortController().signal, agent: { session: { header: { id: 'sess-probe', cwd }, seq: 1, requestHeader: () => undefined }, options: { provider: 'p', model: 'm' } } }
  const saved = await tools.get('memory_save').execute({
    action: 'create', name: '探针', summary: '探针', content: '探针写一条', type: 'preference', scope: 'workspace', sourceMode: 'agent-inferred', tags: [], force: true,
  }, exec as never)
  expect(saved).toMatchObject({ kind: 'saved' })
})
`
    const run = await nestedRun(dir, `{ test: { include: ['*.spec.ts'], globalSetup: [${JSON.stringify(GLOBAL_SETUP)}], setupFiles: [${JSON.stringify(GUARD_SETUP)}], sequence: { setupFiles: 'list' } } }`, { 'probe.spec.ts': probe })
    expect(run.status, run.output).not.toBe(0)
    expect(run.output).toContain('1 passed')
    const kept = /隔离根保留在 (\S+)：/.exec(run.output)?.[1]
    expect(kept, run.output).toBeDefined()
    expect(kept!.startsWith(run.tmp + sep)).toBe(true)
    expect(run.output).toContain(join(kept!, 'home', '.dsh', 'plastic-memory') + sep)
    expect(await readdir(join(kept!, 'home', '.dsh', 'plastic-memory'))).not.toEqual([])
    expect(await readdir(run.probeHome)).toEqual([])
    expect(existsSync(join(process.env.HOME!, '.dsh'))).toBe(false)
    expect(existsSync(join(process.env.HOME!, '.agents'))).toBe(false)
  }, 60_000)

  it('漏设 PLASTIC_MEMORY_HOME 的用例写路径指针，写进假家目录：这一轮非零退出、列出 .lightcone 下的路径', async () => {
    const dir = await scratch()
    const probe = `
import { it } from 'vitest'
import { createPointer } from ${JSON.stringify(join(REPO, 'src', 'storage', 'user-pointer.ts'))}
it('漏设 PLASTIC_MEMORY_HOME 后写指针', async () => {
  delete process.env.PLASTIC_MEMORY_HOME
  await createPointer({ version: 1, memoryRoot: '/a', localStateDir: '/b' })
})
`
    const run = await nestedRun(dir, `{ test: { include: ['*.spec.ts'], globalSetup: [${JSON.stringify(GLOBAL_SETUP)}], setupFiles: [${JSON.stringify(GUARD_SETUP)}], sequence: { setupFiles: 'list' } } }`, { 'probe.spec.ts': probe })
    expect(run.status, run.output).not.toBe(0)
    expect(run.output).toContain('1 passed')
    expect(run.output).toContain(join('home', '.lightcone', 'plastic-memory', 'pointer.json'))
    expect(await readdir(run.probeHome)).toEqual([])
  }, 60_000)
})

describe('每个 project 的守卫', () => {
  async function isolated() {
    const root = join(await scratch(), 'pm-abc')
    await mkdir(root)
    return { root, env: { ...isolatedEnv(root), [ISOLATION_ROOT_ENV]: root } }
  }

  it('家目录那组变量都在隔离根内：放行', async () => {
    const { env } = await isolated()
    expect(() => assertIsolated(env)).not.toThrow()
  })

  it('HOME 是真实家目录：抛错并点名 HOME', async () => {
    const { env } = await isolated()
    expect(() => assertIsolated({ ...env, HOME: userInfo().homedir })).toThrow(/HOME=/)
  })

  it('HOME 在隔离根外：抛错', async () => {
    const { env } = await isolated()
    const elsewhere = await scratch()
    expect(() => assertIsolated({ ...env, HOME: elsewhere })).toThrow(/HOME=/)
  })

  it('HOME 指到同前缀的兄弟目录（根 pm-abc、HOME 是 pm-abcd）：抛错', async () => {
    const { root, env } = await isolated()
    await mkdir(`${root}d`)
    expect(() => assertIsolated({ ...env, HOME: `${root}d` })).toThrow(/HOME=/)
  })

  it('HOME 是隔离根里指向外面的符号链接：按 realpath 判在根外，抛错', async () => {
    const { root, env } = await isolated()
    const link = join(root, 'home-link')
    await symlink(await scratch(), link)
    expect(() => assertIsolated({ ...env, HOME: link })).toThrow(/HOME=/)
  })

  it('HOME 以外的变量在隔离根外：同样抛错并点名那一项', async () => {
    const { env } = await isolated()
    const elsewhere = await scratch()
    for (const name of HOME_VARS.filter(n => n !== 'HOME')) {
      expect(() => assertIsolated({ ...env, [name]: elsewhere }), name).toThrow(new RegExp(`${name}=`))
    }
  })

  it('某一项没设或没有隔离根：抛错', async () => {
    const { env } = await isolated()
    expect(() => assertIsolated({ ...env, XDG_STATE_HOME: undefined })).toThrow(/XDG_STATE_HOME=（未设置）/)
    expect(() => assertIsolated({ ...env, [ISOLATION_ROOT_ENV]: undefined })).toThrow(new RegExp(ISOLATION_ROOT_ENV))
  })

  it('守卫抛错时测试文件不导入：这一轮非零退出，文件顶层的写入没有发生', async () => {
    const dir = await scratch()
    const root = join(dir, 'pm-abc')
    await mkdir(root)
    await mkdir(`${root}d`)
    const marker = join(dir, 'imported')
    const probe = `import { writeFileSync } from 'node:fs'\nimport { it } from 'vitest'\nwriteFileSync(${JSON.stringify(marker)}, '')\nit('导入了', () => {})\n`
    const run = await nestedRun(dir, `{ test: { include: ['*.spec.ts'], setupFiles: [${JSON.stringify(GUARD_SETUP)}] } }`, { 'probe.spec.ts': probe }, {
      ...isolatedEnv(root), [ISOLATION_ROOT_ENV]: root, HOME: `${root}d`,
    })
    expect(run.status, run.output).not.toBe(0)
    expect(run.output).toContain('家目录守卫')
    expect(existsSync(marker)).toBe(false)
  }, 60_000)

  it('两个 project 的 setupFiles 第一项都是守卫，根配置挂 globalSetup、setup 按列表顺序跑', () => {
    const test = config.test!
    expect(test.globalSetup).toEqual(['tests/home-guard.ts'])
    expect(test.sequence?.setupFiles).toBe('list')
    const projects = test.projects as Array<{ test: { name: string; setupFiles: string[] } }>
    expect(projects.length).toBeGreaterThan(0)
    for (const project of projects) expect(project.test.setupFiles[0], project.test.name).toBe('tests/home-guard.setup.ts')
  })
})

describe('globalSetup 跑多遍', () => {
  it('teardown 之后同一进程再跑一轮（watch 模式改配置后先关再重启）：重新建根，环境指向还在的新根', () => {
    const names = [...HOME_VARS, ISOLATION_ROOT_ENV]
    const saved = Object.fromEntries(names.map(name => [name, process.env[name]]))
    const roots: string[] = []
    try {
      const first = setup()
      roots.push(process.env[ISOLATION_ROOT_ENV]!)
      expect(first).toBeTypeOf('function')
      first!()
      const second = setup()
      roots.push(process.env[ISOLATION_ROOT_ENV]!)
      expect(second).toBeTypeOf('function')
      expect(roots[1]).not.toBe(roots[0])
      expect(existsSync(process.env.HOME!)).toBe(true)
      expect(existsSync(process.env.DSH_HOME!)).toBe(true)
      second!()
      expect(roots.filter(root => existsSync(root))).toEqual([])
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name]
        else process.env[name] = saved[name]
      }
      for (const root of roots) rmSync(root, { recursive: true, force: true })
    }
  })

  it('两个 project 加根跑三遍只建一个隔离根：各 project 的 HOME、DSH_HOME 都在同一个根下，跑完根删掉、不剩别的根', async () => {
    const dir = await scratch()
    const log = join(dir, 'probe.jsonl')
    const probe = `
import { appendFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { it } from 'vitest'
it('记下拿到的环境和这时系统临时目录里有几个根', () => {
  const roots = readdirSync(tmpdir()).filter(name => name.startsWith('pm-test-root-'))
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ root: process.env.${ISOLATION_ROOT_ENV}, HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME, roots }) + '\\n')
})
`
    const run = await nestedRun(dir, `{ test: { include: ['*.spec.ts'], globalSetup: [${JSON.stringify(GLOBAL_SETUP)}], sequence: { setupFiles: 'list' }, projects: [
      { extends: true, test: { name: 'a', setupFiles: [${JSON.stringify(GUARD_SETUP)}, ${JSON.stringify(DSH_HOME_SETUP)}] } },
      { extends: true, test: { name: 'b', setupFiles: [${JSON.stringify(GUARD_SETUP)}] } },
    ] } }`, { 'probe.spec.ts': probe })
    expect(run.status, run.output).toBe(0)
    const seen = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { root: string; HOME: string; DSH_HOME: string; roots: string[] })
    expect(seen).toHaveLength(2)
    expect(new Set(seen.map(s => s.root)).size).toBe(1)
    const root = seen[0]!.root
    expect(root.startsWith(run.tmp + sep)).toBe(true)
    for (const s of seen) {
      expect(s.HOME).toBe(join(root, 'home'))
      expect(s.DSH_HOME.startsWith(root + sep)).toBe(true)
      expect(s.roots).toEqual([basename(root)])
    }
    expect(seen.map(s => s.DSH_HOME)).toContain(join(root, 'dsh'))
    expect(await readdir(run.tmp)).toEqual([])
    expect(await readdir(run.probeHome)).toEqual([])
  }, 60_000)
})
