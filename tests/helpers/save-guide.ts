// 按段取 memory_save 保存说明的辅助函数：测试按小标题查规则在哪一段，不钉整句措辞。
// 找不到小标题或行时直接报错，免得断言落在空串上、静悄悄地放过。
import type { TypeRegistry } from '../../src/type-registry.ts'

/** 保存说明本身：类型列表之前的部分。缺省按原话检索关着取。 */
export function saveGuideOf(registry: TypeRegistry, options?: { allowMessageRef?: boolean }): string {
  return registry.renderSaveDescription(options).split('\n\n各类型记什么、什么时候记：')[0]!
}

/** 保存说明里以某个小标题开头的一段（到下一个空行为止）。 */
export function guideBlock(guide: string, heading: string): string {
  const found = guide.split('\n\n').find(b => b.startsWith(heading))
  if (found === undefined) throw new Error(`保存说明里没有「${heading}」一段`)
  return found
}

/** 一段文字里以 prefix 开头的那一行。 */
export function lineStartingWith(text: string, prefix: string): string {
  const found = text.split('\n').find(l => l.startsWith(prefix))
  if (found === undefined) throw new Error(`没有以「${prefix}」开头的一行`)
  return found
}

/** 一段文字里含 anchor 的第一行。 */
export function lineContaining(text: string, anchor: string): string {
  const found = text.split('\n').find(l => l.includes(anchor))
  if (found === undefined) throw new Error(`没有含「${anchor}」的一行`)
  return found
}
