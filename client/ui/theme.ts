/**
 * 主题令牌（DESIGN.md「The Borrowed Palette Rule」）：组件的颜色、圆角、投影一律写 `--pm-*`，这里定义内核自带的取值和令牌之间的关系。
 * 指到宿主哪个变量、什么时候算暗色由壳定（DeepSeek Harness 的在 hosts/dsh/theme.ts），这里不写宿主的变量和选择器。
 * 银藤三档是唯一的颜色字面量。亮暗取值不同的令牌在 `schemeTokens`：亮的直接写在 `.pm-root` 上，暗的由壳套上自己的暗色选择器。
 * 待处理的卡片另有三个变量：卡底、卡片边缘、卡里建议块的浅底。暗色下卡底比模块灰块亮一档（由壳指定）、不用投影，
 * 建议块换成亮一档的银藤（通用的暗色浅底在亮卡上太暗）。亮色卡边的细线和暗色建议块没有对应的宿主令牌，
 * 是银藤之外仅有的两处字面量（决策卡的有意例外）。
 * 时间线旧版本的浅底（--pm-accent-faint）和未核实的斜纹色（--pm-accent-hatch）由主题色和面板底混出：
 * 主题色、暗色都在 .pm-root 这一层换，同一层算出的混色跟着换。
 */

/** 亮暗取值不同的令牌。 */
export const schemeTokens = {
  light: {
    '--pm-accent': '#887FA8',
    '--pm-accent-tint': '#F2F0F9',
    '--pm-accent-soft': '#BFB9D4',
    '--pm-card-edge': '0 0 0 .5px rgba(0, 0, 0, .14), 0 1px 3px var(--pm-line)',
    '--pm-card-tint': 'var(--pm-accent-tint)',
    '--pm-tile-stroke': 'var(--pm-line)',
    '--pm-bg-readonly': 'var(--pm-bg-block)',
  },
  dark: {
    '--pm-accent': '#B0A8CB',
    '--pm-accent-tint': '#27252C',
    '--pm-accent-soft': '#645F77',
    '--pm-card-edge': '0 0 0 .5px var(--pm-line-card)',
    '--pm-card-tint': '#383544',
    // 暗色下柔光几乎看不见，小卡靠描边分开：对齐宿主浮层面的做法，描边深一级
    '--pm-tile-stroke': 'var(--pm-line-card)',
    // 暗色下可编辑框的底和模块灰块同色，只读框改用比弹层底更深一档的面板底
    '--pm-bg-readonly': 'var(--pm-bg)',
  },
}

/** 写成样式声明，一行一条。 */
export const declarations = (tokens: Record<string, string>) => Object.entries(tokens).map(([name, value]) => `  ${name}: ${value};`).join('\n')

export const themeCss = `
.pm-root {
${declarations(schemeTokens.light)}
  --pm-card: var(--pm-bg-raised);
  --pm-line-soft: color-mix(in srgb, var(--pm-line) 80%, transparent);
  --pm-accent-faint: color-mix(in srgb, var(--pm-accent) 15%, var(--pm-bg));
  --pm-accent-hatch: color-mix(in srgb, var(--pm-accent) 50%, var(--pm-bg));
  color: var(--pm-text);
  font-size: 13px;
  line-height: 1.55;
}
.pm-root *, .pm-root *::before, .pm-root *::after { box-sizing: border-box; }
.pm-root :is(button, a[href], input[type='checkbox'], [role='option'], [tabindex]):focus-visible {
  outline: var(--pm-focus-width) solid var(--pm-focus);
  outline-offset: 2px;
}
.pm-link { padding: 0; border: 0; background: none; font: inherit; font-weight: 600; color: var(--pm-text); text-decoration: none; cursor: pointer; }
.pm-link:hover { text-decoration: underline; }
/* 退一步的链接：次文字色、常规字重，悬停换正文色、不加下划线（「取消」「详情」「改前 / 改后」这类） */
.pm-link--muted { font-weight: 400; color: var(--pm-text-2); }
.pm-link--muted:hover { color: var(--pm-text); text-decoration: none; }
.pm-sep { font-style: normal; color: var(--pm-caption); margin: 0 6px; }
.pm-sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}
`
