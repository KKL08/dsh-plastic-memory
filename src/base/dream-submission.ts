// 梦境会话里提交计划的结果，执行器写、对话卡片读。宿主只把工具结果的文字记进会话日志，卡片要能从那一行 JSON 读回来。界面从 gui/contract.ts 引。
import { z } from 'zod'

/** 提交计划的工具名，对话卡片按它注册。 */
export const DREAM_SUBMIT_TOOL = 'dream_submit'

/** message 写给模型，界面不显示。index 是第几项（从 0 起），整份计划的问题没有。code 是开放取值，界面不认识的写通用说法。 */
const dreamSubmissionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('submitted'), message: z.string() }),
  z.object({ status: z.literal('rejected'), errors: z.array(z.object({ code: z.string(), index: z.number().optional() })), message: z.string() }),
])
export type DreamSubmission = z.infer<typeof dreamSubmissionSchema>

/** 工具结果的文字 → 提交结果；不是这种格式为 undefined。 */
export function parseDreamSubmission(text: string): DreamSubmission | undefined {
  try { return dreamSubmissionSchema.safeParse(JSON.parse(text)).data } catch { return undefined }
}
