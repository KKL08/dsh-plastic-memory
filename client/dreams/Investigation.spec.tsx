// 运行记录里梦境自己查看的那部分：结论和「查看过程」、看过不用改、建议、没有采用的改动、改走原来步骤的原因、重要标记和按后来的话改掉的矛盾。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { DreamsRunReport } from '../../src/gui/contract.ts'
import { NOW, drillOf, proposal, renderDreams, reportResult, run } from './test-fixtures.tsx'

type Investigation = NonNullable<DreamsRunReport['investigation']>
type Session = Investigation['sessions'][number]

const names = { m1: '包管理', m2: '提交信息', m3: '部署流程' }
const session = (o: Partial<Session> = {}): Session => ({ sessionId: 'plastic-dream-pd_run1-1', state: 'executed', at: NOW, note: '核对了两条部署的记忆，按最近的对话改了一条。', ...o })
const investigation = (o: Partial<Investigation> = {}): Investigation => ({ sessions: [session()], kept: [], rejected: [], ...o })
const change = (o: Partial<DreamsRunReport['changes'][number]> = {}): DreamsRunReport['changes'][number] => ({ op: 'op1', memoryId: 'm1', kind: 'edit', isUndoable: true, ...o })
const item = () => screen.getAllByRole('listitem').find(li => li.classList.contains('pm-dreams-run-item'))!

/** 渲染一次运行；exits 是宿主给的打开会话的出口，缺省两个都有。 */
async function show(report: Partial<DreamsRunReport> | DreamsRunReport[], { locale = 'zh', exits = ['session', 'archivedSession'] }: { locale?: 'zh' | 'en'; exits?: Array<'session' | 'archivedSession'> } = {}) {
  const open = vi.fn<(id: string) => void>()
  const restore = vi.fn<(id: string) => Promise<void>>(async () => {})
  const rendered = renderDreams({ locale, report: reportResult(Array.isArray(report) ? report : [run({ names, ...report })]) })
  act(() => {
    if (exits.includes('session')) rendered.nav.provide('session', open)
    if (exits.includes('archivedSession')) rendered.nav.provide('archivedSession', restore)
  })
  await waitFor(() => { expect(item()).toBeInTheDocument() })
  return { ...rendered, open, restore }
}
const button = (name: string) => within(item()).queryByRole('button', { name })

