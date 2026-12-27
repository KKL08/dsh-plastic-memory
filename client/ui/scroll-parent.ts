/** 往上找第一个能纵向滚动的祖先：记忆页的主区、宿主插件页的滚动区。都不能滚时是整个窗口在滚，返回 undefined。 */
export function scrollParentOf(el: HTMLElement): HTMLElement | undefined {
  for (let node = el.parentElement; node !== null; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node
  }
  return undefined
}
