import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it } from 'vitest'
import { loadRelease022PendingContract, type Release022PendingContract } from '../../helpers/release-022.ts'

// 0.2.2 的界面读新版写的待处理视图：版本号相同时，视图顶层多出的成员它忽略、照常读；items 里只要有一张它不认识的卡，整份视图都读不出来。
// 新种类的卡要让它照常读，就放进顶层的新成员，不放进 items。

/** 新版写出的待处理视图：读界面视图基准文件，里面有密钥、冲突、建议整理几种卡。 */
const pendingFixture = new URL('../../fixtures/gui-views/pending.json', import.meta.url)

let release: Release022PendingContract
let view: { version: number; items: Array<{ kind: string }> }
let unknownCard: { kind: string }
beforeAll(async () => {
  release = await loadRelease022PendingContract()
  view = JSON.parse(await readFile(pendingFixture, 'utf8')) as typeof view
  // 只有 kind 不认识，其余成员都合法：解析失败只会是因为这个 kind
  unknownCard = { ...view.items[0]!, kind: 'unknown-card' }
})

/** 解析失败时出错的位置；解析通过时是 undefined。 */
const failedAt = (value: unknown) => release.pendingViewSchema.safeParse(value).error?.issues.map(i => i.path.join('.'))

describe('0.2.2 读新版写的待处理视图', () => {
  it('视图版本号是 27；顶层多一个数组成员、里面是它不认识的卡，照常读，items 逐项不变', () => {
    expect(release.viewVersion).toBe(27)
    expect(view.items.length).toBeGreaterThan(0)
    const read = release.pendingViewSchema.safeParse({ ...view, extraItems: [unknownCard] })
    expect(read.error).toBeUndefined()
    expect(read.data?.items).toEqual(view.items)
  })

  it('items 里多一张它不认识的卡，整份视图解析失败', () => {
    expect(failedAt({ ...view, items: [...view.items, unknownCard] })).toEqual([`items.${view.items.length}.kind`])
  })

  it('版本号写成 28，解析失败', () => {
    expect(failedAt({ ...view, version: 28 })).toEqual(['version'])
  })
})
