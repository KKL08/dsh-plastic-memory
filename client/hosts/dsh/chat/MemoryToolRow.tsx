/**
 * 九个记忆工具在折叠区里的行（`tool.call.toolview`，key = 工具名）。宿主绑定面：标记、类名结构和 CSS 对齐宿主
 * 通用工具行（ui-tool `GenericToolCard` → `ToolRow` → ui-primitives `DisclosureRow`，0.2.1-rc.2），图标、标题、
 * 输入 / 输出与运行状态的文案也用宿主的（`conversation` 命名空间），只把摘要换成一句话。
 * 不对齐的部分：运行中的 TextShimmer 扫光动画（只保留读屏用的状态文字）。
 * 摘要、输入、输出都先遮掉密钥片段再显示：参数是 agent 发的原文，没经过视图的遮盖。疑似密钥也遮（带 allowSecret 存下的
 * password= / api_key= 赋值），密钥一律不出现在对话卡里。
 */
import { useMemo, type KeyboardEvent } from 'react'
import { useT } from '../../../i18n.tsx'
import { typeLabel } from '../../../type-label.ts'
import { Icon } from '../../../ui/Icon.tsx'
import { maskCard, maskedBody } from './command-summary.ts'
import { parseArgs, toolSummary } from './tool-summary.ts'


/** 宿主 ToolResultNode 里用到的字段。 */
export interface ToolResultBlock {
  kind: 'tool-result'
  call: { name: string; argsRaw: string } | null
  content: readonly { type: string; text?: string }[]
  isError: boolean
  error?: { name: string; code: string }
}

/** 宿主 `tool.call.toolview` owner props（ToolCallOwnerProps）里用到的字段。 */
export type MemoryToolViewProps = {
  toolName: string
  useDisclosure: () => { readonly expanded: boolean; readonly toggle: () => void }
  inspect?: (() => void) | undefined
} & (
  | { phase: 'preparing'; block: unknown }
  | { phase: 'start'; block: { argsRaw: string } }
  | { phase: 'result'; block: ToolResultBlock }
)

/** 宿主 `conversation` 命名空间的翻译函数。 */
export type HostTranslate = (key: string) => string

export type RowState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped'

/** 宿主 resultText：文本块原样，其他块转 JSON；失败且没有内容时写错误名与码。 */
export function resultText(block: ToolResultBlock): string {
  const parts = block.content.map(b => (b.type === 'text' ? b.text ?? '' : JSON.stringify(b, null, 2)))
  if (parts.length === 0 && block.error !== undefined) parts.push(`${block.error.name}: ${block.error.code}`)
  return parts.join('\n')
}

const firstLine = (text: string) => text.split('\n', 1)[0]!

const STATUS_KEY: Partial<Record<RowState, string>> = {
  preparing: 'row.preparing', running: 'row.running', error: 'row.failed', stopped: 'row.stopped',
}

export function MemoryToolRow(props: MemoryToolViewProps & { hostT: HostTranslate }) {
  const { toolName, useDisclosure, inspect, hostT } = props
  const t = useT()
  const { expanded, toggle } = useDisclosure()
  const done = props.phase === 'result'
  const argsRaw = props.phase === 'result' ? props.block.call?.argsRaw ?? '' : props.phase === 'start' ? props.block.argsRaw : null
  const output = props.phase === 'result' ? maskCard(resultText(props.block)) || null : null
  const state: RowState = props.phase === 'preparing' ? 'preparing' : props.phase === 'start' ? 'running'
    : props.block.error?.code === 'interrupted' ? 'stopped' : props.block.isError ? 'error' : 'ok'

  const summaryText = useMemo(() => {
    if (state === 'error' && output !== null) return firstLine(output)
    const summary = toolSummary(toolName as Parameters<typeof toolSummary>[0], parseArgs(argsRaw), done ? output ?? '' : null)
    if (summary === null) return ''
    const params = { ...summary.params }
    if (summary.scope !== undefined) params.scope = t(summary.scope.key, summary.scope.params)
    if (summary.types !== undefined) params.types = summary.types.map(type => typeLabel(t, type, {})).join(t('chat.tool.search.typeSep'))
    return maskCard(t(summary.key, params))
  }, [state, output, toolName, argsRaw, done, t])

  const bodyRaw = argsRaw === '' ? null : argsRaw
  const summaryClass = state === 'error' ? 'pm-tr-summary pm-tr-summary--error'
    : state === 'stopped' ? 'pm-tr-summary pm-tr-summary--stopped' : 'pm-tr-summary'

  return (
    <RowView
      attrs={{ 'data-tool': toolName }} state={state} title={hostT('tool.title.generic')} summary={summaryText} summaryClass={summaryClass}
      input={bodyRaw === null ? null : maskedBody(bodyRaw)} output={output} isOutputError={state === 'error'}
      expanded={expanded} toggle={toggle} inspect={inspect} hostT={hostT}
    />
  )
}

