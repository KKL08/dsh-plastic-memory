import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import type { PendingDecisionsStore, PendingTable } from '../../src/governance/decisions.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { GLOBAL_SCOPE_KEY } from '../../src/scope.ts'
import { pendingDecisionSchema, type PendingDecision } from '../../src/governance/schema.ts'
import { env, err, ok } from '../helpers/gui-command-env.ts'
import { EDITED_FILE, RULE_FILE, RULE_LINE, editRuleReply, replies, ruleCard } from '../helpers/rule-edit-card.ts'

/** 应用一次，返回结果卡上的改动 id。 */
async function applied(c: Awaited<ReturnType<typeof ruleCard>>): Promise<string> {
  const r = ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: await c.prepare() }))
  expect(r.ruleEdit?.outcome).toBe('applied')
  return (r.ruleEdit as { operationId: string }).operationId
}

/** 直接改账本里这条的回执（模拟手改）。 */
async function editReceipt(c: Awaited<ReturnType<typeof ruleCard>>, patch: Partial<NonNullable<NonNullable<PendingDecision['settled']>['ruleEdit']>>) {
  const entry = (await c.e.sidecar.pending.get(c.entry.id))!
  await c.e.sidecar.pending.put(entry.id, { ...entry, settled: { ...entry.settled!, ruleEdit: { ...entry.settled!.ruleEdit!, ...patch } } })
}

describe('撤销改指令文件里的一句', () => {
  it('换回原来的整行，条目回到未决、结清信息和旧建议都去掉；用本版 schema 读得回', async () => {
    const c = await ruleCard()
    const before = await c.bytes()
    const operationId = await applied(c)
    const r = ok(await c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId }))
    expect(r.ruleEdit).toBeUndefined()
    expect(await c.bytes()).toEqual(before)
    const raw = (await c.e.sidecar.pending.get(c.entry.id))!
    expect(raw.settled).toBeUndefined()
    expect(raw.suggestion).toBeUndefined()
    expect(pendingDecisionSchema.parse(JSON.parse(JSON.stringify(raw)))).toEqual(raw)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it('关掉体检后照样能撤；准备和应用则不可用', async () => {
    const c = await ruleCard()
    const operationId = await applied(c)
    const off = env({ readInstructions: c.read, governanceEnabled: false })
    expect(err(await off.run({ cmd: 'apply-rule-edit', credentialId: 'x' })).code).toBe('governance-disabled')
    ok(await off.run({ cmd: 'undo', decisionId: c.entry.id, operationId }))
    expect(await c.text()).toBe(RULE_FILE)
  })

  it.each([['全局层的 AGENTS.md', 'global'], ['另一个项目的 AGENTS.md', 'project']] as const)('回执的来源被改成%s：回 stale，两份文件都不动', async (_, where) => {
    const c = await ruleCard()
    const operationId = await applied(c)
    const dir = await mkdtemp(join(tmpdir(), 'pm-rule-edit-elsewhere-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const layer = where === 'global' ? GLOBAL_SCOPE_KEY : join(dir, 'other')
    if (where === 'project') await mkdir(layer)
    const path = join(where === 'global' ? dir : layer, 'AGENTS.md')
    await writeFile(path, EDITED_FILE)
    c.listed.push({ layer, file: 'AGENTS.md', path })
    await editReceipt(c, { layer, file: 'AGENTS.md', discoveredPath: path, realPath: await realpath(path) })
    expect(err(await c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId })).code).toBe('stale')
    expect(await readFile(path, 'utf8')).toBe(EDITED_FILE)
    expect(await c.text()).toBe(EDITED_FILE)
  })

  it.each([['改动 id 不符', 'op_other'], ['没带改动 id', undefined]])('%s：回 stale、文件不动', async (_, operationId) => {
    const c = await ruleCard()
    await applied(c)
    const command = operationId === undefined ? { cmd: 'undo' as const, decisionId: c.entry.id } : { cmd: 'undo' as const, decisionId: c.entry.id, operationId }
    expect(err(await c.e.run(command)).code).toBe('stale')
    expect(await c.text()).toBe(EDITED_FILE)
  })

  it.each([
    ['改后那一行又被改了', EDITED_FILE.replace('- 用 pnpm 安装依赖', '- 用 bun 安装依赖')],
    ['改后那一行出现两次', `${EDITED_FILE}\n- 用 pnpm 安装依赖\n`],
    ['改后那一行被挪进了围栏', '# 包管理\n\n```\n- 用 pnpm 安装依赖\n```\n\n- 先跑测试\n'],
    ['改后那一行被挪到了别的小节', '# 包管理\n\n- 先跑测试\n\n# 其他\n\n- 用 pnpm 安装依赖\n'],
    ['改后那一行所在小节的标题改了', EDITED_FILE.replace('# 包管理', '# 依赖')],
  ])('%s：回 stale、文件不动', async (_, changed) => {
    const c = await ruleCard()
    const operationId = await applied(c)
    await writeFile(c.path, changed)
    expect(err(await c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId })).code).toBe('stale')
    expect(await c.text()).toBe(changed)
    expect(await c.e.decisions.get(c.entry.id)).toBeUndefined()
  })

  it('发现路径换成指向别处同内容文件的软链接（真实路径变了）：回 stale、两份都不动', async () => {
    const c = await ruleCard()
    const operationId = await applied(c)
    const elsewhere = join(c.root, 'elsewhere.md')
    await rename(c.path, elsewhere)
    await symlink(elsewhere, c.path)
    expect(err(await c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId })).code).toBe('stale')
    expect(await readFile(elsewhere, 'utf8')).toBe(EDITED_FILE)
  })

  it.each([
    ['多行', '- 用 npm 安装依赖\n- 再加一行'],
    ['标题', '# 用 npm 安装依赖'],
    ['围栏起始', '```'],
    ['不属于原规则的句子', '- 用 yarn 安装依赖'],
    ['去掉列表符号的同一句（换回后不再是列表项）', '用 npm 安装依赖'],
  ])('回执里改前的一行被手改成%s：回 stale、文件不动', async (_, beforeLine) => {
    const c = await ruleCard()
    const operationId = await applied(c)
    await editReceipt(c, { beforeLine })
    expect(err(await c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId })).code).toBe('stale')
    expect(await c.text()).toBe(EDITED_FILE)
  })

  it('条目没能回到未决：文件已换回，如实报「已改回、卡片状态没更新」，不再动文件', async () => {
    let isFailing = false
    const c = await ruleCard({ env: { wrapPending: t => new Proxy(t, {
      get: (target, key, receiver) => {
        if (key === 'put') {
          return async (k: string, v: PendingDecision) => {
            if (isFailing && v.settled === undefined) throw new Error('磁盘写不进')
            return target.put(k, v)
          }
        }
        const value: unknown = Reflect.get(target, key, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as PendingTable } })
    const before = await c.bytes()
    const operationId = await applied(c)
    isFailing = true
    const r = ok(await c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId }))
    expect(r.ruleEdit).toEqual({ outcome: 'reverted-unrecorded', fileName: 'AGENTS.md' })
    expect(await c.bytes()).toEqual(before)
    expect((await c.e.sidecar.pending.get(c.entry.id))!.settled?.verdict).toBe('rule-edited')
  })

  describe('应用后立即撤销，每种行形态都得回原字节', () => {
    it.each([
      ['普通行', '# 包管理\n\n用 npm 安装依赖\n', '用 npm 安装依赖'],
      ['列表项', '- 先跑测试\n- 用 npm 安装依赖\n', '- 用 npm 安装依赖'],
      ['空格缩进的列表项', '- 外层\n  - 用 npm 安装依赖\n', '  - 用 npm 安装依赖'],
      ['有序列表项', '1. 先跑测试\n2) 用 npm 安装依赖\n', '2) 用 npm 安装依赖'],
      ['行尾带两个空格', '- 用 npm 安装依赖  \n- 别的\n', '- 用 npm 安装依赖  '],
      ['CRLF 文件', '# 标题\r\n\r\n- 用 npm 安装依赖\r\n- 别的\r\n', '- 用 npm 安装依赖'],
      ['混合换行', '- 别的\r- 用 npm 安装依赖\r\n- 第三\n', '- 用 npm 安装依赖'],
      ['带 BOM 的文件的首行', '﻿- 用 npm 安装依赖\n- 别的\n', '- 用 npm 安装依赖'],
      ['最后一行没有换行', '- 别的\n- 用 npm 安装依赖', '- 用 npm 安装依赖'],
    ])('%s', async (_, text, rule) => {
      const c = await ruleCard({ text, rule, llm: replies(editRuleReply()) })
      const before = await c.bytes()
      const operationId = await applied(c)
      expect(await c.bytes()).not.toEqual(before)
      ok(await c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId }))
      expect(await c.bytes()).toEqual(before)
    })
  })

  it('撤销后可以重新生成建议并再改一次', async () => {
    const c = await ruleCard()
    const operationId = await applied(c)
    ok(await c.e.run({ cmd: 'undo', decisionId: c.entry.id, operationId }))
    expect(await c.text()).toBe(RULE_FILE)
    ok(await c.e.run({ cmd: 'suggest', decisionId: c.entry.id }))
    expect((await c.suggestion())?.ruleEdit?.beforeLine).toBe(RULE_LINE)
    await applied(c)
    expect(await c.text()).toBe(EDITED_FILE)
  })
})

