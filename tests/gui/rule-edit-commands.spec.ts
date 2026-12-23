import { chmod, realpath, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { suggestionBasis, type PendingTable } from '../../src/governance/decisions.ts'
import { pendingDecisionSchema } from '../../src/governance/schema.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { pendingViewSchema } from '../../src/gui/contract.ts'
import type { ReadInstructions } from '../../src/governance/instructions.ts'
import type { ViewWriter } from '../../src/gui/view-writer.ts'
import { editFingerprint } from '../../src/governance/snapshots.ts'
import { env, err, ok } from '../helpers/gui-command-env.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { EDITED_FILE, RULE_FILE, RULE_LINE, editRuleReply, replies, ruleCard } from '../helpers/rule-edit-card.ts'
import { canDenyAccess } from '../helpers/platform.ts'

/** 表的替身：照常调真实表，只换掉给出的方法（文件系统和账本表都是进程边界）。 */
function intercept(table: PendingTable, over: Partial<Record<keyof PendingTable, unknown>>): PendingTable {
  return new Proxy(table, {
    get: (target, key, receiver) => {
      if (key in over) return over[key as keyof PendingTable]
      const value: unknown = Reflect.get(target, key, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

describe('改指令文件里的一句：确认', () => {
  it('准备成功：给凭据和要给用户看的内容（发现路径、改前改后整行、所在小节），不写文件', async () => {
    const c = await ruleCard()
    expect(await c.suggestion()).toMatchObject({ action: 'edit-rule', ops: [], ruleEdit: { beforeLine: RULE_LINE, replacement: '用 pnpm 安装依赖', afterLine: '- 用 pnpm 安装依赖', headings: ['包管理'] } })
    const r = ok(await c.e.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, suggestionId: (await c.suggestion())!.id }))
    // 临时目录本身可能经软链接（macOS 的 /var 指向 /private/var）：真实路径不同时另给
    const real = await realpath(c.path)
    expect(r.ruleEditPrepared).toEqual({
      credentialId: expect.any(String), fileName: 'AGENTS.md', discoveredPath: c.path, ...(real !== c.path ? { realPath: real } : {}), beforeLine: RULE_LINE, afterLine: '- 用 pnpm 安装依赖', headings: ['包管理'],
    })
    expect(await c.text()).toBe(RULE_FILE)
  })

  it('发现路径是软链接时另给实际文件', async () => {
    const c = await ruleCard({ suggest: false })
    const real = join(c.root, 'real-agents.md')
    await writeFile(real, RULE_FILE)
    const linkPath = join(c.project, 'CLAUDE.md')
    await symlink(real, linkPath)
    c.listed.splice(0, 1, { layer: c.project, file: 'CLAUDE.md', path: linkPath })
    const t = { layer: c.project, file: 'CLAUDE.md', ruleId: ruleId(RULE_LINE), path: linkPath }
    const entry = (await c.e.decisions.upsert({ kind: 'rule-conflict', memoryIds: ['mem_r'], workspaces: [c.project], baselineRef: 'CLAUDE.md', baselineTarget: t, summary: 's', fingerprint: 'fp-link' }, c.e.clock.now)).entry
    ok(await c.e.run({ cmd: 'suggest', decisionId: entry.id }))
    const suggestionId = (await c.e.decisions.get(entry.id))!.suggestion!.id
    const r = ok(await c.e.run({ cmd: 'prepare-rule-edit', decisionId: entry.id, suggestionId }))
    expect(r.ruleEditPrepared).toMatchObject({ fileName: 'CLAUDE.md', discoveredPath: linkPath, realPath: expect.stringMatching(/real-agents\.md$/) })
  })

  it('凭据过期、重放都回凭据失效，这次请求不动文件；过期后重新准备能应用', async () => {
    const c = await ruleCard()
    const expired = await c.prepare()
    c.e.clock.now += 10 * 60_000 + 1
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: expired }))).toMatchObject({ code: 'stale', isCredentialLost: true })
    expect(await c.text()).toBe(RULE_FILE)
    const fresh = await c.prepare()
    expect(ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: fresh })).ruleEdit).toMatchObject({ outcome: 'applied', fileName: 'AGENTS.md' })
    expect(await c.text()).toBe(EDITED_FILE)
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: fresh }))).toMatchObject({ code: 'stale', isCredentialLost: true })
    expect(await c.text()).toBe(EDITED_FILE)
    // 首次应用成功后重放：条目已结清，不回到未决
    expect(await c.e.decisions.get(c.entry.id)).toBeUndefined()
    expect((await c.e.decisions.getIncludingSettled(c.entry.id))!.settled!.verdict).toBe('rule-edited')
  })

  it('换了一份建议后旧凭据回内容失效、不动文件', async () => {
    const c = await ruleCard({ llm: replies(editRuleReply(), editRuleReply('用 pnpm 安装全部依赖')) })
    const old = await c.prepare()
    // 记忆改了：旧建议失效，重新生成一份
    await c.e.store.update({ id: 'mem_r', workspacePath: c.project }, r => ({ ...r, content: '已经改用 pnpm' }))
    ok(await c.e.run({ cmd: 'suggest', decisionId: c.entry.id }))
    const r = err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: old }))
    expect(r.code).toBe('stale')
    expect(r.isCredentialLost).toBeUndefined()
    expect(await c.text()).toBe(RULE_FILE)
  })

  it('条目修订号变了（同一发现再报了一次）旧凭据不执行', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    const entry = (await c.e.decisions.get(c.entry.id))!
    await c.e.decisions.upsert({ kind: 'rule-conflict', memoryIds: entry.memoryIds, workspaces: entry.workspaces!, baselineRef: entry.baselineRef!, baselineTarget: entry.baselineTarget!, summary: '再报一次', fingerprint: entry.fingerprint! }, c.e.clock.now + 1)
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).code).toBe('stale')
    expect(await c.text()).toBe(RULE_FILE)
  })

  it('两个独立的命令处理器实例之间凭据不通用；另一个实例重新准备后能应用', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    const other = env({ readInstructions: c.read, llm: c.llm })
    expect(err(await other.run({ cmd: 'apply-rule-edit', credentialId: credential }))).toMatchObject({ code: 'stale', isCredentialLost: true })
    expect(await c.text()).toBe(RULE_FILE)
    const suggestionId = (await c.suggestion())!.id
    const again = ok(await other.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, suggestionId })).ruleEditPrepared!.credentialId
    expect(ok(await other.run({ cmd: 'apply-rule-edit', credentialId: again })).ruleEdit).toMatchObject({ outcome: 'applied' })
    expect(await c.text()).toBe(EDITED_FILE)
  })

  it('生成后只改了标题：准备时不出凭据；确认后只改了标题：应用不执行', async () => {
    const c = await ruleCard()
    await writeFile(c.path, RULE_FILE.replace('# 包管理', '# 依赖'))
    const suggestionId = (await c.suggestion())!.id
    expect(err(await c.e.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, suggestionId }))).toMatchObject({ code: 'not-editable', notEditable: 'line-changed' })
    await writeFile(c.path, RULE_FILE)
    const credential = await c.prepare()
    await writeFile(c.path, RULE_FILE.replace('# 包管理', '# 依赖'))
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).code).toBe('stale')
    expect(await c.text()).toBe(RULE_FILE.replace('# 包管理', '# 依赖'))
  })

  it('回传的方案里改后的一句不合格时准备不出凭据', async () => {
    const c = await ruleCard({ suggest: false })
    const memory = (await c.e.store.get('mem_r', { workspacePath: c.project }))!
    const basis = suggestionBasis(c.entry, [memory])
    const proposal = { action: 'edit-rule' as const, reason: 'r', ops: [], basis, ruleEdit: { beforeLine: RULE_LINE, replacement: '# 改成标题', afterLine: '- # 改成标题', headings: ['包管理'], fileName: 'AGENTS.md' } }
    const r = err(await c.e.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, proposal }))
    expect(r.code).toBe('invalid-args')
    expect(r.notEditable).toBeUndefined()
    expect(err(await c.e.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, proposal: { ...proposal, ruleEdit: { ...proposal.ruleEdit, replacement: '用 pnpm 安装依赖', afterLine: '- 用 pnpm 安装依赖' }, ops: [{ kind: 'keep', memoryId: 'mem_r' }] } })).code).toBe('invalid-args')
    expect(await c.text()).toBe(RULE_FILE)
  })
})

