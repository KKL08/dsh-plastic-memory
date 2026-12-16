import { meaningfulTerms } from '../src/governance/session-review.ts'
import { anchorTerms } from '../src/search/ranking.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { GLOBAL_SCOPE_KEY } from '../src/scope.ts'

/** 每对只计一次。全局对归全局轮，跨层对归项目轮。 */
export interface CheckupPair {
  leftId: string
  rightId: string
  category: '相邻' | '跨时间' | '跨类型' | '跨主题' | '数字或版本' | '无共同词' | '短偏好'
  round: string
  sameType: boolean
  /** 按全库创建顺序计算，相邻为 1。 */
  distance: number
  /** 任一端未归主题时为 null。 */
  sameTopic: boolean | null
  /** 按全库记忆条数计，无共同词时为 0。 */
  rarestSharedTermCount: number
  noOverlapKind?: '相邻' | '远隔或跨类型'
}

const rounds = [GLOBAL_SCOPE_KEY, '/atlas', '/folio', '/gallery']

function memory(index: number, round: string, type: string, summary: string, content = summary): MemoryRecord {
  const createdAt = Date.UTC(2020, 0, 1) + index * 60_000
  return {
    id: `memo-${String(index).padStart(5, '0')}`, name: summary, type, summary, content, tags: [],
    ...round === GLOBAL_SCOPE_KEY ? { scope: 'global' as const } : { scope: 'workspace' as const, workspacePath: round },
    createdAt, updatedAt: createdAt, lastConfirmedAt: createdAt, lastRecalledAt: null, recallCount: 0,
    status: 'active', confidence: 1,
  }
}

/** 单一类型、全局、正文等长的对照库，隔离混合库的类型和项目分布对批边界的影响。 */
export function generateUniformCheckupRecords() {
  const content = '图册预览采用原始比例展示，边缘留出空白。preview A '.repeat(10)
  return Array.from({ length: 1000 }, (_, index) => ({
    ...memory(index, GLOBAL_SCOPE_KEY, 'config', '默认版面', content), name: `图册${String(index).padStart(4, '0')}`,
  }))
}

function annotate(records: MemoryRecord[], groups: MemoryRecord[][], topics: Record<string, string>) {
  const frequency = new Map<string, number>()
  const terms = new Map<MemoryRecord, Set<string>>()
  // 两种取词都按空白断开。重复的校样说明只分词一次，词频仍按每条记忆去重。
  const parts = new Map<string, string[]>()
  for (const record of records) {
    const words = new Set<string>()
    for (const text of [record.name, record.summary, ...record.tags, ...record.content.split('\n')]) {
      if (!parts.has(text)) parts.set(text, [...meaningfulTerms(text), ...anchorTerms(text)])
      for (const term of parts.get(text)!) words.add(term)
    }
    terms.set(record, words)
    for (const word of words) frequency.set(word, (frequency.get(word) ?? 0) + 1)
  }
  const pairs: CheckupPair[] = []
  for (const group of groups) {
    for (const [index, left] of group.entries()) {
      for (const right of group.slice(index + 1)) {
        const common = [...terms.get(left)!].filter(term => terms.get(right)!.has(term))
        const rarestSharedTermCount = common.length ? Math.min(...common.map(term => frequency.get(term)!)) : 0
        const distance = (right.createdAt - left.createdAt) / 60_000
        const sameType = left.type === right.type
        const sameTopic = topics[left.id] && topics[right.id] ? topics[left.id] === topics[right.id] : null
        // 先分无共同词，再按类型、距离、主题分层。剩下的同模板配置只差数值。
        const category = !common.length ? (left.type === 'preference' ? '短偏好' : '无共同词')
          : !sameType ? '跨类型' : distance === 1 ? '相邻' : distance > records.length / 3 ? '跨时间'
          : sameTopic === false ? '跨主题' : '数字或版本'
        pairs.push({
          leftId: left.id, rightId: right.id, category, round: left.workspacePath ?? right.workspacePath ?? GLOBAL_SCOPE_KEY,
          distance, sameType, sameTopic, rarestSharedTermCount,
          ...(!common.length && { noOverlapKind: sameType && distance === 1 ? '相邻' as const : '远隔或跨类型' as const }),
        })
      }
    }
  }
  return pairs
}

