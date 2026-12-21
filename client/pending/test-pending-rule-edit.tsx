import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { MemoryCommand, MemoryCommandResult, PendingItem, RequestedProposal, Suggestion } from '../../src/gui/contract.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { ALL_SCOPE, createNavStore } from '../nav.ts'
import { memory, NOW } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { PendingTab } from './PendingTab.tsx'
import { SESSION, config, scannedHealth, setup, vertical, view } from './test-pending.tsx'

type Vertical = Extract<PendingItem, { kind: 'conflict-vertical' }>

const V = memory({ id: 'v', content: '改用 pnpm 了。', digest: 'sha1:v', updatedAt: 333 })
const BEFORE = '- 用 npm 安装依赖'
const AFTER = '- 用 pnpm 安装依赖'
const editRule: Suggestion = {
  id: 'sg_e', action: 'edit-rule', reason: '记忆写明后来改用 pnpm，指令文件那一句还是旧的。', isSourced: false, ops: [],
  ruleEdit: { fileName: 'AGENTS.md', beforeLine: BEFORE, replacement: '用 pnpm 安装依赖', afterLine: AFTER },
}
const card = (extra: Partial<Vertical> = {}): PendingItem => ({ ...vertical, memory: V, ...extra }) as PendingItem
const prepared = {
  credentialId: 'cred_1', fileName: 'AGENTS.md', discoveredPath: '/w/app/AGENTS.md', beforeLine: BEFORE, afterLine: AFTER, headings: ['工具', '包管理'],
}
const ok = (command: MemoryCommand, extra: Partial<Extract<MemoryCommandResult, { ok: true }>> = {}) => ({ ok: true, cmd: command.cmd, ...extra }) as MemoryCommandResult
const fail = (command: MemoryCommand, code: string, extra: object = {}) => ({ ok: false, cmd: command.cmd, code, detail: '服务端原话', ...extra }) as MemoryCommandResult
/** 准备回 prepared，应用回 applyResult。 */
const flow = (applyResult: (command: MemoryCommand) => MemoryCommandResult, prepare: (command: MemoryCommand) => MemoryCommandResult = c => ok(c, { ruleEditPrepared: prepared })) =>
  (command: MemoryCommand) => (command.cmd === 'prepare-rule-edit' ? prepare(command) : command.cmd === 'apply-rule-edit' ? applyResult(command) : ok(command))
const applied = (command: MemoryCommand) => ok(command, { ruleEdit: { outcome: 'applied', operationId: 'op_1', fileName: 'AGENTS.md', source: 'suggestion' } })
const confirmBlock = () => screen.getByRole('group', { name: '要修改 AGENTS.md 吗？' })
const adopt = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) }) }
const confirm = async () => { await act(async () => { fireEvent.click(within(confirmBlock()).getByRole('button', { name: '修改 AGENTS.md' })) }) }

