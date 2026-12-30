/**
 * 冲突裁决（DESIGN.md「Conflict Ruling」）：琥珀圆点 + 标题，A / B 字母标记（不套圆、不加底）+ 各自的记忆卡。
 * 横向冲突 A、B 下面的整块由调用方给（footer）：记忆页是处理卡的建议块、说明行和按钮行（pending/cards.tsx HorizontalActions），
 * 右侧栏是建议结论一行和「采纳建议」或去记忆页的入口（hosts/dsh/sidebar/SidebarTab.tsx）。
 * - 宽版（记忆页）：A、B 各一张描边卡并排、等高，栏头是字母和推荐标签（badgeOf），卡里只放记忆；
 * - 窄版（右侧栏）：A、B 上下排，字母在左，标签跟在原文末尾。
 * 记忆和基线（AGENTS.md / CLAUDE.md）冲突用 VerticalConflictRuling：标题下一句说明指令文件会不会被改（baselineNote，缺省是不会改、处理只针对这条记忆）。
 * 宽版给了指令文件那一句（baseline）时排成 A / B 两栏，B 是那一句；没给（旧视图）时只有一张记忆卡，下面一行写出处。
 * 下面的整块同样由调用方给（记忆页是同一张处理卡，右侧栏是建议结论一行和「采纳建议」或去记忆页的入口）。
 */
import { useContext, useRef, type ReactNode } from 'react'
import type { BaselineLine, MemoryCard as MemoryCardData } from '../../src/gui/contract.ts'
import { useT } from '../i18n.tsx'
import { MemoryCard, scrollRegionOf, useScrollOverflow } from './MemoryCard.tsx'
import { StatusMarker, TIER_MARKER, TierLevel } from './StatusMarker.tsx'

/** 两版共用的参数。 */
interface RulingSharedProps {
  layout: 'wide' | 'narrow'
  now: number
  /** 缺省各自的默认标题；记忆页用条目标题。 */
  title?: ReactNode
  typeLabel?: (type: string) => string
  hideScope?: boolean
  /** 记忆在别的项目里时的项目名（见 MemoryCard 的 projectName）。 */
  projectName?: (memory: MemoryCardData) => string | undefined
  /** 标题后面的附加内容（记忆页「全部」里的范围胶囊）。 */
  headExtra?: ReactNode
  /** 视图标出有一方这次没读到（不是被删）：缺的那一方写重新体检后再处理。 */
  isMemberUnlocated?: boolean
  /** 记忆卡信息行末尾的小控件（记忆页的「打开文件」图标按钮）；缺省不画。 */
  metaEndOf?: (memory: MemoryCardData) => ReactNode
  /** 标题行右上角（记忆页的叉）；右侧栏不传，标题行照旧。 */
  aside?: ReactNode
}

export interface ConflictRulingProps extends RulingSharedProps {
  left: MemoryCardData | null
  right: MemoryCardData | null
  /** 一句默认行为（「决定之前，agent 按 A 来做。」），在标题下。 */
  note?: string | undefined
  /** note 下面再一行次文字（「重要、等你定」的条目摘要）；缺省不画。 */
  detail?: ReactNode
  /** 跟在某一方原文末尾的标注（「较新」）；缺省不标。 */
  badgeOf?: (memory: MemoryCardData) => ReactNode
  /** A、B 下面的整块：建议、说明和动作。 */
  footer: ReactNode
}

export function ConflictRuling(props: ConflictRulingProps) {
  const t = useT()
  const side = (letter: 'A' | 'B', memory: MemoryCardData | null) => {
    const badge = memory === null ? undefined : props.badgeOf?.(memory)
    return props.layout === 'wide'
      ? <RulingSide letter={letter} label={t('conflict.side', { side: letter })} badge={badge}><RulingMemory {...props} memory={memory} /></RulingSide>
      : (
        <section className="pm-conflict-side" aria-label={t('conflict.side', { side: letter })}>
          <span className="pm-ab" aria-hidden="true">{letter}</span>
          <div className="pm-conflict-body"><RulingMemory {...props} memory={memory} badge={badge} /></div>
        </section>
      )
  }
  return (
    <RulingShell {...props} title={props.title ?? t('conflict.title')}>
      <div className="pm-conflict-sides">
        {side('A', props.left)}
        {side('B', props.right)}
      </div>
    </RulingShell>
  )
}

