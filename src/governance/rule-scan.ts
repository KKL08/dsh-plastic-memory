import type { MemoryRecord } from '../record-schema.ts'
import { SEVERITY_BY_TYPE, type Finding } from './schema.ts'
import { detectSecrets, maskDiagnostic } from '../secrets.ts'
import { isExpired } from '../record-freshness.ts'
import { VALIDITY_DATE_FORMAT, VALIDITY_FORMAT, formatValidity } from '../validity.ts'

export const BLOAT_THRESHOLD = 2000

/**
 * 规则层四类检测（secret/expired/bloat/orphan）。纯函数、免费、memory_health 每次实时算。
 * lookup 用于 orphan 检测按 id 直查（含 deleted 记录），records 传入的应是 active 集合。
 */
export function runRuleScan(
  records: MemoryRecord[],
  lookup: (id: string) => MemoryRecord | undefined,
  now: number,
): Finding[] {
  const findings: Finding[] = []
  for (const r of records) {
    // summary 进注入索引、name 进文件名、tags 进索引行——密钥藏这三处同样会泄漏，一起喂进检测。
    // 只算 critical：suspected 写入时已由用户确认不是密钥才放行，判红等于反复追问。
    const hits = detectSecrets(`${r.content}\n${r.name}\n${r.summary}\n${r.tags.join(' ')}`).filter(h => h.severity === 'critical')
    if (hits.length > 0) {
      findings.push({
        type: 'secret', layer: 'rule', severity: SEVERITY_BY_TYPE.secret,
        memoryIds: [r.id],
        summary: `疑似密钥泄漏（${hits.map(h => h.name).join('、')}）`,
        suggestedAction: '确认后用 memory_forget 删除（memory_forget 会立即物理删除，不进最近删除），并轮换泄漏的凭证',
      })
    }
    if (r.validTo !== undefined && isExpired(r, now)) {
      findings.push({
        type: 'expired', layer: 'rule', severity: SEVERITY_BY_TYPE.expired,
        memoryIds: [r.id],
        summary: `已过有效期（validTo=${formatValidity(r.validTo)}）`,
        suggestedAction: `向用户确认：仍然有效就用 memory_save 延长 validTo（写 "${VALIDITY_FORMAT}"，用户只给了日期就写 "${VALIDITY_DATE_FORMAT}"）；已经失效就用 memory_forget 归档`,
      })
    }
    if (r.content.length > BLOAT_THRESHOLD) {
      findings.push({
        type: 'bloat', layer: 'rule', severity: SEVERITY_BY_TYPE.bloat,
        memoryIds: [r.id],
        summary: `内容超长（${r.content.length} 字符 > ${BLOAT_THRESHOLD}）`,
        suggestedAction: '用 memory_save 精简内容，保留可执行要点',
      })
    }
    const orphanRefs = (r.supersedes ?? []).filter(id => {
      const target = lookup(id)
      return !target || target.status === 'deleted'
    })
    if (orphanRefs.length > 0) {
      findings.push({
        type: 'orphan', layer: 'rule', severity: SEVERITY_BY_TYPE.orphan,
        memoryIds: [r.id],
        // 引用串原样来自文件（手建文件可能写进任何东西），按诊断口径遮
        summary: maskDiagnostic(`supersedes 指向已删/不存在的记录：${orphanRefs.join('、')}`),
        // 显式传入的在用目标会被再次接替：恢复在用的旧条目原样传回，就又失效了
        suggestedAction: '用 memory_save 更新该记忆，supersedes 去掉已删、不存在的 id 后重传；其余只保留仍是同作用域已被取代的目标，已恢复在用的不要重传，除非用户要再次接替',
      })
    }
  }
  return findings
}

/** 读不出的记忆文件的建议：用户界面引导用户来找 agent，这里给出「用户要求时就帮着修、动手删之前先确认」的信号。 */
const MALFORMED_ACTION = '用户要求处理时就帮着处理：格式有错的，修好 frontmatter，或用 memory_save 重建这条记忆（重建后原来那个文件还在，要删掉它，删除前先向用户确认）；断掉的链接、没有读取权限等其他原因，向用户说明原因和可选做法。删除任何链接或文件之前，先向用户确认。用户没提起时，在合适的时机提醒一次即可。'

/**
 * 读不出的记忆文件（预读里的 quarantined：解析失败的，加上断掉的链接、不是普通文件的）→ malformed finding。
 * 无解析成功的记录，memoryIds 留空；路径与原因进 summary。原因里已带这条路径时（断链、不是普通文件的说明，系统报错原话也常带）只写一次。
 */
export function buildMalformedFindings(quarantined: readonly { path: string; error: string }[]): Finding[] {
  return quarantined.map(({ path, error }) => ({
    type: 'malformed', layer: 'rule', severity: SEVERITY_BY_TYPE.malformed,
    memoryIds: [],
    // 报错在隔离时已遮过；路径里的文件名取自记忆名，也可能带密钥
    // 原因在隔离时整句遮过：路径里带疑似密钥时，原因里出现的是遮过的路径
    summary: maskDiagnostic(error.includes(path) || error.includes(maskDiagnostic(path)) ? `记忆文件读不出：${error}` : `记忆文件读不出：${path}（${error}）`),
    suggestedAction: MALFORMED_ACTION,
  }))
}
