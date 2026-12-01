/**
 * 垂直冲突卡上「改指令文件里的这一句」的几块：建议块和方案块里的那一句（改后正文、和生成建议时那一句的对照、复制），
 * 采纳或应用之后原位出现的确认块（服务端这次核对过的前后两行），以及复制按钮。发命令、管状态在 cards.tsx 的垂直卡里。
 */
import { useEffect, useRef, useState } from 'react'
import type { MemoryCommandResult } from '../../src/gui/contract.ts'
import { useT } from '../i18n.tsx'
import { Button } from '../ui/Button.tsx'
import { useReturnFocus } from '../ui/focus-return.ts'
import { LineCompare } from './model-edit.tsx'
import { PlanDetail, PlanSection } from './suggestion.tsx'

/** 建议或方案里改那一句的展示字段：改后正文单独显示和复制，对照用前后两个整行。 */
export interface RuleEditShown {
  fileName: string
  beforeLine: string
  replacement: string
  afterLine: string
}

export type RuleEditPrepared = NonNullable<Extract<MemoryCommandResult, { ok: true }>['ruleEditPrepared']>

/** 复制一段文字：复制成功后按钮字换成「已复制」。 */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const t = useT()
  const [isCopied, setCopied] = useState(false)
  const copy = () => { void navigator.clipboard.writeText(text).then(() => { setCopied(true) }) }
  return <Button variant="ghost" size="sm" onClick={copy}>{isCopied ? t('pending.ruleEdit.copied') : label}</Button>
}

/**
 * 建议块、方案块里改那一句的样子：「建议：改 {文件名} 里的这一句」，下面一句只改这一句；「理由：」；改后的正文，
 * 「看和原文的对照」原位换成左右对照（生成建议时的这一句 / 改后）；「复制改后的这一句」。
 */
export function RuleEditPlan({ ruleEdit, reason }: { ruleEdit: RuleEditShown; reason: string }) {
  const t = useT()
  const [isComparing, setComparing] = useState(false)
  return (
    <div className="pm-suggestion pm-plan">
      <PlanSection label="pending.plan.suggestion" after={<p className="pm-suggestion-into">{t('pending.ruleEdit.scope')}</p>}>
        <strong className="pm-plan-lead">{t('pending.ruleEdit.lead', { file: ruleEdit.fileName })}</strong>
      </PlanSection>
      <PlanSection label="pending.plan.why">{reason}</PlanSection>
      <PlanDetail>
        {isComparing
          ? <LineCompare before={ruleEdit.beforeLine} after={ruleEdit.afterLine} beforeLabel={t('pending.ruleEdit.before')} afterLabel={t('pending.ruleEdit.after')} />
          : <p className="pm-model-text">{ruleEdit.replacement}</p>}
        <div className="pm-rule-edit-tools">
          <Button variant="ghost" size="sm" className="pm-suggestion-compare" aria-expanded={isComparing} onClick={() => { setComparing(v => !v) }}>
            {t(isComparing ? 'pending.suggestion.compareHide' : 'pending.suggestion.compare')}
          </Button>
          <CopyButton text={ruleEdit.replacement} label={t('pending.ruleEdit.copy')} />
        </div>
      </PlanDetail>
    </div>
  )
}

/**
 * 确认块：标题「要修改 {文件名} 吗？」、发现路径（真实路径不同另起一行）、所在小节、说明、服务端这次核对过的前后两行，
 * 「取消」和「修改 {文件名}」。焦点默认在「取消」，Esc 取消；收起后焦点回到打开它的控件附近。
 */
export function RuleEditConfirm({ prepared, unavailable, onCancel, onConfirm }: {
  prepared: RuleEditPrepared
  /** 「修改」暂不可用的原因（命令在途）。 */
  unavailable: string | undefined
  onCancel: () => void
  onConfirm: () => void
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const cancel = useRef(onCancel)
  cancel.current = onCancel
  useReturnFocus(ref)
  useEffect(() => {
    const node = ref.current
    if (node === null) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); cancel.current() } }
    node.addEventListener('keydown', onKey)
    return () => { node.removeEventListener('keydown', onKey) }
  }, [])
  const title = t('pending.ruleEdit.confirmTitle', { file: prepared.fileName })
  return (
    <div ref={ref} className="pm-pending-confirm pm-rule-edit-confirm" role="group" aria-label={title}>
      <p className="pm-pending-text pm-pending-confirm-title">{title}</p>
      <p className="pm-rule-edit-path">{prepared.discoveredPath}</p>
      {prepared.realPath !== undefined ? <p className="pm-rule-edit-path">{t('pending.ruleEdit.realPath', { path: prepared.realPath })}</p> : null}
      {prepared.headings.length > 0 ? <p className="pm-rule-edit-path">{t('pending.ruleEdit.section', { path: prepared.headings.join(' › ') })}</p> : null}
      <p className="pm-pending-text">{t('pending.ruleEdit.confirmBody')}</p>
      <LineCompare before={prepared.beforeLine} after={prepared.afterLine} beforeLabel={t('pending.ruleEdit.now')} afterLabel={t('pending.ruleEdit.after')} />
      <div className="pm-pending-actions">
        <Button variant="ghost" autoFocus onClick={onCancel}>{t('pending.cancel')}</Button>
        <Button variant="primary" unavailable={unavailable} onClick={onConfirm}>{t('pending.ruleEdit.confirm', { file: prepared.fileName })}</Button>
      </div>
    </div>
  )
}

export const ruleEditCss = `
.pm-rule-edit-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-left: -10.5px; }
.pm-plan-detail > .pm-rule-edit-tools > .pm-suggestion-compare { margin-left: 0; }
.pm-rule-edit-confirm { container-type: inline-size; }
.pm-rule-edit-path { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-rule-edit-notice { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
`
