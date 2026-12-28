/**
 * 文案与格式化：组件经 useT() 取翻译函数，不直接碰宿主 locale 服务。宿主侧由面板壳把
 * `ctx.locale.bind(NS)` 包成 Translate 放进上下文；测试用 createTranslator(zh) 直接给。
 */
import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react'
import type { ProjectName } from '../src/gui/contract.ts'
import type { HostLocale } from './host.ts'
import { zh, type LocaleKey } from './locales.ts'

export interface Translate {
  (key: LocaleKey, params?: Record<string, string | number>): string
  /** 服务端给的项目名，和文案一起带到每个写项目名的地方；没读到时为 undefined。只由 project-name.tsx 读。 */
  readonly projects?: readonly ProjectName[] | undefined
}

/** 按一份字典翻译，`{name}` 占位与宿主 locale 服务同法替换。 */
export function createTranslator(dict: Record<LocaleKey, string>): Translate {
  return (key, params) => {
    const template = dict[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
  }
}

const TranslateContext = createContext<Translate>(createTranslator(zh))

export const TranslateProvider = TranslateContext.Provider

export function useT(): Translate {
  return useContext(TranslateContext)
}

/** 宿主 locale 某个命名空间的翻译函数；切语言或字典晚到时换一个新引用，让组件重渲染。 */
export function useHostTranslate(locale: HostLocale, ns: string): Translate {
  const subscribe = useCallback((fn: () => void) => locale.subscribe(fn), [locale])
  const snapshot = useSyncExternalStore(subscribe, () => locale.getSnapshot())
  return useMemo(() => {
    const bound = locale.bind(ns)
    return (key, params) => bound(key, params)
  }, [locale, ns, snapshot])
}

/** 数字写全数、千分位逗号（3,120），中英一致。 */
export function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

const MONTH_NAME = new Intl.DateTimeFormat('en-US', { month: 'short' })

/** 「刚刚」「10 月 17 日」，跨年带年份。按本机时区。 */
export function formatDay(ms: number, now: number, t: Translate): string {
  if (Math.abs(now - ms) < 60_000) return t('time.justNow')
  return formatCalendarDay(ms, now, t)
}

/** 日历日期「10 月 17 日」，跨年带年份；当天也写日期，不用「刚刚」这类相对说法。按本机时区。 */
export function formatCalendarDay(ms: number, now: number, t: Translate): string {
  const d = new Date(ms)
  const params = { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), monthName: MONTH_NAME.format(d) }
  return d.getFullYear() === new Date(now).getFullYear() ? t('time.monthDay', params) : t('time.yearMonthDay', params)
}

/** 日期加 24 小时制的时刻：「10 月 28 日 14:00」，跨年带年份。对齐宿主定时任务的时刻写法。按本机时区。 */
export function formatDayTime(ms: number, now: number, t: Translate): string {
  const d = new Date(ms)
  const params = { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), monthName: MONTH_NAME.format(d) }
  const date = d.getFullYear() === new Date(now).getFullYear() ? t('time.monthDay', params) : t('time.yearMonthDay', params)
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return t('time.dayTime', { date, time })
}