describe('垂直冲突卡：建议改指令文件里的一句', () => {
  let clipboard: string[]
  beforeEach(() => {
    clipboard = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { clipboard.push(text) } } })
  })
  afterEach(() => { Reflect.deleteProperty(navigator, 'clipboard') })

  it('建议块写要改哪个文件、只改这一句、理由和改后正文；对照两边的标题；复制的是改后正文；标题下一句和说明行跟着改', async () => {
    setup([card({ suggestion: editRule })])
    expect(screen.getByText('改 AGENTS.md 里的这一句').tagName).toBe('STRONG')
    expect(screen.getByText('只改这一句，文件其余内容不动。这条记忆保留。')).toBeInTheDocument()
    expect(screen.getByText('记忆写明后来改用 pnpm，指令文件那一句还是旧的。')).toBeInTheDocument()
    expect(screen.getByText('用 pnpm 安装依赖')).toBeInTheDocument()
    expect(screen.getByText('建议改的是 AGENTS.md 里的一句，改之前会先让你确认。')).toBeInTheDocument()
    expect(screen.queryByText('指令文件不会被改动，处理只针对这条记忆。')).toBeNull()
    expect(screen.getByText('会改 AGENTS.md 里的这一句，改之前先让你确认，可以撤销。').parentElement).toHaveClass('pm-unified-actions')
    fireEvent.click(screen.getByRole('button', { name: '看和原文的对照 ›' }))
    expect(screen.getByRole('region', { name: '生成建议时的这一句' })).toHaveTextContent(BEFORE)
    expect(screen.getByRole('region', { name: '改后' })).toHaveTextContent('用 pnpm 安装依赖')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '复制改后的这一句' })) })
    expect(clipboard).toEqual(['用 pnpm 安装依赖'])
    expect(screen.getByRole('button', { name: '已复制' })).toBeInTheDocument()
  })

  describe('建议块的对照两边都是整行：列表符号、缩进和行尾不标删改，标出的差异只在正文里', () => {
    /** 对照一侧标了删改的片段在整行里的起止位置。 */
    const markedRanges = (text: HTMLElement) => {
      const ranges: [number, number][] = []
      let at = 0
      for (const node of Array.from(text.childNodes)) {
        const length = node.textContent!.length
        if (node.nodeName === 'DEL' || node.nodeName === 'INS') ranges.push([at, at + length])
        at += length
      }
      return ranges
    }

    it.each([
      ['带缩进的列表项', '  - ', '本项目使用 npm 安装依赖。', '本项目使用 pnpm 安装依赖。', ''],
      ['有序列表项（行尾两个空格）', '2) ', '用 npm 安装依赖', '用 pnpm 安装依赖', '  '],
      ['普通段落', '', '先跑 npm test 再提交', '先跑 pnpm test 再提交', ''],
    ])('%s', (_name, prefix, body, replacement, tail) => {
      const before = prefix + body + tail
      const after = prefix + replacement + tail
      setup([card({ suggestion: { ...editRule, ruleEdit: { fileName: 'AGENTS.md', beforeLine: before, afterLine: after, replacement } } })])
      fireEvent.click(screen.getByRole('button', { name: '看和原文的对照 ›' }))
      const sides = [['生成建议时的这一句', before], ['改后', after]] as const
      for (const [label, line] of sides) {
        const text = screen.getByRole('region', { name: label }).querySelector('.pm-model-text') as HTMLElement
        expect(text.textContent).toBe(line)
        const ranges = markedRanges(text)
        expect(ranges.length).toBeGreaterThan(0)
        for (const [start, end] of ranges) {
          expect(start).toBeGreaterThanOrEqual(prefix.length)
          expect(end).toBeLessThanOrEqual(line.length - tail.length)
        }
      }
    })
  })

  it('别的建议照旧写指令文件不会被改动', () => {
    setup([card({ suggestion: { ...editRule, id: 'sg_k', action: 'keep-both', ruleEdit: undefined, ops: [{ kind: 'keep', memoryId: 'v' }] } })])
    expect(screen.getByText('指令文件不会被改动，处理只针对这条记忆。')).toBeInTheDocument()
  })

  it('采纳只发准备；确认块写路径、实际文件、所在小节、说明和服务端给的前后两行；焦点在「取消」，开着时别的按钮不可用', async () => {
    const { commands } = setup([card({ suggestion: editRule })], { respond: flow(applied, c => ok(c, { ruleEditPrepared: { ...prepared, realPath: '/w/shared/AGENTS.md' } })) })
    await adopt()
    expect(commands()).toEqual([{ cmd: 'prepare-rule-edit', decisionId: 'd-v', suggestionId: 'sg_e' }])
    const block = confirmBlock()
    expect(within(block).getByText('/w/app/AGENTS.md')).toBeInTheDocument()
    expect(within(block).getByText('实际文件：/w/shared/AGENTS.md')).toBeInTheDocument()
    expect(within(block).getByText('所在小节：工具 › 包管理')).toBeInTheDocument()
    expect(within(block).getByText('只把下面这一行换掉，文件其余内容不动。改完可以在这张卡上撤销。')).toBeInTheDocument()
    // 区域里还有自己的小标题：取放正文的那一段逐字比
    expect(within(block).getByRole('region', { name: '现在这一行' }).querySelector('.pm-model-text')?.textContent).toBe(BEFORE)
    expect(within(block).getByRole('region', { name: '改后' }).querySelector('.pm-model-text')?.textContent).toBe(AFTER)
    expect(within(block).getByRole('button', { name: '取消' })).toHaveFocus()
    expect(screen.queryByRole('button', { name: '按建议处理' })).toBeNull()
    expect(screen.queryByRole('button', { name: '其他处理' })).toBeNull()
  })

  it('真实路径和发现路径相同、没有标题路径时只写路径', async () => {
    setup([card({ suggestion: editRule })], { respond: flow(applied, c => ok(c, { ruleEditPrepared: { ...prepared, headings: [] } })) })
    await adopt()
    expect(within(confirmBlock()).queryByText(/实际文件|所在小节/)).toBeNull()
  })

  it.each([['点「取消」', () => { fireEvent.click(within(confirmBlock()).getByRole('button', { name: '取消' })) }], ['按 Esc', () => { fireEvent.keyDown(within(confirmBlock()).getByRole('button', { name: '取消' }), { key: 'Escape' }) }]])(
    '%s：确认块收起，不发应用，按钮行回来',
    async (_, cancel) => {
      const { commands } = setup([card({ suggestion: editRule })], { respond: flow(applied) })
      await adopt()
      act(cancel)
      expect(screen.queryByRole('group', { name: '要修改 AGENTS.md 吗？' })).toBeNull()
      expect(commands().map(c => c.cmd)).toEqual(['prepare-rule-edit'])
      expect(screen.getByRole('button', { name: '按建议处理' })).toBeInTheDocument()
    },
  )

  it('确认后发凭据；结果卡写「已修改 AGENTS.md」和来由、这条记忆保留；撤销带改动 id', async () => {
    const { commands } = setup([card({ suggestion: editRule })], { respond: flow(applied) })
    await adopt()
    await confirm()
    expect(commands().at(-1)).toEqual({ cmd: 'apply-rule-edit', credentialId: 'cred_1' })
    expect(await screen.findByText('已修改 AGENTS.md')).toBeInTheDocument()
    expect(screen.getByText('按模型建议处理。AGENTS.md 里的这一句已改；这条记忆保留。')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-v', operationId: 'op_1' })
  })

  it('撤销时那一句已改回、卡片状态没更新：如实写，不再给撤销', async () => {
    setup([card({ suggestion: editRule })], {
      respond: command => (command.cmd === 'undo' ? ok(command, { decisionId: 'd-v', ruleEdit: { outcome: 'reverted-unrecorded', fileName: 'AGENTS.md' } }) : flow(applied)(command)),
    })
    await adopt()
    await confirm()
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: '撤销' })) })
    expect(await screen.findByText('已改回，但卡片状态没更新。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('撤销时那一句之后又改过：写撤销不了，结果卡留着', async () => {
    setup([card({ suggestion: editRule })], { respond: command => (command.cmd === 'undo' ? fail(command, 'stale') : flow(applied)(command)) })
    await adopt()
    await confirm()
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: '撤销' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent('这一句之后又改过，撤销不了。')
    expect(screen.getByText('已修改 AGENTS.md')).toBeInTheDocument()
  })

  it('没记上、已改回：原位写一句，卡片留在未决', async () => {
    setup([card({ suggestion: editRule })], { respond: flow(c => ok(c, { ruleEdit: { outcome: 'rolled-back', fileName: 'AGENTS.md', source: 'suggestion' } })) })
    await adopt()
    await confirm()
    expect(await screen.findByText('没记上，已经把那一句改回原样。')).toBeInTheDocument()
    expect(screen.queryByText('已修改 AGENTS.md')).toBeNull()
  })

  it('改了但没记下：写原来那一句、可以复制，不再给采纳', async () => {
    setup([card({ suggestion: editRule })], { respond: flow(c => ok(c, { ruleEdit: { outcome: 'written-unrecorded', fileName: 'AGENTS.md', beforeLine: BEFORE, source: 'suggestion' } })) })
    await adopt()
    await confirm()
    expect(await screen.findByText(`AGENTS.md 里这一句已经改了，但没能记下来，这张卡上撤销不了。原来那一句是：${BEFORE}`)).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '复制原来那一句' })) })
    expect(clipboard).toEqual([BEFORE])
    expect(screen.queryByRole('button', { name: '按建议处理' })).toBeNull()
  })

  it.each([
    ['准备', 'stale', {}, '没有成功：AGENTS.md 里这一句、这条记忆或这张卡刚有变化，这次没有修改。'],
    ['准备', 'not-editable', { notEditable: 'rule-not-unique' }, '没有成功：AGENTS.md 里这一句现在不能改（这一句找不到，或出现了不止一处），这次没有修改。可以复制改后的这一句自己改。'],
    ['应用', 'stale', {}, '没有成功：AGENTS.md 里这一句、这条记忆或这张卡刚有变化，这次没有修改。'],
    ['应用', 'write-failed', { writeFailure: 'changed' }, '没有成功：AGENTS.md 写不进去（文件在确认之后被改过），这次没有修改。'],
    ['准备', 'invalid-args', {}, '没有成功：AGENTS.md 里这一句现在不能改（改后的这一句不合要求），这次没有修改。可以复制改后的这一句自己改。'],
    ['应用', 'invalid-args', {}, '没有成功：AGENTS.md 里这一句现在不能改（改后的这一句不合要求），这次没有修改。可以复制改后的这一句自己改。'],
  ] as const)('%s回 %s：写原因和这次没有修改；这份建议不再给采纳，复制和补充要求留着', async (step, code, extra, text) => {
    setup([card({ suggestion: editRule })], { respond: step === '准备' ? flow(applied, c => fail(c, code, extra)) : flow(c => fail(c, code, extra)) })
    await adopt()
    if (step === '应用') await confirm()
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(screen.queryByRole('button', { name: '按建议处理' })).toBeNull()
    expect(screen.getByRole('button', { name: '复制改后的这一句' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '其他处理' })).toBeInTheDocument()
  })

  it.each([
    ['凭据失效', fail({ cmd: 'apply-rule-edit', credentialId: 'x' }, 'stale', { isCredentialLost: true }), '确认已经失效（超过 10 分钟，或连接换过），这次没有修改。可以再点一次，重新确认。'],
    ['拿不到写锁', fail({ cmd: 'apply-rule-edit', credentialId: 'x' }, 'lock-unavailable'), '现在拿不到记忆目录的写锁，这次没有修改。稍后再试。'],
    ['读写出错', fail({ cmd: 'apply-rule-edit', credentialId: 'x' }, 'write-failed', { writeFailure: 'io' }), 'AGENTS.md 写不进去（读写出错），这次没有修改。'],
    ['这张卡正被别的操作处理', fail({ cmd: 'apply-rule-edit', credentialId: 'x' }, 'claimed'), '这张卡正在被另一次操作处理，这次没有修改。稍后可以再点一次，重新确认。'],
  ] as const)('应用时%s：关掉确认块，写原因，可以再点采纳重新准备', async (_, result, text) => {
    const { commands } = setup([card({ suggestion: editRule })], { respond: flow(() => result) })
    await adopt()
    await confirm()
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(screen.queryByRole('group', { name: '要修改 AGENTS.md 吗？' })).not.toBeInTheDocument()
    await adopt()
    expect(commands().map(c => c.cmd)).toEqual(['prepare-rule-edit', 'apply-rule-edit', 'prepare-rule-edit'])
  })

  it('应用没拿到结果：不写「没有修改」，写刷新后看状态', async () => {
    setup([card({ suggestion: editRule })], { respond: flow(c => ({ ok: false, cmd: c.cmd, code: 'failed', detail: 'connection closed' }) as MemoryCommandResult) })
    await adopt()
    await confirm()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('没拿到结果，刷新后看这张卡现在的状态。')
    expect(alert).not.toHaveTextContent('没有修改')
  })

  describe('补充要求生成的方案', () => {
    const basis = { conflictFingerprint: 'cf', memories: [{ memoryId: 'v', fingerprint: 'fv', scopeKey: '/w/app' }], baseline: { workspace: '/w/app', fingerprint: 'bf' } }
    const proposal: RequestedProposal = {
      action: 'edit-rule', reason: '照你说的改那一句。', basis, ops: [],
      ruleEdit: { beforeLine: BEFORE, replacement: '用 pnpm 安装依赖', afterLine: AFTER, headings: ['包管理'], fileName: 'CLAUDE.md' },
    }
    const drafted = (rest: (command: MemoryCommand) => MemoryCommandResult) => (command: MemoryCommand): MemoryCommandResult => (command.cmd === 'draft-proposal'
      ? { ok: true, cmd: 'draft-proposal', proposal, model: 'deepseek-v4-flash' } as MemoryCommandResult
      : rest(command))
    const generate = async () => {
      fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
      fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这条？' }), { target: { value: '改指令文件' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    }

    it('方案和建议块同样写；标题下一句跟着方案；应用发带方案的准备，确认后结果卡写「按你的要求处理。」', async () => {
      const { commands } = setup([card({ noSuggestion: { code: 'not-generated' } })], {
        respond: drafted(flow(c => ok(c, { ruleEdit: { outcome: 'applied', operationId: 'op_2', fileName: 'CLAUDE.md', source: 'request' } }), c => ok(c, { ruleEditPrepared: { ...prepared, fileName: 'CLAUDE.md' } }))),
      })
      expect(screen.getByText('指令文件不会被改动，处理只针对这条记忆。')).toBeInTheDocument()
      await generate()
      const area = document.querySelector('.pm-proposal') as HTMLElement
      expect(within(area).getByText('改 CLAUDE.md 里的这一句').tagName).toBe('STRONG')
      expect(within(area).getByText('应用后会改 CLAUDE.md 里的这一句，改之前先让你确认，可以撤销。')).toBeInTheDocument()
      expect(screen.getByText('建议改的是 CLAUDE.md 里的一句，改之前会先让你确认。')).toBeInTheDocument()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '应用' })) })
      expect(commands().at(-1)).toEqual({ cmd: 'prepare-rule-edit', decisionId: 'd-v', proposal })
      await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: '要修改 CLAUDE.md 吗？' })).getByRole('button', { name: '修改 CLAUDE.md' })) })
      expect(await screen.findByText('已修改 CLAUDE.md')).toBeInTheDocument()
      expect(screen.getByText('按你的要求处理。CLAUDE.md 里的这一句已改；这条记忆保留。')).toBeInTheDocument()
    })

    it('改要求：第二轮请求带上上一稿的改后正文', async () => {
      const { commands } = setup([card({ noSuggestion: { code: 'not-generated' } })], { respond: drafted(flow(applied)) })
      await generate()
      fireEvent.click(screen.getByRole('button', { name: '改要求' }))
      fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这条？' }), { target: { value: '把「所有」去掉' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
      const second = commands().filter(c => c.cmd === 'draft-proposal').at(-1)
      expect(second).toMatchObject({ request: '把「所有」去掉', priorRequests: ['改指令文件'], previous: { action: 'edit-rule', reason: '照你说的改那一句。', ops: [], ruleEdit: proposal.ruleEdit } })
    })

    it('准备回不能改：这份方案不再给「应用」，「改要求」和复制留着', async () => {
      setup([card({ noSuggestion: { code: 'not-generated' } })], { respond: drafted(flow(applied, c => fail(c, 'not-editable', { notEditable: 'line-changed' }))) })
      await generate()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '应用' })) })
      expect(await screen.findByRole('alert')).toHaveTextContent('CLAUDE.md 里这一句现在不能改（这一句已经和生成建议时不一样了）')
      expect(screen.queryByRole('button', { name: '应用' })).toBeNull()
      expect(screen.getByRole('button', { name: '改要求' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '复制改后的这一句' })).toBeInTheDocument()
    })
  })

  it('英文界面：建议、说明和确认块', async () => {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(card({ suggestion: editRule })), health: scannedHealth(NOW) }, respond: flow(applied) })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
    expect(screen.getByText('Edit this line in AGENTS.md', { selector: 'strong' })).toBeInTheDocument()
    expect(screen.getByText('The suggestion changes one line in AGENTS.md. You confirm before anything changes.')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Apply suggestion' })) })
    await waitFor(() => { expect(screen.getByRole('group', { name: 'Edit AGENTS.md?' })).toBeInTheDocument() })
    expect(screen.getByRole('button', { name: 'Edit AGENTS.md' })).toBeInTheDocument()
  })
})
