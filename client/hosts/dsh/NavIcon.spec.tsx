// 左栏图标的圆点：读待处理视图的 dot（服务端已按「建议关注不亮点、密钥盖过琥珀」算好），处理完视图更新就撤掉。
import { describe, expect, it } from 'vitest'
import { act, render } from '@testing-library/react'
import type { PendingItem, PendingView } from '../../../src/gui/contract.ts'
import { createFakeGateway } from '../../gateway.fake.ts'
import { GatewayProvider } from '../../gateway.ts'
import { NavIcon } from './NavIcon.tsx'
import { memory } from '../../test-utils.tsx'
import { pendingView, projectSwitch } from '../../test-views.ts'

const promote = { kind: 'promote-candidate', level: 'your-call', decisionId: 'd1', firstSeenAt: 1, memory: memory() } as const
const pending = (dot: PendingView['dot'], items: PendingView['items'] = dot === 'none' ? [] : [promote]): PendingView =>
  pendingView({ dot, items })

function setup(view: PendingView | undefined, session: 'ready' | 'none' = 'ready') {
  const gateway = createFakeGateway({
    ...(session === 'none' ? { session: { kind: 'none' } } : {}),
    ...(view !== undefined ? { views: { pending: view } } : {}),
  })
  const utils = render(<GatewayProvider value={gateway}><NavIcon size={18} active={false} /></GatewayProvider>)
  const marker = () => utils.container.querySelector('svg')?.getAttribute('data-marker') ?? null
  return { ...utils, gateway, marker }
}

describe('左栏图标圆点', () => {
  it('图标是鲸尾出水线稿：尾叶、尾柄、水波三笔', () => {
    const { container } = setup(undefined)
    const paths = [...container.querySelectorAll('path')].map(el => el.getAttribute('d') ?? '')
    expect(paths).toHaveLength(3)
    expect(paths[0]).toMatch(/^M12 13\.2C/)
    expect(paths[1]).toBe('M12 12v4.3')
    expect(paths[2]).toMatch(/^M3\.5 18\.3/)
  })

  it('有等你决定的条目：琥珀圆点，图标线条在圆点处被 mask 挖空', () => {
    const { container, marker } = setup(pending('amber'))
    expect(marker()).toBe('pending')
    expect(container.querySelector('[data-pm-nav-mark="dot"]')).not.toBeNull()
    const mask = container.querySelector('mask')
    expect(mask).not.toBeNull()
    expect(container.querySelector('g[mask]')?.getAttribute('mask')).toBe(`url(#${mask!.id})`)
  })

  it('图标在插槽根之外、拿不到 --pm-*：标记直接用宿主的警示色，带缺省值', () => {
    const dot = setup(pending('amber'))
    expect(dot.container.querySelector('[data-pm-nav-mark="dot"]')).toHaveAttribute('fill', 'var(--dsw-alias-state-warn-primary, #F59E0B)')
    dot.unmount()
    const triangle = setup(pending('red', [{ kind: 'secret', level: 'must-fix', memory: memory() }])).container.querySelector('[data-pm-nav-mark="secret"]')
    expect(triangle).toHaveAttribute('fill', 'var(--dsw-alias-state-error-primary, #EF4444)')
    expect(triangle).toHaveAttribute('stroke', 'var(--dsw-alias-state-error-primary, #EF4444)')
  })

  it('有密钥：红色小三角盖过琥珀点', () => {
    const { container, marker } = setup(pending('red', [{ kind: 'secret', level: 'must-fix', memory: memory() }, promote]))
    expect(marker()).toBe('secret')
    expect(container.querySelector('[data-pm-nav-mark="secret"]')).not.toBeNull()
    expect(container.querySelector('[data-pm-nav-mark="dot"]')).toBeNull()
  })

  it('只有建议关注（dot = none）、视图没就绪、没有会话：都不亮点，也不挖洞', () => {
    const advice: PendingItem = { kind: 'advice', level: 'advice', type: 'stale', memories: [memory()] }
    for (const { container, marker, unmount } of [setup(pending('none', [advice])), setup(undefined), setup(pending('amber'), 'none')]) {
      expect(marker()).toBeNull()
      expect(container.querySelector('mask')).toBeNull()
      unmount()
    }
  })

  it('只有切换卡（视图的 dot 不算它）：亮琥珀点；有密钥时仍是红色小三角', () => {
    const onlyCard = setup(pendingView({ extraItems: [projectSwitch()] }))
    expect(onlyCard.marker()).toBe('pending')
    onlyCard.unmount()
    expect(setup(pendingView({ dot: 'red', items: [{ kind: 'secret', level: 'must-fix', memory: memory() }], extraItems: [projectSwitch()] })).marker()).toBe('secret')
  })

  it('裁决 / 忽略后视图更新，圆点撤掉', () => {
    const { gateway, marker } = setup(pending('amber'))
    expect(marker()).toBe('pending')
    act(() => { gateway.setView('pending', pending('none')) })
    expect(marker()).toBeNull()
  })

  it('借会话不限项目：待处理视图覆盖全部层', () => {
    const { gateway } = setup(pending('amber'))
    expect(gateway.sessionRequests.at(-1)).toBeUndefined()
  })
})
