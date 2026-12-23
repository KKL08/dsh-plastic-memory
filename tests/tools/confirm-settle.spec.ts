import { registerSettleTests } from '../helpers/confirm-executor.ts'

// 真实目录下裁决怎么落账；内存表上的确认和裁决在 tool-confirm.spec.ts。
registerSettleTests()
