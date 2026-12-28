// 设置页各项的说明：正文一句逐字、项名后的「i」点开后逐段逐字；体检关着、换了说明时没有「i」；左右排和上下排的先后。
import { describe, expect, it } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { CheckupView } from '../../../../src/gui/contract.ts'
import { createFakeGateway } from '../../../gateway.fake.ts'
import { createTranslator } from '../../../i18n.tsx'
import { en, zh, type LocaleKey } from '../../../locales.ts'
import { NOW } from '../../../test-utils.tsx'
import { checkupView } from '../../../test-views.ts'
import { PanelShell } from '../../../ui/PanelShell.tsx'
import { createFakeConfigForm, DEFAULT_SECTION } from './config-form.fake.ts'
import { SettingsPage } from './SettingsPage.tsx'

const checkups: CheckupView = checkupView({
  selections: { checkup: null, expansion: null, dreams: null },
  dreams: { isComplete: true, defaultEnabled: true, defaultSessionReview: false, weekTokens: 12_000, weekCap: 2_000_000 },
})

/** 渲染设置页，三页都打开过、「更多运行条件」展开着；四页同时挂着，之后切页就能看到。 */
function setup({ value = {}, dict = zh, session }: { value?: Record<string, unknown>; dict?: Record<LocaleKey, string>; session?: 'none' } = {}) {
  const gateway = createFakeGateway({
    views: { checkups },
    respond: command => command.cmd === 'list-models'
      ? { ok: true, cmd: command.cmd, providers: [] }
      : command.cmd === 'dialogue-records-state' ? { ok: true, cmd: command.cmd, dialogueRecords: { status: 'ready' } } : { ok: true, cmd: command.cmd },
    ...(session === 'none' ? { session: { kind: 'none' } as const } : {}),
  })
  render(
    <PanelShell gateway={gateway} t={createTranslator(dict)}>
      <SettingsPage form={createFakeConfigForm({ value: { ...structuredClone(DEFAULT_SECTION), ...value } })} onOpenMemoryPage={() => {}} now={NOW} />
    </PanelShell>,
  )
  open(2)
  fireEvent.click(screen.getByRole('button', { name: dict['settings.moreConditions.label'] }))
}

const pageTabs = () => within(screen.getAllByRole('tablist')[0]!).getAllByRole('tab')
/** 切到第几页：0 记什么、1 怎么用、2 怎么管、3 其他设置。 */
const open = (page: number) => { fireEvent.click(pageTabs()[page]!) }
const panel = () => screen.getByRole('tabpanel')
const item = (label: string) => within(panel()).getByText(label, { selector: '.pm-setting-label' }).closest('.pm-setting') as HTMLElement
/** 一项的主控件：分段、步进、下拉、开关、输入框；都没有时是那颗链接或动作按钮。 */
const control = (label: string) => {
  const row = within(item(label))
  for (const role of ['tablist', 'group', 'combobox', 'switch', 'textbox'] as const) {
    const found = row.queryAllByRole(role)[0]
    if (found !== undefined) return found
  }
  return row.getAllByRole('button').find(button => !button.hasAttribute('aria-expanded'))!
}
const infoButton = (label: string) => within(item(label)).queryByRole('button', { name: /^(关于|About )/ })
/** 点开「i」，逐段取文字，再收起。 */
const infoParagraphs = (label: string) => {
  const button = infoButton(label)!
  fireEvent.click(button)
  const texts = [...document.getElementById(button.getAttribute('aria-controls')!)!.children].map(el => el.textContent)
  fireEvent.click(button)
  return texts
}

const isBefore = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

