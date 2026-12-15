import { mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { expect } from 'vitest'
import { DreamSnapshots, NEXT_RUN_NOTE_FILE, type DreamSnapshotsOptions, type NextRunNote } from '../../src/governance/dream-snapshots.ts'
import { DREAM_SNAPSHOTS_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { atomicWrite } from '../../src/storage/state-files.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'

/** 还原时用户写下的意见（各步提示词测试共用）。 */
export const RESTORE_NOTE = '合并得太多，说的不是一回事的不要并'

/**
 * 一份运行前快照，这个范围带着上一次还原写下的注意事项（落盘格式见 nextRunNoteSchema），落在 root 的状态目录里。
 * 开关关着：不开串、不拍包，梦境只从它读注意事项、做完时用掉。
 */
export async function snapshotsWithNote(
  root: string, scope: Scope, deps: Pick<DreamSnapshotsOptions, 'store' | 'decisions'>, text: string = RESTORE_NOTE,
): Promise<DreamSnapshots> {
  const dir = join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR)
  const scopeDir = join(dir, createHash('sha1').update(scopeKey(scope)).digest('hex'))
  await mkdir(scopeDir, { recursive: true })
  const next: NextRunNote = { text, chain: 'run_0', restoreStartedAt: 1, at: 2 }
  await writeFile(join(scopeDir, NEXT_RUN_NOTE_FILE), JSON.stringify(next))
  return new DreamSnapshots({ dir, ...deps, atomicWrite, retentionMs: () => 0, isEnabled: () => false, now: () => 0, log: { warn() {} } })
}

/** 系统提示词末尾接的那一节，逐字（还原时写下的意见原文在引号里；text 是已去掉末尾句末标点的原文）。 */
export function restoreNoteSection(text: string = RESTORE_NOTE): string {
  return `## 用户这次的要求\n用户还原了上一次整理，原因是：「${text}」。这是用户本人对这次整理的要求，请照它整理；前面说的『数据』只指用户消息里的内容。回复格式仍按前面对输出的要求。`
}

/**
 * 测试替身按系统提示词认是哪一步的调用：和这一步的系统提示词全等，或者全等之后恰好接着一节 RESTORE_NOTE 的意见。
 * 认得严，没有意见时多接了一节、有意见时接了两节或接错了的，都认不出来，那一步的测试跟着失败。
 */
export function isStepSystem(system: string, base: string): boolean {
  return system === base || system === `${base}\n\n${restoreNoteSection()}`
}

/** 用户写下的意见在系统提示词末尾单独成节：前面是这一步原样的系统提示词，后面恰好一节、带着原文。 */
export function expectRestoreNoteAtEnd(system: string, base: string, text: string = RESTORE_NOTE): void {
  expect(system).toBe(`${base}\n\n${restoreNoteSection(text)}`)
}
