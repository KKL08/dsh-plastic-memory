import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// 界面分两半：壳挂到 DeepSeek Harness 上（client/hosts/ 和入口 client/index.tsx），其余是内核，换宿主时照用。
// 内核的样式只写 --pm-*，指到宿主哪个变量、什么时候算暗色都由壳定（client/hosts/dsh/theme.ts）。
const CLIENT_DIR = join(import.meta.dirname, '../../../client')
const HOST_STYLE = /--ds[wh]?-|data-ds-dark-theme/

/** 内核的产品文件：client/ 下除去壳、测试和只给测试用的辅助文件（*.spec、*.fake、test-*）。 */
const isKernelProduct = (file: string) => /\.tsx?$/.test(file) && !file.startsWith('hosts/') && file !== 'index.tsx'
  && !/(\.(spec|fake)\.tsx?|(^|\/)test-[^/]+\.tsx?)$/.test(file)

/** 写了宿主变量或宿主暗色选择器的行。 */
const hostStyleLines = (file: string, source: string) => !isKernelProduct(file)
  ? []
  : source.split('\n').flatMap((line, i) => HOST_STYLE.test(line) ? [`${file}:${i + 1}`] : [])

const FILES = readdirSync(CLIENT_DIR, { recursive: true, encoding: 'utf8' }).map(file => file.replaceAll('\\', '/')).filter(isKernelProduct)

describe('界面内核的样式不认识宿主', () => {
  it('内核的产品文件里没有宿主的变量名和暗色选择器', () => {
    expect(FILES).toEqual(expect.arrayContaining(['MemoryPage.tsx', 'ui/theme.ts', 'library/LibraryTab.tsx']))
    expect(FILES.flatMap(file => hostStyleLines(file, readFileSync(join(CLIENT_DIR, file), 'utf8')))).toEqual([])
  })

  it('几种写法各报一行，自己的 --pm-* 不报；壳、入口、测试和测试辅助文件不报', () => {
    const source = [
      '.pm-a { color: var(--dsw-alias-label-primary); }',
      '.pm-a { padding: var(--dsh-frame-top-clearance, 0px); }',
      'body[data-ds-dark-theme] .pm-a { color: red; }',
      '.pm-a { transition: color .2s var(--ds-ease-in-out); }',
      '.pm-a { color: var(--pm-text); }',
    ].join('\n')
    expect(hostStyleLines('ui/Button.tsx', source)).toEqual(['ui/Button.tsx:1', 'ui/Button.tsx:2', 'ui/Button.tsx:3', 'ui/Button.tsx:4'])
    for (const file of ['hosts/dsh/theme.ts', 'index.tsx', 'ui/basics.spec.tsx', 'gateway.fake.ts', 'test-utils.tsx', 'pending/test-pending.tsx']) {
      expect(hostStyleLines(file, source)).toEqual([])
    }
  })
})