describe('改指令文件里的一句：应用的结果', () => {
  it('已改：只换这一行、条目结清并记下回执、记忆不动；用本版 schema 读得回', async () => {
    const c = await ruleCard()
    const before = await c.e.store.get('mem_r', { workspacePath: c.project })
    const r = ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: await c.prepare() }))
    expect(r.ruleEdit).toEqual({ outcome: 'applied', operationId: expect.any(String), fileName: 'AGENTS.md', source: 'suggestion' })
    const { operationId } = r.ruleEdit as { operationId: string }
    expect(await c.text()).toBe(EDITED_FILE)
    const settled = (await c.e.decisions.getIncludingSettled(c.entry.id))!
    expect(settled.settled).toMatchObject({
      verdict: 'rule-edited', proposal: { source: 'suggestion', action: 'edit-rule' },
      ruleEdit: { operationId, layer: c.project, file: 'AGENTS.md', discoveredPath: c.path, beforeLine: RULE_LINE, afterLine: '- 用 pnpm 安装依赖', headings: ['包管理'] },
    })
    expect(pendingDecisionSchema.parse(JSON.parse(JSON.stringify(settled)))).toEqual(settled)
    expect(await c.e.store.get('mem_r', { workspacePath: c.project })).toEqual(before)
    const view = pendingViewSchema.parse(await c.e.readView('pending'))
    expect(view.items.some(i => 'decisionId' in i && i.decisionId === c.entry.id)).toBe(false)
  })

  it('认领不到：回 claimed，文件和条目都不动', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    const entry = (await c.e.decisions.get(c.entry.id))!
    let inner: unknown
    await c.e.decisions.withPairClaim(entry, async () => { inner = await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential }) })
    expect(err(inner as never).code).toBe('claimed')
    expect(await c.text()).toBe(RULE_FILE)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it('文件在准备后被改：回内容失效，文件留着别处的改动', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    await writeFile(c.path, RULE_FILE.replace(RULE_LINE, '- 用 yarn 安装依赖'))
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).code).toBe('stale')
    expect(await c.text()).toBe(RULE_FILE.replace(RULE_LINE, '- 用 yarn 安装依赖'))
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it('这一句在准备后挪了位置（上面插进一行）：回内容失效，文件留着别处的改动', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    const moved = RULE_FILE.replace(RULE_LINE, `- 先装 Node 24\n${RULE_LINE}`)
    await writeFile(c.path, moved)
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).code).toBe('stale')
    expect(await c.text()).toBe(moved)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it('准备后文件末尾多了一行和改后的一句相同：改后的一句不再合格，回参数不合格，文件留着别处的改动', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    await writeFile(c.path, `${RULE_FILE}- 用 pnpm 安装依赖\n`)
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).code).toBe('invalid-args')
    expect(await c.text()).toBe(`${RULE_FILE}- 用 pnpm 安装依赖\n`)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it('文件在准备后变成只读：不执行', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    await chmod(c.path, 0o444)
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).code).toBe('stale')
    expect(await c.text()).toBe(RULE_FILE)
  })

  it.skipIf(!canDenyAccess)('写不进去（所在目录不可写）：回写入失败加原因类别，文件和条目都不动', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    await chmod(c.project, 0o555)
    try {
      expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential }))).toMatchObject({ code: 'write-failed', writeFailure: 'io' })
    } finally {
      await chmod(c.project, 0o755)
    }
    expect(await c.text()).toBe(RULE_FILE)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it('锁内条目已被另一操作结清：回内容失效、不动文件', async () => {
    const c = await ruleCard()
    const credential = await c.prepare()
    ok(await c.e.run({ cmd: 'resolve', decisionId: c.entry.id, verdict: 'keep-both', allowCrossWorkspace: true }))
    expect(err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).code).toBe('stale')
    expect(await c.text()).toBe(RULE_FILE)
  })

  it('两张凭据先后应用：第一张改成，第二张回内容失效，文件只改一次，条目不回到未决', async () => {
    const c = await ruleCard()
    const first = await c.prepare()
    const second = await c.prepare()
    expect(ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: first })).ruleEdit?.outcome).toBe('applied')
    const r = err(await c.e.run({ cmd: 'apply-rule-edit', credentialId: second }))
    expect(r.code).toBe('stale')
    expect(r.isCredentialLost).toBeUndefined()
    expect(await c.text()).toBe(EDITED_FILE)
    expect(await c.e.decisions.get(c.entry.id)).toBeUndefined()
  })

  it('结清没写上：把那一句换回原样，条目仍未决', async () => {
    let isFailing = false
    const c = await ruleCard({ env: { wrapPending: t => intercept(t, {
      put: async (key: string, value: Parameters<PendingTable['put']>[1]) => {
        if (isFailing && value.settled?.verdict === 'rule-edited') throw new Error('磁盘写不进')
        return t.put(key, value)
      },
    }) } })
    const before = await c.bytes()
    const credential = await c.prepare()
    isFailing = true
    expect(ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).ruleEdit).toEqual({ outcome: 'rolled-back', fileName: 'AGENTS.md', source: 'suggestion' })
    expect(await c.bytes()).toEqual(before)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it.skipIf(!canDenyAccess)('结清没写上、换回也失败：如实报文件已改、没记下，给出原来那一句', async () => {
    let dir = ''
    const c = await ruleCard({ env: { wrapPending: t => intercept(t, {
      put: async (key: string, value: Parameters<PendingTable['put']>[1]) => {
        if (dir !== '' && value.settled?.verdict === 'rule-edited') {
          await chmod(dir, 0o555)
          throw new Error('磁盘写不进')
        }
        return t.put(key, value)
      },
    }) } })
    const credential = await c.prepare()
    dir = c.project
    try {
      expect(ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).ruleEdit).toEqual({ outcome: 'written-unrecorded', fileName: 'AGENTS.md', beforeLine: RULE_LINE, source: 'suggestion' })
    } finally {
      await chmod(c.project, 0o755)
    }
    expect(await c.text()).toBe(EDITED_FILE)
    expect(await c.e.decisions.get(c.entry.id)).toBeDefined()
  })

  it('清扫抛错、释放认领失败、视图重写失败都不改变已改成的结果', async () => {
    let isBroken = false
    const c = await ruleCard({
      env: {
        wrapPending: t => intercept(t, {
          list: async () => { if (isBroken) throw new Error('列不出'); return t.list() },
          claim: async (key: string) => {
            const release = await t.claim(key)
            return release === undefined ? undefined : async () => { await release(); if (isBroken) throw new Error('释放失败') }
          },
        }),
        wrapViews: views => ({ ...views, request: async () => { if (isBroken) throw new Error('视图写不进'); return views.request() }, rewriteAll: () => views.rewriteAll(), collectViews: () => views.collectViews(), requestCheckups: () => views.requestCheckups() }),
      },
    })
    const credential = await c.prepare()
    isBroken = true
    expect(ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential })).ruleEdit?.outcome).toBe('applied')
    isBroken = false
    expect(await c.text()).toBe(EDITED_FILE)
    expect((await c.e.decisions.getIncludingSettled(c.entry.id))!.settled!.verdict).toBe('rule-edited')
  })
})