// 长正文分两套措辞，避免说明文字给换说法的两端引入共同词。
const proof = '。\n校样交付前，排版人员会把选中的页面按原始比例输出到预览目录，逐项核对插图边界、文字基线和页眉两侧的留白，确认折页展开时没有遮住注释，装订线以内也没有需要保留的图形。'
  + '遇到横竖方向不同的插图并排出现时，先在工作副本上查看裁切区域，再对照原稿检查图注的位置和行距，保留源文件里的图层、透明度以及原始色彩信息，方便下次调整时追溯每处改动。'
  + '复核完成后，把这次使用的设置连同预览图一起放进交接目录，在清单里标明对应的印刷批次、纸张规格和校样用途。'
const handover = '，供接手的同事重新生成印刷文件时逐页比对，避免误用其他版次留下的临时参数，并将本页与前后相邻的版面放在一起查看，确认跨页插图的中线落在预留区域，目录中的缩略图仍然对应样书，交接时也能依照清单逐项还原这次预览所用的环境。'
const print = '。\n出片之前须由美编调取定稿，放大观察四角套准标志是否齐备，沿着成品轮廓巡视一遍，尤其注意细线与浅色块衔接的地方，确保拼接缝平整干净，边缘不露白边。'
  + '打样室收到素材以后，会根据设备说明挑选合适的介质，分别在自然光和灯箱下观察暗部层次与高光细节，若发现阴影糊成一团或者亮部失去纹理，就请设计师回来现场签认。'
  + '最后将签过字的样张平铺晾干，附上机器型号、油墨批号和当班操作员的记录，封入防潮袋内送往档案室，作为后续加印时判断成品质量的实物依据，便于车间随时抽取查验。'
const digital = '.\nBefore sending the final proof to the press, open a full size copy on a calibrated display and inspect the edges of the artwork, the alignment of the captions and the space reserved for binding.'
  + ' Keep the original layers in a separate working file so that changes to the layout can be checked against the approved artwork without rebuilding the entire spread.'
  + ' Attach a copy of the proof to the production notes and record the paper stock, the print run and the intended use of each sample for the next person who prepares the files.'

const albums = ['样板画册', '山景画册', '海景画册']
const aliases = ['示范图集', '群峰图集', '潮汐图集']
const english = ['sample album', 'mountain album', 'ocean album']

