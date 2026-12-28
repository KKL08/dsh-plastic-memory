/** 把宿主的 locale 服务接成界面用的翻译函数。 */
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { HostLocale } from './host.ts'
import type { Translate } from '../../i18n.tsx'

/** 宿主 locale 某个命名空间的翻译函数；切语言或字典晚到时换一个新引用，让组件重渲染。 */
export function useHostTranslate(locale: HostLocale, ns: string): Translate {
  const subscribe = useCallback((fn: () => void) => locale.subscribe(fn), [locale])
  const snapshot = useSyncExternalStore(subscribe, () => locale.getSnapshot())
  return useMemo(() => {
    const bound = locale.bind(ns)
    return (key, params) => bound(key, params)
  }, [locale, ns, snapshot])
}
