import { z } from 'zod'
import { isFactTime } from '../record-schema.ts'
import { GLOBAL_SCOPE_KEY } from '../scope.ts'
import { CONTENT_LENGTH_HINT, isContentLong } from '../save-signals.ts'
import { detectSecrets, SECRET_MASK } from '../secrets.ts'
import type { OpBasis } from './changeset.ts'
import { DRILL_FIND_HITS } from './drill-down.ts'
import type { DrillAnchor } from './drill-down.ts'
import type { ResolveCursor } from './dreams-records.ts'
import type { EvidenceKind } from './dreams-tiers.ts'
import { oneLine, TIDY_SUMMARY_MAX, TIDY_TAGS_MAX } from './dreams-tidy.ts'
import { TIER_CHANGE_KINDS } from './schema.ts'
import { reportedTokens } from './semantic-scan.ts'
import type { ReportedUsage } from './semantic-scan.ts'
import type { DialogueRef } from './session-excerpt.ts'
import { conclusionKey, currentMark, findSameConclusion } from './session-review.ts'
import type { ReviewSessionEntry } from './session-review.ts'

// 编号是否发过、种类对不对，留给本场的编号表判断，和形状错误分开报。
const memory = z.string().describe('本场记忆编号，如 m1。')
const finding = z.string().describe('本场发现编号，如 f1。')
const reason = z.string().describe('用一句话向本人说明理由和依据。提到本人写「你」，记忆用名称称呼。')
const evidence = z.array(z.string(), { error: issue => issue.input === undefined ? 'evidence-missing' : undefined })
  .min(1, 'evidence-missing').describe('只列用户本人表明这个意思的消息编号，如 e1。助手的问话、复述留作上下文，程序会自己取原话前一句。')
const cited = { evidence, source: z.enum(['stated', 'inferred']).describe('本人表态填 stated，推断、转述或粘贴的材料填 inferred。'), reason }
const factTime = z.string().describe('事实发生的时间，按原话的精度写 YYYY、YYYY-MM、YYYY-MM-DD 或带时刻的 ISO 8601。')
const name = z.string().describe('简短的记忆标题。')
const summary = z.string().describe(`用一句话概括正文，最多 ${TIDY_SUMMARY_MAX} 字。`)
const content = z.string().describe(`完整正文，最多 ${CONTENT_LENGTH_HINT} 个字符。用书面陈述句，提到本人写「用户」。`)
const draft = { content, summary, name: name.optional() }
const correction = {
  action: z.literal('correct'),
  change: z.enum(TIER_CHANGE_KINDS).describe('state-change 表示旧说法当时成立，后来变了，旧内容留作历史版本。成对处理时，旧的那条并入较新一条的历史版本，原条目移入最近删除。correct 表示旧说法当时就不对，改正旧的那条。'),
  isUncertain: z.boolean().optional().describe('拿不准时填 true，交给本人决定。'),
}
const itemSchema = z.union([
  z.strictObject({ action: z.literal('keep'), memory: memory.optional(), finding: finding.optional(), reason })
    .refine(item => item.memory !== undefined || item.finding !== undefined, '请指定 memory 或 finding'),
  z.strictObject({
    action: z.literal('refine'), memory,
    add: z.string().optional().describe(`和 past 二选一。接在原文后面，只写要补的那几句，合起来最多 ${CONTENT_LENGTH_HINT} 个字符。`),
    summary: summary.optional(),
    past: z.strictObject({
      content: z.string().describe(`写当时的状态，最多 ${CONTENT_LENGTH_HINT} 个字符。`), summary, factTime,
    }).optional().describe('和 add 二选一。原话说明了过去某时的状态和时间，当前记忆和历史版本里都没有时，补成一个过去的版本。'),
    ...cited,
  }).refine(item => (item.add === undefined) !== (item.past === undefined), '请在 add 和 past 中选一项'),
  z.strictObject({
    ...correction, finding, newer: z.string().describe('两条中说法更新的那条记忆的 m 编号。'),
    subject: z.string().describe('两条记忆讲的同一个主体。'), dimension: z.string().describe('两种说法互相矛盾的同一个方面。'),
    draft: z.strictObject({ ...draft, summary: summary.optional() }).optional().describe('change 为 correct 时，给出旧的那条改正后的稿。'),
    evidence, reason,
  }),
  z.strictObject({ ...correction, memory, finding: finding.optional(), ...draft, factTime: factTime.optional(), ...cited }),
  z.strictObject({ action: z.literal('suggest-merge'), memories: z.array(memory).min(2).refine(ids => new Set(ids).size >= 2, '请提供至少两条不同的记忆')
    .describe('建议合并的至少两条不同记忆的编号。'), reason }),
  z.strictObject({
    action: z.literal('create'), ...draft, type: z.string().describe('从本场可用类型里选一个。'), name,
    tags: z.array(z.string()).describe(`便于查找的别名或同义词，最多 ${TIDY_TAGS_MAX} 个。`), factTime: factTime.optional(), ...cited,
  }),
  z.strictObject({ action: z.literal('corroborate'), memory, ...cited }),
  z.strictObject({ action: z.literal('suggest-promote'), memory, reason }),
])