/** 一个停点：到这里先报到、再等放行。 */
function stopPoint() {
  let arrive!: () => void
  let release!: () => void
  const arrived = new Promise<void>(r => { arrive = r })
  const released = new Promise<void>(r => { release = r })
  return { arrived, release, wait: async () => { arrive(); await released } }
}

/** 数视图被请求重写的次数；isBroken 为真时重写抛错。 */
function countedViews() {
  const requests = { count: 0, isBroken: false }
  const wrapViews = (writer: ViewWriter) => ({
    request: async (...args: Parameters<ViewWriter['request']>) => { requests.count++; if (requests.isBroken) throw new Error('视图写不进'); return writer.request(...args) },
    rewriteAll: writer.rewriteAll.bind(writer), collectViews: writer.collectViews.bind(writer), requestCheckups: writer.requestCheckups.bind(writer),
  })
  return { requests, wrapViews }
}

const hasCard = async (c: Awaited<ReturnType<typeof ruleCard>>) => pendingViewSchema.parse(await c.e.readView('pending')).items.some(i => 'decisionId' in i && i.decisionId === c.entry.id)

describe('改指令文件里的一句：没写文件的失败之后视图照样重写', () => {
  it('准备途中条目被别的操作结清、标题也改了：回不能改，视图里不再有这张未决卡', async () => {
    const c = await ruleCard()
    ok(await c.e.run({ cmd: 'refresh-views' }))
    expect(await hasCard(c)).toBe(true)
    const stop = stopPoint()
    let isArmed = true
    const pausing: ReadInstructions = Object.assign(async (...args: Parameters<ReadInstructions>) => {
      if (isArmed) { isArmed = false; await stop.wait() }
      return c.read(...args)
    }, { readRendered: c.read.readRendered })
    const other = env({ readInstructions: pausing, llm: c.llm })
    const running = other.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, suggestionId: (await c.suggestion())!.id })
    await stop.arrived
    // 别的操作直接在账本里结清（不经命令，不顺带重写视图），同时有人改了小节标题
    await c.e.decisions.settle(c.entry.id, 'keep-both', c.e.clock.now, { fingerprint: 'fp-other' })
    await writeFile(c.path, RULE_FILE.replace('# 包管理', '# 依赖'))
    stop.release()
    expect(err(await running).code).toBe('not-editable')
    expect(await hasCard(c)).toBe(false)
  })

  it.each(['prepare-rule-edit', 'apply-rule-edit'])('%s 的参数读不出：回参数不合格，条目已被别处结清时视图里不再有这张未决卡', async cmd => {
    const c = await ruleCard()
    ok(await c.e.run({ cmd: 'refresh-views' }))
    expect(await hasCard(c)).toBe(true)
    // 别的操作直接在账本里结清（不经命令，不顺带重写视图）
    await c.e.decisions.settle(c.entry.id, 'keep-both', c.e.clock.now, { fingerprint: 'fp-other' })
    expect(await hasCard(c)).toBe(true)
    const result = await c.e.runRaw(` ${cmd} {}`)
    expect(result).toMatchObject({ ok: false, code: 'invalid-args' })
    expect('cmd' in result ? result.cmd : undefined).toBeUndefined()
    expect(await hasCard(c)).toBe(false)
    expect(await c.text()).toBe(RULE_FILE)
  })

  it.each([
    ['准备时这一句已不能改', 'not-editable'],
    ['准备时回传的方案不是改这一句', 'invalid-args'],
    ['应用时凭据失效', 'stale'],
    ...(canDenyAccess ? [['应用时写不进去', 'write-failed']] as const : []),
    ['应用时认领不到', 'claimed'],
  ] as const)('%s（%s）：请求重写视图；重写出错也不改变这次的结果', async (_name, code) => {
    for (const isBroken of [false, true]) {
      const views = countedViews()
      const c = await ruleCard({ env: { wrapViews: views.wrapViews } })
      const suggestion = (await c.suggestion())!
      let run: () => Promise<unknown>
      if (code === 'not-editable') {
        await writeFile(c.path, RULE_FILE.replace(RULE_LINE, '- 用 yarn 安装依赖'))
        run = () => c.e.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, suggestionId: suggestion.id })
      } else if (code === 'invalid-args') {
        run = () => c.e.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, proposal: { action: 'keep-both', reason: 'r', ops: [], basis: suggestion.basis } })
      } else if (code === 'stale') {
        run = () => c.e.run({ cmd: 'apply-rule-edit', credentialId: 'made-up' })
      } else if (code === 'write-failed') {
        const credential = await c.prepare()
        await chmod(c.project, 0o555)
        run = async () => { try { return await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential }) } finally { await chmod(c.project, 0o755) } }
      } else {
        const credential = await c.prepare()
        const entry = (await c.e.decisions.get(c.entry.id))!
        run = async () => { let inner: unknown; await c.e.decisions.withPairClaim(entry, async () => { inner = await c.e.run({ cmd: 'apply-rule-edit', credentialId: credential }) }); return inner }
      }
      const before = views.requests.count
      views.requests.isBroken = isBroken
      expect(err(await run() as never).code).toBe(code)
      expect(views.requests.count).toBe(before + 1)
      expect(await c.text()).toBe(code === 'not-editable' ? RULE_FILE.replace(RULE_LINE, '- 用 yarn 安装依赖') : RULE_FILE)
    }
  })
})

