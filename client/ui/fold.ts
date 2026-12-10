/**
 * 文字折叠按钮（`.pm-dreams-fold`）：12px 次文字色的一行字，字后 12px 向下箭头（宿主图标 chevronDownMedium），
 * 展开时箭头转 180°。记忆页的梦境报告、草稿卡（「对照原文」「看改前改后」）和设置页的「高级」都用它，
 * 所以放在每个插槽根都带的公共样式里。按钮本身带 aria-expanded，箭头方向跟着它转。
 */
export const foldCss = `
.pm-dreams-fold {
  align-self: flex-start; display: inline-flex; align-items: center; gap: 2px; padding: 0; border: 0; background: none;
  font: inherit; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); cursor: pointer;
}
.pm-dreams-fold:hover { color: var(--pm-text); }
.pm-dreams-fold svg { transition: transform 120ms ease; }
.pm-dreams-fold[aria-expanded='true'] svg { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { .pm-dreams-fold svg { transition: none; } }
`