describe('结论和查看过程', () => {
  it('结论写在最前面，「查看过程」打开那场会话', async () => {
    const { open } = await show({ investigation: investigation(), changes: [change()] })
    const body = item().querySelector('.pm-dreams-run-body')!
    expect(body.firstElementChild).toHaveTextContent('核对了两条部署的记忆，按最近的对话改了一条。')
    expect(item()).not.toHaveTextContent('第 1 场会话')
    fireEvent.click(button('查看过程 ›')!)
    expect(open).toHaveBeenCalledWith('plastic-dream-pd_run1-1')
  })

  it('分批：每场一段，各开各的会话', async () => {
    const { open } = await show({ investigation: investigation({ sessions: [session(), session({ sessionId: 'plastic-dream-pd_run1-2', note: '补上了剩下的缺口。' })] }) })
    expect(item()).toHaveTextContent('第 1 场会话')
    expect(item()).toHaveTextContent('第 2 场会话')
    const entries = within(item()).getAllByRole('button', { name: '查看过程 ›' })
    expect(entries[0]).toHaveAccessibleDescription('第 1 场会话')
    expect(entries[1]).toHaveAccessibleDescription('第 2 场会话')
    fireEvent.click(entries[1]!)
    expect(open).toHaveBeenCalledWith('plastic-dream-pd_run1-2')
  })

  it('已归档：按钮是「恢复并打开」；没恢复成时说一声，可以再点', async () => {
    const { open, restore } = await show({ investigation: investigation({ sessions: [session({ isArchived: true })] }) })
    expect(button('查看过程 ›')).toBeNull()
    restore.mockRejectedValueOnce(new Error('refused'))
    fireEvent.click(button('恢复并打开 ›')!)
    expect(await within(item()).findByRole('alert')).toHaveTextContent('没能恢复这场会话，请再试一次。')
    fireEvent.click(button('恢复并打开 ›')!)
    await waitFor(() => { expect(within(item()).queryByRole('alert')).toBeNull() })
    expect(restore).toHaveBeenCalledTimes(2)
    expect(open).not.toHaveBeenCalled()
  })

  it('宿主不能取消归档：不给按钮，写会话已归档', async () => {
    await show({ investigation: investigation({ sessions: [session({ isArchived: true })] }) }, { exits: ['session'] })
    expect(button('恢复并打开 ›')).toBeNull()
    expect(button('查看过程 ›')).toBeNull()
    expect(item()).toHaveTextContent('会话已归档')
  })

  it('会话已删：不给按钮，写会话已删除，结论照常', async () => {
    await show({ investigation: investigation({ sessions: [session({ isGone: true })] }) })
    expect(button('查看过程 ›')).toBeNull()
    expect(item()).toHaveTextContent('会话已删除')
    expect(item()).toHaveTextContent('核对了两条部署的记忆')
  })

  it('宿主打不开会话：不给按钮，结论照常', async () => {
    await show({ investigation: investigation() }, { exits: [] })
    expect(button('查看过程 ›')).toBeNull()
    expect(item()).toHaveTextContent('核对了两条部署的记忆')
  })

  const states: Array<[Partial<Session>, string]> = [
    [{ state: 'running' }, '梦境正在这场会话里查看记忆和对话。'],
    [{ state: 'submitted' }, '梦境已经看完，还没有写入改动。'],
    [{ state: 'stopped', reason: 'submitted' }, '梦境看完后中途停下，结论里的改动可能没有全部写入。'],
    [{ state: 'stopped', reason: 'rejected' }, '梦境几次提出的改动都不合要求，这场会话停下了。'],
    [{ state: 'stopped', reason: 'limit' }, '这场会话的步数、时间或用量到了上限，没有得出结论。'],
    [{ state: 'stopped', reason: 'unsubmitted' }, '这场会话没有得出结论。'],
    [{ state: 'stopped', reason: 'user' }, '你停下了这场会话。'],
    [{ state: 'stopped', reason: 'cancelled' }, '这场会话中途停下了。'],
    [{ state: 'stopped', reason: 'model-error' }, '调用模型时出错，这场会话停下了。'],
    [{ state: 'stopped', reason: 'mystery' }, '这场会话中途停下了。'],
    [{ state: 'mystery' }, '读不出这场会话的状态。'],
  ]
  for (const [o, text] of states) {
    it(`没有结论时写到了哪一步：${o.state} ${o.reason ?? ''}`, async () => {
      const { note: _note, ...rest } = session()
      await show({ investigation: investigation({ sessions: [{ ...rest, ...o }] }) })
      expect(item()).toHaveTextContent(text)
      expect(item()).not.toHaveTextContent('mystery')
      expect(button('查看过程 ›')).toBeInTheDocument()
    })
  }
})

describe('有结论也写停在哪一步', () => {
  it('没有全部写入的，结论下面写状态；做完的只写结论', async () => {
    await show({ investigation: investigation({ sessions: [session({ note: '甲' }), session({ sessionId: 's2', note: '乙', state: 'stopped', reason: 'submitted' }), session({ sessionId: 's3', note: '丙', state: 'submitted' })] }) })
    expect([...item().querySelectorAll('.pm-dreams-sessions')].map(e => e.textContent)).toEqual([
      '第 1 场会话甲查看过程 ›', '第 2 场会话乙梦境看完后中途停下，结论里的改动可能没有全部写入。查看过程 ›', '第 3 场会话丙梦境已经看完，还没有写入改动。查看过程 ›',
    ])
  })
})

describe('改在后台直接整理', () => {
  for (const code of ['session-setup', 'tool-mismatch', 'mystery']) {
    it(code, async () => {
      await show({ investigation: investigation({ sessions: [], fallback: code }) })
      expect(within(item()).getByText('这次没能用单独的会话整理，改在后台直接整理。')).toBeInTheDocument()
      expect(button('查看过程 ›')).toBeNull()
    })
  }

  it('七天用量快到上限时说明原因', async () => {
    await show({ investigation: investigation({ sessions: [], fallback: 'weekly-limit' }) })
    expect(within(item()).getByText('最近 7 天的用量快到上限，没有另开会话，改在后台直接整理。')).toBeInTheDocument()
  })
})

