import { homedir } from 'node:os'
import { join, basename, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'

export const WORKSPACE_MARKER = '.workspace'
export const INDEX_FILE = 'MEMORY.md'
export const GLOBAL_DIR = 'global'
/** 侧表目录（storage/sidecar.ts），不是 workspace 目录 */
export const STATE_DIR = '.state'
/** 侧表目录下存改前快照的子目录（每条一文件）。 */
export const SNAPSHOTS_DIR = 'snapshots'
/** 侧表目录下记忆梦境运行前快照的子目录（governance/dream-snapshots.ts）。 */
export const DREAM_SNAPSHOTS_DIR = 'dream-snapshots'
/** 每个记忆目录下的归档子目录：deleted / superseded 的文件住这里。隐藏目录不会被宿主 grep 工具搜到，已遗忘的内容不出现在搜索结果里。 */
export const ARCHIVE_DIR = '.archive'

/**
 * 环境变量指的目录，按宿主解析 DSH_HOME 的规则：没设或空白用 fallback，开头的 ~ 展开成家目录，再转成绝对路径。
 * 记忆根和本机状态目录不走这里：它们直接用 DSH_HOME 的原文，改了会让这样设的用户换一个记忆根。
 */
export function resolveEnvDir(raw: string | undefined, fallback: string): string {
  const path = raw === undefined || raw.trim() === '' ? fallback : raw
  if (path === '~') return homedir()
  return resolve(/^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path)
}

export function resolveMemoryRoot(configured: string): string {
  if (configured) return configured
  const dshHome = process.env.DSH_HOME
  return join(dshHome ?? join(homedir(), '.dsh'), 'memories')
}

/** 绝对路径的摘要，当目录名、文件名用。算法是难撤销契约：本机状态目录和实例标识（root-contract.ts）都按它算，改了就对不上原来的。 */
export function pathDigest(path: string): string {
  return createHash('sha256').update(resolve(path)).digest('hex').slice(0, 16)
}

/**
 * 本机状态目录：只和这台机器有关、不随记忆根同步的库（操作日志、派生索引）住这里，在记忆根之外。
 * 按记忆根的绝对路径分目录，目录名是路径的摘要：换一个记忆根就是另一份。
 */
export function localStateDir(memoryRoot: string): string {
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'plastic-memory', pathDigest(memoryRoot))
}

/** 操作日志库的文件名（在 localStateDir 下）。 */
export const OP_JOURNAL_FILE = 'op-journal.sqlite'

/** 派生索引库的文件名（在 localStateDir 下）。 */
export const DERIVED_INDEX_FILE = 'derived-index.sqlite'

/** 体检结果库的文件名（在 localStateDir 下）：增量体检按批存下的结论，和派生索引库分开。 */
export const CHECKUP_CACHE_FILE = 'checkup-cache.sqlite'

/** 对话记录库的文件名（在 localStateDir 下）。 */
export const DIALOGUE_RECORDS_FILE = 'dialogue-records.sqlite'

/** APFS 等大小写不敏感文件系统上，memory.md 会与索引 MEMORY.md 相互覆盖——文件命名处必须避让。 */
export function isReservedFileName(fileName: string): boolean {
  return fileName.toLowerCase() === INDEX_FILE.toLowerCase()
}

/**
 * 目录顶层哪些文件名算记忆文件：.md 结尾、不是索引。文件名由记忆名字生成，名字可以以点开头（「.env 约定」），
 * 所以点开头的照常算。原子写的 tmp 以 .tmp-<pid>-<rand> 结尾，天然排除。
 */
export function isMemoryFileName(fileName: string): boolean {
  return fileName.endsWith('.md') && !isReservedFileName(fileName)
}

/**
 * 与 macOS 在非原生卷上生成的 ._ 伴生文件、编辑器的 .# 锁文件同形的文件名。照常读：解析成合法记忆就当普通记忆文件加载、计数
 * （旧版本按名字生成过这类文件名），解析不出就静默跳过，不进隔离，也不计入列出文件数。slugifyName 不会生成这个形态。
 */
export function isCompanionLikeFileName(fileName: string): boolean {
  return fileName.startsWith('._') || fileName.startsWith('.#')
}

/**
 * 根目录下哪些子目录可能是 workspace 目录：排除 global 与插件自己的 .state/、.archive/。
 * 目录名取自项目目录名，项目在 ~/.dotfiles 这类路径下时也以点开头；是不是 workspace 目录由 .workspace 标记定。
 */
export function isWorkspaceDirName(dirName: string): boolean {
  return dirName !== GLOBAL_DIR && dirName !== STATE_DIR && dirName !== ARCHIVE_DIR
}

export function slugifyName(name: string): string {
  // 截断后再去一次尾部连字符：slice 可能恰好落在分隔符位而重新露出 '-'，不去掉则 slug
  // 不幂等（slug(slug(x)) !== slug(x)）且文件名以 '-' 结尾。
  const s = name.trim().replace(/[/\\:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '')
  // 以 ._ / .# 开头的名字去掉开头的点：同伴生文件形态的文件解析不出时读侧静默跳过，用户手编坏了就无从发现。
  // 去点后以 _ / # 开头，不会再命中这条，也不露出新的连字符，幂等不变。
  const t = isCompanionLikeFileName(s) ? s.slice(1) : s
  return t.length > 0 ? t : 'memory'
}

/**
 * 记忆文件相对记忆根目录的写法：`<目录名>/<文件名>`（如 global/看板.md）。两个参数传末段名或绝对路径都行，只取末段。
 * 注入索引行用它；工具结果给绝对路径，不经它。
 */
export function memoryRelativePath(dir: string, file: string): string {
  return `${basename(dir)}/${basename(file)}`
}

/** 确定性目录名：可读前缀 + 路径 hash。slug 不承担可逆性——真路径存 .workspace 标记。 */
export function workspaceDirName(workspacePath: string): string {
  const hash = createHash('sha1').update(workspacePath).digest('hex').slice(0, 8)
  return `${slugifyName(basename(workspacePath))}-${hash}`
}

/**
 * 手建文件（frontmatter 缺 id）的确定性派生 id：`mem_f` + sha1(相对 memoryRoot 的 POSIX 路径，大小写保留)[:10]。
 * 会进 supersedes、账本和快照——算法是难撤销契约，改了旧引用就断。
 */
export function deriveFileId(relPath: string): string {
  const posix = relPath.split(sep).join('/')
  return `mem_f${createHash('sha1').update(posix).digest('hex').slice(0, 10)}`
}

/** 派生 id 的形态：定位时按文件路径重算哈希比对，不读内容。新建记忆的 id（record-schema.ts 的 newMemoryId）共 18 位；
 *  旧数据里还有 mem_ + 时间戳 base36 + 随机段的 id，以 mem_l/mem_m 开头。两种都不会撞上这个 15 位的形态。 */
export function isDerivedFileId(id: string): boolean {
  return /^mem_f[0-9a-f]{10}$/.test(id)
}

/** 历史版本目录（各层目录下，按记忆 id 分子目录）：状态变化前的整条记录存在这里，不进记忆表、索引、注入和默认检索。 */
export const HISTORY_DIR = '.history'
