import { describe, expect, it } from 'vitest'
import { dreamDraftKey, isAwaitingDecision, PENDING_ITEM_KINDS, PENDING_LEVEL_OF_KIND, pendingItemKey, pendingItemScopes, pendingItemSource, type DreamDraftRef, type MemoryCard, type PendingItem, type Scope } from '../../src/gui/contract.ts'

// 契约纯函数：条目属于哪些范围、条目身份。服务端判新增、客户端按范围筛选和算件数共用这一份。

const GLOBAL: Scope = { kind: 'global' }
const APP: Scope = { kind: 'workspace', workspacePath: '/w/app' }
const BLOG: Scope = { kind: 'workspace', workspacePath: '/w/blog' }

function card(id: string, scope: Scope): MemoryCard {
  return {
    id, name: id, type: 'preference', scope: scope.kind,
    ...(scope.kind === 'workspace' ? { workspacePath: scope.workspacePath } : {}),
    summary: '', content: 'x', tags: [], createdAt: 1, updatedAt: 1, lastConfirmedAt: 1, filePath: `/m/${id}.md`,
  }
}

const draft = (ref: DreamDraftRef, scopes: Scope[] = [APP]): PendingItem => ({
  kind: 'dreams-draft', level: 'advice', ref, draftKind: 'create', runAt: 1, scopes, content: 'x', excerpts: [],
})

const horizontal = (left: MemoryCard | null, right: MemoryCard | null): PendingItem => ({
  kind: 'conflict-horizontal', level: 'your-call', decisionId: 'd1', firstSeenAt: 1, summary: 's', left, right,
})

describe('pendingItemScopes：条目属于哪些范围', () => {
  it('记忆类条目（密钥、提升候选）按记忆所在层', () => {
    expect(pendingItemScopes({ kind: 'secret', level: 'must-fix', memory: card('s', APP) })).toEqual([APP])
    expect(pendingItemScopes({ kind: 'promote-candidate', level: 'your-call', decisionId: 'd', firstSeenAt: 1, memory: card('p', BLOG) })).toEqual([BLOG])
  })

  it('全局和项目之间的冲突属于两个范围；同层的冲突只算一次；定位不到的一方不算', () => {
    expect(pendingItemScopes(horizontal(card('a', GLOBAL), card('b', APP)))).toEqual([GLOBAL, APP])
    expect(pendingItemScopes(horizontal(card('a', APP), card('b', APP)))).toEqual([APP])
    expect(pendingItemScopes(horizontal(null, card('b', APP)))).toEqual([APP])
    expect(pendingItemScopes(horizontal(null, null))).toEqual([])
  })

  it('和 AGENTS.md 基线的冲突按记忆所在层', () => {
    const item: PendingItem = { kind: 'conflict-vertical', level: 'your-call', decisionId: 'd', firstSeenAt: 1, summary: 's', memory: card('v', APP), baselineRef: 'AGENTS.md' }
    expect(pendingItemScopes(item)).toEqual([APP])
  })

  it('超出上限按它的作用域：有项目归项目，没有项目的会话归全局', () => {
    const overflow = (workspacePath?: string): PendingItem => ({
      kind: 'overflow', level: 'your-call', decisionId: 'o', firstSeenAt: 1, mode: 'relax', tier: 1, ...(workspacePath !== undefined ? { workspacePath } : {}),
    })
    expect(pendingItemScopes(overflow('/w/app'))).toEqual([APP])
    expect(pendingItemScopes(overflow())).toEqual([GLOBAL])
  })

  it('读不出的文件按所在目录', () => {
    expect(pendingItemScopes({ kind: 'unreadable-file', level: 'your-call', layer: BLOG, filePath: '/m/x.md', relativePath: 'x.md', error: 'bad' })).toEqual([BLOG])
  })

  it('建议整理按涉及记忆各自的层，重复的层只算一次', () => {
    const across: PendingItem = { kind: 'advice', level: 'advice', type: 'redundancy', memories: [card('a', GLOBAL), card('b', APP)] }
    const same: PendingItem = { kind: 'advice', level: 'advice', type: 'redundancy', memories: [card('a', APP), card('b', APP)] }
    expect(pendingItemScopes(across)).toEqual([GLOBAL, APP])
    expect(pendingItemScopes(same)).toEqual([APP])
  })

  it('梦境稿归运行所在的范围和目标所在的范围，重复的只算一次', () => {
    expect(pendingItemScopes(draft({ decisionId: 'd', itemId: 'i', source: 'review' }, [APP, GLOBAL]))).toEqual([APP, GLOBAL])
    expect(pendingItemScopes(draft({ decisionId: 'd', itemId: 'i', source: 'review' }, [APP, APP]))).toEqual([APP])
  })

  it('项目记忆缺项目路径时定位不到层，不算进任何范围', () => {
    const { workspacePath: _dropped, ...noPath } = card('s', APP)
    expect(pendingItemScopes({ kind: 'secret', level: 'must-fix', memory: noPath })).toEqual([])
  })
})

