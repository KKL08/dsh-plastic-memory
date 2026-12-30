/**
 * 对话里的两层卡：`tool.call.toolview` 按记忆工具名注册折叠行，梦境没采用的计划是一张卡（见 DreamSubmitCard）；`conversation.chat.commandview` 把面板发的 `/memory`
 * 命令画成一句话；`conversation.chat.turnTail` 注册交付卡和梦境的结果卡，数据由会话事件 Definition 挂到 Turn 上。
 * `uiConversation` 是可选服务，没有就不注册这两张，梦境的结果卡仍放在工具行里。
 */
import { useMemo, useSyncExternalStore } from 'react'
import { DREAM_SUBMIT_TOOL, MEMORY_COMMAND_NAME, parseDreamSubmission } from '../../../../src/gui/contract.ts'
import { openMemoryPage } from '../nav.ts'
import { hostSlotCss } from '../styles.ts'
import { dshThemeCss } from '../theme.ts'
import { useHostTranslate } from '../translate.ts'
import type { BindGateway, HostContext, RootStandardProps } from '../host.ts'
import { TranslateProvider } from '../../../i18n.tsx'
import { NS } from '../../../locales.ts'
import type { NavStore } from '../../../nav.ts'
import { PanelShell } from '../../../ui/PanelShell.tsx'
import { MemoryCommandRow, type MemoryCommandNode } from './MemoryCommandRow.tsx'
import { DREAM_TURN_KEY, dreamTurnDefinition, type DreamTurnData, type DreamTurnDefinition } from './dream-turn.ts'
import { DreamResultCard, DreamSubmitCard } from './DreamSubmitCard.tsx'
import { MemoryToolRow, resultText, type MemoryToolViewProps } from './MemoryToolRow.tsx'
import { SAVED_TURN_KEY, savedTurnDefinition, type SavedTurnData, type SavedTurnDefinition } from './saved-turn.ts'
import { SavedMemoriesCard } from './SavedMemoriesCard.tsx'
import { MEMORY_TOOLS } from './tool-summary.ts'

const CHAT_CSS = hostSlotCss('chat')
const DREAM_SUBMIT_CSS = hostSlotCss('dreamSubmit')

interface TurnData {
  [SAVED_TURN_KEY]: SavedTurnData
  [DREAM_TURN_KEY]: DreamTurnData
}

/** 宿主 TurnTailOwnerProps 的结构子集（turn.data 只读本插件的 key）。 */
export interface TurnTailProps extends RootStandardProps {
  sessionId: string
  seq: number
  turn: {
    end?: { seq: number } | undefined
    data: {
      source<K extends keyof TurnData>(key: K): { getSnapshot(): TurnData[K] | undefined; subscribe(fn: () => void): () => void }
    }
  }
}

/** 可选服务 uiConversation 就位后的子上下文。 */
export interface ChatContext extends HostContext {
  uiConversation: { events: { register(definition: SavedTurnDefinition | DreamTurnDefinition): () => void } }
}

function createToolView(ctx: HostContext) {
  return function MemoryToolView(props: MemoryToolViewProps) {
    const t = useHostTranslate(ctx.locale, NS)
    const hostT = useHostTranslate(ctx.locale, 'conversation') as (key: string) => string
    return (
      <TranslateProvider value={t}>
        <MemoryToolRow {...props} hostT={hostT} />
      </TranslateProvider>
    )
  }
}

/** 折叠行只用 owner props；要取数的卡另用宿主给会话作用域插槽的标准 props。 */
export type SessionToolViewProps = MemoryToolViewProps & RootStandardProps & { sessionId: string }

/** hasTail：结果卡是不是放在这一轮的末尾了。放了，工具行里就不再出一份。 */
function createDreamSubmitView(ctx: HostContext, nav: NavStore, bind: BindGateway, hasTail: () => boolean) {
  const openPage = (target: Parameters<typeof openMemoryPage>[2]) => openMemoryPage(ctx, nav, target)
  const ToolView = createToolView(ctx)
  return function DreamSubmitView(props: SessionToolViewProps) {
    const text = props.phase === 'result' && !props.block.isError ? resultText(props.block) : undefined
    const submission = useMemo(() => (text === undefined ? undefined : parseDreamSubmission(text)), [text])
    const gateway = useMemo(() => bind(props), [props.useSessions, props.useResource])
    const t = useHostTranslate(ctx.locale, NS)
    if (submission === undefined || (submission.status === 'submitted' && hasTail())) return <ToolView {...props} />
    return (
      <PanelShell gateway={gateway} t={t} hostCss={dshThemeCss} extraCss={DREAM_SUBMIT_CSS}>
        <DreamSubmitCard
          sessionId={props.sessionId} submission={submission} argsRaw={props.phase === 'result' ? props.block.call?.argsRaw : undefined}
          nav={nav} now={Date.now()} openPage={openPage}
        />
      </PanelShell>
    )
  }
}