export interface RowViewProps {
  attrs: Record<string, string>
  state: RowState
  title: string
  summary: string
  summaryClass: string
  /** 点开后的输入 / 输出（已遮盖）；两者都没有时这一行不能展开。 */
  input: string | null
  output: string | null
  isOutputError: boolean
  expanded: boolean
  toggle: () => void
  inspect?: (() => void) | undefined
  hostT: HostTranslate
}

/** 一行的外观（记忆工具行、面板命令行共用）：图标、标题、摘要，点开是宿主的输入 / 输出块。 */
export function RowView({ attrs, state, title, summary, summaryClass, input, output, isOutputError, expanded, toggle, inspect, hostT }: RowViewProps) {
  const expandable = state !== 'preparing' && (input !== null || output !== null)
  const open = expanded && expandable
  const status = STATUS_KEY[state]
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!expandable || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    toggle()
  }

  return (
    <div className="pm-tr" {...attrs} data-state={state}>
      <style>{memoryToolRowCss}</style>
      {status !== undefined ? <span className="pm-tr-sr">{hostT(status)}</span> : null}
      <div className="pm-tr-disclosure" data-open={open || undefined}>
        <div
          className="pm-tr-row"
          data-expandable={expandable || undefined}
          role={expandable ? 'button' : undefined}
          tabIndex={expandable ? 0 : undefined}
          aria-expanded={expandable ? open : undefined}
          onClick={expandable ? toggle : undefined}
          onKeyDown={expandable ? onKeyDown : undefined}
        >
          <span className="pm-tr-leading">
            {open ? <Icon name="chevronUp" size={14} /> : expandable ? (
              <>
                <span className="pm-tr-icon-idle"><Icon name="sparkle" /></span>
                <Icon name="chevronDown" size={14} className="pm-tr-chevron-hover" />
              </>
            ) : <Icon name="sparkle" />}
          </span>
          <span className="pm-tr-content">
            <span className="pm-tr-title">{title}</span>
            {summary !== '' ? (
              <>
                <span className="pm-tr-sep" aria-hidden="true" />
                <span className={summaryClass} title={summary}>{summary}</span>
              </>
            ) : null}
          </span>
        </div>
        {open ? (
          <div className="pm-tr-body">
            <div className="pm-tr-io">
              {input !== null ? (
                <div className="pm-tr-io-section">
                  <span className="pm-tr-io-label">{hostT('row.input')}</span>
                  <span className="pm-tr-io-text">{input}</span>
                </div>
              ) : null}
              {input !== null && output !== null ? <span className="pm-tr-io-divider" aria-hidden="true" /> : null}
              {output !== null ? (
                <div className="pm-tr-io-section">
                  <span className="pm-tr-io-label">{hostT('row.output')}</span>
                  <span className="pm-tr-io-text" data-error={isOutputError || undefined}>{output}</span>
                </div>
              ) : null}
            </div>
            {inspect !== undefined ? (
              <button type="button" className="pm-tr-inspect" onClick={inspect}>{hostT('row.inspect')}</button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** 对齐宿主 DisclosureRow.module.css + ToolRow.module.css 里通用行用到的规则，类名换成插件前缀。 */
export const memoryToolRowCss = `
.pm-tr { display: flex; flex-direction: column; }
.pm-tr-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.pm-tr-disclosure { display: flex; flex-direction: column; width: 100%; min-width: 0; }
.pm-tr-row {
  position: relative; overflow: hidden; display: flex; align-items: center;
  height: calc(24px + var(--dsh-content-font-delta, 0px)); min-width: 0;
  color: var(--dsw-alias-label-tertiary); transition: color 100ms ease;
}
.pm-tr-row[data-expandable] { cursor: pointer; }
.pm-tr-row:hover { color: var(--dsw-alias-label-secondary); }
.pm-tr-leading {
  position: relative; flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: calc(16px + var(--dsh-content-font-delta, 0px)); height: calc(16px + var(--dsh-content-font-delta, 0px));
  margin-right: 6px; color: inherit;
}
.pm-tr-leading svg { width: calc(14px + var(--dsh-content-font-delta, 0px)); height: calc(14px + var(--dsh-content-font-delta, 0px)); }
.pm-tr-icon-idle { display: inline-flex; opacity: 1; transition: opacity 100ms ease; }
.pm-tr-chevron-hover { position: absolute; inset: 0; margin: auto; opacity: 0; transition: opacity 100ms ease; }
.pm-tr-row:hover .pm-tr-icon-idle { opacity: 0; }
.pm-tr-row:hover .pm-tr-chevron-hover { opacity: 1; }
.pm-tr-content { display: flex; align-items: center; min-width: 0; max-width: 100%; }
.pm-tr-title {
  flex: none; font-weight: 400; font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px)); color: inherit;
}
.pm-tr-sep { flex: none; width: 2px; height: 2px; border-radius: 1px; margin: 0 8px; background: var(--dsw-alias-label-caption); }
.pm-tr-summary {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: var(--dsh-content-font-size-secondary, 13px); line-height: calc(24px + var(--dsh-content-font-delta, 0px));
}
.pm-tr-summary--error { color: var(--dsw-alias-state-error-primary); }
.pm-tr-summary--stopped { color: var(--dsw-alias-state-warn-label); }
.pm-tr-body { display: flex; flex-direction: column; }
.pm-tr-io {
  display: flex; flex-direction: column; margin: 4px 0 4px 4px;
  border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-markdown-code-block); font: var(--dsw-font-markdown-code-block-small);
}
.pm-tr-io-section {
  display: grid; grid-template-columns: max-content 1fr; column-gap: 14px; align-items: baseline;
  padding: 12px 16px; max-height: 150px; overflow-y: auto;
}
.pm-tr-io-label { position: sticky; top: 0; align-self: start; color: var(--dsw-alias-label-caption); }
.pm-tr-io-divider { flex: none; height: 0.5px; background: var(--dsw-alias-border-l2); }
.pm-tr-io-text { min-width: 0; white-space: pre-wrap; word-break: break-word; color: var(--dsw-alias-label-secondary); }
.pm-tr-io-text[data-error] { color: var(--dsw-alias-state-error-primary); }
.pm-tr-inspect {
  display: inline-flex; align-self: flex-start; align-items: center; gap: 4px; margin: 4px 0 2px 4px; padding: 2px 8px;
  border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 999px; background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; line-height: 16px; cursor: pointer;
  opacity: 0; transition: opacity 100ms ease;
}
.pm-tr:hover .pm-tr-inspect, .pm-tr-inspect:focus-visible { opacity: 1; }
.pm-tr-inspect:hover { background: var(--dsw-alias-interactive-bg-hover-solid); color: var(--dsw-alias-label-primary); }
@media (prefers-reduced-motion: reduce) { .pm-tr-row { transition: none; } }
`