describe('看过不用改、建议、没有采用的改动', () => {
  it('没有内容时三节都不出现；旧报告什么都不多', async () => {
    await show({ investigation: investigation(), suggestions: [] })
    for (const title of ['看过，不用改', '建议', '没有采用的改动']) expect(button(title)).toBeNull()
  })

  it('看过，不用改：写哪条记忆和理由，一对矛盾写两条的名称，没带 id 的写一对矛盾的记忆', async () => {
    await show({ investigation: investigation({ kept: [
      { memoryId: 'm1', reason: '最近的对话还在这样用。' }, { memoryId: 'gone', reason: '说法没有变。' }, { findingId: 'c1', memoryIds: ['m2', 'm3'], reason: '两条说的是不同的环境。' }, { findingId: 'c2', reason: '两条都成立。' },
    ] }) })
    expect(button('看过，不用改')).toHaveAttribute('aria-expanded', 'true')
    const rows = within(item()).getAllByRole('listitem').map(li => li.textContent)
    expect(rows).toEqual(['「包管理」最近的对话还在这样用。', '「一条已不在的记忆」说法没有变。', '「提交信息」和「部署流程」两条说的是不同的环境。', '一对矛盾的记忆两条都成立。'])
  })

  it('建议：同样几条记忆只列一次，不管先后；重复时留有重要记忆或会漏内容的那条', async () => {
    await show({ suggestions: [
      { kind: 'merge', memoryIds: ['m1', 'm2'], cause: 'important' },
      { kind: 'merge', memoryIds: ['m2', 'm1'], cause: 'agent', reason: '甲' },
      { kind: 'merge', memoryIds: ['m2', 'm3'], cause: 'agent', reason: '乙' },
      { kind: 'merge', memoryIds: ['m3', 'm2'], cause: 'lost-content', missing: ['22:00'] },
      { kind: 'promote', memoryIds: ['m1', 'm2'], cause: 'agent', reason: '丙' },
    ] })
    expect(within(item()).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      '合并「包管理」、「提交信息」其中有重要记忆。', '合并「部署流程」、「提交信息」合并后会漏掉「22:00」。', '把「包管理」、「提交信息」提升为全局丙',
    ])
    expect(within(item()).getAllByRole('button')[0]).toHaveTextContent('3 条建议')
  })

  it('建议：没有查看记录的运行里也出现，写清是哪几条、为什么没直接做、会丢什么；收起的标题行写几条', async () => {
    await show({ suggestions: [
      { kind: 'merge', memoryIds: ['m1', 'm2'], cause: 'agent', reason: '两条说的是同一件事。' },
      { kind: 'merge', memoryIds: ['m1', 'm3'], cause: 'important' },
      { kind: 'merge', memoryIds: ['m2', 'm3'], cause: 'lost-content', missing: ['22:00', '禁止'] },
      { kind: 'merge', memoryIds: ['m1', 'm2', 'm3'], cause: 'lost-content' },
      { kind: 'promote', memoryIds: ['m3'], cause: 'agent', reason: '几个项目都这样做。' },
      { kind: 'mystery', memoryIds: ['m1'], cause: 'strange' },
    ] })
    expect(button('建议')).toHaveAttribute('aria-expanded', 'true')
    expect(within(item()).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      '合并「包管理」、「提交信息」两条说的是同一件事。',
      '合并「包管理」、「部署流程」其中有重要记忆。',
      '合并「提交信息」、「部署流程」合并后会漏掉「22:00」、「禁止」。',
      '合并「包管理」、「提交信息」、「部署流程」合并后会漏掉一些内容。',
      '把「部署流程」提升为全局几个项目都这样做。',
      '整理「包管理」',
    ])
    expect(within(item()).getAllByText('这些改动梦境没有做，留给你决定。')).toHaveLength(1)
    expect(within(item()).getAllByRole('button')[0]).toHaveTextContent('6 条建议')
  })

  // 同 src/governance/investigation.ts 的 SubmissionError['code']，最后一个是不认识的
  const reasons: Record<string, string> = {
    'malformed': '给出的内容格式不对，或者一次提的改动太多。',
    'unknown-ref': '指向的记忆或对话不存在。',
    'evidence-missing': '没有给出依据。',
    'not-read': '还没有读完相关的记忆和对话。',
    'out-of-scope': '这条记忆或引用的出处不在这次整理的范围里。',
    'duplicate-target': '这次对同一条记忆提了不止一处改动。',
    'evidence-elsewhere': '引用的对话不是相关记忆的出处。',
    'cross-session': '引用的依据来自几场不同的会话，一处改动只能依据一场会话。',
    'review-off': '这个项目没有打开回看补记，梦境不能新建记忆或补出处。',
    'records-off': '原话检索关掉了，作为依据的那场会话不能再用。',
    'locked': '记忆上了锁，记忆梦境不改上锁的记忆。',
    'held': '这条记忆在这次运行里刚改过，留到下次运行再看。',
    'text-unusable': '写出的内容不合要求，比如是空的、太长，或和原来一样。',
    'has-secret': '内容里有疑似密钥，没有写下。',
    'undone-before': '你撤销、还原或忽略过同样的改动。',
    'handled-before': '同样的内容以前已经写过，或者已经交给你看过。',
    'proposed-before': '同样的改动已经有一份稿在等你看。',
    'quota': '这次运行改动的记忆条数到了上限，剩下的留到下次运行。',
    'basis-changed': '要处理的记忆在这次运行期间变了，记忆梦境没有动它，下次运行再看。',
    'archived': '作为依据的那场会话现在不能读了，比如已归档、已删除，或标了不回看。',
    'session-gone': '作为依据的那场会话现在不能读了，比如已归档、已删除，或标了不回看。',
    'no-review': '作为依据的那场会话现在不能读了，比如已归档、已删除，或标了不回看。',
    'candidates-unreadable': '有文件没读全，这次先不做，下次运行再试。',
    'log-unreadable': '有文件没读全，这次先不做，下次运行再试。',
    'history-unreadable': '有文件没读全，这次先不做，下次运行再试。',
    'yielded': '还没轮到这一处，梦境就停下了。',
    'both-user-unclear': '拿不准该怎么改，没有动这两条记忆。这对矛盾在「待处理」里，等你定。',
    'mystery': '因为别的原因没有写下。',
  }
  it('没有采用的改动：默认收起，点开逐条写白话原因，不出现代码', async () => {
    const codes = Object.keys(reasons)
    await show({ investigation: investigation({ rejected: codes.map(reason => ({ action: 'refine', memoryId: 'm1', reason })) }) })
    expect(button('没有采用的改动')).toHaveAttribute('aria-expanded', 'false')
    expect(within(item()).queryAllByRole('listitem')).toHaveLength(0)
    fireEvent.click(button('没有采用的改动')!)
    expect(within(item()).getAllByRole('listitem').map(li => li.textContent)).toEqual(codes.map(c => `补充「包管理」${reasons[c]}`))
  })

  it('没有采用的改动：每种动作的写法，没有记忆的写一条记忆或几条记忆，不认识的写通用说法', async () => {
    const acts = ['keep', 'refine', 'correct', 'suggest-merge', 'create', 'corroborate', 'suggest-promote', 'mystery']
    await show({ investigation: investigation({ rejected: [...acts.map(action => ({ action, memoryId: 'm1', reason: 'locked' })), { action: 'correct', reason: 'locked' }, { action: 'suggest-merge', reason: 'unknown-ref' }] }) })
    fireEvent.click(button('没有采用的改动')!)
    expect([...item().querySelectorAll('.pm-dreams-session-items .pm-dreams-row-text')].map(e => e.textContent)).toEqual([
      '保留「包管理」', '补充「包管理」', '纠正「包管理」', '合并「包管理」', '新建一条记忆', '给「包管理」补出处', '把「包管理」提升为全局', '整理「包管理」', '纠正一条记忆', '合并几条记忆',
    ])
  })
})

