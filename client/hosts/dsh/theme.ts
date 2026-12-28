/**
 * 内核的 `--pm-*` 在 DeepSeek Harness 里指到哪个宿主变量，以及什么时候算暗色。随每个插槽根的 `<style>` 一起出，排在内核样式之前。
 * 借来的颜色宿主已经按亮暗换好，暗色只换内核给的那一组，再加壳自己指定的卡底（`--pm-card`）；宿主 10 款皮肤都通过覆盖 `--dsw-alias-*` 生效，这里自动跟随。
 * 弹层一律挂到 `document.body`、自己带 `.pm-root`，和页面用的是同一份映射。宿主把顶部留空声明在 html 上、按窗口形态换值，缺省值只写在这里。
 * 投影要在每个元素上重新取值：宿主也是逐元素声明的，为的是元素改了描边色投影就跟着变；只写在 `.pm-root` 上，下面继承到的是已经算好的值。
 * 描边色反过来接回宿主：`.pm-root` 的后代改 `--pm-shadow-stroke`，宿主算投影时读得到，写在 `.pm-root` 自己身上不生效。默认值只写在 `.pm-root` 上，不和内核改描边色的规则争先后。
 * `.pm-root` 不能套 `.pm-root`：里层根上这两个描边色变量互相引用，它的子元素会没有投影。
 * 大肥鱼主题色把银藤三档换成宿主品牌蓝：亮暗由宿主令牌自己换，选择器带上暗色那条以压过银藤暗色；卡里的建议块沿用它自己的浅底。
 */
import { declarations, schemeTokens } from '../../ui/theme.ts'

export const dshThemeCss = `
.pm-root {
  --pm-text: var(--dsw-alias-label-primary);
  --pm-text-2: var(--dsw-alias-label-secondary);
  --pm-text-3: var(--dsw-alias-label-tertiary);
  --pm-caption: var(--dsw-alias-label-caption);
  --pm-bg: var(--dsw-alias-bg-layer-1);
  --pm-bg-page: var(--dsw-alias-bg-base);
  --pm-bg-raised: var(--dsw-alias-bg-layer-3);
  --pm-bg-block: var(--dsw-alias-bg-module-platform);
  --pm-bg-dialog: var(--dsw-alias-bg-layer-2);
  --pm-line: var(--dsw-alias-border-l2);
  --pm-line-card: var(--dsw-alias-border-l3);
  --pm-line-input: var(--dsw-alias-border-l4);
  --pm-line-input-focus: var(--dsw-alias-state-business-primary);
  --pm-line-selected: var(--dsw-static-neutral-bluish-400);
  --pm-line-tile-foot: var(--dsw-alias-border-l2-darkmode-thin);
  --pm-hover: var(--dsw-alias-interactive-bg-hover);
  --pm-pressed: var(--dsw-alias-interactive-bg-active);
  --pm-track: var(--dsw-alias-interactive-bg-hover);
  --pm-warn: var(--dsw-alias-state-warn-primary);
  --pm-error: var(--dsw-alias-state-error-primary);
  --pm-success: var(--dsw-alias-state-success-primary);
  --pm-on-error: var(--dsw-static-neutral-bluish-00);
  --pm-focus: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  --pm-focus-width: var(--dsw-focus-ring-width, 2px);
  --pm-switch-on: var(--dsw-alias-brand-primary);
  --pm-switch-thumb: var(--dsw-alias-switch-thumb);
  --pm-switch-thumb-on: var(--dsw-alias-label-primary-foreground);
  --pm-mask: var(--dsw-alias-bg-mask-1);
  --pm-mask-filter: var(--dsw-mask-blur);
  --pm-radius-sm: var(--dsw-radius-sm, 8px);
  --pm-radius-md: var(--dsw-radius-md, 12px);
  --pm-radius-lg: var(--dsw-radius-lg, 16px);
  --pm-radius-dialog: var(--dsw-radius-panel, 20px);
  --pm-font-mono: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  --pm-content-size: var(--dsh-content-font-size, 14px);
  --pm-page-top: var(--dsh-frame-top-clearance, 0px);
  --pm-dialog-top: var(--dsh-frame-overlay-top, 24px);
  --pm-dialog-mask-top: var(--dsh-frame-chrome-top, 0px);
  --pm-shadow-stroke: var(--dsw-elevation-stroke-color);
}
.pm-root, .pm-root * {
  --pm-shadow-raised: var(--dsw-elevation-soft);
  --pm-shadow-popup: var(--dsw-elevation-panel);
  --pm-shadow-dialog: var(--dsw-elevation-prominent);
}
.pm-root * { --dsw-elevation-stroke-color: var(--pm-shadow-stroke); }
body[data-ds-dark-theme] .pm-root {
${declarations(schemeTokens.dark)}
  --pm-card: var(--dsw-static-neutral-bluish-750);
}
.pm-root[data-pm-accent='blue-whale'],
body[data-ds-dark-theme] .pm-root[data-pm-accent='blue-whale'] {
  --pm-accent: var(--dsw-alias-state-business-primary);
  --pm-accent-tint: var(--dsw-alias-state-business-tertiary);
  --pm-accent-soft: color-mix(in srgb, var(--dsw-alias-state-business-primary) 50%, var(--pm-bg));
  --pm-card-tint: var(--pm-accent-tint);
}
`
