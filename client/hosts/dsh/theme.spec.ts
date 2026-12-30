// 内核的样式只写 `--pm-*`，指到宿主哪个变量由 theme.ts 定。这里守两份样式合起来用时容易出错的几处。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SLOT_STYLES } from '../../styles.ts'
import { PM_STYLES } from '../../ui/PanelShell.tsx'
import { memoryToolRowCss } from './chat/MemoryToolRow.tsx'
import { HOST_SLOT_STYLES } from './styles.ts'
import { expandStyles } from './test-styles.ts'
import { dshThemeCss } from './theme.ts'

/** 各插槽用到的样式常量，每份一次，顺序同登记表。 */
const STYLES: Record<string, string> = {
  ...PM_STYLES, ...Object.assign({}, ...Object.values({ ...SLOT_STYLES, ...HOST_SLOT_STYLES })), memoryToolRowCss,
}
const ALL_CSS = dshThemeCss + Object.values(STYLES).join('')

describe('样式展开', () => {
  const css = `
    .pm-root { --pm-a: var(--host-a, 1px); --pm-b: var(--pm-a); color: var(--pm-b); }
    body[data-ds-dark-theme] .pm-root { --pm-a: 2px; }
    .pm-root[data-pm-accent='blue-whale'], body[data-ds-dark-theme] .pm-root[data-pm-accent='blue-whale'] { --pm-a: 3px; }
    .pm-x, .pm-y { margin: calc(var(--pm-b) + var(--pm-lift, 0px)); }
    @media print { .pm-x { gap: var(--pm-a); } }`

  it('挑出这种外观下生效的规则，令牌代到底；组件自己设的变量原样留着', () => {
    expect(expandStyles(css, { dark: false, accent: 'ella' })).toEqual({
      tokens: { '--pm-a': 'var(--host-a, 1px)', '--pm-b': 'var(--host-a, 1px)' },
      perElement: [],
      rules: [
        { at: [], selector: '.pm-root', decls: ['color: var(--host-a, 1px)'] },
        { at: [], selector: '.pm-x', decls: ['margin: calc(var(--host-a, 1px) + var(--pm-lift, 0px))'] },
        { at: [], selector: '.pm-y', decls: ['margin: calc(var(--host-a, 1px) + var(--pm-lift, 0px))'] },
        { at: ['@media print'], selector: '.pm-x', decls: ['gap: var(--host-a, 1px)'] },
      ],
    })
    const dark = expandStyles(css, { dark: true, accent: 'ella' })
    expect(dark.tokens['--pm-b']).toBe('2px')
    expect(dark.rules.filter(rule => rule.selector === '.pm-x').map(rule => rule.decls)).toEqual([['margin: calc(2px + var(--pm-lift, 0px))'], ['gap: 2px']])
    expect(expandStyles(css, { dark: true, accent: 'blue-whale' }).tokens['--pm-b']).toBe('3px')
  })
})

describe('映射表加内核样式', () => {
  it('投影在每个元素上重新取值，描边色接回宿主：写在上层再继承，拿到的是按上层描边色算好的投影', () => {
    const { tokens, perElement } = expandStyles(dshThemeCss, { dark: false, accent: 'ella' })
    const shadows = Object.keys(tokens).filter(name => /var\(--dsw-elevation-(?!stroke)/.test(tokens[name]!))
    expect(shadows).toHaveLength(3)
    // 描边色的默认值只写在根上：也写在每个元素上的话，和改描边色的那条规则同权重，谁生效要看先后
    expect([...perElement].sort()).toEqual(shadows.sort())
    expect(dshThemeCss).toContain('--dsw-elevation-stroke-color: var(--pm-shadow-stroke);')
    expect(tokens['--pm-shadow-stroke']).toBe('var(--dsw-elevation-stroke-color)')
  })

  it('壳挂的每个插槽根都带上映射表', () => {
    const roots = readdirSync(import.meta.dirname, { recursive: true, encoding: 'utf8' })
      .filter(file => file.endsWith('.tsx') && !/\.spec\.tsx$/.test(file))
      .flatMap(file => readFileSync(join(import.meta.dirname, file), 'utf8').match(/<PanelShell\b[^>]*>/g) ?? [])
    expect(roots).toHaveLength(7)
    expect(roots.filter(root => !root.includes('hostCss={dshThemeCss}'))).toEqual([])
  })

  it('页面和挂到 body 的弹层用同一份映射：内核用这些令牌时不另写缺省值', () => {
    const mapped = [...dshThemeCss.matchAll(/(--pm-[\w-]+):/g)].map(m => m[1]!)
    expect(mapped).toEqual(expect.arrayContaining(['--pm-page-top', '--pm-dialog-top', '--pm-dialog-mask-top']))
    const withFallback = [...ALL_CSS.matchAll(/var\((--pm-[\w-]+)\s*,/g)].map(m => m[1]!)
    expect(withFallback.filter(name => mapped.includes(name))).toEqual([])
  })
})
