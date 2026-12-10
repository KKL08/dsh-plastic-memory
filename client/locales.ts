/**
 * 客户端界面文案（`ctx.locale.register(NS, {zh, en})`）。插件元信息（标题、描述）在仓库根 `locale/*.json`，
 * 那是宿主插件页读的，和这里分开。占位符 `{name}` 由宿主 locale 服务替换。
 */
import { pendingEn, pendingZh } from './locales/pending.ts'

import { composerEn, composerZh } from './locales/composer.ts'
import { libraryEn, libraryZh } from './locales/library.ts'
import { chatEn, chatZh } from './locales/chat.ts'
import { healthEn, healthZh } from './locales/health.ts'
import { checkupEn, checkupZh } from './locales/checkup.ts'
import { sidebarEn, sidebarZh } from './locales/sidebar.ts'
import { settingsEn, settingsZh } from './locales/settings.ts'
import { dreamsEn, dreamsZh } from './locales/dreams.ts'

/** 宿主 locale 命名空间，和面板 id 同名。 */
export const NS = 'plastic-memory'

export const zh = {
  'nav.label': '记忆',

  'page.title': '记忆',
  'page.settings': '设置',

  'scope.global': '全局记忆',
  'scope.workspace': '本项目',

  'type.profile': '用户画像',
  'type.preference': '行为偏好',
  'type.knowledge': '事实与经验',
  'type.project': '项目信息',
  'type.reference': '参考引用',
  'type.procedure': '可复用流程',
  'type.decision': '决定',
  'type.commitment': '承诺',
  'type.person': '人物',

  'rail.label': '范围',
  'rail.settings': '插件设置',
  'scope.all': '全部记忆总览',
  'scope.all.sub': '{n} 个项目和全局记忆',
  'scope.all.sub.one': '{n} 个项目和全局记忆',
  'scope.all.sub.none': '只有全局记忆',
  'scope.global.sub': '所有项目共用',
  'scope.currentChat': '当前对话',
  'narrow.others': '其他范围还有 {n} 件待处理 ›',
  'narrow.others.incomplete': '其他范围的待处理件数读不到 ›',
  'rail.count': '{n} 条',
  'rail.count.one': '{n} 条',
  'rail.unscored': '暂不打分',
  'rail.unchecked': '{n} 条没查',
  'rail.partial': '没查全',
  'rail.badge': '，{n} 件待处理',
  'rail.badge.incomplete': '，待处理件数读不到',
  'count.unread': '读不到',
  'rail.badge.secret': '，{n} 件待处理，含密钥',

  'status.label': '记忆状况',
  'status.unscored': '暂不打分',
  'status.secretFirst': '有密钥，先处理',

  'tabs.label': '记忆视图',
  'tab.todo': '待处理',
  'tab.todo.advice': '· 可整理 {n}',
  'tab.library': '记忆查看',
  'tab.deleted': '最近删除',

  'session.none.title': '开一个会话后这里可用',
  'session.none.body': '开始一次对话后，这里会显示记忆和体检结果。',
  'session.none.hint': '先开一个会话',

  'view.loading': '正在读取…',
  'view.missing': '还没有生成这份数据。',
  'view.outdated': '数据格式已更新，需要刷新。',
  'view.error': '读取失败：{message}',
  'view.error.writerHeld': '会话正在别的窗口使用。关掉那个窗口后，刷新页面再试。',
  'view.error.agentBusy': '会话正忙。等这一轮结束后，刷新页面再试。',

  'command.failed': '没有成功：{detail}',
  'command.notRun.writerHeld': '会话正在别的窗口使用，到那个窗口操作，或关掉那个窗口再试。',
  'command.notRun.agentBusy': '会话正忙，等这一轮结束再试。',
  'command.notRun.probeIncomplete': '连接中断，还没发出去，请重试。',
  'command.outcomeUnknown': '连接中断，这次操作可能已经完成，以页面上显示的为准。',
  'command.handledElsewhere': '这次操作没有生效：这一条正在别处处理，或者刚在别处处理完。',

  'time.justNow': '刚刚',
  'time.monthDay': '{month} 月 {day} 日',
  'time.yearMonthDay': '{year} 年 {month} 月 {day} 日',
  'time.dayTime': '{date} {time}',

  'source.user-explicit': '你明确说的',
  'source.user-behavior': '从你的做法看出',
  'source.environment-observed': '从环境观察到',
  'source.agent-inferred': 'agent 推断',
  'source.agent-action-confirmed': 'agent 操作后确认',
  'source.none': '无出处',
  'memory.expired': '不再带入对话',
  'memory.expand': '展开',
  'memory.scrollText': '「{name}」的原文，可滚动',
  'memory.collapse': '收起',
  'memory.delegated.pending': '子 agent 写入 · 第 {depth} 层 · 待确认',
  'memory.delegated.main': '子 agent 写入 · 第 {depth} 层 · 主会话已接受',
  'memory.delegated.user': '子 agent 写入 · 第 {depth} 层 · 用户已改',

  'marker.secret': '有密钥要处理',

  'advice.label': '建议',
  'advice.label.note': '说明',

  'conflict.title': '两条记忆互相矛盾，等你决定',
  'conflict.side': '记忆 {side}',
  'conflict.baselineSide': '指令文件',
  'conflict.purgedSide': '「{name}」含密钥，已彻底删除。如果它是真的凭证，记得去换一个新的。',
  'conflict.purgedMemory': '这条记忆含密钥，已彻底删除。如果它是真的凭证，记得去换一个新的。',
  'conflict.twoSentences': '{first}{second}',
  'conflict.missing': '这条记忆找不到了，可能已经被删除。',
  'conflict.missingHint': '有一条记忆找不到了，先重新体检',
  'conflict.unread': '这条记忆这次没读到，重新体检后再处理。',
  'conflict.unreadHint': '有一条记忆没读到，先点「立即体检」',
  'conflict.vertical.title': '这条记忆和基线矛盾，等你决定',
  'conflict.vertical.baseline': '指令文件不会被改动，处理只针对这条记忆。',
  'conflict.vertical.baselineRef': '基线：{ref}',

  'budget.summary': '{count} 条 · 约 {used} / {budget}',
  'budget.summary.one': '{count} 条 · 约 {used} / {budget}',
  // 图例与输入框弹层明细共用：色块 + 名称 + 数字；固定说明只剩不计上限的导航图与尾注，标题单列
  'budget.part.workspace': '本项目',
  'budget.part.global': '全局',
  'budget.part.headings': '标题',
  'budget.part.uncounted': '固定说明',
  'budget.key': '{name} {n}',
  'budget.keyUncounted': '{name} {n}（不计上限）',
  'budget.nameUncounted': '{name}（不计上限）',
  'budget.allIn': '全部带入',
  'budget.truncated': '已到上限，{n} 条没带入',
  'budget.handle': '处理 ›',
  'budget.relaxed': '已放宽到 {cap}',
  'budget.aria': '已用上限的 {percent}%：本项目 {workspace}，全局 {global}，标题 {headings}；固定说明 {uncounted}，不计上限',
  'budget.ariaNoHeadings': '已用上限的 {percent}%：本项目 {workspace}，全局 {global}；固定说明 {uncounted}，不计上限',

  'settings.save': '保存',
  'settings.saving': '正在保存…',
  'settings.saveFailed': '没有保存成功，再试一次。',
  'settings.readOnly': '当前配置是只读的，改不了。',
  'settings.unavailable': 'DeepSeek Harness 暂时没有提供这份配置。',
  ...composerZh,
  ...libraryZh,
  ...chatZh,
  ...healthZh,
  ...checkupZh,
  ...pendingZh,
  ...sidebarZh,
  ...settingsZh,
  ...dreamsZh,
} as const