/** 注册和校验共用。由执行器传入一次应用的操作上限，新建另限三项，结论留给报告展示。 */
export function dreamSubmitSchema(maxOps: number) {
  const noteLimit = '结论最多 500 字'
  const createLimit = '其中 create 最多 3 项'
  return z.strictObject({
    outcome: z.enum(['changes', 'no-change', 'incomplete']).describe('有改动填 changes，无需改动填 no-change，尚未查完填 incomplete。'),
    note: z.string().refine(note => [...note].length <= 500, noteLimit).describe('执行前给本人看。用两三句话说清看了什么、要改什么、为什么。提到本人写「你」，用记忆名称，省去编号和工具名。最多 500 字。'),
    items: z.array(itemSchema).max(maxOps).refine(items => items.filter(item => item.action === 'create').length <= 3, createLimit).describe('完整计划最多 ' + maxOps + ' 项，' + createLimit + '。'),
  })
}

/** 形状合格的计划。编号只在发放它的那一场有效。 */
export type DreamSubmit = z.infer<ReturnType<typeof dreamSubmitSchema>>
type Item = DreamSubmit['items'][number]

/** 五类编号指向的资料。记忆按副本认，发现和出处里的记忆用本场编号，消息只存实际给出的片段。 */
export interface InvestigationRecords {
  m: OpBasis & {
    fullRead: boolean; content: string; locked: boolean; held: boolean
    /** contentAnchorOf 能找到写下当前内容的出处，只有补证或历史出处时为假。 */
    hasCurrentSource: boolean
  }
  f: ResolveCursor & { memories: readonly [string, string]; conclusion: string }
  h: Pick<DialogueRef, 'sessionId' | 'seq'>
  s: {
    memory: string; anchor: DrillAnchor; state: 'unread' | 'read' | 'unavailable' | 'retry'
    /** 由发号方标明是否为 contentAnchorOf 选中的那一处。 */
    isContentAnchor: boolean
  }
  /** 从出处读到的消息保留记忆编号和出处编号，补回时据此认锚的种类。对话搜索没有这两个编号。 */
  e: DialogueRef & { kind: EvidenceKind; truncated?: boolean } & ({ memory: string; source: string } | { memory?: undefined; source?: undefined })
}

/** 每一类独立编号，同一场的读写双方传递最新的表。 */
export type InvestigationRefs = { [K in keyof InvestigationRecords]: ReadonlyMap<string, InvestigationRecords[K]> }

/** 每开一场重新发号，上一场的资料不带过来。 */
export function newInvestigationRefs(): InvestigationRefs {
  return { m: new Map(), f: new Map(), h: new Map(), s: new Map(), e: new Map() }
}

/** 返回编号和新表。列表重复命中同一副本沿用原号，读全文才更新快照。 */
export function issueRef<K extends keyof InvestigationRecords>(refs: InvestigationRefs, kind: K, value: InvestigationRecords[K]) {
  const table: ReadonlyMap<string, InvestigationRecords[K]> = refs[kind]
  let ref = kind + (table.size + 1)
  if ('memoryId' in value) {
    for (const [key, row] of refs.m) {
      if (row.memoryId !== value.memoryId || row.scopeKey !== value.scopeKey) continue
      if (!value.fullRead) return { ref: key, refs }
      ref = key
      break
    }
  }
  return { ref, refs: { ...refs, [kind]: new Map(table).set(ref, value) } }
}

