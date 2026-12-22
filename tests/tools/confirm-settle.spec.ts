import { registerSettleTests } from '../helpers/confirm-executor.ts'

// 用例在 tests/helpers/confirm-executor.ts。这个入口留着，是因为它在 vitest.config.ts 的无 SQLite 名单里，两个测试项目都要跑它。
registerSettleTests()
