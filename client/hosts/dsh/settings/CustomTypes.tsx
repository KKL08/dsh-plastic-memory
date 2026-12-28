/**
 * 自建类型的表单视图：场景弹层里换上的那一屏（不叠第二层弹窗），从记忆类型列表打开时是弹层唯一的内容；状态由弹层持有（Scenes.tsx）。
 * 字段按 schema 全给：中文名、英文名、说明、什么时候记必填，怎么召回、治理优先级预选「搜索」「中」，确认周期可空。
 * 通用类型的弹层用同一张表单：中文名、英文名锁定，和出厂不同的字段在项名右边给「恢复默认」。
 * 英文名可以改：存过记忆的，改名时由弹层问旧记忆怎么办（跟着改名 / 移到最近删除）。编辑预设时英文名锁定。
 */
import { useId } from 'react'
import { useT } from '../../../i18n.tsx'
import type { LocaleKey } from '../../../locales.ts'
import { SegmentedControl } from '../../../ui/Segmented.tsx'
import { PRIORITIES, RECALL_MODES } from '../../../memory-types.ts'
import { DECAY_DAYS_MAX, parsePeriodText, type CustomTypeDraft, type CustomTypeError } from './config.ts'
import { TextField } from '../../../ui/controls.tsx'

const ERROR_KEY: Record<CustomTypeError, LocaleKey> = {
  'required': 'settings.type.error.required',
  'name-format': 'settings.type.error.name-format',
  'name-builtin': 'settings.type.error.name-builtin',
  'name-removed-preset': 'settings.type.error.name-removed-preset',
  'name-taken': 'settings.type.error.name-taken',
  'name-pending': 'settings.type.error.name-pending',
  'label-taken': 'settings.type.error.label-taken',
  'decay-invalid': 'settings.type.error.decay-invalid',
}

/**
 * @param errors 第一次点「确定」之后才给，之前只显示说明。
 * @param isNameLocked 编辑预设、通用类型：英文名只读。
 * @param isLabelLocked 编辑通用类型：中文名也只读，两项合写一句说明（写在英文名下）。
 * @param canBeNone 确认周期能不能留空：出厂有周期的通用类型不能。
 * @param defaults 通用类型的出厂定义和类型名：哪一项和出厂不同，项名右边给「恢复默认」，点了只把这一项填回出厂值。
 */
export function TypeFormFields({ draft, errors, isNameLocked = false, isLabelLocked = false, canBeNone = true, defaults, onChange }: {
  draft: CustomTypeDraft
  errors: Partial<Record<keyof CustomTypeDraft, CustomTypeError>> | undefined
  isNameLocked?: boolean
  isLabelLocked?: boolean
  canBeNone?: boolean
  defaults?: { draft: CustomTypeDraft; typeLabel: string } | undefined
  onChange: (patch: Partial<CustomTypeDraft>) => void
}) {
  const t = useT()
  const id = useId()
  const errorOf = (field: keyof CustomTypeDraft): string | undefined => {
    const code = errors?.[field]
    return code === undefined ? undefined : t(ERROR_KEY[code], { label: draft.label.trim() })
  }
  /** 这一项的「恢复默认」：给了出厂定义、且（去掉首尾空白后）和出厂不同时才有；focusId 是点了之后接焦点的控件。 */
  const resetOf = (key: 'description' | 'whenToSave' | 'howToUse' | 'recall' | 'governancePriority', labelKey: LocaleKey, focusId: string): FieldReset | undefined => {
    if (defaults === undefined || draft[key].trim() === defaults.draft[key]) return undefined
    return {
      label: t('settings.types.fieldResetAria', { name: defaults.typeLabel, field: t(labelKey) }),
      focusId,
      onClick: () => { onChange({ [key]: defaults.draft[key] }) },
    }
  }
  const field = (key: 'label' | 'name' | 'description' | 'whenToSave' | 'howToUse', labelKey: LocaleKey, hintKey: LocaleKey | undefined, extra: { multiline?: boolean; readOnly?: boolean } = {}) => (
    <div className="pm-field">
      <FieldHead htmlFor={`${id}-${key}`} label={t(labelKey)} reset={key === 'label' || key === 'name' ? undefined : resetOf(key, labelKey, `${id}-${key}`)} />
      <TextField id={`${id}-${key}`} value={draft[key]} onChange={(text) => { onChange({ [key]: text }) }} error={errorOf(key)} hint={hintKey === undefined ? undefined : t(hintKey)} {...extra} />
    </div>
  )
  const choice = <K extends 'recall' | 'governancePriority'>(key: K, labelKey: LocaleKey, hintKey: LocaleKey, values: readonly NonNullable<CustomTypeDraft[K]>[], optionKey: (v: string) => LocaleKey) => {
    const error = errorOf(key)
    return (
      <div className="pm-field">
        <FieldHead label={t(labelKey)} reset={resetOf(key, labelKey, `${id}-${key}-${defaults?.draft[key] ?? ''}`)} />
        <SegmentedControl<CustomTypeDraft[K]>
          id={`${id}-${key}`}
          label={t(labelKey)}
          value={draft[key]}
          options={values.map(v => ({ value: v, label: t(optionKey(v)) }))}
          onChange={(next) => { onChange({ [key]: next } as Partial<CustomTypeDraft>) }}
        />
        {error !== undefined ? <p className="pm-input-invalid" role="status">{error}</p> : <p className="pm-setting-hint">{t(hintKey)}</p>}
      </div>
    )
  }
  return (
    <>
      {field('label', 'settings.type.label', isLabelLocked ? undefined : 'settings.type.labelHint', { readOnly: isLabelLocked })}
      {field('name', 'settings.type.name', isLabelLocked ? 'settings.type.namesLocked' : isNameLocked ? 'settings.type.nameLocked' : 'settings.type.nameHint', { readOnly: isNameLocked })}
      {field('description', 'settings.type.description', 'settings.type.descriptionHint', { multiline: true })}
      {field('whenToSave', 'settings.type.whenToSave', 'settings.type.whenToSaveHint', { multiline: true })}
      {field('howToUse', 'settings.type.howToUse', 'settings.type.howToUseHint', { multiline: true })}
      {choice('recall', 'settings.type.recall', 'settings.type.recallHint', RECALL_MODES, v => `settings.type.recall.${v}` as LocaleKey)}
      {choice('governancePriority', 'settings.type.priority', 'settings.type.priorityHint', PRIORITIES, v => `settings.type.priority.${v}` as LocaleKey)}
      <PeriodField
        id={`${id}-decayDays`} value={draft.decayDays} canBeNone={canBeNone} onChange={(text) => { onChange({ decayDays: text }) }}
        reset={defaults === undefined || parsePeriodText(draft.decayDays, canBeNone) === parsePeriodText(defaults.draft.decayDays, canBeNone)
          ? undefined
          : { label: t('settings.types.periodResetAria', { name: defaults.typeLabel }), onClick: () => { onChange({ decayDays: defaults.draft.decayDays }) } }}
      />
    </>
  )
}