function sourceChecked(source: InvestigationRecords['s']): boolean {
  return source.state === 'read' || source.state === 'unavailable'
}

/** 更新已发号的出处，原表不变。换词再读时暂时失败，不抹掉本场已读过或确认读不到的事实。 */
export function setSourceState(
  refs: InvestigationRefs, source: string, state: Exclude<InvestigationRecords['s']['state'], 'unread'>,
): InvestigationRefs {
  const row = refs.s.get(source)!
  if (state === 'retry' && sourceChecked(row)) return refs
  return { ...refs, s: new Map(refs.s).set(source, { ...row, state }) }
}

/** 执行器提供本范围的账本和记忆快照。历史只带待定、已忽略、采纳后撤销或整串还原的记录。 */
export interface InvestigationContext {
  refs: InvestigationRefs
  types: ReadonlySet<string>
  scopeKey: string
  /** 回看关闭时没有代次。会话的水位和结论都按当前代次查。 */
  reviewGen: number | undefined
  reviews: ReadonlyMap<string, ReviewSessionEntry>
  undoneMerges: ReadonlySet<string>
  history: readonly {
    memoryId?: string; sessionId: string; seqs: readonly number[]
    /** 待定稿为真，已忽略、撤销或还原的记录为假。 */
    isPending: boolean
  }[]
  quotaLeft: number
  /** 本次运行已经占过名额的记忆，再改不重复扣。 */
  changedIds: ReadonlySet<string>
}

/** 每项报第一个能改正的问题。整份的形状或项数错误没有下标。 */
export type SubmissionError = {
  index?: number
  /** 形状或正文错误时指出字段和改法，不包含提交的值。 */
  detail?: string
  code: 'malformed' | 'unknown-ref' | 'evidence-missing' | 'not-read' | 'out-of-scope' | 'duplicate-target'
    | 'evidence-elsewhere' | 'cross-session' | 'review-off' | 'locked' | 'held' | 'text-unusable' | 'has-secret'
    | 'undone-before' | 'handled-before' | 'proposed-before' | 'quota'
}

type Code = SubmissionError['code']
type Memory = InvestigationRecords['m']
type Finding = InvestigationRecords['f']
type Message = InvestigationRecords['e']

// 查过历史版本不代表查过现在的说法；暂时读不出也不能当成确认读不到。
function pairRead(refs: InvestigationRefs, finding: Finding): boolean {
  return finding.memories.every(memory => !refs.m.get(memory)!.hasCurrentSource || [...refs.s.values()].some(s =>
    s.memory === memory && s.isContentAnchor && sourceChecked(s)))
}

function mentioned(item: Item, finding: Finding | undefined): readonly string[] {
  if ('memories' in item) return item.memories
  if (finding && (item.action === 'keep' || 'newer' in item)) return finding.memories
  return 'memory' in item && item.memory !== undefined ? [item.memory] : []
}

