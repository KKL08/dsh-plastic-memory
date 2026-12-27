import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { createHash } from 'node:crypto'
import { CheckupDiagnostics } from '../../../scripts/host-contract/checkup-diagnostics.ts'
import { parseSemanticFindings } from '../../../src/governance/semantic-scan.ts'
import { FIXED_SUGGESTION, createHttpFixture, createHttpFixtureConfig, type HttpFixture, type HttpFixtureConfig } from '../../../scripts/host-contract/http-fixture.ts'
import type { SemanticLlm } from '../../../src/governance/semantic-scan.ts'
import { generateSuggestion } from '../../../src/gui/model-suggestion.ts'
import { record } from '../../helpers/record.ts'
import { hasFileModes } from '../../helpers/platform.ts'

describe('宿主契约的 HTTP 替身', () => {
  it('每次生成独立的合成凭据和原文哨兵', () => {
    const first = createHttpFixtureConfig()
    const second = createHttpFixtureConfig()
    expect(first.credential).not.toBe(second.credential)
    expect(first.sentinel).not.toBe(second.sentinel)
  })

  it('模型列表和对话固定回带哨兵的 401，记录实际请求', async () => {
    const config = createHttpFixtureConfig()
    const fixture = createHttpFixture(config)
    const headers = { 'x-api-key': config.credential }
    const models = await fixture.fetch(config.modelsUrl, { headers })
    const messages = await fixture.fetch(new Request(config.messagesUrl, {
      method: 'POST', headers, body: JSON.stringify({ model: config.model }),
    }))
    expect(models.status).toBe(401)
    expect(messages.status).toBe(401)
    expect(await models.text()).toContain(config.sentinel)
    expect(await messages.text()).toContain(config.sentinel)
    expect(fixture.requests).toEqual([
      { url: config.modelsUrl, method: 'GET', credential: config.credential, authorization: null, provider: config.provider, model: null, matched: true, status: 401 },
      { url: config.messagesUrl, method: 'POST', credential: config.credential, authorization: null, provider: config.provider, model: config.model, matched: true, status: 401 },
    ])
  })

  it('550 的两种正文只按当前分组返回，模型列表仍回 401', async () => {
    const config = createHttpFixtureConfig()
    const fixture = createHttpFixture(config)
    for (const [mode, type] of [['server', 'api_error'], ['auth-type', 'authentication_error']] as const) {
      fixture.mode = mode
      const response = await fixture.fetch(config.messagesUrl, { method: 'POST', body: JSON.stringify({ model: config.model }) })
      expect(response.status).toBe(550)
      expect(await response.json()).toEqual({ error: { type, message: config.sentinel } })
      expect((await fixture.fetch(config.modelsUrl)).status).toBe(401)
    }
  })

  it('目标 URL 或方法未匹配就拒绝，同时留下未匹配记录', async () => {
    const config = createHttpFixtureConfig()
    const fixture = createHttpFixture(config)
    for (const [url, method] of [
      ['https://unmatched.invalid/models', 'GET'],
      [config.modelsUrl + '?extra=1', 'GET'],
      [config.modelsUrl, 'POST'],
      [config.messagesUrl, 'GET'],
    ]) {
      await expect(fixture.fetch(url, { method })).rejects.toThrow('未匹配的 HTTP 请求')
    }
    expect(fixture.requests).toHaveLength(4)
    expect(fixture.requests.every(r => !r.matched && r.status === null)).toBe(true)
  })

  it('凭据和模型照收到的值记录，不用夹具期望覆盖错误请求', async () => {
    const config = createHttpFixtureConfig()
    const fixture = createHttpFixture(config)
    await fixture.fetch(new URL(config.messagesUrl), {
      method: 'POST', headers: { 'x-api-key': 'synthetic-wrong', Authorization: 'Bearer synthetic-other' },
      body: JSON.stringify({ model: 'wrong-model' }),
    })
    expect(fixture.requests[0]).toMatchObject({ credential: 'synthetic-wrong', authorization: 'Bearer synthetic-other', model: 'wrong-model' })
  })

  it('无凭据环境生成官方配置，预加载后和普通导入共享请求记录', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-http-fixture-'))
    const moduleUrl = new URL('../../../scripts/host-contract/http-fixture.ts', import.meta.url).href
    try {
      const state = join(dir, 'state.json')
      const patch = join(dir, 'patch.yml')
      const configPath = join(dir, 'fixture.json')
      // 子进程的系统临时目录要和这里建 dir 的一致：夹具只往系统临时目录里写，空环境下 macOS 的 os.tmpdir() 会回落到 /tmp
      const prepared = spawnSync(process.execPath, [fileURLToPath(moduleUrl), dir, '1', state, patch, configPath], { env: { TMPDIR: tmpdir(), TEMP: tmpdir() }, encoding: 'utf8' })
      expect(prepared.status, prepared.stderr).toBe(0)
      const config = JSON.parse(readFileSync(configPath, 'utf8'))
      expect(parse(readFileSync(join(dir, '.credentials.yaml'), 'utf8'))).toEqual({ version: 1, refs: { HOST_CONTRACT_HTTP_KEY: config.credential }, records: {} })
      expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ kind: 'official' })
      expect(parse(readFileSync(patch, 'utf8'))).toEqual([
        { id: 'llm-deepseek', config: { apiKeyEnv: 'HOST_CONTRACT_HTTP_KEY', baseURL: config.baseUrl } },
        { id: 'compaction-basic', config: { thresholdRatio: 0.0625, retainRatio: 0.02 } },
        { id: 'agent-default-model', config: { provider: config.provider, model: config.model } },
      ])
      const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', `
        const preloadedFetch = fetch;
        const { httpFixture } = await import(${JSON.stringify(moduleUrl)});
        if (preloadedFetch !== httpFixture.fetch) throw new Error('预加载没有生效');
        const response = await fetch(httpFixture.config.modelsUrl);
        console.log(JSON.stringify({ status: response.status, count: httpFixture.requests.length }));
      `], { env: { HOST_CONTRACT_HTTP_FIXTURE: configPath, NODE_OPTIONS: `--import=${moduleUrl}` }, encoding: 'utf8' })
      expect(loaded.status, loaded.stderr).toBe(0)
      expect(JSON.parse(loaded.stdout)).toEqual({ status: 401, count: 1 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!hasFileModes)('无凭据环境生成的凭据文件只有属主能读写', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-http-fixture-'))
    const script = fileURLToPath(new URL('../../../scripts/host-contract/http-fixture.ts', import.meta.url))
    try {
      const prepared = spawnSync(process.execPath, [script, dir, '1', join(dir, 'state.json'), join(dir, 'patch.yml'), join(dir, 'fixture.json')], { env: { TMPDIR: tmpdir(), TEMP: tmpdir() }, encoding: 'utf8' })
      expect(prepared.status, prepared.stderr).toBe(0)
      expect(statSync(join(dir, '.credentials.yaml')).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('HTTP 夹具命令行写前自检', () => {
  const script = fileURLToPath(new URL('../../../scripts/host-contract/http-fixture.ts', import.meta.url))
  /**
   * 子进程的系统临时目录指到 base/tmp，「外面」取 base/outside：写前自检没生效时写穿也只落在这次的临时目录里，
   * 不碰真实家目录。返回四个默认目标都在 tmp 里，用例改其中一项。
   */
  function sandbox() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'pm-http-fixture-guard-')))
    const tmp = join(base, 'tmp')
    const outside = join(base, 'outside')
    mkdirSync(tmp)
    mkdirSync(outside)
    const targets = { home: join(tmp, 'home'), state: join(tmp, 'state.json'), patch: join(tmp, 'patch.yml'), config: join(tmp, 'fixture.json') }
    mkdirSync(targets.home)
    const prepare = (t: typeof targets) => spawnSync(process.execPath, [script, t.home, '1', t.state, t.patch, t.config], { env: { TMPDIR: tmp, TEMP: tmp }, encoding: 'utf8' })
    /** 四个目标文件里实际写出来的（按 lstat 看叶子本身，链接目标另查）。 */
    const written = (t: typeof targets) => [t.config, t.state, join(t.home, '.credentials.yaml'), t.patch].filter(path => existsSync(path) && !lstatSync(path).isSymbolicLink())
    return { base, tmp, outside, targets, prepare, written }
  }

  it('目标在系统临时目录外：非零退出，一个文件都不写', () => {
    const box = sandbox()
    try {
      for (const t of [{ ...box.targets, home: box.outside }, { ...box.targets, home: '/nonexistent-root/x' }, { ...box.targets, patch: join(box.outside, 'patch.yml') }]) {
        const run = box.prepare(t)
        expect(run.status, run.stderr).not.toBe(0)
        expect(run.stderr).toContain('不在系统临时目录')
        expect(box.written(t)).toEqual([])
        expect(readdirSync(box.outside)).toEqual([])
      }
    } finally {
      rmSync(box.base, { recursive: true, force: true })
    }
  })

  it('叶子是指向外面的符号链接：非零退出，一个文件都不写，链接目标不变', () => {
    const box = sandbox()
    try {
      const target = join(box.outside, 'state.json')
      writeFileSync(target, 'original')
      symlinkSync(target, box.targets.state)
      const run = box.prepare(box.targets)
      expect(run.status, run.stderr).not.toBe(0)
      expect(run.stderr).toContain('符号链接')
      expect(box.written(box.targets)).toEqual([])
      expect(readFileSync(target, 'utf8')).toBe('original')
    } finally {
      rmSync(box.base, { recursive: true, force: true })
    }
  })

  it('父目录是逃到外面的符号链接：非零退出，一个文件都不写', () => {
    const box = sandbox()
    try {
      const escape = join(box.tmp, 'escape')
      symlinkSync(box.outside, escape)
      const t = { ...box.targets, home: escape }
      const run = box.prepare(t)
      expect(run.status, run.stderr).not.toBe(0)
      expect(run.stderr).toContain('不在系统临时目录')
      expect(box.written(box.targets)).toEqual([])
      expect(readdirSync(box.outside)).toEqual([])
    } finally {
      rmSync(box.base, { recursive: true, force: true })
    }
  })
})

describe('宿主契约自动体检用例的成功响应和诊断', () => {
  it.each([
    { route: '默认', model: 'deepseek-flash' },
    { route: '另选', model: 'deepseek-v4-pro' },
  ])('使用 $route 模型时，体检成功流返回请求的模型、可解析的记忆发现、用量和结束事件', async ({ model }) => {
    const config = createHttpFixtureConfig()
    const fixture = createHttpFixture(config)
    fixture.mode = 'success'
    const response = await fixture.fetch(config.messagesUrl, {
      method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: [{ type: 'text', text: '## 记忆列表（共 1 条）\n- id=mem_fixture type=knowledge scope=workspace\n  name: 流程约定' }] }] }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const events = (await response.text()).split('\n\n').filter(Boolean).map(event => JSON.parse(event.split('\ndata: ')[1]!))
    expect(events.map(event => event.type)).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'])
    expect(events[0].message.model).toBe(model)
    const findings = parseSemanticFindings(events[2].delta.text, new Set(['mem_fixture']))
    expect(findings?.length).toBe(1)
    expect(findings?.[0]?.type).toBe('unclear')
    expect(findings?.[0]?.memoryIds).toEqual(['mem_fixture'])
    expect(events[4].delta.stop_reason).toBe('end_turn')
    expect(events[0].message.usage.input_tokens + events[4].usage.output_tokens).toBe(30)
    expect((await fixture.fetch(config.modelsUrl)).status).toBe(401)
    await expect(fixture.fetch(`${config.messagesUrl}/unexpected`, { method: 'POST' })).rejects.toThrow(/未匹配/)
  })

  it('诊断保留读取和解析错误，完成记录不冒充结果或视图写入', () => {
    const root = mkdtempSync(join(tmpdir(), 'pm-checkup-diagnostics-'))
    const workspace = join(root, 'workspace')
    const key = createHash('sha1').update(workspace).digest('hex')
    const recordDir = join(root, '.state', 'checkups')
    const viewDir = join(root, '.state', 'gui')
    try {
      mkdirSync(recordDir, { recursive: true })
      mkdirSync(viewDir, { recursive: true })
      const diagnostics = new CheckupDiagnostics(root, workspace)
      expect(diagnostics.sample()).toBeUndefined()
      writeFileSync(join(viewDir, 'checkups.json'), '{')
      writeFileSync(join(recordDir, `${key}.claim`), JSON.stringify({ pid: process.pid, at: 1, id: 'claim' }))
      writeFileSync(join(recordDir, `${key}.json`), JSON.stringify({ id: workspace, completed: { startedAt: 1, completedAt: 2, by: 'auto' } }))
      expect(diagnostics.sample()).toBeUndefined()
      expect(diagnostics.stages.claimed).toBe(true)
      expect(diagnostics.stages.completed).toBe(true)
      expect(diagnostics.stages.resultWritten).toBe(false)
      expect(diagnostics.stages.viewResultWritten).toBe(false)
      expect(diagnostics.detail()).toMatch(/ENOENT/)
      expect(diagnostics.detail()).toMatch(/JSON/)
      expect(diagnostics.detail()).toMatch(/"completedAt":2/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('宿主契约处理建议用例的固定回复', () => {
  const saidWeb = 'web/ 目录下的前端单元测试用 vitest'
  const saidScripts = 'scripts/ 目录里的老脚本测试还在用 jest'
  const records = [
    record({ id: 'mem_web', name: '前端单测框架', content: '单元测试用 vitest', scope: 'workspace', workspacePath: '/w/app', createdAt: 1 }),
    record({ id: 'mem_scripts', name: '脚本单测框架', content: '单元测试用 jest', scope: 'workspace', workspacePath: '/w/app', createdAt: 2 }),
  ] as const
  const sourceWeb = [{ role: 'user', text: saidWeb }] as const
  const sourceScripts = [{ role: 'user', text: saidScripts }] as const

  /** 生成器的模型调用改走夹具：提示词按宿主适配器的请求形状发出，回复取流里的文本块。 */
  function viaFixture(fixture: HttpFixture, config: HttpFixtureConfig): SemanticLlm {
    return {
      complete: async ({ system, user }) => {
        const response = await fixture.fetch(config.messagesUrl, {
          method: 'POST', body: JSON.stringify({ model: config.model, system, messages: [{ role: 'user', content: [{ type: 'text', text: user }] }] }),
        })
        return (await response.text()).split('\n\n').filter(Boolean).map(event => JSON.parse(event.split('\ndata: ')[1]!))
          .filter(event => event.type === 'content_block_delta').map(event => event.delta.text as string).join('')
      },
    }
  }

  it('两段出处都带着各自的原话时回固定建议，生成器解析成带出处的融合建议', async () => {
    const config = createHttpFixtureConfig()
    const fixture = createHttpFixture(config)
    fixture.mode = 'suggestion'
    fixture.expectedSources = [saidWeb, saidScripts]
    const outcome = await generateSuggestion({ summary: '单元测试框架矛盾', records, sources: [sourceWeb, sourceScripts] }, viaFixture(fixture, config))
    expect(outcome).toMatchObject({ ok: true, action: 'merge', isSourced: true })
    expect(outcome.ok && outcome.ops.find(op => op.kind === 'edit')).toMatchObject({ content: FIXED_SUGGESTION.content, summary: FIXED_SUGGESTION.summary })
    expect(fixture.sourceChecks).toEqual([[]])
    expect(fixture.requests).toEqual([expect.objectContaining({ url: config.messagesUrl, method: 'POST', model: config.model, matched: true, status: 200 })])
  })

  it.each([
    ['少了记忆 B 的出处', [sourceWeb, undefined], ['记忆 B 的出处']],
    ['两段出处对调', [sourceScripts, sourceWeb], ['记忆 A 的出处', '记忆 B 的出处']],
    ['两段都没有', [undefined, undefined], ['记忆 A 的出处', '记忆 B 的出处']],
  ] as const)('%s：不回建议，记下缺的是哪段', async (_name, sources, missing) => {
    const config = createHttpFixtureConfig()
    const fixture = createHttpFixture(config)
    fixture.mode = 'suggestion'
    fixture.expectedSources = [saidWeb, saidScripts]
    const outcome = await generateSuggestion({ summary: '单元测试框架矛盾', records, sources }, viaFixture(fixture, config))
    expect(outcome).toMatchObject({ ok: false, cause: { kind: 'model-error' } })
    expect(fixture.sourceChecks).toEqual([missing])
  })
})

describe('宿主契约固定回复先核对请求', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f']
  const send = (fixture: HttpFixture, text: string, signal?: AbortSignal) => fixture.fetch(fixture.config.messagesUrl, {
    method: 'POST', signal, body: JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] }),
  })

  it('体检缺少预期记忆时不触发取消，也不回发现', async () => {
    const fixture = createHttpFixture(createHttpFixtureConfig())
    const controller = new AbortController()
    const text = '- id=a type=knowledge scope=workspace'
    fixture.mode = { kind: 'abort', ids, cancel: () => controller.abort() }
    await expect(send(fixture, text, controller.signal)).rejects.toThrow(/体检请求/)
    expect(controller.signal.aborted).toBe(false)
    fixture.mode = { kind: 'full', ids }
    await expect(send(fixture, text)).rejects.toThrow(/体检请求/)
  })

  it('整理请求少一条成员时不回操作，即使摘要里出现了缺少的编号', async () => {
    const fixture = createHttpFixture(createHttpFixtureConfig())
    fixture.mode = { kind: 'organize', ids }
    const members = ids.slice(1).map(id => ({ id, summary: ids[0] }))
    await expect(send(fixture, '## 这一批的成员\n' + JSON.stringify([{ topic: '未整理', members }]))).rejects.toThrow(/整理请求/)
  })

  it('只带了部分指令正文时不回确认', async () => {
    const fixture = createHttpFixture(createHttpFixtureConfig())
    fixture.mode = { kind: 'instructions', text: '项目约定\n构建前先检查依赖' }
    await expect(send(fixture, '构建前先检查依赖')).rejects.toThrow(/指令正文/)
  })
})
