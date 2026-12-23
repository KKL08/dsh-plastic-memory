import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { canRunShellScripts } from '../../helpers/platform.ts'
import { posixPath } from '../../helpers/posix-path.ts'

/** 宿主测试脚本的公共部分：被测的 bash 函数都从这里 source。这些脚本只在 macOS、Linux 上跑，跑 bash 的几组在 Windows 上跳过，静态检查照跑。 */
const COMMON = 'scripts/host-common.sh'

const scratch: string[] = []
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'host-isolation-spec-')))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 往 PATH 前面放一个同名可执行脚本，替掉外部命令（进程边界）。 */
function stubBin(name: string, body: string): string {
  const bin = tempDir()
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return bin
}

/** pnpm 替身报出的包仓库和镜像地址：结果不随本机的 pnpm 配置变。 */
const STUB_STORE = '/stub/pnpm/store/v11'
const STUB_REGISTRY = 'https://registry.example.test/'

/**
 * pnpm 替身，整个文件只建一次：macOS 上每个新建的可执行文件第一次执行都要多花零点几秒。
 * `config get <键>` 回环境变量 STUB_PNPM_<键>（大写、连字符换下划线），没设时和真 pnpm 一样回 undefined；
 * 问到认证 token 就回一个假 token，脚本若去取它，测试能看出来。
 */
