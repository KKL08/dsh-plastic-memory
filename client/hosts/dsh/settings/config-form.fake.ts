/**
 * 宿主 ConfigForm 的内存假实现（宿主 settings 远程调用是进程边界）。行为对照 ui-settings ConfigFormController：
 * mutate 带的 revision 和当前不一致 → 拒绝（宿主重读后 revision 就是别处改过的那个）；
 * `rejectNext` 模拟宿主校验不过（revision 不变）；接受时按路径落盘、revision + 1、通知订阅者。
 */
import type { ConfigForm, ConfigFormSnapshot, ConfigPathOp } from './config.ts'

export interface FakeConfigForm extends ConfigForm {
  readonly calls: Array<{ ops: ConfigPathOp[]; expectedRevision: number | undefined }>
  /** 别处（另一个标签页、agent、手改 yaml）改了配置：revision + 1。 */
  externalChange(ops: ConfigPathOp[]): void
  /** 下一次 mutate 被宿主校验拒绝。 */
  rejectNext(): void
  readonly value: Record<string, unknown>
}

/** 按路径把操作落到配置段上（不改原对象）。 */
export function applyOps(value: Record<string, unknown>, ops: readonly ConfigPathOp[]): Record<string, unknown> {
  const next = structuredClone(value)
  for (const op of ops) {
    let cur: Record<string, unknown> = next
    for (const key of op.path.slice(0, -1)) {
      if (typeof cur[key] !== 'object' || cur[key] === null) cur[key] = {}
      cur = cur[key] as Record<string, unknown>
    }
    const last = op.path[op.path.length - 1]!
    if (op.op === 'set') cur[last] = structuredClone(op.value)
    else delete cur[last]
  }
  return next
}

/**
 * 宿主发给设置页的配置段：没写过任何设置时，按插件 schema（src/index.ts 的 Config）解析出的整份默认值。
 * 客户端测试不能 import src/index.ts，这里手抄；镜像测试（tests/wiring/contracts/client-settings-mirror.spec.ts）守它和 schema 解析结果一致。
 */
export const DEFAULT_SECTION = {
  writeMode: 'proactive', snapshotTokenBudget: 4000, snapshotOverflow: 'relax', evidenceLookup: 'strict', template: 'custom',
  customTypes: {},
  scenes: {
    coding: { label: '编码', types: ['profile', 'preference', 'knowledge', 'project', 'reference', 'procedure'] },
    office: { label: '办公', types: ['profile', 'preference', 'knowledge', 'project', 'reference', 'decision'] },
  },
  removedPresetTypes: [], builtinDecayDays: {}, builtinTypeOverrides: {},
  governance: { enabled: true, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global', scan: { tokenCap: 200000 }, relatedRecheck: false, toolLoading: 'on-demand' },
  search: { semantic: { enabled: false, baseUrl: '', model: '', apiKeyRef: 'PLASTIC_MEMORY_EMBEDDING_API_KEY' }, source: 'both', memoryQuotes: true, dialogueToolResults: false, outputCharBudget: 7500 },
  retention: { days: 14 },
  history: { mergeWindowMinutes: 0, cleanupOldVersions: false, keepAllDays: 14 },
  brewingDreams: {
    minIntervalDays: 7, minChanges: 30, minNewMessages: 50, idleMinutes: 30, weeklyTokenCap: 2000000, maxChangeRatio: 0.3,
    tier: 'gatekeep', focusTypes: ['preference', 'profile', 'decision'], maxDrillDowns: 5, restoreSnapshots: true, sessionRetention: 'recent', keepSessions: 5,
  },
  index: { maxTopics: 30 },
  subagent: { maxSavesPerSession: 10 },
  accent: 'ella', timelineView: true, memoryRoot: '',
}

/** 一次写入后的快照：ops 落到解析值和用户层上，revision + 1。 */
function afterWrite(snapshot: ConfigFormSnapshot, ops: readonly ConfigPathOp[]): ConfigFormSnapshot {
  return {
    ...snapshot,
    value: applyOps(snapshot.value as Record<string, unknown>, ops),
    user: applyOps((snapshot.user ?? {}) as Record<string, unknown>, ops),
    revision: (snapshot.revision ?? 0) + 1,
  }
}

/**
 * @param init.value 宿主解析好的配置段（含默认值），缺省为 DEFAULT_SECTION。
 * @param init.user 用户层：用户存过的那几项（宿主只在有用户层时给）。写入时 ops 同时落到 value 和 user 上，同宿主写用户层再重新解析。
 */
export function createFakeConfigForm(init: Partial<ConfigFormSnapshot> & { value?: Record<string, unknown>; user?: Record<string, unknown> } = {}): FakeConfigForm {
  let snapshot: ConfigFormSnapshot = {
    status: init.status ?? 'ready', value: init.value ?? structuredClone(DEFAULT_SECTION), revision: init.revision ?? 1, writable: init.writable ?? true,
    ...(init.user === undefined ? {} : { user: init.user }),
  }
  const listeners = new Set<() => void>()
  const publish = (next: ConfigFormSnapshot) => { snapshot = next; for (const fn of listeners) fn() }
  const calls: FakeConfigForm['calls'] = []
  let reject = false
  return {
    calls,
    get value() { return snapshot.value as Record<string, unknown> },
    getSnapshot: () => snapshot,
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
    async set(field, value) { return this.mutate([{ op: 'set', path: [field], value }]) },
    async mutate(ops, expectedRevision) {
      calls.push({ ops: structuredClone([...ops]), expectedRevision })
      if (reject) { reject = false; return false }
      if (expectedRevision !== undefined && expectedRevision !== snapshot.revision) return false
      publish(afterWrite(snapshot, ops))
      return true
    },
    externalChange(ops) {
      publish(afterWrite(snapshot, ops))
    },
    rejectNext() { reject = true },
  }
}
