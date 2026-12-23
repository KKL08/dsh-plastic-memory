import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { toToolOutput } from './output.ts'

/** 入口工具的名字：调一次，把按需加载的四个工具注册进调用方的会话。 */
export const LOAD_TOOLS_NAME = 'memory_load_tools'

type Agent = NonNullable<ToolRunContext['agent']>

/** 入口回执：首次加载和已加载过各一种。 */
export interface LoadToolsResult {
  kind: 'loaded' | 'already-loaded'
  message: string
}

/**
 * 按 agent 记下经入口注册进它作用域的工具，保证同一 agent 只注册一次（宿主对同一作用域重复注册直接抛错）。
 * agent 销毁时宿主自己撤掉它作用域里的注册，调用方收到 agent/disposed 后用 forget 移出表；
 * 插件卸载、治理开关或加载方式变化时用 unloadAll 逐个撤掉还在的注册。
 */
export class AgentToolLoads {
  private readonly loaded = new Map<Agent, Array<() => void>>()
  private readonly tools: () => ToolDefinition[]

  /** tools 每次加载时现取：内容和插件作用域全局注册时完全一样。 */
  constructor(tools: () => ToolDefinition[]) {
    this.tools = tools
  }

  /** 把工具注册进 agent 的作用域；这个 agent 已经加载过就不再注册。 */
  load(agent: Agent): LoadToolsResult['kind'] {
    if (this.loaded.has(agent)) return 'already-loaded'
    this.loaded.set(agent, this.tools().map(tool => agent.ctx.tools.register(tool)))
    return 'loaded'
  }

  /** agent 已被宿主销毁（注册随之撤掉），只移出表。 */
  forget(agent: Agent): void {
    this.loaded.delete(agent)
  }

  /** 撤掉表里全部 agent 的注册并清空。 */
  unloadAll(): void {
    for (const disposers of this.loaded.values()) for (const dispose of disposers) dispose()
    this.loaded.clear()
  }
}

/** 入口工具：治理开着、加载方式为按需时注册。它不写记忆，不套子 agent 只读门。 */
export function createLoadToolsTool(loads: AgentToolLoads): ToolDefinition {
  return defineTool({
    name: LOAD_TOOLS_NAME,
    description: `加载四个默认不在工具列表里的记忆工具。要做下面的事、工具列表里又没有对应的工具时，先调用它，不用带参数：
- memory_snapshot：恢复误删或改坏的记忆，大清理前手动备份，查看备份和现在的差别。
- memory_scan：体检记忆，找出矛盾、重复、过期、疑似密钥、和指令文件冲突等问题。
- memory_health：查看健康分、待处理发现和处理建议。
- memory_promote：把项目记忆提升到全局，或写进 AGENTS.md。
这次返回后，这四个工具就能调用；同一个会话加载一次就够。`,
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: (value as unknown as LoadToolsResult).message }],
    },
    execute: async (_args, exec) => {
      if (exec.agent === undefined) throw new Error('这次调用拿不到会话，没有加载')
      const kind = loads.load(exec.agent)
      const result: LoadToolsResult = {
        kind,
        message: kind === 'loaded'
          ? '已加载 memory_snapshot、memory_scan、memory_health、memory_promote，下一步起可以调用。'
          : '本会话已加载过 memory_snapshot、memory_scan、memory_health、memory_promote，可以直接调用。',
      }
      return toToolOutput(result)
    },
  })
}
