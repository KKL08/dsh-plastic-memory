import { isAbsolute } from 'node:path'
import type { CheckedGet, CheckedGetKvTable, CheckedList, CheckedListKvTable } from '../kv-table.ts'
import type { AutoCheckupSetting } from '../storage/schema.ts'
import { AUTO_CHECKUP_FOLLOW, checkupKey, type AutoCheckupFrequency, type ScopeOrAll } from '../base/shapes.ts'

/**
 * 自动体检的设置表和到期计算。
 *
 * 设置表：每个范围最多一条（`all` 是「全部」的默认值）。选具体值写条目，和默认值相同也写；「跟随」删条目。
 * 继承解析在契约（base/shapes.ts resolveAutoCheckup），这里只管读写。表由接线层注入（storage/sidecar.ts 的 autoCheckups）。
 * 不放配置文件：设置要被桌面版、`dsh web`、命令行几个进程共用，各 profile 的配置文件做不到。
 */
export class AutoCheckupSettingStore {
  private readonly table: CheckedListKvTable<AutoCheckupSetting> & CheckedGetKvTable<AutoCheckupSetting>

  constructor(table: CheckedListKvTable<AutoCheckupSetting> & CheckedGetKvTable<AutoCheckupSetting>) {
    this.table = table
  }

  /** 设置表的内容：范围键 → 设了的频率。 */
  async read(): Promise<Map<string, AutoCheckupFrequency>> {
    return new Map((await this.table.list()).map(([, s]) => [s.id, s.frequency]))
  }

  /** 同 read，带读没读全；没读全时按键用 getChecked 再问。判断到不到期用这两个：读不出不等于没设。 */
  listChecked(): Promise<CheckedList<AutoCheckupSetting>> {
    return this.table.listChecked()
  }

  getChecked(key: string): Promise<CheckedGet<AutoCheckupSetting>> {
    return this.table.getChecked(key)
  }

  /** 写一个范围的设置；follow 删掉它（本来就没有也算成功）。 */
  async set(scope: ScopeOrAll, frequency: AutoCheckupFrequency | typeof AUTO_CHECKUP_FOLLOW): Promise<void> {
    const key = checkupKey(scope)
    if (frequency === AUTO_CHECKUP_FOLLOW) await this.table.delete(key)
    else await this.table.put(key, { id: key, frequency })
  }

  /** 清掉真正删掉的项目的设置（视图生成时调用，isGone 判断哪些项目不在了）；「全部」和全局不动。 */
  async removeMissingWorkspaces(isGone: (workspacePath: string) => Promise<boolean>): Promise<void> {
    for (const key of (await this.read()).keys()) {
      if (isAbsolute(key) && await isGone(key)) await this.table.delete(key)
    }
  }
}

const DAY_MS = 86_400_000

/**
 * 到期计算：有效频率是每 N 天时，上次体检之后满 N × 24 小时到期，下次自动体检是上次加 N 天；错过几个周期也只是到期，不往后推。
 * 从没体检过的一开自动体检就到期（没有下次时间）。仅手动从不到期。
 * continueAt：一次没查完的体检约的时间（见 storage/schema.ts CheckupRecord.continueAt），晚于上次体检时，下次自动体检取它和按周期算的较早的那个。
 */
export function autoCheckupDue(frequency: AutoCheckupFrequency, lastCheckupAt: number | null, now: number, continueAt?: number): { nextCheckupAt: number | null; isDue: boolean } {
  if (frequency === 'manual') return { nextCheckupAt: null, isDue: false }
  const isContinued = continueAt !== undefined && (lastCheckupAt === null || continueAt > lastCheckupAt)
  if (lastCheckupAt === null) return isContinued ? { nextCheckupAt: continueAt!, isDue: now >= continueAt! } : { nextCheckupAt: null, isDue: true }
  const byCycle = lastCheckupAt + frequency * DAY_MS
  const nextCheckupAt = isContinued ? Math.min(byCycle, continueAt!) : byCycle
  return { nextCheckupAt, isDue: now >= nextCheckupAt }
}

/** 自动体检没做完后，同一范围隔这么久再试。 */
export const AUTO_CHECKUP_RETRY_MS = 3_600_000
/** 连续没做完这么多次后，不再 1 小时一试，等到下一个周期。 */
export const AUTO_CHECKUP_MAX_FAILURES = 3

/** 连续失败到了上限（第 3、6、9…… 次）：这次之后等到下一个周期。 */
export function isRetryLimitReached(failures: number): boolean {
  return failures % AUTO_CHECKUP_MAX_FAILURES === 0
}

/**
 * 自动体检第 failures 次连续没做完之后的重试时间：没到上限 1 小时后，到了上限等一个周期（失败时刻加有效频率的天数）。
 * 下一个周期又没做完，照样 1 小时一试、试满 3 次再等下一个周期。失败不写完成记录，不重新计时。
 */
export function autoCheckupRetryAt(failures: number, failedAt: number, frequencyDays: number): number {
  return failedAt + (isRetryLimitReached(failures) ? frequencyDays * DAY_MS : AUTO_CHECKUP_RETRY_MS)
}
