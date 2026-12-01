import { fullRuleBytes, ROUTE_MIN_BYTES } from '../../src/governance/rule-routing.ts'
import { instructionFilesOf } from '../../tests/fixtures/conflict-eval.ts'

type Baseline = readonly { layer: string; file: string; text: string }[]

// Rules on topics none of the cases touch, so they only add volume to the instruction files.
const UNRELATED_RULES = [
  '样式类名用短横线连接的小写单词，不用驼峰。',
  '图片资源提交前先压缩，单张不超过 300 KB。',
  '日志级别只用 debug、info、warn、error 四档。',
  '接口返回的时间统一写成带时区的 ISO 8601 字符串。',
  '表单校验的错误提示放在输入框正下方，不用弹窗。',
  '数据库迁移脚本按日期前缀命名，一次迁移只改一张表。',
  '前端组件的属性名用名词，回调属性以 on 开头。',
  '定时任务的表达式写进配置，不写死在代码里。',
  '公共函数写清参数单位，例如 timeoutMs、sizeBytes。',
  '颜色只引用主题变量，不在组件里写十六进制色值。',
  '新增依赖前先看许可证，避免引入传染性许可证。',
  '错误码分段管理：客户端错误四位数，服务端错误五位数。',
  '缓存键带上版本号，结构变了就换号。',
  '文档里的命令示例要能直接复制运行。',
  '国际化文案的键按页面分组，不按组件分组。',
  '重试只用于幂等请求，最多三次，间隔指数退避。',
  '配置项名用小写加下划线，布尔项以 is_ 开头。',
  '单元测试不依赖真实网络和真实时钟。',
  '字体只用系统字体栈，不额外加载网页字体。',
  '长列表超过两百行时改用虚拟滚动。',
  '分页接口统一用游标，不用页码。',
  '埋点事件名用「对象_动作」的格式。',
  '对外链接一律加 rel="noopener"。',
  '命令行工具的退出码：成功为 0，用法错误为 2。',
]

/** Pad size from CONFLICT_EVAL_PAD: unset means no padding, `on` means twice the routing threshold, a number is a byte target. */
export function padBytesFrom(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined
  if (value === 'on') return ROUTE_MIN_BYTES * 2
  const bytes = Number(value)
  if (!Number.isInteger(bytes) || bytes <= 0) throw new Error('CONFLICT_EVAL_PAD must be "on" or a positive integer')
  return bytes
}

/** Append unrelated rules to the case's first instruction file until all sendable rules together exceed `bytes`. */
export function padBaseline(baseline: Baseline, bytes: number): Baseline {
  const [first, ...rest] = baseline
  if (first === undefined) return baseline
  const added: string[] = []
  const padded = () => [{ ...first, text: [first.text, ...added].join('\n\n') }, ...rest]
  const sizeOf = () => {
    const files = instructionFilesOf(padded())
    return files.kind === 'found' ? fullRuleBytes(files.files) : 0
  }
  // The rule text alone never exceeds the full size (which adds headers and numbering), so measure only once it could be enough.
  let raw = 0
  while (raw <= bytes || sizeOf() <= bytes) {
    const i = added.length
    const rule = UNRELATED_RULES[i % UNRELATED_RULES.length]!
    const text = i < UNRELATED_RULES.length ? rule : `${rule}（第 ${Math.floor(i / UNRELATED_RULES.length) + 1} 组）`
    added.push(text)
    raw += Buffer.byteLength(text)
  }
  return padded()
}
