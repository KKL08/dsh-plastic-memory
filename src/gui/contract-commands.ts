// GUI 契约的一部分：命令的参数、错误码和结果。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import { linkIdsSchema } from '../record-schema.ts'
import {
  scopeOrAllSchema, autoCheckupFrequencySchema, AUTO_CHECKUP_FOLLOW, MODEL_SELECTION_KEYS, modelSelectionSchema, modelChoicesSchema,
  revisedDraftSchema,
} from '../base/shapes.ts'
import { SCAN_NOTE_CODES, RULE_EDIT_BLOCK_REASONS, RULE_EDIT_WRITE_FAILURES } from '../contract-codes.ts'
import { sameScope, scopeSchema } from './contract-common.ts'
import {
  BUSY_REASONS, dreamDraftRefSchema, IGNORABLE_ADVICE_TYPES, MODEL_EDIT_ADVICE_TYPES, PROPOSAL_SOURCES, requestedProposalSchema,
  RESOLVE_VERDICTS,
} from './contract-pending.ts'
import { unlinkedProjectSchema } from './contract-projects.ts'
import { topicGroupsSchema, topicGraphSchema, timelineSchema } from './contract-library.ts'
import { memoryDetailSchema, versionReadSchema } from './contract-detail.ts'
import {
  modelFallbackSchema, restoreCountsSchema, dreamsReportSchema, reviewSessionsSchema, REVIEW_DRAFT_OUTCOMES, DREAMS_RUN_KINDS,
} from './contract-dreams.ts'
import {
  dreamsCoverageSchema, semanticStateSchema, searchOutputStateSchema, semanticTestSchema, ollamaDetectionSchema,
} from './contract-checkup.ts'

// —— 命令 ——

const allowCrossWorkspace = z.boolean().optional()
/** 记忆类型的英文名：小写字母和连字符（同 types.ts 的类型标识约定、设置页的校验）。 */
const typeNameSchema = z.string().regex(/^[a-z]+(?:-[a-z]+)*$/)
/** 目标记忆所在的作用域（见 scopeOfMemory）：服务端只动这一份，跨项目门仍按借来的会话判定；缺省按借来的会话定位。 */
const targetScope = scopeSchema.optional()

/** 卡片加载时记忆的版本（MemoryCard 的 updatedAt 与 digest）。 */
const memoryBaseSchema = z.object({ updatedAt: z.number(), digest: z.string() })
const mergeRefSchema = z.object({ memoryId: z.string(), layer: targetScope, base: memoryBaseSchema })
/** 「整理所选」一次最多几条：记忆查看多选的上限，整理命令的条数上限也用它（暂定）。 */
export const MAX_BATCH_EDIT = 20
const draftRefSchema = z.object({ memoryId: z.string(), layer: targetScope })
/** 批量审稿和确认记忆都逐项写入，界面与命令共用同一上限，超过时请用户分批。 */
export const MAX_REVIEW_DRAFTS = 100

/** 「让模型改」的一稿：正文、摘要每次都有；名称、标签缺省 = 模型没改。只在界面和命令之间来回，不落盘。 */
export const memoryDraftSchema = z.object({
  content: z.string().min(1),
  summary: z.string(),
  name: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
})
export type MemoryDraft = z.infer<typeof memoryDraftSchema>
/** 整理计划里模型给的提问：问题，和不回答时的默认处理（输入框的占位文字）。 */
const planQuestionSchema = z.object({ text: z.string(), placeholder: z.string() })
/** 「整理所选」里单项「再改改」带的这一项计划：用户确认过的理由、提问和回答（没回答 = 按默认处理）。 */
export const planNoteSchema = z.object({ reason: z.string(), question: planQuestionSchema.optional(), answer: z.string().optional() })
export type PlanNote = z.infer<typeof planNoteSchema>
/** 整理计划里每条记忆的动作：改写、删除、不动。 */
export const PLAN_ACTIONS = ['rewrite', 'delete', 'keep'] as const
export type PlanAction = (typeof PLAN_ACTIONS)[number]
/**
 * 整理计划（plan-edits 的结果）：understanding 一两句复述用户要什么；ops 每条选中的记忆恰好一项，按选中的顺序。
 * into 只在删除项上，指承接它内容的那条（本次选中的另一条，动作是改写或不动）；question 只在改写项上。只在界面和命令之间来回，不落盘。
 */
export const editPlanSchema = z.object({
  understanding: z.string(),
  ops: z.array(z.object({
    memoryId: z.string(),
    action: z.enum(PLAN_ACTIONS),
    reason: z.string(),
    into: z.string().optional(),
    question: planQuestionSchema.optional(),
  })),
})
export type EditPlan = z.infer<typeof editPlanSchema>
export type PlanOp = EditPlan['ops'][number]
/**
 * 按计划出稿（draft-plan）的一个改写项：用户确认过的理由、提问和回答（没回答 = 按默认处理），
 * absorbs 是计划里内容并进这一项、用户确认要删的记忆（into 指向这一项的删除项）。
 */
export const draftPlanOpSchema = z.object({
  memoryId: z.string(),
  reason: z.string(),
  question: planQuestionSchema.optional(),
  answer: z.string().optional(),
  absorbs: z.array(z.string()).optional(),
})
export type DraftPlanOp = z.infer<typeof draftPlanOpSchema>
/**
 * 「整理所选」应用的一项（apply-edits 的 ops）：改写带写进去的四个面（同直接改）；删除带 into，是计划里承接它内容的那条
 * （本批的某个改写项或 keep 里的一条）。都带卡片版本。
 */
export const applyEditOpSchema = z.discriminatedUnion('kind', [
  mergeRefSchema.extend({ kind: z.literal('edit'), content: z.string().min(1), name: z.string().min(1), summary: z.string(), tags: z.array(z.string()) }),
  mergeRefSchema.extend({ kind: z.literal('forget'), into: z.string().optional() }),
])
export type ApplyEditOp = z.infer<typeof applyEditOpSchema>
/** 直接改、直接合并写进去的四个字段；allowSecret：疑似密钥经用户确认后放行（高危密钥一律拦）。 */
const editFields = {
  content: z.string().min(1),
  name: z.string().min(1),
  summary: z.string(),
  tags: z.array(z.string()),
  allowSecret: z.boolean().optional(),
  allowCrossWorkspace,
}

/** 宿主命令名（不带斜杠）。 */
export const MEMORY_COMMAND_NAME = 'memory'

/**
 * 面板动作的通道：插件在宿主连接上注册的逻辑通道，不经过会话，不往会话日志里写命令记录。
 * `run` 的参数是 `{ sessionId, input }`，input 是命令名之后的原文（子命令加 JSON 参数，同宿主交给命令处理器的那段），结果的形状同命令执行结果（`{ result: { kind, text } }`）；
 * `ping` 只确认通道通着；`environment` 回宿主版本和操作系统，不需要会话。
 */
export const MEMORY_RPC_CHANNEL = '/plastic-memory'
export const MEMORY_RPC_RUN = 'run'
export const MEMORY_RPC_PING = 'ping'
export const MEMORY_RPC_ENVIRONMENT = 'environment'

/** `environment` 的结果：反馈问题时预填进表单的宿主版本和操作系统。 */
export const hostEnvironmentSchema = z.object({ hostVersion: z.string(), system: z.string() })
export type HostEnvironment = z.infer<typeof hostEnvironmentSchema>

/** 「这两条互相矛盾」的补充说明最多几个码点（去首尾空白后）。 */
export const RAISE_NOTE_MAX = 500
/** 还原时写下的「这次整理哪里不满意」最多几个码点（去首尾空白后）：同「这两条互相矛盾」的补充说明，一两段话放得下。 */
export const DREAMS_RESTORE_NOTE_MAX = 500
/** raise-conflict 的结果：existing 这一对已有未决条目；created 建了（或重开、写回）；created-gone 建了之后被处理、删掉或改判成冲突以外的种类。 */
export const RAISE_OUTCOMES = ['existing', 'created', 'created-gone'] as const
/** raise-conflict 建了条目时卡上的建议：ready 有建议；not-conflict 建议是都保留；none 暂时没有；held 按「重要、等你定」放回，卡上是梦境之前的方案。 */
export const RAISE_SUGGESTIONS = ['ready', 'not-conflict', 'none', 'held'] as const

/**
 * `/memory` 子命令的参数。文本编码：`/memory <cmd> <其余字段的 JSON 对象>`，没有其余字段时只写子命令，
 * 如 `/memory info`、`/memory resolve {"decisionId":"pd_x","verdict":"keep-left"}`（见 encodeMemoryCommand）。
 */