/** 页、项名、正文（没有正文的给空）、「i」的各段（没有「i」的给空）。 */
const HINTS: Array<[page: number, label: string, hint: string, info: string[]]> = [
  [1, '超出上限时', '记忆超出上限时，照常带入还是不带入。', [
    '自动放宽：超出的照常带入，每多出上限的 25% 提醒你一次，不截断。',
    '严格按上限：超出的不带入，用到 95% 时提醒你。',
  ]],
  [1, '检索策略', '默认两路一起查，也可以只开一路。', [
    '记忆文件是从对话中提炼出来的信息，记哪些内容在「记什么」模块里设置；原话是你和 Agent 过往对话的原文，补充更全面的上下文信息。',
    '过往对话里的工具输出默认不检索。要检索，在配置文件里把本插件的 search.dialogueToolResults 设为 true；DeepSeek Harness 0.4.0 及以上版本，还要把其中 session-search-sqlite 的 indexToolResults 设为 true。打开后能搜到工具报错和较短的输出。',
  ]],
  [1, '每次检索最多返回', '', [
    '超过 7,500 字时，会自动调高 DeepSeek Harness 的工具结果裁剪阈值。',
    '调高后，其他工具的长结果也会保留得更多、更占上下文。',
    '重启 DeepSeek Harness 后阈值恢复原值，下次检索时自动再调。',
  ]],
  [1, '语义检索', '除了按关键词，还按意思找相近的记忆和对话原文。开启后，记忆、对话原文和每次检索的查询会发给你填的接口。', []],
  [1, '记忆附带出处原话', '检索到记忆时，排在前三的记忆附上它出处的那一轮对话（你的话和 Agent 的回答）。', [
    '附上后 Agent 不用再回去翻。',
    '算在「每次检索最多返回」的字数里，最多占 50%。',
  ]],
  [2, '开启和查看报告', '在那里按范围开启、查看每次的报告，现在默认开着。', []],
  [2, '记忆梦境用的模型', '改动立即生效，不用点保存。', []],
  [2, '每周用量上限', '用量达到上限后暂停运行，最近 7 天已用约 12,000 token。', ['手动运行同样受限，用量回落到上限以下后恢复。']],
  [2, '两次运行的最短间隔', '上次运行完成后，再次自动运行前的最短间隔。', [
    '手动运行不受间隔和「更多运行条件」限制。',
    '默认 7 天。',
    '运行出错后 1 小时重试；第二次仍是凭据或网络问题，24 小时后重试；连续出错 3 次，按这里设置的间隔重试。',
  ]],
  [2, '记忆变化最少', '上次运行完成后，新增、删除或修改的记忆数量下限。', ['和「新消息最少」达到其中一项即可。', '默认 30 条。']],
  [2, '新消息最少', '回看补记尚未读取的用户消息数量下限。', [
    '和「记忆变化最少」达到其中一项即可。', '只统计你发送的消息，回看补记开启时生效。', '默认 50 条。',
  ]],
  [2, '最短空闲时间', '相关项目的会话全部停止后，开始运行前的最短等待时间。', [
    '整理项目记忆时看这个项目的会话，整理全局记忆时看所有项目的会话。', '默认 30 分钟。',
  ]],
  [2, '体检用的模型', '改动立即生效，不用点保存。', ['默认模型指 DeepSeek Harness 设置里的默认模型。选的模型用不了时，这次体检改用默认模型，并在体检结果里注明。']],
  [2, '自动体检', '在记忆页顶部的「治理策略」里，按范围设多久自动体检一次。', []],
  [2, '单次体检的 token 上限', '单次体检发送给模型的 token 上限（估算值）。', [
    '记忆梦境里的体检也按它算。', '查不完的留到下一次体检接着查；调高能一次查更多，用量也更多。', '默认 200,000。',
  ]],
  [2, '适用所有项目的记忆放到', '体检发现某条项目记忆适用所有项目时，会建议提升到这里。', [
    '选择插件的全局记忆：由插件管理，所有项目的对话都会带入。',
    '选择 AGENTS.md：由 DeepSeek Harness 直接读取，插件不再管理，不体检，也不在记忆页显示。',
  ]],
  [2, '对话原文记录库', '原话检索和「记忆附带出处原话」都从这里找过往对话。', [
    '它是会话日志在本机的一份副本，只在这台电脑上，不放进记忆文件夹。',
    '检索策略包含原话、或「记忆附带出处原话」开着时，在后台自动建；两样都用不上后可以删除，之后不再建。',
  ]],
  [2, '自动清理 14 天以前的历史版本', '默认长期保留，打开开关后会定期清掉 14 天以前的版本。', [
    '记忆的状态变了、内容整段更新，或多条记忆整合时，旧有记忆作为历史版本存储归档，在记忆详情的「历史版本」里能看到。',
    '开启清理后，到达期限的历史版本会被直接清理。',
  ]],
  [2, '删除的记忆', '删掉的记忆留 14 天，期间可以恢复；含密钥的直接彻底删除。', []],
]