export interface VerticalConflictRulingProps extends RulingSharedProps {
  memory: MemoryCardData | null
  /** 基线出处（「AGENTS.md：包管理」）。 */
  baselineRef: string
  /** 指令文件那一句（服务端拆好的）：宽版给了就排成 A / B 两栏。 */
  baseline?: BaselineLine | undefined
  /** B 栏信息行末尾的小控件（记忆页打开指令文件的图标按钮）。 */
  baselineEnd?: ReactNode
  /** 记忆卡下面的整块：建议、说明和动作。 */
  footer: ReactNode
  /** 标题下那一句：要应用的是改指令文件里一句的建议或方案时由卡片给；缺省是不会改指令文件。 */
  baselineNote?: string | undefined
}

/** 记忆和基线冲突：结构同上，只有一张记忆卡。 */
export function VerticalConflictRuling(props: VerticalConflictRulingProps) {
  const t = useT()
  return (
    <RulingShell {...props} title={props.title ?? t('conflict.vertical.title')} note={props.baselineNote ?? t('conflict.vertical.baseline')}>
      {props.layout === 'wide' && props.baseline !== undefined
        ? (
          <div className="pm-conflict-sides">
            <RulingSide letter="A" label={t('conflict.side', { side: 'A' })}><RulingMemory {...props} /></RulingSide>
            <BaselineSide line={props.baseline} end={props.baselineEnd} />
          </div>
        )
        : (
          <div className="pm-conflict-single">
            <RulingMemory {...props} />
            <p className="pm-conflict-baseline">{t('conflict.vertical.baselineRef', { ref: props.baselineRef })}</p>
          </div>
        )}
    </RulingShell>
  )
}

/**
 * 两版共用的外壳：标题行、标题下一句（可再跟一行 detail）、各自的记忆区，下面是调用方给的 footer。
 * 标题前的图标按待处理的档（TierLevel）画；不在待处理列表里（右侧栏）时是琥珀圆点。
 */
function RulingShell({ layout, title, headExtra, aside, note, detail, footer, children }: RulingSharedProps & {
  note?: string | undefined
  detail?: ReactNode
  footer: ReactNode
  children: ReactNode
}) {
  const level = useContext(TierLevel)
  return (
    <article className={`pm-conflict pm-conflict--${layout}`}>
      <header className="pm-conflict-head">
        <span className="pm-conflict-mark"><StatusMarker kind={level === undefined ? 'pending' : TIER_MARKER[level]} /></span>
        <h3 className="pm-conflict-title">{title}</h3>
        {headExtra}
        {aside !== undefined ? <div className="pm-conflict-aside">{aside}</div> : null}
      </header>
      {note !== undefined ? <p className="pm-conflict-note">{note}</p> : null}
      {detail !== undefined ? <p className="pm-conflict-note">{detail}</p> : null}
      {children}
      <div className="pm-conflict-footer">{footer}</div>
    </article>
  )
}

/** 宽版的一栏：描边卡，栏头是字母（三条以上不带）和推荐标签，下面是这一栏的正文。 */
export function RulingSide({ letter, label, badge, children }: { letter?: 'A' | 'B' | undefined; label: string; badge?: ReactNode; children: ReactNode }) {
  return (
    <section className="pm-conflict-side pm-unified-box" aria-label={label}>
      {letter !== undefined || badge !== undefined
        ? <div className="pm-unified-head">{letter !== undefined ? <span className="pm-ab" aria-hidden="true">{letter}</span> : null}{badge}</div>
        : null}
      <div className="pm-conflict-body">{children}</div>
    </section>
  )
}

/**
 * 指令文件那一栏（B）：栏头「指令文件」，正文是那一句原文（体检截断过的照原样），信息行是文件名，末尾 end（打开那个文件）。
 * 正文同记忆卡的描边版：封顶约 12 行，超出在栏内滚。
 */
export function BaselineSide({ line, end }: { line: BaselineLine; end?: ReactNode }) {
  const t = useT()
  const textRef = useRef<HTMLParagraphElement>(null)
  const overflow = useScrollOverflow(textRef, true, line.text)
  return (
    // 栏的读屏名已经是「指令文件」，栏头那几个字只给眼睛看
    <RulingSide letter="B" label={t('conflict.baselineSide')} badge={<span className="pm-unified-label" aria-hidden="true">{t('conflict.baselineSide')}</span>}>
      <div className="pm-mc">
        <p
          ref={textRef}
          className={overflow.isMore ? 'pm-mc-text pm-mc-text--scroll pm-mc-text--more' : 'pm-mc-text pm-mc-text--scroll'}
          {...(overflow.isOver ? scrollRegionOf(t('memory.scrollText', { name: line.file !== '' ? line.file : t('conflict.baselineSide') })) : {})}
        >
          {line.text}
        </p>
        <div className="pm-mc-metarow">
          <div className="pm-mc-meta">{line.file !== '' ? <span className="pm-mc-item">{line.file}</span> : null}</div>
          {end !== undefined ? <span className="pm-mc-end">{end}</span> : null}
        </div>
      </div>
    </RulingSide>
  )
}