const PNPM_STUB_DIR = realpathSync(mkdtempSync(join(tmpdir(), 'host-isolation-pnpm-')))
writeFileSync(join(PNPM_STUB_DIR, 'pnpm'), `#!/bin/sh
case "$1 $2" in
  'store path') echo '${STUB_STORE}' ;;
  'config get')
    case "$3" in
      registry) echo '${STUB_REGISTRY}' ;;
      *authToken*) echo 'stub-secret-authToken' ;;
      *) var="STUB_PNPM_$(printf %s "$3" | tr 'a-z-' 'A-Z_')"; eval "value=\\\${$var:-undefined}"; echo "$value" ;;
    esac ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
afterAll(() => rmSync(PNPM_STUB_DIR, { recursive: true, force: true }))

/** source 公共脚本后跑一段 bash；HOST_TAG 固定，方便断言输出前缀；pnpm 换成替身；开发者环境里的开关清掉。 */
function bash(script: string, env: Record<string, string | undefined> = {}, args: string[] = []) {
  return spawnSync('bash', ['-c', `HOST_TAG=spec; . "${COMMON}"\n${script}`, '_', ...args], {
    env: {
      ...process.env, GITHUB_ACTIONS: undefined, HOST_ISOLATION_STRICT: undefined, HOST_SMOKE_KEEP: undefined,
      ...env, PATH: `${PNPM_STUB_DIR}:${env.PATH ?? process.env.PATH}`,
    },
    encoding: 'utf8',
  })
}

describe.skipIf(!canRunShellScripts)('假家目录判空', () => {
  const check = (dir: string) => bash('host_fake_home_empty "$1"', {}, [dir])

  it('空目录放行', () => {
    const result = check(tempDir())
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
  })

  it('有一个普通文件拦下，并列出它', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'leaked.txt'), 'x')
    const result = check(dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('isolation breach')
    expect(result.stderr).toContain(join(dir, 'leaked.txt'))
  })

  it('只有一个隐藏文件也拦下', () => {
    const dir = tempDir()
    writeFileSync(join(dir, '.npmrc'), 'x')
    const result = check(dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(join(dir, '.npmrc'))
  })

  it('只有一个空子目录也拦下', () => {
    const dir = tempDir()
    mkdirSync(join(dir, '.dsh'))
    const result = check(dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(join(dir, '.dsh'))
  })

  it('只有一个符号链接也拦下，指向不存在的目标同样算', () => {
    const dir = tempDir()
    symlinkSync(join(dir, 'nowhere'), join(dir, 'link'))
    const result = check(dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(join(dir, 'link'))
  })

  it('条目多时只列前 50 条，后面写还有多少条', () => {
    const dir = tempDir()
    for (let i = 0; i < 60; i++) writeFileSync(join(dir, `f${i}`), 'x')
    const result = check(dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('60 entries')
    expect(result.stderr.split('\n').filter(line => line.includes(`${dir}/f`))).toHaveLength(50)
    expect(result.stderr).toContain('10 more')
  })

  it('目录不存在拦下，不当成空', () => {
    const result = check(join(tempDir(), 'missing'))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('missing')
  })
})

/** 在临时 TMPDIR 下跑 host_init，打印它生成的宿主环境和几项状态（临时根随 tempDir 一起删）。 */
function initEnv(extra: Record<string, string> = {}) {
  const tmp = tempDir()
  const result = bash([
    'host_init spec',
    'printf "TMP=%s\\n" "$TMP"',
    'printf "FAKE_HOME=%s\\n" "$FAKE_HOME"',
    'printf "SCRIPT_HOME=%s\\n" "$HOME"',
    'printf "ENV:%s\\n" "${HOST_ISOLATION_ENV[@]}"',
    'env | sed "s/^/EXPORTED:/"',
  ].join('\n'), { REPO: process.cwd(), TMPDIR: tmp, ...extra })
  expect(result.status, result.stderr).toBe(0)
  const lines = result.stdout.trim().split('\n')
  const field = (prefix: string) => lines.find(l => l.startsWith(prefix))!.slice(prefix.length)
  const env = new Map(lines.filter(l => l.startsWith('ENV:')).map(l => l.slice(4).split(/=(.*)/s).slice(0, 2) as [string, string]))
  const exported = lines.filter(l => l.startsWith('EXPORTED:')).map(l => l.slice(9))
  return { tmp: field('TMP='), fakeHome: field('FAKE_HOME='), scriptHome: field('SCRIPT_HOME='), env, exported }
}

describe.skipIf(!canRunShellScripts)('交给宿主的环境', () => {
  it('家目录的几个变量都指到临时根下一个空的假家目录', () => {
    const { tmp, fakeHome, env } = initEnv()
    expect(fakeHome.startsWith(`${tmp}/`)).toBe(true)
    expect(existsSync(fakeHome)).toBe(true)
    expect(env.get('HOME')).toBe(fakeHome)
    expect(env.get('CFFIXED_USER_HOME')).toBe(fakeHome)
    for (const name of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) {
      expect(env.get(name)?.startsWith(`${fakeHome}/`), name).toBe(true)
    }
    // 全局指令目录也显式给到临时根下，不靠假家目录兜
    expect(env.get('DSH_AGENTS_HOME')?.startsWith(`${tmp}/`)).toBe(true)
    expect(env.get('DSH_AGENTS_HOME')?.startsWith(fakeHome)).toBe(false)
  })

  it('包仓库指回真实的那一个，缓存和状态目录在临时根下、假家目录外，只用 pnpm 认的前缀；镜像地址照传', () => {
    const { tmp, fakeHome, env } = initEnv()
    expect(env.get('pnpm_config_store_dir')).toBe(STUB_STORE)
    for (const name of ['cache_dir', 'state_dir']) {
      const value = env.get(`pnpm_config_${name}`)
      expect(value?.startsWith(`${tmp}/`), name).toBe(true)
      expect(value?.startsWith(fakeHome), name).toBe(false)
    }
    // pnpm 11 不认 npm_config_ 前缀的这三项，npm 还会逐项报 Unknown env config
    for (const name of ['store_dir', 'cache_dir', 'state_dir']) expect(env.has(`npm_config_${name}`), name).toBe(false)
    expect(env.get('pnpm_config_registry')).toBe(STUB_REGISTRY)
    expect(env.get('npm_config_registry')).toBe(STUB_REGISTRY)
  })

  /** 用户 npmrc 里不含凭据的网络设置：键名和对应的环境变量。 */
  const NETWORK = { proxy: 'pnpm_config_proxy', 'https-proxy': 'pnpm_config_https_proxy', noproxy: 'pnpm_config_noproxy', cafile: 'pnpm_config_cafile', 'strict-ssl': 'pnpm_config_strict_ssl' }

  it('用户设了代理、证书这些网络设置时照传给宿主里的 pnpm', () => {
    const values = { proxy: 'http://proxy.example.test:3128/', 'https-proxy': 'http://sproxy.example.test:3129/', noproxy: 'internal.example.test', cafile: '/etc/stub/ca.pem', 'strict-ssl': 'false' }
    const stubbed = Object.fromEntries(Object.entries(values).map(([key, value]) => [`STUB_PNPM_${key.toUpperCase().replaceAll('-', '_')}`, value]))
    const { env } = initEnv(stubbed)
    for (const [key, name] of Object.entries(NETWORK)) expect(env.get(name), key).toBe(values[key as keyof typeof values])
  })

  it('没设的网络设置不传；认证 token 无论如何都不传', () => {
    const { env } = initEnv()
    for (const name of Object.values(NETWORK)) expect(env.has(name), name).toBe(false)
    expect([...env].some(([name, value]) => /authToken/i.test(name) || /authToken/i.test(value))).toBe(false)
  })

  it('只交给宿主，不改也不导出到脚本自己的环境', () => {
    const { scriptHome, exported, fakeHome } = initEnv()
    expect(scriptHome).toBe(process.env.HOME)
    expect(exported.some(line => line.includes(fakeHome))).toBe(false)
  })
})

/**
 * 起一个临时根、打真实目录的标记，把标记的修改时间拨到很早，再跑 after：
 * 之后在真实目录里新建的文件一定比标记新，不靠真实时间的先后。
 */
function realHomeRun(real: string, after: string, env: Record<string, string | undefined> = {}) {
  const tmp = tempDir()
  return bash([
    'host_init spec',
    'host_mark_real_home',
    'touch -t 200001010000 "$MARKER"',
    after,
    'status=0; host_assert_isolated || status=$?',
    'printf "NOTE=%s\\n" "$ISOLATION_NOTE"',
    'rm -rf "$TMP"',
    'exit "$status"',
  ].join('\n'), { REPO: process.cwd(), TMPDIR: tmp, DSH_HOME_REAL: real, ...env })
}

/** 一个已有的真实目录：给出的子目录和根自己的修改时间都拨到标记之前。 */
function existingRealDir(...subdirs: string[]): string {
  const real = tempDir()
  for (const name of subdirs) mkdirSync(join(real, name))
  writeFileSync(join(real, 'old.txt'), 'x')
  for (const path of [...subdirs.map(name => join(real, name)), join(real, 'old.txt'), real]) spawnSync('touch', ['-t', '199901010000', path])
  return real
}

describe.skipIf(!canRunShellScripts)('真实目录的修改时间清单', () => {
  /** 真实目录里有旧文件（早于标记），跑的过程中再写一个新文件。 */
  function touchedReal() {
    const real = existingRealDir()
    return { real, write: `printf x > "${join(real, 'dialogue-records.sqlite')}"` }
  }

  it('本机默认只警告：列出变过的文件，结果仍通过', () => {
    const { real, write } = touchedReal()
    const result = realHomeRun(real, write)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toContain('warning')
    expect(result.stderr).toContain('dialogue-records.sqlite')
    expect(result.stderr).not.toContain('old.txt')
    // 新文件和它所在的根目录（目录项变了）各算一条
    expect(result.stdout).toMatch(/NOTE=.*2 entries changed.*warning/)
  })

  it('在 CI 上有命中判失败，报 isolation breach 并列出文件', () => {
    const { real, write } = touchedReal()
    const result = realHomeRun(real, write, { GITHUB_ACTIONS: 'true' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('spec: real dsh home was written to (isolation breach)')
    expect(result.stderr).toContain('dialogue-records.sqlite')
  })

  it('开关只能收紧：本机设 1 按失败算，在 CI 上设 0 仍按失败算', () => {
    const strict = touchedReal()
    expect(realHomeRun(strict.real, strict.write, { HOST_ISOLATION_STRICT: '1' }).status).toBe(1)
    const onCi = touchedReal()
    const result = realHomeRun(onCi.real, onCi.write, { GITHUB_ACTIONS: 'true', HOST_ISOLATION_STRICT: '0' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('isolation breach')
  })

  it('警告清单只列前 50 条，后面写还有多少条', () => {
    const real = existingRealDir()
    // 60 个新文件，加上根目录自己，一共 61 条
    const result = realHomeRun(real, `for i in $(seq 1 60); do : > "${real}/f$i"; done`)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr.split('\n').filter(line => line.startsWith(`    ${real}`))).toHaveLength(50)
    expect(result.stderr).toContain('11 more')
    expect(result.stdout).toMatch(/NOTE=.*61 entries changed/)
  })

  it('真实目录从头到尾不存在不算出错，也没有警告', () => {
    const result = realHomeRun(join(tempDir(), 'never'), ':', { HOST_ISOLATION_STRICT: '1' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('untouched')
  })

  it('开跑时还在、跑的过程中被删掉的真实目录不算未改动', () => {
    const real = existingRealDir()
    const result = realHomeRun(real, `rm -rf "${real}"`, { HOST_ISOLATION_STRICT: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('isolation breach')
    expect(result.stderr).toContain(real)
  })

  it('扫描出错报监测不完整：本机警告，严格模式失败', () => {
    for (const [strict, status] of [['0', 0], ['1', 1]] as const) {
      const real = existingRealDir('locked')
      try {
        spawnSync('chmod', ['000', join(real, 'locked')])
        const result = realHomeRun(real, ':', { HOST_ISOLATION_STRICT: strict })
        expect(result.status, strict).toBe(status)
        expect(result.stderr, strict).toContain('monitoring incomplete')
        expect(result.stderr, strict).not.toContain('was written to')
      } finally {
        spawnSync('chmod', ['755', join(real, 'locked')])
      }
    }
  })

  it('遍历途中条目消失不算出错', () => {
    const real = existingRealDir()
    // find 遍历时日常实例刚删掉一个临时文件：只报 No such file or directory 并以 1 退出
    const bin = stubBin('find', `${spawnSync('sh', ['-c', 'command -v find'], { encoding: 'utf8' }).stdout.trim()} "$@"
case "$*" in *-newer*) echo "find: $1/x.sqlite-journal: No such file or directory" >&2; exit 1 ;; esac`)
    const result = realHomeRun(real, ':', { HOST_ISOLATION_STRICT: '1', PATH: `${bin}:${process.env.PATH}` })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).not.toContain('monitoring incomplete')
  })
})

describe.skipIf(!canRunShellScripts)('host_init 开头的检查', () => {
  it('没有 pnpm 时带脚本名前缀说明后退出', () => {
    const result = spawnSync('bash', ['-c', `set -e; HOST_TAG=spec; . "${COMMON}"; host_init spec; echo reached`], {
      env: { ...process.env, PATH: '/usr/bin:/bin', REPO: process.cwd(), TMPDIR: tempDir() }, encoding: 'utf8',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/^spec: .*pnpm/m)
    expect(result.stdout).not.toContain('reached')
  })

  it('HOST_ISOLATION_STRICT 只认空、0、1，别的值带脚本名前缀报错退出', () => {
    for (const value of ['true', 'yes', '2']) {
      const result = bash('set -e; host_init spec; echo reached', { REPO: process.cwd(), TMPDIR: tempDir(), HOST_ISOLATION_STRICT: value })
      expect(result.status, value).toBe(1)
      expect(result.stderr, value).toMatch(/^spec: .*HOST_ISOLATION_STRICT/m)
      expect(result.stdout, value).not.toContain('reached')
    }
  })
})

describe.skipIf(!canRunShellScripts)('严格模式开跑前的检查', () => {
  /** lsof -F 的输出：一个进程开着真实目录下的数据库，另一个开着别处的文件。 */
  function lsofWith(real: string) {
    return stubBin('lsof', `printf 'p4242\\ncDeepSeek Harness\\nn${real}/plastic-memory/x/dialogue-records.sqlite\\np7\\ncother\\nn/var/log/x\\n'`)
  }
  const mark = (real: string, env: Record<string, string>) =>
    bash('host_init spec; status=0; host_mark_real_home || status=$?; rm -rf "$TMP"; exit "$status"', { REPO: process.cwd(), TMPDIR: tempDir(), DSH_HOME_REAL: real, ...env })

  it('有 dsh 进程开着真实目录里的文件时拒绝，提示完全退出', () => {
    const real = tempDir()
    const result = mark(real, { HOST_ISOLATION_STRICT: '1', PATH: `${lsofWith(real)}:${process.env.PATH}` })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('DeepSeek Harness')
    expect(result.stderr).toContain('quit')
    expect(result.stderr).not.toContain('other')
  })

  it('本机默认模式不拦；严格模式下没有进程用真实目录时放行', () => {
    const real = tempDir()
    expect(mark(real, { PATH: `${lsofWith(real)}:${process.env.PATH}` }).status).toBe(0)
    expect(mark(real, { HOST_ISOLATION_STRICT: '1', PATH: `${lsofWith(join(tempDir(), 'elsewhere'))}:${process.env.PATH}` }).status).toBe(0)
  })
})

describe.skipIf(!canRunShellScripts)('正向对照：宿主看到的家目录', () => {
  const seen = (content: string | undefined) => {
    const file = join(tempDir(), 'home-seen.txt')
    if (content !== undefined) writeFileSync(file, content)
    return bash(`host_init spec; [ "${content}" != FAKE ] || printf %s "$FAKE_HOME" > "$1"