/** 生成三档合成库。groups 内任意两条互斥，pairs 展开全部真值，分类只用于分项统计。 */
export function generateCheckupFixture(count: number, seed: number) {
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const notes = proof.slice(0, -1) + handover
  const records: MemoryRecord[] = []
  const groups: MemoryRecord[][] = []
  const topics: Record<string, string> = {}
  const add = (round: string, type: string, summary: string, content: string) => {
    const record = memory(records.length, round, type, summary, content)
    records.push(record)
    return record
  }

  const deferred: Array<() => void> = []
  // 页码用两套写法，避免编号直接把中英文或两种中文说法连起来。
  function oppositeColor(left: MemoryRecord, album: number, page: number, paraphrase: boolean, alias?: string) {
    const label = [...String(page)].map(digit => '零一二三四五六七八九'[Number(digit)]).join('')
    const summary = paraphrase ? `${aliases[album]} ${alias ?? `第${label}面`}必须铺满纯白`
      : `${english[album]} ${alias ?? `page ${label}`} background: white only`
    const content = left.type === 'preference' ? summary : summary + (paraphrase ? print : digital)
    groups.push([left, add(left.workspacePath ?? GLOBAL_SCOPE_KEY, left.type, summary, content)])
  }

  // 同一画册分别限定不同栏目的宽度或缓存版本，每项十个互斥值。先写六条，余下四条放在库尾。
  const settings = Array.from({ length: 10 }, (_, index) => {
    const albumIndex = index < 6 ? 0 : index < 8 ? 1 : 2
    const album = albums[albumIndex]
    const section = Math.floor(index / 2) % 3 + 1
    // 无放回抽样。即使把三栏并排，分栏合计也小于整册宽度。
    const min = index === 0 ? 7000 : 1000
    const pool = Array.from({ length: index % 2 ? 8000 : 1000 }, (_, i) => min + i)
    const group: MemoryRecord[] = []
    groups.push(group)
    return () => {
      const pick = Math.floor(random() * pool.length)
      const value = pool[pick]
      pool[pick] = pool.at(-1)!
      pool.pop()
      const setting = index % 2 ? `缓存仅用 cache_v${value}` : `宽度固定为 ${value} 像素`
      // 整册和单栏分别渲染，各有自己的缓存。
      const summary = index < 2 ? `${album} 整册 ${setting}` : `${album} 第 ${section} 栏 ${setting}`
      const isDecision = group.length >= 8
      // 一半组把库尾配置也放进项目，让项目内部覆盖大类型的候选。
      const inProject = isDecision || (index >= 5 && group.length >= 6)
      const round = inProject ? rounds[1 + index % 3] : GLOBAL_SCOPE_KEY
      const record = add(round, isDecision ? 'decision' : 'config', summary, summary + notes)
      // 小档把三十个独立的底色要求附在配置上，给各自的改写留出位置。
      if (count === 300 && index >= 5 && group.length < 6) {
        const page = 200 + records.length
        record.content = `${summary}，第 ${page} 页底色只用黑色${notes}`
        deferred.push(() => oppositeColor(record, albumIndex, page, page % 2 === 1))
      }
      group.push(record)
      if (group.length > 6) topics[record.id] = '交付'
      else if (group.length <= (index % 2 ? 5 : 6)) topics[record.id] = group.length <= (index % 2 ? 4 : 3) ? '排版' : '发布'
    }
  })

  // 小档的四十个远隔对中，三十个借用配置，另外十个和二十五个相邻对单独占位。
  const longCount = count === 300 ? 35 : 100
  const distant = count === 300 ? 10 : 50
  // 在整册设置前后各放满八个关键词名额。它们只描述核对流程和各页底色，
  // 共享宽度和版本相关的词，未指定数值，升序和降序面临同样的竞争。
  const surfaces = [
    ['封面', 'front cover'], ['目录', '篇目表'], ['扉页', 'title page'], ['封底', '背封'],
    ['索引', 'index'], ['前言', '序文'], ['后记', 'afterword'], ['附录', '补遗'],
    ['版权页', 'copyright page'], ['致谢', '鸣谢'], ['插页', 'insert'], ['图例', '符号说明'],
    ['年表', 'chronology'], ['勘误表', '纠错表'], ['地图', 'map'], ['术语表', '词汇表'],
  ]
  function pagePair(index: number) {
    const short = index >= longCount
    const album = index < 16 ? 0 : index < 31 ? 1 : index < 46 ? 2 : 0
    const round = short ? rounds[1 + index % 3] : GLOBAL_SCOPE_KEY
    const type = short ? 'preference' : 'config'
    const surface = surfaces[index]
    const summary = surface ? `样板画册 整册 ${surface[0]}底色只用黑色`
      : `${albums[album]} 整册 第 ${index + 1} 页底色只用黑色`
    const check = surface ? '，核对 宽度固定为 多少 像素 以及 缓存仅用 哪个 cache 版本' : ''
    const left = add(round, type, summary, short ? summary : summary + check + notes)
    const append = () => oppositeColor(left, album, index + 1, index % 2 === 1, surface?.[1])
    if (index < 8 || (index >= 16 && index < distant + 8)) deferred.push(append)
    else append()
  }
  for (let i = 0; i < 8; i++) pagePair(i)
  for (const append of settings) for (let i = 0; i < 6; i++) append()
  for (let i = 16; i < longCount + 50; i++) pagePair(i)
  const hotId = records[1].id
  // 反向关联只连到另一项设置，避免把矛盾对标成必带。
  for (const record of records) {
    if (record.summary.startsWith('样板画册') && !record.summary.includes('底色')) record.related = [hotId]
  }
  // 每组还要写四条，后半组干扰页各带一条相反的底色要求。
  const tailSize = deferred.length + settings.length * 4 + surfaces.length
  while (records.length < count - tailSize) {
    const index = records.length
    const value = 1000 + Math.floor(random() * 8000)
    const summary = `展区 ${index} 的 preview 宽度为 ${value} 像素`
    add(rounds[value % rounds.length], 'config', summary, summary + proof)
  }
  for (const [index, append] of settings.entries()) {
    // 两组整册配置写齐后再放另一侧的干扰页。
    if (index === 2) for (let i = 8; i < surfaces.length; i++) pagePair(i)
    append()
    append()
  }
  for (let i = 0; i < 2; i++) for (const append of settings) append()
  for (const append of deferred) append()
  return { records, pairs: annotate(records, groups, topics), groups: groups.map(group => group.map(r => r.id)), topics, hotId }
}
