import { join } from 'node:path'
import type { CoreCapabilities, CoreInputs } from '../../src/assembly/core.ts'
import { UNKNOWN_SESSION_ID } from '../../src/session-id.ts'
import type { CoreSettings } from '../../src/assembly/settings.ts'
import { writeSharedSettings } from '../../src/storage/root-contract.ts'

const fixed = <T>(value: T) => ({ get: () => value })

/** 一份固定的设置，不经插件的配置 schema。 */
export function coreSettings(): CoreSettings {
  return {
    snapshotTokenBudget: fixed(4000), snapshotOverflow: fixed('relax'), evidenceLookup: fixed('strict'),
    template: fixed('custom'), customTypes: fixed({}), scenes: fixed({}), removedPresetTypes: fixed([]),
    builtinDecayDays: fixed({}), builtinTypeOverrides: fixed({}),
    governance: {
      enabled: fixed(true), health: { sensitivity: fixed('normal') }, globalPromoteTarget: fixed('plugin-global'),
      scan: { tokenCap: fixed(100_000) }, relatedRecheck: fixed(false),
    },
    search: {
      semantic: { enabled: fixed(false), baseUrl: fixed(''), model: fixed(''), apiKeyRef: fixed('KEY'), dimensions: fixed(undefined) },
      userDictionaryPath: fixed(undefined), source: fixed('both'), dialogueTokenBudget: fixed(undefined), memoryQuotes: fixed(true),
      dialogueToolResults: fixed(false), outputCharBudget: fixed(7500),
    },
    retention: { days: fixed(14) },
    history: { mergeWindowMinutes: fixed(30), cleanupOldVersions: fixed(false), keepAllDays: fixed(30) },
    brewingDreams: {
      minIntervalDays: fixed(1), minChanges: fixed(5), minNewMessages: fixed(20), idleMinutes: fixed(10),
      weeklyTokenCap: fixed(0), maxChangeRatio: fixed(0.3), restoreSnapshots: fixed(true),
    },
    index: { maxTopics: fixed(30) },
    subagent: { maxSavesPerSession: fixed(3) },
  }
}

/** 什么都给不出的能力：没有会话、模型和项目，没有凭据、指令文件包，也没有旧数据可导。 */
export const emptyCapabilities = (): CoreCapabilities => {
  const context = async () => ({ workspacePath: undefined, usesGlobal: true, delegationDepth: 0, session: { id: UNKNOWN_SESSION_ID, lastSeq: 0, turnStartSeq: undefined } })
  const noProject = async () => ({ basis: 'none', isProvisional: false }) as const
  return {
    host: {
      contextOf: context, saveContextOf: context, sessionOf: () => undefined, ownSessionIdOf: () => undefined, hasEarlierTurns: () => false,
      readSessionLog: async () => null, listSessions: async () => null, sessionLogSizes: async () => null, isUnlistedSessionGone: async () => true, archivedSessionIds: async () => null, sessionTitleOf: async () => undefined,
      llmOf: () => null, defaultLlm: () => null, llmForRoute: () => null, modelCatalog: () => undefined,
      toolResultPrunerOf: () => undefined, attributionAt: noProject,
    },
    attribution: { ofListed: async sessions => sessions.map(() => undefined), folderOf: async () => undefined, projectAt: async folder => folder },
    resolveCredential: async () => undefined,
    loadInstructions: async () => { throw new Error('没有指令文件包') },
    getReadEvent: () => null,
  }
}

/** 建核心装配要的全部输入，路径都在 dir 里。 */
export const coreInputs = (dir: string) => ({
  environment: { memoryRoot: join(dir, 'memories'), localStateDir: join(dir, 'state'), sessionStore: join(dir, 'sessions'), agentsMdFile: join(dir, 'AGENTS.md'), homeDir: join(dir, 'home') },
  settings: coreSettings(),
  usesGlobal: true,
  log: { info() {}, warn() {}, error() {} },
  capabilities: emptyCapabilities(),
  callbacks: { onFrozen: () => {}, onSaved: () => {}, hasBackgroundTimer: () => false },
}) satisfies CoreInputs

/** 没有原话来源、没有指令文件的宿主：会话都在同一个项目、同一场对话里。 */
export function bareInputs(dir: string, workspacePath = '/projects/demo') {
  const { environment: { sessionStore: _store, agentsMdFile: _file, ...environment }, ...inputs } = coreInputs(dir)
  const context = async () => ({ workspacePath, usesGlobal: true, delegationDepth: 0, session: { id: 'session-1', lastSeq: 4, turnStartSeq: 1 } })
  return { ...inputs, environment, capabilities: { ...inputs.capabilities, host: { ...inputs.capabilities.host, contextOf: context, saveContextOf: context } } } satisfies CoreInputs
}

/** 建好 dir 里的记忆根，把 values 写成它的共享设置，返回记忆根。 */
export async function writeSharedValues(dir: string, values: Record<string, unknown>): Promise<string> {
  const memoryRoot = join(dir, 'memories')
  await writeSharedSettings(memoryRoot, { version: 1, values })
  return memoryRoot
}
