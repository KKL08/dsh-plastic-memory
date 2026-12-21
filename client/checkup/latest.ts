/**
 * 「最近一次体检」和「没查全」两个说法只在这里定，概览卡的单个范围和总览都按它写。
 */
import { isCoverageClear, uncheckedCount, type CheckupCoverage, type CheckupResult, type CheckupView, type HealthView } from '../../src/gui/contract.ts'
import { isNeverChecked } from './score.ts'

/** 健康视图里的一个范围。 */
export type ScopeHealth = HealthView['layers'][number]
/** 体检视图里的一个范围。 */
export type ScopeEntry = CheckupView['scopes'][number]

/** 最近一次体检：result 只在最近一次就是体检视图里那条结果时有；助手在对话里做的只写完成记录，没有新增、用量和说明。 */
export interface LatestCheckup { result: CheckupResult | undefined; coverage: CheckupCoverage | undefined }

/**
 * 一个范围的最近一次体检。助手的体检不写结果，所以完成记录晚于最近一次结果、或没有结果时，最近一次是完成记录那次，
 * 覆盖取健康视图这一层的（已是两者中较新的）；其余就是最近一次结果和它自己的覆盖。
 */
export function latestCheckup(entry: ScopeEntry, layer?: ScopeHealth): LatestCheckup {
  const last = entry.lastResult
  return last === null || (entry.lastCheckupAt !== null && entry.lastCheckupAt > last.completedAt)
    ? { result: undefined, coverage: layer?.coverage }
    : { result: last, coverage: last.coverage }
}

/**
 * 没查全：还有内容没查的，有记忆没读出来，或有一批出错、模型用不了而停下（记忆都查过、只差比对组合时，没查的条数是 0）。
 * 没有覆盖的旧记录当查全，说明里写了内容检查没做成的除外；指令文件没读到不算，由说明那一行说。
 */
export function isPartial({ result, coverage }: LatestCheckup): boolean {
  if (coverage === undefined) return result?.notes.some(n => n.code === 'semantic-failed' || n.code === 'model-unavailable') ?? false
  return uncheckedCount(coverage) > 0 || !coverage.isReadComplete || coverage.stopped === 'batch-failed' || coverage.stopped === 'model-unavailable'
}

/** 能不能说「没有发现新问题」：查全了，指令文件也读到了或本来就没有。 */
export function canSayClear(latest: LatestCheckup): boolean {
  return !isPartial(latest) && isCoverageClear(latest.coverage)
}

/**
 * 这次结果有没有写完成记录：读全了、查完或到了上限停下的才写；有批失败、模型用不了、没轮到、没读全的不写，上次的完成记录留着。
 * 「之后有几条新增或改动」从完成记录算起，没写的时候那个数不是这次之后的。没有覆盖的旧结果当写了。
 */
export function hasRecord({ coverage }: CheckupResult): boolean {
  return coverage === undefined || (coverage.isReadComplete && (coverage.stopped === 'done' || coverage.stopped === 'cap'))
}

/** 从没体检过：没有完成记录、梦境也没查成过，而且没有任何结果（没查成的手动体检只写结果，那次的原因还要说）。 */
export function hasNoCheckup(entry: ScopeEntry): boolean {
  return isNeverChecked(entry.lastCheckupAt, entry) && entry.lastResult === null
}