export const memoryCommandSchema = z.discriminatedUnion('cmd', [
  z.object({ cmd: z.literal('info') }),
  /**
   * 裁决一条体检挂的待处理项（冲突、四种新发现）。current 只配 as-versions：留作当前状态的那条，必须是这一对里的一条。
   * suggestionId 指向条目上改指令文件里一句的建议时回 invalid-args、什么都不动（那种建议只走 prepare-rule-edit、apply-rule-edit）。
   */
  // keep：「几个项目另有规定」卡上的「保留」，只配这种卡、verdict 只能是 dismiss，不和 current、suggestionId 同给（各回 invalid-args）。
  // cardFingerprint 是加载卡时的卡指纹，base 是卡上全局记忆卡的 updatedAt、digest；只用来比对，卡或这条全局记忆变过回 stale。成功结果带 keepId
  z.object({
    cmd: z.literal('resolve'), decisionId: z.string(), verdict: z.enum(RESOLVE_VERDICTS), current: z.string().optional(), suggestionId: z.string().optional(),
    keep: z.object({ cardFingerprint: z.string(), base: memoryBaseSchema }).optional(), allowCrossWorkspace,
  }),
  /**
   * 「采纳建议」：按条目上 id 为 suggestionId 的处理建议落盘，界面不回传建议内容。收横向、垂直冲突。保留 A、保留 B、都保留
   * 记法同 resolve 的 keep-left / keep-right / keep-both（另记依据和结论代码），撤销、最近删除、败方含高危密钥时的物理删除都同 resolve。
   * 融合：保留方改写成融合稿、另一条进最近删除，整批一份快照，条目结清为 plan-applied，结果的 memoryIds 是保留方、被并入的；
   * 撤销按回执把两条都恢复、冲突回到待处理；从最近删除恢复被并入的那条只恢复它。某一项没写成时同 apply-edits：已写的条件退回，
   * 没退干净的回 isPartial（没退回、仍是这次写下的另记一笔可撤销的账，decisionId 是那一笔），冲突条目不结清。
   * 服务端认领条目后核对：建议 id 一致、依据版本（冲突指纹、每条的完整内容指纹和作用域键）仍是此刻的，对不上回 stale，什么都不动；
   * 写入时锁内按依据再比一次。条目不在待处理回 not-found；不是冲突回 invalid-args。过跨项目门（同 resolve）。
   * 垂直冲突：删除这条记法同 resolve 的 keep-right，都保留同 keep-both；改写这条记忆同融合（条目结清为 plan-applied，回执只有改写一项、没有败方，
   * 撤销后记忆恢复、冲突回到待处理）。另按这条记忆此刻对应的指令文件核对依据里的基线指纹，拿不到或指令文件改过回 stale；在哪个会话里采纳都一样。这条命令不改指令文件（改其中一句的建议或方案回 invalid-args，要走 prepare-rule-edit、apply-rule-edit）。
   * 依据是要求时（补充要求）带 proposal（draft-proposal 回的方案，依据版本原样带回）代替 suggestionId：落盘、撤销、核对同上，结清时记来源 request；
   * 操作和结论对不上（每条恰好一项、按条目顺序，融合的改写项在合并规则选的保留方上）回 invalid-args；
   * 改写稿含高危密钥回 secret-critical，含疑似密钥回 secret-suspected，用户确认后带 allowSecret 重发（采纳建议不再确认，allowSecret 不看）。
   */
  z.object({
    cmd: z.literal('apply-proposal'), decisionId: z.string(), suggestionId: z.string().optional(), proposal: requestedProposalSchema.optional(),
    allowSecret: z.boolean().optional(), allowCrossWorkspace,
  }).refine(c => (c.suggestionId === undefined) !== (c.proposal === undefined), { message: 'suggestionId 与 proposal 恰好给一个' }),
  /** 撤销一条已裁决条目：去掉 settled，记了快照的按它恢复败方（提升为全局则恢复原位）；直接改、移到项目的撤销后条目移出账本；
   *  模型改写、替代（全部记忆视图的 modelChanges）按改前快照恢复，撤销后条目标已撤销留着。
   *  六类撤销遇到目标之后又被改过（或已不在原处）一律回 stale、条目留着；合并的撤销不会只恢复一半：要么都不动，要么写回的那条中途被第三方改过、停在第三方的版本。
   *  snapshotId 可选：界面看到的那次结清的改前快照（最近删除里来源的 snapshotId），条目期间撤销后又重新裁决过、对不上的回 stale、什么都不动。
   *  op 可选：只撤记忆梦境批次条目里的这一条回执（回执上的 op；属于一组的连同同组的），之后整批撤销只撤剩下的；别的条目给了回 not-found。 */
  // operationId：撤销改指令文件里的那一句时带结果卡上的改动 id，和条目回执的不一致回 stale
  // keepId：撤销「几个项目另有规定」卡上的一次保留时带保留结果里的 keepId（这种卡必带，别的种类带了回 invalid-args），和条目上记的不一致回 stale
  z.object({ cmd: z.literal('undo'), decisionId: z.string(), snapshotId: z.string().optional(), op: z.string().optional(), operationId: z.string().optional(), keepId: z.string().optional(), allowCrossWorkspace }),
  /**
   * 改指令文件里的一句，第一步（只在界面命令通道）：条目 id 加建议 id 或回传的方案（结论 edit-rule）二选一。核对条目、依据、现读定位那一句和改后的一句，
   * 通过则在本进程内存里记一张一次性凭据（10 分钟过期），回凭据 id 和要给用户看的内容（ruleEditPrepared）；不通过回 not-editable（带原因）或 stale。不写任何东西。
   */
  z.object({
    cmd: z.literal('prepare-rule-edit'), decisionId: z.string(), suggestionId: z.string().optional(), proposal: requestedProposalSchema.optional(),
  }).refine(c => (c.suggestionId === undefined) !== (c.proposal === undefined), { message: 'suggestionId 与 proposal 恰好给一个' }),
  /**
   * 第二步：只带凭据 id。凭据取出即作废；不存在、过期、用过回 stale 带 isCredentialLost（界面可以重新准备）。
   * 认领、锁内复核后替换那一行并结清条目；结果见 ruleEdit.outcome。
   */
  z.object({ cmd: z.literal('apply-rule-edit'), credentialId: z.string() }),
  z.object({ cmd: z.literal('promote'), decisionId: z.string(), target: z.enum(['global', 'agents-md']), allowCrossWorkspace }),
  z.object({ cmd: z.literal('keep-local'), decisionId: z.string(), allowCrossWorkspace }),
  /**
   * 按记忆 id 把一条项目记忆提升为全局（建议整理「放错层」）。同 promote：快照先行，在账本里留一条已结清的提升
   * （记忆已是提升候选时就结清那一条），结果的 decisionId 交给 undo 撤销。isCandidateRequired：就地提升（对话卡片、右侧栏
   * 「这次新写入的」）只认此刻仍是提升候选的那一份，别处已「留在本项目」的回 not-found。target 同 promote，缺省 global：
   * agents-md 写进 AGENTS.md、项目里那条软删，插件不再管理它，不留账、不可撤销（结果不带 decisionId）。
   */
  z.object({
    cmd: z.literal('promote-memory'), memoryId: z.string(), layer: targetScope, isCandidateRequired: z.boolean().optional(),
    target: z.enum(['global', 'agents-md']).optional(), allowCrossWorkspace,
  }),
  /**
   * 按记忆 id 把一条提升候选留在本项目（对话卡片、右侧栏「这次新写入的」）。同 keep-local：清掉候选标记，在账本里留一条
   * 已结清的 keep-local（记忆已在等你决定里时就结清那一条），以后体检不再提。不是候选（已提升、已留下、已删）回 not-found。
   */
  z.object({ cmd: z.literal('keep-local-memory'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /**
   * 把一条全局记忆移到 workspacePath 那个项目（建议整理「放错层」里全局那条，与 promote-memory 对称）：只认全局那一份，
   * 内容、id、出处、时间戳不动，全局那份不再存在。目标项目已有同 id 的记忆（在用的或最近删除里的）回 target-taken，什么都不动。
   * 跨项目门按目标项目判。快照先行，在账本里留一条已结清的移动，结果的 decisionId 交给 undo 撤销（搬回全局）。
   */
  z.object({ cmd: z.literal('move-memory'), memoryId: z.string(), workspacePath: z.string(), allowCrossWorkspace }),
  z.object({ cmd: z.literal('forget'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /** 从最近删除恢复一条记忆：它是某次裁决删掉的、那次裁决还能撤销时，等同撤销那次裁决（错误码与 undo 一致）；否则按快照或归档恢复。 */
  z.object({ cmd: z.literal('restore'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /** 彻底删除：在用的只收含密钥的；最近删除里的不等保留期到，连同快照里的副本现在就清掉。 */
  z.object({ cmd: z.literal('hard-delete'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /** 刷新一条记忆的确认时间（建议整理「很久没确认」的「仍然有效」），内容不动。不受体检开关影响。 */
  z.object({ cmd: z.literal('confirm'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /** 逐条刷新指定副本；跨项目授权留给单条确认。 */
  z.object({
    cmd: z.literal('confirm-memories'),
    items: z.array(z.object({ memoryId: z.string(), layer: scopeSchema })).min(1).max(MAX_REVIEW_DRAFTS),
  }),
  /**
   * 建议整理的「直接改」：正文、名称、摘要、标签换成给定值，updatedAt、lastConfirmedAt 记为当前时间；
   * 类型、作用域、出处、有效期、置信度、取代关系、召回统计不动。base 是卡片加载时的版本，磁盘上对不上回 stale，什么都不动。
   * 新内容含高危密钥回 secret-critical；疑似密钥回 secret-suspected，用户确认后带 allowSecret 重发。快照先行（项目记忆也拍），
   * 在账本里留一条已结清的条目，结果的 decisionId 交给 undo 撤销。
   */
  z.object({ cmd: z.literal('edit-memory'), memoryId: z.string(), layer: targetScope, base: memoryBaseSchema, ...editFields }),
  /**
   * 内容重复的「直接合并」：两条里按 mergeKeeperIndex 保留一条，按 edit-memory 的规则改成给定内容；另一条软删进最近删除。
   * 两条同拍一份快照，undo 把两条都恢复。
   */
  z.object({ cmd: z.literal('merge-memories'), memories: z.tuple([mergeRefSchema, mergeRefSchema]), ...editFields }),
  /** 借来的会话用哪个模型（「让模型改」的按钮与提示）：拿不到回 llm-unavailable；拿到了但不知道名字时 model 缺省。只读。 */
  z.object({ cmd: z.literal('model-info') }),
  /**
   * 「给出建议」：给一条未决的冲突生成处理建议，写到账本条目上（视图随后带出）。调用借来的会话的模型（选了融合或改写却没给稿时自动再问一次），不重新扫描、不写记忆。
   * 条目已有依据版本对得上的建议时直接回成功、不调用模型。条目不在待处理回 not-found；不是冲突回 invalid-args；
   * 垂直冲突按这条记忆对应的指令文件生成（项目记忆是它所在项目的，全局记忆是全局层的），取不到或不存在回 no-baseline，不调用模型、不记在条目上；
   * 一方已不在用回 not-found（带 memoryIds）；任一条含高危密钥回 has-secret，原文不发给模型。
   * 模型报错回 llm-failed（detail 已脱敏，鉴权错误只给错误码），输出不合格式、稿里带进了原文没有的密钥回 llm-invalid-output，
   * 两者都记在条目上，视图里是「生成失败」。模型判断不了哪条对时回成功（模型正常答了），记在条目上，视图里是 undecided。
   * 生成期间两条被改过回 stale；条目正被别处认领回 claimed，这一份丢弃。
   */
  z.object({ cmd: z.literal('suggest'), decisionId: z.string() }),
  /**
   * 「这两条互相矛盾」：用户在记忆查看里选出同一作用域的两条，指出它们互相矛盾，建一张带标记的冲突卡（via 'user'）并当场补一次建议。
   * memories 恰好两项、id 不同、都带 layer 且是同一作用域；note 是可选的补充说明，去首尾空白后最多 500 个码点。
   * note 含高危密钥回 secret-critical；两条要在用（not-found）、版本对得上（stale，都带 memoryIds）、不含高危密钥（has-secret）；
   * 账本读不全回 ledger-incomplete，这一对以前的处理记录说不准接哪一条回 ledger-ambiguous，这一对正被别处处理回 claimed；
   * 已有未决条目回成功，raise 为 existing（拿不到模型也一样）；要新建、重开时拿不到模型回 llm-unavailable。结果见 raise、suggestion。
   * 不写记忆，不过跨项目门。
   */
  z.object({ cmd: z.literal('raise-conflict'), memories: z.tuple([mergeRefSchema, mergeRefSchema]), note: z.string().optional() })
    .refine(c => c.memories[0].memoryId !== c.memories[1].memoryId, { message: '两项是同一条记忆' })
    .refine(c => c.memories.every(m => m.layer !== undefined), { message: '每一项都要带 layer' })
    .refine(c => c.memories[0].layer === undefined || c.memories[1].layer === undefined || sameScope(c.memories[0].layer, c.memories[1].layer), { message: '两条不在同一个作用域' })
    .refine(c => [...(c.note ?? '').trim()].length <= RAISE_NOTE_MAX, { message: `note 超过 ${RAISE_NOTE_MAX} 个字符` }),
  /**
   * 「补充要求」的生成：给一条未决的冲突（横向两条，或垂直一条记忆和它对应的指令文件），按用户的要求调用借来的会话的模型（选了融合或改写却没给稿时自动再问一次），回一份处理方案（结果的 proposal，带依据版本）
   * 或做不到（结果的 infeasible，只有一句说明）。只读：不写记忆、不入账本，模型调用不在认领里。同 suggest 回查出处。
   * bases 是涉及记忆的卡片版本（条目记忆的顺序，横向两条、垂直一条；条数对不上回 invalid-args），对不上回 stale；生成期间被改过也回 stale，这一份丢弃。
   * 垂直冲突的指令文件同 suggest，取不到或不存在回 no-baseline。
   * priorRequests：此前每一轮的要求，按先后排列；previous：上一份方案，只作参照、不是事实来源。
   * 条目不在待处理回 not-found；不是横向冲突回 invalid-args；一方已不在用回 not-found（带 memoryIds）；任一条含高危密钥回 has-secret；
   * 要求、此前的要求、上一份方案任一处含高危密钥回 secret-critical，都不发给模型。模型报错回 llm-failed（已脱敏），输出不合格式回 llm-invalid-output。
   */
  z.object({
    cmd: z.literal('draft-proposal'),
    decisionId: z.string(),
    request: z.string().refine(s => s.trim() !== '', { message: '要写 request' }),
    priorRequests: z.array(z.string()).optional(),
    previous: requestedProposalSchema.omit({ basis: true }).optional(),
    bases: z.union([z.tuple([memoryBaseSchema]), z.tuple([memoryBaseSchema, memoryBaseSchema])]),
  }),
  /**
   * 「让模型改 / 让模型合并」的生成：一条（合并时两条）记忆按建议类型的默认要求、或用户写的 request，单次调用借来的会话的模型，
   * 回一稿改后的内容（结果的 draft）。只读：不写记忆、不拍快照、不入账本、不进会话记录；「应用」由界面改发 edit-memory / merge-memories。
   * adviceType 缺省（记忆查看里的修改，不是从建议来的）时 request 必填。
   * previous：「再改改」时的上一稿，模型在它的基础上接着改；priorRequests：此前每一轮的要求，按先后排列；
   * planNote：「整理所选」单项再改改时这一项的计划；absorbs：同时并进这一项、应用后会删除的记忆（计划里 into 指向这一项的删除项），
   * 要在用、与 memories 同一作用域、不与 memories 重复，否则回 not-found / invalid-args。含密钥的记忆（含 absorbs）回 has-secret，原文不发给模型；
   * request、priorRequests、planNote、previous 任一处含高危密钥回 secret-critical，同样不发。
   * dreamDraft：改记忆梦境交给用户的一份稿（新建稿、细化稿），和 memories 必须且只能给一个，不能带 adviceType、absorbs、planNote。
   * 稿当作原记忆交给模型，回的 draft 只有采纳时会写的正文、摘要（细化稿不带摘要时摘要为空串）；「应用」由界面改发带 revised 的 review-drafts。
   * 条目读不出回 failed，稿或细化的目标不在回 not-found，稿已不能采纳回 stale，补证稿、补回稿回 invalid-args；稿含高危密钥回 has-secret。
   */
  z.object({
    cmd: z.literal('draft-edit'),
    adviceType: z.enum(MODEL_EDIT_ADVICE_TYPES).optional(),
    memories: z.union([z.tuple([draftRefSchema]), z.tuple([draftRefSchema, draftRefSchema])]).optional(),
    dreamDraft: dreamDraftRefSchema.optional(),
    request: z.string().optional(),
    priorRequests: z.array(z.string()).optional(),
    planNote: planNoteSchema.optional(),
    absorbs: z.array(draftRefSchema).max(MAX_BATCH_EDIT).optional(),
    previous: memoryDraftSchema.optional(),
  }).refine(c => (c.memories === undefined) !== (c.dreamDraft === undefined), { message: 'memories 和 dreamDraft 必须且只能给一个' })
    .refine(c => c.dreamDraft === undefined || (c.adviceType === undefined && c.absorbs === undefined && c.planNote === undefined), { message: '改梦境的稿时不带 adviceType、absorbs、planNote' })
    .refine(c => c.adviceType !== undefined || (c.request ?? '').trim() !== '', { message: '没有建议类型时要写 request', path: ['request'] }),
  /**
   * 「整理所选」的计划：选中的 2–20 条记忆（同一作用域，各带卡片版本）和用户的要求，单次调用借来的会话的模型，回一份整理计划（结果的 plan）。
   * 只读：不写记忆、不拍快照、不入账本，不过跨项目门（同 draft-edit）。目标 id 重复、不在同一作用域回 invalid-args；版本对不上回 stale；
   * 含密钥的记忆回 has-secret、要求含高危密钥回 secret-critical，都不发给模型；模型的计划漏条、多条、into / question 不合规则回 llm-invalid-output。
   */
  z.object({
    cmd: z.literal('plan-edits'),
    memories: z.array(mergeRefSchema).min(2).max(MAX_BATCH_EDIT),
    request: z.string().refine(s => s.trim() !== '', { message: '要写 request' }),
  }),
  /**
   * 「整理所选」按计划出稿：plan-edits 的选中记忆和要求，加上用户勾选的改写项（ops，1 项起，选中记忆的无重复子集），
   * 单次调用借来的会话的模型，每个改写项回一稿（结果的 drafts）。选中的全部记忆都作为上下文给模型；删除项不需要稿，不进这条命令。
   * 只读，不过跨项目门（同 plan-edits）。ops 不是子集、absorbs 不在选中里或落在 ops 上或被两项承接回 invalid-args；
   * 要求、理由、提问、回答任一处含高危密钥回 secret-critical；模型没给齐每项恰好一稿回 llm-invalid-output。其余同 plan-edits。
   */
  z.object({
    cmd: z.literal('draft-plan'),
    memories: z.array(mergeRefSchema).min(2).max(MAX_BATCH_EDIT),
    request: z.string().refine(s => s.trim() !== '', { message: '要写 request' }),
    ops: z.array(draftPlanOpSchema).min(1).max(MAX_BATCH_EDIT),
  }),
  /**
   * 「整理所选」的应用全部：ops 是对照后要写的 1–20 项（按计划顺序，改写或删除），keep 是删除依据涉及、这次不写的记忆，只核对版本。
   * 整批一份快照（pre-update），逐项写，全成后在账本里留一条已结清的 batch-edited（带逐项回执），结果的 decisionId 交给 undo 一次撤回。
   * 目标 id 重复（ops 之间、ops 与 keep 之间）、不在同一作用域、删除的 into 不指向本批的改写项或 keep 回 invalid-args；
   * 任一条不在用回 not-found；改写的目标含高危密钥、删除的目标含密钥（疑似也算）回 has-secret；版本对不上回 stale；
   * 改写项四个面含高危密钥回 secret-critical，疑似回 secret-suspected，确认后带 allowSecret 重发。以上都什么都不写。
   */
  z.object({
    cmd: z.literal('apply-edits'),
    ops: z.array(applyEditOpSchema).min(1).max(MAX_BATCH_EDIT),
    keep: z.array(mergeRefSchema).max(MAX_BATCH_EDIT).optional(),
    allowSecret: z.boolean().optional(),
    allowCrossWorkspace,
  }),
  z.object({ cmd: z.literal('dismiss-overflow'), decisionId: z.string() }),
  /**
   * 忽略一条建议整理项：记下这几条记忆的指纹，之后该项不再出现在待处理、不再扣分；建议依据的字段变了就不再算已忽略。
   * memories 是该项涉及的记忆（内容重复为一组，顺序不论；其余类型恰好一条），每条带卡片上那一份的作用域和卡片版本：
   * 只认那一份，版本对不上（卡片加载后被改过）回 stale，不在用回 not-found，都什么都不记。
   * 不改记忆，所以不过跨项目门、不受体检开关影响；同一项再忽略一次只是刷新记录。
   */
  z.object({ cmd: z.literal('ignore-advice'), type: z.enum(IGNORABLE_ADVICE_TYPES), memories: z.array(mergeRefSchema).min(1) }),
  /** 取消忽略（健康页「已忽略」里的一条，或刚忽略后的撤销）：本来就没忽略也算成功。 */
  z.object({ cmd: z.literal('unignore-advice'), type: z.enum(IGNORABLE_ADVICE_TYPES), memoryIds: z.array(z.string()).min(1) }),
  /**
   * 读不出的文件「暂不处理」：记下这个文件和卡上的报错原文，报错不变就不再出卡；这个范围仍算没读全，文件里的记忆仍不带入对话。
   * layer 是卡所在的作用域，error 是卡上的报错原文（这张卡没有内容版本，报错原文就是它的版本）：文件此刻不是这个作用域里读不出的
   * 回 not-found，报错原文和此刻的不同回 stale，都什么都不记。没有撤销。不改记忆，不受体检开关影响。
   */
  z.object({ cmd: z.literal('hold-unreadable'), layer: scopeSchema, filePath: z.string(), error: z.string() }),
  /**
   * 密钥卡「这是误报」：记下这条记忆此刻正文、名称、摘要、标签的指纹（服务端按当前内容算），四处不变就不再按密钥提醒、不再判红线。
   * 遮盖和拦截不变：带入对话、检索、模型输出照旧隐藏这一段，卡上照旧不能就地改。layer 是卡所在的作用域，base 是卡的版本：
   * 这个作用域里没有在用的这条回 not-found，版本对不上回 stale，都什么都不记。没有撤销。不改记忆，不受体检开关影响。
   */
  z.object({ cmd: z.literal('misreport-secret'), memoryId: z.string(), layer: scopeSchema, base: memoryBaseSchema }),
  /**
   * 体检，目标三选一：不带参数 = 全部（逐个查每个项目，再单独查一遍全局）；workspacePath = 这个项目（读全局加本项目、
   * 只写本项目的缓存）；layer = 全局（只查全局、只写全局的缓存）。两者不能同时给。体检完给覆盖到的每个范围写完成记录（发起方界面手动）。
   * isFullRecheck：全部重查，之前查过、没变的也重新交给模型（见 tools/scan.ts ScanInput.isFullRecheck）；缺省为普通体检。
   */
  z.object({ cmd: z.literal('scan'), workspacePath: z.string().optional(), layer: z.object({ kind: z.literal('global') }).optional(), isFullRecheck: z.boolean().optional() })
    .refine(c => c.workspacePath === undefined || c.layer === undefined, { message: 'workspacePath 与 layer 只能给一个' }),
  /**
   * 改一个范围的自动体检频率：具体值（manual 或 1–90 天）写进自动体检设置表，和「全部」的值相同也写（算单独设置）；
   * follow 删掉这个范围的设置、改回跟随「全部」（「全部」没有可跟随的，不收 follow）。项目路径要是绝对路径。不受体检开关影响。
   */
  z.object({
    cmd: z.literal('set-auto-checkup'),
    scope: scopeOrAllSchema,
    frequency: z.union([autoCheckupFrequencySchema, z.literal(AUTO_CHECKUP_FOLLOW)]),
  }).refine(c => c.scope.kind !== 'all' || c.frequency !== AUTO_CHECKUP_FOLLOW, { message: '「全部」没有可跟随的范围' }),
  /** 列出宿主里能选的模型（按提供方分组，带推理强度），给选择器用。只读，不受体检开关影响。 */
  z.object({ cmd: z.literal('list-models') }),
  /**
   * 改一个选择键的模型：selection 写进共享的选择表，null 删掉它、改回跟随。只存不校验：选的模型在不在，每次开跑前现查。
   * 不受体检开关影响。
   */
  z.object({ cmd: z.literal('set-model-selection'), key: z.enum(MODEL_SELECTION_KEYS), selection: modelSelectionSchema.nullable() }),
  /**
   * 整理一次一个范围的主题索引：借来的会话的模型给出归主题、改名、合并、调顺序、改说明这些操作，逐个核对后落盘；不动记忆本身。
   * 和体检共用范围认领（正在体检或整理时回 busy）；不受体检开关影响。做成的操作记在账本的一条记录上，结果的 decisionId 交给 undo 整批撤销。
   */
  z.object({ cmd: z.literal('organize-index'), scope: scopeSchema }),
  /**
   * 立即运行一次记忆梦境（不看间隔、变化、空闲和这个范围的开关）。不带 force 时先查这个范围有没有会话在跑（活动表读不全按有），
   * 有就不运行、回 dreams.kind = sessions-running；带 force 时照跑，只对运行开始之后新开始的会话让路。范围正在体检、整理或做梦回 busy，
   * 体检在配置文件里关着回 governance-disabled。有批次条目时 decisionId 是它。项目路径要是绝对路径。
   */
  z.object({ cmd: z.literal('run-dreams'), scope: scopeSchema, force: z.literal(true).optional() }),
  /**
   * 还原记忆梦境的一串运行（chain 是串的 id，同运行报告的 chain），之后各串一并还原。option 缺省是默认选项：梦境自动动过的记忆回到运行前，
   * 梦境新建的移进最近删除，之后新存的不动；full 是完整还原：这个项目整个回到运行前（只在项目范围有，全局范围回 invalid-args）。
   * preview 为真时只算确认框的条数，什么都不写：按 option 算一种，缺省给 dreamsRestore（默认选项的），full 给 dreamsRestoreFull（完整还原的条数要逐条比历史版本，选中时才单独算）。这一串此刻不能还原回 stale；
   * 范围正在体检、整理、做梦，有没做完的运行、回执等着补记、有做到一半的还原时回 busy；范围读不全回 failed（先修好读不出的文件）。项目路径要是绝对路径。
   * note 是确认框里用户写的「这次整理哪里不满意」（选填，最多 DREAMS_RESTORE_NOTE_MAX 字，去掉首尾空白后为空算没写）：存成这个范围下一次运行的注意事项，
   * 原文记在所选那一串上，运行记录里显示；预览不看它。
   */
  z.object({
    cmd: z.literal('restore-dreams-run'), scope: scopeSchema, chain: z.string(), preview: z.literal(true).optional(), option: z.literal('full').optional(),
    note: z.string().optional(),
  }).refine(c => [...(c.note ?? '').trim()].length <= DREAMS_RESTORE_NOTE_MAX, { message: `note 超过 ${DREAMS_RESTORE_NOTE_MAX} 个字符` }),
  /** 处理做到一半的还原：continue 按还原记录接着做，rollback 回到还原前。没有做到一半的还原回 stale，范围正忙回 busy。 */
  z.object({ cmd: z.literal('resume-dreams-restore'), scope: scopeSchema, choice: z.enum(['continue', 'rollback']) }),
  /**
   * 撤回这个范围上一次做完的还原：只把还原清单里的记忆放回还原前，还原之后新存、新改的清单外记忆不动；各串回到没还原过的样子。
   * preview 为真时只算确认框的条数（dreamsRestoreUndo），什么都不写。没有能撤回的还原（没还原过、还原前包过了保留期、还原之后梦境开始过新的一串）回 stale；
   * 范围正忙回 busy；范围读不全回 failed。不受运行前快照开关影响。
   * restoredAt 是确认框看到的那次还原完成的时刻（报告里 restoreUndos 的 restoredAt）：认领之后和还原记录对不上（期间另一个标签页又还原了一次）回 stale；
   * 「继续撤回」入口手里没有这个值，不带。
   */
  z.object({ cmd: z.literal('undo-dreams-restore'), scope: scopeSchema, preview: z.literal(true).optional(), restoredAt: z.number().optional() }),
  /** 改一个范围的记忆梦境开关：true / false 是单独设置，follow 改回跟随「全部」（「全部」不收 follow）。不受体检开关影响。 */
  z.object({ cmd: z.literal('set-dreams'), scope: scopeOrAllSchema, enabled: z.union([z.boolean(), z.literal(AUTO_CHECKUP_FOLLOW)]) })
    .refine(c => c.scope.kind !== 'all' || c.enabled !== AUTO_CHECKUP_FOLLOW, { message: '「全部」没有可跟随的范围' }),
  /** 改回看补记开关：只收项目和「全部」（全局没有会话），取值同 set-dreams。补记只在这个范围的梦境也开着时生效。 */
  z.object({ cmd: z.literal('set-session-review'), scope: scopeOrAllSchema, enabled: z.union([z.boolean(), z.literal(AUTO_CHECKUP_FOLLOW)]) })
    .refine(c => c.scope.kind !== 'global', { message: '全局没有会话，没有回看补记' })
    .refine(c => c.scope.kind !== 'all' || c.enabled !== AUTO_CHECKUP_FOLLOW, { message: '「全部」没有可跟随的范围' }),
  /** 本项目可回看的会话清单（勾选「不回看」用），结果在 reviewSessions。只读，不受体检开关影响，子 agent 会话也能读。 */
  z.object({ cmd: z.literal('list-review-sessions'), scope: scopeSchema })
    .refine(c => c.scope.kind === 'workspace', { message: '只有项目有会话清单' }),
  /**
   * 标上或取消「不回看」：逐个处理，结果在 noReview（changed 改成了、failed 没改成）；一个都没改成回 failed。
   * 标上之后这个会话已收进本机的对话记录随之清掉。
   */
  z.object({ cmd: z.literal('mark-no-review'), sessionIds: z.array(z.string().min(1)).min(1).max(500), isMarked: z.boolean() }),
  /**
   * 采纳或忽略记忆梦境交给用户的稿：按顺序逐份处理，可以跨批次，前面的不因后面的失败回滚；结果在 reviewDrafts，一份一项。
   * source 是稿的来源：review 回看补记的稿（缺省同，itemId 是报告里的条目 id），drill 下钻推断的补充（itemId 是稿的 id）。
   * revised：用户对照过的改后稿（draft-edit 改稿后「应用」），只在采纳时收。新建稿按它写正文、摘要（不带摘要用稿的）；
   * 细化稿按它写正文，稿带摘要时连摘要，不带时不写摘要。补证稿、补回稿带它这一份回 failed、什么都不写。
   */
  z.object({
    cmd: z.literal('review-drafts'),
    action: z.enum(['adopt', 'dismiss']),
    items: z.array(dreamDraftRefSchema.extend({
      revised: revisedDraftSchema.optional(),
    })).min(1).max(MAX_REVIEW_DRAFTS),
  }).refine(c => c.action === 'adopt' || c.items.every(i => i.revised === undefined), { message: '只有采纳时能带 revised' }),
  /** 记忆梦境的运行报告（一个范围或「全部」），结果在 dreamsReport。只读、打开时现取，同 topic-groups。 */
  z.object({ cmd: z.literal('dreams-report'), scope: scopeOrAllSchema }),
  /**
   * 让一个工作区改用一份没有工作区在用的项目记忆，不搬、不删记忆。只收同一个文件夹上的工作区和自己还没有记忆的工作区；
   * 项目被别的工作区用上了、工作区不在了，或不是这两种，回 stale。宿主不按工作区分记忆时回 failed。
   */
  z.object({ cmd: z.literal('switch-project'), workspaceId: z.string(), projectKey: z.string() }),
  /** 工作区卡右上角的「不再提醒」：这个工作区不换，以后不再问。已经问过了、工作区不在了回 not-found；宿主不按工作区分记忆时回 failed。 */
  z.object({ cmd: z.literal('dismiss-project-switch'), workspaceId: z.string() }),
  /** 没有工作区在用的项目，和每一份能换给哪些工作区，结果在 unlinkedProjects。只读、打开时现取；宿主不按工作区分记忆时是空清单。 */
  z.object({ cmd: z.literal('list-unlinked-projects') }),
  z.object({ cmd: z.literal('refresh-views') }),
  /**
   * 记忆详情：按精确作用域读这一条（在用、被取代、最近删除里的都行），连同历史版本和一层链接。只读：不进写入段、不写视图，
   * 不受体检开关影响，子 agent 会话也能读。这一条不在回 not-found。
   */
  z.object({ cmd: z.literal('memory-detail'), memoryId: z.string(), layer: scopeSchema }),
  /** 读这条记忆的一版历史（含并进来的版本），结果在 version。只读，同 memory-detail；这一条不在回 not-found，版本标识不合写法回 invalid-args。 */
  z.object({ cmd: z.literal('read-version'), memoryId: z.string(), layer: scopeSchema, versionId: z.string() }),
  /** 删掉对话记录库（过往对话的本地副本）。原话功能还开着的话，下次用到时从会话日志重建。 */
  z.object({ cmd: z.literal('delete-dialogue-records') }),
  /** 读对话记录库的状态（设置页打开时、删库之后各现取一次），结果在 dialogueRecords。只读，不建库；库读不出回 failed。 */
  z.object({ cmd: z.literal('dialogue-records-state') }),
  /**
   * 设置页「测试连接」：用一句固定的测试文本向这个地址和模型请求一次嵌入，结果在 semanticTest。不建向量库，不发记忆和原话。
   * 地址和已保存的不同（已保存的不为空）时不带已存的 key：key 只发给存它时的那个地址。
   */
  // apiKey：设置页框里还没保存的 key，只经插件自己的通道发（见客户端网关），不写盘、不回传
  z.object({
    cmd: z.literal('semantic-test'), baseUrl: z.string(), model: z.string(), apiKey: z.string().min(1).optional(),
    /** 框里显示的向量维度，空着不传。 */
    dimensions: z.number().int().positive().optional(),
  }),
  /** 设置页「检测本机 Ollama」：向 127.0.0.1:11434 要一次已装模型的列表，结果在 ollama。只在用户点的时候发。 */
  z.object({ cmd: z.literal('semantic-ollama') }),
  /** 设置页的语义检索状态和开启前的规模估算，结果在 semanticState。开关关着时不建向量库、不发请求；开着时清掉后台的重试间隔和停止状态。 */
  z.object({
    cmd: z.literal('semantic-state'),
    /** 确认框估算按草稿里的收录范围。读取日常进度时省略，沿用已保存的设置。 */
    estimateDialogue: z.boolean().optional(),
  }),
  /**
   * 设置页查检索输出上限实际生效成多少，结果在 searchOutput。和检索开头做同一件事：配置的上限超过宿主裁剪阈值允许的量时，
   * 当场把借来的会话所用的宿主阈值调高（只改宿主内存里的值，不写盘）。官方会话工具开没开一并交回，在 hasHostSessionTools。
   */
  z.object({ cmd: z.literal('search-output-state') }),
  /**
   * 设置页改名或删除自建类型时处理已有记忆（全库：全局和所有项目，等同 allowCrossWorkspace）。retype 把这一类的记忆
   * （在用的和最近删除里的）改成 to，不刷新更新、确认时间；forget 把在用的这一类移到最近删除，含密钥的不动、计数返回。
   * 重复执行只处理还是 from 的记忆。from 不限格式：配置文件里手写的类型名也要能迁走。
   */
  z.object({ cmd: z.literal('migrate-type'), from: z.string().min(1), action: z.enum(['retype', 'forget']), to: typeNameSchema.optional() })
    .refine(c => (c.action === 'retype') === (c.to !== undefined), { message: 'retype 要带 to，forget 不带' }),
  /**
   * 一个作用域的主题分组（记忆查看「按主题」）：打开时现取，结果在 topics。只读：不进写入段、不写视图，不受体检开关影响，子 agent 会话也能读。
   */
  z.object({ cmd: z.literal('topic-groups'), layer: scopeSchema }),
  /** 一个主题里成员之间的链接（主题内的关系图），topic 是主题页的文件名，结果在 topicGraph。只读，同 topic-groups；没有这个主题回 not-found，索引读不出回 failed。 */
  z.object({ cmd: z.literal('topic-graph'), layer: scopeSchema, topic: z.string() }),
  /** 一个作用域的时间线（记忆查看「时间线」，实验），结果在 timeline。只读，同 topic-groups；主题索引读不出时结果是 unreadable。 */
  z.object({ cmd: z.literal('timeline'), layer: scopeSchema }),
  /**
   * 取一条转成任务的命令的结果（见 pending）：jobId 按不透明字符串查表。已落定回 `{ ok: true, cmd: 'await-job', result: <原命令的结果> }`，
   * 有效期内重复取得到同一份；没落定时最多等一会儿，到时回 pending（同一个 jobId）；查不到回 job-gone。
   * 自己不转任务、不进业务门禁、不重写视图。
   */
  z.object({ cmd: z.literal('await-job'), jobId: z.string() }),
])
export type MemoryCommand = z.infer<typeof memoryCommandSchema>

/** 带 allowCrossWorkspace 字段的命令。 */
export type CrossWorkspaceCommand = Extract<MemoryCommand, { cmd: CrossWorkspaceCmd }>
type CrossWorkspaceCmd = MemoryCommand extends infer C ? C extends { cmd: infer K } ? 'allowCrossWorkspace' extends keyof C ? K : never : never : never

/**
 * 可带跨项目确认的命令：服务端回 cross-workspace（什么都没动）时，界面确认后带 allowCrossWorkspace 重发。
 * 从命令 schema 推出：schema 里有 allowCrossWorkspace 字段的就是。
 */
export const CROSS_WORKSPACE_COMMANDS: ReadonlySet<CrossWorkspaceCmd> = new Set(
  memoryCommandSchema.options.flatMap(o => 'allowCrossWorkspace' in o.shape ? [o.shape.cmd.value as CrossWorkspaceCmd] : []),
)

/**
 * 条目还开着才能做的命令，not-found 算别处已处理：处理待决项的，not-found 只可能是条目已出了待决；按记忆 id 提升为全局的，
 * 只可能是那条记忆已不在那个项目里（别处已提升或删掉）；按记忆 id 留在本项目的，是那条已不是候选（别处已处理）；
 * 移到项目的同理，是那条已不在全局；忽略建议的，只可能是涉及的记忆已在别处删掉；「给出建议」、按要求生成的，是条目已出了待决或一方已在别处删掉；
 * 搁置读不出的文件的，是那个文件已修好或已不在；确认密钥误报的，是那条记忆已在别处删掉；不再提醒工作区卡的，是已在别处换过或叉掉。
 * undo 的 not-found 还可能是快照过期，不在其中。
 */
export const OPEN_ITEM_COMMANDS: ReadonlySet<MemoryCommand['cmd']> = new Set([
  'resolve', 'apply-proposal', 'promote', 'keep-local', 'dismiss-overflow', 'promote-memory', 'keep-local-memory', 'move-memory', 'ignore-advice', 'suggest',
  'draft-proposal', 'hold-unreadable', 'misreport-secret', 'dismiss-project-switch',
] as const)

/** 命令 → 整行文本（客户端发给 `remote.commands.execute`）。 */
export function encodeMemoryCommand(command: MemoryCommand): string {
  const { cmd, ...rest } = command
  return `/${MEMORY_COMMAND_NAME} ${cmd}${Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : ''}`
}

/** 命令名之后的原文（宿主 rawInput，含分隔空白）→ 命令；不合法时 detail 说明原因。 */
/** 读不出时也回开头的命令名（原样，未校验），调用方据此决定失败后的收尾。 */
export function parseMemoryCommand(rawInput: string): { ok: true; command: MemoryCommand } | { ok: false; cmd: string; detail: string } {
  const text = rawInput.trim()
  const space = text.search(/\s/)
  const cmd = space === -1 ? text : text.slice(0, space)
  const argText = space === -1 ? '' : text.slice(space).trim()
  let args: object = {}
  if (argText !== '') {
    let value: unknown
    try {
      value = JSON.parse(argText)
    } catch {
      return { ok: false, cmd, detail: `参数不是合法 JSON：${argText}` }
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, cmd, detail: '参数必须是 JSON 对象' }
    args = value
  }
  const parsed = memoryCommandSchema.safeParse({ ...args, cmd })
  if (!parsed.success) return { ok: false, cmd, detail: parsed.error.issues.map(i => `${i.path.join('.') || 'cmd'}: ${i.message}`).join('; ') }
  return { ok: true, command: parsed.data }
}

/** 命令错误码。 */
export const GUI_ERROR_CODES = [
  'invalid-args',       // 参数不符合 memoryCommandSchema
  'not-found',          // 条目或记忆不存在（可能已处理）
  'cross-workspace',    // 涉及其他项目且未带 allowCrossWorkspace，什么都没动
  'llm-unavailable',    // 体检、让模型改、「给出建议」、按要求生成拿不到模型
  'selection-unreadable', // 体检：设置里存的模型选择读不出，这次不调模型（同自动体检失败原因的 code）。什么都没动
  'llm-failed',         // 让模型改、按要求生成：模型报错，detail 带原话（已脱敏）
  'llm-invalid-output', // 让模型改、按要求生成：模型的输出不合要求的格式；整理计划：漏条、多条、承接或提问不合规则
  'subagent-readonly',  // 借的会话是子 agent，不可写
  'governance-disabled', // 体检已关闭：裁决、撤销、提升、移到项目、留在本项目、体检、忽略超限不可用
  'no-baseline',        // 「给出建议」、按要求生成垂直冲突：这条记忆对应的指令文件取不到或不存在。什么都没动
  'has-secret',         // forget 的目标含密钥（任一级），只能彻底删除：什么都没动，界面确认后改发 hard-delete；
                        // 直接改、直接合并、整理所选的应用的目标含密钥（界面上是遮盖后的正文）：什么都没动；让模型改、整理计划、「给出建议」、按要求生成的目标含密钥：不发给模型
  'not-editable',       // prepare-rule-edit：指令文件里那一句此刻不能改，或改后的一句不合格（原因见 notEditable）。什么都没动
  'lock-unavailable',   // apply-rule-edit、撤销改那一句：跨进程写锁此刻不可用，不改指令文件。什么都没动
  'write-failed',       // apply-rule-edit、撤销改那一句：替换那一行没写成（原因见 writeFailure），文件保持原样
  'stale',              // 直接改、直接合并、整理计划与应用：记忆在卡片加载后被改过；采纳建议：建议已换了一份，或两条在建议生成后被改过；按要求生成与应用：两条在卡片加载后或方案生成后被改过；任一类撤销（含等同撤销的恢复）：目标之后又被改过或已不在原处；切换项目记忆：那份已有工作区在用，或这个工作区换不了它。什么都没动（合并撤销中途被第三方改过的停在第三方的版本）
  'secret-critical',    // 直接改、直接合并、整理所选的应用、按要求应用的新内容含高危密钥：什么都没动；让模型改、整理计划、按要求生成的要求、此前的要求、计划、上一稿或上一份方案含高危密钥：不发给模型
  'secret-suspected',   // 直接改、直接合并、整理所选的应用、按要求应用的新内容含疑似密钥：什么都没动，用户确认后带 allowSecret 重发
  'claimed',            // 待决项正被另一次操作（别的标签页、宿主进程或体检）认领：什么都没动
  'busy',               // 体检：范围正在体检（别的体检认领着、没过期；「全部」有一个范围认领不到也算），或体检中途认领被别的进程接手。
                        // 没认领到时什么都没动；中途被接手的这次不再提交。和待决项的 claimed 是两回事。
                        // 撤销整理索引、记忆梦境的批次：那个范围正在整理、体检或做梦，或这批的索引操作还没记完账，什么都没动
  'target-taken',       // 移到项目：目标项目已有同 id 的记忆；撤销移到项目、提升为全局：全局已有同 id 的记忆（含最近删除）。什么都没动
  'ledger-incomplete',  // raise-conflict：待处理记录（账本）没读全，不建卡。什么都没动
  'ledger-ambiguous',   // raise-conflict：这一对以前有几次处理记录，说不准接哪一条，不建卡。什么都没动
  'failed',             // 真失败：执行器或读写报错，detail 带原话。撤销遇到「之后又被改过」不走这里，回 stale；最近删除的普通恢复（不等同撤销）快照后被改过仍回它
  'pending',            // 经插件自己的通道发来的命令一小段时间内没做完：还在做，结果凭 jobId 用 await-job 取。不是失败，界面不显示
  'job-gone',           // await-job：查不到这个 jobId（结果过了有效期、插件重载过、或从来没有）
  'outcome-unknown',    // 只由页面给出：连接断了，命令可能已经在服务端做完，结果取不回来，以视图为准
] as const
export type GuiErrorCode = (typeof GUI_ERROR_CODES)[number]

/** 说明界面落后于磁盘的失败码（卡片版本对不上、要动的已经不在）：什么都没动，但服务端会重写一次视图，客户端随之重读。 */
export const VIEW_BEHIND_CODES: ReadonlySet<GuiErrorCode> = new Set(['stale', 'not-found'])

/** 改指令文件里一句的两步命令。 */
export const RULE_EDIT_COMMANDS: ReadonlySet<string> = new Set(['prepare-rule-edit', 'apply-rule-edit'])

/**
 * 任何失败之后都重写视图的命令：改指令文件里一句的两步，「这两条互相矛盾」，梦境运行的还原和它的继续、回到还原前
 * （中途停下时已经写回了一部分）。
 */
const REWRITE_ON_FAILURE_COMMANDS: ReadonlySet<string> = new Set([...RULE_EDIT_COMMANDS, 'raise-conflict', 'restore-dreams-run', 'resume-dreams-restore', 'undo-dreams-restore'])

/**
 * 失败之后服务端会重写一次视图、客户端随之重读：界面落后于磁盘的失败码；改指令文件里一句的两步命令、「这两条互相矛盾」的任何失败
 * （条目可能已被别的操作结清或刚建出来，界面不能留着旧样子）；还原的两条命令的任何失败（还原的预览只读，服务端不重写，客户端多读一次）。
 */
export function isViewRewrittenAfterFailure(cmd: string, code: GuiErrorCode): boolean {
  return VIEW_BEHIND_CODES.has(code) || REWRITE_ON_FAILURE_COMMANDS.has(cmd)
}

/** 换作用域时越界去掉的关联和前提，一条记忆一项（只有 id）。 */
export const droppedLinksSchema = linkIdsSchema.extend({ id: z.string() })
export type DroppedLinksEntry = z.infer<typeof droppedLinksSchema>

/** 命令结果的形状：成功一种、失败一种；外层的完成信封、原结果各加各的检查（见下面两份）。 */
const commandResultShapes = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    cmd: z.string(),
    decisionId: z.string().optional(),
    memoryIds: z.array(z.string()).optional(),
    snapshotId: z.string().optional(),
    /**
     * apply-edits：只应用了一部分（中途失败、已写的没能全部退回）。memoryIds 只列仍是这次写下、记进账本可撤销的；
     * 回退之前已被别处接着改过的停在别处的版本，不进账本、不可撤销，列在 unrecordedIds。两者之外的都已退回或没写。
     * hard-delete、resolve 和 apply-proposal 删一方（和 isHardDeleted 一起给）：记忆已经彻底删除，但有快照、同 id 的副本、历史版本、记忆梦境的快照或待处理条目没处理到（读不出、写不进去、分不清是谁的），
     * 里面可能还有原文。
     * set-dreams、set-session-review 改「全部」：默认设置已经写下、已经生效，有项目没能跟着更新，同一个设置再提交一次就补齐。
     */
    isPartial: z.literal(true).optional(),
    unrecordedIds: z.array(z.string()).optional(),
    /** edit-memory / merge-memories：保留的那条写完后的文件（改了名称时文件名跟着变）；move-memory：移过去之后的文件。 */
    filePath: z.string().optional(),
    /**
     * resolve 两边都留：条目没有指纹（升级前导入的）、也现算不出（垂直冲突取不到这条记忆对应的指令文件），结论没记下、条目已移出账本，
     * 下次体检同一对还会报，也没有可撤销的条目。
     */
    isUnrecorded: z.literal(true).optional(),
    /** resolve、apply-proposal 删一方：败方含高危密钥，已物理删除、不可恢复，条目已移出账本，没有可撤销的条目。 */
    isHardDeleted: z.literal(true).optional(),
    /** resolve 带 keep：这次保留的身份，撤销时原样带回（undo 的 keepId）。 */
    keepId: z.string().optional(),
    /** draft-edit：模型给的改后稿。 */
    draft: memoryDraftSchema.optional(),
    /** draft-proposal：模型按要求给的处理方案（带依据版本，应用时原样带回）。 */
    proposal: requestedProposalSchema.optional(),
    /** draft-proposal：模型认为照这个要求做不到，只有一句说明（已遮疑似密钥），没有方案。 */
    infeasible: z.object({ reason: z.string() }).optional(),
    /** plan-edits：模型给的整理计划。 */
    plan: editPlanSchema.optional(),
    /** draft-plan：每个改写项一稿，按命令里 ops 的顺序。 */
    drafts: z.array(z.object({ memoryId: z.string(), draft: memoryDraftSchema })).optional(),
    /** model-info、draft-edit、plan-edits、draft-plan、suggest、draft-proposal：借来的会话用的模型名；拿不到名字时缺省（suggest 没调用模型时也缺省）。 */
    model: z.string().optional(),
    /** raise-conflict：这次的结果（见 RAISE_OUTCOMES），成功时都带 decisionId。 */
    raise: z.enum(RAISE_OUTCOMES).optional(),
    /** raise-conflict 的 created：卡上的建议此刻怎样（见 RAISE_SUGGESTIONS）。 */
    suggestion: z.enum(RAISE_SUGGESTIONS).optional(),
    /** scan：体检的说明码（如 baseline-truncated）。 */
    notes: z.array(z.enum(SCAN_NOTE_CODES)).optional(),
    /**
     * scan：本次新增的待处理项条数。新增 = 体检后有、体检前没有（按待处理项的身份比较，只看本次体检覆盖的作用域），
     * 不等于「体检查出来的」：体检期间别的会话写入引出的、时间推移刚越过「很久没确认」门槛的也算。
     * 用户忽略的建议不在待处理里，不算。pending = 严重 + 需处理，advice = 建议关注。
     * pendingLevel：新增的待处理都在同一档时给出那一档（界面的链接定位到它），分在两档或没有新增时缺省。
     * 收集视图出错时缺省（体检照常完成）。
     */
    added: z.object({
      pending: z.number().int().nonnegative(), advice: z.number().int().nonnegative(),
      pendingLevel: z.enum(['must-fix', 'your-call']).optional(),
    }).optional(),
    /** scan：本次体检覆盖各作用域的健康分（与健康视图同值，有密钥的作用域为 null），按健康视图的顺序；与 added 同时缺省。 */
    scores: z.array(z.object({ layer: scopeSchema, score: z.number().nullable() })).optional(),
    /** 本次检查中由梦境负责的范围；设置读不全时覆盖写 unreadable。 */
    dreamsScopes: z.array(z.object({ scope: scopeSchema, coverage: dreamsCoverageSchema })).optional(),
    /** scan：内容检查分了批时的批数，各作用域相加。 */
    semanticBatches: z.number().int().positive().optional(),
    /** scan：宿主流 usage 块报的实际用量合计（所有批次、重试、跨项目重复检查）；宿主一次都没报时缺省，不拿估算顶替。 */
    usageTokens: z.number().int().nonnegative().optional(),
    /**
     * organize-index：这次做成了几个索引操作（applied）、落盘时对不上而跳过的（skipped）。中途停下时带 isPartial，已做成的照样可撤。
     */
    organized: z.object({ applied: z.number().int().nonnegative(), skipped: z.number().int().nonnegative() }).optional(),
    /** run-dreams：这次运行的结果，取值同手动运行的结果（另有 sessions-running：有会话在跑、没运行）。 */
    dreams: z.object({
      kind: z.enum(DREAMS_RUN_KINDS),
      runId: z.string().optional(),
      usageTokens: z.number().int().nonnegative().optional(),
      modelFallback: modelFallbackSchema.optional(),
    }).optional(),
    /** list-unlinked-projects：没有工作区在用的项目。 */
    unlinkedProjects: z.array(unlinkedProjectSchema).optional(),
    /** list-review-sessions：本项目可回看的会话。 */
    reviewSessions: reviewSessionsSchema.optional(),
    /** mark-no-review：改成了的、没改成的会话。 */
    noReview: z.object({ changed: z.array(z.string()), failed: z.array(z.string()) }).optional(),
    /** confirm-memories：逐条对应请求中的位置，同 id 的不同副本也各有一项。 */
    confirmMemories: z.array(z.object({
      memoryId: z.string(), outcome: z.enum(['confirmed', 'not-found', 'cross-workspace']),
    })).optional(),
    /** review-drafts：逐份的结果，顺序同命令里的 items。 */
    reviewDrafts: z.array(z.object({
      decisionId: z.string(), itemId: z.string(), outcome: z.enum(REVIEW_DRAFT_OUTCOMES), memoryId: z.string().optional(), receiptOp: z.string().optional(),
    })).optional(),
    /**
     * restore-dreams-run：这次还原（或预览）的条数，和实际写回用同一套规划。restored 回到运行前（完整还原是之后改过、回到当时样子的），
     * created 移进最近删除（梦境新建的；完整还原是之后新存的），changedAfter 其中之后又改过（只有默认选项算），skipped 不会还原
     * （已彻底删除、换了位置或已被你删除）；skippedItems 是跳过的那几条和原因（开放取值）；laterRuns 是一并还原的之后几次运行，没有时不带。
     */
    dreamsRestore: restoreCountsSchema.optional(),
    /** restore-dreams-run 带 option: full 的预览：完整还原的条数，形状同 dreamsRestore。 */
    dreamsRestoreFull: restoreCountsSchema.optional(),
    /** undo-dreams-restore：放回还原前的条数（清单里此刻还在的）和其中还原之后又改过撤回会改回的部分的（只上锁、调注入档位的不算）；historyOnly 只放回历史版本的几条，没有时不带。 */
    dreamsRestoreUndo: z.object({ restored: z.number().int().nonnegative(), changedAfter: z.number().int().nonnegative(), historyOnly: z.number().int().positive().optional() }).optional(),
    /** dreams-report：运行报告。 */
    dreamsReport: dreamsReportSchema.optional(),
    /** prepare-rule-edit：凭据 id 和确认块要显示的内容（发现路径；真实路径和它不同时另给；改前改后整行；所在小节的标题路径）。 */
    ruleEditPrepared: z.object({
      credentialId: z.string(), fileName: z.string(), discoveredPath: z.string(), realPath: z.string().optional(),
      beforeLine: z.string(), afterLine: z.string(), headings: z.array(z.string()),
    }).optional(),
    /**
     * apply-rule-edit：applied 已改、条目已结清（operationId 交给撤销）；rolled-back 没记下、已把那一句改回原样，条目仍未决；
     * written-unrecorded 文件已改但没记下，卡上撤销不了（beforeLine 是原来那一句）。source 是改法的来源。
     * undo 撤销改那一句：reverted-unrecorded 那一句已改回，但条目没能回到未决。
     */
    ruleEdit: z.discriminatedUnion('outcome', [
      z.object({ outcome: z.literal('applied'), operationId: z.string(), fileName: z.string(), source: z.enum(PROPOSAL_SOURCES) }),
      z.object({ outcome: z.literal('rolled-back'), fileName: z.string(), source: z.enum(PROPOSAL_SOURCES) }),
      z.object({ outcome: z.literal('written-unrecorded'), fileName: z.string(), beforeLine: z.string(), source: z.enum(PROPOSAL_SOURCES) }),
      z.object({ outcome: z.literal('reverted-unrecorded'), fileName: z.string() }),
    ]).optional(),
    /** undo 撤销一次整理索引：之后又被改过、没撤的操作数；全部撤掉时缺省。 */
    undoSkipped: z.number().int().positive().optional(),
    /**
     * promote、promote-memory（提升为全局）、move-memory（全局移到项目）：换了作用域之后够不着、去掉的关联和前提；
     * undo（撤销提升、撤销移到项目）：放回原作用域后仍够不着、去掉的。没去掉的时候缺省。
     */
    droppedLinks: z.array(droppedLinksSchema).optional(),
    /** memory-detail：这条记忆的详情。 */
    detail: memoryDetailSchema.optional(),
    /** read-version：读到的那一版，或读不出、没找到。 */
    version: versionReadSchema.optional(),
    /** topic-groups：这个作用域的主题分组。 */
    topics: topicGroupsSchema.optional(),
    /** topic-graph：这个主题里成员之间的链接。 */
    topicGraph: topicGraphSchema.optional(),
    /** timeline：这个作用域各主题的泳道。 */
    timeline: timelineSchema.optional(),
    /** list-models：能选的模型，按提供方分组。 */
    providers: modelChoicesSchema.optional(),
    /** dialogue-records-state：对话记录库的状态（见 DialogueStoreState）；第一次在建时带已收进来的会话数。 */
    dialogueRecords: z.union([
      z.object({ status: z.enum(['none', 'ready', 'rebuilding']) }),
      z.object({ status: z.literal('building'), sessions: z.number().int().nonnegative() }),
    ]).optional(),
    /** semantic-test：连上了交回向量维度，没连上交回原因。 */
    semanticTest: semanticTestSchema.optional(),
    /** semantic-ollama：本机 Ollama 有没有、装了哪些模型。 */
    ollama: ollamaDetectionSchema.optional(),
    /** semantic-state：语义检索的进度和规模。 */
    semanticState: semanticStateSchema.optional(),
    /** search-output-state：检索输出上限的生效情况。 */
    searchOutput: searchOutputStateSchema.optional(),
    /** search-output-state：宿主的官方会话工具（HOST_SESSION_TOOL_NAMES）是不是开着，每次现查；判断不了时（0.4.0 之前的宿主）不带。 */
    hasHostSessionTools: z.boolean().optional(),
    /** migrate-type：这次改了类型或移到最近删除的条数。 */
    migrated: z.number().int().nonnegative().optional(),
    /** migrate-type forget：含密钥、没有移动的条数。 */
    skippedSecrets: z.number().int().nonnegative().optional(),
    /** info：记忆根目录、视图目录与各视图文件的绝对路径（checkups 是体检视图，session 是发命令的这个会话的视图）、视图版本。 */
    info: z.object({
      memoryRoot: z.string(),
      viewDir: z.string(),
      views: z.object({ pending: z.string(), health: z.string(), library: z.string(), deleted: z.string(), checkups: z.string().optional(), session: z.string().optional() }),
      version: z.number(),
    }).optional(),
    /** refresh-views：服务端当前用的记忆根目录（和 info 给的一样），界面据此发现缓存的根过期。旧版本的服务端不带。 */
    memoryRoot: z.string().optional(),
    /** await-job：原命令的结果，原样（成功或失败都在这里，外层的 ok 只说明这次取到了）。 */
    result: z.unknown().optional(),
  }),
  z.object({
    ok: z.literal(false),
    cmd: z.string().optional(),
    code: z.enum(GUI_ERROR_CODES),
    /** cross-workspace：被拒的记录。 */
    rejected: z.array(z.object({ id: z.string(), workspacePath: z.string() })).optional(),
    /** 宿主或执行器的原话，界面原样显示。 */
    detail: z.string().optional(),
    /** stale、not-found：对不上或找不到的那几条（整理所选的三条命令、让模型改），界面据此等视图换成最新内容、移出清单。 */
    memoryIds: z.array(z.string()).optional(),
    /**
     * undo 被挡住时挡在哪条记忆、为什么（所有撤销入口都带，界面按 reason 选说法）。changed 之后又改过，expired 改前版本过了保留期，
     * kept-third-party 逐条还原到它时被别处抢先改了，deleted 这条此刻在最近删除里（恢复后才能撤），member-deleted 记忆梦境的这一组
     * 有记忆已彻底删除（整批撤销时是剩下的组都这样，一组都撤不了），premise 有在用的记忆把它现在这一版记成了依据、撤销会让那些记忆的依据对不上
     * （dependents 点名前几条、dependentCount 是总数），unreadable 有记忆文件读不出、查不全有没有这样的记忆（path 是读不出的目录、或读不出的文件所在的目录，不带文件名，目录名里的密钥遮掉）。
     * op 是挡住的那条回执，按回执撤的（记忆梦境、变更集）才有：记忆梦境的界面据此说明卡在哪一项、可以先逐项撤其余的。
     */
    undoBlock: z.object({
      op: z.string().optional(),
      memoryId: z.string(),
      reason: z.enum(['changed', 'expired', 'kept-third-party', 'member-deleted', 'deleted', 'premise', 'unreadable']),
      dependents: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
      dependentCount: z.number().optional(),
      path: z.string().optional(),
    }).optional(),
    /** apply-rule-edit 的 stale：凭据不存在、过期或用过（含换了执行实例），界面可以重新准备；不带时是内容、来源或依据失效。 */
    isCredentialLost: z.literal(true).optional(),
    /** not-editable：那一句不能改的原因。 */
    notEditable: z.enum(RULE_EDIT_BLOCK_REASONS).optional(),
    /** write-failed：没写成的原因。 */
    writeFailure: z.enum(RULE_EDIT_WRITE_FAILURES).optional(),
    /** scan、organize-index 的 busy：不是别处在体检或整理，而是另有原因（见 BUSY_REASONS），界面按它换说法。 */
    busyReason: z.enum(BUSY_REASONS).optional(),
    /** pending：取结果的凭据，用 await-job 取。 */
    jobId: z.string().optional(),
  }),
])

/** 任务协议自己的码：只出现在 await-job 的这一层回应里，不是哪条命令的最终结果。 */
const JOB_PROTOCOL_CODES: ReadonlySet<GuiErrorCode> = new Set(['pending', 'job-gone', 'outcome-unknown'])

/**
 * await-job 取到的原结果：原命令的成功、失败（含不带 cmd 的兜底失败）。不是又一层完成信封，也不带任务协议的码。
 * 只看这一层（原结果里的 result 字段不往下校验），嵌套多深都在第一层就拒绝。
 */
const originalResultSchema = commandResultShapes.superRefine((r, ctx) => {
  if (r.ok ? r.cmd === 'await-job' : JOB_PROTOCOL_CODES.has(r.code)) ctx.addIssue({ code: 'custom', message: '不是原命令的最终结果' })
})

export const memoryCommandResultSchema = commandResultShapes.superRefine((r, ctx) => {
  // pending 没有凭据就取不了结果；await-job 取到的必须带一份原命令的最终结果：不然按回应不合契约处理
  if (!r.ok && r.code === 'pending' && (r.jobId ?? '') === '') ctx.addIssue({ code: 'custom', path: ['jobId'], message: 'pending 要带非空 jobId' })
  if (r.ok && r.cmd === 'await-job' && !originalResultSchema.safeParse(r.result).success) {
    ctx.addIssue({ code: 'custom', path: ['result'], message: 'await-job 要带原命令的结果' })
  }
})
export type MemoryCommandResult = z.infer<typeof memoryCommandResultSchema>