describe('pendingItemKey：条目身份', () => {
  it('同一条记忆在两层各有一份密钥：身份不同', () => {
    const a = pendingItemKey({ kind: 'secret', level: 'must-fix', memory: card('s', APP) })
    const b = pendingItemKey({ kind: 'secret', level: 'must-fix', memory: card('s', GLOBAL) })
    expect(a).not.toBe(b)
  })

  it('建议整理按类型加记忆 id，和记忆顺序无关；类型不同身份不同', () => {
    const ab: PendingItem = { kind: 'advice', level: 'advice', type: 'redundancy', memories: [card('a', APP), card('b', APP)] }
    const ba: PendingItem = { kind: 'advice', level: 'advice', type: 'redundancy', memories: [card('b', APP), card('a', APP)] }
    expect(pendingItemKey(ab)).toBe(pendingItemKey(ba))
    expect(pendingItemKey({ ...ab, type: 'unclear' })).not.toBe(pendingItemKey(ab))
  })

  it('账本来的条目按条目 id；读不出的文件按路径', () => {
    expect(pendingItemKey(horizontal(card('a', GLOBAL), card('b', APP)))).toBe(pendingItemKey(horizontal(null, null)))
    const file = (filePath: string): PendingItem => ({ kind: 'unreadable-file', level: 'your-call', layer: APP, filePath, relativePath: 'x.md', error: 'bad' })
    expect(pendingItemKey(file('/m/x.md'))).not.toBe(pendingItemKey(file('/m/y.md')))
  })

  it('梦境稿按批次、来源加稿的 id：同一批里回看补记的稿和下钻稿 id 相同也不撞，同一批的两份稿也不撞', () => {
    const review = draft({ decisionId: 'pd_a', itemId: 'x', source: 'review' })
    const drill = draft({ decisionId: 'pd_a', itemId: 'x', source: 'drill' })
    expect(pendingItemKey(review)).not.toBe(pendingItemKey(drill))
    expect(pendingItemKey(review)).not.toBe(pendingItemKey(draft({ decisionId: 'pd_a', itemId: 'y', source: 'review' })))
    expect(pendingItemKey(review)).toBe(dreamDraftKey({ decisionId: 'pd_a', itemId: 'x', source: 'review' }))
  })

  it('稿的引用不写来源时按回看补记认', () => {
    expect(dreamDraftKey({ decisionId: 'pd_a', itemId: 'x' })).toBe(dreamDraftKey({ decisionId: 'pd_a', itemId: 'x', source: 'review' }))
  })
})

describe('三档归类与「算不算待处理」', () => {
  it('卡种归档：密钥归严重；读不出的文件、重要等你定、冲突、依据已变、跨项目重复、提升候选、超限归需处理；其余归建议关注', () => {
    expect(PENDING_LEVEL_OF_KIND).toEqual({
      'secret': 'must-fix',
      'unreadable-file': 'your-call',
      'important-pending': 'your-call',
      'conflict-horizontal': 'your-call',
      'conflict-vertical': 'your-call',
      'premise-changed': 'your-call',
      'cross-duplicate': 'your-call',
      'promote-candidate': 'your-call',
      'overflow': 'your-call',
      'missed-change': 'advice',
      'exception': 'advice',
      'global-default': 'advice',
      'advice': 'advice',
      'dreams-draft': 'advice',
    })
  })

  it('梦境稿归建议关注，在卡种顺序里排最后', () => {
    expect(PENDING_ITEM_KINDS.at(-1)).toBe('dreams-draft')
  })

  it('级别不是建议关注就算待处理：读不出的文件也算，漏记的变化、例外提示、全局默认、建议不算', () => {
    const counted = PENDING_ITEM_KINDS.filter(kind => isAwaitingDecision({ level: PENDING_LEVEL_OF_KIND[kind] }))
    expect(counted).toEqual([
      'secret', 'unreadable-file', 'important-pending', 'conflict-horizontal', 'conflict-vertical', 'premise-changed', 'cross-duplicate', 'promote-candidate', 'overflow',
    ])
  })
})

describe('pendingItemSource：条目来自体检还是记忆梦境', () => {
  it('「重要、等你定」和梦境稿是记忆梦境交来的，其余都是体检发现的', () => {
    const dreams = PENDING_ITEM_KINDS.filter(kind => pendingItemSource({ kind }) === 'dreams')
    const checkup = PENDING_ITEM_KINDS.filter(kind => pendingItemSource({ kind }) === 'checkup')
    expect(dreams).toEqual(['important-pending', 'dreams-draft'])
    expect(checkup).toEqual([
      'secret', 'unreadable-file', 'conflict-horizontal', 'conflict-vertical', 'premise-changed', 'cross-duplicate', 'promote-candidate', 'overflow',
      'missed-change', 'exception', 'global-default', 'advice',
    ])
  })
})
