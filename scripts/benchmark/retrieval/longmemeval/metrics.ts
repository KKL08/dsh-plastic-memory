/**
 * 读数：每次检索的原话额度、检索命中、答对率和 95% 区间。
 */

/** 每题的原话总量平分给模型发出的各条检索调用。 */
export const budgetPerCall = (total: number, calls: number) => Math.floor(total / Math.max(1, calls))

/** 一道有答案的题：每条查询给出的会话排名（没跑出结果为 undefined）和证据会话。 */
export interface RankedQuestion { rankings: ReadonlyArray<readonly string[]> | undefined; evidence: readonly string[] }

/** 各档 k 的题数：把一题各条查询的前 k 名合起来，hit 是其中有任一证据会话，all 是证据会话全在其中。 */
export function retrievalSummary(rows: readonly RankedQuestion[], ks: readonly number[]) {
  const count = (test: (top: Set<string>, evidence: readonly string[]) => boolean, k: number) =>
    rows.filter(row => row.rankings !== undefined && test(new Set(row.rankings.flatMap(ranking => ranking.slice(0, k))), row.evidence)).length
  const byK = (test: (top: Set<string>, evidence: readonly string[]) => boolean) => Object.fromEntries(ks.map(k => [k, count(test, k)]))
  return {
    questions: rows.length,
    hit: byK((top, evidence) => evidence.some(id => top.has(id))),
    all: byK((top, evidence) => evidence.every(id => top.has(id))),
  }
}

/** 答对率和 Wilson 95% 区间。total 要大于 0。 */
export function accuracy(correct: number, total: number) {
  const z = 1.96
  const p = correct / total
  const center = (p + z * z / 2 / total) / (1 + z * z / total)
  const half = z * Math.sqrt(p * (1 - p) / total + z * z / 4 / total / total) / (1 + z * z / total)
  return { correct, total, rate: p, low: Math.max(0, center - half), high: Math.min(1, center + half) }
}
