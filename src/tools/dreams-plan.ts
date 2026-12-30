import { investigateStep, type InvestigateStepDeps } from './dreams-investigate.ts'
import { maintainStep, type DreamsStep } from './dreams-run.ts'
import { mergeFragmentsStep, type MergeStepDeps } from './dreams-merge.ts'
import { organizeIndexStep, tidyMemoriesStep, type OrganizeIndexStepDeps } from './dreams-tidy.ts'
import { drillDownStep, type DrillDownStepDeps } from './dreams-drill.ts'
import { resolveFindingsStep, type ResolveFindingsDeps } from './dreams-tiers.ts'
import { checkupStep, type CheckupStepDeps } from './dreams-checkup.ts'
import { thinHistoryStep, type ThinHistoryStepDeps } from './dreams-thin.ts'
import { sessionReviewStep, type SessionReviewDeps } from './dreams-review.ts'

/** 记忆梦境一次运行要用到的各步依赖（接线层组好传进来）。 */
export interface DreamsPlanDeps {
  /** 整理索引、逐条整理两步共用；整理索引多要 checkups。 */
  tidy: OrganizeIndexStepDeps
  merge: MergeStepDeps
  checkup: CheckupStepDeps
  /** 没有独立会话能力的宿主可以省略。 */
  investigate?: InvestigateStepDeps
  drill: DrillDownStepDeps
  resolve: ResolveFindingsDeps
  thin: ThinHistoryStepDeps
  review: SessionReviewDeps
}

/**
 * 记忆梦境的运行计划，按顺序：维护（maintainStep）→ 整理主题索引（organizeIndexStep）→ 合并零碎记忆（mergeFragmentsStep）
 * → 增量体检（checkupStep）→ 调查（investigateStep），未启用、建场失败或七天剩余用量不够时走下钻补全（drillDownStep）→ 处理矛盾（resolveFindingsStep）→ 回看补记（sessionReviewStep，读的是前面各步落盘后的记忆）
 * → 逐条整理记忆（tidyMemoriesStep，跳过补记这次新建的）
 * → 疏化历史版本（thinHistoryStep，排在最后：前面各步写下的版本和前提都算进去）。
 * 体检挂进账本的新发现可以在同一次运行里核实。维护用 tidy 里的 store 和主题数上限。接线层（hosts/dsh/apply.ts）只调这一个函数组计划；
 * 定时、空闲、手动立即运行三个入口用的都是这一份计划。
 */
export function dreamsPlan({ tidy, merge, checkup, investigate, drill, resolve, thin, review }: DreamsPlanDeps): DreamsStep[] {
  return [
    maintainStep(tidy), organizeIndexStep(tidy), mergeFragmentsStep(merge), checkupStep(checkup), investigateStep(investigate), drillDownStep(drill),
    resolveFindingsStep(resolve), sessionReviewStep(review), tidyMemoriesStep(tidy), thinHistoryStep(thin),
  ]
}
