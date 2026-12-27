import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { apply, Config } from '../../../src/index.ts'
import { PRESET_SCENES } from '../../../src/type-registry.ts'
import { LOAD_TOOLS_NAME } from '../../../src/tools/load-tools-tool.ts'
import { fakeExec } from '../../helpers/exec.ts'
import { makeTmpRoot, mockCtx, registerPluginCleanup } from '../../helpers/plugin-host.ts'

// 插件交给宿主的工具定义逐字比对：名字、说明、给模型看的参数表、输出 schema，连同注册的先后。
// 几种配置各一份基准文件，在 tests/fixtures/tool-definitions/。改了工具的文字或参数是有意的，就跑
// `vitest run tests/wiring/contracts/tool-definitions.spec.ts -u` 重写，再逐行看差异。

registerPluginCleanup()

/** 按这份配置加载插件，按注册先后返回插件作用域里的工具定义。 */
async function registeredTools(raw: object): Promise<ToolDefinition[]> {
  const tools: ToolDefinition[] = []
  const ctx = { ...mockCtx(), tools: { register: (def: ToolDefinition) => { tools.push(def); return () => {} } } }
  await apply(ctx as never, new Config({ memoryRoot: await makeTmpRoot(), ...raw } as never))
  return tools
}

/** 定义里的函数不进文本，其余字段都写出：说明按原样分行，参数表和输出 schema 是 JSON。 */
function textOf(tools: readonly ToolDefinition[]): string {
  return tools.map((tool) => {
    const { name, description, parameters, ...rest } = JSON.parse(JSON.stringify(tool)) as Record<string, unknown>
    return `===== ${String(name)} =====\n${String(description)}\n----- parameters -----\n${JSON.stringify(parameters, null, 2)}\n----- other fields -----\n${JSON.stringify(rest, null, 2)}\n`
  }).join('\n')
}

const baseline = (name: string) => `../../fixtures/tool-definitions/${name}.txt`

describe('注册的工具定义和基准文件逐字相同', () => {
  const regulation = { label: '合规要求', description: '行业法规和内部制度', whenToSave: '出现合规要求时', howToUse: '动手前先核对', recall: 'core', decayDays: 180, governancePriority: 'high' }

  it.each([
    ['default', '默认配置：治理开、治理工具按需加载', {}],
    ['eager', '治理工具全部直接加载', { governance: { toolLoading: 'eager' } }],
    ['governance-off', '治理关闭', { governance: { enabled: false } }],
    ['dialogue-off', '原话检索关闭：只查记忆、记忆不带原话', { search: { source: 'memory', memoryQuotes: false } }],
    ['custom-types', '当前场景带一个自定义类型', {
      template: 'coding', customTypes: { regulation },
      scenes: { ...PRESET_SCENES, coding: { label: '编码', types: [...PRESET_SCENES.coding.types, 'regulation'] } },
    }],
  ])('%s：%s', async (file, _title, raw) => {
    await expect(textOf(await registeredTools(raw))).toMatchFileSnapshot(baseline(file))
  })

  it('on-demand：经 memory_load_tools 注册进会话的四个工具', async () => {
    const entry = (await registeredTools({})).find(tool => tool.name === LOAD_TOOLS_NAME)!
    const loaded: ToolDefinition[] = []
    const agent = { ctx: { tools: { register: (def: ToolDefinition) => { loaded.push(def); return () => {} } } } }
    await entry.execute({}, fakeExec({ agent } as never))
    expect(loaded.map(tool => tool.name)).toEqual(['memory_snapshot', 'memory_scan', 'memory_health', 'memory_promote'])
    await expect(textOf(loaded)).toMatchFileSnapshot(baseline('on-demand'))
  })
})
