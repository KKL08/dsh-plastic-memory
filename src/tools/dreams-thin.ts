import { thinHistoryWith, type ThinDeps } from '../history-thinning.ts'
import type { RawHistoryRetention } from '../retention.ts'
import type { MemoryLogger } from '../store.ts'
import type { DreamsStep } from './dreams-run.ts'

/** 记忆梦境运行计划里疏化那一步的名字（运行结果的 steps 里按它认）。 */
export const THIN_HISTORY_STEP = 'thin-history'

export interface ThinHistoryStepDeps extends ThinDeps {
  /** history.* 的配置原值（清理开关和保留期），每次运行现读。 */
  historyRetention: () => RawHistoryRetention
  now: () => number
  log: MemoryLogger
}

/**
 * 运行计划的最后一步：对这次运行的范围（ctx.scope）疏化历史版本（thinHistoryWith），排在维护一步的整份核对之后。
 * 不调模型，每次都做（needsChanges 为假），整段在一个写入段里；该停了（ctx.shouldStop：让路、插件卸载）就在下一个删除之前停下，
 * 不另记跳过：问到该停时运行器已记下，整次按让路收，这一步留 not-run。
 * 有推迟的（删到一半出错、停下的除外）：这一步声明没做完（ctx.notDone，每种推迟原因记一条跳过），状态留 not-run，下次运行重做；
 * 其余步骤和整次运行照常做完、照常推进，不按出错收。删到一半出错只记 warn（疏化里已记），这一步照常算做完；
 * 没打开清理（全部保留）时一版不删、照常算做完；打开了而保留期坏了也照常算做完（不疏化、记 warn）。
 */
export function thinHistoryStep(deps: ThinHistoryStepDeps): DreamsStep {
  return {
    name: THIN_HISTORY_STEP,
    needsChanges: false,
    run: async ctx => {
      const outcome = await thinHistoryWith({ ...deps, shouldStop: () => ctx.shouldStop() }, ctx.scope, deps.historyRetention(), deps.now(), deps.log)
      const reasons = new Set((outcome?.deferred ?? []).map(d => d.reason).filter(r => r !== 'remove-failed' && r !== 'stopped'))
      for (const reason of reasons) ctx.notDone(reason)
    },
  }
}
