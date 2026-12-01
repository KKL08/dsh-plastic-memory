import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { en, zh } from '../client/locales.ts'

// 两个动作改了名：「并成版本」改叫「新的替换旧的」，「确实不冲突」改叫「都保留，不算冲突」。
// 界面文案、工具返回的说法和面向用户的文档里不再出现旧名。

const OLD_NAMES = [
  '并成版本', '确实不冲突',
  'Merge as versions', 'Merged as versions', 'merged as an earlier version', 'Merge two memories as versions', 'merge them as versions', 'Not a conflict',
]
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const hitsIn = (text: string) => OLD_NAMES.filter(name => text.includes(name))

describe('冲突动作的旧名', () => {
  it('中英文界面文案里没有旧名', () => {
    for (const table of [zh, en]) {
      const hits = Object.entries(table).filter(([, value]) => hitsIn(value).length > 0).map(([key]) => key)
      expect(hits).toEqual([])
    }
  })

  it('裁决工具的代码里，注释以外没有旧名（返回给助手的说法都在这里）', () => {
    const code = read('src/tools/confirm.ts').split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n')
    expect(hitsIn(code)).toEqual([])
  })

  it('CHANGELOG 未发布一段、配置说明里没有旧名', () => {
    const changelog = read('CHANGELOG.md')
    const unreleased = changelog.slice(changelog.indexOf('## [Unreleased]'), changelog.indexOf('\n## [', changelog.indexOf('## [Unreleased]') + 1))
    expect(unreleased.length).toBeGreaterThan(100)
    expect(hitsIn(unreleased)).toEqual([])
    expect(hitsIn(read('guide/configuration.md'))).toEqual([])
  })
})