/** 项名右边的「恢复默认」：label 是读屏念的全称，点了之后焦点交给 focusId。 */
interface FieldReset { label: string; focusId: string; onClick: () => void }

/** 一项的项名；给了 reset 时右边多一个「恢复默认」链接。htmlFor 不给时项名是普通文字（分段控件的名字由它自己的 aria-label 给）。 */
function FieldHead({ label, htmlFor, reset }: { label: string; htmlFor?: string; reset: FieldReset | undefined }) {
  const t = useT()
  const name = htmlFor === undefined
    ? <span className="pm-setting-label">{label}</span>
    : <label className="pm-setting-label" htmlFor={htmlFor}>{label}</label>
  if (reset === undefined) return name
  return (
    <div className="pm-field-head">
      {name}
      <button type="button" className="pm-link pm-link--muted" aria-label={reset.label}
        onClick={() => {
          reset.onClick()
          // 按钮随即不在了：焦点交给这一项的控件，不掉到弹层外面
          document.getElementById(reset.focusId)?.focus()
        }}>{t('settings.scene.reset')}</button>
    </div>
  )
}

/**
 * 确认周期的输入框：边输边校验，填错时原文留在框里、说明换成提示，直到改对（弹层的「确定」这时置灰，见 isPeriodInvalid）。
 * canBeNone：留空表示不用定期确认（我加的、预设、出厂不用定期确认的通用类型）；出厂有周期的通用类型不能留空。
 * reset：周期和出厂不同时，标签右边给「恢复默认」（只有通用类型的表单给）。
 */
function PeriodField({ id, value, canBeNone, onChange, reset }: {
  id: string
  value: string
  canBeNone: boolean
  onChange: (text: string) => void
  reset?: { label: string; onClick: () => void } | undefined
}) {
  const t = useT()
  return (
    <div className="pm-field">
      <FieldHead htmlFor={id} label={t('settings.type.decayDays')} reset={reset === undefined ? undefined : { ...reset, focusId: id }} />
      <TextField
        id={id} value={value} inputMode="numeric" onChange={onChange}
        error={isPeriodInvalid(value, canBeNone) ? t(canBeNone ? 'settings.type.error.decay-invalid' : 'settings.types.periodInvalid', { max: DECAY_DAYS_MAX }) : undefined}
        hint={t(canBeNone ? 'settings.type.decayDaysHint' : 'settings.type.decayDaysHintRequired')}
      />
    </div>
  )
}

/** 确认周期的原文填错了（弹层的「确定」据此置灰）。 */
export function isPeriodInvalid(text: string, canBeNone: boolean): boolean {
  return parsePeriodText(text, canBeNone) === undefined
}