export type LocaleKey = keyof typeof zh

export const en: Record<LocaleKey, string> = {
  'nav.label': 'Memory',

  'page.title': 'Memory',
  'page.settings': 'Settings',

  'scope.global': 'Global memories',
  'scope.workspace': 'This project',

  'type.profile': 'Profile',
  'type.preference': 'Preference',
  'type.knowledge': 'Facts & lessons',
  'type.project': 'Project',
  'type.reference': 'Reference',
  'type.procedure': 'Procedure',
  'type.decision': 'Decision',
  'type.commitment': 'Commitment',
  'type.person': 'Person',

  'rail.label': 'Scopes',
  'rail.settings': 'Plugin settings',
  'scope.all': 'All memories',
  'scope.all.sub': '{n} projects and global memories',
  'scope.all.sub.one': '{n} project and global memories',
  'scope.all.sub.none': 'Global memories only',
  'scope.global.sub': 'Shared by all projects',
  'scope.currentChat': 'Current chat',
  'narrow.others': 'Other scopes have {n} to do ›',
  'narrow.others.incomplete': 'To-do count for other scopes could not be read ›',
  'rail.count': '{n} memories',
  'rail.count.one': '{n} memory',
  'rail.unscored': 'Not scored',
  'rail.unchecked': '{n} unchecked',
  'rail.partial': 'Not fully checked',
  'rail.badge': ', {n} to do',
  'rail.badge.incomplete': ', to-do count could not be read',
  'count.unread': 'Unreadable',
  'rail.badge.secret': ', {n} to do, including a secret',

  'status.label': 'Memory status',
  'status.unscored': 'Not scored',
  'status.secretFirst': 'Has a secret, handle it first',

  'tabs.label': 'Memory views',
  'tab.todo': 'To do',
  'tab.todo.advice': '· Cleanup {n}',
  'tab.library': 'Browse',
  'tab.deleted': 'Recently deleted',

  'session.none.title': 'Available once you open a session',
  'session.none.body': 'Start a chat, and your memories and checkup results will show up here.',
  'session.none.hint': 'Open a session first',

  'view.loading': 'Loading…',
  'view.missing': 'This data has not been generated yet.',
  'view.outdated': 'The data format changed and needs a refresh.',
  'view.error': 'Could not read: {message}',
  'view.error.writerHeld': 'The session is open in another window. Close that window, then reload this page.',
  'view.error.agentBusy': 'The session is busy. Reload this page when the current turn finishes.',

  'command.failed': 'Did not work: {detail}',
  'command.notRun.writerHeld': 'The session is open in another window. Use that window, or close it and try again.',
  'command.notRun.agentBusy': 'The session is busy. Try again when the current turn finishes.',
  'command.notRun.probeIncomplete': 'The connection was interrupted before anything was sent. Try again.',
  'command.outcomeUnknown': 'The connection was interrupted. This action may have finished; the page shows the current state.',
  'command.handledElsewhere': 'This did not take effect: it is being handled elsewhere, or was just handled there.',

  'time.justNow': 'Just now',
  'time.monthDay': '{monthName} {day}',
  'time.yearMonthDay': '{monthName} {day}, {year}',
  'time.dayTime': '{date}, {time}',

  'source.user-explicit': 'You said so',
  'source.user-behavior': 'From what you did',
  'source.environment-observed': 'Observed in the environment',
  'source.agent-inferred': 'Inferred by the agent',
  'source.agent-action-confirmed': 'Confirmed after an agent action',
  'source.none': 'No source',
  'memory.expired': 'No longer brought into chats',
  'memory.expand': 'Expand',
  'memory.scrollText': 'Text of “{name}”, scrollable',
  'memory.collapse': 'Collapse',
  'memory.delegated.pending': 'Written by a subagent · level {depth} · pending review',
  'memory.delegated.main': 'Written by a subagent · level {depth} · accepted by the main session',
  'memory.delegated.user': 'Written by a subagent · level {depth} · edited by you',

  'marker.secret': 'A secret needs attention',

  'advice.label': 'Suggestion',
  'advice.label.note': 'Note',

  'conflict.title': 'Two memories contradict each other',
  'conflict.side': 'Memory {side}',
  'conflict.baselineSide': 'Instruction file',
  'conflict.purgedSide': '“{name}” held a secret and was deleted permanently. If it was a real credential, remember to rotate it.',
  'conflict.purgedMemory': 'This memory held a secret and was deleted permanently. If it was a real credential, remember to rotate it.',
  'conflict.twoSentences': '{first} {second}',
  'conflict.missing': 'This memory can no longer be found. It may have been deleted.',
  'conflict.missingHint': 'One memory is missing. Run a checkup first',
  'conflict.unread': "This memory couldn't be read this time. Run a checkup, then handle it.",
  'conflict.unreadHint': "One memory couldn't be read. Run a checkup first",
  'conflict.vertical.title': 'This memory contradicts the baseline',
  'conflict.vertical.baseline': 'The instruction file is not changed; this only affects the memory.',
  'conflict.vertical.baselineRef': 'Baseline: {ref}',

  'budget.summary': '{count} memories · ~{used} / {budget}',
  'budget.summary.one': '{count} memory · ~{used} / {budget}',
  'budget.part.workspace': 'This project',
  'budget.part.global': 'Global',
  'budget.part.headings': 'Headings',
  'budget.part.uncounted': 'Fixed notes',
  'budget.key': '{name} {n}',
  'budget.keyUncounted': '{name} {n} (outside the limit)',
  'budget.nameUncounted': '{name} (outside the limit)',
  'budget.allIn': 'All brought in',
  'budget.truncated': 'At the limit, {n} not brought in',
  'budget.handle': 'Handle ›',
  'budget.relaxed': 'Relaxed to {cap}',
  'budget.aria': '{percent}% of the limit used: this project {workspace}, global {global}, headings {headings}; fixed notes {uncounted}, outside the limit',
  'budget.ariaNoHeadings': '{percent}% of the limit used: this project {workspace}, global {global}; fixed notes {uncounted}, outside the limit',

  'settings.save': 'Save',
  'settings.saving': 'Saving…',
  'settings.saveFailed': 'Could not save. Try again.',
  'settings.readOnly': 'These settings are read-only.',
  'settings.unavailable': 'DeepSeek Harness is not serving these settings right now.',
  ...composerEn,
  ...libraryEn,
  ...chatEn,
  ...healthEn,
  ...checkupEn,
  ...pendingEn,
  ...sidebarEn,
  ...settingsEn,
  ...dreamsEn,
}
