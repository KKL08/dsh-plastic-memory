/**
 * 待处理视图里的全部条目：items 里体检、记忆梦境的，加上 extraItems 里工作区的切换卡。待处理列表和各处件数都从这里取，口径才一致。
 * 体检页、梦境页只列自己来源的，直接读 items。
 */
import {
  extraPendingItems, pendingItemKey, pendingItemScopes, pendingItemSource,
  type PendingItem, type PendingSource, type PendingView, type ProjectSwitchItem, type Scope,
} from '../../src/gui/contract.ts'

export type TodoItem = PendingItem | ProjectSwitchItem
/** 条目的来源：体检、记忆梦境，或工作区。 */
export type TodoSource = PendingSource | 'workspace'
/** 来源筛选按这个顺序列。 */
export const TODO_SOURCES = ['checkup', 'dreams', 'workspace'] as const satisfies readonly TodoSource[]

/** 切换卡排在前面：同一档里它先出。 */
export const todoItems = (view: PendingView): TodoItem[] => [...extraPendingItems(view), ...view.items]

/** 条目身份：切换卡一个工作区只有一张。 */
export const todoItemKey = (item: TodoItem): string => (item.kind === 'project-switch' ? `project-switch:${item.workspaceId}` : pendingItemKey(item))

/** 条目属于哪些范围：切换卡归在工作区现在用的项目。 */
export const todoItemScopes = (item: TodoItem): Scope[] =>
  (item.kind === 'project-switch' ? [{ kind: 'workspace', workspacePath: item.projectKey }] : pendingItemScopes(item))

export const todoItemSource = (item: TodoItem): TodoSource => (item.kind === 'project-switch' ? 'workspace' : pendingItemSource(item))
