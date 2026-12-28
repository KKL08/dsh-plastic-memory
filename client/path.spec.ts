import { expect, it } from 'vitest'
import { shortFolder } from './path.ts'

// 拆开写：源码里不出现完整的本机路径
const MAC_HOME = ['', 'Users', 'someone']

it.each([
  ['/home/someone/work/app', '~/work/app'],
  [[...MAC_HOME, 'work', 'app'].join('/'), '~/work/app'],
  ['C:\\Users\\someone\\work\\app', '~\\work\\app'],
  [['C:', ...MAC_HOME.slice(1)].join('/'), '~'],
  ['/data/home/someone/app', '/data/home/someone/app'],
  ['D:/data/a', 'D:/data/a'],
])('文件夹给人看：%s 写成 %s，不在家目录里的原样写', (path, text) => {
  expect(shortFolder(path)).toBe(text)
})