describe('撤销和改那一句交错', () => {
  it('撤销分流读过账本之后，别的操作才把条目结清成改了那一句：旧的撤销路径不碰它，回 stale，文件和回执都留着', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    let arrive!: () => void
    let release!: () => void
    const arrived = new Promise<void>(r => { arrive = r })
    const released = new Promise<void>(r => { release = r })
    let isArmed = true
    const decisions = new Proxy(c.e.decisions, {
      get: (target, key, receiver) => {
        if (key === 'listSettled') {
          return async () => {
            const all = await target.listSettled()
            if (isArmed) { isArmed = false; arrive(); await released }
            return all
          }
        }
        const value: unknown = Reflect.get(target, key, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as PendingDecisionsStore
    const deps = { store: c.e.store, decisions, snapshots: c.e.snapshots, ignores: new AdviceIgnoreStore(c.e.sidecar.adviceIgnores), instructions: c.read }
    const undoing = executeUndo({ decisionId: c.entry.id }, { workspacePath: c.project }, deps)
    await arrived
    expect(ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).ruleEdit?.outcome).toBe('applied')
    release()
    expect(await undoing).toMatchObject({ kind: 'error', code: 'stale' })
    expect(await c.text()).toBe(EDITED_FILE)
    expect((await c.e.decisions.getIncludingSettled(c.entry.id))!.settled).toMatchObject({ verdict: 'rule-edited', ruleEdit: { beforeLine: RULE_LINE, afterLine: '- 用 pnpm 安装依赖' } })
  })
})