describe('改指令文件里的一句：别的入口一律不改文件', () => {
  it('采纳建议、带改法的方案都回参数不合格；直接裁决照常、不动文件', async () => {
    const c = await ruleCard()
    const s = (await c.suggestion())!
    expect(err(await c.e.run({ cmd: 'apply-proposal', decisionId: c.entry.id, suggestionId: s.id })).code).toBe('invalid-args')
    const proposal = { action: 'edit-rule' as const, reason: 'r', ops: [], basis: s.basis, ruleEdit: { ...s.ruleEdit!, fileName: 'AGENTS.md' } }
    expect(err(await c.e.run({ cmd: 'apply-proposal', decisionId: c.entry.id, proposal })).code).toBe('invalid-args')
    expect(await c.text()).toBe(RULE_FILE)
    ok(await c.e.run({ cmd: 'resolve', decisionId: c.entry.id, verdict: 'keep-both', allowCrossWorkspace: true }))
    expect(await c.text()).toBe(RULE_FILE)
  })

  it('按要求生成的改法要先准备再应用：回传的方案得到同样的确认内容', async () => {
    const c = await ruleCard({ suggest: false, llm: replies(JSON.stringify({ action: 'edit-rule', reason: '会改成 pnpm', replacement: '用 pnpm 安装依赖' })) })
    const memory = (await c.e.store.get('mem_r', { workspacePath: c.project }))!
    const drafted = ok(await c.e.run({ cmd: 'draft-proposal', decisionId: c.entry.id, request: '把那句改成 pnpm', bases: [{ updatedAt: memory.updatedAt, digest: editFingerprint(memory) }] }))
    expect(drafted.proposal).toMatchObject({ action: 'edit-rule', ops: [], ruleEdit: { beforeLine: RULE_LINE, replacement: '用 pnpm 安装依赖', afterLine: '- 用 pnpm 安装依赖', headings: ['包管理'], fileName: 'AGENTS.md' } })
    const prepared = ok(await c.e.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, proposal: drafted.proposal! })).ruleEditPrepared!
    expect(prepared.afterLine).toBe('- 用 pnpm 安装依赖')
    expect(ok(await c.e.run({ cmd: 'apply-rule-edit', credentialId: prepared.credentialId })).ruleEdit).toMatchObject({ outcome: 'applied', source: 'request' })
    expect((await c.e.decisions.getIncludingSettled(c.entry.id))!.settled!.proposal).toEqual({ source: 'request', action: 'edit-rule' })
  })

  it('上一稿改后的一句含高危密钥：回 secret-critical，不发给模型', async () => {
    const llm = replies(editRuleReply())
    const c = await ruleCard({ suggest: false, llm })
    const memory = (await c.e.store.get('mem_r', { workspacePath: c.project }))!
    const previous = { action: 'edit-rule' as const, reason: '会改成 pnpm', ops: [], ruleEdit: { beforeLine: RULE_LINE, replacement: `用 pnpm 安装依赖，token ${FAKE_SECRET.github}`, afterLine: `- 用 pnpm 安装依赖，token ${FAKE_SECRET.github}`, headings: ['包管理'], fileName: 'AGENTS.md' } }
    const bases: [{ updatedAt: number; digest: string }] = [{ updatedAt: memory.updatedAt, digest: editFingerprint(memory) }]
    expect(err(await c.e.run({ cmd: 'draft-proposal', decisionId: c.entry.id, request: '换个说法', bases, previous })).code).toBe('secret-critical')
    expect(llm.calls).toBe(0)
    expect(await c.text()).toBe(RULE_FILE)
  })

  it('指令文件那一句不能改时生成的建议和原来一样，没有改法', async () => {
    const c = await ruleCard({ text: '# 包管理\n\n- 用 npm 安装依赖\n- ABC\n+ abc\n\n- 用 npm 安装依赖\n', llm: replies(JSON.stringify({ action: 'keep-both', reason: '各管一块' })) })
    expect(await c.suggestion()).toMatchObject({ action: 'keep-both' })
    expect((await c.suggestion())!.ruleEdit).toBeUndefined()
  })

  it('读取器现读：清单里换成别的来源后准备不出凭据', async () => {
    const c = await ruleCard()
    c.listed.splice(0, 1, { layer: c.project, file: 'AGENTS.md', path: join(c.project, 'moved.md') })
    const suggestionId = (await c.suggestion())!.id
    expect(err(await c.e.run({ cmd: 'prepare-rule-edit', decisionId: c.entry.id, suggestionId }))).toMatchObject({ code: 'not-editable', notEditable: 'source-unavailable' })
  })
})