describe('各项的说明', () => {
  it.each(HINTS)('第 %i 页「%s」：控件念到的说明只有正文，其余逐段在「i」里', async (page, label, hint, info) => {
    setup()
    if (label === '对话原文记录库') await screen.findByText('已建好')
    open(page)
    expect(control(label)).toHaveAccessibleDescription(hint)
    if (info.length === 0) { expect(infoButton(label)).toBeNull(); return }
    expect(infoParagraphs(label)).toEqual(info)
    fireEvent.click(infoButton(label)!)
    expect(control(label)).toHaveAccessibleDescription(hint)
  })

  /** 一段里的数字，「200 万」展开；英文把「1 小时」写成 an hour，这一处不比。 */
  const numbers = (text: string) => (text
    .replace('1 小时重试', '')
    .replace(/([\d,]+) 万/g, (_, n: string) => `${Number(n.replace(/,/g, '')) * 10_000}`)
    .match(/\d[\d,]*/g) ?? []).map(n => Number(n.replace(/,/g, '')))

  it('英文界面：同样正文一句、其余在「i」里，段数和数字同中文，没有漏译', async () => {
    setup({ dict: en })
    await screen.findByText('Ready')
    const keyOf = (text: string) => (Object.keys(zh) as LocaleKey[]).find(key => /^settings\..*(label|enabled)$/.test(key) && zh[key] === text)!
    for (const [page, label, hint, info] of HINTS) {
      open(page)
      const name = label.startsWith('自动清理') ? 'Automatically delete past versions older than 14 days' : en[keyOf(label)]
      expect(control(name).getAttribute('aria-describedby') !== null, name).toBe(hint !== '')
      const texts = info.length === 0 ? [] : infoParagraphs(name)
      expect(texts, name).toHaveLength(info.length)
      expect(texts.map(numbers), name).toEqual(info.map(numbers))
      expect(item(name).textContent! + texts.join(''), name).not.toMatch(/[\u4e00-\u9fff]/)
    }
  })

  it('「i」的读屏名是「关于」加项名，历史版本照旧叫「关于历史版本」', () => {
    setup()
    expect(infoButton('每周用量上限')).toHaveAccessibleName('关于每周用量上限')
    expect(infoButton('自动清理 14 天以前的历史版本')).toHaveAccessibleName('关于历史版本')
  })

  it('「i」跟在项名后面、说明前面，不进项名的标签里', () => {
    setup()
    for (const [page, label, hint, info] of HINTS) {
      if (info.length === 0) continue
      open(page)
      const name = within(item(label)).getByText(label, { selector: '.pm-setting-label' })
      const button = infoButton(label)!
      expect(name.nextElementSibling, label).toBe(button.parentElement)
      if (hint !== '') expect(isBefore(button, item(label).querySelector('.pm-setting-hint')!), label).toBe(true)
    }
  })
})