function textProblem(item: Item, target: Memory | undefined, types: ReadonlySet<string>): SubmissionError | undefined {
  const unusable = (detail: string): SubmissionError => ({ code: 'text-unusable', detail })
  // 保留理由只进报告，和整场结论一样在落盘前遮盖。
  const fields = item.action === 'keep' ? [] : [item.reason]
  if (item.action === 'create') {
    if (!types.has(item.type)) return unusable('type 请从本场可用类型里选一个')
    if (item.tags.length > TIDY_TAGS_MAX) return unusable('tags 最多 ' + TIDY_TAGS_MAX + ' 个')
    fields.push(item.type, ...item.tags)
  }
  if ('newer' in item) {
    if (item.change === 'correct' && !item.draft) return unusable('draft 请给出旧的那条改正后的稿')
    fields.push(item.subject, item.dimension)
  }
  const draft = 'newer' in item ? item.draft : item.action === 'refine' ? item.past ?? { content: item.add!, summary: item.summary }
    : 'content' in item ? item : undefined
  if (draft !== undefined) {
    const text = draft.content.trim()
    const append = item.action === 'refine' && item.add !== undefined
    const content = append ? target!.content + '\n' + text : text
    const summary = oneLine(draft.summary ?? '')
    const original = target?.content.trim().replace(/\r\n?/g, '\n')
    const normalized = text.replace(/\r\n?/g, '\n')
    if (!text) return unusable(append ? 'add 请填写要补的句子' : 'content 请填写正文')
    if (append && original && normalized.includes(original)) return unusable('add 里重复了原文，请只写要补的句子')
    if (normalized === original) return unusable('content 和原文相同，请写出变化')
    if (isContentLong(content)) return unusable((append ? 'add 接上原文后' : 'content') + '最多 ' + CONTENT_LENGTH_HINT + ' 个字符')
    if ('content' in item && !summary) return unusable('summary 请用一句话概括正文')
    if (item.action === 'refine' && item.past && !summary) return unusable('past.summary 请用一句话概括当时的状态')
    if ([...summary].length > TIDY_SUMMARY_MAX) return unusable('summary 最多 ' + TIDY_SUMMARY_MAX + ' 字')
    if ('factTime' in draft && draft.factTime !== undefined && !isFactTime(draft.factTime)) {
      return unusable('factTime 请写 YYYY、YYYY-MM、YYYY-MM-DD 或带时刻的 ISO 8601')
    }
    fields.push(content, summary)
    if ('name' in draft && draft.name !== undefined) {
      const name = oneLine(draft.name)
      if (!name) return unusable('name 请填写简短的标题')
      fields.push(name)
    }
  }
  if (fields.some(t => t.includes(SECRET_MASK))) return unusable('文字含遮盖占位，请改用读到的有效内容')
  if (detectSecrets(fields.join('\n')).length > 0) return { code: 'has-secret' }
}

type ConclusionItem = Extract<Item, { action: 'create' | 'corroborate' } | { action: 'correct'; memory: string }>

/** 登记和查重共用这份正文。单条纠错取提交的原稿，补证取读到的目标正文。 */
export function submissionContent(item: ConclusionItem, refs: InvestigationRefs): string {
  return item.action === 'corroborate' ? refs.m.get(item.memory)!.content : item.content
}

function historyProblem(
  item: Item, target: Memory | undefined, finding: Finding | undefined, messages: Message[], ctx: InvestigationContext,
): Code | undefined {
  if (item.action === 'correct' && finding && ctx.undoneMerges.has(finding.conclusion)) return 'undone-before'
  if (messages.length === 0) return

  const { sessionId } = messages[0]
  const seqs = messages.map(m => m.seq)
  const entry = ctx.reviews.get(sessionId)
  const review = item.action === 'create' || item.action === 'corroborate'
  if (ctx.reviewGen !== undefined && entry && (review || (item.action === 'correct' && 'memory' in item))) {
    const content = submissionContent(item, ctx.refs)
    const key = conclusionKey({ scopeKey: ctx.scopeKey, sessionId, seqs, content })
    if (findSameConclusion(entry.conclusions, { key, seqs, content }, ctx.reviewGen)) return 'handled-before'
  }

  // 水位越过后结论身份会被清掉。新建和补证这时按依据查，原来的目标可能已经删了。
  const mark = review ? currentMark(entry, ctx.reviewGen!) : undefined
  for (const row of ctx.history) {
    const sameTarget = row.memoryId === target?.memoryId
    const overlaps = (m: Message) => row.sessionId === m.sessionId && row.seqs.includes(m.seq)
    if (row.isPending) {
      if ((item.action === 'create' || sameTarget) && messages.some(overlaps)) return 'proposed-before'
    } else if (review) {
      // 新旧消息混用时，只看与这条记录重叠的那句是否已过水位。
      if (mark && messages.some(m => m.seq <= mark.seq && overlaps(m))) return 'undone-before'
    } else if (!('newer' in item) && sameTarget && messages.some(overlaps)) return 'undone-before'
  }
}

