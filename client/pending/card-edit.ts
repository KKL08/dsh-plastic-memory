/**
 * 卡片上的记忆能不能直接改、改的时候带什么：待处理卡、记忆查看、整理所选共用。单独成文件，免得整理所选和待处理卡互相引用。
 */
import { sameScope, scopeOfMemory, type MemoryCard } from '../../src/gui/contract.ts'
import type { EditDraft } from './edit.tsx'

/**
 * 能不能修改：要有内容摘要（服务端靠它和 updatedAt 认出卡片加载后被改过），且不含密钥（界面上的文字可能是遮盖后的，
 * 照着改会把遮盖写回文件）。
 */
export const isEditable = (memory: MemoryCard) => memory.digest !== undefined && memory.hasSecret !== true

/** 命令里带回的卡片版本。 */
export const baseOf = (memory: MemoryCard) => ({ updatedAt: memory.updatedAt, digest: memory.digest ?? '' })

/** 单条修改的预填：这条记忆此刻的四个面。 */
export const draftOf = (memory: MemoryCard): EditDraft => ({ content: memory.content, name: memory.name, summary: memory.summary, tags: memory.tags })

/**
 * 待处理卡能不能交给模型（「给出建议」、按钮行的「其他处理」、输入区的要求框都按它）：成员都读得到、都能改（isEditable），
 * 模型可用，且不跨项目（一条全局一条项目的冲突可以）。走整理所选的卡（isBatch）要同一作用域，同整理所选的限制。
 */
export function canHandToModel(members: readonly (MemoryCard | null)[], isModelUnavailable: boolean, isBatch = false): boolean {
  if (isModelUnavailable || members.some(m => m === null || !isEditable(m))) return false
  const scopes = (members as readonly MemoryCard[]).map(scopeOfMemory)
  if (scopes.some(s => s === undefined)) return false
  const projects = scopes.filter(s => s!.kind === 'workspace')
  return isBatch ? scopes.every(s => sameScope(s!, scopes[0]!)) : projects.every(s => sameScope(s!, projects[0]!))
}