/** 一方的记忆卡；定位不到时一句说明（这次没读到和找不到了分开说）。 */
function RulingMemory({ layout, memory, now, typeLabel, hideScope, projectName, badge, isMemberUnlocated, metaEndOf }: RulingSharedProps & { memory: MemoryCardData | null; badge?: ReactNode }) {
  const t = useT()
  return memory === null
    ? <p className="pm-conflict-missing">{t(isMemberUnlocated === true ? 'conflict.unread' : 'conflict.missing')}</p>
    : <MemoryCard memory={memory} now={now} typeLabel={typeLabel?.(memory.type)} hideScope={hideScope} projectName={projectName?.(memory)} scrollable={layout === 'wide'} badge={badge} metaEnd={metaEndOf?.(memory)} />
}

export const conflictRulingCss = `
.pm-conflict { padding-bottom: 18px; }
.pm-conflict-head { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
/* 记忆页（宽版）的标记列和处理视图其他卡片一样 14px，标题和下面各段都从 22px 起；侧栏窄版不变 */
.pm-conflict-mark { display: inline-flex; }
.pm-conflict--wide .pm-conflict-mark { justify-content: center; flex: 0 0 14px; }
.pm-conflict--wide .pm-conflict-note { margin-left: 22px; }
/* 右上角的叉：占一个 24px 的位，展开的字压在标题行上（同待处理卡的 .pm-pending-aside）；标题折成两行时仍在右上角 */
.pm-conflict-aside { position: relative; flex: 0 0 24px; align-self: flex-start; height: 24px; margin-left: auto; }
/* 标题是模型写的摘要，可能带长函数名、路径：允许在任意处折行，不把右边的胶囊挤出去 */
.pm-conflict-title { margin: 0; min-width: 0; overflow-wrap: anywhere; font-size: 14px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-conflict-note { margin: -6px 0 12px 16px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-conflict-note .pm-link { font-size: 12px; }
.pm-conflict-sides { display: flex; flex-direction: column; gap: 12px; }
.pm-conflict--wide .pm-conflict-sides { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; padding-left: 22px; }
.pm-conflict-side { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.pm-conflict-body { display: flex; flex-direction: column; gap: 10px; flex: 1; min-width: 0; }
.pm-conflict-missing { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-ab {
  flex-shrink: 0; min-width: 10px;
  font-size: 13px; font-weight: 600; line-height: 22px; color: var(--pm-text-2);
}
.pm-conflict--wide .pm-conflict-side { padding: 12px 14px; border: .5px solid var(--pm-line-card); border-radius: var(--pm-radius-lg); }
/* A / B 改成上下排：记忆页窄屏（pm-page 720px 以下），或主区（pm-main，不含左栏）内容宽 640px 以下 */
@container pm-page (max-width: 720px) { .pm-conflict--wide .pm-conflict-sides { grid-template-columns: minmax(0, 1fr); } }
@container pm-main (max-width: 640px) { .pm-conflict--wide .pm-conflict-sides { grid-template-columns: minmax(0, 1fr); } }
.pm-conflict-single { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.pm-conflict--wide .pm-conflict-single { margin-left: 22px; padding: 12px 14px; border: .5px solid var(--pm-line-card); border-radius: var(--pm-radius-lg); }
.pm-conflict-baseline { margin: 0; padding-left: 14px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-conflict-footer { display: flex; flex-direction: column; gap: 12px; margin-top: 12px; }
.pm-conflict--wide .pm-conflict-footer { padding-left: 22px; }
/* footer 里的按钮行（采纳建议、三个候选项）靠左，采纳在前 */
.pm-conflict-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
/* 原位确认的问句可以换行（中英文都可能长过一行）；确认、取消两个链接成组，放不下时一起换到下一行 */
.pm-conflict-actions .pm-soft-confirm { flex: 0 1 auto; flex-wrap: wrap; min-width: 0; row-gap: 2px; white-space: normal; }
.pm-conflict-actions .pm-soft-confirm-links { flex: none; white-space: nowrap; }
`