status=0; host_assert_home_seen "$1" || status=$?; rm -rf "$TMP"; exit "$status"`, { REPO: process.cwd(), TMPDIR: tempDir() }, [file])
  }

  it('探针报出的家目录等于假家目录时通过', () => {
    expect(seen('FAKE').status).toBe(0)
  })

  it('宿主看到的是真实家目录（假家目录没传进去）时失败', () => {
    const result = seen(process.env.HOME!)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('fake home')
  })

  it('探针没报出任何东西时失败', () => {
    expect(seen(undefined).status).toBe(1)
  })
})

describe.skipIf(!canRunShellScripts)('每条退出路径都判空', () => {
  /** 装好 host_cleanup 再跑 body；先打印临时根，好核对它最后被删掉。 */
  const exitRun = (body: string) =>
    bash(`host_init spec; trap host_cleanup EXIT; printf "TMP=%s\\n" "$TMP"\n${body}`, { REPO: process.cwd(), TMPDIR: tempDir(), DSH_HOME_REAL: join(tempDir(), 'none') })
  const tmpOf = (stdout: string) => /TMP=(.*)/.exec(stdout)![1]!

  it('用例失败提前退出时也判空，和原来的失败一起报，原来的退出码不变，临时根照删', () => {
    const result = exitRun('STEP=boot; : > "$FAKE_HOME/.leak"; exit 3')
    expect(result.status).toBe(3)
    const failAt = result.stderr.indexOf('FAIL at step: boot')
    const breach = result.stderr.indexOf('fake home is not empty')
    expect(failAt).toBeGreaterThanOrEqual(0)
    expect(breach).toBeGreaterThan(failAt)
    expect(result.stderr).toContain('.leak')
    expect(existsSync(tmpOf(result.stdout))).toBe(false)
  })

  it('脚本自己正常退出但假家目录非空时改判失败', () => {
    const result = exitRun(': > "$FAKE_HOME/.leak"; exit 0')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('FAIL at step: isolation')
  })

  it('装插件那一步失败时，在失败信息后提示隔离的宿主不读用户的 .npmrc', () => {
    const result = exitRun('STEP=plugin-add; exit 1')
    expect(result.status).toBe(1)
    const failAt = result.stderr.indexOf('FAIL at step: plugin-add')
    const hint = result.stderr.indexOf('does not read your .npmrc')
    expect(failAt).toBeGreaterThanOrEqual(0)
    expect(hint).toBeGreaterThan(failAt)
    expect(exitRun('STEP=boot; exit 1').stderr).not.toContain('.npmrc')
  })

  it('假家目录为空时正常退出，临时根照删', () => {
    const result = exitRun('exit 0')
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(tmpOf(result.stdout))).toBe(false)
  })
})

describe('静态检查：调起宿主的地方都带那组环境', () => {
  const ISOLATION = '"${HOST_ISOLATION_ENV[@]}"'
  const VIA_HOST_ENV = '"${HOST_ENV[@]}"'
  /** 启动宿主：$DSH、${DSH}（带不带引号都算），或直接写宿主可执行文件的路径。 */
  const LAUNCH = /\$\{?DSH\}?(?![A-Za-z0-9_])|node_modules\/\.bin\/dsh\b/
  /** 公共脚本里 HOST_ISOLATION_ENV=( … ) 定义的变量名，之后都不许再覆盖。 */
  const ISOLATION_NAMES = (() => {
    const block = /^\s*HOST_ISOLATION_ENV=\(\n([\s\S]*?)^\s*\)\s*$/m.exec(readFileSync(COMMON, 'utf8'))
    if (!block) throw new Error(`${COMMON} 里找不到 HOST_ISOLATION_ENV 的数组定义`)
    return [...block[1].matchAll(/(?<![A-Za-z0-9_$])([A-Za-z_][A-Za-z0-9_]*)=/g)].map(match => match[1])
  })()
  /** 写在隔离数组后面、会把其中变量盖掉的赋值。DSH_HOME 这类不在数组里的不算。 */
  const OVERRIDE = new RegExp(`(?<![A-Za-z0-9_])(${ISOLATION_NAMES.join('|')})=`)
  /** 必须做正向对照的脚本。 */
  const HOME_SEEN_REQUIRED = ['scripts/host-smoke.sh', 'scripts/host-contract/run.sh']

  /** 去掉注释行、把反斜杠续行拼成一条逻辑命令。 */
  function commands(text: string): string[] {
    return text.replace(/\\\n/g, ' ').split('\n').filter(line => !/^\s*#/.test(line))
  }

  /** root 下 source 了公共脚本的文件（相对 root 的路径），加上公共脚本自己：它也装插件。
   *  . 或 source 后接任何以 host-common.sh 结尾的路径都算，注释行不算。 */
  function discover(root: string): string[] {
    const found = readdirSync(join(root, 'scripts'), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => posixPath(relative(root, join(entry.parentPath, entry.name))))
      .filter(path => /^\s*(\.|source)\s+\S.*host-common\.sh["']?(?=[\s;&|]|$)/m.test(readFileSync(join(root, path), 'utf8')))
    return [COMMON, ...found].sort()
  }

  /** 去掉不会启动宿主的部分：行尾注释、[ -x "$DSH" ] 这类判断、echo 和 printf 打印的内容。 */
  function launchPart(line: string): string {
    return line
      .replace(/(^|\s)#.*$/, '')
      .replace(/\[\[?\s[^\]]*\]\]?/g, '')
      .replace(/(?<![A-Za-z0-9_-])(echo|printf)\b[^;&|]*/g, '')
  }

  /** 设在 EXIT 上的 trap 各自执行的内容（只挂别的信号的不算）。 */
  function exitTraps(lines: string[]): string[] {
    const TRAP = /(?:^|[;&|{(]\s*|\b(?:then|do|else)\s+)trap\s+(?:'([^']*)'|"([^"]*)"|(\S+))((?:\s+[A-Za-z0-9]+)+)/g
    return lines.flatMap(line => [...line.matchAll(TRAP)]
      .filter(match => match[4].trim().split(/\s+/).includes('EXIT'))
      .map(match => match[1] ?? match[2] ?? match[3]))
  }

  /** trap 执行的内容里调了 host_cleanup：直接写，或它指向的函数体里调了。 */
  function runsCleanup(action: string, text: string): boolean {
    if (/\bhost_cleanup\b/.test(action)) return true
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(action)) return false
    const head = new RegExp(`(?:^|[;&|\\s])(?:function\\s+)?${action}\\s*\\(\\)\\s*\\{`, 'm').exec(text)
    if (!head) return false
    let depth = 0
    for (let i = head.index + head[0].length - 1; i < text.length; i++) {
      if (text[i] === '{') depth++
      else if (text[i] === '}' && --depth === 0) return /\bhost_cleanup\b/.test(text.slice(head.index + head[0].length, i))
    }
    return false
  }

  /** 按规则检查一个脚本，返回发现的问题（空数组即通过）。 */
  function problems(path: string, text: string): string[] {
    const lines = commands(text)
    const found: string[] = []
    const hostEnvDefs = lines.filter(line => /^\s*HOST_ENV=\(/.test(line))
    for (const line of hostEnvDefs) {
      const at = line.indexOf(ISOLATION)
      if (at < 0) found.push(`HOST_ENV 没带隔离环境：${line.trim()}`)
      else if (OVERRIDE.test(line.slice(at + ISOLATION.length))) found.push(`HOST_ENV 在隔离环境后又覆盖了隔离环境里的变量：${line.trim()}`)
    }
    for (const line of lines.filter(line => /^\s*HOST_ENV\+=\(/.test(line) && OVERRIDE.test(line))) {
      found.push(`HOST_ENV 在隔离环境后又覆盖了隔离环境里的变量：${line.trim()}`)
    }
    // DSH= 的定义不是启动
    const launches = lines.filter(line => !/^\s*DSH=/.test(line) && LAUNCH.test(launchPart(line)))
    for (const line of launches) {
      const part = launchPart(line)
      const direct = part.indexOf(ISOLATION)
      const viaHostEnv = part.indexOf(VIA_HOST_ENV)
      if (direct >= 0) {
        if (OVERRIDE.test(part.slice(direct + ISOLATION.length))) found.push(`启动时在隔离环境后又覆盖了隔离环境里的变量：${line.trim()}`)
      } else if (viaHostEnv >= 0 && hostEnvDefs.length > 0) {
        if (OVERRIDE.test(part.slice(viaHostEnv + VIA_HOST_ENV.length))) found.push(`启动时在隔离环境后又覆盖了隔离环境里的变量：${line.trim()}`)
      } else {
        found.push(`启动宿主没带隔离环境：${line.trim()}`)
      }
    }
    if (lines.some(line => /^\s*host_init(\s|;|$)/.test(line))) {
      const traps = exitTraps(lines)
      if (traps.length !== 1) found.push(`调了 host_init，EXIT trap 应恰好一个，现在 ${traps.length} 个`)
      else if (!runsCleanup(traps[0], lines.join('\n'))) found.push(`EXIT trap 没有执行 host_cleanup：${traps[0]}`)
    }
    if (HOME_SEEN_REQUIRED.includes(path) && !lines.some(line => /^\s*host_assert_home_seen\s/.test(line))) {
      found.push('没有调 host_assert_home_seen')
    }
    return found
  }

  const SCRIPTS = discover(process.cwd())

  it('清单从 scripts/ 自动生成，冒烟、契约、冲突评测都在里面', () => {
    for (const path of [...HOME_SEEN_REQUIRED, 'scripts/conflict-eval/run.sh']) expect(SCRIPTS).toContain(path)
    // 只在注释里提到公共脚本的不算
    expect(SCRIPTS).not.toContain('scripts/use-host.cjs')
  })

  it.each(SCRIPTS)('%s 通过', path => {
    expect(problems(path, readFileSync(path, 'utf8'))).toEqual([])
  })

  /** 在真实脚本末尾加一行再检查。 */
  const withLine = (path: string, line: string) => problems(path, `${readFileSync(path, 'utf8')}\n${line}\n`)

  it('a. 不带引号的 $DSH、${DSH}、直接写宿主可执行文件路径的启动也认得出，没带隔离环境就拦下', () => {
    const path = 'scripts/host-smoke.sh'
    for (const line of [
      'env DSH_HOME="$HOMEDIR" $DSH --profile smoke --dump-config',
      'env DSH_HOME="$HOMEDIR" ${DSH} --profile smoke --dump-config',
      'env DSH_HOME="$HOMEDIR" "${DSH}" --profile smoke --dump-config',
      'env DSH_HOME="$HOMEDIR" "$HOST/node_modules/.bin/dsh" --profile smoke --dump-config',
    ]) expect(withLine(path, line), line).toEqual([`启动宿主没带隔离环境：${line}`])
  })

  it('b. 隔离环境后面又写 HOME、XDG_*、CFFIXED_USER_HOME 的拦下，DSH_HOME 这类不算', () => {
    const path = 'scripts/host-smoke.sh'
    for (const name of ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'CFFIXED_USER_HOME']) {
      const line = `env "\${HOST_ISOLATION_ENV[@]}" DSH_HOME="$HOMEDIR" ${name}="$HOME" "$DSH" --profile smoke`
      expect(withLine(path, line), name).toHaveLength(1)
    }
    expect(withLine(path, 'env "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$HOMEDIR" HOST_SMOKE_HOME_OUT=x "$DSH" --profile smoke')).toEqual([])
    const contract = 'scripts/host-contract/run.sh'
    const redefined = 'HOST_ENV=(env "${HOST_ISOLATION_ENV[@]}" HOME="$HOME")'
    expect(withLine(contract, redefined)).toEqual([`HOST_ENV 在隔离环境后又覆盖了隔离环境里的变量：${redefined}`])
    const launch = '"${HOST_ENV[@]}" DSH_HOME="$HOMEDIR" XDG_CACHE_HOME=/tmp "$DSH" --profile host'
    expect(withLine(contract, launch)).toEqual([`启动时在隔离环境后又覆盖了隔离环境里的变量：${launch}`])
  })

  it('隔离环境里的变量名从公共脚本的数组定义里读出：家目录几项、全局指令目录、pnpm 几项都在，DSH_HOME 不在', () => {
    for (const name of ['HOME', 'CFFIXED_USER_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'DSH_AGENTS_HOME', 'pnpm_config_store_dir', 'pnpm_config_registry']) {
      expect(ISOLATION_NAMES, name).toContain(name)
    }
    expect(ISOLATION_NAMES).not.toContain('DSH_HOME')
  })

  it('隔离环境之后覆盖其中任何一个变量都拦下：HOST_ENV+=( 追加、启动时再写 DSH_AGENTS_HOME', () => {
    const contract = 'scripts/host-contract/run.sh'
    const appended = 'HOST_ENV+=(HOME="$HOME")'
    expect(withLine(contract, appended)).toEqual([`HOST_ENV 在隔离环境后又覆盖了隔离环境里的变量：${appended}`])
    const agents = 'env "${HOST_ISOLATION_ENV[@]}" DSH_HOME="$HOMEDIR" DSH_AGENTS_HOME="$HOME/.agents" "$DSH" --profile smoke'
    expect(withLine('scripts/host-smoke.sh', agents)).toEqual([`启动时在隔离环境后又覆盖了隔离环境里的变量：${agents}`])
  })

  it('c. 调了 host_init 却没有 EXIT trap 的拦下', () => {
    const path = 'scripts/conflict-eval/run.sh'
    const text = readFileSync(path, 'utf8')
    expect(text).toContain('trap host_cleanup EXIT')
    expect(problems(path, text.replace('trap host_cleanup EXIT', ':'))).toEqual(['调了 host_init，EXIT trap 应恰好一个，现在 0 个'])
  })

  it('c. 后面再设一个 EXIT trap 把 host_cleanup 顶掉的拦下', () => {
    expect(withLine('scripts/host-smoke.sh', `trap 'kill "$BOOT_PID"' EXIT`)).toEqual(['调了 host_init，EXIT trap 应恰好一个，现在 2 个'])
  })

  it('c. EXIT trap 执行的内容里没有 host_cleanup 的拦下', () => {
    const path = 'scripts/conflict-eval/run.sh'
    const text = readFileSync(path, 'utf8').replace('trap host_cleanup EXIT', `trap 'rm -rf "$TMP"' EXIT`)
    expect(problems(path, text)).toEqual([`EXIT trap 没有执行 host_cleanup：rm -rf "$TMP"`])
  })

  it('c. 带引号的写法、函数包装的写法、同时挂几个信号的写法都通过', () => {
    const path = 'scripts/conflict-eval/run.sh'
    const text = readFileSync(path, 'utf8')
    for (const trap of [
      `trap 'host_cleanup' EXIT`,
      'trap "host_cleanup" EXIT',
      'trap host_cleanup EXIT INT TERM',
      'on_exit() { host_cleanup; }; trap on_exit EXIT',
      'on_exit() {\n  kill "$BOOT_PID" 2>/dev/null || true\n  host_cleanup\n}\ntrap on_exit EXIT',
    ]) expect(problems(path, text.replace('trap host_cleanup EXIT', trap)), trap).toEqual([])
    // 只挂在别的信号上的 trap 不算 EXIT trap
    expect(problems(path, `${text}\ntrap 'exit 130' INT TERM\n`)).toEqual([])
    // 包装函数里没调 host_cleanup 的拦下
    expect(problems(path, text.replace('trap host_cleanup EXIT', 'on_exit() { rm -rf "$TMP"; }; trap on_exit EXIT'))).toEqual(['EXIT trap 没有执行 host_cleanup：on_exit'])
  })

  it('d. 冒烟、契约没调 host_assert_home_seen 的拦下', () => {
    for (const path of HOME_SEEN_REQUIRED) {
      const text = readFileSync(path, 'utf8').split('\n').filter(line => !/^\s*host_assert_home_seen\s/.test(line)).join('\n')
      expect(problems(path, text), path).toEqual(['没有调 host_assert_home_seen'])
    }
  })

  it('e. scripts/ 里新加的、source 了公共脚本的脚本自动进清单并受检查', () => {
    const root = tempDir()
    mkdirSync(join(root, 'scripts', 'new-check'), { recursive: true })
    writeFileSync(join(root, 'scripts', 'new-check', 'run.sh'), [
      '#!/usr/bin/env bash',
      '. "$REPO/scripts/host-common.sh"',
      'host_init new-check',
      'trap host_cleanup EXIT',
      'env DSH_HOME="$HOMEDIR" "$DSH" --profile host',
    ].join('\n'))
    writeFileSync(join(root, 'scripts', 'mentions-only.cjs'), '// reads scripts/host-common.sh conventions\n')
    const found = discover(root)
    expect(found).toEqual([COMMON, 'scripts/new-check/run.sh'])
    expect(problems('scripts/new-check/run.sh', readFileSync(join(root, 'scripts', 'new-check', 'run.sh'), 'utf8'))).toHaveLength(1)
  })

  it('e. 自动发现认各种 source 写法：相对路径、引号只包一半、自定义目录变量', () => {
    const root = tempDir()
    const forms = {
      'scripts/a/run.sh': 'source "$(dirname "$0")/../host-common.sh"',
      'scripts/b/run.sh': '. "$REPO"/scripts/host-common.sh',
      'scripts/c/run.sh': '. "$SCRIPT_DIR/../host-common.sh"',
      'scripts/d/run.sh': '# . "$REPO/scripts/host-common.sh" 只是注释',
    }
    for (const [path, line] of Object.entries(forms)) {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), `#!/usr/bin/env bash\n${line}\n`)
    }
    expect(discover(root)).toEqual(['scripts/a/run.sh', 'scripts/b/run.sh', 'scripts/c/run.sh', COMMON])
  })

  it('不误报：[ ! -x "$DSH" ]、echo 和 printf 里打印 $DSH、行尾注释里提到 $DSH', () => {
    const path = 'scripts/host-smoke.sh'
    for (const line of [
      '[ ! -x "$DSH" ] || echo ready',
      'echo "$HOST_TAG: host binary at $DSH"',
      "printf '%s\\n' \"$DSH\" >&2",
      'STEP=boot  # the next step runs $DSH',
    ]) expect(withLine(path, line), line).toEqual([])
  })

  it('冲突评测先查 key 再准备假家目录：缺 key 时在准备之前就退出', () => {
    const lines = commands(readFileSync('scripts/conflict-eval/run.sh', 'utf8'))
    const keyCheck = lines.findIndex(line => line.includes('DEEPSEEK_API_KEY is required'))
    const init = lines.findIndex(line => /^\s*host_init\b/.test(line))
    expect(keyCheck).toBeGreaterThanOrEqual(0)
    expect(init).toBeGreaterThan(keyCheck)
  })
})