describe('没有「i」的情形', () => {
  it('体检在配置文件里关了：受影响的各项说明换成原因，不出「i」；存储和怎么用照旧有', () => {
    setup({ value: { governance: { ...DEFAULT_SECTION.governance, enabled: false } } })
    const off = [
      '记忆梦境用的模型', '改重要记忆前', '哪些类型算重要记忆', '每周用量上限', '两次运行的最短间隔', '记忆变化最少', '新消息最少', '最短空闲时间',
      '体检用的模型', '自动体检', '单次体检的 token 上限', '适用所有项目的记忆放到', '提醒的灵敏度',
    ]
    for (const label of off) {
      expect(control(label), label).toHaveAccessibleDescription('体检已在配置文件里关闭')
      expect(infoButton(label), label).toBeNull()
    }
    expect(infoButton('自动清理 14 天以前的历史版本')).not.toBeNull()
    open(1)
    expect(infoButton('检索策略')).not.toBeNull()
  })

  it('没有会话：两个模型选择的说明换成先开会话，不出「i」', () => {
    setup({ session: 'none' })
    for (const label of ['记忆梦境用的模型', '体检用的模型']) {
      expect(control(label)).toHaveAccessibleDescription('开一个会话后才能选模型。')
      expect(infoButton(label)).toBeNull()
    }
  })

  it('检索策略是「只查原话」：附带出处原话换成很少用得上，不出「i」；换回两路都查又有', () => {
    setup({ value: { search: { ...DEFAULT_SECTION.search, source: 'dialogue' } } })
    open(1)
    expect(control('记忆附带出处原话')).toHaveAccessibleDescription('检索策略是「只查原话」时，检索多数不返回记忆，这项很少用得上。')
    expect(infoButton('记忆附带出处原话')).toBeNull()
    fireEvent.click(within(item('检索策略')).getByRole('tab', { name: '两路都查' }))
    expect(infoButton('记忆附带出处原话')).not.toBeNull()
  })
})

describe('项名、说明、控件的先后', () => {
  const hintOf = (label: string) => document.getElementById(control(label).getAttribute('aria-describedby')!.split(' ').at(-1)!)!

  it('左右排的项：先项名、说明，再控件', () => {
    setup()
    const side: Array<[number, string[]]> = [
      [1, ['带入上限（token）', '超出上限时', '检索策略', '核对溯源策略']],
      [2, [
        '开启和查看报告', '记忆梦境用的模型', '改重要记忆前', '每周用量上限', '两次运行的最短间隔', '记忆变化最少', '新消息最少', '最短空闲时间',
        '体检用的模型', '自动体检', '单次体检的 token 上限', '适用所有项目的记忆放到', '提醒的灵敏度', '删除的记忆',
      ]],
    ]
    for (const [page, labels] of side) {
      open(page)
      for (const label of labels) expect(isBefore(hintOf(label), control(label)), label).toBe(true)
    }
    // 没有说明的一项：项名在控件前面
    open(1)
    expect(isBefore(within(item('每次检索最多返回')).getByText('每次检索最多返回', { selector: '.pm-setting-label' }), control('每次检索最多返回'))).toBe(true)
  })

  it('保持上下排的项：先控件，再说明', () => {
    setup({ value: { search: { ...DEFAULT_SECTION.search, semantic: { ...DEFAULT_SECTION.search.semantic, enabled: true } } } })
    expect(isBefore(control('哪些类型算重要记忆'), hintOf('哪些类型算重要记忆'))).toBe(true)
    open(1)
    for (const label of ['接口地址', '模型', 'API key']) {
      const field = within(item(label)).getByLabelText(label === 'API key' ? '新的 API key' : label)
      const hint = document.getElementById(field.getAttribute('aria-describedby')!.split(' ')[0]!)!
      expect(isBefore(field, hint), label).toBe(true)
    }
  })

  it('状态行写在说明下面、控件之前', async () => {
    setup()
    const order: Array<[string, RegExp]> = [
      ['体检用的模型', /^DeepSeek Harness 里还没有能选的模型/],
      ['记忆梦境用的模型', /^DeepSeek Harness 里还没有能选的模型/],
    ]
    for (const [label, text] of order) {
      const status = await within(item(label)).findByText(text)
      expect(isBefore(hintOf(label), status), label).toBe(true)
      expect(isBefore(status, control(label)), label).toBe(true)
    }
  })
})