function createCommandView(ctx: HostContext) {
  return function MemoryCommandView(props: { node: MemoryCommandNode }) {
    const t = useHostTranslate(ctx.locale, NS)
    const hostT = useHostTranslate(ctx.locale, 'conversation') as (key: string) => string
    return (
      <TranslateProvider value={t}>
        <MemoryCommandRow node={props.node} hostT={hostT} />
      </TranslateProvider>
    )
  }
}

function createTurnTail(ctx: HostContext, nav: NavStore, bind: BindGateway) {
  const openDetail = (target: Parameters<typeof openMemoryPage>[2]) => openMemoryPage(ctx, nav, target)
  return function MemoryTurnTail(props: TurnTailProps) {
    const source = props.turn.data.source(SAVED_TURN_KEY)
    const data = useSyncExternalStore(source.subscribe, source.getSnapshot)
    const end = props.turn.end?.seq ?? props.seq
    const saved = useMemo(() => (data?.saved ?? []).filter(item => item.seq <= end), [data, end])
    const cwd = props.useSessions(s => s.byId[props.sessionId]?.cwd)
    const gateway = useMemo(() => bind(props), [props.useSessions, props.useResource])
    const t = useHostTranslate(ctx.locale, NS)
    if (saved.length === 0) return null
    return (
      <PanelShell gateway={gateway} t={t} hostCss={dshThemeCss} extraCss={CHAT_CSS}>
        <SavedMemoriesCard sessionId={props.sessionId} cwd={cwd} saved={saved} now={Date.now()} openDetail={openDetail} />
      </PanelShell>
    )
  }
}

function createDreamTail(ctx: HostContext, nav: NavStore, bind: BindGateway) {
  const openPage = (target: Parameters<typeof openMemoryPage>[2]) => openMemoryPage(ctx, nav, target)
  return function DreamTail(props: TurnTailProps) {
    const source = props.turn.data.source(DREAM_TURN_KEY)
    const data = useSyncExternalStore(source.subscribe, source.getSnapshot)
    const gateway = useMemo(() => bind(props), [props.useSessions, props.useResource])
    const t = useHostTranslate(ctx.locale, NS)
    if (data === undefined) return null
    return (
      <PanelShell gateway={gateway} t={t} hostCss={dshThemeCss} extraCss={DREAM_SUBMIT_CSS}>
        <DreamResultCard sessionId={props.sessionId} argsRaw={data.argsRaw} nav={nav} now={Date.now()} openPage={openPage} />
      </PanelShell>
    )
  }
}

export function registerChatCards(ctx: HostContext, nav: NavStore, bind: BindGateway): void {
  const ToolView = createToolView(ctx)
  let hasDreamTail = false
  const DreamSubmitView = createDreamSubmitView(ctx, nav, bind, () => hasDreamTail)
  ctx.slots.inject('tool.call.toolview', () => {
    const disposers = [
      ...MEMORY_TOOLS.map(key => ctx.slots.register({ name: 'tool.call.toolview', key }, ToolView)),
      ctx.slots.register({ name: 'tool.call.toolview', key: DREAM_SUBMIT_TOOL }, DreamSubmitView),
    ]
    return () => { for (const dispose of disposers) dispose() }
  })
  const CommandView = createCommandView(ctx)
  ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({ name: 'conversation.chat.commandview', key: MEMORY_COMMAND_NAME }, CommandView))
  ctx.inject(['uiConversation'], (child) => {
    const chat = child as ChatContext
    chat.uiConversation.events.register(savedTurnDefinition)
    const TurnTail = createTurnTail(chat, nav, bind)
    chat.slots.inject('conversation.chat.turnTail', () => chat.slots.register(
      { name: 'conversation.chat.turnTail', id: 'plastic-memory-saved', order: 30 },
      TurnTail,
    ))
    chat.uiConversation.events.register(dreamTurnDefinition)
    const DreamTail = createDreamTail(chat, nav, bind)
    chat.slots.inject('conversation.chat.turnTail', () => {
      const dispose = chat.slots.register({ name: 'conversation.chat.turnTail', id: 'plastic-memory-dream', order: 30 }, DreamTail)
      hasDreamTail = true
      return () => { hasDreamTail = false; dispose() }
    })
  })
}