// 联合类型会列出每个意图的错误。先排除意图不符的分支，两种纠错再取问题较少的那一种。
function shapeError(issues: z.core.$ZodIssue[], index?: number): SubmissionError {
  const at = index === undefined ? {} : { index }
  const root = index === undefined ? '' : 'items[' + index + ']'
  const first = issues[0]
  if (first.code === 'invalid_union') {
    const matching = first.errors.filter(branch => !branch.some(e => e.path[0] === 'action'))
    if (!matching.length) return { ...at, code: 'malformed', detail: root + '.action 请填写参数表中的意图' }
    issues = matching.sort((a, b) => a.length - b.length)[0]
  }
  const issue = issues.find(e => e.message !== 'evidence-missing')
  if (!issue) return { ...at, code: 'evidence-missing' }

  // 路径只用契约里的字段和数组下标。额外键也可能含原文，只点名已知的误传字段。
  let path = root
  for (const key of issue.path) path += typeof key === 'number' ? '[' + key + ']' : (path ? '.' : '') + String(key)
  let hint = '请按参数表填写'
  if (issue.code === 'unrecognized_keys') {
    const key = issue.keys.find(k => ['path', 'scope', 'force', 'id', 'fingerprint'].includes(k))
    if (key) path += (path ? '.' : '') + key
    hint = '有多余字段，请只保留参数表中的字段'
  } else if (issue.code === 'custom') hint = issue.message
  else if (issue.code === 'too_big') hint = '最多 ' + issue.maximum + ' 项'
  else if (issue.code === 'too_small') hint = '至少 ' + issue.minimum + ' 项'
  else if (issue.code === 'invalid_value') hint = '请填写 ' + issue.values.join(' 或 ')
  else if (issue.code === 'invalid_type') {
    const kind = issue.expected === 'string' ? '字符串' : issue.expected === 'array' ? '数组' : issue.expected === 'boolean' ? '布尔值' : '对象'
    hint = '请填写' + kind
  }
  return { ...at, code: 'malformed', detail: (path || '提交参数') + ' ' + hint }
}

/** 校验整份计划。逐项报错，下标从零开始；有任何一项没过就不返回计划。 */
export function validateSubmission(schema: ReturnType<typeof dreamSubmitSchema>, input: unknown, ctx: InvestigationContext):
  | { ok: true; plan: DreamSubmit } | { ok: false; errors: SubmissionError[] } {
  const parsed = schema.safeParse(input)
  const errors: SubmissionError[] = []
  const { refs } = ctx
  const memories = new Set<string>()
  const findings = new Map<string, 'single' | 'pair'>()
  let quota = ctx.quotaLeft

  function problem(item: Item): Code | SubmissionError | undefined {
    const f = 'finding' in item ? item.finding : undefined
    const finding = f === undefined ? undefined : refs.f.get(f)
    const ids = mentioned(item, finding)
    const messages: Message[] = []
    if ('evidence' in item) {
      for (const e of item.evidence) {
        const message = refs.e.get(e)
        if (!message) return 'unknown-ref'
        if (message.memory !== undefined && refs.m.get(message.memory)!.scopeKey !== ctx.scopeKey) return 'out-of-scope'
        messages.push(message)
      }
    }
    if ((f !== undefined && !finding) || ids.some(m => !refs.m.has(m))
      || (finding && 'newer' in item && !finding.memories.includes(item.newer))
      || (finding && 'memory' in item && item.memory !== undefined && !finding.memories.includes(item.memory))) return 'unknown-ref'

    const single = item.action === 'correct' && 'memory' in item
    const targetRef = 'newer' in item ? finding!.memories.find(m => m !== item.newer)
      : 'memory' in item && item.action !== 'keep' && item.action !== 'suggest-promote' ? item.memory : undefined
    const target = targetRef === undefined ? undefined : refs.m.get(targetRef)!
    // 建议也只说这次范围里的记忆：报告按范围取名字，全局的已经不用再提升。
    const suggested = item.action === 'suggest-merge' ? item.memories : item.action === 'suggest-promote' ? [item.memory] : []
    if (suggested.some(m => refs.m.get(m)!.scopeKey !== ctx.scopeKey) || (target && target.scopeKey !== ctx.scopeKey) || (single && ctx.scopeKey === GLOBAL_SCOPE_KEY)) return 'out-of-scope'
    if ((target && !target.fullRead) || (finding && !single && !pairRead(refs, finding))) return 'not-read'

    // 提到两边不一定占用两边。保留只占发现，纠错改旧的一边，并成版本还要占新的一边。
    const occupied = finding && item.action === 'keep' ? []
      : 'newer' in item && item.change === 'correct' ? [targetRef!] : ids
    // 两边各交一项单条纠错时只共享发现，不能共享目标记忆。
    if (occupied.some(id => memories.has(id)) || (f !== undefined && findings.has(f) && !(single && findings.get(f) === 'single'))) {
      return 'duplicate-target'
    }
    for (const id of occupied) memories.add(id)
    if (f !== undefined) findings.set(f, single ? 'single' : 'pair')

    if ('newer' in item) {
      if (messages.some(m => m.memory === undefined || !finding!.memories.includes(m.memory))) return 'evidence-elsewhere'
    } else if (messages.some(m => m.sessionId !== messages[0].sessionId)) return 'cross-session'
    if ((item.action === 'create' || item.action === 'corroborate') && ctx.reviewGen === undefined) return 'review-off'
    if (item.action === 'refine' && target!.locked) return 'locked'
    if (target?.held) return 'held'
    const issue = textProblem(item, target, ctx.types) ?? historyProblem(item, target, finding, messages, ctx)
    if (issue) return issue
    // 只有走变更集改已有记忆才占名额。补回历史版本另记回执，不动当前记忆。
    if ('source' in item && item.source === 'inferred') return
    if (target && !(item.action === 'refine' && item.past) && !ctx.changedIds.has(target.memoryId) && --quota < 0) return 'quota'
  }

  function check(item: Item, index: number) {
    const issue = problem(item)
    if (issue) errors.push(typeof issue === 'string' ? { index, code: issue } : { index, ...issue })
  }
  if (parsed.success) {
    parsed.data.items.forEach(check)
    return errors.length ? { ok: false, errors } : { ok: true, plan: parsed.data }
  }
  // 形状错误也逐项报，避免其中一项漏填依据，遮住其余项的退回原因。
  const top = parsed.error.issues.filter(issue => issue.path.length < 2)
  if (top.length) return { ok: false, errors: [shapeError(top)] }
  const items = (input as { items: unknown[] }).items
  items.forEach((raw, index) => {
    const result = itemSchema.safeParse(raw)
    if (result.success) return check(result.data, index)
    errors.push(shapeError(result.error.issues, index))
  })
  return { ok: false, errors }
}