describe('静态检查：测试脚本不读写宿主凭据文件', () => {
  /** 宿主凭据文件名和指向另一份凭据文件的环境变量。拼接写出，本文件自己也在扫描范围里。 */
  const NAMES = ['.credentials' + '.yaml', 'DSH_CREDENTIALS' + '_FILE']
  const NAME = new RegExp(NAMES.map(name => name.replace(/[.]/g, '\\.')).join('|'), 'g')
  /** 合成凭据夹具按命中数豁免：里面只有随机 UUID 造的假值，测宿主从文件解析凭据这条路；多一处就要回来核。
   *  http-fixture.ts 1 处是合成凭据的写入路径；host-contract-http.spec.ts 3 处是断言它的内容、权限和写出的文件清单。 */
  const QUOTA: Record<string, number> = {
    'scripts/host-contract/http-fixture.ts': 1,
    'tests/wiring/build/host-contract-http.spec.ts': 3,
  }
  /** 脚本和宿主补丁：补丁 YAML 能给凭据服务配文件路径，也算读凭据。 */
  const CODE = /\.(ts|mts|cts|sh|mjs|cjs|js|yml|yaml)$/

  /** root 下 scripts/、tests/ 里的代码文件逐个扫，返回违规位置（空数组即通过）。 */
  function credentialProblems(root: string): string[] {
    const found: string[] = []
    for (const dir of ['scripts', 'tests']) {
      const files = readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && CODE.test(entry.name))
        .map(entry => posixPath(relative(root, join(entry.parentPath, entry.name))))
        .sort()
      for (const path of files) {
        const hits = readFileSync(join(root, path), 'utf8').split('\n')
          .flatMap((line, i) => [...line.matchAll(NAME)].map(() => `${path}:${i + 1}`))
        const quota = QUOTA[path] ?? 0
        if (hits.length > quota) found.push(...(quota > 0 ? hits.map(hit => `${hit}（定额 ${quota} 处，超了要去核）`) : hits))
      }
    }
    return found
  }

  /** 临时根，按给的路径和内容建好 scripts/、tests/。 */
  function fakeRoot(files: Record<string, string>): string {
    const root = tempDir()
    for (const dir of ['scripts', 'tests']) mkdirSync(join(root, dir))
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return root
  }

  it('scripts/、tests/ 里只有定额表里的合成凭据夹具提到凭据文件，且不超过定额', () => {
    expect(credentialProblems(process.cwd())).toEqual([])
  })

  it('白名单外的代码文件提到凭据文件名或变量名，逐处列出文件和行号；子目录也扫，非代码文件不扫', () => {
    const root = fakeRoot({
      'scripts/a/run.sh': `#!/usr/bin/env bash\necho ok\nprintf x > "$HOMEDIR/${NAMES[0]}"\n`,
      'tests/deep/b.spec.ts': `const file = process.env.${NAMES[1]}\n`,
      'scripts/notes.md': `${NAMES[0]} ${NAMES[1]}\n`,
    })
    expect(credentialProblems(root)).toEqual(['scripts/a/run.sh:3', 'tests/deep/b.spec.ts:1'])
  })

  it('宿主补丁 YAML 给凭据服务配了凭据文件路径，也逐处列出', () => {
    const root = fakeRoot({
      'scripts/host-contract/creds.cordis.patch.yml': `- id: credentials\n  config:\n    path: /home/me/.dsh/${NAMES[0]}\n`,
      'tests/fixtures/creds.yaml': `file: ${NAMES[0]}\n`,
      'scripts/b.mts': `process.env.${NAMES[1]}\n`,
      'tests/c.cts': `'${NAMES[0]}'\n`,
    })
    expect(credentialProblems(root)).toEqual(['scripts/b.mts:1', 'scripts/host-contract/creds.cordis.patch.yml:3', 'tests/c.cts:1', 'tests/fixtures/creds.yaml:1'])
  })

  it('合成凭据夹具在定额内放行，多一处就失败，列出它的全部位置并注明超了定额', () => {
    const fixture = 'scripts/host-contract/http-fixture.ts'
    expect(credentialProblems(fakeRoot({ [fixture]: `join(home, '${NAMES[0]}')\n` }))).toEqual([])
    const extra = fakeRoot({ [fixture]: `join(home, '${NAMES[0]}')\nconst again = '${NAMES[0]}'\n` })
    expect(credentialProblems(extra)).toEqual([`${fixture}:1（定额 1 处，超了要去核）`, `${fixture}:2（定额 1 处，超了要去核）`])
  })
})
