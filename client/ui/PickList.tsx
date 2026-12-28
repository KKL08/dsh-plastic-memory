/**
 * 几行里选一行（切换卡的候选、「关联到工作区」弹框的工作区）：灰底圆角块，行间一条细线；每行是名称和右侧的数量，下面跟几行说明。
 * 比「移到项目…」的单选行多了数量和说明，那边一行一个名字，放不下。只有一行可用时给 PickedRow，同样的排法、不画单选。
 */
import { useId, type ReactNode } from 'react'
import { ProjectTitle } from '../project-name.tsx'
import { Chip } from './Chip.tsx'

export interface PickOption {
  id: string
  name: string
  /** 名称后面的次文字：和同名的区分开的上级目录。 */
  hint?: string | undefined
  /** 跟在名称后面的胶囊。 */
  badge?: string | undefined
  /** 这一行右侧的数量。 */
  count: string
  /** 名称下面的说明，一项一行。 */
  lines: readonly string[]
}

function PickBody({ option }: { option: PickOption }) {
  return (
    <span className="pm-pick-body">
      <span className="pm-pick-head">
        <span className="pm-pick-name"><ProjectTitle name={option.name} hint={option.hint} /></span>
        {option.badge !== undefined ? <span className="pm-pick-badge"><Chip variant="neutral">{option.badge}</Chip></span> : null}
        <span className="pm-pick-count">{option.count}</span>
      </span>
      {option.lines.map((line, i) => <span key={i} className="pm-pick-line">{line}</span>)}
    </span>
  )
}

export function PickList({ label, options, value, disabled = false, onChange }: {
  /** 整组的读屏名。 */
  label: string
  options: readonly PickOption[]
  value: string | undefined
  /** 命令在途时不能再改选。 */
  disabled?: boolean
  onChange: (id: string) => void
}): ReactNode {
  const name = useId()
  return (
    <div className="pm-pick" role="radiogroup" aria-label={label}>
      {options.map(option => (
        <label key={option.id} className="pm-pick-row pm-pick-row--choice">
          <input type="radio" name={name} checked={value === option.id} disabled={disabled} onChange={() => { onChange(option.id) }} />
          <PickBody option={option} />
        </label>
      ))}
    </div>
  )
}

export function PickedRow({ option }: { option: PickOption }) {
  return <div className="pm-pick"><div className="pm-pick-row"><PickBody option={option} /></div></div>
}

export const pickListCss = `
.pm-pick { display: flex; flex-direction: column; min-width: 0; border-radius: var(--dsw-radius-md, 12px); background: var(--pm-bg-block); }
.pm-pick-row { display: flex; align-items: flex-start; gap: 10px; min-width: 0; padding: 10px 12px; }
.pm-pick-row + .pm-pick-row { box-shadow: inset 0 .5px 0 var(--pm-line); }
.pm-pick-row--choice { cursor: pointer; }
.pm-pick-row input { flex: none; margin: 0; accent-color: var(--pm-text); transform: translateY(3px); }
.pm-pick-row input:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--pm-focus); outline-offset: 2px; }
.pm-pick-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.pm-pick-head { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); }
.pm-pick-name { min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
/* 名称完整显示，放不下折行 */
.pm-pick-name .pm-project { flex-wrap: wrap; }
.pm-pick-name .pm-project-name { white-space: normal; }
.pm-pick-count { flex: none; margin-left: auto; }
.pm-pick-line { font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-pick-badge { flex: none; display: inline-flex; }
/* 胶囊的底和这一块的灰底分不开，深一档 */
.pm-pick-badge .pm-chip--neutral { background: var(--pm-pressed); }
`
