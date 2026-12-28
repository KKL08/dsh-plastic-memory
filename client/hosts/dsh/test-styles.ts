/**
 * 测试用：把一份样式表按某种外观（亮暗、主题色）展开——挑出这种外观下生效的规则，`.pm-root` 上的 `--pm-*` 代回成最终的值。
 * 内核的样式只写 `--pm-*`，要断言最后取到宿主哪个变量，就把映射表和它拼起来展开。
 */
export interface Look { dark: boolean; accent: 'ella' | 'blue-whale' }

export interface ExpandedStyles {
  /** `.pm-root` 上的 `--pm-*`，已经代到底。 */
  tokens: Record<string, string>
  /** 逐个元素重新声明的 `--pm-*`（`.pm-root *`）。 */
  perElement: string[]
  /** 自定义属性以外的声明，按规则先后排；at 是外层的 @media、@container、@keyframes。 */
  rules: { at: string[]; selector: string; decls: string[] }[]
}

const DARK = 'body[data-ds-dark-theme] '
const ROOT = /^\.pm-root(?:\[data-pm-accent='([\w-]+)'\])?$/

const squash = (text: string) => text.replace(/\s+/g, ' ').trim()

/** 按顶层的分隔符切开，括号里的不算。 */
function splitTop(text: string, separator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(' || text[i] === '[') depth++
    else if (text[i] === ')' || text[i] === ']') depth--
    else if (depth === 0 && text[i] === separator) { parts.push(text.slice(start, i)); start = i + 1 }
  }
  return [...parts, text.slice(start)].map(squash).filter(part => part !== '')
}

interface RawRule { at: string[]; selector: string; decls: [name: string, value: string][] }

function parse(css: string, at: string[] = []): RawRule[] {
  const rules: RawRule[] = []
  let rest = css.replace(/\/\*[\s\S]*?\*\//g, '')
  for (let open = rest.indexOf('{'); open !== -1; open = rest.indexOf('{')) {
    let end = open + 1
    for (let depth = 1; depth > 0; end++) {
      if (end >= rest.length) throw new Error(`花括号没有配对：${rest.slice(0, 80)}`)
      if (rest[end] === '{') depth++
      else if (rest[end] === '}') depth--
    }
    const prelude = squash(rest.slice(0, open))
    const body = rest.slice(open + 1, end - 1)
    if (prelude.startsWith('@')) rules.push(...parse(body, [...at, prelude]))
    else {
      const decls = splitTop(body, ';').map((decl): [string, string] => {
        const colon = decl.indexOf(':')
        return [decl.slice(0, colon).trim(), decl.slice(colon + 1).trim()]
      })
      for (const selector of splitTop(prelude, ',')) rules.push({ at, selector, decls })
    }
    rest = rest.slice(end)
  }
  return rules
}

/** 把值里认得的 `var(--pm-*)` 代成令牌的值；认不得的（组件自己量出来的偏移之类）原样留着。 */
function substitute(value: string, tokens: ReadonlyMap<string, string>): string {
  return value.replace(/var\((--pm-[\w-]+)\)/g, (use, name: string) => {
    const token = tokens.get(name)
    return token === undefined ? use : substitute(token, tokens)
  })
}

export function expandStyles(css: string, look: Look): ExpandedStyles {
  // 这种外观下生效的规则，选择器去掉暗色和主题色的限定
  const active = parse(css).flatMap(({ at, selector, decls }) => {
    const isDark = selector.startsWith(DARK)
    if (isDark && !look.dark) return []
    const bare = isDark ? selector.slice(DARK.length) : selector
    const accent = ROOT.exec(bare)?.[1]
    if (accent !== undefined && accent !== look.accent) return []
    // 同是 .pm-root 的几条按权重排先后：主题色多一个属性，暗色再多一个属性和一个标签
    return [{ at, selector: accent === undefined ? bare : '.pm-root', decls, weight: (isDark ? 11 : 0) + (accent === undefined ? 0 : 10) }]
  })

  const declared = new Map<string, string>()
  for (const { decls } of active.filter(rule => rule.selector === '.pm-root').sort((a, b) => a.weight - b.weight)) {
    for (const [name, value] of decls) if (name.startsWith('--pm-')) declared.set(name, value)
  }
  return {
    tokens: Object.fromEntries([...declared].map(([name, value]) => [name, substitute(value, declared)])),
    perElement: active.filter(rule => rule.selector === '.pm-root *').flatMap(rule => rule.decls.map(([name]) => name)).filter(name => name.startsWith('--pm-')),
    rules: active
      .map(({ at, selector, decls }) => ({ at, selector, decls: decls.filter(([name]) => !name.startsWith('--')).map(([name, value]) => `${name}: ${substitute(value, declared)}`) }))
      .filter(rule => rule.decls.length > 0),
  }
}
