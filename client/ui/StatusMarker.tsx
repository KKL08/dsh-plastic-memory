/**
 * 状态标记（DESIGN.md「Status Marker」）：琥珀圆点 = 等你决定（待处理的需处理一档）；红色小三角 = 有密钥（换形状照顾色弱；待处理的严重一档也用它）；
 * 空心圈 = 待处理的建议关注一档（不用绿：绿表示良好、已处理）；
 * 绿色小圆点 = 运行中 / 良好；标注灰圆点 = 处理视图里已处理的条目；红色小圆点只给分数「有问题」那一档（分数旁的分档圆点：良好绿、需要留意琥珀、有问题红）。琥珀对白底只有 2.15:1，所以调用方要在同一行写清状态文字；
 * 传 label 时标记自己也带无障碍名称，不传则只是装饰。左栏图标上的抠洞版本在 MemoryIcon.tsx。
 */
export type MarkerKind = 'pending' | 'secret' | 'notice' | 'ok' | 'error' | 'done'

export function StatusMarker({ kind, label }: { kind: MarkerKind; label?: string }) {
  const a11y = label === undefined ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label }
  if (kind === 'secret') {
    return (
      <svg className="pm-marker" data-pm-marker={kind} width={14} height={14} viewBox="0 0 14 14" {...a11y}>
        <path d="M7 1.4 13.2 12.4H.8Z" fill="var(--pm-error)" stroke="var(--pm-error)" strokeWidth="1.2" strokeLinejoin="round" />
        <path d="M7 5.2v3.4M7 10.4v.1" stroke="var(--pm-on-error)" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    )
  }
  return <span className={`pm-marker pm-marker--dot pm-marker--${kind}`} data-pm-marker={kind} {...a11y} />
}

export const statusMarkerCss = `
.pm-marker { display: inline-block; flex-shrink: 0; vertical-align: middle; }
.pm-marker--dot { width: 8px; height: 8px; border-radius: 999px; }
.pm-marker--pending { background: var(--pm-warn); }
.pm-marker--ok { background: var(--pm-success); }
.pm-marker--error { background: var(--pm-error); }
.pm-marker--done { background: var(--pm-caption); }
/* 空心圈：描边画在 8px 之内，和实心圆点一样大 */
.pm-marker--notice { box-sizing: border-box; border: 1.5px solid var(--pm-text-2); }
`