describe('改动清单', () => {
  it('动了重要记忆的标「重要」并排在最前，补上的也一样', async () => {
    await show({
      changes: [change(), change({ op: 'op2', memoryId: 'm2', group: 'g1', ops: ['op2', 'op3'], isImportant: true })],
      drill: drillOf({ filled: [{ memoryId: 'm3', kind: 'refine', opId: 'o1', excerpts: [], isImportant: true }] }),
    })
    const rows = within(item()).getAllByRole('listitem')
    expect(rows.map(r => r.textContent?.startsWith('重要'))).toEqual([true, true, false])
    expect(rows[0]).toHaveTextContent('提交信息')
    expect(rows[1]).toHaveTextContent('给「部署流程」补上了缺的内容')
  })

  it('重要的矛盾排在普通改动前面，采纳过的重要稿也标「重要」', async () => {
    await show({
      changes: [change()],
      results: [{ group: 'g', fromKind: 'conflict', change: 'correct', newer: 'm2', older: 'm3', isImportant: true, reason: '不同', excerpts: [] }],
      drill: drillOf({ proposals: [proposal({ memoryId: 'm2', state: 'adopted', receiptOp: 'o2', isAdoptable: false, isImportant: true })] }),
    })
    const rows = within(item()).getAllByRole('listitem').map(r => r.textContent)
    expect(rows.map(r => r.startsWith('重要'))).toEqual([true, true, false])
    expect(rows[0]).toContain('部署流程')
    expect(rows[1]).toContain('提交信息')
  })

  it('按后来的对话改掉的矛盾：写按你后来说的改了，附用户原话，不写以另一条为准', async () => {
    await show({ results: [{
      group: 'g', fromKind: 'conflict', change: 'correct', newer: 'm2', older: 'm3', isLaterSaid: true, reason: '用户改了主意。',
      excerpts: [{ sessionId: 's', seq: 3, speaker: 'user', text: '改到周五发吧' }, { sessionId: 's', seq: 4, speaker: 'tool', text: '工具输出' }],
    }] })
    const row = within(item()).getByRole('listitem')
    expect(row).toHaveTextContent('按你后来说的改了「部署流程」')
    expect(row).toHaveTextContent('你的原话：「改到周五发吧」')
    expect(row).not.toHaveTextContent('提交信息')
    expect(row).not.toHaveTextContent('工具输出')
  })
})

