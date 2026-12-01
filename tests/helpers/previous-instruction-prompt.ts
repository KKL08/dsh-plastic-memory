import { INSTRUCTION_MAX_BYTES, ruleSectionHeader, ruleSectionLine, type InstructionPrompt, type InstructionSource, type InstructionTarget } from '../../src/governance/instructions.ts'

/**
 * 按规则条挑选之前的全带装法，原样留作对照：两条链各 INSTRUCTION_MAX_BYTES，文件倒着发现顺序装，一条装不下就停掉这条链，输出按发现顺序。
 * 原实现顺带在来源上记下每份文件发没发全，那个字段已经没有了，这里去掉了那几行赋值，装法本身逐行照旧。
 */
export function previousInstructionPrompt(files: InstructionSource[]): InstructionPrompt {
  let nextId = 0
  const candidates = files.map(source => ({ source, rules: source.rules.map(rule => ({ id: `R${++nextId}`, source, rule })) }))
  const selected = new Map<InstructionSource, InstructionTarget[]>()
  const header = ruleSectionHeader
  const line = ruleSectionLine
  for (const isGlobal of [true, false]) {
    let remaining = INSTRUCTION_MAX_BYTES
    let isStopped = false
    for (const { source, rules } of candidates.toReversed()) {
      if ((source.layer === 'global') !== isGlobal) continue
      if (source.read === 'unread' || source.keeper !== undefined) continue
      if (rules.length === 0) continue
      if (isStopped) continue
      const picked: InstructionTarget[] = []
      const overhead = Buffer.byteLength(header(source))
      let used = overhead
      for (const rule of rules) {
        const bytes = Buffer.byteLength(line(rule))
        if (used + bytes > remaining) { isStopped = true; break }
        picked.push(rule)
        used += bytes
      }
      if (picked.length > 0) { selected.set(source, picked); remaining -= used }
    }
  }
  const sent = candidates.flatMap(({ source }) => selected.get(source) ?? [])
  return { text: candidates.map(({ source }) => selected.has(source) ? header(source) + selected.get(source)!.map(line).join('') : '').join(''), targets: sent }
}