function compareCursor(a: ResolveCursor, b: ResolveCursor): number {
  return a.firstSeenAt - b.firstSeenAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** 从上次挂账时刻、条目编号的严格后继开始，走到末尾再绕回。 */
export function investigationPairs<T extends ResolveCursor>(entries: readonly T[], after: ResolveCursor | undefined): T[] {
  const sorted = entries.toSorted(compareCursor)
  const start = after === undefined ? 0 : Math.max(0, sorted.findIndex(e => compareCursor(e, after) > 0))
  return [...sorted.slice(start), ...sorted.slice(0, start)]
}

/** 传整次运行依次给出的发现，以及任一边试读过的条目编号（含暂时失败）。没有试读就不写位置。 */
export function advanceInvestigationCursor(offered: readonly ResolveCursor[], attempted: ReadonlySet<string>): ResolveCursor | undefined {
  const seen = new Set<string>()
  let cursor
  for (const { firstSeenAt, id } of offered) {
    if (seen.has(id) || !attempted.has(id)) continue
    seen.add(id)
    cursor = { firstSeenAt, id }
  }
  return cursor
}

/** 输入本场的缺口编号和剩余出处名额。换回账本条目和记忆的编号，供下一场重新发号。 */
export function unreachedClues(refs: InvestigationRefs, items: readonly Item[], gaps: readonly string[], slots: number) {
  const handled = new Set<string>()
  const mentionedMemories = new Set<string>()
  for (const item of items) {
    const f = 'finding' in item ? item.finding : undefined
    if (f !== undefined) handled.add(f)
    for (const m of mentioned(item, f === undefined ? undefined : refs.f.get(f))) mentionedMemories.add(m)
  }
  for (const s of refs.s.values()) if (sourceChecked(s)) mentionedMemories.add(s.memory)
  return {
    findings: [...refs.f].filter(([f, row]) => !handled.has(f) && !pairRead(refs, row)).map(([, row]) => row.id),
    gaps: slots > 0 ? gaps.filter(m => !mentionedMemories.has(m)).map(m => refs.m.get(m)!.memoryId) : [],
  }
}

/** 读取按一场约八处、每对两处留量。串上限按两场算，至少留半场用量才有余地提交。 */
export const investigationLimits = {
  memoryHits: 10, dialogueHits: DRILL_FIND_HITS, readChars: 6000, sessionChars: 48_000, pairs: 3,
  steps: 20, durationMs: 15 * 60_000, rejections: 3, sessions: 2,
  sessionTokens: 400_000, chainTokens: 800_000, minimumTokens: 200_000,
} as const

/** 下一次可返回的对话正文字数，归零后搜索仍可用。 */
export function readAllowance(usedChars: number): number {
  return Math.min(investigationLimits.readChars, investigationLimits.sessionChars - usedChars)
}

/** 跨运行按串累计。只传有调查记录的条目，进程中断没记上用量的按一场上限算。 */
export function investigationChainUsage(
  runs: readonly { chainId?: string; sessions: readonly { usageTokens?: number }[] }[], chainId: string | undefined,
): number | undefined {
  if (chainId === undefined) return undefined
  let used = 0
  for (const run of runs) {
    if (run.chainId !== chainId) continue
    for (const session of run.sessions) used += session.usageTokens ?? investigationLimits.sessionTokens
  }
  return used
}

/** 每次开场前重算。串号缺失或余量不足时不开场，传入本周已扣过用量后的余额。 */
export function investigationTokenLimit(chainUsed: number | undefined, weekLeft: number): number | undefined {
  if (chainUsed === undefined) return undefined
  const limit = Math.min(investigationLimits.sessionTokens, investigationLimits.chainTokens - chainUsed, weekLeft)
  return limit >= investigationLimits.minimumTokens ? limit : undefined
}

/** 一场从全零开始。提交成功即封存，退回次数无需跨场保留。 */
export interface InvestigationCounts {
  steps: number
  usageTokens: number
  lastTokens: number
  rejections: number
}

/** 请求结束才记步和实际用量。执行阶段问关系只记用量，不占调查步数。 */
export function countInvestigation(
  counts: InvestigationCounts, event: { kind: 'request'; usage: ReportedUsage } | { kind: 'rejected' } | { kind: 'relation'; tokens: number },
): InvestigationCounts {
  if (event.kind === 'rejected') return { ...counts, rejections: counts.rejections + 1 }
  if (event.kind === 'relation') return { ...counts, usageTokens: counts.usageTokens + event.tokens }
  const lastTokens = reportedTokens(event.usage) ?? 0
  return { ...counts, steps: counts.steps + 1, lastTokens, usageTokens: counts.usageTokens + lastTokens }
}

/** elapsedMs 从发出首条消息起算。步数和用量到顶仍要接住本步的提交，时长和退回到顶立即取消。 */
export function investigationBudget(counts: InvestigationCounts, elapsedMs: number, tokenLimit: number) {
  const { steps, durationMs, rejections } = investigationLimits
  const cancel = elapsedMs >= durationMs || counts.rejections >= rejections ? 'immediate' as const
    : counts.steps >= steps || counts.usageTokens >= tokenLimit ? 'pre-step' as const : undefined
  // 给提交、退回、再提交各留一次请求。
  const readingStopped = cancel !== undefined || counts.steps >= steps * 0.8 || elapsedMs >= durationMs * 0.8
    || counts.usageTokens * 5 >= tokenLimit * 4 || tokenLimit - counts.usageTokens < 3 * counts.lastTokens
  return { readingStopped, cancel }
}

/** 传入真实条目和记忆编号，第二场再重新发号。tokenLimit 用开场前重算的结果，余量不足时为 undefined。 */
export function nextInvestigationBatch(input: {
  sessions: number; submitted: boolean; yielding: boolean; tokenLimit: number | undefined
  /** 取发出提交那次请求之前的状态，提交本身越线不算因额度停读。 */
  readingStopped: boolean
  remainingChars: number
  unreached: { findings: readonly string[]; gaps: readonly string[] }; unseen: readonly string[]
}) {
  const { unreached, unseen } = input
  if (!input.submitted || input.yielding || input.sessions >= investigationLimits.sessions || input.tokenLimit === undefined) return
  const stopped = input.readingStopped || input.remainingChars === 0
  const carry = stopped && (unreached.findings.length > 0 || unreached.gaps.length > 0)
  if (!unseen.length && !carry) return
  return { findings: [...unreached.findings, ...unseen].slice(0, investigationLimits.pairs), gaps: unreached.gaps }
}
