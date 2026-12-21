import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { isolationRoot } from './home-guard.ts'
import { removeTree } from './helpers/remove-tree.ts'

// 挂整个插件的用例会在 DSH_HOME 下建本机状态目录：每个测试文件在本轮隔离根里另开一个，文件之间互不干扰。
// 要测「没设 DSH_HOME」的用例自己 vi.stubEnv 成 undefined（只算路径，不落盘）。
const home = mkdtempSync(join(isolationRoot(), 'dsh-'))
process.env.DSH_HOME = home
afterAll(() => { removeTree(home) })