it('一串运行合成一项：各次的会话按先后接起来，重复的建议只列一次', async () => {
  const suggestion = { kind: 'merge', memoryIds: ['m1', 'm2'], cause: 'important' }
  const rejected = (memoryId: string) => [{ action: 'refine', memoryId, reason: 'locked' }]
  await show([
    run({ entryId: 'b', chain: 'a', at: NOW - 1000, names, suggestions: [{ ...suggestion, memoryIds: ['m2', 'm1'], cause: 'agent', reason: '同一件事' }], investigation: investigation({ sessions: [session({ sessionId: 's2', note: '后一场' })], kept: [{ memoryId: 'm2', reason: '乙' }], rejected: rejected('m2'), fallback: 'session-setup' }) }),
    run({ entryId: 'a', chain: 'a', at: NOW - 2000, names, suggestions: [suggestion], investigation: investigation({ sessions: [session({ sessionId: 's1', note: '前一场' })], kept: [{ memoryId: 'm1', reason: '甲' }], rejected: rejected('m1') }) }),
  ])
  expect(item().textContent).toMatch(/第 1 场会话前一场.*第 2 场会话后一场/)
  expect(within(item()).getAllByRole('listitem').map(li => li.textContent)).toEqual(['合并「包管理」、「提交信息」其中有重要记忆。', '「包管理」甲', '「提交信息」乙'])
  expect(item()).toHaveTextContent('这次没能用单独的会话整理，改在后台直接整理。')
  fireEvent.click(button('没有采用的改动')!)
  expect(within(item()).getAllByRole('listitem').slice(3).map(li => li.textContent)).toEqual(['补充「包管理」记忆上了锁，记忆梦境不改上锁的记忆。', '补充「提交信息」记忆上了锁，记忆梦境不改上锁的记忆。'])
})

it('英文界面', async () => {
  await show({
    investigation: investigation({ sessions: [session({ isArchived: true }), session({ sessionId: 's2', state: 'stopped', reason: 'submitted' })], kept: [{ memoryId: 'm1', reason: 'Still in use.' }], rejected: [{ action: 'refine', memoryId: 'm1', reason: 'not-read' }] }),
    suggestions: [{ kind: 'merge', memoryIds: ['m1', 'm2'], cause: 'lost-content', missing: ['22:00'] }],
  }, { locale: 'en' })
  expect(button('Unarchive and open ›')).toBeInTheDocument()
  expect(button('See how it went ›')).toHaveAccessibleDescription('Chat 2')
  expect(item()).toHaveTextContent('This chat finished looking, but the run stopped midway.')
  expect(button('Reviewed, no change needed')).toBeInTheDocument()
  expect(button('Suggestions')).toBeInTheDocument()
  expect(item()).toHaveTextContent('Merge "包管理", "提交信息"')
  fireEvent.click(button('Changes not used')!)
  expect(item()).toHaveTextContent('Add to "包管理"')
})
