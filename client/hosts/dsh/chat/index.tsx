/**
 * 对话里的两层卡：`tool.call.toolview` 按九个工具名注册折叠行；`conversation.chat.commandview` 把面板发的 `/memory`
 * 命令画成一句话；`conversation.chat.turnTail` 注册交付卡，
 * 本轮新记的记忆由会话事件 Definition 挂到 Turn 上。`uiConversation` 是可选服务，没有就不注册交付卡。
 */
import { useMemo, useSyncExternalStore } from 'react'
import { MEMORY_COMMAND_NAME } from '../../../../src/gui/contract.ts'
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
import { MemoryToolRow, type MemoryToolViewProps } from './MemoryToolRow.tsx'
import { SAVED_TURN_KEY, savedTurnDefinition, type SavedTurnData, type SavedTurnDefinition } from './saved-turn.ts'
import { SavedMemoriesCard } from './SavedMemoriesCard.tsx'
import { MEMORY_TOOLS } from './tool-summary.ts'

const CHAT_CSS = hostSlotCss('chat')

/** 宿主 TurnTailOwnerProps 的结构子集（turn.data 只读本插件的 key）。 */
export interface TurnTailProps extends RootStandardProps {
  sessionId: string
  seq: number
  turn: {
    end?: { seq: number } | undefined
    data: {
      source(key: typeof SAVED_TURN_KEY): { getSnapshot(): SavedTurnData | undefined; subscribe(fn: () => void): () => void }
    }
  }
}

/** 可选服务 uiConversation 就位后的子上下文。 */
export interface ChatContext extends HostContext {
  uiConversation: { events: { register(definition: SavedTurnDefinition): () => void } }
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

export function registerChatCards(ctx: HostContext, nav: NavStore, bind: BindGateway): void {
  const ToolView = createToolView(ctx)
  ctx.slots.inject('tool.call.toolview', () => {
    const disposers = MEMORY_TOOLS.map(key => ctx.slots.register({ name: 'tool.call.toolview', key }, ToolView))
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
  })
}
