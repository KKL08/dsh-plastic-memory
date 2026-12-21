import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// client 项目（jsdom）同样拿到根配置 globalSetup 设的那组家目录变量：组件测试也不会写进真实家目录。
// 期望值照隔离根的布局逐项写出来（tests/home-guard.ts 的 isolatedEnv）；client/ 不 import 目录外的模块。
describe('client 项目的家目录隔离', () => {
  it('家目录那组变量都是本轮隔离根里的目录，os.homedir() 跟着指进去', () => {
    const root = process.env.PM_TEST_ISOLATION_ROOT
    expect(root).toBeDefined()
    const home = join(root!, 'home')
    expect({
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      CFFIXED_USER_HOME: process.env.CFFIXED_USER_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      DSH_AGENTS_HOME: process.env.DSH_AGENTS_HOME,
      DSH_HOME: process.env.DSH_HOME,
    }).toEqual({
      HOME: home,
      USERPROFILE: home,
      CFFIXED_USER_HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      DSH_AGENTS_HOME: join(root!, 'agents'),
      DSH_HOME: join(root!, 'dsh'),
    })
    expect(homedir()).toBe(home)
  })
})
