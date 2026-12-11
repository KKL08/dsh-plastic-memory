/** 换了作用域时去掉的够不着的关联和依据：提升为全局、移到项目、撤销的结果里带，对话卡和记忆详情的结果句都按这个数写。 */
export function droppedLinkCount(dropped: ReadonlyArray<{ related: readonly string[]; premises: readonly string[] }> | undefined): number {
  return (dropped ?? []).reduce((sum, d) => sum + d.related.length + d.premises.length, 0)
}
